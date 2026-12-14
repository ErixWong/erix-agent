# erix_run — pi extension (pi schedules erix to fix code)
> Chinese version: [README_cn.md](README_cn.md).

**Embed erix-agent's `runToolLoop` as a native pi tool**: pi (the human-collaboration side) hands a
self-contained coding subtask to erix (the unattended headless runtime), erix runs a complete
multi-round tool loop in the given directory (reading and writing files, executing commands,
compacting context), and hands the outcome back to the pi model as a structured payload.

This is the concrete shape of "pi = interactive agent, erix = headless agent, complementary rather
than competing" (see `AGENTS.md` §1 at the repository root): **pi owns orchestration and the
human interface, erix owns one complete unattended execution**.

## Files

| File | Purpose |
|---|---|
| `erix-run.ts` | the pi extension itself: `defineTool` registers `erix_run`, the parameter schema, the routing split (synchronous / asynchronous dispatch / `action` queries), the progress channel (`onUpdate`), completion-notification delivery and the lifecycle wiring. **The result shape is not here** (→ `erix-run-format.js`) |
| `erix-run-core.js` | pure logic: library loading, configuration assembly, `runToolLoop` option assembly, events → progress, final payload assembly. **Does not import pi**, testable with `node --test`. The final guard switch and the **ledger read port** (`readLedgerEvidence` / `deps.finalGuardLedger`, #797) live in this layer; the predicate itself does not |
| `erix-run-format.js` | **the result-shape layer (issue #237)**: `outcome` / synchronous payload → `AgentToolResult` (`content` / `details` / `structuredContent` / `isError` / `usage`). Assembles `details` per `kind` and puts only plain data in it; the rule **`details` must be JSON-serializable** is guaranteed here. Likewise **does not import pi**, testable with `node --test` |
| `erix-run-jobs.js` | **the asynchronous execution layer (issue #234)**: job registry + `status.json` persistence (atomic write via tmp + rename, with a `deps` injection seam for write failures, #237 R4) + the handle returned immediately + the `action` surface (`status`/`result`/`list`/`cancel`) + run-level timeout watchdog + completion-delivery dedup registry + wake policy. Likewise **does not import pi** |
| `erix-run-final-guard.js` | **#314: the predicate layer of the final guard** (zero dependencies: does not import `src/**`, does not read configuration, does not touch the network): existence of the four sections, **anchor provenance** (from #797 on: the evidence surface = **the survival window ∪ this run's ledger**, see "Evidence surface" below), ratio reminders, the cost counter `tally`, `summarizeFinalGuard` (including the evidence-surface tail). The switch and the pass-through live in `erix-run-core.js` |
| `erix-run-parent-wake.js` | the two branches that wake the parent session (idle: really fires / busy: appends and queues with `deliverAs:"steer"`) + the `WAKE_PENDING_MS` pending window + a `Symbol.for` WeakMap (survives `/reload`). Compared **branch by branch** against `pi-subagents`' `src/shared/parent-wake.js` (46 lines in total, the branch structure corresponds one-to-one, plus one extra test-only `peekReservation`), **does not import pi** |
| `erix-run-liveness.js` | **#875: declares session liveness to pi-web** (`globalThis[Symbol.for("@agegr/pi-web/session-liveness/v1")]`) — the host decides idle reclamation by `isRunning() \|\| hasActiveProvider({sessionId, sessionFile})`, and a background run **does not count as running** from the session's point of view, so not declaring it means it is reclaimed for sure (the final notification can then only record `delivery:"orphaned"`). The returned `release` is **idempotent** and **bound to a single registration** (it reads no mutable session id ⇒ a late event cannot release a later registrant's lease); **when the registry is absent (pi CLI / an older pi-web) it degrades to today's behaviour** (`{registered:false, release:noop}`, does not throw, does not build its own table). The criterion = jobs in `ACTIVE_JOB_STATUSES` ∪ jobs that still have delivery retries pending (`sessionHasLiveWork`), and there is exactly one definition of it. **Does not import pi**, testable with `node --test` |
| `index.ts` | entry point for the directory form (pi loads "a subdirectory containing `index.ts`" as one extension) |
| `../../test/examples/erix-run-core.test.js` | core unit tests (fake provider / injected fake lib, fully offline); **H1–H6 of #797** are the host-side cells for "evidence surface = survival window ∪ ledger" (a pre-seeded pre-fold evidence row ⇒ `verified`; **the same fixture with only the ledger fallback switched off ⇒ red again**; 0 hits in the ledger ⇒ `not_in_ledger`; no fold row / a failed read ⇒ verbatim back to today's behaviour; default off ⇒ not a single read port is built) |
| `erix-run-final-guard.test.mjs` | **#314: unit tests for the predicate layer** (existence of the four sections / anchor provenance / ratio reminders / cost counting / `summarizeFinalGuard`); **P1–P6 of #797** pin the evidence-surface fallback: only in the ledger ⇒ `accept` and record `source:"ledger"` / `round` / `survivesLastCompaction`, found in neither place ⇒ `notInLedger`, an incomplete ledger ⇒ **you may not conclude 0 hits**, no `ledger` supplied ⇒ the verdict and the return shape stay exactly as they are today |
| `../../test/examples/erix-run-async.test.js` | **#234 unit tests for the asynchronous surface**: immediate return, the `status`→`result` lifecycle, `cancel` ending as `aborted`, `status.json` persistence and the fallback that reads from disk across `/reload`, the dedup registry, the two parent-wake branches + the pending window + reload safety, the run-level watchdog, the `quiet` wake policy; **#276's eight cases** pin "the asynchronous final view covers every field of the synchronous result" (the field table is derived from the core payload constructor, `UNPROJECTED_SYNC_FIELDS` is always empty, `result`/`status`/`status.json` are shaped identically in all three places, the zero-value shape of a non-final job, and the handle/summary subsets are pinned down); **#654's seven cases** isolate delivery handles and delivery observability per session; **#658/#875** one case pins that `shutdown` is closed out by session ownership **and the watchdog belongs to the run** (A's `session_shutdown` touches none of B's timers, and A's own watchdog is not removed even by `quit` ⇒ when it fires it still writes `aborted`); **#875 S2's three cells** (the primary criterion) pin timer ownership: `reload` removes not a single timer **and that tier really delivers `sent`**, `quit` removes only the delivery retries **and the watchdog left behind really writes `aborted` into `status.json`**, `requeueOrphaned` now also takes `failed` **and is still bounded by "re-deliver only once"**; **#659** eight cases pin the bounded retries (a fake clock advancing the three tiers) / the compensation loop of `isPending()` (`agent_end` and `session_start`) / the upper bound on `sent` / the failure facts inside the reload window / the root cause of `no-owner` / the top-level `resume` coordinates |
| `../../test/examples/erix-run-liveness.test.js` | **#875 unit tests for the session-liveness declaration** (fully offline): the fake registry **copies the validation and bookkeeping rules of the host's 0.13.0 `pi-web:lib/session-liveness.ts`** (`name` / `sessionId` / `sessionFile` non-empty, `isActive` a function, throws if any of them fails; providers are keyed by `Symbol(name)`; `release` is idempotent), and **additionally** blocks once more with this layer's own stricter `name` literal (`^[A-Za-z0-9_-]{1,64}$`) — the host's `register` **only checks non-emptiness**, and that regex is a `HOLDER_PATTERN` used elsewhere in the host, not a provider-name check; 14 cells pin "normal registration / idempotent release / a late release cannot touch a later registrant's lease / no table is built when the registry is absent / `version !== 1` is treated as absent / bad parameters never bother the host / a host exception is not degraded into an exception / an empty `sessionFile` may not be passed / the `notifyRetry` window also counts as live work / multi-session isolation" |
| `../../test/examples/pi-web-liveness-contract.test.js` | **#875 contract test: the host's real code as the reference** (the previous ticket's fake registry was written by **hand-copying the host's rules**, so it proves "I copied it correctly" rather than "the host really decides this way" — if both sides are wrong in the same way that is self-certification). The reference is `fixtures/pi-web-session-liveness-e533d9b3.ts` (it lives in **the root `fixtures/`**, not in `test/fixtures/`: a bare `node --test` run treats every file under `test/` as a test file and burns a cell for nothing, and that is exactly the category the static guard "no support files under test/ that get collected and executed" is meant to block): a **verbatim copy** of the host's `pi-web:lib/session-liveness.ts` at `e533d9b3` (not one byte changed), with the capture point and sha256 recorded in the `_meta` of the same-named `.json`, captured on the spot by `fixtures/capture-pi-web-liveness-875.mjs` (hard checks: host HEAD == capture point, clean work tree, source readable) — that `.ts` has zero imports and the host's `getRegistry()` runs at **module top level**, so the moment it is `import()`ed it hangs the registry on `globalThis[Symbol.for("@agegr/pi-web/session-liveness/v1")]` by itself; so there is **no fake registry** here, and `beforeEach` does not delete that key either (delete it and the host will not rebuild it); 9 cells pin "fixture bytes == the registered sha256, the registry key we copied == the constant the host exports, our read port recognises exactly that real table / really registers / our `sessionHasLiveWork` is consumed by the host's real implementation and turns false as job states change / the `notifyRetry` window also counts as live / `release` takes effect and is idempotent / multi-session isolation / the `sessionFile` matching dimension really reaches the host / bad parameters are kept outside by the up-front validation (first proving on the spot that the host's `validateProvider` really does `throw` for an empty `sessionId` / a non-function `isActive`; plus a discriminator that **writes into nothing of the host's** — the host only checks `name` for non-emptiness (it accepts a provider name containing a space), while `^[A-Za-z0-9_-]{1,64}$` is added by this layer, so this cell can only go red if this layer's name check broke; a control group with a legal `name`, and "the host really accepts provider names containing spaces" measured through the registration port the host itself exports) / when the host's `isActive` throws, the session is kept fail-safe (and requiring that it really recorded that log line)" — **file-level skip gate**: when the runtime lacks type-stripping the whole file registers **one** skip (not 9, otherwise the whole set would blow past the registered skip ceiling), and when it is supported all 9 cells run and `# skipped 0` (both readings are measured) |
| `../../test/examples/erix-run-core.smoke.test.js` | real-machine smoke test (one real relay call, skipped by default) |
| `../../test/examples/erix-run-pi-load.test.js` | loads the `.ts` with **pi's own loader** (jiti + virtual modules), asserting that registration succeeds and that the failure paths do not throw; since #237 it also takes the **real `execute()`** and serialises the `details` of every return path once through |
| `../../test/examples/erix-run-resume.test.js` | **#207 R2 unit tests for resume**: the first run stops at `max_rounds_cap` ⇒ the second continues from the ledger (history / round numbers / ledger are not reset), a pure resume appends no user turn, the three coordinate forms (transcript / `runId`+`sessionDir` / `status.json`) point at the same ledger, explicit errors for a coordinate that does not exist / an empty ledger / a broken `status.json`, `bad_params` shape validation, and the asynchronous surface's "`status.json` is the resume coordinate + the job keeps the original `runId`" |
| `../../test/examples/erix-run-details.test.js` | **#237 R2: `details` must be JSON-serializable**. For `started` / `status` / `result` / `list` / `cancel` / `unknown-run` / `error` / `crashed` + **the synchronous final result**, one by one it asserts that `JSON.stringify(details)` does not throw, that `content[0].text` is non-empty, and that `details` contains only plain data (+#276: even when the view carries nested `diagnostics`/`verification`, `detailsDropped` is still not triggered, and the text surface of a failed final result must name `termination.errorCode`) (no functions / timers / promises / reference cycles), and it pins down the key set of every `kind` |
| `../../test/examples/plain-data.js` | the test-side **independently implemented** "live object" scanner and `assertMachineReadableResult` (a guard that deliberately does not read back the production code, otherwise both sides being wrong together would be self-certification) |
| `erix-run-e2e.test.mjs` | this directory's **real-model-endpoint e2e** (only runs with `ERIX_E2E_MODEL=1`; while the gate is closed it always skips; if the gate is open but the configuration/credentials/endpoint are unavailable it goes **red**): the final four fields of a real run + the new transcript shape + progress lines carrying durations (`#284/#285`), `verification` no longer being `skipped` after an explicit `finalGuard` (`#314`), and a **`#654` multi-session** cell — the same extension factory is called once per session for sessions A/B, and **both sessions are registered first (A first, then B) before dispatching** (#670 cell 2: the registration order is fixed before dispatch ⇒ the false-green window of "the run is faster than B" structurally does not exist), asserting that the completion notification returns only to A (`notifyTargetSessionId` / `delivery:"sent"` / B's inbox is empty / `delivery`, `notifyTargetSessionId` and `deliveryNote` are always present in `status.json`). There is also a section that **always runs and never touches the network**: deterministic regressions (how `formatLoopEvent` reads durations, the window accounting of `#373`, the option-name gate, and the **shape self-proof** of the multi-session cell: under zero-latency settlement "take the last registered handle" and "look up by owner" remain distinguishable) |

## Installation

pi's extension directories are `~/.pi/agent/extensions/` (user level) or `.pi/extensions/` inside a
project. An extension needs **its files kept together** (`erix-run.ts` does
`import "./erix-run-core.js"`), so install it by directory:

```bash
# 方式 A：软链整个目录（开发期最省事，改代码后 /reload 即生效）
mkdir -p ~/.pi/agent/extensions
ln -s "$(pwd)/examples/pi-extension" ~/.pi/agent/extensions/erix-run

# 方式 B：整目录拷走（发版后）
cp -r examples/pi-extension ~/.pi/agent/extensions/erix-run
```

The directory contains `index.ts`, so pi loads the whole directory as **one** extension (it does not
load `erix-run.ts` a second time).

During development you can also point at the file directly without installing anything:

```bash
pi --extension ./examples/pi-extension/erix-run.ts
```

> **Why `.ts` works inside pi**: pi loads extensions with jiti and injects
> `@earendil-works/pi-coding-agent` / `@earendil-works/pi-ai` / `typebox` as virtual modules
> (`dist/core/extensions/virtual-modules.js`). This repository has zero dependencies, and these
> package names do not exist in the repository at all, so a plain
> `node -e "import('./erix-run.ts')"` fails with
> `ERR_MODULE_NOT_FOUND: Cannot find package '@earendil-works/pi-ai'`.
> Both offline loading paths have been measured:
> ① **the real loader** (`test/examples/erix-run-pi-load.test.js`, using pi's own
> `dist/core/extensions/loader.js`, runs only if pi is installed);
> ② **Node's built-in type stripping + a `module.register` resolve hook** (the #654 section of
> `test/examples/erix-run-async.test.js`): the three bare package names above are resolved to three
> stub lines, so `import()` can load **the same** extension module, and several fake pis each run the
> factory once and each emit one `session_start` — the "multi-session host" defect can only be
> reproduced offline this way (pi's loader does not let you replace `pi`).

### Making the extension find the erix-agent library

The inner run needs `runToolLoop` / `createOpenAIProvider` / `createJsonFileModelConfigProvider` /
`createMemoryTranscriptStore` (plus `createFileTranscriptStore` if you want persistence), and the
built-in tool assembly `bin/tools.js`. The load order (hard-coded in core):

1. **`ERIX_AGENT_LIB`** points at a checkout of this repository: a directory (`src/index.js` is
   appended automatically) or `src/index.js` directly.
   ```bash
   export ERIX_AGENT_LIB=~/projects/erix-llm-kit          # 或 .../erix-llm-kit/src/index.js
   ```
   When the path it points at cannot be found, or the entry point lacks a required export, it
   reports `lib_missing` and writes "which sources were tried and why each one failed" into the
   error message (without crashing pi).
2. **the bare package name `erix-agent`** (after the release + `npm i -g erix-agent`, or after
   placing a `package.json` next to pi's extension directory). In that case the package root is
   derived backwards from `import.meta.resolve("erix-agent")`, and `<pkgRoot>/bin/tools.js` is then
   loaded directly through a `file://` URL.

After the release `ERIX_AGENT_LIB` can be omitted; before the release it is **required**.

## Parameters

| Parameter | Required | Default | Description |
|---|---|---|---|
| `task` | required to dispatch | — | The **self-contained** task description handed to the inner run. The inner run cannot see this pi session's history, so any context it needs must be written into `task`. ⚠ Since #234 it is **no longer hard required** at the schema layer (query calls such as `action:"status"` do not carry it); requiredness is now guarded at runtime: if it is missing you get `ok:false` + `error.code:"bad_params"` on the spot |
| `cwd` | required to dispatch | — | The inner working directory; it must be **an existing absolute path** (only the `~/` prefix is recognised: `~/x` → `<home>/x`; `~\x` / `~x` are left as they are, see the ⚠ below). A relative path is judged `bad_params` outright |
| `maxRounds` | | `8` | Round budget of the inner tool loop (1..100). **≥16 switches judge on automatically** (the same policy as `bin/cli.js`; `ERIX_NO_REFLECTION=1` turns it off) |
| `strategy` | | engine default | **A flat option that has been deleted** (#261127-12 removed the name form): passing it neither parses nor forwards it. The engine default is the built-in `fold-llm` (the default summarizer is injected), so compaction is not switched off because of this; the mechanical strategy (zero LLM) still exists inside the engine in object form, but this extension no longer exposes it by name. See "Compaction strategy selection" in `docs/host-consumer-contract.md` |
| `timeoutMs` | | `600000` (10 minutes) | Hard timeout, 1000..21600000. When it fires the inner run is `abort`ed and the return carries `timeout: true` |
| `model` | | the model in the slot | Overrides the model name in `slots.default` (endpoint / apiKey still come from that slot) |
| `sessionDir` | | no persistence | **The directory where run artifacts are persisted** (absolute path, only the `~/` prefix is expanded; created recursively if it does not exist). When given, the inner transcript is written to `<sessionDir>/<runId>.jsonl` and the judge decisions to `<sessionDir>/outputs/<runId>/judge.log`, and the real paths are reported in the return's `artifacts`. A bad directory (points at a file / not writable) is normalised into a `bad_params` final result |
| `transcript` | | — | A synonym for `sessionDir`: `"file"` → the default directory `~/.erix/transcripts`; any other non-empty string is treated as a directory path; `"memory"` / `"none"` / `"off"` → explicitly no persistence. When both are given, `sessionDir` wins |
| `maxExtensions` | | engine default `2` | Extension-round ceiling, landing on the engine's `reflection.maxExtensions` (from #498 S6 the assembly location is `config.run.reflection`, see "Parameters ⇒ where they land in the engine options" below). **`0` is a valid value = extension rounds off** (the engine side checks `>= 0`, so this layer must not gate it on "positive integer"). Illegal values (negative / fractional / non-numeric / >1000) go to `bad_params` |
| `maxRoundsCap` | | engine default `256` | Total-round hard ceiling after extension, landing on `reflection.maxRoundsCap` (positive integer; the engine raises it to no less than `maxRounds`). Upper bound 100000 |
| `extensionStep` | | engine default `max(8, ⌊maxRounds/2⌋)` | Rounds added per extension, landing on `reflection.extensionStep` (positive integer, upper bound 10000) |
| `finalGuard` | | **`false`** | **#314: the final guard switch. `true` = hand the `finalGuard` callback to `runToolLoop`** (from #498 S6 its canonical home is `capabilities.hooks.finalGuard`); only then can the final `verification` be `verified`; default off ⇒ the options handed over do not even contain that key (it is not written as `undefined`), and `verification` is always `skipped`. Only real booleans are accepted: `"true"` / `1` go to `bad_params` (see "Final guard finalGuard" below) |
| `finalGuardTimeoutMs` | | `10000` | Wait ceiling for a single guard attempt (200..600000); **only meaningful with `finalGuard: true`**, passing it without the guard enabled ⇒ `bad_params`. **It does not rely on the engine's default 30000** — see pitfall ① below. ⚠ It is **at the same time** the deliverable-check timeout (the engine reuses the same knob and adds no new configuration): the worst-case wait of one attempt = number of checks × that ceiling + the guard ceiling |
| `requireDeliverable` | | **`false`** | **#391: machine deliverable criteria (the named switch).** When `true` one disk-fact criterion is enabled — "every path this run declared with a write tool must really be on disk at wrap-up" (it reads the raw paths of `fileWrites`, not the 40-code-point digests). The criterion runs **before** the guard: the guard says `accept` but the criterion did not pass ⇒ `verification.status = "unverified"` + `reason: "deliverables_failed"` (machine evidence overrides the guard's opinion), and `termination.reason` is unchanged. **Must be used together with `finalGuard: true`** (the criterion is a gate that blocks `accept`; without a guard there is no gate; enabling it alone is `bad_params`, it does not spin idly in silence). Only real booleans. The criterion itself reuses `createDeliverableChecks()` from `bin/final-guard.js`; **this tool does not open host-defined `check` functions** — passing functions across the extension boundary is unsafe (both pi's extension-loading surface and `details`/`structuredContent` require plain data), so this offers only the "use it or not" named switch and does not let you stuff a predicate in. ⚠ **What it judges is "what you said you would write is still on disk"; when the model declares nothing the empty set is vacuously true ⇒ even with not a single tool call you can get `verified`** (measured in the #391 follow-up); for "this run must deliver report.md" use `deliverablePaths` (see "The two semantics of deliverable criteria" below) |
| `deliverablePaths` | | — | **#391: named deliverable criteria (`string[]`, 1..20 entries).** Each entry is one criterion: **this file, which the task must deliver**, must be on disk at wrap-up. Compared with `requireDeliverable` these are **two different semantics** (not a refinement of the same switch; see "The two semantics of deliverable criteria" below): this one does not read what the model said, only the list you declared ⇒ even if the model called no tool at all it still fails. Relative paths are resolved against this run's `cwd` (the engine does not join; it puts the `cwd` the host passed into the payload verbatim); absolute paths need no `cwd`. Not an array / empty string / empty array / more than 20 entries / duplicate paths ⇒ `bad_params` (**blocked on the host side**, without waiting for the engine's `TypeError`); **must be used together with `finalGuard: true`**. Cost: every criterion adds one more `finalGuardTimeoutMs` to the ceiling of each attempt |
| `judgeDoneAdvisory` | | **`false`** | **The pass-through port for the engine's `reflection.judgeDoneAdvisory` (#322).** `true` = when the mid-run governance layer (judge) decides "the goal has been achieved", its review remark is handed to the inner model as **one ordinary user text message** at the next safe point (so the model can learn "why it is said to be finished"). **That is a soft hint, not a hard stop**: it does not interrupt the current round, does not block tool calls, does not wrap up early, and `termination.reason` is not changed by it either (the model going on working after receiving it is allowed). Only real booleans: `"true"` / `1` go to `bad_params`; **if you do not pass it, nothing is sent** (the engine default is `false`, this layer does not invent a default for it). It shares one judge gate with the three extension-round parameters; when it did not take effect, `diagnostics.reflection.judgeDoneAdvisory` says so (see the ⚠ below) |
| `async` | | `false` | **#234: `true` = dispatching returns a handle immediately** (the main session is not blocked); the inner run keeps running in the background in the same process, and the final result comes back to this session through a notification. The default `false` = the existing synchronous semantics, unchanged verbatim. Handle shape: `{runId, status:"running", cwd, model, maxRounds, timeoutMs, sessionDir, statusPath, quiet}` |
| `quiet` | | `false` | Only meaningful with `async:true`: a **successful completion does not wake** the parent session (only `status.json` is written); failure / abort still wake it. Use it when dispatching a batch of slices at once so the main session is not peppered with interruptions |
| `action` | | — | `status` (current state + the final four fields) \| `result` (the complete final result: the four fields + `artifacts` + **the final body `finalText`**, #261) \| `list` (a summary table of the runs this process knows about) \| `cancel` (pushes the `signal` into the inner run, the final result is recorded as `aborted`). `status`/`result`/`cancel`/`steer` require `runId` (`list` does not) |
| `message` | | — | Only meaningful with `action:"steer"`: the message to inject into **the inner run** (a non-empty string; missing it or whitespace-only ⇒ `bad_params` on the spot). See "Steer at the turn boundary" (issue #753 C2) |
| `runId` | | — | The run id that `action` operates on (the `runId` in the handle returned by `async:true`) |
| `resume` | | — | **#207 R2: continue running from an existing run's ledger** (not passed = start a brand-new run). The three coordinate forms only accept these three: ① the absolute path of a `status.json` (it carries `runId`/`sessionDir`/`cwd` ⇒ the least work); ② the absolute path of a transcript (the very value the final `diagnostics.resume.handle` gives); ③ a `runId` string (**must** be accompanied by `sessionDir`). ②③ carry no working directory ⇒ you must also pass `cwd` (① may omit it). A coordinate that does not hold always **errors explicitly** (`resume_not_found` / `bad_params`) and **never silently starts a new run**. See "Resume" below |

> ⚠ **`~` expansion only accepts the forward slash `~/` (#194)**: `~` → home, `~/x` → `<home>/x`;
> `~\x` (backslash) and `~x` (unknown-user prefix) are **returned verbatim, not expanded** — the same
> rule as the library's file-tool `expandHomePath`
> (`src/tools/file-tools.js`, which the CLI's file tools readFile/tree/edit/writeFile/glob/sqlite_query
> also go through) (`~\x` is not a "Windows-style home directory": under POSIX the backslash is a legal
> filename character, and treating it as a separator hands the model a "sometimes works" trap).
> Passing `~\x` to `cwd` / `sessionDir` fails on the spot with `bad_params` because it is no longer an
> absolute path, and it no longer silently lands inside `<home>/x`. This shared rule is pinned by
> `test/examples/erix-run-core.test.js` against **the real library function** for exact equality.

> ⚠ **The three extension-round parameters only take effect when the judge really ran**: the engine
> reads them only when `nearLimit` holds and the judge gave a boolean `extend`, and this layer's judge
> gate is "`maxRounds ≥ 16` turns it on automatically, `ERIX_NO_REFLECTION=1` turns it off" (verbatim
> identical to the state before #207). While the gate is closed all three parameters are **not sent at
> all**, `diagnostics.reflection.enabled` in the return is `false`, and the model-visible text gains one
> more line `扩轮参数未生效` — this layer does not turn judge on for you on the side (that would change
> the cost).
> The same gate also governs `judgeDoneAdvisory`: if the judge did not run, there is no such thing as
> "a mid-run achieved verdict"; then the whole `reflection` block is `false`, this switch **is not put
> in**, and `diagnostics.reflection.judgeDoneAdvisory` writes `{requested:true, enabled:false, reason}`
> plus one line `judgeDoneAdvisory 未生效` (you may not treat "I passed it" as "it took effect").
> Also: the 1..100 on `maxRounds` is **an input-validation ceiling**, not the engine's total-round
> ceiling (after extension, `maxRoundsCap` is what speaks).

### Parameters ⇒ where they land in the engine options (issue #498 S6)

**Not one word of the parameter names or the semantics changed** (the table above is the complete set
of inputs, the schema is in `erix-run.ts`); what changed is **the shape in which this layer hands the
options to the engine**: data goes through `config.*`, callbacks through `capabilities.*`, and the top
level keeps only the port objects / the signal / the error sink. The pre-migration flat spellings
(`options.maxRounds` and the like) **no longer exist** — writing the same key both flat and under
`config.*` records one `config_override_conflict` (the engine reports "one knob, two sources of truth"
instead of silently picking a winner).

| Parameter | The option as seen on the engine side | Where this layer hands it to the engine |
|---|---|---|
| `task` / `cwd` / `maxRounds` / `timeoutMs` / `strategy` | the same-named flat keys / `context.strategy` | `config.metadata.task` / `config.run.cwd` / `config.run.maxRounds` / `config.timing.timeoutMs` / `config.folding.context.strategy` |
| `maxExtensions` / `maxRoundsCap` / `extensionStep` / `judgeDoneAdvisory` | `reflection.*` (the whole block is not sent while the judge gate is closed) | `config.run.reflection.*` |
| `finalGuard` | `finalGuard` (a callback) | `capabilities.hooks.finalGuard` |
| `finalGuardTimeoutMs` | `finalGuardTimeoutMs` | `config.guard.finalGuardTimeoutMs` |
| `requireDeliverable` / `deliverablePaths` | `deliverables` (an array of `{name, check}`) | `capabilities.checks.deliverables` |
| `sessionDir` / `transcript` / `async` / `quiet` / `action` / `model` | — (this layer's persistence and asynchronous surface, not engine options) | does not enter `runToolLoop` |
| `runId` | `runId` | `config.run.runId` (**does** enter the engine options: it is the run's own id, and the `finalGuard` / `deliverables` payloads and the persisted file names all read it) |
| `resume` | `resume` | `config.run.resume` (#207 R2: the resume switch, present only when the host passed `resume`; **if you do not pass it, the key itself is absent**. The flat `resume` has been retired on the engine side) |

Only `provider` / `executeTool` / `store` / `signal` / `diagnostics` stay at the top level: they are the
engine's adapter port objects, the abort signal and the error sink, and the capability surface has **no**
canonical home for them (`capabilities.ports` accepts only in-shell implementations, not adapter port
objects). `examples/pi-extension/erix-run-config-migration.test.mjs` turns this table into machine
criteria: the destination of every key + "the expanded effective options are equal key by key to the
pre-migration ones" + three reverse proofs + **two** offline end-to-end runs (real engine + local
scripted upstream: once for the synchronous route and once for the asynchronous route).

## Run artifacts on disk and the audit surface (issue #207)

**By default not a single byte is written**: without `sessionDir` the inner store is still
`createMemoryTranscriptStore()`, neither creating a directory nor attaching the judge observer (verbatim
identical to 0.18 and earlier). Only when a directory is given is it swapped for the library's
`createFileTranscriptStore({ dir })` (taken from the package-root exports, no newly invented persistence
pipeline; a host-injected `deps.createStore` still takes priority). The directory layout follows
`AGENTS.md` §6 of the repository:

```
<sessionDir>/
├── <runId>.jsonl                    # 每轮记录（含 judge 决策字段、runState、工具输出归档）
├── <runId>.state.json / .status.json                # 引擎自己的 run-state / 终态
├── <runId>.recovery.jsonl / .partial.jsonl          # 恢复行账本 / 未完成轮次的部分写（引擎写，续跑靠这些 + 上面的 .jsonl）
# 注：run snapshot（旧 `<runId>.snapshot.json`）已随 0.33.0 退役，引擎既不写也不读
└── outputs/<runId>/
    └── judge.log                    # judge 决策 JSONL + 末行 run_outcome 终局汇总
```

- **The location of `judge.log` matches the CLI default** (`transcripts/outputs/<runId>/judge.log`).
  The CLI's `--judge-log` / `ERIX_JUDGE_LOG` overrides are **not read by this layer**: in a host
  environment an unrelated CLI variable should not move `erix_run`'s audit surface somewhere else, so
  the location is decided by `sessionDir` alone.
- **The record shape** (following `AGENTS.md` §6 / the contract's "Judge record"): every entry carries
  `runId` + the actual `model` (plus `judgeModel` when the judge used a different evaluation model),
  the fields the engine supplies are not changed and no placeholder values are added; the last line is
  the `run_outcome` summary (`termination` + `verification`, appended rather than written back). The
  writer adds **one** extra discriminator key `extendDecision`:

  | `extendDecision` | Meaning |
  |---|---|
  | `"yes"` | the judge said extend (`decision.extend === true`) |
  | `"no"` | the judge **explicitly** said do not extend (`extend === false`, engine action `decline_extend`) |
  | `"missing"` | the judge **did not supply** the `extend` field ⇒ the governance layer fail-closes and does not extend |
  | `"invalid"` | the field is present but is not a boolean (it should never appear at the engine's parsing layer, kept as a sentinel) |

  This entry was created for the original gap of #207: "the judge said do not extend" and "the judge
  never answered so fail-closed blocked it" are two different facts (the first is the model's decision,
  the second is the model not answering), yet in the native JSONL the first is `"extend": false` and the
  second is **a missing key**, so someone reading only the log easily takes them for the same thing.
  `decision: null` (the degraded case of a parse failure) and the `run_outcome` summary records **do not
  carry** that key.
- **How the paths are computed**: the `<runId>` file-name fragment is computed by `safeRunIdForFile()`,
  verbatim the same formula as the engine's `safeRunId()` in `src/store/file.js` (that symbol is not
  exported from the package root, and this layer's zero-dependency red line leaves no choice but to copy
  it); the sameness of the formula is pinned by a test that compares against **the real engine function**
  character by character — computing it wrong means reporting a path in the return that does not exist.
- **A failed write does not change the final result**: a failure creating the judge.log directory or
  appending is recorded once in `diagnostics.persistenceErrors` (`channel: "judgeLog"`) and the remaining
  audit lines stop; a run that already finished does not turn `failed` because the audit surface failed.
- **Persistence is what makes resume possible**: `resumable` is a **fact** (not a capability declaration)
  — it is `true` only when the transcript really got written, and then `diagnostics.resume.handle` gives
  the resume coordinate (the top-level `resume` is the same fact). Semantics and usage: see
  "Resume: resume" below.

## Asynchronous execution: dispatch returns a handle (issue #234)

**Moved to [ASYNC.md](ASYNC.md)** (Chinese: [ASYNC_cn.md](ASYNC_cn.md)): `async:true` dispatch returning a
handle, the job registry and `status.json`, the `action` surface, completion notifications and wake-up,
`action:"steer"` at the turn boundary, timer ownership, and the known limits.


## Resume: resume (issue #207 R2)

In one sentence: **a run can continue from its own ledger instead of re-running the whole order.** The
engine's resume entry point has always been `config.run.resume: true` + the original `runId` + a store
holding the ledger (the read side is `restoreResume` (`src/loop/resume-manager.js`): it rebuilds the message
history, round numbers, fold/TTL state and governance counters while **reading only the ledger**); what this
layer adds (#207 R2) is "how the host hands those three things in", plus **an explicit error when the
coordinate does not hold**.

### Coordinates: `resume` accepts only these three spellings

| Spelling | Example | What it carries on its own | Is `cwd` still needed |
|---|---|---|---|
| ① the absolute path of a `status.json` | `<sessionDir>/outputs/<runId>/status.json` | `runId` / `sessionDir` / `cwd` | no |
| ② the absolute path of a transcript | `<sessionDir>/<runId>.jsonl` | `runId` (derived back from the file name) / `sessionDir` (the parent directory) | **yes** |
| ③ a `runId` string | `erix-run-2026-…-a1b2c3` | only `runId` ⇒ `sessionDir` **must** be given as well | **yes** |

The resume coordinate in the final surface is `diagnostics.resume`: `handle` is **the literal value you hand
straight back to `resume`** (for a persisted run it is the absolute path of the transcript), and `runId` /
`sessionDir` / `transcriptPath` are the machine-readable whole of the same fact. The `[facts]` line of the
model-visible text prints it together with `cwd` (existing only on the machine-readable surface is the same
as not giving it: the model reads text).

### Semantics (four things you must know)

1. **History is not reset**: `restoreResume` rebuilds the context from the ledger, so the first request of the
   resumed run already contains the previous task / assistant body / tool results; round numbers keep
   counting (`rounds` does not restart at 0), and usage no longer starts from zero.
2. **A new task = one new user turn**: when `task` is passed it is written into the ledger with the engine's
   public export `appendUserTurn` (`src/store/append-user-turn.js`, the same channel as the CLI's
   `-c|--continue`); not passing `task` means "purely continuing" (no host turn is appended to the ledger).
   `appendUserTurn`'s round derivation / dedup key / record shape are engine contract, this layer does not
   hand-build a second copy.
3. **The original `runId` and `sessionDir` are kept**: transcript / judge.log / status.json are all the same
   files (wherever the coordinate says, that is where; a `sessionDir` the host passes separately does not
   move the ledger). Explicitly supplying a different `deps.runId` is an identity conflict, `bad_params` on
   the spot.
4. **The ledger only grows, never shrinks**: a resume appends into the same `.jsonl`, it does not rewrite
   existing rows.

### A coordinate that does not hold ⇒ an explicit error (no silent new run)

| Situation | `error.code` |
|---|---|
| the coordinate file does not exist / the ledger is 0 bytes | `resume_not_found` |
| not a string / whitespace-only / relative path / not `.json`/`.jsonl` / a `runId` without `sessionDir` / `status.json` that is not valid JSON or lacks `runId` / a hashed transcript file name (`run-h-*` cannot be derived back to a runId) / a conflict with an explicit `runId` | `bad_params` |

Both kinds are reported **at assembly time** (`stage: "assembly"`), through the same route as the other bad
parameters: an `ok:false` final payload + `error.code`, and **not a single provider request is sent**.

### The relationship to the asynchronous job ledger

- **`status.json` is a resume coordinate**: the asynchronous run's final surface (`jobView`) projects
  `diagnostics` as a whole block, **and also** projects a copy at the top level as `resume` (#659 cell 6, in
  the same family as `delivery`), so that `status.json` on disk carries `diagnostics.resume.handle`, the
  top-level `resume.handle`, plus its own `runId` / `sessionDir` / `cwd`. After `/reload` or a pi restart
  (the background run has been killed), `resume:<statusPath>` continues the run directly.
- **A resumed job keeps the original `runId`**: the job registry is keyed by the original runId, `statusPath`
  is still the same file, and `action:"status"`/`"result"`/`"cancel"` still use that runId.
- **Completion notifications are deduplicated by "dispatch turn"** (not by runId): a resume makes the same run
  legitimately settle several times, and each dispatch delivers once; repeated settlement inside one and the
  same job (watchdog + inner return, old closures after `/reload`) is still delivered only once (#654's
  semantics unchanged).

### Honest boundaries (what is not covered)

- **This is not an automatic resume**: after a process exit / `/reload` nothing pulls the run back up by
  itself, the host (or the model) has to send `resume` once more. This layer only provides the channel and
  the coordinates.
- **Replaying the crash scene is the engine's call**: the file store writes the transcript ledger
  (`<runId>.jsonl`), the run-state (`<runId>.state.json`) and the recovery rows
  (`<runId>.recovery.jsonl`), so when a run that was "killed halfway" is resumed, the engine's
  `restoreResume` (`src/loop/resume-manager.js`) rebuilds the in-flight tools and the fold state from the
  ledger + run-state + recovery rows (the run snapshot retired with 0.33.0, the engine no longer relies on
  it). This layer **does not invent** any extra resume semantics, and does not guarantee that every resume
  can pick the run back up — whether it can is the engine's criterion, not a switch of this layer.
- **`cwd` is not remembered automatically** (the transcript / runId coordinates): the working directory of a
  resume either comes from the host or from `status.json`; when neither has it, `bad_params` is reported and
  names `cwd` (guessing a directory in order to keep running an old ledger is worse than an error).
- **A pure in-memory run is not resumable**: without `sessionDir` / `transcript`, `resumable=false` and
  `diagnostics.resume.reason` spells out "no persistence" (a failed persistence is a different wording).

## Model configuration

Reads `slots.default` from `~/.erix/config.json` (a different path can be set with `ERIX_CONFIG_PATH`; XDG:
`$XDG_CONFIG_HOME/erix/config.json` takes priority, the same rule as `bin/config.js`):

```json
{
  "slots": {
    "default": {
      "endpoint": "https://<relay>/v1",
      "model": "deepseek-flash",
      "apiKey": "***",
      "contextWindowTokens": 131072,
      "maxOutputTokens": 32768
    }
  }
}
```

- The slot is read by **the library's own** `createJsonFileModelConfigProvider(...).resolve("default")`:
  `apiKey` supports one of `apiKey` / `apiKeyEnv` / `apiKeyFile` (`resolveApiKey`), so the pre-release key
  practices are still available.
- The provider is built with `createOpenAIProvider` (the relay speaks the OpenAI protocol), the slot is
  flattened in as a whole, `max_tokens` takes `maxTokens ?? maxOutputTokens`, and the provider's fixed
  per-request / stream timeout is 300s (consistent with `bin/cli.js`).
- `contextWindowTokens` + `maxOutputTokens` are handed to the engine **as a pair** through `modelMetadata`
  (#182: no merging across candidates, if one is missing neither is given). **Both missing ⇒ compaction and
  the aggregated output budget are off for the whole run**, and the return carries the engine's
  `model_metadata_missing` detail in `diagnostics.modelMetadataMissing` (the assembly self-check assertion
  point).
- Missing `endpoint` / `model` / key ⇒ `config_invalid`; the file does not exist ⇒ `config_missing` (the
  message carries the path).

### The reasoning-effort tier: the tool-parameter surface has none, **one line in a configuration slot is enough** (measured by the main agent with a packet capture on 2026-10-13)

This extension's **tool-parameter surface has no reasoning tier** (`erix-run.ts`'s parameter list does not
contain `thinking` / `reasoning_effort`), but **any extra key in the configuration slot is passed all the way
through into the request body** — all three places flatten, **there is no allowlist**:

| Step | Location | Behaviour |
|---|---|---|
| reading the configuration file | `createJsonFileModelConfigProvider` (`src/config/json-file.js`) | `return apiKey === undefined ? { ...config } : { ...config, apiKey }` |
| erix_run reads the slot | `loadModelSlot` (`examples/pi-extension/erix-run-core.js`) | `const resolved = { ...slot }` |
| building the provider | `createProviderForSlot` (`examples/pi-extension/erix-run-core.js`) | `createOpenAIProvider({ ...slot, … })`, and `src/providers/openai.js` accepts `thinking` / `reasoning_effort` / `enable_thinking` / `thinking_format` by name |

```json
{
  "slots": {
    "default": {
      "endpoint": "https://<relay>/v1",
      "model": "<模型名>",
      "apiKey": "sk-…",
      "contextWindowTokens": 262144,
      "maxOutputTokens": 65536,
      "reasoning_effort": "medium"
    }
  }
}
```

- **There are exactly four legal values**: `xhigh` / `medium` / `low` / `none` (each verified with a real
  request). **Not writing it = server default = `xhigh`** (the relay's 400 text itself says
  `Supported types are xhigh (default), medium, and low`).
- **Getting it wrong is not a silent ignore, it is a hard failure of the whole order**: `high` / `minimal` /
  `auto` are **rejected with 400**, and what is thrown is
  `KitError code=invalid_request status=400 `**`retryable=false`** — because it is not retryable, the
  `retry: { attempts: 2 }` this extension passes (`erix-run-core.js`, grep `attempts`) **never fires at
  all**, and **the order dies in round 1**.
- **The correspondence on the pi side** (the same relay, which explains why the two sides are comparable):
  pi's `models.json` has `thinkingLevelMap: {"high":"xhigh","max":null,"xhigh":null}` — pi's high goes out as
  `xhigh`, medium/low are passed through verbatim (the relay accepts those two). **So "pi's high" and "erix
  setting nothing" are one and the same tier**, not two tiers.
- **Cost reference** (the usage in pi-side session logs, two orders of the same size): `xhigh` averages
  **671** reasoning tokens per request, the median single request **12.5s**; `medium` averages **294**,
  median **8.9s**. **Whether to lower it is the host's choice, this extension does not decide for you.**

## The inner tool set

**Reuses the very same assembly function as this repository's CLI**, `createCliTools({ cwd, todo })` from
`bin/tools.js` (the implementation is not copied). The system prompt also reuses
`buildCliToolsSystemPrompt()`, then layers on "deliverables land on disk + the wrap-up writes only a short
summary + the first line writes 「任务已完成」".

**The tool inventory has exactly one source** (issue #312(b)): the inventory lines are generated by iterating
the registration surface, the wording lives in `CLI_TOOL_PROMPT_PHRASES` exported by `bin/tools.js`, and this
layer does not copy a second list. Therefore:

- The fallback when the engine assembly is absent is no longer a hand-copied list but is generated by
  iterating **the actually registered array** (`buildSystemPrompt({ tools })`, what the caller hands in is
  the very array that goes to `runToolLoop`); if neither source is available ⇒ `ErixRunError`
  `tool_list_unavailable`, and it does **not** degrade into a shorter list (the old fallback had left out
  `searchText` and `edit`).
- The `note_*` quartet is supplemented by one line this layer writes into the prompt (it reads
  `本工具面另注册：…`) — the engine's inventory only knows the `bin/` registration surface, and its prose
  mentions only three of them. There is also an assembly-time assertion,
  `assertToolListMatchesRegistered`: every name the inventory mentions must really be in the `tools` array.

- **`todo` is off by default**: the `todo_*` quartet writes its state into `~/.erix/todos/<cwd-hash>.json`.
  erix_run is a nested execution, so being off by default avoids polluting the user's `~/.erix` and avoids
  parallel runs trampling each other's ledger. To turn it on, pass `todo: true` at the core call site (the
  tool layer does not open a parameter for it, so that the default shape carries no side effect).
- **Tool results enter the model's view verbatim, this layer no longer truncates them** (issue 261013 R1,
  **overturning the previous rule "head+tail truncation to 4096 characters for every tool"**): the size
  guardrail was always in the engine's hands — `outputHygiene` (ADR-015: past the limit the **original text**
  is archived into the round record's `toolOutputs`, the model only sees a stub + a pointer, and the content
  can be fetched back at any time; when `contextWindowTokens` is given the single-result ceiling is
  `min(100000, max(8192, window×15%))`, a 262144 window = 39,321 characters) + `aggregate-budget` (the
  per-round total) + `exec`'s own `maxBuffer` hard cap. A host that truncates to 4KB downstream first
  **hollows out all three layers wholesale** (the archiving branch never fired), and it destroys in place:
  character-based head+tail cuts in the middle of a line, so `readFile`'s "whole lines + continue with
  offset" contract fails on the spot (measured: requesting `offset=0,limit=200` returned lines 1-66 +
  182-200, roughly 115 lines silently vanished in the middle, and the model spent 5 more rounds trying to
  re-establish the evidence). The transcript defaults to `createMemoryTranscriptStore()`
  (**pure memory, not persisted**), and only with `sessionDir` / `transcript:"file"` is it swapped for
  `createFileTranscriptStore()` — see the next section.
- `exec` brings its own timeout from `bin/tools.js` (`ERIX_EXEC_TIMEOUT_MS`, 120s for ordinary commands /
  240s for install-and-compile kinds = the default idle 300s − 60s), and it **does not consume the abort
  signal**: when erix_run is cancelled, an `exec` that is already running runs until its own timeout.
- **The `note_*` quartet is wired in** (issue 261013 R2): `note_take` / `note_read` / `note_list` /
  `note_forget` go through the engine's public export `createBuiltinNotesTools` (following `bin/cli.js`'s
  usage, not a version this layer wrote itself). Why it had to be wired in: after R1 the engine's result-TTL
  fold really does fire for the first time, and its warning text says 「请现在用 `note_take` 记录要点」 while
  its placeholder says 「先用 `note_list` 查找，再用 `note_read` 读取」 — the tools that text names must really
  be present. The location **follows `sessionDir`** (`<sessionDir>/notes/run/<runId>/`, the same root as
  transcript / judge.log); without `sessionDir` it uses an **in-memory store** (this layer's own
  `createMemoryNotesStore()`), **so the default does not pollute `~/.erix`** — the engine's
  `resolveNotesDir()` defaults to `~/.erix/notes`, and using it directly would pollute the user directory
  while parallel runs fought over one scope.
- No skills, no MCP: a minimal built-in tool set, predictable behaviour.

## Boundary: no dependency on `bin/` (a known gap, this ticket only sets the rule)

**The status quo**: `exec` on the inner tool surface (and `buildCliToolsSystemPrompt`) **can only** come from
`bin/tools.js` — the public exports of `src/tools/index.js` are the registry / file-tools / notes / skills
loader plus a whole group of `delegation/*` (derived bookkeeping and `createDelegateTool` etc., 21 names in
total, see `src/tools/index.js`), and `exec` is not among them, `grep 'name: "exec"' src/` is empty; while
`bin/` is positioned in `AGENTS.md` §1 as "a verifier/debugger, not the product focus". So when a host wants
the inner run to have a tool that can run commands, all it can do is `import <libRoot>/bin/tools.js` (that
one hard-coded place in `erix-run-core.js`, which is also the source of the "built-in tool assembly not
found" line inside the `lib_missing` error).

**Why this is a gap**: `bin/` is not part of the contract surface (`docs/host-consumer-contract*.md` only
promises the `src/` exports), so assembly function names / parameter names / result formats are not public
surface and changing them is not a break; and `examples/**` gets copied by other hosts as a template, which
amounts to passing on "code on the product path riding on verifier code".

**Two ways out** (either one, **both need a ticket of their own**, this ticket did not touch the public
exports):
1. promote `exec` into the `src/tools/` public surface (additive / minor) — while also adding the
   `test/contract/` contract and the Chinese/English contract documents;
2. the host implements `exec` itself (`node:child_process` + its own timeout and buffer ceiling), and the
   `erix_run` side only injects the tool assembly through `deps.createAssembly`, without importing `bin/`
   any more.

Until both of those land, **any new dependency on `bin/` must first extend the `src/` public surface** (the
same rule was also written into `AGENTS.md` / `AGENTS_cn.md`).

## Cancellation and timeout

| Trigger | Behaviour | Return |
|---|---|---|
| pi cancels the tool call (user interrupt / `signal` abort) | `signal ?? ctx.signal` wired straight to the inner `AbortController` → the engine's `fail()` takes the abort branch | `aborted: true`, `termination.reason: "aborted"`, `termination.partial: true`; **no** `isError` (that is a human's decision) |
| `timeoutMs` fires | records `timedOut`, then aborts the same controller | `timeout: true`, `aborted: true`, `termination.reason: "aborted"`; reports `isError` |
| the engine's own deadline | `timeoutMs` is also handed to the engine as the run-level deadline, and the governance layer wraps up at round boundaries according to the remaining time | it may return normally before the hard abort (`max_rounds_cap` / `end_turn` etc.) |
| **`action:"cancel"` (#234, the only cancellation channel for an asynchronous run)** | the job's own `AbortController` aborts → pushed into the inner `runToolLoop` through `deps.signal` (still the chain of the first row above) | `status:"aborted"` on the spot (without waiting for the inner run to wake up), the final result `termination.reason:"aborted"` + `partial:true`, `status.json` synchronised; one wake notification is sent |
| **an asynchronous run's `timeoutMs` fires (#234)** | the timer is **held by the job** (not inside `execute()`); when it fires it writes `aborted` into `status.json` + sends a notification + aborts, so even if the inner run ignores the abort it can still be pushed to a final state | the query side shows `status:"aborted"`, `timeout:true`; the late real final result overwrites the persisted copy but is not delivered a second time |

Cancellation/timeout **never lose usage**: the throwing path reads it back per #180 from `error.usage` /
`error.rounds` / `error.finalText` (and `termination.usage` / `rounds` / `partial`), and the payload field
shape is constant (never ran means zero values, not missing fields).

## Return structure

`content` is the text handed back to the model (final draft + one final-state summary line + one diagnostics line + one
decision-fact line); `details` / `structuredContent` are the same structured payload:

### `details` must be JSON-serialisable (issue #237)

**Hard rule**: `AgentToolResult.details` (and `structuredContent` on the synchronous side) may only be **JSON-serialisable
plain data**: plain object / array / string / number / boolean / `null`. No functions, no timer handles, no
`AbortController`/`AbortSignal`, no unsettled promises, and no circular references. Why this is a hard rule rather than a style
question: the host serialises `details` into the session record / forwards it to subscribers, and a single throw becomes
`Converting circular structure to JSON` — in a real process that shows up as **burning one auto-retry round for nothing** (the
machine-readable face is voided on the spot, while the unit tests were all green at the time). This rule is guaranteed by
`erix-run-format.js` (assembled per `kind`, never handing `outcome` over as is) and pinned by
`test/examples/erix-run-details.test.js` and `test/examples/erix-run-pi-load.test.js` (the real loader).

The `details` shape of every `kind` (**pinned**; anything extra turns the test red):

| Path | `details` |
|---|---|
| `async:true` dispatch | `{ kind: "started", handle }` |
| `action:"status"` | `{ kind: "status", source, view }` (`source` = `memory` \| `disk`) |
| `action:"result"` | `{ kind: "result", source, view }` |
| `action:"list"` | `{ kind: "list", jobs, active }` |
| `action:"cancel"` | `{ kind: "cancel", cancelled, view[, message] }` |
| querying a run that does not exist | `{ kind: "unknown-run", runId, message }` (reports `isError`) |
| a wrong `action` parameter | `{ kind: "error", code, message }` (reports `isError`) |
| an internal exception in the extension | `{ crashed: true, error }` (reports `isError`) |
| **synchronous final state** (the default path) | `details` === `structuredContent` === the final payload assembled by core (the one below) |

`view` / `handle` / `jobs` are all **plain-data views** assembled by `jobView` / `handleOf` in `erix-run-jobs.js`; the live job
objects (controller / timers / promises) **stay inside the jobs layer** and never enter the return value. **The three are not the
same thing (#276)**: `view` is the **final view**, carrying every single field of the synchronous payload above
(`syncOnlyFields` is empty, `diagnostics` included), while `handle` and the `jobs` rows are **deliberate subsets** (the reason is
in the table of the "Asynchronous execution" section). Taking the existence of `handle`/`list` as the excuse "the asynchronous
face was a subset all along" is exactly why #276 happened. `finalText` inside the view (#261) is **passed through verbatim and
never truncated at the view layer** (single source of truth: 4000 characters is the display-layer rule of `erix-run-format.js`),
and **only `result` packs it into the text** (`status` gives the machine-readable face only; polling need not re-read a whole
report every time); not final yet / the payload did not carry it ⇒ `""` rather than a missing field (the same semantics as the
zero-value shape of the four-piece set). Should upstream ever mix a live object back in, the `detailsForHost` guard **degrades**
`details` to `{ kind, detailsDropped: true, dropReason: "$.view.controller: 非 plain 对象（AbortController）" }` instead of letting
the host throw — rather hand over less data than crash the host; seeing `detailsDropped` means investigating it as a defect. The
synchronous final payload below (`details` and `structuredContent` are **the same reference**). **This inventory is also the
inventory of the asynchronous final view** (#276: `syncOnlyFields` is empty — `status` / `result` / `status.json` carry
everything below verbatim in all three places, `diagnostics` included):
```jsonc
{
  "ok": true,                              // termination 是 end_turn/judge_done
  "finalText": "任务已完成\n\n- 改动：…",
  "rounds": 4,
  "truncated": false,
  "usage": { "input_tokens": 6003, "output_tokens": 396, "cacheRead": 4096 },
  "termination": { "reason": "end_turn", "errorCode": "…(仅 failed)", "detail": "…" },
  "timeout": false,
  "aborted": false,
  // ↓ #207 R4：决策事实
  "artifacts": {
    "transcriptPath": "~/.erix/transcripts/erix-run-….jsonl",  // 未落盘 / 没写出这个文件 → null
    "judgeLogPath": "~/.erix/transcripts/outputs/erix-run-…/judge.log",
  },
  "extensionCount": 0,                     // 本次真扩了几轮（从引擎 reflection.onReflection 数出来）
  "maxExtensions": 0,                      // 本次生效的扩轮上限：judge 没开就是 0；开着且未传参 = 引擎缺省 2
  "resumable": true,                       // #207 R2：**事实**——盘上有可续跑的账本才是 true（纯内存 run 是 false + 原因）
  "verification": { "status": "skipped" },  // 引擎的验证结论（来自 runToolLoop 的返回）；没给时是 undefined，JSON 里不落盘
  // 0.34 #862（feat-261204-05）：终稿正文是一段**被文本化的工具调用**（模型把 tool call 吐进了 content）时才有。
  // **缺席 = 没检测到**：引擎绝不写 false，本层也不写（没检测到就整个键不存在，异步三面同样不出现）。
  "finalTextShape": { "textualizedToolCall": true, "marker": "<invoke name=\"exec\">" },
  "error": { "name": "Error", "message": "…", "code": "…", "stage": "…" },  // **只在抛错路径**：成功载荷里没这个键（#277：两个面都真会返它，schema 已声明）
  "diagnostics": {
    "observerErrors": { "count": 0, "samples": [] },
    "modelMetadataMissing": null,
    "ledgerErrors": { … },
    // 0.34 #881 同批（feat-261204-05，修正版）：**一份**合并账单 = 引擎那份**原样** + 只补引擎没有的。
    // 引擎已按 **9 段** identity 去重（`kind│port│operation│phase│fatal│error.name│error.message│
    // error.phase│failedEvent`）并把「同一条失败发生几次」累在 `repeat` 上 ⇒ 本层**不再按 `kind`/
    // `port`/`operation` 三元组合并第二次**（那是 9 段的子集，会把不同 message / 不同 phase 的失败
    // 压成一条、只留首条 message）。本层**只补 `judgeLog`**（总追加，因为引擎不管审计面、账单里
    // 没这个通道）；`onPersistenceError` **已不再产生记录**——引擎 `reportPersistenceError` 是
    // **先无条件入账、再回调**，所以回调记录必然重复，而按 message 匹配挡不住长消息截断与空消息
    // （两条都已实测）。所以干脆不记，只留给人看的 progress 提示。
    // 边界：引擎账本有上限（100 条），满了之后新失败只累加 `dropped`、回调照调，最终只能从
    // `kind: "ledger_overflow"` 那条的 `dropped` 知道丢了多少 ⇒ 本层把 `dropped` 原值透传，
    // 不让「账本不完整」这件事静默。
    // 抛错路径同样有引擎账单：它挂在**异常**上（`error.unpersisted`，与 `result.unpersisted` 同名）。
    // `judgeLog` 那条没那三个键 ⇒ 条目键集与引擎那份不同，机读面仍分得清谁给的。
    "persistenceErrors": { "count": 3, "samples": [
      { "channel": "unpersisted", "message": "…", "kind": "transcript", "port": "store", "operation": "append", "repeat": 3 },
      { "channel": "judgeLog", "message": "…" },
      { "channel": "unpersisted", "message": "", "kind": "ledger_overflow", "port": "diagnostics", "operation": "unknown", "repeat": 1, "dropped": 7 } ] },
    // 0.34 #881（feat-261204-05）：交付物判据**这一次判不了**（只在配了 finalGuard/deliverables 的 run 里
    // 可能发，每 run 最多一条）。含义是「没结论」，不是「判了不合格」。两个 exec 计数取不到就是 `null`
    // ——写 0 会被读成「数过了，一次也没写过文件」；`observed:false` = 事件流未建立，此时 count=0 不是事实。
    "deliverableBlind": { "count": 0, "observed": true, "source": "onEvent:deliverable_blind",
      "execWriteCount": null, "execWriteUnresolvedCount": null },
    "compaction": { "events": 0, "compactedRounds": 0, "foldedRounds": 0,
      // 0.35 #930（feat-261204-05）：本次发生过几次**上下文超窗自恢复**（条目带 trigger=context_window_exceeded，
      // = 上游把超窗回成 400、引擎强制压一发才继续的那一类折叠）；0 = 本次没这回事（与「预算到了自己折」分开）。
      "contextWindowExceeded": 0,
      // #313 R1：分层削减汇总。零压缩时 `layers.entriesObserved=0`，文本面如实说「本次没有压缩条目」
      //（以前会说「条目没有 layers 字段」——一个条目都没有时那是假事实）。
      "layers": { "roundsObserved": 0, "entriesObserved": 0, "contextWindowExceeded": 0, "tokensBeforePeak": 0, "byLayerId": { … }, "roles": [ … ], "unattributed": [], "source": "runResult.compactionStats", "compactionStatsWindow": null, "truncationNote": "…" } },
    "model": "deepseek-flash", "configPath": "…", "cwd": "…",
    "libSource": "ERIX_AGENT_LIB=…", "strategy": "sliding-window",
    "runId": "…", "maxRounds": 8, "timeoutMs": 300000, "elapsedMs": 6276,
    "sessionDir": "~/.erix/transcripts",   // 未落盘时 null
    // #207 R2：续跑坐标（顶层 resumable 是同一份事实的布尔投影）。handle 原样回传给 resume 参数即可。
    "resume": {
      "resumable": true,
      "handle": "~/.erix/transcripts/erix-run-….jsonl",  // = transcriptPath；不可续跑时 null
      "handleKind": "transcript",
      "runId": "erix-run-…", "sessionDir": "~/.erix/transcripts",
      "transcriptPath": "~/.erix/transcripts/erix-run-….jsonl",
      "resumedFrom": null,                 // 本次是续跑时给 {handle, kind, runId, sessionDir, transcriptPath}
      "reason": "…"                        // **只在 resumable=false 时**：没落盘 / 落盘失败
    },
    "reflection": { "enabled": false, "requested": {}, "maxExtensions": 0,
      // 只在宿主真传了 judgeDoneAdvisory 时才有这个键（requested = 传了什么，enabled = 本次真下发了吗）
      "judgeDoneAdvisory": { "requested": true, "enabled": false, "reason": "judge 未开启（需 maxRounds ≥ 16 且未设 ERIX_NO_REFLECTION=1）⇒ 开关没下发，本次没生效" } },
    "notesLifecycle": { "attempted": true, "completed": 1, "errors": [] }
      // #266：未装配 notes（如自定义 createAssembly 不给 notes）时整个键不存在
  }
}
```

**`notesLifecycle` is the record that "wrap-up leaves a trace but never changes the outcome" (#266)**: at run end this layer
calls the engine notes assembler's `lifecycle.onRunComplete` inside the shared wrap-up `finally` (it only performs
`completeRun`: closing the `active` notes of this run's scope to `done`), so a run that was passed a `sessionDir` shows as closed
out when you later look in `<sessionDir>/notes/run/<runId>/` (`note_list` lists `active` by default). **The four final states —
success, throwing, `timeoutMs` elapsing, and `aborted` — all share this one closing path**; without a `sessionDir` an in-memory
store is used and the closing still runs (it simply never lands on disk). When the hook throws or returns a non-empty `errors[]`,
the final `ok` / `termination` / `usage` are **not changed by a single character**: each error is turned into
`{operation, message}` and written only into this field (the same family as `observerErrors`), while the progress channel and the
`[diagnostics]` line (`notesClosed=<completed count>/errors=<error count>`) each print one line — a failed wrap-up is not a failed
task, and it never enters `finalText`. This layer **does not call `purge`**: that is a full sweep which ignores `scopeRef` and
belongs to host policy (the port comment in `src/tools/notes.js` says the same).

**`artifacts` prefers `null` over guessing a path**: a path is returned only when "a `sessionDir` was passed" and "the file is
really on disk right now". Not persisted, failing during assembly, or `judge.log` never having written a single line (not even
`run_outcome`) all give `null`; when the host injects its own `createStore`, this layer does not know where that writes and also
gives `null`.

**The semantics of `extensionCount` / `maxExtensions`**: the former is the number of times the engine **really executed an
extension round** (the only reliable entry point is `reflection.onReflection`, which is called right next to
`governorState.extensionCount += 1`), and the latter is the **effective ceiling**: judge gate closed = `0` (there is no quota at
all), gate open and nothing passed = the engine default `2` (this 2 references the engine's default value; this layer **does not
send it down** — pass nothing and the engine decides). **`resumable` is a fact, not a capability declaration** (#207 R2): there is
exactly one criterion — **whether there is a resumable ledger on disk** (whether `artifacts.transcriptPath` is a real path right
now). So it is computed on the spot by `resumeFactsOf` (in `examples/pi-extension/erix-run-core.js`), not a constant; when the run
is not resumable, `diagnostics.resume.reason` spells out whether it "was never persisted" or "persistence failed".

`termination.reason` is always **given by the engine** (`end_turn` / `judge_done` / `no_tool` / `stall` / `max_rounds_cap` /
`continuation_exhausted` / `final_guard_unverified` / `aborted` / `failed` / `persistence_failed`); for the semantics and the
recommended host handling see
[`docs/host-consumer-contract.md` "Termination decision table"](../../docs/host-consumer-contract.md#termination-decision-table-issue-170).
This layer invents no reason and never dresses an abort up as a success. On `failed`, read `termination.errorCode` before deciding
to retry (#176: the engine only passes it through, and without a classification it is `unknown`).

Non-`ok` final outcomes are returned with `isError: true` (visible to the model, while `structuredContent` is still there).

## Progress

The inner events (`round_start` / `tool_use` / `tool_result` / `round_end` / `compaction` / `model_metadata_missing` /
`persistence_error` / `recovering` / `final_guard` / `run_outcome`) are compressed into one line by `formatLoopEvent` and sent
through pi's `onUpdate` progress channel (150ms throttle, the window keeps the last 12 lines, with a forced flush at the end).
Observers always protect themselves: a throw in the progress channel only counts into `diagnostics.observerErrors` and never
strikes back at the inner run. In persisted mode two extra lines appear: `落盘：transcript=… judgeLog=…` ("persisted to disk") at
startup, and `↻ 扩轮 n/N：round r → 上限 M` ("extension round n/N: round r → cap M") on every extension round.

**Where the duration stretch in a progress line comes from** (issue #284 / #285 wrap-up, ticket 261015 T5): the `<n>ms` on a
`tool_result` line reads **`event.toolResult.erix.durationMs`** (the engine namespace); the old top-level name `duration` serves
only as a **one-generation fallback** when reading "old records / old events that never wrote `erix`" — the same rule as every
other read path in the repository (`erix` first, top level only as the fallback for old records). Writing only
`event.toolResult.duration` became a **silent defect** once T2 stopped writing the flattened top-level fields (no error thrown;
that duration stretch simply disappears), and it is now pinned by `examples/pi-extension/erix-run-e2e.test.mjs` (whose
**offline segment always runs**, while the real-machine segment with `ERIX_E2E_MODEL=1` takes evidence from a real progress line
once more).

⚠ **Deployment synchronisation duty**: this directory is the **source**; what the host actually loads is the **installed copy**
in `~/.pi/agent/extensions/erix-run/` — changing here does not change there. Every change has to be synced over as
`erix-run-core.js` / `erix-run-jobs.js` / `erix-run-format.js` / `index.ts` and reconciled with `md5`, then `/reload` inside pi
(or restart pi). This repository keeps no on-disk trace of "which version is installed", so skipping this step turns nothing
red. **The deployment itself is executed by the main agent and is not part of a change ticket** (a change ticket only touches
`examples/`).

**Asynchronous dispatch (`async:true`) has no `onUpdate` to refresh** (that tool call returned long ago): progress is instead
cached by the job itself (cap 400 lines), and the retrieval entry point is `progressTail` (the last 10 lines) inside
`action:"status"` / `action:"result"`.

## Cost notes

- **One `erix_run` = one complete multi-round run**: one main-model call per round, plus the governance/compaction auxiliary
  calls. The smoke sample above (4 rounds, one line of code changed) measured ↑6003 / ↓396 tokens, 6.3s.
- **The judge itself has a cost too**: with the judge on (`maxRounds ≥ 16`) every end_turn round adds one evaluation call, and the
  tool-passthrough audit (intercept) also makes judge calls sampled by frequency. To hold down the cost of extension rounds use
  `maxExtensions: 0` (never extend); to cap the total, pass `maxRoundsCap` / `extensionStep` as well (the hard round-count ceiling
  after extension and the step size).
- **`fold-llm` spends one extra main-model call per compaction** (the input is roughly the size of the folded rounds, see the
  contract's "Compaction strategy selection"). After this extension removed the flat `strategy` option it **passes no strategy**,
  which means the engine's built-in `fold-llm` runs (with the injected default summarizer); folding is not switched off by that —
  to turn folding off you **withhold the budget**. The zero-LLM mechanical strategy (`sliding-window`) is taken over by the engine
  only as a budget fallback "when the LLM folding still leaves the budget exceeded" (`degradeReason = "budget_fallback_mechanical"`).
- **`maxRounds ≥ 16` turns the judge on automatically** (one evaluation per end_turn round + possible extension rounds);
  `ERIX_NO_REFLECTION=1` turns it off. A run with it on can shape the extension rounds via `maxExtensions` / `maxRoundsCap` /
  `extensionStep` (passed straight to the engine's `reflection:{…}`; **this layer does not change the engine defaults**: pass
  nothing and not a single key is written); `maxExtensions: 0` means "not a single extension allowed". ⚠ These three parameters
  **have no effect** in a run where the judge is off (they are withheld wholesale, `diagnostics.reflection.enabled:false` plus one
  line "扩轮参数未生效" in the model text), and this issue does not take the liberty of switching the judge on for their sake (that
  would spend extra model calls).
- The wrap-up uses `completion.signals` (the Chinese completion-word list, the same one as in `bin/cli.js`) plus a
  "首行写「任务已完成」" ("write '任务已完成' on the first line") instruction in the system prompt to close early; otherwise a plain-text
  closing from the model burns its way to `no_tool` for nothing (by default it stops after 3 rounds without a tool).
- `wrapup: false`: a conversational host does not receive the JSON envelope, and the final draft is the model's raw text.
- **Final-draft verification `finalGuard` is off by default** ⇒ `verification.status` is permanently `skipped` — **`end_turn` is
  not proof of delivery**; verification has to come from the `exec` the inner run performs itself (or the outer pi running the
  tests once more). Only **after explicitly passing `finalGuard: true`** can it become `verified`. The cost accounting, the
  four-section format and the two traps live in [FINAL-GUARD.md](FINAL-GUARD.md); the contract's "Host-side guard wiring and the
  deadline tail (issue #314)" is the engine-side counterpart.
- **Declaring deliverable criteria (`requireDeliverable` / `deliverablePaths`) adds another wait budget** (#391): each
  criterion adds one more `finalGuardTimeoutMs` to the ceiling of every attempt. The per-item arithmetic and the acceptance
  criteria are in [FINAL-GUARD.md](FINAL-GUARD.md).

## Final-draft verification finalGuard (issue #314, off by default)

**Moved to [FINAL-GUARD.md](FINAL-GUARD.md)** (Chinese: [FINAL-GUARD_cn.md](FINAL-GUARD_cn.md)): the four-section
format, base-point provenance as the only hard gate, the evidence surface (surviving window ∪ ledger, issue
#797), the two deliverable-criterion semantics (#391), the worst-case cost and the red lines.


## Testing
```bash
node --test test/examples/*.test.js                                   # 离线：core 单测 + 异步面 + details 形状 + pi 装载自证
ERIX_PI_SMOKE=1 node --test test/examples/erix-run-core.smoke.test.js   # 真机冒烟（一次真调用）
```

- **Asynchronous steer: delivery / rejection / ledger (issue #753 C2)**: `test/examples/erix-run-steer.test.js` pins every cell of the two
  tables "Behaviour" and "Rejection surface" in the previous section: under a real `runToolLoop` the round boundary really is asked, the head
  entry really enters the inner run's `messages`, several entries go one per round in FIFO order, and once the queue is empty it returns
  `null`; **without steer ⇒ no hook is installed** (the key is not even present in `options.capabilities.hooks`, and the ledger rows and event
  sequences of a run that "installed it but always returned `null`" and one that "never installed it" are verbatim identical); both the
  `disk-only` and `settled` faces are rejected and `steerPending` does not change; `steerPending` and `diagnostics.steer` are the same shape
  across all four faces `status`/`result`/`status.json`/the synchronous payload; and `bad_params` (missing `runId` / missing `message` / empty
  string / whitespace only / non-string).
- Smoke tests are skipped by default (`npm test` must stay offline and repeatable); only `ERIX_PI_SMOKE=1` hits the real relay, using the real
  config in `~/.erix/config.json`, fixing a small injected bug inside a `mkdtemp` temporary directory, and asserting "`node check.js` prints OK
  + the payload has the right shape + `model_metadata_missing` never appears"; it also runs one persisted `sessionDir` pass, asserting the paths
  in `artifacts` really are on disk.
- `erix-run-pi-load.test.js` skips the whole case when an installed `@earendil-works/pi-coding-agent` cannot be found; pointer variable:
  `PI_CODING_AGENT_ROOT=<pi-coding-agent install directory>`.
- `erix-run-async.test.js` (#234) is fully offline: the inner run goes through the injected `runJob` (or a fake lib + fake provider driving a
  real `runToolLoop`), and `cwd` / `home` / `sessionDir` are all temporary directories — the real `~/.erix` is not touched (afterwards
  `find ~/.erix -newermt '-25 minutes'` should be empty). The two watchdog cases use `timeoutMs = MIN_TIMEOUT_MS` (1s), so the whole file costs
  about 2s more than a purely static one.
- `erix-run-readchain.test.js` (**issue 261013**) is fully offline too (real `src/index.js` + real `bin/tools.js` + a temporary cwd): it pins
  "the host layer does not truncate tool results" (`readFile`/`exec` results over 4,096 characters are verbatim equal to the tool's own output,
  with a mid-string sentinel present), "the four `note_*` tools are on the inner tool surface and really executable", and "**when no
  `sessionDir` is passed, the real `~/.erix` must not gain files**" (the home is only **read** for a before/after comparison), plus "the
  continuation marker of `readFile` carries a file size in `formatSize` form". Negative-control entries: put the truncation back into
  `executeTool` → the first two go red on the spot; tear out the registration in `createInnerNotesTools` → the three notes cases go red.
- `erix-run-details.test.js` (**#237 R2**) is fully offline as well: it runs **every return path** of the shape layer (`erix-run-format.js`) —
  `JSON.stringify(details)` does not throw, `content[0].text` is non-empty, `details` contains only plain data (judged by an **independently
  implemented** scanner in `test/examples/plain-data.js`, not by re-reading the production guard), and the key set of every `kind` is pinned.
  What it can kill: shove the live object `job` back into the return value (the exact form of the original #237 defect) and it goes red.
  **#276 adds 2 more cases**: after the final view gained nested `diagnostics` / `verification`, the `status`/`result` paths must still be
  machine-readable (must not trip into the `detailsDropped` degradation), and both the `details` of a failed final state and the **text face**
  name `termination.errorCode` (the tool description tells the model to "read `termination.errorCode` / `diagnostics` first", and what the
  model reads is the text).
- The **#237 R4** four cases inside `erix-run-async.test.js` pin the tmp + rename atomic write of `status.json` (ordering, old content not
  damaged, no `.tmp-` leftovers, errors reported through `statusWriteError` instead of thrown); the injection seams are
  `writeStatusFile(input, deps)` and `createAsyncRuntime({deps})`.
- `erix-run-resume.test.js` (**#207 R2**) is fully offline: real `runToolLoop` + fake provider + temporary directories (`makeTmp`), no network,
  no touching `~/.erix`. What it can kill: remove `config.run.resume` from the assembly ⇒ the second run becomes a full re-run (the first run's
  task / tool results are simply not in the context, and `rounds` recounts from 1) and goes red on the spot; change the "coordinates do not
  hold" branch into "silently start a new run" ⇒ the `provider.requests.length === 0` assertion goes red.
- Besides the loading self-proof, since #237 `erix-run-pi-load.test.js` also uses the **real `execute()`** to serialise the `details` of eight
  paths once each: `started` / `status` / `cancel` / `result` / `list` / `unknown-run` / `error` / synchronous failure (the inner library points
  at a non-existent path → the background run returns `lib_missing` immediately, no network, no model money spent).

## Checklist still awaiting a real `/reload` test by the main agent

1. **Visibility of `onUpdate`**: `onUpdate` is the documented progress channel (`AgentToolUpdateCallback`, the same usage as in
   `examples/extensions/shutdown-command.ts`), but what it renders into inside the TUI, and whether it gets lost under RPC, `--mode json` /
   print, needs one real look after `/reload` (print/json modes have no UI; the expectation is merely invisible, with no effect on the result).
2. **Whether `structuredContent` is validated a second time**: `outputSchema` declares the final payload shape (`additionalProperties` not
   tightened). If pi validates `structuredContent` strictly, `termination` carries three extra fields on the abort path — `usage` / `rounds` /
   `partial` — and they would then have to be written into the schema.
3. **The aggregation semantics of `usage`**: `AgentToolResult.usage` explicitly "does not count into the main LLM context", and the `cost`
   field we can only fill with 0 (the relay keeps that accounting). This entry with `cost: 0` shows up in the pi session totals; whether that
   matches expectations needs field confirmation.
4. **`ctx.executeTool` reusing pi's built-in read/edit/write/bash**: this implementation **does not take** that road (the task brief requires
   reusing this repository's `bin/tools.js` assembly functions). `ctx.executeTool` exists both in the local dist types and in
   `docs/extensions.md`, but there is no example case for it; switching to reuse pi's built-in tools (one fewer set of file/shell
   implementations) requires first field-testing that API's parameter and result shapes.
5. **`exposure` / `defaultActive`**: currently the default `direct` plus "activating on registration". If it should not be declared to the model
   by default (opened on demand via `pi.setActiveTools()`), the visible behaviour of `pi.getAllTools()` after `/reload` has to be confirmed.
6. **(#234 → #237 already field-tested) Can the asynchronous notification after `agent_settled` really wake the parent session?** ✅ **Field-tested
   (a real `pi --mode rpc` process)**. A real long-lived process + a real extension + a real model run: the first `agent_end` (settle) at
   `T+013955ms` (at that moment the inner `status.json` is still `running/rounds=0`) → **at `T+025992ms` a new `agent_start` really starts
   (12 037ms after settle)** → the second round calls `erix_run(action:"result", runId=…)` itself and retrieves the four-piece final state
   (`T+027957ms`), while the inner `status.json` moves from `running` to `completed/rounds=4` at `T+030012ms`. The event stream is archived in
   the same directory at `docs/tasks/active/261010-13-erix-run-async/e2e-wake-events.txt`; the timetable and this issue's review results are in
   the "real-process rpc e2e" table above.
   ⚠ **Boundary (stated plainly)**: what was verified is **rpc mode** (the event stream is directly readable); **the interactive TUI display
   layer was not verified verbatim** — specifically how `customType: "erix-run-notify"` renders on screen (this extension registers no renderer,
   so the expectation is that it shows as an ordinary message) and how steer queues inside the TUI. The wake itself ("can another round start")
   is no longer a question mark; if the TUI really does differ in display, `action:"status"` / `action:"result"` remain usable entry points.
