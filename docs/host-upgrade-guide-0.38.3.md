<!-- doc-version: 0.38.3 -->
# Host upgrade guide: 0.38.3
> Chinese version: [host-upgrade-guide-0.38.3_cn.md](host-upgrade-guide-0.38.3_cn.md).

> Scope: the 0.38.3 patch cut (issue #1138). **No API is removed, renamed or re-defaulted for explicit
> configuration.** Three engine-side sizing/deadline defaults change for hosts that leave them unset, and
> summarizer failures gain one additive `details` key (`failFast`). An explicitly passed
> `maxSummarizerInputBytes` / `summarizerBudgetMs` / `summarizerTimeoutMs` stays authoritative verbatim.

## 1. Read this first

| If you … | then in 0.38.3 |
|---|---|
| omit `maxSummarizerInputBytes` and rely on a window-derived budget | the default is no longer a flat 48 KiB: it becomes `max(49152, floor(tokenBound / 8) * 4)` where `tokenBound = max(1024, floor(budgetTokens) - 2048)` (1 Mi window ≈ 332 KiB) |
| omit `summarizerBudgetMs` on a chunked fold | the whole-step deadline is derived as `max(30000, chunkCount × 15000)`; non-chunked single-shot keeps 30000 |
| pass those caps explicitly (e.g. station's `summarizerTimeoutMs: 60000`, `summarizerBudgetMs: 300000`) | nothing changes — explicit values stay authoritative |
| branch on summarizer failures | `summarizer_failed.details.failFast === true` marks "remaining budget could not pay for the remaining chunks at the observed per-call latency"; it is only copied from engine-owned error details |
| run a small-budget fold (`budgetTokens` in the low thousands) | unchanged from 0.38.2: the derived cap falls back to the 48 KiB floor and the token bound is not used as a chunk ceiling |

## 2. What changes

### 2.1 Derived summarizer input cap (#1138)

`fold-llm`'s default summarizer input byte cap scales with the window-derived token bound instead of being a
flat 48 KiB (1 Mi window: 49 sequential summarizer calls → about 7). The orchestrator hands the **derived
byte cap** to the built-in `fold-llm` via the engine-internal `maxSummarizerInputBytes` option; `tokenBound`
itself goes only to the provider summarizer. With no window configuration the cap stays 49152.

### 2.2 Derived whole-step deadline (#1138)

When `summarizerBudgetMs` is omitted, a chunked fold's deadline is `max(30000, chunkCount × 15000)`; the
non-chunked single-shot path stays at 30000. `error.details.budgetMs` / `spentMs` report the effective
deadline.

### 2.3 Fail-fast and late final call (#1138, #1140)

`rollingSummarize` tracks the observed per-call latency and, when the remaining budget cannot pay for the
remaining chunks, fails immediately with `summarizer_timeout` (terminal `summarizer_failed`,
`details.failFast: true`, plus `observedCallMs` / `remainingChunks` / `wouldNeedMs`). A final call that
returns after the deadline is reported as an ordinary timeout (no `failFast`). `details.failFast` is only
forwarded when the error details are engine-owned (`detailsOwnedByEngine === true`).

## 3. What does not need to change

No export, option name, store signature or dependency changed. `package.json` `files` ships the 0.38.3
upgrade guides. Hosts that explicitly configure the summarizer caps need no edit; hosts relying on the
defaults get the derived sizing automatically.
