<!-- doc-version: 0.24.0 -->
# Host upgrade guide: 0.24.0
> Chinese version: [host-upgrade-guide-0.24.0_cn.md](host-upgrade-guide-0.24.0_cn.md).

> **Historical note (261214).** This guide was written for the release named in its title. The `npm run check:*` commands it quotes were repository gates that have since been deleted (issues #961 / #967 / #968): today `npm test` is the only automated criterion in this repository.

**This is the "the runtime stops guessing on your behalf" release.** 0.23.0 changed *where the body of a
run lives*; 0.24.0 changes *what the engine tells you about its own work*: the state file now says how much
of its own compaction ledger it kept, the two persistence-failure exits carry the **same keys with the same
value types**, and the tool outputs that used to be silently wrong (or silently rewritten) now say what
actually happened. Nothing is removed, nothing is renamed, no store method signature moved, and the
runtime still has **zero** npm dependencies.

**Three of the changes are additive information; the tool-output ones are model-visible text.** Nothing here breaks a host
that compiles today — but a host that asserts on tool output text, or that reads `err.unpersisted` /
`err.cause` by guessing, will *see* the difference, and it should: those reads are now well-defined instead
of "works if you read the source". If a section below is not your code path, it is a no-op for you;
`CHANGELOG.md` stays the complete list.

## 1. Change summary

| Change | Do you have to act |
| --- | --- |
| `<runId>.state.json` reports `deterministic.compactionStatsWindow = { limit, dropped, total }` (§2) | no — additive; old files simply do not have it |
| `checkpoint_failed` now carries `cause` / `errorCode` / `unpersisted`, same names **and same value types** as `persistence_failed` (§3) | no — but stop parsing `message` strings, and re-check any `Array.isArray` / `err.cause.message` probe |
| `tree` on a non-root target: the first line is the **relative path**, not the basename (§4) | yes, if you compare tool output text or replay it |
| `readFile` now emits `[参数校正：…]` when it rewrote your arguments and `[已到末尾：…]` instead of an empty string (§5) | yes, if you assert on `readFile` output |
| `rg` / `grep` / `searchText`: a search root that does not exist is an **error text**, not `（无命中）`; the `rg`/`grep` deprecation line names *your* mode (§6) | yes, if you compare tool output text |
| The tarball now ships `test/helpers/tmp.js`; three gate-side changes landed (§7) | no — packaging and gates only |
| `finalGuard` now receives 10 additive facts (`cwd`, `runId`, `filesWritten`, `toolStats`, `taskBrief`, `selfReport`, `usage`, `elapsedMs`, `attempt`, `guardBudget`) next to the original 7 keys (§8) | no — additive; act only if you were re-parsing `messages` or guessing from `finalText` |
| New `deliverables` option + payload key `fileWrites`: host-declared machine criteria, checked before **every** guard call; a failing criterion turns a guard's `accept` into `unverified` / `deliverables_failed` (§9) | no — opt-in; act if your guard does its own disk checks today |
| The machine criteria now count under **every** guard verdict: `skip` + all passing ⇒ `verified` / `reason: "machine_only"` (exit **0** instead of **4**), `skip` or guard error + any failing ⇒ `unverified` / `deliverables_failed` (exit **2**) (§10) | yes, if you treat `verified` as "the guard judged it" — read `reason === "machine_only"` before trusting one |
| New `finalGuardExtend` option (**default `false`**): a `revise` on `max_rounds_cap` / `continuation_exhausted` buys at most one more round per run; `stall` never extends (§11) | no — opt-in, and off by default keeps every budget-type stop byte-for-byte as in 0.23.0 |
| A **truncated tool-call round** no longer loses its final text: the forced wrap-up settles the pending `tool_use` first, so those runs end `continuation_exhausted` (CLI exit **4**) instead of `failed` / `invalid_messages` (exit **1**) (§12) | yes, if you treat `failed` / exit 1 as "retryable" |
| `foldMessageRows` is exported from the package root, and `resume` folds `store.load()` once more: a store whose `load()` returns the on-disk rows no longer loses the tool pairing (§13) | no — act only if your own `load()` returns the on-disk rows, and then fold it |
| A **resumed** run now carries one engine control message saying it was resumed, which `tool_use` calls had no result, and "verify before acting" (§14) | yes, if you diff `messages` / count transcript rows or input tokens on resumed runs |
| Streaming thinking is read from `delta.reasoning_content` **and** the aliases `delta.reasoning` (string **or** `{ content }`) and `delta.reasoning_text`, one field per chunk — so runs whose relay names the thinking field differently stop losing **100%** of it (§15) | yes, if you render reasoning or assert on an assistant message's block types: a `reasoning` block now appears where only `text` used to |
| The **CLI** now wires the engine's retryable **stream** silence deadlines (`firstByteTimeoutMs` / `streamIdleTimeoutMs` = `⌊--idle-timeout × 3/4⌋`), so a silent `--stream` run ends `failed` / `errorCode: "timeout"` after the retries are exhausted instead of `aborted`; the non-streaming deadline stays legacy and non-streaming silence is unchanged (§16) | yes, if you treat `aborted` as "the provider went silent", or if you script the CLI and assert on the terminal reason |

The one-line version: **the facts you used to infer are now written down.** The engine did not change what
it *does*; it changed what it *says* — in the state file, in the error objects, and in the tool outputs the
model reads.

## 2. `<runId>.state.json` now reports its own compaction window

**Symptom.** `deterministic.compactionStats` in `<runId>.state.json` has always been a **tail**: the state
file keeps only the last `COMPACTION_STATS_STATE_LIMIT` (`src/compact/pipeline.js`) entries — value `32` —
because the file has a size budget. The field name said nothing about that, so a host that counted
compaction savings by reading the state file was reading a truncated ledger on exactly the long runs where
counting matters — and could not tell "there were 30" from "there were 300".

**What is new.** `compactionStatsWindow` (`src/run-state.js`) is written next to the array:

| Field | Meaning |
| --- | --- |
| `limit` | how many entries the window holds (still `32`; the size budget did not move) |
| `dropped` | how many entries were dropped (`max(0, total − limit)`) |
| `total` | how many entries this run actually produced |

So `total > limit` (⇔ `dropped > 0`) means "what you are holding is a tail". `dropped === total − limit`
holds whenever `dropped > 0`, and `dropped === 0` otherwise.

**Three boundaries worth knowing.**

- **It only appears when `total > 0`.** A run with no compaction statistics has nothing to truncate, so the
  key is absent rather than a row of zeros — absence is not ambiguity here.
- **The second truncation keeps the books honest.** When the serialized state still exceeds
  `RUN_STATE_MAX_SERIALIZED_BYTES` (`src/run-state.js`) — 64 KiB — the array is cut again to
  `COMPACTION_STATS_SERIALIZED_LIMIT` (`src/run-state.js`) — 8 entries — and the window is rewritten with
  `limit: 8` and a recomputed `dropped`/`total`. You will never see "8 entries, ledger says 32".
- **The run's return value is still the full list.** `runToolLoop`'s `compactionStats` was never truncated
  and is not now; only the state file is.

**Reading old files.** `validateRunState` (`src/run-state.js`) accepts a state file **without** the field
(it is not a bad file), and only rejects a file that *has* it with a broken shape. Old ledgers validate and
resume exactly as before — measured in this release's tests, not assumed.

**Fix.** Nothing to fix. If you were compensating for the truncation by re-reading the transcript or by
counting `compaction` events, you can read `compactionStatsWindow.total` instead — and if you want to know
whether you have the whole ledger, compare `dropped` with `0`.

## 3. `checkpoint_failed` and `persistence_failed` now match — in names *and* value types

**Symptom.** One underlying failure (a run-snapshot write failing) has two exits. The one at the end of a
run, `persistence_failed`, carried the root cause and the list of what was not persisted; the one at a tool
call site, `checkpoint_failed`, carried only `operation` / `persistence` / `persistenceError` plus its own
`phase` / `sideEffect`. A host that sorts "can I resume?" from "do I replay?" had to parse the latter's
`message` string — the exact anti-pattern issue #176 was opened to kill.

**What is new.** Both exits now carry all three fields, and — this is the part to read twice — **with the
same value types**:

| Field | Type | What it is |
| --- | --- | --- |
| `cause` | **`Error` object** (not a string) | the underlying failure; on `checkpoint_failed` it is the deepest link of the chain, i.e. the error the store itself threw |
| `errorCode` | **string** | same classification as `termination.errorCode`, produced by `terminationErrorCodeForError` (`src/loop/termination.js`): the root cause's own `code`, or `"unknown"` |
| `unpersisted` | **raw array** | the same shape `persistence_failed` has always had (`errorLedger.toUnpersisted()`), so `err.unpersisted.length` reads the same on both |

The tool-call-site helper in 0.24.0 was `assertSnapshotPersisted`; current tool-result journaling uses
`journalToolResult` (`src/loop/orchestrator.js`).
`makePersistenceFailure` (`src/loop/orchestrator.js`) writes the run-end side. Both write all three
**unconditionally**, and both put `cause` in through `KitError`'s `{ cause }` option, so on both exits
`cause` is a **non-enumerable** own property — `Object.keys(err)` and `{ ...err }` agree.

**What did *not* change.** Error codes, the `phase` / `sideEffect` semantics, the fail-closed early-exit
conditions and the public export surface are untouched. The `{ count, items }` projection stays where it
belongs — `deterministic.errors.unpersisted` inside `<runId>.state.json`. It is **not** used for error
objects; there is exactly one shape per place.

**How to tell whether you are affected.** Grep your host for `err.message.includes(` near
`checkpoint_failed` / `persistence_failed`, for `typeof err.cause === "string"`, and for
`err.unpersisted.count`. The first two are now unnecessary (and the second is now *wrong*); the third was
always wrong on the error object.

**Fix.** `Array.isArray(err.unpersisted)`, `err.cause.message` / `err.cause.code`, `err.errorCode`. If you
were string-matching to decide "retry or replay", switch to `errorCode` — it is the same classification the
engine's own termination payload uses, so one reader covers both.

## 4. `tree` on a non-root target now prints a replayable relative path

**Symptom.** The root label was fixed in 0.23.0 (`tree` on the working-directory root always prints `./`,
however you spelled the path). A **non-root** target still went through `path.basename`, so
`tree { path: "nested/sub" }` printed `sub/` on its first line. That looks replayable and is not: two
directories named `sub` under different parents print the same first line, and an absolute input throws the
whole parent chain away.

**What is new.** The first line is `displayName` (`src/tools/file-tools.js`) — the path **relative to the
tool's working directory** — so `nested/sub/` for the call above. Copy that line back into `path` (minus the
trailing slash) and you get the same tree. The root case is unchanged (`./`), and so are entries, depth /
entry-cap markers and the skip account.

