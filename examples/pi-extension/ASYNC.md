# erix_run — asynchronous execution (issue #234)

> Chinese version: [ASYNC_cn.md](ASYNC_cn.md).

## Asynchronous execution: dispatch returns a handle (issue #234)

`async: true` turns "one complete multi-round run" from "a tool call that blocks the main session" into
"dispatch + handle + completion notification". The six mechanisms **reference** the UX / policy of
`pi-subagents`, and the implementation is written by this extension itself (this extension **does not
import** it, so "copied line by line" cannot be self-proved in this repository; the comparison against
upstream line numbers, item by item, is in
`docs/research/2026-10-13-pi-subagents-async-attribution.md`). The one and only point of **substantial
divergence** is the process model (see "6. Limits" below).

> **Since issue #1144 this is the default**: an omitted `async` already dispatches asynchronously. Pass `async: false` to get the old blocking behaviour, whose result shape is unchanged verbatim.

### 1. The handle is returned immediately

```jsonc
// erix_run({task, cwd, sessionDir, async:true}) 的返回（实测 5ms 就回来了，见下面时间戳）
{ "runId": "erix-run-2026-10-11T04-31-06.030Z-636c52", "status": "running",
  "cwd": "/tmp/234-e2e-work", "model": null, "modelRequested": null, "maxRounds": 8, "timeoutMs": 120000,
  "sessionDir": "/tmp/234-e2e",
  "statusPath": "/tmp/234-e2e/outputs/<runId>/status.json", "quiet": false }
```

