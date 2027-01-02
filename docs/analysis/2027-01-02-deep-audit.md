# Deep architecture & consistency audit — erix-llm-kit

Date: 2027-01-02 (UTC+8) · Package version audited: 0.44.0 (`package.json`) · Base: `NO_VCS` (no diff)

Method: six-wave adversarial code review (BMad `bmad-code-review`, level `high`, no-code / handoff).
Each wave ran 6–10 independent lenses over a ranked slice: enclosing-flow (cold),
cross-file-history (cold), verification-gap, security-concurrency (cold), standards-and-context,
cross-cluster seam, and one bounded gap sweep. Every candidate was verified against live code
before being recorded; severity is graded per single occurrence, not per fix difficulty.
Full per-wave triage lives in `_bmad-output/code-review-whole-repo/campaign-manifest.md`;
deferred items in `_bmad-output/deferred-work.md`.

Scope covered (6 waves, ~10,800 files touched across the tree, ~57k LOC of product code):

| Wave | Slice | Findings |
|---|---|---|
| 1 | `src/loop` (40 files, 23,125 LOC) | 63 |
| 2 | `src/compact` + `src/store` (33 files, 13,691 LOC) | 60 |
| 3 | `src/tools` + top-level `src` (26 files, 12,207 LOC) | 82 |
| 4 | `src/messages`, `src/text`, `src/normalization`, `src/reflection`, `src/providers`, `src/config`, `src/skills` (24 files, 6,683 LOC) | 60 |
| 5 | `bin` + `examples/pi-extension` (30 files, ~19,400 LOC) | 74 |
| 6 | contract docs, architecture docs, requirements, ADRs, design docs (~51 files) | ~60 |

Excluded from review as non-targets: `test/**` (read as evidence only), `scripts/**` (one-off
experiment tools), `_bmad/**`, `.erix-sessions/**`, historical per-version upgrade guides.

---

## 1. What the audit found, in one page

The library is unusually well-instrumented and its failure modes are mostly *silent* ones, not
crashes. Three structural patterns recur across the waves (each is evidenced by the concrete
sites listed in §3, not by the whole corpus):

1. **Two sources of truth for one contract.** The same constant, predicate or derived value is
   written twice (or four times) and the copies drift — token rulers, near-limit factors,
   `safeRunId`, control-text literals, round-scoping, provenance tables, model-name carriers,
   `MAX_SUPERSEDED`, the phrase table. Each has a parity test that does not cover the newest
   case.
2. **"Read fails" is treated as "nothing there" in some legs and fail-closed in others.** The
   same module enforces "读不到 ≠ 没有" for `loadEvents` and swallows `loadMessages`/`load`
   into `[]` two blocks later.
3. **Identity-keyed and round-scoped state is applied unevenly.** `messageRounds` is a WeakMap
   keyed by object identity, so any object-replacing operation (retry clone, `normalizeMessages`)
   silently invalidates it; `archivedOutputs` is round-filtered while `toolResultsById` and
   `unrecoverableIds` are run-scoped.

Plus a fourth that is specific to this project's history: **documentation lags the
#1261/#1266/#1289/#928/#929 removals.** The run-state snapshot channel, the mechanical
compaction strategies, the config factories and the display projection are all gone from the
code but still described in present tense across the contract, the ADRs, the charts and the
requirements.

---

## 2. Highest-impact findings (verified against live code)

### 2.1 Data loss / wrong results