**How to tell.** If you parse `tree` output, look for code that treats the first line as a directory *name*
(e.g. `lines[0].replace("/", "")` then `path.join(someParent, name)`). That now produces a doubled path.

**Fix.** Use the first line as `path` verbatim, or stop parsing it — it is a label, and its only contract is
"feeding it back gets you the same tree".

## 5. `readFile` says when it rewrote your arguments, and no longer answers "nothing" at EOF

**Symptom.** Two silent behaviours, both of which made the model's view of the file wrong:

- `offset: "120"` (a numeric string) was treated as non-numeric and fell back to `0`; `offset: -5` was
  clamped to `0`; `limit: 1.9` was floored; an out-of-range `max_bytes` fell back to the default. Four
  rewrites you could not read out of the output — and since the fallbacks happened to equal the defaults,
  "I changed it" and "you asked for it" were byte-identical.
- An `offset` past the end of the file returned an **empty string**, which is indistinguishable from "the
  file is empty".

**What is new.** `toolMarker` (`src/tools/file-tools.js`) now renders two markers on the read path:

- `[参数校正：<original> … 已按 <effective> 处理；…重传 readFile 并传整数 <names>]` — emitted only when
  something was actually rewritten, and it reports the original value as a JSON literal (so a numeric string
  and a number are distinguishable), the effective value, and how to re-send it.
- `[已到末尾：offset=<N> 越过文件末尾（共 <total> 行，最后一行 offset=<last>），本次无新内容]` — emitted
  instead of the empty string.

**Semantics did not change.** Normalisation and clamping produce exactly the same values as before; the
markers only report. The contract suite carries the reverse control: a normal call must contain **neither**
marker.

**Fix.** If you assert on `readFile` output, either ignore the trailing marker lines or pass integers. Do
not "fix" a marker by stripping it before showing the file to the model — the marker is the only signal that
the text you are showing is not the slice that was asked for.

## 6. `rg` / `grep`: a missing search root is an error, and the deprecation line names your mode

**Two separate text changes, same family: the output used to be silently wrong.**

**6a. A search root that does not exist is no longer `（无命中）`.** `searchText` / `rg` / `grep` on
`path: "nope"` used to answer "no matches", which the model reads as "this repository does not contain it" —
a false negative with no error signal (`metadata.searchFiles = 0` only reaches the transcript, never the
wire). `searchRootError` (`src/tools/file-tools.js`) now checks the caller's own root *after* the read
boundary check (an out-of-jail path must not learn whether it exists) and returns an error **text** — same
channel as the jail denial and the invalid-regex result, still not a throw:

- root missing (or `ENOTDIR`): `错误：路径不存在：<path>（相对路径按工具根目录解析；先用 tree 确认要搜的目录是否存在）`
- root unreadable (any other code): `错误：读不到 <path>（<code>）：先用 tree 确认这个路径可读`

The three cases stay strictly separated: root exists but nothing matched is still `（无命中）`; `path`
pointing at a **file** still searches just that file.

**6b. The `rg` / `grep` deprecation line now names the mode your call actually used.** The line used to say
`请改用 searchText with mode="regex"` unconditionally — including for `rg { is_regex: false }`, whose
semantics are **literal**. `literal` does not interpret metacharacters and `regex` does, so following that
advice on `a.b` / `\d+` / `(x)` silently changed the match set. Since `searchText.mode` is required with no
default, that line is the model's only migration hint. `withDeprecation` (`src/tools/file-tools.js`) now
builds it from `toolMarker` (`src/tools/file-tools.js`) using the values of *this* call:

- `rg` → the mode its alias mapping really used (`literal` for `is_regex: false`, `regex` otherwise);
- `grep` → `regex` by default (it is `grep -E`), `literal` for `is_regex: false` (that is `grep -F`);
- `name_pattern` is only mentioned when this call actually passed `glob`.

**Fix.** If you compare tool output text byte-for-byte, re-baseline those two lines: they are deliberately
different, and the new ones are the true ones. If you were using `（无命中）` as a "path probably wrong"
signal, you now get an actual error text — treat it as one.

## 7. Packaging and gates (no runtime change)

**7a. `package.json`'s `files` now includes `test/helpers/tmp.js`.** The packaged contract suites
(`test/contract/file-tools.js` / `skills-loader.js`, re-exported as `erix-agent/contract-tests`) now import
`../helpers/tmp.js`, so without that file a host running the shipped suites gets
`ERR_MODULE_NOT_FOUND`. The tarball is otherwise unchanged in shape; `README` / `README_cn`'s `files` fence
follows `package.json` verbatim.

