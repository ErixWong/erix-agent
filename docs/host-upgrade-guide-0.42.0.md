# Upgrade guide: 0.42.0 (breaking) — run-state snapshot channel removed

> Version number is a **candidate** pending user confirmation (`package.json` still reads `0.40.1`, and `0.41.0` already has a guide). Issue #1261, epic #1238.

## What changed

The `<runId>.state.json` snapshot — the engine's second persistence channel — is deleted, together with the four `TranscriptStore` contract methods that served it:

| removed | was |
| --- | --- |
| `saveRunState(runId, snapshot)` | latest-only overwrite of the snapshot |
| `loadRunState(runId)` | read it back on resume |
| `markRunState(runId, status)` | latest-only `<runId>.status.json` terminal marker |
| `loadRunStateStatus(runId)` | host-facing terminal-status reader |

Also removed: the slot primitives (`readSlot` / `writeSlot` / `quarantineSlot`, `TRANSCRIPT_SLOTS`), the `runState` / `runStateMeta` keys on round records, `deterministic.eventsWatermark`, and the helpers `measureRunStateMeta` / `validateRunState` / `boundRunState`-only-for-snapshot plumbing. `boundRunState` itself stays — it bounds the **in-memory** run state.

## Why nothing is lost

* **Recomputable facts** (`deterministic.{tools, filesWritten, lastToolCall, compactionStats, roundOutputTokens, fold.*, errors.tool, loadedTools}`) are re-derived from the ledger at resume (issue #1259, `src/loop/run-state-derived.js`).
* **Non-recomputable facts** (whiteboard, whiteboard rejections, todo, semantic state, the two one-shot quotas, the two folds-channel degradations) are event rows on the `events` channel (issue #1257, `src/loop/run-state-events.js`).
* Therefore the acceptance criterion changed from "resume is unchanged after deleting `.state.json`" to "resume is unchanged because **there is no** `.state.json`".

## What a host must do

1. **Delete the four methods** from custom stores (they are no longer part of the contract; leaving them is harmless but dead).
2. **Own the terminal status.** The engine no longer writes any status. Derive it from the outcome and store it in your own column: a run that returned a result is `succeeded` / `unverified_error` / `guard_error` according to `result.verification.status`; a thrown run is `aborted` / `failed` according to `error.termination.reason`. `RUN_TERMINAL_STATUSES` / `RUN_CLEANUP_SAFE_STATUSES` / `streamCleanupEligible` keep their meaning as the cleanup vocabulary — only the writer disappeared.
3. **Stop reading round records' `runState` / `runStateMeta`** and `deterministic.eventsWatermark` (they are no longer written).
4. **Do not delete the `events` channel rows** for runs you may still resume: they now carry the facts the snapshot 
5. **Implement `appendEvent` / `loadEvents` — they are required now** (review ① of this issue). Once the snapshot
   channel is gone the events channel is the *only* durable home of the whiteboard, todo, semantic slot, the two
   one-shot quotas and the fold-channel degradations, so a custom store without that pair no longer degrades
   quietly: assembly throws `TypeError: required persistence store is missing methods: store.appendEvent`
   (`store.loadEvents` likewise). Align the write discipline with `appendRound`: a failed event write is retried
   and then terminates the run as `persistence_failed`; an unreadable `loadEvents` refuses the resume with
   `run_state_events_unreadable` instead of resuming with empty facts.
6. **Retire the host-side snapshot column.** `erix-station`'s `chat_sessions.engine_run_state` column has no engine
   writer and no engine reader any more: stop reading it and drop it
   (`ALTER TABLE chat_sessions DROP COLUMN engine_run_state;`). Anything the host wants to keep about a run belongs
   in a host-owned column — e.g. an `engine_run_status` column holding the terminal status the host derives (item 2).
   The engine never opens that table, so nothing here is read or written by the kit.
7. Existing archives keep resuming: a ledger without event rows simply leaves those cells at their engine defaults (the same rule phase 2-b established).
8. **Implement `appendMessage` / `loadMessages` — they are required now** (issue #1270, store v2 phase 3-a-1). A custom store without that pair throws `TypeError` at assembly naming `store.appendMessage` / `store.loadMessages`; the built-in stores already provide it. **Path migration:** `.messages` joined the reserved runId sidecar suffixes (same rule as `#1232` / `#1255`), so runIds ending in `.messages` (e.g. `job.messages`) now hash to `run-h-<sha256 前 24 位>` — rename every file of that run offline (`<safe>.jsonl`, `.recovery.jsonl`, `.partial`, `.folds.jsonl`, `.events.jsonl`, `.messages.jsonl`) or the existing ledger reads as a fresh empty run. The engine does not write this channel yet (phase 3-a-2 wires it); only host-written rows land there today.
9. **`tool-executed` recovery rows are gone (issue #1273).** The recovery channel now carries exactly one
   event: `tool-result-unledgered` (the fallback row that keeps a result's content when the message-row write
   was refused). "Did this call run?" is answered from the ledger instead: a real `tool_result` row in the
   message ledger ∪ a `tool-result-unledgered` row. A settlement stub (`[erix] …`, the three engine-written
   texts in `src/loop/pending-tool-result.js`) is **not** execution evidence — `PENDING_` says the call never
   ran, `NO_EVIDENCE_` says the outcome is unknown, and `UNPERSISTED_` records a call that ran whose result
   never reached the ledger. Hosts that read `tool-executed` rows should read `tool_result` blocks (and
   `tool-result-unledgered` rows) instead; a residual `tool-executed` row in an older ledger is ignored on
   read — no throw, no migration, the same rule as #1266's `toolOutputs`.


## Terminal status vocabulary (bidirectionally synced with `RUN_TERMINAL_STATUSES`)

<!-- terminal-status-list:start -->
`succeeded`, `unverified_error`, `guard_error`, `aborted`, `failed`
<!-- terminal-status-list:end -->

This list is checked **both ways** by `test/event-tier-coverage-743.test.js` (T7): a status added to
`RUN_TERMINAL_STATUSES` without appearing here is red, and a status documented here without being in
`RUN_TERMINAL_STATUSES` is red too. Derivation: `verification.status` maps to `succeeded` /
`unverified_error` / `guard_error`; a thrown run maps to `aborted` when the signal was aborted, otherwise
`failed`.

## Unchanged

The in-memory run state object, `runState.rendered` (the block injected into the model), `result.runState`, and the `deterministic.*` rendering rules.