| # | Finding | Location |
|---|---|---|
| W1-F1 | `persistClassified` returns `true` on every non-throwing path (the store contract is `Promise<void>`, so a write either resolves or rejects — there is no boolean to read). The two `if (!persisted) return undefined` branches are therefore dead code | `src/loop/orchestrator.js:1555-1556,3638,3649` |
| W1-F2 | The retry clone and `normalizeMessages` replace message objects, invalidating the `messageRounds` WeakMap ⇒ fold round labels drift | `src/loop/provider-runner.js:161,310`; `src/loop/messages.js:128-146` |
| W1-F3 | The summarizer wrapper overwrites the per-call rolling output budget with the run-wide cap (no `Math.min`) ⇒ up to ~5.6× overspend per chunk | `src/loop/orchestrator.js:1908-1924` |
| W2-F1 | Mid-round compaction results (`recovery`, `continuationCompaction`) are never persisted; only the round-top fold reaches the ledger | `src/loop/orchestrator.js:6138,6244,6317` vs `:7039,:7081` |
| W2-F2 | `appendUserTurn`'s full-`load` path does not strip pending projection pseudo-rows ⇒ host row lands at `maxRound+1`, dangling `tool_use` left unsettled | `src/store/append-user-turn.js:449-478` |
| W2-F3 | The recall tools read pending pseudo-rows as ledger content and mint unverifiable `evidenceRef`s | `src/tools/recall.js:381-382,845-864` |
| W2-F4 | `interleaveMaterializedRows` clamps the insertion point to the first host-boundary row regardless of position ⇒ a crashed round's body can be hoisted ahead of earlier rounds | `src/store/message-rows.js:678-690` |
| W3-F1 | `edit`'s hit count advances by the needle length, skipping overlapping occurrences — the ambiguity guard is bypassed exactly when the text is ambiguous | `src/tools/file-tools.js:1975` |
| W4-F2 | `reasoning_content: ""` defeats the #1189 fallback (the exact 400 case it was added to prevent) | `src/messages/canonical.js:444-447,205-212` |
| W4-F3 | `validateMessages` skips the paired user message entirely — illegal blocks pass and are silently dropped downstream | `src/messages/rounds.js:91-114` |
| W4-F50 | `stopReason: "stop"` + `tool_use` content: the dispatch block is guarded by `stopReason === "tool_use"` (`:6442`), so the tools are **never dispatched**, and `shouldContinue` (`:6588`) is false ⇒ the run ends with a dangling `tool_use` block and no `tool_result` (breaking the pairing invariant and silently discarding the model's intended calls) | `src/loop/orchestrator.js:6397-6401,6442,6588-6589` |
| W5-F5 | REPL `/reset` leaves `.messages/.events/.folds/.recovery` sidecars ⇒ the "cleared" context resurrects on the next turn | `bin/repl.js:460-471,917-919` |
| W5-F6 | Session scan accepts the store's sidecar files as transcripts ⇒ phantom rows in `erix chat -r`, and `-c` can pick `<id>.events` (verified by probe: scanning a dir with `<runId>.jsonl` + `.events/.folds/.messages` yields 4 rows) | `bin/session-scan.js:50-90` |

### 2.2 Crashes and hangs

| # | Finding | Location |
|---|---|---|
| W5-F1 | A dead MCP server ⇒ the next `tools/call` writes into a broken pipe and terminates the CLI (no `stdin` error listener anywhere) | `bin/mcp.js:177-189,289,321` |
| W5-F2 | Background `exec` (`cmd &`) crashes the process when `spawn` fails (no `error` listener before `unref`) | `bin/tools.js:986-993` |
| W5-F3 | The async job watchdog arms at plain `timeoutMs`, discarding the `finalGuard` headroom the core computes — the default dispatch path loses it | `examples/pi-extension/erix-run-jobs.js:1228-1238` |
| W3-F2 | `AGENTS.md` is followed through symlinks and read unbounded — a cloned repo can point it at a creds file, and a huge file is fully buffered and scanned | `src/project-instructions.js:183-212` |
| W4-F49 | A missing-usage probe failure discards an already-assembled stream | `src/providers/openai.js:783-789` |
| W3-F3 | A lease leak when anything after `acquire` throws — one failed dispatch permanently consumes a `maxConcurrent` slot | `src/tools/delegation/tool.js:526-585` |
| W3-F8/F79 | `readFile` and `edit` have no `isFile()` guard: `/dev/zero` loops forever, a FIFO blocks | `src/tools/file-tools.js:1754,783-877,1936` |
| W4-F9 | `addToolCallDelta` takes the array index straight from upstream ⇒ untrusted input chooses the array length | `src/messages/openai-normalization.js:132-145` |
| W1-F28 / W3-F76 | A model-supplied regex is compiled and run synchronously with no bound (two sites) | `src/loop/recall-runner.js:738-760,897`; `src/tools/recall.js:190-199` |

### 2.3 Security / trust boundary

| # | Finding | Location |
|---|---|---|
| W3-F2 | Symlinked `AGENTS.md` injected into the system prompt every round (see above) | `src/project-instructions.js:183-212` |
| W3-F4 | The standalone notes executors honour a caller-supplied `__erix` object; `validationError` never enforces `additionalProperties: false` | `src/tools/notes.js:61-87` |
| W3-F53 | `note_take`'s `provenance.verified` comes from the model | `src/tools/notes.js:290-292` |
| W4-F10 | `applyExtraBody` copies with `payload[key] = value`; an own `__proto__` key replaces the payload prototype | `src/providers/http-shared.js:199` |
| W3-F52 | Store error text (absolute host paths) is embedded into the model-visible result | `src/tools/notes.js:287` |
| W1-F6 | Tilde expansion is not treated as an unresolved exec-write target ⇒ a guessed path enters the `fileWrites` ledger that `finalGuard`/`--require-deliverable` then verifies | `src/loop/exec-writes.js:443-459` |
| W5-F69 | Two of the three deliverable criteria stat the raw relative `fileWrites[].path` against `process.cwd()` instead of `facts.cwd` (the named criterion resolves correctly and documents why, #391) ⇒ `--cwd` ≠ launch cwd reports a real deliverable missing (`unverified: deliverables_failed`), and a same-named file in the launch cwd falsely passes | `bin/final-guard.js:190`; `bin/final-guard-support.js:405,411`; contrast `bin/final-guard.js:236-249` |
| W5-F70 | `--no-notes` / `ERIX_NO_NOTES=1` is not propagated to delegated child runs — `runChild` builds the notes tools unconditionally, violating the module's own "child permissions ⊆ parent" rule | `bin/delegation.js:291` vs `bin/cli.js:1268` |
| W5-F33 | Terminal control characters from transcript content and the cwd basename are rendered raw into the session picker | `bin/session-scan.js:108-112`; `bin/sessions.js:94-98` |

---

## 3. Architecture-level themes (the "不自洽" part)

### 3.1 One contract, two implementations

| Contract | Copies | Drift |
|---|---|---|
| Token ruler | `src/tokens.js` vs `src/loop/recall-runner.js:82` | the local copy is ~42% under the canonical one ⇒ "never send over budget" fails by design (W1-F5) |
| Near-limit factor `0.8` | four sites (`judge.js:661`, `judge-runner.js:65`, `orchestrator.js:6720`, `run-snapshot-executor.js:497`) | the judge prompt and the governor can disagree on whether an extend verdict was asked for (W1-F23, W4-F59) |
| `safeRunId` | engine vs `examples/pi-extension` | the extension copy misses `.events`/`.messages` ⇒ artifact paths point at another run's sidecar (W5-F8) |
| Control-text literals | `src/loop/control-text.js` "唯一之家" vs `orchestrator.js:6871-6879` | the judge nudge still hardcodes Chinese direction hints and two fallbacks (W1-F15) |
| Round-scoping | `archivedOutputs` (round) vs `toolResultsById` / `unrecoverableIds` (run) | resume charges the previous round's results to the new one (W1-F8/F9) |
| Provenance table | `src/loop/run-state-derived.js:20-34` | every cited line number now resolves to unrelated code (W1-F17) |
| Model-name carriers | `budget.js` vs `judge-record.js` | adding a carrier leaves the judge record blind (W1-F24) |
| Engine-stub predicate | `recovery-rows.js` vs `run-state-derived.js` | exact-equality vs `startsWith` (W1-F51) |
| `MAX_SUPERSEDED` | `tools/notes.js` vs `store/notes-port.js` | one drives writes, the other validates them (W3-F82) |
| Tool-surface producers | `assembleToolSurface` (`surface.js:148`) returns `definitions` + a **positional** `executeTool(name, input, ctx)`; `createSceneSurface` (`scene-surface.js:165-181`) returns `tools` (not `definitions`) + a structured-capable `executeTool`; the loop calls `executeTool({ id, name, input, context, signal })` | two different incompatibilities: passing `assembleToolSurface` as the port's `tools` breaks every call (`Unknown tool: [object Object]`), and passing `createSceneSurface` fails `validateAssemblyPort` (`tools.definitions` missing, `src/assembly.js:667`) (W1-F4) |
| Slot providers | `static.js` / `json-file.js` / `env.js` | three error carriers for one contract; `env` ignores the slot argument entirely (W4-F29) |
| `usage` event | streaming raw vs non-stream canonical | two vocabularies on one event name (W4-F4) |

### 3.2 "Read fails" ≠ "nothing there" — but only in half the legs

`src/loop/orchestrator.js` enforces fail-closed for `loadEvents` (`run_state_events_unreadable`,
:3675-3690) and then swallows `loadMessages`/`load` into `[]` at :3693-3697, which makes an
unreadable ledger look like "nothing was materialized" and duplicates the host message in the
request view (W1-F14). `resume-manager.js:695-703` does the same for the empty-ledger branch
(W1-F13). `src/store/transcript-core.js:489-494` swallows a channel-read failure in `load()`.

### 3.3 Identity-keyed and object-replacing state

`messageRounds` is a `WeakMap` keyed by message identity. Two operations replace message objects
without re-registering: the provider retry clone (`provider-runner.js:310`) and
`normalizeMessages` (`messages.js:128-146`). Both silently drop every round label (W1-F2).
`ctx.verification` is replaced wholesale in three guard branches, dropping `guardVerdict` (W1-F56).
`currentRunState` is read by `planResumeNotice` before anything assigns it (W1-F31).

### 3.4 Unbounded work on untrusted input

`parseModelJson`'s candidate scan is O(n²) over model output (W4-F41); the recall regex is
unbounded (W1-F28/W3-F76); `addToolCallDelta` takes an array index from upstream (W4-F9);
`readResponseBody` and `upstreamErrorMessage` have no size bound (W4-F17/F18);
`src/project-instructions.js` reads the whole `AGENTS.md` (W3-F2); `sqlite_query`/`glob` caps
are applied after full materialisation (W3-F9); `interleaveMaterializedRows` and several folds
helpers are O(n²) (W2-F40, W3-F71).

### 3.5 The run-state block is not injection-safe

Markers interpolated inside the block are not neutralised (W1-F13) and the `String.replace`
replacement expands `$&`/`$$` in model-authored content (W3-F75). A board line containing
`[/run state]` truncates the next upsert's match.

### 3.6 The `bin/` boundary claim is wrong in three places

`AGENTS.md` §1 says the only loan is `exec`; the extension imports three `bin/` modules and
seven exports (W5-F55), reaches them by bypassing the package `exports` map (W5-F56), and the
contract document itself names `bin/` exports as host-facing surface (W5-F57). ADR-013's
300-line guard cap is dodged by moving code to a sibling file (W5-F58), and the host-side guard
violates ADR-013 rules 1 and 2 (W5-F59).

### 3.7 Documentation lags the removals

The #1261 run-state snapshot removal, the #1289 mechanical-fold deletion, the #928 projection
move and the #929 config-factory removal are still described in present tense across
`docs/host-consumer-contract.md`, `docs/architecture.md`, `docs/charts.md`,
`docs/requirements.md`, `docs/testing.md`, `docs/maintenance-policy.md` and five ADRs
(001, 002, 003, 006, 007, 014, 016, 019, 020 — none with a status note). See §5.

---

## 4. Decision-needed (needs a human call)

| # | Question | Options | Recommendation |
|---|---|---|---|
| 1 | **W1-F4** the two library tool-surface producers do not satisfy the assembly port contract (`tools/surface.js:148`, `scene-surface.js:165-181`, `assembly.js:507,665`) | (a) adapt in `assemblyPortBaseOptions` + give `createSceneSurface` a `definitions` accessor; (b) change `assembleToolSurface` to return a structured-compatible executor; (c) change the loop to positional | **(a)** — keeps the loop's public `executeTool` contract intact and fixes both producers |
| 2 | **W1-F28 / W3-F76** model-supplied regex compiled and run unbounded (two sites) | (a) bound pattern length + input size, reject nested quantifiers; (b) replace the regex path with a literal substring scan (drop model-supplied patterns); (c) run the match in a worker with a hard timeout | **(b)** — a JS regex cannot be given a hard time cap by bounding alone; if patterns must stay, (c) is the only real bound |
| 3 | **W1-F55** ADR-013 guard charter vs the textualized-tool-call heuristic that now gates `judge_done` | (a) add an ADR-013 amendment recording the exception; (b) revert the gate to advisory; (c) narrow the marker set to exact code-block tokens | **(a)** — the heuristic is load-bearing; the ADR is the authority that must record it |
| 4 | **W2-F34** ADR-003 is materially out of date with the shipped compaction contract | (a) append a status note and repoint the affected rows; (b) rewrite ADR-003; (c) leave it historical and add a "current compaction contract" section to the contract doc | **(a)** — matches the convention ADR-002/007/020/022 already use |
| 5 | **W3-F57** ADR-005 / ADR-016 contradict the shipped recall surface | (a) add a revision note naming `recall_read`/`recall_ask` as the opt-in successors; (b) leave the ADRs historical and point the rule files at the host contract; (c) rewrite both recall sections | **(a)** |
| 6 | **W5-F58** ADR-013's 300-line cap is **per file**; the guard family stays under it by moving code into `bin/final-guard-support.js` (295 + 450 + 751 lines). Whether the cap is meant to bound the file or the family is a policy question, not a proven violation | (a) amend ADR-013 to state the cap is per file and record why the guard family is allowed to span three files; (b) tighten the ADR to a family-level cap and merge/trim | **(a)** — the split is intentional and documented in-code; the ADR is what is missing |
| 7 | **W5-F59** the host-side final guard violates ADR-013 rules 1 and 2 (regex extraction over the draft, substring containment) | (a) make the host guard consume **structured `findings`** like the CLI guard (`bin/final-guard.js:158-166` does `capture.value === value` on a supplied value) and delete the prose regex; (b) record a charter amendment scoping the host guard out of ADR-013 | **(a)** — exact comparison alone is not enough while the value is still regex-extracted from prose |

---

## 5. Documentation drift (Wave 6, condensed)

**`docs/requirements.md` (+ CN)** — claims reconciliation with 0.39.2 while the package is
0.44.0; FR-3.4 says the strategy names are not selectable while FR-3.5 two rows later tells a
host to select `fold-statistical` (an internal contradiction; both mechanical strategies are
retired); FR-3.3 promises `protectedMessage` and a safe-truncation fallback
(retired #898 / 261201-07); FR-3.6 says `foldedPayload` is recorded on round records (stop-written
#1281); FR-4.1 publishes the config factories removed by #929; FR-4.2 says four required
`TranscriptStore` methods (six since #1270); FR-1.4 says "both providers" (one ships); the
`v0.9.0–v0.39.2` table drifted row-for-row between EN and CN.

**`docs/architecture.md` (+ CN)** — §5 invariant 3 still describes a safe-truncation fallback
that §3.3 of the same document says was deleted; §3.5 lists four required store methods and
omits the `.folds`/`.messages` sidecars; §3.4 publishes the removed config factories and
contradicts itself about the env provider; the `computeBudget` formula omits the
`toolDefinitionTokens` term in three documents; §4 points the "Module map" at `src/` when it is
in `README.md`; the CN copy carries a `rerun_cited` metric that no longer exists and lists the
legacy two-argument `executeTool` as supported.

**`docs/charts.md` (+ CN)** — the run-state snapshot channel is described as live throughout
(six sites); Mechanism 1 describes a six-layer pipeline with an `anchors` layer and a
`sliding-window.js` node that do not exist; a dangling `PRV --> ANT` mermaid edge; the
termination count says 10 (12); "recall / bounded-recall is retired" contradicts the live
ledger recall layer.

**`docs/host-consumer-contract.md` (+ CN)** — the `runToolLoop` whitelist omits `systemCatalog`
and carries a hand-copied count; `config.input` lists a retired `cacheStablePrefix`; the
`config.run` / `capabilities.ports` tables omit `recall` and `recallProvider`; "eighteen host
callbacks" is followed by 17 names; "nine leaves have no flat alias" lists nine of ten; the
Required store tier says two methods (six); the Event-channel section calls the channel
optional while its own lead says required; the suite-inventory rows describe the removed
optional groups; `engine-api.js` is said to export `projectTranscriptForDisplay` (it asserts
the opposite); §Fold summary structure describes `prependSummary` (removed #1027); three
sections still read `<runId>.state.json`; a duplicated heading at :5009/:5011; the §Run state
section contains a garbled sentence left by a deletion edit; the snapshot-cell-axes table cites
a test file that does not exist and two line numbers past EOF.

**`docs/testing.md` (+ CN)** — names three test files that do not exist; says Node `>=22` (it
is `>=22.5`); the E2E glob claim no longer matches the directory.

**`docs/maintenance-policy.md` (+ CN)** — three stale counts; says `0.3.x` has no `_cn` twin (it
does); says `docs/delivery/` does not exist (it does); `docs/soak.md` is a live doc with no EN
twin and no class.

**ADRs whose status banner covers spellings but not retirements** — 003 carries the 2026-10-29
"retired spelling" banner yet still calls `fold-statistical` the default for tool loops (retired
by 261130-02/#1289); the rest have no status note at all: 001 (env adapter retired, #929),
002 (recall + checkpoint, #36/#838/#1261), 006 (tool providers, 0.31 bundle),
007 (recall tool, #36/#896), 014 (port table, #926/#1261), 016 (recall reintroduced, #896),
019 (the whole run-state authority model, #1261), 020 (projection path, #928). CN twins also
miss the #1050/#1051 amendment in 005 and 008 and the whole revision note in 013.

**README module map** — omits `src/assembly-validators.js` and `src/board-budget.js`; still
names `fold-statistical`, `tools/providers`, and a run-state store channel.

---

## 6. Coverage and limits

- Every file in each wave's slice was assigned to at least three cold lenses plus
  verification-gap, standards-and-context and the cross-cluster seam reviewer; 53 lens runs
  returned, all with a `Checked:` line. `failed_layers`: none. `intent-alignment` was skipped
  in every wave (no intent file was supplied — this is a general defect audit, not a
  spec-conformance audit).
- `base_revision: NO_VCS` — there is no diff and no baseline, so every history-only check
  (deleted guard, reverted fix, blame, "was this true when written") is recorded as
  `Cannot verify from diff` with the settling check named.
- No tests, builds or gates were run during the audit (no-code review). Every finding is a
  live-code read; the ones that need runtime proof (probe timing, MCP server crash, concurrent
  fresh starts, case-insensitive volumes) are marked PLAUSIBLE with a settling check and are in
  `_bmad-output/deferred-work.md`.
- **Independent second opinion** (`copilot_cli`, readonly, `cp-2701020128-c48mhj`): sampled 20
  claims. Its three corrections that held up against live code were applied (W1-F1 reframed as
  dead code, W4-F50 rewritten as "never dispatched", §3.1 tool-surface consequence narrowed);
  three of its challenges were refuted by probe and the findings kept (W1-F3 — the wrapper still
  overwrites the per-call `request.maxTokens`, `provider-summarizer.js:267` vs
  `orchestrator.js:1924`; W5-F6 — a scan probe returns 4 rows for one run; §4 #2 — bounding a
  regex is not a time cap, so the recommendation was changed rather than the finding).
- Deferred (PLAUSIBLE, with settling checks): 7 items — the fresh-start occupancy check-then-act,
  the round-judge timeout asymmetry, the file-store dedup-cache stamp race, the case-sensitive
  reserved-prefix match, the `cancelUserTurn` check-then-act, `revokeGuard`'s non-atomic guard,
  and `lastFoldSummaryText` per-instance state.

---

## 7. Independent second opinion (copilot_cli, readonly, run `cp-2701020128-c48mhj`)

Sampled 20 claims (12 code anchors + 8 doc statements). Outcome after re-verifying every
challenge against live code:

**Applied (3)** — copilot was right:

| Report said | Correction |
|---|---|
| W1-F1 "discards the store boolean, refused write loses the row" | the store contract is `Promise<void>`; the wrapper returns `true` on every non-throwing path, so the two `if (!persisted)` branches are dead code. No data loss. |
| W4-F50 "runs the tools then never reads the results" | the dispatch block is guarded by `stopReason === "tool_use"`, so the tools are never dispatched at all; the run ends with a dangling `tool_use`. |
| §3.1 "every tool call returns `Unknown tool: [object Object]`" | two different incompatibilities: `assembleToolSurface` has the right `definitions` but a positional executor; `createSceneSurface` has a structured executor but returns `tools` instead of `definitions` (fails `validateAssemblyPort`). |
| §4 #2 recommendation "bound the regex" | a JS regex has no hard time cap; recommendation changed to "drop model-supplied patterns" (or run in a worker). |
| §4 #6 / #7 | #6 is a policy question about a **per-file** cap, not a proven violation; #7 needs structured `findings`, exact comparison alone is not enough while the value is still regex-extracted. |

**Refuted by probe (3)** — copilot was wrong, findings kept:

| Finding | Why it stands |
|---|---|
| W1-F3 | `createProviderSummarizer` builds `request.maxTokens = perCallMaxTokens` (`src/compact/provider-summarizer.js:267`, the rolling per-call output budget); the orchestrator wrapper spreads `{...request, maxTokens: summaryMaxTokens}` (`src/loop/orchestrator.js:1924`) — the `Math.min` is against the **run** maxTokens, not against `request.maxTokens`, so the per-call budget is still overwritten. |
| W5-F6 | Probe: a directory holding `<runId>.jsonl` plus `.events.jsonl` / `.folds.jsonl` / `.messages.jsonl` yields **4 rows** from `scanSessions` (the filter is `endsWith(".jsonl")` and `belongsToCwd` matches the prefixed sidecar ids). |
| §5 FR-3.4/3.5 · ADR-003 | FR-3.4 and FR-3.5 contradict each other in the same table; ADR-003's banner covers retired *spellings* only, not the retired strategy lineage. |

Copilot's own answer to "what would a static audit most likely have missed": concurrency/cancel/
crash interleavings between multi-channel writes and tool side effects, and TOCTOU / partial
commit / replay issues that need multi-process fault injection to verify — which matches the
seven deferred PLAUSIBLE items in `_bmad-output/deferred-work.md`.
