# Architecture and Interface Contract - erix-agent

> Chinese version: [architecture_cn.md](architecture_cn.md)

## 1. Data flow overview

```text
Caller                         erix-agent                         LLM API
  |                               |                                  |
  |  system / initial messages    |                                  |
  |  tools / executeTool          |                                  |
  |  provider / TranscriptStore   |                                  |
  |-------------- runToolLoop --->|                                  |
  |                               |-- compact before a round        |
  |                               |-- provider.chat or chatStream -->|
  |                               |<-- canonical response ----------|
  |                               |-- tool_use -> executeTool ------>| Caller-owned code
  |                               |<-- tool_result ------------------|
  |                               |-- completion / stall / judge     |
  |                               |-- round archive                  |
  |<------------- result ---------|                                  |
```

The runtime owns one task lifecycle: start, execute, stop, resume, and emit
events. Tool implementations, persistence, and model transport remain explicit
injection points. `provider` performs model I/O, `store` performs persistence
when supplied, and `executeTool` is the host's tool boundary; the loop does not
discover or implement tools by itself.

The CLI may add its own output-archive behavior around tool execution. That is
outside the library contract and is not performed by `runToolLoop`.

## 2. Canonical message model

The runtime uses one internal block format. The OpenAI-compatible adapter converts
to and from the wire representation; a host that speaks another protocol brings its
own provider object and converts outside this library.

```js
/**
 * @typedef {(
 *   {type:"text", text:string} |
 *   {type:"image", url?:string, base64?:string, mediaType?:string, [key:string]:any} |
 *   {type:"reasoning", text:string, [key:string]:any} |
 *   {type:"tool_use", id:string, name:string, input:object, [key:string]:any} |
 *   {type:"tool_result", tool_use_id:string, content:string, is_error?:boolean, [key:string]:any} |
 *   {type:"raw", protocol:string, payload:any}
 * )} Block
 *
 * @typedef {Object} CanonicalMessage
 * @property {"system"|"user"|"assistant"} role
 * @property {string|Block[]} content
 *
 * @typedef {Object} ToolSchema
 * @property {string} name
 * @property {string} [description]
 * @property {object} inputSchema
 *
 * @typedef {Object} ChatResponse
 * @property {Block[]} content
 * @property {string} stopReason
 * @property {{input_tokens?:number, output_tokens?:number, cacheRead?:number, cacheWrite?:number}} [usage]
 */
```

`validateMessages` enforces the canonical message rules:

- Roles are limited to `system`, `user`, and `assistant`; system messages must
  precede conversation messages.
- `tool_use` blocks are legal only in `assistant` messages, and `tool_result`
  blocks are legal only in `user` messages.
- An assistant message containing tool calls must be followed immediately by a
  user message containing the matching tool results. Tool-use IDs must be
  non-empty, unique within the assistant message, and match the result IDs.

`groupIntoRounds` treats the system messages and the first real user message as
the immutable head. A round containing tool calls is the assistant message and
its immediately following user tool-result message; every other message is a
single-message round. This grouping is applied to canonical messages before
protocol-specific serialization.

## 3. Core interfaces

### 3.1 Providers

The package exports separate provider factories. There is no
`src/providers/index.js` and no exported generic `createProvider` factory.

```js
/**
 * @typedef {Object} LlmProvider
 * @property {(req: object) => Promise<ChatResponse>} chat
 * @property {(req: object) => Promise<ChatResponse>} chatStream
 * @property {string} model
 * @property {"openai"} protocol — the in-tree factory only emits `"openai"`; any other
 *   value (e.g. `"anthropic"`) comes from a host-supplied provider or is historical (#926)
 */

createOpenAIProvider({
  endpoint,
  apiKey,
  model,
  model_name,
  fetchImpl = fetch,
  transport,
  protocol = "openai",
  timeoutMs,
  timeout,
  requestTimeoutMs,
  firstByteTimeoutMs,
  streamIdleTimeoutMs,
  streamTotalTimeoutMs,
  timeouts,
  clock,
  maxTokens,
  maxOutputTokens,
  temperature,
  topP,
  thinking,
  reasoning,
  reasoning_effort,
  enable_thinking,
  chat_template_kwargs,
  providerOptions,
  frequency_penalty,
  presence_penalty,
  response_format,
  model_type,
  supports_reasoning,
  thinking_format
}) => LlmProvider

```

**`createOpenAIProvider` is the only provider the package ships.** The library speaks
exactly one wire protocol (OpenAI-compatible `chat/completions`); it contains no
conversion, payload shaping or parameter policy for any other protocol. A host that
speaks something else builds the duck-typed `{ protocol, model, chat, chatStream }`
object itself and converts to canonical messages on its own side — the engine only
calls `provider.chat()` / `chatStream()` and never looks at `protocol`.

The factory also accepts the snake-case timeout aliases and the
provider-specific reasoning/payload fields implemented in
`src/providers/openai.js`. `model_name` is an alias for `model`; `protocol`
defaults to `"openai"`. `endpoint`, `apiKey`, and the selected model must be non-empty
strings. The default request timeout is `120000` ms. Without explicit
phase-specific settings, streaming uses a `120000` ms first-byte timeout,
`120000` ms idle timeout, and `300000` ms total timeout. The legacy
`timeout`/`timeoutMs` setting remains one request-wide deadline.

`chatStream` emits optional `onDelta`, `onReasoningDelta`, `onToolCall`,
`onUsage`, and `onEvent` callbacks supplied on the request. The OpenAI adapter
uses chat/completions serialization and SSE parsing and returns `ChatResponse` in
canonical form.

