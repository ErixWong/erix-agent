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
4. **Do not delete the `events` channel rows** for runs you may still resume: they now carry the facts the snapshot used to hold.
5. Existing archives keep resuming: a ledger without event rows simply leaves those cells at their engine defaults (the same rule phase 2-b established).

## Unchanged

The in-memory run state object, `runState.rendered` (the block injected into the model), `result.runState`, and the `deterministic.*` rendering rules.
