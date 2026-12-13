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
| `message` | | — | Only meaningful with `action:"steer"`: the message to inject into **the inner run** (a non-empty string; missing it or whitespace-only ⇒ `bad_params` on the spot). See "Steering at the round boundary" (issue #753 C2) |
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

`async: true` turns "one complete multi-round run" from "a tool call that blocks the main session" into
"dispatch + handle + completion notification". The six mechanisms **reference** the UX / policy of
`pi-subagents`, and the implementation is written by this extension itself (this extension **does not
import** it, so "copied line by line" cannot be self-proved in this repository; the comparison against
upstream line numbers, item by item, is in
`docs/research/2026-10-13-pi-subagents-async-attribution.md`). The one and only point of **substantial
divergence** is the process model (see "6. Limits" below).

### 1. The handle is returned immediately

```jsonc
// erix_run({task, cwd, sessionDir, async:true}) 的返回（实测 5ms 就回来了，见下面时间戳）
{ "runId": "erix-run-2026-10-11T04-31-06.030Z-636c52", "status": "running",
  "cwd": "/tmp/234-e2e-work", "model": null, "maxRounds": 8, "timeoutMs": 120000,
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
`model` is the override value the host requested; if it was not passed it is `null` (= use the model of
the configuration slot), no name is invented.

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
| `handleOf` (the handle `async:true` returns as soon as it dispatches, **a deliberate subset**) | 9: `runId`/`status`/`cwd`/`model`/`maxRounds`/`timeoutMs`/`sessionDir`/`statusPath`/`quiet` | at dispatch time **there is no final result yet**, the four fields do not exist; the point of a handle is to hold `runId` in order to query, not to give a result. This ticket **did not touch its semantics** |
| the summary rows of `action:"list"` | 12 (`runId`/`status`/`cwd`/`model`/`rounds`/`termination`/`ok`/`createdAt`/`finishedAt`/`elapsedMs`/`sessionDir`/`statusPath`) | one table lists every run, `diagnostics`/`finalText` would blow the context out of the water; details go through `status`/`result` |

Both key sets are pinned by tests (`#234 R1` / `#234 R2` / `#237 R2` / `#276 R2⑤`), so changing them has to
be a conscious decision.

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

##### 摘句柄要有归属，owner 回来要补投（issue #800）
### 4b. 轮边界转向：`action:"steer"`（issue #753 C2）
#### 行为（逐条都是可测的）
#### 拒绝面：三种收不到，全都不谎称已投递
#### 零行为变化（为什么没 steer 的 run 不会被动到）
#### 全量账 `steerLog`：投进收件箱 ≠ 被消费（issue #942）
#### 生产接缝：默认 `runJob` 必须逐键转发 `nextUserTurn`（#753 C2 的落地缺陷）
### 5. `timeoutMs` 定时器归 run 级（不在 `execute()` 里）
### 5b. `session_shutdown` 按会话归属收口（issue #658）+ 定时器归属（issue #875 S2）
### 5c. 续跑坐标也在 `status.json` 的**顶层**（issue #659 第 6 格）
### 6. 限制（写死，不要猜）
### 不阻塞实测（真扩展 + 真模型 + 真 relay）
### 真进程 rpc e2e（#237 复核：唤醒仍生效 + `auto_retry` 已消失）
## 续跑：resume（issue #207 R2）
### 坐标：`resume` 只认这三种写法
### 语义（四件必须知道的事）
### 坐标不成立 ⇒ 明确报错（不静默起新 run）
### 与异步作业账本的关系
### 诚实边界（没覆盖的）
## 模型配置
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
### 思考档（reasoning effort）：工具参数口子里没有，**配置槽位里一行就能设**（主 agent 2026-10-13 抓包实测）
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
## 内层工具集
## 边界：不得依赖 `bin/`（已知缺口，本单只立规则）
## 取消与超时
## 返回结构
### `details` 必须可 JSON 序列化（issue #237）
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
## 进度
## 成本提示
## 终稿核验 finalGuard（issue #314，默认关）
### 证据面：存活窗口 ∪ 账本（issue #797）
### 交付物判据的两种语义：布尔 vs 命名（issue #391）
### 最坏开销与两个坑（为什么不能靠默认值）
### 红线：其它面一律没动
## 测试
```bash
node --test test/examples/*.test.js                                   # 离线：core 单测 + 异步面 + details 形状 + pi 装载自证
ERIX_PI_SMOKE=1 node --test test/examples/erix-run-core.smoke.test.js   # 真机冒烟（一次真调用）
```
## 待主 agent `/reload` 实测的清单