Provider failures are represented by `KitError`. HTTP status classification
maps 408 to `timeout`, 429 to `rate_limited`, 401/403 to `auth`, 5xx to
`server`, 400/422 to `invalid_request`, 404 to `not_found`, and 409 to
`conflict` (issue #179; the three added codes are non-retryable, exactly like
the `unknown` they replaced), and every other status to `unknown`. Fetch and
abort failures are classified separately, and the error carries `retryable`
plus available status, phase, and elapsed-time metadata.

### 3.2 `runToolLoop`

`runToolLoop` is the single-task lifecycle entry point. Its current option
surface has **three stations**, and the station decides the spelling:

- the **capability plane** and the permanent **top-level** keys (behaviour
  carriers, identity containers, the tool list) stay top-level;
- every **data** knob lives under the `config` namespace — `config.input.*`,
  `config.run.*`, `config.tuning.*`, `config.timing.*`, `config.folding.*`,
  `config.guard.*`, `config.metadata.*`;
- the **flat** spellings the pre-0.28 drafts showed (`system`, `timeoutMs`,
  `toolResultTtl`, `initialMessages`, `context`, …) are **retired**: the name
  gate rejects them on the spot and the message names the canonical home, e.g.
  `unknown runToolLoop option: "timeoutMs" (its canonical home is
  config.timing.timeoutMs; the flat spelling is rejected)`.

The authoritative table (which leaf lives in which group, and the version each
flat key was retired in) is in `docs/host-consumer-contract.md`.

```js
runToolLoop({
  // capability plane + permanent top-level keys (not data — unchanged)
  provider,
  tools = [],
  executeTool,
  store,
  todoStateProvider,
  semanticStateProvider,
  modelConfig,
  session,
  runState,
  signal,
  onRound,
  onJudge,
  onToolResult,
  onPersistenceError,
  onObserverError,
  onDelta,
  onReasoningDelta,
  onToolCall,
  onUsage,
  onEvent,
  // the config plane: data only (this subtree must survive a JSON round-trip)
  config: {
    input: {
      system,
      wrapup = true,
      initialUserMessage,
      messages,          // the leaf; the flat `initialMessages` is retired
    },
    run: {
      maxRounds = 8,
      reflection,
      stallDetection = { window: 4 },
      completion = { signals: [], maxNoToolRounds: 3 },
      // maxTokenContinuations / writeToolNames / writeToolPathKeys are NOT leaves: they are
      // engine-internal defaults (3 / ["writeFile","edit"] / ["path","file_path"]) and issue #229
      // retired the three config.run leaves that used to expose them.
      runId,
      resume = false,
      stream = false,
    },
    tuning: { maxTokens, temperature, topP },
    timing: { timeoutMs, deadlineMs, retry = false },
    folding: { context, toolResultTtl = 2, toolResultFoldMinTokens = 4000 },
    guard: { deliverablesTimeoutMs = 30000 },
    metadata: { modelMetadata, model, expert, user, task, requestId, toolContext },
  },
}) => Promise<{
  finalText,
  messages,
  transcript,
  rounds,
  truncated,
  termination,
  verification,
  runState?,
  usage,
  compactionStats,
}>
```

`config.input.messages` takes precedence over `config.input.initialUserMessage`.
With `config.run.resume: true`, `restoreResume` (`src/loop/resume-manager.js`)
rebuilds the loop state from the transcript ledger, the persisted run-state
record, and the recovery rows for `config.run.runId`, using the persisted
messages and round state instead of the initial messages. It does not read a
run snapshot.

There is no interval-throttled persistence of streamed assistant text any more:
issue #1250 deleted that channel (the `config.run.partialPersistence` leaf, the
half-written-text recovery event, the timer in the orchestrator and the
`<runId>.partial.jsonl` sidecar). A crash therefore loses the in-flight round's
assistant text, and resuming regenerates that round; the crash **site** is still
reconstructed from the ledger (unfinished `tool_use` blocks plus unledgered
tool-result recovery rows), so tool side effects are never re-run.
`config.run.stream` is now a plain boolean with no prerequisite attached.

`executeTool` receives one structured execution object:

```js
({ id, name, input, context, signal }) =>
  Promise<string|{content:any, metadata?:object, success?:boolean}|Error>
```

The structured form receives the merged `toolContext` plus `expert`, `user`,
`task`, `session`, and `requestId` values. The loop adds execution metadata and
converts failed results to canonical `tool_result` blocks with `is_error`.
Legacy duck-typed results, including `{ data, success, ... }`, are normalized
for compatibility but deprecated.

`writeToolNames` (`["writeFile", "edit"]`) and `writeToolPathKeys` (`["path", "file_path"]`) are
engine-internal defaults, not host knobs (issue #229 retired the `config.run.writeToolNames` /
`config.run.writeToolPathKeys` leaves — no host ever passed them). They are **not** judge-only: the
same pair feeds the engine's own ledgers — `rawWritePaths` (the `fileWrites` ledger, issue #388/#711)
and `buildTimeline` (the timeline rebuilt on resume, `src/loop/resume-manager.js`). The engine does
not infer write tools from their names. For each of those write tools, the path keys are tried in
that order to extract a path.

#### Completion, retries, and termination

- `config.timing.retry` is opt-in. `false` or omission performs no provider
  retry. With an object, `attempts` defaults to `2` retries after the initial call,
  `backoffBaseMs` defaults to `1500`, `backoffMaxMs` defaults to `10000`, and
  `sleepImpl` defaults to the loop's abort-aware sleeper. Only errors marked
  `retryable` are retried.