The machine-readable data is in `AgentToolResult.details` (following `pi-subagents`'
`result.details.progress` convention — upstream `pi-subagents:extension/index.js:137-141` really does read
`result.details?.progress?.some(e => e.status === "running")` to decide "still running"),
**and `details` must be JSON-serializable plain data** — the host (pi) serialises it into the session
record / forwards it to subscribers, and once a live object is mixed in, a single serialization throw
burns one auto-retry round for nothing (see "`details` must be JSON-serializable (issue #237)" in the
"Return structure" section).
`outputSchema` / `structuredContent` **still describe only the synchronous final surface** — squeezing the
asynchronous surface into the same schema would mean making all 15 fields of the synchronous final result
optional (from #277 on including `verification` and the error path's `error`), which would soften the
promise "a synchronous final result always carries the four fields", and that is not worth it. And the
containment relation itself, "the fields of the asynchronous view ⊆ the fields declared by
`outputSchema`", is guarded by the anchor in `test/examples/erix-run-pi-load.test.js` (it reads back the
derived value `SYNC_RESULT_FIELDS`, not a third hand-copied list): upstream adds a synchronous field and
the schema is not amended, red on the spot.
**`model` and `modelRequested` answer two different questions (issue #1295)**: `model` is **the model this
run really used** — after the final result it equals `diagnostics.model`; before the final result the
resolved value is simply unknown ⇒ `null` (no invented name; the old shape put the requested override in
this slot, which made "what did the run actually use" unreadable whenever no override was passed).
`modelRequested` is the override the host passed at dispatch (`null` when it was not passed) — visible on
the handle the moment dispatch returns, and still present after the final result.

### 2. The job registry and `status.json`

An in-memory Map (state machine `queued` / `running` / `completed` / `failed` / `aborted`) **that is also
persisted**: `<sessionDir>/outputs/<safeRunId>/status.json` (**atomic write via tmp + rename**: write
`status.json.tmp-<pid>-<time>` in the same directory first, then `rename` it to the final name, so readers
never see a half-written file). The reason for this location: it sits **in the same tree right next to
the `judge.log` of #207**, so no new layout is invented; and the other candidate the ticket offered,
`<sessionDir>/<runId>.status.json`, **is already occupied by the engine** (measured content
`{"runId":…, "status":"succeeded", "ts":…}`, 106 B, directly visible with a real `ls -R`), so putting it
there would mean two writers colliding on one file.

**The three guarantees for a mid-write failure (#237 R4)**: ① **the old file's content is not damaged**
(if `rename` did not succeed then nobody touched `status.json`, so a reader sees either the old complete
content or the new complete content); ② **no `.tmp-` leftovers** (the half-written temporary file is
`unlink`ed inside the `catch`); ③ **it does not throw** — the error is reported as `{path, error}`, put
into `job.statusWriteError` → and through `jobView` into the query views and into `details`, and the
model-facing text gains one more line `[status.json 写入失败] …`. So "cannot write" does not bring down
the dispatch/query surface, but neither is it falsely reported as a successful write.
This layer originally had **zero test coverage** (degrading it to writing the final file name directly
leaves the whole test suite green); it is now pinned by the injection seam `writeStatusFile(input, deps)`
(following the `deps.createStore` style; `deps` can replace `mkdirSync` / `writeFileSync` / `renameSync` /
`unlinkSync`, and `createAsyncRuntime({deps})` passes it all the way through) on the four #237 R4 cases in
`test/examples/erix-run-async.test.js`.

The content contains the **final four fields** (`termination.reason` / `truncated` / `rounds` / `usage`) +
`artifacts` (**reusing core's `resolveArtifacts` convention**, preferring `null` over guessing a path, and
not writing a second copy) + runtime facts (`cwd` / `sessionDir` / `timeout` / `aborted` /
`progressTail`) + **delivery facts** (`ownerSessionId` / `delivery` / `notifyTargetSessionId` /
`notifyError` / `deduped`, see "Per-session delivery handles + delivery observability" below). While the
inner run has not produced a final result, `termination` is `null` — this layer does not invent a `reason`
on the engine's behalf. An asynchronous run without `sessionDir` only has the in-memory table (after a
`/reload` a query finds nothing).

#### Field coverage of the final view: `syncOnlyFields` is the empty set (issue #276)

**The claim**: `jobView` (= `action:"status"` = `action:"result"` = the content of `status.json`, four
places sharing one function) carries **every field of the synchronous return**, plus the job's own runtime
facts. So the field list of the "synchronous final payload" below holds **verbatim** on the asynchronous
surface (including the whole `diagnostics` block and `termination.errorCode`); **`syncOnlyFields` (fields
that exist only on the synchronous surface and not on the asynchronous one) = `[]`, not a single one.**

This is not "this time we remembered to add `diagnostics`" — structurally it does not rely on remembering:

| Layer | Where | What it guarantees |
|---|---|---|
| the field table `SYNC_RESULT_FIELDS` | `erix-run-jobs.js`, **probed at load time straight out of core's `buildSuccessPayload`/`buildErrorPayload`** | upstream adds a synchronous field ⇒ this table grows on the spot and the asynchronous view projects it along (the field table is not a hand-copied list) |
| the projection table `TERMINAL_FIELD_SHAPES` | same place, defining only "how this field is projected / the zero-value shape when the job is not final" | a field with no registered rule still loses no data (unregistered fields pass through as they are, absence yields `null`), but `UNPROJECTED_SYNC_FIELDS` becomes non-empty |
| the watchdogs | the five #276 cases in `test/examples/erix-run-async.test.js` | the field table == the key set of core's constructors; `UNPROJECTED_SYNC_FIELDS` is always empty; every key that appears in a synchronous result appears in **three** places, `result`/`status`/`status.json` (including a fake field this layer does not recognise); when the job is not final the fields are still always present |

Why fix this rather than patch one field: `jobView` used to be a **hand-copied** projection while `runJob`'s
return is the real source of truth, and the same root cause had already gone silent twice — A3 (`d14f0f7`:
`status.json` missing `runId`/`sessionDir`) and #276 (missing `diagnostics`, dragging in #266's
`notesLifecycle`; while `erix-run.ts`'s return shape and the guidance "on `ok:false` read
`termination.errorCode` / `diagnostics` first" were both promising the model that it is there).
`status.json` is the **only residue** left after `/reload` and a pi restart, so a field it loses is lost
permanently.

**The two views that deliberately expose a subset (they are not the final surface and have nothing to do
with `syncOnlyFields`)**:

| View | Fields | Why deliberately fewer |
|---|---|---|
| `handleOf` (the handle `async:true` returns as soon as it dispatches, **a deliberate subset**) | 10: `runId`/`status`/`cwd`/`model`/`modelRequested`/`maxRounds`/`timeoutMs`/`sessionDir`/`statusPath`/`quiet` | at dispatch time **there is no final result yet**, the four fields do not exist; the point of a handle is to hold `runId` in order to query, not to give a result. #1295 **changed its semantics deliberately**: `model` is the resolved model (unknown before the final ⇒ `null`), the override moved to the new `modelRequested` key |
| the summary rows of `action:"list"` | 12 (`runId`/`status`/`cwd`/`model`/`rounds`/`termination`/`ok`/`createdAt`/`finishedAt`/`elapsedMs`/`sessionDir`/`statusPath`) | one table lists every run, `diagnostics`/`finalText` would blow the context out of the water; details go through `status`/`result`. From #1295 its `model` follows the view's resolved value automatically (no `modelRequested` key is added — the subset stays as small as it is) |

Both key sets are pinned by tests (`#234 R1` / `#234 R2` / `#237 R2` / `#276 R2⑤`), so changing them has to
be a conscious decision.

#### Two counting scopes inside one status: `roundsScope` / `usageScope` / `elapsedMsScope` (issue #1342)

**The defect**: one `status.json` mixed two counting scopes without saying so. `rounds` is the **identity**
round number the resume manager restores from the ledger (monotonically increasing across resumes,
`src/loop/resume-manager.js:928-933`), while `usage` starts from `0` in **every** `runToolLoop` (engine loop
state: `usage: { input_tokens: 0, output_tokens: 0 }`) and `elapsedMs` only spans the current host call
(started at dispatch, stopped at settle). Measured sample `~/.erix/sessions/261231-09-1347-7/` (5 resumed
segments): status said `rounds=369` / `usage.input_tokens=1,273,833` / `elapsedMs=229072`, while the ledger
summed round by round is 41,354,071 input tokens (**32×**) and the first→last round span is 10,709 s.
Anyone computing cost from `status` under-estimated by an order of magnitude — and 5 of the 9 sessions in
that batch had been resumed, so this is not an edge case.

**The fix is additive labelling** (issue suggestion 3): the synchronous payload carries
`roundsScope: "identity"` and `usageScope: "lastInvocation"`, and `jobView` carries
`elapsedMsScope: "lastInvocation"` next to `elapsedMs` — so all three asynchronous surfaces (`result` /
`status` / `status.json`) have them. Numbers are passed through untouched. Both payload keys are declared in
`outputSchema` as **Optional** (the throwing path `buildErrorPayload` does not emit them; making them required
would report the error path as a schema violation — the rule #277 already applies to `verification` /
`error`), and both are registered in `TERMINAL_FIELD_SHAPES`, so `UNPROJECTED_SYNC_FIELDS` stays empty
(#276 R2②) and the labels are always present even when the job is not final (a scope is a constant fact,
not a measurement).

**No keys without a source of truth**: this layer does **not** invent `runRounds` ("rounds of this segment"
lives in the per-round event `round_end.budget.runRounds`) nor a "total cost of the whole `sessionDir`" key
(nothing here sums the ledger). The labels exist to tell the reader to do that summation themselves. Pinned
by `examples/pi-extension/erix-run-status-scope-270102.test.mjs` (4 offline cases, including the reverse
guard “inventing a key that has no source fails”) and the #1342 assertions in
`test/examples/erix-run-pi-load.test.js` (schema mirror: 15 → 17 keys).

### 3. The `action` surface: why it is the same tool with an extra parameter

| `action` | Needs `runId` | Returns |
|---|---|---|
| `status` | ✅ | current state + **every field of the synchronous final result** (#276: the same `jobView` as `result`, including the four fields / `artifacts` / `finalText` / `diagnostics`) + the progress tail |
| `result` | ✅ | the same as above (four fields + `artifacts` + `diagnostics` + `progressTail`) **plus the final body `view.finalText`**, and the text surface appends the body directly (the display layer truncates at 4000 characters; when the final body is empty the text states `终稿为空` outright, so the host does not assume the screen simply did not scroll); querying a failed run still counts as "data", but it reports `isError` so the model can see it. ⚠ **Before #261 this branch could not obtain the final body**: `jobView` (= the content of `status.json`) never filled `finalText`, and the condition of that branch in `erix-run-format.js` was `typeof view?.finalText === "string"` — the field did not exist at all, so the condition never held (a dead branch); the completion notification therefore guided the host to `result`, and `result` could not produce the body (without `sessionDir` even the two `artifacts` entries are `null`). ⚠ **Before #276 this branch also had no `diagnostics`** (a hand-copied projection that dropped it, dragging in #266's `notesLifecycle`), while the tool description had always told the model "on `ok:false` read `termination.errorCode` / `diagnostics` first" |
| `list` | | a summary table of the runs this process knows about + the active count |
| `cancel` | ✅ | pushes the `signal` into the inner `runToolLoop`, the final result is `aborted` (a run that has already ended reports "no need to cancel" instead of pretending success) |

Choosing "the same tool + `action`" instead of registering a separate `erix_run_status`: **just one extra
schema / one extra promptGuidelines block / one extra `outputSchema` declaration** would be enough to split
the read surface of the same registry across a second tool name, the model would have to remember two
names, and this repository has exactly one job registry to query; the price is that `task`/`cwd` can no
longer be hard required at the schema layer (requiredness moved to runtime).
When `action:"status"` misses in the in-memory table it **falls back to reading from disk** using the list
of known `sessionDir` values — so after the extension `/reload`s you can still query the last known state
of an old run (but the old run itself was killed by that `/reload`, see the limits below).

### 4. Completion notification and wake (two branches + pending + policy + dedup)

- **Only when `ctx.isIdle()`** does it take the path "the message is only appended (`triggerTurn:false`) +
  `pi.sendUserMessage("erix_run updates above.", {deliverAs:"steer"})` starts a round"; while the parent
  session is busy it degrades to "`pi.sendMessage(msg, {triggerTurn:true})` passed through as it is,
  **not queued as steer**" (a hard trigger would interrupt it).
- **The `WAKE_PENDING_MS = 10_000` pending window**: a wake prompt that was consumed or that failed **does
  not emit `agent_start`**, so once the window expires it can only be counted as "that round was lost";
  inside the window steer is not queued a second time, and the flag is cleared in `agent_start`.
- The reservation lives in a **WeakMap keyed by `sessionManager`** hanging off
  `Symbol.for("erix-run.parent-wake-reservations.v1")` on globalThis
  ⇒ it survives an extension `/reload`; `bindSession(ctx)` happens inside **`session_start`** (not in the
  factory).
- **Wake policy**: `!(quiet && completed)` — a quiet successful completion only writes state and does not
  disturb the parent session (otherwise a batch of slices would turn the main session into swiss cheese),
  failure / abort still wake it.
- **Delivery dedup**: a registry with a TTL (10 minutes) plus a capacity ceiling (4096), preventing the
  same run from being delivered more than once (two trigger sources, the watchdog and the inner return; old
  instance closures after `/reload`; host retries); the two constants are verbatim the same values as
  `pi-subagents`.

#### The compensation loop: `isPending()` really is consumed by the production path (issue #659 cell 2)

`isPending()` in `erix-run-parent-wake.js` (a reservation still present = "steer was queued, but it has not
bought a round yet") **used to be called only by tests**: the criterion was defined, the consumer was
dropped. The consequence is exactly the risk the upstream comment itself spells out — a wake prompt that is
consumed or that fails **does not emit `agent_start`**, so the reservation can only wait out
`WAKE_PENDING_MS` and that round is silently lost.

Now `isPending()` has two production consumers, plus the clearing on the `agent_start` side, all inside
`erix-run.ts`'s lifecycle wiring:

| Event | What it calls | What it does |
|---|---|---|
| `agent_start` | `agentStarted()` | the wake bought a round ⇒ clear the flag (`sentAt` and the compensation allowance are cleared together) |
| `agent_end` | `rearmIfUnstarted()` | the round finished but `isPending()` is still true ⇒ **queue steer once more as compensation** |
| `session_start` | `rearmIfUnstarted()` | pending preserved across the `/reload` window ⇒ the new instance queues it once (using the new `pi`) |

**Bounded**: the same reservation is compensated only once (`rearmed`); queueing a fresh steer or an
`agent_start` resets it — otherwise every `agent_end` would queue another one and the parent session would
become a perpetual-motion machine.

Compared against upstream (the `pi-subagents:` prefix = a path in that repository, not this one): the
`isActive:` callback in `pi-subagents:src/extension/index.js` really does call `parentWake.isPending()`, and
`pi-subagents:src/runs/background/notify.js` additionally has `unstartedWakes` / `hasPendingDelivery()`.
This repository holds two sides of the same thing (compensation on the observation side), it is not a new
design.

#### Bounded retries after a failed delivery (issue #659 cell 1)

All three call sites of `notifySettled` are on settle paths (the inner return / the watchdog firing /
`action:"cancel"`) ⇒ the dedup slot released by `claim.settle(false)` **has no second caller that would
come back for another attempt**. The retry contract is now **explicit** (`NOTIFY_RETRY_DELAYS_MS` in
`erix-run-jobs.js`, the README and the code hold one and the same copy of the value):

| Item | Value |
|---|---|
| The tiers | **three tiers, 5s / 10s / 30s** (`[5_000, 10_000, 30_000]`) |
| The retry ceiling | **3 times** (4 delivery attempts counting the first one; settled at the latest 45s after the final result) |
| What each re-delivery recomputes | `isIdle()` (the delivery port asks the parent session whether it is busy every single time) **and** the handle for `ownerSessionId` (a handle registered by a new instance after `/reload` can catch it) |
| Who owns the timer | **the delivery** (`job.notifyRetry`). The clearing function has been split from the watchdog (`clearNotifyRetry` / `clearJobWatchdog`, `clearJobTimers` is nothing but the union of the two): the three sites `settle` / the watchdog firing / `cancel` clear both at once; `session_shutdown` looks only at whether ownership matches and branches by `reason` (`reload` removes nothing, `quit` / `dispose` remove only this one) — **issue #875 S2: it no longer shares one life with the watchdog**. **No timer is started inside the factory** |
| When it stops | delivered (`sent`) ⇒ the remaining tiers are withdrawn; all three tiers exhausted ⇒ hands off, `delivery` stays `failed` |

The `notifyRetries` field on `status.json` is the historical fact of "how many tiers were already queued"
(not a promise of "how many retries are left").

#### Per-session delivery handles + delivery observability (issue #654)

**The scene**: pi-web runs **N sessions inside one Node process**, and the extension factory is called once
per session (pi's `dist/core/extensions/loader.js` caches the factory in a process-level
`extensionCache`, but the `await factory(api)` call site runs once per session). Before the fix this
extension kept the wake machinery and `pi` in a **module-level single slot** ⇒ the session that started
later overwrote the earlier one: **a run dispatched by session A delivered its notification to session B's
`pi` when it settled**, and even "is the parent session busy" (`ctx.isIdle()`) read B's (the branch
decision "the parent session is busy, so degrade to steer" itself read someone else's busy state).

| Surface | Before the fix | Now |
|---|---|---|
| the wake machinery / `pi` | a module-level single slot (the latecomer overwrites) | **factory-scoped locals**, one per session; `createParentWake` in `erix-run-parent-wake.js` depends only on the injected `pi` and on `bindSession(ctx)`, so structurally it cannot deliver to another session |
| the delivery target | always "the session that started last" | the job records `ownerSessionId` (the `ctx.sessionManager.getSessionId()` at the moment of dispatch), and before delivering it looks up **that session's handle** as registered by `createSessionHandleRegistry` in `erix-run-jobs.js` |
| the owner handle is not found | this tier did not exist (it delivered regardless) | `delivery:"orphaned"`, **not delivered to any live session** (a session's `session_shutdown("quit")` removes the handle; `"reload"` keeps it, because the new instance re-registers under the same `sessionId`) |
| no session identity at dispatch time | delivered to the module-level `pi` | `delivery:"no-owner"`, **the target is not guessed** (better to only persist than to deliver to a session that may be unrelated) |

**Delivery facts on disk (defect 2)**: `delivery` / `notifyTargetSessionId` / `notifyError` /
`ownerSessionId` / `ownerSessionError` / `notifyRetries` / `deduped` are all in `jobView` in
`erix-run-jobs.js` ⇒ `action:"status"` / `action:"result"` / `status.json` all expose them, and **the
fields are always present** (before anything was delivered they are `null` / `0`, not missing keys). The
value domain of `delivery` is the five exported as `DELIVERY_VALUES` from `erix-run-jobs.js`:
`sent` / `deduped` / `failed` / `orphaned` / `no-owner`.

`ownerSessionError` (issue #659 cell 5): the verbatim **real exception** raised by `sessionIdOf()` when it
reads the session identity. The old `catch { return undefined }` swallowed it ⇒ a real exception was
silently degraded into `delivery:"no-owner"`, with no explanatory field anywhere on disk. Now the original
text goes into both `ownerSessionError` and `notifyError` (the latter takes it only when the state is
`no-owner` and no other delivery error exists), so "why there was no owner" is readable on disk.

⚠ **The ordering trap (the other half of the same defect)**: the three settle paths (the inner return / the
watchdog firing / `action:"cancel"`) used to **persist first, then deliver**, and the content of
`status.json` is nothing but the projection of `jobView` — adding fields without changing the order means
that at the moment of persistence `delivery` has not been assigned yet, so the disk always shows empty
values (equivalent to not having fixed it). Now it is always **deliver first, then persist**.

**Success determination (defect 3)**: only `delivery === "sent"` records the dedup slot as "delivered";
`false` / a thrown exception / an explicit `failed` all record `failed` and delete the dedup entry, after
which `notifyThenPersist` schedules the next tier of **bounded retries** (see "Bounded retries after a
failed delivery" above).

⚠ **The honest boundary (issue #659 cell 3): `sent` does not mean "delivered".** pi's
`sendMessage` / `sendUserMessage` contract returns `void` (failures are reported through the host's
`runner.emitError` and **never come back to the caller**), so the upper bound of what `sent` can confirm is
only "**the host accepted this call**", **not** "the message really entered the session". Real host
confirmation can only come from the **observation side**: whether `agent_start` really arrived (the
`isPending()` / `rearmIfUnstarted()` loop in `erix-run-parent-wake.js` — if `isPending()` is still true
after `sent`, that means "not confirmed yet"). Only three things can confirm a failure: there is no target
session (`no-owner` / `orphaned`), the handle explicitly refused, or the call threw. Downstream consumers
**may not** consume `sent` as "delivered".

#### Delivery diagnostics in the text the caller will read (issue #665)

The fields above make the delivery facts **readable**, but the session surface stays **silent**: the
notification body exists only when the delivery succeeded, so the three states `failed` / `orphaned` /
`no-owner` leave zero trace in the session and faults can only be inferred by digging through
`status.json`. Now the diagnostics are written into the surface the caller really does read — the
**returned text** of `action:"status"` / `action:"result"` (assembled in one single place:
`formatAsyncResult` in `erix-run-format.js` prints the sentence held by `jobView.deliveryNote` verbatim).

| `delivery` | The sentence in the text |
|---|---|
| `sent` / not attempted yet | **not one sentence is added** (`deliveryNote` is `null`). The normal path gets no noise |
| `failed` | `delivery: failed (<notifyError 根因>, 已重试 N 次)` |
| `orphaned` | `delivery: orphaned (owner 会话 <id> 的句柄查不到，不投给任何存活会话；成因可能是会话已关，也可能只是扩展实例换了（同一个 sessionId 稍后重新登记后会补投一次）)` |
| `no-owner` | `delivery: no-owner (派工时拿不到会话身份；ownerSessionError=<原文>)` |
| `deduped` | `delivery: deduped (本次结算被去重注册表挡下，投递已由同一 run 的另一次结算完成)` |

The rule-shaped wording: **as long as `delivery` is not `sent`, the text must carry an explanatory
sentence**; when it is `sent`, no noise may be added.

⚠ **`orphaned` may not be written as "the owner session is gone" (issue #800)**: "not found in the handle
table" and "the session does not exist" are two different things. Handles are registered by `sessionId`,
while `sessionHandle` exists **once per extension instantiation**; the same `sessionId` can be registered
by two `session_start` events (`/reload`, or the host rebuilding the session under the same id). So a late
`session_shutdown` from the old instance wipes the registration of the **live instance**, while that
session is still running rounds under the same id — the scene on disk was several consecutive
`delivery:"orphaned"` rows with `notifyRetries:3`, while `notifyTargetSessionId` was verbatim the current
session. So that sentence describes only **the mechanism and the facts of that moment**, it does not vouch
for the session's existence (generation still goes through `deliveryNoteText`, without starting a second
hard-coded copy).

##### Taking a handle away needs an owner, and when the owner comes back it must be re-delivered (issue #800)

Three mechanisms; only together do they turn the scene above from "permanently silent" into "visible +
self-healing":

1. **Removing a key carries ownership** (`createSessionHandleRegistry().release(sessionId, handle)`): it
   deletes only when that entry in the table **is** the caller's own handle. A mismatch ⇒ **keep it** (do
   not wipe someone else's registration with `delete`) and count it.
2. **Re-deliver once when the owner comes back** (`requeueOrphaned(ownerSessionId)`, called by
   `session_start` after the handle has been re-registered): `orphaned` only means "the handle could not be
   found at the moment of delivery", and it **does not fix itself** — `session_start` does not replay old
   jobs. It now re-delivers exactly once the jobs under that owner whose `delivery === "orphaned"`
   **or `delivery === "failed"`** (the latter was widened by issue #875 S2: the tier that could not be
   delivered inside the `/reload` window used to have its timer cleared by `shutdown` in the old
   implementation, and `failed` was not in this filter ⇒ nobody picked it up once the new session came
   back) and that have **never been re-delivered**: it goes through the very same `notifyThenPersist`
   chain (not one step of #659's dedup registry is skipped ⇒ **the same `runId` is never delivered
   twice**), so `delivery` changes from `orphaned` / `failed` to `sent`, and `deliveryNote` is recomputed
   as a whole sentence from the structured facts (`sent` gets no noise), not smeared on by hand.
   Only once: if the re-delivery fails again it falls back to the bounded retry chain above, a second loop
   is not started here (`orphanRecoveries` now counts the **combined** number of recovery attempts across
   both `orphaned ∪ failed`; neither the field name nor the upper bound changed).
3. **A late instance may not clear someone else's timers** (`shutdown(ownerSessionId, sessionHandle,
   reason)`): if this owner in the table is now **someone else's** handle ⇒ the session is still alive, and
   not one of those jobs' watchdog or delivery-retry timers is cleared (they are the only path those runs
   have for writing a final result; the symptom of having them removed is that `status.json` stays at
   `running` forever). When ownership does match, branch according to the "timer ownership" below: the
   watchdog is not touched, `reload` removes nothing, anything else removes only the delivery retries.

The counts of these three mechanisms are **always present** (`0` when nothing happened, not a missing key),
and all three `jobView` sites expose them (`action:"status"` / `action:"result"` / `status.json` are one
and the same projection):

| Field | How to read it |
|---|---|
| `handleReleaseRefusals` | under this job's **owner session**, how many times a "remove handle" was blocked by the ownership check. What `0` and `N>0` separate is "the owner really left" versus "an old extension instance showed up late, but it did not wipe a live registration" |
| `orphanRecoveries` / `orphanRecoveredAt` | how many times / when this job was **re-delivered** after being judged `orphaned` **or `failed`** (the latter since issue #875 S2). Holding at the same time as `delivery:"sent"` ⇒ this one was **recovered** (there really was a silent stretch in between), not "delivered on the first try" |
| `shutdownTimerSkips` | how many times a late instance's `session_shutdown` tried to clear this job's timers and was blocked by ownership. It is the direct answer to "why is this job's watchdog still alive" |

⚠ All three counts are facts **of one single moment**: they are copied off the real sources of truth (the
handle registry / the runtime) only when `jobView` is generated, so a session that only reads
`status.json` sees the values **from before the last write** (the same rule as `delivery`, not real-time
values).

**Multiple retries keep only the last one**: the diagnostic sentence is maintained by
`erix-run-jobs.js`, and the way it is written is **body and full sentence stored separately** —
`deliveryNoteText(job)` generates the body from the **structured facts** (`delivery` / `notifyError` /
`notifyRetries` / `ownerSessionError`), and `deliveryNoteSentence` only prepends
`DELIVERY_NOTE_MARKER` in front of it. It is **recomputed** every time a delivery fact changes, so after
the three retry tiers (together with each tier's refresh of the `已重试 N 次` counter) the text always holds
exactly one paragraph, and it is the **last** root cause.

⚠ This used to be "find the marker with `lastIndexOf("delivery:")` in the previous version of the text,
cut off everything after it, then append the new value" — the body contains **external text**
(`notifyError` is the error text handed over by the host / the delivery port, and `notifyErrorOf()` accepts
any non-empty string), so as soon as that text contains `delivery:`, the boundary lands inside the body:
each retry tier nests one more prefix and the tail is truncated tier by tier (three retry tiers pile up
into a triple prefix, issue #670 cell 1). **The marker is not the boundary**: the boundary of a diagnostic
may only come from structured fields.

`jobView.deliveryNote` is in the same family as `delivery` and is **always present** (`null` when nothing
was attempted / when the delivery succeeded, not a missing key), so a session that only reads
`status.json` reads one and the same human sentence. `notifyRetryAt` is still not part of this (that is a
transient key that exists only once a tier has been scheduled).

### 4b. Steer at the turn boundary: `action:"steer"` (issue #753 C2)

After dispatch, you can **add one more sentence to a background run that is still running**:
`erix_run(action:"steer", runId, message)`. This is the extension-side entry point for the
engine-side C1 turn-boundary slot (`capabilities.hooks.nextUserTurn`; see
"Host steer at the turn boundary" in `docs/host-consumer-contract.md`).

**This injects into the inner run, not the parent session.** One sentence to distinguish two things
with similar names but different meanings:

| | Name | Recipient | Mechanism |
|---|---|---|---|
| This section | `action:"steer"` (the `action` value of `erix_run`) | **Inner run** (`runToolLoop` in that background job) | Push into the job's in-memory inbox; the engine takes the head item at a round boundary and appends it as a real `role:"user"` turn |
| [`erix-run-parent-wake.js`](erix-run-parent-wake.js) | `deliverAs:"steer"` (the `sendUserMessage` option in pi) | **Parent session** (the pi session that dispatched the job) | When the parent session is busy, queue the "time to wake up" sentence in its queue (the delivery path for completion notifications) |

Other than the name, they have nothing in common: the recipient, timing and accounting
are different.
Confusing them would turn "change the inner run's approach" into "wake up the parent session."

#### Behaviour (every item is testable)

| Item | Fact | Where it lands |
|---|---|---|
| Enqueue | `message` is pushed into that job's **in-memory FIFO queue** | The `steer` branch of `act()` (`erix-run-jobs.js`) |
| Consume | At each round boundary, only the **head item** is handed over; the rest wait for the next boundary. When the queue is empty, the hook returns `null` | `createSteerHook(job)` |
| Shape in history | The consumed item enters the inner run's history as an **ordinary user turn** (a `kind:"message"` row with `seq`, not a `:control:` row), and is visible to resume | Engine C1 |
| Queue length | `steerPending` is **always present** (`0` when there has been no steer, not a missing key); +1 on enqueue, -1 when taken | `jobView` ⇒ `action:"status"`/`"result"` and on-disk `status.json` (same shape on both surfaces) |
| Injection accounting | `diagnostics.steer = {offered, injected, rejected, lastRound}` (the engine's accounting, passed through **unchanged** by this layer) | Same shape in the synchronous final payload and all three asynchronous surfaces; also in text (`steer=offered:…` / `steer：offered=…`) |
| Progress as corroboration | Enqueue and consume each produce a progress line, but `progressTail` is only a window of the **last 10 lines** (see "Asynchronous dispatch" above): in a multi-round run, later tool output can push this line out (real upstream test: 7 rounds, `injected=1`, and the line is no longer in the final `progressTail`) ⇒ **do not use it as the account**. Use `steerPending` for the queue and `diagnostics.steer` for injection accounting | `job.progress` |
| **Seam into the inner run** | `start()` puts the hook on the **second argument** to `runJob` (`steerHookDeps(job)` ⇒ `opts.nextUserTurn`), and `createAsyncRuntime`'s **default** `runJob` (used when none is injected, and also in production) must forward this key to `runErixRun`'s deps in the same shape as the other optional keys: one missing key silently disables the entire steer channel | The default wrapper in `erix-run-jobs.js`; guarded by the test in `test/examples/erix-run-steer.test.js` that does **not inject `runJob`** and runs the real `runToolLoop` through core's existing deps seam (see "Production seam" below) |

#### Rejection surface: three ways a steer cannot be received, none of them claiming delivery

| Situation | Outcome | Reason |
|---|---|---|
| **Synchronous run (explicit `async:false`)** | This channel is unavailable (as stated in the schema/description) | That tool call is blocking, so nothing can send it a steer concurrently; the gate is "install the hook only when there is an inbox," and the synchronous surface has no job. Since #1144 an omitted `async` is an **asynchronous** dispatch, so this row is not about omitting the parameter |
| Run only on disk (after process restart) | `steer_unavailable` / `reason:"disk-only"` | The inbox and inner run are both in memory; there is no queue to send to on disk (same rule as `cancel` for a run that exists only on disk). To continue, use `resume:<status.json path>` |
| Run has ended (`completed`/`failed`/`aborted`) | `steer_unavailable` / `reason:"settled"` | An ended run has **no next round boundary**; the engine will never ask for `nextUserTurn` again |

All three return immediately without changing the queue by one byte (`steerPending` is unchanged);
when steering is unavailable, the tool result has `isError`. Invalid parameters (missing `runId` /
missing `message` / `message` is empty or whitespace-only) also return immediately as `bad_params`;
they do not become an error payload in the background (the same invalid parameters must not produce
two different shapes on the synchronous and asynchronous paths).

#### Zero behaviour change (why runs without steer are untouched)

- **Synchronous surface: no hook is installed.** `runErixRun` only writes
  `capabilities.hooks.nextUserTurn` when `deps.nextUserTurn` is a function (the same constraint as
  the deliverables gate's "no change when no criterion is declared" — the guard this comparison named is deleted by #1338): without it, the assembled options do not gain
  a single byte, and the final result has no `diagnostics.steer` key.
- A background job is born with its hook (the engine captures it once at the `runToolLoop` entry
  point; installing it later is too late). With no steer, it returns `null` every round ⇒ no line,
  no event, and an account identical byte for byte to a run with no hook (the hard guarantee from
  engine C1; the test in `test/examples/erix-run-steer.test.js` compares the account lines and event
  sequence byte for byte).
- **No new `bin/` dependency** (the "No `bin/` dependency" boundary still holds): the new capability
  uses the existing public `capabilities.hooks.nextUserTurn` surface in `src/`; this layer adds no
  `config.*` leaf and no timeout control (the hook is synchronous).

#### The full account `steerLog`: put into the inbox ≠ consumed (issue #942)

`steerPending` is only a **current count**. After a successful enqueue, if the run reaches a
terminal state before the next round boundary (natural `end_turn` / round limit reached / watchdog
abort / cancellation), that sentence is **silently not injected**—the model has never read it, but
the final surface would show only a bare `steerPending=1`, leaving the reader unable to tell "not
enqueued" from "not consumed." So `jobView` and `status.json` also carry the **full account**
`steerLog`:

- **Shape**: `steerLog = [{ text, at, injected }]`, **always present**
  (`[]` for a job that has never been steered, not a missing key), immediately after `steerPending`.
  `text` is the original
  sentence (not truncated), `at` is the enqueue time, and `injected` records whether the inner run
  took it at a round boundary. `jobView` returns a **shallow copy** of each entry, so callers cannot
  change the internal account.
- **Accounting rule**: on enqueue via `action:"steer"`, append an entry with `injected:false` and
  put the **same object** in both `steerInbox` and `steerLog`. When `createSteerHook` hands over the
  head item, mark the **object returned by** `shift()` as `injected:true`—mark by
  **object identity**, not by guessing that the first uninjected item in `steerLog` is the one taken
  (in an old job, that
  item is not necessarily the one actually returned by `Array.shift`; FIFO guessing could mark the
  wrong one). Do not create a new entry. `steerInbox` is the **pending-consumption queue** (items
  leave when consumed); `steerLog` is the **full account** (append-only)—do not keep a second count
  for the same fact.
- **Same-source invariant** (pinned in `test/examples/erix-run-steer.test.js`):
  `steerPending === steerLog.filter(e => e.injected !== true).length` **always holds**. Two
  diverging numbers are worse than one, so the test pins this equality at every step.
- **One-time ledger reconstruction for old jobs reused across `/reload`**: the job registry lives on
  `Symbol.for`, so after `/reload` old jobs in the same process are **reused**. An old job created
  before the upgrade, with only a raw-string `steerInbox` and **no** `steerLog`, has its strings
  reconstructed as ledger entries, **idempotently and once**, by `ensureSteerLedger` the first time
  an inbox entry point is reached (enqueue via `action:"steer"` /
  `createSteerHook` setup / `jobView`).
  Reconstructed entries have an `at` value of `null` (a one-time cross-version reconstruction;
  **unknown times are not fabricated**) and `injected:false`; the invariant above then holds for old
  jobs too. An old on-disk `status.json` may
  not have a `steerLog` key; the disk view normalizes it to `[]` (the old account is **incomplete**;
  this does not claim that the invariant holds for it).
- **How to tell "put into the inbox ≠ consumed"**: check `steerLog[i].injected`, **not** whether
  there was an error (enqueue itself never returns an error). `injected:false` and no increase in
  `diagnostics.steer.injected` ⇒ the model has not read that sentence. The success text from
  `action:"steer"` and the final status line (when `steerPending>0`) both put this boundary into
  plain language.
- **Cost (body written to disk)**: putting `text` in `status.json` means the **user's original text
  is written to disk**. It is under the caller-provided `sessionDir`, alongside the transcript—**no
  new exposure surface** (same directory, same readers), but the content changes from "a count" to
  "the user's words." For sensitive sessions using `erix_run`, treat `status.json` by the same
  standard as a transcript that keeps the original text.

#### Production seam: default `runJob` must forward `nextUserTurn` key by key (#753 C2)

The hook is not handed directly to the engine; it is a key on the **second argument** to `runJob`.
There is an intermediate translation layer: when `createAsyncRuntime` is not given an injected
`runJob`, it wraps `runErixRun` and translates `opts` into core deps.
**This is the production path** (`erix-run.ts` creates the runtime with only
`registry / sendRegistry / sessionHandles / notify`), and this layer originally forwarded only
`runId` / `resumeTarget` / `signal` / `onProgress`—`nextUserTurn` was dropped in the wrapper.
The failure is silent: `act({action:"steer"})` returns `steerPending:1`, with no error, no missing
artifacts, and a final view still showing the queue, while the inner run was never asked (a real
model endpoint test ended with `steerPending:1` and wrote `STEER-ACK: NONE` in its artifact).

**Why existing tests did not catch it**: every case injected a fake `runJob` (pinning
`start() → runJob`), while the cases running the real `runToolLoop` called `core.runErixRun`
directly and **did not pass through this wrapper** ⇒ the production seam default `runJob` →
`runErixRun` had zero coverage.
There is only one effective guard: **do not inject `runJob`**; use only the existing offline seams
in core (`loadLib` / `loadSlot` / `createProvider` / `createAssembly` / `createStore`) and assert
the **facts** (`steerPending` goes from 1 back to 0, and the sentence really appears as a
`role:"user"`
turn in the request received by the fake provider), not merely that the hook was called.
The reverse proof: remove that forwarding line ⇒ the `steerPending` assertion fails (the actual
value is 1); restore it ⇒ pass, with the final `diagnostics.steer` reporting four numbers:
`offered/injected/rejected/lastRound`. **Optional-key accounting**: `start()` passes five keys
(`signal` / `onProgress` / `runId` / `resumeTarget` / `nextUserTurn`), `sync()` passes three
(`signal` / `onProgress` / `runId: undefined`), and the default wrapper now forwards each one; only
`nextUserTurn` was missing.

### 5. The `timeoutMs` timer belongs to the run level (not inside `execute()`)

After the asynchronous branch returns, the timer must still write the final result as `aborted` and persist
it into `status.json` (otherwise the query side stays at `running` forever). Even if the inner run
**ignores even the abort**, the watchdog pushes the on-disk state to `aborted` when it fires and sends one
notification; when the inner run's real final result arrives afterwards it still **overwrites the persisted
copy** (the four fields are the engine's call) but **does not deliver a second time**.

### 5b. `session_shutdown` closed out by session ownership (issue #658) + timer ownership (issue #875 S2)

`shutdown(ownerSessionId, sessionHandle, reason)` only touches jobs with `job.ownerSessionId === ownerSessionId`.

⚠ **It no longer clears "every timer on this job's lifecycle" (changed by #875 S2)** — those two timers
**belong to different owners**, and the clearing functions have been split into `clearJobWatchdog` /
`clearNotifyRetry` (`clearJobTimers` is nothing but the union of the two, its semantics unchanged verbatim,
and now only three sites still use it: `settle` / the watchdog firing / `action:"cancel"`):

| Timer | Belongs to | Who may remove it |
|---|---|---|
| `job.watchdog` (the run-level watchdog) | **the run** | only `settle` / firing / `action:"cancel"`. `session_shutdown` **does not touch it regardless of `reason`**: the session may be gone while the run is still running, and removing it means no path ever writes a final result again ⇒ `status.json` stays at `running` forever; after the first cut of #875 this weighs even more (stuck at `running` ⇒ `isActive()` is always true ⇒ the session is never reclaimed) |
| `job.notifyRetry` (delivery retries) | **the delivery** | `settle` / firing / `cancel` / `session_shutdown`. **But `reason === "reload"` does not remove it**: the session is still there, the new instance re-registers the handle under the same `sessionId`, and that tier can still be delivered when it fires; `quit` / `dispose` do remove it, after which `requeueOrphaned` (which now also takes `failed`) re-delivers on the next `session_start` |

`reason` is `shutdown`'s **third parameter**, and `erix-run.ts` reads `reason` **before calling it** (the old
implementation called `shutdown` first and read `reason` afterwards ⇒ even `reload` took the "clear
everything" path, and that is half of the root cause of "`/reload` wiped the notification retries while the
recovery loop only re-delivered `orphaned` ⇒ one `failed` job stayed permanently silent").

Before the fix two traps were stacked: `shutdown()` hung off the **process-level runtime singleton** with a
**`shutDown` latch that was never reset**, and it iterated `registry.list()` (**every job in the process**,
regardless of session). So any session pressing `/new` · `/resume` · `/reload` · exit removed, in one shot,
the timeout watchdogs of **every running run in the whole process** — those runs' real timeouts neither
wrote `aborted` nor delivered, and `status.json` stayed at `running` permanently (a false fact).

| Item | Treatment |
|---|---|
| the one-shot `shutDown` latch | **removed**. Clearing what your own session owns is idempotent anyway (the second time there is nothing to clear ⇒ returns `false`), no latch is needed to guard re-entry |
| what the return value accounts for | "whether this call **really removed** a delivery retry". `reload` is always `false`; a running run (holding only the watchdog) is also `false` — `false` does not mean "this function did nothing", it means "there is no timer there that belongs to the session" |
| jobs without an `ownerSessionId` (the `delivery:"no-owner"` family) | **they belong to no session ⇒ not touched** (an empty / missing owner passed in returns `false` straight away). Their timers are closed out only by their own `settle` / watchdog firing / `action:"cancel"` |
| a run that is still running | **still not aborted** (a run in the same process is governed by the fact that the process is alive; wiping someone else's live work is not cleanup) |

### 5c. Resume coordinates live at the **top level** of `status.json` too (issue #659 cell 6)

`jobView` used to have only the top-level `resumable` (a boolean), the coordinates lived only inside
`diagnostics.resume`. Another session reading only `status.json` had to dig them out of the nesting, or
assemble `<sessionDir>/<runId>.jsonl` itself. Now the top level has `resume` too, in the same family as
`delivery` (always present; before there is a final result it is `null` = "there is no coordinate fact yet",
not "resume is impossible"), and its value is **sourced from the same place** as `resumable` (both come from
core's `resumeFactsOf` persisted through `buildSuccessPayload` into `diagnostics.resume`), so it is
impossible for one to say "resumable" while the other says "no coordinate".

### 6. Limits (hard-coded, do not guess)

- **The background run shares the process with the extension**: a pi process exit / an extension `/reload`
  kills it (`status.json` only keeps the last known state, and **it does not resume automatically**). ⚠ This
  is **not** what `pi-subagents` does: upstream `spawn`s an independent runner process for **every**
  background run (in the upstream `pi-subagents` repository, `pi-subagents:src/runs/background/async-execution.js:4`
  imports `spawn`, its `spawnRunner` is defined at that repository's `:385` and really called at `:484`,
  with call sites at `:1255` / `:1800` — all four line numbers belong to that repository, this repository
  has no such file; writing the path with the `pi-subagents:` prefix is precisely the declaration "this is
  not a path of this repository", the convention is in `AGENTS.md`).
  So "same process + no child process / IPC" is **this ticket's own choice**, not following upstream — the
  reason and the price are in `docs/research/2026-10-13-pi-subagents-async-attribution.md` §6 (what used to
  stand here, "`pi-subagents` does not spawn a child process per subtask either (the single `spawnSync` in
  the whole repository is at `herdr-pi-bridge.js:1`)", was false, corrected by #269: upstream has about ten
  `spawnSync` sites, but they are all git / ssh helper calls, unrelated to running subtasks).
- **A background run does not resume itself**: a pi process exit / an extension `/reload` kills it, and only
  the last known state stays on disk. But as long as `sessionDir` was given, `status.json` is on disk, and
  afterwards you can continue from the ledger with `resume:<that status.json path>` (#207 R2, see
  "Resume: resume" below) — a **manual** resume, not an automatic reconnection.
- The in-memory registry **does not survive a process restart**; if you want it queryable across `/reload`
  you must pass `sessionDir`.
- **Timers belong to the run / the delivery, not to the session (issue #875 S2, the same rule as §5b
  above)**: `session_shutdown` cannot touch the run-level watchdog — **the session is gone while the run is
  still running (same process) ⇒ when it fires it still writes `aborted` and persists it**, `status.json` no
  longer stays at `running`; the delivery retries are **kept wholesale** when `reason === "reload"` (once the
  new instance re-registers the handle under the same `sessionId`, that tier can still deliver the final
  result when it fires), the other reasons (`quit` / `dispose`) remove them, after which `requeueOrphaned`
  re-delivers on the next `session_start` — that filter now **also takes `delivery:"failed"`** (the old
  implementation only took `orphaned`, and the tier that cannot be delivered inside the `/reload` window is
  recorded as exactly `failed` ⇒ neither side picks it up ⇒ permanent silence).
- With `async:true`, the `signal` of the dispatching tool call itself is **not** attached to the background
  run (it becomes invalid as soon as `execute()` returns); the cancellation channel of a background run is
  `action:"cancel"`.
- `executionMode: "sequential"` is unchanged: while a **synchronous** `erix_run` is running,
  `action:"status"` queues behind it.
- **pi-web reclaims sessions after idle, and a background run "does not count as running" from the session's
  point of view (issue #875, three facts spelled out verbatim)**:
  1. **The reclamation mechanism**: pi-web runs **N sessions in one Node process**, reclaims once it has been
     idle for `PI_WEB_IDLE_TIMEOUT_MS` (default 10 minutes), the criterion being
     `isRunning() || hasActiveProvider({sessionId, sessionFile})`. A background `erix_run` **does not count
     as running** from the session's point of view (the dispatching tool call returned long ago), so not
     declaring it means it is reclaimed for sure — the final notification can then only record
     `delivery:"orphaned"`, and it waits until the user next opens the session (`session_start` →
     `requeueOrphaned`) to be re-delivered once (measured on disk: late by 44 minutes / 867 minutes).
  2. **This extension now declares liveness** (`erix-run-liveness.js` registers one provider with the host's
     `globalThis[Symbol.for("@agegr/pi-web/session-liveness/v1")]`): while it still has `queued` / `running`
     jobs under its name, **or** delivery retries that have not gone out (`job.notifyRetry`, the 5/10/30
     second window), **or** a wake still owed to a round (`isPending()`), the host will not treat it as
     idle-reclaimable; only when all three fail does it let go. The lease is created at `session_start` and
     released at `session_shutdown` **regardless of reason** (including `reload`, which is deliberately
     **opposite** to the handle table's "reload does not remove" rule, the reason is in the comment at
     `erix-run.ts`). When the registry is absent (pi CLI / an older pi-web) the whole channel degrades to
     today's behaviour, it does not throw and does not build its own table.
  3. **Residual (not fixed by this cut)**: the `session_shutdown` event **does not carry a session id**, so
     event-level ownership is impossible (the lease can only be bound to that one registration at the
     factory, one notch weaker than the handle table's `sessionId` key); `exec` **does not consume the abort
     signal**, so "the watchdog wrote `aborted`" ≠ "the underlying command has stopped" (see "Cancellation
     and timeout" above) — declaring liveness only guarantees "the session is still alive and the
     notification can be delivered", it will not resurrect an already dead host process.

### Non-blocking measurement (real extension + real model + real relay)

Load the modified `erix-run.ts` with pi's own extension loader (`dist/core/extensions/loader.js`) and call
the real `execute()` (`ERIX_AGENT_LIB=/tmp/wt-234`, `sessionDir=/tmp/234-e2e`, `maxRounds 8`; **only
`pi.sendMessage` / `pi.sendUserMessage` are stubs**, used to record the call time and the arguments):

| Time | Event |
|---|---|
| `T+1004ms` `04:31:06.029Z` | `execute(async:true)` called |
| `T+1009ms` `04:31:06.034Z` | **execute has already returned (a difference of 5ms)**, the handle is in hand |
| `T+1060ms` | meanwhile one unrelated piece of work is completed (read package.json + `readdir src` + run `node` once), 51ms in total |
| `T+1081ms … T+9086ms` | five `action:"status"` polls, all `running` (the inner run is running in the background) |
| `T+9385ms` `04:31:14.410Z` | the completion notification arrives: `pi.sendMessage(…, {triggerTurn:false})` + `pi.sendUserMessage("erix_run updates above.", {deliverAs:"steer"})` |
| `T+11088ms` | `action:"result"` returns the four fields: `end_turn` / `rounds=3` / `truncated=false` / `↑10992↓440`, both `artifacts` paths are on disk |

In the same round: flip `isIdle()` to `false` and dispatch one more order → only
`pi.sendMessage(…, {triggerTurn:true})` is seen, **no steer queued** (the busy branch); a third dispatch is
cancelled with `action:"cancel"` 2.5s later → the final result is `{"reason":"aborted","partial":true}` and
`status.json` moves to `aborted` at the same time. The total event count is 4 (the third completion
notification lands inside the pending window → steer is not queued a second time; the late real final result
is blocked by the dedup registry → no second delivery).

⚠ **The honest boundary**: the table above was produced inside a script harness (real loader + real
`execute()` + a real model run, but pi's transport layer is a stub). What it proves is "the extension really
called `pi.sendMessage` / `pi.sendUserMessage` with the correct arguments", it **does not prove that the
parent session was really woken**. Later a real pi process (`--mode rpc`) was run once; the answer to that
question is item 6 below (measured).
The busy branch and the pending window are still **verified at unit-stub level**.

### Real-process rpc e2e (#237 recheck: wake still works + `auto_retry` is gone)

The harness above stubbed pi's transport layer, so "whether it can really wake after settle" counted as
unmeasured at the time. How it really runs: a real `pi --mode rpc` long-lived process + the real extension
(the work tree's `examples/pi-extension/index.ts`) + a real model run, with the script and the event-stream
archive in `docs/tasks/active/261010-13-erix-run-async/` (`e2e-wake.mjs` / `e2e-wake-events.txt`). The key
timestamps of this round (after #237 was fixed):

| Time | Event |
|---|---|
| `T+001218ms` | the outer `prompt` is accepted, `agent_start` (the first round) |
| `T+007415ms` → `T+007427ms` | the first `erix_run` call is rejected by the schema (the model passed `action:""`, the enum does not accept an empty string), a Validation error returned on the spot |
| `T+010210ms` → `T+010299ms` | the second call (with no `action` passed) **returned a handle after 89ms of tool execution** (the main session was not blocked by the 4-round inner run) |
| `T+013955ms` | **the first round's `agent_end` (settle)**, at that moment the disk still says `running/rounds=0` |
| `T+025992ms` | **`agent_start` (the second round = woken up)**, `12_037ms` after settle |
| `T+027957ms` | the second round itself calls `erix_run(action:"result", runId=…)` to fetch the final result |
| `T+030012ms` | the inner `status.json` moves from `running` to `completed/rounds=4` |
| `T+034255ms` | the second round's `agent_end` (it read `termination=end_turn`) |

Across the whole run the number of `auto_retry` events is **0** (the #234 version already had one
`auto_retry_start` at `T+004759ms`, `errorMessage="Converting circular structure to JSON"`, occupying one
`agent_start`/`agent_end` pair). That is the direct evidence that the `details` serializability problem is
fixed.
Boundaries: **the above was verified under `--mode rpc`** (no UI, the event stream can be read directly);
**the interactive TUI presentation layer was not verified verbatim** (message rendering, the display effect
of `customType:"erix-run-notify"`). Also: when running the work tree's extension add `--no-extensions` (it
only turns off auto-discovery, an explicit `--extension` still takes effect), otherwise the installed copy is
loaded too and two `erix_run` tools with the same name make pi exit immediately.
