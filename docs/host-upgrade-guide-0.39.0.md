<!-- doc-version: 0.39.0 -->
# Host upgrade guide: 0.39.0
> Chinese version: [host-upgrade-guide-0.39.0_cn.md](host-upgrade-guide-0.39.0_cn.md).

> Scope: the 0.39.0 cut (issues #1169, #1174, #1176, #1177, #1178, #1189, #1192, #1194, #1195, #1198,
> #1200, #1202). **No library export is removed, renamed or re-defaulted.** Two breaking-or-visible
> behaviour changes: streaming observers now fire live even with retry configured (#1169), and
> `max_tokens` truncation carrying `tool_use` drops the round and nudges a retry (#1192). Several
> context-budget defaults and history-block / summary shapes changed (#1174, #1195, #1198, #1200,
> #1202), and CLI defaults now mount the recall tools (#1194).

## 1. Read this first

| If you … | then in 0.39.0 |
|---|---|
| host `stream: true` **and** configure retry (`retry: { attempts: n }` / `ERIX_RETRY_ATTEMPTS`) | `onDelta` / `onReasoningDelta` / `onToolCall` now fire **incrementally** on every attempt, including attempts that will fail — no longer buffered and flushed in one burst after the successful attempt |
| render streamed text / reasoning / tool-call cards in such a host | on a `recovering` event you MUST discard the current attempt's uncommitted text, reasoning and pending streaming tool-call drafts (do **not** clear on `attempt: 1` — that event also fires for `max_tokens` continuations in the same round). The CLI does this in stream mode by printing a `[retrying attempt a/maxAttempts]` separator on stderr |
| assert usage in such a host | unchanged: with retry configured, `onUsage` and the `usage` event still emit only once an attempt succeeds (a failed attempt's reported usage is never leaked). Without retry they fire as reported |
| pipe the CLI's `--stream` output | the failed attempt's streamed fragments are already written to **stdout**; the `[retrying attempt a/maxAttempts]` separator goes to **stderr** (a stdout-only pipe therefore sees the fragments of both attempts; a merged `2>&1` stream also sees the separator) |
| consume `foldedFacts` or render the history block | `foldedFacts.legacy` does not exist and never shipped (issue #1159 was never released); the history block is rendered as the design's four-tier gradient again — detailed `第 a–b 轮 · <title>：<description>` lines, `第 a–b 轮 · <title>` lines, then grouped `第 a–b 轮 · 共 n 折` lines. No first-line-derived title is emitted |
| rely on the default fold budgets / summary size | history layer budget is `min(window × 4%, 32000)`; the board budget is `clamp(floor(window × 0.5%), 300, 4000)` (128k 655 / 256k 1310 / 512k 2621 / 1M 4000); the summary output default is `max(1400, board + 700)` (256k 2010). An explicit `context.maxSummaryTokens` still wins verbatim |
| parse the summarizer output | only `标题：` / `描述：` / `白板：` are produced; `## 行动` / `## 遗留` / `## 关键词` are gone. When there is no `## ` section, `parseSummarizerMeta`'s `body` falls back to the description text. `board_rejected` with `round: 0` means the board was rejected while shrinking the window/message budget and the run continues |
| run a thinking model with tools | `src/providers/openai.js` fills `reasoning_content: " "` on every historical assistant message that lacks the key (only when thinking is not explicitly disabled, the provider is a reasoning provider and `payload.tools` is non-empty) |
| use the CLI `chat` / `repl` / `--delegate` | `recall_read` / `recall_ask` are now on the default tool surface (reading each run's own ledger) and `capabilities.ports.recallProvider` is wired when `recall_ask` survives `--tools`; `--tools` can still allowlist them by name |
| see `max_tokens` end a round that carried `tool_use` | the whole round is discarded (no partial tool execution), a fact-tier `max_tokens_tool_use_dropped` event carries `maxTokens` and the dropped `tool_use` blocks, and the model is nudged to resend in batches; 3 consecutive drops (`continuationLimit`) end with `continuation_exhausted` |

## 2. What changes

### 2.1 Streaming observers fire live regardless of retry (#1169)

`queueEvent` in `src/loop/provider-runner.js` used to buffer `delta` / `reasoning_delta` /
`tool_call` / `usage` per attempt whenever `retryAttempts > 0` and flush them only after the attempt
succeeded. Now `delta`, `reasoning_delta` and `tool_call` are dispatched immediately
(`dispatchAttemptEvent`) whatever `retryAttempts` is, matching the `retry: false` cadence. Only
`usage` keeps the queued path: `dispatchAttemptEvent` also emits the fact-tier `usage` event, and
dispatching it live would leak a failed attempt's usage; `usage` is therefore still replayed after
the attempt succeeds (and `recovered` still fires before that replay).

Hosts with retry configured must react to `recovering` (emitted between a failed attempt and the next
one) by clearing that attempt's uncommitted drafts: text, reasoning and streaming tool-call cards.
Do not hook `attempt: 1`: it also fires for `max_tokens` continuations within the same round.

### 2.2 History block shape returns to the four-tier gradient (#1174)

`src/compact/history-render.js` is restored to the design §3.1–3.5 renderer. Newest folds render as a
detailed log line `第 a–b 轮 · <title>：<description>` (atomic — it fits or degrades, never
truncates), older folds render title-only as `第 a–b 轮 · <title>`, and the oldest are grouped into
`第 a–b 轮 · 共 n 折` (with `（不连续）` on a gap); then the collapse line and `CANNOT_FIT_NOTE`.

`foldedFacts.legacy` does not exist: issue #1159 introduced it, but 0.39.0 is the first release that
would have carried it and it is deleted here, so no released version ever exposed the key. Titles are
no longer derived from the first line of the summary; `titleFallback` and the derived row title are
gone (`title` is emitted only when the model gave one).

### 2.3 Fold budgets, summary shape and summarizer prompt (#1195, #1198, #1200, #1202)

All of these derive from the configured context window (`src/board-budget.js`) and fall back to the
old constants when no usable window is known:

- History layer budget: `min(window × 4%, 32000)`.
- Board budget: `clamp(floor(window × 0.5%), 300, 4000)` — **final ratio is 0.5%** (128k 655,
  256k 1310, 512k 2621, 1M 4000; #1200 and #1202 raised it from 0.3% to 0.4% to 0.5%).
- Summary output default: `max(1400, board + 700)` — 256k 2010; an explicit
  `context.maxSummaryTokens` stays verbatim authoritative and is never enlarged.

The summarizer prompt now asks only for `标题：` / `描述：` / `白板：` (issue #1198): the board's
recommended structure is 约束 / 待办 / 教训 / 当前阶段 (no `## 事实`), copying log details is
forbidden, and an explicitly emptied board is written `白板：（空）`. It no longer asks for
`## 行动` / `## 遗留` / `## 关键词`; legacy content moves into the board's `## 待办`, verification
conclusions and literal terms move into `描述：`, and a body with no `## ` section falls back to
the description text. `parseSummarizerMeta` also tolerates multi-line descriptions, half-width
colons and bold prefixes (`**标题**：`, issue #1177).

`board_rejected` with `round: 0` means the board was rejected during a window/message-budget shrink
path and the run continues by re-running the window; `round` is otherwise the round that produced
the rejected board.

### 2.4 `max_tokens` truncation carrying `tool_use` (#1192)

When a model response stops on `max_tokens` while containing `tool_use` blocks, that round is
discarded entirely — none of its `tool_use` blocks execute. A fact-tier `max_tokens_tool_use_dropped`
event is emitted with `maxTokens` and the dropped blocks (`id` / `name` / any already-bound input),
and the model is nudged (through the normal nudge channel) to resend the work in smaller batches.
Three consecutive truncated rounds (`continuationLimit`) end the run with the existing
`continuation_exhausted` termination reason.

### 2.5 `reasoning_content` fallback for thinking + tools (#1189)

`src/providers/openai.js` adds `reasoning_content: " "` to every historical assistant message that
lacks the key, but only when all three hold: thinking is not explicitly disabled on the final
request, the provider is a reasoning provider, and `payload.tools` is a non-empty array. Requests
without tools and non-thinking paths are byte-for-byte unchanged.

### 2.6 CLI default tool surface mounts recall (#1194)

`bin/cli.js` (`chat`) and `bin/repl.js` now include `recall_read` / `recall_ask` on the default tool
surface, reading the run's own ledger; `--delegate` child runs mount them against their own child
ledger. When `recall_ask` remains on the final surface after `--tools`, the CLI adapts the main
provider (`chat` or `chatStream`) into `capabilities.ports.recallProvider`. `--tools` still acts as
a name allowlist and can filter the recall tools out.

## 3. What does not need to change

No public export, option name, store signature or dependency changed. The two deletions in this cut
stay off the public export surface: `src/tools/providers.js` (#1163) was never exported from
`src/tools/index.js` or the package root, and the `@deprecated` 0.31 exports removed by #1181
(`extractL0Fact`, `extractL0`, `parseSummary`, `parseReflectionSummary`, `removeRecord`,
`resolveFileReadMaxBytes`) are internal-module exports only. Hosts with `stream: false`, with no
retry configured, or that already render deltas live and ignore a failed attempt's fragments need no
edit for #1169; usage delivery is byte-for-byte unchanged. Hosts that pass an explicit
`context.maxSummaryTokens` keep that value verbatim.
