# Testing — erix-agent

> Chinese version: [testing_cn.md](testing_cn.md)

The test suite is dependency-free: it uses `node:test` and `node:assert/strict`, mocks `fetch` at the protocol boundary, and uses a fake provider for loop orchestration. Real LLM calls are limited to optional example E2E tests. The project has no browser UI, so it does not require Playwright or vision tooling.

## 0. Test layers and infrastructure

### Layers

| Layer | Command | Scope | When to run |
|---|---|---|---|
| Unit and local integration tests | `npm test` (`node --test --test-reporter=tap` — issue #774 pins the reporter in argv so the summary shape never depends on which runner version is asking) | The repository test tree; no external LLM or network service is required | Before every commit; the suite must be green |
| Syntax check | `npm run check` (`node --check src/index.js`) | The command currently configured by the `check` script | As an engineering sanity check |
| One test file | `node --test test/loop.test.js` | Replace the path with any individual test file when focusing on one area | During focused development |
| Optional real-relay E2E | `LLM_KIT_E2E=1 node --test examples/*.test.mjs` | `examples/exec-demo.test.mjs`, `examples/memory-benchmark.test.mjs`, and `examples/provenance-repro.test.mjs`; these are skipped unless `LLM_KIT_E2E=1` is set. The provider slot and model id are resolved from `LLM_KIT_RELAY_PROVIDER`, `LLM_KIT_RELAY_URL`, or `LLM_KIT_MODEL` (or a single-slot `~/.pi/agent/models.json`); neither is hardcoded | Manual milestone or release validation |

The package defines the `./contract-tests` export as `./test/contract/index.js`. Contract tests are reusable `node:test` registrations for consumer-provided adapters; they are not a separate command in `package.json`. A consumer adapter test imports the public entry point and invokes the relevant contract:

```js
import { transcriptStoreContract, modelConfigProviderContract } from "erix-agent/contract-tests";
transcriptStoreContract("mariadb", () => createMariaTranscriptStore(...));
modelConfigProviderContract("mariadb", async () => ({ provider, slot, expect }), {
  mode: "throws", name: "no-such-slot", available: ["default", "audit"],
});
```

### Test infrastructure

1. **Mock fetch** (`test/helpers/mock-fetch.js`) provides a programmable `fetchImpl`. It records request URLs, methods, headers, and parsed bodies, then returns scripted JSON, text, byte, or streaming responses, or throws a scripted error. Protocol adapter tests use it instead of the network.
2. **Fake provider** (`test/helpers/fake-provider.js`) is an in-memory `LlmProvider`-shaped provider. It records requests, returns scripted text and `tool_use` content, supports repeated script steps, and can throw a scripted error. Loop tests use it directly because they exercise orchestration rather than HTTP.
3. **Canonical round fixtures** (`test/fixtures/rounds-fixtures.mjs`) provide representative text-only, single-tool, multiple-tool, and mixed multi-round conversations for message conversion and compaction tests.
4. **Local MCP fixtures** live in the repository-root `fixtures/` directory: `fixtures/mock-mcp-server.mjs` and `fixtures/mock-mcp-http-server.mjs`. They are executable stdio and HTTP servers used by `test/mcp.test.js`. Keep these servers outside `test/`: `node --test` discovers files under the test tree, and executing a long-lived fixture server as a test file can hang the test run. The data fixture under `test/fixtures/` is imported by tests and is not a server entry point.
5. **Contract helpers** (`test/contract/index.js`, `test/contract/transcript-store.js`, `test/contract/model-config-provider.js`, `test/contract/assembly-port.js`, `test/contract/execute-tool.js`, and `test/contract/notes-store.js`) define the shared assertions for the host ports. The built-in memory/file stores and config providers register these contracts from their own tests.

   **Exemptions are explicit and per line.** When a call genuinely cannot go through `makeTmp` (for example a directory that must outlive a `before()` hook scope, or one that must stay inside the working directory), put a comment on the call line or on the line directly above it:

   ```js
   // test-hygiene-exempt: 这个目录必须在文件级 after() 里删，makeTmp 的钩子作用域是 before()
   const dir = await mkdtemp(join(tmpdir(), "erix-something-"));
   ```

   A marker without a reason is itself a violation, so an exemption can never silently degrade into a mute switch; the guard prints every exemption it honoured, with its reason.

7. **Suite-summary numbers are no longer reconciled** (`npm test` exit code is the gate, issue #905) — `node --test` ends every **TAP-reporter** run with a summary (`# tests` / `# pass` / `# fail` / `# skip`), and the reporter is pinned in argv (`npm test`, issue #774) rather than inherited, because node 24 changed the default to spec. Issue #905 deleted the CI step that used to reconcile those printed totals against a hand-maintained registry: keeping a registered total in sync turned out to be bookkeeping tax, not a judgement (a parallel commit's entire content was "re-register the numbers after the suite changed"). The criterion that stays is the full suite itself — **`npm test` is the only automated judgement in this repository (the CI workflow was deleted with the rest of the gates), and a non-zero exit is red; passing is passing.** Do not add `skip`s, delete cases, or weaken assertions into always-true to chase a number — that trades coverage for a green light.

The complete tracked `test/` tree is:

```text
test/
├── app-container-p0.test.js
├── capture-honesty.test.js
├── cli.test.js
├── codewrite.test.js
├── config.test.js
├── error-ledger.test.js
├── governor.test.js
├── judge.test.js
├── loop-callback-this.test.js
├── loop-fr2.test.js
├── loop-resume.test.js
├── loop-stream.test.js
├── loop-termination.test.js
├── loop-v020-beta.test.js
├── loop-v020-rc.test.js
├── loop-v020.test.js
├── loop.test.js
├── mcp.test.js
├── notes-candidates-and-scopes.test.js
├── notes-directory.test.js
├── notes-experiment-script.test.js
├── notes.test.js
├── output-aggregate-budget.test.js
├── output-hygiene.test.js
├── persistence-diagnostics.test.js
├── reflection.test.js
├── repl.test.js
├── run-state.test.js
├── skills.test.js
├── tokens.test.js
├── tool-result-ttl.test.js
├── tools.test.js
├── wrapup.test.js
├── compact/
│   ├── budget.test.js
│   ├── enforce-size.test.js
│   ├── fold-llm.test.js
│   ├── fold-statistical.test.js
│   └── v020-rc.test.js
├── config/
│   ├── api-key.test.js
│   ├── env.test.js
│   ├── json-file.test.js
│   └── static.test.js
├── contract/
│   ├── assembly-port.js / assembly-port.test.js
│   ├── execute-tool.js / execute-tool.test.js
│   ├── index.js
│   ├── model-config-provider.js
│   ├── notes-store.js
│   └── transcript-store.js
├── fixtures/
│   ├── notes/
│   └── rounds-fixtures.mjs
├── helpers/
│   ├── fake-provider.js
│   └── mock-fetch.js
├── integration/
│   └── memento-scenario.test.js
├── messages/
│   ├── canonical.test.js
│   ├── openai-normalization.test.js
│   ├── rounds.test.js
│   └── v020-alpha.test.js
├── providers/
│   ├── openai-stream.test.js
│   ├── openai.test.js
│   ├── v020-alpha.test.js
│   ├── v020-beta.test.js
│   └── v020-rc.test.js
├── store/
│   ├── file.test.js
│   ├── memory.test.js
│   └── v020-rc.test.js
└── tools/
    └── registry.test.js
```

(The listing is a map, not a manifest; the authoritative inventory is `find test -name "*.js" | sort`.)

## 1. v0.0 (MVP) — the basic path works

The original MVP coverage is still represented by these tests:

| Area | Files | Coverage |
|---|---|---|
| Providers and errors | `test/providers/openai.test.js`, `test/app-container-p0.test.js` | OpenAI request/response mapping, tool calls, endpoint normalization, configuration validation, error classification, abort behavior, and the basic provider/loop path |
| Canonical messages | `test/messages/canonical.test.js` | Canonical conversion, tool-result ordering, tool schemas, legacy function calls, invalid response diagnostics, and raw protocol fields |
| Token estimates | `test/tokens.test.js` | CJK and non-CJK estimates, safety margins, configurable coefficients, message/block costs, and tool identifiers |
| Tool loop | `test/loop.test.js` | Text completion, tool-result feedback, `config.run.maxRounds`, stall nudges and termination, tool errors, `onToolResult`, round snapshots, and usage accumulation |
| Memory transcript store | `test/store/memory.test.js` | Memory-store behavior plus the reusable transcript-store contract |

The example E2E coverage is no longer a single `node examples/exec-demo.test.mjs` invocation. The current optional set is the `examples/*.test.mjs` command in the layer table above. `examples/exec-demo.test.mjs` still checks a real multi-round tool task and compaction behavior; the other two example files cover memory benchmarking and provenance reproducibility. The demo's `exec` tool remains allowlisted and time-limited to demonstrate the caller's security responsibility.

## 2. v0.1 (full FR-1/FR-2 and first compaction strategies) — behavior is correct

| Area | Files | Coverage |
|---|---|---|
| OpenAI protocol paths | `test/providers/openai-stream.test.js`, `test/messages/rounds.test.js` | Non-streaming and SSE conversion, streamed text and tool-call assembly, usage, malformed streamed input, error classification, tool pairing, and validation errors. (The Anthropic cells were deleted with the adapter, issue #926.) |
| Loop retries and completion | `test/loop-fr2.test.js`, `test/loop-stream.test.js`, `test/loop-termination.test.js` | Retryable versus non-retryable errors, original-message retries, capped backoff, completion signals, no-tool completion, `max_tokens` continuation, adjacent-assistant merging, streaming observers, streaming retries, fallback to `chat`, and termination reasons |
| Budget and compaction | `test/compact/budget.test.js`, `test/compact/fold-archive.test.js`, `test/compact/fold-statistical.test.js`, `test/compact/enforce-size.test.js` | Budget calculation (`computeBudget(messages, samplingParameters, toolDefinitionTokens)`), the bounded fold archive and its `foldedPayloadMeta` accounting, fold-summary/navigation helpers, and deterministic field-priority size enforcement for fold-llm summaries (the mechanical sliding-window and statistical fold left the product path with issues #1289 / 261201-07, so no test asserts a message-level truncation any more) |
| Model configuration | `test/config/static.test.js`, `test/config/env.test.js`, `test/config/api-key.test.js` | Static and environment-backed providers, numeric and boolean parsing, invalid configuration errors, and direct/environment/file API-key precedence |

The migration acceptance criterion remains external to this repository: after `app_container` completes its `runToolLoop` migration, its own `npm test` must be green. The repository tests cover the library behavior; they do not claim to measure the separate 24-round application comparison.

## 3. v0.2 (persistence, resume, LLM folding, tools, and CLI surfaces) — survives interruption and remains recoverable

| Area | Files | Coverage |
|---|---|---|
| Versioned provider/message regressions | `test/providers/v020-alpha.test.js`, `test/providers/v020-beta.test.js`, `test/providers/v020-rc.test.js`, `test/messages/v020-alpha.test.js` | Optional provider payloads, reasoning and image blocks, provider options, streamed reasoning/tool events, timeout phases, retry classification, transport forwarding, |
| Versioned loop regressions | `test/loop-v020.test.js`, `test/loop-v020-beta.test.js`, `test/loop-v020-rc.test.js` | Message revalidation, continuation compaction, snapshot retry, structured tool execution, completion defaults, compaction budgets, checkpoint behavior, and persistence failure handling |
| Resume and run state | `test/loop-resume.test.js`, `test/run-state.test.js` | Resuming without replaying paid provider calls or executed tools, partial tool results, folded checkpoints, bounded run state (agent-side credential redaction retired, #55), schema availability, idempotent replacement, and persisted tool facts |
| Stores and compaction | `test/store/file.test.js`, `test/store/v020-rc.test.js`, `test/compact/fold-llm.test.js`, `test/compact/v020-rc.test.js`, `test/tool-result-ttl.test.js` | JSONL append/load, malformed-tail and crash-safe handling, atomic state writes, deduplication, injected LLM summarizers, size enforcement, protected rounds, global round offsets, image cleanup, request-view TTL folding, warning rounds, navigation digests, and JSON skeletons |
| Configuration | `test/config/json-file.test.js`, `test/config.test.js` | JSON-file slots, API-key materialization, default-slot fallback, CLI config paths, environment overrides, context-window parsing, and compaction-context construction |
| Tools | `test/tools/registry.test.js`, `test/tools.test.js` | Note tools and folded payloads, schema intersection and input validation, CLI tool execution, `grep`, archiving, and output limits |
| CLI, REPL, MCP, and skills | `test/cli.test.js`, `test/repl.test.js`, `test/mcp.test.js`, `test/skills.test.js`, `test/codewrite.test.js` | CLI/repl argument and session handling, MCP stdio and HTTP fixtures, tool discovery/calls/errors, skill discovery/loading/conflicts, and the CLI code-writing tools |

The repository also has a scenario-level test in `test/integration/memento-scenario.test.js`. It exercises folding, verbatim folded stubs (agent-side credential filtering retired, #55), archive pointers, repeated folds, and note-first recovery across the loop, tools, compaction, and memory store.

## 4. v0.3 and current behavior — no regressions in judging, reflection, notes, and recovery

The later/current suite is represented by:

| Area | Files | Coverage |
|---|---|---|
| Judge and governor | `test/judge.test.js`, `test/governor.test.js` | Round and tool-use judging, transparent interception, direction hints, degraded judge behavior, progress/error governance, reflection requests, wrap-up nudges, and observable judge decisions |
| Reflection and final verification | `test/reflection.test.js`, `test/wrapup.test.js` | Reflection decisions, wrap-up parsing and loop behavior, deliverables-gate acceptance/revision and provenance, timeout reporting, and fail-closed verification (issue #1338 deleted the final guard, so `test/loop-final-guard.test.js` is gone with it) |
| Notes and capture | `test/notes.test.js`, `test/notes-candidates-and-scopes.test.js`, `test/notes-experiment-script.test.js` | Note lifecycle and scoping, provenance, automatic capture and archival (credential filtering retired, #136/#55), deliverables-gate integration (issue #1338 retired `test/notes-final-guard.test.js` with the guard), experiment planning/cost gates, usage summaries, and reproducibility reporting |
| Output hygiene and folding | `test/output-hygiene.test.js`, `test/output-aggregate-budget.test.js`, `test/persistence-diagnostics.test.js`, `test/error-ledger.test.js`, `test/capture-honesty.test.js`, `test/compact/fold-host-selfreport-1289.test.js`, `test/tool-result-ttl.test.js` | Full checkpoint output retention, request-view TTL placeholders, warning-round note extraction, per-round aggregate gates, persistence diagnostics, repeated-error accounting, the fail-closed rule that a fold with no self-reported body ends the run (`fold_body_missing`, issue #1289), and capture honesty |

These files are current product-surface tests rather than a new replacement for the version-tagged regression files above; `npm test` runs them together.

## 5. v1.0 (consumer migration and compatibility)

The consumer-side migration of pure functions and application behavior remains an external acceptance activity. `app_container` and `touwaka` should run their own migrated tests and compare compaction boundaries and summary output for shared conversation fixtures; those consumer-project tests are not part of this repository's `test/` tree.

The reusable repository-side compatibility layer is the contract suite in `test/contract/`. It is exported through `./contract-tests` as `./test/contract/index.js`, so a MariaDB, PostgreSQL, or other adapter can register the same transcript-store and model-config-provider assertions. The built-in memory/file stores and config providers use the same helpers in their tests. Adapter-specific connection management, cleanup, and crash recovery remain adapter tests rather than contract assertions. See §0 for the import and registration example.

## 6. Cross-cutting conventions

- **Unit tests do not call external services.** Protocol tests use `test/helpers/mock-fetch.js`; loop tests use `test/helpers/fake-provider.js`. MCP coverage uses the local servers in the repository-root `fixtures/` directory.
- **Tests must not depend on the caller's privilege level.** A `chmod 0o000`/`0o500` fixture that makes a directory unscannable or undeletable does not fail for a uid that holds `DAC_OVERRIDE` (root in containers), so the error-swallowing branch under test is never reached and the case turns red on an assertion that is only a symptom. Manufacture the failure with a uid-independent source instead — a regular file where a path component must be a directory (`ENOTDIR`), a symlink to a missing target (`ENOENT`), or a symlink loop (`ELOOP`) — so privileged and unprivileged runs execute the same path. `t.skip()` is a fallback, never the first choice, and it must carry the reason.
- **Tests must not depend on external binaries.** A binary that is not a declared dependency (for example `git`) is absent from slim images and from most CI images; probe for it and skip with an explicit reason when it is missing, and keep the contract itself covered by a fixture the test writes itself (see the `exec` fixture case in `test/codewrite.test.js`). "Just install the binary" is not a fix.
- **Use deterministic assertions for deterministic behavior.** Budget calculations, statistical folding, `enforce-size`, run-state rendering, TTL folding, note behavior, and provenance behavior are asserted exactly. Do not snapshot inherently variable LLM output.
- **Exercise failure paths deliberately.** Error classification, retryability, aborts, malformed data, persistence failures, stale or tampered cursors, invalid tool input, and fail-closed behavior are part of the suite rather than afterthoughts.
- **Keep test state isolated.** Tests that touch `~/.erix`, `~/.pi`, environment variables, sessions, or MCP configuration inject `home`, `cwd`, temporary directories, or restore the environment so they do not use a real user's configuration.
- **Examples are integration documentation.** The `examples/` programs show caller integration and optional real-relay behavior; keep them readable and run them explicitly with `LLM_KIT_E2E=1`.
- **Node-version scope.** `package.json` declares Node `>=22`. The repository README separately notes that the `app_container` consumer side needs Node 24 for `await using`; the library's own test target remains Node 22+.
- **The library does not provide a browser test layer.** The terminal REPL has direct coverage in `test/repl.test.js`, but browser automation and vision tests are outside the project.

## 7. The pi extension's own tests (`examples/pi-extension/`)

```bash
node --test test/examples/*.test.js                                   # 离线：core 单测 + 异步面 + details 形状 + pi 装载自证
ERIX_PI_SMOKE=1 node --test test/examples/erix-run-core.smoke.test.js   # 真机冒烟（一次真调用）
```

- **Asynchronous steer: delivery / rejection / ledger (issue #753 C2)**: `test/examples/erix-run-steer.test.js` pins every cell of the two
  tables "Behaviour" and "Rejection surface" in the previous section: under a real `runToolLoop` the round boundary really is asked, the head
  entry really enters the inner run's `messages`, several entries go one per round in FIFO order, and once the queue is empty it returns
  `null`; **without steer ⇒ no hook is installed** (the key is not even present in `options.capabilities.hooks`, and the ledger rows and event
  sequences of a run that "installed it but always returned `null`" and one that "never installed it" are verbatim identical); both the
  `disk-only` and `settled` faces are rejected and `steerPending` does not change; `steerPending` and `diagnostics.steer` are the same shape
  across all four faces `status`/`result`/`status.json`/the synchronous payload; and `bad_params` (missing `runId` / missing `message` / empty
  string / whitespace only / non-string).
- Smoke tests are skipped by default (`npm test` must stay offline and repeatable); only `ERIX_PI_SMOKE=1` hits the real relay, using the real
  config in `~/.erix/config.json`, fixing a small injected bug inside a `mkdtemp` temporary directory, and asserting "`node check.js` prints OK
  + the payload has the right shape + `model_metadata_missing` never appears"; it also runs one persisted `sessionDir` pass, asserting the paths
  in `artifacts` really are on disk.
- `erix-run-pi-load.test.js` skips the whole case when an installed `@earendil-works/pi-coding-agent` cannot be found; pointer variable:
  `PI_CODING_AGENT_ROOT=<pi-coding-agent install directory>`.
- `erix-run-async.test.js` (#234) is fully offline: the inner run goes through the injected `runJob` (or a fake lib + fake provider driving a
  real `runToolLoop`), and `cwd` / `home` / `sessionDir` are all temporary directories — the real `~/.erix` is not touched (afterwards
  `find ~/.erix -newermt '-25 minutes'` should be empty). The two watchdog cases use `timeoutMs = MIN_TIMEOUT_MS` (1s), so the whole file costs
  about 2s more than a purely static one.
- `erix-run-readchain.test.js` (**issue 261013**) is fully offline too (real `src/index.js` + real `bin/tools.js` + a temporary cwd): it pins
  "the host layer does not truncate tool results" (`readFile`/`exec` results over 4,096 characters are verbatim equal to the tool's own output,
  with a mid-string sentinel present), "the four `note_*` tools are on the inner tool surface and really executable", and "**when no
  `sessionDir` is passed, the real `~/.erix` must not gain files**" (the home is only **read** for a before/after comparison), plus "the
  continuation marker of `readFile` carries a file size in `formatSize` form". Negative-control entries: put the truncation back into
  `executeTool` → the first two go red on the spot; tear out the registration in `createInnerNotesTools` → the three notes cases go red.
- `erix-run-details.test.js` (**#237 R2**) is fully offline as well: it runs **every return path** of the shape layer (`erix-run-format.js`) —
  `JSON.stringify(details)` does not throw, `content[0].text` is non-empty, `details` contains only plain data (judged by an **independently
  implemented** scanner in `test/examples/plain-data.js`, not by re-reading the production guard), and the key set of every `kind` is pinned.
  What it can kill: shove the live object `job` back into the return value (the exact form of the original #237 defect) and it goes red.
  **#276 adds 2 more cases**: after the final view gained nested `diagnostics` / `verification`, the `status`/`result` paths must still be
  machine-readable (must not trip into the `detailsDropped` degradation), and both the `details` of a failed final state and the **text face**
  name `termination.errorCode` (the tool description tells the model to "read `termination.errorCode` / `diagnostics` first", and what the
  model reads is the text).
- The **#237 R4** four cases inside `erix-run-async.test.js` pin the tmp + rename atomic write of `status.json` (ordering, old content not
  damaged, no `.tmp-` leftovers, errors reported through `statusWriteError` instead of thrown); the injection seams are
  `writeStatusFile(input, deps)` and `createAsyncRuntime({deps})`.
- `erix-run-resume.test.js` (**#207 R2**) is fully offline: real `runToolLoop` + fake provider + temporary directories (`makeTmp`), no network,
  no touching `~/.erix`. What it can kill: remove `config.run.resume` from the assembly ⇒ the second run becomes a full re-run (the first run's
  task / tool results are simply not in the context, and `rounds` recounts from 1) and goes red on the spot; change the "coordinates do not
  hold" branch into "silently start a new run" ⇒ the `provider.requests.length === 0` assertion goes red.
- Besides the loading self-proof, since #237 `erix-run-pi-load.test.js` also uses the **real `execute()`** to serialise the `details` of eight
  paths once each: `started` / `status` / `cancel` / `result` / `list` / `unknown-run` / `error` / synchronous failure (the inner library points
  at a non-existent path → the background run returns `lib_missing` immediately, no network, no model money spent).
