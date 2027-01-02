# Architecture Charts
> Chinese version: [charts_cn.md](charts_cn.md).

> Three charts: ① simplified data flow (PPT-level) ② module architecture ③ end-to-end sequence (one task lifecycle).
> Terminology: **Host** = the application calling `runToolLoop` (app_container / touwaka / CLI);
> **run** = one `runToolLoop` invocation; **canonical message** = the engine-internal CanonicalMessage/Block format;
> **archive** = round records persisted by `TranscriptStore` (transcript-as-archive); **notes** = the run-scoped key-facts store behind the note tools (note-first retrieval, ADR-016 retirement supplement).
> Plus: **mechanism deep-dives** (context shaping / checkpoint-resume / judge governance / archive & notes) and an **architecture review Q&A** at the end.
>
> Sibling document (interface-contract level): [architecture.md](architecture.md); this one is "charts + why".

---

## Chart 1 · Simplified Data Flow (PPT-level)

```mermaid
flowchart LR
    HOST["Host application<br/>app_container / touwaka / CLI"]
    LOOP["runToolLoop<br/>single task lifecycle"]
    PROV["Provider<br/>OpenAI-compatible"]
    LLM[("LLM API")]
    TOOLS["executeTool<br/>host tool boundary"]
    STORE[("TranscriptStore<br/>transcript archive")]
    JUDGE["Reflection governance<br/>round judge + intercept judge<br/>+ governor (optional)"]
    GUARD["deliverables gate<br/>(declared criteria, engine facts)"]

    HOST -- "① inject provider / executeTool /<br/>store / modelConfig / deliverables criteria" --> LOOP
    LOOP -- "② canonical messages + tool schemas" --> PROV
    PROV -- "③ HTTPS streaming request" --> LLM
    LLM -- "④ SSE / JSON stream" --> PROV
    PROV -- "⑤ canonical response (Block + stopReason + usage)" --> LOOP
    LOOP -- "⑥ tool_use → structured execution object" --> TOOLS
    TOOLS -- "⑦ tool_result (is_error normalized)" --> LOOP
    LOOP -- "⑧ per-round appendRound (ledger) + saveRunState" --> STORE
    LOOP -- "⑨ round judge on end_turn / periodic tool audit" --> JUDGE
    JUDGE -- "⑩ verdict: allow / block / correct" --> LOOP
    LOOP -- "⑪ deliverables gate: criteria vs run facts" --> GUARD
    GUARD -- "⑫ verified / unverified / skipped" --> LOOP
    LOOP -- "⑬ result + event stream<br/>onRound/onDelta/onToolCall/onUsage/onJudge/onEvent" --> HOST
```

### Key points

