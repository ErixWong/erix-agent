# Requirements — erix-agent

> Chinese version: [requirements_cn.md](requirements_cn.md)

This document was first drafted on 2026-08-29 and has been reconciled with the
implementation shipped in version 0.44.0, plus the post-0.44 changes already merged
on `main` that ship as 0.45.0 (`docs/host-upgrade-guide-0.45.0.md`). It describes
the library's actual scope and APIs, not an unqualified list of future plans.

## 1. Consumer context and pain points

> Path references in this document are written `<repo>:<path inside that repo>` — e.g.
> `touwaka:lib/agent/`. The prefix names the repository the path lives in (the wording rule is in
> `AGENTS.md`); a path **without** a prefix is a path inside this repository and must resolve here.

### app_container (`app_container:apps/worker/src/pi/` + `app_container:packages/context`)

> This host has since been merged into the successor project `fde-workshop`, together with
> `erix-station`. The `app_container` checkout is still on disk and still imports this package, so the
> paths below are readable today; what changed is which project owns the work, not whether the old
> code exists.

- Existing capabilities: wire-format normalization (OpenAI-compatible responses to common `tool_use`/`tool_result` blocks; the Anthropic adapter was withdrawn by issue #926), stall detection based on signature-window comparison, a fixed ten-round hard window, `max_tokens` continuation, and skeleton folding for idea conversations (`chat_summary_json` plus the `foldedUpTo` watermark).
- Pain points: (1) the hard window silently discards early rounds, so a 24-round development task can lose half its history and the model may redo completed work; (2) a provider error fails the whole task and causes the reaper to start over, wasting the LLM calls already paid for; (3) `pi_models.context_window_tokens` is stored but was not wired into the loop (`llm-context-budget.md` §7, “not changed this cycle”); and (4) skeleton-folding output had no deterministic size enforcement, relying on the LLM to obey the budget instead of keeping the final size a code invariant.

### touwaka (`touwaka:lib/agent/` + `touwaka:lib/context-organizer/`)

- Existing capabilities: budget-driven whole-group folding with statistical summaries (`history-compactor`, R19-1), in-round snapshot retry (`round-state-snapshot`), completion-signal detection (R15), adjacent-assistant merging (R16-3), orphan-message protection, and the Psyche reflection system for conversation workloads.
- Pain point: the two implementations duplicate one another while evolving separately, and the lessons from compaction and retry do not flow back into a shared runtime.

## 2. Goals and non-goals

### Goals

1. Provide an OpenAI-compatible (`chat/completions`) adapter with streaming and non-streaming calls, one canonical internal block format, and common error classification. (Anthropic `messages` support was withdrawn by issue #926.)
2. Provide the `runToolLoop` single-task lifecycle: injected tools and execution, `config.run.maxRounds`, optional in-round provider retry, stall detection, completion and no-tool policies, `max_tokens` continuation, checkpoint/resume, optional reflection/judge governance, and observable events.
3. Provide pluggable context-budget compaction: the built-in strategy-name form was dropped by issue #261127-12, so `context.strategy` accepts a strategy object only and omitting it uses the engine's built-in `fold-llm`. Folding text is LLM-only (issue #1289): the mechanical `sliding-window` strategy, `budget-fit` and the last-resort `safeTruncateMessages` fallback were deleted by issue 261201-07. Nothing degrades to a statistical summary. The durable copy of a fold is the ledger's own `messages` rows: since issue #1281 the round record no longer carries a `foldedPayload` archive copy at all (it was a byte-for-byte duplicate of text the ledger already holds; `record.foldedPayloadMeta` — the #460 bounded-archive accounting — is still written because it has live readers), and request views can use TTL folding.
4. Keep configuration and persistence behind adapter contracts. The package ships memory and JSONL-file transcript stores plus the notes stores; model configuration reaches the host through `loadModelSlot` and `createProviderForSlot` (issue #929 removed the config-indirection factories from the package entry, and the environment-variable provider retired with the 0.31 bundle). Database adapters remain in consumer projects.
5. Remain zero-runtime-dependency, pure ESM, compatible with Node 22.5 or newer (`engines.node: ">=22.5"`), and testable with `node --test`.

The library boundary ends at the lifecycle of one agent task: start, run, stop, resume, and emit events for that task. Multi-agent orchestration, arbitration, task queues, and retry scheduling across tasks are the host's responsibility and are deliberately outside this package.

### Non-goals (never do)

- ❌ Do not make tool execution mandatory or implicit in the core loop. The host supplies `tools` and `executeTool`; the optional `erix-agent/tools` subpath contains reference helpers and reference executors, but the host must explicitly wire and govern them.
- ❌ Do not turn the library runtime into an agent-personality, skills, session-management, TUI, or MCP framework. Those are CLI or host concerns, not the `src/` runtime contract.
- ❌ Do not provide a security policy or security boundary (allowlists, secret-redaction policy, artifact gates, or host isolation). Security remains the host/runtime's responsibility.
- ❌ Do not choose a database engine or own a consumer project's database schema. Consumers implement the adapter contract on their side.
- ❌ Do not become a “mini pi”. Consumers that need a complete interactive agent should use pi itself or its SDK rather than expanding this package into one.
- ❌ Do not ship the planned `psyche` compaction strategy in the shipped runtime. Its context-shaping idea remains a future, conversation-oriented design candidate rather than a current implementation.
- ❌ Do not adopt the OpenAI Responses API (`/v1/responses`) as a third protocol, including cross-round `reasoning` item carry-over. Ruled out of scope in issue #189 (2026-10-10): carrying `reasoning` items across rounds is the host's multi-turn orchestration, which lies beyond this package's single-task lifecycle boundary (the closing paragraph of §2 Goals), so it is deliberately **not** the “third non-OpenAI-compatible native protocol” that triggers the AI SDK migration under `docs/maintenance-policy.md` → Technical Replacement Trigger Conditions rule 1 (see the 2026-10-10 revision note appended there, which defines that trigger as a **non-OpenAI-family vendor** protocol). This is a scope decision, not a missing capability: a host that needs cross-round reasoning items for OpenAI reasoning models uses its own relay or adapter.

## 3. Functional requirements

### FR-1 Provider adapters

| # | Requirement | Status and implementation |
|---|---|---|
| FR-1.1 | OpenAI-compatible (`chat/completions`) protocol, streaming and non-streaming | **Delivered.** `createOpenAIProvider` exposes `chat` and `chatStream`. **Withdrawn: the Anthropic (`messages`) adapter and its protocol helpers** — retired by issue #926; a host that speaks Anthropic supplies its own provider object. |
| FR-1.2 | Normalize the wire format into one internal block format (`text` / `tool_use` / `tool_result`) | **Delivered.** `src/messages/canonical.js` also preserves `raw`, image, and reasoning blocks where needed. |
| FR-1.3 | Common error classes: `timeout` / `rate_limited` / `auth` / `network` / `server`, with a retryability marker | **Delivered.** `src/providers/errors.js` provides `KitError`, HTTP classification, fetch-exception classification, and `retryable`; it also exposes explicit `aborted`, `provider_config`, `invalid_messages`, and related non-retryable errors. |
| FR-1.4 | For HTTP 2xx responses containing an error body, preserve the upstream error message instead of reporting a misleading missing-choice error | **Delivered.** The one in-tree adapter (`src/providers/openai.js`) inspects successful response bodies for provider errors and preserves the upstream message; responses missing `choices` include a bounded response preview. (This rule used to read “both providers”; the Anthropic adapter was withdrawn by issue #926.) |
| FR-1.5 | Pass model metadata (`contextWindowTokens` / `maxOutputTokens`) into the loop so it can derive a compaction budget | **Delivered, with an explicit input contract.** Provider factories return these metadata fields, and `runToolLoop` accepts them from `modelConfig`, `config.metadata.modelMetadata`, `config.metadata.model`, `provider`, or `config.folding.context` and calls `computeBudget` when both values are available. A budget is not inferred when either value is absent. |

### FR-2 Tool loop (`runToolLoop`)

| # | Requirement | Status and implementation |
|---|---|---|
| FR-2.1 | The host injects `tools` with standard JSON Schema definitions and a structured `executeTool({ id, name, input, context, signal })` callback; the library does not own the execution policy | **Delivered.** `runToolLoop` passes the schemas to the provider and invokes the callback with exactly one structured object. |
| FR-2.2 | Retry a retryable provider failure or a present-but-empty assistant response from an in-round snapshot, with a default of two retries and exponential backoff from 1.5s to a 10s cap; throw after the retries are exhausted | **Delivered.** With `retry: {}`, `runToolLoop` defaults to two retries, a 1.5s base delay, and a 10s cap, restores the round snapshot, and retries only retryable failures. A present-but-empty assistant response is marked retryable; `ERIX_RETRY_ATTEMPTS` overrides the CLI default. Tool execution itself is not automatically retried. |
| FR-2.3 | Detect stalls by comparing tool signatures in a sliding window, nudge first, and stop normally with `termination.reason="stall"` only after repeated excess | **Delivered.** `config.run.stallDetection` defaults to a four-signature window with the `consecutive` mode (`{ window: 4, mode: "consecutive" }`), also supports `appear`, nudges on early hits, and stops after the three-hit stall streak limit. |
| FR-2.4 | Apply a completion signal and no-tool-round policy: after tool history, treat a response without a completion signal as transitional text and continue; by default force termination after three consecutive no-tool rounds; merge adjacent assistant messages to avoid a 400 | **Delivered with explicit switches.** `completion` defaults to `{ signals: [], maxNoToolRounds: 3 }`; the wrap-up JSON protocol supports `done: false` continuation and `done: true` completion, and `normalizeMessages` merges adjacent assistant messages. `completion: false` disables the no-tool policy for conversation-style hosts. |
| FR-2.5 | Continue a response truncated by `max_tokens` | **Delivered with a bound.** The loop continues a truncated response up to three times and then reports `termination.reason="continuation_exhausted"`. The cap is an **engine-internal default** (`maxTokenContinuations = 3` in `src/loop/orchestrator.js`), not a host knob: issue #229 retired the `config.run.maxTokenContinuations` leaf, so writing it is rejected by the name gate. |
| FR-2.6 | Run the compaction check before each LLM call and include compaction events in returned statistics | **Delivered when a budget or strategy is configured.** The loop checks before each round request and rechecks before a continuation when the request is over budget; returned `compactionStats` contains the compaction result and token counts. |

### FR-3 Context compaction

| # | Requirement | Status and implementation |
|---|---|---|
| FR-3.1 | `budget = contextWindowTokens − maxOutputTokens − max(2000, 10% of the window) − toolDefinitionTokens` | **Delivered.** `computeBudget({ contextWindowTokens, maxOutputTokens, toolDefinitionTokens })` in `src/compact/budget.js` implements this formula and rejects invalid or non-positive budgets. The `toolDefinitionTokens` term — the estimated cost of the serialized tool definitions — was added by issue #892 and defaults to `0`, so a caller with no tool surface still gets the pre-#892 number. |
| FR-3.2 | Estimate tokens as 1.5 tokens per CJK character, 3.5 characters per non-CJK token, plus a 15% margin; remain conservative and make coefficients configurable | **Delivered with additional accounting.** `estimateTokens` uses those defaults and configurable coefficients, and message estimation adds per-message overhead plus image, reasoning, raw-block, tool-name, and tool-input costs where applicable. |
| FR-3.3 | Fold whole groups: a round is an assistant message plus its immediately following tool-result message, using each protocol's pairing rules; never fold the system header or first user message | **Delivered by the compaction strategies.** `validateMessages` and `groupIntoRounds` enforce adjacent tool pairs, and the strategies retain the head through the first real user message. The `protectedMessage` knob was retired by issue #898, so no message is exempt. The last-resort safe truncation is **gone**: issue 261201-07 deleted `safeTruncateMessages` together with the post-strategy budget fallback, because a trimmed view that never entered `foldedPayload` lost content silently. When whole-round folding and, if needed, the newest-round split still leave the request over budget, the request goes out as it is and the provider reports `context_window_exceeded`; there is no message-level truncation anywhere in the product path. |
| FR-3.4 | Provide the strategy progression `sliding-window` → `fold-statistical` → `fold-llm` (optional summarizer). **No strategy name is selectable since issue #261127-12 (the name form was dropped; omitting `context.strategy` uses the engine's built-in `fold-llm`)**; no mechanical strategy remains (issue #1289 took the mechanical fold out of the product path, and issue 261201-07 deleted the `sliding-window` strategy along with its budget fallback); define Psyche as a separate conversation-oriented context-shaping idea rather than a fourth shipped strategy | **Delivered for `fold-llm`, the one shipped strategy; Psyche explicitly split out.** `createFoldLlmStrategy` is the only strategy factory on the package entry (issue **261130-02** retired `createFoldStatisticalStrategy`, and `createSlidingWindowStrategy` no longer exists anywhere in `src/` — the statistical helpers in `src/compact/fold-statistical.js` survive for the fold-summary shape and as test fixtures, with no product caller), and since issue #261127-12 `context.strategy` accepts **a strategy object only** (the name form and the former names `"sliding-window" | "fold-statistical" | "fold-llm"` are gone, so a string — including the former `"fold-llm"` — throws at startup; strategy objects keep working unchanged). **Omitting the strategy uses the engine's built-in `fold-llm`.** `fold-llm` no longer needs host-written glue: omitting it gets a default summarizer that reuses the run's own provider (`src/compact/provider-summarizer.js`), with the injected-summarizer object form kept as the override channel; the CLI no longer exposes a strategy choice (`--compaction` / `slots.default.compaction` were retired by #926) and simply omits the strategy so the engine's built-in `fold-llm` applies. No `psyche` strategy exists in `src/`; `src/reflection/` is a separate judge/governor/wrap-up/L0 governance layer, not a compaction strategy. |
| FR-3.5 | Enforce a deterministic size limit on LLM-produced summaries by pruning fields in code rather than trusting the LLM | **Delivered for `fold-llm`, including the engine-provided default summarizer; not applicable to an unshipped Psyche strategy.** `src/compact/enforce-size.js` applies field priorities and `src/compact/fold-llm.js` enforces `maxSummaryTokens` with deterministic fallback truncation — the same cap applies whether the summarizer was injected by the host or provided by the engine (issue #167), and the default summarizer's summary usage is booked into the run aggregate; since issue #661 a summarizer failure is a terminal error (`summarizer_failed` — the run ends `failed` and the CLI exits 5) rather than a silent degrade to the statistical summary. There is no zero-LLM alternative left to select: since issue #1289 the fold text is LLM-only, no strategy name is selectable (issue #261127-12) and no mechanical strategy factory is published, so a failing summarizer ends the run instead of falling back. |
| FR-3.6 | Track folded rounds and keep the folded text durable in `TranscriptStore`; keep request-view folding separate from checkpoint data | **Delivered.** `runToolLoop` tracks folded ranges (`foldedRoundRange` / `foldedRounds`) and writes the fold facts a resuming run needs (`record.foldedSummary`, `record.foldedPayloadMeta`). The folded text itself is **not duplicated onto the round record any more**: issue #1281 stopped writing `textPreview` / `l0facts` / `foldedPayload` because each was a recomputable copy of what the durable ledger already holds — the folded rounds' text is persisted as its own `messages` rows (issue #1270) and `load()` folds it back into the round carriers, so `recall_read` retrieves it verbatim from the ledger rather than from an archive copy. That cut also retires the #460 “strip the bounded archive when the host rejects an oversized record” fallback (`foldedPayloadMeta.rejectedByHost` is never set again), while the in-memory `result.foldedPayload` stays the strategy contract channel that `onAfterFold` / `recoveryHint` / stub resolution read. Tool-result TTL folding is applied only to the request view: old, large results become navigation-digest/JSON-skeleton placeholders, while checkpoints retain the full text. The warning round gives the model a chance to extract notes before folding. |

### FR-4 Configuration and persistence adapters

| # | Requirement | Status and implementation |
|---|---|---|
| FR-4.1 | A `ModelConfigProvider` contract with static and JSON-file implementations; `apiKey` may refer indirectly to an environment variable or file | **Delivered as a duck-typed `resolve(slot)` contract rather than a class or formal interface — with no published factory.** Since issue #929 the package entry exports **no** config factory: `createStaticModelConfigProvider`, `createJsonFileModelConfigProvider`, `createModelConfigResolver`, `resolveApiKey` and `CONFIG_LEAF_BINDING` were removed from `.` (the modules stay where they are and `bin/` imports them by path). The published configuration path is `loadModelSlot` → `createProviderForSlot`, or feeding `endpoint` / `apiKey` / `model` straight into `createOpenAIProvider`. A host that reads its own environment implements the same `resolve(slot)` shape (the environment-variable factory retired with the 0.31 bundle); `apiKey` / `apiKeyEnv` / `apiKeyFile` indirection is implemented in `src/config/api-key.js` and resolves direct values, an environment variable, or a file. |
| FR-4.2 | A `TranscriptStore` contract with memory and JSONL-file implementations, including crash resume | **Delivered.** `createMemoryTranscriptStore` and `createFileTranscriptStore` implement the **six required methods** (`appendRound`, `load`, `appendEvent`, `loadEvents`, `appendMessage`, `loadMessages` — issue #1261 promoted the events pair and issue #1270 the messages pair from optional capability to required surface) plus the optional folds and recovery-row methods; the run-state snapshot methods were deleted in issue #1261. The file store repairs or isolates a damaged trailing JSONL fragment, and `runToolLoop({ store, runId, resume: true })` restores the transcript and recovery rows and rebuilds run state from the ledger plus the event rows (refusing the resume with `run_state_events_unreadable` when the event channel cannot be read). Exactly-once side effects remain the host's responsibility. |

### FR-5 Tool system

| # | Requirement | Status and implementation |
|---|---|---|
| FR-5.1 | Define a standard tool schema; let the adapter own protocol serialization; keep execution in the host | **Delivered.** `ToolSchema` uses `inputSchema`; `canonicalToolsToOpenAI` serializes it for the provider, while `executeTool` remains the loop's injected execution boundary. |
| FR-5.2 | Provide an optional `erix-agent/tools` subpath with tool registration and tool providers | **Delivered.** `package.json` exports `./tools` to `src/tools/index.js`, which exports the tool registry (alongside the file tools, notes, skills loader, and the `delegation/*` group). These are opt-in and are not automatically installed as loop tools; no path-jail or filesystem helper is included. |
| FR-5.3 | Make tool definitions pluggable (`static` / `json-file` / `composite`, with DB in the consumer project); keep the executor registry in code and fail closed on mismatch | **Delivered for the registry; the pluggable provider factories are retired.** `src/tools/registry.js` keeps executors in a code-owned map, validates inputs, merges provider schema overlays, and throws `tool_unknown_executor` when a provider names an unavailable executor. The three provider factories (`static` / `json-file` / `composite`) retired with the 0.31 bundle: a `ToolProvider` is now a host-built duck-typed `{ listTools(sel) }` object (see `docs/architecture.md` §3.6). `src/tools/providers.js` was deleted (#1163) — it had long been off the release surface (neither `src/tools/index.js` nor the package root ever re-exported it), so a host must not depend on it. No DB provider is included. |

## 4. Phasing and implementation status

The original phase plan is reconciled below with what exists in package version 0.44.0, together with the changes already merged for the pending 0.45.0 release (`docs/host-upgrade-guide-0.45.0.md`).
“Delivered” describes repository code; consumer migrations and real-provider
benchmark runs remain external acceptance work. Each row describes what shipped **at
that version**; mechanisms withdrawn later are corrected in the FR rows above and in
`CHANGELOG.md`, not by rewriting the history rows.

| Version | Scope | Acceptance/status |
|---|---|---|
| **v0.0 — delivered** | MVP vertical slice: OpenAI non-streaming provider, canonical messages, token estimation, the minimal `runToolLoop` (`maxRounds` — a flat spelling until 0.28, `config.run.maxRounds` since; `executeTool`, stall detection), memory store, and `examples/exec-demo.js` with execution owned by the demo | The repository contains the mock-fetch test suite and the exec demo. A real LLM run against a local relay is an external check and is not asserted by this document. |
| **v0.1 — delivered** | Full provider layer (Anthropic plus streaming), `src/messages/`, tokens, the loop features represented by FR-1/2, `sliding-window`, `fold-statistical`, memory store, and static/environment config | The library surfaces are present and covered by repository tests. Complete `app_container` migration and the 24-round behavioral comparison are consumer-side acceptance criteria, not shipped facts verified here. |
| **v0.2 — delivered** | JSONL file store, JSON-file config, `fold-llm` with an injected summarizer, and the optional `erix-agent/tools` export: registry and tool providers | Crash repair/resume and folded-payload persistence are implemented in the stores and loop. The host still chooses whether to use reference tools. |
| **v0.3.x–v0.4.x — delivered** | Checkpoint/resume hardening and the optional reflection layer in `src/reflection/`: governor decisions, L0 facts, wrap-up parsing/normalization, round judge, transparent tool interception, direction hints, and verification hooks (the deliverables gate since issue #1338 — the `finalGuard` hook is deleted) | The loop exposes these behaviors through `reflection`, `onJudge`, the deliverables gate (criteria the host declares; issue #1338 deletes the `finalGuard` hook), and returned termination/verification data. Reflection is automatically enabled for `maxRounds >= 16` unless explicitly disabled. |
| **v0.5.0–v0.7.x — superseded** | Earlier archive/retrieval experiments, deterministic run state, fold navigation records, and resume-safe state persistence | The release history records these changes; the current public surface is the note-first workflow and request-view TTL folding introduced in 0.8.0. |
| **v0.8.0 — delivered** | Note-first retrieval (`note_list` → `note_read`), request-view tool-result TTL folding, retryable empty assistant responses, CLI `--tools` capability allowlists, the pure-node `grep` tool, language-aware system-prompt instructions, and efficient judge/final-round behavior | `ERIX_TOOL_RESULT_TTL` defaults to `2` (`0` disables folding), `ERIX_TOOL_RESULT_FOLD_MIN_TOKENS` defaults to `4000`, and `ERIX_RETRY_ATTEMPTS` overrides the CLI retry count. Intercept budget is 6,000 tokens, round-judge output is capped at 1,024 with no reasoning effort, raw judge output is retained, and final budget rounds send no tools. |
| **v0.9.0–v0.44.0 — current** | Judge-owned round extension |
|  | Host-side `NotesStore` under one retention knob |
|  | Run-snapshot naming and `TranscriptStore` capability tiers |
|  | Run-state status: **removed** (issue #1261) |
|  | Tool `replay` declarations with `config.run.replayPolicy` |
|  | Optional partial persistence; transcript-as-truth host surface |
|  | `projectTranscriptForDisplay` and `appendUserTurn` |
|  | Executable contract examples and packaged `.d.ts` type surface |
|  | Package root and `erix-agent/tools`; docs/packaging checks |
|  |  | Public surface: `README.md` and `docs/host-consumer-contract.md` |
|  |  | Locked by `node --test` and `erix-agent/contract-tests` |
|  |  | Releases are versioned in `CHANGELOG.md` |
|  |  | Consumer migrations remain host-side acceptance work. |
| **v1.0 candidate — not shipped** | A touwaka migration, initially limited to token utilities and the history compactor, with the full `AgentLoop` migration left as a separate decision | No touwaka migration is part of this repository at the current release. Consumer-side regression and behavior checks must be run by the host project. |
| **v2 candidate — deferred** | Cold-loop distillation plus L3 fact injection for the context-shaping idea, and native Gemini support if a future provider-layer reassessment justifies it | No `psyche` or Gemini-native provider is present in `src/` at the current release. This remains separately scoped work. |

## 5. Non-functional requirements

- `examples/` is a first-class integration surface. The repository currently includes an `exec` demo, a memory benchmark, and provenance reproduction coverage; a future consumer should be able to follow a runnable example, while a missing per-milestone dialogue or audit demo must not be treated as an implemented capability. Reference demos keep execution on the consumer side.
- Storage progression is memory first, then JSONL file so the full lifecycle can run with only a filesystem. A MariaDB or other database adapter is not shipped; consumer projects implement `TranscriptStore` and `ModelConfigProvider` against their own schema and infrastructure.
- There are no runtime dependencies. Testing uses only the built-in `node --test` runner. There is a single `prepack` build step (`prepack` runs `scripts/build-types.mjs` to generate the shipped `.d.ts` declarations), and that build carries the only development dependencies (`typescript` and `@types/node`, issue #213); the runtime itself imports nothing.
- Repository files must not contain keys or tokens. The configuration adapters treat `apiKeyEnv` and `apiKeyFile` indirection as a first-class mechanism; direct `apiKey` values are accepted as configuration input but must not be committed.
- Compaction, TTL folding, retry, protocol adaptation, checkpoint/resume, reflection, and note behavior are locked down by `node --test` tests, with provider tests using mock `fetch`. External consumer migrations and real-relay behavior require their own tests.
- Distribution is through the public npm package `erix-agent`.

## 6. Risks

| Risk | Mitigation |
|---|---|
| Abstraction leakage: canonicalization hides a protocol-specific feature | Provider and message adapters preserve `raw` escape-hatch blocks; provider-specific payload options remain available through the adapter layer. |
| Touwaka migration regression: its `AgentLoop` contains the R15/R16/R19 production fixes | Keep the touwaka migration outside the current release claim; migrate the pure utility layer first and make the full loop a separate decision with host-side regression tests. |
| Release friction for a single-maintainer project | Use semantic versioning and a changelog; consumers pin and deliberately upgrade versions. |
| Consumers defer migration because the immediate benefit does not offset integration cost | Treat consumer migration as an explicit host-project milestone. The library is more than a utility package, but it cannot claim a migration that is not present in this repository. |
| Upstream APIs absorb context editing or server-side loop capabilities | Keep the value proposition anchored to self-hosted relays and open models where those services are unavailable; reassess the project boundary if that premise changes. |
| The compaction progression becomes a multi-level promise while only one level ships | Do not describe `psyche` as shipped. The product path is already `fold-llm`-only (issue #1289 retired the mechanical fold and issue 261201-07 the budget fallback), so the remaining question is the deferred context-shaping design: evaluate it separately and do not skip empirical gates. |
