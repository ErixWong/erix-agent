<!-- doc-version: 0.38.4 -->
# Host upgrade guide: 0.38.4
> Chinese version: [host-upgrade-guide-0.38.4_cn.md](host-upgrade-guide-0.38.4_cn.md).

> Scope: the 0.38.4 cut (issues #1144, #1149, #1152, #1154, #1155). **No library export is removed,
> renamed or re-defaulted.** One default changes for callers of the `erix_run` pi extension (`async`
> now defaults to `true`), three fixes land in rolling fold / recall, and `collectRoundMessagesInRange`
> rows gain one additive field (`unitRanges`).

## 1. Read this first

| If you … | then in 0.38.4 |
|---|---|
| call the `erix_run` pi extension without `async` | it now dispatches **asynchronously** and returns a handle `{runId, status, cwd, model, maxRounds, timeoutMs, sessionDir, statusPath, quiet}`; pass an explicit `async: false` to keep the old blocking call. The library entry APIs (`runToolLoop` / `runErixRun`) are unchanged |
| run a fold where one round's concurrent tool results exceed the chunk ceiling | the fold splits that `tool_result` message into **fold-only** pieces (canonical transcript untouched) instead of failing the run with `fold_chunk_oversized`; content that cannot be split still fails closed |
| search the ledger with `recall_read({ pattern })` / `recall_ask` for text that came from a tool result | it is now found: `tool_result` block bodies and `tool_use` block **inputs** contribute searchable text (the tool `name` does not) |
| read `collectRoundMessagesInRange(rows, from, to)` output | each row gains `unitRanges` (`Array<[start, end)>`, one per original block inside the joined `text`); `text` itself is byte-for-byte unchanged |
| rely on `recall_ask` `grep` / `evidenceRefs` | `grep` matches **per unit** (context clamped to that unit), one hit per matching block; a `charRange` spanning units is rejected; a hit is only counted as shown when it is fully inside the result text the model actually received |

## 2. What changes

### 2.1 `erix_run`'s `async` defaults to `true` (#1144)

An omitted `async` returns the handle right away and the inner run keeps running in the background of
the same process, with the final result delivered through a notification. Callers that relied on the
blocking call must pass `async: false`. The extension is shipped in `examples/pi-extension`; the
library APIs are untouched.

### 2.2 Rolling fold splits oversized `tool_result` messages (#1149)

`chunkFoldPayload` never cut inside a message, so a single round whose tool results exceeded the chunk
bound (for example four concurrent `readFile limit:2000` calls) made the whole fold fail fast with
`fold_chunk_oversized` and the run ended with no final answer. A `tool_result` message over the bound is
now split into fold-only pieces (each keeps its `tool_use_id` / `is_error`, contiguous `partRange`, the
canonical transcript is unchanged); a multi-message transaction can be split the same way. Chunk
diagnostics carry `reason` and `items[]` (with round number).

### 2.3 Recall sees `tool_result` bodies and `tool_use` inputs, per block and per unit (#1152 #1154 #1155)

- `messageTextUnits` now contributes the text of `tool_result` blocks (string content = one unit; a
  `{type: "text"}` array = one unit per inner text block, never concatenated) and of `tool_use` block
  inputs (string as-is; object/array as `JSON.stringify(input)`; absent / `null` / empty string = no
  unit; the tool `name` is not searched).
- `collectHits` reports one hit per matching block instead of stopping at the first one, so a message
  merged from several `tool_result` blocks (`partOf` shards) returns every hit.
- `collectRoundMessagesInRange` reports `unitRanges`; `recall_ask`'s `grep` matches per unit and clamps
  its ±40-character context to that unit; `buildEvidenceForPointers` rejects a `charRange` spanning
  units; `markShown` is decided after the result text is truncated, by each candidate's real offset.
- A `unitRanges` value that is present but broken (empty array, invalid entries, explicit `null`) fails
  closed (no hits for that row) instead of falling back to whole-line matching; a missing field keeps
  the old whole-line behaviour.

## 3. What does not need to change

No export, option name, store signature or dependency changed; `text` in
`collectRoundMessagesInRange` rows and every existing `evidenceRef` coordinate are unchanged. Hosts
that pass `async: false` to `erix_run` (or do not use the extension) and hosts that do not depend on
recall need no edit.
