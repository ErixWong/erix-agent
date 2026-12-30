# Upgrade guide: 0.43.0 (breaking) — message rows move onto the `messages` channel, and `load()` projects it

> Version number is a **candidate** pending user confirmation (`package.json` still reads `0.40.1`, and `0.41.0` / `0.42.0` already have guides). Issue #1274, epic #1238, store v2 phase 3-a-2.

> **Coming from 0.40.1?** This guide is only the 0.43.0 step. Read the three guides in order — **0.41.0 → 0.42.0 → 0.43.0** — because the breaking lists **stack**: 0.41.0 deletes `partialPersistence` and the `.partial.jsonl` sidecar, 0.42.0 deletes the `.state.json` snapshot and its four store methods, and 0.43.0 moves message bodies onto the `messages` channel and additionally ships **3-b / 3-c / #1281** (below). Skipping a guide means missing a deletion; nothing here migrates an already-running process in place.

## What changed

| was (through 3-a-1) | is (from 3-a-2) |
| --- | --- |
| the engine appended body text as `kind: "message"` rows on the **round** channel (`appendRound`) | the engine appends them through the required `appendMessage(runId, { round, seq, role, origin, message, extId?, ts })` |
| body text lived in `<dir>/<safeRunId>.jsonl` | body text lives in `<dir>/<safeRunId>.messages.jsonl`; the main ledger keeps only round records, seed rows and host rows |
| `load()` / `loadRawRows()` never saw message rows | they **merge** the round channel with `loadMessages(runId)` **before** folding, so message rows are visible again — materialised into the legacy `kind: "message"` shape |
| `partOf` linked the shards of one logical message; `dedupKey` was a stored three-segment address | neither is written for channel rows: `dedupKey` = `<runId>:msg:<round>:<seq>` and `roundKey` = `<runId>:round:<round>` are **derived** from `(round, seq)`, and same-round `tool_result` aggregation is driven by `(round, seq)` (design §3 rules 2 and 6) |
| `origin` was only validated by the store | every engine call site **declares** it: `model` (engine-visible body text) / `tool` (engine-only tool results) / `host` (text the host hands in, e.g. what `nextUserTurnHook` returns). Never reverse-inferred from the body **on the write path**. Read-side legacy compat (#1285): an **old** row with no declared `origin` gets a fallback inference (`tool_result`⇒`tool`, `assistant`⇒`model`, `user` w/ no result⇒`host`, else blank); a declaration always wins |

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
 7. **`appendRound` stays required — its removal version is deliberately NOT pinned (issue #1285, design §10 P7).** Since 3-a-2 (0.43.0) the message **body** left it for the `messages` channel, so it now carries **only the round envelope** (`round` / `roundKey` / `response` / `usage` / …), and `load()` projects that envelope back into a `RoundRecord[]`. It is still the **only** writer of that envelope — the port has no `rounds`-channel write method yet — so **keep implementing it; do not delete it on the strength of this version**. It retires in the same 0.x cut that (a) ships a `rounds`-channel write method carrying the envelope **and** (b) makes `load()` build the envelope from that channel instead of from the round row; until both hold there is no version to name (pinning one would promise a deletion with no replacement to land on, the same trap the 0.42.0 snapshot removal avoided). **Do not confuse this with the fallback row in item 4 or the `partOf` / `dedupKey` compatibility columns in item 5** — those are unrelated and do follow a "remove one version later" schedule; `appendRound` does not. Authoritative wording: `docs/host-consumer-contract.md` (TranscriptStore capability tier, `appendRound retirement`).

## Additional host-visible changes in this cut (phases 3-b / 3-c, and #1281)

The same 0.x cut that carries 3-a-2 also carries three other host-visible changes that, before this guide, were written down only in the CHANGELOG:

### 3-b — host pre-write becomes "receive only" (Plan C)

`appendUserTurn(runId, text, options?)` gains `options.mode`:

* **default `"row"`** — the pre-3-b behaviour, byte-for-byte unchanged (this is what keeps the crash-resume golden baseline intact). No host change is required on this path.
* **`mode: "pending"`** — the host **only records a receipt**: it appends one `input-pending` event to the `events` channel and touches **neither** the `messages` channel **nor** the round numbering. The idempotency key (`inputPendingEventKey`) is bound to the host `extId`, so re-receiving the same text is idempotent (one event, not two). A store without `appendEvent` throws a `TypeError` naming it.

The real user `message` row is written later by the **engine** at materialisation (`materializePendingInputs`, `origin: "host"`, a fresh round). "Materialised" is a **derived predicate**: once the `extId` has landed as a message row the pending event counts as consumed — pending events are append-only and never deleted, and a crash-resume replay skips whatever already landed via `appendMessage`'s `extId` uniqueness (no "revoke succeeded but the message was still consumed" two-step window). `projectPendingInputs(rows)` returns un-materialised pending inputs as trailing pseudo-rows carrying `pending: true` + `extId`; the engine's own read strips them, and a host reader should too.

**What a host must do**: nothing unless you opted into `mode: "pending"` — the default is byte-for-byte the old behaviour. If you did, stop assuming a host pre-write lands a message row immediately: look for the `input-pending` event, and treat the message row as the engine's to write.

### 3-c — `append_seq`: one cross-table global order

Rows on the three channels (`messages`, rounds on the main ledger, `events`) now share one ledger-level **monotonic** integer `append_seq` (`src/store/append-seq.js`). It is stamped on every write; an idempotent replay keeps the row's original number, and the field is exempt from the dedup-conflict fingerprint (so a number never reads as a payload conflict).

* **Host-visible**: `load()` / `loadRawRows()` / `loadMessages()` / `loadEvents()` return rows ordered by `append_seq` when **every** row carries one; if any row lacks it (old ledgers, or rows an external writer placed directly), they fall back to on-disk order. On read the column is stamped **non-enumerable** — `row.append_seq` is readable, but `Object.keys(row)` and `JSON.stringify(row)` do not show it, so the object you receive is byte-for-byte the shape it was before.
* **What a host must do**: nothing required. If you previously trusted array position across channels, you may now sort by `row.append_seq` when it is present and treat its absence as "use array order".

### #1281 — round records stop writing `textPreview` / `l0facts` / `foldedPayload`

New round records (those written by `appendRound`) no longer carry these three keys — each is a derived or duplicated copy (`textPreview` is a plain-text copy of `response.content`; `l0facts` recomputes from messages via `extractL0Facts`; `foldedPayload` was an advisory archive copy whose text already lives on the `messages` channel and which resume never read back).

* **Read-side compatibility stays**: reading an **old** record that still carries them keeps working — the projection falls back to `textPreview` for display, resume prefers a present `l0facts` and otherwise recomputes it, and `recall` retrieves folded text verbatim from the full ledger's messages. `foldedPayloadMeta` is kept (its `rejectedByHost` flag is no longer set), and the old "strip the archive to fit the size cap" degradation is retired (the archive is no longer written, so the trigger is gone).
* **What a host must do**: stop depending on these three keys being present on a **new** round record — read them defensively, as "old-record only". If you relied on `foldedPayload` to archive full folded bodies, you now own that copy.

### #1284 — round records stop writing `foldedFacts`; the fold stand-in is recomposed on read

A new round record no longer carries `foldedFacts`. The durable copy of the fold stand-in is the **`folds` channel row** alone (one row per fold, 12 columns): `foldedFacts.text` is stored in `description`, and `store.load()` recomposes the key onto the round record that carried the fold when you read it back.

* **What a projected `foldedFacts` contains**: `{ text, title?, from, to, rounds, partialRound?, bytes, foldId, seq }` — exactly the columns. `text` is byte-identical to the body that used to be written (same byte cap, applied on the write side). Keys that were never columns — `source`, `origin`, `strategy`, `fingerprint`, `summary`, `increment`, `toolCalls`, `truncated`, `degradeReason` — are **absent**: the projection invents nothing.
* **Where those keys live now**: the `onFoldSummary` payload, at the engine boundary, verbatim (that is also where `truncated` / `degradeReason` / `source` are still truthful). A host that read them off the round record must subscribe to the hook or read the `folds` channel.
* **Carrier matching**: the projection attaches to the row whose own `foldedRoundRange` matches the fold's `{from, to}` (that key and the retired one were always written under the same condition), then falls back to the cut point, then to fold order. Two folds landing on one row merge their ranges, exactly as the last assignment did before.
* **Old ledgers**: byte-for-byte. A round record that already carries `foldedFacts` is returned unchanged — the projection never overwrites an existing key.
* **What a host must do**: (1) stop reading `record.foldedFacts.source` / `.strategy` / `.truncated` from a **new** ledger — take them from `onFoldSummary`; (2) a custom store must implement `appendFold` / `loadFolds`, otherwise a new fold's stand-in survives only in that run's in-memory fold ledger (and after a restart `source` / `origin` are no longer decidable); (3) to recompose the same text from a fold record yourself, use the exported `composeFoldFactsText({ fold, rounds, recoveryHint, maxBytes })` (`src/compact/fold-text-compose.js`) instead of writing a second copy of the rule.

## How to verify a host upgraded correctly

* A finished run's main ledger contains **no** `kind: "message"` row written by the engine, while its `.messages.jsonl` contains exactly the body rows in `(round, seq)` order.
* Reading the run back through `load()` yields the same `RoundRecord[]` you produced before this upgrade (compare before/after on one recorded run — that is exactly what the golden test does).
* A `tool_result` row and the assistant `tool_use` it answers still land in the same model-visible turn (design §3 rule 2), and the history row table renders the same fold records.
