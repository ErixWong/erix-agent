# Upgrade guide: 0.43.0 (breaking) — message rows move onto the `messages` channel, and `load()` projects it

> Version number is a **candidate** pending user confirmation (`package.json` still reads `0.40.1`, and `0.41.0` / `0.42.0` already have guides). Issue #1274, epic #1238, store v2 phase 3-a-2.

## What changed

| was (through 3-a-1) | is (from 3-a-2) |
| --- | --- |
| the engine appended body text as `kind: "message"` rows on the **round** channel (`appendRound`) | the engine appends them through the required `appendMessage(runId, { round, seq, role, origin, message, extId?, ts })` |
| body text lived in `<dir>/<safeRunId>.jsonl` | body text lives in `<dir>/<safeRunId>.messages.jsonl`; the main ledger keeps only round records, seed rows and host rows |
| `load()` / `loadRawRows()` never saw message rows | they **merge** the round channel with `loadMessages(runId)` **before** folding, so message rows are visible again — materialised into the legacy `kind: "message"` shape |
| `partOf` linked the shards of one logical message; `dedupKey` was a stored three-segment address | neither is written for channel rows: `dedupKey` = `<runId>:msg:<round>:<seq>` and `roundKey` = `<runId>:round:<round>` are **derived** from `(round, seq)`, and same-round `tool_result` aggregation is driven by `(round, seq)` (design §3 rules 2 and 6) |
| `origin` was only validated by the store | every engine call site **declares** it: `model` (engine-visible body text) / `tool` (engine-only tool results) / `host` (text the host hands in, e.g. what `nextUserTurnHook` returns). Never reverse-inferred from the body |

## What is guaranteed unchanged

* The host-visible `RoundRecord[]` shape of `load()`: message rows fold into their round carrier exactly as before. Every raw-row reader (seq seeding, crash-round hydration, mid-sequence anchor probes, orphan-carrier repair) keeps its row-for-row criteria — the golden fixtures for the two baseline scenarios are **byte-identical** and `BASELINE_FIXTURE_SHA256` was not touched.
* `loadMessages(runId)` still returns only that channel's rows, in append order; `listRecoveryRows()` still never sees message rows.
* Resume anchors and `recall`'s `evidenceRef`: the derived `dedupKey` is byte-identical to the old stored value for one more version (design §3 rule 6 / P4), so old references still resolve.

## What a host must do

1. **Built-in stores: nothing.** `createFileTranscriptStore` / the in-memory store already project the sidecar inside `load()` / `loadRawRows()`. **A custom store must do the projection itself**: the engine consumes `store.load()` / `store.loadRawRows()` directly (including on the resume path — `src/loop/resume-manager.js` only uses `loadMessages()` to seed the per-round `seq`), so if your store does not merge `<runId>.messages.jsonl` into those two readers, the body text is simply not visible to the engine. `src/store/message-rows.js#mergeMessageChannelRows` is exported precisely for that — reuse it instead of writing a second merge.
2. **Direct file readers**: anything that read `<runId>.jsonl` to get body text must also read `<runId>.messages.jsonl` (or switch to `loadMessages`). This includes transcript-directory file lists — each run that writes body text now creates the extra sidecar.
3. **Custom stores**: `appendMessage` / `loadMessages` were already required since 3-a-1 (assembly-time `TypeError`), so a store that assembled before already has them. If your implementation is a test stub that **discards** the row, it must now actually retain it — the engine's body text is written only there, and a discard stub silently loses every assistant turn.
4. **Stores that genuinely cannot carry the pair**: the engine detects a missing `appendMessage` at write time and falls back to the pre-swap round-channel `kind: "message"` row (same `dedupKey` / `roundKey` / `partOf`), so nothing is lost and old ledgers keep working byte-for-byte. That fallback exists only for stores **injected without assembly validation** in optional persistence mode (`persistence: "optional"` with a store that still has only the pre-3-a surface): under `persistence: "required"` a missing `appendMessage` throws a `TypeError` before the loop starts (`validateTranscriptStore`), so that path never reaches the fallback. If the method **disappears mid-run** (it was there at loop start), the engine keeps writing the legacy row so no body text is lost **and** reports it (`reason: "message_channel_capability_lost"`) — a silent downgrade back onto the round channel is not an accepted outcome. The leg is scheduled to be removed one version after this one — implement the pair.
5. **Readers of `partOf` / the three-segment `dedupKey`**: treat them as derived compatibility columns for this version and stop depending on them as stored facts; they are removed next version. Derive identity from `(round, seq)`.
6. **Tailing another run's ledger**: `src/tools/delegation/tail.js` now reads both files (the sidecar path is derived from the roster's `transcriptPath`). A host that built its own tail reader on `<runId>.jsonl` must do the same, or it will see round rows only and conclude — wrongly — that the child produced nothing. Do **not** write a second merge: reuse `mergeLedgerWithMessageChannel(rows, channelRows, transcriptPath, runId?)` (exported from `tail.js`) — it is the read side's own `mergeMessageChannelRows`, so sidecar rows get the same `<runId>:msg:<round>:<seq>` addresses that settlement rows' `partOf` points at, and the placement rules live in exactly one place. **Pass the child's `runId` when you have it** (the roster record carries it): the fallback that derives it from the rows reverse-derives from each row's own `round` / `seq` (suffix-anchored, majority-voted) precisely because a raw `runId` may itself contain `:round:` / `:msg:` — `roster.js` accepts colons and `file.js` hashes such ids rather than rejecting them — so truncating at the first marker mis-anchors the whole ledger. A missing sidecar is tolerated (old ledgers); a genuine read error is not: `tail` returns `ok: false, reason: "sidecar_unreadable"` with `detail`.

## How to verify a host upgraded correctly

* A finished run's main ledger contains **no** `kind: "message"` row written by the engine, while its `.messages.jsonl` contains exactly the body rows in `(round, seq)` order.
* Reading the run back through `load()` yields the same `RoundRecord[]` you produced before this upgrade (compare before/after on one recorded run — that is exactly what the golden test does).
* A `tool_result` row and the assistant `tool_use` it answers still land in the same model-visible turn (design §3 rule 2), and the history row table renders the same fold records.