- **All four injection points are explicit**: `provider` (model I/O), `executeTool` (tool boundary), `store` (persistence), `modelConfig` (model configuration). The deliverables gate is not an injection point: the host declares **criteria**, and the engine evaluates them against its own facts (issue #1338 deletes the `finalGuard` callback that used to be the fifth). The engine never discovers tools, never implements tools, never reads credentials — zero secrets in library source.
- **One-directional data flow**: tasks in, events out. `runToolLoop` owns exactly **one** task lifecycle (start/run/stop/resume/event stream); queues, arbitration, retry scheduling, and reapers belong to the host (ADR-012).
- **Model view ≠ archive source**: compaction only rewrites what is sent to the model. Folding changes "what the model sees", never "what the archive stores" — the folded rounds' originals stay in the ledger as their own `messages` rows (`load()` folds them back). The old `foldedPayload` copy on the round record was stopped in issue #1281; recovery reads the durable `messages`, not that copy.
- **Governance in the loop, policy outside it**: judge/governor is an optional in-engine layer (suggestions and corrections), but **which policy to enforce** (which project runs which agent, which operations need confirmation, network and write access) is the host's responsibility (ADR-009).
- **Cache accounting**: the OpenAI response's `cached_tokens` is normalized into `usage.cacheRead` (`src/messages/openai-normalization.js`); OpenAI caches prefixes automatically, so the library places no breakpoints (`config.input.cacheStablePrefix` was retired with the Anthropic adapter, issue #926). For `config.tuning.cacheCapable` endpoints the tool-result TTL defaults to 0 (explicit `config.folding.toolResultTtl` always wins), keeping the provider prefix cache effective.

---

## Chart 2 · Module Architecture

```mermaid
flowchart TB
    subgraph host["Host side (outside the library, explicit injection)"]
        MC["ModelConfigProvider<br/>static / env / json-file"]
        EX["executeTool + ToolSchema<br/>tool implementations live here"]
        POL["Policy: quota / permission / network / confirmation<br/>not enforced by the engine (ADR-009)"]
    end

    subgraph entry["Entry layer"]
        IDX["src/index.js<br/>public exports (no implicit surface beyond tools)"]
        ASM["assembly.js<br/>one-time AssemblyPort validation → fine-grained options"]
    end

    subgraph core["loop/ orchestration core"]
        ORC["orchestrator.js<br/>runToolLoop main loop: round loop + wrapup parsing"]
        PRV["provider-runner.js<br/>call / retry / snapshot rollback"]
        CPE["run-snapshot-executor.js<br/>execute tool blocks + judge intercept audit + per-round aggregate gate"]
        BUD["budget.js<br/>aggregate-budget.js<br/>budget and per-round output gate"]
        TERM["termination.js<br/>termination classification"]
        RESM["resume-manager.js<br/>resume + run-state validation"]
        ELG["error-ledger.js<br/>repeated-error accounting"]
        TBR["task-brief.js / reflection.js / messages.js<br/>task brief / governance prompts / message ops"]
    end

    subgraph msg["messages/ canonical message model"]
        CAN["canonical.js<br/>Block ↔ OpenAI messages"]
        ONM["openai-normalization.js<br/>usage/stopReason/stream accumulation"]
        RND["rounds.js<br/>validation + whole-round grouping"]
        TOK["tokens.js (root)<br/>dependency-free token estimation"]
    end

    subgraph cpt["compact/ context shaping"]
        CB["budget.js<br/>computeBudget"]
        SW["split-round.js<br/>newest-round split when the fold cannot fit (261201-07)"]
        FA["fold-archive.js<br/>bounded fold-archive diff (meta only since #1281)"]
        PSM["provider-summarizer.js<br/>engine-provided default summarizer"]
        FS["fold-statistical.js<br/>summary/navigation helpers (mechanical fold retired, #1289)"]
        FL["fold-llm.js<br/>LLM summary + enforce-size"]
        ES["enforce-size.js<br/>deterministic pruning fallback"]
        PIPE["pipeline.js<br/>five stable compactionStats keys (two run)<br/>+ per-layer stats (declaration)"]
    end

    subgraph refl["reflection/ governance"]
        GOV["governor.js<br/>deterministic continue/stop decisions (side-effect free)"]
        JUD2["judge.js<br/>timeline + round judge / intercept audit"]
        L0["l0.js<br/>objective fact extraction"]
        WU["wrapup.js<br/>end-of-turn JSON parsing / LLM normalization"]
    end

    subgraph store2["store/ archive"]
        TS["TranscriptStore port<br/>required: appendRound, load, appendEvent, loadEvents,<br/>appendMessage, loadMessages (#1261, #1270);<br/>optional: folds / recovery-rows / probes (ADR-002, issue #78)"]
        MEM["memory.js<br/>in-process Map (reference impl)"]
        FIL["file.js<br/>JSONL ledger + events/messages/folds/recovery sidecars (reference impl)"]
        NSTORE["store/notes.js<br/>NotesStore (run-scoped facts)"]
    end

    subgraph cfg["config / tools / run-state"]
        CFG["config/<br/>static · env · json-file · slot-provider · api-key<br/>(module-level; no factory exported from `.` since #929)"]
        TR["tools/<br/>registry (code-owned executors)<br/>recall.js (ledger recall layer); no providers.js (#1163)"]
        NTOOL["tools/notes.js<br/>createBuiltinNotesTools assembler"]
        RS["run-state.js<br/>bounded deterministic run state"]
    end

    subgraph cli["bin/ CLI (verifier / debugger, not the product)"]
        CLI1["cli.js chat<br/>one-shot task entry (bench entry point)"]
        REPL["repl.js<br/>interactive TUI"]
        MCPB["mcp.js / skills.js<br/>MCP proxy tools / skill discovery"]
        FGB["deliverable checks + verification metrics<br/>mechanical gate implementation"]
        ASMROOT["assembly-root.js<br/>composition root: file store +<br/>notesStore + archiveDir"]
    end

    MC --> ASM
    EX --> ASM
    ASM --> ORC
    ORC --> PRV
    ORC --> CPE
    ORC --> BUD
    ORC --> TERM
    ORC --> RESM
    ORC --> ELG
    PRV --> CAN
    CAN --> RND
    ORC --> CB
    CB --> SW
    CB --> FS
    CB --> FL
    CB --> ES
    ORC --> PIPE
    ORC --> GOV
    ORC --> JUD2
    JUD2 --> L0
    RESM --> L0
    ORC --> WU
    ORC -. "consumes store port only (options.store)" .-> TS
    MEM -. "reference impl" .-> TS
    FIL -. "reference impl" .-> TS
    NTOOL -- "executeTool → NotesStore<br/>(same store instance)" --> NSTORE
    ASMROOT -- "createFileTranscriptStore" --> FIL
    ASMROOT -- "createFileNotesStore" --> NSTORE
    TR --> ORC
    RS --> RESM
    IDX --> ORC
    CLI1 --> ASMROOT
    REPL --> ASMROOT
    CLI1 -- "fine-grained options → runToolLoop" --> ORC
    REPL -- "fine-grained options → runToolLoop" --> ORC
    CLI1 -. "createBuiltinNotesTools" .-> NTOOL
    REPL -. "createBuiltinNotesTools" .-> NTOOL
    MCPB -- "MCP proxy / skill tools" --> CLI1
    MCPB --> REPL
    FGB --> CLI1
    FGB --> REPL
    POL -. host responsibility .-> EX
```

### Key points

- **Pure ESM, zero npm dependencies**: only `node:` built-ins + relative paths. The orchestration core concentrates in a single `orchestrator.js` (its line count is not pinned here — run `wc -l` on it); surrounding modules are small single-responsibility files with one-directional dependencies (compact/reflection/store/tools never depend back on loop).
- **The orchestration core (`src/loop/`) is the heart**: main loop, provider calls, checkpoint execution, budget, termination, resume, and error accounting are all assembled here; `src/reflection/` and `src/compact/` are loop-driven "decision/transformation" modules only invoked by the loop — governor/judge-prompt building are pure, while fold-llm/wrapup may call an injected summarizer/evaluator (external calls, never hardcoded).
- **The message layer is the single adaptation point**: internally there is exactly one CanonicalMessage/Block format; the OpenAI-compatible conversion + stream assembly live in `src/messages/` + `src/providers/`. Other protocols are the host's own provider object, converted outside the package. Adding a protocol means adding one pair of adapters.
- **The CLI is not the product**: `bin/` is a verifier/debugger (chat one-shot + repl interactive + MCP/skill/deliverable-check implementations). The real evaluation surface is the external erix-bench headless harness; CLI archive/output-capture behavior is outside the library contract.
- **`erix-agent/tools` is an optional subpath**: tool registry, file tools, notes tools, skills loader, and delegation tools (`createDelegateTool` + roster/capacity/notify bookkeeping). The former tool providers (static/json-file/composite) are RETIRED with the 0.31 bundle and are no longer a published surface (not exported from `src/tools/index.js`). The host may opt in; nothing is implicitly installed into runToolLoop. What issue #36 retired is the **model-facing history retrieval pair** (`recall` / `bounded-recall`); the ledger recall layer added later (`src/tools/recall.js` → `recall_read` / `recall_ask`, issue #896) is a different thing and is live.

---

## Chart 3 · End-to-End Sequence (what happens after one runToolLoop call)

```mermaid
sequenceDiagram
    autonumber
    actor H as Host
    participant L as runToolLoop<br/>(orchestrator)
    participant P as Provider<br/>(OpenAI-compatible)
    participant M as LLM API
    participant T as executeTool<br/>(host implementation)
    participant S as TranscriptStore
    participant J as Judge<br/>(optional governance)

    rect rgb(240, 244, 255)
    Note over H,L: Phase 0 — assembly validation (once; failure throws TypeError)
    H->>L: runToolLoop({provider, executeTool, store, modelConfig, ...})
    L->>L: option whitelist validation (with typo hints) + AssemblyPort method assertions
    Note over L: config.run.outputHygiene capability checks<br/>(explicit true without capability = throw, no silent promises)
    end

    rect rgb(240, 255, 240)
    Note over L,S: Phase 1 — restore (only when config.run.resume=true)
    L->>S: load(runId) + loadEvents + loadMessages + listRecoveryRows
    S-->>L: messages / pending tool_use / the run state recomputed from them
    Note over L: replay pending tool calls in original order<br/>(side-effect idempotency is the host's duty)
    end

    rect rgb(255, 250, 235)
    Note over L,M: Phase 2 — round loop (every round)
    L->>L: compactBeforeRound (shaping pipeline, see mechanism 1)
    L->>P: chat / chatStream (canonical messages + tool schemas + sampling params)
    P->>M: HTTPS + SSE
    M-->>P: streamed chunks (delta / reasoning / tool_call)
    P-->>L: ChatResponse (Block[] + stopReason + usage)
    alt stopReason = tool_use
        L->>J: audit the next call transparently, every judgeIntervalRound (default 10) real tool executions
        J-->>L: done:false blocks and returns audit result / off_track adds direction hint / allow
        L->>S: (no pre-execution write — persistence is post-executeTool only)
        L->>T: executeTool({id, name, input, context, signal})
        T-->>L: tool_result (large outputs archived as stubs; model sees summary)
        L->>S: appendRecoveryRow (tool-executed) + appendRound (idempotent dedup)
    else stopReason = end_turn
        L->>L: wrapup JSON parsing (done:true → finish; false → inject continuation)
        L->>J: round judge evaluates end_turn (separate or shared provider)
        J-->>L: done:true + confidence≥0.7 → judge_done<br/>otherwise inject corrective message and continue
    end
    L->>L: governor deterministic verdict (stall / no-tool streak / deadline / budget extension)
    Note over L,J: nearLimit (rounds ≥ 80% effectiveMaxRounds) + judge extend/plan<br/>→ decideWithEvaluation → effectiveMaxRounds += extensionStep,<br/>plan injected as continuation (round & intercept paths; off_track → extend+redirect)
    end

    rect rgb(255, 240, 240)
    Note over H,L: Phase 3 — termination and final verification
    L->>L: deliverables gate: declared criteria vs run facts<br/>(fileWrites / execWriteCount / cwd)
    L-->>H: verified / unverified (deliverables_failed) / skipped (no_checks)
    Note over L: per-criterion timeout deliverablesTimeoutMs;<br/>one gap round on judge_done / budget stops
    end

    rect rgb(245, 240, 255)
    Note over H,S: Phase 4 — result and event stream
    L-->>H: result{finalText, termination, verification, usage, compactionStats}
    L-->>H: full-event stream onRound / onDelta / onToolCall / onUsage / onJudge / onEvent
    Note over S: archive complete: one row per message + metadata-only round rows + recovery rows<br/>+ the events sidecar (run-state facts the ledger cannot recompute)<br/>— the host can reconcile, replay, and audit
    end
```

### Key points

- **Phase 0 is a fail-fast contract**: unknown options (with near-name hints), missing *required* store methods (`appendRound`, `load`, `appendEvent`, `loadEvents`, `appendMessage`, `loadMessages`), and illegal policy keys all throw before the provider is called — host integration errors can never detonate mid-run. Missing *optional* capabilities (recovery-rows / folds) never throw: the engine emits one `persistence_capability_degraded` event per missing method (`{type, runId, method, detail}`) and the run proceeds normally (issue #78).
- **The tool path in Phase 2 carries judge audit**: the intercept judge only blocks "write paths" (read-only tools readFile/tree/glob/note_read/note_list are exempt); there is **no pre-tool checkpoint write** — after `executeTool` a `tool-executed` recovery row records the evidence, and a result not yet committed to the ledger marks `executed_uncommitted` while the result is kept.
- **`max_tokens` truncation continues within the same round**: when reasoning models over-think and truncate, up to 3 continuations are issued — that cap is an **engine-internal default** (`maxTokenContinuations = 3` in `src/loop/orchestrator.js`), not a host knob (issue #229 retired the `config.run.maxTokenContinuations` leaf) — compacting first if already over budget, so the budget is not burned in a truncation loop (issue #11).
- **Phase 3: only `verified` may be treated as verified**: `skipped` and `unverified` both demand host-specific handling (issue #1338 deletes the `error` state together with the guard it described).
- **Phase 4: `result.transcript` is only an in-memory snapshot**: the authoritative archive lives in the `TranscriptStore`; the two are deliberately separated so the host can swap in a DB backend (implement the six required methods plus whichever optional capabilities it wants; see ADR-002, issue #78).

---

## Mechanism 1 · Context Shaping Pipeline (five stats keys, two live layers)

> Mental model: **TTL owns the lifecycle of one result; whole-round strategies own
> budget-overflow emergency handling**. TTL does not mutate canonical messages or write
> the archive. Whole-round folding changes the next request's model view and keeps the
> folded originals in the archive as their own `messages` rows (issue #1281 stopped writing the
> `foldedPayload` copy onto the round record; the durable ledger still holds the text). The declaration lives in `src/compact/pipeline.js` as **five** stable stats keys — `ttl`, `slidingWindow`, `foldStatistical`, `foldLlm`, `enforceSize` — of which only `ttl` and `foldLlm` still run (issue #1289 / 261201-07 retired the other two as keys-with-nothing-behind-them, and `enforceSize` now only sizes fold-llm summaries); this section describes its runtime behavior.

```mermaid
flowchart TD
    subgraph reg["src/compact/pipeline.js — five stats keys (declaration)"]
        REG["① ttl → ② slidingWindow (retired) → ③ foldStatistical (retired) → ④ foldLlm → ⑤ enforceSize<br/>no post-strategy fallback since issue 261201-07 · per-layer compactionStats"]
    end
    REG -. "orchestrator schedules by registry order" .-> A
    A["compactBeforeRound:<br/>strategy or budget trigger?"] --> B{"whole-round fold needed?"}
    B -- no --> CC{"config.tuning.cacheCapable &&<br/>no explicit config.folding.toolResultTtl?"}
    B -- yes --> C["④ foldLlm — the only whole-round strategy<br/>(strategy object only, #261127-12)"]
    C --> F{"local estimate or API projection still over budget?"}
    F -- no --> CC
    F -- yes --> G["split the newest round<br/>splitRoundForBudget (budget phase, not a layer)"]
    G --> H{"still over budget?"}
    H -- no --> CC
    H -- yes --> I["send as-is → provider reports context_window_exceeded<br/>(safe truncation deleted by 261201-07)"]
    I --> CC
    CC -- yes --> T0["① TTL default = 0 for this request<br/>(whole-round folding unaffected)"]
    CC -- no --> J["① TTL: one tool_result<br/>request-only view"]
    T0 --> Z["send request copy"]
    J --> Z
    Z --> ADAPT["usage accounting<br/>OpenAI cached_tokens → usage.cacheRead"]
```

### Registry keys (order, trigger, granularity, and product)

The registry order is the stable mental model (TTL is the outer request mechanism
around the provider call), but it is **not** a chain of six folds. Since issue
261201-07 there is no post-strategy fallback at all: `slidingWindow` and
`foldStatistical` never fire (their ids exist only so `compactionStats.layers`
keeps its shape), `enforceSize` fires only inside `foldLlm`, and the only step that
can still follow a fold is the newest-round split, which belongs to the budget phase
rather than to a layer of its own.

- **`config.tuning.cacheCapable` only changes the TTL default** (`resolvedToolResultTtl` (`src/loop/orchestrator.js`)): with `config.tuning.cacheCapable: true` and no explicit `config.folding.toolResultTtl`, the request's TTL resolves to 0 (single-result folding off, keeping the provider prefix cache effective); an explicit `config.folding.toolResultTtl` always wins; whole-round folding strategies are untouched — it does **not** "delete whole-round compaction".
- **No cache breakpoints (issue #926)**: `config.input.cacheStablePrefix` and the `cacheBoundary` marking are retired — they existed to emit Anthropic `cache_control` markers. Only the accounting remains: OpenAI `cached_tokens` → `usage.cacheRead`.

| Layer (registry order) | Trigger | Granularity | Model/archive product |
|---|---|---|---|
| `ttl` | Every provider attempt when enabled and the estimated result reaches `minTokens`: `currentRound - erixRound >= ttl` folds it to a handle, while `age === ttl - 1` only adds a warning. Error results, `note_`/`todo_`, and old results without a round marker are conservatively retained. Its `triggered` metric counts actual folded `tool_result` blocks, not warning-only views | One `tool_result` | A request-only `【已折叠·TTL】` handle with tool/input snippet, estimated tokens, read round, and retrieval hint; optional `导航` digest and JSON `骨架`. The prior round gets a warning. `ctx.messages` and the archive retain the full result |
| `slidingWindow` | **Retired key (issue 261201-07): nothing runs here** — the id is kept only so `compactionStats.layers` keeps its shape | — | Nothing at runtime; no strategy maps to this layer and there is no post-strategy budget fallback |
| `foldStatistical` | **Retired key (issue #1289): nothing runs here** — folding text is LLM-only | — | Nothing at runtime; the mechanical fold family is no longer produced by the product (test fixtures still self-report `fold-statistical`) |
| `foldLlm` | `config.folding.context.strategy` **as an object** requests compaction (the name form is gone, issue #261127-12); omitting the strategy gets the engine's built-in `fold-llm` with a provider-backed summarizer (`src/compact/provider-summarizer.js`) | Whole rounds | The summarizer produces the summary; it first passes `enforceSize`; a summarizer failure is a terminal error (`summarizer_failed`, issue #661) and a fold that yields no body is `fold_body_missing` (issue #1289) — never a statistical degrade; the original stays in the message ledger |
| `enforceSize` | Summary-size enforcement inside `fold-llm` only — the final message-level safety truncation was deleted with the safety layer (issue 261201-07) | Fields of a fold summary | Low-priority fields become `[已修剪]`; there is no message-level truncation, and `protectedMessage` / `protectedDowngraded` were retired by issue #898 |

### Exact per-request sequence

1. `compactBeforeRound` estimates the **canonical messages** first and always invokes
   a configured `config.folding.context.strategy.shouldCompact(...)`, even when no budget is
   configured. The whole-round fold starts when that hook returns true, or when a
   budget exists and the local estimate/recent API input exceeds the budget. With no
   configured strategy the engine's built-in `fold-llm` (provider-backed summarizer)
   is what runs — there is no mechanical stand-in (issue #1289).
2. The strategy folds complete rounds; the system head and the first real user
   message remain on the normal path (the `protectedMessage` knob was retired by
   issue #898). It produces the summary/stubs products and recomputes the token estimate.
3. If the result is still over budget, the engine splits the newest round
   (`splitRoundForBudget`), and only when that last transaction is one splainable
   pure-text message; if it still does not fit, **nothing truncates** — the request
   goes out as it is and the provider reports `context_window_exceeded`
   (issue 261201-07 deleted `safeTruncateMessages` and the budget fallback).
4. The loop writes the resulting messages back to `ctx.messages` and refreshes run-state.
   Only then does `provider-runner` build a request copy using the current TTL settings,
   validate `tool_use`/`tool_result` pairing, and call the provider. TTL therefore never
   enters `foldedPayload` or changes archive recovery semantics.

### TTL digest versus navigation record

Both can contain a short description of what was folded, but they have different
contracts:

- **TTL digest** is a short-lived, request-level handle for one large
  `tool_result`. It lets the model identify the result and return to existing notes; it
  does not summarize a round range, prove archival, or count folded rounds, and is not
  persisted separately after the request.
- **`navigationRecord`** is the archive index for a whole-round fold. It is built from
  artifact metadata in `foldedPayload`, records round range plus artifact
  locator/digest/status, and is persisted in the round record for host audit, resume,
  and note-first retrieval. It does not reproduce the tool-result body.

### Product, statistics, and recovery invariants

- A `tool_use` must stay paired with its matching `tool_result`; whole-round strategies
  operate on complete rounds, and `validateMessages` asserts the protocol again before
  every provider call.
- The summary is only the model view; the original text stays in the message ledger (new
  round records no longer carry a `foldedPayload` archive copy — issue #1281). Recovery
  remains note-first, then `note_list`/`note_read`; values that were not recorded and
  cannot be deterministically recomputed are not guessed.
- `compactionStats` keeps the existing `compacted`, `foldedRounds`, `tokensBefore`, and
  `tokensAfter` fields and adds uniform detail for all six layers:

  ```js
  layers: {
    ttl: { triggered: 0, tokensSaved: 0 },
    slidingWindow: { triggered: 0, tokensSaved: 0 },
    foldStatistical: { triggered: 0, tokensSaved: 0 },
    foldLlm: { triggered: 0, tokensSaved: 0 },
    enforceSize: { triggered: 0, tokensSaved: 0 },
  }
  ```

  `triggered` counts actual applications/products; `tokensSaved` is the non-negative
  estimated token reduction across that layer. For `ttl`, `triggered` is the number of actual folded
  single results; warning-only attempts do not create a TTL stat. These statistics
  are bounded rather than an infinite history: `normalizeCompactionStats` retains
  the most recent 32 entries, and run-state serialization reduces them to the most
  recent 8 entries if the size limit is exceeded. Every stat is available on the
  returned result, current run-state, round archive, and
  `onEvent({ type: "compaction" })` so a host can query it by layer.

---

## Mechanism 2 · Checkpoint & Resume

> Goal: after a process kill, provider failure, or container reclaim, the run continues from the breakpoint — without double side effects.

- **Tool-executed recovery rows record execution evidence** (issue #769, replacing the retired run snapshot / the former "checkpoint" surface): after `executeTool` returns, a `tool-executed` recovery row is appended to its own channel, so a crash before the result row lands still proves the tool ran. There is **no pre/post-tool checkpoint write** around execution; `sideEffect` is derived from whether execution already happened (`executed_uncommitted` vs `not_started`).
- **Resume = replay pending tool_use in original order**: resume loads the ledger (messages) + run-state + recovery rows, then re-hands the unfinished (pending) tool calls to `executeTool`, skipping any `tool_use` a recovery row already proves executed. **The engine guarantees order and accounting, not side-effect idempotency** — the host must make side-effecting executeTool implementations idempotent (stated in the contract, not a hidden assumption).
- **Two persistence semantics**: with a store, `required` is the default (only `appendRound`/`load` are required; run-state / recovery-rows methods are optional capabilities — a missing one emits one `persistence_capability_degraded` event and degrades, never fails; writes follow the retry policy, exhaustion → `persistence_failed` termination); explicit `none` bypasses everything. A failed archive write terminates explicitly — never "pretend archived" and continue.
- **Run state is bounded and deterministic**: `run-state.js` maintains tool stats, fold counts, budget prompts, etc. (capped at `RUN_STATE_MAX_CHARS`), validates shape and version on resume, and marks corrupted state unavailable instead of silently reusing it; "this-budget" flags like `lowBudgetPrompted` do not carry across resume.

---

## Mechanism 3 · Judge Governance (round judge + tool intercept + governor)

> Goal: in unattended scenarios nobody is watching — the engine must notice "off-track / stuck / should wrap up" by itself. But governance only **advises and corrects**; it never makes policy decisions.

- **Round judge (end_turn evaluation)**: the model saying "done" is not done. A separate (or shared) provider evaluates the final response against an objective timeline (tool calls, file footprint, L0 facts); only `done:true` with `confidence ≥ 0.7` yields `judge_done`, otherwise a corrective message is injected and the run continues. Parse failures and evaluator errors **degrade** to the plain governor; after 3 consecutive failures the judge disables itself — a governance failure can never deadlock the run.
- **Transparent tool audit (intercept)**: every `judgeIntervalRound` real tool executions (default **10**; `config.run.reflection.judgeIntervalRound` or `ERIX_JUDGE_INTERVAL` overrides — resolved in the `runToolLoop` option-parsing section, grep `judgeIntervalRound`), the next call is audited: `done:false` blocks the original execution and returns the audit result to the model as its tool_result (the model learns *why* it shouldn't, not a silent failure); `off_track` never blocks, it only adds a direction hint to the next round's context. `ERIX_NO_ROUND_JUDGE=1` disables the round judge independently.
- **Read-only tool exemption**: readFile / tree / glob / note_read / note_list are allowed through — blocking them is net-negative (measured: blocking readFile actually leaked defects). Write paths (exec/writeFile/mcp etc.) keep interception semantics.
- **The governor is deterministic**: a pure, side-effect-free function mapping signals (stall streak, no-tool streak, error repeat count, remaining time, extension count) to continue/stop/wrap-up actions. Hard budget expiry lands softly — a wrap-up nudge is injected rather than a hard kill.
- **Adaptive budget**: past the reflection trigger (`nearLimit`, rounds ≥ 80% of `effectiveMaxRounds`), the governor enters extension consideration — an actual extension requires a judge verdict (`extend:true` + plan): `effectiveMaxRounds += extensionStep` (`extensionStep` defaults to `Math.max(8, Math.floor(config.run.maxRounds * 0.5))` — i.e. 8 at the default `config.run.maxRounds = 8` — and the extended total is capped at `maxRoundsCap`), at most `maxExtensions` times — the default `maxExtensions` is exactly what `maxRoundsCap` can hold (issue #1219), so the cap, not the counter, is the hard ceiling — long tasks are neither killed by the initial round count nor allowed to inflate forever.
- **nearLimit extension (round & intercept paths share it)**: a judge verdict carrying `extend`/`extendReason`/`plan` at `nearLimit` goes through `governor.decideWithEvaluation` (`governor.js:158-203`): `extend:true` → `effectiveMaxRounds += extensionStep` and the plan is injected as a continuation user message; judged `off_track` (stall pattern) → `extend+redirect` ("change approach"); `extend:false` → a converge nudge; a timed-out guard means no extension, just normal remaining rounds. When extension is **not** allowed (quota spent or the cap is reached) `nearLimit` is **no longer a stop point** (issue #1219): the decision falls through to `decideRoundAction`, so the run keeps its remaining rounds and ends via `max_rounds_cap` / `truncated:true`. The intercept audit, when it fires mid-tool near the limit, hands its decision back at round end and rides the same path (`run-snapshot-executor.js` → `interceptJudgeDecision` → `decideWithEvaluation`).

---

## Mechanism 4 · Archive & Notes (transcript-as-archive, note-first retrieval)

```mermaid
flowchart TB
    subgraph run["run time"]
        ORC2["orchestrator"]
        CPE2["run-snapshot-executor"]
        EXB["executeTool boundary<br/>(host tool boundary)"]
        NASS["src/tools/notes.js<br/>createBuiltinNotesTools assembler"]
    end

    subgraph archive["archive (one per run)"]
        JSONL["<runId>.jsonl<br/>metadata-only round rows + one row per message<br/>(kind:\"message\", seq / partOf?); load() folds them back"]
        ST["run-state recomputed from the ledger +<br/><runId>.events.jsonl event rows<br/>(the <runId>.state.json snapshot is gone — #1261)"]
        CK["<runId>.recovery.jsonl<br/>tool-executed / tool-result-unledgered recovery rows<br/>(run snapshot files and the .partial.jsonl slot are RETIRED: not written, not read)"]
    end

    subgraph surfaces["consumption channels"]
        NOTES["NotesStore (src/store/notes.js)<br/>note_list → note_read (note-first)<br/>model-facing recall/bounded-recall retired (#36);<br/>the ledger recall layer (#896) is separate"]
        HOST2["host reads store directly<br/>(DB adapter backend)"]
    end

    ORC2 -- "appendRound (idempotent dedup)" --> JSONL
    ORC2 --> ST
    CPE2 --> CK
    CPE2 -- "large outputs → head + stub only; full text NOT persisted (#1266)" --> JSONL
    EXB -- "note_take / note_read / note_list / note_forget<br/>(no credential interception — #55)" --> NASS
    NASS -- "createBuiltinNotesTools().executeTool → NotesStore<br/>(same store instance)" --> NOTES
    NASS -. "semanticStateProvider → run-state<br/>(notes directory injected, ADR-015)" .-> ORC2
    JSONL --> HOST2
```

### Key points

- **Large outputs don't blow up context**: `config.run.outputHygiene` (default limit = 15% of the host-provided `contextWindowTokens`, clamped to [8192, 100000]; 4096 only when no window is provided) keeps an oversized tool_result as its first `limit` characters plus an engine stub — **the full text is no longer persisted** (issue #1266 removed the round record's `toolOutputs` archive; the full bytes survive only inside the process, in the aggregate gate's byte buffer). A per-round aggregate gate (`aggregate-budget`) backstops the total — context can't blow up, and what is paid for it is retrievability: re-derive read-only or raise `outputHygiene.limit`.
- **Retrieval is note-first (ADR-016 retirement supplement, issue #36)**: key facts are externalized via `note_take` while content is in context; later retrieved via `note_list → note_read`. The model-facing recall / bounded-recall protocol is retired — model-curated notes are high-signal content, superior to fuzzy search over raw archived output; values never noted and not deterministically re-derivable are omitted, not guessed (bench data: recall 2/0/6/0 across four runs; the notes loop 31 writes / 21 reads fully replaced it). What replaced it for **verbatim** lookups is the separate ledger recall layer (`recall_read` / `recall_ask`, issue #896): deterministic, ledger-backed, and never a fuzzy search.
- **The archive remains directly readable by the host**: round records and recovery rows are fully persisted; hosts (DB backends) can reconcile and audit. What issue #36 removed is the **model-facing history retrieval channel** (`recall` / `bounded-recall`), and since issue #1266 nobody does for the discarded tail of an over-limit tool result (the ledger holds head + stub only). The later **ledger recall layer** (`src/tools/recall.js` → `recall_read` / `recall_ask`, issue #896) is a different, deterministic mechanism and is live: it reads the ledger back verbatim.
- **The file store is a reference implementation**: one JSON record per JSONL line, repairs a missing trailing newline, isolates corrupt tail fragments; the contract assumes **a single writer** (one per runId per process) — cross-process locking is out of contract. Hosts needing concurrency/shared storage implement the same contract over a database (the six required methods, plus optional folds / recovery-rows capabilities).

---

## Boundary Table: Engine-owned vs Host-owned

| Concern | Engine (this library) | Host (caller) |
|---|---|---|
| Single task lifecycle | start / run / stop / resume / event stream | when to start, which task to start |
| Model I/O | OpenAI-compatible provider, timeout classification, retries, canonical message conversion | endpoint/model/key configuration (`modelConfig.resolve(slot)`), quota and fallback policy |
| Tools | `executeTool` as the single execution entry, input validation, result normalization | tool implementations, permission policy, which operations need human confirmation |
| Security | enforces no policy (ADR-009); executor registry is code-owned — data cannot extend capability | local = trust domain; sandbox/container isolation done by the host |
| Context | budget, folding, newest-round split | budget parameters (contextWindow/maxOutputTokens), strategy object resolution |
| Governance | judge advice, interception, correction, governor continue/stop verdicts | final decision authority and human-escalation channel |
| Archive | TranscriptStore protocol + memory/file reference implementations | storage backend (DB/object storage), retention, audit process |
| Orchestration | — (deliberately out of scope) | queues, arbitration, retry scheduling, reapers, multi-role (ADR-012) |

---

## Architecture Review Q&A

> The most frequently asked questions, with short answers; the last row is an **explicitly accepted trade-off**.

| Question | Answer |
|---|---|
| Why insist on zero npm dependencies? | Hosts are mostly embedded/audit-sensitive scenarios (app_container, touwaka). Depending on third-party frameworks = pushing supply-chain risk and version churn onto every host. Pure ESM + `node:` built-ins lets the engine absorb "contain third-party framework churn" once. The cost — hand-written SSE parsing and token estimation — is pinned by contract tests. |
| Why an internal canonical message model instead of passing the wire format through? | The wire format is not the architectural center. The canonical Block layer lets compaction/judge face exactly one structure; adding a protocol = adding one adapter pair without touching the engine. `validateMessages` asserts protocol invariants before every provider call. |
| Why record execution evidence via a recovery row rather than checkpoint before and after a tool call? | The former twin pre/post-tool run snapshots are RETIRED (0.33.0): there is no pre/post-tool checkpoint write. A single `tool-executed` recovery row is appended after execution, which still lets the restoring side distinguish `not_started` (safe replay) from `executed_uncommitted` (must not blindly replay), drawing the idempotency responsibility line clearly. |
| Does judge interception slow down or mis-block normal tool calls? | Audits carry a 30s timeout; errors/timeouts always **degrade to direct execution** (fail-open execution, fail-closed governance); read-only tools are exempted as a class; `off_track` only hints, never blocks. Every governance-failure path falls back to "the plain loop without a judge". |
| What if an LLM-produced fold summary is untrustworthy? | Three layers of defense: ① summaries pass deterministic `enforceSize` before entering context (field pruning only — there is no message-level truncation left, issue 261201-07); ② the fold warning prompts `note_take` while content is in context, later retrieved via note_list/note_read, and un-noted values are omitted; ③ the folded originals stay addressable in the ledger, so `recall_read` reads them back verbatim (issue #896) — the round record itself no longer carries a `foldedPayload` copy (issue #1281). Summaries may lose narrative, never facts. |
| Can resume guarantee side effects happen exactly once? | No — and the contract says so: the engine guarantees order, accounting, and checkpoint semantics; whether an "executed but uncommitted" side effect should replay, only the host knows (a bank transfer must not replay; a file read may). The host must make executeTool idempotent. Packaging "exactly-once" as an engine capability would be a lie, so it is not done. |
| Does TranscriptStore support multi-process concurrent writes? | No; the contract is "single writer per runId per process". The file store only isolates corrupt tail fragments and deduplicates idempotently — no cross-process locking. Hosts needing concurrency/shared storage go through a DB backend and use the database's own transactions. |
| Why no queues / retry scheduling / multi-role orchestration in the engine? | ADR-012: the engine boundary ends at a single task lifecycle. Absorbing orchestration turns a small runtime into a headless platform, and zero-dependency plus a stable contract would both erode. Hosts (touwaka/app_container) already have schedulers. |
| Who owns model quota and fallback to a backup model? | The host. Engine discipline (AGENTS.md §8): model names are never hardcoded; an unavailable model **fails immediately**; silent fallback never happens — users switch models for cost/quota reasons, and silently switching back is a betrayal. |
| Can compaction trim context to the point the task can't finish? | Possibly — hence the mitigations: the governor detects "amnesia responses" (model claims done with no tool footprint) and injects a recovery prompt; the model retrieves noted facts via note_list/note_read, and the folded text stays reachable through the ledger recall layer (`recall_read`, issue #896). The engine admits compression is lossy and makes "recovery" a first-class note-first capability instead of pretending losslessness. |
| The security model in one sentence? | The engine enforces no security policy (ADR-009). Local execution = granting the local trust domain; embedded/sandboxed deployments are isolated by the host. The CLI tools intentionally allow arbitrary paths and shell, with no allowlist and no confirmation prompt — "whether to block" is host policy, not half a policy hidden in the library. |
| How does this document relate to architecture.md? | `architecture.md` is the **interface contract** (field-by-field, option-by-option specification); this document is **architecture charts + design rationale**. They complement each other. Source layout is **maintained by hand** (AGENTS.md §2): the **Module map** in `README.md` is a **directory-level overview** (one line per area, updated in the same PR that adds or removes an area) — it is *not* generated from the directory, and it must not grow back into a file listing; chart 2 here shows the dependency shape (`src/loop/` is a directory; aggregate-budget and other newer modules are included). |
