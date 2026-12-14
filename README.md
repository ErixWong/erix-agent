# erix-agent

> Chinese version: [README_cn.md](README_cn.md)

**erix-agent** is a zero-dependency, pure ESM LLM runtime for headless coding
agents. It provides a streaming provider for OpenAI-compatible endpoints, a tool-calling loop,
context compaction, resume, note-first
retrieval, and an optional reflection/judge layer for unattended work.

**Positioning: headless agent.** The product is an engine plus a
programmatic task entry point: a task enters, the agent runs its tool loop,
events leave the process, and the run can be resumed. It is not a UI and is
not designed for a person sitting in front of a terminal. `runToolLoop`
owns one agent task lifecycle: start, run, stop, resume, and stream events
through `onRound`, `onDelta`, `onToolCall`, `onUsage`, and `onEvent`.

The relationship with pi is complementary:

- **pi is an interactive agent**: human-in-the-loop, with TUI/subagent/MCP
  workflows.
- **erix is a headless agent**: unattended and scheduled by a host.

The boundary ends at one agent task lifecycle. Multi-role orchestration,
arbitration, retry scheduling, reapers, and task queues belong to the host
(`fde-workshop` / `touwaka`), not to this library. Keeping that boundary
avoids turning a small runtime into a headless-agent platform and preserves
the zero-dependency design.

The CLI (`erix`) is a verifier and debugger, not the product:

- `erix chat` is a single-task entry point and can be used by a benchmark
  harness.
- `erix repl` is an interactive TUI and measures human-agent collaboration,
  not unattended autonomy.
- The intended unattended evaluation surface is the external
  **erix-bench** harness, which drives tasks in a container and compares
  `--agent erix|pi`.

The runtime also exposes extension surfaces for self-describing skills,
MCP integration, transcript stores, and host-provided task state. The
repository bundles the `notes` skill; the todo skill is an example under
`examples/skills/todo/`, not a built-in `runToolLoop` capability.

> **Security boundary:** the runtime does not enforce a security policy.
> The caller is responsible for safety. Running locally means giving the
> agent access to your local trust domain; embedded or sandboxed deployments
> must be isolated by the host. The CLI tools intentionally allow arbitrary
> file paths and shell commands and do not add an allowlist or confirmation
> prompt.

The project is intended for integrations including `fde-workshop` (PI Agent
audit/development paths; it is the project `erix-station` and `app_container`
were merged into, and it depends on this package and runs it in its worker
container image) and `touwaka` (AgentLoop/conversation paths). Those host
integrations are outside this package's lifecycle boundary. The superseded
`erix-station` and `app_container` checkouts still exist on disk and still
import this package, so a rename in the host list is not a claim that they are
gone.

## Quickstart

Install from npm (Node ≥ 22.5):

```bash
npm i erix-agent
```

Minimal tool loop — the runtime owns one task lifecycle; you own the tools
and the safety policy:

```js
import {
  createOpenAIProvider,
  createMemoryTranscriptStore,
  runToolLoop,
} from "erix-agent";

const provider = createOpenAIProvider({
  endpoint: "https://your-relay.example.com/v1", // any OpenAI-compatible endpoint
  apiKey: process.env.LLM_API_KEY,
  model: "your-model",
});

const result = await runToolLoop({
  provider,
  config: {
    input: {
      system: "You are a coding assistant. Inspect with tools, then answer.",
      initialUserMessage: "List the JavaScript files in ./src and count their total lines.",
    },
    run: {
      maxRounds: 16,
      runId: "demo-001",
    },
  },
  tools: [{
    name: "exec",
    description: "Run a read-only shell command, returns stdout+stderr",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  }],
  executeTool: async ({ name, input }) => {
    // your execution + safety policy (the library never executes anything)
    return `${name}(${JSON.stringify(input)}) -> ok`;
  },
  store: createMemoryTranscriptStore(),
});

console.log(result.finalText);            // final answer
console.log(result.rounds, result.usage); // run statistics
```