- A present assistant message with no text, tool call, or reasoning blocks is
  retryable. `config.timing.retry: {}` therefore retries this empty response
  twice after the initial call; the CLI reads `ERIX_RETRY_ATTEMPTS` (default
  `2`) for the same policy.
- `config.run.completion` defaults to `{ signals: [], maxNoToolRounds: 3 }`. A
  completion signal can stop a no-tool response, and after tool use the no-tool
  streak stops at `maxNoToolRounds`. `config.run.completion: false` disables
  this policy.
- `config.run.stallDetection` defaults to `{ window: 4, mode: "consecutive" }`:
  the whole window must hold the same tool signature. Pass `{ mode: "appear" }`
  to treat a signature anywhere in the window as a stall, or `false` to disable
  detection. `ERIX_STALL_MODE` can provide the mode unless the option is
  explicitly `false`.
- `maxTokenContinuations` is an engine-internal default of `3` (issue #229 retired the
  `config.run.maxTokenContinuations` leaf: no host ever passed it, so it was an internal default
  mis-exposed as a knob). A response ending with
  `stopReason === "max_tokens"` can therefore receive up to three continuation
  calls in the same round.
- `config.run.maxRounds` defaults to `8` and must be a positive safe integer. Normal
  termination reasons are `end_turn`, `no_tool`, `stall`, `max_rounds_cap`,
  `judge_done`, and `continuation_exhausted`; aborts and
  uncaught failures use `aborted` and `failed`.

When enabled, `config.input.wrapup` appends the end-of-turn instruction
requiring this JSON shape:

```json
{"done":true,"summary":"Task summary","output":"Final result for the user"}
```

The parser requires `done` to be an own boolean property. `done: true` makes
the response complete and replaces `finalText` with `output` or `summary`;
`done: false` continues the loop. `config.input.wrapup: false`, or
`ERIX_NO_WRAPUP_INSTRUCTION=1`, disables instruction injection, JSON parsing,
`finalText` replacement, and wrap-up normalization together. Optional
normalization is enabled by `ERIX_WRAPUP_NORMALIZE=1` or
`config.run.reflection.wrapupNormalize === true`.

The **deliverables gate** is the engine's terminal check. Issue #1338 deletes the
host-supplied `finalGuard` provenance callback that used to sit here, together with its
`accept` / `skip` / `revise` verdict, its retry budget and its `findings` comparison:

```js
deliverables: [
  { name: "report-exists", check: (facts) => existsSync(path.join(facts.cwd, "report.md")) },
  … at most 20 entries, unique non-empty names …
]
```

`config.guard` now has exactly one leaf: `deliverablesTimeoutMs` (issue #1338 renames it
from `finalGuardTimeoutMs`; value and default `30000` unchanged, a non-positive or
non-finite value falls back to the default), and `finalGuardMaxRetries` is deleted with
the revise loop. The gate runs on the terminal decision for the stop paths `end_turn`, `no_tool`,
`judge_done`, `max_rounds_cap`, `stall`, `continuation_exhausted`, and an
abort outranks it. All criteria passing produces `verification.status === "verified"`.
Any criterion that fails — including one that throws, returns an invalid result, or
exceeds the timeout — produces `"unverified"` with
`verification.reason === "deliverables_failed"`. The termination reason becomes
`deliverables_unverified` only when the stop was a budget stop (`max_rounds_cap` /
`stall` / `continuation_exhausted`); every other stop keeps its own reason. Declaring no criterion produces
`"skipped"` with reason `"no_checks"`: nothing was checked, which is not a claim that
the answer is correct. On `judge_done`, `max_rounds_cap` or `continuation_exhausted` a
failing criterion first buys **one** extra round (the gap round) before the verdict
stands.

The result shape is:

```js
{
  finalText,
  messages,
  transcript,
  rounds,
  truncated,
  termination: { reason, detail?, forcedFinal? },
  verification: {
    // issue #1338：guard 时代的第四档 `"error"` 已删（抛错/挂住的判据记成「那条没过」⇒ `unverified`）。
    status: "verified" | "unverified" | "skipped",
    reason?,
    detail?,
    metrics: {
      // issue #1338：guard 时代的键（`verified` / `skipped` / `revised` / `unverified` /
      // `guard_error`）已删——它们与 `status` 是同一条事实的第二把尺。剩下的键只做可观测性：
      deliverables_checked, deliverables_failed,   // present only when criteria were declared
      deliverable_gap_rounds,                      // present only when a gap round actually ran
    }
  },
  runState?,
  usage: { input_tokens, output_tokens, cacheRead?, cacheWrite? },
  compactionStats: [{
    compacted,
    foldedRounds,
    tokensBefore,
    tokensAfter
  }]
}
```

`transcript` is the current in-memory message snapshot. The configured
`TranscriptStore` is the persistence/archive interface and is separate from
that return value.

#### Reflection and judge governance

If `config.run.reflection` is omitted, `config.run.maxRounds >= 16`, and
`ERIX_NO_REFLECTION` is not `1`, the loop enables `{ enabled: true }`
automatically. `config.run.reflection: false` disables it;
`config.run.reflection: true` enables it with the defaults below. An object can
configure:

```js
config: { run: { reflection: {
  enabled,
  roundJudge = true,
  judgeIntercept = true,
  judgeIntervalRound = 10,
  judgeInterceptTimeoutMs = 30000,
  judgeFailureLimit = 3,
  extensionStep = Math.max(8, Math.floor(config.run.maxRounds * 0.5)),
  maxRoundsCap = Math.max(config.run.maxRounds, 256),
  // issue #1219: the default is **derived**, not a fixed 2 — it is exactly the number of
  // extensions maxRoundsCap can hold (extending is the judge's call; the counter is not an
  // independent cost gate, it only runs out at the cap).
  maxExtensions = maxRoundsCap > config.run.maxRounds
    ? Math.max(1, Math.ceil((maxRoundsCap - config.run.maxRounds) / extensionStep))
    : 1, // an explicit value (including 0) always wins
  wrapupNormalize,
  judge: { provider }, // `evaluator` retired (issue #498 S4c)
  onReflection,
} } }
```