**7b. `npm run check:types -- --with-tools` baseline is 153** — `BASELINE_WITH_TOOLS` (`scripts/type-check-ratchet.mjs`);  <!-- deleted 261214: check:* gates removed (#961/#967/#968); use `npm test` -->
the package-root entry is 117, and the union is `117 + 20 + 16` over 31 files. `src/tools/file-tools.js` is down to 20
errors from 27 — the tree/marker narrowing and the read-side honesty work (the `editDiffTruncated` cause joining that
union) knocked them out as a side effect; no error was suppressed to reach the number.

**7c. `node scripts/docs-drift-check.mjs --self-test` is decoupled from this machine's local task archive**  <!-- deleted 261214: check:* gates removed (#961/#967/#968); use `npm test` -->
(`docs/tasks/`, untracked and never committed). Its tree-shape cases now run against a synthetic fixture
instead of counting real local archives, so the same commit is green on a fresh clone / CI / a machine whose
local archive (`docs/tasks/`, never committed) is empty. CI therefore runs it as a **blocking** step (the
`continue-on-error` it used to carry is gone).

**7d. The test-hygiene guard is blocking.** `npm run check:tests` now **fails** on any `mkdtemp` /  <!-- deleted 261214: check:* gates removed (#961/#967/#968); use `npm test` -->
`mkdtempSync` call in `test/**` outside `test/helpers/tmp.js` (the shared helper is
`makeTmp` (`test/helpers/tmp.js`)), instead of printing a hint. A per-line exemption exists
(`test-hygiene-exempt: <reason>` on the call line or the line above, with a mandatory reason); the tree
currently has zero exemptions. This is repository hygiene — it never runs in your host.

## 8. `finalGuard` now receives the run's facts, not just the transcript (issue #386)

**Symptom.** The guard callback is the only *toothed* check the engine has — it can turn a
claim into `verified`, or force a `revise` and, at the retry limit, replace the terminal
reason with `final_guard_unverified`. Yet its payload carried exactly seven keys
(`finalText`, `findings`, `messages`, `round`, `rounds`, `signal`, `termination`). None of
the facts an acceptance decision needs — which files were written, which tools ran and how
often they failed, what the task actually was, what the model claimed, how much the run
cost, which guard attempt this is — were in it. So a host either re-parsed `messages` (611
bytes on a toy run, tens of KB to MB on a real one) or graded the answer on `finalText`.

**What is new.** Ten additive keys, each written only when the engine can actually read that
fact (absence = "not probed", never `null`/`0`/`""`):

| Key | What it gives you | Bound |
|---|---|---|
| `cwd` | the host's `cwd`, verbatim — new option `runToolLoop({ cwd })`, passed through only | none |
| `runId` | the host's `runId`, verbatim | none |
| `filesWritten` | `[{ path, round }]` — write-tool calls this run recorded | last 50 (`filesWrittenTruncated`) |
| `toolStats` | `{ [toolName]: { calls, failures } }` as a **plain object** | top 40 (`toolStatsTruncated`) |
| `taskBrief` | the brief the judge and wrap-up saw | 2000 code points (`taskBriefTruncated`) |
| `selfReport` | the model's last **normalized** wrap-up: `{ done, summary, output, findings }` | `summary`/`output` 2000 each |
| `usage` | run-cumulative usage | none |
| `elapsedMs` | wall-clock ms since the loop started | none |
| `attempt` | which guard call this is, 1-based, monotonic across `revise` | none |
| `guardBudget` | the `finalGuardMaxRetries` in force | none |

The full table, the truncation markers, and the absence semantics live in the contract:
`### The `finalGuard` payload: 7 contract keys plus 10 additive facts (issue #386)`
(`docs/host-consumer-contract.md`).

**How to use it for machine-checkable acceptance.** Three shapes that used to be impossible:

1. **File-or-nothing.** Accept only when the deliverable exists *and* its content matches —
   `fs.statSync(path.join(payload.cwd, expected))` — and use `payload.filesWritten` to tell
   "the model never even tried to write" apart from "it wrote the wrong thing". `attempt`
   then tells you whether you are looking at the first claim or a post-`revise` retry.
2. **Claim-versus-evidence.** `payload.selfReport.findings` is the *same object* as
   `payload.findings`: every declared `label -> value` the model claims can be diffed against
   a value you computed yourself. If the envelope declared nothing, both keys are absent —
   that is "the model skipped the declaration step", which is not "nothing to verify".
3. **Cost and retry accounting.** `payload.usage` + `payload.elapsedMs` + `payload.attempt`
   let a host log the price of each guard round trip (each `revise` is one more model round
   trip) without instrumenting the provider, and `payload.toolStats` gives the failure ratio
   per tool for a "the run was thrashing" signal.

**Three traps this release does not remove — read them before you trust the keys.**

- **`finalText` is still not evidence.** A guard that accepts when `finalText` is non-empty
  returns `verified` for a run whose deliverable does not exist. The probe ships that
  counter-example as a scenario (`S6`), next to the disk-checking guard that catches the same
  lying script at `attempt: 1` and remediates it at `attempt: 2`.
- **`filesWritten[].path` is a 40-code-point prefix of a summarized argument, with no
  truncation marker.** It comes from the judge timeline (`summarizeArgument`
  (`src/reflection/judge.js`)), so long paths are silently shortened. Use it as a hint; the
  authoritative path is the tool result in `messages` or the file you stat under `cwd`.
- **`cwd` is never interpreted by the engine.** No `chdir`, no existence check, no path
  joins — it is a pass-through so that *your* guard does not have to be told the directory
  out of band. A non-string value throws `TypeError: cwd must be a string`.

**Verify it without spending a token.** `node scripts/final-guard-probe.mjs` (also
`npm run check:final-guard-probe`) drives the whole surface with a scripted fake provider:  <!-- deleted 261214: check:* gates removed (#961/#967/#968); use `npm test` -->
payload keys and per-key bytes, fake-completion → `revise` → remediation, retry exhaustion,
guard throw, guard timeout, the rubber-stamp trap, and the overhead bound (30 rounds × 4 KB
tool output: `messages` 257,618 B vs additive keys 2,242 B = **0.87%**, budget < 2%). Every
scenario **asserts**; the process exits non-zero if the semantics move.

**Do you have to act?** No. The seven original keys keep their names, types, order, and
values; the verdict semantics (`accept` / `skip` / `revise` / retry limit / fail-closed) are
untouched. If you were re-parsing `messages` to recover any of the facts above, you can
delete that code — that is the point of the slice.

## 9. Build `accept` on disk facts: `deliverables` + `fileWrites` (issue #386 slice 2, #388)

**Symptom.** §8 handed the guard the run's facts, but the engine still had no opinion about
them: a guard that accepts whenever `finalText.trim() !== ""` keeps returning `verified` for a
run whose deliverable does not exist. Facts without a gate are an invitation, not a check.

**What is new.** Two additions, both purely additive:

1. **`fileWrites`** (issue #388) — the payload's raw-path companion to `filesWritten`:

   | Key | Value | Safe to `stat()`? |
   |---|---|---|
   | `filesWritten` | `[{ path, round }]`, `path` = the judge timeline's `summarizeArgument` output — **40 code points, no truncation marker** | **no**: a long path is silently cut, so `existsSync()` on it fails for a run that did write the file |
   | `fileWrites` | `[{ path, round, tool }]`, `path` = the verbatim `tool_use.input[pathKey]` value | **yes** — this is the key a criterion must read |

   Both are capped by the **same** constant (`FILE_LEDGER_LIMIT`, 50 entries, newest kept) and
   both carry a truncation marker (`filesWrittenTruncated` / `fileWritesTruncated`). Use
   `filesWritten` when you want a human-readable hint; use `fileWrites` when the answer must
   be exact.

2. **`deliverables`** — the host declares what "delivered" means, the engine decides when it
   is checked and what a failure costs:

   ```js
   runToolLoop({
     // … your usual options …
     deliverables: [{
       name: "report",
       // `facts` is the payload the guard is about to receive (attempt/rounds/cwd/fileWrites/…).
       check: ({ cwd, fileWrites }) => {
         const target = path.join(cwd, "report.md");
         const wrote = fileWrites.some((write) => write.path === target);
         return { ok: wrote && fs.existsSync(target), detail: wrote ? "missing on disk" : "never written" };
       },
     }],
   });
   ```

   At most 20 criteria, `{ name: string, check: function }`, unique names, `TypeError`
   otherwise. `check` may be async. Two fail-closed rules: **a throw is `ok:false` +
   `detail:"threw"`, and exceeding `finalGuardTimeoutMs` is `ok:false` + `detail:"timeout"`**
   — a broken or hanging criterion blocks, it never passes. Returning anything that is not
   `true` / `false` / `{ ok: boolean }` is `ok:false` + `detail:"invalid_result"`, so
   `return "ok"` cannot be mistaken for a pass.

**The gate.** Criteria are re-checked **before every guard call** (so a `revise` →
remediation → second attempt really can reach `verified`), and when any criterion fails a
guard's `accept` yields `verification.status === "unverified"` with
`reason: "deliverables_failed"`. That is the whole point: machine evidence outranks the
guard's opinion. `termination.reason` is **not** rewritten (no new stop reason, and
`final_guard_unverified` keeps its meaning), non-continuable stops still degrade to
`non_continuable`, and `verification.metrics` gains `deliverables_checked` /
`deliverables_failed` next to the five existing counters.

**Zero regression when undeclared.** Omit `deliverables` (or pass `[]`) and nothing changes:
no payload key, no metric key, no event field, no verdict. The regression anchor in
`test/loop-deliverables.test.js` compares `verification`, `verification.metrics`, and the
payload key set byte-for-byte against the pre-slice behaviour.

**CLI.** `erix chat --require-deliverable [<path>]` is **off by default**, so the exit-code
promise (`0` verified / `2` unverified / `3` error / `4` skipped) is unchanged unless you ask
for it. It is repeatable and carries **two semantics** (issue #391) — pick by *whether you
give it a path*, not by "how strict you feel":

- **bare** (`--require-deliverable`) — "every path this run **declared it wrote** must still
  exist on disk" (`createDeliverableChecks`, reads `fileWrites`). A run that declared nothing
  passes vacuously, so this says "did not lie", not "did the work".
- **with a path** (`--require-deliverable report.md`, or `--require-deliverable=report.md`;
  repeatable) — "**these files this task demanded** must exist on disk"
  (`createNamedDeliverableChecks`, one criterion per path, relative paths resolved against
  `cwd`). A model that called no tool at all still fails. "This task must deliver
  `report.md`" can only be expressed this way. Up to 20 criteria in total
  (`DELIVERABLES_LIMIT`), names unique, `bad_params` / `exit 1` otherwise.

Three things changed in issue #391 (host adoption):

- **It must be used together with `--final-guard`** (or `ERIX_FINAL_GUARD=1`). The criterion is
a *gate on the guard's `accept`*; with no guard there is no gate, so `--require-deliverable`
alone used to be a silent no-op. It is now a **usage error** (`exit 1`, the message names both
flags and the reason). That one combination changes behaviour: `exit 4` → `exit 1`.
- **The run's working directory is now wired**: `erix chat --cwd <dir>` (default: the process
working directory, must be an existing directory or it is a usage error). `cwd` is the value
the `deliverables` / `finalGuard` payload carries, so the recipe above (`path.join(cwd, …)`)
works out of the box. `erix repl` passes the process working directory; `erix_run` passes its
own required `cwd` parameter.
- **Named paths are a host parameter, not a predicate.** The pi extension exposes
`deliverablePaths: string[]` next to `requireDeliverable: true`, and neither the CLI nor the
extension accepts a host-supplied `check` function (a function cannot cross the extension/tool
boundary safely). Both spellings share one implementation: `bin/final-guard.js`.

**Host-side `cwd` (issue #391).** `runToolLoop({ cwd })` has existed since §8 as a pure
pass-through. What was missing was *the hosts using it*: the CLI, the REPL and the `erix_run`
extension all built their options without `cwd`, so §9's criterion received `undefined` and
`path.join(undefined, "report.md")` threw on every accept — a permanent
`unverified:deliverables_failed` that looked like "the deliverable is missing". If you copied
§9 into your own host and it never verified, check that you pass `cwd`; the engine never
fills it in for you.

**Do you have to act?** No, but if your guard currently does its own disk checking, move that
check into `deliverables` and let the engine enforce it: then a future guard rewrite cannot
silently turn the check back into a rubber stamp.

## 10. Machine criteria count under every guard verdict (issue #392)

**Symptom.** §9's gate only fired on the guard's `accept` branch. `erix chat … --final-guard
--require-deliverable` on a run whose deliverable **really is on disk** ended with exit code
**4**: the CLI's provenance guard has no archived capture to compare against, answers
`{ action: "skip", reason: "no_capture_evidence" }`, and the engine threw the machine
verdict away — `verification` stayed `skipped`, so `exitCodeForVerification` mapped it to 4.
The same hole ran the other way too: a **failing** criterion under `skip` also reported
`skipped`, i.e. the status said "nobody checked" while the machine had said "it did not
pass". Measured on one machine: of 9 recorded real runs, `verification` was `skipped` in all
of them and `verified` in none — so any host that wired a guard could never earn `verified`.

**What is new.** `skip` means "this guard could not check", never "the deliverable was not
delivered", so the machine verdict now outranks it — in both directions. The whole table
applies **only** when you declared `deliverables`:

| Guard verdict | Criteria | `verification` |
|---|---|---|
| `accept` | all passing | `verified` (unchanged) |
| `accept` | any failing | `unverified` / `deliverables_failed` (unchanged) |
| `skip` | **any failing** | **`unverified` / `deliverables_failed`** |
| `skip` | **all passing** | **`verified` + `reason: "machine_only"`** |
| error / timeout | **any failing** | **`unverified` / `deliverables_failed`** |
| error / timeout | all passing | **`error` (deliberately kept)** |
| not declared | any | byte-for-byte as before |

**What it means for exit codes.** A run that declares criteria and whose guard skips now
exits **0** when the criteria pass (it used to exit **4**) and **2** when they fail (it used
to exit **4**). Measured on this machine before/after: `4` / `4` → `0` / `2` for that pair of
runs. That is the point of the change, and it is the one line to put in your own release
notes if you shell out to `erix chat --require-deliverable`.

**The old behaviour contradicted itself.** The failing half used to exit **4** ("nobody
checked") while the run's own metrics said `deliverables_failed: 1`, and the final answer was
printed under the plain `=== 终稿 ===` title instead of `=== 终稿（未核验，不可信） ===`. If
you had wired a CI gate on the exit code, it was reading "not verified" for a run the engine
had already judged — and reading the same "not verified" for a run whose criteria **passed**.

**If you never declared `deliverables`, nothing here applies to you.** No criteria means no
machine verdict, so a guard `skip` still ends `skipped` and the CLI still exits **4** — that
is the class the engine's own release smoke belongs to (`npm run check:release` runs a  <!-- deleted 261214: check:* gates removed (#961/#967/#968); use `npm test` -->
`chat` without criteria and asserts exit **4**). This section is opt-in all the way down.

**`machine_only` is not "the guard verified it".** It is the engine accepting the run **on
your own criteria** while the guard declined to judge. `metrics.deliverables_machine_only`
(that cell only) is the aggregate form, and `metrics.verified` deliberately does not move
there — it still counts guard `accept` verdicts. If your policy requires the guard itself to
have passed, treat `reason === "machine_only"` as "my guard skipped: tighten the criteria or
the guard".

**Why a guard error with passing criteria stays `error`.** A guard that throws or times out is
an **infrastructure failure**, not a verdict. Upgrading it to `verified: machine_only` would
let one machine criterion paper over a run whose guard face never ran: you would read "at
least the machine checked it" and never notice the callback that has been broken since
yesterday. The asymmetry is intentional — "the machine says no" is a decided answer and still
wins (`unverified`), while "the guard is broken" is not.

**Do you have to act?** Only if you read `verified` as "the guard judged it". In that case add
one branch: `if (verification.status === "verified" && verification.reason === "machine_only")`
→ your own policy decision. Everything else is additive: `termination.reason` gains nothing,
`exitCodeForVerification` is untouched, and omitting `deliverables` leaves every cell
byte-for-byte as it was.

## 11. Budget-type stops can buy one more round: `finalGuardExtend` (issue #386 slice 3)

**Symptom.** A run whose `maxRounds` budget runs out while the model is still calling tools
ends `max_rounds_cap` → `verification: { status: "unverified", reason: "non_continuable" }`.
The guard saw exactly what was missing and answered `revise`, and nothing happened: on the
three non-continuable reasons the engine had no continuation to spend (§8's `E4` cell).

**What is new.** One option, **off by default**:

```js
runToolLoop({ finalGuardExtend: true, /* … your usual options … */ });
```

With it on, a `revise` verdict on `max_rounds_cap` / `continuation_exhausted` borrows the
engine's **existing** mid-run extension mechanism — `extensionAllowed`
(`src/reflection/governor.js`), applied by `applyGovernorExtension`
(`src/loop/orchestrator.js`) — for **at most one extra round per run**, and then the loop
resumes. `stall` is **never** extended — a stall *is* "no progress", so granting it rounds
only burns budget. The remaining conditions: your opt-in, a `revise` verdict (never `accept`
/ `skip` / guard error), extension headroom from the **same** counters the mid-run extension
reads, and no budget already breached (last real API input over `context.budgetTokens`, or
the per-round aggregate output budget having archived/stubbed a result in this run).

**What you will see.** A `{ type: "final_guard_extend", round, from_max_rounds,
to_max_rounds, guard_extension: true }` event and `verification.metrics.guard_extensions: 1`
— both **only** when a bridge actually ran, so an opted-out (or opted-in but never bridged)
run keeps today's `verification` / `metrics` byte for byte. The quota lives in run state
(`deterministic.guardExtension.used`, restored by `src/loop/resume-manager.js`) and is **not**
reset by resume, so "run → crash → resume" cannot mint a second one. `termination.reason`
values are unchanged, and a bridged run may carry `forcedFinal: true`: the forced wrap-up of
the first stop did run, then the loop continued.

**Do you have to act?** No. Leave `finalGuardExtend` alone and every budget-type stop behaves
byte-for-byte as in 0.23.0. Turn it on only when your guard's `revise` messages are specific
enough that one more round plausibly closes the gap — that is the only thing the bridge buys.

## 12. A truncated tool-call round no longer loses its final text (issue #394)

**Symptom.** A **truncated tool-call round** — the provider answered `max_tokens` (OpenAI
`finish_reason: "length"`) *and* the response carried a `tool_calls` / `tool_use` block — leaves the
last message as an `assistant` holding a `tool_use` with no `tool_result`, because the tool branch
only runs on `stopReason === "tool_use"`. When the continuation budget then runs out, the engine's
forced wrap-up pushed its `【强制收尾】` instruction **before** validating the message order, and the
only shape that validation tolerates in that mode is "the dangling `tool_use` is the very last
message". So the validation threw `invalid_messages`, `runToolLoop` rejected with
`termination: { reason: "failed", errorCode: "invalid_messages" }`, and the **final text was lost** —
the wrap-up request was never sent. Nothing had to be switched on: this reproduced with the defaults
(`finalGuard` off).

**What is new.** Every engine-written user control message is now preceded by the same repair —
`answerPendingTailToolUses` (`src/loop/pending-tool-result.js`) — which closes a pending trailing
`tool_use` with **one** engine-written `tool_result` (`is_error: true`, content
`PENDING_TOOL_RESULT_TEXT` (`src/loop/pending-tool-result.js`), starting with the `[erix]` marker)
before the instruction goes in. Three injection points share that one implementation: the forced
wrap-up (`forceFinalIfNeeded` (`src/loop/termination.js`)), the mid-run extension and the guard
bridge (`applyGovernorExtension` (`src/loop/orchestrator.js`)), and the post-stop `revise`
continuation message.

**Behaviour change (this is the part to act on).** The same script that used to end `failed` /
`invalid_messages` — CLI exit code **1**, no final text — now finishes normally:
`termination: { reason: "continuation_exhausted", forcedFinal: true }`, `finalText` populated, and
CLI exit code **4** (verification is still `skipped` / `no_final_guard` when no guard is configured;
`exitCodeForVerification` (`bin/cli.js`) is unchanged). Measured on a real `erix chat` subprocess
against a scripted upstream: **1 → 4**, and the upstream went from 4 requests to 5 (the wrap-up
request used to never happen). The run also gains one `tool_result` in `messages` and one
`:control:` transcript row. If your host branches on `termination.reason === "failed"` or on exit
code 1 to decide "retryable", re-read those runs: they now finish, so key the retry policy on
`continuation_exhausted` / `truncated` instead.

**The injected `tool_result` is not an executed call.** It states a fact ("this call never ran"), so
the call is **not** executed and the model may re-issue it. A tail whose `tool_use` ids cannot be
read is **not** settled: it keeps reporting today's `invalid_messages` instead of gaining a third
fallback.

**Do you have to act?** Only for that `failed` branch. Nothing else moved: no new option, no new
export, no new termination reason, no new error code, and the strict message-order rule
(`allowPendingToolUse: false`) is unchanged.
## 13. `foldMessageRows` is public API, and `resume` folds once for you (issue #401)

**Symptom.** 0.23.0 moved the body of a run into `kind: "message"` rows and made the fold a
**host** obligation: your `load()` has to re-attach those rows to the round carrier, or every
reader that flattens `record.messages` sees nothing. Two things were wrong with how that
obligation shipped. First, it was **unfulfillable**: the fold lived in
`src/store/message-rows.js`, which is not in the package `exports`, and it was not exported
from the package root either — measured on a real `npm pack` plus install,
`'foldMessageRows' in await import("erix-agent")` was `false`. Second, it was **untested**:
the shipped contract suite (`erix-agent/contract-tests`) had zero cells about folding, so a
store that never folded passed the whole suite. That is the exact shape of the report behind
this issue: green everywhere, and on resume the governed timeline read `[pending]` where it
used to read `[ok]`.

**What is new.**

- `foldMessageRows` is exported from the package root: `import { foldMessageRows } from
  "erix-agent"`. Feed it the array your store persists (the `load()`-level rows) and return
  its result from `load()`. It is idempotent, it passes an old ledger through untouched (the
  same array, the same objects), and it skips a round whose carrier row **already holds that
  round's folded body** — so a store that both folds *and* keeps the raw message rows does not
  return the body twice.
- `test/contract/transcript-store.js` now asserts folding: three cells (fold plus `seq` order
  plus the `partOf` shard, idempotence, and the “both copies” shape). A pass-through store
  fails all three while the 22 pre-existing cells stay green — that pair is the shipped
  version of “green but not folded”.
- The resume path no longer depends on you having folded: `restoreResume`
  (`src/loop/resume-manager.js`) folds the value `store.load()` returned once more before it
  rebuilds the context. On an unfolded store the tool call reads `[ok]` again, and one round
  is counted once.

**Do you have to act?** Only if your own `load()` returns the on-disk rows. Then fold it —
either with `foldMessageRows` or with your own implementation of the same three rules (group
by `round`, order by `seq`, attach `partOf` shards to the message they point at). The
engine's fallback covers the **resume path only**: the display projection
(`projectTranscriptForDisplay`, `src/display/projection.js`) still reads `load()` output
directly, and so does every other reader you wrote against
`records.flatMap((record) => record.messages ?? [])`.

## 14. A resumed run is told that it was resumed (issue #404)

**Symptom.** Resuming a crashed run was **completely silent to the model**. The engine rebuilt the
context from the ledger, replayed (or annotated) every `tool_use` that had no result, and sent the next
request — without ever saying "the previous segment ended here". A model that reads the replay results as
its own previous output will either build on a call that never ran, or **re-issue a side-effecting call**
(`git commit`, `npm publish`, an HTTP `POST`, an overwrite, opening a PR) whose first attempt may already
have landed. Grepping the engine's injected control text (`grep -rhoE "【[^】]{2,12}】" src/ bin/`) turned
up seven kinds — audit interception, forced wrap-up, judge opinions, and so on — and none of them said
"you were just restored".

**What is new.** On a resumed run the engine injects **one** engine control message (a `user` message
carrying `meta.source: "judge-control"`, so judge input keeps skipping it while the main model reads it).
It is injected after the restored context and the replayed tool results, before the host's next turn, and
its body is four lines built **only from facts the ledger already had**:

| Line | Fact source |
| --- | --- |
| this is a restored run; the previous segment stopped at round N, plus the stop reason if the ledger recorded one | `runLoopState.rounds`, `deterministic.termination.reason` (`src/run-state.js`) |
| which `tool_use` calls had no result at the crash (`id`, tool name, argument summary) | `pendingTrailingToolUses` (`src/messages/rounds.js`), read **before** the replay |
| which files were written, which tools were called recently | `deterministic.filesWritten`, the governor timeline |
| verify before acting; do not blindly re-issue side-effecting calls | static text |

Nothing new is invented and no payload key is added: the `finalGuard` payload is byte-for-byte what §8
describes.

**Behaviour change (the part to act on).** A resumed run's `messages` carries **one more message**, and
its transcript carries **one more row** — `dedupKey` `<runId>:engine:round:<n>:control:resume-notice:<fp>`,
an ordinary `:control:` row like the judge nudge / extension / forced-final ones, so a host that counts
rows per round sees one more row than rounds (the existing "hosts observe more rows than rounds" rule,
unchanged). The extra message costs input tokens on **every** remaining request of that run: measured on
the shipped cells, **508 B / 232 chars** for the shortest body ("tail already settled") up to **885 B /
523 chars** for the fullest (two long argument summaries, five files, four recent calls); the typical
crash-site body is **720 B / 368 chars** — roughly **230 input tokens** (estimate: 176 CJK chars ≈ 1
token each + 192 ASCII chars ≈ 1 token per 3.5). A **first, non-resumed** run is byte-for-byte unchanged.

**It is not a verification mechanism.** The notice is advice to the model, not a gate: `verification`
still comes from `finalGuard` / the `deliverables` criteria, and a resumed run whose guard answers
`accept` is `verified` whether or not the model acted on the notice. The engine cannot make the model
verify anything — **so a host whose tools have side effects should still make those calls idempotent on
its own side** (a key, a lock, a dedupe table). That gap is open, not covered by this release.

**Two boundaries worth knowing.** The notice is the newest round, so the default `keepRounds` (6) keeps it
unfolded; and since budget-relative folding treats `keepRounds` as a retention floor with a **minimum
effective value of 5** (`MIN_KEEP_ROUNDS`, issue #873 — keeping one round is the same as keeping none), even
an aggressive `keepRounds: 0` keeps the newest round in the retained window rather than folding it into the
summary. And a resume that has to
re-summarize does so **once**: the notice changes the fold input, so the journaled-summary reuse of #326
can miss — it must not re-summarize per round.

**Do you have to act?** Only if you diff `messages`, count transcript rows, or measure input tokens on
**resumed** runs. Nothing else moved: no new option, no new export, no new record kind, no new message
field, no new termination reason, and no change to a first run.

## 15. Streaming thinking is no longer dropped when the relay names the field differently (issue #407)

**Symptom.** `chatStream` (`src/providers/openai.js`) accumulated the streamed thinking text from **one**
SSE field, `delta.reasoning_content`. A model whose relay puts the thinking anywhere else therefore lost
**all of it, silently**: nothing reached the accumulator, `onReasoningDelta` never fired, no
`reasoning_delta` event was emitted, and the finished response carried **no** `reasoning` block. Measured
on 2026-10-23 through this repository's own `chatStream` (`src/providers/openai.js`) against the real
relay `api.ai.erix.vip`, both models at the same moment with the same configuration:

| Model | thinking field actually received (cumulative characters) | content blocks the provider returned — before | after |
| --- | --- | --- | --- |
| `qwen3.8-flash-next` (this is `slots.default` in `~/.erix/config.json`) | `reasoning` — 368 | `["text"]` — 100% of the thinking dropped | `["reasoning","text"]` |
| `deepseek-flash` | `reasoning` — 264 / 785 | `["text"]` — 100% dropped | `["reasoning","text"]` |

One more silent consequence of the same line: the "probe for usage when the stream never sent any" rule at
the end of `chatStream` (`src/providers/openai.js`) has three triggers, and one of them is a non-empty
accumulated `reasoning`. That trigger was dark for exactly these streams, so a run that thought a lot could
also end with no usage at all.

**The field name belongs to the request body, not to the model.** Internalise this before you "simplify"
anything. Hand-roll the request with bare `fetch` and `deepseek-flash` answers with `reasoning_content`;
send the body the engine itself builds and the **same model** answers with `reasoning`. Both shapes exist
in the real world, which is why the alias list keeps `reasoning_content` even though this relay currently
sends only `reasoning` — and why the fix **added aliases and left the existing field byte-for-byte
identical** instead of renaming it.

**What is new.** `streamReasoningText` (`src/providers/openai.js`) now reads the per-chunk thinking
increment through one alias list, `REASONING_DELTA_FIELDS` (`src/providers/openai.js`), in priority order
`reasoning_content` → `reasoning` → `reasoning_text`, and it also accepts `delta.reasoning` wrapped as
`{ content: "…" }` (some gateways do exactly that).

```jsonc
// one SSE chunk's choices[0].delta — every shape below is a thinking increment now
data: {"choices":[{"delta":{"reasoning_content":"thinking…"}}]}
data: {"choices":[{"delta":{"reasoning":"thinking…"}}]}
data: {"choices":[{"delta":{"reasoning":{"content":"thinking…"}}}]}
data: {"choices":[{"delta":{"reasoning_text":"thinking…"}}]}
```

**Exactly one field is taken per chunk** — the highest-priority one that actually has text. So a thinking
segment is never accumulated twice, and `onReasoningDelta` and `reasoning_delta` never fire twice for one
chunk. A field that is present but **empty** does not hold the priority slot: the next alias is still
consulted, which is what keeps a relay that ships `reasoning_content: ""` next to a real `reasoning` from
deproducing back into "no thinking".

| delta shape in one chunk | before | after |
| --- | --- | --- |
| `reasoning_content: "…"` | collected | **byte-for-byte unchanged** |
| `reasoning: "…"` | dropped | collected |
| `reasoning: { content: "…" }` | dropped | collected |
| `reasoning_text: "…"` | dropped | collected |
| two or three aliases in one chunk | `reasoning_content` only | the highest-priority non-empty one, **once** |

**What deliberately did not move: `src/messages/canonical.js`.** `openAIResponseToCanonical`
(`src/messages/canonical.js`) has always accepted both `reasoning_content` and `reasoning` (the
`else if` fallback; its comment names the GLM/Zhipu shape), so non-streaming was never wrong and the
asymmetry lived on the streaming side only. That file is untouched on purpose: it judges a **whole message
in one pass**, while the streaming side judges **one chunk at a time**, and folding the two into one helper
would either push chunk semantics into whole-message judgement or reorder canonical's existing fallback.
The same reasoning is written into the comment above `streamReasoningText` (`src/providers/openai.js`).

**Known gap: the two sides are still not equivalent.** Streaming recognises three aliases,
`openAIResponseToCanonical` (`src/messages/canonical.js`) recognises two ⇒ `reasoning_text` still does
nothing on the non-streaming path — the usage probe included, because `probeStreamUsage`
(`src/providers/openai.js`) goes through the non-streaming `chat`. Whether the two lists should collapse
into one shared definition is a separate decision, and this release did not make it.

**Do you have to act?** Only if you render thinking, or assert on the block types of an assistant message.
For runs whose relay answers with `reasoning` / `reasoning_text`, the finished message now carries a
`reasoning` block ahead of the `text` one, and the event stream now carries `reasoning_delta` events it
used to not have — count block **types**, not their absence. A run whose relay already sent
`reasoning_content` is byte-for-byte what it was, and nothing else moved: no new option, no new export, no
new event type, no new block type, and no change to the non-streaming path.

## 16. Silence is now a retryable deadline: the CLI wires the engine's stream phase timeouts (issue #441)

**This is a CLI change, not an engine change.** The engine has always had four silence deadlines —
`firstByteTimeoutMs`, `streamIdleTimeoutMs`, `streamTotalTimeoutMs`, `requestTimeoutMs` — and each of them
throws a **retryable** `timeout`. What was missing was the wiring: no `bin/` file passed them, and the CLI
config whitelist did not carry them either, so in the default configuration the only thing that could end
a silent run was the CLI's idle watchdog — an `AbortSignal` abort, which is **not** retried. A provider
that accepted the connection and then said nothing was therefore killed instead of retried, every time.

What changed, in the CLI only (the resolver is one shared module; `erix chat` and `erix repl` use it
identically):

- `--idle-timeout N > 0` now derives the **two stream phases**: `firstByteTimeoutMs` =
  `streamIdleTimeoutMs` = `⌊N × 3/4⌋` ms. The quarter left over is the room a retry needs — the backoff
  plus the next attempt. The budget is **strictly** smaller than the idle window on purpose: for a silent
  stream both timers start at the same moment and the idle one starts *earlier*, so an equal deadline
  always resolves to the non-retryable abort.
- **`requestTimeoutMs` is deliberately *not* derived.** The non-streaming deadline keeps its legacy value
  (`config.timeout ?? 300_000`). This is a retreat from an earlier draft of this change, and the reason is
  measured, not stylistic: on the non-streaming path `requestTimeoutMs` is not a *silence* deadline but
  the **whole generation** (`provider.chat()` has exactly one absolute deadline), so deriving it to
  `⌊idle × 3/4⌋` turns the default `[⌊idle × 3/4⌋, idle)` = **`[225s, 300s)`** band from *alive* into
  *always fatal*. Measured against a real HTTP upstream with `ERIX_RETRY_ATTEMPTS=2`: a request answered
  after **240s** (slow but **healthy**) ended `end_turn` / exit **4** in **240.29s** before the wiring,
  and was killed at **225.21s** with `failed` / `errorCode: "timeout"` after it (3 calls / 679.73s with
  the default retry count). Making non-streaming *silence* retryable needs a deadline **strictly below**
  the idle window, and both idle and the legacy `timeout` default to `300` — so **any** shrink kills that
  band. The correct fix for non-streaming silence is "retry after declaring death" (issue #433 fix 1), not
  an earlier kill. Until that lands, **non-streaming silence is still not retryable**: the idle watchdog
  is armed before the provider call and the two defaults are equal, so it always fires first.
  Both numbers were measured with the per-round judge disabled (`ERIX_NO_REFLECTION=1`): a default
  `erix chat` turn is **two** model calls (body + judge), so the second call alone would cross the idle
  window for reasons unrelated to the request deadline. The same band was reproduced at a cheaper scale:
  with `--idle-timeout 20` and an upstream that answers in one shot after **18s**, the shipped wiring
  succeeds (**18.42s**, `end_turn`, exit 4), while adding `requestTimeoutMs` back to the derived set kills
  it at **15.06s** = `⌊20 × 3/4⌋` (`failed` / `errorCode: "timeout"`).

- `streamTotalTimeoutMs` is **not** derived: it is an absolute cap on one stream, not a silence deadline,
  and while a stream is flowing the idle watchdog is fed by `onDelta` and cannot fire anyway. An explicit
  legacy `timeout` is still passed through as `streamTotalTimeoutMs`, so a ceiling you configured is not
  silently lowered by the switch to the phase model.
- `--idle-timeout 0` (`erix repl`'s default) derives **nothing** — that assembly is byte-for-byte what it
  was.
- Explicit configuration wins and is never rewritten: `firstByteTimeoutMs` / `streamIdleTimeoutMs` /
  `requestTimeoutMs` / `streamTotalTimeoutMs` are now accepted from the CLI config file, a value ≥ the
  idle window is used verbatim with a one-line warning (the same rule as `ERIX_EXEC_TIMEOUT_MS`), and an
  **invalid** value (`-1000`, `"abc"`, `true`, `1.5`) is a **load error that names the key** instead of
  reaching the engine as `undefined` (where it used to mean "the phase deadline silently does not exist",
  or "the non-streaming request times out immediately"). `0` is legal and means "already expired".
  The legacy `timeout` / `timeoutMs` key is **not** validated the same way — it is forwarded verbatim as
  before (a non-numeric value reaches `setTimeout` and behaves as "already expired").
- The idle watchdog is fed on the `attempt` / `recovering` events, so a retry and its backoff count as
  progress instead of "no progress".

What you observe as a host: a silent **`--stream`** run now ends `termination.reason: "failed"` with
`termination.errorCode: "timeout"` once the retries are exhausted, instead of `reason: "aborted"` with no
`errorCode` at all. `failed` already carried `errorCode` (issue #176) and **no other reason gained the
field**, so the contract is not extended — but a host that reads `aborted` as "the provider went silent"
has to re-branch. **Non-streaming silence is unchanged** (still `idle_timeout`, one call). CLI exit codes
do not move: a silent `erix chat` still exits **1**.

Three things worth knowing before you rely on it. First, a silent stream now takes longer to give up: each
attempt is bounded by `⌊idle × 3/4⌋` and separated by a backoff, so the default worst case grows from one
idle window to roughly `(attempts + 1) × ⌊idle × 3/4⌋ + backoff`. Second, the non-streaming deadline did
not move and **non-streaming silence is not retryable today** — the `[225s, 300s)` band above is the
reason, and issue #433 fix 1 is the fix. Third, the budget covers **one attempt's** silence, not the retry
**backoff**: an `--idle-timeout` **smaller than or equal to** the backoff schedule (`1.5s`, `3s`, `6s`, …
capped at `10s`) can still be ended by the non-retryable idle path during a backoff — measured at
`--idle-timeout 3`, where the second backoff is exactly `3000ms` = the window: 2 calls, 9.21s, `aborted`.
At the default `300` that cannot happen.

## 17. Self-check

```bash
npm test                       # 2,081 tests, 0 failing (2,072 passing + 9 skipped)
npm run check:docs && npm run check:docs:strict  # deleted 261214: check:* gates removed (#961/#967/#968); use `npm test`
npm run check:final-guard-probe # offline, zero model calls; asserts the finalGuard payload surface  # deleted 261214: check:* gates removed (#961/#967/#968); use `npm test`
npm run check:release          # packs, installs into a throwaway project, runs the shipped contract suites  # deleted 261214: check:* gates removed (#961/#967/#968); use `npm test`
```

Against your own host, thirteen questions are worth answering with a test before you upgrade:

1. **State file.** Take a run with more than 32 compaction entries: `compactionStatsWindow.total` equals
   the full count, `dropped === total − 32`, and an **old** state file (no window key) still validates and
   resumes.
2. **Failure exits.** Force a snapshot write failure at a tool call and at run end: both errors expose an
   `Error` `cause`, a string `errorCode`, and an `Array` `unpersisted`, and `Object.keys` agrees on the two.
3. **Tool text.** `tree { path: "some/nested/dir" }` → first line is that relative path and replaying it
   yields the same tree; `readFile { offset: "3" }` → a `[参数校正：…]` line; `readFile { offset: 999999 }` on
   a short file → `[已到末尾：…]`; `rg { pattern: "x", path: "nope" }` → an error text, not `（无命中）`.
4. **Packaged suites.** Install the tarball in a throwaway project and run
   `erix-agent/contract-tests` — it must not fail on `../helpers/tmp.js`.
5. **Guard payload.** Pass `cwd` to `runToolLoop`, log the whole payload in your guard, and
   assert that `attempt` increments across a forced `revise`, that `selfReport.findings ===
   findings`, and that your accept path still refuses a run whose deliverable is missing
   (§8's `S6` counter-example).
6. **Deliverable gate.** Declare one `deliverables` criterion that stats a file under `cwd`,
   keep the naive `finalText` guard, and assert that a run which never wrote the file ends
   `unverified` / `deliverables_failed` — then remove the option and assert the same run goes
   back to `verified` (that pair is the proof the gate, not your prompt, is doing the work;
   §9's `S6a`/`S6b` cells are the shipped version of it).
7. **Budget bridge.** Take a run with `maxRounds: 1`, a guard that returns `revise` on the
   first call and `accept` on the second, and `finalGuardExtend: true`: the result must be
   `verified`, the event log must carry one `final_guard_extend` with
   `from_max_rounds: 1`, and the model must have done the missing step. Then delete the
   option and assert the same script ends `unverified` / `non_continuable` — and that a
   `stall` run never extends even with the option on (§11's cells are the shipped version).
8. **Machine-only acceptance.** Declare one `deliverables` criterion that stats a file which
   really exists, and have your guard answer `skip` (the CLI's provenance guard does exactly
   that when it has no capture to compare against). The run must end `verified` with
   `reason: "machine_only"` and `metrics.deliverables_machine_only === 1`, and `erix chat
   --final-guard --require-deliverable` must exit **0**. Then delete the file: the same run
   must end `unverified` / `deliverables_failed` (exit **2**), and a guard that **throws**
   with passing criteria must still end `error` (§10's table; the `S6c`/`S6d` probe cells are
   the shipped version).
9. **Truncated tool-call round.** Script your upstream to answer `finish_reason: "length"` **with** a
   `tool_calls` payload, and run `erix chat` with the defaults (no `--final-guard`): the run must end
   `continuation_exhausted` with a non-empty `finalText` and exit **4** — before this change the same
   script exited **1** with `invalid_messages` and no final text — and the transcript must carry one
   engine-written `tool_result` (the `[erix]` marker) right after the truncated `assistant` message.
   Then break the tail (a `tool_use` without an `id`): the run must still fail with
   `invalid_messages`, not swallow it.
10. **Your store folds.** Point your `load()` at the raw journal of one run (one
   `kind: "message"` row per message, the carrier row with no `messages` key): `load()` must
   return one record per round with the body re-attached and the `partOf` shards inside the
   message they belong to, and `erix-agent/contract-tests` must stay green. Then drop the
   fold from `load()`: the three fold cells must go red — if they stay green, you are the
   erix-station shape this section exists for (§13).

11. **Resume notice.** Crash a run mid-tool (abort during the first tool), then resume it: the first
   request of the resumed run must carry exactly one `meta.source: "judge-control"` message whose body
   starts with `【恢复运行】` and names every `tool_use` id that had no result, and the transcript must
   carry exactly one `…:control:resume-notice:<fp>` row. Resume the same ledger twice with unchanged
   facts: still exactly one notice. Then run the same script **without** `resume` and assert the request
   is byte-for-byte what it was before you upgraded — that pair is the proof the injection is
   resume-only (§14).

12. **Thinking aliases.** Script an upstream whose SSE chunks carry the thinking under `delta.reasoning`
    (not `delta.reasoning_content`) and drive `chatStream` (`src/providers/openai.js`) against it: every
    thinking chunk must produce exactly one `reasoning_delta` event **and** one `onReasoningDelta` call
    with the same text, and the finished message must carry a `reasoning` block ahead of the `text` one.
    Repeat with `delta.reasoning` as `{ content: "…" }` and with `delta.reasoning_text`: same assertions,
    same expectations. Then put the same text back under `delta.reasoning_content` and assert the three
    reads are byte-for-byte what they were before you upgraded — that pair is the proof the alias list did
    not move the existing field (§15).

13. **Silent stream.** Point the CLI at a stub upstream that answers the headers and then never sends a
    byte (an SSE `Response` whose body never enqueues), run with `--stream --idle-timeout 3` and
    `ERIX_RETRY_ATTEMPTS=1`: the upstream must be called **twice** — and never more than `attempts + 1` —
    the run must end `failed` / `errorCode: "timeout"` (not `aborted`), and the CLI must still exit **1**.
    Then drop `--stream` and assert the opposite: **one** call and `idle_timeout`, because the
    non-streaming deadline stays legacy on purpose (§16's `[225s, 300s)` band). Then repeat the stream
    case with `--idle-timeout 0`: nothing is derived, so you are back to the legacy `timeoutMs` shape
    (§16's cells in `test/cli-idle.test.js` are the shipped version of all three).

## 18. What did not change

No store method signature, no return type, no option name, no export **removed** (one export was
*added*, §13), no record kind, no message field, no content-block **type** (§15 fills a block type that
already existed), no termination reason, no error code, and no runtime dependency (still zero).
`store.load()`'s shape is
unchanged from 0.23.0. `deterministic.compactionStats` still holds the last 32 entries. The judge decision
surface is untouched; the resume path moved in **two** places — a store whose `load()` hands back raw
rows no longer loses its tool pairing on resume (§13), and a resumed run now carries one engine control
message (§14), the only change in this release that lengthens `messages`. The final guard's *verdict*
semantics are untouched too — its payload gained additive keys (§8), which is information, not a new rule.
Seven *behavioural* changes shipped in this release: the first three are corrections of false negatives
rather than new rules — a missing search root returns an error text instead of `（无命中）` (§6), a machine
criterion that passes under a guard `skip` is no longer thrown away (§10), and a truncated tool-call round
finishes with its final text instead of ending `failed` / `invalid_messages` (§12); §13 makes a fact
correct that used to be wrong (§13); §14 is new information for the model, and it is advice, not a gate;
§15 is a fourth correction of a false negative — a thinking field the relay was already sending is now
read, and the field that used to be read keeps its behaviour verbatim (§15); §16 moves a silent **stream**
run off the non-retryable abort path and onto the retryable one, which changes the terminal reason
(`aborted` → `failed` / `errorCode: "timeout"`) for that class of run — non-streaming silence is untouched.
Everything else is additive.

## 19. Migration recipe

1. If you read `<runId>.state.json`'s compaction ledger, read `compactionStatsWindow.total` (and
   `dropped`) instead of counting the array — and treat the key's absence as "no statistics", not "zero".
2. Replace `message`-string parsing on `persistence_failed` / `checkpoint_failed` with `errorCode`; use
   `cause` (an `Error`) and `unpersisted` (an array) directly. Drop any `typeof cause === "string"` branch.
3. Feed `tree`'s first line back as `path` (or ignore it); do not treat it as a bare directory name.
4. Re-baseline the tool-output texts you assert on: the `readFile` markers, the `rg`/`grep` deprecation
   line, and the missing-root error text. Assert on the *presence* of a marker, not on its exact bytes, if
   you can.
5. Re-run your own "what did the model see" test against the new texts — every one of them now says what
   actually happened, which is the whole point of this release.
6. Delete any `messages` re-parsing in your `finalGuard` that recovers files written, tool
   counts, the task brief, the model's self-report, usage, or elapsed time: read `filesWritten`,
   `toolStats`, `taskBrief`, `selfReport`, `usage`, `elapsedMs` instead (§8). Keep reading
   `messages` only for the *contents* of a tool result.
7. Move your guard's disk/existence checks into `deliverables` (§9): the engine then enforces
   them on **every** attempt, a `revise` really gets re-checked, and a later guard rewrite
   cannot quietly turn the check back into a rubber stamp. Switch any `stat()` you do today
   from `filesWritten[].path` (40-code-point summary) to `fileWrites[].path` (verbatim) — the
   summary silently rejects runs that already wrote the file.
8. If you want budget-type stops to be recoverable, set `finalGuardExtend: true` (§11) — and
   then make your guard's `revise` messages name the missing step, because that message is
   what the extra round is spent on. Leave it unset and nothing changes.
9. Stop reading `skipped` as "no machine evidence". Since §10 a run with declared criteria
   ends `verified` / `machine_only` when the criteria pass and `unverified` /
   `deliverables_failed` when they fail — if you shell out to the CLI, re-baseline the exit
   codes you assert on (`4` → `0` / `2`), and if you gate on `verified` internally, decide
   explicitly whether `reason === "machine_only"` satisfies your policy.
10. Stop deciding "this model does not think" from the absence of a `reasoning` block. Since §15 a relay
    that answers with `delta.reasoning` (or `delta.reasoning_text`) yields the block it always should have
    delivered, so branch on the block **types** you handle rather than on their absence — and if you keep
    your own SSE parser, copy the **priority rule** (one field per chunk, `reasoning_content` first, an
    empty field does not hold the slot) rather than the field list: which name a relay uses depends on the
    request body you sent, not on the model, so a list you trimmed to "the one this relay sends" will
    regress (§15).

11. If you read `termination.reason === "aborted"` as "the provider went silent", add the `failed` +
    `errorCode: "timeout"` branch for **streaming** runs (§16). Non-streaming silence still ends
    `idle_timeout` after one call — that half is deliberately unchanged (§16's `[225s, 300s)` band), so do
    not assume the retry path covers it. If you script the CLI, also re-baseline the wall-clock you allow
    for a silent stream: the silence is now retried before it gives up.
