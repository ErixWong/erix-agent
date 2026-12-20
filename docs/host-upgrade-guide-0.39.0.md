<!-- doc-version: 0.39.0 -->
# Host upgrade guide: 0.39.0
> Chinese version: [host-upgrade-guide-0.39.0_cn.md](host-upgrade-guide-0.39.0_cn.md).

> Scope: the 0.39.0 cut (issue #1169). **No library export is removed, renamed or re-defaulted.** One
> behaviour change: streaming observers now fire live even when retry is enabled.

## 1. Read this first

| If you … | then in 0.39.0 |
|---|---|
| host `stream: true` **and** configure retry (`retry: { attempts: n }` / `ERIX_RETRY_ATTEMPTS`) | `onDelta` / `onReasoningDelta` / `onToolCall` now fire **incrementally** on every attempt, including attempts that will fail — no longer buffered and flushed in one burst after the successful attempt |
| render streamed text / reasoning / tool-call cards in such a host | on a `recovering` event you MUST discard the current attempt's uncommitted text, reasoning and pending streaming tool-call drafts (do **not** clear on `attempt: 1` — that event also fires for `max_tokens` continuations in the same round). The CLI does this in stream mode by printing a `[retrying attempt a/maxAttempts]` separator on stderr |
| assert usage in such a host | unchanged: with retry configured, `onUsage` and the `usage` event still emit only once an attempt succeeds (a failed attempt's reported usage is never leaked). Without retry they fire as reported |

| pipe the CLI's `--stream` output | the failed attempt's streamed fragments are already written to **stdout**; the `[retrying attempt a/maxAttempts]` separator goes to **stderr** (a stdout-only pipe therefore sees the fragments of both attempts; a merged `2>&1` stream also sees the separator) |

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

## 3. What does not need to change

No export, option name, store signature or dependency changed. Hosts with `stream: false`, with no
retry configured, or that already render deltas live and ignore a failed attempt's fragments need no
edit; usage delivery is byte-for-byte unchanged.
