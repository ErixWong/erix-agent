<!-- doc-version: 0.39.1 -->
# Host upgrade guide: 0.39.1
> Chinese version: [host-upgrade-guide-0.39.1_cn.md](host-upgrade-guide-0.39.1_cn.md).

> Scope: the 0.39.1 cut (issue #1205, PR #1206). **No library export is removed, renamed or
> re-defaulted**; TTL defaults (`2` rounds / `4000` tokens) and the `recall_ask` budget defaults are
> unchanged. One model-facing prompt gap is closed (the TTL fold placeholder and `recall_ask`'s
> `nextStep` now name `recall_read` only when it is actually on the tool surface) and the tool
> context gains one additive, engine-derived key (`recallTools`).

## 1. Read this first

| If you … | then in 0.39.1 |
|---|---|
| rely on the TTL fold placeholder to tell the model how to recover folded text | when `recall_read` is on the tool surface the placeholder header now also carries `账本仍有全文：recall_read({pattern, fromRound, toRound}) 检索` (on top of the existing note guidance / re-read command); when `recall_read` is absent or the surface is unknown the placeholder mentions neither `recall_read` nor `recall_ask`, byte-for-byte as before |
| surface `recall_ask` without `recall_read` (e.g. `--tools recall_ask`) | the `recall_ask` envelope's `nextStep` no longer names `recall_read`: it falls back to the variant without the `recall_read` clauses while keeping the executable guidance (narrow `fromRound`/`toRound`, raise the budget knobs, retry). With `recall_read` on the surface the `nextStep` strings are unchanged, and `budget_exhausted` now ends with `，或用 recall_read({pattern}) 自行检索` |
| pass a custom `retrievalHint` to `foldToolResultsForRequest` | unchanged: it still replaces the whole hint text and the engine never appends the recall line to it |
| read the tool context handed to `executeTool` | one additive key: `context.recallTools` (the names among `recall_read` / `recall_ask` on this round's tool surface; recomputed every round, `[]` when none). Hosts that ignore unknown keys need no edit |

## 2. What changes

### 2.1 TTL fold placeholder points at `recall_read` when it is on the surface (#1205)

TTL folding only rewrites the provider request view — the ledger keeps the full `tool_result` text,
and `recall_read` has been able to search `tool_result` bodies since issue #1152. The placeholder
used to advertise only `note_list`/`note_read` and a re-read command, so a model whose folded result
had left the request view re-read source files or called `recall_ask` until it hit its budget. The
placeholder now appends `账本仍有全文：recall_read({pattern, fromRound, toRound}) 检索` on both the
note-evidence and the no-note-evidence branch, **only when `recall_read` is on the tool surface**
(a `recall_ask`-only surface does not count — it additionally needs the `recallProvider` port and
has its own budget caps). The line stays inside the placeholder header and within the 200-character
stub limit (`FOLD_STUB_CHAR_LIMIT`).

### 2.2 `recall_ask` `nextStep` is surface-aware; tool context gains `recallTools` (#1205)

`recall_ask` reads `context.recallTools` (an engine-derived getter on the tool context, recomputed
with the declared tool set every round, not host configuration and not in `CONTEXT_OPTION_NAMES`).
When it does not contain `recall_read`, the `recall-runner` selects the variant of the `nextStep`
text without the `recall_read` clauses for `found`, `budget_exhausted`, `parse_failed` and
`model_insufficient`. On a surface that does mount `recall_read`, every `nextStep` string is the
pre-0.39.1 text, except that `budget_exhausted` now ends with `，或用 recall_read({pattern}) 自行检索`.

## 3. What does not need to change

No export, option name, store signature, dependency or default changed. `retrievalCommand` on the
TTL degradation record and the `取回:` line in the placeholder are unchanged; the 200-character stub
collection (`collectTtlFoldStubs`) is unchanged. Hosts that do not pass `recallTools` to
`foldToolResultsForRequest` see byte-for-byte the old placeholder text.