`ERIX_NO_ROUND_JUDGE=1` disables the end-turn judge independently of tool
interception. The round judge evaluates an `end_turn` response with a separate
or shared provider. Only `done: true` with `confidence >= 0.7` yields
`judge_done`; `done: false` injects a corrective continuation message. Parse
failures and evaluator errors degrade to the normal governor, and the round
judge is disabled after `judgeFailureLimit` consecutive failures.

At `nearLimit` (`budgetRounds >= floor(effectiveMaxRounds * 0.8)`) the judge
prompt additionally requires `extend`, `extendReason`, and `plan`; this
applies to both the end-turn judge and the next interception audit, so a
model that never emits `end_turn` still reaches the extension decision.
`extend: true` (while `extensionCount < maxExtensions` and below
`maxRoundsCap`) adds `extensionStep` rounds to the effective budget and
injects the plan as a continuation message; `direction: "off_track"` turns
that continuation into a change-of-approach instruction. `extend: false`
nudges the model to converge instead. A missing or unparseable `extend`
field means no extension (fail-closed); the final budget round falls back to
the forced no-tools final answer.
When extension is **not** allowed (quota spent, or `effectiveMaxRounds` already
at `maxRoundsCap`), `nearLimit` is no longer a stop point (issue #1219):
`decideWithEvaluation` defers to `decideRoundAction`, so the loop keeps running
the remaining budget — stall / no-tool / repeated-error / memory-loss governance
still applies — and terminates through the ordinary `max_rounds_cap` path.

After `judgeIntervalRound` tool executions, the next tool call is transparently
audited. A `done: false` audit blocks the original execution and returns an
audit result to the model. Audit errors and timeouts degrade to direct
execution. A judge result with `direction: "off_track"` does not block the
tool; it adds a direction hint to the next model context. `onJudge` receives
round and interception decisions, including degraded decisions.

The governor is deterministic and side-effect free. It handles repeated
errors, memory-loss responses, no-tool streaks, stall streaks, time
deadlines, judge-driven extensions, and completion. Judge extensions add
`extensionStep` rounds up to `maxRoundsCap`, at most `maxExtensions` times. The
default `maxExtensions` is **derived** (issue #1219): it is exactly the number of
extensions `maxRoundsCap` can hold — `max(1, ceil((maxRoundsCap - maxRounds) / extensionStep))`
when `maxRoundsCap > maxRounds`, `1` otherwise — so the counter never binds before the cap:
`maxRounds=16` with the default cap `256` ⇒ 30 extensions, `maxRounds=100` ⇒ 4
(`100→150→200→250→256`). `maxRoundsCap` is the only hard round ceiling; when extension is no
longer allowed the run does not stop at the 0.8 `nearLimit` threshold either; unless another stop
path ends it earlier (`judge_done`, completion, `stall`, `no_tool`, abort), it runs the rest of
`effectiveMaxRounds` and ends with `max_rounds_cap` / `truncated: true`. An explicit value —
including `0`, which disables extensions (such a run no longer stops early at the 80% threshold;
absent any other stop it spends its whole starting budget) — always wins.
The task brief used by judge and wrap-up is selected in this order:
`config.metadata.task`, `config.folding.context.task`, then the latest user
text in the entry transcript.

Judge interception uses a 6,000-token conversation budget, round-judge requests
cap output at 1,024 tokens and set `reasoning_effort: "none"`. Raw judge output
is retained in `judge.log`. The final budget round keeps the tool surface (issue
#1029); the wrap-up is a dedicated forced-final request — `tools: []` plus an
instruction that forbids any tool call — and it does not consume a round
(`rounds` unchanged).

#### Prompt cache (issue #192, revised by #926)

The library no longer places cache breakpoints. Breakpoint marking
(`cacheBoundary` on the system prompt / first user message / rolling tail) and the
`config.input.cacheStablePrefix` switch existed to emit Anthropic `cache_control`
markers; with the Anthropic adapter retired they would be a knob that changes
nothing, so both are gone.

What remains is the accounting half, which is protocol-independent: the OpenAI
response's `prompt_tokens_details.cached_tokens` is normalized into
`usage.cacheRead` (`src/messages/openai-normalization.js`), and a host that sets
`usage.cacheRead` on the way in gets it serialized back as `cached_tokens`. OpenAI
caches prefixes automatically, so nothing has to be marked for it to happen.

### 3.3 Compaction

```js
/**
 * @typedef {Object} CompactionStrategy
 * @property {string} name
 * @property {(messages: CanonicalMessage[], budgetTokens: number) => boolean} shouldCompact
 * @property {(messages: CanonicalMessage[], options?: object) => Promise<CompactResult>} compact
 *
 * @typedef {Object} CompactResult
 * @property {CanonicalMessage[]} messages
 * @property {boolean} compacted
 * @property {number} foldedRounds
 * @property {number} tokensBefore
 * @property {number} tokensAfter
 * @property {CanonicalMessage[]} [foldedPayload]
 * @property {{from:number,to:number}} [foldedRoundRange]
 * @property {object} [navigationRecord]
 */
```

The `config.folding.context` option accepts `strategy`, `budgetTokens`,
`keepRounds`, `toolContext`, and `task`. Strategy options forwarded by the loop
include `summaryRole` (default `"user"`), `recoveryHint`,
`stripHistoricalImages` (default `false`), `onBeforeFold`, `onAfterFold`, and
`stubFor` (`protectedMessage` was retired by issue #898), plus `keepRatio`
(default `0.5`, issue 261201-06) — the single depth knob: retained original
rounds may occupy at most `keepRatio × budget`. `keepRounds` is a **legacy**
knob that only takes effect when the host sets it explicitly. If no
`config.folding.context` budget is configured, the loop does not compact. If a
budget is configured without a strategy, the loop injects the built-in
`fold-llm` strategy (issue 261127-12); there is no mechanical fallback any
more.

```js
computeBudget({ contextWindowTokens, maxOutputTokens, toolDefinitionTokens = 0 }) => number
```

`computeBudget` subtracts `maxOutputTokens`, safety headroom and the tool-definition
cost from `contextWindowTokens`; headroom is the greater of `2000` tokens and 10% of
the context window, rounded up. `toolDefinitionTokens` is the estimated cost of the
serialized tool definitions that travel with the request (issue #892) and defaults to
`0`; the loop recomputes it whenever the tool surface changes
(`src/loop/tool-surface.js`), because it is a subtrahend of both the derived budget
and the hard window input limit. All inputs must be safe integer token counts, and
the resulting budget must be positive.

The built-in strategy is:

```js
createFoldLlmStrategy({
  summarizer,
  maxSummaryTokens = 1400, // DEFAULT_SUMMARY_MAX_TOKENS in src/compact/fold-llm.js
  ...options
})
```

Folding groups and removes complete rounds. `rollingSummarize`
(`src/compact/rolling-fold.js`) is the fixed-length rolling rewrite: each chunk
is sent together with the previous draft (`draft_i = rewrite(draft_{i-1} + chunk_i)`),
so the cost stays linear in the number of chunks. Issue 261201-07 deleted the
mechanical `sliding-window` strategy, `budget-fit` and `safeTruncateMessages`,
together with the `compaction_strategy_fallback` event and
`degradeReason = "budget_fallback_mechanical"`.

When the request is still over budget after folding, the loop splits the newest
round (`splitRoundForBudget`, `src/compact/split-round.js`): everything before
that round's last transaction is folded, and — only if that is still too big —
the transaction itself is sliced at code points keeping the **tail** — only when that transaction
is a **single sliceable plain-text message**; a multi-message transaction (or unsliceable content) is
left whole, and the request may still exceed the budget. A partial
round is recorded as `foldedFacts.partialRound` and is **not** counted as a
folded round. If the request still does not fit, the provider reports
`context_window_exceeded`; there is no silent truncation and no best-effort
copy.

Issue #898 retired the `protectedMessage` knob together with
`compactionStats[].protectedDowngraded`: no message is exempt any more. What keeps
the removed text recoverable is the ledger itself — every folded message is durable
as its own `messages` row and stays reachable through `recall_read` (issue #896).
The `foldedPayload` archive copy that used to ride along on the round record was
stopped by issue #1281 (it duplicated text the ledger already holds; only
`foldedPayloadMeta` is still written).

#### Tool-result TTL folding

Independent of context compaction, old or large tool results can be folded in
the provider request view. `config.folding.toolResultTtl` defaults to `2` rounds
(`0` disables it), and `config.folding.toolResultFoldMinTokens` defaults to
`4000` estimated tokens. At `age === ttl - 1`, a warning round asks the model to extract
important facts with `note_take` — but only on note evidence (issue #741: the whole
note family on the host-supplied tool surface **and** a `note_take` write in the visible
ledger that is paired, payload-confirmed and not later revoked); with either fact
missing, that round asks for a re-read of the source file instead. At the TTL, the
request view replaces the result with a navigation digest and, for suitable JSON, a
JSON skeleton; a `readFile` call additionally gets one runnable retrieval command.
Checkpoint and transcript persistence retain the full tool-result text.
`note_*`, todo, error, and explicitly protected results are not folded.

### 3.4 Model configuration providers

```js
// published from the package entry (issue #929)
loadModelSlot(source) => slot        // one model slot, from a config object or a JSON path
createProviderForSlot(slot) => LlmProvider
```

**Since issue #929 the package entry publishes no model-config factory at all.**
`createStaticModelConfigProvider`, `createJsonFileModelConfigProvider`,
`createModelConfigResolver`, `resolveApiKey` and `CONFIG_LEAF_BINDING` were removed
from `.`; the modules stay in `src/config/` and `bin/` imports them by path, but a
host must not reach for them through `erix-agent`. The published route is
`loadModelSlot` → `createProviderForSlot`, or feeding `endpoint` / `apiKey` / `model`
straight into `createOpenAIProvider`. **The environment-variable provider is not
published either** (`createEnvModelConfigProvider` retired with the 0.31 bundle; the
`src/config/env.js` module simply reads one config from a prefix and ignores the slot
argument): a host that reads its configuration out of the environment implements the
same duck-typed `resolve(slot)` itself.

`resolveApiKey` (module-level in `src/config/api-key.js`, **not** a package export)
checks `apiKey`, then the environment variable named by `apiKeyEnv`, then the file
named by `apiKeyFile`. A readable credential file is warned about when
group/other-readable, but is not rejected. The resolved configuration is passed to a
provider factory by the host.

### 3.5 `TranscriptStore`

```js
/**
 * @typedef {Object} TranscriptStore
 *   Required methods (issue #78, widened by #1261 and #1270):
 * @property {(runId:string, record:object) => Promise<void>} appendRound
 * @property {(runId:string) => Promise<object[]>} load
 * @property {(runId:string, event:object) => Promise<boolean|void>} appendEvent
 * @property {(runId:string) => Promise<object[]>} loadEvents
 * @property {(runId:string, message:object) => Promise<boolean|void>} appendMessage
 * @property {(runId:string) => Promise<object[]>} loadMessages
 *   Optional folds channel (ADR-022):
 * @property {(runId:string, fold:object) => Promise<object>} appendFold
 * @property {(runId:string) => Promise<object[]>} loadFolds
 *   Host-facing optional terminal-status reader (not consumed or validated by the engine):
 *   Optional ledger recovery-row capability (issue #769):
 * @property {(runId:string, record:object) => Promise<boolean|void>} appendRecoveryRow
 * @property {(runId:string) => Promise<object[]>} listRecoveryRows
 * @property {(runId:string) => Promise<void>} clearRecoveryRows
 */
```

The memory implementation is a cloned in-process `Map`. The file
implementation stores one JSON object per line in
`<safeRunId(runId)>.jsonl`, plus the run-state **event rows** (the facts the
ledger cannot recompute: whiteboard, todo, semantic slot, the two one-shot
quotas, the fold-channel degradations) in
`<safeRunId(runId)>.events.jsonl`, the **messages channel** rows (issue #1270,
`appendMessage` / `loadMessages`) in `<safeRunId(runId)>.messages.jsonl`, and the
**folds channel** rows (ADR-022, optional) in `<safeRunId(runId)>.folds.jsonl`;
recovery rows are appended to a separate
per-run `<safeRunId(runId)>.recovery.jsonl`. Every sidecar is a file of its own,
append-only, read through its own reader, and each `.jsonl` suffix it owns is a
reserved runId suffix, so one run's main ledger can never land on another run's
sidecar. The former snapshot sidecars
`<safeRunId(runId)>.state.json` and `<safeRunId(runId)>.status.json` are gone:
issue #1261 (store v2 phase 2-d) deleted the whole snapshot channel.
`appendRound` is idempotent by
`dedupKey`, `roundKey`, or the run/round key generated by the store.

The store is designed for one writer per `runId` and process. On the **write**
path it repairs a complete JSONL record missing its final newline and isolates an
incomplete trailing fragment (so a `.corrupt.*` file is a sign of the next write,
not of a read); the **read** path never rewrites the ledger — since issue #1231
`load()` / `loadRawRows()` read only and skip an unreadable tail fragment. That
is what makes it safe for one process to read a transcript another one is
appending to. Cross-process locking is outside the store contract.

`runToolLoop` uses `config.run.persistence: "required"` by default when a store is
provided and validates the **six** required methods before the provider is
called — `appendRound`, `load`, `appendEvent`, `loadEvents`, `appendMessage`,
`loadMessages` (issue #1261 review
① promoted the events pair, because with the snapshot channel deleted it is the
only durable home of those facts; issue #1270 promoted the messages pair the same
way). The recovery-row and folds methods remain optional
capabilities; the four run-state methods (`saveRunState` / `loadRunState` /
`markRunState` / `loadRunStateStatus`) no longer exist on the contract at all.
When an optional method is absent, the engine emits one
`persistence_capability_degraded` event per missing method (`{type, runId,
method, detail}`; deduplicated for the whole run) and skips that persistence
— the run completes normally, only mid-flight crash resume is unavailable.
Run-snapshot persistence was retired in 0.33.0 (issue #838) and the channel was
then deleted outright in issue #1261: no `.state.json` / `.status.json` is written,
no snapshot is read on resume, and there is no fallback to one — resume rebuilds run
state from the ledger plus the event rows.
`config.run.persistence: "none"` is an explicit no-op mode. Writes to methods the store does advertise use the
loop retry policy; an exhausted write emits a `persistence_error` through
`diagnostics.error` and terminates with `reason: "persistence_failed"`.
Ledger appends record each round: when a required append fails before a tool has
run in the current round it reports `sideEffect: "not_started"`, and when it
fails after a tool has run it reports `sideEffect: "executed_uncommitted"` (the
side effect happened but was not committed). Resume replays pending tool calls in
their original order; the pending calls are derived from the ledger by
`resumePendingTools` on the resume path (`src/loop/orchestrator.js`), not read
from a run snapshot. Hosts must still make side-effecting
`executeTool` implementations idempotent. Tool schemas may declare
`replay: "safe" | "unsafe"` (omission defaults to unsafe), which is applied when
recovering the pending tool calls. The engine-level
`config.run.replayPolicy` defaults to `"per-tool-declaration"`; setting it to
`"always-replay"` ignores that declaration during recovery. Under the default,
safe calls replay as before and
unsafe calls are skipped and returned to the model as interrupted tool results;
the optional `tool_replay_decision_required` event marks them for host
resolution.

The safe file-name namespace keeps simple IDs matching
`[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*` readable, except `"."`, `".."`, and
the reserved `run-h-` prefix. Other IDs become `run-h-` followed by the first
24 hexadecimal characters of their SHA-256 digest.

### 3.6 Tool providers and `ToolRegistry`

```js
/**
 * @typedef {Object} ToolProvider
 * @property {(sel?:{set?:string}) => Promise<ToolSchema[]>} listTools
 */

createToolRegistry({ executors, schemas }) => {
  executeTool,
  resolveTools(provider, sel)
}
```

**Tool providers are host-built.** The three factories that used to sit here
(`createStaticToolProvider`, `createJsonFileToolProvider`,
`createCompositeToolProvider`) retired with the 0.31 bundle: a `ToolProvider` is
a duck-typed `{ listTools(sel) }` object, so the host writes the one it needs
instead of importing a factory.

The executor map is the code-owned capability set. A `ToolProvider` selects
schemas and can overlay descriptions and constraints, but cannot introduce an
executor that is absent from the registry. `resolveTools` fails with
`KitError("tool_unknown_executor", ...)` for such a schema. Registry execution
validates `required`, property `type`, and `maxLength` before calling the
executor; invalid input becomes an error string and does not reach the
executor. Direct `runToolLoop` callers that do not use `createToolRegistry`
are responsible for their own input validation.

A host-built provider selects `sel.set` or `default`; merging several providers
by name is the host's own composition. The
`erix-agent/tools` subpath exports the tool registry, the
canonical file tools (`src/tools/file-tools.js`, issue #184) and the skill-package
loader (`src/skills/loader.js`, issue #197). These are opt-in helpers, not an
implicit tool set installed into `runToolLoop`, and none of them is on the package
root export. Two history facts that are easy to collapse into one wrong sentence:
the jail helpers (`JailError` / `createJail`) together with the `createFileTools`
of that day were deleted in the **0.6.0** breaking window (commit `a8cd193`; 0.5.1
was the last release that carried them), and `createFileTools` came back in
**0.18.0** as the canonical implementation named above. The jail never came back —
per ADR-009 the library provides no security boundary. Model-facing retrieval has two families. **Notes** are note-first **when there
are notes to point at**: `note_list` then `note_read` (the 0.8.0 "recall
adapters" were a different, retired mechanism). **Folded history** is served by
the ledger recall layer (issue #896), which is what makes folding lossless in
practice: `recall_read` is a deterministic, verbatim read of the ledger (by
round, by grep-style pattern, or by an `evidenceRef` fingerprint), and
`recall_ask` is a **sub-agent sub-loop** that reads the archived bodies so the
main context never has to — it gets `grep` (primary) and `slice` (fallback) as
native tools, keeps its own bounded accumulator, verifies every returned
`evidenceRef` against the ledger (sha256), and sends a fresh request per turn
(no growing conversation ⇒ linear cost). Since issue 261202 it is the default
protocol (`context.recallProtocol: "subagent"`); `"pointers"` opts back into the
legacy single-shot path, which fails with `context_window_exceeded` on any
archive larger than the model window. Since issue #741 **the fold substitute and the TTL
placeholder** say so only on evidence (the note family on the tool surface plus a
successful `note_take` in the visible ledger — paired with a result for that
`tool_use_id`, its payload confirming success, and not later revoked by a successful
`note_forget`); otherwise those two places state that no recoverable decision record
exists, with the reason (one of: no note tools, no note write, notes revoked, no note
evidence), and **their** text drops every `note_*` mention. **Coverage, as of issue #746 is a registered roster, not a claim that every prompt site is
clean** (the sentence this paragraph used to carry, "coverage is exactly those two entry points",
became false with #746; `test/prompt-note-coverage-746.test.js` reddens any wording that slides
back into the unqualified universal, and it reddens a roster that over-claims). Two gates of
different strength are in play and must not be merged: the **tool-surface gate** (is the whole
`note_*` family on the assembled surface?) and the **ledger-evidence gate** (that, *plus* a
`note_take` write in the visible ledger that still resolves right now).

**On the full evidence gate (surface + ledger)** — these are retrieval instructions; they say
"where to fetch it now": #741's TTL placeholder — `foldToolResultsForRequest` in
`src/loop/tool-result-ttl.js`, which resolves the recall verdict once per request view — and
#741's fold substitute, whose advertising sentence is decided by `resolveFoldRecoveryHint` →
`noteRecallFromMessages` in `src/compact/helpers.js` while the mechanical substitute itself is
rendered by `src/compact/fold-statistical.js` and `src/compact/fold-llm.js` (that file's own
comment at line 352 calls it 机械替代物). Plus #746's aggregate-limit stub (`src/loop/aggregate-budget.js`)
and the per-output stub (`src/loop/run-snapshot-executor.js`, same wording as the
aggregate stub), plus the `bin/` sites that carried guard wording: the run-state summary and the
revise pointer (`bin/final-guard.js`), and the fold-stub suffix plus the capture recovery hint
(`bin/final-guard-support.js` and that file's `buildCaptureRecoveryHint`) — issue #1338 deletes the
guard verdict these sites spoke for, so the revise pointer and the capture recovery hint leave with
it, while the run-state summary and the fold-stub suffix survive as the deliverables gate's
wording), plus the
two child-run sites in `bin/delegation.js` (its fold stub and recovery hint), which share the
**child's own tool surface** with the parent-side derivation — the single source of truth review
round 2 asked for. The child's system prompt is not in this class: it is the child-side twin of
capability-statement item 1 below, on the tool-surface gate alone, and its surface fact is the
**child's own name list** (round 3, must-fix ①: `notes` is derived from `toolNames` instead of
being handed in separately by the caller). The evidence here is an **assembly fact plus the ledger**, never the `--no-notes` flag: a `--tools`
allowlist strips the family just as well, and reading only the flag misses that.

**Capability statements — deliberately on the tool-surface gate only, never on the ledger gate**
(each carries its reason; this is a judgement, not a to-do list):

1. The `[Your situation]` paragraph and the "exact values must come from" bullet of the CLI
   system prompt (`bin/system-prompt.js`), and the archive notice (`bin/tools.js`), all derived
   from the assembled tool surface through `notesOnToolSurface`; `bin/delegation.js`'s child-run
   prompt is the **child-side twin of the same site**, derived through `notesOnToolNames` (the
   name-list side of the same `hasNoteToolSurface` truth). Four reasons: (a) they are assembled **before the run
   starts** (once for `chat`, once at REPL session start), where there is no ledger to consult —
   scoring them against the four #741 states could only ever land on "no note writes", which
   reports "not known" as "this run recorded nothing": the mirror image of the error #746 fixed
   on the guard side; (b) the sentences are **capability claims** ("this session ships `note_*`;
   look before you re-read"), whose truth depends only on the assembly fact, which *is* gated —
   and the action sentences are no exception: they are a **conditional workflow** whose trigger is
   the model's own state ("you need an early detail and cannot recall it"), not a claim that the
   note is there; rewriting them as existence claims ("the notes you recorded", "the notes
   contain") would be the lie; (c) forcing the ledger gate in would mean plumbing `messages` into the assembly layer
   (`chat` has no history; the REPL would have to re-assemble per round) and would buy exactly one
   new falsehood: "the family is present, but this run could never have written anything";
   (d) the default rendering is pinned **byte-for-byte by goldens**
   (`buildCliToolsSystemPrompt() === CLI_TOOLS_SYSTEM_PROMPT`, `test/fixtures/cli-golden.json`,
   plus the host-side "default list line is byte-identical" assertion in `examples/pi-extension`):
   wiring the ledger gate necessarily rewrites that default, so demanding the four #741 states
   here pays a golden re-bake and still buys back the falsehood in (a).
   **Reverse guard:** if an existence claim shows up in those paragraphs,
   `test/prompt-note-coverage-746.test.js` goes red — and its probe now passes an `archiveDir`,
   so the archive-notice branch is inside the scanned text (round 2's probe did not, which is how
   an existence-claim mutation there slipped through).
2. The read-only tool whitelist text in `src/loop/run-snapshot-executor.js`, where `note_list`
   names a *permitted* tool (#195) — a capability statement, not a retrieval instruction; the
   evidence gate would false-positive there.
3. The memory-loss nudge (`src/reflection/governor.js`) is the **low-risk tier**: it never
   commands a tool call, so #746 only made its wording conditional ("if this run has notes …") and
   kept a re-read fallback. It runs inside the engine and could reach the context, but its job is
   "you may have lost something", not "the notes definitely contain it"; the whole-family gate
   would turn a nudge into noise.
4. `examples/pi-extension/erix-run-core.js`'s `buildSystemPrompt` is the host-side twin of item 1,
   but it **is not yet on the tool-surface gate** — see the paragraph below.

The evidence-backed sentence is conditional retrieval guidance; it never claims this result's key
points are already recorded. Note availability stays host configuration — the engine writes no
notes.

The roster above is registered, not a claim of universal cleanliness: item 4, the host site
(`examples/pi-extension/erix-run-core.js`, whose `buildSystemPrompt` calls
`buildCliToolsSystemPrompt` without `notes`), is **known to be still unconditional** — its inner
run may pass `notes: false`, so that prompt can still name `note_*` tools that are not on the
surface. The fix is one line (derive `notes` from the inner tool surface), but that host lives
outside the `src/` and `bin/` surfaces this branch touches, so #746 left it alone; the coordinate
and the consequence are recorded in the issue #746 work report.

## 4. Source layout

The authoritative, current source tree lives in the **Module map** section of
`README.md` — a hand-maintained **directory-level overview** (one line per area, updated
in the same PR that adds or removes an area; AGENTS.md §2 — the gates that reconciled it
are gone since issue #967, and it is not generated from the directory) — so this document
keeps a single pointer instead of a second tree that
would drift out of date. The responsibilities of each area are described in the
interface sections above (Providers, runToolLoop, compaction, TranscriptStore,
and the tool-provider / registry section). The structural facts stated below do
not depend on individual file additions or removals.

The root export is `src/index.js`; the optional reference tools are exported
through the `erix-agent/tools` subpath — `createFileTools` and the skills-loader
symbols included, and the root export carries neither of them. The current tree
intentionally has no `src/providers/index.js`, and `src/skills/` ships
`loader.js` only (no `src/skills/index.js`, and no `./skills` subpath export).

## 5. Invariants

1. Tool implementations belong to the host. `executeTool` is the only
   execution boundary used by the loop.
2. Canonical tool-call rounds are folded as complete assistant/tool-result
   groups, so normal compaction does not create orphan tool messages.
3. Whole-round strategies keep system messages and the first real user message
   in the head. Nothing truncates content to fit afterwards: issue 261201-07
   deleted the emergency safe-truncation fallback together with the post-strategy
   budget fit, so an over-budget request is sent as it is and the provider reports
   `context_window_exceeded` (issue #898: nothing is exempt, and there is no
   exempting truncation either).
4. LLM-generated fold summaries pass deterministic size enforcement before they
   are inserted into the context.
5. Context compaction returns `foldedPayload` as the strategy's in-memory contract
   channel. Since issue #1281 the round record no longer carries that archive copy at
   all: the folded text is durable as the ledger's own `messages` rows, and the piece
   still written is `foldedPayloadMeta` (the #460 bounded-archive accounting), because
   it has live readers. tool-result TTL folding changes only the provider request
   view; the ledger retains the complete tool-result text.
6. No secret is embedded in the library source. API keys can be supplied
   directly or resolved indirectly through `apiKeyEnv` and `apiKeyFile`.
7. The executor registry is code-owned. JSON or other provider data can select
   and constrain exposed schemas, but cannot add executable capabilities.
8. `verification.status === "verified"` is the only result state that permits
   a host to treat `finalText` as verified by the deliverables gate. `skipped` and
   `unverified` require host-specific handling (issue #1338 deletes the `error` state
   together with the guard it described).