Or drive it from the CLI (reads `~/.erix/config.json`, see
[Configuration](#configuration-and-local-state)):

```bash
erix chat "Count the lines of code in this project" --max-rounds 32
```

## Why a unified headless agent?

Several in-house projects and vibe-coded prototypes need LLM capability, and
their authors are not necessarily fluent in prompting, context engineering,
tool calling, structured output, retries or cost control. Wiring each one
straight to a provider reproduces the same defects everywhere: inconsistent
call conventions, poorly shaped context, wasted tokens, flaky tool calls,
thin error handling, unpredictable agent behaviour. A shared headless runtime
exists so that application code depends on one stable programmatic interface
instead of re-solving the engineering underneath it.

| Requirement | Provided by this runtime | Owned by the host |
|---|---|---|
| Lower the barrier to LLM use | `runToolLoop` as the single entry point; one OpenAI-compatible provider; canonical message model; compaction; checkpoint/resume; classified errors | product-level prompt and workflow design |
| Centralised model configuration and run policy | duck-typed `ModelConfigProvider.resolve(slot)` with `static` / `env` / `json-file` adapters, per-slot models, `apiKey`/`apiKeyEnv`/`apiKeyFile` indirection, budget derivation | the configuration store itself (database or config centre), project and tenant quotas, fallback policy, prompt and agent versions |
| Traceable calls, cost analysis and audit | event stream (`onRound` / `onDelta` / `onToolCall` / `onUsage` / `onJudge` / `onEvent`), token accounting, `TranscriptStore` persistence, and stable run ids | log and cost storage, dashboards, retention, audit process |
| One tool, permission and safety boundary | a single execution entry (`executeTool`), an executor registry that data cannot extend, schema intersection, and note-first retrieval through `note_list` → `note_read` | the policy itself: which project may run which agent, which tools, which operations need confirmation, network and write access, rate and time limits |
| Contain third-party framework churn | zero runtime dependencies and an owned implementation, a stable exported surface plus `erix-agent/contract-tests` for consumers | — |
| Accumulate reusable agent engineering | canonical message and tool formats, ADR-tracked decisions, contract tests, benchmark harness | — |

Two boundaries keep this honest. The runtime **executes no policy** — it
exposes the hooks and the host decides
([ADR-009](https://github.com/ErixWong/erix-agent/blob/main/docs/decisions/009-safety-layering.md)). And it **owns exactly one
task lifecycle** — queues, arbitration and retry scheduling stay with the host
([ADR-012](https://github.com/ErixWong/erix-agent/blob/main/docs/decisions/012-engine-truth-model-efficiency-host-policy.md)).

## Why build our own?

The project research conclusion (2026-08-29; see the research index below)
is that the important gap is not another provider adapter:

- **Vercel AI SDK** (`ai` v7) has mature provider and tool-loop support, but
  context compaction is explicitly left to the application (the official
  cookbook uses `prepareStep` for application code). The most valuable part
  of this runtime would still need to be built.
- **LangChain.js / Mastra / LangGraph** provide framework-level abstractions,
  while both named host projects intentionally avoid taking a framework
  dependency.
- **oneringai and similar full stacks** have the wrong shape: heavy
  dependencies and unrelated audio/image capabilities.
- **pi SDK** is an interactive agent. Its human-in-the-loop shape is
  complementary to erix's headless lifecycle rather than a replacement for
  it.

The trigger for replacing this implementation (for example, adding a third
non-OpenAI-compatible protocol) and the project's stop-loss line are internal
decisions; they are not runtime capabilities.

## Module map

The public entry point is `src/index.js`; the complete current source tree is:

```text
src/
  index.js                         Public exports
  assembly.js                      AssemblyPort validation (host boundary)
  assembly-validators.js           Shared port/option validators (internal)
  run-state.js                     Bounded deterministic and semantic run state
  tokens.js                        Conservative token estimation
  tool-fact.js                     Tool-result fact contract: single builder + owner constant
  project-instructions.js          Project instruction discovery: <cwd>/AGENTS.md only (no parent walk), bounded, truncated flag (issue #716)
  loop/                            # orchestration core
    orchestrator.js                runToolLoop main loop
    option-normalization.js        runToolLoop option whitelist, unknown-key suggestion, merge
    config-namespace.js            `config` namespace schema: alias = schema path, capability keys rejected,
                                   function values refused at intake
    capabilities-namespace.js      `capabilities` schema (hooks + checks + ports): the canonical home of the
                                   18 host callbacks, the two polymorphic knobs' function form, the
                                   deliverables checks and the three port slots (issue #498 S4c)
    provider-runner.js             Provider call, retry, and snapshot rollback
    run-snapshot-executor.js       Pre/post tool checkpoints and aggregate gate
    judge-runner.js                Round-judge call unit: request assembly, timeout/abort wiring, usage export (issue #177 slice 4)
    recall-runner.js               Single-shot recall call unit: designated folds only, sha256 evidence per slice, usage to the engine bucket (issue #896 C)
    budget.js                      Budget validation and state cloning helpers
    aggregate-budget.js            Per-round aggregate output gate
    tool-result-ttl.js             Request-view TTL folding for old tool results
    note-prompt-hint.js            Evidence gate for the retrieval hint in archived/over-limit notices (issue #746)
    request-user-view.js           Request-view invariant: never send an upstream view without a user turn (issue #292)
    termination.js                 Termination reason classification
    final-text-shape.js            Final-text shape detector: a textualized tool call in the final text (shared marker set, exported for the host) (issue #862)
    deliverables.js                Host-declared deliverable checks (machine gate before finalGuard)
    exec-writes.js                 Exec write shapes in `command`: count face + parseable targets (#711)
    pending-tool-result.js         Shared repair of a pending trailing tool_use before injecting control text (issue #394)
    resume-manager.js              Resume restore and run-state application
    resume-notice.js               The "this run was restored" notice injected into a resumed context (issue #404)
    error-ledger.js                Repeated-error accounting
    messages.js                    Message/block helpers
    reflection.js                  Reflection prompts and decision parsing
    task-brief.js                  Task brief selection
    abort.js                       Abort-signal helpers
    block-helpers.js               Block access helpers
    judge-record.js                Judge record correlation (model identity, run outcome)
    event-tiers.js                 Retention tier of every `LoopEvent` / `onEvent` type and of the streaming-fragment names (`fact` / `stream` / `derived`) plus the host cleanup predicate (issue #743; the diagnostic error channel's records are outside this table; read-side only — no emission point moved)
    state-view.js                  Live-reference state view factory for the loop state (#246; two consumers wired — `runSnapshotContext`'s run-state fields and `providerContext`'s state fields; `messages` is still handwritten)
    round-run-state-inject.js      Pure merger of same-round run-state injection observations for the `round_end.runStateInject` additive key (issue #872; boolean channels are the union over a round, not the last injection)
    summary-suppression.js        Drops a strategy-prepended summary from the message stream (when the suppression would empty the stream it rolls back and keeps the input): the row table is the only history text (issue #1027)
  normalization/
    parse-model-json.js            Model-output normalization: normalizeModelJson — L1 byte-preserving repair, gate on the original bytes, optional L2 LLM fallback (issue #406)
  providers/
    errors.js                      Provider errors and classification
    http-shared.js                 Shared HTTP/injection helpers (header + extraBody guards)
    openai.js                      OpenAI-compatible provider and streaming
    payload.js                     Provider payload and timeout options
    timeout.js                     Provider timeout handling
  messages/
    canonical.js                   Canonical message/tool conversion
    openai-normalization.js        OpenAI-compatible normalization primitives
    tool-arguments.js              Tool-argument parsing: L0 then L1 repair, plus the parser's own verdict (issue #409)
    rounds.js                      Message validation and round grouping
  compact/
    budget.js                      Context-budget calculation
    pipeline.js                    Canonical compaction pipeline declaration
    enforce-size.js                Field-size enforcement
    fold-llm.js                    LLM-assisted folding strategy
    fold-summary-journal.js          Fold-summary fact ledger: fingerprint, reuse memo, journal read-back
    fold-statistical.js            Statistical folding and navigation records
    fold-archive.js                Bounded, de-duplicated fold archive for round records (issue #460)
    resume-fold-trim.js           Read-side fold watermark: trim resumed context and re-inject the journaled summary (issue #462)
    provider-summarizer.js         Default fold-llm summarizer backed by the run provider
    strategy-resolution.js         Built-in strategy name resolution for context.strategy
    fold-fidelity.js               Verbatim user-input quotes and reverse-signal detection
    helpers.js                     Shared folding, protection, stub, and hook helpers
    rolling-fold.js                Fixed-length rolling rewrite: `rollingSummarize` (chunk → draft loop)
    split-round.js                 Budget-phase last resort: fold everything before the newest round's
                                   last transaction, then slice that transaction keeping the tail
    history-block.js               History-block identity prefix plus render-input adaptation (the multiset helpers retired in #1027)
    history-render.js              Row-table renderer: one row per fold, oldest grouped, deterministic, zero LLM (issue #1027)
    render-input.js                Fold-ledger rows to row-table renderer input (issue 261129-04, pure)
  store/
    file.js                        JSONL transcript, checkpoint, and state store
    memory.js                      In-process transcript, checkpoint, and state store
    notes.js                       Host-side notes store
    notes-memory.js                In-process NotesStore adapter (shares src/store/notes-port.js)
    notes-port.js                  Shared NotesStore port semantics (internal)
    append-user-turn.js            Pre-written user turn for the multi-turn resume contract
    message-rows.js                Read-side folding of `kind:"message"` rows back into round rows (internal)
    recovery-rows.js               Append-only ledger recovery rows for the snapshot-only cells (internal)
    transcript-dedup.js            Shared write-side append rules: dedup payload fingerprint, round guard (internal)
    cancel-user-turn.js            Retracts a host-pre-written user turn by appending a cancel-marker row to the same ledger (issue #1006/#1013)
    fold-record.js                 Pure shape adapter between today's `foldedFacts` and ADR-022's nine-column fold record (issue 261128-09)
    folds.js                       Shared `folds`-channel pure functions both stores must agree on: `seq` allocation, ordering, merge identity key
  config/
    api-key.js                     API-key materialization
    env.js                         Environment-backed model configuration
    json-file.js                   JSON-file model configuration
    slot-provider.js               Model slot → provider constructors: loadModelSlot / createProviderForSlot (issue #406)
    static.js                      Static model configuration
  reflection/
    governor.js                    Deterministic round governance
    judge.js                       Objective timeline and judge prompt/response parsing
    l0.js                          Objective facts and summary parsing
    wrapup.js                      Wrap-up protocol parsing and normalization
  skills/
    loader.js                        Skill-package discovery, validation, assembly (issue #197)
  text/
    json-candidates.js               Top-level balanced JSON object scan (shared by wrapup and reflection)
    parse-model-json.js              Unified model-JSON entry point: three-state failure, no repair (issue #307)
    repair-json.js                  L1 deterministic repair rules: structure only, never a value's bytes (issue #409)
    label.js                       Note/findings label normalization
  tools/
    file-tools.js                  Canonical file tools: readFile/tree/edit/writeFile/glob/sqlite_query
    index.js                       Optional tools subpath exports
    notes.js                       Host-side notes tools
    recall.js                      Deterministic ledger recall tool (`recall_read`): locate a round in the
                                   ledger and return its messages verbatim (issue #896)
    providers.js                   Tool-provider adapters
    registry.js                    Tool schemas and executor registry
    recall-ask.js                  Model-initiated recall tool `recall_ask`: sub-agent sub-loop by default, pointer form only under `context.recallProtocol === "pointers"` (issue #896)
    scene.js                       Universal scene factory: `{ id, summary, tools[{…, execute}] }` → `{ id, summary, definitions, executeTool }`, the only name-dispatch point (issue #1093)
    scene-catalog.js               Pure renderer: assembler `scenes` → system-prompt catalog block, listing scenes that still have unloaded deferred tools (issue #1093)
    scene-store.js                 Allocation layer: `register` / `list` / `get` / `resolve` over scenes; no load state, no persistence, no knowledge of where a scene came from (issue #1095)
    scene-surface.js               `store + selected + loadState` → the per-round tool surface (`tools()` / `deferredByScene()` / `scenes()` / `catalog()` / `executeTool`); resolves the store on every call (issue #1095)
    scene-tools.js                 The `scene_tools` tool: loads a whole scene by id (never a searched subset), 40-tool ceiling, load-is-complete-display-may-truncate (issue #1099)
    surface.js                     The single tool-part assembly point: `{ definitions, executeTool }` parts into one executable surface; also emits the `scenes` manifest (per-scene `declared`/`deferred`) (issues #1060, #1093)
    delegation/                    Child-run bookkeeping (issue #617 P1a) plus the bounded transcript-tail
                                   read (issue #626 C1): no fork/spawn, opaque fields pass through,
                                   liveness is a host-injected predicate
      roster.js                    Roster: 22-field record (issue #630 S1 adds resultText /
                                   resultTruncated / errorMessage), atomic write, updatedAt
                                   monotonic, stale reconcile
      capacity.js                  Concurrency quota leases: a fixed slot pool taken with one exclusive
                                   create (cross-process atomic), crash-slot reclaim, idempotent release
      notify.js                    Completion-notify dedup keyed on the (runId, endedAt) pair, fixed prefix
      tool.js                      Delegate tool factory (P1b): runChild host-injected, termination→state
                                   mapping owned by the library; parent identity never a tool argument
      tail.js                      `action="tail"` (C1): what the child is doing right now — bounded read of
                                   its transcript tail (default 8 rows / max 20 / 300 chars per row) with
                                   the tool name and an args digest; no event forwarding
```

`src/index.js` exports the providers, canonical message conversions, token
and compaction helpers, transcript stores, run-state helpers, the multi-turn pre-write helper
(`appendUserTurn`), configuration providers, `runToolLoop`, and reflection
helpers, plus the model-output normalization substrate (`normalizeModelJson`, issue
#406 — the asynchronous entry with deterministic repair plus an optional LLM
fallback; it does **not** replace the synchronous L0 `parseModelJson`) and the
slot → provider constructors (`loadModelSlot` / `createProviderForSlot`). The optional
`erix-agent/tools` subpath exports the tool registry and provider helpers, the
canonical file and notes factories, and the skill-package loader
(`discoverSkills` / `loadSkill` / `buildSkillTools`, issue #197 — the bundled skill
root is passed in as `bundledDir`; the library never infers it from its own file
location); model-facing retrieval is note-first (`note_list` → `note_read`).

The host display projection is **not** an engine export (issue #928, BREAKING): the engine's only
obligation is a self-describing ledger after `store.load()`, and how a host renders it is the
host's taste. The implementation now lives at `bin/display/projection.js` (a living example, no
longer a `src/` module) and is consumed by the `erix transcript <runId>` subcommand; a host that
wants it copies that file into its own project (it has no `src/` coupling beyond `FOLD_SUMMARY_MARKER`).

The engine does not implement constrained decoding: `response_format` is forwarded to the
provider verbatim, and whether the endpoint actually applies it as a grammar / JSON-schema
constraint is that endpoint's capability — a 200 response is not evidence either way, and
nothing in this package (no event, no round-record field, no usage counter) reports it. A host
that needs to rely on the constraint has to check it itself, per model and endpoint, with a
negative probe (the schema plus a prompt that invites prose) and judge the answer with
`parseModelJson` / `normalizeModelJson`; the reasoning/thinking shape has to be probed
separately. The full posture is in
[docs/host-consumer-contract.md](docs/host-consumer-contract.md), section
"`response_format` is a passthrough, not a grammar guarantee (issue #308)".

## Host ports and the error ledger

Four adapter ports are validated once at the composition boundary; the rest of
the host boundary is passed as explicit `runToolLoop` options:

```js
const assemblyPort = createAssemblyPort({
  modelConfig, // ModelConfigProvider: { resolve(slot) }
  provider,    // { chat?, chatStream? }
  tools: { definitions, executeTool, getToolMetadata? },
  store?,      // optional TranscriptStore (required: appendRound, load; optional: run-state)
  session: { id, initialMessages? }, // data only: resume is a top-level option / config.run.resume
  policy?,     // explicit runToolLoop options; unknown keys are rejected
  emit?,       // (eventType, payload) => void
});

await runToolLoop({ assemblyPort });
```

`NotesStore` is a CLI-side engine skill (run-scoped scratchpad for facts,
one-time values, and artifact references). Its write contract
lives in [docs/host-consumer-contract.md](docs/host-consumer-contract.md);
the engine never inspects notes, it only exposes the injected
`reportPersistenceFailure` bridge so host ports produce the same event and bill
shapes as the transcript path.

Persistence failures are never silent. Every `runToolLoop` result carries
`unpersisted: Entry[]` (deduplicated, message-capped at 500 characters) and
`completionErrors: []`; the same bill is mirrored into the deterministic run
state, and a thrown persistence failure carries it as `error.unpersisted`. A
diagnostics sink that itself throws is recorded as a `delivery_failure` entry
instead of disappearing.

## Reusable normalization primitives

The package root exports protocol normalization helpers for hosts that own
their provider transport. They are pure functions with no network or model
calls:

| Export | Signature | Semantics |
|---|---|---|
| `normalizeOpenAIUsage` | `(usage) -> canonical usage \| undefined` | `null`/`undefined` return `undefined`; other input returns `{ input_tokens?, output_tokens? }` built from `prompt_tokens`/`completion_tokens` (so `{}`, arrays, or strings yield `{}`). Canonical aliases are **not** accepted. |
| `normalizeOpenAIStopReason` | `(reason, fallback = "unknown") -> string` | Maps OpenAI finish reasons to canonical `end_turn`, `tool_use`, or `max_tokens`; unknown values pass through. |
| `parseOpenAIToolArguments` | `(rawArguments) -> any` | Parses JSON, defaults missing arguments to `{}`, and preserves invalid input in `_truncatedArguments`/`_raw` instead of throwing. |
| `createOpenAIStreamAccumulator` | `() -> accumulator` | Accumulates indexed OpenAI tool-call deltas; `getToolUseBlocks()` returns canonical tool-use blocks and malformed JSON follows `parseOpenAIToolArguments`. |

The OpenAI provider and `openAIResponseToCanonical` use these same helpers,
so host adapters do not need to maintain a second normalization
implementation. The stream accumulator also accepts the callback form
`{ index, id, name, argumentsDelta }`; its `addFunctionCallDelta` method
handles legacy `function_call` streams.

## Engineering constraints

- Zero runtime npm dependencies, pure ESM, Node ≥ 22.5, and no build step for the
  shipped JavaScript. The only npm dependencies this repository has are
  dev-only tooling (`typescript` + `@types/node`, issue #213): they exist to
  generate the published `.d.ts` declarations and are never imported by `src/`
  or `bin/`, where imports stay on `node:` built-ins and relative paths.
- Tests use `node --test`; type information is expressed with JSDoc typedefs.
- There is no documentation gate in this repository: the `check:*` scripts, the
  scripts behind them and the CI workflow were all deleted, so `npm test` is the
  only automated criterion. The quoted `files`/`exports` blocks, the module map,
  referenced paths and commands, and the key defaults below are maintained by hand
  against `package.json` and the source, and a line that drifts is a bug nothing
  will report.
- The package is published as `erix-agent` on npm and hosted at
  `ErixWong/erix-agent` on GitHub.
- Never commit tokens, API keys, or other credentials.

The npm tarball is controlled by the `files` allowlist in `package.json`
(`package.json` is the authoritative list; the block below quotes it):

```json
[
  "src",
  "bin",
  "skills",
  "README.md",
  "README_cn.md",
  "CHANGELOG.md",
  "LICENSE",
  "docs/host-consumer-contract.md",
  "docs/host-consumer-contract_cn.md",
  "docs/host-upgrade-guide-0.6.0.md",
  "docs/host-upgrade-guide-0.12.0.md",
  "docs/host-upgrade-guide-0.14.0.md",
  "docs/host-upgrade-guide-0.15.0.md",
  "docs/host-upgrade-guide-0.16.0.md",
  "docs/host-upgrade-guide-0.17.0.md",
  "docs/host-upgrade-guide-0.18.0.md",
  "docs/host-upgrade-guide-0.18.0_cn.md",
  "docs/host-upgrade-guide-0.19.0.md",
  "docs/host-upgrade-guide-0.19.0_cn.md",
  "docs/host-upgrade-guide-0.20.0.md",
  "docs/host-upgrade-guide-0.20.0_cn.md",
  "docs/host-upgrade-guide-0.21.0.md",
  "docs/host-upgrade-guide-0.21.0_cn.md",
  "docs/host-upgrade-guide-0.22.0.md",
  "docs/host-upgrade-guide-0.22.0_cn.md",
  "docs/host-upgrade-guide-0.23.0.md",
  "docs/host-upgrade-guide-0.23.0_cn.md",
  "docs/host-upgrade-guide-0.24.0.md",
  "docs/host-upgrade-guide-0.24.0_cn.md",
  "docs/host-upgrade-guide-0.25.0.md",
  "docs/host-upgrade-guide-0.25.0_cn.md",
  "docs/host-upgrade-guide-0.26.0.md",
  "docs/host-upgrade-guide-0.26.0_cn.md",
  "docs/host-upgrade-guide-0.27.0.md",
  "docs/host-upgrade-guide-0.27.0_cn.md",
  "docs/host-upgrade-guide-0.28.0.md",
  "docs/host-upgrade-guide-0.28.0_cn.md",
  "docs/host-upgrade-guide-0.29.0.md",
  "docs/host-upgrade-guide-0.29.0_cn.md",
  "docs/host-upgrade-guide-0.30.0.md",
  "docs/host-upgrade-guide-0.30.0_cn.md",
  "docs/host-upgrade-guide-0.31.0.md",
  "docs/host-upgrade-guide-0.31.0_cn.md",
  "docs/host-upgrade-guide-0.32.0.md",
  "docs/host-upgrade-guide-0.32.0_cn.md",
  "docs/host-upgrade-guide-0.33.0.md",
  "docs/host-upgrade-guide-0.33.0_cn.md",
  "docs/host-upgrade-guide-0.34.0.md",
  "docs/host-upgrade-guide-0.34.0_cn.md",
  "docs/host-upgrade-guide-0.35.0.md",
  "docs/host-upgrade-guide-0.35.0_cn.md",
  "docs/host-upgrade-guide-0.36.0.md",
  "docs/host-upgrade-guide-0.36.0_cn.md",
  "docs/host-upgrade-guide-0.37.0.md",
  "docs/host-upgrade-guide-0.37.0_cn.md",
  "docs/host-upgrade-guide-0.38.0.md",
  "docs/host-upgrade-guide-0.38.0_cn.md",
  "docs/host-upgrade-guide-0.38.1.md",
  "docs/host-upgrade-guide-0.38.1_cn.md",
  "docs/host-upgrade-guide-0.38.2.md",
  "docs/host-upgrade-guide-0.38.2_cn.md",
  "test/contract/assembly-port.js",
  "test/contract/engine-api.js",
  "test/contract/execute-tool.js",
  "test/contract/file-tools.js",
  "test/contract/index.js",
  "test/contract/model-config-provider.js",
  "test/contract/notes-store.js",
  "test/contract/skills-loader.js",
  "test/contract/termination-payload.js",
  "test/contract/tool-result-envelope.js",
  "test/contract/recall-tools.js",
  "test/contract/transcript-store.js",
  "test/helpers/tmp.js"
]
```

Its public `exports` are:

```json
{
  ".": {
    "types": "./src/index.d.ts",
    "default": "./src/index.js"
  },
  "./tools": {
    "types": "./src/tools/index.d.ts",
    "default": "./src/tools/index.js"
  },
  "./contract-tests": "./test/contract/index.js"
}
```

Type declarations ship with the package (issue #213): the top-level `types`
field points at `./src/index.d.ts`, and the `.` and `./tools` entries carry a
`types` condition. `./contract-tests` deliberately has **no** `types` key: its
target lives under `test/`, outside the declaration graph, so `prepack` never
emits a declaration for it and a `types` key would be a line in the manifest
that is never true. Hosts importing that subpath get the standard untyped-module
signal instead (measured: `TS7016 Could not find a declaration file for module
'erix-agent/contract-tests'`), which is honest — pointing `types` at a file that
does not exist is not (measured: `tsc` then resolves the JavaScript silently and
reports nothing at all).

Declarations are generated, never committed: `npm run types:build` writes them
into `src/**/*.d.ts` (the `files` allowlist already ships `src`, so no allowlist
change was needed), the `prepack` hook runs that same generator before
`npm pack` / `npm publish` — and not when a consumer installs from the registry,
which is why the tarball carries declarations the repository does not. The
generator still asserts that `runToolLoop` / `createFileTools` are present in the
emitted surface, and it deletes the partial artifacts when its own assertions
fail; on success the generated `.d.ts` files stay on disk, so a working tree that
ran `npm run types:build` keeps them until `find src -name '*.d.ts' -delete`.

The release artifact is checked by hand today: the one-command checker (issue #257
T5) went out with the rest of the gates. What the operator does instead is in
`AGENTS.md` §4 — `npm run release:day -- --stage publish` prints the operation
sheet and exits 3, `npm publish` is run manually, `--stage writeback` rewrites the
release state, and `--stage finalize` refuses to tag unless that state is on disk
and the worktree is clean. The tarball shape (declarations present, both
current-version upgrade guides, the shipped `test/contract/` files, nothing outside
the `files` allowlist) is inspected with `npm publish --dry-run`.

The real model endpoint suites are gated by one environment variable (ticket
261021-13; the gate is `ERIX_E2E_MODEL=1`, whose pre-#817 name `ERIX_E2E_REAL` is
retired -- setting it no longer opens the gate, it fails the run with a line naming
both names): `examples/tool-fact-e2e.test.mjs`,
`examples/resume-real-e2e.test.mjs`, `examples/cross-version-real-e2e.test.mjs` and
`examples/pi-extension/erix-run-e2e.test.mjs` run for real only with that variable
set, and each names its own failing step. Without `ERIX_E2E_MODEL=1` they run
nothing and exit 0 with a categorized reason, so they never become a hard
dependency of a default gate — but the gate being open with an unusable
configuration is an error, not a skip.

## `runToolLoop` API

The core entry point is:

```js
await runToolLoop({ provider, executeTool, ...options });
```

It owns one task lifecycle and returns `finalText`, the current `messages`
and `transcript`, `rounds`, `truncated`, `termination`, `verification`,
optional `runState`, aggregate `usage`, and `compactionStats`.

### Completion, retries, and termination

- `completion` defaults to `{ signals: [], maxNoToolRounds: 3 }`. When
  enabled, completion signals and consecutive no-tool rounds can stop a
  task. `completion: false` disables that completion layer.
- `retry` defaults to `false`. An object enables retries for provider errors
  classified as retryable; with `retry: {}` the default is two retries after
  the initial attempt. `backoffBaseMs` defaults to `1500` and
  `backoffMaxMs` to `10000`.
- A present assistant message with no text, tool call, or reasoning blocks is
  retryable. The CLI reads `ERIX_RETRY_ATTEMPTS` (default `2`) for this retry
  policy.
- `maxRounds` defaults to `8` in the library. The CLI supplies its own
  command-specific defaults.
- `maxTokenContinuations` defaults to `3`. A response ending in
  `max_tokens` can be continued up to that many times; exhaustion produces
  `termination.reason === "continuation_exhausted"`.
- `stallDetection` defaults to `{ window: 4, mode: "consecutive" }`: the whole
  four-signature window must hold the same signature, so legitimate re-reads of
  one file no longer count as a stall. Pass `{ mode: "appear" }` to detect a
  repeated signature anywhere in the window, and `stallDetection: false` to
  disable detection (which also makes `termination.reason === "stall"`
  unreachable). `ERIX_STALL_MODE` overrides the mode unless the option is
  explicitly `false`; an object passed without `mode` falls back to `appear`
  (only the engine default is `consecutive`).
- `config.run.controlTextLanguage` (issue #1127) defaults to `"auto"` and chooses the language of the
  control text the engine injects into the **main model's** context — the six kinds of engine-authored
  messages: the forced wrap-up instruction, the low-budget hint, the judge's audit-intercept block, the
  two judge-opinion nudges, the deliverable backfill instruction, and the two advisory texts attached to
  a judge decision (the done advisory and the direction hint). `"auto"` decides per run from the task
  brief: strictly more Latin letters than CJK characters ⇒ `"en"`, otherwise `"zh"` (an empty brief is
  `"zh"`); `"zh"` / `"en"` decide without looking at the brief. A value outside those three throws
  `TypeError: controlTextLanguage must be "auto", "zh" or "en"`. Under the default with a Chinese brief
  the injected text is byte-for-byte what it was before this knob existed, so existing transcripts and
  assertions keep matching. Deliberately out of scope: the aggregate-budget stubs, the truncation
  markers, `OMIT_UNRECORDED_CLAUSE`, the recovery notification, the note prompt hints and the
  argument-repair hints — those stay Chinese. Like every other `run` leaf this one is nested-only (#530
  retired the flat spellings), so writing `controlTextLanguage` at the top level is rejected naming
  `config.run.controlTextLanguage`.
- `resume` defaults to `false`, and it restores only when persistence is active:
  with no `store`, or `persistence: "none"`, `restoreResume` returns immediately
  and nothing is restored. With a `store` and `runId`, `resume: true` rebuilds the
  run from the transcript ledger, the run state (`saveRunState`/`loadRunState`/
  `markRunState`), the recovery rows it reads back (`listRecoveryRows`), and all
  pending tool calls that still need execution. `clearRecoveryRows` is **not**
  part of restoring a resumed run: the recovery rows are cleared only at the
  start of a **fresh** run (`resume !== true`, and only when persistence is
  active), never during a resume. The run-state and recovery-row store methods
  are optional capabilities: a store that lacks them degrades with a one-shot
  `persistence_capability_degraded` event (`{type, runId, method, detail}`) per
  missing method name (the run completes normally, only mid-flight crash resume
  is unavailable); the recovery-row **read** method `listRecoveryRows` is the
  one exception — its absence is silent, so a host that needs that answer checks
  its own store for the method. The
  host's `executeTool` must still be idempotent by tool id; the loop cannot
  guarantee exactly-once external side effects.

The normal termination vocabulary is:

```text
end_turn
no_tool
stall
max_rounds_cap
judge_done
continuation_exhausted
final_guard_unverified
aborted
failed
```

`aborted` and `failed` are also attached to thrown errors when the loop
cannot return a normal result.

### Final guard and wrap-up

- `finalGuard` is optional. Before a normal stop (`end_turn`, `no_tool`,
  `judge_done`, completion, or a non-continuable cap), it receives
  `{ finalText, findings, messages, round, rounds, signal, termination }`,
  where `findings` is the completion envelope's declared `label -> exact
  value` map (the authoritative carrier for verifiable claims; the guard
  does not parse free prose).
  It can return `{ action: "accept" }`, `{ action: "skip", reason }`, or
  `{ action: "revise", message }`.
- `finalGuardMaxRetries` defaults to `2`; `finalGuardTimeoutMs` defaults to
  `30000`. A revise decision injects the returned `message` as a user
  message and continues while retries remain. A revise decision on a
  non-continuable stop, or after retries are exhausted, returns
  `termination.reason === "final_guard_unverified"` with
  `verification.status === "unverified"`. A guard error or an explicit skip
  keeps the original termination reason.
  Guard errors and timeouts are reported as `verification.status ===
  "error"` and fail open for availability, but the text is not verified.
  Without a guard, verification is `skipped` with reason `no_final_guard`.
- `wrapup` defaults to `true`. With it enabled, the loop can interpret the
  top-level JSON protocol
  `{"done":true,"summary":"...","output":"..."}` at `end_turn`. Passing
  `wrapup: false`, or setting `ERIX_NO_WRAPUP_INSTRUCTION=1`, disables the
  instruction, JSON parsing, `finalText` replacement, and LLM
  normalization together.

Only `verification.status === "verified"` means that a final text passed a
guard. `skipped` means that no verification was performed or no comparable
capture existed; it is not a positive correctness result. The CLI therefore
uses a distinct exit code (`4`) for `skipped`, so callers cannot mistake
"not checked" for "checked and passed". A **failed terminal state** has its own
code as well: since issue #661 a run that ends `termination.reason === "failed"`
(the fold summarizer failing is one such case) exits **`5`**, so a scripted
caller never has to parse stdout to tell "ran but unverified" (`4`) from
"really failed". Verification covers the values declared in `findings`;
statements that never enter `findings` are not checked.

### Reflection and judge governance

When `reflection` is omitted, the library enables the basic judge
automatically for `maxRounds >= 16` (`DEFAULT_REFLECTION_MIN_ROUNDS`),
unless `ERIX_NO_REFLECTION=1` is set. Pass `reflection: false` to disable
it. The CLI reuses the same constant in `chat` (no separate threshold), so
the two defaults cannot drift apart; `repl` explicitly passes
`reflection: false`. The default extension step scales with the budget
(`max(8, maxRounds * 0.5)`), so a 16-round task is not extended by a fixed
+32 rounds. `ERIX_NO_ROUND_JUDGE=1` disables round judging
without disabling transparent interception.

The object form accepts:

```text
enabled
roundJudge
judgeIntercept
judgeIntervalRound
judgeInterceptTimeoutMs
judgeDoneAdvisory
judgeOutputLanguage
judgePrompt
judgeFailureLimit
extensionStep
maxExtensions
maxRoundsCap
wrapupNormalize
judge: { provider } // `evaluator` retired (issue #498 S4c) — use capabilities.ports.judgeProvider
onReflection
```

The defaults used by the loop are:

- `roundJudge` and `judgeIntercept` are enabled when reflection is enabled.
- `judgeFailureLimit` defaults to `3`; repeated round-judge failures then
  disable round judging for the remainder of the run.
- `judgeIntervalRound` is `10`; after that many real tool executions, the
  next tool call is independently audited before execution.
- `judgeInterceptTimeoutMs` is `30000`; an interception timeout or judge
  failure degrades to executing the original tool.
- `judgeDoneAdvisory` defaults to `false`. When enabled, a transparent
  interception audit that returns `done: true` with
  `confidence >= 0.7` (one shared constant, `JUDGE_DONE_CONFIDENCE_THRESHOLD`
  in `src/loop/reflection.js`) also feeds the review opinion back to the **main
  model** as one synthetic `user` text message marked
  `meta.source: "judge-control"` — visible to the model, never read back by the
  judge itself (`renderConversation` in `src/reflection/judge.js`). It is an
  opinion, not a verdict: it never blocks a tool call, never ends the run early
  (finishing leftover work is a legitimate state), never enters `tool_result`,
  and the pending slot is a single slot — a second "achieved" verdict in the
  same round overwrites the first instead of queueing. The reason is truncated
  to 200 characters and the whole advisory to 400. The same sub-key also gates
  the neutral `uncertain` direction hint (`directionHintText` in
  `src/loop/reflection.js`): with it off, an `uncertain` verdict still produces
  no direction-hint text at all, and the request sequence stays byte-for-byte
  identical to a run without this option. A non-boolean value throws
  `TypeError: reflection.judgeDoneAdvisory must be a boolean` at startup. An
  advisory produced but not yet flushed can be lost if a resume happens before
  the flush (see the advisory implementation in `src/reflection/`).
- `judgeOutputLanguage` defaults to `task`: the judge's free-text fields (`reason`, `evidence`, `directionReason`, `extendReason`, `plan`) are written in the language of the task goal; any other non-empty string is used verbatim as the required language.
- `judgePrompt` (issue #1124) is an optional object with five optional keys — `system`, `intro`, `instruction`, `direction`, `appendix` — each a non-empty string used **verbatim** as a semantic sentence of the judge prompt (`appendix` is followed by one separator newline). When omitted, the judge prompt is byte-for-byte identical to today's default. Only these five sentences are overridable; the engine-owned segments (task goal, round count, budget, the deliverable machine-facts and hard rules, the language rule, the `nearLimit` extension block, and the JSON schema) are not. An unknown key or an invalid value throws a `TypeError` at startup (`reflection.judgePrompt must be a plain object`, `reflection.judgePrompt.<key> is not accepted …`, or `reflection.judgePrompt.<key> must be a non-empty string`).
- At `nearLimit` (`budgetRounds >= floor(effectiveMaxRounds * 0.8)`), both
  end-turn judging and the next interception audit receive the current budget
  and extension count. The judge must additionally return `extend`,
  `extendReason`, and `plan`. An allowed `extend: true` decision increases
  the effective budget; `extend: false` nudges the model to converge.
- `extensionStep` defaults to `max(8, maxRounds * 0.5)`, `maxExtensions` to
  `2`, and `maxRoundsCap` to at least the initial `maxRounds` and otherwise
  `256`.
- A round judge can stop only with `done: true` and `confidence >= 0.7`.
  A `done: false` decision injects a continuation/nudge; near the limit,
  `extend: true` can instead extend the budget and `direction: "off_track"`
  turns that continuation into a change-of-approach instruction.
- Wrap-up LLM normalization is off by default; enable
  `wrapupNormalize: true` or `ERIX_WRAPUP_NORMALIZE=1`.

Judge interception uses a 6,000-token conversation budget; round-judge output
is capped at 1,024 tokens with `reasoning_effort: "none"`, and raw judge output
is written to `judge.log`. The final budget round keeps the tool surface (issue
#1029); the wrap-up is a dedicated forced-final request — `tools: []` plus an
instruction that forbids any tool call — and it does not consume a round
(`rounds` unchanged).

`onJudge` receives round and interception decisions, including `judge_done`,
`nudge`, `continue`, `executed`, `blocked`, and `degraded` actions. Every record
also carries `runId` plus the `model` the run actually used when that decision was
made (and `judgeModel` when the judge ran on a different evaluator model); a value
the engine cannot resolve from run options / provider configuration is **absent**
rather than guessed. At the terminal boundary the loop emits one additive
`run_outcome` event on `onEvent`
(`{type, runId, model, rounds, judgeRecordCount, termination, verification}`)
instead of rewriting the decisions that already streamed out, and `chat` appends
that record into the same `judge.log` — so per-model judge metrics (blocked rate /
false-block rate / extend ROI) are a `runId` join, not an archaeology pass.
Field shapes and the additive-only stability promise are spelled out in
`docs/host-consumer-contract.md`. The loop
does not treat a judge as a host-level completion certificate; hosts still
decide whether to consume the result.

### Tools, context, stores, and compaction

- `executeTool` receives one structured object
  `({ id, name, input, context, signal })`. Canonical results are `string`,
  `{ content, metadata?, success? }`, or `Error`. Legacy duck-typed results,
  including `{ data, success, ... }`, are normalized for compatibility but
  deprecated.
- `context` is optional and defaults to `undefined`; when supplied, it
  accepts `strategy`, `budgetTokens`, `keepRounds`, `toolContext`, and
  `task`. `strategy` accepts **a strategy object only** (issue #261127-12 dropped the name form:
  a string, including the former built-in name `"fold-llm"`, raises a `TypeError` at run startup;
  the mechanical strategies are internal — the budget fallback still uses one — and were never
  selectable names). **Omitting `strategy` uses the engine's built-in `fold-llm`** with a default
  summarizer, which summarizes with this run's own provider (one
  extra tool-free completion per compaction, billed into `result.usage` and
  visible through `onUsage`). When `budgetTokens` is absent, the loop derives it from
  `contextWindowTokens` and `maxOutputTokens` found in `modelConfig`,
  `modelMetadata`, `model`, `provider`, or `context`. When a strategy is active,
  compaction folds the **oldest** rounds first until the **retained original rounds** fall to
  `keepRatio` (default **0.5**, host-tunable via `context.keepRatio`) × `budgetTokens` or below
  (issue 261201-06; the former 65% stop-line `FOLD_TARGET_RATIO` and the `MIN_KEEP_ROUNDS` floor of 5
  are both retired — one formula, `keepBudget = keepRatio × budgetTokens`, shared by the LLM strategy
  and the mechanical ones alike). A floor condition refuses to stop while the total (retained rounds
  plus the fold-summary overhead) would still exceed `budgetTokens`, so a fold never silently drops
  below the budget. An invalid `keepRatio` (≤ 0, > 1, `NaN`, non-finite, non-number) is rejected at
  startup with `invalid_keep_ratio` — never clamped. `keepRounds` is a **retention floor** (the most
  recent `keepRounds` rounds are never folded) that **wins over `keepRatio`**, and it is not the fold
  target; it is now **opt-in** — the engine no longer injects a default `6`, so an unconfigured host
  gets the ratio path. When there are no more rounds than the floor, nothing is folded and the
  enforce-size safety layer takes over. When `budgetTokens` is absent, it folds to keep `keepRounds`
  rounds (unchanged legacy behavior). A task brief takes
  precedence
  in this order: explicit `task`, `context.task`, then the last user message
  in the entry transcript.
- `context.summarizerPrompt` (issue #1126) overrides the fold summarizer's prompt sentences: an object with
  two optional keys — `system` replaces the summarizer request's `system` (default
  `"你是对话历史压缩器。只输出摘要正文，不要调用工具，不要寒暄。"`) and `promptGuide` replaces the guide that
  opens the summarizer request's user text (default `createSummarizerPromptGuide(recoveryHint)` in
  `src/compact/fold-llm.js`, which is where the built-in `fold-llm` builds it). Both values are non-empty
  strings used **verbatim**, and when **both keys are omitted** the summarizer request is byte-for-byte
  identical to today's. Invalid values throw `TypeError` on both entry routes with the same wording:
  `config.folding.context.summarizerPrompt must be a plain object` (non plain object such as `"x"` or `[]`),
  `config.folding.context.summarizerPrompt.<key> is not accepted (accepted: system, promptGuide)`
  (unknown key), `config.folding.context.summarizerPrompt.<key> must be a non-empty string`
  (non-string or blank value).
- Compaction supports `summaryRole`, `recoveryHint`,
  `stripHistoricalImages`, `onBeforeFold`, `onAfterFold`, and `stubFor`.
  `protectedMessage` (and `compactionStats[].protectedDowngraded`) was
  **retired by issue #898**: no message is exempt from folding any more.
- A `stubFor(message)` hook can retain a bounded, non-secret stub for folded
  tool results (all of them, not a marked subset — ADR-016). The CLI's stub is
  limited to 200 characters and at most three safe `label=value` facts. Fold
  navigation records are address-only records of the form
  `{ roundFrom, roundTo, artifacts: [{ id, locator, digest, status }] }`,
  bounded to at most 10 artifacts and 400 characters. They are not semantic
  search or provenance proof.
- Tool-result TTL folding is separate from context compaction. It changes only
  the provider request view; checkpoints retain full tool-result text.
  `toolResultTtl` defaults to `2` rounds (`0` disables it), and
  `toolResultFoldMinTokens` defaults to `4000` estimated tokens. The warning
  round at `age === ttl - 1` asks the model to use `note_take`; folded
  placeholders contain a navigation digest and, for suitable JSON, a JSON
  skeleton. `note_*`, todo, error, and explicitly protected results are not
  folded.
- `writeToolNames` defaults to `["writeFile", "edit"]` (`edit` joined the default
  set in 0.18.0, issue #191 — an `edit` that the judge could not see was a write
  it silently never counted). The set is an engine default, not a host knob
  (issue #229 retired the config leaf): a host cannot add to it, and the judge
  does not infer write tools from their names.
- `TranscriptStore` implementations provide idempotent `appendRound` and
  `load` (the two required methods) plus optional run-state
  (`saveRunState`/`loadRunState`/`markRunState`) and ledger recovery-row
  (`appendRecoveryRow`/`listRecoveryRows`/`clearRecoveryRows`) capabilities,
  along with the other optional probes (`loadRunStateStatus`,
  `loadByDedupKey`/`loadMaxRound`, `loadRawRows`) — see the
  capability tiers in `docs/host-consumer-contract.md`. Pass
  `persistence: "none"` to explicitly disable all writes. Model-facing
  retrieval is note-first: use `note_list` then `note_read`; there is no
  transcript retrieval API; the former recall adapters were retired in 0.8.0.
- `runState` is deterministic, bounded, and replace-injected at compaction
  points. Stores can implement `markRunState`,
  `saveRunState`/`loadRunState`, and the recovery-row methods
  `appendRecoveryRow`/`listRecoveryRows`/`clearRecoveryRows`. Persisted run state has a 64 KiB serialized hard
  limit plus entry and field limits; truncation is visible through
  `bounds.truncated`. `todoStateProvider` and `semanticStateProvider` are
  host-injected; semantic state is bounded and versioned, and stale versions
  are marked `stale`. Invalid or corrupted state is reported as
  `state_unavailable` on resume rather than silently treated as a fresh
  state.
- Provider-specific details remain explicit: `transport` is passed through to
  fetch as a `dispatcher` (or can enhance fetch options), malformed OpenAI
  tool arguments are exposed as `_truncatedArguments` with `_raw` as a
  compatibility alias, and unsafe run IDs map to
  `run-h-<sha256 first 24 hex characters>`.

### Callbacks and events

The loop callbacks are:

```text
onRound
onJudge
onToolResult
onPersistenceError
onObserverError
onDelta
onReasoningDelta
onToolCall
onUsage
onFoldSummary
onEvent
```

Streaming observers (`onDelta`, `onReasoningDelta`, `onToolCall`, and
`onUsage`) report through `onObserverError` when an observer throws — as do
the other observer callbacks except `onFoldSummary` (issue #173, detailed below;
`onFoldSummary` reports through the persistence-error channel).
Persistence failures use `onPersistenceError`. `onEvent` receives structured
events including `round_start`, `round_end`, `tool_use`, `tool_result`,
`attempt`, `recovering`, `recovered`, `delta`, `reasoning_delta`, `tool_call`,
`usage`, `forced_final`, `final_guard`, and
`persistence_capability_degraded` (one shot per missing method name, deduped
for the whole run — it fires when an optional store capability the engine would
call is absent, the recovery-row **write** method `appendRecoveryRow` and
**clear** method `clearRecoveryRows` among them; the recovery-row **read**
method `listRecoveryRows` is **not** one of those — its absence is silent, so a
host that needs that answer checks its own store for the method).

All nine observer callbacks are error-isolated (issue #173): the eight channels
`onEvent`, `onRound`, `onToolResult`, `onJudge`, `onDelta`, `onReasoningDelta`,
`onToolCall`, and `onUsage`, plus the error account `onObserverError` itself. A
throw in any of them is reported through `onObserverError(error, {channel, runId?,
…})` and **the run continues**: it can no longer change `termination.reason`.
`onPersistenceError` is not one of these observers — it is the persistence-error
channel — and although `onFoldSummary` is listed above, it is not counted among
the nine either: its throw surfaces as `persistence_error` (`operation:
"onFoldSummary"`, `fatal: false`) through that persistence-error channel. Observer
errors are best-effort and are not part of the persistence ledger, so a host must
count `onObserverError` itself. To end a run from a callback, call
`signal.abort()` (the thrown error carries the issue #180 payload); the callbacks
must return synchronously — only the awaited `onRound` and `onToolResult` also
absorb a rejected promise. `onToolResult` rewrites the tool result rather than
merely observing it: on a throw the engine keeps its **original** result and
reports, so redaction logic inside that hook must defend itself. Full contract:
`docs/host-consumer-contract.md`, "Observer callback errors (issue #173)".

## CLI: `erix`

`erix` is the repository's validation/debugging front end. It is not the
headless runtime's product interface.

### Commands and flags

```text
erix --version, -v
erix --help, -h
erix chat "<prompt>" [--stream] [--tools <names>] [--reflection <on|off>] [--final-guard|--no-final-guard] [--require-deliverable [<path>]] [--require-deliverable-content] [--no-notes] [--no-todo] [--no-agents] [--delegate] [--delegate-max-children <n>] [--delegate-timeout-ms <n>] [--timeout <ms>] [--cwd <dir>] [--config <path>] [--skills-dir <path>] [--session <id>] [-c|--continue] [-r] [--dir <path>] [--compact-budget <tokens>] [--effort <level>] [--max-rounds <n>] [--idle-timeout <seconds>] [--idle-retry-budget <seconds>] [--judge-log <path>] [--error-log <path>]
erix repl [--tools <names>] [--config <path>] [--skills-dir <path>] [--session <id>] [--dir <path>] [--compact-budget <tokens>] [--effort <level>] [--max-rounds <n>] [--idle-timeout <seconds>] [--final-guard|--no-final-guard] [--require-deliverable [<path>]] [--require-deliverable-content] [--delegate] [--delegate-max-children <n>] [--delegate-timeout-ms <n>] [--no-agents]
erix skills [--skills-dir <path>]
erix mcp [--config <path>]
```

Running `erix` with no arguments enters `repl`. The `chat` flags are
implemented by `bin/cli.js`; the `repl` flags above are implemented by
`bin/repl.js`. In particular, `repl` does not implement `--stream`,
`--reflection`, `--timeout`, `--no-notes`, or `--judge-log`.

`chat` defaults to 64 rounds, a 300-second idle timeout, reflection enabled
at `max-rounds >= 16` (`DEFAULT_REFLECTION_MIN_ROUNDS`, shared with the
library), and the final guard disabled. `repl` defaults to 32 rounds, no idle
timeout, `reflection: false`, and completion after one no-tool round.

The shared CLI flags are:

- `--stream` streams model text in `chat`.
- `--session <id>` selects the session; without an explicit chat session,
  `chat` creates a unique ID derived from the working directory. An explicit
  `--session <id>` takes precedence over `-c`/`--continue` and `-r`
  (combining them is a usage error).
- `-c`, `--continue` resumes the most recent session recorded for the current
  working directory (equivalent to `--session <most-recent-id>`; mutually
  exclusive with `--session` and `-r`).
- `-r` opens an interactive session picker (arrow keys to move, Enter to
  select, Esc to cancel); it requires a TTY, so non-interactive environments
  must use `-c`/`--continue` or `--session <id>` instead.
- `--dir <path>` selects the transcript directory; the `chat` default is
  `~/.erix/transcripts`.
- `--max-rounds <n>` sets the tool-loop round limit.
- `--reflection <on|off>` selects chat reflection behavior.
- `--final-guard` enables the CLI provenance guard;
  `--no-final-guard` is a compatibility no-op because the default is already
  off.
- `--require-deliverable [<path>]` turns on machine deliverable criteria. It is
  **off by default**, **repeatable**, and has **two semantics** (issue #391):
  - **bare** — "every path this run *declared it wrote* must still exist on
    disk" (reads `fileWrites`, the raw paths). A run that declares nothing
    passes vacuously, so this criterion says "did not lie", not "did the work".
  - **with a path** — "**these files this task demanded** must exist on disk",
    one criterion per path (relative paths resolve against `--cwd`). A model
    that called no tool at all still fails. "Must deliver `report.md`" can only
    be expressed this way.
  Both spellings are accepted: `--require-deliverable report.md` and
  `--require-deliverable=report.md`. The value is optional, so a bare flag must
  not be followed by a non-flag token (put the prompt first, or the bare flag
  last). At most 20 criteria in total (`DELIVERABLES_LIMIT`), paths unique.
  It must be used **together with `--final-guard`** (or `ERIX_FINAL_GUARD=1`):
  the criteria gate the guard's `accept`, so without a guard there is nothing to
  gate — giving it alone is a usage error (exit 1), not a silent no-op. A failed
  criterion ends the run as `unverified:deliverables_failed` (exit 2).
- `--require-deliverable-content` (default **off**, issue #435) adds one
  **content** criterion: every path this run declared it wrote must be non-empty
  **and not consist solely of a placeholder** (`TBD` / `TODO` / `FIXME` /
  `<placeholder>`, case-insensitive, ignoring markdown decoration and trailing
  punctuation). It exists because "the file is on disk" was being read as
  "the deliverable was delivered" — in the measured 0-score runs that reached
  `judge_done`, 7 of 8 had **the files present and the content wrong**, and two
  wrote a `TBD` skeleton in round 1 and never came back. It does **not** claim
  the content is *correct* (a machine cannot judge semantics); a body that
  **contains** but does not **equal** a placeholder passes on purpose
  (`TBD: fill in tomorrow` is normal prose). Same "did not lie" reading as the
  bare flag (it reads `fileWrites`), so pair it with
  `--require-deliverable report.md` when the task demands a specific file. Must
  also be used **with `--final-guard`**, and it counts toward the 20-criteria
  limit.
- `--cwd <dir>` sets the working directory this run reports to the guard and to
  the model (default: the process working directory; must be an existing
  directory). It is what the `finalGuard` / `deliverables` payload carries as
  `cwd`, so a criterion that stats `path.join(cwd, …)` works out of the box.
- `--no-notes` (or `ERIX_NO_NOTES=1`) skips the notes factory assembly (`note_*` tools become unavailable); other skills stay loaded.
- `--no-todo` (or `ERIX_NO_TODO=1`) disables `todo` entirely: the four built-in
  `todo_*` tools are not registered, the system prompt has no todo section, and
  the user-level todo skill is excluded.
- `--delegate` (default **off**, issue #617) registers the `delegate` tool: a child
  run that is a **nested `runToolLoop` in the same process** (v1 forks no child
  process and starts no daemon). `--delegate-max-children <n>` (default 2) caps how
  many child runs may be live at once — hitting the cap is a structured failure that
  names the holder, never a queue — and `--delegate-timeout-ms <n>` (default 600000)
  is one child run's time budget. The child's tool face **excludes `delegate`** (v1
  forbids recursive delegation), its transcript lives under the roster directory
  (`~/.erix/delegation/`, override with `ERIX_DELEGATION_DIR`) and is **never**
  appended to the parent session file. The tool's action face is
  `run | status | result | list | cancel | tail`: `tail` is a **bounded read of the
  child's transcript tail** (the last 8 rows by default, at most 20, 300 characters
  per row) that reports which tool the child is running plus an args digest — it
  reads any child on disk, not only the ones this process owns, so a host can watch
  a child it did not spawn. `tail` reports **two separate failures**, and the split is
  the point: `no_transcript_path` means the roster record carries no transcript path
  (the host never registered where the child writes — a configuration defect), while
  `no_transcript` means the path is recorded but the file is absent or unreadable (the
  child has not written its first row yet, or the file was cleaned up). The CLI
  registers that path through the factory's `transcriptPathFor` knob and derives it
  with the store's own naming helper, so the parent's `tail` works on the first child
  run instead of always answering `no_transcript_path`. **`result` returns the child's
  final text itself** (issue #630 S1): the terminal roster write stores `resultText`
  — capped at **4000** characters, with `truncated: true` when it was cut — plus
  `errorMessage` (capped at 1000) when the child threw, so a parent that delegated in
  the background reads the answer instead of inferring it from `tail`. The roster's
  cwd field is the directory the child **actually ran in**: the CLI resolves it once
  through the factory's `cwdFor` port and hands that same value to both the record and
  the child run (a host that supplies no `cwdFor` keeps the old behaviour, but then the
  record does not describe the child's real working directory). And the child's tool
  face is a **subset of the parent's** — `--tools <names>` is applied to the child tool
  set with the same filter, so narrowing the parent's permissions never widens the
  child's, and `delegate` itself is never handed down. A child's roster record moves
  `queued` → `running` → a terminal state, and `running` is written **before** the
  library calls the host's run function, so a child that is actually working is never
  reported as still queued. **Two processes sharing one roster directory never write
  each other's live children off** (issue #630 S2): the default roster directory
  (`~/.erix/delegation/`) is shared, so two concurrent CLI sessions share it, and the
  reconcile step now asks the host's `isProcessAlive` predicate instead of assuming
  "live record I do not own" means "dead". A child whose pid is alive is listed as
  foreign-owned and its record is left byte-for-byte untouched; the CLI supplies the
  real predicate (`process.kill(pid, 0)`: success means alive, `EPERM` means alive but
  not ours to signal, `ESRCH` means dead). Without that predicate the library refuses
  to call anything dead: a live record that carries a pid goes into a separate
  `unverified` bucket and stays on disk exactly as it was — the deliberate trade is
  that a host which never wires the predicate gets **no stale cleanup at all**, because
  reporting someone else's live child as dead is the worse failure. An explicit
  `--compact-budget <tokens>` is **inherited by child runs** too (with none, the child
  keeps deriving its budget from the configured context window, exactly as before).
  **The concurrency cap is cross-process atomic** (issue #630 S3): the quota is a fixed
  pool of slot files in the lease directory and taking one is a single exclusive
  create, so the decision and the claim are the same system call — two processes
  racing for the last slot can no longer both win (the old "count the leases, then
  create one" pair did exactly that, and the pool over-issued). A slot whose holder
  can be proven gone is reclaimed on the spot, with the host's `isProcessAlive`
  predicate as the authority whenever the lease carries a pid, and a 30-minute age
  threshold as a **fallback** only when no predicate was supplied (so a child's own
  time budget should stay well below it). Reclaiming re-reads the slot and unlinks
  only the exact holder it judged dead, releasing removes a slot only when it records
  the caller's own identity, and lease files written by older versions neither count
  against the quota nor get deleted. There is no daemon and no timer: a slot is
  reclaimed only when some process fails to take one.
  The C2/C3 actions (resume,
  steer) are **not** part of it. It is a
  runnable sample and verifier for the
  host-side delegation contract, not a new default capability.
- `--error-log <path>` appends persistence-error events to a JSONL file (same as
  `ERIX_ERROR_LOG`; default: stderr only).
- `--timeout <ms>` supplies a soft task deadline to `chat`; it nudges the
  loop toward wrap-up rather than hard-killing the process.
- `--idle-timeout <seconds>` aborts after no progress; it defaults to 300
  for `chat` and 0 (disabled) for `repl`. **Tool execution time no longer
  counts toward the silence window** (issue #433): the watchdog is fed while a
  tool runs, so a long install/build no longer kills the whole run — and every
  tool execution that was fed logs one line to stderr
  (`[idle-heartbeat] <tool>: fed the idle timer N times`, `N > 0` only), which
  is the observable evidence for that claim. That feeding is bounded — the
  `exec` ceiling is clamped to `idle − 60s` (floor 30s), so a command that
  really hangs still ends as a command timeout (240s by default, i.e.
  `300 − 60`) instead of being eaten by the watchdog. An explicit
  `ERIX_EXEC_TIMEOUT_MS` at or above that ceiling is **converged** to
  `min(exec, idle − 60s)` and logged loudly (issue #433 fix 4); the CLI does
  not refuse to start, because `exec == idle` is a real bench configuration and
  the criterion is "the run must not end `idle_timeout`".
  **That concession is bounded, but it is real**: for `idle ≤ 30s` the 30s
  floor wins over `idle − 60s`, so `exec < idle` cannot hold at all and the
  worst case during a tool run is `30s + idle` — measured 30.8s at `idle=1`,
  52.5s at `30`, 150s at `120`, and an upper bound of 540s at the default `300`
  (= `240 + 300`). The CLI logs that case as well.
- `--idle-retry-budget <seconds>` (`chat` only, default 900) is the total budget
  for **retrying a silent kill from the transcript** (issue #433 fix 1): after
  the idle watchdog fires, the CLI backs off exponentially (`1s`, `2s`, `4s`, …
  capped at 30s) and resumes the same run from its persisted transcript
  (`resume`), instead of re-running the task from scratch — the rounds and
  tokens already paid for are kept. **This changes the default wall clock of a
  silent run**: a host that relied on "silence ⇒ quick exit" must pass
  `--idle-retry-budget 0` (one `idle_timeout`, the pre-#433 shape — and with `0`
  the CLI logs **no retry line on stderr at all**, issue #456). Two gates,
  both required: the budget — **wall-clock elapsed since the first kill**
  (backoffs *and* the retry attempts count), not just the sum of backoffs — and
  a hard cap of 8 retries. **Measured worst case** (permanently silent
  upstream, `--idle-timeout 1`, default budget): **130.3s** from start to exit,
  9 attempts, backoffs `1, 2, 4, 8, 16, 30, 30, 30`s (the 30s cap binds after
  the fifth retry) — the attempt cap, not the budget, is what stops it at that
  window size. At the default `--idle-timeout 300` the budget binds instead:
  **~1200s** from start — **computed, not measured** (300s first window + the
  900s budget + the last window: kills at 300s / 601s / 903s / 1207s, the fourth
  being where 907s of budget has elapsed). That model is verified by a
  scaled-down measurement: `idle=2` / `budget=6` with a permanently silent
  upstream ⇒ **9084ms**, three attempts, backoffs `[1000, 2000]`ms,
  `exhausted: "budget"` (a "budget + start" model would predict 7s / two
  attempts and is ruled out). The first retry starts ~2s in (1s window + 1s first backoff). When the budget runs out the run
  still ends `idle_timeout` with the issue #440 payload, and the accounting
  (retry count, each backoff, accumulated usage) rides the terminal payload as
  `result.idleRetry` / `error.idleRetry` plus one `type: "idle_retry"` record per
  step in `judge.log`. It does **not** rescue every silence: a `--stream` run
  hits the provider's retryable phase deadline first (issue #441), and
  `erix repl` has no retry.
- `--compact-budget <tokens>` overrides the automatic compaction budget.
- `--effort <level>` sets the reasoning effort (`reasoning_effort`, issue #798) for this run.
  The precedence is **`--effort` > `LLM_KIT_REASONING_EFFORT` > `slots.default.reasoning_effort`**,
  which differs **on purpose** from `--model`, where the environment variable beats the flag: a flag
  is the intent of *this one* invocation, so it wins. The value is **not validated locally** (issue
  #788 stays parked) — it goes to the upstream verbatim, and an illegal one is answered by that
  upstream's own 4xx, which lists its legal values (the qwen family lists 8, the GLM family 7, so any
  local enum would be wrong). `--effort ""` means **not provided**: the field is not sent, an empty
  string never is, and an empty `slots.default.reasoning_effort` in the config file is treated the
  same way — the three channels share one emptiness rule. At start-up the CLI names the channel that
  supplied the value (stderr), and the
  closing `=== 统计 ===` line gains `reasoningTokens=…` **only when the upstream reported it** —
  nothing is printed rather than a `0` standing in for "did not think" (the issue #785 P1 rule) —
  plus `effort=none→low` when the engine's one GLM translation (ADR-017) fired.
- Context folding is done by the LLM (`fold-llm`); there is no `--compaction` flag or
  `slots.default.compaction` field any more (issue #898 removed the "explicitly pick a zero-LLM
  strategy" escape hatch), and `folding.context.strategy` now accepts **a strategy object only** — a
  string (including the former built-in name `"fold-llm"`) throws a `TypeError` at startup (issue
  #261127-12 dropped the name form). **Omitting the strategy uses the engine's built-in `fold-llm`**
  (the engine injects a default summarizer), so folding does **not** switch off because no strategy was
  written; the way to turn folding off is **not to provide a budget** (no `budgetTokens` ⇒ the engine
  never triggers a fold; on the CLI that means giving no context window and no explicit budget).
  `fold-llm` costs one extra main-model call per compaction. **When the budget still cannot be met
  *after* LLM folding, the engine splits the newest round** (`splitRoundForBudget`, issue #261201-07):
  everything before that round's last transaction is folded, and — only if that is still too big —
  the transaction itself is sliced at code points keeping the **tail** — but only when that
  transaction is a **single sliceable plain-text message**: a multi-message transaction, or content
  that cannot be sliced, is left whole and the request may still exceed the budget. A partial round is recorded as
  `foldedFacts.partialRound` and is **not** counted as a folded round. **These mechanisms were all deleted by issue #261201-07 and no longer exist**: the
  `sliding-window` strategy, `budget-fit`, `safeTruncateMessages` (safe truncation), the
  `compaction_strategy_fallback` event, and `degradeReason = "budget_fallback_mechanical"`. If the request still does not fit,
  the provider reports `context_window_exceeded` — the engine does not silently shrink your history.
  An over-budget run that still cannot fit fails
  through the existing `cannot_fit` / `budgetUnreachable` path. Since issue #673 `erix chat`
  also **shows** which layer really folded: each real fold prints one stderr line
  (`[compaction] round=… strategy=… foldedRounds=… tokensBefore=… tokensAfter=…`), the run ends
  with one machine-parsable `=== 折叠 === strategy=… folds=… foldedRounds=… tokens=…` line next
  to `=== 统计 ===`, and the fold events are appended to `judge.log`. That is a display/audit
  channel over facts the engine already reports (`compactionStats[].strategyName`, issue #657) —
  a run that folded nothing prints exactly what it printed before.
- `--tools <comma-separated names>` is a hard capability whitelist for both
  `chat` and `repl`; unknown names warn, and an empty filtered set is an error.
- `--judge-log <path>` appends judge decisions (round + interception) as JSONL
  in `chat`, each carrying `runId` and the resolved `model`, plus one terminal
  `run_outcome` record for the run (that record is written even when the judge was off:
  it is the run terminal record, not a decision, and it is what makes per-model run
  accounting possible without a second archive) and, since issue #673, one record per real
  fold (`type: "compaction"`, carrying the executing `strategyName`). Default location is
  `<archive dir>/judge.log`; unset fields mean "could not resolve", never a
  placeholder. The archive is written verbatim (redaction was retired in #55).

### Session continuation

`chat` can resume a previous session instead of starting a new one.
`-c`/`--continue` picks the most recent session **of the current working
directory**; `-r` opens an interactive picker over that same per-directory
list (most recent first, each row showing the timestamp, the full session
id, and a preview of the first prompt). Both resolve to the same path as an
explicit `--session <id>` — combining `--session` with `-c` or `-r` is a
usage error.

Discovery is **stateless**: there is no session index any more. Both flags
scan `~/.erix/transcripts/` on the spot (a measured `readdir` + `stat` of a
real home with 414 transcript-related files costs **29.7 ms**), and
"which directory does this transcript belong to" is read straight out of
the file name: a derived session id always starts with
`<directory-name>-<first 8 hex of sha256(absolute path)>`, so filtering by
directory needs no persisted state. That hash is therefore a **behavioral
contract** — the per-directory meaning of `-c` rests on it, and a test pins
it against both `bin/repl.js` and `src/tools/notes.js` (issue #168).

Two consequences to know:

- **An explicit `--session <id>` must exist.** If it has no non-empty
  transcript, `chat` now exits non-zero with an actionable message instead
  of silently starting a new session under that name (the old behaviour
  printed nothing and created a second transcript). Naming a brand-new
  session is still normal in `repl`, whose `--session` is a naming flag.
  The way out: leave `--session` off to start a new session, use
  `-c`/`--continue` for this directory's most recent run, run `erix chat -r`
  to list what is resumable (interactive picker, TTY only — there is no
  `--resume` flag), and give `--session` the **full** id, which is the
  transcript file name minus `.jsonl`.
- **Invisible is not unrecoverable.** Only ids shaped like the derived form
  above are visible to `-c`/`-r`. Ids you chose yourself, and directories
  whose name contains characters outside `[A-Za-z0-9._-]` (spaces, CJK)
  whose file names get hashed to `run-h-*`, never show up in the list — but
  they all remain resumable with `--session <full id>`, which only requires
  a non-empty transcript.

The built-in CLI tools are `readFile`, `tree`, `edit`, `writeFile`, `glob`,
`sqlite_query`, and `exec`. Content search is no longer a built-in tool: the
`searchText`/`rg`/`grep` trio has been retired — search through `exec` with the
`grep`/`rg` the host provides. `glob(pattern, path?, exclude?)` matches file
**names/paths** (not content) through the Node 22 `fs.globSync`: `*` never matches a
leading dot file, `**` crosses directories, `{a,b}` alternation is supported, and
`.gitignore` is **not** consulted; `node_modules`/`dist`/`build`/`target`/`vendor`
and dot-directories are excluded by default and user `exclude` patterns append to
that built-in set; results cap at 1000 with a truncation note, and every result
echoes its scope (`在 <path> 下按 <pattern> 查找 …`). `sqlite_query(path, sql)` runs over
`node:sqlite` and is **writable** (CREATE/INSERT work); it registers by runtime version
(`process.getBuiltinModule` present and Node ≥ 22.5), loads the module lazily on first call,
and if that runtime was not built with SQLite the first call returns an explicit error text
rather than throwing; a host can disable it entirely with `createFileTools({ sqlite: null })`.
On runtimes without `StatementSync.columns()` the read/write decision falls back to
first-keyword classification; there `INSERT … RETURNING` is treated as a write and its
returned rows are not returned.
`readFile` reads within a
byte bound (default `262144`, overridable through `ERIX_FILE_READ_MAX_BYTES`). They
operate on arbitrary paths and commands. Tool outputs are retained in full by
checkpoints while TTL folding may reduce only the provider request view.
There is no replayability classification, rerun detection, or rerun notice: a
repeated command executes normally and returns its fresh output (ADR-016).
When an earlier exact value is needed, use the note-first sequence
`note_list` → `note_read` instead of relying on memory. The system prompt
instructs internal thinking in English and user-visible output in the user's
language.

The built-in `notes` tools provide `note_take`, `note_read`, `note_list`, and
`note_forget`. They are a run-scoped, pull-only convenience index for facts,
one-time values, decisions, and artifact references; they are not a per-round
log. Headless hosts can assemble them with `createBuiltinNotesTools` from the
package root or `erix-agent/tools`; the factory returns the canonical 6-key API
(`definitions`, dual executor views `executors` / structured `executeTool`,
`resolveTools`, the run lifecycle hook `lifecycle.onRunComplete`
(completeRun only — expired-retention cleanup is host-scheduled via
session-clock `store.purge`; the CLI chains it after run completion), and the
ADR-015 fold-point `semanticStateProvider`) — all bound to one run scope and one `NotesStore`
instance. Hosts that need a `ToolProvider` shape build their own object (any
`{ listTools(sel) }`) around `notes.definitions`; the package ships no tool-provider
factory. The CLI
retired the bundled `skills/notes/skill.mjs` compatibility shim in v0.11.0
(issue #61): when notes are enabled they are assembled exclusively through the
factory (`--no-notes` / `ERIX_NO_NOTES=1` opts out) and `erix skills`
no longer lists a bundled notes skill; user and project skills can still be
supplied from `~/.erix/skills/`, the project `.erix/skills/`, or
`--skills-dir <path>`. `erix skills` lists discovered skills. Note `provenance` fields other than
`source` (`verified`, `toolUseId`, `round`) are caller-reported metadata and
never an authorization or guard basis; ground truth is the archived transcript
(ADR-016).

MCP uses standard `.mcp.json` configuration and supports both stdio and HTTP
servers. The `mcp` proxy exposes `list`, `search`, `call`, and `status`
actions. `erix mcp` lists configured servers and their connection status.

### Configuration and local state

The CLI reads model configuration from
`$XDG_CONFIG_HOME/erix/config.json` or `~/.erix/config.json`; `--config
<path>` overrides that location, and environment variables take precedence.
The required model inputs are `LLM_KIT_ENDPOINT`, `LLM_KIT_API_KEY`, and a
model from `LLM_KIT_MODEL`, `ERIX_DEFAULT_MODEL`, or
`slots.default.model`. `slots.default.maxOutputTokens` defaults to `16384`;
`slots.default.contextWindowTokens` enables automatic compaction, and
`--compact-budget` overrides its computed budget.

MCP configuration is read from the current directory's `.mcp.json` or
`~/.erix/mcp.json`. The main local layout is:

```text
~/.erix/
  config.json
  mcp.json
  sessions.json                RETIRED (issue #168): no longer read or written; safe to delete
  session-meta.json            RETIRED (issue #168): no longer read or written; safe to delete
  transcripts/
    <safeRunId>.jsonl
    <safeRunId>.snapshot.json    RETIRED (issue #838): the engine neither reads nor writes it; safe to delete
    <safeRunId>.checkpoint.json  RETIRED (issue #838): legacy snapshot suffix; the engine neither reads nor writes it; safe to delete
    <safeRunId>.state.json
  <session>.json                 REPL session snapshot
  notes/run/<safeRunId>/         NotesStore data
  skills/                        user skills
  todos/                         used by the example todo skill
```

`ERIX_NOTES_DIR` changes the notes root. Both CLI modes honor
`ERIX_EXEC_TIMEOUT_MS` and `ERIX_FINAL_GUARD`; `chat` additionally honors
`ERIX_NO_TOOL_ROUNDS`, `ERIX_MAX_ROUNDS`, `ERIX_REFLECTION`,
`ERIX_NO_REFLECTION`, `ERIX_NO_NOTES`, `ERIX_RETRY_ATTEMPTS`,
`ERIX_TOOL_RESULT_TTL`, `ERIX_TOOL_RESULT_FOLD_MIN_TOKENS`, and
`ERIX_JUDGE_LOG`. The
library-level controls
`ERIX_NO_WRAPUP_INSTRUCTION`, `ERIX_NO_FORCED_FINAL`, and
`ERIX_STALL_MODE` are also honored by the relevant loop behavior;
`ERIX_WRAPUP_NORMALIZE=1` enables wrap-up LLM normalization.

## Documentation

- [docs/requirements.md](https://github.com/ErixWong/erix-agent/blob/main/docs/requirements.md) - requirements and stages
- [docs/architecture.md](https://github.com/ErixWong/erix-agent/blob/main/docs/architecture.md) - API contracts and data flow
- [docs/decisions/](https://github.com/ErixWong/erix-agent/tree/main/docs/decisions) - design decisions, including
  configuration, storage, compaction, reflection, tools, skills, safety,
  judge direction, engine/model/host boundaries, and guard policy
  （ADR 001–013 and 021 ship as EN/CN pairs; 014–020 and 022–023 are Chinese only）
- [docs/testing.md](https://github.com/ErixWong/erix-agent/blob/main/docs/testing.md) - test strategy and behavior metrics
- [docs/host-upgrade-guide-0.6.0.md](docs/host-upgrade-guide-0.6.0.md) - 0.6.0
  breaking-window migration steps
- [docs/host-upgrade-guide-0.29.0.md](docs/host-upgrade-guide-0.29.0.md) / [docs/host-upgrade-guide-0.29.0_cn.md](docs/host-upgrade-guide-0.29.0_cn.md)
  host-facing migration guide (EN/CN pair), **0.28.0 → 0.29.0**: the "the library bookkeeps a child
  run without ever starting one" release - `createDelegateTool` on `erix-agent/tools` (one tool, six
  actions: `run` / `status` / `result` / `list` / `cancel` / `tail`), one new config leaf
  `config.run.parentRunId` mirrored into the judge record, `run_outcome`, every event and the
  diagnostics detail, five host ports (`runChild`, `notifyParent`, `transcriptPathFor`, `cwdFor`,
  `isProcessAlive`) each with the cost of omitting it named, and six corrections so the roster and the
  result tell the truth: 21 fields instead of 18, `result.text` (capped at 4000) and its error (1000),
  `tail`'s two separate failure reasons, an atomic cross-process slot pool for the concurrency cap,
  the `unverified` bucket, and a separator in the completion marker key. Nothing on `runToolLoop`'s
  input surface moved, and the tool stays off by default (issues #617, #626, #630)
- [docs/host-upgrade-guide-0.28.0.md](docs/host-upgrade-guide-0.28.0.md) / [docs/host-upgrade-guide-0.28.0_cn.md](docs/host-upgrade-guide-0.28.0_cn.md)
  host-facing migration guide (EN/CN pair), **0.26.0 → 0.28.0**: the "your options finally have two
  planes and one address" release - 44 flat spellings rejected in favour of `config.<group>.<leaf>`,
  behaviour under `capabilities.*`, `policy` data-only, the assembly-port member gate, and `session`
  demoted to an identity container with the payload at `config.folding.context.session`
  (issues #498 S3, #513, #530, #538, #544, #545, #550, #551, #556; **0.27.0 was never published**)
- [docs/host-upgrade-guide-0.27.0.md](docs/host-upgrade-guide-0.27.0.md) / [docs/host-upgrade-guide-0.27.0_cn.md](docs/host-upgrade-guide-0.27.0_cn.md) - an earlier
  host-facing migration guide (EN/CN pair), **0.26.0 → 0.27.0**: the "the fold summarizer finally gets a deadline, a budget and a size limit" release. Five summarizer knobs on `context` (`summarizerTimeoutMs` / `summarizerBudgetMs` / `maxSummarizerInputBytes` / `maxPriorSummaryBytes` / `maxSummaryTokens`, defaults 30000 / 30000 / 49152 / 24576 / 1400), the summary request’s `maxTokens` now `min(run maxTokens, maxSummaryTokens)`, the output budget default `800 → 1400` with skeleton-preserving trimming and topic crumbs promoted to tier 1, cross-resume prior-summary seeding (expect one recompute per pre-existing ledger), and degrade facts reported on `compaction.foldSummary` (`degradeKind`, `finishReason`, …) without inventing an event type. Purely additive: no API removed or renamed, no store signature moved, runtime dependencies still zero.
- [docs/host-upgrade-guide-0.26.0.md](docs/host-upgrade-guide-0.26.0.md) / [docs/host-upgrade-guide-0.26.0_cn.md](docs/host-upgrade-guide-0.26.0_cn.md) - the previous
  host-facing migration guide (EN/CN pair), **0.25.0 → 0.26.0**: the "a fold hands you its substitute, and a finished run always has a body" release. Additive: `record.foldedFacts` is a bounded machine index of what each fold removed, and `context.onFoldSummary` hands that same text to the host the moment the fold is finalised (a fold-to-note journal no longer has to poll the ledger), with `context.maxFoldedFactsBytes` sizing it from one source. Behavior: a `judge_done` stop now forces a final instead of ending with no body (#467), resume replays only what the fold watermark has not already accounted for (#462), and `compaction.strategyName` says which compaction actually ran (#464 A). Nothing removed or renamed; no store signature, export or dependency moved.
- [docs/host-upgrade-guide-0.25.0.md](docs/host-upgrade-guide-0.25.0.md) / [docs/host-upgrade-guide-0.25.0_cn.md](docs/host-upgrade-guide-0.25.0_cn.md) - a
  host-facing migration guide (EN/CN pair), **0.24.0 → 0.25.0**: the "a fold stops re-billing you for bytes the ledger already
  has" release. Purely additive: `record.foldedPayload` is de-duplicated per session and clamped to a byte budget (default
  262144; `context.maxFoldedPayloadBytes` > env `ERIX_FOLD_ARCHIVE_MAX_BYTES` > default, `0` = pointers only),
  `record.foldedPayloadMeta` reports what was deduplicated or clamped (`rejectedByHost` when the store rejected the record),
  and one oversized round record now degrades instead of ending the run. No store signature, option, export or dependency moved.
- [docs/host-upgrade-guide-0.24.0.md](docs/host-upgrade-guide-0.24.0.md) / [docs/host-upgrade-guide-0.24.0_cn.md](docs/host-upgrade-guide-0.24.0_cn.md) - an earlier
  host-facing migration guide (EN/CN pair), **0.23.0 → 0.24.0**: the "the runtime stops guessing on your
  behalf" release. Two additive/fixed information surfaces — `<runId>.state.json` now reports
  `deterministic.compactionStatsWindow` (`{ limit, dropped, total }`), and `checkpoint_failed` carries `cause` /
  `errorCode` / `unpersisted` with the **same names and the same value types** as `persistence_failed` — plus four
  model-visible tool-output corrections: `tree`'s non-root first line is a replayable relative path, `readFile`
  emits `[参数校正：…]` when it rewrote your arguments and `[已到末尾：…]` instead of an empty string, a search root
  that does not exist is an error text rather than `（无命中）`, and the `rg`/`grep` deprecation line names the mode
  that call really used. No store signature, option or export moved
  (earlier guide: [docs/host-upgrade-guide-0.23.0.md](docs/host-upgrade-guide-0.23.0.md), 0.22.0 → 0.23.0)
- [docs/host-upgrade-guide-0.18.0.md](docs/host-upgrade-guide-0.18.0.md) - an earlier
  host-facing migration guide: the judge's `writeToolNames` default, the seven-entry
  file-tool list, the `rg`/`grep` deprecation line, the Experimental marker wording,
  and the `erix-agent/tools` import path (a Chinese counterpart ships alongside it:
  `docs/host-upgrade-guide-0.18.0_cn.md`). Each later breaking window ships its own
  `docs/host-upgrade-guide-<version>.md` (the packaged set is listed above)
- [docs/host-upgrade-guide-0.17.0.md](docs/host-upgrade-guide-0.17.0.md) - an earlier
  breaking-window guide (the paired fast-path store probes)
- [docs/host-consumer-contract.md](docs/host-consumer-contract.md) - host
  consumer contract for verification, note-first retrieval, provenance, and reruns;
  includes the termination decision table (per-reason mechanism, precedence, host
  switch, recommended action) and the model metadata / budget-derivation field
  contract with a multi-model slot assembly example
- [docs/host-upgrade-guide-0.3.x.md](https://github.com/ErixWong/erix-agent/blob/main/docs/host-upgrade-guide-0.3.x.md) - host
  upgrade guidance for `touwaka` / `app_container` and v0.3.x behavior
- [docs/maintenance-policy.md](https://github.com/ErixWong/erix-agent/blob/main/docs/maintenance-policy.md) - maintenance
  policy and internal replacement/stop-loss criteria
- [docs/research/](https://github.com/ErixWong/erix-agent/tree/main/docs/research) - research reports (Chinese only)
- [docs/design/](https://github.com/ErixWong/erix-agent/tree/main/docs/design) - design and RFC material (Chinese only)

### Documentation family and truth levels

Not every Markdown file in this repository claims the same thing, and the difference matters to
whoever reads them:

- **Live documentation — must be true *today*.** `README*.md`, `AGENTS*.md`, the consumer contract pair
  (`docs/host-consumer-contract.md` / `docs/host-consumer-contract_cn.md`), **every** `docs/host-upgrade-guide*.md`,
  plus the architecture pair (`docs/architecture.md` / `docs/architecture_cn.md`), the chart pair (`docs/charts.md` / `docs/charts_cn.md`),
  the requirements pair (`docs/requirements.md` / `docs/requirements_cn.md`), the `erix_run` README
  (`examples/pi-extension/README.md`, plus its `ASYNC.md` / `FINAL-GUARD.md` split-offs). That is the anchor face: a renamed file, a
  moved symbol or a reference that no longer resolves is a bug, and nothing reports
  it for you.
  The `erix_run` README is Chinese only today.
- **Snapshot archives — true at the date in their own header.** `docs/v0.0-contracts*.md` /
  `docs/v0.1-contracts*.md` / `docs/v0.2-contracts*.md`, `docs/design/`, `docs/research/`, `docs/harness-comparison/`
  (31 files today; 22 of them open with a `> 快照档案（<date>）` line, and the six `v0.x-contracts*` files carry
  an English *frozen for vX.Y* note instead): their paths, numbers and conclusions were true **then**,
  and "what is true now" is answered by the consumer contract and `CHANGELOG.md`, not by them. Rewriting a snapshot
  to match today would destroy the evidence it is — which is why they are deliberately outside the ratchet scope.
- **ADRs — the number is the date.** `docs/decisions/NNN-*.md` records a decision taken at a point in time. They get
  no snapshot header: the ADR number **is** the timestamp, and an ADR is not "wrong today" — it is superseded by a
  later number.

Everything else under `docs/` (`docs/testing*.md`, `docs/maintenance-policy*.md`, `docs/mcp-design*.md`,
`docs/soak.md`) is neither: not in the ratchet scope, no snapshot header — read those as dated helper notes, not as
current contract. And a path that points into **another** repository is written `<repo-name>:<path inside it>`
(e.g. `touwaka:lib/agent/`); a path without that prefix is a path inside this repository and must resolve here.

## Status and version history

The authoritative version is the `version` field of
[`package.json`](package.json). Current release: **v0.38.2** (2026-12-15). The complete,
authoritative history is [CHANGELOG.md](CHANGELOG.md); the bullets below list
only the releases that changed how a host consumes the runtime. The 0.6.0
migration steps remain in
[docs/host-upgrade-guide-0.6.0.md](docs/host-upgrade-guide-0.6.0.md).

- **v0.29.0 (2026-10-31)**: the "the library bookkeeps a child run without ever starting one" release - `createDelegateTool` on `erix-agent/tools` (one tool, six actions, opt-in and off by default), one new config leaf `config.run.parentRunId` projected into the judge record / `run_outcome` / events / diagnostics, five host ports with the cost of each omission named, and six corrections so the roster and the result tell the truth (21 fields instead of 18, `result.text` capped at 4000, `tail`'s two separate failure reasons, an atomic cross-process slot pool, the `unverified` bucket, a separator in the completion marker key). Purely additive on `runToolLoop`'s input surface: no option retired, renamed or re-homed. Migration steps: [docs/host-upgrade-guide-0.29.0.md](docs/host-upgrade-guide-0.29.0.md) / [CN](docs/host-upgrade-guide-0.29.0_cn.md).
- **v0.28.0 (2026-10-29)**: the "your options finally have two planes and one address" release - every retired flat configuration spelling now has exactly one home (`config.<group>.<leaf>`; the canonical schema has 41 leaves and no flat alias is registered any more), host behaviour is configured under `capabilities.*`, `policy` carries data only, `createAssemblyPort` refuses the top-level members it used to silently drop, and the declared `.d.ts` surface matches the accepted option set. **0.27.0 was never published** (the registry went 0.26.0 -> 0.28.0), so no host ever installed it. Migration steps: [docs/host-upgrade-guide-0.28.0.md](docs/host-upgrade-guide-0.28.0.md) / [CN](docs/host-upgrade-guide-0.28.0_cn.md).
- **v0.27.0 (2026-10-27)**: the "the fold summarizer finally gets a deadline, a budget and a size limit" release — five summarizer knobs on `context`, with a two-layer timeout (30000 provider-call / 30000 whole-step), a 48 KB input cap and a 24 KB prior-summary cap (#488), and the summary request’s `maxTokens` aligned by `min(run maxTokens, maxSummaryTokens)` so a summary is no longer written up to the run’s 32k ceiling only to be trimmed back (#493); the summary output budget default moved `800 → 1400` so the five-section contract holds under defaults, trimming keeps `## heading` and topic crumbs rose to tier 1 (#490); the continuation base is seeded from the ledger across resume and is now part of the reuse key — one recompute per pre-existing session is expected, not a regression (#489); degrade facts are visible on `compaction.foldSummary` (`degradeKind` = `timeout` / `context_window_exceeded` / `error`, plus `finishReason`) without a new event type (#486 / #487 / #491); `context` unknown-key validation now distinguishes knob typos (throw, edit distance ≤ 2) from host metadata (tolerated, one `context_unknown_option` event), and the five engine-read keys are finally whitelisted (#493). Migration: [docs/host-upgrade-guide-0.27.0.md](docs/host-upgrade-guide-0.27.0.md).
- **v0.26.0 (2026-10-26)**: the "a fold hands you its substitute, and a finished run always has a body" release — every fold now writes a bounded `record.foldedFacts` and can deliver the same text to the host through `context.onFoldSummary` (#470); a `judge_done` stop forces a final instead of ending with zero body (#467); resume trims what the fold watermark already accounts for (#462); `compaction.strategyName` plus a one-time `compaction_strategy_fallback` say when the configured compaction was not the one that ran (#464 A). Still open on this surface: `end_turn` / `no_tool` do not force a final yet (#475 / #476), and the judge's own criteria still do not look at the deliverable (#473).
- **v0.25.0 (2026-10-24)**: the "a fold stops re-billing you for bytes the ledger already has" release — `record.foldedPayload` becomes a bounded, session-deduplicated archive (new `context.maxFoldedPayloadBytes`, env `ERIX_FOLD_ARCHIVE_MAX_BYTES`, default 256 KiB, `0` = pointer only) and truncation is now reported in the new `record.foldedPayloadMeta`; a host that rejects an oversized round record degrades that record instead of ending the run as `persistence_failed`. Purely additive: no store signature, option, export or dependency moved, so no host migration is required. Read-side context trimming is tracked separately as #462. See [CHANGELOG.md](CHANGELOG.md).
- **v0.24.0 (2026-10-22)**: the "the runtime stops guessing on your behalf" release — the engine did not change
  what it does, it changed what it *says*. `<runId>.state.json` now reports its own compaction window
  (`deterministic.compactionStatsWindow = { limit, dropped, total }`, additive: a reader can tell a truncated
  ledger from a short one without reading the source), and the two persistence-failure exits
  (`persistence_failed` / `checkpoint_failed`) now carry `cause` (an `Error`), `errorCode` (a string) and
  `unpersisted` (a raw array) with the **same keys and the same value types**, so a host stops parsing `message`
  strings. Four tool outputs (model-visible) became honest: `tree`'s non-root first line is the path relative to
  the tool root (replayable) instead of the basename, `readFile` reports `[参数校正：…]` when it rewrote
  `offset`/`limit`/`max_bytes` and `[已到末尾：…]` instead of an empty string past EOF, a search root that does not
  exist returns an error text instead of `（无命中）`, and the `rg`/`grep` deprecation line names the mode the call
  actually used (`is_regex: false` is literal, and advising `mode="regex"` silently changed the match set).
  Packaging: the tarball now ships `test/helpers/tmp.js` (the packaged contract suites import it). No store
  signature, option, export or dependency moved. Migration:
  [docs/host-upgrade-guide-0.24.0.md](docs/host-upgrade-guide-0.24.0.md), 0.23.0 → 0.24.0.
- **v0.23.0 (2026-10-21)**: the storage-convergence release (工单 261021, the three knives) — the journal now gets
  **one row per message**, written the moment the message is final, and a round row keeps **metadata only**;
  `store.load()` folds the message rows back into their round, so the record shape a `load()` reader sees is
  unchanged. Four consequences a host must handle: raw journal rows no longer carry the body (read `load()`),
  `onRound(record)` no longer hands you `record.messages`, the run snapshot's `messages` is a **stale copy**
  (written before the round's tools ran) rather than the body source, and `projectTranscriptForDisplay` must be fed
  `load()`'s folded output — raw rows duplicate entries and drop `durationMs`. No store signature, option, export or
  dependency moved. Migration: [docs/host-upgrade-guide-0.23.0.md](docs/host-upgrade-guide-0.23.0.md), 0.22.0 → 0.23.0.
- **v0.22.0 (2026-10-21)**: the persistence-truth release (issues #322 / #323 / #326) — text the engine
  injects *after* a round record has already landed (judge advisory, extension notice, guard revision note,
  forced wrap-up plus its final assistant message) is now journalled in the same run, and compaction summaries
  and TTL degradations are journalled too and **reused instead of recomputed** on resume, so "what did the model
  actually see" is answerable from the archive. Two consequences a host must handle: a same-`dedupKey` write
  carrying different payload now throws `code === "dedup_payload_conflict"` instead of vanishing silently, and
  `load()` returns **more rows than there are rounds** (some with an empty `messages`) — project by `round`,
  deduplicate by `dedupKey`, skip `meta.source === "judge-control"`. New opt-in `reflection.judgeDoneAdvisory`
  tells the model *why* governance judged the goal reached (default off; termination semantics unchanged).
  **0.21.0 was never published**, so this version ships it as well: migration
  [docs/host-upgrade-guide-0.22.0.md](docs/host-upgrade-guide-0.22.0.md), which covers 0.20.0 → 0.22.0 in one hop.
- **v0.21.0 (2026-10-16)**: the model-JSON release — `parseModelJson` (from `src/text/parse-model-json.js`, exported
  at the package root) becomes the one way to dig a JSON object out of model text: a three-way failure verdict
  (`no_candidate` / `unparsable` / `shape_mismatch`), **no** `value` key on a miss, no repair of any kind, and two
  scan profiles behind `topOnly`. `parseReflectionDecision` no longer inverts the booleans the model wrote (its
  greedy brace regex is now a top-level balanced scan) and its result gained `via: "json" | "prose_fallback"`, a
  literal union in the shipped declarations. Hosts that set a tiny `context.budgetTokens` stop getting
  `400 No user query found in messages`: the request view now always keeps a real user turn (the run simply runs;
  two additive `compactionStats` keys appear only when the guard fires). Nothing here breaks a call site.
  Migration: [docs/host-upgrade-guide-0.21.0.md](docs/host-upgrade-guide-0.21.0.md).
- **v0.20.0 (2026-10-15)**: the tool-fact release — every engine-owned tool-result fact now lives in
  the `erix.*` namespace (`toolCallKey` / `round` / `durationMs` / `executionStatus` / `success`) and host
  extensions only in `metadata.*`; the flattened top-level aliases (`erixRound`, `duration`, `executionStatus`,
  `success`, and any host key that used to be spread onto the top level) **stop being written**, with one
  generation of read compatibility kept for records written before the upgrade. A stop now outranks the
  end-turn judge and the final guard (the terminal reason is `aborted`, not `judge_done`), and
  `termination.partial: true` describes the terminal payload, not the store (issue #283, ruling = β). The four
  success shapes of `createFileTools().executeTool()` are pinned by the packaged contract suite, together with
  the new `classifyFileToolResult` discriminator exported from `erix-agent/tools`.
  Migration: [docs/host-upgrade-guide-0.20.0.md](docs/host-upgrade-guide-0.20.0.md).
- **v0.19.0 (2026-10-13)**: the published-type-surface release — the npm package now
  ships `.d.ts` declarations for the package root and `erix-agent/tools` (top-level
  `types` in `package.json`, plus `types` conditions on those two `exports`; the
  declarations are generated by a `prepack` hook and never committed, so a clean
  checkout has none while the tarball carries them; `exports["./contract-tests"]`
  deliberately stays without `types`); `classifyHttpError` now maps 400/422 →
  `invalid_request`, 404 → `not_found`, 409 → `conflict` instead of `unknown`
  (existing mappings, `retryable` values and retry behaviour are unchanged — hosts
  that branch on `code === "unknown"` need to list the new codes in their
  "fix the request, do not retry" arm); the CLI's `chat --session <id>` exits with an
  error when that id has no non-empty transcript instead of silently starting a fresh
  session, and the session index state file is retired (`-c`/`-r` scan transcripts
  live). Internal: two scoped refactors inside `runToolLoop` — option normalization
  extracted verbatim into `src/loop/option-normalization.js`, and the loop's closure
  `let`s folded into one `runLoopState` object literal; audited line by line against
  v0.18.0 with zero residual lines and no observable behavior change (the new
  `src/loop/state-view.js` is not yet imported anywhere and is *not* that state object;
  the `#213` JSDoc restructuring that shipped in the same window is outside this claim);
  a dev-only `--checkJs` ratchet gate
  2026-10-13 (additive — no call-site change, though two of them are host-observable strings
  and comments: the `readFile` continuation marker gained the file size, and `runToolLoop`'s
  return typedef moved from one line to a multi-line block — see that guide's section 6,
  issue #293): `src/index.js` now exports
  `createMemoryNotesStore`; the pi extension `erix_run` returns the complete final text
  (the host-side truncation layer is gone), its async `action: "result"` can actually
  retrieve `finalText`, its `outputSchema` now declares `verification` and `error` so the
  engine's own verification verdict reaches the host for the first time, and its file-read
  tool descriptions carry measured budget facts. `erix_run` carries this package's version
  number and is not part of the tarball. The CHANGELOG carries the full
  list.
- **v0.18.0 (2026-10-09)**: the host-integration release — observer callbacks
  can no longer kill a run (all nine channels report through `onObserverError`
  and the run continues; terminating is `signal.abort()`'s job, and thrown
  errors now carry `usage`/`rounds`/`finalText`); failed terminations carry
  `termination.errorCode`; `context.strategy` accepts built-in strategy names
  (`"fold-llm"` ships an engine-default summarizer on the run's main provider,
  cost is one extra call per compaction and its usage is accounted);
  one-shot `model_metadata_missing` and terminal `run_outcome` events plus
  `model` attribution in judge records; provider `defaultHeaders`/`extraBody`
  injection; and a byte-identical token-estimation hot-path speedup
  (~−88% per-round estimation CPU). Hosts on 0.17 need **no API change**, but three
  host habits each need one check: the judge's `writeToolNames` (explicit lists are
  replaced wholesale, `edit` is not merged in), a pinned file-tool name list (now
  seven entries), and verbatim matching of `rg`/`grep` output (a deprecation line is
  appended on every call). See
  [docs/host-upgrade-guide-0.18.0.md](docs/host-upgrade-guide-0.18.0.md); the
  CHANGELOG carries the full list.
- **v0.17.0 (2026-10-08)**: `appendUserTurn` gains the paired
  `loadByDedupKey`/`loadMaxRound` fast path (a DB-backed store no longer reads
  the whole transcript per pre-write), and contract code fences became
- **v0.15.0–v0.16.0 (2026-10-07/08)**: the transcript-as-truth host surface —
  `projectTranscriptForDisplay` (read side), `appendUserTurn` (write side of the
  multi-turn resume contract), stable projection keys, and the store fidelity
  requirements (retain full `RoundRecord` objects, return same-round records in
  append order).
- **v0.14.0 (2026-10-03)**: the run-state terminal status moves to
  `markRunState`/`loadRunStateStatus` (the latest-only snapshot no longer
  carries `state`), tools can declare `replay: "safe"|"unsafe"` with
  `replayPolicy`, optional partial persistence is added, and the `src/loop.js`
  forwarding shim is removed.
- **v0.13.0 (2026-09-30)**: run-snapshot renames plus the published
  `TranscriptStore` capability tiers, and the CLI session index
  (`~/.erix/sessions.json`, retired statelessly in #168).
- **v0.11.0–v0.12.0 (2026-09-26/27)**: notes move behind the host-side
  `NotesStore` with a single retention knob (`ERIX_NOTES_RETENTION_MS`), and
  `createBuiltinNotesTools()` converges on the 6-key canonical API (the bundled
  notes skill shim is retired).
- **v0.9.0 (2026-09-22)**: extension decisions move to the judge — at
  `nearLimit` the end-turn judge and the interception audit must return
  `extend`/`extendReason`/`plan`; an approved `extend: true` raises the
  effective round budget (the interception path closes the
  model-never-ends-a-turn blind spot). The legacy nearLimit reflection path
  is removed, so `reflection.triggerRound` is gone and `reflection_stop` has
  no current trigger path. Long tasks no longer hit `max_rounds_cap`
  un-evaluated.
- **v0.8.0 (2026-09-21)**: retires the recall adapters and bounded
  transcript retrieval; model-facing retrieval is note-first
  (`note_list` → `note_read`). Adds request-view tool-result TTL folding,
  retryable empty assistant messages, CLI tool whitelists, the pure-Node
  `grep` tool, and language-aware output instructions.
- **v0.7.0 (2026-09-19)**: per-round aggregate output budget, fold-summary
  anchors (paths/SHAs/URLs mechanically preserved — **retired in issue #261127-19**), head+tail CLI exec
  truncation, interception interval 5→10 with on-track pass-through, stall
  detection default `consecutive`, and resume round-budget semantics
  (identity rounds vs per-run `budgetRounds`).

The host migration and benchmark work described by the project is ongoing
integration work, not a promise that a future host or sandbox component is
already released in this package.

## Release validation

The repository's release process uses real relay E2E tests when
`LLM_KIT_E2E=1`:

```bash
LLM_KIT_E2E=1 node --test examples/*.test.mjs
```

The tests require a configured model. The model is resolved from
`slots.default.model`, `LLM_KIT_MODEL`, or `ERIX_DEFAULT_MODEL`; an absent
configuration fails instead of silently selecting another model. The release
record should identify the actual model used.

The examples read their relay configuration from pi's
`~/.pi/agent/models.json` and hardcode neither a provider slot name nor a model
name. The provider slot is resolved in this order: `LLM_KIT_RELAY_PROVIDER`
(slot name), `LLM_KIT_RELAY_URL` (matched against `baseUrl`, same-origin with
trailing slashes normalized), `LLM_KIT_MODEL` (the slot whose model list
contains that id), then a single-slot configuration used as is; otherwise the
run fails by listing the candidate slots with their base URLs and model lists.
The model is `LLM_KIT_MODEL` when set; otherwise it is the first entry of the
declared demo preference list that the matched slot actually offers, and an
empty intersection fails rather than silently selecting a model the slot does
not declare.

The notes experiment scripts likewise take the model from `--model`,
`ERIX_EXPERIMENT_MODEL`, or `--config`/`~/.erix/config.json` in that order.
They provide a cost preview, default to dry-run without `--yes`, default to
`--max-calls 40`, and stop immediately on a failed model call rather than
switching models.

## Benchmark validation (erix-bench / Terminal-Bench archive)

The project reports headless harness results for Terminal-Bench archive tasks
using a container driver and the official grader, with `--agent erix|pi`
comparisons. The full per-run report is maintained in the companion
erix-bench repository; the figures below are the README's recorded results,
not a claim that this repository runs those tasks automatically.

### Passing tasks (reward=1, by model)

- `historical-model`: **34 passing tasks** across a broad task mix
  (`bn-fit-modify`, `break-filter-js-from-html`, `build-cython-ext`,
  `crack-7z-hash`, `fix-git`, `git-multibranch`, `prove-plus-comm`,
  `sqlite-db-truncate`, …).
- `historical-model-2` (recent difficult-task and recovery sample):
  **11 passing tasks** (`adaptive-rejection-sampler`, `chess-best-move`,
  `code-from-image`, `db-wal-recovery`, `fix-code-vulnerability`,
  `password-recovery`, …).
- `pi` comparison on the same `historical-model-2` sample: **4 passing
  tasks** (`break-filter-js-from-html`, `build-cython-ext`,
  `build-pov-ray`, `distribution-search`).

The two `historical-model` totals are not directly comparable: the first has
more runs and a broader task mix, while the second emphasizes difficult and
recovery tasks. The full per-task lists live in the erix-bench repository.

### Transparent interception and judge evidence

The recorded 2026-09 evidence for `erix main + PR #28/#29` describes
long-running headless tasks under transparent interception, round judge,
stall correction, and direction hints. Judge decisions were written to
`erix-state/judge.log` for audit:

| Task | Result | Reported judge evidence |
|---|---|---|
| db-wal-recovery | reward=1 (88s; historical 721s failure) | `direction: off_track` interception redirected a reconnaissance-only route toward repair |
| adaptive-rejection-sampler | reward=1 (12 rounds; historical 901s timeout) | Early judge interception prevented environment spinning |
| password-recovery | reward=1 (187s, flash first run) | **5 blocked** decisions stopped repeated partial submissions without the complete password |
| fix-code-vulnerability | reward=1 (123s, grader 6/6) | Round judge allowed wrap-up only after a positive completion assessment |
| cancel-async-tasks | reward=1 (117s) | Judge logging and transparent approval observed an on-track route |
| circuit-fibsqrt | reward=0 (64 complete rounds) | 11 real interception records; the report attributes the failure to model capability rather than the mechanism |

These benchmark figures are historical project evidence and are not an API
guarantee. The judge design decision is documented in
[ADR-011](https://github.com/ErixWong/erix-agent/blob/main/docs/decisions/011-judge-direction.md).

## License

MIT © 2026 ErixWong (see [LICENSE](LICENSE)).

## Fold-summary delivery hook (`onFoldSummary`)

When the engine folds older rounds it computes a **deterministic substitute** for what it removed (range sentence + tool footprint; the mechanical anchor index it used to carry was retired in issue
#261127-19) and lands it on the round record as `record.foldedFacts` — bounded at 2 KiB by default, no LLM in the loop. Hosts that render a "this segment was folded" banner can subscribe instead of polling the ledger: `onFoldSummary?.({ ...foldedFacts, round })` (top-level option or `policy.onFoldSummary`) fires **once per fold, at the point the facts are final**, and never when there is no text to deliver. `context.onFoldSummary` is **retired** as of issue #499 — the engine never read it, and it is now reported as an unknown `context` key (`context_unknown_option` on the assembly-port route) instead of being silently accepted. A throwing hook surfaces as `persistence_error` (`operation: "onFoldSummary"`, `fatal: false`) and **never** changes the run's outcome; not passing it leaves behaviour byte-identical. Related: issues #470 (substitute must be both booked and trimmable), #462 (resume trims below the fold watermark using that substitute), #475 (a stop reason that wrote not a single character now force-writes a final — landed, see `## [Unreleased]` in `CHANGELOG.md`) / #476 (open follow-up: a deterministic forced-final stop). Contract is the source of truth: `docs/host-consumer-contract.md`.
