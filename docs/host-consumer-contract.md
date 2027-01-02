# Host Consumer Contract

> Chinese version: [host-consumer-contract_cn.md](host-consumer-contract_cn.md)

This document defines the host integration boundary for `erix-agent`. The engine
maintains auditable run facts; the host owns tool permissions, archive policy,
retry/rerun policy, and the final consumption decision. See
[ADR-012](https://github.com/ErixWong/erix-agent/blob/main/docs/decisions/012-engine-truth-model-efficiency-host-policy.md) and
[ADR-013](https://github.com/ErixWong/erix-agent/blob/main/docs/decisions/013-guard-charter.md) for the responsibility boundary.
The 0.6.0 migration steps are in
[host-upgrade-guide-0.6.0.md](host-upgrade-guide-0.6.0.md); the 0.12.0 notes
contract migration steps are in
[host-upgrade-guide-0.12.0.md](host-upgrade-guide-0.12.0.md). The 0.16.0
store-fidelity, same-round ordering, and additive display-projection migration
steps are in
[host-upgrade-guide-0.16.0.md](host-upgrade-guide-0.16.0.md).

Assembly-derived options: the port's `session.id` and `session.initialMessages` reach the option tree as the config leaves `config.run.runId` and `config.input.messages` — never as the retired flat names `runId` / `initialMessages`, which the name gate now rejects on the **merged** representation as well, so the engine cannot emit a spelling a host would be refused for writing (#544). Values and the read side are unchanged; derived leaves only fill holes, so a leaf the host set in `policy.config` still wins, and a call-level `config` still overrides that tree wholesale.
## History block shape after compaction (issue #1027, refactor-261201-07; restored by issue #1174)

Behavior change for hosts. After a fold, the engine injects the **four-tier gradient
history block** from `docs/design/2026-11-27-context-and-fold-shape.md` §3.1–3.5 into the
model context (the block is identified by the literal prefix `【历史层·v1】`):

- **Detailed log** (60% of the history budget): `第 a–b 轮 · <title>：<description>`;
  newest folds first, one fold per line, each line atomic (fits whole or degrades — never
  truncated); a fold without a title renders `第 a–b 轮：<description>`.
- **Distant memory** (30%): title-only lines `第 a–b 轮 · <title>` for older folds.
- **Grouped lines** (the remainder): `第 a–b 轮 · 共 n 折`, with `（不连续）` appended when
  the fold ranges inside a group leave a gap.
- **Board** (`runs.board`) first, when the caller passes `board`: the `board` parameter of
  `renderHistoryLayers` is only for hosts that do not use the run-state block. The engine wiring
  passes `board: undefined`, so the board reaches the model context exactly once — via the
  run-state block (`renderRunState` in `src/run-state.js`, marker
  `[白板 runs.board｜本 run 现状・整块]`), which is replaced whole every round. The recovery hints
  stay in the **current context** only and never enter this block.

The **per-item caps of §3.2** are an **upstream premise** enforced on the summarizer side:
`description` is clamped by the summarizer at 500 tokens, and `title` is limited to ≤ 60
characters by the summarizer prompt (and clamped to 60 characters by its parser) — there is no
separate 20-token check. The renderer only budgets each tier as a whole and never validates,
clamps or truncates an individual line on a token basis (it degrades tier by tier per §3.5
instead), so a single oversized line is a summarizer defect, not something the renderer repairs.

When not even one grouped line fits, the block degrades on the §3.5 ladder: first one
collapse line `第 a–b 轮 · 共 n 折（预算不足，未展开）`, and finally `CANNOT_FIT_NOTE`
(`（历史层：预算装不下任何记录）`). A fold is never silently dropped: every fold appears
exactly once. **Removed (issue #1174):** the `legacy` key on `foldedFacts` (issue #1159)
and the row table's `遗留：…` line.

Hosts **without** window metadata also receive the block (with the window absent the
absolute-max fallback applies, but the **shape** is the same gradient; the old window gate
is gone). The multi-set diff helpers (`stripHistorySummaryBlocks`,
`removeStrategySummaryBlocks`, `addedTextBlockCounts`, `multisetOfTextBlocks`) are retired;
strategy-side text is no longer scraped out of the message stream. `HISTORY_BLOCK_PREFIX`
itself is **kept** (resume injection identifies the block by this prefix). The mechanical
summary text and the LLM's verbatim summary remain in the journal: `record.foldedSummary.text`
holds the rendered block, and `record.foldedSummary.summary` holds the summarizer's original
output.

**Fold provenance stays on the round record (issue #1285, design §10 P8).** `foldedSummary` and
`ttlDegradations` are **round-record fields**, not `events`-channel kinds. Hosts may rely on reading
them straight off the round records returned by `load()`; they are **not** emitted as run-state
events (`RUN_STATE_EVENT_KIND` carries only the run-state change stream — board / todo / semantic /
quota / governance). The reason they are not migrated to `events`: `events` is the run-state stream
and is orthogonal to fold provenance; `foldedSummary` is already mirrored on the fold channel
(`folds.rows[].foldedSummary`) and its round-record copy is the resume read source
(`resume-fold-trim#pickCoveringFoldSummary`, keyed by the folded round range); and `ttlDegradations`
entries already carry their own `origin`. The decision is pinned in code at
`src/compact/fold-summary-journal.js#FOLD_PROVENANCE_STORAGE`. A **legacy** round record that
predates this still carries these fields; a **new** record carries them the same way — there is no
shape change for hosts to migrate.


## `runToolLoop` options

`runToolLoop` accepts only the following top-level option keys. An unknown key
throws `TypeError` instead of being silently ignored. Host-private metadata
must be placed in an explicit namespace such as `toolContext` or
`config.folding.context` (the flat `context` has been rejected by the name gate since 0.28.0 — see
"Flat-spelling version policy" below).

```text
assemblyPort, provider, tools, executeTool,
finalGuard,
todoStateProvider, semanticStateProvider,
modelConfig, session, store,
onRound, onJudge, onToolResult, onPersistenceError, diagnostics, onObserverError, signal,
onDelta, onReasoningDelta, onToolCall, onUsage, onEvent, deliverables, onFoldSummary,
config, capabilities
```

This list is the whitelist itself (26 names since issue #530, which retired the flat `reflection` —
the last config leaf with a flat twin; issue #498 S3 A23b had retired `completion` before it): every
name that has left it is rejected at the name gate with a message naming its `config.*` (or
`capabilities.*`) home — see "Flat-spelling version policy" below. A key **may** keep a `config` leaf
without keeping a flat spelling, which is why `config.run` still lists leaves such as `maxRounds`,
`stallDetection` and `completion`. Since #530 **no** allowlisted name has a config home any more: the
account is derived, not counted — ask `configPathForOption` about every name and assert that no
answer starts with a config group (`test/loop-run-slice-498s3a22.test.js`, segment N).

**Issue #1250 deleted one `run` leaf and one recovery event.** The interval-throttled durability knob
that used to be spelled `config.run.partialPersistence` is **gone**: there is no `stream`-only partial
assistant-text channel any more, no half-written-text recovery row, and no `<runId>.partial.jsonl`
sidecar. Both spellings of the old name are now hard errors at a gate (`unknown config.run option` for
the nested one, plain `unknown runToolLoop option` — with no canonical home to name — for the flat
one), and an old ledger that still contains that kind of recovery row is simply **not recognized** on
the read side (no error, no compatibility shim). `stream: true` no longer implies any extra write.

The `executeTool` boundary has one call shape and no arity negotiation:

```js
executeTool({ id, name, input, context, signal })
```

Canonical execution results have one of these three forms:

- `string`
- `{ content, metadata?, success? }`
- `Error`

The older `{ data, success, ... }` shape and other duck-typed shapes are
normalized permissively for compatibility, but are deprecated and must not be
depended on.

### Where option validation happens (issue #496)

Option validation is a property of the **normalised option representation**, not of the entry
route a host happens to call. Two phases share one rule source:

- **Pre-check phase** — object shape plus the top-level name allowlist, run before any host
  port is read (`assertRunToolLoopOptionNames` (`src/loop/option-normalization.js`)). An
  unknown top-level key therefore still throws before `assemblyPortOptions`, before
  `modelConfig.resolve`, and before the capability check.
- **Semantic phase** — value and callback-shape rules, run on the **merged** representation:
  `assertSemanticOptionValues` (`src/assembly-validators.js`) is called after the explicit
  options have been merged over the assembled ones, and `createAssemblyPort` calls the same
  function on its `policy`. The rules themselves live in `collectSemanticOptionProblems` (`src/assembly-validators.js`) — one condition, one message, no per-route copy.

Both routes therefore raise the same `TypeError` with the same message. The only difference is
the `via` own-property on the error object: `"assembly"` for the assembly-port shape,
`"direct"` for fine-grained `runToolLoop` options. These messages carry no `did you mean`
suffix (that suffix belongs to the top-level name allowlist alone).

The semantic phase owns exactly these rules: `context` must be an object when present
(omitted or `null` means "no context"); an unknown `context` key that is a **misspelled
summarizer knob** throws; summarizer knob values must be positive safe integers; and every
field that carries a host callback must be a function when provided — `finalGuard`,
  `capabilities.ports.sleepImpl` (#520: the timer left the config plane — under `config` a function is a
  startup error, not a shape check), `capabilities.hooks.onReflection` (#530 moved it out of `reflection`),
  `diagnostics.error`, `onFoldSummary` (top level), `capabilities.hooks.onBeforeFold` /
  `capabilities.hooks.onAfterFold`. Two families
stay where they are on purpose: `deliverables[].check` is validated by `normalizeDeliverables` (`src/loop/deliverables.js`), and the remaining value rules (`maxRounds`, `persistence`, …) are `runToolLoop`'s own startup checks — both already run for every route
because both routes converge there.

One doctrine covers every callback field: **omitted means "not subscribed"**; `null` and any
other non-function value mean "provided but wrong" and throw at startup. There is exactly one
exception — `context: null` is verbatim identical to omitting `context`. The reason is that the
engine already reads `undefined` and `null` identically there, so throwing would only break hosts
that pass a nullable field straight through, and it would buy no property. Top-level callbacks
deliberately get **no** such pass: `finalGuard: null` and `onFoldSummary: null` throw.
`config.timing.retry.sleepImpl: null` no longer belongs to this family at all (#520): it is inert data in
the config plane, and what throws there is a **function**. Uniform doctrine beats one fewer half-break, and "a `null` hook
silently means no hook" is exactly the class of quiet configuration this change makes loud.

Host metadata keys inside `context` (anything that is not an engine-read key and not a misspelled
knob) are still **tolerated** — they never throw. In this one respect the two routes differ: the
assembly-port route reports them through a `context_unknown_option` event, while the fine-grained
route **never emits that event** — the assembly port is its only emission point — so the keys pass
in silence. That is not because the fine-grained route lacks an observer channel: `onEvent` is a
first-class option there and receives `round_start` / `attempt` / `usage` / `round_end` /
`run_outcome` (see “Nine host callbacks observe a run”). It is only *this* event that never arrives,
and a host waiting for it on the fine-grained route will wait forever; that is a property of the
route, not of the validation.

**How many of them to expect (issue #503):** on the assembly-port route this event fires **once per
assembly pass**, and that route has exactly **two** passes — the `createAssemblyPort` you call
yourself, and the engine's own re-validation of the port you handed in (`assemblyPortOptions` calls
`createAssemblyPort` on it again, deliberately: the policy is re-checked rather than trusted).
Measured end to end with one unknown key: **two** events, payloads byte-identical — a host cannot
tell from the payload which pass emitted which. Counting hosts should therefore assert **2** (or
dedupe by `keys`); this is the current contract, not a defect, and `test/loop-option-gate-496.test.js`
pins it (a dedupe to one event would be a behaviour change and must land with a contract update).

The message `unknown assembly policy context option: …` is **historical wording**: hosts match
that string verbatim, so it is preserved character for character. On the fine-grained route there
is no `policy` — the phrase survives only because renaming it would break existing string matching.

The misspelled-knob criterion (edit distance ≤ 2 to a known summarizer knob name) is itself
unchanged, but its **blast radius is not**: it used to be applied only to assembly-port hosts and
now applies to every `runToolLoop` host. Measured boundary — `summarizerBudget`,
`summarizerTimeout` and `maxSummaryToken` are read as slips and throw; `summaryStyle`,
`summarizerNote` and `maxSummaryChars` still pass.

### The call-level override channel (`assemblyPortOptions(input, overrides)`, issue #498)

`assemblyPortOptions` takes a second parameter: fine-grained options a host wants to apply **after**
the port has been converted. Up to and including 0.26.0 (the last published release — 0.27.0 was
**never published**, so 0.28.0 is the first release a host can actually install with the new
behaviour) that channel was silent about three things; **since 0.28.0 all three throw at startup**:

- **A key the port already supplied.** `overrides.maxRounds` when `policy.maxRounds` is set,
  `overrides.provider` when the port has a provider, `overrides.store` when the port has a store,
  `overrides.onEvent` when the port has `emit`, … throw
  `assembly port option override conflicts with the port: "<key>" comes from <construction source>
  (construction) and overrides.<key> (call); pass it in one place only`. The construction-time
  source is named verbatim: `port.policy.maxRounds`, `port.provider`, `port.tools.definitions`,
  `port.tools.executeTool`, `port.store`, `port.session.id`, `port.session`,
  `port.session.initialMessages`, `port.emit`. The ruling behind it is the mother ticket's (#495):
  the capability set is fixed at **construction** time, and a run-time swap is exactly the "one
  knob, two homes" problem the config/capability split exists to remove.
- **A name outside the option allowlist.** `overrides` keys must be legal `runToolLoop` options; the
  set is read out of `RUN_TOOL_LOOP_OPTION_NAMES` (`src/loop/option-normalization.js`), never from a
  second copy, so the accept surface still has one source (issue #496 / #502). A typo throws
  `unknown assembly port override option: "providr" (did you mean "provider"?)` — same allowlist,
  same edit-distance rule as the top-level name check. (The sample used to be `maxRound` →
  `maxRounds`; `maxRounds` left the allowlist in 0.28.0, and the suggestion pool **is** the
  allowlist, so the sample moved.)
- **A container.** `overrides.config` / `overrides.capabilities` throw
  `assembly port override must not replace the "config" container: pass the specific sub-keys
  instead (e.g. config.run.maxRounds)`, because replacing a whole subtree would mix the two planes
  (#498) back together.

Two things deliberately **do not** throw, and both are pinned by tests:

- **A key the port did not produce** — the per-round ones (`signal`), and `store` when the port
  gives none. That is the legal use of the channel and it keeps working.
- **`modelConfig`** — the one pre-existing override, validated by `validateModelConfigResolver` (a
  plain config object still throws with the migration hint). It is exempt from the conflict rule
  because the port always resolves one: the explicit value replaces the resolver, and the port's
  own resolver is never called.

`undefined` still means "not given" (the merge condition stays `value !== undefined`), so spreading
a possibly-undefined field is not punished. The gate runs **before** `modelConfig.resolve` and before
any other host callback, so a call that is going to throw does not touch the host first.

**Scope of the narrowing, and the direct route since 0.30.0 (issue #519)**: the `overrides` parameter
was the first half. The direct route — `runToolLoop({ assemblyPort, provider })` — was the second, and up
to and including 0.29.0 it still let an explicit fine-grained option **silently** beat the same-named
member the port supplies (`src/loop/option-normalization.js`, issue #177). **Since 0.30.0 that call
throws at startup** instead, under the same rule and with the same three boundaries — only the wording
follows the entry point:

- **A key the port already supplies** ⇒
  `runToolLoop option conflicts with the assembly port: "<key>" comes from assemblyPort.<source>
  (construction) and runToolLoop.<key> (call); pass it in one place only`. The construction-time half is
  named verbatim: `assemblyPort.provider`, `assemblyPort.tools.definitions`,
  `assemblyPort.tools.executeTool`, `assemblyPort.store`, `assemblyPort.session`, and
  `assemblyPort.emit` (for `onEvent`).
- **The conflict is unconditional**: giving the *same* value twice throws too. Source uniqueness is the
  thing being protected — two spellings of one knob drift apart sooner or later. There is no deep-equal
  exemption, and relaxing that is a product decision, not an implementation detail.
- **`undefined` still means "not given"**, so `{ provider: undefined }` next to a port is not a conflict,
  and a key the port does **not** produce (`signal`; `store` when the port gives none; `onEvent` when it
  has no `emit`) is still the legal way to fill the hole.

Three keys deliberately stay outside this gate, each with its own exit: **`modelConfig`** (the
pre-existing override channel, validated by `validateModelConfigResolver` —
`assemblyPortOptions(port, { modelConfig })` allows it, so throwing here would make the two routes
disagree), and the two containers **`config`** / **`capabilities`** (a call-level container still wins
**wholesale** and reports per-leaf `config_override_conflict` events, as the two sections above
describe; turning that into a startup throw is a different ruling and is not part of 0.30.0).

**Migration (this is the breaking half of 0.30.0): pick one home per knob.** The port is the
construction-time home, so a host that used to write `runToolLoop({ assemblyPort, provider })` deletes
the call-site copy and puts that provider into `createAssemblyPort({ provider, … })` — or, if the value
really must vary per call, stops passing `assemblyPort` for that run. `test/contract/assembly-port.js`
asserts the throw for the direct route (the cell that used to assert the silent win) and keeps asserting
it for the override channel.

Behaviour change to know about in 0.27.0 — a number that was **never published** (the last
published release is 0.26.0, so everything in this paragraph reaches a host for the first time in
**0.28.0**): a misspelled summarizer knob under `context`, and a
non-function value in any of the callback fields above, used to be **silently ignored** on the
fine-grained route (the run simply used the defaults). Both now throw at startup. The capability
plane that accepts these callbacks outside the config tree **landed in 0.28.0** (issue #498 S4a):
`capabilities.hooks` is their canonical home, and the flat positions listed above keep working
unchanged (the move is additive — see “The `capabilities` namespace” below).

### The `config` namespace (issue #497)

A run's configuration has a second spelling. `config` is a **nested namespace** whose leaves are
aliases of the flat top-level keys, and the alias **is** the schema path: `config.run.reflection`
**was** the same knob as the flat `reflection` (the flat spelling is rejected since 0.28.0, issue
#530), and a leaf name is verbatim the flat option name —
with exactly one registered exception, `config.input.messages`, the nested alias of the flat
`initialMessages` (issue #498 S4b). A leaf also **outlives** its flat spelling: `config.run.completion`
is still the canonical home now that the flat `completion` is rejected (issue #498 S3 A23b) — the
retirement removes a write spelling, never a knob. That exception is a one-entry table (`CONFIG_LEAF_ALIAS_PATHS`
(`src/loop/config-namespace.js`)) and the self-check holds it to two things: a registered alias must
name a leaf that really exists (a dead entry is a failure), and it must not rename onto a leaf name
that group already has. It is not a rename table you can grow. **Version scope** (issue #517): the
`config` namespace entered the tree at 0.27.0 — a version that was **never published** (the last
published release is 0.26.0, so the first release a host can actually install with this namespace is
0.28.0) — and in every tree up to and including 0.27.0 every leaf name was
verbatim a top-level option name; **since 0.28.0 (the issue #517 preparatory refactor) a leaf may
have no top-level alias, while every top-level option must still have exactly one home** — the
self-check is **one-directional** (top-level option → exactly one home: config surface / capability /
container), and "every leaf must be reached by the round-trip coverage table" is held by a
**per-leaf** assertion in the suite (independent of whether the leaf has a top-level key). One schema,
`CONFIG_NAMESPACE_SCHEMA` (`src/loop/config-namespace.js`), is the only hand-written part; the alias map
`CONFIG_ALIAS_PATHS` (`src/loop/config-namespace.js`) and the config-surface list
`CONFIG_SURFACE_OPTION_NAMES` (`src/loop/config-namespace.js`) are derived from it, and
`configSchemaSelfCheck` (`src/loop/config-namespace.js`) keeps the pair honest against the
top-level allowlist in three directions: every top-level option must be classified as exactly one
of *config surface*, *capability* (22 keys), *top-level surface* (the permanent top-level options —
the third station, issue #527) or *container* (2: `config` and `capabilities`), and the buckets must
add up to the allowlist. Since issue #517 the *config surface* bucket is the
**intersection** of "the names the schema maps onto" with the allowlist, so a leaf that loses its
top-level key merely drops out of that bucket instead of turning the identity red. **Since issue
#498 S3 (the `timing` slice, the first one) that difference is no longer empty**: `config.timing.timeoutMs` /
`.deadlineMs` / `.retry` lost their flat top-level spelling, and every later S3 slice takes more
(`folding.*`, `input.cacheStablePrefix` / `initialMessages` / `initialUserMessage`, `tuning.cacheCapable`),
so the config-surface bucket is smaller than the leaf count by **however many S3 has retired so far** —
derive it (`CONFIG_SURFACE_OPTION_NAMES.length - configPlaneOptionNames(RUN_TOOL_LOOP_OPTION_NAMES).length`)
instead of copying a number; the buckets still have to add up to the allowlist. The totals are
not restated here on purpose — derive them (`configPlaneOptionNames(RUN_TOOL_LOOP_OPTION_NAMES).length`,
`CAPABILITY_OPTION_NAMES.length`, `NAMESPACE_CONTAINER_OPTION_NAMES.length`) rather than copying a
total that goes stale the next time a group moves.

| namespace | knobs |
| --- | --- |
| `config.input` | `system`, `cacheStablePrefix`, `initialUserMessage`, `messages` (the flat `initialMessages`), `wrapup` — **none** of them is still writable flat (the group is closed since A18); **not** `tools` (issue #527: it is a permanent top-level option, the third station) |
| `config.run` | `maxRounds`, `stallDetection`, `completion`, `replayPolicy`, `invalidArguments`, `persistence`, `outputHygiene`, `resume`, `stream`, `reflection`, `runId`, `cwd`, `parentRunId` (issue #617: nested-only from birth — it never had a flat twin, so the flat spelling is rejected on the spot; the engine only mirrors the value onto judge records / `run_outcome` / events that already carry `runId`, and omits the field entirely when the host does not set it), `controlTextLanguage` (issue #1127: also nested-only, default `"auto"` — it picks the language of the six kinds of engine-authored control text injected into the main model's context (forced wrap-up, low-budget hint, audit intercept, the two judge-opinion nudges, deliverable backfill, plus the done advisory and direction hint); `"auto"` decides from the task brief (strictly more Latin letters than CJK characters ⇒ `en`, else `zh`), and a value outside `auto`/`zh`/`en` throws `TypeError: controlTextLanguage must be "auto", "zh" or "en"`; with the default and a Chinese brief the injected text is byte-for-byte unchanged) |
| `config.tuning` | `maxTokens`, `temperature`, `topP`, `cacheCapable` |
| `config.timing` | `timeoutMs`, `deadlineMs`, `retry` |
| `config.folding` | `context`, `toolResultTtl`, `toolResultFoldMinTokens` |
| `config.guard` | `finalGuardMaxRetries`, `finalGuardTimeoutMs`, `finalGuardExtend` |
| `config.metadata` | `expert`, `user`, `task`, `requestId`, `toolContext`, `model`, `modelMetadata` — **not** `session`: the identity container is a permanent top-level option, the third station (issue #531), and the opaque payload lives in `config.folding.context.session` (issue #551) |

**Issue #229 took three names off that list.** `writeToolNames` (`["writeFile", "edit"]`),
`writeToolPathKeys` (`["path", "file_path"]`) and `maxTokenContinuations` (`3`) are **engine-internal
defaults, not host knobs**: no host ever passed them, so they were internal defaults mis-exposed as
leaves. Writing `config.run.writeToolNames` / `.writeToolPathKeys` / `.maxTokenContinuations` is now an
**unknown leaf** and throws at startup. The default *values* are untouched — the engine still treats
`writeFile`/`edit` as write tools, still reads `path` then `file_path`, and still allows three
same-round continuations (behaviour pinned by `test/loop-run-knobs-retired-261129.test.js`).

**The opaque per-run payload has exactly one home: `config.folding.context.session` (issue #551,
ruling 甲).** `config.folding.context` is a free-form shell for the fold strategy, and `session` is
its **reserved key**: the engine hands its value to `executeTool` as `context.session`.
`config.metadata.*` holds the host data the engine reads **by field name** (`expert`, `user`, `task`,
`requestId`, `toolContext`, `model`, `modelMetadata`) — it is **not** a payload home, and
`config.metadata.session` is refused with a message that names the shell. The top-level `session`
option is the run identity **container** (`session.id` / `session.modelSlot` /
`session.initialMessages`), never a second payload entry: the "two entries, one home" argument of
issue #531 is about that container and says nothing about the payload.

**Version scope of the flat spelling** (issue #498 S3, the `timing` slice). This is the first slice
that actually **retires** flat top-level keys, so the rule is stated as versions, not as "today":

| release | writing `timeoutMs` / `deadlineMs` / `retry` |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | accepted at the top level — that is the only spelling those versions know |
| 0.27.0 | **never published** (`versions` has no `0.27.0` — the published line skips it, and the gate reconciles that list live), so no host ever installed a tree in which this mattered |
| 0.28.0 and later (issue #498 S3) | **rejected on the spot** — write `config.timing.timeoutMs` / `.deadlineMs` / `.retry`. The name gate throws `unknown runToolLoop option: "timeoutMs" (its canonical home is config.timing.timeoutMs; the flat spelling is rejected)`, and the message always names the new home, because that sentence is the only thing standing between an upgrading host and a guessing game |

The three keys are the whole slice: the other config groups still accept their flat spelling, and
that has not changed. What *did* change is the mechanism hosts should rely on when reading values
back: the expansion phase still writes each of the three onto `effectiveOptions.timeoutMs` /
`.deadlineMs` / `.retry`, so **the engine's read side is unchanged** — the retirement is a
*write-spelling* change only. One consequence worth naming, because it is silent otherwise: the old
shell slot `retry.sleepImpl` is no longer reachable from a host at all. Its flat spelling is refused
by the name gate, and `config.timing.retry.sleepImpl` is refused by the "`config` holds data only"
rule; the canonical home for a retry timer is, and was, `capabilities.ports.sleepImpl`.

**Flat-spelling version policy** (issue #498 S3, the `folding` slice — the second one, and it
**retires** flat top-level keys too):

| release | writing `context` / `toolResultTtl` / `toolResultFoldMinTokens` |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | accepted at the top level — that is the only spelling those versions know |
| 0.27.0 | **never published** (`versions` has no `0.27.0` — the published line skips it, and the gate reconciles that list live), so no host ever installed a tree in which this mattered |
| 0.28.0 and later (issue #498 S3, second slice) | **rejected on the spot** — write `config.folding.context` / `config.folding.toolResultTtl` / `config.folding.toolResultFoldMinTokens`. The name gate throws `unknown runToolLoop option: "toolResultTtl" (its canonical home is config.folding.toolResultTtl; the flat spelling is rejected)` |

**Flat-spelling version policy** (issue #498 S3, the `input` group's A segment — the third slice,
and the first one whose keys live in `config.input`):

| release | writing `cacheStablePrefix` / `initialMessages` |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | accepted at the top level — that is the only spelling those versions know |
| 0.27.0 | **never published** (`versions` has no `0.27.0` — the published line skips it, and the gate reconciles that list live), so no host ever installed a tree in which this mattered |
| 0.28.0 and later (issue #498 S3, third slice) | **rejected on the spot** — write `config.input.messages` for `initialMessages`; the name gate throws `unknown runToolLoop option: "initialMessages" (its canonical home is config.input.messages; the flat spelling is rejected)`. `cacheStablePrefix` has **no home at all** any more: its `config.input` leaf was retired together with the Anthropic cache breakpoints (issue #926), so the flat spelling is now the plain `unknown runToolLoop option: "cacheStablePrefix"` |

`initialMessages` is the interesting one, and the message is the reason to read this paragraph:
**the home it names is `config.input.messages`, not `config.input.initialMessages`**. The leaf is
`messages` and the top-level key it used to be spelled as is `initialMessages` — that single rename
is the *only* entry in `CONFIG_LEAF_ALIAS_PATHS` (`src/loop/config-namespace.js`), and it is explicit
rather than derived precisely so it can be counted (one record) and checked (the leaf must exist).
Writing the old *top-level* name as a leaf (`config.input.initialMessages`) is the most common slip
and gets its own message (`unknown config.input option: "initialMessages" (… belongs to
config.input.messages)`), so the two sentences point at each other and both end at the same place.

Since this slice `config.input.messages` is a leaf **without** a top-level twin, which is the shape
issue #517 made legal on purpose (`configSchemaSelfCheck` requires "every top-level option has
exactly one home", not "every leaf has a top-level key"). Two consequences, both machine-checked:

* the expansion phase still writes the leaf onto `effectiveOptions.initialMessages`, so the engine's
  read side is unchanged — the retirement is a *write-spelling* change only (same mechanism as
  `timing` / `folding`);
* the **assembly port** is unaffected: `policy.session.initialMessages` still seeds a run (that is a
  port member, not a top-level option, and it never went through the name gate). It also means the
  flat key can still *appear* in the merged representation, so a host that writes both
  `policy.session.initialMessages` and `config.input.messages` gets one `config_override_conflict`
  event with `path: "input.messages"` — `config` wins, and it is not silent.

**Ruling (issue #571 slice 2): `config.input.messages` is the one leaf; `session.initialMessages` is a
port-level feeder.** The two channels are not peers. `config.input.messages` is where the data
lives — that is what `agent.run({ messages })` writes, what the expansion phase reads, and the only
one of the two the binding table calls a leaf. `session.initialMessages` is a **feeder**: the
`session` container's member is derived into `config.input.messages` and then fills that leaf **only
where nothing else set it**. The consequences, all three pinned by
`test/loop-create-agent-571.test.js` J4:

* the feeder alone works (`session: { initialMessages: … }` seeds the run — it is not a dead spelling);
* when both are given with **different** values the leaf wins, the feeder's value does not leak into
  the request, and exactly **one** `config_override_conflict` (`path: "input.messages"`, key
  `initialMessages`) is emitted — two sources, different values, no silence;
* the container's other member, `session.id`, derives the same way onto `config.run.runId`.

The feeder is **not** retired: it is the port's spelling of the seed (issue #513 / #544 / #550 made
it a container member), so retiring it would break hosts. What the ruling removes is the ambiguity:
there is one leaf, and the other spelling is a one-way feeder into it.

**Flat-spelling version policy** (issue #498 S3, the `input` group's A2b segment — the fourth slice,
and the one that closes `config.input`: every member of that group is now nested-only):

| release | writing `initialUserMessage` |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | accepted at the top level — that is the only spelling those versions know |
| 0.27.0 | **never published** (`versions` has no `0.27.0` — the published line skips it, and the gate reconciles that list live), so no host ever installed a tree in which this mattered |
| 0.28.0 and later (issue #498 S3, fourth slice) | **rejected on the spot** — write `config.input.initialUserMessage`. The name gate throws `unknown runToolLoop option: "initialUserMessage" (its canonical home is config.input.initialUserMessage; the flat spelling is rejected)` |

This is the seed message of a run — the one key almost every host writes, which is why it is worth
spelling out. Two properties hold, both machine-checked:

* the leaf stays in `CONFIG_NAMESPACE_SCHEMA.input` (`src/loop/config-namespace.js`) even though it
  has no top-level twin any more — that is the #517 shape (`config.input.messages` had it first), and
  the expansion phase still writes it onto `effectiveOptions.initialUserMessage`, so **the engine's
  read side is unchanged**;
* `initialMessages` still wins over it on the read side when both are present (that precedence is
  untouched), so a resumed run with seed history ignores the seed message exactly as before.

One consequence worth naming: an explicit call-level `config` **replaces** `policy.config` wholesale
(the pre-existing merge rule). Now that the seed
lives in `config.input`, a host that puts its seed in `policy.config.input.initialUserMessage` and
then passes a call-level `config` for something else loses the policy one — same rule as before, but
it now reaches a key nearly every host uses.

**What the diagnostic does and does not report (issue #524, measured on the assembly-port route).**
The `config_override_conflict` event lists **leaves both sources set to different values**, so it
fires exactly when the two trees overlap: `policy.config.input.initialUserMessage = "A"` plus a
call-level `config.input.initialUserMessage = "B"` yields one event carrying
`conflicts: [{path: "input.initialUserMessage", key: "initialUserMessage"}]`. The paragraph's own
case — a call-level `config` written **for something else** (say only `config.run.*`) — overlaps on
no leaf, and that whole-tree override is reported by **nothing at all**: zero events, no field in
the terminal payload. There is currently **no** observation point that would make that silent case
visible without an observer — the run emits nothing there (no event, no terminal-payload field); the semantics themselves are unchanged (issue #406 R6: one source per value, no deep
merge), and the seed is deliberately not moved a second time (issue #524 ruling). This paragraph
describes `runToolLoop` itself (the direct route, and the shape a host builds by passing `config`
alongside `assemblyPort`). On the **wrapper** route that silent case no longer exists: since issue
#571 slice 2 the tree `createAgent` hands over is seeded from a copy of `policy.config`, so nothing
is lost and there is nothing to report.

**Flat-spelling version policy** (issue #498 S3, the `tuning` slice — the fifth slice, and the first
one that retires a **scalar** knob instead of a shell):

| release | writing `cacheCapable` |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | accepted at the top level — that is the only spelling those versions know |
| 0.27.0 | **never published** (`versions` has no `0.27.0` — the published line skips it, and the gate reconciles that list live), so no host ever installed a tree in which this mattered |
| 0.28.0 and later (issue #498 S3, fifth slice) | **rejected on the spot** — write `config.tuning.cacheCapable`. The name gate throws `unknown runToolLoop option: "cacheCapable" (its canonical home is config.tuning.cacheCapable; the flat spelling is rejected)` |

Two properties hold, both machine-checked:

* the expansion phase still writes it onto `effectiveOptions.cacheCapable`, so **the engine's read side
  is unchanged** — the only reader is the TTL-folding default (`cacheCapable === true` together with
  no explicit `toolResultTtl` ⇒ tool-result TTL folding off). The retirement is a *write-spelling*
  change only, exactly like the four slices before it;
* the rejection message names **one station and only one**. Every earlier slice could not say that:
  `context` and `retry` are **mixed shells**, so their message appends a second station
  (`capabilities.hooks.<name>` / `capabilities.ports.<name>`). `cacheCapable` is a boolean, it has no
  behaviour members, and the second station is derived from `CAPABILITY_SLOT_DESTINATIONS`
  (`src/loop/capabilities-namespace.js`), which registers nothing for it — so the message deliberately
  carries **no** `capabilities.*` hint. That is a derived
  fact, not a promise: if the key ever grows a behaviour member the second station appears on its own,
  and the suite goes red if the message does not follow.

One naming trap is worth spelling out, because the same word lives on **two different surfaces**.
The `cacheCapable` this section retires is the **`runToolLoop` option**. The other one is the
**model-slot / config-file** field `slots.default.cacheCapable` (`src/config/env.js` reads it from
`CACHE_CAPABLE`; `bin/config.js` forwards it; `bin/cli.js` reads it in `resolveToolResultTtl`) — that
surface never went through the name gate, it is unchanged by this slice, and writing it is still
correct. Do not "migrate" a config file into `config.tuning`.

**Flat-spelling version policy for the `guard` group** (issue #498 S3, the `guard` slice — the sixth
slice, and the first one that retires **three** keys at once, all of them scalars):

| release | writing `finalGuardMaxRetries` / `finalGuardTimeoutMs` / `finalGuardExtend` |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | accepted at the top level — that is the only spelling those versions know |
| 0.27.0 | **never published** (`versions` has no `0.27.0` — the published line skips it, and the gate reconciles that list live), so no host ever installed a tree in which this mattered |
| 0.28.0 and later (issue #498 S3, sixth slice) | **rejected on the spot** — write `config.guard.finalGuardMaxRetries` / `config.guard.finalGuardTimeoutMs` / `config.guard.finalGuardExtend`. The name gate throws `unknown runToolLoop option: "finalGuardTimeoutMs" (its canonical home is config.guard.finalGuardTimeoutMs; the flat spelling is rejected)` |

Two properties hold, both machine-checked:

* the expansion phase still writes each of them onto `effectiveOptions.finalGuardMaxRetries` /
  `.finalGuardTimeoutMs` / `.finalGuardExtend`, so **the engine's read side is unchanged** — the three
  readers are the retry limit, the per-attempt guard deadline, and the budget-stop bridge, and none of
  them was touched. The leaf stays in `CONFIG_NAMESPACE_SCHEMA.guard` (`src/loop/config-namespace.js`)
  even though the top-level key left `RUN_TOOL_LOOP_OPTION_NAMES`
  (`src/loop/option-normalization.js`): deleting the flat key is **not** deleting the leaf. Retirement
  is a *write-spelling* change only, exactly like the five slices before it;
* the rejection message names **one station and only one**. All three values are scalars, so nothing is
  registered for them in `CAPABILITY_SLOT_DESTINATIONS`
  (`src/loop/capabilities-namespace.js`) and the message deliberately carries **no** `capabilities.*`
  hint. Derived, not promised: a behaviour member would make the second station appear on its own.

**Two names this slice does not touch, and one it must not be confused with.** `finalGuard` is a
**hook**, not data: its value must be a function, so it has no config home at all — it lives in
`capabilities.hooks.finalGuard` and the flat top-level spelling stays legal until **S9** retires it.
`finalGuardVerdict` is an **engine-internal** key: a host may neither write it nor find it in the config
tree, so writing it is still rejected and the message carries **no** canonical-home hint (there is no
home to name). Neither name appears in `CONFIG_NAMESPACE_SCHEMA.guard`.

**Flat-spelling version policy for the `tuning` group** (issue #498 S3, the `tuning` slice's A5
segment — the seventh slice, and the one that closes `config.tuning`: `cacheCapable` left in the A3
segment, these three are the rest of the group):

| release | writing `maxTokens` / `temperature` / `topP` |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | accepted at the top level — that is the only spelling those versions know |
| 0.27.0 | **never published** (`versions` has no `0.27.0` — the published line skips it, and the gate reconciles that list live), so no host ever installed a tree in which this mattered |
| 0.28.0 and later (issue #498 S3, seventh slice) | **rejected on the spot** — write `config.tuning.maxTokens` / `config.tuning.temperature` / `config.tuning.topP`. The name gate throws `unknown runToolLoop option: "maxTokens" (its canonical home is config.tuning.maxTokens; the flat spelling is rejected)` |

Two properties hold, both machine-checked:

* the expansion phase still writes each of them onto `effectiveOptions.maxTokens` / `.temperature` /
  `.topP`, so **the engine's read side is unchanged** — the readers are the request assembly in
  `src/loop/provider-runner.js` and `src/loop/termination.js`, and neither was touched. The leaves stay
  in `CONFIG_NAMESPACE_SCHEMA.tuning` (`src/loop/config-namespace.js`) even though the top-level keys
  left `RUN_TOOL_LOOP_OPTION_NAMES` (`src/loop/option-normalization.js`): deleting the flat key is
  **not** deleting the leaf. Retirement is a *write-spelling* change only, exactly like the six slices
  before it;
* the rejection message names **one station and only one**. All three values are scalars, so nothing is
  registered for them in `CAPABILITY_SLOT_DESTINATIONS`
  (`src/loop/capabilities-namespace.js`) and the message deliberately carries **no** `capabilities.*`
  hint. Derived, not promised: a behaviour member would make the second station appear on its own.

**These three words live on five other planes, and this slice moved none of them.** That is the whole
reason this group needed its own paragraph: a repo-wide grep for `maxTokens` returns far more than the
option that just retired, and migrating any of the rest would be a regression. Concretely:

| plane | where it lives | status |
| --- | --- | --- |
| `runToolLoop` top-level option | `RUN_TOOL_LOOP_OPTION_NAMES` (`src/loop/option-normalization.js`) | **retired by this slice** (the only one that moved) |
| `config.tuning.*` | `CONFIG_NAMESPACE_SCHEMA.tuning` (`src/loop/config-namespace.js`) | the canonical home — write here |
| model-slot / config-file field `slots.default.maxTokens` | read by `createProviderForSlot` (`src/config/slot-provider.js`) and forwarded by `bin/cli.js`; it flattens to the request's `max_tokens` | **untouched** — a config file is not a `runToolLoop` option and never went through the name gate |
| config-file sampling defaults `temperature` / `topP` | `src/config/env.js` (`TEMPERATURE` / `TOP_P`) | **untouched** — same reason |
| assembly `policy.maxTokens` | `src/assembly.js` — a port member, not a top-level option | **untouched**; it still reaches the request body |
| provider request fields `maxTokens` / `temperature` / `topP` | `src/providers/openai.js` | **untouched** — that is the engine's *read* side, and the expansion phase feeds it |

One near-miss worth naming: `maxTokenContinuations` is a **different key**. At the time of this slice
it lived at `config.run.maxTokenContinuations` and still accepted the flat spelling; issue #229 later
took the leaf away — it is an **engine-internal default (`3`), not a host knob** any more. A
whole-word grep for `maxTokens` drags it in; it is not part of this slice.

**Flat-spelling version policy for the `input` group's A6 segment** (issue #498 S3, the eighth
slice — the one that was supposed to close `config.input`; it does **not**, see below):

| release | writing `system` |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | accepted at the top level — that is the only spelling those versions know |
| 0.27.0 | **never published** (`versions` has no `0.27.0` — the published line skips it, and the gate reconciles that list live), so no host ever installed a tree in which this mattered |
| 0.28.0 and later (issue #498 S3, eighth slice) | **rejected on the spot** — write `config.input.system`. The name gate throws `unknown runToolLoop option: "system" (its canonical home is config.input.system; the flat spelling is rejected)` |

Two properties hold, both machine-checked:

* the expansion phase still writes it onto `effectiveOptions.system`, so **the engine's read side is
  unchanged** — the reader is the system-prompt assembly that folds the wrap-up instruction in
  (`src/loop/orchestrator.js`), and it was not touched. The leaf stays in
  `CONFIG_NAMESPACE_SCHEMA.input` (`src/loop/config-namespace.js`) even though the top-level key left
  `RUN_TOOL_LOOP_OPTION_NAMES` (`src/loop/option-normalization.js`): deleting the flat key is **not**
  deleting the leaf. Retirement is a *write-spelling* change only, exactly like the seven slices
  before it;
* the rejection message names **one station and only one**. The value is a scalar, so nothing is
  registered for it in `CAPABILITY_SLOT_DESTINATIONS` (`src/loop/capabilities-namespace.js`) and the
  message deliberately carries **no** `capabilities.*` hint. The *function-value* message for this
  same leaf goes one step further and says outright that there is no capability home for it — `system`
  is a data key, so the fix is "pass plain data", not "move it to the capability surface".

**`config.input` is closed — no leaf of it has a flat twin any more; `tools` is not a config key at
all (issue #527).** The A6 slice returned `tools` pending a ruling and deferred `wrapup`; both
rulings have landed. The keys are pinned in `test/loop-input-keys-slice-498s3a6.test.js` (G1–G5, S),
`test/loop-input-keys-slice-498s3a18.test.js` (P/G/F/R/N/S) and
`test/loop-config-namespace-497.test.js` (I3):

* **`tools` is a permanent top-level option — the third station — alongside `provider` /
  `executeTool` / `store`.** The A6 reachability check proved the reason: a host may hand in tool
  definitions whose entries carry **function members** — `handler`, `validate`, `execute`, or a
  function inside `inputSchema`. Every one of those shapes is **accepted** through the flat `tools`
  and would be **rejected** at `config.input.tools`, because `config` holds data only (the subtree
  must survive a JSON round-trip, so a function value is refused at intake with its full path). At
  the same time the engine never calls those members, so `tools` is not a capability either — the
  adapter projects each entry down to `{name, description, inputSchema}` (the OpenAI projection in
  `src/messages/canonical.js`). The #527 ruling therefore **removed the leaf**: `tools` lives only at
  the top level, and writing `config.input.tools` is rejected on the spot as an **unknown leaf**
  whose message points at the third station, at the top level:

  ```text
  unknown config.input option: "tools" ("tools" is a permanent top-level option — the third station —
  write it at the top level: tools: …)
  ```

  **Shape (issue #1091, M1): an array, or a thunk `() => ToolSchema[]`.** `tools: [{ name, description,
  inputSchema, replay? }]` is the array form; `tools: () => [...]` is the function form, resolved **once
  per round, before that round's compaction decision and its request** — so a host may swap the declared
  set mid-run (the deferred-tool flow: `scene_tools` loads a tool during round N, and round N+1 is the
  first request that carries it; several `tool_use` blocks inside one round still face the same
  declaration, which is a structural limit of the request shape, not a gap). Whatever set a round
  resolves is what that round's numbers are derived from: the tool-definition token estimate, the derived
  `budgetTokens` and the window hard-limit check are recomputed **per round** (a thunk that returns a
  non-array is refused with `TypeError: tools() must return an array of tool definitions`). The array
  form keeps every observable it has today: one resolution, the same set, the same numbers.
  The engine treats the startup resolution as **the first round's resolution**: `refreshToolSurfaceForRound`
  reuses it instead of calling the thunk again on round 1, so a fresh run calls the thunk exactly once for
  its first round. For that reuse to be sound the thunk must be **pure and idempotent** — the same declared
  set on repeat calls within a round, and no side effect the engine could trip by resolving once more.

  **Deferred tools (issue #1091, M2–M4).** A scene entry may carry `exposure: "deferred"`, which means
  **indexed but not declared**: it stays out of the prompt until the host loads it. The assembly point is
  `assembleToolSurface({ parts, loaded })` (`src/tools/surface.js`, also re-exported by `erix-agent/tools`),
  returning `{ definitions, deferred, executors, errors }` — `definitions` is that round's declared set
  (`direct` entries plus whatever names are in `loaded`), `deferred` is the metadata of the unloaded ones
  (**every field kept, `replay` included**), and `executors` — together with the registry's schema side —
  always covers **the whole catalog**, so a deferred tool the model happens to name still executes instead
  of coming back as an unknown tool. Loading state belongs to the host: `createToolLoadState()` hands out
  `{ loaded, load, isLoaded, names, rebuildFromRecords, rebuildFromRunState }`, and
  `createSceneToolsTool({ getDeferredByScene, getLoaded, load })` (issue #1099) is an opt-in `scene_tools` part
  that **expands a whole scene by id** — the scene catalog in the system prompt already carries every scene's
  id + summary, so the id is the handle and the summary is the index (no term matching, no scoring, no recall).
  Its five semantics: (1) **expand the entire scene**, not a subset; (2) an **unknown id is an explicit error**
  that lists the loadable scene ids instead of returning silence; (3) a **per-load cap of 40 tools** — a single
  scene larger than 40 is refused with “场景太大，请拆细”; (4) **idempotent** — already-loaded tools are not
  counted twice and are reported under `already` in `details`; (5) **load and display are separate** — the
  returned listing is capped at 8000 chars but the **load is always complete**, and when truncated it states
  “已装载全部 N 个，这里只列出前 M 个”. It reads the grouping from
  `createSceneSurface({ store, selected, loadState }).deferredByScene()`, which returns `Map<sceneId, definition[]>`
  for every scene that has deferred tools (value = that scene's full deferred definitions), so `scene_tools`
  can tell a fully-loaded scene (`already`) from a genuinely unknown id. Hiding fully-loaded scenes from the
  catalog is a separate concern (the catalog recomputes per round); `deferredByScene` and the catalog are independent.. Persistence has two
  layers with different authority: the round record's `toolSurface` delta (`{ declared, added, removed }`,
  written **only when the declared set actually changed**) is the **fact source** —
  `rebuildLoadedToolNames(records)` reads it and it survives compaction — while `deterministic.loadedTools`
  in run state is a **snapshot** for direct reads, deliberately **not** `deterministic.tools` (that one is a
  call/failure counter table trimmed to 16 entries). The snapshot is trimmed to 64 names and records
  `omitted`; when `omitted > 0` it is **incomplete**, and `rebuildFromRunState` reports that
  (`{ names, incomplete, omitted }`) instead of failing silently — the round records stay authoritative, so
  the merge order is **run state first, records second** (`rebuildFromRecords` clears and rebuilds from the
  fact source, so the merged set equals the records' full set). And `exposure` says nothing about side effects: the
  write-tool and read-only sets stay name-based, never inferred from exposure.

  **Skill-pack `exposure: "auto"` policy (issue #1103).** `buildSkillTools({ exposure: "auto" })` decides per skill pack whether its tools ship deferred, and the criterion is the **schema token cost**, not the tool count: it computes `estimateToolDefinitionTokens(tools)` over the pack's tools and defers the whole pack only when that estimate exceeds `AUTO_DEFER_TOKEN_THRESHOLD` (2,000, `src/skills/loader.js`). The threshold is the round-3 break-even: loading a deferred scene costs roughly one extra round-trip ≈ 6,000 input tokens, so deferring only pays off when `T × 3 > 6,000`, i.e. `T > 2,000`. Small packs therefore ship **direct** under `"auto"` (`todo` ≈ 254 tokens, `getTime` ≈ 49); to lazily load a small pack a host must declare `exposure: "deferred"` on its tools explicitly in the manifest — `"auto"` only catches genuinely heavy packs. A tool's own explicit `"direct"` / `"deferred"` always overrides the policy.

  **Scene factory `createScene` (issue #1093, M1).** Every tool factory is now built through one two-layer
  primitive, `createScene({ id, summary, tools })` (`src/tools/scene.js`, re-exported by `erix-agent/tools`),
  which returns `{ id, summary, definitions, executeTool }`. Each `tools[]` entry is a full definition
  (`name`, `description`, `inputSchema`, `exposure`, `replay`) **plus a required `execute(input, ctx)`**;
  `createScene` strips only the `execute` key to produce `definitions` and keeps every other key in its
  original order (the definitions a host sees are byte-for-byte what the tools declared). **`execute` is
  mandatory: a tool without it is refused at construction with `TypeError`** — never a silent "declared but
  can't run". Names must be unique inside a scene (a duplicate throws), `exposure` accepts only `direct` /
  `deferred`, and `replay` only `safe` / `unsafe`. `executeTool(name, input, context)` dispatches by name and
  **throws for an unknown name, carrying the scene id in the message** (`未知工具：<name>（场景 <id>）`); it also
  accepts the structured `{ id, name, input, context, signal }` call shape (`id`→`context.toolUseId`,
  top-level `signal`→`context.signal`). **Construction-time dependencies (`cwd`, `notesDir`, `readLedgerRows`,
  …) are closed over inside each tool's own `execute`, never passed through `createScene`'s signature** — a
  tool's own `inputSchema` + `description` is its usage contract; there is no unified input shape across tools.
  The per-factory dual-form `executeTool(firstArg, positionalInput, positionalContext)` adapters are gone:
  name dispatch lives in `createScene` alone.

   **Intentional contract change — unknown tool name (issue #1093).** On `main`, `createBuiltinNotesTools` /
   `createDelegateTool` routed an unknown tool name through `createToolRegistry`, which **returned the string**
   `Unknown tool: <name>` — a tool-shaped value, not a thrown error. Building those scenes through `createScene`
   changes that contract on purpose: an unknown name now **throws** (the message carries the scene id) instead of
   being dressed up as a tool result, so an unknown tool name is no longer disguised as model-visible tool output.
   A direct caller that invokes one of these factories’ `executeTool` with a possibly-unknown name must wrap the
   call in `try`/`catch` (or check the name against `definitions` first). Callers going through `runToolLoop` / the
   assembled surface are unaffected: the surface’s registry still answers an unknown name with
   `Unknown tool: <name>`. We deliberately did **not** revert `createScene` to the string form.

  **Scene manifest `scenes` (issue #1093, M2).** `assembleToolSurface` now also returns `scenes:
  [{ id, summary, declared: string[], deferred: string[] }]` — one entry per part that carries BOTH an `id`
  and a non-empty `summary`. `declared` lists the names in that round's declared set (direct plus loaded
  deferred); `deferred` lists the still-unloaded deferred names (it shrinks as `loaded` grows, and empties
  once a scene's deferred tools are all loaded). A part without `id` / `summary` is an **anonymous scene**:
  assembled exactly as before (its definitions and executors land in the surface) but it does **not** appear
  in `scenes`.

  **Scene catalog (issue #1093, M3–M4).** `renderSceneCatalog(scenes, { maxChars = 4096 })`
  (`src/tools/scene-catalog.js`, re-exported) is a pure function that turns the manifest into a block for the
  system prompt: it lists **only scenes that still have unloaded deferred tools** (an all-`direct` scene is
  already declared and is not listed), one line each — `- <id> — <summary>（N 个未声明工具）` where `N` is
  `scene.deferred.length`; an over-long summary is truncated in place. Total length is capped at `maxChars`
  (default **4096**); when it would exceed the cap the block is trimmed **whole-line** and ends with
  `… (+N more scene(s); narrow with scene_tools)`. With nothing to list it returns `undefined` (no empty
  section is injected). Injecting it is the host's call: pass `systemCatalog: () => string | undefined` to
  `runToolLoop` — a **top-level option** like `tools` (it is a function, so it cannot live in the data-only
  `config`). The engine calls it **once per round, alongside the tool-surface refresh**, and appends its text
  **after the fixed `config.input.system`** and before the wrap-up instruction, so the fixed prefix stays
  byte-stable and the catalog is the only thing that moves between rounds: after `scene_tools` loads a
  scene's deferred tools, that scene's line drops out on the next round and those tools appear in that
  round's `tools`.

  The engine's read side is unchanged: it still reads `effectiveOptions.tools`, and the flat
  spelling is the one the host writes. `config.input.tools` is gone for **every** shape — plain data,
  arrays, scalars and `undefined` alike (G5) — so this is a closed door, not a narrowed one.

  | release | writing `config.input.tools` |
  | --- | --- |
  | 0.26.0 and earlier (the last **published** release) | the `config` namespace did not exist yet, so no host ever wrote this path — there is no migration cost |
  | 0.27.0 | **never published** (`versions` has no `0.27.0` — the published line skips it, and the gate reconciles that list live), so no host ever installed a tree in which this mattered |
  | 0.28.0 and later (issue #527) | **rejected on the spot** — write the top-level `tools`; the leaf is not on the schema and the message names the third station |

* **`wrapup` is retired (issue #498 S3 A18) — the last flat twin of the group.** The order the A6
  slice prescribed was followed exactly: the fixture-level translation point came first (#528 added
  `withInputFamily` next to `withSeed` / `withRunFamily` in `test/helpers/run-direct.js`, so the 88
  existing call sites kept their spelling), the key came second. The ruling (#495) accepted the
  **narrowing**: a *function* value used to be flat-accepted (the engine only ever evaluates
  `wrapup !== false` in `src/loop/orchestrator.js`, so a function was merely truthy and was **never
  called**; the JSDoc has always declared `wrapup?: boolean`), and the config subtree holds data
  only. So the function shape is refused on **both** spellings now, and the schema was **not**
  relaxed to keep the flat door open. This is deliberately **not** the `reflection` treatment
  (issue #530): there the members really are called, so that group has to split into a data half and
  a behaviour half — `wrapup` has no behaviour half to preserve.

  | release | writing the flat `wrapup` | writing `config.input.wrapup` |
  | --- | --- | --- |
  | 0.26.0 and earlier (the last **published** release) | legal — and it was the only spelling (the `config` namespace did not exist yet) | n/a (no `config` namespace) |
  | 0.27.0 | **never published** (`versions` has no `0.27.0` — the published line skips it, and the gate reconciles that list live), so no host ever installed a tree in which this mattered | **never published** either |
  | 0.28.0 and later (issue #498 S3 A18) | **rejected on the spot** — the message names the new home: `unknown runToolLoop option: "wrapup" (its canonical home is config.input.wrapup; the flat spelling is rejected)` | the one legal spelling; the leaf is still on the schema and the expansion phase writes it back onto `effectiveOptions.wrapup`, so every engine-side reader is unchanged |

The accounting is machine-derived rather than remembered: the `input` group now has **zero** members
with a flat twin, and the suite proves it by **derivation** rather than by counting leaves — it asks
`configPathForOption` about every allowlisted name and asserts that no answer starts with `input.`
(`test/loop-input-keys-slice-498s3a18.test.js`, segment N). That is why nobody has to restate "how
many leaves the group has today": the criterion is about the mapping, not about the count. The
third station is derived in both directions too: the keys with **no nested home** (`configPathForOption`
and `capabilitiesPathForOption` both `undefined`) are exactly `TOP_LEVEL_SURFACE_OPTION_NAMES` plus the
two containers — so its size is exactly `TOP_LEVEL_SURFACE_OPTION_NAMES.length + 2` and it grows only
when a permanent top-level option is added (measure it against those two lists rather than trusting a
remembered integer: today that is thirteen, the eleven members of the list plus `config` and
`capabilities`). Re-adding
the `config.input.tools` leaf makes the self-check red and names the key, which is the reverse proof
that the account is live rather than a copied expectation.

**These three words live on six other planes, and this slice moved none of them.** A repo-wide grep
for `system` / `tools` / `wrapup` returns far more than the three options, and migrating any of the
rest would be a regression:

| plane | where it lives | status |
| --- | --- | --- |
| `runToolLoop` top-level option | `RUN_TOOL_LOOP_OPTION_NAMES` (`src/loop/option-normalization.js`) | `system` **retired by the A6 slice**; `wrapup` **retired by A18** (its flat spelling is rejected, home `config.input.wrapup`); `tools` is a **permanent top-level option** (the third station, same class as `provider` / `executeTool` / `store`) — it has no nested home at all |
| `config.input.*` | `CONFIG_NAMESPACE_SCHEMA.input` (`src/loop/config-namespace.js`) | the canonical home for **data** leaves — `tools` is **not** one of them since #527 (the leaf was removed) |
| provider request field `system` / OpenAI `role: "system"` | `src/messages/canonical.js` | **untouched** — that is the engine's *read* side, and the expansion phase feeds it |
| `systemPrompt` / `systemPromptMode` / `systemPromptFile` | issue #505's two slices — **independent options**, never members of this group | **untouched**; neither is a `runToolLoop` top-level key, and neither has a config home |
| the reflection wrap-up container (`config.run.reflection.wrapupNormalize`) | `src/loop/orchestrator.js`, `src/reflection/wrapup.js` | **untouched** — a different thing from the top-level boolean `wrapup` |
| `erix-agent/tools` subpath export and the tool registry (`src/tools/index.js`) | capability surface | **untouched** — a module export, not an option key |

The `context` row carries one sentence that **must** be read: it is a **mixed shell** — it holds
data members (`budgetTokens` / `keepRounds` / a strategy *name*) **and** behaviour members (the four
functions `onBeforeFold` / `onAfterFold` / `stubFor` / `recoveryHint`, plus the
object form of `strategy`), while `config` holds **data only** (the subtree must survive a JSON
round-trip unchanged). So when the top-level `context` is rejected, the message names **both
stations in one sentence**:

```text
unknown runToolLoop option: "context" (its canonical home is config.folding.context; the flat spelling is rejected)
  — this shell holds both data and functions: write data as config.folding.context.<leaf>,
    and behaviour members as capabilities.hooks.<name>
    (onBeforeFold / onAfterFold / stubFor / recoveryHint) or capabilities.ports.strategy
```

> **Retired (issue #898, BREAKING).** `protectedMessage` — the knob that marked a message as
> un-foldable — is gone from both spellings (`config.folding.context.protectedMessage` and
> `capabilities.hooks.protectedMessage`), and so is `compactionStats[].protectedDowngraded` (nothing
> is downgraded any more, so the counter had no meaning). Rounds are now folded on the budget alone.
> The predicate the CLI used to bind into the knob, `isRealUser` (`src/compact/helpers.js`), is **not**
> retired: the fold and anchor surfaces still use it to find the real user turn.
> Writing the old `context` key is treated exactly like `context.onFoldSummary` after #499 — one
> `context_unknown_option` on the assembly-port route, silence on the fine-grained route, **no throw**
> — while `capabilities.hooks.protectedMessage` is refused as an unknown `hooks` member. Nothing is
> lost with the knob: a folded round's original text stays reachable verbatim through `recall_read`
> (issue #896), which reads it out of the ledger by round number. It also answers `pattern` — a
> **grep over the ledger**, substring by default and regex when the pattern carries metacharacters
> (an invalid regex falls back to substring instead of throwing) — so "I know it was written down
> somewhere" does not require remembering *which* round. Both modes are hard-capped (300 tokens per
> excerpt, 5 excerpts, 1500 tokens per call) and **always say which state they are in**: `found`,
> `no_match` (searched and absent), `truncated` (the archive clamped this text, so a miss may be a
> fragment), `unrecoverable` (the round is there but its body was never stored) and `empty` (nothing
> was ever written). `no_match` is deliberately **not** folded into `empty`: a model told "no match"
> when the text was merely clamped would conclude the history never existed.

Naming only one station sends the host into a second wall: putting `onBeforeFold` into
`config.folding.context` is refused by "`config` holds data only", and only *that* message mentions
`capabilities.hooks.onBeforeFold`. Both stations have to appear in the **same** sentence — during an
upgrade it is the only signpost there is. The sentence is derived from `CAPABILITY_SLOT_DESTINATIONS`
(not a `context` special case), so every shell that holds both data and behaviour gets its second
station automatically: for `retry` it is `capabilities.ports.sleepImpl`.

The read side is unchanged: the expansion phase writes these three leaves onto
`effectiveOptions.context` / `.toolResultTtl` / `.toolResultFoldMinTokens`, so **the engine's read
side did not change by a single line**. The assembly port's `policy.context` is **not** narrowed
(function leaves still get through it, with 0.26 semantics), but the shipped contract only promises
`capabilities.*`.

The `config.observers` group that 0.27.0 carried is **gone in 0.28.0** (issue #498 S4a): a callback
is not data, and a `config` subtree that holds one cannot survive a JSON round-trip. Callbacks live
in `capabilities.hooks` (next section). `finalGuard` left the table for the same reason — its value
*must* be a function, so by the criterion below it is a behaviour carrier, not data; the flat
top-level `finalGuard` is untouched, and its nested home is `capabilities.hooks.finalGuard`
(issue #498 S4b). `deliverables` left the table in the same slice, for the same reason: every entry
carries a function `check`, so it lives in `capabilities.checks.deliverables`. The `prompt` group
was renamed `input` (issue #498 S4b) and now also carries `tools` — see the historical note on
`tools` further down.

Five rules govern it:

- **Precedence** — when the same knob is given both ways, `config.*` wins. The flat key keeps being
  accepted and behaves exactly as before whenever it is the only spelling. A leaf set to
  `undefined` is verbatim "not provided" (the same rule the flat merge uses), so it neither
  overrides a flat value nor counts as a conflict.
- **Conflicts are not silent** — when both spellings are present with **different** values the
  engine emits one `config_override_conflict` event before the first round:
  `{ type: "config_override_conflict", runId?, conflicts: [{ path, key }], detail }`. The payload
  carries paths and key names only (values may be functions or large objects). An observer that
  throws on that event is isolated like every other observer channel — recorded through
  `onObserverError`, and the run continues.
  **The same event covers the second pair of sources** (issue #497 review R4): the assembly port's
  `policy.config` and the call-level `config` are two spellings of the *same* tree, and the
  call-level one wins as a **whole tree** (the pre-existing "last writer wins" merge rule, kept
  byte for byte). That override is reported leaf by leaf through the same event and the same
  fields: every leaf that both sources set to **different** values appears once in `conflicts`
  (`{ path, key }`, deduplicated by path, ordered by schema group then declaration order). Equal
  values, or a leaf only one side sets, are not conflicts — and note the flip side of a whole-tree
  override: a leaf that only the overridden tree sets is **dropped** (it falls back to the
  default), so do not use the two sources as a per-leaf merge. Measured before this fix: policy
  `run.maxRounds: 4` plus call-level `1` ran **1** round and emitted **zero** events.
- **Structural equivalence** — the same configuration written flat and written as `config` produces
  the same `effectiveOptions`, key for key. Expansion runs on the **merged** representation (after
  the assembly port has been folded in, before the semantic phase), so a `config` value goes
  through exactly the same validation as its flat twin: a misspelled summarizer knob under
  `config.folding.context` throws the same message as under the flat `context`, and
  `config.timing.retry.sleepImpl` is no longer a callback field at
    all (#520): the engine reads the timer only from `capabilities.ports.sleepImpl`, so a function under
    `config` is refused as a function and a non-function value there stays inert data.
- **Function values are refused at intake** (issue #498 S4a). A JSON round-trip check is a
  post-mortem; refusal is the guarantee that "you thought you configured it, and it was never
  configured" cannot happen. The whole `config` subtree is walked node by node — arrays included —
  and any function value throws at startup with the **full path** named
  (`config.folding.context.onBeforeFold`, not `onBeforeFold`): what the `config` plane really holds is data, and every
    shell this sentence used to name is now refused there — the invoked fields live in the capability plane:
    `capabilities.ports.sleepImpl` (#520), `capabilities.hooks.onReflection` and
    `capabilities.ports.judgeProvider` (#530), and `capabilities.hooks.onBeforeFold` /
    `capabilities.hooks.onAfterFold`. The message also names the canonical home, **by real path**: `capabilities.hooks.<name>`
  for a host callback (`config.folding.context.onBeforeFold` → `capabilities.hooks.onBeforeFold`),
  `capabilities.checks.deliverables` for a deliverables check, and `capabilities.ports.<slot>` for a
  port implementation — `config.timing.retry.sleepImpl` → `capabilities.ports.sleepImpl`,
  `config.run.reflection.judge.provider` → `capabilities.ports.judgeProvider`,
  `config.folding.context.strategy` (and anything below it) → `capabilities.ports.strategy`. The
  mapping is not guessed from the leaf name alone: the full path is matched against the registered
  destinations (`CAPABILITY_SLOT_DESTINATIONS` (`src/loop/capabilities-namespace.js`)), so a leaf
  whose name says nothing (`provider`) still lands on its real slot. A config **data** key (such as
  `config.input.wrapup`) has no capability home at all, and the message says exactly that — `there is
  no capability home for it: …` — instead of inventing one. Nothing is "accepted and then dropped
  during expansion" — the throw happens **before any host port is read**. Two leaves that used to be
  the awkward part of this rule are simply not config keys any more: `config.guard.finalGuard` and
  `config.guard.deliverables` (issue #498 S4b) — see the table above and the `capabilities` section
  below. **History**: before issue #498 S4c this paragraph ended the sentence with "or the matching
  capability port slot", which pointed at a slot that did not exist yet (there was no
  `capabilities.ports`); that is why the paths above are spelled out now.
- **Capability keys are refused** — the 22 capability options in
  `CAPABILITY_OPTION_NAMES` (`src/loop/config-namespace.js`) are not configuration: `provider`,
  `executeTool`, `store`, `modelConfig`, `assemblyPort`, `signal`, `todoStateProvider`,
  `semanticStateProvider`, `onEvent`, `onObserverError`, `onPersistenceError`, `diagnostics`, the
  eight observer channels (`onRound`, `onJudge`, `onToolResult`, `onDelta`, `onReasoningDelta`,
  `onToolCall`, `onUsage`, `onFoldSummary`), `finalGuard` and `deliverables`. Writing one inside
  `config` (at the top level or under a group) throws at startup and names the key; the message also
  names the new home when there is one (`capabilities.hooks.<name>` / `capabilities.checks.<leaf>`),
  and the error carries the same `via` tag as every other gate error (`"direct"` / `"assembly"`).
  The nine leaves that only exist as capability **slots** (eight from issue #498 S4c plus `hooks.nextUserTurn` from issue #753 C1; `hooks.continuityProvider` left with the whole session continuity feature, issues #568/#589/#598/#640) are not on that list
  because they are not top-level options at all: writing `sleepImpl` / `onBeforeFold` / … at the top
  of `config`, or one group too high (`config.timing.sleepImpl`, `config.folding.onBeforeFold`),
  answers `unknown config.<group> option: … (… belongs to capabilities.<group>.<leaf>)`, and writing
  one in its real nested home (`config.timing.retry.sleepImpl`) hits the function-value refusal above.
  **This narrowing applies to the new namespace only**:
  the direct-route precedence rule (an explicit fine-grained option beating the same-named member the
  assembly port supplies, `src/loop/option-normalization.js`) is a **different story since 0.30.0**
  (issue #519): `runToolLoop({ assemblyPort, provider })` now throws at startup instead of letting the
  explicit `provider` win, and `test/contract/assembly-port.js` asserts that throw for that route.
  **The helper's `overrides` parameter took the same rule in 0.28.0** (issue #498):
  `assemblyPortOptions(port, { provider })` also throws at startup instead of silently winning — see
  "The call-level override channel" above. Two entry points, one rule.

  **Where the line runs (issue #497 review R1, the criterion is behavioural):** the capability
  surface is what the host hands in as **behaviour carriers** — functions and port objects the
  engine *calls or dereferences* (a port method is invoked, a signal is listened to, callbacks are
  delivered to). The config surface is **data the engine validates and interprets by known
  field** — enum literals, numbers, booleans, string scalars, objects with a known shape. That is
  why four keys that used to sit on the capability list are configuration, and why writing them
  under `config` is accepted and takes effect: `persistence` (`config.run.persistence`; its
  `"none"` / `"required"` literal is validated and picks the persistence path — `"required"`
  turns on the transcript-store method check), `model` / `modelMetadata` (`config.metadata.*`;
  their `contextWindowTokens` / `maxOutputTokens` numbers are read by `modelMetadataFor`
  (`src/loop/budget.js`) to derive the compaction budget and the 15%-of-window output limit) and
  and `session` (`id` is validated, `modelSlot` is passed to
  `modelConfig.resolve`, `initialMessages` is read). The old wording — "capability
  means the engine does not interpret its value" — was measurably false for all four. Note that
  `session` is data **only**: the 0.27 draft also accepted `session.resume` as an alias of the flat
  `resume`, and that alias is gone (issue #498 S4b) — `session.resume` now throws on **both** entry
  routes (the assembly port's `createAssemblyPort`, and the direct `runToolLoop` options through the
  shared semantic phase `collectSemanticOptionProblems` in `src/assembly-validators.js`), naming the
  full path `session.resume` and pointing at `config.run.resume` (the flat `resume` was itself
  retired in 0.28 by issue #498 S3 A19, so the message no longer offers it as a way out). It is never
  silently dropped: the direct route used to accept the key and run without resuming, which is the
  "configured but inert" shape this release removes. `session` is data, but the **container's** only home is the
top level (issue #531): the nested spelling `config.metadata.session` is refused on the spot, and its
message names the payload's home `config.folding.context.session` (issue #551) — see
"`session` is a port-class key" below.
  
  **History: `tools` was the last key that did not satisfy that criterion** (issue #498 S4a shipped
  with it on the capability list). The engine never *calls* a member of a tool definition — it
  validates `replay` (an enum literal), reads `name` / `inputSchema`, and forwards the object into the
  request payload. S4b first moved it to `config.input.tools`; **issue #527 then proved that home
  wrong**: a tool entry may carry function members (`handler` / `validate` / `execute` / a function
  inside `inputSchema`), so the data-only `config` subtree cannot hold every legal shape. The ruling
  removed that leaf and made `tools` a **permanent top-level option (the third station)**, the same
  class as `provider` / `executeTool` / `store`. The capability surface **is** purely behaviour
  carriers — the counter-example no longer exists, and `config.input.tools` is now an unknown leaf.
  The same S4b slice moved the deliverables checks the other way (`config.guard.deliverables` →
  `capabilities.checks.deliverables`).
  **`capabilities.provider` is still rejected** — adapter port objects (`provider`, `store`,
  `signal`, `modelConfig`, `executeTool`) stay top-level options or assembly-port members, and
  whether they ever move under `capabilities` is a ruling that has **not** been made. That is no
  longer the same claim as "there is no port container": as of issue #498 S4c the container
  `capabilities.ports` **does exist** — it holds the three *in-shell implementation* slots
  (`sleepImpl`, `judgeProvider`, `strategy`), i.e. the ports the engine dereferences or calls
  itself, not the adapters a host hands in. So "the ports container exists" and "`provider` /
  `store` moved into `capabilities`" are two different claims, and only the first one is true today.
  The wording this paragraph used to carry ("a later ruling, and nothing here promises it") was a
  statement about a **future** decision, not an error: **S4c is that ruling arriving**, and it
  settled the in-shell half only. The `provider` / `store` half is still open, and this document
  still promises nothing about it. See "`capabilities.ports`" below for the members that do exist.

  What *did* land is the other half of the criterion: as of 0.28.0 the `config` subtree holds **data
  only**, so it **does** survive a JSON round-trip unchanged, and that property is asserted mechanically
  in the default suite (one representative data value per schema leaf, then
  `JSON.parse(JSON.stringify(cfg))` compared leaf by leaf). Two guards keep it true: the function
  refusal above, and the fact that a leaf whose value must be a function is simply not on the config
  surface.

  **`runId` / `cwd` are configuration too** (issue #497 review, second round — the "identity /
  environment injection" leg that the first round added to the criterion is **cancelled**), so
  they are `config.run.runId` / `config.run.cwd`; the flat top-level keys are untouched (this is
  an added alias, not a migration). Two reasons:
  1. The criterion is worth only what is **mechanically checkable**: the capability surface is the
     behaviour carriers that get called or dereferenced, the config surface is data that gets
     validated and interpreted. A carve-out opened for two keys degenerates the criterion into
     "classify first, then write the justification" — anyone can pass it.
  2. The stronger, positive reason: the checkable target for 0.28 is "the `config` subtree must
     survive a JSON round-trip unchanged". `runId` / `cwd` are **string scalars, JSON-safe by
     construction**, and the capability surface should be left with functions and port objects
     only. Keeping them on the capability side would force that 0.28 check to open the exception
     in the other direction — a round-trip rule with two string exemptions is no longer a rule.
- **Shape and names** — `config` itself must be an object (`null`, an array and a string all
  throw); an unknown group, an unknown leaf, a flat key written at the top of `config`
  (`config.maxRounds` is answered with "write `config.run.maxRounds`"), a leaf written at the top of
  `config` (`config.messages` is answered with "write `config.input.messages`"), and a leaf written
  in the wrong group (`config.run.temperature` points at `config.tuning.temperature`) all throw
  **before any host port is read**, with the accepted names enumerated from the schema. A group name
  that was **renamed** is answered with its destination rather than a bare "unknown":
  `config.prompt` gets `config.prompt: the "prompt" group is now "input" (write
  config.input.<leaf> instead, e.g. config.input.system)`.

`config` never reaches the engine: expansion removes it, so `effectiveOptions` — and the
`explicitOptions` returned by `normalizeRunToolLoopOptions` (`src/loop/option-normalization.js`) —
contain flat keys only. The assembly port accepts `config` in its `policy` as well, so both entry
routes share this one expansion (and the `via` tag says which route threw).

Transition: new hosts should use `config` alone. The flat top-level keys are the **primitive /
transitional** surface — still accepted, still validated, still documented — but the direction of
travel is one namespace. Their removal window belongs to #495's release ladder and has **not**
happened: this change removes no flat key.

Everything in this section and the next describes the tree on this branch (the 0.28.0 line —
`package.json` is bumped by the release cut, not by a feature change).

**Flat-spelling version policy for the `metadata` group's A8 segment** (issue #498 S3, the ninth
slice — four small keys of `config.metadata`: `modelMetadata`, `requestId`, `toolContext`, `expert`):

| release | writing `modelMetadata` / `requestId` / `toolContext` / `expert` |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | accepted at the top level — that is the only spelling those versions know |
| 0.27.0 | **never published** (`versions` has no `0.27.0` — the published line skips it, and the gate reconciles that list live), so no host ever installed a tree in which this mattered |
| 0.28.0 and later (issue #498 S3, ninth slice) | **rejected on the spot** — write `config.metadata.modelMetadata` / `.requestId` / `.toolContext` / `.expert`. The name gate throws `unknown runToolLoop option: "modelMetadata" (its canonical home is config.metadata.modelMetadata; the flat spelling is rejected)` |

Two properties hold, both machine-checked:

* the expansion phase still writes each of them onto `effectiveOptions.modelMetadata` /
  `.requestId` / `.toolContext` / `.expert`, so **the engine's read side is unchanged** — the readers
  are `modelMetadataFor` / `toolContextFor` in `src/loop/budget.js` and the orchestrator
  destructuring that hands the values over, none of which was touched. The leaves stay in
  `CONFIG_NAMESPACE_SCHEMA.metadata` (`src/loop/config-namespace.js`) even though the top-level keys
  left `RUN_TOOL_LOOP_OPTION_NAMES` (`src/loop/option-normalization.js`): deleting the flat key is
  **not** deleting the leaf. Retirement is a *write-spelling* change only, exactly like the eight
  slices before it;
* the rejection message names **one station and only one**. Nothing is registered for these four names
  in `CAPABILITY_SLOT_DESTINATIONS` (`src/loop/capabilities-namespace.js`), so the message carries
  **no** `capabilities.*` hint. Derived, not promised: a behaviour member would make the second
  station appear on its own.

**The narrowing this slice accepts, stated plainly.** These four values are **opaque identity
payloads** — the engine never calls them, it only **forwards** them (into the tool context, the judge
brief and the budget derivation), and the only engine-read fields inside them are the two numbers of
`modelMetadata` (`contextWindowTokens` / `maxOutputTokens`). Moving them into `config.metadata.*`
therefore costs one thing: a **function value is refused** at intake, because the `config` subtree must
survive a JSON round-trip unchanged. The rejection says both halves out loud — *this leaf holds data
only* **and** *the engine never called it, it only forwards the value* — so a host cannot read it as
"a capability was lost":

```text
config.metadata.expert is not accepted: "expert" is a function, and the config namespace holds data
only (the config subtree must survive a JSON round-trip unchanged) — there is no capability home for
it: "expert" is a data key of the config namespace — the engine never calls it, it only forwards the
value — so pass plain data (host callbacks belong under capabilities.hooks.<name>)
```

The asymmetry is pinned **as-is**, not papered over: the flat spelling of the group's *other* members
still accepts a function today and keeps its `typeof` all the way into the tool context, while the
canonical home refuses it. `test/loop-metadata-keys-slice-498s3a8.test.js` (F1 / F2) is that pin;
after the A9 slice below it points at `session`, which is the only member of the group still writable
flat — whoever widens or tightens either side sees it go red.

**Flat-spelling version policy for the `metadata` group's A9 segment** (issue #498 S3, the tenth
slice — the group's *big three*: `user`, `model`, `task`):

| release | writing `user` / `model` / `task` |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | accepted at the top level — that is the only spelling those versions know |
| 0.27.0 | **never published** (`versions` has no `0.27.0` — the published line skips it, and the gate reconciles that list live), so no host ever installed a tree in which this mattered |
| 0.28.0 and later (issue #498 S3, tenth slice) | **rejected on the spot** — write `config.metadata.user` / `.model` / `.task`. The name gate throws `unknown runToolLoop option: "task" (its canonical home is config.metadata.task; the flat spelling is rejected)` |

The slice was sized **before** it was written, and that measurement is why it needed no fixture: with
only one key removed from the allowlist the full suite went red in **6 cells for `user`, 5 for `model`,
13 for `task`** (sum 24; all three removed together **15** ⇒ 9 cells overlap — the union of the three
per-key failure sets, a method validated against the measured all-four run: union 29 = measured 29), far below the ~150-cell
threshold that would have required a #521-style translation point in the shared fixture. Nothing was
translated behind the host's back: every write point moved to its canonical home in the same commit.

Two properties hold, both machine-checked (`test/loop-metadata-keys-slice-498s3a9.test.js`):

* the expansion phase still writes each of them onto `effectiveOptions.user` / `.model` / `.task`, so
  **the engine's read side is unchanged** — the readers are `toolContextFor` and `modelMetadataFor` in
  `src/loop/budget.js`, `resolveTaskBrief` in `src/loop/task-brief.js` and the orchestrator
  destructuring that hands the values over. The leaves stay in `CONFIG_NAMESPACE_SCHEMA.metadata`
  even though the top-level keys left `RUN_TOOL_LOOP_OPTION_NAMES`: deleting the flat key is **not**
  deleting the leaf (P2/P3);
* the same narrowing as A8 applies: a **function value is refused** at the canonical home, and the
  message says both halves out loud (data only **and** *the engine never calls it, it only forwards the
  value*). These three values are opaque identity payloads — the engine reads only known fields
  (`model`'s two window numbers) and forwards the rest.

**`session` is a port-class key: two entries, one home (issue #531).** This section is about the
**container**; the opaque payload is a different key and lives in `config.folding.context.session`
(issue #551). Issue #498 S3 measured it and
*returned* it (19 red cells, so size was not what stopped it); issue #531 then settled the question the
other way round. `session` belongs to the same class as `provider` / `executeTool` / `store` /
`modelConfig`: it is an **assembly-port member**, and the top-level option and the port member are
**two entries of the same value** — `assemblyPortOptions(port).session === port.session` (identity,
not deep equality), and the construction-time conflict message names `port.session` as the source of
the very same key. That double entry is the trap hosts hit most often: `createAssemblyPort({ session })`
and `runToolLoop({ session })` are not two different settings, they are one value seen twice, and the
explicit top-level option wins over the port's member on the direct route.

So the ruling is **two entries, one home**: the home is the **top level** — `session` is a permanent
top-level option, the third station (`TOP_LEVEL_SURFACE_OPTION_NAMES`, 10 → 11), the same bucket as
`provider` / `executeTool` / `store` / `modelConfig` / `tools`. The `config.metadata.session` leaf was
removed, and writing it is refused on the spot; since issue #551 the message **names the payload's
home** instead of only sending the host back to the top level:

```
config.metadata.session: the opaque per-run payload's home is config.folding.context.session (the fold-context shell's reserved key — the engine hands it to executeTool as context.session); the top-level `session` option is the run identity container (session.id / session.modelSlot / session.initialMessages), not a payload home
```

| release | writing `config.metadata.session` |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | there is no `config` namespace at all, so the question does not arise — `session` is a top-level option, and that is the only spelling those versions know |
| 0.27.0 | **never published** (`versions` has no `0.27.0` — the published line skips it, and the gate reconciles that list live), so no host ever installed a tree in which the leaf existed |
| 0.28.0 and later (issue #531, message wording issue #551) | **rejected on the spot** — the run identity belongs at the top level `session`, and an opaque payload belongs in `config.folding.context.session`. The message above is the closed door; the engine read side is untouched (`effectiveOptions.session` still resolves the same value) |

Three halves are machine-pinned (`test/loop-metadata-keys-slice-498s3a9.test.js` S1–S3): the same
value on both entries (S1), the conflict message naming `port.session` (S2), and the closed door —
top level accepted, `config.metadata.session` rejected with the verbatim message above (S3). The
group is therefore **closed**: `config.metadata` has no flat twin left.

**These three words live on other planes, and this slice moved none of them:**

| name | other plane | evidence | moved? |
| --- | --- | --- | --- |
| `user` | message role `"user"` (round grouping, request user view) | `src/messages/rounds.js`, `src/loop/request-user-view.js`, `test/loop-request-user-invariant.test.js` | **no** (N1) |
| `user` | the fold-context shell `context.user` | `src/loop/budget.js` (`toolContextFor`'s fallback chain), `src/assembly-validators.js` | **no** |
| `user` | provider request body field `user` (`extraBody` / `providerOptions`) | `src/providers/*`, `test/providers/request-injection.test.js` | **no** |
| `model` | the `modelConfig` port (the third station) | `src/assembly.js`, `src/loop/orchestrator.js` | **no** (N3) |
| `model` | the model-slot field `slots.default.model` | `src/config/slot-provider.js`, `bin/cli.js` | **no** |
| `model` | the provider request body field `model` | `src/providers/openai.js` | **no** |
| `task` | the fold-context shell `context.task` (explicit task wins over it — as-is) | `src/loop/task-brief.js` (`resolveTaskBrief`), `src/assembly-validators.js` | **no** (N2) |
| `task` | `task-brief.js`'s string read (`typeof === "string"` + `trim()`) | `src/loop/task-brief.js` | **no** — read side |
| `task` | the `erix_run` extension's own `task` parameter (`core.run({ task })`) | `examples/pi-extension/erix-run-core.js` | **no** — a different API plane |
| `session` | the assembly port member `port.session` | `src/assembly.js` (`assemblyPortOptions`) | **no** — the same value, so the top level is its one home (two entries, one home; #531) |
| `session` | the CLI `--session <id>` argument (a session id string, fed to `runId`) | `bin/cli.js` | **no** — a different key entirely |

**Suggestion noise is measured, not assumed.** The candidate pool for "did you mean" is the **live**
allowlist, and `model` sits one edit-distance away from `modelMetadata`. After retirement the exact
spelling gets **no** suggestion at all (distance 8 > threshold 5), so the message is the canonical home
and nothing else — a host that mistypes `modelMetadata` is pointed at `config.metadata.modelMetadata`,
never at `model` (S1). The cost of a smaller pool is stated too: a *misspelling* such as `modelMetada`
now gets neither a suggestion nor a home, just the bare unknown-option sentence (S2, pinned as-is).

**These four words live on other planes, and this slice moved none of them:**

| plane | where it lives | status |
| --- | --- | --- |
| `runToolLoop` top-level option | `RUN_TOOL_LOOP_OPTION_NAMES` (`src/loop/option-normalization.js`) | **retired by this slice** (the only one that moved) |
| `config.metadata.*` | `CONFIG_NAMESPACE_SCHEMA.metadata` (`src/loop/config-namespace.js`) | the canonical home — write here |
| assembly `policy.modelMetadata` / `.requestId` / `.toolContext` / `.expert` / `.session` | `src/assembly.js` — port members, not top-level options | **untouched** (#525's plane); they still reach the run. `policy.session` is the *same value* as the top-level `session` option (#531) |
| `context.expert` / `.requestId` / `.toolContext` (the fold-context shell) | `src/loop/budget.js` (`toolContextFor`'s `?? context?.<key>` fallback chain) | **untouched** — the fallback chain still works, and an explicit `config.metadata.*` value still wins over it (P5-b) |
| tool context handed to `executeTool` / the judge brief | the `toolContextFor` helper in `src/loop/budget.js`, handed over by `src/loop/orchestrator.js` | **untouched** — that is the engine's *read* side |
| model-slot window numbers (`slots.default.contextWindowTokens` / `maxOutputTokens`) | `src/config/slot-provider.js` | **untouched** — a config file is not a `runToolLoop` option |

**Flat-spelling version policy for the `run` group's A11 segment** (issue #498 S3, the eleventh
slice — the group's *small four*: `invalidArguments`, `replayPolicy`, `writeToolNames`,
`writeToolPathKeys`):

| release | writing `invalidArguments` / `replayPolicy` / `writeToolNames` / `writeToolPathKeys` |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | accepted at the top level — that is the only spelling those versions know |
| 0.27.0 | **never published** (`versions` has no `0.27.0` — the published line skips it, and the gate reconciles that list live), so no host ever installed a tree in which this mattered |
| 0.28.0 and later (issue #498 S3, eleventh slice) | **rejected on the spot** — write `config.run.invalidArguments` / `.replayPolicy`. The name gate throws `unknown runToolLoop option: "invalidArguments" (its canonical home is config.run.invalidArguments; the flat spelling is rejected)`. **Issue #229 went further for two of the four**: `config.run.writeToolNames` / `config.run.writeToolPathKeys` were retired as leaves, so those two names are rejected in **every** spelling and their values are engine-internal defaults |

The slice was sized **before** it was written, and that measurement is why it needed no fixture: with
only one key removed from the allowlist the full suite went red in **4 cells for `invalidArguments`,
9 for `replayPolicy`, 6 for `writeToolNames`, 5 for `writeToolPathKeys`** (sum 24; all four removed
together **14** ⇒ 10 cells overlap), far below the ~150-cell threshold that would have required a
#521-style translation point in the shared fixture. Every write point moved to its canonical home in
the same commit.

**The reachability check ran before any key was removed**, because two earlier slices (`tools` in
#527, `session` in #531) were stopped by exactly this step: a shape that is *flat-reachable but
nested-unreachable* would have narrowed the surface silently. All eight legal value shapes went
through the real `runToolLoop` entry, flat versus nested, and both sides exited 0 in every case:

| key | legal shape(s) | flat | nested |
| --- | --- | --- | --- |
| `invalidArguments` | `"reject"` / `"execute"` | exit 0 / 0 | exit 0 / 0 |
| `replayPolicy` | `"always-replay"` / `"per-tool-declaration"` | exit 0 / 0 | exit 0 / 0 |
| `writeToolNames` | `["work"]` / `[]` | exit 0 / 0 | exit 0 / 0 |
| `writeToolPathKeys` | `["path", "file_path"]` / `[]` | exit 0 / 0 | exit 0 / 0 |

So all four are **data-shaped keys** (two enum scalars, two string arrays), none is a mixed shell, and
none was returned. The one delta the check did find sits on an **illegal** shape: an array carrying a
function element used to be *silently filtered* flat (the name-set normaliser keeps strings only) and
is now **refused** at the canonical home (the `config` subtree holds data only). That is the same
narrowing the A8 slice pinned for `metadata.*`, and it is pinned as-is rather than papered over —
`test/loop-run-slice-498s3a11.test.js` (F2) is that pin. It is not a lost capability: the engine never
calls those elements, it only reads the string entries. (The table is the measurement taken while all
four were still writable; issue #229 has since retired the two write keys, so their values now come
from the engine-internal defaults.)

Two properties hold, both machine-checked (`test/loop-run-slice-498s3a11.test.js`):

* the expansion phase still writes each of them onto `effectiveOptions.invalidArguments` /
  `.replayPolicy` (and until issue #229 also `.writeToolNames` / `.writeToolPathKeys` — those two now
  take their values from the engine-internal defaults in `src/loop/orchestrator.js` instead), so
  **the engine's read side is
  unchanged** — the readers are the invalid-arguments verdict and the resume replay branch in
  `src/loop/orchestrator.js`, the name-set normaliser in `src/loop/budget.js` and the write-path key
  picker in `src/reflection/judge.js`, none of which was touched. `invalidArguments` and `replayPolicy`
  stay in `CONFIG_NAMESPACE_SCHEMA.run` even though the top-level keys left
  `RUN_TOOL_LOOP_OPTION_NAMES`: deleting the flat key is **not** deleting the leaf (P2/P3). Issue #229
  went one step further for the two write keys and deleted the leaves themselves (their default
  values did not move);
* the rejection message names **one station and only one**. Nothing is registered for these four names
  in `CAPABILITY_SLOT_DESTINATIONS` (`src/loop/capabilities-namespace.js`), so the message carries
  **no** `capabilities.*` hint (N1) — derived, not promised.

**These four words live on other planes, and this slice moved none of them:**

| name | other plane | evidence | moved? |
| --- | --- | --- | --- |
| `writeToolNames` / `writeToolPathKeys` | the judge's *read* side: the write-tool set and the path-key priority that produce `filesWritten` (since #229 these are engine-internal defaults, not host-configurable) | `src/reflection/judge.js` (`rawWritePath` / `rawWritePaths`), `src/loop/termination.js` | **no** — read side (R3/R4, N3) |
| `replayPolicy` | the tool-declaration switch `replay: "safe" \| "unsafe"` on each tool entry (a *different* key, rejected with its own message) | `src/loop/orchestrator.js`, `test/loop-resume.test.js` | **no** |
| `replayPolicy` | the `session.resume` ruling (#531: `session` is a third-station member, `config.metadata.session` is a closed door) | `src/loop/config-namespace.js`, `test/loop-metadata-keys-slice-498s3a9.test.js` | **no** — untouched (N2) |
| `invalidArguments` | the arguments-repair pipeline and the parser verdict text | `src/messages/tool-arguments.js`, `src/text/repair-json.js` | **no** — read side (R1) |
| `maxTokenContinuations` | **not** the retired `maxTokens` (a `tuning` group key, retired by A5); two different things — and since #229 `maxTokenContinuations` is an engine-internal default rather than a knob | `CONFIG_NAMESPACE_SCHEMA.run` vs `.tuning` | **no** (N4) |

**Flat-spelling version policy for the `run` group's A12 segment** (issue #498 S3, the twelfth
slice — the interval-throttled durability knob, the first of the group's four; **issue #1250 deleted
that leaf outright**, so the table now describes a spelling that no longer has any home):

| release | writing the A12 key at the top level |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | accepted at the top level — that is the only spelling those versions know |
| 0.27.0 | **never published** (`versions` has no `0.27.0` — the published line skips it, and the gate reconciles that list live), so no host ever installed a tree in which this mattered |
| 0.28.0 – 0.40.x (issue #498 S3, twelfth slice) | **rejected on the spot** with a message naming the canonical home: `unknown runToolLoop option: "<key>" (its canonical home is config.run.<key>; the flat spelling is rejected)` |
| 0.41.0 and later (issue #1250) | **rejected on the spot** with the short text `unknown runToolLoop option: "<key>"` — the gate can no longer name a home, because the leaf is gone. The nested spelling hits the unknown-leaf gate instead |

**The meaning moved too, this time.** A12 was a pure address change; #1250 deleted the thing itself:
the knob was durability, not retry (it committed the partial text of a dying attempt so a resume
could reuse it), and that whole channel — option, recovery event, sidecar file, `stream`-prerequisite
check — is gone. What A12's slice still pins is the *gate behaviour*, re-aimed: `P` asserts the
rejection text verbatim, and `R` asserts the expansion phase no longer produces the key at all
(`test/loop-run-slice-498s3a12.test.js`).

**Why this slice had a translation point at all.** Removing that one key from the allowlist went red
in **16 cells**, above the threshold where a slice has to keep the shared fixture honest instead of
editing every call site — so `withRunFamily` (the fixture every resume-shaped test goes through) grew
a **single** translation point that re-spells a flat key into `config.run.*` before the call. It is
load-bearing and pinned as such: corrupt it and the whole family goes red, not one cell. The A12 key
itself has now left that table (a key with no leaf is not a translatable spelling — the same rule
#229 applied to `maxTokenContinuations`).

**Flat-spelling version policy for the `run` group's A13 segment** (issue #498 S3, the thirteenth
slice — the three keys A12 deliberately held back: `stallDetection` / `outputHygiene` /
`persistence`):

| release | writing `stallDetection` / `outputHygiene` / `persistence` at the top level |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | accepted at the top level — that is the only spelling those versions know |
| 0.27.0 | **never published** (`versions` has no `0.27.0` — the published line skips it, and the gate reconciles that list live), so no host ever installed a tree in which this mattered |
| 0.28.0 and later (issue #498 S3, thirteenth slice) | **rejected on the spot** — write `config.run.stallDetection` / `config.run.outputHygiene` / `config.run.persistence`. The name gate throws `unknown runToolLoop option: "<key>" (its canonical home is config.run.<key>; the flat spelling is rejected)` |

**Why they left together, and why only now.** A12 measured the four `run`-group data shells leaving
*together* at **176 red cells** — far above the threshold at which a slice must stop hand-editing call
sites. So A12 first landed the single translation point (`withRunFamily` in
`test/helpers/run-direct.js`, the same discipline as #521's seed fixture), which compressed the same
deletion to **31 cells**, and then shipped only the A12 durability knob. The fixture is on `main`, so this
slice spends that dividend instead of re-paying it:

| key | red cells without the fixture | with the fixture | after migrating the hand-written sites |
| --- | --- | --- | --- |
| `stallDetection` | 120 | 32 | 0 |
| `outputHygiene` | 29 | 4 | 0 |
| `persistence` | 38 | 10 | 0 |
| all three together | — | **38** | 0 |

The 38 that remain after the fixture are **hand-written sites**, and they are the whole job of this
slice: direct `runToolLoop` callers, the inline allowlist mirror in `test/loop-option-normalization.test.js`,
the two-shape equivalence sample in `test/loop-config-namespace-497.test.js`, the contract payload demos,
`examples/provenance-repro.test.mjs`, the two observation scripts (`scripts/soak.mjs`,
`scripts/message-journal-golden.mjs` — spelling only, observation logic untouched) and the executable
fence in this document. Three of those test files now route their direct calls through the fixture
(`runDirect`) instead of being hand-translated: extending the fixture's reach costs one word per call
site and keeps the next slice from paying again.

**The reachability check (gate 2) ran per key, two legal shapes each, flat versus nested, through the
real `runToolLoop` entry** — the same step that stopped `tools` (#527) and `session` (#531):

| key | legal shapes | flat | nested |
| --- | --- | --- | --- |
| `stallDetection` | `false` / `{ window: 4 }` | exit 0 / 0 | exit 0 / 0 |
| `outputHygiene` | `false` / `{ limit: 4096 }` | exit 0 / 0 | exit 0 / 0 |
| `persistence` | `"none"` / `"required"` | exit 0 / 0 | exit 0 / 0 |

Both sides are also refused identically on the illegal shape (`persistence: true` → `persistence must
be "none" or "required"` on either side), so the narrowing is a **name** move, not a shape move. All
three are pure data shells: no callback, nothing to promote to `capabilities.hooks`.

**What did not move is the meaning, and nothing on the read side was touched.** The expansion phase
still writes each value onto `effectiveOptions.stallDetection` / `.outputHygiene` / `.persistence`; the
readers are the resolved-stall branch at the top of `src/loop/orchestrator.js` (`false` wins over
`ERIX_STALL_MODE`), the `outputHygieneEnabled` / `outputHygieneLimit` derivation plus the truncation
branch in `src/loop/run-snapshot-executor.js`, and the `persistenceMode` derivation plus
`validateTranscriptStore`'s `required` branch. The leaves stay in `CONFIG_NAMESPACE_SCHEMA.run` even
though the top-level keys left `RUN_TOOL_LOOP_OPTION_NAMES`: deleting the flat key is **not** deleting
the leaf.

**Three neighbours that this slice deliberately did not touch:**

| name | other plane | evidence | moved? |
| --- | --- | --- | --- |
| `store` | the third-station **port** (a `TranscriptStore` implementation), not a mode | `src/assembly-validators.js` (`TRANSCRIPT_STORE_METHODS`), `test/loop-run-slice-498s3a13.test.js` (N2) | **no** |
| the A12 durability knob | the interval-throttled partial-text channel, retired by A12 (flat spelling) and **deleted** by issue #1250 (leaf, recovery event and sidecar) | `test/loop-run-slice-498s3a12.test.js` | **no** — nothing left to re-spell |
| `writeToolNames` / `writeToolPathKeys` | the judge's write-tool set and path-key priority, retired by A11 — a different family that also starts with `write` (engine-internal defaults since #229) | `src/reflection/judge.js` | **no** |
| `maxRounds` / `deadlineMs` | the round budget (a flat option until A21, now `config.run.maxRounds` only) and the retired run deadline (`config.timing.deadlineMs`) — neither is stall detection | `CONFIG_NAMESPACE_SCHEMA.run` vs `.timing` | **no** |

The pin file is `test/loop-run-slice-498s3a13.test.js`. Its P case asserts each rejection **text**
verbatim (one station, and only one), its G case is the gate-2 matrix above (the `outputHygiene` and
`persistence` rows get the *same* store on both sides, because without one both sides are refused for
a different reason), its R case asserts that a value written at the canonical home arrives at
`effectiveOptions.<key>` byte for byte, and its N cases hold the four neighbours above.

**Flat-spelling version policy for the `run` group's A14 segment** (issue #498 S3, the fourteenth
slice — `maxTokenContinuations`, the group's only **scalar** member to leave so far):

| release | writing `maxTokenContinuations` at the top level |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | accepted at the top level — that is the only spelling those versions know |
| 0.27.0 | **never published** (`versions` has no `0.27.0` — the published line skips it, and the gate reconciles that list live), so no host ever installed a tree in which this mattered |
| 0.28.0 and later (issue #498 S3, fourteenth slice) | **rejected on the spot** — at that time write `config.run.maxTokenContinuations`; **issue #229 retired the leaf**, so the name is now rejected in every spelling and `3` is an engine-internal default. The name gate throws `unknown runToolLoop option: "maxTokenContinuations"` |

**A scalar, not a data shell — and the fixture needed no new code.** The value is a number (default
`3`), so gate 2 is two numeric shapes rather than two object shapes; the conclusion is the same: pure
data, no callback, nothing to promote to `capabilities.hooks`.

| key | legal shapes | flat (before) | nested (after) |
| --- | --- | --- | --- |
| `maxTokenContinuations` | `0` / `3` | exit 0 / 0 | exit 0 / 0 (flat now exit 1 / 1) |

The translation point landed by A12 (`withRunFamily` in `test/helpers/run-direct.js`) already serves
the whole `run` group, so this slice only adds the key to `RUN_FAMILY_FIXTURE_KEYS` — no new fixture
code. Measured red cells: **18** without the fixture, **8** with it, **0** once the hand-written sites
were migrated. The 8 that survive the fixture are the inline allowlist mirror, the two-shape
equivalence sample, A5's `P5-a` and A11's `N4` (both flipped in place from "still on the allowlist" to
a reverse pin — the "different key from `maxTokens`" assertions are unchanged), plus two `readFile`
line-capacity anchors that went red only because deleting a short allowlist line raises this file's
average line length (see the A14 slice report).

**The near-miss worth naming twice:** `maxTokenContinuations` is **not** the retired `maxTokens`
(a `tuning` group key, retired by A5). Whole-word grepping `maxTokens` finds both. Issue #229 then
removed the `config.run.maxTokenContinuations` leaf, so only the `.tuning` side of that name pair is a
config leaf today; what is left of `maxTokenContinuations` is the engine's own default.

**What did not move is the meaning, and nothing on the read side was touched.** Since issue #229 the
number is no longer written in by the expansion phase at all: the reader is the same-round
continuation budget in `src/loop/orchestrator.js` (the destructuring default `maxTokenContinuations = 3`
and the `continuationExhausted` branch), and `3` is the only value a host can get (pinned by
`test/loop-run-knobs-retired-261129.test.js`). **Historically** (before #229 retired the leaf) `0` made
the first `max_tokens` response terminal (`termination.reason = "continuation_exhausted"`) and `1`
allowed one more request; those values are no longer reachable from a host, so no current behaviour
test pins them. The leaf itself left `CONFIG_NAMESPACE_SCHEMA.run` in
#229: deleting the flat key was **not** deleting the leaf, and #229 is the separate step that did.

The pin file is `test/loop-run-slice-498s3a14.test.js` (P: rejection text verbatim; G: the gate-2
matrix above; F: a function value at the canonical home gets the two data-only sentences; R: value
reaches `effectiveOptions` byte for byte **and** the two termination reasons above; N: `maxTokens`
stays a different key, and the group's six remaining members are untouched).

**Flat-spelling version policy for the `run` group's A15 segment** (issue #498 S3, the fifteenth
slice — `cwd` retired; `stream` was **returned** by that slice and retired by A16, see below):

| release | writing `cwd` at the top level |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | accepted at the top level — that is the only spelling those versions know |
| 0.27.0 | **never published** (`versions` has no `0.27.0` — the published line skips it, and the gate reconciles that list live), so no host ever installed a tree in which this mattered |
| 0.28.0 and later (issue #498 S3, fifteenth slice) | **rejected on the spot** — write `config.run.cwd`. The name gate throws `unknown runToolLoop option: "cwd" (its canonical home is config.run.cwd; the flat spelling is rejected)` |

**`cwd` is a pass-through string, and the type check survives the move.** The engine never interprets
it (no `chdir`, no existence check, no path joins): it is forwarded to the `finalGuard` payload's `cwd`
key, and the key is absent when the host did not pass one. Issue #386's validator runs **after**
expansion (`typeof cwd !== "string"` → `cwd must be a string`), so every illegal shape is still
rejected at the canonical home with that exact sentence — the retirement does not widen the accepted
set. Gate 2:

| key | legal shapes | flat (before) | nested (after) |
| --- | --- | --- | --- |
| `cwd` | absolute path / `""` | exit 0 / 0 | exit 0 / 0 (flat now exit 1 / 1) |

`""` is a **provided** value, not an absent one: the payload carries `cwd: ""`. The fixture
(`withRunFamily` in `test/helpers/run-direct.js`) again needed no new code — the key joined
`RUN_FAMILY_FIXTURE_KEYS`. Measured red cells: **29** without the fixture, **5** with it, **0** once
the five hand-written sites were migrated (the inline allowlist mirror, the two-shape equivalence
sample, A14's `N3` adjacency list, and the pi-extension migration golden).

**The name collision is the whole risk of this slice.** A whole-word grep for `cwd` hits >1,200 places
in `src`/`bin`/`test`, and exactly **one** class of them is the `runToolLoop` top-level option. The
ownership table (which class is which, and whether it is the same thing) is in the slice report and is
pinned by `N1` of `test/loop-run-slice-498s3a15.test.js`: `process.cwd()` / the CLI `--cwd` /
`options.cwd` / `createCliTools({ cwd })` / `assemblyPort.cwd` / `params.cwd` (the pi extension's tool
argument) are **different things** and were not touched. Retiring one entry is not migrating a word.

**`stream`: returned by A15, retired by A16.** Gate 2 measured four value shapes and found a mixed
shell; A15 handed that shape to the ruling instead of deciding it. The table is the measurement, and
it is still the justification for what the ruling chose:

| `stream` value | flat (before A16) | nested (`config.run.stream`) |
| --- | --- | --- |
| `true` / `false` / object / `1` | exit 0 | exit 0 (parity) |
| **function** | **exit 0** | **rejected** — `config.run.stream is not accepted … holds data only` |

The ruling (issue #495) retired the flat spelling and **accepted the narrowing that implies**: a
function value is now rejected on **both** spellings. The justification is the second half of that
table read together with the engine's read side — `stream` is only ever *tested* and **never called**
(the only read is `streamsThisRun` in `src/loop/provider-runner.js`, a strict `ctx.stream === true`) so
a function was never behaviour at this position; `config` holds data only, and a function there was
already rejected before the retirement. What the slice deliberately did **not** do: it did not add a
boolean validator first (that is issue #538's job — the ruling explicitly rejected "add the validator,
then retire" as the order), and it did not touch the two reads in `src/loop/provider-runner.js` —
issue #538 (the truthiness read here versus the strict comparison there) is a **known defect that this
slice does not fix**.

Version policy for `stream` (issue #498 S3, sixteenth slice):

| release | writing `stream` at the top level |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | accepted at the top level |
| 0.27.0 | **never published**, so no host ever installed a tree in which this mattered |
| 0.28.0 and later (issue #498 S3, sixteenth slice) | **rejected on the spot** — write `config.run.stream`. The name gate throws `unknown runToolLoop option: "stream" (its canonical home is config.run.stream; the flat spelling is rejected)` |

**The value surface did not move, only the spelling.** At the time of that slice `stream` had no
value validator, and the one read that mattered was the durability knob's prerequisite check.
**Both facts have since changed**: issue #538 added the boolean value rule and merged the two
streaming reads into `streamsThisRun`, and issue #1250 deleted the durability knob and its
`requires stream: true` verdict with it. Today `stream: true` / `false` are the only accepted values
and nothing any longer *requires* streaming. The fixture
(`withRunFamily` in `test/helpers/run-direct.js`) again needed no new code — the key joined
`RUN_FAMILY_FIXTURE_KEYS`. Measured red cells: **49** on the single delete, **15** once the fixture
translated the spelling, **0** after ten hand-written sites were migrated (the inline allowlist mirror,
the two-shape equivalence sample, the conflict channel in `C1`, the pi-extension migration golden, the
contract suite's streaming cell, the resume fixture, and the adjacency lists in A11 / A14 / A15). The
pin file is `test/loop-run-slice-498s3a16.test.js` (`P` rejection text verbatim and before any host
port is called; `G` the data-value matrix above; `F` the function value rejected on both spellings;
`R` a real run still reaching `chatStream` / `chat`, plus the reverse pin that no verdict requires streaming any more;
`N` the four-way account and the name-collision table; `S` the fixture translation point).

**`resume`: the same precedent, measured the same way (issue #498 S3, nineteenth slice).** Gate 2 ran
five value shapes through the real entry — a boolean `true` / `false`, a string, a run-snapshot object
and the number `1` — and every one of them is **nested-accepted** (`exit 0`, with a seeded transcript so
that "accepted" cannot be confused with "resume had nothing to restore") and **flat-rejected** at the
name gate. The function shape is the only divergence, and it is the same one `stream` had:

| `resume` value | flat (before A19) | nested (`config.run.resume`) |
| --- | --- | --- |
| `true` / `false` / string / snapshot object / `1` | exit 0 | exit 0 (parity) |
| **function** | **exit 0** | **rejected** — `config.run.resume is not accepted … holds data only` |

`resume` is only ever *tested* for truthiness in the engine — `if (!ctx.resume || ctx.runId ===
undefined) return "absent";` and `if (ctx.resume && ctx.store && ctx.runId !== undefined) { … }` in
`src/loop/resume-manager.js`, with no `typeof` check and no call site (a `grep` for `resume(` /
`resume.call` / `resume.apply` is empty) — so a function was never behaviour at this position. The
slice therefore retired the flat spelling and **accepted the narrowing** (a function is now rejected on
both spellings) instead of adding a boolean validator or moving `resume` to the capability plane; that
would have been the `reflection` treatment, which is for members the engine *does* call. No read-side
line was touched.

Version policy for `resume` (issue #498 S3, nineteenth slice):

| release | writing `resume` at the top level |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | accepted at the top level |
| 0.27.0 | **never published**, so no host ever installed a tree in which this mattered |
| 0.28.0 and later (issue #498 S3, nineteenth slice) | **rejected on the spot** — write `config.run.resume`. The name gate throws `unknown runToolLoop option: "resume" (its canonical home is config.run.resume; the flat spelling is rejected)` |

**The value surface did not move, only the spelling.** `resume` still has no value validator: `true`,
`false`, a string and a snapshot object all reach `effectiveOptions.resume` byte for byte and still
drive the same truthiness reads, so a non-boolean truthy value still resumes (pinned by `R2`). The
fixture (`withRunFamily` in `test/helpers/run-direct.js`) again needed no new code — the key joined
`RUN_FAMILY_FIXTURE_KEYS`, which is what kept this slice from becoming a 51-file rewrite. Measured red
cells: **98** on the single delete, **60** once the fixture translated the spelling, **0** after the
hand-written sites were migrated (18 in `test/loop-resume.test.js`, 7 in `test/loop-resume-notice.test.js`,
the resume fixtures of `run-state` / `loop-run-state-cells` / `loop-resume-fold-immunity` /
`loop-resume-prior-seed-469` / `judge` / `tool-fact-success-parity` / `loop-v020-rc` /
`loop-invalid-arguments` / the three cell tests, the inline allowlist mirror, the two-shape equivalence
sample, the `C1` conflict channel, the `I4` alias pin, the adjacency lists in A11 / A14 / A15, the
shipped contract suite's resume cell, and the two observation scripts `scripts/soak.mjs` /
`scripts/message-journal-golden.mjs`). The pin file is `test/loop-run-slice-498s3a19.test.js` (`P`
rejection text verbatim and before any host port is called; `G` the data-value matrix above; `F` the
function value rejected on both spellings, with the two reasons kept apart; `R` a real resume still
resuming, and the truthiness read unchanged; `N` the four-way account, the untouched `session.resume`
ruling and the untouched `journalResumeUnpersistedToolResults` / `resumeRunSnapshot` annotations;
`S` the fixture translation point).

**`runId`: the same precedent, measured the same way (issue #498 S3, twentieth slice).** Gate 2 ran
five value shapes through the real entry — a normal id string, the empty string, the number `1`, the
boolean `false` and an object — and every one of them is **nested-accepted** (`exit 0`) and
**flat-rejected** at the name gate. The function shape is the only divergence, and it is the same one
`stream` / `resume` had:

| `runId` value | flat (before A20) | nested (`config.run.runId`) |
| --- | --- | --- |
| id string / `""` / `1` / `false` / object | exit 0 | exit 0 (parity) |
| **function** | **exit 0** | **rejected** — `config.run.runId is not accepted … holds data only` |

`runId` is a **string scalar**: the engine destructures it once at the top of `runToolLoop` and then
only carries the value around (the `appendRound(runId, …)` key, the #165 judge-record correlation
field, observer-error attribution). There is no `typeof` check, no call site, and no re-assignment
anywhere (`grep -nE "runId *=[^=]"` on `src/loop/orchestrator.js` is empty) — so a function was never
behaviour at this position. The slice therefore retired the flat spelling and **accepted the
narrowing** instead of adding a validator or moving `runId` to the capability plane. No read-side line
was touched.

Version policy for `runId` (issue #498 S3, twentieth slice):

| release | writing `runId` at the top level |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | accepted at the top level |
| 0.27.0 | **never published**, so no host ever installed a tree in which this mattered |
| 0.28.0 and later (issue #498 S3, twentieth slice) | **rejected on the spot** — write `config.run.runId`. The name gate throws `unknown runToolLoop option: "runId" (its canonical home is config.run.runId; the flat spelling is rejected)` |

**Only the *entry option* was retired.** The word `runId` also names, and still names, four other
things that this slice did not touch: the `runId` **field** on transcript / round rows
(`appendRound(runId, …)` in `src/store/*.js`), the `runId` + `model` pair on every `judge.log`
decision record (#165), the CLI display and the `examples/pi-extension` run handle, and the
`~/.erix/transcripts/outputs/<runId>/` directory name. The discriminator is exactly one question:
*is this the value read as a top-level `runToolLoop` parameter?* Only that one write side moved.

**The assembly port still produces the key.** `assemblyPortOptions(port)` keeps emitting `runId`
(`port.session.id`) — that is a constructor-time fact, unchanged — but its flat spelling is retired,
so a host that spreads the port's output into `runToolLoop` now has to merge it into `config.run`
(pinned by `test/contract/assembly-port.test.js`). The engine's own internal call to
`assemblyPortOptions` is unaffected: it runs *after* the name gate, so `effectiveOptions.runId` still
receives the session id.

Measured red cells: **307** on the single delete, **88** once the fixture translated the spelling,
**0** after the hand-written sites were migrated (47 direct `runToolLoop` call sites across 14 test
files, the inline allowlist mirror, the two-shape equivalence sample, the `C1` conflict channel, the
adjacency lists in A12 / A14 / A15 / A19, the shipped contract suite's envelope cells, the assembly
port suite, and the two observation scripts `scripts/soak.mjs` / `scripts/message-journal-golden.mjs`).
The pin file is `test/loop-run-slice-498s3a20.test.js` (`P` rejection text verbatim and before any host
port is called; `G` the data-value matrix above; `F` the function value rejected on both spellings; `R` a
real run whose records are still keyed by the
canonical value; `N` the four-way account and the derived "`run` group still has three config-home
keys" count; `S` the fixture translation point; `T` the reverse pin that no rejection message may
recommend a retired top-level name — the falsehood this slice also fixed in `src/assembly.js` /
`src/assembly-validators.js`).

**`maxRounds`: the same precedent, measured the same way (issue #498 S3, twenty-first slice).** Gate 2
ran six value shapes through the real entry — the integer `8`, the boolean `true`, the string `"8"`,
`0`, the negative `-1` and the huge `1e300`:

| `maxRounds` value | flat (before A21) | nested (`config.run.maxRounds`) |
| --- | --- | --- |
| integer `8` | exit 0 | exit 0 (parity) |
| boolean / string / `0` / negative / huge | exit 1 — `maxRounds must be a finite positive integer` | exit 1 — **the same sentence** (the value check did not move) |
| **function** | **exit 1** — the same value check | **rejected** — `config.run.maxRounds is not accepted … holds data only` |

`maxRounds` is a **positive-integer scalar**: the engine destructures it with the default `8`, then
does exactly three things with it — the `Number.isSafeInteger(maxRounds) && maxRounds > 0` check, the
`maxRounds >= DEFAULT_REFLECTION_MIN_ROUNDS` judge gate, and `Math.max(8, Math.floor(maxRounds * 0.5))`
as the default extension step. There is no call site (`grep -nE "maxRounds *\("` on
`src/loop/orchestrator.js` is empty) — so a function was never behaviour at this position; the flat
spelling already rejected it through the value check. The slice therefore retired the flat spelling
and **accepted the narrowing** (a function is now rejected on both spellings, for two different
reasons) instead of adding a validator. **No read-side line was touched**: the extension decision
(`extensionAllowed` in `src/reflection/governor.js`), `applyGovernorExtension`
(`src/loop/orchestrator.js`), the `max_rounds_cap` stop and `forceFinalIfNeeded` all keep reading
`effectiveOptions.maxRounds`, which the expansion phase writes back verbatim.

Version policy for `maxRounds` (issue #498 S3, twenty-first slice):

| release | writing `maxRounds` at the top level |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | accepted at the top level |
| 0.27.0 | **never published**, so no host ever installed a tree in which this mattered |
| 0.28.0 and later (issue #498 S3, twenty-first slice) | **rejected on the spot** — write `config.run.maxRounds`. The name gate throws `unknown runToolLoop option: "maxRounds" (its canonical home is config.run.maxRounds; the flat spelling is rejected)` |

**Only the *entry option* was retired.** The word `maxRounds` also names, and still names, four other
things this slice did not touch: `reflection.maxRoundsCap` (the post-extension ceiling), the
`maxRounds` **field** on the `~/.erix` run-state budget block (`src/run-state.js`), the
`effectiveMaxRounds` governor signal, and the CLI / `examples/pi-extension` display strings. The
discriminator is exactly one question: *is this the value read as a top-level `runToolLoop`
parameter?* Only that one write side moved.

Measured red cells: **438** on the single delete, **64** once the fixture translated the spelling,
**0** after the hand-written sites were migrated (46 direct `runToolLoop` / `normalizeRunToolLoopOptions`
call sites across 24 test files, the inline allowlist mirror, the suggestion matrix rows that used
`maxRounds` as the live sample, the two-shape equivalence sample, the `C1` / `C2` / `C3` / `C4` / `C5`
priority-and-conflict channels, the adjacency lists in A11 / A13 / A14 / A15 / A20, the shipped
contract suites (`assembly-port`, `boundary-parity`, `termination-payload`, `tool-result-envelope`;
`doc-examples` was among them at the time and has since moved to `test/doc-examples.js`, outside the
publish surface — #549 S8), and the two observation scripts `scripts/soak.mjs` /
`scripts/message-journal-golden.mjs`). The pin file is
`test/loop-run-slice-498s3a21.test.js` (`P` rejection text verbatim and before any host port is
called; `G` the data-value matrix above; `F` the function value rejected on both spellings, with the
two reasons kept apart; `R` a real run whose round budget still bites, the untouched destructure
default, and as-is pins for the extension gate / `max_rounds_cap` / the `maxRounds >= 16` auto-judge
gate; `N` the four-way account and the derived "`run` group still has two config-home keys" count;
`S` the fixture translation point; `T` the reverse pin that no rejection message may recommend a
retired top-level name).

**`completion`: the same precedent, measured the same way (issue #498 S3, the twenty-third slice).**
Gate 2 ran the legal value shapes through the real entry — `false` (the switch that turns the whole
no-tool stop off), `true`, a full shell `{ signals, maxNoToolRounds }`, a partial shell, `{}`,
`null`, and an illegal member `{ bogus: 1 }`:

| `completion` value | flat (before A23b) | nested (`config.run.completion`) |
| --- | --- | --- |
| `false` / `true` / full shell / partial shell / `{}` / `null` / `{ bogus: 1 }` | exit 0 | exit 0 (parity — the engine never interprets the shell's interior) |
| **function** | **exit 1** — the name gate | **rejected** — `config.run.completion is not accepted … holds data only … the engine never calls it` |

So the **value rules are identical on both sides** — this retirement is a narrowing of the *write
spelling* only, not of the accepted values. `completion` is a **data shell or the literal `false`**:
the engine tests it (`completion !== false`), reads two fields off it (`completion?.signals`,
`completion?.maxNoToolRounds`), and the governor compares a streak against `maxNoToolRounds`
(`src/loop/orchestrator.js`: the value is declared there and handed to the governor, which reads it back as
`signals.maxNoToolRounds`). There is no call site (`grep -nE "completion *\("` on `src/` and
`bin/` is empty), so a function was never behaviour at this position. The slice therefore retired
the flat spelling and **accepted the narrowing** (a function is now rejected on both spellings, for
two different reasons) instead of adding a validator. **No read-side line was touched**: the
expansion phase writes the value back verbatim onto `effectiveOptions.completion`, so
`completion: false` still makes the `no_tool` reason unreachable (the run ends `end_turn`) and
`maxNoToolRounds` still decides how many tool-free rounds count as completion.

Version policy for `completion` (issue #498 S3, the twenty-third slice):

| release | writing `completion` at the top level |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | accepted at the top level |
| 0.27.0 | **never published**, so no host ever installed a tree in which this mattered |
| 0.28.0 and later (issue #498 S3, the twenty-third slice) | **rejected on the spot** — write `config.run.completion`. The name gate throws `unknown runToolLoop option: "completion" (its canonical home is config.run.completion; the flat spelling is rejected)` |

**Only the *entry option* was retired.** The word `completion` also names, and still names, several
other things this slice did not touch: the governor's own stop action `completion`
(`src/reflection/governor.js`, which is what `end_turn` maps from), `result.completionErrors` /
`error.completionErrors`, the provider wire fields (`chat.completion`, `completion_tokens`), and the
prose about "completion" throughout this document. The discriminator is exactly one question: *is
this the value read as a top-level `runToolLoop` parameter?* Only that one write side moved.

Measured red cells: **117** on the single delete — 50 in the shipped contract suite
(`test/contract/**`), 57 in the earlier slices' reverse pins, and 10 pins that keep the flat spelling
on purpose (the `497` two-shape samples, the A22 gate-2 flat side, the inline allowlist mirror, the
golden observation script and the `pi-extension` conflict sample); **0** after every one of them was
either migrated into the same `config.run` tree or flipped into a "the flat spelling is rejected on
the spot" pin. The pin file is `test/loop-run-slice-498s3a23b.test.js` (`P` rejection text verbatim
and before any host port is called; `F` the function value rejected on both spellings with the two
reasons kept apart; `R` the expansion write-back verbatim and a real run where `maxNoToolRounds` still
bites and `false` still turns the stop off; `N` the four-way account and the derived "`run` group now
has one config-home key" count; `S` the fixture translation point).

**`reflection` is split, not deleted (issue #530) — and it is the end of the flat config keys.**
`reflection` was the **last** allowlisted name with a config home (`config.run.reflection`), and it is
also the one **mixed shell** in the `run` group: some of its members are data the engine validates and
reads, and some are behaviour the engine really calls. That is exactly the line between it and the
`metadata` / `stream` / `wrapup` / `resume` / `maxRounds` / `completion` family — those were retired
outright because the engine only ever *tests* or *reads* them. `reflection` therefore **splits into
two stations**, and each member goes where the criterion puts it:

| member | called by the engine? | destination |
| --- | --- | --- |
| `enabled`, `roundJudge`, `judgeFailureLimit`, `judgeIntercept`, `judgeIntervalRound`, `judgeInterceptTimeoutMs`, `judgeDoneAdvisory`, `judgeOutputLanguage`, `judgePrompt`, `wrapupNormalize`, `extensionStep`, `maxExtensions`, `maxRoundsCap` | **no** — tested / read as numbers, booleans, enums and strings | `config.run.reflection.<member>` (data half; the expansion phase writes the object back onto `effectiveOptions.reflection`, so no engine read side moved) |
| `onReflection` | **yes** — invoked on every extension decision (`effectiveReflection.onReflection`, resolved as `capabilityHooks.onReflection ?? effectiveReflection.onReflection`) | `capabilities.hooks.onReflection` (registered nested slot `["reflection", "onReflection"]`) |
| `judge.provider` | **yes** — the judge-only evaluator is called; it also feeds the wrap-up LLM normalizer and the reported `judgeModel` | `capabilities.ports.judgeProvider` (registered nested slot `["reflection", "judge", "provider"]`) |

`wrapupNormalize` deserves its own sentence because its name is misleading: it is a **boolean switch**
the engine reads (`effectiveReflection?.wrapupNormalize === true`, OR-ed with the
`ERIX_WRAPUP_NORMALIZE` environment variable) to decide whether the wrap-up text goes through the LLM
normalizer. The engine never calls it, and the *normalizer itself* is `normalizeWrapupText`
(`src/reflection/wrapup.js`) — a module import, not a host-provided value. So it is data, and its home
is `config.run.reflection.wrapupNormalize`. It is **not** the top-level `wrapup` switch (a different
knob, `config.input.wrapup`), and it is not a capability.

`judgePrompt` (issue #1124) is a plain-object member the judge *reads* rather than calls: it carries five
optional string keys — `system`, `intro`, `instruction`, `direction`, `appendix` — each used verbatim as a
semantic sentence of the judge prompt (`appendix` is followed by one separator newline), and when absent the
prompt is byte-for-byte identical to the default.
The engine-owned segments (task goal, round count, budget, deliverable machine-facts and hard rules, the
language rule, the `nearLimit` extension block, the JSON schema) are not overridable. Validation is fail-loud
at run start: a non-plain-object value throws `TypeError: reflection.judgePrompt must be a plain object`, an
unknown key throws `TypeError: reflection.judgePrompt.<key> is not accepted (accepted: system, intro,
instruction, direction, appendix)`, and a non-string or blank key throws
`TypeError: reflection.judgePrompt.<key> must be a non-empty string`.

Version policy for `reflection` (issue #530):

| release | writing the flat `reflection` |
| --- | --- |
| 0.26.0 and earlier (the last **published** release) | legal — and it was the only spelling (the `config` namespace did not exist yet) |
| 0.27.0 | **never published** (`versions` has no `0.27.0` — the published line skips it, and the gate reconciles that list live), so no host ever installed a tree in which this mattered |
| 0.28.0 and later (issue #530) | **rejected on the spot**, and because this shell is **mixed** the message names **both** stations in one sentence: `unknown runToolLoop option: "reflection" (its canonical home is config.run.reflection; the flat spelling is rejected) — this shell holds both data and functions: write data as config.run.reflection.<leaf>, and behaviour members as capabilities.hooks.onReflection or capabilities.ports.judgeProvider` |

**Two-sided rejection, with the two reasons kept apart** (the A18 / A23b shape). The **flat** side is
refused by the **name** gate, above. The **canonical** side refuses by **shape**, and the reason is
different in each station: a *function* inside `config.run.reflection` is refused by the config
intake (`… is not accepted: "onReflection" is a function, and the config namespace holds data only
(the config subtree must survive a JSON round-trip unchanged) — its canonical home is
capabilities.hooks.onReflection`), while a *non-function* written at `capabilities.hooks.onReflection`
is refused by the capability shape validator (`capabilities.hooks.onReflection must be a function (or
omitted)`). A non-function left in the **data** half (`config.run.reflection.onReflection: "cb"`) is
still caught by the semantic phase with the unchanged text `reflection.onReflection must be a function
(or omitted)` — the fixture-level split moves **only function values**, so a wrong-typed value is
never silently dropped.

**The conflict channel needed a new sample before the key could go.** `reflection` was the last flat
config leaf, and it was the live sample for the "value at construction time + the same key again at
call time ⇒ startup throws" rule (`assertAssemblyOverrideConflicts`). After the retirement that sample
is **unreachable** — the override name hits the name gate first — so the sample moved to
`todoStateProvider` (a permanent top-level option `policy` can still give) and `reflection` keeps a
**reverse pin** that says so. The same is true one level up: with no flat config twin left, the
  flat-versus-`config` conflict branch can no longer be reached from the **call** side, and #545 closed it
  from the **port** side as well: `policy` carries **data only** (the accepted key set is **derived** —
  every `config` schema leaf plus the two containers `config` / `capabilities`), and every accepted leaf is
  **translated** into its canonical path (`policy.replayPolicy` → `config.run.replayPolicy`), so **no**
  `policy` key can be named by the override channel any more. The `port.policy.<key>` origin is therefore
  unreachable, and the live sample is a port-derived key: `session`, origin `port.session` (see
  `assertAssemblyOverrideConflicts` (`src/assembly.js`)); `policy` keeps its own **reverse pin** naming the
  rejection that replaced that route. The flat-versus-`config` branch is an internal invariant that throws
  now, and the code names the three sources that closed it plus the cells covering each.

Measured red cells: **220** on the single delete; **164** once the fixture translated the spelling;
**40** after the split rule (function values only) was added to the fixture; **0** after the
hand-written sites were migrated (the two `run`-group accounting pins, the A11 / A14 / A15 / A20 /
A21 / A22 / A23b adjacency lists, the `497` `A3` / `B2` / `C1` / `C4` / `C5` cells, the `496` gate
matrix and the `boundary-parity` contract suite, the `498s4c` `C5` / `C7` / `C13` / `C16` cells, the
`assembly-port` conflict sample, the `tool-result-envelope` case and the `pi-extension`
`S6-A` / `S6-B` / `S6-C1` cells). The fixture (`test/helpers/run-direct.js`) does the split in one
place because `test/` wrote the flat shell 130 times across ~40 files and 59 of those sites carried a
behaviour member — the same "single translation point" discipline every earlier retirement used.

### The `capabilities` namespace (issue #498)

Behaviour carriers are not data, so 0.28.0 gives them their own container. It has **three groups**
(issue #498 S4b added the second one so that `hooks` does not turn into a pocket; issue #498 S4c
added the third one so that a behaviour carrier that used to live in a nested shell slot has a real
destination): `capabilities.hooks` for host callbacks, `capabilities.checks` for deliverables checks,
and `capabilities.ports` for the infrastructure / strategy implementations the engine dereferences.
The **eighteen** host callbacks — `onEvent`, `onObserverError`, `onPersistenceError`, `onRound`,
`onJudge`, `onToolResult`, `onDelta`, `onReasoningDelta`, `onToolCall`, `onUsage`, `onFoldSummary`,
`finalGuard`, `onReflection`, `onBeforeFold`, `onAfterFold`, `stubFor`,
`nextUserTurn` — are enumerated in
`CAPABILITY_HOOK_NAMES` (`src/loop/capabilities-namespace.js`), and the group table
`CAPABILITIES_NAMESPACE_SCHEMA` (`src/loop/capabilities-namespace.js`) is its single hand-written
source: the alias map `CAPABILITIES_ALIAS_PATHS` (`src/loop/capabilities-namespace.js`) is derived
from it exactly the way the `config` alias map is, so `capabilities.hooks.onEvent` and the flat
`onEvent` are the same key (alias = schema path, leaf name verbatim the flat option name) — with the
one registered exception described below (eleven leaves that never were top-level options).

| namespace | members |
| --- | --- |
| `capabilities.hooks` | 18 members — **17 callbacks** (listed below) **plus the polymorphic knob** `recoveryHint` (function form here, data form stays in `config.folding.context`); issue #898 retired `protectedMessage`, which was the second member of that pair, and the session continuity retirement (issues #568/#589/#598/#640) removed `continuityProvider`:  `onEvent`, `onObserverError`, `onPersistenceError`, `onRound`, `onJudge`, `onToolResult`, `onDelta`, `onReasoningDelta`, `onToolCall`, `onUsage`, `onFoldSummary`, `finalGuard`, `onReflection`, `onBeforeFold`, `onAfterFold`, `stubFor`, `nextUserTurn` — plus the **function form** of the polymorphic knob, `recoveryHint` |
| `capabilities.checks` | `deliverables` (each entry `{ name, check }`; `check` is a function, `name` is a label) |
| `capabilities.ports` | `sleepImpl`, `judgeProvider`, `strategy` — see “`capabilities.ports`” below |

Six rules, deliberately symmetric with `config` (two containers, one set of rules):

- **Precedence** — when a callback is given both ways, `capabilities.hooks.*` wins over the flat key
  (and over the nested shell slot, for the leaves that have one); the older spelling keeps being
  accepted and behaves exactly as before when it is the only one. A leaf set to `undefined` is
  verbatim "not subscribed", so it neither overrides a flat hook nor counts as a conflict.
- **Conflicts are not silent** — different values under both spellings emit one
  `config_override_conflict` event before the first round, with `conflicts: [{ path, key }]` where
  `path` names the **destination** of the leaf: `hooks.<name>` for a callback that also has a flat
  key (`{ path: "hooks.onEvent", key: "onEvent" }`), `ports.<slot>` for a port slot
  (`{ path: "ports.sleepImpl", key: "sleepImpl" }`), and — for the polymorphic knob (issue #898
  retired the other one, `protectedMessage`) — the
  **config-side** path of the same knob (`{ path: "folding.context.recoveryHint", key:
  "recoveryHint" }`), because there the two sides are "data in the config namespace" versus
  "function in the capability namespace" and the host has to know which side to change. Same event,
  same fields, no new event type: the payload says "this knob has two sources of truth" and the path
  says where the destination is. An observer that throws on it is isolated like every other observer
  channel.
  **The same event covers the second pair of sources**: the assembly port's `policy.capabilities`
  and the call-level `capabilities` are two sources of the *same* container, and the call-level one
  wins as a **whole tree** (the same "last writer wins" rule `config` uses); every leaf both sources
  set to **different** values is reported leaf by leaf, deduplicated by path. Equal values, or a
  leaf only one side sets, are not conflicts. **"Equal" is exactly `isDeepStrictEqual`**
  (`src/loop/capabilities-namespace.js`) — that is the predicate the engine runs, stated here so
  hosts do not have to guess: under `hooks` a value compares **by reference** (the same function
  object is equal, two separately written arrow functions never are, even with identical bodies),
  under `checks` the `{ name, check }` array compares **element by element** (so passing the same
  `check` reference under both spellings is *not* a conflict, while a freshly written `check`
  function is), and a port slot compares deeply (the same strategy object is equal, an identically
  shaped second object is not). There is no looser "looks the same" rule.
- **Unknown sub-keys throw, with the full path** — `capabilities: { hoks: … }` answers
  `unknown capabilities namespace: "hoks" (accepted: hooks, checks, ports; port objects such as
  provider / store / signal stay top-level options or assembly-port members, not capabilities
  members)`, `capabilities: { check: … }` (one `s` short) answers the same enumeration with `checks`
  in the accepted list, `capabilities.hooks.onEtent` answers `unknown capabilities.hooks option:
  "onEtent" (accepted: …)`, and `capabilities.ports.sleeplmp` answers `unknown capabilities.ports
  option: "sleeplmp" (accepted: sleepImpl, judgeProvider, strategy)`. A leaf written one level too
  high (`capabilities.onEvent`, `capabilities.deliverables`, `capabilities.sleepImpl`) is answered
  with "<group> live under capabilities.<group>". Nothing is silently ignored — that is the class of
  quiet configuration this container must not reintroduce.
- **Values must have the group's shape** — under `hooks`, `undefined` means "not subscribed" and any
  other non-function value (`null`, a string, an object) throws at startup, naming
  `capabilities.hooks.<name>`; the flat top-level `onRound: "x"` tolerance is the published 0.26
  surface and is unchanged. That rule is **not relaxed** for the two polymorphic knobs: their
  function form is a function or nothing, exactly like every other hook. Under `checks`, the value
  must be a `{ name, check }[]` and the shape rules are **not restated here**: the validator calls
  `normalizeDeliverables` (`src/loop/deliverables.js`), the same single source the flat option uses,
  so `capabilities.checks.deliverables` and the flat `deliverables` cannot drift apart. An empty
  array is verbatim "not declared".
  **An empty group is verbatim "nothing configured"** — `capabilities: { hooks: {} }`,
  `capabilities: { checks: {} }` and `capabilities: { ports: {} }` validate, expand to no keys at
  all, emit no `config_override_conflict`, and shadow nothing: same behaviour for all three groups,
  because an empty object is read as "absent", not as "present but empty". (`checks: { deliverables:
  [] }` is the same story one level down: an empty array is "not declared".)
- **Nine leaves have no flat alias** (issue #498 S4c registered the first eight: `ports.sleepImpl`,
  `ports.judgeProvider`, `ports.strategy`, `hooks.onReflection`, `hooks.onBeforeFold`, `hooks.onAfterFold`,
  `hooks.stubFor`, `hooks.recoveryHint`; issue #753 C1 added `hooks.nextUserTurn`
  (`hooks.continuityProvider` existed between #568 and the session continuity retirement and is an unknown key again); issue #898 retired `hooks.protectedMessage`, which was
  a member here and is now an unknown key again) — all of them **never were top-level options**, so 0.28.0
  invents a container member slot for them instead of a new flat key. Their destinations are
  registered in `CAPABILITY_SLOT_DESTINATIONS` (`src/loop/capabilities-namespace.js`) and expansion
  hands them to the engine on a side channel rather than writing new flat keys — which is why the
  top-level allowlist was **67** entries at that slice and the identity was three-way then
  (43 config + 22 capability + 2 containers). Issue #527 later added the permanent top-level
  surface (the third station), so today the accounting is four-way and every number is derived
  rather than copied; this sentence records the state of that slice, not the current one. Their legacy homes are the nested shell slots listed under
  “`capabilities.ports`” and in the `hooks` row above (`reflection.onReflection`,
  `context.onBeforeFold`, …); those keep working.
- **Port objects are still not collected** — `provider`, `store`, `signal`, `modelConfig`,
  `executeTool` and the state providers stay where they are (top-level options or the assembly port);
  writing one under `capabilities` (`capabilities.provider`) still throws with a message that says
  so. `capabilities.ports` is **not** their new home: it holds the three slots above, which are
  *implementations the engine dereferences*, not adapters. `tools` is **not** a port either: issue
  #527 made it a **permanent top-level option (the third station)**, so it lives only at the top
  level; `config.input.tools` was removed and is now rejected as an unknown leaf.
  **History**: before issue #498 S4c this section said "`capabilities.ports` does not exist in this
  release" — that was true of S4a/S4b and is kept here as the record of how the ruling changed, not
  as the current state.

`capabilities` never reaches the engine either: expansion removes it, so `effectiveOptions` — and
the `explicitOptions` returned by `normalizeRunToolLoopOptions` (`src/loop/option-normalization.js`)
— carry flat keys only (the eleven leaves above travel on the `capabilitySlots` side channel instead of
becoming flat keys). The assembly port accepts `capabilities` in its `policy` as well, so both
entry routes share this one expansion, and the `via` tag says which route threw.

#### `capabilities.ports` (issue #498 S4c)

A port slot holds an **implementation the engine dereferences or calls**, not data and not a host
callback: the engine either invokes the value itself (`sleepImpl`, `judgeProvider` when it is a
function) or dereferences a method on it and invokes that (`judgeProvider.chat`, `strategy.compact`).
That is the difference from `hooks`, and it is the reason the value shapes differ: **a port may be an
object, a hook must be callable.**

| slot | value shape | legacy nested home (still accepted) | what the engine does with it |
| --- | --- | --- | --- |
| `capabilities.ports.sleepImpl` | a function `(ms, signal) => Promise<void>` | `config.timing.retry.sleepImpl` (and, before issue #498 S3, the flat `retry.sleepImpl`) | replaces the retry timer: every backoff delay goes through it, so a host can record the delays without paying wall-clock time |
| `capabilities.ports.judgeProvider` | a callable `(request) => Promise<response>` **or** an object with a `chat(request)` method | `reflection.judge.provider` / `config.run.reflection.judge.provider` | the judge's evaluator. It feeds the round judge, the wrap-up LLM normalizer and the reported `judgeModel` — the same three places the nested slot fed. Without it the run's main provider is used |
| `capabilities.ports.strategy` | a compaction strategy **object** with `shouldCompact(messages, budgetTokens)` and `compact(messages, options)` | `context.strategy` (object form) / `config.folding.context.strategy` | passed through verbatim (`resolveCompactionStrategy` (`src/compact/strategy-resolution.js`) returns an object unchanged), so the methods called are the host's own. The name form was dropped by #261127-12: `context.strategy` / `config.folding.context.strategy` accept an **object** only, so a string — including the former `"fold-llm"` — throws a `TypeError` at run startup, and omitting the strategy uses the engine's built-in `fold-llm` |

Three consequences worth knowing:

1. **They are not new top-level options.** `runToolLoop({ sleepImpl })` is still an unknown option
   (the allowlist is unchanged); the canonical spelling is `capabilities.ports.sleepImpl`.
2. **Both spellings at once is a conflict, not a silent win.** Giving `capabilities.ports.sleepImpl`
   and `retry.sleepImpl` *different* functions emits one `config_override_conflict` with
   `{ path: "ports.sleepImpl", key: "sleepImpl" }`; the port wins. **Since issue #498 S3 that shape
   can no longer be built by a host** (`retry` moved to `config.timing.retry`, and a function value
   cannot live in `config`), so the port is now the single entry point; the expansion-layer rule is
   kept and still asserted directly, because it is what makes the port authoritative. The same holds for
   `judgeProvider` versus `reflection.judge.provider` and for `strategy` versus `context.strategy`
   (a deeply equal value is not a conflict).
3. **`reflection.judge.evaluator` is retired** (issue #498 S4c). It was a pure alias of
   `reflection.judge.provider` — the same `??` slot written twice — and 0.28.0 retires it rather
   than moving it: writing it now throws on **both** entry routes (`reflection.judge.evaluator is not
   accepted: it was an alias of reflection.judge.provider (pass reflection.judge.provider, or the
   canonical capabilities.ports.judgeProvider)`). `reflection.judge.provider` keeps working.

### `createAgent`: initialization vs per-call data (issue #571)

`createAgent` (`src/loop/orchestrator.js`) is a **wrapper** over `runToolLoop`
(`src/loop/orchestrator.js`), not a second engine: it holds the options you fix once and hands them to
the same `runToolLoop` on every `run(input)`. Nothing about `runToolLoop` changes — the direct entry
point still accepts the same options with the same override semantics. `createAgent` only gives
"initialization" a place to live.

Why it exists: after 0.28 there is no agent object, so "the configuration fixed at startup" and
"this call's data" share one parameter object. The measured cost (issue #524, closed by design) was
that `config.input.messages` — a message — **replaces the whole config tree** the assembly port
supplied (`policy.config`), taking folding TTL, the context budget and the persistence switches with
it; the action that triggered it was "send a message". **Issue #571 slice 2 removed that cost on the
wrapper route** (see the shapes below): `runToolLoop`'s override semantics are unchanged, so the
direct route still behaves exactly as measured, but a wrapped agent no longer pays it. The fix is a
place, not a new merge rule: no deep merge, no diagnostics field, no second engine.

**The binding fact is machine-readable.** Every config leaf is marked `"init"` or `"call"` in
`CONFIG_LEAF_BINDING` (`src/loop/config-namespace.js`) — the one hand-written table next to
`CONFIG_NAMESPACE_SCHEMA` (`src/loop/config-namespace.js`). As of #929 it is **no longer
exported from the package root** — the table stays in `src/loop/config-namespace.js` as the
engine's internal reconciliation target, not a host-facing value — and
`configSchemaSelfCheck` (`src/loop/config-namespace.js`) reconciles it against the schema: a leaf
added to the schema without a binding is red, a binding that names no leaf is red, and there is no
second hand-copied list to drift. The two values mean exactly:

| binding | meaning | where it is written |
| --- | --- | --- |
| `init` | one answer for the agent's whole life: loop budget, persistence mode, fold and guard policy, sampling, time budget, identity and environment | `createAgent({ config: { <group>: { <leaf>: … } } })` |
| `call` | this call's data: what to send, this request's identity and context, whether this call resumes or streams | `agent.run({ <leaf>: … })` |

The per-call leaves are `messages` and `initialUserMessage` (`config.input.*`), `runId` / `resume` /
`stream` (`config.run.*`) and all seven of `metadata.*`; **`input.*` is read only when the call does
not resume** — and "resume" means the conversation was actually rebuilt from the ledger (persistence
required and records found). A `resume: true` call that cannot reach a ledger keeps the input it was
given: with `persistence: "none"` it simply runs, and with an empty ledger it fails loudly instead of
silently dropping the turn. When the rebuild does happen, both fields are ignored and the call reports
one `resume_input_dropped` event naming what it threw away (issue #261127-17). To add a turn to an existing session, call `appendUserTurn` **before** resuming; every other leaf is `init`. The machine
answer is `configLeafNamesForBinding` (`src/loop/config-namespace.js`) — read it instead of trusting
this sentence. Three of them are grey and were ruled on deliberately: `run.stream` is per-call
because it only answers "how is **this** request transported" (the engine keeps no state across
calls); `run.cwd` is `init` because it is the agent's environment — the tool context and the
`finalGuard` payload read it, and one agent is one working directory; `metadata.model` /
`metadata.modelMetadata` are per-call because they describe **which model this request goes to** (the
window numbers decide this request's compaction budget), the same nature as `metadata.requestId`.

**Two directions, both hard-rejected, both naming the new home.** A `call` leaf written in
`createAgent({ config })` throws at construction:
`createAgent({ config: { input: { messages: … } } }): config.input.messages is per-call data — write
it in agent.run({ messages: … }) instead (issue #571: …)`. An `init` leaf written in `agent.run(…)`
throws on the call: `agent.run({ maxRounds: … }): maxRounds is an initialization knob
(config.run.maxRounds) — write it in createAgent({ config: { run: { maxRounds: … } } }) instead
(issue #571)`. Neither direction is silently ignored, and neither degrades into "we will just keep
the initialization value".

**"One config source" in the four shapes (issue #574, updated by issue #571 slice 2).**

- `runToolLoop({ config: … })`: the call-level tree **replaces** whatever the assembly port supplied
  (`policy.config`) — whole tree, with each differing leaf reported as `config_override_conflict`.
  That rule is unchanged in this release, and it is why `config.input.messages` can still cost you
  the rest of the tree **on this route**. `createAgent` is the way out; the engine keeps this rule.
- `createAgent({ config })` + `agent.run(input)`: there is exactly one tree. `run(input)` cannot even
  carry a `config` key (it is rejected as an initialization option), and its leaves are merged into
  the initialization tree leaf by leaf. **That tree is handed to `runToolLoop` on every call**, so on
  the assembly route it overrides the port's `policy.config` wholesale (whole tree; every leaf both
  sides set to different values is reported as `config_override_conflict`). Writing `config` is
  therefore a statement about the **whole** tree, not about one leaf: `createAgent({ config: { run: {
  maxRounds: 8 } } })` wins on that leaf, keeps the port's identity and session-derived leaves, and
  drops the port's other config leaves back to the engine defaults. This is deliberate: the
  initialization tree is the host's **single** config source, so the wrapper does not mix it with
  the port's tree (that would be the deep merge the ruling forbids).
- `createAgent({ assemblyPort })` with **no** `config` and **no** config leaf in this call's input:
  **no `config` key is handed over at all**, so the port's `policy.config` is the only tree and every
  knob on it stays effective — folding TTL, the context budget, the round cap, the persistence
  switches.
- `createAgent({ assemblyPort })` + a config leaf in this call's input — **the shape "send one
  message" produces, and the one issue #571 slice 2 flipped.** The wrapper hands over a tree seeded
  with a **copy of the port's `policy.config`**, so the pre-existing whole-tree override is a no-op
  in content terms: `agent.run({ messages })` keeps every port knob (folding TTL, the context budget,
  `run.maxRounds`, the persistence switches), the message really reaches the provider, and **no**
  `config_override_conflict` is emitted — the conflict rule reports leaves whose **values differ**,
  and every seeded leaf still carries the port's own value. A leaf this call really changes is still
  reported once, exactly as before: seed `input.messages` through the port's `session.initialMessages`
  and send `messages` on the call, and you get one event with
  `conflicts: [{path: "input.messages", key: "initialMessages"}]` (the call wins — one knob with two
  sources is never silent). The seed is a **copy** (group-level; leaf values by reference): the
  wrapper never writes into the host's `policy`, so a frozen port object is fine, and nothing the
  call carries leaks back into it. Only the port's `policy.config` is seeded — the translated
  `policy.<leaf>` spellings and the `session`-derived leaves are restored by the engine's own fill
  steps after the override, so duplicating them in the seed would only blur which source owns them.

**`signal` is agent-level; `run({ signal })` is per-call (issue #571 slice 2, adjudicated).** A
`signal` given to `createAgent` belongs to the agent, not to one call: every `run()` shares it, so
once it aborts, that agent's later calls are cancelled too (they reject with
`termination.reason: "aborted"` and never reach the provider). That is the reading of "the options
fixed once", not an oversight. A call that needs its own cancellation passes `run({ signal })`, which
overrides the initialization signal **for that call only** — the next call without one is back on the
agent's signal.

**A retired flat name that is a `call` leaf is refused in one hop.** `createAgent({ initialMessages })`
throws `createAgent({ initialMessages: … }): initialMessages is per-call data — write it in
agent.run({ messages: … }) instead (issue #571: …)`, and the same holds for `initialUserMessage`,
`runId`, `resume`, `stream` and the seven `metadata.*` leaves. Before issue #571 slice 2 the host ate
**two** errors for the same mistake: the name gate sent it to `config.input.messages`, and writing
that hit the binding gate, which then sent it to `agent.run({ messages })`. The direct route keeps
its own single station (`config.input.messages`) because `runToolLoop` has no `agent.run` to point at.

**What `run(input)` accepts.** The `call` leaves, by leaf name (`{ messages }`, `{ runId }`, …), plus
`signal` for this call. Anything else is rejected: an `init` leaf names its config path and
`createAgent`, a top-level behaviour option (`provider` / `onEvent` / …) says "pass it to
`createAgent`", and an unknown name enumerates the accepted set derived from the binding table.
The phases split the same way they do on the direct route: the top-level name gate
(`assertRunToolLoopOptionNames` (`src/loop/option-normalization.js`)), the binding check and the
config name/shape gate are **synchronous** (a bad key throws from `createAgent`, or from `run`
itself), while the leaf value rules (`config.run.stream` must be a boolean, …) stay in the expansion
phase — so through `run(input)` they arrive as a rejected promise, exactly as they do through
`runToolLoop`.

### Tool arguments that cannot be parsed (issue #409)

Every tool call carries an arguments payload the model wrote. The engine parses it in two
layers and never invents a value. L0 is a plain `JSON.parse` of the original text. If that
fails, L1 runs the deterministic rule table in `REPAIR_RULES`（`src/text/repair-json.js`）:
code-fence stripping, single-quoted strings and bare keys, invalid escapes made legal by
**doubling the backslash** (`\.` → `\\.`), the Python literals `True`/`False`/`None`, and
trailing commas. Truncation completion exists in that table but is **off by default**: it is
the only rule that completes structure the model never wrote, and the measured corpus (110
transcripts / 312 real final answers) contained zero truncated-argument cases, so it is off
for lack of demand rather than for risk.

One invariant makes that layer safe to default on: **every string value a repair produces
must still be a verbatim slice of the original text.** A rule that changes a value's bytes is
disqualified by machine, not by taste. The rejected alternative is what `jsonrepair` does with
an invalid escape: `{"api":"http\.request"}` becomes the value `http.request`, which no longer
appears in the original text and would be silently dropped by any verbatim gate. Doubling keeps
the value byte-identical to the source and still makes the text parseable.

`parseJsonWithRepair`（`src/text/repair-json.js`）is the L0-then-L1 entry the tool path uses, and
`parseToolArguments`（`src/messages/tool-arguments.js`）is what the OpenAI non-streaming
conversion and the OpenAI stream accumulator both call, so the two paths cannot drift apart here. The strict entry point is untouched: `parseModelJson`
still repairs nothing (see its own section) — repair exists only on the tool-argument path.

When the arguments still do not parse, the default (`invalidArguments: "reject"`, whose canonical home is `config.run.invalidArguments`（`src/loop/config-namespace.js`）after the A11 slice retired the flat top-level spelling) is to **not execute the tool at
all**. The engine
returns an `is_error` `tool_result` whose content is the parser's own verdict, assembled by
`describeToolArgumentsParseError`（`src/messages/tool-arguments.js`）: the parser's words, the
1-based character position with a snippet around it, and a correct-shape example rendered from
that tool's own `inputSchema`. The instruction that follows tells the model to re-send the same
call with fixed arguments, not to switch tools and not to guess content. That result carries
`erix.executionStatus: "rejected"`; because the call never ran it carries no `erix.round`, no
`erix.durationMs` and no `erix.success` (the same existence rule as a judge interception). The
`tool_use` block additionally carries `erix.argumentsParseError`
(`{reason, message, position?, text}`, an additive optional key that is never on the wire), so a
host can tell "the model wrote broken JSON" apart from "the tool itself failed" without parsing
`content`. No retry and no second LLM call is spent on it: the model gets the verdict on its next
turn and fixes the arguments itself.

`invalidArguments: "execute"` restores the pre-#409 behaviour byte for byte: the malformed payload
reaches `executeTool` as `{_truncatedArguments, _raw}`, the tool runs anyway, and the model sees
whatever second-order error that tool reports (typically "missing required field") instead of the
parse verdict. Both halves — the fake object handed to the executor and the second-order error
that comes back — are pinned by `deepEqual` tests.

## Observer callback errors (issue #173)

Ten host callbacks share this isolation path: the eight event channels `onEvent`, `onRound`,
`onToolResult`, `onJudge`, `onDelta`, `onReasoningDelta`, `onToolCall`, `onUsage`,
plus the error account itself (`onObserverError`), plus the host-steer hook `nextUserTurn`
(added after this rule landed, by issue #753: a throw or a non-string return there is reported
as `channel: "nextUserTurn"` and only skips that round — it never changes the outcome).
**A throw in any of them is
reported and the run continues** — one uniform consequence. Before this change the
same fault had three different outcomes: a throwing `onEvent`, `onRound`, or
`onToolResult` killed the run with `termination.reason: "failed"`, the streaming
channels were reported through `onObserverError`, and `onJudge` disappeared into a
bare `catch {}`.

```text
observer throws synchronously, or returns a rejected promise (onRound / onToolResult)
  └─ reportObserverError(error, { channel, … })   src/loop/orchestrator.js
       ├─ onObserverError(error, context)         the host account, called synchronously
       └─ console.error("Observer callback error:", error, context)
                                                  when no account is configured, or it threw
```

1. **The run keeps going.** No observer error can change `termination.reason`, the
   returned result, or what was persisted. When `onRound` throws the round has
   already been appended and the later rounds still run; when `onToolResult` throws
   the tool result still reaches the model; after a throwing `onEvent` the engine
   keeps emitting events (the stream no longer truncates at the first host failure).
   The paths that can still end a run are the engine's own: see
   "Termination decision table (issue #170)".
2. **Every report names its channel.** `onObserverError(error, context)` receives a
   plain object that always carries `channel` — normally the callback name, `"unknown"` if
   the engine ever reports without one, or an **engine-named channel** for a defect the
   engine reports on its own initiative (the only one today: `transcript_write`, see the
   table) — and always carries `runId` when the host supplied the `runId` option, plus
   `parentRunId` when the host supplied that one, so a host running runs in parallel can
   attribute the failure. The extra fields below are the complete set per channel and are additive;
   a host must not require anything more:

| `context.channel` | Extra fields | Engine guard |
|---|---|---|
| `onEvent` | `type`, plus `round` when the event carries one | `emitEvent` (`src/loop/orchestrator.js`) |
| `onEvent` (startup diagnostics) | `type: "model_metadata_missing"`, or `type: "persistence_capability_degraded"` plus `method` | the local guards in `notifyCapabilitySkipped` / `notifyModelMetadataMissing` (`src/loop/orchestrator.js`), which call `onEvent` directly because they fire before `emitEvent` exists |
| `onRound` | `round` | `src/loop/orchestrator.js` |
| `onToolResult` | `toolName`, `round` | `executeToolBlock` (`src/loop/run-snapshot-executor.js`) |
| `onJudge` | `round`, `kind` | `emitJudge` (`src/loop/orchestrator.js`) |
| `onDelta`, `onReasoningDelta`, `onToolCall`, `onUsage` | `round`, `type` (the streamed event type) | `dispatchAttemptEvent` (`src/loop/provider-runner.js`) |
| `transcript_write` (engine-initiated, not a callback name) | `reason: "message_channel_capability_lost"`, `round` — the store had `appendMessage` when the loop started and lost it mid-run, so body text was written as the pre-swap round-channel `kind: "message"` row instead of onto the `messages` channel (issue #1274; the run keeps going, nothing is dropped) | `appendMessageRowToTranscript` (`src/loop/orchestrator.js`) |

   The startup diagnostics keep their exactly-once-per-run guarantee even when the
   host throws: the dedup marker is set before the callback runs.
3. **Observer errors are best-effort and are accounted nowhere else.** They never
   enter `result.unpersisted`, they produce no `delivery_failure` entry, and they are
   not written into the run state. A host that needs the count keeps it from
   `onObserverError` itself; a durable, persisted observer-error account is a
   separate decision (issue #173 boundary accepted as-is).
4. **The account itself must not throw.** If `onObserverError` throws, the engine
   logs `Observer error reporter failed:` and then falls through to
   `console.error("Observer callback error:", error, context)`. The run is unaffected
   either way. Without a configured account the console line is the only signal, so a
   production host must configure one and count it.
5. **Throwing is not how a host stops a run.** Use `signal.abort()`: the loop then
   throws the standard `aborted` shape with the issue #180 payload
   (`error.usage` / `error.rounds` / `error.finalText`). A host that previously let a
   throwing sink abort the run must migrate to the abort signal — the throw now only
   reports.
6. **Callbacks return synchronously.** Only `onRound` and `onToolResult` are awaited,
   so only those two channels isolate a rejected promise as well as a synchronous
   throw. On `onEvent`, `onJudge`, and the four streaming channels the engine catches
   synchronous throws only: an `async` callback whose promise rejects later escapes as
   an unhandled rejection in the host. Keep callbacks synchronous, or guard the async
   work inside the callback.
7. **`onToolResult` is a rewrite hook, not a pure observer.** Its return value
   replaces the tool result (returning `undefined` keeps the engine result), so a
   failure there has a data consequence: the fallback is the **original execution
   result, unchanged** — never a partial rewrite, never an empty result — plus a
   `channel: "onToolResult"` report carrying `toolName` and `round`. Hosts that
   redact, truncate, or re-shape tool output inside this hook must defend that logic
   themselves: a throwing redactor silently hands the un-redacted engine result to
   the model.

Nothing else is in this channel. `executeTool` errors become tool results,
`onPersistenceError` and `diagnostics.error` report through the persistence ledger and
`delivery_failure` (see "Persistence failure reporting"), `finalGuard` surfaces as
`verification.status: "error"`, `reflection.onReflection` and the compaction hooks
`onBeforeFold` / `onAfterFold` still let an uncaught throw reach `fail()`, and
`todoStateProvider` / `semanticStateProvider` surface as `status: "error"` run-state
sections. Do not extrapolate observer isolation to those callbacks.

## Provider request injection (issue #181)

`createOpenAIProvider` — the only provider this package publishes — accepts
two additional, fully optional option keys, so a host can tag outgoing requests with
its own attribution identifiers (per-run / per-session) without wrapping `fetchImpl`.

```js
const provider = createOpenAIProvider({
  endpoint, apiKey, model,
  defaultHeaders: { "X-Station-Run-Id": runId, "X-Station-Session-Id": sessionId },
  extraBody: { user: `${fde}:${sessionId}` },
});
await provider.chat({ messages });
```

- `defaultHeaders` is **appended** to the engine-owned request headers, which keep
  their existing values and ordering. Engine headers are immutable: a host key
  that collides — case-insensitively — with the engine-owned `Authorization` /
  `Content-Type` throws `TypeError` at construction rather than being silently ignored.
  `undefined` / `null` values are skipped (conditional injection); any other value
  must be a string, number, or boolean without CR, LF, or NUL.
- **Header values never enter error text or log output.** Every message added by
  this surface names the header only, never its value — the same masking policy as
  `apiKey`, because hosts put gateway keys in headers.
- `extraBody` is merged into the JSON request body **after** engine assembly, so an
  engine-owned field always wins and a host cannot quietly redefine `stream` or
  `model`. Reserved keys are `model`, `messages`, `system`, `tools`, `max_tokens`,
  `temperature`, `top_p`, `stream`, `stream_options`, `frequency_penalty`,
  `presence_penalty`, `response_format`; a host-supplied reserved key is dropped,
  and so is any key the engine already wrote for that specific request (for
  example one arriving through `providerOptions`).
- Each dropped field is reported on stderr with `console.warn`, carrying the field
  name only (never the value), once per provider instance per field: reserved-key
  conflicts at construction, per-request conflicts at first occurrence.
- Both injection points take a **top-level** snapshot at construction; mutating the
  host object afterwards does not change what goes on the wire, but **nested objects
  inside `extraBody` stay shared by reference** — deep-freeze or deep-copy any value
  that must be stable. Hosts construct a provider per
  run already, which is the intended granularity.
- With neither option supplied, outgoing headers and bodies are byte-identical to
  previous releases. `providerOptions` stays the payload escape hatch and keeps
  dropping core keys **silently**; `extraBody` is the channel that warns.

Budget metadata is a separate contract: which fields a model slot may carry, in
which order it is probed, and when the loop emits the one-shot
`model_metadata_missing` diagnostic event are all specified in "Model metadata
and budget derivation (issue #182)" below (issue #182).

## HTTP error classification (issue #179)

A non-2xx provider response becomes a `KitError` built by `classifyHttpError` (`src/providers/errors.js`),
which the package root re-exports (`src/index.js`). Its `code` is host-visible, and it reaches a host a second
time as `termination.errorCode` (issue #176, see "Termination payload" below).
The mapping:

| HTTP status | `KitError.code` | `retryable` |
|---|---|---|
| 408 | `timeout` | `true` |
| 429 | `rate_limited` | `true` |
| 401 / 403 | `auth` | `false` |
| 500-599 | `server` | `true` |
| 400 / 422 | `invalid_request` | `false` |
| 404 | `not_found` | `false` |
| 409 | `conflict` | `false` |
| any other status, or no status | `unknown` | `false` |

Two facts are the whole contract here:

- **Only the `code` string widened.** `invalid_request`, `not_found`, and
  `conflict` are new values (issue #179: value-surface extension = semver minor);
  before them 400 / 404 / 409 / 422 all reported `unknown`. `retryable` moved for
  no status — all four were, and remain, non-retryable — `KitError` gained no
  field and lost none, and every pre-existing row above is untouched, so the
  retry path still repeats exactly the `retryable === true` set (see
  "Retry budget (issue #183)").
- **`KitError`'s options object accepts exactly five keys: `retryable`, `status`, `phase`,
  `elapsedMs`, `cause`.** Anything else — `details` in particular — is **silently dropped** by the
  constructor (`src/providers/errors.js`), so a `details` handed in there never reaches
  `error.details` (issue #1081 review: the engine itself had one such dead call, now removed).
  Attach extra facts by assignment (`error.details = {…}`) or `Object.assign(error, {…})`, which is
  what every in-tree producer does (`summarizer_failed`, `fold_chunk_oversized`). Note that a
  **host**-authored `details` is never projected onto `<runId>.state.json` regardless — see the
  in-memory-vs-disk rule above.
- **`"unknown"` is not a dead value.** It stays the fallback for every status the
  table does not name — 402, 405, 410, 413, 415, 418, 499, 600, or a missing
  status — so a host's `unknown` branch still exists; it just no longer catches
  those four statuses. A host that branched on `code === "unknown"` (or on
  `termination.errorCode === "unknown"`) to mean "bad request / wrong model name"
  must widen that branch to the three new codes; a `default` branch that treats
  anything unclassified as `unknown` needs no change.

The 500-599 row is a numeric range comparison, so a non-numeric `status` that
coerces into that range (e.g. the string `"500"`) still lands on `server`;
every other row matches by strict equality. The transport fact itself is
separate from the classification: `error.status` keeps the raw number and is
what a host should read when it wants the number rather than the class.

## Retry budget (issue #183)

> **Spelling note (issue #498 S3).** Every `retry: …` below is the **value**, not the top-level
> spelling. Since 0.28.0 the knob is written `config.timing.retry` — the flat `retry` is rejected on
> the spot by the name gate (0.26.0 and earlier accepted it; 0.27.0 was never published). The rows
> below are unchanged on purpose: the derived values, the clamping, the two independent loops and the
> observation points are all exactly what the engine computes from `effectiveOptions.retry`, which is
> where the expansion phase puts `config.timing.retry`.

**Not configured means not retried.** `retry` defaults to `false`
(`resolvedModelConfig` at `src/loop/orchestrator.js`), and in that state the engine issues exactly
one provider attempt per round and one write per store call. A host that wants
retrying has to ask for it, and a host that does not ask must not assume a
provider call is ever repeated. This section is the whole rule set; the
termination side of it is the `failed` row of "Termination decision table
(issue #170)".

### Derived values

Only an **object** turns retrying on: `retryOptions = retry && typeof retry ===
"object" ? retry : null` (`runStateAvailability` at `src/loop/orchestrator.js`), so `retry: true` is
*not* "enable retrying" — it is identical to leaving the option out.

| input | effective value | derivation |
|---|---|---|
| `retry` omitted / `false` / `true` | `retryAttempts = 0`, no retry path at all | `:713-715` |
| `retry: {}` | `retryAttempts = 2` → 3 provider calls per round at most | `Number.isInteger(attempts) ? Math.max(0, attempts) : 2` (`:714-718`) |
| `retry: { attempts: n }` | `Math.max(0, n)` for an **integer** `n` | `:716-717` |
| `retry: { attempts: 2.5 }` / `{ attempts: "2" }` | silently `2` — the non-integer value is discarded, never validated | `:716`, fallback `:718` |
| `retry: { attempts: -1 }` | `0` (clamped, not rejected) | `:717` |
| `retry.backoffBaseMs` | `1500` when absent or non-finite; negatives clamp to `0` | `:719-721` |
| `retry.backoffMaxMs` | `10000` when absent or non-finite; negatives clamp to `0` | `:722-724` |
| `retry.sleepImpl` | `defaultSleep` (`src/loop/abort.js`); a host value is called as `sleepImpl(delay, signal)` | `:725`, `:885`, `:1636-1641` |

The wait before retry *n* (0-based) is `Math.min(backoffBaseMs * 2 ** n,
backoffMaxMs)` in both loops — `callProvider` (`src/loop/provider-runner.js`) and the store-write
retry loop in `src/loop/orchestrator.js`. Sleeping is abort-aware: the run's signal
is passed to `sleepImpl` and raced by `waitForRetry`
(`forcedFinal` at `src/loop/orchestrator.js`), so `signal.abort()` during a backoff
wait throws the standard `aborted` shape with the issue #180 payload.

Only errors marked `retryable === true` are retried, and that gate sits inside
`callProvider` (`src/loop/provider-runner.js`). That set is `KitError.code` ∈
`timeout`, `rate_limited`, `server`, `disconnect`
(`RETRYABLE_CODES` (`src/providers/errors.js`)), HTTP 408/429/5xx through
`classifyHttpError` (`:105-129`), retryable transport failures through
`classifyFetchException` (`:166-198`, decided by
`isRetryableNetworkException` `:148-157`), and an assistant message that carries no
text, tool call, or reasoning (`openAIResponseToCanonical` (`src/messages/canonical.js`)).
Everything else — `auth`, `aborted`, the 4xx classes `invalid_request`,
`not_found`, and `conflict` (issue #179), a `TypeError` from option validation, a
host store bug — is rethrown on first sight.

### One option, two independent loops

The same three numbers feed two loops with **separate counters**. They do not
multiply, and a host must not model them as one global attempt budget:

| loop | coordinate | gate | budget |
|---|---|---|---|
| per-round provider call | `callProvider` (`src/loop/provider-runner.js`) | `retryOptions !== null` **and** `error.retryable === true` (both checked inside `callProvider`) | `retryAttempts + 1` provider calls **per round**; a run therefore tops out at `maxRounds × (retryAttempts + 1)` |
| persistence store write | `persist` (`src/loop/orchestrator.js`) | the same numbers, no `retryable` gate | `retryAttempts + 1` writes **per store call**, independent of the provider loop |

A persistence retry never re-issues a provider call, and a provider retry never
re-writes a record. `retry: { attempts: 0 }` and `retry: false` are
observationally equal: one provider call, one store write, no `recovering`
event, and `maxAttempts: 1` on the `attempt` event.

### What this budget does not cover

Do not extrapolate it to the rest of the engine:

- **Tools are never retried.** A failed `executeTool` becomes a `tool_result`
  with `is_error`; re-running is the host's call (see "Tool replay policy
  (issue #139)", which is about resume, not retry).
- **Out-of-round completions get one attempt each**: the wrap-up call
  `forceFinalIfNeeded` (`src/loop/termination.js`), the wrap-up/`judge` text normalizer
  (`normalizeWrapupWithLlm` at `src/reflection/wrapup.js`), and the `fold-llm` default summarizer
  (`finalPersistence` at `src/loop/orchestrator.js`). None of them consumes this budget.
- **The run itself is never retried.** Whole-run rerun/requeue policy belongs to
  the host (ADR-012), and `maxTokenContinuations` (engine-internal default `3`, no longer a host knob
  since issue #229) and
  `finalGuardMaxRetries` are separate budgets: the first continues a response
  truncated by `max_tokens`, the second re-asks the final-answer guard. Neither
  is an error-retry budget, and neither is affected by `retry`.

### Streaming: same budget, one behaviour change to know about

There is **no second stream-retry counter**. For a `stream: true` run the loop
above *is* the stream recovery: `recovering` /
`recovered` are its event surface, and a failed attempt is rolled back to the
pre-attempt snapshot before re-requesting the whole completion — the rollback and the
re-request both live in `callProvider` (`src/loop/provider-runner.js`).

- `DEFAULT_STREAM_RECOVERY_MAX_ATTEMPTS` is **not an identifier in this
  package** (grep-verified). A `2` quoted as its value is the `retryAttempts`
  fallback at `src/loop/orchestrator.js`. The CLI's own `2` comes from
  `ERIX_RETRY_ATTEMPTS` (`bin/cli.js`), which the CLI passes as
  `retry: { attempts: … }`; the **library** default stays `false`, so copying
  CLI behaviour into a host is how this number gets misattributed.
- Durability is not retry, and since issue #1250 there is no durability knob of this kind at all:
  the interval-throttled partial-text channel (and the `onPartialDelta` / `onPartialAttemptEnd`
  plumbing that fed it) is gone, so `stream: true` writes nothing extra and adds no attempt of its
  own. The guaranteed channel for text produced before an abort is `error.finalText` (see the
  abort-facts table below).
- **Streaming observers are live regardless of retry:** streaming observers
  (`onDelta`, `onReasoningDelta`, `onToolCall`) always fire incrementally
  regardless of retry; on a `recovering` event the host MUST discard the
  current attempt's uncommitted text, reasoning, and pending tool-call drafts
  (do not clear on `attempt: 1`, which also fires for max_tokens continuations),
  while with retry enabled `onUsage` and the `usage` event still emit only once an
  attempt succeeds (with retry disabled they fire as reported, and a later
  failure does not retract them).
  `queueEvent` (`src/loop/provider-runner.js`) dispatches `delta` /
  `reasoning_delta` / `tool_call` immediately and keeps only `usage` queued per
  attempt (flushed by `dispatchAttemptEvent` at
  `src/loop/provider-runner.js` once that attempt succeeds).

### Host-assertable observation points

| want to pin down | channel you can assert on |
|---|---|
| provider attempts per round | the `attempt` event `{ type, round, attempt, maxAttempts }`, emitted by `callProvider` (`src/loop/provider-runner.js`); `maxAttempts === retryAttempts + 1`, so a host can assert the cap without knowing the option value |
| a retry actually happened | the `recovering` event, emitted by `callProvider` (`src/loop/provider-runner.js`); `recovered` marks the attempt that succeeded after one |
| the backoff schedule, without wall-clock cost | inject `retry.sleepImpl` and record every `delay` — the count is the number of retries taken, and the recorded values pin the `min(base × 2ⁿ, max)` formula |
| no N×M provider amplification | your provider wrapper's own request counter, asserted against the `attempt` events and against `maxRounds × (retryAttempts + 1)` |
| store-write retries | **no per-attempt event exists.** The only signal is the terminal `persistence_error` report after the loop is exhausted (`reportObserverError` at `src/loop/orchestrator.js`); wrap your own store methods to count attempts, which is currently the only way to prove the store-side loop ran at all |

Leftover (issue #183): the run result carries no aggregate attempt/retry
counter, so a per-run total has to be assembled from events by the host. A
durable retry counter is **not** promised today; treat `attempt` / `recovering`
/ `recovered` and `retry.sleepImpl` as the only supported observation points.

### Silence is a retryable deadline — but only if someone wires it (issue #441)

The engine ships its own **silence deadlines**: `firstByteTimeoutMs`,
`streamIdleTimeoutMs`, `streamTotalTimeoutMs` and `requestTimeoutMs`. When one of
them expires it throws `KitError("timeout", …, { retryable: true })`
(`src/providers/timeout.js`), and `timeout` is in `RETRYABLE_CODES`
(`src/providers/errors.js`) — so a silent provider is supposed to land on the
retry loop above, not on a hard kill. Until 0.24.0 **no CLI code passed any of
them** (`grep -rn 'firstByteTimeoutMs' bin/` had zero hits, and the CLI config
whitelist did not carry them either), which left the CLI's idle watchdog as the
only thing that could end a silent run — and that path aborts the run's
`AbortSignal`, which is **not** retryable. That is the structural failure this
section records the fix for.

The CLI now derives **two of them** from `--idle-timeout` in one place (the
resolver lives in `bin/provider-timeouts.js`; `bin/cli.js` and `bin/repl.js` use
it identically):

| `--idle-timeout` | what reaches the provider |
|---|---|
| `0` (`erix repl` default) | **nothing derived** — the pre-0.24.0 assembly, byte for byte: the legacy `timeoutMs` deadline only. Explicit phase keys in the config file still pass through (the engine then uses its phase model) |
| `N > 0` (`erix chat` default `300`) | `firstByteTimeoutMs` = `streamIdleTimeoutMs` = `⌊N × 3/4⌋` ms, unless the user configured that key explicitly. `requestTimeoutMs` is **not** derived: the non-streaming deadline stays legacy (`config.timeout ?? 300_000`) |

Four rules, in order:

1. **The silence budget is strictly smaller than the idle window.** Equality is a
   defect, not a preference: for a silent request both timers start at the same
   moment and the idle one starts *earlier* (it is armed before the provider
   call), so `deadline === idle` always resolves to the non-retryable abort. The
   remaining quarter is the room a retry needs — the backoff
   (`backoffBaseMs = 1500`, then `3000`) plus the next attempt.
2. **`requestTimeoutMs` is deliberately not derived** — the non-streaming path
   keeps its legacy deadline (`config.timeout ?? 300_000`). On that path
   `requestTimeoutMs` measures the **whole generation**, not a silence
   (`provider.chat()` has exactly one absolute deadline), so deriving it to
   `⌊idle × 3/4⌋` turns the default `[⌊idle × 3/4⌋, idle)` = `[225s, 300s)` band
   from *alive* into *always fatal*: measured against a real HTTP upstream with
   `ERIX_RETRY_ATTEMPTS=2`, a request answered after **240s** ended `end_turn`
   (exit **4**) in **240.29s** before the wiring and was killed at **225.21s**
   with `failed` / `errorCode: "timeout"` after it. Retrying non-streaming
   *silence* would need a deadline **strictly below** the idle window, and both
   idle and the legacy `timeout` default to `300` — so any shrink kills that
   band. The fix for non-streaming silence is "retry after declaring death"
   (issue #433 fix 1, see the next section), not an earlier kill: the CLI now
   resumes the run from its transcript after the watchdog fires, and only the
   exhausted budget ends it as `idle_timeout` (one call per attempt, no engine
   retry on that path).
3. **`streamTotalTimeoutMs` is not derived.** It is an absolute cap on one
   stream, not a silence deadline, and while a stream is flowing the idle
   watchdog is fed by `onDelta` and cannot fire anyway — deriving it from the
   idle window would turn a long-but-healthy output into a retry that fails the
   same way. The engine default (`300000`) stays. An explicit legacy `timeout`
   **is** passed through as `streamTotalTimeoutMs`, because entering the phase
   model disables the legacy absolute deadline (`hasExplicitPhase` in
   `src/providers/payload.js`) and dropping it would silently lower a ceiling the
   user asked for.
4. **Explicit phase configuration wins and is never rewritten**: a phase value
   ≥ the idle window is used verbatim and only produces a one-line warning — the silence may then still be ended by the
   non-retryable idle path. The four keys are also **validated at load**: a value
   that is not a safe integer `>= 0` (`-1000`, `"abc"`, `true`, `1.5`) is a
   config error that names the key, instead of reaching the engine as
   `undefined` — where it used to mean "this phase deadline silently does not
   exist" (stream) or "the request expires immediately, zero calls reach the
   upstream" (non-streaming). `0` is legal and means "already expired". The legacy `timeout` / `timeoutMs` key is **not** covered by
   this validation — it is still forwarded verbatim, so a non-numeric value reaches `setTimeout` and
   behaves as "already expired"; only the four phase keys are load-validated, because they are the four
   this change made load-bearing. (Note that the CLI's `exec` ceiling follows a
   **different** rule since issue #433 fix 4: an explicit `ERIX_EXEC_TIMEOUT_MS`
   is *converged* to `min(exec, idle − 60s)` with a loud log — the reason is
   specific to command timeouts, see "Tool execution is not silence".)

Two host-observable consequences:

- A silent **`--stream`** run now ends `termination.reason: "failed"` with
  `termination.errorCode: "timeout"` once the retries are exhausted, instead of
  `reason: "aborted"` with no `errorCode` at all. This is **not** a contract
  extension: `failed` already carries `errorCode` (issue #176) and no other
  reason gained the field. Hosts that branch on `aborted` for "silent kill" must
  branch on `failed` + `errorCode: "timeout"` for streaming runs;
  **non-streaming silence is unchanged on the deadline side** and still ends
  `idle_timeout` once the CLI's retry budget is exhausted (issue #433 fix 1) —
  and since issue #440 that error keeps the engine's termination payload (see
  "The CLI's idle kill keeps the payload").
- The CLI feeds its idle watchdog on the `attempt` and `recovering` events, so a
  retry (including its backoff) is progress rather than "no progress". Without
  that, the idle window would cut the backoff and the silence would fall back to
  the abort path anyway.

The budget guarantees that **one attempt's** silence deadline fires before the
idle watchdog; it does not put the retry **backoff** inside the idle window. An
`--idle-timeout` **smaller than or equal to** the backoff schedule
(`backoffBaseMs = 1500`, then `3000`, `6000`, … capped at `backoffMaxMs = 10000`)
can still be ended by the non-retryable idle path during a backoff — exactly as
before this change; measured at `--idle-timeout 3`, where the second backoff is
exactly `3000ms` = the window: 2 calls, 9.21s, `aborted`. With the defaults
(`300`) that cannot happen.

## AssemblyPort

Hosts that assemble a complete run can provide one validated composition root
instead of repeating the individual wiring:

```js
const assemblyPort = createAssemblyPort({
  modelConfig, // ModelConfigProvider
  provider,    // Provider
  tools: { definitions, executeTool, getToolMetadata? },
  store?,      // optional TranscriptStore
  session: { id, initialMessages? }, // data only: resume is a top-level option / config.run.resume
  policy?,     // explicit run options
  emit?,       // (eventType, payload) => void
});

await runToolLoop({ assemblyPort });
```

`modelConfig`, `provider`, `tools`, `store`, `session`, and `policy` may also
be synchronous zero-argument factories when passed to `createAssemblyPort`.
The required methods are checked at assembly/startup: `modelConfig.resolve`,
either `provider.chat` or `provider.chatStream`, `tools.definitions`,
`tools.executeTool`, and `session.id`. `tools.definitions` accepts an array **or** a per-round thunk
`() => ToolSchema[]` (issue #1306) — the same shape the top-level `tools` option takes; the port hands
it to the loop untouched, so a host surface that recomputes its declared set every round
(`createSceneSurface`) can be passed as `port.tools` directly instead of a startup snapshot. When supplied, `store` must implement
the six required `TranscriptStore` methods — `appendRound`, `load`, the events
channel `appendEvent` / `loadEvents` (since issue #1261, store v2 phase 2-d
review ①), and the messages channel `appendMessage` / `loadMessages` (since
issue #1270, store v2 phase 3-a-1). With the `.state.json` snapshot channel gone, the
events pair is the only durable home of the run-state facts the ledger cannot recompute; the
messages channel is the durable home of the per-message rows (design §2.1). Both pairs are
required methods. A
missing required method throws `TypeError` before the run starts. `policy` carries **data only** (#545): its accepted key set is
  **derived** — every `config` schema leaf plus the two containers `config` / `capabilities` — and every
  accepted leaf is translated into `config.<group>.<leaf>`, where an explicit `policy.config` tree wins over
  a translated leaf and the port's derived leaves only fill holes. A capability name is rejected with a
  pointer to `policy.capabilities.<group>.<leaf>`; a port member (`provider` / `tools` / `executeTool` /
  `store` / `modelConfig` / `session` / `signal`) is rejected with a pointer to the port itself, because a
  second copy of a capability would mean two sources for one thing.

**Unknown top-level port members are refused, not dropped (issue #556, breaking).** Until 0.27
`createAssemblyPort` accepted any extra key and silently discarded it, and the two names hosts most
often get wrong are exactly the two containers of the *other* route. A host that writes
`unknown assembly port option: "config" (accepted: modelConfig, provider, tools, store, session, policy, emit); its canonical home is policy.config: the port keeps the data plane inside policy (write { policy: { config: … } }), while the top-level config container is the direct route's spelling`
or `unknown assembly port option: "capabilities" (accepted: modelConfig, provider, tools, store, session, policy, emit); its canonical home is policy.capabilities: the port keeps the behaviour plane inside policy (write { policy: { capabilities: … } }), while the top-level capabilities container is the direct route's spelling`
now gets an error instead of a run whose policy data quietly never arrived. The accepted set is
**derived from the same table that builds the port** (`ASSEMBLY_PORT_MEMBER_READ_POINTS` in
`src/assembly.js`), so a read point nobody registered and a listed name nobody reads are both
structurally impossible. An ordinary misspelling carries no pointer clause, only the accepted set and
a spelling suggestion: `unknown assembly port option: "bogusMember" (accepted: modelConfig, provider, tools, store, session, policy, emit)`, `unknown assembly port option: "provder" (did you mean "provider"?) (accepted: modelConfig, provider, tools, store, session, policy, emit)`. A non-object input now reads
`assembly port must be an object (got null)` instead of `TypeError: Cannot read properties of null`.

### TranscriptStore capability tiers (issue #78)

Run-snapshot persistence is no longer an engine capability. The current
TranscriptStore tiers are:

| Tier | Methods | Missing behavior |
| --- | --- | --- |
| Required | `appendRound`, `load` | `TypeError` at assembly/startup |
| Run-state snapshot channel — **removed** (0.42.0, issue #1261) | `saveRunState`, `loadRunState`, `markRunState`, `loadRunStateStatus` | the four methods are gone from the contract: the engine neither calls nor expects them; hosts keep their own terminal status (see “runState lifecycle” below) |
| Optional fast-path pre-write probes (issue #157) | `loadByDedupKey`, `loadMaxRound` | `appendUserTurn` falls back to full `load` (paired: implementing one without the other behaves exactly like implementing neither) |
| Optional raw-row anchor probe (issue #714) | `loadRawRows` | mid-sequence `tool_result` stubs are anchored on `load()`'s **folded** rows only, so a finished round's first-slice row is unreachable: those stubs repair the run's context and the engine reports `resume_journal_skipped` instead of journaling a row that would land in the wrong message. The same degradation applies when that round's carrier already carries its body (issue #729). No `persistence_capability_degraded` event — the absence is reported per resume on the existing `resume_journal_skipped` channel. Since issue #765 it is also the **only** ledger source `appendUserTurn` can consult on the #157 fast path (its dangling-`tool_use` settling), so a host implementing the two #157 probes but not this one keeps pre-writing user turns over a still-open ledger, reported per call as `unsettledToolUses.reason = "ledger_probe_absent"` |
| Optional ledger recovery rows (issue #769) | `appendRecoveryRow`, `listRecoveryRows`, `clearRecoveryRows` | without `appendRecoveryRow`, recovery rows are not written; without `listRecoveryRows`, they are not read; without `clearRecoveryRows`, they are not cleared. There is no snapshot fallback. Absence is not an error, but **the event face is not one rule for the three**: a missing `appendRecoveryRow` (write side) or `clearRecoveryRows` (clear side) emits one `persistence_capability_degraded` event per method name, deduped for the whole run, while a missing `listRecoveryRows` (**read side**) is **silent** — the read helper returns no rows and reports nothing (`readRecoveryRowsOrRefuse` in `src/loop/resume-manager.js`), so a host has no event to listen for and must look up its own store for that method. That silence is the adjudication rather than an oversight: a store without the read method is hit by every resume, so one event per resume would re-report a static fact as noise. A method that **exists and then rejects** is not absence: a failed `listRecoveryRows` ends the run with `recovery_rows_unreadable` |
| Optional ledger recovery-row clear (issue #769 R3) | `clearRecoveryRows` | a non-resuming start clears recovery rows **only when two things hold**: persistence is on (the `persistence` option is not `"none"`) **and** the store implements this method. Since issue #1263 such a start is **refused first** (`run_id_not_fresh` when a channel was seen non-empty, `run_id_occupancy_unknown` when the recovery-row channel has a method surface (`appendRecoveryRow` or `clearRecoveryRows`) but no `listRecoveryRows`) unless the ledger is provably empty, so this clear now only ever removes **residual** rows on a ledger the engine could prove empty. What a missing condition costs, and what the host then owes, is written once in the **runId lifecycle** paragraph of the recovery-row section below — this row points there instead of restating it |
**Not optional any more** (was: optional event channel, issue #1255 phase 2-a; **required since issue #1261 review ①**) | `appendEvent`, `loadEvents` | a missing pair now throws `TypeError` at assembly, and a failed write terminates the run as `persistence_failed`; previously event rows were simply not persisted. **In 2-a the engine neither reads nor writes this channel** — the write sites arrive with 2-b (dual-write) — so its absence emits no `persistence_capability_degraded` today and changes no engine behaviour; the shape and idempotency discipline are in the event-channel section below |
| **Required** (since issue #1270, store v2 phase 3-a-1) | `appendMessage`, `loadMessages` | the messages channel (design §2.1): a store without the pair throws `TypeError` at assembly naming the method. The idempotency key is `(round, seq)` (the first slot of the fallback chain); `extId` uniqueness is a second key (`ext:<extId>`). The shape and guard discipline are in §12.1 of `docs/design/2026-12-27-store-v2-shape.md`. **In 3-a-1 the engine writes and reads nothing on this channel** — the orchestrator's message-write sites are renamed to it in 3-a-2 — so its absence changes no engine behaviour yet; like the events pair it is required so a host store that cannot carry it fails at assembly rather than silently degrading. `loadMessages` returns only that channel's rows in append order; since phase 3-a-2 `load()` / `loadRawRows()` **project** those rows into the round view (legacy `kind:"message"` shape, addresses derived from `(round, seq)`), while `listRecoveryRows()` still never sees them |

Historical shape only: before 0.42.0 the now-removed `loadRunStateStatus` resolved to a terminal status
**string** (`(runId: string) => Promise<string | undefined>`). Since 0.42.0 the engine writes no status
string at all — the terminal status is derived by the host from the result (see the runState lifecycle
section below and `docs/host-upgrade-guide-0.42.0.md`)

**`appendRound` retirement — version deliberately not pinned yet (issue #1285, design §10 P7).** `appendRound`
stays a **required** method for the whole of store v2 phase 3. Its role has already shrunk: since 3-a-2
(0.43.0) the message **body** left it for the `messages` channel, so today `appendRound` carries **only the
round envelope** (`round` / `roundKey` / `response` / `usage` / `engine_usage` / `judge` / `wrapup` /
`summary` / …), and `load()` projects that envelope plus the message rows back into a `RoundRecord[]`. It
cannot be deleted while it is the **only** writer of that envelope: the port has no `rounds`-channel write
method yet (design §12 defines only `appendMessage` / `loadMessages`; a `writeRound` replacement for the
envelope is a later phase, not shipped). Pinning a version (e.g. "removed in 0.44.0") would therefore
promise a deletion that has no replacement to land on — the same trap the 0.42.0 snapshot removal avoided by
shipping the recompute path first. **The exit condition, stated once:** `appendRound` retires in the same
0.x cut that (a) ships a `rounds`-channel write method that carries the round envelope, and (b) makes
`load()` build the envelope from that channel instead of from the round row. Until both hold, hosts must keep
implementing `appendRound`; no date is invented ahead of the replacement. Tracked by design §10 P7 / phase 3
(`docs/design/2026-12-27-store-v2-shape.md`).

When an optional method is absent, the engine emits **one**
`persistence_capability_degraded` event per missing method (`{type, runId,
method, detail}`) and skips the corresponding persistence for the whole run —
no per-round log spam. `getToolMetadata` and `emit` remain optional. The read-side
absences are the exception: `loadRawRows` (issue #714) and `listRecoveryRows`
(issue #769) emit **no** degraded-capability event when they are missing. The first because the
degradation is already reported on the channel that owns it (see the raw-row probe section below);
the second because the resume read returns no recovery rows and says nothing (see the recovery-row
section below, which also states why the read side stays quiet).

#### The run snapshot contract payload table: two axes per cell (issue #767 slice S1)

"Retire" was used in issue #767 to mean two different things — the write side no longer writes the cell, and
the read side no longer relies on it — while the precondition and the cost of those two are completely different.
Cramming both into one word is what produces inferences such as "zero readers ⇒ it can be retired". This table
therefore **bans the single label "retire"** and gives each cell two independent axes:

- `write`: `written` / `written(conditional)` (the cell is only written when the stated condition holds; the condition lives in the authority / handoff columns; this is a **language-neutral axis token**, so the CN and EN copies carry the identical literal) / `residue` (only the entries from the current round's start onward carry a body, the ones before them are `null`) / `stopped`.
- `read`: `source` (the resume path's first-choice input) / `fallback(condition)` (consulted only while the stated condition holds) / `not-source` (the resume path never reads this cell).

The `read` axis is measured **against the resume side only** (property reads of the snapshot object inside
`src/loop/resume-manager.js`), because "the engine does not read it" and "nothing touches it" are different claims:
`status` and `compactionStats` have zero engine readers, yet each is pinned by tests that use its shape as a
fingerprint (listed in the reader column) ⇒ stopping those writes means replacing those fingerprints first. The two
axes do not imply each other: the remaining table has four cell names. `toolUse` / `ts` are `write: stopped` (stopped by
issue #735 slice 1, machine absence assertion in `test/loop-snapshot-write-side-735.test.js`); `status` and
`compactionStats` retain their stopped-write evidence because tests still pin their shapes.

The two coordinate columns below name the **file** each cell is implemented in (the write site, and the file
that carries the read evidence) — they do **not** copy a source line number. The anchor registry that used to pin
one code shape per cell and per axis (`scripts/cell-axes-anchors.mjs`) was deleted together with the rest of the
gates, and so was the test that read this table as data (`test/contract-snapshot-cell-axes-767.test.js`): nothing
re-checks a cell any more. The shape rule still holds — a cell names the **file** its write site lives in and the
file that carries the read evidence, never a source line number, so a source comment cannot drag a copy out of
sync. A missing row, an axis value outside the vocabulary, or a CN/EN axis mismatch is now something a reviewer
has to catch by reading the diff.

<!-- erix:snapshot-cell-axes:begin -->
| Cell (payload key) | write | read | Authority (double-written cells only) | Handoff condition (double-written cells only) | Today's write site file — or, for a cell that no longer writes, the file whose comment documents the stop | Today's readers |
| --- | --- | --- | --- | --- | --- | --- |
| `status` | stopped | not-source | — | — | `src/loop/orchestrator.js` | Zero engine readers; its shape is pinned by tests: `test/loop-persistence-phase.test.js:118`, `test/persistence-diagnostics.test.js:204`, `test/loop-invalid-arguments.test.js:235`, `test/loop-v020-rc.test.js:498`, `test/loop-v020-rc.test.js:626` |
| `toolUse` | stopped | not-source | — | Stopped by issue #735 slice 1; the machine absence assertion lives at `test/loop-snapshot-write-side-735.test.js:107-118` | `src/loop/orchestrator.js` | Zero readers at the snapshot layer; the same-named `toolUse` on the resume side is only a lambda parameter `src/loop/resume-manager.js:722`, while `toolUseId` and the diagnostic `event.toolUse` are two different things |
| `ts` | stopped | not-source | the `ts` of the ledger row / message row | Stopped by issue #735 slice 1; the machine absence assertion lives at `test/loop-snapshot-write-side-735.test.js:107-118` | `src/loop/orchestrator.js` | Zero readers at the snapshot layer; the `ts` the resume side really reads is the **ledger row** copy (same key name, different artifact, not this cell) `src/loop/resume-manager.js:651` |
| `compactionStats` | stopped | not-source | run-state (the resume path reads `deterministic.compactionStats`: `src/loop/resume-manager.js:483`) and the round record `src/loop/orchestrator.js:6238` | Both sides are alive: round-record side `test/compaction-observability.test.js:75` and snapshot side `test/compaction-observability.test.js:76` ⇒ dropping the snapshot copy means replacing the snapshot-side assertion first | `src/loop/orchestrator.js:3412`、`src/loop/orchestrator.js:6238` | The resume path goes through run-state `src/loop/resume-manager.js` and does not read the snapshot copy; its shape is pinned by `test/compaction-observability.test.js:76` |
<!-- erix:snapshot-cell-axes:end -->

`—` = that cell is not double-written, so there is no authority or handoff condition to state.

#### Cross-table order `append_seq` (issue #1279)

`appendRound` / `appendEvent` / `appendMessage` stamp a ledger-level monotonic
`append_seq` onto the row they persist — **one sequence shared by the
`rounds`/`messages`/`events` tables** — so the read side orders by it instead of
trusting physical row position (design §6). A host store that keeps the persisted
rows sees the extra field on the `messages`/`events` sidecar lines and the raw
ledger rows. Three obligations, stated as a contract:

- **Idempotent replay keeps the original number.** A same-key replay returns the
  stored row and never re-assigns `append_seq`; `append_seq` is exempt from the
  payload fingerprint, so a replay is not misjudged as a `dedup_payload_conflict`.
- **Writes are serialized per ledger.** Number allocation and the append happen in
  one critical section: the core hands the medium an allocation callback and the medium
  invokes it **inside its own per-run write lock** right before it writes the row (file
  `withAppendLock` / memory's `appendRow`, async as of the review round). That lock is
  **per store instance** and in-process — as with `appendRound` / `appendEvent`, two store
  instances (or two processes) pointing at the same files are **outside** the guarantee and
  must be serialized externally; the engine's single-writer-per-run model relies on this one
  lock holding. A host store must serialize the same way — allocating from a source whose
  order differs from commit-visibility order (e.g. Postgres `nextval`) reintroduces the
  out-of-order reads `append_seq` exists to eliminate. The per-write three-table `max` scan
  is cached per `runId` behind a medium-provided freshness stamp (`file`: combined
  `size` / `mtimeMs` over the three channel files; `memory`: container row counts); a missing
  stamp (a minimal host medium) disables the cache and stays correct.
- **Legacy backfill is approximate.** Rows without `append_seq` (upgraded ledgers,
  externally written rows) sort as “older” only when every row has one; a ledger
  where any row lacks `append_seq` is read back in **disk order** — the documented
  approximation, not a total order.

At the four read edges (`load` / `loadRawRows` / `loadMessages` / `loadEvents`) the
returned order is guaranteed by `append_seq`; the column is then made
**non-enumerable**, so it is invisible to `deepStrictEqual` / `JSON.stringify` /
`Object.keys` (the projected row shape is byte-identical to before this change) yet
still readable via `row.append_seq` for the consumers that previously depended on
row position. `foldMessageRows(await store.loadRawRows(runId))` stays deep-equal to
`await store.load(runId)` (both sides hide the column identically). No
withdrawal / cancel semantics are introduced.

#### Optional raw-row anchor probe (issue #714)

`loadRawRows(runId) => Promise<RoundRecord[]>` returns **the rows `load()` reads,
before folding**: same rows, same append order, same content — it does not run
`foldMessageRows`. It is the same read path as `load()` verbatim — and since
issue #1231 that read path **never touches the disk**: `loadRecords` no longer
starts with `repairTranscriptTail(path)`. That repair opened the ledger `r+` and
isolated/truncated a half-written last line, while `withAppendLock` covers
writers only — so a read racing an appender could truncate a line whose
`appendRound` had already returned success (measured: 29 losses in 200 tries on
a 4 MiB row). Reading was cutting. Tail repair now lives **only** on the
lock-held write path (`appendRecord` → `repairTrailingFragment`), which means a
`.corrupt.*` quarantine is now produced by the **next write** rather than by
whoever read first, and the read path **skips** any row that parses to
something other than a JSON object (`null` / an array / a scalar) instead of
isolating it. What the probe does not do is add a write API or change the shape
`load()` returns.

The rows must include the host's own `"…:input:…"` rows and every engine message row: both the
mid-sequence anchor search and `appendUserTurn`'s dangling-`tool_use` check (issue #765) are
**tail** criteria, so a probe that filters by `kind` or hands back only round carriers hides the
very row that decides them — the helper then refuses and says so rather than guessing.

Why it exists. A `tool_use` stranded in the middle of the ledger is settled on
resume by one stub `tool_result` per unsettled id, journaled as a **slice row**
whose `partOf` points at the *first slice* of that aggregated message (issue
#430's anchor discipline). Finding that first slice means addressing a
`kind: "message"` row in the ledger. Folding is a read-side transform, so on a
round that has already finished its message rows are absorbed into the round
carrier and `load()` no longer exposes them — the anchor is unreachable and the
stub can only repair this run's context. Folding never touched the media: the
rows are still there, so the probe is enough to close the ledger.

Semantics, stated as a contract:

- **Same source as `load()`**: `foldMessageRows(await store.loadRawRows(runId))`
  must be deep-equal to `await store.load(runId)`. An unknown `runId` resolves to
  an empty array.
- **Absent ⇒ degrade, never fail**: a store without the method behaves exactly as
  before issue #714 — the stub is merged into this run's context only, no ledger
  row is written, and one `resume_journal_skipped` event
  (`reason: "mid_sequence_aggregate_row_not_in_ledger"`) reports it. That is a
  missing-capability degradation, not the design end state: a host that adds the
  probe gets a closed ledger on the next resume.
- **Provided ⇒ close the ledger**: the stub lands as a slice row (`partOf` →
  first slice) and the `seq` floor for that round is taken from the raw rows, so
  a finished round's existing `seq` values are never reused. After the next
  `load()`, the aggregated message carries the stub, and
  `validateMessages(foldLedgerMessages(load()))` passes — the residual
  `invalid_messages` from the folded shape is gone.
- **The round's carrier already carries its body ⇒ no anchor (issue #729)**: when
  the host keeps *both* the folded round carrier (the one with `messages`) and
  that round's original message rows — the "both copies" shape of *The fold is
  public API* (issue #401) further down this document — the probe
  does find a first-slice row, and it must **not** use it. A stub written there
  makes the folded body differ from the carrier's existing body, so
  `foldMessageRows`'s R3 guard stops matching and the whole round body is
  appended a second time (measured: 3 messages become 5, and the second resume
  dies on `invalid_messages`). The engine therefore withholds the anchor for any
  round that already has a body-carrying carrier row (`isRoundCarrier`-shaped,
  `messages.length > 0`) and degrades exactly like the absent-probe path: the
  stub repairs this run's context only and one `resume_journal_skipped` reports
  it. Degrading is the deliberate answer — a doubled ledger is worse than a
  ledger that is still open.
- **A candidate row's `round` must match exactly (issue #729)**: a row whose
  `round` is not an integer is never a fold target, so anchoring a stub there
  would strand it as an orphan `user` message (`user tool_result has no matching
  assistant tool_use` — the other `invalid_messages`). Rows whose `round` is not
  a safe integer are therefore never used as anchors. **Scope (issue #811)**: a row
  written through the engine's write boundary can no longer carry such a round —
  `appendRound` / `appendRecoveryRow` / `appendUserTurn` reject it with a `TypeError`
  (see “The row `round` must be a safe integer” below). The read side stays tolerant of
  archives that already contain one: the row is still returned in full, only its round
  stops participating in folding (it is no longer attached to a fabricated round `0`).
- Both built-in stores implement it (`createMemoryTranscriptStore`,
  `createFileTranscriptStore`); a minimal third-party store need not.

The stub body, its single definition point, the `executionStatus` closed set and
the tail path are untouched by this probe.

#### The four mid-sequence abandonment paths (issue #730)

The resume fallback has four paths on which it **gives up**: the engine knows a
`tool_use` of that round has no result in the ledger, and it cannot produce (or
cannot write) a legal `tool_result` for it. Before issue #730 only the missing
anchor spoke: a host read `invalid_messages` in front of the first outbound
request (0 HTTP calls, `termination: failed`, that `runId` never boots again) and
could **not tell** "the fallback worked" from "the fallback gave up and this run
still needs manual repair". All four now report on the existing
`resume_journal_skipped` channel (the `fact` tier of the issue #743 grading
table, never deletable). **No event type was added**: `reason` says which path,
and the optional `detail` splits the causes underneath one `reason`. Events
whose shape predates this issue stay byte-identical — when there is no
`detail`, the engine omits that key, so this is a pure addition.

**issue #790 adds one more code to this table, and it is not a fifth abandonment.** Four codes below
say "the **ledger** gave up on this cell"; `mid_sequence_request_view_stub` says "the **request view**
did not": missing results are merged into the immediate user page when it has partial results, or a
pure `tool_result` page is inserted into the array handed to the provider. Neither repair changes
`ctx.messages` or the ledger. The two facts are
reported separately on purpose: a bricked archive keeps emitting `mid_sequence_shape_not_supported`
(its ledger really is unrepaired — nothing was appended) while the run now boots instead of dying
before its first request.

| Code | Kind | Rides on | What the host can read out of it |
| --- | --- | --- | --- |
| `crash_round_assistant_not_in_ledger` | reason | (the event itself) | The crash round's `assistant` body is not in the ledger (the issue #424 upgrade-path guard) ⇒ that batch is never journaled and still rides on the snapshot |
| `mid_sequence_aggregate_row_not_in_ledger` | reason | (the event itself) | No anchor for the stub ⇒ it repairs this run's context only and writes no row. Three different causes share it; `detail` splits them (next three rows) |
| `mid_sequence_merge_refused` | reason | (the event itself) | The census says this id is unsettled, and the same-page merge refused it ⇒ no legal stub can be built and the run still dies on `invalid_messages`; behaviour unchanged, it is only no longer silent |
| `mid_sequence_shape_not_supported` | reason | (the event itself) | Dangling for real, but the shape is not the same-page kind (a page would have to be inserted) ⇒ the engine invents no shape (issue #421 discipline ④); `detail` says which shape |
| `mid_sequence_stub_row_write_refused` | reason | (the event itself) | An anchor was found and the row should have been written, but the write came back "not persisted" ⇒ that stub lives only in this run's context and the next resume has to re-add it |
| `mid_sequence_request_view_stub` | reason | (the event itself) | **issue #790 — the view was repaired, the ledger was not.** Missing results are repaired in the **request view** only (never `ctx.messages`, never the ledger: no `store.append*` is called), so the run boots while the archived ledger stays byte-for-byte open. A partially answered assistant is repaired on the same user page; otherwise a pure `tool_result` page is inserted. `detail` says which shape, `toolUseIds` names the ids. **Not** an abandonment, which is why it does not reuse `mid_sequence_shape_not_supported`: the same resume now reports **two** codes for one shape — that one says "the ledger is still not repaired", this one says "the request could go out anyway" (`count` alone would make them indistinguishable). `resumed: true` appears only when emitted during a resumed run; fresh runs omit it so hosts can describe the event accurately |
| `anchor_probe_absent` | detail | `mid_sequence_aggregate_row_not_in_ledger` | The store does not provide `loadRawRows` ⇒ **add that probe and the next resume closes the ledger**: the only one of these four a host can fix by itself |
| `round_carrier_has_body` | detail | `mid_sequence_aggregate_row_not_in_ledger` | That round's carrier row already carries its body (issue #729's "both copies") ⇒ a row exists and must not be used; adding the probe does not close it, because writing there appends the round body a second time |
| `aggregate_row_not_in_ledger` | detail | `mid_sequence_aggregate_row_not_in_ledger` | The probe was provided and the round is clean, yet no first-slice row matches (e.g. its `round` is not a safe integer, issue #729) ⇒ that body never existed as message rows |
| `aggregate_carries_foreign_result_ids` | detail | `mid_sequence_merge_refused` | That aggregated message already carries a `tool_result` **from a different call** ⇒ the merge's id guard stops it from extending a message that is already mixed |
| `next_message_is_not_user` | detail | `mid_sequence_shape_not_supported`, `mid_sequence_request_view_stub` | The message right after that assistant is not a `user` message (two adjacent assistants) ⇒ a page is inserted after that assistant in the request view only; pairing is local to each assistant and never inferred from an id in another round |
| `aggregate_has_no_tool_result` | detail | `mid_sequence_shape_not_supported`, `mid_sequence_request_view_stub` | The following `user` message holds no `tool_result` at all ⇒ insertion again (`validateMessages` reports it with a different sentence) |
| `aggregate_has_unpaired_tool_use_result` | detail | `mid_sequence_request_view_stub` | The following `user` message has results, but this assistant still has an unpaired `tool_use`; only the missing result stub is merged into that same page |
| `append_row_not_persisted` | detail | `mid_sequence_stub_row_write_refused` | The `appendRound` write itself did not land ⇒ that stub lives only in this run's context (since issue #811 this is the **only** way that reason can fire: a stub whose own round is not a safe integer is skipped **before** the write and emits nothing — the store was never asked, so "not persisted" would be a lie, and no new value may be added) |

Payload: `{type, runId, parentRunId?, round, reason, count, detail?, toolUseIds?, resumed?}` — `count` is
how many `tool_use` blocks (or stubs) this abandonment covers, and causes sharing
one `(reason, detail)` are collapsed into **one** event. `toolUseIds` is the
issue #790 addition and appears **only** on `mid_sequence_request_view_stub`
(which is what "which ids did the model get told about" is answered from); every
other code omits that key, so those events stay byte-identical — the same rule as
`detail` above. `resumed: true` is also limited to that reason and omitted on a fresh run. This table is a
host-readable surface: `test/loop-resume-abandon-signals-730.test.js` reconciles
the closed set in the source with both contract documents **in both directions**
(source has it, table does not ⇒ red; table has it, source never emits it ⇒ red),
and each of the four paths is pinned by its own end-to-end case (reverse proof:
remove the emission code and that case must go red). The fifth cell of the issue
is a different matter: an id settled in **another** round no longer suppresses
this pair's stub (provider `tool_use_id`s are not unique within a run, issue
#284), so that scene recovers instead of dying forever — and it emits **no**
abandonment event, because a successful repair must not share a signal with an
abandonment.

### Tool replay policy (issue #139)

Tool schemas may declare `replay: "safe" | "unsafe"` on each canonical
`tools` definition; omission means `unsafe`, and other values are rejected at
startup. The declaration is engine metadata and is not sent to the model. Run
snapshots persist the resolved declaration on each `pendingToolUses` entry so
recovery uses the intent recorded when that tool call was made.

`replayPolicy` defaults to `"per-tool-declaration"` (issue #833): replay only entries
recorded as `safe`. Opt into `"always-replay"` to preserve the pre-#833 resume
behavior regardless of declarations. An unsafe entry (including an older
snapshot with no `replay` field) is not executed; the model receives a
`tool_result` with `executionStatus: "interrupted"`, `is_error: true`, and an
explanation plus any captured output available in the run snapshot. The engine
emits the optional `tool_replay_decision_required` event with the run/tool IDs
and `requiresHostDecision: true`. The host owns any follow-up decision; the
engine does not schedule or retry the tool.

What the factory-shipped tools actually declare against this rule, and the
checklist for switching a host onto `"per-tool-declaration"`, are recorded in
"Factory tool replay declarations and the switch-over checklist (issue #139)"
at the end of this section.

**runState lifecycle (store v2 phase 2-d, issue #1261).** The snapshot channel is **gone**: no
`.state.json` sidecar, no `saveRunState` / `loadRunState`, no `markRunState` / `loadRunStateStatus`.
Durable run-state facts live in the two append-only channels the engine already owns — the **ledger**
(round records plus the fold channel, recomputed on resume by `deriveRunStateFromLedger`) and the
**event channel** (`appendEvent` / `loadEvents`), which carries what the ledger cannot recompute: the
board, todo, the semantic slot, the two one-shot quotas, and the two fold-channel degradations. The
in-memory run-state object, `runState.rendered` (what the model sees) and `result.runState` (the
host-facing read surface) are unchanged. Terminal status is now the host's own decision, derived from
the result: `verification.status` → `succeeded` / `unverified_error` / `guard_error`, and a throw →
`aborted` when the signal aborted, else `failed`. `stateVersion` is no longer durable (it counts from 0
again after a resume), so a host-side semantic provider that compares versions may see `status=stale`
once after a resume. The migration table lives in `docs/host-upgrade-guide-0.42.0.md`

**Migration.** All four methods are gone as of 0.42.0: a host that read `loadRunState(runId)` for
snapshot fields, or `loadRunStateStatus(runId)` for the terminal status, now reads the ledger
(`load` / `loadRawRows`), the event channel (`loadEvents`) or `result.runState` from the run itself.
See `docs/host-upgrade-guide-0.42.0.md` for the field-by-field table

**RETIRED — historical rename & merge (before 0.33.0).** `saveCheckpoint` → `saveRunSnapshot`,
`loadLatestCheckpoint` → `loadLatestRunSnapshot`. `appendCheckpoint` was
**merged into `saveRunSnapshot`**: both were identical latest-only overwrite
writes, so a separate "append" only invited the false assumption of
versioning. The file store then persisted snapshots as `<runId>.snapshot.json`
(formerly `<runId>.checkpoint.json`); readers fell back to the legacy suffix
when the new file did not exist (read-compatible, no data migration).

Before 0.33.0, built-in stores also exposed `saveCheckpoint` /
`appendCheckpoint` / `loadLatestCheckpoint` as deprecated aliases, and the
engine resolved old method names in the order shown above. Run-snapshot
persistence and these aliases are retired in 0.33.0; the engine no longer calls
these methods. See the [0.33.0 upgrade guide](host-upgrade-guide-0.33.0.md).

**Round records no longer carry a run-state copy (issue #1261).** The `runState` copy rounds used to
carry (issue #843) existed only as a snapshot-channel fallback; with that channel removed, round
records never write it. Hosts reading it should switch to the ledger / event channels above. The golden
fixture still contains the historical copies; the test side strips them under a pinned “retired keys”
allowlist, so any revival of this write shows up as a diff instead of passing quietly

`modelConfig` is always the resolver-shaped `ModelConfigProvider`, including an
explicit override supplied alongside `assemblyPort`. A plain config object is
rejected with a migration hint. Since #929 the config factories
(`createModelConfigResolver` / `createStaticModelConfigProvider`) are no longer exported from
the entry, so the host supplies its own object exposing `async resolve(slot)`: read the config
(or keep it in memory) and return the selected slot.

The existing fine-grained `runToolLoop` options remain supported. When both
forms are present, the AssemblyPort is resolved first and explicitly supplied
fine-grained options override the corresponding assembled values. This keeps
the port at the composition boundary and does not wrap or change the loop
injection contract. If `emit` is present, it is used as the default event
sink; an explicit `onEvent` still wins. `assemblyPortContract` from
`erix-agent/contract-tests` locks these startup and precedence rules.
An assembly-shaped fine-grained entry performs the same provider, executor,
model-config, session, and required-persistence fail-fast checks before the
first provider call. `persistence: "none"` does not require a TranscriptStore.

The library's `createAssemblyPort` is the reference assembly implementation;
it performs no I/O. The CLI continues to use its existing file-backed
provider, tool, and transcript adapters, so no host needs to adopt the port
in one migration.

### Factory tool replay declarations and the switch-over checklist (issue #139)

The subsection above is the rule. This one records **what the shipped tools actually
declare against it today**, because a host cannot see that from outside the package and
it decides what switching costs. The state is: **nothing declares `replay`** — a search
for the field under `src/tools` and `bin/tools.js` returns nothing, and the only readers
of the key are the startup validator (`replayPolicy` in `src/loop/assembly-validators.js`) and the resolver
(`replayForToolUse` (`src/loop/orchestrator.js`)).

| Tool | Ships from | Declares `replay` today | Behaviour on resume under `per-tool-declaration` | Side effect class |
| --- | --- | --- | --- | --- |
| `readFile` | `erix-agent/tools` | no | not replayed → interrupted | none |
| `glob` | same | no | not replayed → interrupted | none |
| `tree` | same | no | not replayed → interrupted | none |
| `edit` | same | no | not replayed → interrupted | writes a file |
| `writeFile` | same | no | not replayed → interrupted | writes a file |
| `note_read` | package root and `erix-agent/tools` | no | not replayed → interrupted | none |
| `note_list` | same | no | not replayed → interrupted | none |
| `note_take` | same | no | not replayed → interrupted | writes a note record |
| `note_forget` | same | no | not replayed → interrupted | revokes a note record |
| `exec` | the CLI assembly layer, not a published API entry (issue #194) | no | not replayed → interrupted | arbitrary |
| `todo_list` | the CLI assembly layer | no | not replayed → interrupted | none |
| `todo_add` | the CLI assembly layer | no | not replayed → interrupted | writes the per-cwd todo file |
| `todo_done` | the CLI assembly layer | no | not replayed → interrupted | writes the per-cwd todo file |
| `todo_clear` | the CLI assembly layer | no | not replayed → interrupted | writes the per-cwd todo file |
| skill-pack tools (names chosen by each pack) | `erix-agent/tools` | no — the loader adds no such field | not replayed → interrupted | whatever the pack's own executor does |
| tools adapted from MCP servers (names `<server>__<tool>`) | the CLI assembly layer | no | not replayed → interrupted | whatever the underlying server tool does |

**Default orientation: absent means `unsafe`, and the entire factory fleet is absent.**
Turning `"per-tool-declaration"` on without labelling anything therefore marks **every**
pending call unsafe on **every** resume — including the pure reads, which come back as an
`interrupted` error result exactly like `exec` does. The engine infers nothing: it does
not look at the tool name, at the executor, or at `writeToolNames` (that engine-internal default only feeds
the judge's filesWritten counter, `src/loop/orchestrator.js`). Snapshots whose
pending entries carry no recorded field resolve the same way
(`docs/host-upgrade-guide-0.14.0.md`).

**Why the library annotates nothing.** A replay claim describes the **executor**, not the
schema, and these factories hand out schemas: the `definitions` arrays are plain objects
that a host may route to whatever executor it likes (a sandboxed read, an `edit` that also
writes an audit row, a `writeFile` that only enqueues). Baking `safe` into a library would
be a claim about somebody else's executor, so the annotation lives with whoever owns
`executeTool` — the same ADR-009 division that leaves the path boundary with the host's
runtime environment (container isolation / exec policy); the library exposes no boundary predicate
(issue #1051). Until a factory-side default lands, **labelling is host-side
work**, and the Side effect class column above is the shape of that future default
(read-only tools safe, everything else unsafe). A skill pack is the one place the
annotation is already the author's to make: `buildSkillTools` (`src/skills/loader.js`) passes each pack's
tool entry through unchanged; its validator requires only `name` and `inputSchema`
(`validateTools` (`src/skills/loader.js`)), so a pack that declares the field gets it
honoured. An MCP bridge is the other place — the library has no MCP layer (ADR-005), so a
host bridging servers builds its own tool entries and decides per server and per tool;
the CLI adapts every MCP tool into its own definition + executor, and because each of those
reaches a remote server it cannot carry a blanket safe verdict — `unsafe` is the honest answer there.

**Switch-over checklist.**

1. **Decide per executor you actually wire, not per tool name.** A plain local read is a
   `safe` candidate; the same name proxied to a remote sandbox, metered per call, or
   writing through an audit sink is not. Marking a read `safe` carries one semantic
   caveat: the replay happens later, so the result reflects the state of the world at
   replay time, not at interruption time.
2. **Label the definitions you pass in.** The factories ship none, and each call returns a
   fresh `structuredClone` of its schemas, so mutating the result is safe:

   ```js
   import { createFileTools } from "erix-agent/tools";

   const WRITE_TOOLS = new Set(["edit", "writeFile"]);
   const fileTools = createFileTools({ cwd: process.cwd() });
   const tools = fileTools.definitions.map((definition) => ({
     ...definition,
     replay: WRITE_TOOLS.has(definition.name) ? "unsafe" : "safe",
   }));
   if (tools.find((tool) => tool.name === "readFile").replay !== "safe") {
     throw new Error("replay labelling did not survive the factory clone");
   }
   ```

3. **Opt in explicitly, and know where the option applies.** `replayPolicy` defaults
   to `"per-tool-declaration"`. Pass `"always-replay"` as a `runToolLoop` option, or as the
   AssemblyPort `policy` key of the same name (whitelisted in `src/assembly.js`, asserted
   by `test/contract/assembly-port.test.js:47-53`). The policy is consulted **only** on the
   resume path (`guardedMessages` at `src/loop/orchestrator.js`): with `resume: false`, or when the
   transcript has no pending tool uses, the option is inert.
4. **Let the new event type through the whitelist.** A host that filters `onEvent` on a set
   of `type` strings **must** add `tool_replay_decision_required`, or the signal is
   silently dropped while everything else still looks healthy: the model receives the
   interrupted `tool_result` regardless, so the run proceeds and only the host's half —
   knowing a decision is owed — disappears. The engine emits one event per skipped pending
   call, immediately **before** the paired `tool_result` event, with
   `{ type, runId, round, toolUseId, toolName, replay: "unsafe", requiresHostDecision: true,
   partialOutputAvailable }` (`src/loop/orchestrator.js`). The README's event
   enumeration is illustrative ("including …"), not a whitelist, so a host that copied it
   into a `Set` has to re-copy it.
5. **Read the result shape correctly.** The result carries `is_error: true` and
   `executionStatus: "interrupted"`. If a `tool_result` block for that call id was already
   present in the messages, the engine **rewrites that block in place**
   (`isLowBudget` at `src/loop/orchestrator.js`) instead of appending a second one, so a host that
   diffs messages must expect a mutation rather than an addition. `executionStatus` rides
   into the display projection (`toolResultsOf` (`bin/display/projection.js`)), and afterwards the
   interrupted result is ordinary round text: only `intercepted` results are excluded from
   the aggregate-budget count (`createRoundAggregateGate` (`src/loop/aggregate-budget.js`)).
6. **Handle the partial output.** `partialOutputAvailable` says whether anything was found;
   when it is true the result text ends with a `Previously captured partial output:`
   section, assembled from the interrupted round's archived output plus any already-recorded
   result content, deduplicated (`compactionStat` at `src/loop/orchestrator.js`).
7. **Expect no retry and no re-pending.** The skipped call's id is **not** added to
   `executedToolIds`, the engine schedules nothing, and the run continues with the model
   looking at an error. The follow-up — ask the user, resume again carrying your own
   instruction, or drop the call — is the host's, and it is a decision the host should make
   at most once per `toolUseId`.
8. **Drain in-flight runs, and check store fidelity.** The declaration is frozen into each
   pending entry when the snapshot is written, so a snapshot written before the switch
   carries none and resolves unsafe on resume: every pending call of an in-flight run,
   including its reads, becomes an interrupted decision. A store that does not round-trip
   unknown snapshot fields loses the recorded intent and the resolver then falls back to
   the **current** `tools` array (`replayForToolUse` (`src/loop/orchestrator.js`)); the shipped
   `transcriptStoreContract` already round-trips a pending entry carrying
   `replay: "unsafe"` and deep-compares it (`test/contract/transcript-store.js:276-294`),
   so a host store that passes that suite keeps the field (see also "Store fidelity
   requirements").
9. **Know the fail-fast.** A `replay` value other than the two literals, and an unknown
   `replayPolicy`, throw `TypeError` before the first provider call
   (`hasExplicitModelConfigOverride` at `src/loop/orchestrator.js` and `:583-587`) — a typo is a startup crash, never a
   silent misclassification on the resume path.
10. **The declaration is invisible to the model and to the stream.** The key is stripped
    from the provider tool list (`hasReplayDeclarations` at `src/loop/orchestrator.js`) and deleted from the
    resume-path `tool_use` payload (`guardedMessages` at `src/loop/orchestrator.js`), so a host that wants
    to display "this one was labelled safe" reads it from its own `tools` array, not from
    an event.

**Not anchored.** Nothing reads the presence or absence of the annotation in the tool sources, so this table can
drift silently in either direction: a future factory-side labelling change and this subsection must ship in the
same PR.

## Model metadata and budget derivation (issue #182)

`modelConfig` and `modelMetadata` are whitelisted option names whose payload
fields used to be documented nowhere. Exactly three of those fields are
load-bearing for the engine's own budget math — `contextWindowTokens`,
`maxOutputTokens` and, since issue #682, the **explicit** `budgetTokens` — and
everything else a slot carries goes to the provider request instead. A host that
writes none of them keeps context compaction and the per-round aggregate output
budget switched off for the whole run; the engine's signal is the
`model_metadata_missing` event named below (the `erix` CLI additionally prints
one stderr line, see "Budget derivation").

### Probe order and slot selection

| Probe position | Candidate | What it must hold |
|---|---|---|
| 1 | the **resolved** `modelConfig` | the object returned by `modelConfig.resolve(session?.modelSlot)` — the resolver itself is never probed |
| 2 | `modelMetadata` | metadata-only carrier; nothing else reads it |
| 3 | `model` | the `model` option object |
| 4 | `provider` | a provider object re-exposes `contextWindowTokens` / `maxOutputTokens` on itself when it was given them (`createOpenAIProvider` (`src/providers/openai.js`) does; a host-built provider should too) |
| 5 | `context` | the compaction-context option |

- The probe is a duck-type over that exact order and returns the **first**
  candidate that carries any of the three budget fields (`modelMetadataFor` (`src/loop/budget.js`),
  called at `notifyModelMetadataMissing` at `src/loop/orchestrator.js`). Fields are **never merged
  across candidates**: a slot with only `contextWindowTokens` plus a `modelMetadata`
  carrying `maxOutputTokens` derives no budget at all. Keep the pair in one
  object. A candidate carrying only `budgetTokens` is found too (issue #682: an
  explicit budget needs no window).
- `modelConfig` must be a resolver (`{ resolve(slot?) }`). A plain config object
  passed as `modelConfig` is rejected at startup with
  `assembly port is missing methods: modelConfig.resolve`, because the option
  name is read as a port whenever it is present (`persistenceMode` at `src/loop/orchestrator.js`).
  The resolved value — not the resolver — is what the probe reads.
- Slot selection is per run: the slot name travels in `session.modelSlot`
  (`persistenceMode` at `src/loop/orchestrator.js`). **Up to and including 0.27.0** — a version
  that was **never published** (the last published release is 0.26.0, so the first release a host
  can actually install with the new behaviour is 0.28.0) — both built-in providers fell back to
  the `default` slot for an unknown name, so per-run selection never failed a run that only
  misspelled a slot. **Since 0.28.0 (breaking,
  issue #518)** that silent fallback is gone — "no slot named" and "a slot named wrong"
  are two different requests: omitting the slot (`undefined` / `null`) still resolves
  `default`, while an explicit name the slot map does not own **throws at startup**,
  naming the slot and listing the available ones. A host that misspells a slot can no
  longer run with a different model than the one it asked for.
- `createJsonFileModelConfigProvider` reads `{ "slots": { "<name>": { … } } }`
  from a JSON file; `createStaticModelConfigProvider` takes the same shape in
  memory. Both return the slot **verbatim** plus a materialized `apiKey`
  (`apiKey` → `apiKeyEnv` → `apiKeyFile`, `resolveApiKey` (`src/config/api-key.js`)).
  **As of #929 these three are no longer exported from the package root** (`.`): the modules
  stay in place for `bin/` and the engine, but a host now reads this same shape itself (or
  uses `loadModelSlot` for the `default` slot).

### Field contract

| Slot field | Unit | Reaches the provider request | Drives budget / compaction | Behavior when absent |
|---|---|---|---|---|
| `contextWindowTokens` | tokens (safe integer > 0) | no | **yes** — budget input, and it sizes the output-truncation limit | no budget derivable → compaction and aggregate output budget off; limit falls back to `4096` |
| `maxOutputTokens` | tokens (safe integer ≥ 0) | yes, as the default `max_tokens` when `maxTokens` is absent | **yes** — second required budget input | the provider omits `max_tokens`; no budget derivable |
| `budgetTokens` | tokens (safe integer > 0) | no | **yes** — the **explicit** compaction budget (issue #682). It is used verbatim and **wins over** the `computeBudget` derivation | no explicit budget: derive from the window pair; when that pair is incomplete, compaction stays off |
| `maxTokens` | tokens | yes — request `max_tokens`, wins over `maxOutputTokens` | **no**, never a budget input | field omitted |
| `temperature` | number | yes — `temperature` | no | field omitted |
| `topP` | number | yes — `top_p` | no | field omitted |
| `thinking`, `reasoning`, `reasoning_effort`, `enable_thinking`, `chat_template_kwargs` | provider-specific | yes, copied verbatim into the payload | no | field omitted; reasoning detection off |
| `model_type`, `supports_reasoning`, `thinking_format` | provider-specific | no, but they mark the endpoint as a reasoning model and switch on the stream-usage probe; re-exposed on the provider object | no | probe off |
| `frequency_penalty`, `presence_penalty`, `response_format`, `providerOptions` | provider-specific | yes (`providerOptions` core keys are dropped **silently**, see #181) | no | field omitted |
| `timeoutMs`, `requestTimeoutMs`, `firstByteTimeoutMs`, `streamIdleTimeoutMs`, `streamTotalTimeoutMs` (snake_case aliases accepted) | ms | request / stream timeouts | no | engine defaults |
| `endpoint`, `apiKey` / `apiKeyEnv` / `apiKeyFile`, `model` / `model_name`, `protocol` | — | endpoint and credential identity; `protocol` selects the factory **the host** builds — the engine never dispatches on it | no | provider construction throws `provider_config` once endpoint / key / model resolve empty (`validateProviderConfig` (`src/providers/errors.js`)) |

`response_format` is the one row above that the engine cannot answer for: it is copied into the
request body verbatim, and whether the endpoint applies it as a decoding constraint is that
endpoint's capability rather than this package's promise — see
"`response_format` is a passthrough, not a grammar guarantee (issue #308)" below.

The run-level knobs `config.tuning.maxTokens` / `config.tuning.temperature` /
`config.tuning.topP` are injected into every request and therefore **override** the same slot fields
— `callProvider` (`src/loop/provider-runner.js`) applies them to every request, and so does
`buildPayload` (`src/providers/openai.js`). Their **flat** spellings were
retired in 0.28.0 (see the `tuning` version policy above); the slot fields they override are a
different plane and are untouched.

**Unknown slot fields are inert and safe — except the budget keys, which are known now.** The
built-in providers copy the slot verbatim (the config providers `createJsonFileModelConfigProvider` (`src/config/json-file.js`) and `createStaticModelConfigProvider` (`src/config/static.js`) — kept in place but, as of #929, no longer exported from the entry), and the
provider factory reads a fixed parameter list (`createOpenAIProvider` (`src/providers/openai.js`)),
so an unrecognized key cannot reach the wire
and cannot throw. That safety statement is about **slot
objects** only: an unknown *top-level* `runToolLoop` option still throws
`TypeError` (see "`runToolLoop` options"). **Issue #682 narrows it for one key:** `budgetTokens`
(and the CLI's `compactBudgetTokens`) used to be an unknown slot key — ignored, inert — and is now a
**known** field: it is read into the budget and validated (a non-positive / non-integer
`budgetTokens` throws `invalid_budget` before the first request; the CLI refuses a malformed
`compactBudgetTokens` at config load). A host that had already written either key by coincidence
must remove it or make it a real budget.

### Budget derivation

`budgetTokens = context.budgetTokens ?? carrier.budgetTokens ?? computeBudget({ contextWindowTokens, maxOutputTokens })`
with `computeBudget = contextWindowTokens - maxOutputTokens - max(2000, ceil(window × 0.1))`
(`resolveBudgetTokens` (`src/loop/budget.js`), `computeBudget` (`src/compact/budget.js`)).
`budgetTokens` is the gate for context compaction, for the per-round aggregate
output budget, and for the budget block in the request view. The output-truncation
limit is a separate derivation: explicit `outputHygiene.limit` first, else
`clamp(15% × contextWindowTokens, 8192, 100000)`, else `4096`
(`persist` at `src/loop/orchestrator.js`).

**Priority, one sentence (issue #682):** the CLI flag `--compact-budget` > the CLI slot
`slots.default.compactBudgetTokens` > the engine carrier field `budgetTokens` > the window derivation
> **off** (no window, no explicit budget). The engine reads `context.budgetTokens` first (the CLI has
already resolved the flag / slot precedence into it and passes the winning source along as
`context.budgetSource`), then the carrier field, then derives. **Missing window is not a startup
failure:** compaction stays off and the run continues; the `erix` CLI prints **one stderr warning
line** (`slots.default.contextWindowTokens` unset ⇒ auto-compaction disabled, with both ways to set
a budget named) and the child-run record carries `budgetSource` (`flag` / `config` / `derived` /
`disabled`).

| Condition at startup | Engine behavior |
|---|---|
| neither window field found in any of the five candidates **and** no explicit `budgetTokens` | `budgetTokens` stays `undefined`, compaction and the aggregate output budget stay off, and exactly **one** `model_metadata_missing` event is emitted; the CLI also prints its one stderr warning line (issue #682 — the engine event is unchanged, the CLI line is new) |
| the carrier carries `budgetTokens` | it is used verbatim and derivation is bypassed; a non-positive / non-integer value throws `invalid_budget` from `validateBudget` before the first request |
| fields found but malformed (non-integer, string, window ≤ 0, `maxOutputTokens` < 0) or too small (derived budget ≤ 0) | `computeBudget` **throws `invalid_budget`** before the first provider call |
| host supplies `context.budgetTokens` | derivation is bypassed entirely — compaction is on whatever that value enables, and **no** event is emitted whatever the probe found; a non-positive / non-integer value throws `invalid_budget` from `validateBudget` |
| host supplies `context.strategy` | the strategy is asked with `budgetTokens` as-is, so a configured strategy can gate compaction without any metadata (`stateAvailability` at `src/loop/orchestrator.js`); note the built-in sliding-window strategy compares against that value and therefore never fires on `undefined` (`shouldCompact` (`src/compact/sliding-window.js`)) |

Both `invalid_budget` shapes are **pre-execution** throws: the run lifecycle has
not begun, so the thrown error carries no `termination`, `usage`, `rounds`, or
`finalText` (see the scope note in "Termination payload (issue #176 / #180)").

### Compaction strategy selection (issue #167)

 `context.strategy` accepts a strategy **object** only (semantics unchanged, byte for byte).
 The name form was dropped by issue #261127-12: the former single built-in name `"fold-llm"`
 (#898 had already narrowed the name set so the mechanical strategies were reachable only as
 objects, and the engine still uses one internally as the budget fallback) is gone, so a
 **string** — including the former `"fold-llm"` — throws a `TypeError` **before the first
 provider call** (the same pre-execution throw shape as above: no `termination`/`usage`/
 `rounds`/`finalText`); a blank string or any non-object value throws the same way. There is
 now one path: `resolveCompactionStrategy` (`src/compact/strategy-resolution.js`, wired at
 `src/loop/orchestrator.js`) returns an injected object unchanged, and **omitting the strategy
 resolves once at run startup to the engine's built-in `fold-llm`** — the same object a host
 would have built, so the downstream configured-strategy channel is untouched. That built-in
 strategy also picks up context-level `recoveryHint` and `stubFor`; object-form hosts keep
 setting those on the object, and the engine never rewrites an injected object — a hand-built
 `createFoldLlmStrategy` object still fails with its own constructor `TypeError` when its
 `summarizer` is missing.

 The built-in `fold-llm` injects a default summarizer that reuses **this run's provider**
 (`src/compact/provider-summarizer.js`): one tool-free completion per compaction whose
 input is `SUMMARIZER_PROMPT_GUIDE` plus a deterministic serialization of the folded
 messages and the folded round range. Its cost and accounting are part of the contract:

 - **One extra call on the run's main model per compaction**, with an input roughly the
   size of the folded rounds. Since issue #261127-12 there is exactly one default and it is
   **not** opt-in: omitting the strategy uses the built-in `fold-llm` (the engine injects a
   default summarizer), so **folding does not switch off because no strategy was written**.
   The way to turn folding off is **not to provide a budget** — with no `budgetTokens` the
   engine never triggers a fold (on the CLI that means giving no context window and no explicit
   budget). `--compaction` / `slots.default.compaction` were retired by #926, so the CLI simply
   omits the strategy and gets this same built-in default.
 - No path defaults to a zero-LLM strategy: `createFoldStatisticalStrategy` was **retired from the
   public surface** (issue #261130-02) — the package no longer exports it. A host that wants a
   deterministic zero-LLM fold must inject **its own strategy object** through
   `capabilities.ports.strategy`. Since issue #661 a failing `fold-llm` summarizer is a **terminal
   error**, never a degrade to a mechanical fold (the next bullet states the failure shape).
- Its usage is merged into the run aggregate through the same `addUsage` path as other
  auxiliary calls (`persist` at `src/loop/orchestrator.js`, `trackLatest: false`) and is also
  reported through `onUsage`, so `result.usage` / `error.usage` are complete. The call
  does **not** advance `rounds`, does not feed stall detection, and does not update the
  `latestApiInputTokens` / `latestApiEstimatedTokens` used by later compaction decisions.
- **A fold with no body to record is a terminal error (issue #1289, fail-closed).** The mechanical stand-in is gone, so when a fold happens (`compacted` with `foldedRounds > 0`) but no fold body can be obtained — a host strategy that folds without self-reporting `foldSummary` / `foldedSummaryText`, or a self-reported body that is empty / pure whitespace — the compaction step raises `KitError("fold_body_missing", …, { retryable: false })`, so the run ends with `termination.reason === "failed"` and `termination.errorCode === "fold_body_missing"` (**not** `"unknown"` — the code is exactly what lets a host recognise "未自报正文 / 正文为空" and branch on it). A single code covers both halves (no self-report, and an empty self-report); the engine no longer synthesises a stand-in body in place of one.
- **A failing summarizer is a terminal error (issue #661, breaking).** A rejected, throwing,
  timed-out, or empty-text summary answer raises `KitError("summarizer_failed", …,
  { retryable: false, cause })` out of the compaction step, so the run ends with
  `termination.reason === "failed"` and `termination.errorCode === "summarizer_failed"`. The
  error itself carries three facts: `details.kind` (`timeout` / `context_window_exceeded` /
  `empty_summary` / `error`), `errorCode` (the root cause's own `code`, `"unknown"` when it has
  none — the same rule `persistence_failed` uses) and `unpersisted` (the #109 ledger: an
  exception path returns no result, so the ledger rides on the error). The error carries the
  fold's **budget accounting** as well (issue #1074; every one of these keys is optional — no
  fact, no key): `budgetMs` and `spentMs` are present on **every** `summarizer_failed` raised by
  the built-in fold as long as a fold deadline existed (`spentMs` runs from the moment that
  deadline was established to the moment of failure, so it *includes* the time burned by an
  over-window retry); `timeoutMs` is the timeout **actually in force for that call** — the value
  after `min(perCall, instance cap)` / `perCall ?? instance default` has been resolved, not a
  number scraped out of the message — `perCallTimeoutMs` is what the caller handed down from the
  remaining budget, and `instanceTimeoutMs` is the instance default or the cap the host set.
  Those last three are **not** the same kind of fact: `timeoutMs` and `instanceTimeoutMs` are
  stamped by the **built-in summarizer only**, so a host-supplied summarizer leaves those two
  keys absent; `perCallTimeoutMs` is different — once the fold had a deadline the engine always
  records the value it handed down, so that key survives even when nothing was stamped back. A
  host must therefore **not** read `perCallTimeoutMs` as the effective timeout: a missing
  `timeoutMs` means "the effective timeout is unknown", never "it equals `perCallTimeoutMs`".
  A fifth accounting key is `details.failFast` (issue #1138): it is present and `true` **only** when the
  built-in chunked fold stopped early — after at least one completed call, the remaining deadline fell
  below `remainingChunks × the observed average per-call duration`, so the fold gave up instead of
  burning the deadline one chunk at a time. It is **absent** when the deadline really was spent
  (`remainingMs <= 0`, including a call that ignored its `timeoutMs` and came back after the deadline),
  and absent for every other `kind`; the attribution is identical either way (`summarizer_timeout`
  surfaces as `summarizer_failed` with `details.kind: "timeout"` and `retryable: false`), and a
  fail-fast fold applies nothing. Two names, two layers: `termination.errorCode` is `error.code` verbatim — for this family that is
  the **wrapper** code (`summarizer_failed`), while for an unwrapped error such as `rate_limited` it
  **is** the root cause; `error.errorCode` is always the root cause's own `code` (e.g.
  `summarizer_timeout`), so the two holding the same value is a legal state, not a duplicate. The engine does **not**
  rewrite the error object a host strategy threw: the ledger is attached to a fresh
  terminal-error carrier created for this run (same prototype, so `instanceof KitError` still
  holds when the thrown error was one; same `code` / `message` / `details` / `cause`), and the
  host's own object is left untouched — a host that reuses one `Error` instance across folds
  therefore cannot leak a stale ledger into the next run. The one automatic retry
  that stays is **over-window input shrinking** (`context_window_exceeded` ⇒ one retry with a
  smaller input); if that retry fails too, the same error is raised with `details.kind` still
  `context_window_exceeded`. Nothing from the failed fold is applied: no `record.foldedFacts`,
  no `compactionStats` entry, no `type: "compaction"` event, no advance of the fold watermark,
  and no "previous summary" carried into the next fold. The `[fold-llm 摘要失败…]` marker is
  gone — that shape no longer exists.
 - **The in-memory error object and the on-disk run state are two different surfaces (issue #1081).**
   Because the carrier keeps the thrown error's own property descriptors, a `details` object that a
   **host-supplied** strategy put on its error also rides along on the thrown terminal error: the
   engine neither rewrites it nor vouches for its shape, and it may well contain values JSON cannot
   represent (`Map`, `bigint`, functions, cycles). That is the **in-memory** surface, and **nothing
   from a host-authored `details` is ever forwarded to disk** — the engine projects only its **own**
   facts. The **disk** surface (#1081, implemented): on a failed terminal, a best-effort **second
   write** adds three keys to `deterministic.termination` in `<runId>.state.json`, each present
   **only when that fact exists** (never `null` / `false` placeholders): `errorCode` = `error.code`,
   the same value the thrown `termination.errorCode` carries (the 0.36.0 wording is unchanged);
   `rootErrorCode` = `error.errorCode`, present **only when it is a non-empty string** (`"unknown"` is
   a legal value) and absent when the root cause carries no code; `details` carries **only the
   engine's own whitelisted keys** — `kind`, `droppedMessages`, `droppedRounds`, `attempts`,
   `budgetExhausted`, `budgetMs`, `spentMs`, `timeoutMs`, `perCallTimeoutMs`, `instanceTimeoutMs`,
   `round`, `seq`, `tokens`, `bytes`, `transactionSize`, `oversized`, `maxChunkBytes`,
   `maxChunkTokens`, `chunkIndex`, `calls`, `deadlineMs`, `remainingMs` — and every
   value must be a finite number / string / boolean, with anything else (`Map` / `bigint` / function /
   object / array) dropped key-by-key; if nothing survives, the `details` key is absent. A host's
   `details` is **not** forwarded — the engine does not vouch for its shape, and the whitelist alone
   would not be enough: the projection also requires the error to be **engine-owned**
   (`detailsOwnedByEngine`), so a host error that happens to carry whitelisted key names (`kind`,
   `budgetMs`, …) still lands nothing. Three disciplines: these
   keys appear **only when `termination.reason === "failed"`** (success and `aborted` stay
   `{reason}`-only); the enrichment is **best-effort** (a failed second write is silently dropped and
   never changes the terminal reason — a `failed` run does not become `persistence_failed`); and the
   state can be an **intermediate** shape — a run killed between the early write (which carries only
   `{reason}`) and the enrichment write has `termination.errorCode` **absent**, which means "this
   write did not make it", **never** "this failure had no root cause". A host that needs a
   host-authored `details` after the process exits must still record the thrown error itself; the run
   state is not that ledger. After a resume the new snapshot **rebuilds** `termination` from scratch
   as `{reason}` (`createDeterministicRunState`), so a prior run's enrichment never leaks into a fresh
   run's disk shape.
 - **A transaction larger than the chunk cap is a terminal `fold_chunk_oversized` (issue #261201-02).**
   Chunked rolling fold splits the folded payload at **transaction boundaries**: a transaction is one
   message carrying `tool_use` plus the immediately-following messages carrying its paired
   `tool_result`s (paired by `tool_use_id`), so a `tool_use` is never separated from its result; every
   other message is a single-message transaction. When **one such transaction — including a single
   oversized message — alone exceeds the chunk cap**, the chunker cuts **inside** it wherever the body
   is text: a single oversized pure-text message is re-split by code point, and since issue #1149 a
   message carrying `tool_result` blocks is split **per block** — every piece stays a **legal**
   `tool_result` block (its `tool_use_id` and `is_error` preserved verbatim; an empty body counts as a
   block and is kept as its own piece, never silently dropped) whose body is one contiguous slice of
   that block's text, flagged with `partRange: {from, to}` so the summarizer can see the piece holds
   only part of that result and can regroup pieces by their shared id. What still cannot be cut raises
   `KitError("fold_chunk_oversized", …, { retryable: false })`: a `tool_use` opener whose own message
   is over cap (a multi-message transaction then fails **whole** — never half-applied, because a
   `tool_use` may not be separated from its results), any block with no textualizable body (`image`
   / unknown), or a cap so small that not even one code point — or one empty-body block — fits in a
   chunk. Its `error.details` carries `round` /
   `seq` / `tokens` (plus `bytes`, the effective `maxChunkBytes` / `maxChunkTokens`, and
   `transactionSize` — the number of messages in the offending transaction). Since issue #1149 the
   same `details` also carries `reason` (`multi-message-transaction` / `non-text-block` /
   `atom-exceeds-bound`) and `items[]` — one entry **per** oversized transaction, each with `round` /
   `seq` / `tokens` / `bytes` / `transactionSize` / `reason`; no previous key was removed or renamed.
   The run then ends
   `termination.reason === "failed"` with `termination.errorCode === "fold_chunk_oversized"` (the
   engine does **not** wrap it into `summarizer_failed`: that would falsely report "the summarizer
   broke" when the summarizer was never called). This is a **deliberate** failure, not a degrade:
   silently dropping the oversized transaction would make the summary look complete while its content
   is missing — exactly the silent-loss failure that chunked rolling fold exists to remove. As with
   the over-window path, nothing from the failed fold is applied (no `foldedFacts`, no `compactionStats`
   entry, no `type: "compaction"` event, no watermark advance).
- Three dispositions for a host. The contract states the options; it does **not** claim that
  any host has adopted one (there is no active host to poll):
  1. **Take the exception and decide** — `termination.errorCode === "summarizer_failed"` plus
     `details.kind` is the whole classification: retry the task, switch model, or surface it.
  2. **Resume** — the resume switch under `config.run`, on the same run, continues from the
     transcript; the failed fold wrote nothing, so nothing is replayed or skipped. The
     summarizer must be healthy on that attempt, otherwise the same fold fails again.
  3. **Inject your own zero-LLM strategy object** — deterministic, cannot fail this way. The
     engine's own mechanical strategy was retired from the public surface (issue #261130-02), so
     this is now something the host supplies, never a built-in fallback.
- Injecting your own strategy object stays the override channel (e.g. a summarizer on a
  cheaper model). In that form the engine books **no** usage for the summary call — the
  host accounts for it.

### Assembly self-check assertion

`model_metadata_missing` (`{type, runId, detail}`, at most one per run) is the
host's assertion point for its own assembly. A host that expects compaction
asserts the event is **absent**; a host that intentionally runs uncompacted
asserts it is present exactly once. `detail` also names the output limit it
resolved to, so the same assertion catches "my window never reached the
truncation sizing". Assert it **before** starting, or abort after assembly: a
throwing `onEvent` on this startup event is no longer a rejection mechanism, it is
reported through `onObserverError` and the run continues
(`reportObserverError` at `src/loop/orchestrator.js`; see "Observer callback errors (issue #173)").

### Multi-model slot assembly (issue #182)

One directory of models, one slot per model, one slot chosen per run. Keeping
request parameters next to the budget metadata is what makes temperature,
`max_tokens`, and thinking tiers follow the model that was picked instead of
being pinned process-wide:

```json
{
  "slots": {
    "default": {
      "protocol": "openai",
      "endpoint": "https://gateway.example/v1",
      "apiKeyEnv": "GATEWAY_KEY",
      "model": "big-model",
      "contextWindowTokens": 200000,
      "maxOutputTokens": 8192,
      "maxTokens": 2048,
      "temperature": 0.2,
      "reasoning_effort": "low"
    },
    "triage": {
      "protocol": "openai",
      "endpoint": "https://gateway.example/v1",
      "apiKeyEnv": "GATEWAY_KEY",
      "model": "small-model",
      "contextWindowTokens": 32768,
      "maxOutputTokens": 4096,
      "maxTokens": 1024,
      "temperature": 0
    }
  }
}
```

```js
import { createOpenAIProvider, runToolLoop } from "erix-agent";
import { readFile } from "node:fs/promises";

// #929 dropped the JSON-file config provider from the package entry: the host reads the
// file itself and hands the loop the same `modelConfig.resolve(slot)` contract.
const modelConfig = {
  async resolve(name) {
    const { slots } = JSON.parse(await readFile(configPath, "utf8"));
    const entry = slots[name ?? "default"];
    return entry?.apiKey === undefined && entry?.apiKeyEnv !== undefined
      ? { ...entry, apiKey: process.env[entry.apiKeyEnv] }
      : entry;
  },
};

// Per-run slot choice travels with the run, not with the process.
// Omitting the slot resolves the "default" slot; an explicit unknown name throws at
// startup (since 0.28.0 — up to 0.27.0 it silently fell back to "default"; 0.27.0 was never
// published, the last published release is 0.26.0, so 0.28.0 is the first release a host can
// actually install with the throwing behaviour, issue #518).
const modelSlot = run.triage ? "triage" : undefined;
const slot = await modelConfig.resolve(modelSlot);

// Pre-flight assertion, taken before the run exists. Throwing inside a callback is
// only reported now (issue #173), so "do not run without metadata" is decided here.
if (slot.contextWindowTokens === undefined || slot.maxOutputTokens === undefined) {
  throw new Error("slot carries no window metadata: compaction is off for this run");
}

const events = [];
const controller = new AbortController();
const result = await runToolLoop({
  provider: createOpenAIProvider(slot),  // request params: model / max_tokens / temperature come from the slot
  modelConfig,                           // budget metadata: re-resolved through session.modelSlot
  session: { id: run.id, modelSlot },
  // The seed message's canonical home (the flat `initialUserMessage` was retired in 0.28.0 — see
  // "Flat-spelling version policy" below).
  config: {
    input: { initialUserMessage: run.prompt },
    // `persistence` retired its flat spelling in 0.28.0 (`config.run.persistence`; same version
    // policy as the seed message above). One `config` container — a second one would silently win.
    // `maxRounds` retired its flat spelling in 0.28.0 too (`config.run.maxRounds`).
    run: { persistence: "none", maxRounds: 8 },
  },
  executeTool,
  signal: controller.signal,
  onEvent: (event) => {
    events.push(event.type);
    // Still a supported escape hatch after assembly: the only way a callback ends a run
    // is the abort signal, never a throw (issue #173).
    if (event.type === "model_metadata_missing") controller.abort();
  },
});

result.termination.reason; // "end_turn" — the pre-flight check above is what proves the budget was derived
```

The engine does not switch models mid-run: the host builds the provider from the
slot it selected, and the loop only re-reads the slot for budget metadata. A run
that must change models ends and starts a new run with a different
`session.modelSlot`.

## Multi-turn resume contract (issue #97)

To continue an existing run with a new user message, the host **pre-writes a
user turn** into the transcript store and then calls `runToolLoop` with
`resume: true`. When — and only when — `resume: true` is combined with a
supplied `store` and `runId` (the condition in
`restoreResume` (`src/loop/resume-manager.js`)), the engine rebuilds its message state from
`store.load(runId)` and **ignores `initialMessages` and
`initialUserMessage`** — a host-provided user message reaches the model only
through a pre-written record, never through those options. Resuming without a
`store` or without a `runId` is an unsupported call: the initial-message
options are not overridden in that case.

A correct pre-written `RoundRecord` must satisfy:

- **Shape:** `{ round, messages: [{ role: "user", content: [{ type: "text",
  text }] }], dedupKey, roundKey, ts }` with `ts` an ISO-8601 string
  (`new Date().toISOString()`). A pre-write row **must not** carry `kind` / `seq`:
  those two fields mark engine per-message rows (`kind: "message"` + a safe-integer
  `seq`), and a row carrying them is judged an engine row by
  `restoreResume` (`src/loop/resume-manager.js`) and counted into the **crash
  site** (replayed results then land after it, so `tool_use` and `tool_result`
  are no longer adjacent ⇒ `invalid_messages`).
- **Round:** reuse the existing maximum round across `load` results
  (`Math.max(0, ...rounds)`, `0` for an empty store). The engine resumes from
  that maximum round and writes its own records at later rounds; pre-writes
  must not advance it. An empty `load` result is the seed path: pre-write the
  turn at round `0`; the built-in CLI instead passes
  `initialMessages`/`initialUserMessage` without `resume` when no records
  exist yet, which is equivalent for the engine.
- **dedupKey:** namespaced `"<key>:input:<suffix>"`, unique per turn. The settling row that
  `appendUserTurn` may append first (issue #765) uses
  `"<key>:settle:<round>:<tool_use ids, sorted and joined with +>"` — derived from the ledger alone,
  with no timestamp and no `messageId`, so a crash-replay or a host retry settles exactly once and
  both read paths write byte-identical rows. The settled stub block carries
  **`erix.toolCallKey` copied off the ledgered `tool_use`** (real-model e2e C2): the stub settles
  *the same* logical call, so it transports the already-persisted identity instead of allocating a
  new one; a `tool_use` with no key (older archives) yields a stub with **no `erix` namespace at
  all**, byte-identical to the pre-change shape.
  The engine writes its own rows under `"<runId>:engine:round:<n>"`,
  `"…:engine:round:0:seed"` (the seed row), `"…:msg:<round>:<seq>"` (**one row per
  message, several per round** — see the journal row shapes section), `"…:resume"`,
  `"…:control:<slot>"`, and the fact rows `"…:fold:<fp>"` / `"…:ttl:<fp>"` (see the
  next bullet), so host `:input:` keys never collide with engine rows.
- **Engine control rows (issue #326):** text the engine injects into the model's
  context **after** the current round record has already been written — the judge
  advisory nudge, the extension continuation note, the final-guard revise note, and
  the forced-final instruction together with its final assistant message — is
  journaled **at the moment it is produced**, as an engine-namespace row keyed
  `"<runId>:engine:round:<n>:control:<slot>"` (`slot` ∈ `judge-nudge` /
  `extend` / `guard-revise` / `forced-final`). The row is an ordinary
  `RoundRecord` whose `messages` are ordinary messages carrying `meta.source`
  (the #323 marker): **no new record kind, no new message field**. Hosts therefore
  observe more rows than there are rounds — a projection that renders per round
  must key on `round` and deduplicate by `dedupKey`, and a UI that shows only
  user/assistant body text keeps skipping `meta.source === "judge-control"` as it
  already does. Replaying one slot is idempotent: a crash-rerun adds no second row,
  and the row's `ts` drift does not turn the replay into a payload conflict (#326
  dedup rule). Before this fix such text was visible to the model but absent from
  `load()`, so after a restart the engine had no record of what it had told itself.
  - **The judge direction hint is deliberately *not* one of those rows.** The hint
    queued by `pendingDirectionHints` (`src/loop/run-snapshot-executor.js`), worded by
    `directionHintText` (`src/loop/reflection.js`), is flushed into a standalone `user`
    message **before** that round's own `appendRound` runs: the flush site sits inside
    the tool block, while the round record is written at the bottom of the same
    iteration in `src/loop/orchestrator.js`. Its body is therefore carried by the round
    record itself — and on the resume path by the `"…:resume"` row, whose round is the
    ledger-derived `runLoopState` (`src/loop/orchestrator.js`). Exactly
    one copy is in `load()`, and `restoreResume` (`src/loop/resume-manager.js`) rebuilds
    it exactly once. Adding a `:control:` row for this text would store the same body
    twice and make `restoreResume` feed it to the model twice — hosts must not expect a
    `direction-hint` slot in the list above, and a projection that recognizes engine
    text by `dedupKey` alone will find this one under the plain round key. The guards
    live in `test/loop-persist-engine-text.test.js`: the journal copy count must stay
    **1** (`0` = the flush site moved past the round-record write and the text is lost,
    `2` = a second copy landed and resume feeds it twice).
- **Idempotency:** the store deduplicates by `dedupKey` (falling back to
  `roundKey`, then to the store-generated `<runId>:round:<n>` key), and
  crash-rerun judgement is by `dedupKey`: a repeated append with the same
  `dedupKey` **and an unchanged payload** is a no-op, so a stable `dedupKey`
  (derived from a host message id) makes the pre-write safely repeatable. This
  guarantee is **sequential-rerun** semantics — crash-rerun or sequential retry
  by `dedupKey`. Concurrent appends against the same key are not covered: the
  host should serialize appends per key (or issue them inside its receiving
  transaction). The resolved value of `appendRound` is not part of the
  contract (the built-ins resolve to `undefined`); read the stored record back
  with `load`, or take the `record` field `appendUserTurn` returns.
- **Timing:** persist the user turn inside the transaction that accepts the
  user message (when the host decides the turn belongs to this run), not
  lazily after a worker picks the task up — a crash between acceptance and
  pre-write would otherwise lose the turn or duplicate it.

### The resumed run is told that it was resumed (issue #404)

A resumed run is **not** a continuous conversation: between the two segments the process died, so some
`tool_use` calls had no result at all, and the engine had to replay or annotate them before the next
request. Until issue #404 the model was never told any of that — it read the engine's replay results as
its own previous output, or re-issued a side-effecting call (`git commit`, `npm publish`, an HTTP `POST`,
an overwrite, a PR) whose first attempt may already have landed.

When — and only when — `resume: true` comes with a `store` and `runId` that actually produced a ledger,
`restoreResume` (`src/loop/resume-manager.js`) plans **one** engine control message and the loop injects it
**after** the restored context (and after the replayed tool results) but **before** the first request.
The body is four lines, and every fact in it already existed in the ledger:

| Line | Fact source |
| --- | --- |
| this is a restored run, the previous segment stopped at round N, plus the stop reason if the ledger has one | `runLoopState.rounds` and `deterministic.termination.reason` (`src/run-state.js`) |
| which `tool_use` calls had no result at the crash (`id` + tool name + argument summary) | `pendingTrailingToolUses` (`src/messages/rounds.js`), read **before** the replay |
| which files were written / which tools were called recently | `deterministic.filesWritten` and the governor timeline |
| verify before acting; do not re-issue side-effecting calls blindly | static text |

What a host can observe, and what it must not conclude:

- **It is a message in `messages`.** Shape: `{ role: "user", content: [{ type: "text", text }], meta:
  { source: "judge-control" } }` — the #323 marker, so judge input keeps skipping it while the main model
  reads it. It is **not** a new payload key, and nothing is added to the `finalGuard` payload.
- **It is journaled as an ordinary `:control:` row**, `dedupKey` `<runId>:engine:round:<n>:control:resume-notice:<fp>`,
  where `<fp>` is a fingerprint of the body. Same facts ⇒ same key ⇒ the crash-rerun writes no second row and
  the resumed run does not inject a second copy; different facts (e.g. the previous crash recorded
  `termination: failed`) ⇒ a different key ⇒ one more row, and the older notice stays in the context.
  A host that counts rows per round therefore sees **one more row than rounds** on a resumed run, exactly
  like the judge nudge / extension / forced-final rows.
- **`messages` grows by one.** A resumed run's first request carries one more message (and one more
  `:control:` row) than the crashed ledger did; `round` accounting, `result.messages`, and input-token
  counts all include it. A first (non-resumed) run is byte-for-byte unchanged.
- **It is not a verification mechanism.** It is advice to the model, not a gate: `verification` still comes
  from `finalGuard` / deliverables, and a resumed run with an `accept`ing guard is `verified` whether or
  not the model acted on the notice. The engine cannot make the model verify anything — so a host whose
  tools have side effects should still make those calls idempotent on its own side (a key, a lock, a
  dedupe table). See the upgrade guide's “what did not change” section.
- **It is normally not folded away.** The notice is the newest round, and budget-relative folding always
  retains at least one round (the newest round is never split — see `computeKeepWindow`, issue 261201-06),
  so it stays in the retained window rather than being folded into the summary.
  **Folding depth is set by a single budget-relative knob — `keepRatio` (issue 261201-06).** `k`
  (`config.folding.context.keepRatio`, **default 0.5**, host-tunable) is the fraction of the **available
  budget `B`** that the **retained original rounds** may occupy after a fold; `B` is the context window
  **minus a safety margin of `max(2000, 10% of the window)`**. `selectFoldedRounds` (`src/compact/helpers.js`)
  folds the **oldest** rounds first and stops on two conditions: the main one is that the retained original
  rounds are at or below `k × B`; a floor condition then refuses to stop while the **total** (retained rounds
  plus the fold-summary overhead) would still exceed `budgetTokens` — so a fold never silently drops below the
  budget, and an oversized newest round is left to the round-internal slicing / enforce-size safety layer
  rather than being dropped. An **invalid `keepRatio`** (≤ 0, > 1, `NaN`, non-finite, or a non-number) is
  rejected **at startup** with a `KitError` whose `code` is `invalid_keep_ratio` and `retryable: false` — it is
  never clamped and never silently falls back to the default (whoever supplies the parameter owns it). The
  former `FOLD_TARGET_RATIO` (0.65) stop-line constant and the `MIN_KEEP_ROUNDS` (5) hard floor are both
  retired: there is now one formula (`keepBudget = k × B`), shared by the LLM strategy and the two mechanical
  strategies alike.
  **`keepRounds` is now opt-in (issue 261201-06).** When the host does **not** set `folding.context.keepRounds`,
  the engine **does not inject a default** (the old hardcoded `?? 6` forced every strategy down the
  `"explicit"` path and the ratio path was unreachable); the strategy then uses `keepRatio`. When the host
  **does** set it, `keepRounds` is a **retention floor** — the most recent `keepRounds` rounds are never folded —
  and it **wins over `keepRatio`** (a host that counts rounds gets rounds). The engine still tightens an
  explicitly-configured `keepRounds` to at most 2 when context exceeds twice the budget.
  **The declared overhead is a *synchronous* upper bound, and it is deliberately conservative (issue #895).**
  The selector must know the summary cost **before** the summary exists, so it only uses what is computable
  synchronously: TTL-collected stubs and a literal `recoveryHint`. The production path then runs the two
  async resolvers — `resolveFoldStubs` (`src/compact/helpers.js`), which calls the host's `stubFor`, and
  `resolveFoldRecoveryHint` (`src/compact/helpers.js`), which resolves the function form — so when a host
  supplies either one, the real summary is larger than the declared bound and the
  selector stops slightly **above** `k × B`. That direction is safe (nothing is dropped; the next round folds
  again) and is the accepted boundary, not an oversight.
  **Legacy fallback (unchanged):** when there is no positive finite budget (`budgetTokens` absent, zero,
  negative or non-finite), folding falls back to the retention count, where `keepRounds: 0` still folds to zero.

### Same-key payload conflicts (issue #326)

An `appendRound` whose key is already persisted is a no-op **only when the
payload is that same record**. The same key carrying a different payload is an
error: neither a silent overwrite nor a silent drop. Before issue #326 the
built-in stores accepted that case silently — the second payload was discarded
with no signal to the engine or the host — which is why a lost continuation
row or a re-pre-written turn with changed text could never be observed.
Both built-ins now reject it identically (`src/store/transcript-dedup.js` owns
that decision, so the two stores cannot drift):

- The thrown error carries a stable `code`, `dedup_payload_conflict`, so a host
  can branch on it without an `instanceof` check. Its message names the `runId`,
  the key, and both payload fingerprints (`sha256:<24 hex>`), plus the names of
  the top-level fields that differ. The same values are exposed as properties
  (`key`, `existingFingerprint`, `incomingFingerprint`, `differingFields`).
- The rejection is inert: the stored record keeps its bytes and no new row is
  appended. A later replay with the original payload is still idempotent.
- Hosts that relied on the old behavior — same key, different payload, second
  write silently ignored — now see this error. `runToolLoop` treats a throwing
  store as a persistence failure (retry, then `persistence_failed`), so the
  silent loss becomes a loud run failure instead of a transcript that quietly
  lost a row.

"Same payload" is a documented digest, not byte equality: `sha256` over the
canonical JSON of the record, with object keys sorted at every level (field
order is not semantics), array order preserved (message order **is** semantics),
and `undefined`/function/symbol members dropped exactly like `JSON.stringify`
does — that last part is what makes the in-process object and the line a
JSONL store reads back fingerprint identically. Four **top-level** fields are
removed first because they are the envelope, not the payload: `dedupKey` and
`roundKey` (they are the key that just matched) plus `round` and `ts`
(`appendUserTurn` derives `round` from the store's current maximum round and
stamps `ts` with `new Date()`, so a crash-rerun of one stable `dedupKey`
legitimately drifts on both). Treating that drift as a conflict would turn the
"safely repeatable pre-write" promised above into an error, and the two failure
directions are not symmetric: a false conflict is worse than a missed one. So
the exclusion list is exactly those four names, nested `ts` values are payload,
and everything else — `messages`, `response`, `foldedPayload`, `usage`,
`runState`, and every host-owned unknown field — must match.

### The row `round` must be a safe integer (issue #811)

Every entry point that can hand a row to the ledger validates its `round` **before** writing:
`appendRound(runId, record)` and `appendRecoveryRow(runId, record)` on both built-in stores, and the
settling path inside `appendUserTurn` (whose `dedupKey` and `seq` are derived from that round). A
value that is not a safe integer — a driver returning a string for an `int8` column, `2.5`, `null`,
or the key simply absent — throws a `TypeError`:

- The exception type is part of the contract, not a style choice: hosts map `TypeError` to a 4xx and
  every other exception to a 5xx, and an unusable round is a caller error.
- The message names the entry (`appendRound` / `appendRecoveryRow` / `appendUserTurn`), the row it
  rejected (its `dedupKey`/`roundKey`), and the value **and type** it received
  (`received "2" (string)`, `received null`, `received undefined (the row carries no round key at all)`).
- The rejection is inert: no directory, no file, no row, and no run-state write is left behind.
- Read-side tolerance is unchanged (issue #729): a ledger that already contains such a row still
  reads back in full. Only the **round** stops participating — the fold no longer attaches those
  messages to a fabricated round `0`, so everything derived from round numbers (crash boundary,
  resume anchor, the round table) stays honest instead of silently wrong.

### Load order

`load(runId)` must return records in persistence append order for the entire
result; in particular, records with the same `round` must retain their append
order (the earlier append comes first). SQL-backed stores should order by a
persisted append sequence, or by a persisted insertion timestamp plus a unique
secondary key. For example, `ORDER BY round_no, append_seq` is suitable when
rounds are monotonic in append order and `append_seq` is a persisted,
monotonically increasing column or part of a primary key. The ordering must
preserve append order across the whole result. Do not rely on query execution
plans, incidental primary-key scan order, or accidental `filesort` behavior.

`src/loop/resume-manager.js` rebuilds state in the order returned by `load()`
and does not sort records again. This order controls not only `messages`, but
also governor history (the `ctx.governorState` rebuild in
`src/loop/resume-manager.js`), round-0 seed messages used for
`taskBriefSource` (the `seedRecords` / `seedMessages` filter feeding
`ctx.taskBriefSource` in `src/loop/resume-manager.js`), and the order-sensitive placement of a recovered
tool result next to its assistant row plus the `dedupKey`/shape-based
engine-vs-host row classification (`insertRecoveredToolResult` /
`hasHostPreWriteShape` in `src/loop/resume-manager.js`). A typical tie is the previous engine
round at `round=max` followed by a pre-written user row at the same round,
because `appendUserTurn` deliberately reuses the maximum round. Reversing
those rows places the new user message before the previous engine turn and
changes the message sequence semantics.

The engine does not re-sort or repair same-round records, including by
heuristics such as `dedupKey` namespaces; maintaining this order is the host
store's responsibility. `appendUserTurn` continues to reuse the maximum
round, as already specified by this contract.

Hosts should not hand-roll this. The engine exports
`appendUserTurn(store, { key, text, messageId?, ts? })` which performs the
`load`, the round derivation, `dedupKey` generation, the idempotency check,
and the `appendRound` in one call. With `messageId` the `dedupKey` is stable
(`<key>:input:<messageId>`) and reruns are naturally idempotent; without it
the suffix degrades to timestamp + random UUID (unique per call). It resolves
to `{ key, dedupKey, round, written, record? }` — `written: false` plus the
existing `record` when the idempotency check hit. The built-in CLI and REPL
are the reference consumers.

Since issue #765 the result carries one more **optional** field, present only when the ledger
held a `tool_use` whose id has no `tool_result` anywhere in it:
`unsettledToolUses` = `{ status: "settled" | "refused", round, toolUseIds, dedupKey, written?, reason? }`.
Before appending the caller's row the helper appends **one settling row** that answers those ids
with the engine's own tombstone (`is_error: true`, built by `buildUnpersistedToolResultStub` in
`src/loop/pending-tool-result.js`). Timing is the whole point: folding keeps file order for rows
without a round carrier, so an answer appended afterwards lands *after* the caller's plain-text
row, and the wire order `assistant[tool_use] → user(text) → user[tool_result]` is rejected locally
before a single request goes out. `status: "refused"` means that row was **not** written and
`reason` names the cause (`ledger_probe_absent`, `round_carrier_has_body`, `tool_use_id_unusable` —
three values; issue #811 removed the fourth); the caller's own row is appended either way.
**The one exception (issue #811)**: when the ledger row holding that dangling `tool_use` carries a
`round` that is not a safe integer, the helper does **not** return `refused` — it throws a
`TypeError` naming the entry, the row, and the value and type it received. That case is a
caller/store error (the settle row's `dedupKey` and `seq` are both derived from that round), not a
recoverable degradation, so the caller's `:input:` row is not appended either. Nothing is silent, and
nothing changes when nothing dangles: the returned key set is then exactly
`{ key, dedupKey, round, written, record? }`.

`appendUserTurn` additionally accepts a **paired optional fast path** for
database-backed hosts (issue #157): when `store` implements both
`loadByDedupKey(key, dedupKey)` and `loadMaxRound(key)`, the helper derives
the `dedupKey` first, then point-queries `loadByDedupKey` — a hit returns
immediately (neither `loadMaxRound` nor `load` is called); on a miss it
derives `round` from `loadMaxRound` and appends. The fast path never calls
`store.load`. Settling a dangling `tool_use` on this path (issue #765) reads the ledger through the
third probe `loadRawRows(key)` (issue #714) and still never through `load`, so the promise above
holds; a store without that probe gets `unsettledToolUses.status = "refused"` with
`reason: "ledger_probe_absent"` on every call until it implements the probe — it does **not** fall
back to a full `load`. Implementing only one of the two probes behaves exactly like
implementing neither: the full-`load` path above runs unchanged. A
`loadByDedupKey` point query must match records by
`(record.dedupKey ?? record.roundKey) === dedupKey` — the same predicate the
full path applies to `load` results — and return the complete stored record
(hit) or `null`/`undefined` (miss). `loadMaxRound(key)` must be equivalent to
`Math.max(0, …safe-integer round…)` over the `load` results, returning
`null`/`undefined` (or a negative number) for an empty store. Contract
violations throw `TypeError`: a `loadByDedupKey` result that is neither an
object nor `null`/`undefined`; a `loadMaxRound` result that is neither a
number nor `null`/`undefined`; or a `loadMaxRound` number that is not a safe
integer. When a hit record's own `round` is not a safe integer, the helper
falls back to deriving it from `loadMaxRound`. The built-in file store
implements neither probe (point queries are meaningless for JSONL).

### Retracting a pre-written user turn (issue #1006)

When the host cancels a run **before the run ever started**, the pre-written user
turn (`<key>:input:<messageId>`) will never get an assistant reply, so the next
resume feeds it to the model as a to-do and it gets redone. Retracting it marks that
ledger row `cancelled` so the assembly side skips it while the ledger keeps the row
(a ledger is still a ledger). These are the rules that make that safe:

1. **`cancelled` lives only on a ledger row.** A missing key means *not cancelled*;
   never write `cancelled: false`. Only `cancelled === true` is meaningful, and the
   engine's read side tests exactly that.
2. **`cancelled` is a read-side projection field — it must never enter the row
   payload.** The dedup identity hashes the payload minus `PAYLOAD_VOLATILE_FIELDS`,
   and `cancelled` is deliberately **not** in that volatile list. If it landed in a
   payload, replaying the same `dedupKey` after toggling it would raise
   `TranscriptDedupConflictError` (`dedup_payload_conflict`) — so a host that owns a
   mutable row surface must project `cancelled` *out of the stored payload*.
3. **Two equivalent, legitimate writings.** (a) A host with its own writable row
   surface projects `cancelled: true` onto the row at read time. (b) The built-in
   store has no in-place update, so it uses `cancelUserTurn(store, { key, messageId,
   ts })`, which appends **one marker row into the same ledger** (`kind: "cancel"`,
   `targetKey = <key>:input:<messageId>`) and the read side (`foldMessageRows`) folds
   that marker back onto the target row as `cancelled: true`. The marker row itself is
   consumed by the fold and never surfaces in `load()` output.
4. **Cancelling does not release the `dedupKey`.** The pre-written row stays in the
   ledger with its `dedupKey`, so to ask the same thing again the host must issue a
   **new `messageId`**. Re-sending the same `messageId` makes `appendUserTurn` hit its
   idempotent branch (`written: false`), and the assembly side then skips the
   cancelled row — the message would **silently disappear**.
5. **`load()` and `loadRawRows()` must project the same cancellation marks.** A host
   that owns a mutable row store must set `cancelled` on both read surfaces; filtering
   only one is forbidden. The built-in store needs nothing here: `load()` folds the
   marker, `loadRawRows()` shows the raw `kind: "cancel"` marker row as-is, and both
   are correct because the engine's consumers fold the raw rows before use.
   **Consumers of `loadRawRows()` project the marks themselves with `projectCancelledRows`,
   which the package root exports** (issue #1073) — it drops the **effective** `kind: "cancel"`
   marker rows (those whose `targetKey` is a non-empty string; a marker with no usable
   `targetKey` is left alone, and when no effective marker exists the input array comes back
   *by the same reference*) and puts `cancelled: true` on the rows they name. A host that only
   held `CANCEL_ROW_KIND` could recognise the marker but not project it away, which is what
   this export closes; re-implementing the marker semantics host-side is a second definition
   of the rule and is discouraged.
   **This projection is *not* a replacement for `load()`.** `load()` is `foldMessageRows` over
   the records (`src/store/file.js` / `src/store/memory.js`): besides projecting cancellation
   marks it also folds message rows into logical messages. A host that calls
   `projectCancelledRows(loadRawRows())` therefore gets the cancellation projection **without**
   that folding — the two surfaces are equal only when the ledger holds no foldable message
   rows. If a host needs a `load()`-equivalent view, it must run the message folding as well;
   the package exports no combined helper for that.
6. **Only set it when the run never started.** A run that started and *then* was
   cancelled is the mid-run abandonment contract, not this retract semantics; do not
   mark those rows `cancelled`.
7. **Already-folded round summaries are not rewritten.** Retraction only affects the
   model-side assembly and the recall view; it never edits the ledger or an
   already-written fold summary (fold input is taken from the assembly result, so an
   un-folded round's retracted row simply never enters a summary — see the design
   doc `docs/design/2026-11-27-context-and-fold-shape.md`).

When a host looks a retracted turn up through `recall_read`'s `evidenceRef` mode, the
result is `status: "invalid"` with **`reasonCode: "retracted"`** (plus a human-readable
`reason`) — an explicit reason rather than the generic "no such ref in the ledger", so
the host can tell "this turn was cancelled" apart from "this ref never existed" and
from "this round was never folded".

## Persistence failure reporting

Persistence failures are reported through two reliable channels; neither
depends on the model reading a hint:

- `result.unpersisted` — the error bill (schema frozen as an array). Each
  entry carries `ts`, `kind`, `port`, `operation`, optional `phase`, `fatal`,
  `repeat`, optional `lastTs` (set when the entry absorbed a duplicate),
  and `error: { name, message }` plus the additive `error.phase` (issue #439;
  present only when the error object carried one — see the `persistence_error`
  entry shape below). Message capped at 500 characters, stack dropped.
  `delivery_failure` entries additionally carry `failedEvent`
  (the identity of the event that could not be delivered). Identical failures —
  same port/operation/phase/fatal/message, same `error.phase` when the error
  carries one, and for `delivery_failure` also the same failed-event identity —
  are deduplicated into one entry with an increasing `repeat` count instead of
  flooding the bill.
- `diagnostics.error(event)` — the same identity as an event, delivered when
  the host configured a sink. A sink that throws is itself recorded as a
  `delivery_failure` entry.
- the thrown error — a run that dies on a store write throws `persistence_failed`
  at the run tail (`makePersistenceFailure`, `src/loop/orchestrator.js`). It
  carries `operation`, `phase`, `sideEffect`, `persistence`, `persistenceError`,
  `cause`, `errorCode`, and `unpersisted`, so a host can branch on the failure
  without parsing `message`.
  - `cause` — the underlying error object (never a string); with no store detail
    it falls back to the persistence failure itself.
  - `errorCode` — a string read by the same rule as `termination.errorCode`
    (`terminationErrorCodeForError`, `src/loop/termination.js`: the root cause's
    own `code`, else `"unknown"`).
  - `unpersisted` — the raw frozen array (the `result.unpersisted` schema,
    unchanged since issue #109), so `err.unpersisted.length` works. The
    `{ count, items }` projection produced by `normalizeUnpersisted`
    (`src/run-state.js`) belongs to `<runId>.state.json`
    (`deterministic.errors.unpersisted`) and is **not** written into the error.

**Deprecated since run-snapshot retirement (#838, 0.33.0):** `checkpoint_failed`
is never emitted by the engine. The `persistence_error.phase` values
`checkpoint_before_tool` and `checkpoint_after_tool` are likewise never emitted.
Hosts must handle current persistence failures through `persistence_failed` and
the ledger phases; see [`host-upgrade-guide-0.33.0.md`](host-upgrade-guide-0.33.0.md#retired-run-snapshot-checkpoint-errors).

The deterministic run state carries the same bill (`deterministic.errors.unpersisted`)
so a mid-run crash does not lose it; the model-visible render shows only the
count, never host error text.

The failure tiers are per operation, not per port: transcript append and
run-state write failures terminate the run (side effects are tracked, per
ADR-013) — but only when the store actually advertises the method; a store that
lacks an optional capability degrades instead of failing (see "TranscriptStore
capability tiers" above). Run snapshots are retired. `notes` writes continue,
report, and return a tool result that does not look like a saved note. A host
port reports its own writes through the injected `reportPersistenceFailure`
bridge, which produces the same event and bill shapes as the transcript path.

`result.completionErrors[]` collects teardown failures (multiple failures do
not overwrite each other). When the main result is an exception, the original
error stays primary and the completion errors are attached to it as
`error.completionErrors`.

## Termination payload (issue #176 / #180)

Every terminal outcome hands the host the same facts, whether `runToolLoop`
returned or threw. All fields below are additive: no existing field changes
shape, value, or meaning, and a host that ignores them behaves exactly as before.

| Field | Present on | Contract |
|---|---|---|
| `termination.errorCode` | `result.termination` / `error.termination` when `reason === "failed"` | Root-cause class of the failure. The engine passes through the classification the error already carries (`KitError.code`, e.g. `timeout`, `rate_limited`, `auth`, `server`) and falls back to `"unknown"` when the error carries none — it never invents or re-derives a code. The retired `checkpoint_failed` code is never emitted (see the deprecation note above). No other reason gains the field. A host decision table can therefore branch on `errorCode` instead of parsing `termination.detail`. Provider HTTP failures contribute the `classifyHttpError` value set, so since issue #179 a rejected request surfaces here as `invalid_request`, `not_found`, or `conflict` where it used to surface as `unknown` (see "HTTP error classification (issue #179)"). |
| `error.usage`, `error.rounds`, `error.finalText` | every error thrown after the run lifecycle has begun — i.e. the terminal `fail()` path. Issue #173 deleted the second producer (the startup-diagnostic annotation), so `fail()` is the only one | The accumulated usage at the throw point — literally the same object `result.usage` would have carried, including `cacheRead`/`cacheWrite` — plus the round counter and the partial final text (`""` when nothing was produced). When nothing had accumulated these are **zero values, not absent fields**: `{ input_tokens: 0, output_tokens: 0 }`, `0`, `""`. Pre-execution validation errors (unknown/malformed option `TypeError`s, assembly failures, `modelConfig.resolve` rejections) are thrown before a run exists and carry none of these fields; neither does a host observer throw, which no longer throws at all (see "Observer callback errors (issue #173)"). |
| `termination.usage`, `termination.rounds`, `termination.partial` | `error.termination` when `reason === "aborted"` | The same values as on the error object (`termination.usage === error.usage`), with `partial: true` marking the text as a partial draft rather than a final answer. |

The abort payload exists because a run the user stopped really did spend tokens.
The engine's previous behavior — throwing with the accumulated usage and round
counter left inside the closure — forced hosts to hardcode
`usage: { input_tokens: 0, output_tokens: 0 }, rounds: 0` in their `catch`
branch, so the longest (most expensive) runs were booked as zero, and summing
the per-round `usage` events does not recover the truth: those events are only
emitted after a provider response completes, and the closing `final_guard` /
forced-final provider calls never emit one. Hosts must read the payload off the
caught error; giving up on bookkeeping for a stopped run is not allowed.

`aborted` still means "the loop throws" — this change does not turn aborts into
normal returns, and the normal return path gains no `errorCode`, `partial`, or
nested `usage` field. Whether to re-run, alert, or merely bill is the host's
decision (see the termination-reason list under "Final-answer verification"
and the run state section).

### The CLI's idle kill keeps the payload (issue #440)

The CLI is itself a host, and its own watchdog (`--idle-timeout`) is one of the
two things that can end a run `aborted` — the other is the host's own
`signal.abort()`. Until issue #440 the watchdog threw a freshly built
`IdleTimeoutError` and **dropped everything above**, so a host or bench driving
the CLI could only learn "it timed out": not how many tokens the dead run had
burned, not which round it died in, not whether a partial draft existed — which
is exactly what makes a timeout unreviewable from the outside.

What the thrown error carries now:

| Fact | Value on the CLI's idle error | Notes |
|---|---|---|
| `error.code` | `"idle_timeout"` | **the discriminator, unchanged** — the CLI's top-level `catch`, the repl line handler, and external bench accounting all branch on it. `IDLE_TIMEOUT_CODE` (`bin/idle.js`) is its single declaration |
| `error.name` / `error.message` | `"IdleTimeoutError"` / `任务 <N> 秒无进展，已中止` | unchanged (human-facing text) |
| `error.termination` | the engine's own `aborted` termination | `reason: "aborted"`, `partial: true`, and its `usage` / `rounds` equal to the two fields below |
| `error.usage`, `error.rounds`, `error.finalText` | the engine's accumulated values | **the same objects**, not copies — `termination.usage === error.usage` holds, so treat both as **read-only**: mutating one mutates the other (that is already the engine's stance) |
| `error.cause` | the engine's original error | the `AbortError` that reached the terminal `fail()` |
| `error.partial` | **absent** | there is no top-level `partial` in this contract; the flag is `termination.partial` |

Two boundaries, stated as measured rather than assumed:

- **No fabrication.** The payload rides on the engine's error because `fail()`
  annotates it (`annotateTermination` (`src/loop/termination.js`)). If the
  watchdog fires while something *other* than that terminal path is in flight,
  the keys are **absent** — not `undefined`-valued properties, and never zero
  values. Hosts must therefore treat them as optional, exactly as the table
  above already says for pre-execution errors.
- **Where it is observable.** `erix chat` throws this error to its caller, so a
  host / bench reads the payload off it. The interactive `erix repl` turns it
  into one line of text and does not rethrow, so the payload is *not*
  observable there — the discriminator (`code` / `message`) is. Two facts, and
  they are **not** the same claim: ① **the construction entry point is single** —
  the error class and the payload-carrying logic live in one place
  (`idleTimeoutFailure` (`bin/idle.js`)), so there is no second implementation to
  drift out of sync; ② **how far the payload is observable differs by entry
  point** — on the `chat` side it is read off the error object thrown out of the
  `process` layer, while on the `repl` side only the discriminator surface is
  promised: there the error becomes one line of text and is never rethrown, so
  payload retention rests on the shared construction entry point, the
  argument-shape guard, and the observation-seam assertion in
  `test/repl-idle-payload.test.js` — **not** on anything the repl hands to a host.

Reachability, measured on this tree (see "Silence is a retryable deadline"): a
silent **`--stream`** run is ended by the provider's phase deadline first and
finishes `failed` / `errorCode: "timeout"` once the retries are exhausted, so
the idle kill is *not* the normal outcome there; a silent **non-streaming** run
still ends `idle_timeout` (the legacy `requestTimeoutMs` is deliberately not
derived) once the CLI's retry budget is exhausted, and so does any run whose
provider has no phase deadlines at all (e.g. a host-injected provider) or whose
idle window is not larger than the retry backoff.

### The CLI retries a silent kill from the transcript (issue #433 fix 1)

The idle watchdog used to be terminal: `bin/cli.js`'s top-level `catch` saw
`code === "idle_timeout"` and set `process.exitCode = 1`, throwing away a run
that had already paid for several rounds. The field data behind that decision
(55 watchdog-killed runs) is that the silence **usually heals itself**: 46 of
55 produced not a single byte, yet more than 300s of silence shows up 7 times
per 1,000 rounds in the uncensored window (median 400s, max 1168s), 18 of the
35 runs that went through such a silence still scored, and a *fresh* request
starts streaming in 3.4–15s. So the CLI now **backs off and resumes the same
run from its persisted transcript** instead of waiting forever or re-running
the task:

- `--idle-retry-budget <seconds>` (`chat` only, default **900**, `0` = off),
  measured as **wall-clock elapsed since the first kill** — backoffs *and* the
  retry attempts count, so it is not merely the sum of backoffs.
  **This changes the default wall clock of a silent run**: a host that relied on
  "silence ⇒ quick exit" must pass `--idle-retry-budget 0`. **Measured worst
  case** (permanently silent upstream, `--idle-timeout 1`, default budget):
  **130.3s** from start to exit, nine attempts, backoffs
  `1, 2, 4, 8, 16, 30, 30, 30`s — at that window size the attempt cap binds
  first. At the default `--idle-timeout 300` the budget binds instead:
  **~1200s** from start — **computed, not measured** (one 300s window + the
  900s budget + the last window: kills land at 300s / 601s / 903s / 1207s, and
  the fourth is where 907s of budget has elapsed). The model is verified by a
  scaled-down measurement rather than by a 20-minute run: `idle=2` / `budget=6`
  with a permanently silent upstream gives **9084ms**, three attempts, backoffs
  `[1000, 2000]`ms and `exhausted: "budget"` — the "first window + budget +
  one more window" model predicts 9.0s, whereas a "budget + start" model would
  predict 7s / two attempts and is ruled out by that measurement. The first
  retry starts **~2s** in (1s window + 1s first backoff).
- Exponential backoff: `IDLE_RETRY_BASE_DELAY_MS` (`bin/idle.js`) = 1000,
  doubled per retry, capped at `IDLE_RETRY_MAX_DELAY_MS` = 30000; each backoff
  is also clamped to the remaining budget.
- A second, independent gate: `IDLE_RETRY_MAX_ATTEMPTS` = 8 retries. The budget
  alone would let `--idle-timeout 1` spread 900s into hundreds of provider
  calls; with the 30s cap the eight backoffs sum to ~121s, so the two gates meet
  rather than one silently standing in for the other.
- The retry is a **resume, not a re-run**: the engine's `resume` path
  (`restoreResume` (`src/loop/resume-manager.js`)) rebuilds the context from
  the transcript and the run snapshot, so the paid rounds and tokens are kept —
  `rounds` keeps counting from the ledger and the resumed request carries the
  tool results that were already persisted.
- A retry is attempted only when the transcript is non-empty. A run whose store
  holds no record (e.g. persistence failed) ends `idle_timeout` directly,
  instead of being replaced by a resume error.

What a host can observe, and where:

| Fact | Channel |
|---|---|
| retry count, each backoff, budget, accumulated usage, which gate stopped it | `result.idleRetry` (success) / `error.idleRetry` (terminal) |
| one record per step (`phase: "backoff"` / `"recovered"` / `"exhausted"`, carrying `retries` / `backoffMs` / `usage` / `idleSeconds`) | `judge.log`, `type: "idle_retry"` |
| one human-readable line per retry plus a summary | stderr (the `idleLog` sink; injectable in-process) |

Boundaries, stated as measured:

- **Not every silence is rescued.** A `--stream` run hits the provider's
  retryable phase deadline first (previous section) and lands on the engine's
  retry loop; `--idle-timeout 0` disables the watchdog entirely (no retry); and
  `erix repl` has no retry (its default window is 0 and it is an interactive
  session).
- **The terminal is unchanged.** When the budget or the attempt cap runs out,
  the run ends exactly as before: `code === "idle_timeout"`,
  `name === "IdleTimeoutError"`, and the issue #440 payload
  (`termination` / `usage` / `rounds` / `finalText`, no top-level `partial`).
  `error.idleRetry.exhausted` says which gate stopped it (`"budget"` /
  `"max_attempts"` / `"no_transcript"`).
- **The engine's own retry counter is untouched.** Each retry attempt is a
  separate `runToolLoop` call, so provider-level `attempt` / `recovering`
  events restart per attempt and `judge.log` holds one `run_outcome` record per
  attempt (the last one is the terminal). The CLI's accounting is the
  `idleRetry` snapshot above, not a reconstruction of the engine's counters.
- **`usage` on the terminal error is the last attempt's usage** (the engine's
  contract shape); the cross-attempt total is `idleRetry.usage`.

### Tool execution is not silence, and `exec` cannot outlive the idle window (issue #433 fix 3 / fix 4)

Two CLI-side behaviours, no `src/` change:

- **Fix 3 — feeding.** While a tool runs, the watchdog is fed every
  `toolHeartbeatIntervalMs` (= `idle/4`, clamped to 250ms–30s), so a command
  that outlives the idle window no longer kills the run. The feeding is
  **bounded**: it stops after `toolHeartbeatCapMs` (= the `exec` ceiling, i.e.
  `max(30s, idle − 60s)`) and the silence window then starts over, so a tool
  that never returns is still collected — without that bound, feeding would turn
  fix 1 into "death is never declared". Evidence is observable: every fed execution logs
  `[idle-heartbeat] <tool>: fed the idle timer N times` (`N > 0` only) and
  reaching the cap logs a second line. The fed line also carries the effective
  cap (`上限 <n>ms`) — that is what pins the wiring, so a test can assert the
  assembled default without waiting 31s.
- **Fix 4 — the ceiling.** The effective `exec` timeout is
  `min(configured, max(30s, idle − 60s))` — **including** an explicit
  `ERIX_EXEC_TIMEOUT_MS`, which used to be used verbatim. When the clamp
  actually lowers the value the CLI logs one loud line; it does **not** refuse
  to start, because `exec == idle` is a real benchmark configuration and the
  criterion is "the run must not end `idle_timeout`". For `idle ≤ 30s` the 30s
  floor wins (`execCeilingMsForIdle` = `max(30s, idle − 60s)`, so the effective
  value is 30000ms ≥ idle) and `exec < idle` cannot hold at all; for
  `idle > 30s` — including 31 / 50 / 90s — the ceiling is strictly below the
  window and the invariant does hold. The `idle ≤ 30s` case is logged too (the
  log's own trigger is `effectiveMs >= idleMs`, the same boundary), and what is
  actually guaranteed there is the feeding above (worst case `30s + idle`,
  measured in the CLI README).

### Value-added calls before the terminal decision (issue #282)

The round judge and the final guard are *value-added* calls sitting between the last
model round and the terminal decision. Each costs a real provider round trip, and
neither of them may overwrite a user abort. The rule is one line, and since issue #282
it is enforced at the terminal decision itself instead of being patched in at each call
site: **`aborted` outranks `judge_done` and `final_guard_*`**.

| Scenario | Engine behaviour | What the host sees |
|---|---|---|
| `signal.abort()` was already set when the end-turn judge would start | the judge call is **skipped entirely** — the entry guard is `roundJudgeEnabled && isEndTurn && !signal?.aborted` in `src/loop/orchestrator.js` | one fewer model request than before issue #282, and stop latency drops from one LLM round trip to immediate |
| abort while the judge request is in flight | the judge call is interrupted and the abort error reaches `fail()` | `reason: "aborted"` carrying the issue #180 payload |
| abort after the judge returned, before the terminal reason is derived | the terminal `stop` branch checks the signal first (`throwIfAborted(signal)` at its head) and throws instead of returning the judge's verdict | `reason: "aborted"` plus `{usage, rounds, partial:true}` — **never** `judge_done` |
| abort while `finalGuard` runs | the same checkpoint immediately before `finish(reason)` re-checks the signal | `reason: "aborted"`, never `final_guard_unverified` |

Text the model already produced is not lost by the abort: it stays on `error.finalText`
(issue #180). When the judge did run, its verdict is still recorded on the judge-record
channel (see "Judge record correlation and run outcome (issue #165)"), so a host can tell
"the judge considered the work done" apart from "the user let the run finish".

### Where the facts live after an abort (issue #283)

An aborted run leaves **no transcript record that the engine wrote for the round that was
in flight**: the engine commits a round only when `appendRound` succeeds, and a round
interrupted before that commit is not retroactively written. One exception, stated so it is
not mistaken for a guarantee: `persist()` checks the signal **before** it calls the store
(`src/loop/orchestrator.js`, the retry loop opens with `throwIfAborted(signal)`), so an
`appendRound` that was already in flight when the abort landed can still commit. Treat the
in-flight round as having no record, and never as a count you can reconcile against.
This is a deliberate decision (issue #283,
option β), not an oversight — an interrupted round has no stable round key, its tool_use
blocks may have no `tool_result` pair (which would make the transcript unreplayable for
the resume contract), and writing a half round would silently change what `rounds` counts.

Therefore `termination.partial: true` means **the payload**, not the transcript: it
asserts that the caught error carries the partial facts (`error.finalText`,
`error.usage`, `error.rounds`, mirrored into `termination`), and it asserts nothing about
the store. A host that renders "what already happened" must read the channel that actually
holds each fact:

| Fact the host wants to show after an abort | Channel that holds it | Guaranteed? |
|---|---|---|
| Rounds the run had already finished | `RoundRecord` entries in the transcript store (written by `appendRound`) | yes — abort never rewrites or deletes committed rounds |
| Text already streamed in the interrupted round — **reasoning / thinking deltas never enter this channel** | **nowhere any more.** The interval-throttled partial-text channel (issue #827) was deleted by issue #1250 | **no.** There is no per-interval copy of the in-flight assistant text; the only partial copy that survives an abort is `error.finalText` below (see the in-flight `appendRound` caveat above for the one exception) |
| The partial final text itself | `error.finalText` (the text); `termination.partial` is a boolean flag, not text — issue #180 | yes — `""` when nothing had been produced; **`error.finalText` is the only guaranteed partial-text channel** |
| What the stopped run actually cost | `error.usage` / `termination.usage`, `error.rounds` / `termination.rounds` | yes — same objects the normal return would have carried |
| The last judge verdict before the stop | judge-record channel (`onJudge` callback / `judge.log`), issue #165 | present when the judge actually ran; absent when the abort skipped it (see the table above) |
| The interrupted round as a transcript record | **nowhere the host can rely on** | no — the engine deliberately does not write an `interrupted` round (β); only an `appendRound` that happened to be in flight can land, and it is not a channel you can plan around |

Two consequences for hosts, both pinned by this section: a host that wants the partial
text on screen must read `error.finalText` — that is the guaranteed channel, and since issue #1250
it is the **only** one; and a host must not treat "`partial: true` but zero `RoundRecord` for that
round" as a persistence bug — that is the documented shape of an abort.

What issue #1250 took away is exactly one thing: the option used to lower the cost of
**regenerating that text when the run resumes**, by committing the text a dying attempt had already
produced. It was never the channel that puts text in front of a user (that is `error.finalText`), and
its steady-state writes were a net loss whenever a host's crash-requeue rate is low — which is why the
host that asked for it (`erix-station`, since merged into `fde-workshop`) measured its own number and
turned it off. Resuming a run now regenerates the interrupted round's text; the crash site itself is
still reconstructed from the ledger (unfinished `tool_use` blocks and unledgered tool-result rows),
so tool side effects are not re-run. That host, `erix-station`, has since been merged into
the successor project `fde-workshop`; the old checkout is still on disk and still imports this
package. The host that asked for the option is itself the evidence, cited as
observation and not as advice: over ten days of development erix-station saw roughly one
natural crash-requeue (`attempts > 1` on 8 of 133 runs, 3 of those 8 being deliberate
`docker pause` / `kill -9` drills); ⚠ that is a single-machine, single-user sample taken
after the host had fixed its own defects — do not extrapolate it. It is not a reason to
retire the option either: it stays in the whitelist, five test files cover it, and it costs
nothing while it is off.

## Usage accounting: the round ledger vs engine overhead (issue #438)

`result.usage` is unchanged: it accumulates **every** provider call the run made — the model's
own responses and the calls the engine issues on its own behalf. Issue #438 adds the split, as
new keys only. No existing key changed shape or meaning, and a host that ignores the new keys
behaves exactly as before.

| Key | Lives on | Means |
|---|---|---|
| `usage` | `result` (unchanged) | run-cumulative over **all** provider calls: `modelUsage` + `engineUsage`, field by field (a missing field counts as 0) |
| `modelUsage` | `result` (**new**) | run-cumulative over the loop's own model responses, `max_tokens` continuations included |
| `engineUsage` | `result` (**new**) | run-cumulative over the calls the engine issued itself |
| `usage` | `RoundRecord` (**new**) | that round's **complete** model usage: every response of the round, continuations included |
| `engineUsage` | `RoundRecord` (**new**) | engine-issued calls that ran **during** that round; the key is **absent** when none did |
| `response.usage` | `RoundRecord` (unchanged) | the **last** response of the round only — the historical shape, kept byte for byte |

Four things a host has to read correctly, because getting them wrong silently miscounts money:

- **`record.response.usage` is not the round's bill.** It is literally the `usage` of the last
  provider response merged into the round. A round that hits `stopReason: "max_tokens"` is
  continued **inside the same round** (up to the engine's internal `maxTokenContinuations` limit of 3
  extra requests — an internal default, not a host knob since #229 — all merged
  into one assistant message and one `RoundRecord`), so `response.usage` then carries only the
  final shot. Measured on a real round: three shots of 700 + 700 + 7 `output_tokens` (1407 in
  total) left `response.usage.output_tokens === 7` — a 200× undercount. Before issue #438 this
  contract never said which of the two it was, so a host reading it as the round's usage was
  reading a number that had never been promised. **Read `record.usage` for the round.**
  `response.usage` stays byte-identical because hosts already read it — and so does the
  projection: `meta.usage` is still that same last-response value, deliberately not switched
  over by issue #438.
- **`record.usage` is the round ledger.** It sums every response of the round, so budgets,
  billing, and "how much did the model write per round" analyses should read it. `input_tokens`
  and `output_tokens` are **always present** (zero when the provider reported nothing — never
  an absent key), while `cacheRead` / `cacheWrite` appear only when some response reported them
  (the same field-presence rule `result.usage` follows). In a round with no continuation, whose
  provider reports all four fields, `record.usage` and `record.response.usage` are deep-equal;
  that equality is a test, not a coincidence. With no usage at all the key is still there, as
  `{ input_tokens: 0, output_tokens: 0 }`. A record written **before** this version — or by the
  host itself — simply has no `record.usage`: the key is additive, so absence means "this row
  predates the key", never "zero".
- **Engine overhead is a separate bucket, never inside the round ledger.** The engine issues
  provider calls the model did not ask for: the round judge, the wrap-up LLM normalizer, the
  fold summarizer, and the forced final (`forceFinalIfNeeded` (`src/loop/termination.js`)).
  Their usage lands in `engineUsage` — round-level for the first three (they run inside the
  round) and run-level for the forced final (it runs **after** the last round record is
  written, so it can never be attributed to a round). The round ledger therefore contains
  model output only, which is what keeps "the model wrote a lot" and "the engine spent a lot"
  distinguishable. On a `RoundRecord`, `engineUsage` is absent when the round issued no such
  call, and zero-valued when such calls ran but the provider reported no usage; the run-level
  key is always present. Both buckets are booked at the single accounting point
  (`addUsage` (`src/loop/orchestrator.js`)) through one `account` argument, so there is no
  second ledger to drift.
- **`finalGuard` usage is in neither bucket, and the abort payload carries no split.** The
  guard is a **host** callback: the engine never issues that call and cannot measure it, so it
  must not be counted as model output or as engine overhead — a host whose guard calls a model
  books that cost itself. And an aborted run still throws with `error.usage` /
  `termination.usage` only (issue #180). The two buckets are additive on the **success result**
  **only**, and there `usage` remains the sum of the two, field by field. A `RoundRecord` has no
  such key: it carries no `modelUsage`, so `record.usage` is the **model bucket alone** (the
  table row above says "complete **model** usage" for exactly this reason) and the round's total
  is `record.usage` (model bucket) + `record.engineUsage` (engine bucket) — with the second one
  **absent** when the round issued no engine call, so a host adding them reads absence as 0.
  What a host must not do is take `record.usage` for the round's whole bill: it is the model's
  share of it, and only `result.usage` (on the success result) is a ready-made sum.

## `reasoning_effort` is a provider string, and the four layers around it are separate (issue #785 P1)

`reasoning_effort` is **provider-specific free text** in this package: the engine never validates the value
and this repository keeps **no vendor value enum** (issue #788 is parked — adding one is not a fix, it is a
claim about every backend). Four layers sit between what the host asked for and what the model actually
did, and each one has a different owner, a different artifact, and a different strength of evidence.

| Layer | Who owns it | Where the fact lives | What it proves |
|---|---|---|---|
| **1. request value** | the host | the option the host set (slot default / call-site value / `providerOptions` / `extraBody`) | that a value was asked for — nothing more |
| **2. payload translation** | this package, one place | `applyProviderPayloadOptions` / `observeSentReasoningParams` (`src/providers/payload.js`) → `record.sentRequestParams` | what was **actually written into the request body** |
| **3. provider usage** | the upstream | `normalizeOpenAIUsage` (`src/messages/openai-normalization.js`) → `response.usage.reasoningTokens` | that the upstream **reported** a reasoning-token count |
| **4. sampled behaviour** | the serving stack | nothing in this repository | never provable from here |

Layer 4 is not a gap in the ledger, it is a boundary the engine has already proven about itself (issue #419
②: the forced-final ruling stands on the fact that a request the engine did send could not be read as
evidence of what the sampler did). No new key changes that, and a host must not read any cell below as
"the model did / did not think".

**(2) What was really sent.** `record.sentRequestParams` is additive:
`{ reasoningEffort: { hostValue, sentValue, source, translated? } }`. `hostValue` is the value the host
supplied **pre-translation**; `sentValue` is the value in the body after payload translation and
`extraBody`. The one translation this package performs is the GLM `none → low` rewrite (ADR-017), and the
cell is required to keep both: on a GLM model `hostValue: "none"` / `sentValue: "low"` / `translated: true`
— **the translated value is never written as the host value**. `source` names the channel the value came
from, `request` > `slotDefault` > `providerOptions` > `extraBody` (the same precedence the payload assembly
uses, so the cell cannot disagree with the body). **No fact, no key**: with no reasoning-related key
anywhere the whole cell is absent — never `{}`, never `hostValue: undefined` written on purpose.
**Boundary (contractual): only this package's own OpenAI provider produces the cell** (both `chat` and
`chatStream`; the observation point sits where the payload is assembled). A host-authored provider does not
emit it, so the cell is **absent** there — and absence means
**"not observed"**, never "no reasoning parameter was sent".

**(3) `reasoningTokens`, and why absence is not zero.** The canonical usage keeps its three keys
byte-for-byte (`input_tokens` / `output_tokens` / `cacheRead`) and adds one optional key:
`reasoningTokens` (number) — written **only when the upstream reports
`completion_tokens_details.reasoning_tokens`**. A reported `0` is a measurement and stays a `0`
(the 2026-11-08 probe measured exactly that on a `reasoning_effort: "none"` request); an **unreported**
value produces **no key**, and no layer may substitute `0` for "not measured" — the two facts answer
different questions and merging them is the silent-0 failure this cell exists to make visible. An upstream
that reports no reasoning-token field simply does not grow the key: it is absent there by fact, not by omission.
`record.usage` (the round ledger, issue #438) is unchanged: `reasoningTokens` rides on
`record.response.usage` (the last response of the round), never into the ledger's four summed fields.

**(4) The response never echoes the level.** Measured 2026-11-08 against the real OpenAI-compatible
upstream in both shapes (non-stream and SSE, same trivial prompt): a non-stream body's top-level keys are
`id` / `object` / `created` / `model` / `choices` / `usage` / `system_fingerprint`, and the SSE chunks add
`prompt_token_ids` / `prompt_text` while the choice carries `token_ids` / `stop_reason` per chunk — **no
`reasoning_effort` key appears anywhere in either shape**, and no response header names it either (the only
diagnostic header the gateway returns is `x-oneapi-request-id`). The two response-side facts related to
thinking are the chain-of-thought text (`message.reasoning` non-stream, `delta.reasoning` streamed) and the
count `completion_tokens_details.reasoning_tokens` — and **a count cannot be inverted into a level**:
`"none"` measured `0` while `"low"` measured 14–45 on the same prompt. So the question "which level did this
call send" is answered by the engine's own `sentRequestParams` and never by the response; that is the same
boundary as layer 4 above, now with raw-body evidence rather than an assertion.

**Two field families, and the shape difference is not negotiable.**

| Family | Field shape | Measured behaviour |
|---|---|---|
| OpenAI-compatible | **scalar** `reasoning_effort` | an unrecognized scalar is answered with **HTTP 400**, and the error body lists that backend's accepted values (2026-11-08 probe, `"hight"` on `qwen3.8-flash-next`); `"none"` really takes effect there |
| GLM (OpenAI family) | scalar, but a **subset with no `off`** | `none` is translated to `low` by layer 2 (ADR-017); the on-site model is currently unavailable — see that ADR's status note |

Two phrasing rules, both of which were wrong in the wild once:

- **That 400 error body is not a value domain.** It is what one backend said about one model at one moment
  (`qwen3.8-flash-next`'s list is not the relay's list and never the package's). Copying it into a global
  enum is what issue #788 declined to do.
- **`GET /models` listing is not availability.** Measured 2026-11-08: `z-ai/glm-5.2` appeared in the
  39-entry list and still answered **HTTP 404** `one_hub_error` ("Model … is not supported for current
  token"). Availability is decided by token-level authorization, so "listed" may be cited as a gateway
  fact but never as "this model works for this token".

## Judge record correlation and run outcome (issue #165)

Judge decisions are consumed off `onJudge` (the CLI appends them to `judge.log`;
a host may append them anywhere). Two additive fields make those records
groupable per model, and one additive event makes them joinable to a terminal
outcome. No existing field changes name, shape, or meaning, and a host that
ignores all three behaves exactly as before.

**What the CLI host writes (issue #673 / #609).** `erix chat` is a host like any other, so this is a
display/audit choice, not a new event type: it appends the `compaction` event of every **real**
fold (`compacted === true`, carrying the executing `strategyName`), every compaction fact with
`budgetUnreachable` to the same `judge.log`
as `run_outcome`. It prints one immediate **stderr** line per such event; the budget-unreachable
line names the reason and `tokensAfter`, then says the request continues over the soft budget.
Nothing goes to stdout there — a `--stream` run's final bytes stay untouched. A run that neither
folded nor reported `budgetUnreachable` writes no extra line and no `type: "compaction"` record
(fold-adjacent stats that folded no round — the user-turn guard and the TTL layer — are
deliberately not copied). `budgetUnreachable` is an additive optional compaction-stat field; a host
that ignores it keeps its prior behavior.

**Round splitting replaces the mechanical fallback and the truncation safety layer (issue 261201-07).**
When the LLM fold cannot bring the context under `budgetTokens`, the engine no longer falls back to a
mechanical strategy that drops the oldest rounds, and no longer truncates message content as a last
resort (that layer deleted content without putting it into `foldedPayload`, so the loss was invisible to
the ledger and to the summary). Instead it **splits the newest round** (`splitRoundForBudget`): everything
before that round's **last transaction** is folded (the `tool_use`/`tool_result` pairing is never split),
and if that last transaction alone still does not fit, it is sliced at code-point boundaries and only its
**tail** is retained. If even that cannot fit, nothing further is attempted — the request fails on its own
and the provider reports `context_window_exceeded`. There is no degradation ladder and no second folding
formula; the mechanical strategies and the `compaction_strategy_fallback` event are retired.

**Budget-unreachable reporting (issue #609, restated by issue 261201-07).** `budgetUnreachable` is
still part of the `compaction` stat shape
(`"protected_message_exceeds_budget" | "cannot_fit"`): `createCompactionStat()` keeps accepting it,
the stats normalizer keeps carrying it across `state.json` round-trips, a host consumer may still read
it, and a `state.json` written by an older engine can still contain it. What changed is the
**producer**: the safety layer that used to truncate messages when the soft `budgetTokens` target was
unreachable has been deleted (issue 261201-07), so the current engine **no longer emits this field**.
When the budget stays unreachable now, round splitting is attempted first; if that also fails nothing
is truncated — the assembled request goes out as-is and fails on its own (the provider reports
`context_window_exceeded`), and `tokensAfter` reports its estimated size. The field never claimed that
the hard model `contextWindowTokens` limit was exceeded; that limit is still enforced by the provider,
and `compacted` keeps its existing meaning (it may be `false`).

| Field | Present on | Contract |
|---|---|---|
| `runId` | every `onJudge` record and the `run_outcome` event | The run id the host passed to `runToolLoop`; it is the join key between the streamed decisions and the terminal record. When the host passed no `runId` the field is **absent** — the engine does not synthesize one. |
| `model` | every `onJudge` record and the `run_outcome` event | The model the run actually used when the judged decision was made, resolved from run options / provider configuration. Probe order matches `modelMetadataFor()` (`modelConfig` → `modelMetadata` → `model` → `provider` → `context`), key order `model` → `model_name` (same as provider construction), first hit wins and candidates are **not** merged. Never hardcoded. When no candidate yields a non-empty name the field is **absent**: writing `"unknown"` would make "no model configured" indistinguishable from a model literally named `unknown`. |
| `judgeModel` | `onJudge` records, only when the judge ran on a different evaluator model | Lets per-model calibration distinguish the evaluated model from the model evaluating it. Absent when the judge shares the run's model. |
| `compaction` stat | `onEvent` (`type: "compaction"`) and the `<runId>.state.json` `deterministic.compactionStats` window | Existing keys are unchanged. **Additive (issue #464 A):** `strategyName` is present only when the engine could state it truthfully — it names the strategy that **actually performed** this fold, including the library fallback (`"sliding-window"`), not the host's config value. Hosts that ignore it see the previous shape verbatim. **Which name, exactly (issue #657):** the fold entry has two possible performers — the strategy the host configured, and the engine's own budget fallback (`sliding-window`), which folds only the oldest rounds still needed to fit the budget. If the configured strategy folded at least one round, `strategyName` is **its** name (even when the fallback then folded more); if the configured strategy folded **zero** rounds and the fallback did the work, `strategyName` is the **fallback's** name (`"sliding-window"`) — it never reports a strategy that folded nothing. A fold window where nobody folded carries no `strategyName` key at all. For the layer names the engine knows, it agrees with `layers`: the budget-phase layer this name points at has `triggered > 0`. A host-supplied strategy object has no layer of its own — `getCompactionLayerForStrategy` maps only the built-in strategy names — so its fold leaves no trace in `layers`; for such a name the self-evidence is `foldedRounds > 0` together with `compacted === true` on the same stat. **Additive (issue #469 ④), value range narrowed (issue #661):** `foldSummary` carries the **result state** of a fold that actually produced a summary — `inputTruncated`, `droppedMessages`, `finishReason`, `inputTokens`, `outputTokens`, `priorSummaryTruncated`, `priorSummaryBytes`, `droppedRounds`, `attempts`, `reused`, `board`, `boardMissing`, `boardRejected`. **Additive (issue #1176):** those last three are mutually exclusive (at most one per fold) — `board` is the whole-board value this fold wants to install (the empty string counts as an explicit clear), `boardRejected` is why a board was rejected (the old board is kept), `boardMissing` means the model did not mention a board. `attempts` / `inputTruncated` / `droppedMessages` / `droppedRounds` are produced by the over-window retry path. `degradeKind` / `degradeReason` **keep their names in the shape but no longer carry degrade semantics**: since #661 a failing summarizer is a terminal error, so no fold that reaches this stat was degraded, and no in-tree writer produces those two keys (a resumed ledger row written before 0.30 may still carry them). `budgetExhausted` could only ever appear on the failure branch, so it now rides on the exception as `details.budgetExhausted` instead. Same discipline as `strategyName`: **no fact, no key** — a fold that produced nothing diagnostic leaves the shape byte-for-byte unchanged. The summary text itself never lands here (it lives on `record.foldedFacts`). **Additive (issue #741):** `foldArchive` reports what the fold-record **archive clamp** threw away — `{ droppedMessages, droppedBytes }`, plus `capBytes` / `dedupedMessages` when those carry information. Both counts existed in `buildFoldedRecordArchive` from the start but only ever reached `record.foldedPayloadMeta`, so "the archive dropped the original text" was silent on the event channel and in `<runId>.state.json`. Same discipline again: nothing dropped ⇒ no `foldArchive` key at all. **Additive (issue #930):** `trigger` names **what made this fold happen**; the only value written today is `"context_window_exceeded"` (upstream answered the previous request with a 400/422 carrying a context-overflow marker, so the engine forced one fold and retried once). Absent = an ordinary budget-driven fold. It is an **audit** field, not a tunable: silent self-healing is not allowed, so a host must be able to tell "this fold was forced by upstream" from "this fold was the budget". Same discipline: no forced fold ⇒ no `trigger` key. |
| `compaction_deferred` event | `onEvent`, one per deferred compaction | **Additive (issue #588).** `{ type: "compaction_deferred", runId?, round, reason: "pending_tool_use", detail: string }` — emitted when the compaction inside a `max_tokens` continuation is skipped because the request tail is an assistant `tool_use` whose `tool_result` has not arrived (`pendingTailToolUses` (`src/loop/pending-tool-result.js`)). Nothing is settled and no pairing rule is loosened; the next round's compaction sees the completed round. No termination semantic changes. |
| `max_tokens_tool_use_dropped` event | `onEvent`, one per discarded round | **Additive (issue #1192).** `{ type: "max_tokens_tool_use_dropped", runId?, parentRunId?, round, maxTokens?, droppedToolCalls: [{ id?, name?, toolCallKey? }] }` — emitted when a response was truncated by `max_tokens` (`stopReason: "max_tokens"`) **and** already carried a `tool_use` (real-run shape: `writeFile` whose argument JSON was cut in half). That round is now **discarded as a whole**: the assistant message is popped from `messages` (and `messageRounds`), **no message row is written to the ledger** (so a resumed rebuild matches), the truncated `tool_calls` are never sent back upstream (no dangling `tool_calls` tail — that was the upstream 400 — and no synthesized `tool_result`), and the model gets a `nudge` control message (`meta.source: "judge-control"`) naming the dropped blocks, the actual `maxTokens` value, and asking it to re-issue in smaller batches. `toolCallKey` is the value **already bound during streaming** (`src/tool-fact.js` `peek`, never freshly allocated) so a streaming host can close the `tool_call` card it already opened; `maxTokens` is omitted when the limit cannot be resolved. Plain-text `max_tokens` truncation (no `tool_use`) still enters the continuation loop unchanged; three consecutive discarded rounds end the run with the existing `continuation_exhausted` termination. |
| `user_turn_guard_unrecoverable` event | `onEvent`, one per request view that reaches the guard's last resort (i.e. per provider attempt) | **Additive (issue #296).** `{ type: "user_turn_guard_unrecoverable", runId?, parentRunId?, round, channel: "chat" \| "chatStream", reason: "empty_view" \| "no_user_turn" \| "invalid_view", detail: string }` — the request-view user-turn invariant ran out of fallbacks: `ensureUserTurnView` (`src/loop/request-user-view.js`) found no usable user turn in the request view **and** no donatable user turn in the unfolded source, so the request is sent **unchanged** — the engine neither fabricates a user turn nor throws. An upstream that requires a user query answers `400`; this event is emitted **before** that request goes out, so it is the join key between the failure and its cause (until #296 the case was filtered out and left no trace anywhere). `reason` names the sub-case: `empty_view` (nothing left in the view), `no_user_turn` (non-empty, no real user turn — a pure `tool_result` carrier does not count), `invalid_view` (a user turn exists but the `tool_use`/`tool_result` pairing is illegal). The first sentence of `detail` is fixed text hosts can assert on. The two other guard actions (`preserved_latest_user_turn` / `abandoned_fold`) keep landing in `compactionStats.userTurnGuard` and never emit this event; this one is deliberately **not** written into `compactionStats`, because it can fire in a round that compacted nothing and would make "did this round compact" unreadable. |
| `host_steer_injected` event | `onEvent`, one per successful turn-boundary injection | **Additive (issue #753 C1).** `{ type: "host_steer_injected", runId?, parentRunId?, round: number, chars: number }` — `capabilities.hooks.nextUserTurn` answered with a non-empty string and the engine appended it as a real `role: "user"` turn **at the turn boundary**: after `throwIfAborted(signal)`, before the round slice (`const roundStart = messages.length`) opens. That placement is the whole contract: the injected turn sits inside the **next** round's record, so it needs no `:control:` line and a resume reads it as an ordinary user turn (`store.load()` shows its prose; the row is `kind: "message"` with a `seq`, never a `:control:` line). `round` is the boundary the hook was asked about (the text is consumed by the round that starts next, whose `round_start` carries `round + 1`); `chars` is the length of the injected text. Tier `fact` — see the event tier table. Declines are silent by design (`null` / `undefined` ⇒ no event, no row, byte-identical ledger); a throw or a non-string answer is counted in `diagnostics.steer.rejected` and reported through `reportObserverError(..., { channel: "nextUserTurn" })`, the same accounting as a `finalGuard` verification failure — **never** a different terminal state. |
| `finalTextShape` result key + `final_text_textualized_tool_call` event | `result.finalTextShape` on every **non-throwing `finish()` path** — i.e. every terminal that finalizes via `finish()`: `end_turn` *and* `max_rounds_cap` / `final_guard_unverified` / `no_tool` / `stall` all carry the key and emit the event the same way (the test `test/loop-final-text-shape-862.test.js` pins `max_rounds_cap`); `failed` / `aborted` go through `fail()` / abort and carry **neither** the key nor the event; `onEvent` at most once per terminal (a resume re-run is a new terminal and emits one again) | **Additive (issue #862, fix A).** Some upstreams/gateways encode the tool call *into* `content`, so the engine's last round legitimately looks like "no `tool_use` + `end_turn` + non-empty text" and the run is judged `completed` while what it delivered is a textualized call, not a conclusion. `result.finalTextShape` = `{ textualizedToolCall: true, marker: string }` when the **final text** matches the shared marker set; **absence means no match** — the key is never written as `false`, the same "no fact, no key" rule as `finalTextFallback`. `marker` is the matched pattern verbatim (first hit in list order = priority). The companion event carries `{ type: "final_text_textualized_tool_call", runId?, round, marker }`. **Neither one changes any terminal semantics**: `termination.reason` stays `end_turn`, and `rounds` / `usage` / `verification` are untouched. (Refusing to *finalize* such a text was fix B, and fix B landed as issue #865 — what it refuses is the **`judge_done` stop**, not finalization: a plain `end_turn` run still accepts this text as its final text, so `termination.reason` stays `end_turn` and this key keeps its meaning.) The marker set is exported as `DEFAULT_TOOLCALL_MARKERS` (`src/loop/final-text-shape.js`, re-exported from the package root) so the host can drop **its own copy of the feature set and matching rule** — two sources of truth were the forbidden outcome of that ticket. What the host must **keep** is its `parseToolCallMarkers` (the shape gate at env-parse time) and the `TEXTUALIZED_MARKER_MAX_CHARS` upper-bound truncation: the kit version has no equivalent for either (no env surface, no 120-char cap, and `detectTextualizedToolCall` returns `string|null` rather than the host's `{ hit, marker, chars }`). `stripCode` runs before matching, so a marker quoted inside a fenced code block or `inline code` is not a hit. |
| `extensionCount` / `maxExtensions` result keys | `result.extensionCount` and `result.maxExtensions` on every **non-throwing `finish()` path** (including `max_rounds_cap`), only while reflection is in effect | **Additive (issue #1219).** Two top-level **numbers** reporting the round-extension quota state at the terminal: `extensionCount` is how many mid-run extensions actually landed this run (same counter the governor consumes — there is no second tally), `maxExtensions` is the configured ceiling for this run. **No fact, no key:** when reflection is not in effect (`reflection: false`, or `reflection` unset with `maxRounds` below the auto-enable threshold 16, or `reflection` unset with `ERIX_NO_REFLECTION=1` — that env var only gates the auto-enable path, an explicit `reflection: true` / `{ enabled: true }` still turns reflection on) **both keys are absent** — never written as `false` / `null`, the same rule as `finalTextShape` / `finalTextFallback`. **Neither key changes any terminal semantics**: `termination.reason`, `rounds`, `usage`, `verification` are byte-identical to before. The host's use is attribution under `termination.reason === "max_rounds_cap"`: `extensionCount >= maxExtensions` says the stop came from **the extension quota running out**, while `extensionCount < maxExtensions` says it came from something else (the judge never answered `extend`, `timeGuarded`, the budget gate, …) — a distinction that did not exist on the terminal object before this issue. `test/loop-extension-terminal-fields-1219.test.js` pins all three cells (quota exhausted / quota untouched / reflection off). |
| `deliverable_blind` event | `onEvent`, **at most one per run** (one-shot flag `deliverableBlindEmitted` in `runLoopState`, same family as `finalTextShapeEmitted`) | **Additive (issue #881).** "The deliverable criterion could not decide this run" is now said out loud. Emitted by `callFinalGuard` (`src/loop/termination.js`) **right after** `buildFinalGuardPayload` returns and **before** the host's `deliverables` checks, with `{ type: "deliverable_blind", runId?, round, execWriteCount?, execWriteUnresolvedCount? }`. The condition reads the payload's **own** three blind-spot keys — any one of them is enough: `fileWritesBlind === true` \|\| `fileWritesBlindToExec === true` \|\| `(execWriteUnresolvedCount ?? 0) > 0` (one source of truth: the emitter does not re-derive blindness). Numeric keys are written only when the payload carries them (`0` is never written, same rule as the payload), `runId` only when the host supplied one. **The event is deliberately NOT emitted inside `buildFinalGuardPayload`**: that is an exported **pure** constructor called directly by tests, and a side-effecting emitter would leak events into a caller that only wanted the payload. **No verdict changes**: `createDeliverableChecks` still answers `ok: true` with a "cannot decide" detail (#711's semantics kept — fail-closing would judge every shell-writing run red), and `termination.reason` / exit code are untouched. Tier `fact` — the three counters live only in the payload, so this event is the fact's only durable copy. **Two boundaries, both deliberate:** (1) it can only fire when a **`finalGuard` is configured** — `callFinalGuard` is reached only behind `typeof finalGuard === "function"`, and the deliverable criterion hangs off that guard, so with no guard there is no "cannot decide" to report; (2) it does **not** cover "the model declared no write at all" — and note the precondition: that only holds when **no `exec` ran at all**. A run that ran a *read-only* `exec` (`ls -la`) still trips the coarse flag `fileWritesBlind` (#386: exec ran + empty ledger), so this event **does** fire and the payload genuinely says "cannot decide". Only a run with neither a declaration nor any `exec` has an empty ledger and an empty criterion set (vacuously true), with none of the three keys present, and it still passes **silently**; that half belongs to issue #391 and is explicitly **not** part of this one. On the human-facing side `bin/run-event-handlers.js` exports `formatDeliverableBlindLine(event)` (same shape and channel as `formatTextualizedToolCallLine`: one neutral stderr line, or `null`) naming both counts — read it as "do not mistake 'the ledger has nothing' for 'no file was written'", and declare `deliverablePaths` (or use parseable write targets) when specific files must be delivered. |
| `run_outcome` event | `onEvent`, exactly once per run — including runs where the judge never ran | `{ type: "run_outcome", runId?, model?, judgeModel?, rounds, judgeRecordCount, termination, verification }`. Emitted on the success path after persistence settles, and on the throwing path from `fail()`; a latch guarantees exactly one per run. `termination` / `verification` are copies of what `runToolLoop` returned (or what `fail()` built). |

**Where an event lives in this document (issue #641).** The table above is the **additive** event
table: it lists events introduced after this contract already existed, and
`test/loop-event-type-surface-595.test.js` reconciles *these rows* against the `LoopEvent.type`
union. It is not the complete event list, and a name absent from it is not absent from the event
surface. The complete union is the `LoopEvent` typedef (`src/loop/orchestrator.js`), and every
run-time emission site is reconciled against it by
`test/loop-event-type-emissions-641.test.js` (the loop's `emitEvent(...)`, the direct `onEvent`
startup diagnostics, the assembly port's `port.emit(...)`, and the `runOutcomeRecord` assembly
helper). A third gate sits beside those two: `test/event-tier-coverage-743.test.js` reconciles the
same emission sites against the **retention tier** of every name, in both directions (issue #743) —
that table and the cleanup predicate it feeds are “Event tiers and the cleanup predicate
(issue #743)”. Events that are union members but documented outside this table: `tool_use` /
`tool_result` / `tool_replay_decision_required` / `tool_output_aggregate` in “onEvent tool event
field list”; `forced_final` in the stopping/verification section; `final_guard_extend` in the
guard-extension sections; `context_unknown_option` in the assembly-port unknown-key section (the session continuity
writer's `continuity_written` / `continuity_write_failed` left with issues #568/#589/#598/#640).
The two gates stay side by side on
purpose: “the additive table is a subset of the union” and “the emitters are a subset of the
union” are different truths, and a green on one has never implied a green on the other — and the
tier gate added for the same reason (issue #743) is a third truth, not a restatement of either:
“every emitted name has a retention tier” is neither of those two subsets.

Why a separate terminal record instead of writing the outcome back into the
decision records: judge records stream out while the run is still executing and
the outcome is only known at the end, so rewriting a run's already-emitted
records would break the append-only semantics of a JSONL log a host may already
be consuming. Correlation is therefore a **join**: every decision record carries
`runId`, the terminal record carries the outcome. Discriminator: a decision
record has `kind` (`round` / `intercept`); the terminal record has
`type: "run_outcome"` and carries neither `kind` nor `action`, so hosts that
count or filter decisions by `kind` / `action` are unaffected. `judgeRecordCount`
lets a host detect dropped lines: it equals the number of records the run handed
to `onJudge`.
Resume semantics: one `run_outcome` per `runToolLoop` invocation. A resumed run reuses
its `runId`, so a `runId` may legitimately carry several terminal records — take the last
one as the current outcome, or key on `(runId, ts)` when you need every attempt.

`run_outcome` is a new event type on the existing `onEvent` stream (additive
event type = semver minor); no new callback was introduced, because the `onJudge`
payload means "one judge decision" and pushing a terminal verdict into it would
silently skew hosts that count decisions. Host throws from this single terminal
event follow the unified observer rule (issue #173): they are reported through
`onObserverError` and never change the termination — an audit record must not
turn a finished run into `failed`.

Field stability: the record shape is a host consumption surface, so fields are
additive only — new optional fields may appear, existing ones are never renamed,
retyped, or removed within a major version. The archive stays a debug/analysis
surface, not a completion certificate: the loop still does not certify
completion (see "Final-answer verification").

## Termination decision table (issue #170)

A host should be able to decide what to do with a terminal outcome without
reading the loop. Every mechanism below writes the **same** `termination.reason`
field, but only one of them can win a given run: the mechanisms are ordered and
mutually exclusive. Line references are the implementation truth; if code and
table disagree, the code is right and this table is a bug.

Nine reasons are enumerable on the return path (`runToolLoop` at `src/loop/orchestrator.js`);
`persistence_failed` is a tenth that only ever appears on the throw path, together with an eleventh
(`run_id_not_fresh`) and a twelfth (`run_id_occupancy_unknown`), both issue #1263 — see the runId lifecycle
paragraph), so they are listed too. `truncated` is `true` exactly for `max_rounds_cap`,
`continuation_exhausted`, `stall`, and `final_guard_unverified` — the membership test is
`TRUNCATED_TERMINATION_REASONS` (`src/loop/termination.js`).

| `termination.reason` | Triggering mechanism (file:line) | Position in the precedence chain | Host switch | Recommended host action |
|---|---|---|---|---|
| `end_turn` | governance stop `completion` (`src/reflection/governor.js`) or the fall-through stop `complete` (`src/reflection/governor.js`), both mapped by `terminationReasonForAction` (`src/loop/termination.js`). Inputs: `shouldContinue` (`src/loop/orchestrator.js`), `completionSignalDetected` from a wrapup envelope `done:true`, a `completion.signals` text match, or the LLM normalizer (the end-turn wrap-up block in `src/loop/orchestrator.js`, which calls `normalizeWrapupText` (`src/reflection/wrapup.js`)) | lowest-priority stop in the round chain — every other stop and nudge is evaluated first, and the round judge (`callRoundJudge` (`src/loop/judge-runner.js`)) can pre-empt it with `judge_done` (`src/loop/orchestrator.js`) | not disableable (it is the normal success exit). `wrapup:false` removes the JSON envelope path (`src/loop/orchestrator.js`); `completion:{signals:[…]}` widens keyword detection (`src/loop/orchestrator.js`) | **accept**, but only after inspecting `verification.status` — `end_turn` alone is not a delivery proof |
| `judge_done` | round judge `done:true` with `confidence >= 0.7` on an end-turn round (`isEndTurn` (`src/loop/orchestrator.js`)), mapped at `terminationReasonForAction` (`src/loop/termination.js`). **Since issue #473** it also requires that the judged round produced a **deliverable** (`text`) block, or that the model's own envelope did not say `done:false` — see step 6 of the round chain above. **Since issue #865** a `text` block that is a textualized tool call is **not** such a deliverable block | highest stop in the round: evaluated before the governor, so it outranks stall and completion | `reflection:false`, `reflection:{roundJudge:false}`, `ERIX_NO_ROUND_JUDGE=1`, `ERIX_NO_REFLECTION=1` (`src/loop/orchestrator.js`). Note reflection auto-enables at `maxRounds >= 16` (`src/loop/orchestrator.js`, `DEFAULT_REFLECTION_MIN_ROUNDS` (`src/loop/reflection.js`)) | **accept then verify**: this is a model-side claim, not a check. Route it through `finalGuard` / CI before downstream use |
| `no_tool` | governance stop `noTool` (`src/reflection/governor.js`), gated by `noToolRound` (`src/loop/orchestrator.js`) and a streak `>= maxNoToolRounds`, default 3 (`maxNoToolRounds` at `src/loop/orchestrator.js`) | below the completion stop, above the `complete` fall-through | `completion:false` makes `noToolRound` permanently false, so the reason becomes **unreachable** and the run ends `end_turn` instead; `completion:{maxNoToolRounds:n}` moves the threshold (`0` stops on the first occurrence) | **retry / re-prompt**: the run stopped with no completion claim and `truncated:false`, so nothing was truncated — it stalled in prose. Alert if it repeats |
| `stall` | identical tool-call signature inside the detection window (`stallWindow` (`src/loop/orchestrator.js`)), streak accumulation (`stallStreak` (`src/loop/orchestrator.js`)), stop in `decideRoundAction` (`src/reflection/governor.js`) with `STALL_STREAK_LIMIT` = 3 (`src/reflection/governor.js`), mapped at `terminationReasonForAction` (`src/loop/termination.js`) | second-highest stop — only `continuation_exhausted` outranks it; deliberately ordered above the wrap-up and repeated-error nudges so it cannot be starved — the ordering lives in `decideRoundAction` (`src/reflection/governor.js`) | `stallDetection:false` makes it **unreachable** (`errorHashes` at `src/loop/orchestrator.js`); `stallDetection:{window,mode}` re-tunes it; `ERIX_STALL_MODE` overrides the mode unless the option is `false` | **alert + retry differently**: `truncated:true`, so never accept the text as an answer. The host's own repeat-guard should trip here |
| `continuation_exhausted` | provider kept answering `max_tokens` and the continuation budget ran out (`continuationExhausted` at `src/loop/orchestrator.js`, the token-continuation loop that reads it); governance stop `cap` (`src/reflection/governor.js`) mapped to this reason **before** `max_rounds_cap` (`src/loop/termination.js`) | **first** check in both governance entry points — the top of the chain | `maxTokenContinuations` (`messageRounds` at `src/loop/orchestrator.js`, **engine-internal default 3** — since #229 the host cannot set it; `0` would make the first `max_tokens` response terminal) | **retry with more output room** (larger `maxTokens`/`maxOutputTokens`), or accept the partial text and alert; `truncated:true` |
| `max_rounds_cap` | the round loop runs out of `effectiveMaxRounds` (`runToolLoop` at `src/loop/orchestrator.js`, its tail after the last round). Since issue #1219 this is also where a run ends when extension is **no longer allowed** (quota spent, or `effectiveMaxRounds` already at `maxRoundsCap`): `decideWithEvaluation` (`src/reflection/governor.js`) no longer stops at `nearLimit` in that case — it defers to `decideRoundAction`, so the rest of the budget is spent. The only `cap` stop left inside the governor is the `continuationExhausted` one, and `terminationReasonForAction` (`src/loop/termination.js`) maps that to `continuation_exhausted` **before** this reason | runs after the last round, before any post-stop guard verdict stands | `maxRounds` (required option); extension headroom via `reflection:{maxExtensions, maxRoundsCap, extensionStep}` (`termination` at `src/loop/orchestrator.js`); `ERIX_NO_REFLECTION=1` disables auto-reflection | **resume or accept-partial**: use the multi-turn resume contract to continue, otherwise book the partial result and alert; `truncated:true` |
| `final_guard_unverified` | a configured `finalGuard` ran and could not certify: non-continuable stop (`FINAL_GUARD_NON_CONTINUABLE_REASONS` (`src/loop/termination.js`)), revision limit (`finalGuardRetryLimit` (`src/loop/orchestrator.js`)), or the budget-exhaustion tail (`forceFinalIfNeeded` (`src/loop/termination.js`)). Only reachable for the six guard-eligible reasons listed in `FINAL_GUARD_TERMINATION_REASONS` (`src/loop/termination.js`) and only when `finalGuard` is a function (`src/loop/orchestrator.js`) | strictly **post-stop**: it replaces the reason after forced wrap-up and guard evaluation, never during round governance | omit `finalGuard` entirely (then `verification` is `skipped` / `no_final_guard` (`src/loop/orchestrator.js`)); `finalGuardMaxRetries` moves the revision limit (default 2, `budgetRounds` at `src/loop/orchestrator.js`) | **do not consume as a verified fact**: `verification.status === "unverified"` (`non_continuable` / `max_retries`). Route to human review or the test system |
| `aborted` | the terminal `fail` (`src/loop/orchestrator.js`) path while the host signal is aborted | overrides failure classification on the throw path — the signal is checked first. Since issue #173 a host callback cannot reach this row by throwing: `signal.abort()` is the only callback-side trigger, and the issue #180 payload rule above still applies to it. Since issue #282 the same check also runs at the head of the terminal `stop` branch and again before `finish(reason)`, so a pre-terminal value-added call (round judge / final guard) can no longer rewrite a user abort into `judge_done` or `final_guard_unverified` — see "Value-added calls before the terminal decision (issue #282)" | nothing to disable: the trigger is the host's own `AbortSignal` | **bill, do not auto-retry**: read `error.usage` / `error.rounds` / `error.finalText` (issue #180) and `termination.partial`; the user asked for this stop. A **silent** run is no longer guaranteed to land here: since issue #441 the CLI wires the engine's retryable phase deadlines, so silence ends `failed` / `errorCode: "timeout"` once the retries are exhausted (see "Silence is a retryable deadline"); this row now means the signal was really aborted — by the host, or by the idle watchdog when no phase deadline could fire. When the watchdog is the one that fired, the payload still rides on the thrown error under `code: "idle_timeout"` (issue #440, see "The CLI's idle kill keeps the payload") |
| `failed` | any error thrown inside the run lifecycle, via `fail` (`src/loop/orchestrator.js`), the round-loop catch that funnels into `fail`, with `termination.errorCode` passed through by `withErrorCode` (`src/loop/termination.js`). A host observer throw is no longer one of those sources (issue #173) | catch-all: it outranks every pending governance decision because the round never completed | `retry:{attempts, backoffBaseMs, backoffMaxMs}` decides how much is retried before this reason appears (`src/loop/orchestrator.js`); the reason itself is not disableable | **branch on `termination.errorCode`** (issue #176): retryable (`timeout`, `rate_limited`, `server`) → backoff retry; `auth` → alert and stop; `invalid_request` / `not_found` / `conflict` (issue #179) → fix the request, the model name, or the colliding resource — re-sending the same payload cannot help; `unknown` → inspect `termination.detail` |
| `persistence_failed` | same `fail` (`src/loop/orchestrator.js`) path, selected when the error carries persistence info, which also adds `operation` / `phase` / `sideEffect` (`src/loop/orchestrator.js`) | replaces `failed`, never the reverse; carries no `errorCode` (that field is `failed`-only) | `persistence:"none"` removes the transcript write path entirely; optional store capabilities degrade instead of failing (see capability tiers) | **alert**: side effects were tracked, so this is an integrity signal (ADR-013), not a retry candidate |
| `run_id_not_fresh` | thrown before the first round and before any write (`src/loop/run-start-guard.js`, routed through the same `fail` in `src/loop/orchestrator.js`), selected when a **non-resuming** start finds that `runId`'s ledger non-empty; adds `runId` / `nonEmptyChannels` / `ledgerRowCounts`, and the error's own `code` repeats the value | a **refusal of the runId**, not a store fault: the store answered every read, so it deliberately carries **no** `operation` / `phase` / `sideEffect` (those three are `persistence_failed`-only) | never when `resume === true`; never with `persistence:"none"`; never on an empty ledger; the recovery-row channel is simply skipped when all three of its methods are absent (`appendRecoveryRow` / `listRecoveryRows` / `clearRecoveryRows`) — it then contributes nothing to `nonEmptyChannels`, while `load` / `loadEvents` still count on their own | **fix the identity**: either pass `resume: true` to continue this lineage or give the new generation a **new `runId`** — retrying the same combination repeats the refusal, and nothing was written meanwhile |
| `run_id_occupancy_unknown` | thrown at the same point, selected when a **non-resuming** start can establish that the recovery-row channel has a **method surface but no reader** (`listRecoveryRows` missing while `appendRecoveryRow` **or** `clearRecoveryRows` is present): occupancy is unknown, which is not the same as empty; adds `runId` / `unknownChannels` / `ledgerRowCounts` (unread channel reports `null`, never `0`) | also a **refusal of the runId**, not a store fault — no `operation` / `phase` / `sideEffect`. Non-empty **wins** over unknown: if another channel was seen non-empty, the value above is used instead | **two exits**: implement `listRecoveryRows` on the store, or start this generation under a **new `runId`** (`resume: true` is the third: say out loud that this run continues the lineage) |

**An empty `content` array is not the same fact on the two sides of a turn.** On the **user**
side `content: []` is the only **block-array** shape with no text that still counts as a real
user turn — any string counts, an empty or all-whitespace one included — while a pure
`tool_result` carrier does not count; the test is `isRealUserTurn`
(`src/loop/request-user-view.js`). On the **assistant** side an
empty `content` is a no-progress round, not a user turn: the engine keeps the empty assistant
message in the model context and journals it, and the governor books it on the no-progress
(`no_tool`) streak — `no_tool` once a round really used a tool, `max_rounds_cap` when no
round ever did. It cannot reach the `stall` row above: that reason is driven by repeated
identical tool-call signatures, which an empty array cannot produce. Nothing here promises
that an **upstream** accepts an empty `content` array — the engine was not measured against a
real relay on that shape, so a host that forwards one owns that risk.

### Verification status and CLI exit codes

`verification` is a separate axis from the termination reason: an `end_turn` can
come back `unverified`, and a `max_rounds_cap` / `stall` /
`continuation_exhausted` can only ever end up `skipped` or `error` — with a guard
configured, a `verified` verdict is not available to them, because a guard
`accept` on those three reasons still terminates as `final_guard_unverified`
(`FINAL_GUARD_NON_CONTINUABLE_REASONS` (`src/loop/termination.js`)). The CLI mapping is
`exitCodeForVerification` (`bin/cli.js`):

| `verification.status` | Meaning | `verification.reason` seen in practice | CLI exit code |
|---|---|---|---|
| `verified` | the configured guard accepted this final answer | — (no reason field) | `0` |
| `skipped` | nothing was checked — **not** a claim of correctness | `no_final_guard` (`src/loop/orchestrator.js`); CLI guard `no_capture_evidence` (`bin/final-guard.js`) / `no_extractable_candidates` (`bin/final-guard.js`) | `4` |
| `unverified` | the check ran and was not satisfied | `non_continuable` (`src/loop/orchestrator.js`), `max_retries` (the `finalGuardRetries >= finalGuardRetryLimit` branch in `src/loop/orchestrator.js`) | `2` |
| `error` | the guard threw, decided invalidly, or timed out (fail-open for availability, never `verified`) | `timeout` or `error`, both resolved by `errorReason` (`src/loop/termination.js`) | `3` |

`exitCodeForVerification` returns `0` for any other status, including a missing
`verification` object, so **exit code 0 is not by itself proof of a verified
answer** — read `verification.status`.

A **failed terminal state** has its own code since issue #661: a run that ends with
`termination.reason === "failed"` exits **`5`** (`exitCodeForRunFailure` in
`bin/cli.js`), which is a failure signal, not a verification outcome. Before #661
that run exited `1`, the same code as a usage error — so a scripted caller could
only tell "ran but unverified" (`4`) from "really failed" by reading the
`termination=failed` text on stdout. `aborted` runs and errors thrown before a run
starts (usage errors, a missing session) still exit `1`; `5` never overlaps `2` /
`3` / `4`.

### Mechanism precedence and mutual exclusion

Within one round, exactly one mechanism gets to decide, in this order
(`judge_done` at `src/loop/orchestrator.js`, `decideRoundAction` (`src/reflection/governor.js`) and
`decideWithEvaluation` (`src/reflection/governor.js`), `terminationReasonForAction` (`src/loop/termination.js:114`)):

1. **token-continuation boundary** — repeated `max_tokens` responses set
   `continuationExhausted`, which is the first test in both governance entry
   points — `decideRoundAction` (`src/reflection/governor.js`) and
   `decideWithEvaluation` (`src/reflection/governor.js`). Because
   `continuationExhausted` is checked before the `cap` mapping to
   `max_rounds_cap` (`terminationReasonForAction` in `src/loop/termination.js`), a `cap` stop caused by truncated output
   reports `continuation_exhausted`, never `max_rounds_cap`.
2. **stall stop** — the stall branch of `decideRoundAction` (`src/reflection/governor.js`) — above the wrap-up and
   repeated-error nudges on purpose, so a low-priority nudge cannot starve a
   genuine loop into `max_rounds_cap`.
3. **wrapup declaration** — a `done:true` envelope suppresses continuation and
   raises `completionSignalDetected` (`src/loop/orchestrator.js`),
   which both produces the governance stop `completion` (`src/reflection/governor.js`)
   and makes `noToolRound` (`src/loop/orchestrator.js`) false. Declared
   completion and `no_tool` are therefore mutually exclusive.
4. **completion keyword fallback** — the same signal with no parseable envelope
   comes from `completion.signals` matching the final text
   the end-turn wrap-up block in `src/loop/orchestrator.js`), or from the LLM normalizer when an
   end-turn round produced no envelope at all **and the text is not empty**
   (the end-turn wrap-up block in `src/loop/orchestrator.js`, opt-in via `reflection.wrapupNormalize` /
   `ERIX_WRAPUP_NORMALIZE=1`).
5. **`no_tool` stop** — reachable only when nothing declared completion and the
   round produced no tool call (`noToolRound` (`src/loop/orchestrator.js`)).
6. **round judge end-turn evaluation** — `judge_done` is evaluated *before* the
   governor (`callRoundJudge` (`src/loop/judge-runner.js`)), so it outranks 2-5 in the round it fires; it requires
   `isEndTurn`, i.e. `stopReason === "end_turn"` with no tool use
   (`src/loop/orchestrator.js`). A tool round can therefore never produce
   `judge_done`, and a `max_tokens` round can never produce both `judge_done`
   and `continuation_exhausted` (the mapping prefers `judge_done` anyway — see
   `terminationReasonForAction` (`src/loop/termination.js`)).
   **Since issue #473 the stop has a precondition: `done:true` is not by itself
   a stop permit** — the engine also asks whether *this round's text is a
   declared deliverable*. The classification is the renderer's own and has one
   implementation (`deliverableKindOfBlock` / `roundDeliverableFacts` in
   `src/reflection/judge.js` — the same function `renderConversation` uses to
   label a block `### assistant` versus "internal self-talk, not factual
   evidence"), so the judge input and the stop gate cannot disagree about what
   counts as a deliverable. Two classes block the stop: **(a) no deliverable
   text** — zero non-empty `assistant` `text` blocks in the judged round, i.e.
   the only thing the judge could have read is `reasoning`, which the renderer
   itself declares inadmissible as evidence; **(b) self-reported incomplete** —
   the model's own wrap-up envelope says `done:false` (only when the wrap-up
   protocol is on). Self-report can **veto** a stop, never grant one, which is
   the same one-way rule the prompt states ("do not trust the model's own
   report"). The third class the prompt names — "still needs one more step" —
   needs no separate criterion: `isEndTurn` already excludes every round that
   carries a `tool_use`, so such a round never reaches this gate.
   A blocked verdict is **downgraded to one nudge, never rewritten**: `done`
   and `confidence` are left untouched (issue #473 explicitly forbids touching
   the judge's scoring model or threshold), the loop continues with a control
   message naming the reason, and the run can still reach `judge_done` on the
   next round if that round really delivers. The downgrade is rationed to **one
   per run** (`JUDGE_DONE_GAP_NUDGE_LIMIT` in `src/loop/orchestrator.js`); once
   the quota is spent the pre-#473 behaviour returns, including the issue #467
   forced wrap-up, so "a `judge_done` run never ends with an empty body" is
   preserved rather than traded away. The same classification is fed **into**
   the judge prompt (the `facts` argument of `buildJudgePrompt`: block counts,
   character counts, `stop_reason`, plus a rule that binds "zero deliverable
   blocks" to `done:false`), so the model-side verdict and the machine-side gate
   read one set of facts; a caller that omits `facts` gets a byte-identical
   prompt to the one it had before. Observability follows the real decision: in
   a downgraded round the `onJudge` record reports `action: "nudge"` instead of
   `judge_done` (it used to claim the run stopped while the run continued).
   **Issue #865 (#862 fix B) widened that one classification by a fourth cell — it did not add a
   fourth gate.** A `text` block whose body is a **textualized tool call** (the upstream encoded
   the call into `content`, so that round genuinely looks like "no `tool_use` + `end_turn` +
   non-empty text") classifies as `textualized_tool_call` rather than `deliverable_text`, and
   `roundDeliverableFacts` (`src/reflection/judge.js`) keeps it out of `deliverableBlocks` /
   `deliverableChars` / `latestDeliverable` while counting it in the **additive** key
   `textualizedBlocks` (assistant blocks only — the same role rule as `deliverableBlocks`, which
   is what makes `deliverableBlocks + textualizedBlocks` equal the pre-#865 `deliverableBlocks`).
   The gate gained **no** new branch: `judgeDoneBlocker` (`src/reflection/judge.js`) still reads
   `hasDeliverable` and nothing else, so a round whose only assistant text is marker soup now
   reads as case (a) — **one nudge first; the round reaches `judge_done` only after that quota is
   spent**. Letting it through afterwards is deliberate (an unlimited downgrade burns every
   remaining round on one criterion), and the nudge text names the block count and the label,
   because "you wrote nothing" would point the model the wrong way — it did write text, only not
   a deliverable. `renderConversation` (`src/reflection/judge.js`) still renders such a block,
   under the neutral label `TEXTUALIZED_TOOL_CALL_LABEL` (`src/reflection/judge.js`): the judge
   has to see it to know why nothing was delivered, and the label claims neither a failure nor a
   conclusion (no new `termination.reason` value, no new terminal state). **What did not move**
   is the half a host would otherwise have to re-learn: a block of that shape on the **user** side
   still occupies the "first user text = the task" slot (a task brief is allowed to mention a raw
   `<invoke`), a marker quoted inside a fenced code block or `inline code` is not a hit at all —
   the test is `textualizedToolCallField` (`src/loop/final-text-shape.js`) verbatim, `stripCode`
   included — and plain `end_turn` finalization is untouched, so `termination.reason` /
   `rounds` / `usage` / `verification` and `result.finalTextShape` (fix A) keep their shapes.
   Observability and prompts stay additive on the same test: the judge prompt gains the extra
   clause only when the count is non-zero, and `judgeDoneBlocker` keeps its #473 wording
   byte-for-byte for a caller whose `facts` object predates the key.
   Measured before/after (fake provider + fake judge pinned at `done:true / 0.85`, 5 runs per
   scenario): a leaking final round went from mean 2 rounds / 0 nudges to 3 rounds / 5 nudges, and a run
   that then really delivered
   went from "final text was still the markers in 5/5 runs" to 0/5, while the normal-delivery
   scenario did not move one cell.
7. **post-stop verification** — after a stop reason exists, forced wrap-up may
   add one more provider call. Eligibility is a **state, not a whitelist of
   reasons** (issue #475): the three non-continuable reasons
   (`max_rounds_cap` / `stall` / `continuation_exhausted`) keep the stricter
   truncation test below, while every other reason — `judge_done` (issue #467),
   `end_turn` and `no_tool` (issue #475), and any reason a later release adds —
   is eligible on one test only: the whole run wrote not a single character.
   A new reason is therefore covered by construction; nobody has to "append a
   row to the whitelist" again. Those three keep the stricter test, which is
   what decides them: the call fires only when `hasFinalDraft`
   (`src/loop/termination.js`) is false, i.e. only when the run would otherwise
   end with no terminal text (the forced wrap-up lives in
   `forceFinalIfNeeded` (`src/loop/termination.js`)). Once that call
   returns, `finalGuard` may accept, skip,
   revise, or fail. A `revise` verdict is not terminal: it injects a user
   message and governance starts over for that round
   (`appendEngineMessagesToTranscript` (`src/loop/orchestrator.js`)). Revision retries are bounded by
   `finalGuardMaxRetries` (default 2, `budgetRounds` at `src/loop/orchestrator.js`),
   and the guard's own timeout defaults to 30 s
   (`budgetRounds` at `src/loop/orchestrator.js`).
   **Coverage is not safety (issue #475 §2)**: `FINAL_GUARD_TERMINATION_REASONS`
   (`src/loop/termination.js`) already contains `end_turn` and `no_tool`,
   so a host that wires a `finalGuard` has always run it on those two reasons.
   If the guard judges by the deliverable, a silent run gets caught; if it is a
   rubber stamp (`finalText.trim() !== ""`), it certifies that silent run as
   `verified`. Reading "the guard covers those reasons" as "those reasons are
   safe" is the error this clause exists to prevent.
   The wrap-up text is **payload-only** (issue #467): it reaches the host through
   `result.finalText`, plus one extra journal row written by
   `appendEngineMessagesToTranscript` (`src/loop/orchestrator.js`) whose
   `roundKey` is **shared** with the last round record — only `dedupKey`
   distinguishes the two — and it never reaches the host through an event:
   `forced_final` carries only `{type, round, reason}` and `run_outcome` carries
   no `finalText`. A host that renders from events alone therefore still shows the
   judge card last, even after issue #467. And since an `accept` verdict must never
   rest on `finalText` being non-empty (see `S6a`), a host-side acceptance decision
   has to read `termination.forcedFinal`.
   If that single wrap-up request still produces no body (blank counts as empty), the
   engine does **not** ask again (issue #476): `result.finalText` is then a fixed
   engine-generated placeholder — the constant `FORCED_FINAL_FALLBACK_TEXT`
   (`src/loop/termination.js`), which only states the fact that the wrap-up produced
   no text — and `result.finalTextFallback` is `true`, so a host can tell an engine
   fallback from model prose without matching strings. The placeholder is applied
   **after** `finalGuard` (it never enters the guard payload or a `deliverables`
   `check`), so it cannot improve `verification` (`skipped` without a guard,
   `unverified` when the guard did not pass), and it is never written into
   `messages` / the transcript: those keep exactly what the model produced.
   A third shape of "the final text is not a conclusion" is reported but **not** rewritten
   (issue #862): when the final text matches the shared textualized-tool-call marker set,
   `result.finalTextShape` is `{ textualizedToolCall: true, marker }` — the run still ends
   `end_turn`, because refusing to finalize such a text was never this key's decision (issue #865
   took the *stop permit* away from it, not the finalization: see step 6 of the round chain).
   Absence of the key is the negative answer; it is never `false`.
8. **`fail()` classification** — any throw at any point replaces all of the
   above with `aborted` (signal set) or `failed` / `persistence_failed`
   (`fail` (`src/loop/orchestrator.js`)).

**Mid-run "goal achieved" advisory — `reflection.judgeDoneAdvisory` (issue #322).**
A transparent interception audit that returns `done: true` with
`confidence >= 0.7` currently only reaches a human: `directionHintText`
(`src/loop/reflection.js`) emits text for `off_track` alone, so that `reason`
never entered a later provider request. With the sub-key enabled (default
`false`), the verdict additionally feeds the opinion back to the **main model**
as one synthetic `user` text message, built by `judgeDoneAdvisoryText`
(`src/loop/reflection.js`), offered through the single-slot
`offerJudgeDoneAdvisory` (`src/loop/run-snapshot-executor.js`) and delivered by
`flushJudgeDoneAdvisory` (`src/loop/orchestrator.js`) at both flush points
(normal round and resume — one policy, one slot). Host-visible guarantees:

- the message carries `meta.source: "judge-control"`, so `renderConversation`
  (`src/reflection/judge.js`) keeps excluding it — the model reads it, the judge
  never reads its own opinion back. No new marker value was introduced and the
  exclusion predicate is unchanged;
- it is an **opinion**: no tool call is blocked, no round is stopped early, and
  nothing is written into `tool_result`. `termination`, the `tool_result` fact
  chain, usage and the tool-execution count are identical with the switch on or
  off; finishing leftover work after an "achieved" verdict stays legitimate;
- **one slot, not a queue**: repeated "achieved" verdicts inside one round
  overwrite the pending text instead of appending, so there is no per-round cap,
  no merge counter and no per-transcript quota — and it deliberately does not
  join the direction-hint FIFO or its two-per-round merge;
- the judge's `reason` is truncated to 200 characters and the whole advisory to
  400 (`JUDGE_DONE_ADVISORY_REASON_LIMIT` / `JUDGE_DONE_ADVISORY_LIMIT`,
  `src/loop/reflection.js`); the wording states the claim is **未独立核验** (not
  independently verified) and asks for a delivery summary with no new work, or
  only the necessary missing items — it never says 已核验/已验证;
- the same sub-key also gates the neutral `uncertain` wording in
  `directionHintText` (`src/loop/reflection.js`): off, an `uncertain` verdict
  still produces no direction-hint text and the provider request sequence stays
  byte-for-byte identical to a run without the option; on, `uncertain` stops
  being phrased as "your route may be off, consider another approach", which
  invited needlessly trying more routes. `off_track` wording and injection
  timing do not change in either case;
- a non-boolean value throws `TypeError: reflection.judgeDoneAdvisory must be a
  boolean` at startup, and no extra judge call is made;
- known gap (deliberately not fixed here): the pending advisory is not part of
  the run snapshot, so a resume before the first flush drops it.

## Reflection decision parsing (issue #305)

`parseReflectionDecision`（`src/loop/reflection.js`）turns one reflection model
answer into the decision object the governor acts on. It is a host-visible API:
the engine re-exports it from the package root（`src/index.js`）and from
`src/loop/orchestrator.js`, while the engine itself never calls it.

**JSON extraction is a top-level balanced scan**, not a greedy regex. The scan
lives in one shared place — `jsonCandidates`（`src/text/json-candidates.js`）,
extracted verbatim from the wrap-up parser (`tryParseWrapupJson`,
`src/reflection/wrapup.js`), which keeps its previous behavior word for word —
so the two model-JSON parsers in this package no longer disagree about where an
object ends. The scan is string- and escape-aware, yields **only** objects whose
brace depth returns to zero, and yields **nothing** for an object left unclosed.

| Field | Value | When the model omitted it |
|---|---|---|
| `progress` | finite number from `progress` | `undefined` |
| `stalled` | `true` only for a literal `stalled: true` | `false` |
| `continueFlag` | `true` only for a literal `continue: true` | `false` |
| `stallPattern` / `reason` / `plan` | `String(...)` of the field | `""` |
| `via` | `"json"` or `"prose_fallback"` | always present |

`via` names the **source** of the values, not a schema verdict: `"json"` means
the values came from a parsable top-level object, `"prose_fallback"` means they
came from keyword matching over the whole text. Every one of the six fields is
optional, so a half-populated object such as `{"progress":3}` is a legal
decision and stays on the `"json"` path. One deliberate exception: when a
top-level object parses but carries **none** of
`progress`/`stalled`/`continue`/`stallPattern`/`reason`/`plan`, there is nothing
to carry over and the result is reported as `"prose_fallback"`.

Before this fix the extraction was the greedy `/{[\s\S]*}/`, so a trailing
sentence containing a brace pair (a `{plan}` placeholder in prose, a fenced
answer followed by a remark, or two sibling objects) produced one
non-parsable blob; `JSON.parse` threw, and the keyword fallback ran over the
whole text **including the JSON itself** — which matched the key names and
silently inverted the booleans the model had just written
(`"continue": false` came back as `continueFlag: true`).

Two neighbors are **intentionally unchanged**: the fallback's `reason`
truncation stays `value.slice(0, 200)` (UTF-16 code units), even though
`truncate`（`src/reflection/judge.js`）counts code points with `Array.from` —
unifying them would change a host-visible value; and the round judge
（`parseJudgeDecision`，`src/reflection/judge.js`）still scans from **every** `{`, so an
unclosed outer object still yields its inner fragment. Issue #307 only moved that scan
into `parseModelJson`（`src/text/parse-model-json.js`）as its `topOnly: false` profile —
behavior word for word identical — and issue #309 owns changing the verdict itself.

## Unified model-JSON entry point `parseModelJson` (issue #307)

`parseModelJson`（`src/text/parse-model-json.js`）is the single public way this package
digs a JSON object out of model text. Before it, four places did that job with four
different answers to "where does the object end"; two of them (the reflection parser and
the round judge) are now served by this one entry point. It is exported from the package
root（`src/index.js`）and is covered by `engineApiContract`.

```js
import { parseModelJson } from "erix-agent";

// parseModelJson(text, { topOnly = true, requireKeys = null } = {}) ->
//   { ok: true, value, via: "json", candidates } | { ok: false, error, candidates }
const hit = parseModelJson('reasoning {"done":true,"confidence":1} trailing prose');
if (hit.ok) {
  // hit.value — the direct JSON.parse output (field validation stays with the caller),
  // hit.via — the literal "json", hit.candidates — every balanced slice, in order of appearance
} else {
  // hit.error — "no_candidate" | "unparsable" | "shape_mismatch"; there is no `value` key here
}

const unparsable = parseModelJson('{"a":,}');
const shapeMismatch = parseModelJson('{"confidence":0.5}', { requireKeys: ["done"] });
const noCandidate = parseModelJson('{"a":1');   // unclosed outer object: no candidate, no repair

if (hit.ok !== true || hit.via !== "json" || hit.value.done !== true) throw new Error("example input must hit");
if (unparsable.error !== "unparsable" || shapeMismatch.error !== "shape_mismatch"
  || noCandidate.error !== "no_candidate") throw new Error("the three failure kinds must stay distinguishable");
if ("value" in unparsable || "value" in shapeMismatch || "value" in noCandidate) {
  throw new Error("a miss carries no value key, not even value: undefined");
}
```

The failure is a **three-way** verdict, because the three causes need three host
reactions (send the model a different prompt / accept that it never answered in JSON /
ask for the missing field):

| `error` | when it fires |
|---|---|
| `no_candidate` | the scan produced nothing — prose only, or braces that never balance |
| `unparsable` | candidates exist but every `JSON.parse` threw (e.g. `{"a":,}`) |
| `shape_mismatch` | something parsed, but no candidate satisfies `requireKeys` |

**There is no repair.** No closing brace is appended, no trailing comma is dropped, no
value is rewritten: a candidate that does not parse simply loses (the "normalizers may
only carry things across" charter in this document). A failure result carries **no**
`value` key — not `value: undefined` — so `if (!result.ok)` really leaves you holding
nothing, and a failed parse can't be mistaken for "the model answered with an empty object".

`candidates` is always the **complete** scan output in order of appearance (losing
candidates included), so a caller can re-run its own stricter per-candidate validator on
it — that is exactly how `parseJudgeDecision`（`src/reflection/judge.js`）keeps its
behavior while no longer owning a scanner.

**Two profiles, still one file.** `topOnly` defaults to `true`: only objects whose brace
depth returns to zero are candidates, and an unclosed outer object yields nothing.
`topOnly: false` scans from **every** `{`, so an unclosed outer object yields its inner
fragment first; that profile exists only so `parseJudgeDecision`（`src/reflection/judge.js`）
can share the scan with **zero** behavior change (issue #309 owns changing that verdict).

`requireKeys` is any-of key **presence** — a candidate passes if it holds at least one of
the listed keys — and it never looks at value types. That is the same division of labour
as `jsonCandidates`（`src/text/json-candidates.js`）: the scan is shared, the verdict is the
caller's. An empty array or `null` means "no shape check".

Where the four sites went, and why:

| site | verdict | reason |
|---|---|---|
| `parseReflectionDecision`（`src/loop/reflection.js`） | **migrated** (default profile + `requireKeys` = the six decision keys) | behavior is word-for-word what issue #306 shipped; the differential test compares it against a copy of that implementation over the known shapes plus 3000 deterministic random inputs |
| `parseJudgeDecision`（`src/reflection/judge.js`） | scanner replaced by the entry point with `topOnly: false`; **its own candidate loop stays** | judge must skip a parseable-but-invalid candidate (`done` not a literal boolean, `confidence` outside [0,1]) and try the next one; the entry point returns a single `value`, so using it as the verdict would turn "skip this candidate" into "the whole parse failed" |
| `tryParseWrapupJson`（`src/reflection/wrapup.js`） | **not migrated**, still calls `jsonCandidates` directly | its guard is stricter than key presence (`done` must be a literal boolean; `action`/`note` sends the object back to the inline-L1 path) and it must also skip-and-continue. Skipping is load-bearing: `{"done":"true"}{"done":true}` has to return the second object. The inner `{"done":…}` must not bypass that mandatory-done guard（issue #30 follow-up）, which is why the scan stays top-level-only here |
| `extractL0Facts`（`src/reflection/l0.js`）、`parseFoldSummaryMatch`（`src/compact/fold-statistical.js`） | **out of scope** | neither is "find JSON in model prose": L0 lifts a `<erix-summary>` tag out of model prose — note that the engine does **not** ask the model to emit it (issue #465: `parseL1Summary` is read-side only, there is no prompt-injection site anywhere in `src/`, so a host that neither injects nor instructs always lands on `summary: "missing"`), and the fold summary reads a `导航记录：{…}` line the **engine itself** wrote, failing closed to `undefined`. Dropping the tag / the line anchor would widen what they accept — a behavior change, not a deduplication |

## `response_format` is a passthrough, not a grammar guarantee (issue #308)

The engine **forwards** `response_format`; it does not implement constrained decoding. The value
comes from the request, then the slot defaults, then `providerOptions`, and
`applyProviderPayloadOptions`（`src/providers/payload.js`）writes it into the JSON body verbatim.
Nothing downstream inspects the schema: the schema itself is not validated, no second request
carries a corrected one, and no answer is retried because it did not conform. `response_format`
is also one of the `extraBody` reserved keys, so a host cannot smuggle a second one past the
engine (see "Provider request injection (issue #181)").

**A 200 does not mean the endpoint constrained anything.** Whether the field is honoured as a
grammar / JSON-schema constraint is a property of the endpoint — the model, the serving stack,
and whether reasoning is on. Measured upstream behaviour differs per model: one endpoint answers
a `json_schema` request with HTTP 400, another answers 200 — and the 200 alone does not tell you
which of those two things the endpoint actually did with the schema. A green run is therefore
evidence that the model produced something, never evidence that decoding was constrained.

**There is no signal in this package that separates the two cases — said plainly: none.** No
event, no round-record field, no usage counter and no termination field reports whether the
constraint was applied. What a host can observe, and why none of it answers the question:

| observable | where a host reads it | why it cannot answer "was decoding constrained?" |
|---|---|---|
| the assistant text | `record.response.content` / `record.textPreview` from `onRound`, `result.messages`, `result.finalText` | constrained and unconstrained decoding both produce text; only checking the text against the schema tells you whether it conforms, and a conforming text is also what an unconstrained model can emit |
| `stopReason` | `record.response.stopReason` (canonical `end_turn` / `tool_use` / `max_tokens`; OpenAI `finish_reason` is mapped by `normalizeOpenAIStopReason`) | an honoured schema and an ignored one both end as `end_turn`; `max_tokens` reports a cut answer, not the presence of a grammar |
| `termination.errorCode` | `result.termination` on a failed run | a 4xx rejection is classified by `classifyHttpError`（`src/providers/errors.js`）, which says the endpoint refused the *request*; a 200 that ignored the schema stays indistinguishable from a 200 that obeyed it |
| token usage | `onUsage` / `record.usage` / `result.usage` | upstreams report no "grammar constraint" counter; the numbers look the same either way |
| `onEvent` | every event type this engine emits | the vocabulary has no member about output format — do not wait for one, and do not add one to make this section look better |

**How a host checks one endpoint: a negative probe, run outside the engine.** "It returned 200"
is not the check. Send the schema you intend to rely on **together with** a prompt that invites
prose, then read the observables above:

1. **the request is rejected with 4xx** — that endpoint does not support this `response_format`
   at all; the run fails and `termination.errorCode` carries the classification;
2. **the request succeeds and the text does not satisfy the schema** — the endpoint accepted the
   field and did not constrain decoding: treat it as unconstrained, whatever the status code;
3. **the request succeeds and the text satisfies the schema** — consistent with a constraint,
   still not proof of one. Repeat the probe **with the reasoning / thinking shape this package's
   judge and reflection calls use** (`thinking` / `reasoning` / `enable_thinking` /
   `chat_template_kwargs`): serving stacks with a reasoning parser have been observed to drop the
   grammar constraint once reasoning is on (vllm/vllm #43388, #44012), and that is exactly the
   shape a run whose verdicts matter uses.

Judging the text is a host-side call, and the package ships both verdicts a host needs:
`parseModelJson`（`src/text/parse-model-json.js`）with `requireKeys` returns the synchronous
three-state answer (`no_candidate` / `unparsable` / `shape_mismatch`), and
`normalizeModelJson`（`src/normalization/parse-model-json.js`）returns the repairing asynchronous
one. Keep the result per model × endpoint × date in the host's own record: this repository
**hardcodes no model name** (model names come from the host's configuration or an explicit
instruction), so it cannot and does not ship a capability table.

**What this section does not do.** Per-model capability detection — probing each model once,
storing the verdict, and choosing a route from it (constrained ⇒ fewer fallbacks; unconstrained
⇒ the strict `parseModelJson` path) — is a separate ticket. This one only makes the promise
honest: the engine forwards the field, the endpoint decides, and no part of this package claims
otherwise. No event, no provider behaviour and no passthrough semantic changed here.

## Model-output normalization with an optional fallback: `normalizeModelJson` (issue #406)

`normalizeModelJson`（`src/normalization/parse-model-json.js`）is the **asynchronous**
sibling of `parseModelJson`（`src/text/parse-model-json.js`）. It exists because hosts were
each digging JSON out of model output themselves, and every dialect — a fenced block, a
trailing comma, single quotes, Python literals, a truncated answer — got a different
answer from a different implementation.

**It does not replace `parseModelJson`, and the two must not be merged into one function.**
One is synchronous and repairs nothing; the other is asynchronous and repairs structure,
with an optional model call at the end. A host that `await`s both would get a value from
one and a `Promise` from the other, and every existing `parseModelJson` caller would
silently change behaviour if the two were collapsed.

| | `parseModelJson`（`src/text/parse-model-json.js`） | `normalizeModelJson`（`src/normalization/parse-model-json.js`） |
|---|---|---|
| layer | L0, strict | L1 deterministic repair + gate + optional L2 fallback |
| sync | **synchronous** | **asynchronous** (always returns a `Promise`) |
| repairs | **never** | structure only — a value's bytes are preserved |
| model call | never | only when `llm: true`, candidates exist, **and** every deterministic candidate lost |
| result | `{ ok, value, via, candidates }` / `{ ok: false, error, candidates }` | `{ ok, value, repaired?, llmUsed?, dropped? }` / `{ ok: false, error, llmUsed? }` |

The failure kinds keep the **same three names**, but the mappings are not interchangeable —
a host must branch on the right one:

| `error` | `normalizeModelJson` | `parseModelJson` |
|---|---|---|
| `no_candidate` | empty input, or truncated input — **any** candidate is truncation-shaped (the completion rule can rewrite it) | nothing scanned out (prose only, or braces that never balance) |
| `unparsable` | candidates exist but every one threw — **prose lands here**, because the whole text is itself a candidate | candidates exist but every `JSON.parse` threw |
| `shape_mismatch` | something parsed, but no candidate passed `validate` | something parsed, but no candidate satisfied `requireKeys` |

A **fourth** verdict, `truncated`, exists only on the asynchronous entry: it is the optional model
call's answer being cut off by the token limit (issue #637), and the deterministic path can never
produce it — see the L2 paragraph in the normalization section below.

Two divergences are disclosed here rather than papered over, because a host that reads either
of them as "the same answer as `parseModelJson`" will mis-branch.

**① `parseModelJson` can only ever return an object.** Its scan looks for balanced
**objects**, and its value check drops anything else (`src/text/parse-model-json.js` skips a
parsed array or non-object), so a top-level array or scalar is never a candidate: `[1,2]`,
`123`, `"hello"`, `null` and `true` all come back `no_candidate` there, while this entry
returns `ok` with that value — and **no** `repaired` key, because nothing was rewritten.
Read `no_candidate` from this entry as exactly the two cases in the table above, never as
"there is no JSON here".

**② Truncation the completion rule cannot fix is a class, not a single shape.** For every
shape in that class `parseModelJson` says `no_candidate` (the braces never balance, so its
scan yields nothing) while this entry says `unparsable` (the candidate set reuses that scan,
and none of the candidates it yields can be completed — completion requires the completed
text to `JSON.parse`). Measured on this branch:

- prose **before** the fragment — `前言 {"a":1`;
- prose **after** it — `{"a":1 以上是结果。`;
- the fragment is **not an object** — `前言 [1,2` (L0's scan only yields objects, so no
  candidate survives);
- prose after a truncation **inside a fence** — a `json` fence whose body is
  `{"a":1 以上是结果。` (the fence body is the whole rest of the block, prose included);
- the #406 scenario, a truncated **tool-argument** string whose value carries a **raw
  newline** — `{"tool":"readFile","args":{"path":"a<newline>以上`: completion would have to
  repair an illegal character, not just close a brace, so the text is not even
  truncation-shaped.

The last row has an edge worth naming: the same text with the newline written as the
**two-character JSON escape** `\n` (`{"tool":"readFile","args":{"path":"a\n以上`) *is*
truncation-shaped, completes to a parseable object, and is `no_candidate` on **both**
entries. The divergence is about a raw newline byte, not about the tool-argument shape.

Both entries are saying "there is no JSON here"; they count the attempts differently. This
is a **class** of shapes — any truncation the completion rule cannot turn into parseable
JSON — not one special case, and `test/normalization/parse-model-json.test.js` pins it with a
case per row.

**Provenance is `repaired`, and the key appears only when the text really changed.**
`repaired: { rule, trusted }`: `rule` is the ids of the rules that actually fired, in
application order, joined with `+`; `trusted` is `true` only when every one of them is an
engine rule. A rule the host injected through `repair.inject` always yields
`trusted: false` — the engine cannot prove byte preservation for someone else's rule. A
parseable input therefore carries **no** `repaired` key at all (not `repaired: null`).

**The gate is always judged against the candidate's original bytes.** `validate` is called
as `validate(value, source)`, where `source` is the **original slice of the input** — never
the repaired text. This is the load-bearing invariant of the whole layer: a repair that
rewrites a value (say `http\.request` → `http.request`) would otherwise pass a
`source.includes(value)` check against text the caller never saw, which is a silently
fabricated value. A **completed** candidate is under the same rule: the gate receives the
**pre-completion** original (`{"a":` for the input `{"a":`), not the completed `{"a":null}` —
otherwise a completion rule could fabricate a string value and every verbatim check would
wave it through. The second argument is additive: a one-argument `validate` still works, but
it has given up the ability to prove the value was not rewritten.

One limit on the `source.includes(value)` recipe, and it is the #406 main scenario (tool
arguments carry **code strings with `\n`**): that literal comparison only holds for string
values that contain **no JSON escape**. A value the model wrote as `"line1\nline2"`,
`"tab\there"` or `"quote\"inside"` arrives at `validate` **decoded** (`\n` is a real newline),
so the raw slice never contains it and a naive `includes` rejects a perfectly good value as
`shape_mismatch`. For those values compare after decoding both sides — parse the slice
(`JSON.parse(source)`) and compare the values, or compare against `JSON.stringify(value)`
without its outer quotes — instead of doing a byte-for-byte search on the raw text.

**Candidates** are the whole input, every fenced block (including the remaining body of an
**unclosed** fence), and every top-level balanced object L0's scan finds — in that order,
each tried independently and then gated; the first candidate that parses **and** passes the
gate wins. **Order is load-bearing**: fences are tried **before** L0's scan, so a fenced
object that appears later in the text outranks an earlier top-level object — `{"a":1}`
followed by a `json` fence containing `{"b":2}` yields `{"b":2}` here while
`parseModelJson` yields `{"a":1}`.
The third tier reuses L0's scan — `jsonCandidates`（`src/text/json-candidates.js`） — and
exists because of design decision D1 ("call L0, do not copy the scan"): with only the whole
input plus fences, this entry would be **weaker** than the L0 it claims to wrap. Each shape
pinned in the test file is a case where the whole input and every fence body fail to parse,
so the only candidate that can win is the one L0's scan contributes
(`好的，结果如下：{"done":true}`, `{"done":true} 以上是结果。`, `{"a":1}}extra{`,
`前言 {"outer":{"done":true}} 后语`, a `~~~json` fence). With `repair.truncateCompletion`
on, each candidate's completed form is appended as an **extra** candidate at the end.
Completion is **chained with the rule table** (the enabled rules first, `truncation` last),
which is what makes it actually rescue: a plain truncation, a truncation inside a fence
(closed **or unclosed**), and a truncation combined with a structural defect
(`{"a":"x\.y"` ⇒ `invalid-escape` doubles the escape, then the brace is closed) — and the
provenance names every rule that fired (`invalid-escape+truncation`). It does **not** rescue
a truncation it cannot fix (the class in the `no_candidate` note above), and it is off by
default so a complete input never gains a `truncation` provenance.

```js
import { normalizeModelJson } from "erix-agent";

// normalizeModelJson(rawText, { validate?, provider?, slot?, llm?, thinking?, maxTokens?, signal?, repair?, schema? })
//   -> Promise<{ ok: true, value, repaired?: {rule, trusted}, llmUsed?: true, dropped? }
//             | { ok: false, error: "no_candidate" | "unparsable" | "shape_mismatch" | "truncated", stopReason?: string, llmUsed?: true }>
const clean = await normalizeModelJson('{"done":true}');
if (clean.ok !== true || clean.repaired !== undefined) throw new Error("a parseable input is not repaired");

const repaired = await normalizeModelJson('{"done":true,}');
if (repaired.repaired.rule !== "trailing-comma" || repaired.repaired.trusted !== true) {
  throw new Error("provenance must name the rule and whether the engine trusts it");
}

// The gate's second argument is the candidate's ORIGINAL bytes, never the repaired text.
const raw = '{"path":"a\\.b"}';
const injected = { id: "host-unescape", apply: (text) => text.replace("a\\.b", "a.b") };
const gated = await normalizeModelJson(raw, {
  repair: { inject: [injected] },
  validate: (value, source) => ({ ok: source.includes(value.path) }),
});
if (gated.ok !== false || gated.error !== "shape_mismatch") {
  throw new Error("a value the original text does not contain must be rejected");
}

// Truncated input: the same verdict as the synchronous entry unless completion is opted in.
const truncated = await normalizeModelJson('{"outer":{"done":true}');
if (truncated.error !== "no_candidate") throw new Error("truncation is not repaired by default");
const completed = await normalizeModelJson('{"outer":{"done":true}', { repair: { truncateCompletion: true } });
if (completed.repaired.rule !== "truncation") throw new Error("opting in must be visible in provenance");

// issue #637: a token-limit cut is its own verdict, not "garbage" — branch on it, do not give up on the fallback.
const cutting = { async chat() { return { content: [{ type: "text", text: '{"strategy' }], stopReason: "max_tokens" }; } };
const cut = await normalizeModelJson("raw text", { provider: cutting, llm: true });
if (cut.error !== "truncated" || cut.stopReason !== "max_tokens") throw new Error("a truncated answer must be its own verdict");
```

The optional model call (L2) is the **only** thing here that ever spends money, and
`llm: true` is its only switch: it fires only after every deterministic candidate lost, and
**never** when the candidate set is empty (an empty or whitespace-only input makes zero
requests — there is no original text to hand the model). The
request always carries `reasoning_effort` pinned to a non-thinking value (normalizing text
is not a reasoning task), and its answer still has to pass the same `validate` gate — L2
output that fails the gate is `shape_mismatch`, never a silent accept.

**A truncated L2 answer is its own verdict, not "garbage" (issue #637).** The normalizer
reads the provider's stop reason off the L2 response — `stopReasonOf`
（`src/normalization/parse-model-json.js`）takes the canonical `stopReason` first and falls back to the
raw `stop_reason` / `finish_reason` spellings — and when it is `max_tokens` or `length` **and**
the answer produced no JSON value, the miss is `error: "truncated"` with the raw value on
`stopReason`, instead of `unparsable` / `no_candidate`. That distinction is the whole point:
"the budget was too small" (raise `maxTokens`, or decouple the output contract from the
input length — the #419 shape, where the normalizer is asked to echo the original text, so
the answer is about as long as the input and a tight budget truncates it structurally) is a
different fix from "the model is babbling" (stop relying on the fallback). Two precedences
are load-bearing and pinned by tests: a **hit** still wins (`ok: true` — a value that parses
and passes the gate is a value, truncating stop reason or not), and so does
`shape_mismatch` (the answer parsed but failed `validate`; a bigger budget does not explain
a wrong shape, so truncation only upgrades the two verdicts that produced no JSON value at
all). No second request is issued to guess the missing bytes — the one-request, no-retry
rule in the next subsection is unchanged, and what to do about it is the host's call. When
no stop reason is available (a plain string answer, or a host stub that omits the field) the
normalizer does **not** claim truncation: an unknown stop reason is unknown, and the three
original verdicts apply unchanged.

`loadModelSlot` / `createProviderForSlot`（`src/config/slot-provider.js`）exist so a host can
obtain the provider L2 needs without writing its own config reader: the first reads
`slots.default` and validates the required fields (`config_missing` / `config_invalid`), the
second flattens a slot into an OpenAI-compatible provider.

#### Cost of the optional call

Each call makes **at most one request and never retries**: `llm: true` buys one attempt at
normalizing the text, and a second request is never issued — not on a parse failure, not on
a gate rejection, not on a malformed answer. Nothing here imposes a cost ceiling: no
default `maxTokens` is invented (omit it and the provider's own default applies), and there
is no timeout knob on the option surface — the only timeout is the one the `slot` path
pins, `DEFAULT_PROVIDER_TIMEOUT_MS`（`src/config/slot-provider.js`）= 300 s of hard
wall-clock time per request. The `slot` route also means **reading the disk**: it starts
with `loadModelSlot`, which reads and validates the config file before any request is built
— so a host that takes that route in a hot path pays for file I/O on every call. Finally, a
provider that throws **propagates the exception** out of `normalizeModelJson`; it is not
folded into the three failure states (nor into `truncated`). Wrap the call if the host needs
a cost or failure ceiling of its own.

#### The engine's wrap-up normalization uses this entry (issue #406 B2-b)

The loop's own end-of-turn normalization — the fallback that fires on an `end_turn` round
with no tool use and no parseable envelope, opt-in via `reflection.wrapupNormalize` /
`ERIX_WRAPUP_NORMALIZE=1` — no longer builds a private request. It calls
`normalizeWrapupText` in `src/reflection/wrapup.js`, which delegates to `normalizeModelJson`
with `thinking: "none"` and the envelope shape as the `schema` example; the public
`normalizeWrapupWithLlm` is a thin shell over the same function. One implementation means
one prompt, one gate, one non-thinking value and one failure fact for both callers. Five
consequences are host-observable:

- **One prompt, less context.** The old inline prompt (task brief, round count,
  `JSON.stringify(text)`) and the old wrap-up-specific prompt are gone. The surviving
  request is this entry's generic "normalize the raw text" prompt plus the envelope shape
  example, so the normalizer sees the raw text and the shape — **not** the task brief or
  the round count. **This is a quality risk, stated as a risk:** the only remaining cue for
  `done` is the shape example (whose `done` is `false`), because the old inline rule ("a clear
  conclusion / the artifact is ready ⇒ `done=true`; stopped or gave up ⇒ judge whether the output is
  decidable") was deleted with that prompt, and **no test pins `done` under the unified prompt**.
- **The gate is shared, and it judges the agent's own text.** Every `findings` value must
  occur verbatim in the agent's original text; entries that do not are dropped **silently at this
  entry** — the `dropped` list is only visible one level down, on the return value of
  `normalizeModelJson` / `wrapupGate`, never on the wrap-up return value — instead of rejecting the whole envelope. The check never uses the
  normalizer's own answer as the source — that would let the normalizer certify its own
  rewrites. The public entry now applies this gate too; before B2-b it accepted a rewritten
  value (e.g. `gold-4173` for an agent text that said `gold-417`) with no check at all.
- **Deterministic repair can answer without a request.** Shapes the L1 rules can fix — a
  trailing comma, a doubled illegal escape — are normalized with **zero** model calls, and
  their string values keep their original bytes. Before B2-b those shapes went to the
  model.
- **Empty or whitespace-only agent text makes zero requests.** The candidate set is empty,
  so this entry does not spend a call (see the L2 section above). The loop then takes its
  ordinary no-tool path and the final text stays exactly what the model produced
  (possibly empty). Before B2-b the inline path sent one request even for empty text.
- **Failures are structured.** The entry returns `{ ok: false, error }`; the loop still
  turns the normalization switch off for the rest of the run after the first failure (the
  same semantics as before — it is not retried every round), and a provider that throws
  still degrades through the loop's catch. `normalizeWrapupWithLlm` returns `null` for a
  failed normalization and still propagates evaluator exceptions.

Because the public entry is the same function, these consequences apply to it too: an
input that is already a parseable envelope, or one the L1 rules can repair, comes back
**without a model call**, and empty/whitespace-only input returns `null` without a request
(it used to send one). The normalizer's own answer also goes through the same L1 rules
(`{"done":true,}` used to count as a failure and switch normalization off for the run; it
is now repaired).

`summary` and `output` are prose for the user, not declared facts, so they are **not**
verbatim-checked; only `findings` is.

## Reusable normalization primitives

## Reusable normalization primitives

Hosts that provide their own OpenAI-compatible transport can import these
helpers from the package root. They perform no I/O or model calls:

| Export | Signature | Semantics |
|---|---|---|
| `normalizeOpenAIUsage` | `(usage) -> canonical usage \| undefined` | `null`/`undefined` return `undefined`; any other input returns an object mapping `prompt_tokens`/`completion_tokens` to `input_tokens`/`output_tokens` when present (so `{}`, an array, or a string yields `{}`). Canonical aliases are **not** accepted. |
| `normalizeOpenAIStopReason` | `(reason, fallback = "unknown") -> string` | Maps `stop`, `tool_calls`/`function_call`, and `length` to canonical stop reasons; unknown values pass through. |
| `parseOpenAIToolArguments` | `(rawArguments) -> any` | Parses JSON, uses `{}` when absent, and returns malformed values under `_truncatedArguments` and `_raw`. Since issue #409 it runs the same L0-then-L1 path as the engine's tool loop (invalid escapes are doubled, never deleted), so a payload that is repairable now comes back as a parsed object; a payload that still fails keeps the legacy `_truncatedArguments`/`_raw` shape byte for byte. The verdict itself is not on this return value — it rides on the `tool_use` block as `erix.argumentsParseError`. |
| `createOpenAIStreamAccumulator` | `() -> accumulator` | Accumulates indexed or legacy streamed tool-call fragments; `getToolUseBlocks()` returns canonical tool-use blocks. |

`createOpenAIStreamAccumulator().addToolCallDelta()` accepts an OpenAI delta
or `{ index, id, name, argumentsDelta }`, while
`addFunctionCallDelta()` accepts a legacy `function_call` delta. The malformed
argument behavior is intentionally the same as the library's canonical
response conversion.

## Final-answer verification

Before consuming a `runToolLoop` result, the host must inspect
`verification.status`:

| Status | Contract |
|---|---|
| `verified` | The only status the loop uses for a final answer accepted by the configured guard. |
| `skipped` | There was nothing the guard could compare, or the guard was not enabled. **This does not mean that the answer is correct** and must not be rewritten as `verified`. The CLI exits with code 4, so "not checked" is distinguishable from `verified` (exit code 0). |
| `unverified` | The required provenance check was not satisfied. The CLI exits with code 2; the host must not consume the result as a successful result. |
| `error` | The guard threw, returned an invalid decision, or timed out. The CLI exits with code 3; the host must not consume the result as a verified fact. |

`finalGuard` is opt-in in both `runToolLoop` and the CLI. Omitting it from
`runToolLoop` produces `status: "skipped"` with `reason: "no_final_guard"`.
The CLI enables it with `--final-guard` or `ERIX_FINAL_GUARD=1`; it is disabled
by default, and `--no-final-guard` is a compatibility no-op. The default
`finalGuardTimeoutMs` is 30000; non-positive values use that default. The
verification exit codes above describe verification outcomes only; ordinary
provider, tool, or loop failures follow the normal failure path.

`verification.metrics` is the guard's **decision counter**, not a second verdict:
`metrics.verified` counts guard calls that returned `accept`, so a run stopped by
`max_rounds_cap` with an `accept` verdict reads `metrics.verified: 1` while
`verification.status` stays `unverified` (`reason: "non_continuable"`,
`termination.reason: "final_guard_unverified"`) — the counter says "a verdict was
rendered", the status says "nothing was accepted". To decide whether an answer was
accepted, read `verification.status` **only**; `metrics` is observability and must never
be read as a status.

The loop calls a configured guard before stopping for
`end_turn`, `no_tool`, `judge_done`, `max_rounds_cap`, `stall`,
or `continuation_exhausted`. The guard receives
`finalText`, `findings`, `messages`, `round`, `rounds`, `signal`, and
`termination`. `findings` is the completion envelope's declared
`label -> exact value` map; it is the authoritative carrier for verifiable
claims, and `finalText` is not parsed for them. `{ action: "accept" }` permits normal
termination. `{ action: "skip", reason }` terminates with `skipped`. A
`{ action: "revise", message }` decision is injected as a separate user text
message and the loop continues, up to `finalGuardMaxRetries` revision retries
(default 2). If revision is still required at the limit, the loop keeps the
last `finalText`, sets `verification.status` to `unverified`, and terminates
with `termination.reason === "final_guard_unverified"` (fail-closed).

The non-continuable stop reasons `max_rounds_cap`, `stall`, and
`continuation_exhausted` cannot become verified merely
because a guard returns `accept`; they degrade to
`final_guard_unverified`. A guard exception, invalid decision, or timeout is
fail-open with respect to loop availability: the original termination reason is
preserved, but `verification.status` is `error` and the result is never
`verified`. Each guard outcome emits an `onEvent` event with
`type: "final_guard"` and an `action` of `accept`, `skip`, `revise`,
`degraded`, or `error`. The terminal status the host derives from those outcomes is
`unverified_error` for an unverified result, `guard_error` for a guard error,
and `succeeded` otherwise.

#### Budget-type stops: the opt-in guard bridge — `finalGuardExtend` (issue #386 slice 3)

`finalGuardExtend: boolean`, **default `false`** — written `config.guard.finalGuardExtend` since 0.28.0
(the flat spelling is rejected on the spot; see the `guard` group's version policy above). Absent or
`false`, every budget-type stop
behaves byte-for-byte as described above. With `finalGuardExtend: true`, a `revise` verdict on
a **budget-type** stop buys **at most one** extra round through the engine's *existing*
mid-run extension mechanism — `extensionAllowed` (`src/reflection/governor.js`), applied by
`applyGovernorExtension` (`src/loop/orchestrator.js`): the same counters, the same
`meta.source: "judge-control"` user message — instead of degrading. All four conditions must
hold:

| Condition | Detail |
|---|---|
| stop reason ∈ `{max_rounds_cap, continuation_exhausted}` | **`stall` is never extended** — a stall *is* "no progress", so granting it rounds only burns budget. The set is `FINAL_GUARD_EXTENDABLE_REASONS` (`src/loop/termination.js`); `FINAL_GUARD_NON_CONTINUABLE_REASONS` and every `termination.reason` value are unchanged |
| `finalGuardExtend === true` | host opt-in; `null` / numbers / strings throw `TypeError` (a `"false"` string must never switch it on) |
| guard verdict is `revise` | `accept`, `skip`, and guard errors never extend — the bridge only serves "the guard knows what is missing" |
| `extensionAllowed` **and** the budget gate | the same counters the mid-run extension reads (`extensionCount < reflection.maxExtensions && effectiveMaxRounds < reflection.maxRoundsCap`), plus: refuse when the last real API input already exceeded `context.budgetTokens` (`isApiInputOverBudget` (`src/loop/budget.js`)), or when the per-round aggregate output budget already archived/stubbed a tool result in this run (`src/loop/aggregate-budget.js`). Extending an over-budget run would tear the budget promise |

Cost and observability:

- **one extension per run** (`governorState.guardExtensionUsed`), independent of the
  governor's own extension quota — the guard never gets a second "go more" budget;
- the quota is **persisted in run state** (`deterministic.guardExtension.used`,
  `src/run-state.js`, restored by `src/loop/resume-manager.js`) and is **not reset by
  resume**: "run → crash → resume" must not mint a fresh quota every time. Older states
  without the field read as "not used";
- new event `{ type: "final_guard_extend", round, from_max_rounds, to_max_rounds, guard_extension: true }`,
  and `verification.metrics.guard_extensions: 1` — **only** when a bridge actually ran. A run
  that never opts in (or opts in and never bridges) keeps today's `verification` /
  `metrics` byte for byte;
- the extension happens **after** the forced wrap-up of the stop that triggered it, so a
  bridged run's `termination` may carry `forcedFinal: true` even when it ends `end_turn`
  (the forced wrap-up did run; the run then continued). The bridge never rewrites
  `termination.reason` values and never introduces a new stop reason.
- if that stop left a **pending `tool_use`** on the last assistant message — the forced wrap-up
  round answered with a tool call instead of text — the bridge first closes it with an
  engine-written `tool_result` (`is_error: true`, content is
  `PENDING_TOOL_RESULT_TEXT` (`src/loop/pending-tool-result.js`), starting with the `[erix]` marker)
  and only then injects the control text (issue #393). The injected user message must never
  split a `tool_use` from its result, or the library's own message validator throws locally
  with `invalid_messages` **before a single request leaves the process** (measured 2026-10-22:
  zero HTTP; a stricter upstream answers 400 for this shape, while a lenient OpenAI-compatible
  relay answers 200 and lets the model invent the outcome), and the host receives `termination: failed`. That `tool_result` reports a
  fact ("this call never ran"), so the call itself is **not** executed; a tail whose `tool_use`
  ids cannot be read is not repairable and is **not** extended — the run degrades exactly as
  without the bridge.
- **the same repair runs before every engine-written control message, not only on the bridge**
  (issue #394). Two other injection points had the same hole: the **forced wrap-up**
  (`forceFinalIfNeeded` (`src/loop/termination.js`), whose `【强制收尾】` instruction used to be
  pushed *before* validating the message order) and the **`revise` continuation message**
  (`applyGovernorExtension` (`src/loop/orchestrator.js`) covers the extension path; the
  post-stop `revise` message is the sibling). All three now call one shared implementation,
  `answerPendingTailToolUses` (`src/loop/pending-tool-result.js`), which reuses the pairing
  criterion `pendingTrailingToolUses` (`src/messages/rounds.js`) and the single result builder
  `buildToolResultFact` (`src/tool-fact.js`). So a run whose last assistant message carries an
  unanswered `tool_use` — a **truncated tool-call round**: the provider answered
  `max_tokens` / `finish_reason: "length"` with a `tool_calls` / `tool_use` block, and the
  continuation budget ran out — now reaches its real terminal state instead of
  `failed` / `invalid_messages`. **Behaviour change:** such a run used to be rejected with
  `termination: { reason: "failed", errorCode: "invalid_messages" }` (CLI exit code **1**) and
  **lost its final text**; it now ends `continuation_exhausted` with `finalText` populated (CLI
  exit code **4** when no `finalGuard` is configured, because `verification` is still
  `skipped` / `no_final_guard`), plus one extra engine-written `tool_result` and one
  `:control:` transcript row. That `tool_result` again only states a fact — the call is **not**
  executed, and the model may re-issue it; a tail whose `tool_use` ids cannot be read is **not**
  settled, so the run reports `invalid_messages` exactly as before. A host that treats
  `failed` (or exit code 1) as "retryable" must re-read those runs: they now finish.

The engine has no separate "delivery authentication" or "completion
authentication" layer. It reports facts such as rounds, tools, file calls,
archives, termination, and verification. Whether the task is complete,
whether the deliverable meets its requirements, and whether it may proceed
automatically downstream remain decisions for the host, test system, or human
review.

### The `finalGuard` payload: 7 contract keys plus 15 additive facts (issue #386)

`callFinalGuard` (`src/loop/termination.js`) assembles the payload. The seven keys listed
above (`finalText`, `findings`, `messages`, `round`, `rounds`, `signal`, `termination`) are
the original contract: their names, types, **order**, and values are unchanged. Fifteen
**additive** keys follow them. Each one is written only when the engine can actually read
that fact — absence is the "not probed / not provided" signal, and it is never faked with
`null`, `0`, `""`, or `{}`:

| Key | Type | Meaning | Bound |
|---|---|---|---|
| `cwd` | string | the `cwd` the host passed to `runToolLoop`, verbatim | none — the engine never interprets it (no `chdir`, no existence check, no path joins) |
| `runId` | string | the `runId` the host passed, verbatim | none |
| `filesWritten` | `[{ path, round }]` | write-tool calls recorded in the run's timeline ledger | **last 50** entries; older ones are dropped and `filesWrittenTruncated: true` is set |
| `fileWrites` | `[{ path, round, tool, via? }]` | the run's write ledger (issue #388): write-tool calls with the **raw** `tool_use.input[pathKey]` value, plus — issue #711 — targets **parsed out of `exec` commands** (`heredoc` / `redirect` / `tee` / `sed -i`), which carry `tool: "exec"` and `via`. Absolute paths, safe to `stat()` | **last 50** entries (`FILE_LEDGER_LIMIT`, the same constant the engine's ledger uses); older ones are dropped and `fileWritesTruncated: true` is set |
| `execWriteCount` | number | issue #711: how many `exec` **commands** carried a write shape (heredoc / `>` / `>>` / `tee` / `sed -i`). Counts even when the target could not be parsed — it says "there was writing here and I do not know all of it" | absent when 0 |
| `execWriteUnresolvedCount` | number | issue #711 (blocker ④): of those write shapes, how many **targets never made it into the ledger** (target unresolvable / structure unreadable / command unexecutable / came from an opaque wrapper such as `bash -c '… > …'`). For an opaque wrapper it counts the write shapes seen **inside** the payload (occurrences of `>` / `>>` / `<<` / `tee` / `sed -i`, capped at 32), so it is a **lower bound** — "at least this many went unparsed", not an exact target count. It is the sole trigger for `fileWritesBlindToExec`, and a count of unparsed targets is more diagnosable than a bare boolean | absent when 0 |
| `fileWritesBlindToExec` | `true` | issue #711: `execWriteUnresolvedCount > 0` ⇒ the ledger is incomplete for `exec` in this run. It no longer looks at whether any `exec`-sourced entry exists — a mixed command like `echo a > known && echo b > "$OUT"` has a known entry yet still raises this flag. A finer flag than `fileWritesBlind` (that one only fires on an empty ledger) | absent otherwise |
| `fileWritesBlind` | `true` | the engine's `toolStats` Map recorded at least one `exec` call and the `fileWrites` ledger is empty; an empty ledger does **not** mean no files were written | absent otherwise; persisted as `deterministic.fileWritesBlind` |
| `toolStats` | `{ [toolName]: { calls, failures } }` | the run's tool counters, as a **plain object** (`JSON.stringify(new Map())` is `{}`, so a raw `Map` would reach you empty) | **top 40** tool names by `calls`; `toolStatsTruncated: true` |
| `taskBrief` | string | the brief `resolveTaskBrief` (`src/loop/task-brief.js`) produced for this run — the same text the judge and wrap-up see | 2000 code points; `taskBriefTruncated: true` |
| `selfReport` | `{ done, summary, output, findings }` | the model's **last normalized** wrap-up envelope (the LLM-normalized copy when normalization ran; never re-parsed from prose) | `summary` and `output` 2000 code points each; `selfReportSummaryTruncated` / `selfReportOutputTruncated` |
| `usage` | `{ input_tokens, output_tokens, cacheRead?, cacheWrite? }` | run-cumulative usage, the same object the result carries | none |
| `elapsedMs` | number | wall-clock milliseconds since the loop started | none |
| `attempt` | number | which guard call this is, **1-based and monotonic** across `revise` retries | none |
| `guardBudget` | number | the `finalGuardMaxRetries` in force for this run | none |

Four properties of this surface are worth stating explicitly, because they are the ones a
host is most likely to get wrong:

- **`selfReport.findings` is the same object as `findings`.** There is no path where
  `findings` has a value while `selfReport` lacks the key: the builder injects the payload's
  own `findings` into `selfReport`, so the two can never diverge. When the envelope declared
  nothing, **neither** carries the key.
- **`filesWritten[].path` is a summarized argument, not a canonical path.** It comes from the
  judge timeline (`summarizeArgument`（`src/reflection/judge.js`）), which caps it at 40 code
  points **without** a truncation marker. Treat it as a hint ("this run wrote something that
  starts like this") and verify against the filesystem, the tool results in `messages`, or
  `cwd`; do not use it as a join key. **Use `fileWrites[].path` when the answer must be exact**
  (issue #388): it is the raw input value, so `stat()`/`existsSync()` on it is meaningful,
  while the summary is not (a >40-code-point path is cut with no marker, and a criterion built
  on it rejects runs that already did the work). Since issue #711 the ledger also carries
  `exec`-sourced entries — those paths are **parsed from the command text** (never from a
  declaration), always absolute (relative ones are resolved against the run's `cwd`, and are
  **not** recorded when there is no `cwd` or the command `cd`s first), and a target the parser
  cannot pin down (variables, `$(…)`, globs, unreadable structure, or writing hidden inside an
  opaque wrapper like `bash -c '… > …'`) is **not guessed** — it only bumps `execWriteCount` and
  `execWriteUnresolvedCount`, and `fileWritesBlindToExec: true` says the ledger is blind to that
  shell for this run.
- **`filesWritten` and `toolStats` are always present in a `runToolLoop` run** (an empty
  array / empty object means "the run recorded nothing", which is itself a fact). `cwd`,
  `runId`, `taskBrief`, and `selfReport` are present only when there was something to report.
- **`fileWritesBlind` is only present when an `exec` call occurred and `fileWrites` is empty.**
  Its absence does not prove that no files were written; it means this specific blind-ledger
  condition was not observed. Issue #711 added the finer trio: `execWriteCount` (how many `exec`
  commands wrote something), `execWriteUnresolvedCount` (how many of those write targets never
  made it into the ledger) and `fileWritesBlindToExec` (that unresolved count > 0 — it fires even
  when a mixed command left a known entry behind, because the unresolved half is still unknown).
  Read the three together before concluding "this run wrote nothing": an empty ledger plus
  `execWriteCount: 3` is **not** the same fact as an empty ledger with neither key.
  30-round × 4 KB-tool-output scenario offline: `messages` is 257,618 bytes, the additive
  keys are 4,789 bytes — **1.86%** (2,242 B before `fileWrites` was added in issue #388),
  against a budget of < 2%. A host can therefore log or
  queue the whole payload without a size panic, and a guard can read the facts instead of
  re-parsing the transcript (a small run's `messages` is 611 bytes; a real one is tens of
  KB to MB).

**The terminal `verification` also carries the guard's non-accept verdict (issue #648).**
`revise` used to leave nothing behind but `metrics.revised`, so a host could not tell "the guard
revised, but the retry or round budget ran out" from "the guard never ran". Every non-`accept`
verdict now writes one `guardVerdict` block onto the final `verification` object. It is additive:
an `accept`, or a run with no guard configured, does not gain the key.

| Field | Type | Meaning |
|---|---|---|
| `action` | `"revise"` \| `"skip"` \| `"error"` | the verdict, spelled exactly as the `final_guard` event spells it |
| `reason` | string | the reason category: `revise` is always `unverified`; `skip` carries the guard's own `reason`; `error` carries `timeout` or `error` |
| `attempt` | number | which guard call produced it (1-based, the same counter as the payload's `attempt`) |
| `message` | string | the guard's own revision text (`revise`) or the thrown error's message (`error`); absent for `skip`. Capped at 2000 code points; `messageTruncated: true` when cut |
| `failures` | `[{ name, detail? }]` | present only when the host declared `deliverables` and at least one failed: the same `{ name, detail? }` shape the payload's `deliverables` uses |

It records the **last** non-accept verdict, so `revise` → `accept` still leaves the revision evidence
in place. Read `verification.status` for the final outcome, never this block: `max_retries` /
`non_continuable` keep their existing meaning, and `guardVerdict` says what the guard said while the
status says what the engine did with it.

**Authority precondition: `verified` is only as strong as the guard's evidence.** An `accept`
must rest on an **independent fact** — a file on disk, a command's exit code, a store row —
never on `finalText` being non-empty. The probe pins the counter-example as a scenario
(`S6a`): a guard that accepts whenever `finalText.trim() !== ""` returns `verified` for a run
whose declared deliverable **does not exist**, while the identical lying script under a
disk-checking guard is caught at `attempt: 1` and remediated at `attempt: 2`. The trap now has
a second cell (`S6b`): the same rubber-stamp guard plus a declared `deliverables` criterion
returns `unverified` / `deliverables_failed` — the machine gate, not a better prompt, is what
zero model calls, so the trap is reproducible rather than folklore.

### Deliverable checks: the host-declared machine gate (issue #386 slice 2)

`deliverables` lets the **host** declare what "delivered" means, while the **engine** owns
two things: *when* the declaration is checked, and *what a failure costs*. This is the
answer to the rubber-stamp problem — a guard that accepts whenever `finalText.trim() !== ""`
can no longer turn a missing deliverable into `verified`.

Option shape and validation (every violation throws `TypeError` **before** the run starts,
same convention as the other options):

```text
deliverables?: [
  { name: string (non-empty, unique within the run), check: (facts) => boolean | {ok, detail?} | Promise<…> },
  … at most 20 entries …
]
```

- `deliverables` is optional; at most **20** entries; `[]` is treated as **not declared**
  (zero criteria is no criteria, so it behaves exactly like omitting the option).
- `name` must be a non-empty string and unique within one run.
- `check(facts)` may be sync or async. `facts` is the **same object the guard is about to
  receive** — the `buildFinalGuardPayload` output described above, so at least `cwd`,
  `fileWrites`, `filesWritten`, `toolStats`, `taskBrief`, `selfReport`, `findings`,
  `finalText`, `attempt`, `rounds`. It never contains `deliverables` itself (no
  self-reference).

Two fail-closed rules, fixed by contract — a broken or hanging criterion must **block**, not
pass:

| `check` outcome | Recorded result |
|---|---|
| returns `true` | `{ ok: true }` |
| returns `false` | `{ ok: false }` |
| returns `{ ok: boolean, detail? }` | carried over verbatim |
| returns anything else (a string, a number, `{ ok: "yes" }`, `undefined`) | `{ ok: false, detail: "invalid_result" }` |
| throws | `{ ok: false, detail: "threw" }` |
| runs longer than `finalGuardTimeoutMs` | `{ ok: false, detail: "timeout" }` |

The timeout reuses `finalGuardTimeoutMs` — there is **no** separate `deliverablesTimeoutMs`
knob, and the timer is per criterion (one slow criterion cannot make the next one look slow).

**Timing: checks run before *every* guard call**, not once per run. A `revise` decision is
therefore followed by a fresh computation on the next `attempt`, so a model that actually
remediates reaches `verified` and one that only re-words its claim does not.

Results reach both surfaces, and only when the host declared something:

- payload: `deliverables: [{ name, ok, detail? }]` plus `deliverablesAllPassed: boolean`.
  The guard sees them, so a well-written guard can weigh machine evidence instead of prose.
- `verification.metrics`: `deliverables_checked` / `deliverables_failed`, cumulative across
  guard calls, next to the existing `verified` / `skipped` / `revised` / `unverified` /
  `guard_error` counters (whose meaning is unchanged), plus `deliverables_machine_only`, which
  appears **only** when the criteria alone produced a `verified` (guard `skip`, issue #392).

The gate itself — the ruling this option exists for. It holds under **every** guard verdict, not
only `accept` (issue #392): `skip` means "this guard could not check", never "the deliverable
was not delivered", so the machine verdict outranks it in both directions.

| Deliverable result | Guard verdict | `verification.status` |
|---|---|---|
| all passed | `accept` | `verified` — as before, plus the two counters |
| **any failed** | `accept` | **`unverified`, `reason: "deliverables_failed"`** — machine evidence outranks the guard |
| **any failed** | `skip` | **`unverified`, `reason: "deliverables_failed"`** — evidence outranks "I could not check" |
| **all passed** | `skip` | **`verified`, `reason: "machine_only"`** — the machine criterion *is* the acceptance, and it is labelled as such |
| **any failed** | guard error / timeout | **`unverified`, `reason: "deliverables_failed"`** — a decided "no" beats an unknown |
| all passed | guard error / timeout | **`error` — deliberately not upgraded** (see the boundaries below) |
| any failed | `revise` | `verification.status` unchanged from today (retries exhaust into `unverified`, `non_continuable` on budget stops); `verification.guardVerdict.failures` names the failed criteria (issue #648) |
| not declared | any | **byte-for-byte unchanged**: no payload key, no metric key, no event field |

#### The `judge_done` gap round (issue #435)

`judge_done` is the cheapest way out of the loop, and it used to be the one place where a
machine verdict changed nothing but a label: the criteria were checked (they always were —
`judge_done` is in the guard's reason set) and a failure downgraded `verification` to
`unverified` / `deliverables_failed`, but `deliverablesAllPassed` had **no reader in the
control flow**, so the run finished anyway. Measured on the run axis, `judge_done`'s
precision was **77%** with a median confidence of **1.00** — confidently wrong.

**Behaviour change, and it is breaking for hosts that declare `deliverables`.** When all of
the following hold, the run gets **one more round** instead of stopping:

1. the stop reason is `judge_done`;
2. the guard's verdict for this attempt is `accept`;
3. at least one declared criterion failed (`deliverablesAllPassed === false`).

The engine then injects one `judge-control` user message naming the failed criteria (their
`name` and the `detail` your `check` returned — the engine never interprets a criterion), and
the loop continues. If the model actually fixes the deliverable, the next attempt recomputes
the criteria and can reach `verified`; if it does not, the run ends exactly as before
(`judge_done` with `unverified` / `deliverables_failed`).

Four bounds, all reused rather than invented:

- **One per run.** The gap round shares the `guardExtensionUsed` quota with the
  budget-stop bridge (issue #386 slice 3), so a run can claim at most one extra round in
  total, whichever mechanism asks first. The quota is persisted in run state, so a crash +
  resume does not mint a second one. Without a bound the measured shape was "judge says done
  forever + criteria fail forever ⇒ every remaining round is spent" (4 rounds → 8 provider
  calls, ending `final_guard_unverified` / `non_continuable`).
- **The governor's own extension gate** (`extensionAllowed`) and the **budget gate**
  (`guardExtensionBudgetAllows`: context budget + aggregate output budget) apply verbatim.
- **`skip` and `error` never trigger it.** "Nobody checked" is not "the deliverable is
  missing"; those two cells keep their existing `unverified` / `error` outcomes.
- **Undeclared criteria ⇒ byte-for-byte unchanged**: no extra round, no extra request, no new
  metric key.

What a host observes: a `type: "final_guard_extend"` event with `guard_extension: false`,
`reason: "deliverables_failed"` and `deliverables_failed: <n>` (the same event name as the
guard bridge — it is the same "the engine granted another round" fact, and the two triggers
stay distinguishable), and `verification.metrics.deliverable_gap_rounds` (**present only**
when a gap round actually happened).

#### The budget-stop gap round (issue #436)

`judge_done` was not the only stop where the machine verdict had no reader. The **budget stops**
are the other half, and they are the ones a run hits when it worked the answer out and then ran out
of room to write it down: the loop is cut by `max_rounds_cap` (or by `continuation_exhausted`), the
criteria are checked, they fail, and the run ends with a label and nothing on disk. #435 wired one
stop; this change wires the **same** landing action to `FINAL_GUARD_EXTENDABLE_REASONS` on **both**
exits — the governor's stop branch in `src/loop/orchestrator.js` and the out-of-loop forced final.
There is no second nudge: all three call sites run one closure, which reuses the same
`extensionAllowed` gate, the same budget gate and the same one-shot
`guardExtensionUsed` quota as the #386 bridge. So a run still claims at most one extra round,
whichever mechanism asks first, and a crash + resume cannot mint another one (the flag lives in run
state).

The three cells are the whole contract:

| machine evidence | stop reason | outcome |
| --- | --- | --- |
| `deliverablesAllPassed !== false` (no criteria declared, or all of them passed) | any | **byte-for-byte unchanged** — no extra round, no extra request, no `deliverable_gap_rounds` key. A healthy run is not lectured |
| any criterion failed | `max_rounds_cap` / `continuation_exhausted` | **one** gap round: the engine injects one `judge-control` user message and the loop continues; if the model actually writes the deliverable, the next attempt recomputes the criteria and can reach `verified` |
| any criterion failed | anything outside that set (`stall` included) | **no gap round** — the run ends exactly as before (`final_guard_unverified` / `non_continuable`). A stall *is* "no progress", so handing it rounds only burns budget |

Three boundaries worth reading literally:

- **The trigger is the machine evidence, not the guard's opinion.** The gap round reads the same
  per-attempt `deliverablesAllPassed === false` fact #435 reads, so the `skip` / `error` cells still
  never trigger it ("nobody checked" is not "the deliverable is missing"), and a `revise` verdict
  keeps its own opt-in bridge — the two triggers do not replace each other.
- **`termination.reason` is still not rewritten.** The gap round adds a round; it does not rename
  the stop. A run that gets its deliverable written leaves through whatever exit it would have taken
  anyway (in the measured shape: `end_turn` with `verified`); one that does not ends exactly as
  before.
- **The instruction is the same sentence on every face.** The injected control text names the failed
  criteria (`name` + the `detail` your `check` returned) and starts with the one instruction the
  ticket names as missing: **write the conclusion into the deliverable path first** (`落盘优先` — write tools and read-only checks only, no new computation, and "I already
  did it" in prose does not count). The governor's wrap-up nudge says the same thing, because that
  nudge is the last tool-capable round before the wall: the failure shape in the ticket is a run
  that never got to write anything down, not a run that could not compute.

What a host observes: the same `type: "final_guard_extend"` event as #435, now with a `stop_reason`
field (`"judge_done"` / `"max_rounds_cap"` / `"continuation_exhausted"`) so the two faces stay
distinguishable, plus `verification.metrics.deliverable_gap_rounds` (**present only** when a gap
round actually happened).

#### Content criterion: `files_written_content_not_placeholder` (issue #435)

The engine owns **no** built-in criterion and never reads the disk (the division of labour
above). The gap that showed up on the run axis was on the **shipped** side: both factories in
`bin/final-guard.js` only asked `exists()`, so "the file is on disk" was read as "the
deliverable was delivered". In the measured 0-score runs that reached `judge_done`, **7 of 8
had the files present and the content wrong**; a prompt experiment made it worse in a
specific way — with "create the deliverable skeleton first" in the system prompt, two runs
wrote a `TBD` skeleton in round 1 and never came back to fill it in.

`createContentDeliverableChecks()` adds one optional named criterion, exposed by the CLI as
`--require-deliverable-content` (off by default, counts toward the 20-criteria limit, and
requires `--final-guard` for the same reason every other criterion does):

- every path in `fileWrites` must exist, be readable, be **non-empty**, and not **consist
  solely of** `TBD` / `TODO` / `FIXME` / `<placeholder>` (case-insensitive; markdown
  decoration and trailing punctuation are ignored, so `## TODO` and a backtick-wrapped FIXME are caught);
- a body that **contains** but does not **equal** a placeholder **passes on purpose**
  (`TBD: fill in tomorrow` is ordinary prose). That reverse anchor is not politeness: a
  criterion that misfires on real content gets switched off by its host, and a switched-off
  gate is weaker than no gate;
- it does **not** claim the content is *correct*. A machine cannot judge semantics, and an
  answer that is wrong but not a placeholder still passes. Judging correctness needs your own
  `check` or an external scorer.

`reason: "machine_only"` is the one thing a host must read literally: it means **the engine
accepted the run on the host's own criteria**, *not* that the guard judged it. If your policy
requires the guard itself to have passed, treat `machine_only` as "my guard skipped — tighten
the criteria or the guard", because that is exactly what happened. The counter
`metrics.deliverables_machine_only` (present **only** in that cell) is the same fact in
aggregate form, and `metrics.verified` deliberately does **not** move there: it counts guard
`accept` verdicts, whose meaning is unchanged.

Because `machine_only` is `verified`, a CLI run that declares criteria and whose guard skips
exits **0** instead of **4** when the criteria pass, and **2** when they fail.

Before this change the two surfaces contradicted each other: a run whose criteria had already
**failed** still exited **4** ("nobody checked") and printed the plain `=== 终稿 ===` title,
while the run's own metrics recorded `deliverables_failed: 1` — the machine had decided, and
the exit code a CI job reads said it had not. The pair measured on this machine before the
fix is `4` / `4` (criteria passing / failing); after it, `0` / `2`.

**Hosts that do not declare `deliverables` are untouched.** Without the option there is no
machine verdict to outrank anything: a guard `skip` still yields
`{ status: "skipped", reason: <the guard's own skip reason> }`, the CLI still exits **4**, and
no payload key, metric key or event field appears. That is also the class the engine's own
asserts exit **4**; it must keep exiting 4, and it does.

Four boundaries are deliberate:

- **`termination.reason` is not rewritten.** The gate changes `verification` only; it
  introduces no new stop reason, and the existing `final_guard_unverified` path (retry
  limit, non-continuable degradation) is untouched. The one control-flow consequence the
  criteria do have is the `judge_done` gap round described below — it adds a round, it does
  not rename the stop.
- **A guard error plus passing criteria stays `error`.** A guard that throws or times out is
  an **infrastructure failure** (a broken callback, a dead dependency), and upgrading it to
  `verified: machine_only` would let one machine criterion paper over a run whose guard face
  never ran — the host would read "at least the machine checked it" while the failure it
  should fix stays hidden. The asymmetry is intentional: a failing criterion still wins
  (`unverified`), because "the machine says no" is a decided answer, while "the guard is
  broken" is not.
- **Non-continuable stops still check once.** For `max_rounds_cap`, `stall`, and
  `continuation_exhausted` the criteria run once and the result is recorded, and a `revise` stop
  keeps its existing `non_continuable` verdict. The gate adds a label, it does not invent a stop.
  The one control-flow consequence on this face is the **budget-stop gap round** (issue #436,
  below): when a criterion failed and the stop is one the engine is allowed to extend, the run gets
  one round to write the answer down before it degrades.
- **The event gains one field.** A `type: "final_guard"` event carries
  `deliverables_failed: <n>` (present only when criteria were declared) and, in the
  machine-only cell, `machine_only: true` — its `action` stays `"skip"` and its `reason` stays
  the guard's own skip reason, so a host can observe the gate without reading metrics. Every
  existing event field is unchanged.

Which path key to use in a criterion: `fileWrites[].path` is the raw
`tool_use.input[pathKey]` value (verbatim, safe to `stat()`), while `filesWritten[].path` is
the 40-code-point judge-timeline summary (a hint only — see the payload table above). A
criterion built on the summary will systematically reject runs that already did the work.

**The hosts that ship here expose *named* criteria, not predicates (issue #391).** The CLI
(`erix chat` / `erix repl`) has `--require-deliverable [<path>]`, and the pi extension has
`requireDeliverable: true` plus `deliverablePaths: string[]`. Both factories live in
`bin/final-guard.js` — `createDeliverableChecks` (`bin/final-guard.js`) produces
`files_written_exist`, and `createNamedDeliverableChecks` (`bin/final-guard.js`) produces one
criterion per declared path. Neither host accepts a host-supplied `check` function: a function cannot cross the extension/tool boundary safely
(pi serializes `details` and `structuredContent`, and the extension loader is not a data
channel), so the surface only chooses *which named criteria* run.

**Two semantics, both kept on purpose.** They answer different questions, so neither is a
refinement of the other:

| Declared as | Question it answers | Criterion | Model declares nothing |
|---|---|---|---|
| `requireDeliverable: true` (bare `--require-deliverable`) | "is everything **you said you wrote** still on disk?" | `createDeliverableChecks()` reads `fileWrites` | **passes** for an empty set; when `fileWritesBlind` is true it still passes but includes a visible `detail` degradation, because an empty ledger is not proof that no files were written |
| `deliverablePaths: [...]` (`--require-deliverable <path>`) | "are **the files this task demanded** on disk?" | `createNamedDeliverableChecks(paths)` reads the host's list | **fails** (the criterion never looks at what the model said) |

The boolean one is a "did not lie" criterion, not a "did the work" criterion: a run that
called **zero tools** declares no write paths, so the criterion passes and `verification`
becomes `verified` (measured in the issue #391 reply). "This task must deliver `report.md`"
can only be expressed by a named path. Conversely the named form cannot replace the boolean
one — an exploratory task does not know the file names up front, yet "don't claim you wrote A
and then lose A" still needs checking — so a host may declare both (they add up, and the
combined count is capped at `DELIVERABLES_LIMIT`).

Four consequences worth knowing:

- **Neither is standalone.** A criterion gates the guard's `accept`, and the engine runs
  criteria only when a `finalGuard` exists — so `--require-deliverable` without
  `--final-guard` (and `requireDeliverable` / `deliverablePaths` without
  `finalGuard: true`) is a **usage error**, not a silent no-op. In the CLI that combination
  changed from `exit 4` to `exit 1`.
- **`cwd` is the host's job.** A criterion that resolves a relative path against `cwd`
  receives `undefined` unless the host passed `config.run.cwd` (flat `cwd` was retired in #498 S3, A15); the engine never fills
  it in, never `chdir`s and never checks that it exists — the criterion then fails closed
  (`ok:false`), which is exactly the #391 symptom. `erix chat --cwd <dir>` (default: the
  process working directory) and `erix_run`'s required `cwd` parameter are that wiring.
  Absolute paths do not need `cwd`.
- **Criteria and the guard share one budget.** Both are bounded by `finalGuardTimeoutMs`,
  and the criteria run *before* the guard on every attempt, so a host that sizes its hard
  abort by "3 × timeout" must add one timeout per declared criterion (one criterion ⇒
  3 × (10s + 10s) = 60s with the pi extension's 10s; N criteria ⇒ 3 × (10s + N × 10s)).
- **Known limit of the boolean form.** `fileWrites[].path` is the raw path the model passed.
  If it was relative and the host's `cwd` differs from the process working directory, the
  existence check resolves against the process cwd and can false-negative. Use a named path
  when a specific file must be on disk.

### Host-side guard wiring and the deadline tail (issue #314)

The pi host extension (`examples/pi-extension/erix-run-core.js`) carries a
`finalGuard` switch. It is **off by default**: with the switch off, the
extension hands `runToolLoop` an options object without a `finalGuard` key at
all (not one holding `undefined`), so `verification` stays
`{ status: "skipped", reason: "no_final_guard" }` and `end_turn` remains a claim
rather than a proof. Pass `finalGuard: true` and the loop receives the callback
plus an **explicitly small** `finalGuardTimeoutMs` (`FINAL_GUARD_TIMEOUT_MS`,
10000) instead of relying on the engine default of 30000.

The timeout has to be explicit because of where the guard sits. The engine only
consults the run deadline at round boundaries (`remainingMs`（`src/loop/orchestrator.js`）); there is no deadline check between the stop
decision and the guard call. A host sitting on top of the loop also owns a hard
abort timer (`runErixRun`（`examples/pi-extension/erix-run-core.js`）). With the
engine default, one guard call plus up to `finalGuardMaxRetries` revisions can
wait `3 × 30000` ms *after* the host timer has already expired: the tokens are
spent and the verdict is aborted away. The extension therefore both lowers the
per-call budget (`FINAL_GUARD_TIMEOUT_MS`（`examples/pi-extension/erix-run-final-guard.js`）) and pushes its own hard abort later by
`FINAL_GUARD_WORST_CASE_MS`（`examples/pi-extension/erix-run-final-guard.js`） (= 3 × 10000 ms), leaving the
run deadline it hands to the engine untouched.

Worst case cost of enabling it: **up to 2 extra model round trips** (the engine
`finalGuardMaxRetries` default) plus **up to 3 guard waits** bounded by
`finalGuardTimeoutMs`. Costs land in the host payload as
`diagnostics.finalGuard` (calls / elapsed ms / `reviseRounds` / declared and
untraceable bases / derived-conclusion reminders), next to the compaction and
notes layers; the engine's own counters stay on `verification.metrics`
(`guardMetrics`（`src/loop/orchestrator.js`）). A host must not read its own
counters as the engine's, so both carry a `source` field.

The extension's predicate (`inspectFinalDraft`（`examples/pi-extension/erix-run-final-guard.js`）) is deliberately narrow: a
four-section terminal draft (`FINAL_DRAFT_SECTIONS`（`examples/pi-extension/erix-run-final-guard.js`）, also appended to the system
prompt only when the switch is on), plus **one** hard gate — every literal
declared under the base-section heading must appear verbatim in a
`tool_result` block of *this* run (`collectToolResultText`（`examples/pi-extension/erix-run-final-guard.js`）). Anything else
(ratios, percentages, "total" claims) is reported, never rejected. No branch
returns `accept` when a declared base cannot be traced: at the retry limit the
loop ends as `final_guard_unverified` with `verification.status` `unverified`
(`max_retries`), which is a pass for the fail-closed rule, not for the answer.

### NotesStore interface, scope, and write contract (0.12.0)

The `NotesStore` port has six required methods:

```text
write, read, list, complete, revoke, purge
```

`createBuiltinNotesTools` validates them at assembler creation time via
`assertNotesStore` — a store missing any method throws `TypeError` before the
first run starts, instead of silently falling back to an implicit file store.
`write`/`read` are the run-scope record read/write pair; `list` returns a
plain array of matching records; `complete` and `revoke` are the lifecycle
methods; `purge` is the maintenance method described in
[Notes maintenance scheduling](#notes-maintenance-scheduling-0120).

`list()` returns `NoteRecord[]`, not a page object:

```js
const records = await store.list({
  scope: "run",
  scopeRef,
  // optional:
  limit,    // only when given: clamped to a maximum of 200; omit = all matches
  filters,  // { state, tag, source, minRelevance }
  sort,     // "relevance" | "pinned_updated" (stable comparisons, no localeCompare)
});
```

Without `limit`, every matching record is returned — the internal consumers
(`complete`, and host-built cleanup loops) rely on that full-collection
semantics. There is
no cursor, no `cursor_stale` status, and no scope revision protocol: a
maintainer review of real usage (average ~2 notes per run, peak 9) judged
pagination and version anchoring YAGNI for 0.12.0 (ADR-018 D3 reversal). `purge` has no pagination protocol — one call scans and processes every
scope (see [Notes maintenance scheduling](#notes-maintenance-scheduling-0120)).

An explicit `limit` is validated, then clamped (`normalizeListRequest` (`src/store/notes-port.js`),
issue #183 item 5): a value that is not a positive safe integer — `0`, `-1`,
`1.5`, `NaN`, `2**53`, a string — throws `TypeError` before anything is read,
while any value above 200 is clamped down to 200 instead of erroring. The
contract suite now pins both halves against more than 200 stored records, so a
host that silently coerces `limit: 0` to `1`, or that returns 5000 records for
`limit: 5000`, goes red.

The file-backed `NotesStore` canonicalizes each `scopeRef` exactly at the
adapter boundary. Unsafe scope references such as `../escape`, absolute paths,
and encoded separators are mapped to a stable `run-h-...` directory; the same
canonical value is used for the directory and persisted `record.scopeRef`.
Hosts and skills must pass the original logical scope reference to the adapter,
not pre-canonicalize it. Existing directories whose scope reference is already
in canonical hashed form remain readable and participate in list, complete,
revoke, and purge operations.

The file adapter assumes one writer per scope/key. Concurrent read-modify-write
updates can lose one update and its superseded history (last-write-wins). This
one-writer rule is a property of **this adapter**, not of the port: a store that
rejects the losing side of a concurrent same-key write (compare-and-swap) is a
legal `NotesStore` implementation, and the shipped contract suite no longer
requires both concurrent writers to succeed — the last-write-wins assertion lives
in the file adapter's own test tree, and a compare-and-swap host registers the
optional `notesStoreCasContract` sub-suite instead (see
[Contract test suites](#contract-test-suites-issue-183)). Hosts that need
concurrent updates on the file adapter must serialize them at the host boundary;
the adapter does not add a lock or another concurrency mechanism. `revoke`
carries this one step further at the API level: an `expectedState` /
`expectedUpdatedAt` guard makes a revoke that raced with another writer return
`{ status: "unchanged" }` instead of overwriting a record it did not see.

What `revoke` promises is that the record **stops being observable** (issue #183
item 3, ruling B). After a `{ status: "found", revoked: 1 }` result a record must
no longer be readable as an active note: `read()` either returns a
`state: "revoked"` tombstone or returns `undefined` because the store deleted the
record outright, and both shapes are legal. What stays fixed is the guard
behaviour, not the storage form: a revoke against a key that is not there answers
`{ status: "missing", revoked: 0 }`, and a repeat revoke never counts a second
revocation (a tombstone store answers `unchanged`, a deleting store answers
`missing`). "A tombstone can never be revived" was never a current promise —
nothing in the engine consumes the `revoked` state, so a host that physically
deletes on revoke is not weaker, and no host may read "the row is still there"
as a guarantee.

Two scope topologies are legal and both are load-bearing (issue #183 item 7).
Interface-level multi-scope is a hard capability: every request carries its own
`scopeRef`, one store instance serves many scopes, and `purge` is the only method
that sweeps across them (it ignores `scopeRef`). Instance-level fixed scope is
equally legal: the official assembler `createBuiltinNotesTools` (`src/tools/notes.js`) binds one logical
run scope at creation time and every view reuses that
binding, so a host that
runs one store instance per tenant/expert against a shared multi-scope database
matches the upstream shape rather than deviating from it. To run the contract
suite against a fixed-scope host port, adapt at the factory: hand the suite a
factory that resolves the requested `scopeRef` to the instance bound to that
scope (create-on-demand is fine) instead of ignoring the field — assertions that
name two scopes (`other-run`, the canonicalized `run-h-...` forms) are exactly
the ones a factory that drops `scopeRef` will fail for the right reason.

Record time fields are normalized on every read: a record missing `updated_at`
falls back to `created_at`, and a record missing both gets the fixed
`1970-01-01T00:00:00.000Z` epoch (the adapter never fabricates "now" for a
record it did not write). `normalizeNoteRecord()` (exported from
`src/store/notes.js`) is the shared fallback used by the adapter read/list
exit and by the tool layer for injected stores.

### Notes tool registration

The canonical note tool implementation is `src/tools/notes.js`. A headless host
can call `createBuiltinNotesTools({ notesDir, notesStore, runId })` from the
package root or from `erix-agent/tools` (Tier 2 host integration). The factory
is a full assembler: it binds the logical run scope, the notes directory
(`notesDir` ?? `ERIX_NOTES_DIR` ?? `~/.erix/notes`), and a single `NotesStore`
instance at creation time, and every returned view reuses them while forcibly
overriding any caller-forged `__erix` injection. The returned object contains:

- `definitions` — the four `note_*` schemas;
- `resolveTools` — the registry schema-resolution view; hosts that need a
  `ToolProvider` shape (e.g. to aggregate several tool sets) build the duck-typed
  `{ listTools(sel) }` object themselves around `notes.definitions` — the package
  publishes no tool-provider factory;
- `executors(name, input, context)` — the registry positional view;
- `executeTool({id, name, input, context, signal})` — the structured view that
  matches the `runToolLoop` / run-snapshot-executor calling convention (the
  positional `executeTool(name, input, context)` form is retained for existing
  callers);
- `lifecycle` — a single completion hook (0.12.0). `onRunComplete` only
  calls `completeRun` (active → done) and returns `{ completed, errors }`.
  Completion errors are collected into the returned `errors[]` instead of
  throwing over the primary error. It accepts an optional
  `reportPersistenceFailure` reporter in its input
  (`onRunComplete({ reportPersistenceFailure })`); when injected, store
  failures during complete are reported through it exactly like tool
  execution failures. There is no `onRunStart` hook and no engine-side
  liveness: run start performs zero notes maintenance. Calling it with no
  arguments (as in the example below) keeps the previous behavior — failures
  surface only through the returned `errors[]` or the thrown error;
- `semanticStateProvider` — the ADR-015 fold-point notes directory (active
  only, max 20, pinned first then `updated_at` order, version echoing
  `state.stateVersion`). Its payload accepts an optional
  `reportPersistenceFailure`; when provided, a failed store list is reported
  through it (the provider still returns `undefined` in that case).

Typical wiring with an explicit try/finally:

```js
const notes = createBuiltinNotesTools({ runId, notesDir, notesStore });
try {
  return await runToolLoop({
    /* ... */
    tools: [...hostTools, ...notes.definitions],
    executeTool: async (execution) => {
      if (notesToolNames.has(execution.name)) {
        return notes.executeTool(execution);
      }
      return hostExecuteTool(execution);
    },
    semanticStateProvider: notes.semanticStateProvider,
  });
} finally {
  const { errors } = await notes.lifecycle.onRunComplete();
  for (const failure of errors) {
    hostReportCompletionError(failure.operation, failure.error);
  }
}
```

Notes write failures are reported through the engine's generic host-persistence
bridge (`context.reportPersistenceFailure`, `port: "notes"`); they are never
silently swallowed. The host remains responsible for choosing and injecting the
`NotesStore` and logical run scope.

Active orphan cleanup is entirely the host's: the engine has no liveness
knowledge. A host that wants to reclaim dead scopes' active notes builds the
three-line loop itself with the public primitives — `store.list({ filters:
{ state: "active" } })` + `store.revoke({ ..., expectedState, expectedUpdatedAt
})` — driven by the host's own knowledge of which scopes are alive (scheduler
state, process table, last heartbeat). The `expectedState` / `expectedUpdatedAt`
guards absorb the stale-read window between the host's list and revoke; a host
without such a loop never reclaims active orphans automatically (accumulation
is preferred over a wrongful kill).

**Note provenance is caller-reported metadata, not fact.** The `provenance`
fields on a note record other than `source` — `verified`, `toolUseId`, `round`
— are self-reported by the caller and can be forged; they must never be used as
an authorization input or as the basis of any guard. Ground truth about what
the run actually did is the `tool_result` text in the ledger (ADR-016) — never any
field on a note record. Since issue #1266 an over-limit result contributes only its
retained head plus the engine stub to that text, so a value that lived only in the
discarded tail is no longer verifiable from the ledger.

The CLI's bundled `skills/notes/skill.mjs` was retired in v0.11.0 (issue #61),
together with the assembler's alias keys: notes are delivered exclusively
through `createBuiltinNotesTools`, and `erix skills` no longer lists a bundled
notes skill (user/project skill discovery is unchanged). Legacy third-party
skill loaders should import `src/tools/notes.js` or the `erix-agent/tools`
subpath directly; the bundled notes shim's own `getSkillDefinition` export
(`getNotesSkillDefinition` on the `erix-agent/tools` subpath) was removed with
the shim — the generic skill loader still supports `getSkillDefinition()` for
third-party skills. It was never a second implementation or a portable standalone
copy; portable integrations should use the npm package entry point.

### File tool registration

The canonical file tool implementation is `src/tools/file-tools.js`. A headless
host can call `createFileTools({ cwd, paramErrorMode })` **only** from the
`erix-agent/tools` subpath: it is **not** exported from the package root (ADR-005
Layer Two — "it is not part of the main export"; `package.json` `exports` maps
only `.` / `./tools` / `./contract-tests`, no deep path), which is the Tier 2
host integration. The library ships no jail: the path boundary is **not** a
library capability. It resolves every path with `path.resolve(cwd, value)` — no
`realpath`, no containment — and makes no safety promise (ADR-009 keeps the cage
on the host side: container isolation / exec policy). The historical
`allowRead` / `allowWrite` predicates were removed in 0.35.0 (issue #1051): `exec`
lives in the CLI assembly layer and bypasses the library entirely (ADR-005), and a
symlink in the cwd pointing outside still reads an external file, so the predicates
could not install a real boundary. Passing `allowRead` / `allowWrite` now throws a
`TypeError`.

The returned object contains:

- `definitions` — the `readFile` / `tree` / `edit` / `writeFile` / `glob` /
  `sqlite_query` schemas (the count and names are asserted by the contract suite
  `fileToolsContract`, `test/contract/file-tools.js`; `glob` and `sqlite_query` were
  added in issue #261202-07, the three content-search tools were retired in the
  same release). Tool names and existing input fields (`offset`/`limit`/`path`/
  `pattern`/`glob`/`depth`) are unchanged, so registering this factory is a
  zero-migration change for a host that already shipped the CLI's copies; `glob`
  takes `pattern`/`path`/`exclude` and `sqlite_query` takes `path`/`sql`, both new
  in snake_case;
- `GREP_MAX_RESULTS_HARD_CAP` (**200**) is still exported from `erix-agent/tools`, but the library
  ships **no** content-search tool any more (ADR-023). It is the **shared hit cap for a
  host-implemented search tool**: cap that tool's `max_results` here so its output stays inside the
  budget the retired tools used. Changing it is a contract change, pinned by
  `test/docs-defaults-drift.test.js`;
- `executeTool({id, name, input, context, signal})` — the structured view that
  matches the `runToolLoop` / run-snapshot-executor calling convention (the
  positional `executeTool(name, input, context)` form is retained for existing
  callers). A `signal` carried at the top level is folded into
  `context.signal`; traversals yield to the event loop every 32 entries **only
  when a signal is present**, so the non-abortable path keeps its previous cost
  and behaviour;
- `executors(name, input, context)` — the registry positional view, used by the
  CLI, which assembles its own `exec` and `todo_*` tools next to it (ADR-005
  keeps "a tool that executes" out of the library).

**The path boundary is not a library capability** (issue #1051). The library does
no out-of-bounds check: it never rejects a path, so there is no per-entry skip,
no exclusion-account line for denied paths, and no "denied → error result, never
a throw" rule left to code against. The host isolates paths with its own runtime
environment's **filesystem view** (container / chroot / read-only mount / restricted cwd,
or its own file service; ADR-009) — an `exec` policy stops command execution only and
does **not** constrain which paths the file tools read or write. Passing `allowRead` /
`allowWrite` to `createFileTools` now throws a `TypeError` (the option was deleted
in 0.35.0). The check fires only when `allowRead` / `allowWrite` is not `undefined`: explicitly
passing `undefined` does **not** throw, `null` **does**, and any other unknown option is ignored.

**Marker literals are Experimental** (issue #188 three-tier classification, may
change in any minor release). Every "skipped / truncated / no-match" string — the
`[已跳过 …]` exclusion account, the `[另有 N 条未列出 …]` and
`[另有 N 个目录未展开 …]` tree markers,
`[共 N 行（文件 <size>），剩余 M 行；下一步：readFile 传 offset=K 继续]` (the `<size>` segment is
that file's real size rendered by `formatSize()` — issue #267 added it, because a line count on its own
cannot answer "will what is left fit in one more call"; inside one result it never sits next to a raw
byte count), and the
`（无命中）` no-match result — is produced by a single marker function inside
`src/tools/file-tools.js` (the executors pass semantic values, they never build
bracketed strings themselves), which is why the wording can move without touching
five call sites. A host that needs a stable signal must branch on the tool
result it receives, not on a marker substring.

**A truncation marker must name an executable way out** (issue #196 R1). Reporting
that something was cut is only half the job: search `metadata` goes to the transcript
but never onto the wire, so the marker text is the only channel the model can read,
and a marker without an exit leaves it guessing a number. Every read/search
truncation marker therefore ends with a `；下一步：<tool> 传 <参数>=<值>` clause
carrying **this call's** values — the `offset` to hand the next `readFile` after a
line-window or `max_bytes` cut, the truncated line's **line number plus file path**
for an over-wide line, and the continuation `offset` after a capped search. The tool
names a marker may use are limited to this module's own (`readFile` / `glob`):
`exec` belongs to the CLI assembly layer (`bin/tools.js`) and ADR-005 keeps
"executes something" out of the library, so naming it would hand the model a cheque
this library cannot cash — a tightening relative to the original issue text.
Two follow-up details (issue #196, second round): an over-wide line is reported even when
it never crossed a read block — a long line that fits inside one 64 KiB block is dropped
**whole** rather than half-returned, and the byte-cap `offset` is pinned to "the next
unread whole line", so following it walks straight past that line and its remainder is
unreachable; the two markers therefore appear in a fixed order (byte cap first, then the
clipped line's own line number / `offset` / path / file size) and the byte-cap wording
must not claim the content is complete.

**Byte quantities inside a result are human-readable** (issue #196 R2).
`formatSize()`, exported next to `toolMarker()` from `src/tools/file-tools.js`,
renders `B` / `KB` / `MB` / `GB` / `TB` on a 1024 base (`262144` → `256KB`,
`1572864` → `1.5MB`, `1536` → `2KB`, `1073741824` → `1.0GB`, `1649267441664` → `1.5TB`);
rounding that reaches `1024` **of the rendered value** promotes to the next unit, so no
output ever reads `1024.0MB`, and `1e12` is `931.3GB` rather than the six-digit
`953674.3MB` the MB-only version produced — a six-digit number with a unit is the same as
no unit at all (issue #196 follow-up). A result never shows the human-readable value next
to the raw byte count — two numbers for one quantity is a ledger the model cannot reconcile.
Thresholds stay raw in this document and in `metadata`, where there is no second copy
to contradict them.

**Export-surface caveat for these two helpers.** `formatSize()` and `toolMarker()`
are **module-level exports of `src/tools/file-tools.js`** — the wording above
describes the module, not a public API. They are **not on the public `exports`
surface**: `package.json` maps only `.` / `./tools` / `./contract-tests` (no deep
path), and the `erix-agent/tools` barrel does not re-export them either, so a host
consuming the npm package **cannot import them today**. Render the same values
yourself if you need them; promoting the two helpers onto `erix-agent/tools` is a
possible follow-up (an additive minor), and until then nothing in this paragraph
is an import promise — and the marker wording itself remains Experimental (see
above), so read the structured `metadata` fields instead of parsing marker text.

Defaults a host must know about, because they change what the model sees
(ADR-010: default denoising is legal only while it stays revocable):

- `tree` skips `node_modules`, `dist`, `build`, `target`,
  `vendor` and dot-directories (`.git` included) unless `include_vendor=true`
  / `include_hidden=true`, and state the skipped counts at the end of the
  result together with the switch names that undo them. The account names **the
  categories actually skipped this call** (vendor directories / hidden
  directories, each with its own count and a sample of the real directory names)
  and never a category whose count is zero; the switch hint only lists flags the
  caller has **not** set yet, so a call that already passed
  `include_vendor=true` is never told to pass it again (issue #222: the old fixed
  wording `node_modules/.git 等 N 个目录` plus an unconditional
  `include_vendor=true, include_hidden=true` hint made the model conclude its
  parameter had been ignored and abandon the tool for `shell grep`);
- **`tree`'s `depth` defaults to `3`.** When the depth cap is hit the result appends a
  `treeDepthCap` marker carrying the number of directories left unexpanded (`remaining`)
  together with the `depth` that was applied; pass a larger `depth` to see deeper (the
  per-call entry-count cap has its own `treeEntryCap` marker, also carrying `remaining`);
- **`tree`'s root label is replayable** (issue #215). The first line is `./`
  whenever the target resolves to the working-directory root — `path` omitted,
  `.`, `./`, the empty string, the absolute root path or a `..`-relative spelling
  all produce the same first line and the same entries — so feeding that first
  line back as `path` succeeds. It used to be the basename of the working
  directory for every spelling but the literal `.`, which read as "there is a
  subdirectory with that name" and made the replay fail with `ENOENT`;
- **a non-root `tree` target labels itself with a replayable relative path**
  (issue #358, the other half of #215). For a target below the root the first line
  is that target's path **relative to the tool root** — `<父目录>/sub/` — so copying
  it back into `path` (after dropping the trailing `/`) returns the same tree
  verbatim, and two directories sharing a basename can still be told apart. It used
  to print the bare basename, which replayed only by luck;
- **`readFile` reports every parameter it rewrote** (issue #358). `offset`,
  `limit` and `max_bytes` are normalized/clamped (a numeric string such as
  `offset:"120"` is not a number here, negatives clamp to 0, fractions floor,
  `max_bytes` clamps to `[1 KiB, 4 MiB]`), and since the fallback is the default
  value, "we changed it" and "you asked for that" used to be textually
  indistinguishable. Such a call now carries `[参数校正：…]` naming the original
  value and the effective one. Semantics are unchanged — this is reporting only.
  An `offset` past the end of the file returns `[已到末尾：…]` with the real line
  count instead of an empty string;
- **read-side path errors keep the channel but lose the errno** (issue #358,
  tail of #234). A missing `path` still **throws** — the engine turns a throw into
  `is_error: true` plus one `toolStats.failures` / `toolErrorCount` increment, and
  a text result would drop it from that ledger — but the message is this module's
  own phrasing and contains only the path relative to the tool root, so host
  absolute paths no longer leak into the transcript. `readFile` pointed at a
  **directory** returns a text result (`错误：路径是目录：…`), matching `edit`,
  because that is a caller-side mistake rather than an I/O failure;
- **`glob` is a thin wrapper over the Node 22 `fs.globSync`** (issue #261202-07):
  it matches file **names/paths**, not content, and is a pure-Node subset — no
  `.gitignore` is consulted. `*` never matches a leading dot file, `**` crosses
  directories, `{a,b}` alternation is supported. A built-in exclusion list
  (`node_modules`/`dist`/`build`/`target`/`vendor`, `.git`, and `**/.*/**`
  dot-directories) applies first and any user `exclude` patterns append after it.
  Results cap at **1000** entries; a capped result appends one truncation line
  stating the total count and how to narrow the pattern, and every result echoes
  its scope. Content search is no longer a tool: it goes through `exec` with the
  `grep`/`rg` the host provides;
- `tree` truncation always carries a marker with the remainder count and the
  parameter that would widen it;
- `readFile` is bounded: one call returns at most `max_bytes` UTF-8 bytes
  (default `262144`, overridable through `ERIX_FILE_READ_MAX_BYTES`, clamped to
  1024–4194304) and scans lines block-by-block with early stop instead of
  reading the whole file into memory; the byte budget covers the line window and
  the markers — `readFile` then appends one final line carrying an **estimated**
  token count for the text above it (`[本次返回约 N token（引擎启发式估值，非真实 tokenizer）]`,
  issue #867), so a capped call's total result may exceed `max_bytes` by that one line.
  `readFile` also accepts an optional `max_estimated_tokens` (no default: omit it and no token cap
  applies): it caps the same result by the engine's own **estimated** tokens, the byte cap stays in
  force, and **the smaller of the two wins**. When the token cap is what stopped the read, the result
  carries a marker naming that parameter and the exact `offset` to continue from, so nothing is lost
  — it is only paged;
- every truncation marker ends with an executable next step carrying **this call's**
  values (the `readFile` `offset` to continue from, the truncated line's number and
  file path), and it may only name `readFile`
  or `glob` — `exec` is the CLI's own tool, not the library's (issue #196 R1);
- byte quantities inside a result are human-readable (`B`/`KB`/`MB`/`GB`/`TB`, 1024 base,
  via `formatSize`), and the human-readable value and the raw byte count never appear in
  the same result text (issue #196 R2); the raw defaults stay here and in `metadata`.

**`glob` is a pure-Node subset, not a shell glob** (issue #261202-07). It is
`fs.globSync` under the hood; the capability surface deliberately stays narrow:
**`.gitignore` is not read at all**, `*` does not match a leading dot file, and
the vendor exclusion is a hard-coded built-in list reported through the scope
echo at the end of the result rather than an ignore-file walk. A host must not
describe it as "a shell `find`" to its model or its users.

The CLI keeps only assembly and presentation: `bin/tools.js` imports this module,
adds `exec` and `todo_*`, and passes no predicates, so CLI behaviour stays
"no boundary" exactly as before. `bin/` no longer owns a second copy of the file
tools (issue #184).

### Parameter error channel: `paramError` (issue #375)

"Your parameter is the wrong type" is answered today in **four different shapes**,
and telling them apart means reading the wording:

| channel | example call | what the caller gets |
|---|---|---|
| silent coercion / normalization | `readFile {max_bytes: "abc"}` | the call runs anyway (a numeric string is coerced); `readFile` appends `[参数校正：…]` |
| text + shape hint | `edit {edits: "x"}` / `readFile {path: <directory>}` | `错误：…（收到 字符串 "x"）` / `错误：路径是目录：…` |
| text without a hint | *(the pattern example retired with the content-search tools)* | the channel still exists for any tool that emits it, but no current built-in exercises it |
| raw `TypeError` | `writeFile {content: 1}` | `TypeError: writeFile content must be a string` |

0.29.0 **adds** one normalized exit and leaves those four channels in place. The
default behaviour does not move one byte; the old channels are **deprecated as of
0.29.0** and go away in the next major release (see "Retirement" below).

**The exit.** `paramError` (`src/tools/file-tools.js`) is exported from
`erix-agent/tools` and renders
`[参数错误：<tool> 的 <field> 期望 <expected>，收到 <type>（<preview>）；<detail>；下一步：<next>]`;
`paramErrorFacts` (`src/tools/file-tools.js`) returns the same facts as data
(`tool` / `field` / `expected` / `receivedType` / `receivedPreview` / `detail` /
`next`) for a host that renders its own UI. `detail` and `next` are optional. The
exit is pure: same spec in, same text out, no I/O.

**Opt-in wiring.** `createFileTools({ paramErrorMode })` accepts `"legacy"`
(the default) or `"unified"`:

- `"legacy"` — byte-for-byte what 0.29.0 already shipped. The packaged contract
  suite pins the old wording, so a host that asserts on it keeps working.
- `"unified"` — the same four errors are rendered by `paramError`. **Only the
  wording changes**: a normalized parameter is still normalized (not rejected),
  and the two channels that throw still throw `TypeError`, so
  `toolStats.failures` / `toolErrorCount` do not move. Turning a throw into a text
  result is a behaviour change and belongs to the retirement release, not here.

Any other `paramErrorMode` value throws at construction time: a silent fallback
would be one more "your parameter is wrong and nobody told you" channel, which is
exactly the defect this ticket is about.

**Information parity.** For the same bad call, every fact the old channel carried
is carried by the new exit with the same value, and the facts the old channel
dropped (usually *what was received*) are present. The `paramError` suite
(`test/tools/param-error-375.test.js`, reproduce with `node --test test/tools/param-error-375.test.js`)
asserts this cell by cell against two real calls, not by eyeballing:

| call | old channel | new exit |
|---|---|---|
| `readFile {max_bytes: "abc"}` | `[参数校正：max_bytes="abc" …已按 262144 处理；下一步：…]` | field / original value / detail / next each equal to the old marker |
| `readFile {path: <directory>}` | `错误：路径是目录：sub（readFile 只读文件；…）` | same directory name, same detail, plus `next` pointing at `tree` |
| `writeFile {content: 1}` | `TypeError`, no received value | same throw; `content` / `number(1)` / the no-coercion reason / `next` |
| `edit {edits: "x"}` | `错误：…不是合法 JSON："x"；…` | same original value, plus `field` / `next` |

**No coercion.** `writeFile {content: 1}` is rejected, not `String()`-ed:
`String({})` would put `"[object Object]"` on disk, and a silently corrupted file
costs more than a failed call.

**Retirement.** The four channels are deprecated as of 0.29.0: new host code
should call `paramError` (or switch `paramErrorMode` to `"unified"`), and the
next major release removes the legacy wording and folds the throwing channels
into the unified result. Until then both are live and both are tested.

### Success result shapes (issue #220)

`createFileTools().executeTool()` returns a **successful** result as either a `string`
(every `readFile` / `tree` / `edit` / `glob` / `sqlite_query` call) or a `number` (only
`writeFile`). Those shapes are contract, not implementation detail: the packaged
`fileToolsContract` suite asserts the `typeof` of each one (and the `kind` returned by the
discriminator below), so flattening, wrapping, or "unifying" any of them fails the suite
instead of landing silently on a host's UI.

| Tool | Top-level shape on success | What it carries | `classifyFileToolResult().kind` |
|---|---|---|---|
| `readFile` | `string` | numbered lines; truncation and skip accounts are appended as trailing marker lines | `text` |
| `edit` | `string` | one summary line plus a unified diff | `text` |
| `tree` | `string` | the directory listing; remainder markers carry the widening parameter | `text` |
| `glob` | `string` | matched paths, then a scope echo line (and a truncation line when capped at 1000) | `text` |
| `sqlite_query` | `string` | the result rows as text, then a truncation line when over 200 rows; `错误：…` text on failure | `text` |
| `writeFile` | `number` | bytes written — a real number, so `0` is a valid success value | `bytes` |

Rules a host can code against:

- **Pin the shape with `classifyFileToolResult`, exported from `erix-agent/tools` — not with
  string containment.** It returns `{ kind, text, bytes, metadata }`, where `kind` is the
  discriminated union `"text" | "bytes" | "content-metadata" | "unknown"`. `content-metadata`
  was the retired content-search tool's shape; no current built-in produces it, but the kind
  stays in the union so a host mid-migration still type-checks. Switch on `kind`
  and close the switch with `default: assertNever(kind)`: when the engine adds a new shape,
  the host's own compile fails at that `default` instead of the UI rendering `[object Object]`.
- `typeof result === "string"` is **not** a success test: error results are strings too
  (`"错误：…"`), the same top-level shape as `readFile`. Separate them by the error prefix,
  never by shape.
- A bare `number` result is exactly why `if (!result)` is a bug: `writeFile` returning `0`
  means "wrote an empty file successfully".
- The suite's `contentOf` helper remains as a migration reader for hosts that still
  normalise by hand (the old `metadataOf` reader went away with the search tools). It is a
  reader, not the contract — the assertions above are.

### File edit tool `edit` (issue #191)

`edit` is the **second write tool** in the same `definitions` array and the same
`executeTool` entry point — a host that registers `File tool registration` above
gets it with zero extra wiring. It exists because the tool surface previously had
only `writeFile{path, content}`: a three-line change cost a full re-typed file
(a big file such as `src/loop/orchestrator.js` — its line and token totals grow with the
source, so measure the current size with `wc -l` rather than trusting a remembered figure),
and that rewrite
can itself be cut off by the model's own output budget — `continuation_exhausted`
is a first-class terminal reason in this library. `edit` moves the cost of "change
a small span" from file-size to diff-size.

```js
import { createFileTools } from "erix-agent/tools";

const fileTools = createFileTools({ cwd });

const edited = await fileTools.executeTool({
  id: "toolu_edit_1",
  name: "edit",
  input: { path: "a.js", edits: [{ oldText: "const a = 1;", newText: "const a = 2;" }] },
  context: {},
});
```

What a host can code against:

| Surface | Contract |
| --- | --- |
| Input | `{ path, edits }`. `edits` is accepted in exactly three shapes and no others: `[{oldText, newText}]`, a single `{oldText, newText}` object, or either of those as a JSON string. Every other shape (invalid JSON, a non-string `oldText`/`newText`, an empty list) is an error result. Tolerating the three shapes is normalising the **shape**, never guessing the intent |
| Matching | byte-exact. `oldText` must equal a span of the file character for character, whitespace and indentation included. **No fuzzy fallback**: no NFKC folding, no curly-quote folding, no trailing-whitespace tolerance |
| Uniqueness | each `oldText` must match exactly once. `0` matches and `N>1` matches are error results; the `N>1` text names the count and the first two hit lines |
| Independence | every `oldText` is matched against the **original** content, not against the state produced by earlier edits in the same call; matched ranges must not overlap |
| Atomicity | nothing is written unless every edit validated. There is no partial application, and an all-no-op call is an error result (`未做任何修改…`) rather than a silent success |
| Line endings | a BOM is preserved; a file whose newlines include CRLF is matched in LF space and written back with CRLF. A mixed-line-ending file is therefore normalised to CRLF on write — the result line says `CRLF 行尾已保留` rather than leaving that as hidden behaviour |
| Result | a summary line (`已编辑 <path>，替换 N 处，首个变更行 N，写入 N 字节`, plus the BOM/CRLF notes when they apply) followed by a unified-style diff with 3 context lines, grouped per edit region and capped at 8 hunks / 200 diff lines. A capped diff appends a truncation marker with the remaining count and a `readFile` next step (ADR-010: denoising stays revocable) |
| Diff fidelity | the diff is a **self-verification aid, not a patch**: hunks are per edit region with whole-line boundaries and prefix/suffix trimming, so it can show more changed lines than a minimal LCS diff (never fewer) and nothing promises `git apply` works. For byte-exact confirmation use `readFile` |
| Guards | a target over 4 MiB, more than 64 edits in one call, a NUL-containing (binary) file, a directory, and a missing path all return error results that name the next step (`writeFile` for new files, `readFile` to re-read) |
| Judge | `edit` is in the `writeToolNames` set (`["writeFile", "edit"]`), so its `path` reaches the judge's `filesWritten` without host configuration. That set is an **engine-internal default**: issue #229 retired `config.run.writeToolNames`, so there is no host spelling and nothing to merge with |

**Why there is no fuzzy fallback in this round.** pi's `edit` carries NFKC
normalisation, curly-quote folding and trailing-whitespace tolerance, added
*after* its transcripts showed models mistyping a character while copying
`readFile` output. This library has no such transcript evidence (the same rule
that kept `-i`/`-A`/`.gitignore` out of the retired content-search tool in issue #195 R4: no
evidence, no scope), and folding would exchange the one signal a model can
self-verify — `0 matches`, an error result it can act on — for a silent
"matched somewhere else". That is the exact class of silent lying issues
#184/#195 have been closing. Concretely: a wrong-but-plausible fuzzy match costs
a whole round-trip to notice, an exact-match miss costs one retry. Adopting a
fallback later is additive (it widens what matches, never narrows it), so nothing
here is a one-way door.

Hosts that classify tool side effects (journaling, permission prompts, TUI write
badges, replay policy) must treat `edit` as a **write**: its `path` argument looks
like `readFile`'s, and a name-based read/write table that keeps only `writeFile`
will under-report every edit. The retired `bin/tools.js` tool surface never had
one, and the CLI now lists `edit` in its tool-list line, which is why
`test/fixtures/cli-golden.json` changed in this release.

### Glob tool `glob` (issue #261202-07)

`glob` replaces the retired content-search trio for **file-name/path discovery**
(Tier 2 host integration, same registration path as `File tool registration`).
Content search itself is no longer a tool — it goes through `exec` with the
`grep`/`rg` the host provides. `glob` is a thin wrapper over the Node 22
`fs.globSync`; it matches paths, never file contents.

What a host can code against:

- **parameters**: `glob(pattern, path?, exclude?)`. `pattern` is a required
  non-empty string — a missing or empty one returns the error result
  `错误：glob 需要非空字符串 pattern（收到 <值>）；下一步：glob { pattern: "**/*.js" }` and an
  invalid pattern returns `错误：glob pattern 无效：…`, neither throws; `path` defaults to `"."` (the tool root / cwd) and is resolved
  with the same path rules as the other file tools; `exclude` is an optional array
  of extra patterns.
- **glob syntax**: `*` never matches a leading dot file, `**` crosses directory
  boundaries, and `{a,b}` alternation is supported; `.gitignore` is **not**
  consulted.
- **built-in exclusions always apply first**: `node_modules/**`, `dist/**`,
  `build/**`, `target/**`, `vendor/**`, `.git/**`, and `**/.*/**` (dot-directories).
  A user-supplied `exclude` array is **appended after** this built-in table.
- **the two `exclude` bases are different and must not be mixed** (verified on Node
  v22.23.2, and pinned in a source comment): the **array** form resolves patterns
  against the **cwd** — `["sub/deep/**"]` works but `["deep/**"]` does not — while
  the **function** form receives paths relative to the pattern's static prefix
  (with `sub/**/*.js` it is handed `"c.js"` / `"deep"` / `"d.js"`). Two reference
  frames; picking the wrong one silently excludes nothing.
- **result**: a plain `string` of matched paths. Results cap at **1000** entries; a capped result
  appends one truncation line stating the total count
  (`（已截断：仅显示前 1000 条，共 N 条；建议收窄 pattern 或 path 后重试）`) and a
  narrowing suggestion. Every result ends with a **scope echo**: `在 <path> 下按
  <pattern> 查找，已排除 node_modules/dist/build/target/vendor/.git 与点目录` (the
  search root renders as `.` when it is the tool root), so the
  model always knows what was searched and what was hidden.

### SQL tool `sqlite_query` (issue #261202-07)

`sqlite_query(path, sql)` runs SQL over a SQLite file via the Node built-in
`node:sqlite` (`DatabaseSync`). It is a **writable** tool — `CREATE TABLE` /
`INSERT` work — so it is deliberately **not** in `READONLY_INTERCEPT_TOOLS`;
hosts classifying side effects must treat it as a write.

What a host can code against:

- **registration is gated, and the module loads lazily.** At assembly time the
  module is **not** imported: `process.getBuiltinModule("node:sqlite")` prints an
  `ExperimentalWarning` to stderr on Node 22, once per startup, which is
  unacceptable on every launch. Instead the tool is registered when
  `typeof process.getBuiltinModule === "function"` **and** Node is ≥ 22.5, and the
  module is fetched on **first call**. If it cannot be obtained, the tool returns
  `错误：本运行时没有 node:sqlite（getBuiltinModule 取不到 DatabaseSync；需 Node ≥ 22.5 且启用 SQLite）`.
- **host opt-out**: `createFileTools({ sqlite })` — passing `undefined` (the
  default) runs the version-gated registration above, passing `null` is an
  **explicit host opt-out** that removes the tool from the surface entirely. The
  tool is never *auto*-absent: a Node ≥ 22.5 runtime that was not built with
  SQLite still registers the tool and returns the error text above on first call.
  A host that wants it gone regardless of runtime passes `null`; there is no
  automatic "unavailable ⇒ not registered" path.
- **path** is resolved relative to the tool root like the other file tools; the
  database is opened with `DatabaseSync`, executed, and closed in a
  `try/finally`.
- **result**: rows are rendered as text with a **200-row** cap and a truncation
  note (`（已截断：仅显示前 200 行，共 N 行；建议加 LIMIT 收窄）`); any SQL/runtime error
  is returned as `错误：…` text rather than thrown.
- **fallback read/write classification**: on runtimes without
  `StatementSync.columns()`, the read/write decision falls back to first-keyword
  classification; there `INSERT … RETURNING` is treated as a write and its
  returned rows are not returned.
### Skills loader registration (issue #197)

The canonical skill-package loader is `src/skills/loader.js`, exported from
`erix-agent/tools` — deliberately **not** a new `./skills` subpath: the packaged
surface is unchanged, and a host that already reads `./tools` needs no second
import-map entry. `bin/skills.js` is assembly plus re-export only (its one job is
supplying the CLI's own bundled skill root), so `erix skills` and the REPL
`/skills` command behave exactly as they did before the move.

The surface is six functions:

- `skillDirectories({ home, cwd, skillsDir, bundledDir })` — the skill roots that
  exist, ordered user-global, project-local, bundled;
- `discoverSkills({ home, cwd, skillsDir, bundledDir })` — first-level skill
  directories as `[{ id, dir }]`, with a non-enumerable `errors` array attached;
- `loadSkill(dir)` / `loadAllSkills(options)` — validate one skill directory /
  everything that was discovered; **Additive field (issue #261213-02 F6):** a skill that declares
  `skill.description` gets an extra `description` string on the returned entry; a skill that omits
  it has **no** `description` key at all (not `description: undefined`). This is purely additive —
  the shape without a description (`{ skillId, entrypoint, tools }`) is byte-for-byte the historical
  one, so hosts that ignore the field keep working unchanged.
- `buildSkillTools({ home, cwd, skillsDir, bundledDir, excludeSkillIds, builtinNames })`
  — the assembled `{ definitions, executeTool, errors }` triple, `errors` also carrying
  everything that got skipped;
- `warnBuiltinToolConflicts(errors, { warn })` — the CLI's one-line notice for
  same-name collisions.

**`bundledDir` is the option a host must understand.** The bundled skill root is
**caller-owned**: the library never derives it from its own file location, and an
omitted `bundledDir` means no bundled root participates in discovery at all —
only `<home>/.erix/skills` and `<cwd>/.erix/skills` are consulted. The reason is
concrete rather than stylistic: the retired `bin/skills.js` copy spelled the path
as `../skills` relative to `import.meta.url`, which happened to land on
`<package>/skills` while the file lived in `bin/`, lands one level off from
`src/skills/`, and lands somewhere else again for a host that resolves the
package out of `node_modules`. A wrong guess **fails silently** — the bundled
skills simply stop being discovered — which is why the parameter is the contract,
not a convenience. The CLI passes its own `<package>/skills`; a host passes its
own, or passes nothing and gets user and project skills only.

Precedence is fixed: a bundled skill loses a same-id contest to a user-global
skill, and a user-global skill loses to a project-local one (scan order
bundled → global → project, later entries replace earlier ones). `skillsDir` is
the single-directory override (the CLI's `--skills-dir`): when it is present only
that directory is scanned, and a relative value resolves against `cwd`.

**Discovery and validation never block, and every failure is enumerable.**
`loadSkill` throws for one directory (an unsupported `schema_version`, an
entrypoint that is absolute or escapes the skill root, empty / duplicate /
malformed `tools`, a module exporting neither `getSkillDefinition()` nor
`getTools()`), and `loadAllSkills` / `buildSkillTools` turn each throw into one
`{ skillId, dir, error }` record — `error` is a string, the skill is skipped **as
a whole** (no partial tool set survives), and every other skill under the same
root still assembles. A skill whose tool name collides with one of
`builtinNames` is reported the same way and skipped instead of silently
overriding the built-in tool. Hosts may code against the record shape and the
"skip the whole skill" rule; they must not code against the wording of those
error strings.

`buildSkillTools` returns a scene-wrapped tool part (`createScene`), so two call
paths behave differently and both are deliberate. Through `assembleToolSurface`'s
`executeTool` (the surface every host actually runs) the registry answers first: a
missing `required` field or a wrongly typed property comes back as the registry's
`Tool <name> …` text, and an unregistered name comes back as `Unknown tool: <name>`
— nothing throws there. Calling the part's own `executeTool` **directly** bypasses
the registry, and an unknown name there **throws** `未知工具：<name>` (issue #1093;
the string form made an unknown name look like tool output). Skill modules are imported **in process, with the host's
privileges** — the library adds no sandbox (ADR-008, and ADR-009 keeps the cage
on the host side), so `excludeSkillIds` and `builtinNames` are policy inputs, not
a security boundary.

Since **0.35.0** the field carrying the schema list is named `definitions` (it was
`tools` before) so that `buildSkillTools` returns the one **tool part** shape every
factory produces — `{ definitions, executeTool(name, input, context) }`, positional
arguments. A host can hand this part straight to `assembleToolSurface({ parts })` (the
single assembly point, exported from `erix-agent/tools` and re-exported from `bin/tools.js`)
together with any other part; that assembler dedups by name (first writer wins) and builds
`executeTool` off `createToolRegistry`, so validation and the `Unknown tool:` text behave
identically across the whole surface. A part whose `executeTool` is missing or not a function
contributes no definitions at all (one `errors` entry for the whole part), and a definition whose
`name` is not a non-empty string is skipped with an entry of its own — nothing enters the surface
that cannot execute. The library surface returns the `Unknown tool:` text; the CLI and REPL wrap it
with `createCliExecuteTool(surface)` (`bin/tools.js`) to keep their own long-standing behavior of
**throwing** `未知工具：${name}`, and both report `errors` entries as warnings on stderr instead of
throwing on them.

`skillsLoaderContract(label, { discoverSkills, loadSkill, buildSkillTools })` in
`erix-agent/contract-tests` asserts the parameterised bundled root, the
precedence order, the non-blocking enumerable `errors` shape, and the
`ToolSchema` output shape for whichever implementation a host wires in.

### Notes maintenance scheduling (0.12.0)

The root rule is the **session clock** (ADR-018 D7): note lifetime = session
lifetime + a retention (autopsy) window. The session's last activity is
defined by the host — the CLI uses the transcript mtime (`30` days without
conversation activity and the session's notes are cleaned along with the
expired transcript), a scheduled host uses its scheduler state. The engine
never guesses and never asks.

The library `store.purge()` is the portable fallback baseline for hosts
without a session clock: for each scope directory, if the newest write across
all record files (max file mtime — no JSON parsing) is older than
`now - ERIX_NOTES_RETENTION_MS` (default 30 days), **every record file in
that scope is deleted together (including `active` ones)** and the empty
directory is removed; a scope with a recent write is exempt as a whole (even
very old notes inside it survive — a live session keeps its notebook).
`purge` runs one full scan per call — there is no `limit`/`cursor` protocol —
and returns `{ status, scanned, purged }` where `scanned` counts scope
directories and `purged` counts deleted record files. The optional `before`
parameter only ever narrows the window (an earlier cutoff; it can never
enlarge what gets deleted). The CLI chains its session-clock sweep after run
completion; embedded hosts schedule `purge()` themselves.

**Upstream promises no record-level expiry (issue #183 item 1).** `expires_at`
is a legacy field: the shipped file adapter never reads it, `purge` decides only
from the scope clock, and no upstream path turns a record invisible because a
timestamp elapsed. A host is free to run its own retention or expiry policy (a
TTL column, a per-run quota, a scheduled sweep) and the contract suite does not
assert one either way. Do not read `toolResultTtl` as a notes TTL: that knob
counts rounds in the provider request view for folding large tool results (see
[Retrieval and request-view folding](#retrieval-and-request-view-folding)) and
has nothing to do with note lifetime. The one lifecycle obligation that *is*
contractual is `complete` (flip `active` → `done` for the whole scope) and a
`purge` that really deletes what its clock says is expired and rejects an
unparseable `before`.

### CLI-side provenance guard

The CLI guard in `bin/final-guard.js` is a deterministic provenance checker,
not a task-completion evaluator (ADR-016). Its evidence is the `tool_result` text
in the run transcript — the ledger's own bytes — plus the legacy capture manifests.
There is no replayability filter: every tool result is evidence, and every
`label=value` line inside one (the engine's own stub text included) is a candidate
value. Issue #1266 (P9) removed the byte-faithful `toolOutputs` archive, so an
over-limit result contributes only its retained head plus that stub, and a value
that lived only in the discarded tail can no longer be verified — it must be
omitted, or re-derived with a read-only tool. The guard compares the envelope's
declared `findings` against those candidate values by exact string equality; free
prose is never parsed.

- a declared label whose value matches an archived value → the entry passes;
- a declared label that exists in the archive but whose value differs →
`action: "revise"` (the forgery signal), including the captured values in
the message;
- a declared label that does not exist in the archive at all (e.g. derived
  counts) → warned and skipped, because it can be neither verified nor
  falsified; a revise here only provokes looping (measured);
- captures exist but the envelope declares nothing → `action: "revise"`.
  Having something to compare and not declaring it is the model skipping the
  declaration step, which is not the same as "this task has no verifiable
  values". The guard retries within `finalGuardMaxRetries` and then
  fail-closes to `unverified`; it never silently passes.

A run with no archived outputs returns `action: "skip"` with
`reason: "no_capture_evidence"`. Archived outputs with no extractable
candidates return `action: "skip"` with
`reason: "no_extractable_candidates"`. The guard does not add natural
language inference, keyword guessing, or similarity rules. A skipped check
is still not `verified`.

When the loop has to normalize a prose final answer into the envelope with
an LLM (`ERIX_WRAPUP_NORMALIZE=1` or `reflection.wrapupNormalize`), the
normalizer is only allowed to transcribe: every normalized finding value
must appear verbatim in the model's own final text, otherwise that entry is
dropped before the guard sees it. An LLM must not be able to "repair" a
model's value on the way to verification, which would make the check
irreproducible. That gate is the same one the wrap-up envelope gets from
`normalizeModelJson` (issue #406 B2-b), so the engine and the public normalizer cannot
disagree about what counts as verbatim.

## Retrieval and request-view folding

Model-facing retrieval is note-first **when notes actually exist**: use
`note_list` to discover saved notes, then `note_read` to read the exact note.
Do not guess forgotten values, and do not depend on a transcript-recall API;
the retired recall adapters are not part of the 0.8.0 contract. Since issue
#741 the engine offers that path only on two facts, both read-only facts about
the run itself: the whole `note_take`/`note_list`/`note_read` family is on the
host-supplied tool surface, **and** the visible ledger holds a `note_take` write
that is still readable — paired with a `tool_result` for that exact
`tool_use_id`, whose payload confirms success (`{status:"found", …}` as written
by `writeNote`), and not later revoked by a successful `note_forget` for the
same key. An unpaired call, a payload reporting `{status:"invalid"}`, a payload
the engine cannot parse, or a revoked note is not evidence. Without both facts
every gated prompt site says "no recoverable decision record (reason: …)" and never
mentions `note_*`; the reason is one of four honest buckets — no note tools, no note
write, notes revoked, no note evidence. The evidence-backed wording stays conditional
guidance ("look it up with `note_list`, then `note_read`"); it does not claim that this
folded result's key points were recorded, which no ledger fact can prove.
**Which sites are gated (issue #746 extended #741's gate):** the fold substitute and the
TTL placeholder, the aggregate-limit stub and the run-snapshot per-output stub
(`src/loop/aggregate-budget.js`, `src/loop/run-snapshot-executor.js`), and four
model-visible `bin/` sites — the CLI system prompt's situation paragraph and its
"exact values must come from" bullet, the archive notice, the guard's run-state summary
and revise pointer, and the fold-stub suffix. For `bin/` the surface fact is the
**assembled** tool list (a `--tools` allowlist strips the family too), not the
`--no-notes` flag alone; hosts pass it in, the library never guesses. The memory-loss
nudge is the low-risk tier and is only required to speak conditionally — no tool call is
commanded there, so no whole-family gate is applied. A runnable retrieval command is still
only ever the one `retrievalCommandFor` derived; nothing hand-builds `sed`. Note availability is
host configuration, and the engine writes no notes of its own.

Old or large tool results may be folded only in the provider request view.
`toolResultTtl` defaults to `2` rounds (`0` disables folding), and
`toolResultFoldMinTokens` defaults to `4000` estimated tokens. The warning
round at `age === ttl - 1` asks the model to extract important facts with
`note_take` **only when both note facts above hold**; in every other
combination — family absent, or the family present with no readable write —
it asks the model to re-read the source file instead (issue #741). The folded
placeholder contains a navigation digest and, where applicable, a JSON
skeleton; when the paired `tool_use` is a `readFile` call — the one tool whose
`path`/`offset`/`limit` contract the engine can translate literally — it also
carries one runnable retrieval command on its own line
(`取回: sed -n '<from>,<to>p' '<path>'`) plus the same string as
`retrievalCommand` on the TTL degradation record. Any other tool with a `path`
argument (a search-style tool's `limit` counts hits, not lines) gets that
sentence-free fallback instead of a command that would point elsewhere. The transcript
retains the full tool-result text. Note, todo, error, and explicitly protected
results are not folded.
**Conditional recall hint (issue #1205):** when `recall_read` is on the tool surface, the
placeholder header also carries one recall line — `账本仍有全文：recall_read({pattern, fromRound, toRound}) 检索` —
kept inside the 200-character stub limit (`FOLD_STUB_CHAR_LIMIT`); when `recall_read` is absent, or the
surface is unknown, the placeholder mentions neither `recall_read` nor `recall_ask`. `recall_ask` alone
does not count: it additionally needs the `recallProvider` port and has its own budget caps. A
host-supplied `retrievalHint` replaces the whole hint text and is never amended by the engine.

## Repeated commands and side effects (ADR-016)

The engine performs no replayability classification, rerun detection, or
rerun notices. A repeated command is executed normally and returns its fresh
output. The rerun-value-mismatch risk is carried by one line in the system
prompt: "Re-running the same command may produce a different value; when an
earlier exact value is needed, use note_list then note_read instead of relying
on memory."

The host must therefore carry side-effect and rerun risk in its tool
capabilities, permissions, sandbox, or idempotence layer, and decide whether
unverified results should trigger human review, a retry, or failure. The
guard remains an opt-in mechanical checker; do not add natural-language
inference, keyword guessing, or similarity rules to it.
## Error ledger (issue #109 step 1)

`runToolLoop` results carry two always-present ledger fields:

- `result.unpersisted: Entry[]` — the authoritative record of persistence
  failures during the run. Default: `[]`.
- `result.completionErrors: []` — a reserved field that `runToolLoop` currently
  always returns empty (see the `completionErrors: []` written on the result in
  `src/loop/termination.js`); completion-phase teardown failures are collected on the CLI
  side, not here. Default `[]`.

An `Entry` is one of:

- `persistence_error`: `{ kind, port, operation, phase?, fatal, error: {name, message, phase?}, ts }`
  where `port` is `"transcript"` or `"notes"` — **both are in use today** (`notes` is reported
  by the notes-store failure path in `src/tools/notes.js` and by the `onFoldSummary` delivery
  failure in `src/loop/orchestrator.js`). `error` is normalized to `{name, message}` with
  the message capped at 500 chars (bounds the result payload; stack traces
  are dropped). **Additive since issue #439:** `error.phase` is preserved
  when the thrown error carries one (a non-empty string, whitespace collapsed
  and capped at 32 chars — the same caliber as the run-state projection's
  `safeText(entry.phase, 32)`); an error without it produces **no `phase` key**
  at all (never `phase: undefined`, never a guessed value). This is what lets
  a host tell "the request never went out" (`phase: "request"`) from "the
  stream broke mid-way" (`phase: "stream"`) without parsing `message`; the
  two are not equally retryable. It is a **different field** from the entry's
  own `phase` (the persistence phase — `transcript` / `notes` / run-state
  operations). The former snapshot phases `checkpoint_before_tool` and
  `checkpoint_after_tool` are deprecated and have never been emitted since
  run-snapshot retirement; see the upgrade guide above.
- `delivery_failure`: a `diagnostics.error` (or `onPersistenceError`) sink
  itself threw — the error happened but the structured event was not
  delivered. `port` is always `"diagnostics"` (the failed channel); the
  origin port rides in `failedEvent.port`.
- `ledger_overflow`: synthetic entry reported when the ledger cap
  (`100` entries) dropped records; carries `dropped: number`.

Delivery guarantees: the ledger and the `diagnostics.error` event are the two
reliable channels; model-visible warnings are advisory only and never count
as delivery. On an exception-terminated run the ledger is attached to the
thrown `persistence_failed` error as `error.unpersisted`, as the raw frozen
array; the `{ count, items }` projection stays on the `<runId>.state.json` path
(see "Persistence failure reporting" above).

`persistence_error` diagnostic events now include `port: "transcript"`;
the field is additive and existing consumers are unaffected.

## Fold summary structure

The round-folding strategy (`fold-llm`; the mechanical `fold-statistical` was retired from the
public surface in issue #261130-02) prepends a
single fold-summary text block to the head task message (or system message
with `summaryRole: "system"`). Its fixed sections, in order:

1. Marker line `【上下文折叠·v1·erix-9f6e2c】早期第 N–M 轮（共 K 轮）已折叠。`
   plus the deterministic tool footprint (`工具足迹：name×count, …` or `无`).
2. Optional `导航记录：{…}` line (bounded JSON, only when folded tool results
   carry archive artifacts).
3. Optional `[已折叠] …` stubs (at most 10).
4. The recovery hint line.
**No anchor index any more (issue #261127-19).** The mechanical `## 锚点索引` section — regex-extracted
`paths` / `shas` / `issues` / `urls` / `errors` lines, capped at 20 entries and 1200 chars — is gone,
and so is the `anchors: false` / `anchors: { maxPerKind, maxChars }` knob that existed only to switch it
off. Two independent reasons, both recorded in
`docs/design/2026-11-27-context-and-fold-shape.md` §3.8: extraction **enumerates an infinite set** (a CSS
hex colour becomes a fake issue — `background: #0a0e18` → `#0`; a template string is cut at
`http://localhost:${config.port`; a YAML `# TODO` and hex inside base64 hit the same regexes), and
rendering it costs ~200 tokens per fold out of a 5k history budget — 40% of the layer for bare strings
with no context, while *not* rendering it would just be a worse copy of the `messages` full-text index.
The corruption it was meant to prevent is not silent either: `git show f6a8dab` fails loudly. Exact
values therefore live **in the prose** ("commit f6a8da8"), and verbatim recovery of a folded round is
`recall_read`'s job (issue #896). The retired `anchors` key is gone from every entry point, and the three
of them behave differently (measured, issue #261127-19): `context.anchors` reports one
`context_unknown_option` on the assembly-port route and is silently tolerated on the fine-grained route;
a strategy-level `anchors` (a strategy factory option, or `compact(…, { anchors })`) is
**silently ignored** — no event, no throw; and `runToolLoop({ anchors })` at the top level is a **hard
TypeError** from `assertRunToolLoopOptionNames` like any other unknown top-level option.

## Fold trigger ratio (issue #569)

This knob lives under `config.folding.context` and is **data** (config plane) — see
`CONFIG_LEAF_BINDING` (`src/loop/config-namespace.js`) for which leaves belong to initialization.
(The session continuity block that used to share this section is retired, issues #568/#589/#598/#640:
`config.folding.context.continuityMaxTokens` and `capabilities.hooks.continuityProvider` are unknown keys now.)

**`config.folding.context.foldAtRatio` (issue #569)** — when folding starts. Type `number`, legal range
`(0, 1]`, default `1.0`. The fold test's local-estimate side reads
`estimatedTokens > budgetTokens * foldAtRatio`, so the default is an identity: `1.0` reproduces today's
trigger byte for byte, and a value below `1.0` starts folding earlier in the same run. Only the local estimate
is scaled — the API-usage side, `isApiInputOverBudget` (`src/loop/budget.js`), still compares provider-reported
input tokens against the full `budgetTokens`, so the ratio can never make the engine mis-read upstream usage.
Validation follows the `#493` discipline: **only omission restores the default**. A present value that is not a
finite number in `(0, 1]` — `null`, `0`, `-1`, `1.5`, `NaN`, `Infinity`, `"0.5"` — is rejected at assembly with
a `TypeError` that names the key, from `validateContextFoldAtRatio` (`src/assembly-validators.js`). The leaf is
also listed in `CONTEXT_OPTION_NAMES` (`src/assembly-validators.js`), because a whitelisted-but-unvalidated (or
validated-but-unwhitelisted) sub-key is exactly the `#493` failure shape.

**`config.folding.context.summarizerPrompt` (issue #1126)** — the fold summarizer's prompt sentences. An object
with **two optional keys**, each a **non-empty string used verbatim**: `system` replaces the summarizer request's
`system` (default `"你是对话历史压缩器。只输出摘要正文，不要调用工具，不要寒暄。"`, `DEFAULT_SUMMARY_SYSTEM` in
`src/compact/provider-summarizer.js`) and `promptGuide` replaces the guide that opens the summarizer request's
user text (default `createSummarizerPromptGuide(recoveryHint)`, `src/compact/fold-llm.js`; the chunked
rolling-rewrite path appends its rewrite section *after* this guide, so an override holds there too). When
**both keys are omitted** the summarizer request is byte-for-byte identical to today's — this leaf is pure
addition. Validation follows the same `#493` / `#469` discipline (**only omission restores the default**) and
throws `TypeError` with the same wording on both entry routes: `config.folding.context.summarizerPrompt must be
a plain object` (non plain object — `"x"`, `[]`, `null`), `config.folding.context.summarizerPrompt.<key> is not
accepted (accepted: system, promptGuide)` (unknown key), `config.folding.context.summarizerPrompt.<key> must be
a non-empty string` (non-string or blank). The leaf is listed in `CONTEXT_OPTION_NAMES` so a correct value
passes the unknown-sub-key gate; the value check lives in `validateFoldSummarizerCaps`
(`src/assembly-validators.js`), and it is deliberately **not** in `FOLD_SUMMARIZER_CAP_NAMES` — that table is
the positive-integer cap family cross-checked by `contextOptionNameSelfCheck()`.

## Recall sub-call knobs — `recallTimeoutMs` / `recallContextWindowTokens` (fix-261201-02)

Both knobs live under `config.folding.context` and configure the **recall sub-call** (`recall_ask`’s provider call),
not the main model or the fold summarizer.

| Key | Unit | Default (when omitted) | Validation | Consumer |
|---|---|---|---|---|
| `config.folding.context.recallTimeoutMs` | milliseconds | no timeout (provider decides) | positive safe integer; omission only restores default | `recall-ask.js` → `recall-runner.js` `Promise.race` timer — **one per provider request**, not a deadline for the whole `recall_ask` call (see below) |
| `config.folding.context.recallContextWindowTokens` | tokens | no window declared (full text sent, no truncation) | positive safe integer; omission only restores default | `recall-ask.js` → `buildRecallRequest` truncation gate |
| `config.folding.context.recallSubagentMaxToolCalls` | tool calls | `6` | positive safe integer; omission only restores default | `recall-ask.js` → subagent tool-call budget (`runRecallSubagent`) |
| `config.folding.context.recallSubagentBudgetTokens` | tokens | `32000` | positive safe integer; omission only restores default | `recall-ask.js` → subagent cumulative-input-token budget |
| `config.folding.context.recallSliceTokens` | tokens | `15000` | positive safe integer; omission only restores default | `recall-ask.js` → per-`slice` block token cap |
| `config.folding.context.recallProtocol` | `"pointers"` \| `"subagent"` | `"subagent"` | mode selector (string, not a positive integer); **omission → `"subagent"`** (grep sub-loop); explicit `"pointers"` is the legacy single-shot path | `recall-ask.js` → protocol dispatch (subagent = grep-primary + slice-fallback sub-loop, issue #261202-08; default flipped to subagent in #261202-16) |

Validation follows the `#493` / `#469` discipline (identical to the fold summarizer caps):
**only omission restores the default**. A present value that is not a safe positive integer —
`null`, `"4096"`, `0`, `-1`, `NaN` — is rejected at assembly with a problem message that names the
key (`validateContextRecallKnobs` in `src/assembly-validators.js`). Both keys are listed in
`CONTEXT_OPTION_NAMES` so they pass the unknown-sub-key gate.

They are **not** in `FOLD_SUMMARIZER_CAP_NAMES`: that table covers the summarizer family; the recall
knobs are a separate family consumed by `recall_ask`, and `contextOptionNameSelfCheck()` (which
cross-checks that table against the whitelist) is deliberately unaffected.

Wiring (#1052 review ①): `baseToolContext` in `src/loop/orchestrator.js` conditionally injects **seven keys**
into the tool context (same conditional-spread pattern as `recallProvider`): `recallProvider`,
`recallTimeoutMs`, `recallContextWindowTokens`, `recallProtocol`, `recallSubagentMaxToolCalls`,
`recallSubagentBudgetTokens`, `recallSliceTokens`. A value of `undefined` means **the key is not injected**.
One more key is **not** host config and is therefore not in `CONTEXT_OPTION_NAMES`: `recallTools` is an
engine-derived getter on `baseToolContext` returning `toolSurface.recallToolSurface` (recomputed every round
with the declared tool set). `recall_ask` reads it to decide whether its `nextStep` may mention
`recall_read` — on a `--tools recall_ask`-only surface the `recall_read` clauses are dropped (issue #1205).
The host supplies the values through `config.folding.context`; if not supplied, `recall-ask.js` falls through
its `Number.isFinite` / `posKnob` guards to its own internal defaults (no timeout / full text / the table
above). **`recallScanOnly` is deliberately not injected**: it is the 261202-13 *measurement* switch
(exhaustive-scan experiment, measured 3/10 and ~40× more expensive), it is not in
`CONTEXT_OPTION_NAMES`, and it stays reachable only for probes that put it into the context directly — a host
must not be able to turn it on by accident. The wiring is pinned by **behaviour-level** tests
(`#1052-①` in `test/loop/recall-wiring-261202.test.js`: delete any one wiring line and that cell goes red).

These knobs configure the **sub-call** (the `recallProvider` port), which can have a completely
different window than the main model’s `budgetTokens` / `contextWindowTokens` — do not confuse them.

### Subagent mode (the default) — `recallProtocol` defaults to `"subagent"` (issue #261202-08; default flipped in #261202-16)

`recall_ask` runs the **sub-agent sub-loop with two tools: `grep` (primary) and `slice` (fallback)**
**by default**. The **legacy single-shot pointers protocol is now opt-in**: only
`context.recallProtocol = "pointers"` switches back to it (byte-for-byte unchanged). The model cannot set
this — it is a host context key, not in `inputSchema`. The default was flipped from `pointers` to `subagent`
in #261202-16: the single-shot path feeds the whole archive into one call and hits
`context_window_exceeded` on large archives (measured: 253,953 input tokens on a 337k archive), while
keeping `subagent` opt-in made the better path (7/10 vs 3/10 on semantic recall) unreachable in production.

- **grep is the main path, slice is the fallback.** The sub-model greps with handles from the question
  (entity names / error codes / dates / numbers / CJK keywords); it reads hits first and greps again with
  another pattern if not enough. The invariant is one sentence — **try `grep` at least once; when there
  really is no handle to grab (or the hits are not enough to answer), switch to `slice` and read
  sequentially** — and it is written **verbatim** in this contract (EN and CN), in the sub-loop prompt, in
  the `slice` tool description, in the engine's bounce text and in the tests. The engine only requires
  **at least one** `grep`: a hit counts as having tried, so `slice` stays reachable (the older wording,
  "only after every grep returned `no_match`", never holds in a noisy archive ⇒ the fallback would never
  fire — a dead end, unified in #1052 review ②). A `slice` requested before any `grep` is bounced with a
  soft nudge and does **not** count as a tool call.
- **JSON robustness:** the sub-model may emit prose before the structure; the engine strips fenced code blocks,
  then scans the first **balanced** `{...}`; only if none parses is it `parse_failed`. The prose is **never**
  taken as the answer.
- **Only what was actually shown (line/span level, not round level — #1052 review ③):** every fragment
  handed back is tagged with `round_no` / `row_key` / `msg_seq` / `charRange`, and the engine records the
  **shown spans** per line: a `grep` covers only its **hit span** (the ±40-character `excerpt` is context,
  not reading), a `slice` covers the **whole rendered line** `[0, body length]` (whatever the `sliceTokens`
  clamp cut away does not count). A ref whose `(round, row_key, msg_seq)` was never shown, or whose
  `charRange` does not sit **entirely inside one shown span**, is rejected with
  `reason: "引用了未展示的片段"` into `pointerRejections` (the round-level bookkeeping this replaced let a
  model cite lines and offsets inside a round it had only skimmed — sha256 still matched on the original
  text, so nothing caught it). Refs that survive are re-verified with sha256 on the **original** ledger text
  and dropped if they miss.
- **Budget:** `recallSubagentMaxToolCalls` (tool calls) and `recallSubagentBudgetTokens` (cumulative input
  tokens). Exhausted ⇒ `status: "insufficient"`, `reason: "budget_exhausted"`, and **`answer` is empty**.
- **`recallTimeoutMs` is a per-request timeout, not a total deadline (#1052 review ⑤).** The sub-agent may
  issue **several** provider requests (one per tool turn plus the final answer turn), and each one gets its
  own `Promise.race` timer. Worst-case wall time for a single `recall_ask` is therefore ≈
  `(recallSubagentMaxToolCalls + 4) × recallTimeoutMs` (`maxTurns` in `runRecallSubagent` is
  `maxToolCalls + 4`; a token/tool budget stops it earlier). Any single request timing out ends the whole
  call with `status: "timeout"` — it does **not** retry. **Cost and latency versus the old single-shot
  path:** the old path was 1 request; the sub-loop is `1 + tool calls` requests (at most
  `maxToolCalls + 1`), so latency multiplies by the number of turns and `inputTokens` / `outputTokens` are
  **summed across those requests** (the envelope reports them as-is). What that buys is that every request
  fits the window instead of shipping the whole archive in one call (which measured
  `context_window_exceeded` at 253,953 input tokens on a 337k archive), with semantic recall measured at
  7/10 versus 3/10. A host that wants a bounded total should lower `recallSubagentMaxToolCalls` — not treat
  `recallTimeoutMs` as a total budget.
- **Accumulator cap:** the cross-turn "found / still-missing" note is capped at 2000 tokens; overflow is
  truncated and reported as `accTruncated: true`.
- **Stop:** once the model says it has enough and its refs verify, the loop stops immediately — it never reads on.
- **`status` is a closed enum:** `found | insufficient | timeout | invalid | unavailable`; `insufficient`
  always carries a `reason`, one of `budget_exhausted | parse_failed | model_insufficient`.
- **Usage fields (recorded as-is):** `grepCalls`, `sliceCalls`, `recallCalls`, `inputTokens`, `outputTokens`,
  `elapsedMs`, `refsDropped`, `accTruncated`, `usageIncomplete`. A failed call with no usage is
  `inputTokens: null` / `outputTokens: null` + `usageIncomplete: true` — never `0`.
- **Three facts the contract must state (and `found`'s `nextStep` repeats):** `found` does **not** mean the
  answer is correct; `answerUnbacked: false` does **not** mean the ref supports the conclusion (only that
  ≥1 ref can be replayed verbatim); the engine does **no semantic validation** of the answer.

### Detail moved out of the two recall tool descriptions (issue #1162)

`recall_read` and `recall_ask` are mounted by `erix_run` **by default**, so their tool `description` strings are
paid for on **every** request. Since #1162 both descriptions state only **when to call / what the parameters
mean / what comes back**, and states that `recall_read` is the **primary** deterministic, verbatim, free recall
entry while `recall_ask` is a **low-priority last resort** to reach for only after `recall_read`'s `pattern` has been
retried without a hit; `recall_read`'s `evidenceRef` field description still carries the row-primary-key caliber
(all three of `round_no` + `row_key` + `msg_seq` are required). Everything that used to be inlined in those two
descriptions is contractual **here** instead — the model-facing string must not be the only home of a rule:

- **`recall_read`, verbatim mode (`round`).** Returned items are **logical messages**: shards that share a
  `partOf` are joined back into one message, matching the ledger's fold view. The verbatim mode is **capped**;
  when one round does not fit it truncates at **whole-logical-message granularity** — a message comes in whole
  or not at all, never half a message and never only some of its shards. The response then carries
  `truncated: true`, `messagesOmitted` (the count of **omitted logical messages**, not physical rows — shards of
  the same `partOf` count as one) and `totalBytes`, plus one narrowing hint (pattern-search that round, or
  narrow with `fromRound` / `toRound`). Under the cap the `truncated` key is absent.
- **`recall_read`, grep mode (`pattern`).** A clamped archive reports `segmentsOmitted` instead of
  `messagesOmitted` / `totalBytes`; truncation is **never silent**. The `pattern` echo is cut at 200 characters
  and carries `patternTruncated`. A pattern containing regex metacharacters is matched as a regex, and an
  **invalid regex falls back to substring** instead of throwing.
- **`recall_read` arguments.** `round` and `pattern` — **at least one** of them is required; neither ⇒
  `status: "invalid"` (`round` is deliberately not `required` in the schema, #896 §3-B, otherwise a
  pattern-only caller could not call at all). `scope` only supports `"run"`; `evidenceRef` takes priority over
  `round` / `pattern`.
- **`recall_read` `evidenceRef` schema `required`.** The schema declares `required: [round_no, row_key, msg_seq,
  charRange, sha256]`, mirroring exactly the fields `evidenceRefShapeError` enforces at runtime (`bytes` stays
  optional) — a schema-valid caller can no longer omit a field the runtime would reject. All three line-identity
  fields (`round_no` + `row_key` + `msg_seq`) are required, not just `round_no` + `msg_seq`.
- **`recall_ask` pointer format (legacy single-shot protocol and the sub-loop's refs alike):**
  `{ round, row_key, msg_seq, charRange: [start, end] }`, with the line identity copied verbatim from the
  `round_no` + `row_key` + `msg_seq` + `charRange` tags the tool result showed. `charRange` must sit inside a
  **shown** span **and** that span must be ≤ **2048** UTF-8 bytes to be re-verifiable — a longer slice is
  rejected into `pointerRejections` with the reason `指针范围超过可回验上限`.
- **`evidenceRefs[]` are cut by pointer span.** The engine slices each pointer's `charRange` out of the
  **ledger original text** and computes `sha256` / `bytes` / `charRange` over that slice; **at most 5** refs are
  returned, while `evidenceCount` is the total number of refs generated by this call (bookkeeping keeps every
  one of them) — that cap belongs to the **legacy single-shot `pointers` protocol**
  (`config.folding.context.recallProtocol: "pointers"`); the default subagent path returns every verified ref
  as-is (`evidenceRefs.length === evidenceCount`). Every rejected pointer — row identity never shown (dropped by the budget, or hallucinated), a
  `charRange` outside the shown span (`引用了未展示的片段`), a range running past the line body, or a slice over
  the 2048-byte re-verification cap — produces no ref and lands in `pointerRejections` with a per-item reason.
  That is why `recall_read({ evidenceRef })` re-verifies **exactly the pointed-at span** (not the line prefix).
- **`answerUnbacked` is one-way — the converse does not hold.** `answerUnbacked: true` is a **fact the engine
  computed** (not a model self-assessment): no pointer could produce a legal ref — `pointers` empty, or every
  pointer rejected. `answerUnbacked: false` only means **at least one** pointer was sliced out of the original
  text and can be replayed verbatim; it does **not** prove the answer content is supported by that text (the
  engine cannot read the answer). `uncertain` is the model's own self-assessment and is **independent** of
  `answerUnbacked`. To judge whether the content holds, take the `evidenceRefs` to
  `recall_read({ evidenceRef })` and re-verify verbatim.
- **`unavailable`.** The `recallProvider` port was not provided ⇒ `status: "unavailable"`; the engine does
  **not** degrade to the main provider and calls **no** provider at all (the same discipline as
  `recall-runner`: port missing ⇒ unavailable, never a fallback).

## Host steer at the turn boundary — `capabilities.hooks.nextUserTurn` (issue #753 C1)

- **The slot.** `capabilities.hooks.nextUserTurn` is a **synchronous** function called as
  `({ runId, round, rounds, usage }) => string | null | undefined` (the argument built at
  `nextUserTurnHook(...)` in `src/loop/orchestrator.js`): `round` is the boundary being asked about,
  `rounds` is a reference to `runLoopState.rounds` (the completed-round records so far) and `usage` is a
  snapshot copy of `runLoopState.usage`. There is **no `state` key** — a host that reads `state` here gets
  `undefined`, so the steer context must be taken from `rounds` / `usage`, not from a `state` object. A `hooks` group value must be a function —
  the `capabilities` schema (`src/loop/capabilities-namespace.js`) rejects anything else with the usual
  unknown/conflict accounting, so a string typed straight into the slot is an error, not a silent steer.
  A returned value must be a string, `null`, or `undefined`.
- **When the host is asked.** Once per turn boundary, in the main loop of `runToolLoop`
  (`src/loop/orchestrator.js`) **after** the top-of-loop `throwIfAborted(signal)` and **before** the round
  slice opens (`const roundStart = messages.length`). That position is the whole contract: an aborted run is
  never asked (abort wins, the `#282` ordering), and the returned text is appended as a **real**
  `role: "user"` turn before the round is built. It therefore reaches the provider as an ordinary user turn,
  is journalled as an ordinary `kind: "message"` row **with a `seq`** (readable through `store.load()`), and
  needs no separate `:control:` row. `round` is the boundary being asked about; the text is consumed by the
  round that starts next, whose `round_start` carries `round + 1`.
- **`null` / `undefined` ⇒ verbatim zero behaviour change.** No row, no event, no ledger difference: a unit
  cell diffs the full ledger rows and the full event sequence of a run with the hook answering `null`
  against a run that never passed the hook, byte for byte (clock / `toolCallKey` / `durationMs` aside).
- **A throw or a non-string answer is never fatal.** It is counted in `diagnostics.steer.rejected` and
  reported through `reportObserverError(..., { channel: "nextUserTurn" })` — the same accounting as a
  `finalGuard` verification failure (count + degrade): the run's `termination`, `verification` and ledger are
  untouched, and nothing is injected for that boundary.
- **Terminal diagnostics.** A run that used the hook returns
  `result.diagnostics.steer = { offered, injected, rejected, lastRound }` (`offered` = boundaries asked,
  `lastRound` = last boundary that injected or was rejected). A run that never passed the hook gets **no**
  `diagnostics.steer` key — the field is additive and non-users see the old shape.
- **Event.** `host_steer_injected` (tier `fact`) on success, carrying `round` and `chars`; declines are
  silent by design, which is why the counters above are the only "hook installed but declined" evidence.
- **Out of scope for C1 (deliberately).** No `config.*` leaf, no timeout knob (the hook is synchronous — a
  slow hook is the host's problem, not the engine's), no consumption point on stop paths (the `followUp`
  semantics are a later slice), no `TranscriptStore` contract change, and nothing in
  `examples/pi-extension` (the extension surface belongs to the C2 slice).

## Store fidelity requirements

A host `TranscriptStore` must preserve the complete `RoundRecord` and complete
message objects, including fields it does not understand. It must not rebuild
records or messages from a field whitelist: required fields evolve with the
implementation, and dropping an unknown field can change engine behavior.

There are two separate fidelity requirements:

- **Display-projection fidelity** means retaining the fields that
  `projectTranscriptForDisplay` reads to produce correct turns, labels, tool
  previews, folded summaries, ordering, and timestamps.
- **Resume/model-context fidelity** means `load()` reconstructs the messages,
  their content blocks, metadata, order, and unknown fields so model replay and
  judge filtering see the same context. A plausible display projection does
  not prove resume fidelity.

The minimum fields relevant to projection and judge correctness include:

| Field | If it is lost |
|---|---|
| `messages[].meta.source` | Synthetic classification falls back to text-prefix heuristics; an injected judge direction hint can appear to be a real user message and can escape the judge's `judge-control` exclusion after resume. The current text heuristic does not recognize its `【Judge 评审意见】` prefix. Absence on an ordinary historical message is not evidence of store loss. |
| `messages[].content[type="tool_use"].id` and `messages[].content[type="tool_result"].tool_use_id` | Tool uses cannot be paired with their results, so the projected tool-result preview is missing. |
| `response.content`, including reasoning blocks | Assistant output, tool calls, or reasoning can disappear from the projection and from the reconstructed model context. |
| `folded` | The folded-round banner and folded-segment treatment are omitted. |
| `foldedRoundRange` | The banner loses the exact collapsed round range. |
| `foldedPayload` | Legacy-only (stop-written, issue #1281): new round records no longer carry it, so a store that never writes it loses nothing — the folded originals live in their own `messages` rows and `recall_read` reads them from the complete ledger. Only an *old* ledger that still carries it and drops it would lose the consultative archive copy (recovery and anchoring never depended on it; `foldedRoundRange` / `navigationRecord` are the pointers). |
| `navigationRecord` | Fold navigation and links to archived artifacts are missing. |
| `summary` | The composed fold summary loses its round action/note fallback. |
| `round` | Turns lose their round number and cannot be ordered by the recorded round. |
| `ts` | Projected turns lose their timestamp. |

A lossy store currently does not cause an error. The projection silently falls
back to text-prefix sniffing for some synthetic messages, `textPreview` when a
response is absent, or `summary` when a marked fold summary is unavailable;
these fallbacks do not detect or report store loss. Hosts are responsible for
proving fidelity, for example by running and extending the assertions in
`test/contract/transcript-store.js` for their own schema and unknown fields.

### Journal row shapes: message rows plus metadata-only round rows (ticket 261021)

Since 0.23.0 the engine writes a message into the journal **the moment it is
formed** instead of once per round. One journal row carries exactly one
message:

```ts
{ round, roundKey: `${runId}:round:${round}`,
  dedupKey: `${runId}:msg:${round}:${seq}`,   // seq counts up from 0 inside a round
  kind: "message", seq, messages: [that one message], ts,
  partOf?: string }                            // shard of an already-written message
```

The round row itself (`<runId>:engine:round:<n>`, built as `record` in
`src/loop/orchestrator.js#runToolLoop`) keeps **metadata only** for new runs:
`response`, `toolUses`, `summary`, `runState`,
`judge`, `wrapup`, `compactionStats`, … — its `messages` field is gone. (The archive
key `toolOutputs` that used to sit in this list is gone too, removed by issue #1266:
an over-limit tool result now persists only its head plus the engine stub, and those
two live inside `messages`.) Issue #1281 additionally stopped writing three more
entries that formerly sat in this list — `textPreview` (a text projection of
`response.content`), `l0facts` (recomputable via `extractL0Facts(messages)`), and
`foldedPayload` (the consultative fold archive, whose originals are in `messages`):
new records omit them, and old records that still carry them are still read verbatim.
`src/store/message-rows.js#foldMessageRows` (called by `load()` of both
built-in stores) folds the message rows back into that round row, so the
host-visible shape of `load()` — and therefore
`records.flatMap((record) => record.messages ?? [])` — is byte-identical to a
journal written before the change **except for the per-message `ts` added by
issue #439** (next bullet; golden: `scripts/message-journal-golden.mjs`, whose
fixture has no message rows and therefore pins the pre-#439 shape).

Consequences for a host store and for host readers:

- `kind`, `seq` and `partOf` are now **fidelity-bearing fields**: dropping them
  makes a message row unfoldable, which leaves it standing on its own in the
  `load()` array. Round grouping happens by `round`, ordering by `seq`.
- **Every logical message folded out of message rows carries its own `ts`
  (issue #439).** A message row stamps `ts` when the message is formed, so
  folding puts that stamp **on the message object**: each logical message in
  the `load()` result has `messages[i].ts`, taken from the **first slice's**
  row (the row that started the message — the same "the anchor is the first
  slice" caliber as issue #430; a `partOf` shard only appends content blocks
  and never rewrites the stamp).
  Without it a host doing timeline/latency analysis had **no timestamp for any
  message that went through the fold**: the carrier row's own `ts` is when the
  **round row** landed, not when the message formed. A row without `ts` (a
  hand-written row, a host store that does not stamp one) produces **no `ts`
  key** on the message — never `ts: undefined`.
  **What the qualifier excludes (two real shapes).** The promise is about
  messages *folded out of message rows*, so a `load()` message that never came
  from a row has no `ts`: (a) a carrier already folded by an older version
  (≤0.24.0, or a host's own fold) and (b) the engine-control body that a
  carrier row carries itself (the control text of a `…:resume` row).
  **The already-folded guard is deliberately blind to the stamp:** it asks
  whether the **same body text** was already folded, and it compares both
  sides with the envelope `ts` stripped (`withoutJournalTs`). So when the
  carrier already carries that same body, the round is skipped **even if those
  messages have no `ts` — or a different one**; they are **not backfilled**.
  This is additive: it changes no existing key, and the engine's own resume
  path deliberately reads the ledger
  as canonical messages **without** the per-message `ts` (`foldLedgerMessages`),
  so a fold input keeps one stable identity across a resume (the reuse key of
  the fold summary, issue #326, is computed over those messages).
  **Do not write a folded message back as a message row.** The `ts` on a folded
  message is a **nested** payload field, not the top-level envelope `ts` that
  the same-key digest drops: re-appending it under the same `dedupKey` is
  judged a payload conflict (`code: dedup_payload_conflict`,
  `differingFields: ["messages"]`; measured — the pre-#439 shape does not
  collide). The four excluded names are exactly the top-level ones, as stated
  in `### Same-key payload conflicts (issue #326)` (“nested `ts` values are
  payload”).
- Do not assume “round rows carry the messages”. The carrier may be
  `<runId>:engine:round:<n>`, `<runId>:round:<n>` (host default key) or
  `<runId>:engine:round:<n>:resume`; if a run crashed before its round row
  landed, the message rows stay in the array unchanged, which is the
  crash-recovery contract, not a store bug.
- Engine control text rows (`<runId>:engine:round:<n>:control:<slot>` from
  `src/loop/orchestrator.js#appendEngineMessagesToTranscript`, and the
  `…:fold:` / `…:ttl:` fact rows from `appendEngineFactToTranscript`) carry no
  `seq` by design, so folding passes them through untouched.
- **A resumed run leaves the ledger closed (ticket 261021).** Running the same
  `runId` again (`resume: true`) rebuilds the context from the ledger alone, and
  the ledger is **append-only**: already-landed rows are never rewritten, a
  resume only appends after them. So after folding, every logical message
  appears **exactly once**, and one tool call has **exactly one result** (same
  `erix.toolCallKey`, same `tool_use_id`) — **every** result becomes a row, not
  only the ones a resume re-executes. Results that had already finished
  executing when the process died (outcome formed, no row in the ledger) are
  written by `journalResumeUnledgeredToolResults` (`src/loop/orchestrator.js`)
  **before** the replay section, through the same writer a replayed result uses;
  both kinds are attached to the crash round's aggregated `tool_result` message
  through `partOf` instead of becoming a new message. The anchor is the row key
  `restoreResume` (`src/loop/resume-manager.js`) reads out of the ledger as
  `resumeToolResultRowKey`; when the crash round landed **no** result row at all,
  the first slice starts the aggregate itself and becomes the anchor for the
  rest. The anchor is always the **first slice** and it never advances with the
  slices: a slice's key is not an addressable `partOf` target (a slice adds no
  logical message, so folding maps its key to the *next* message), which is why
  chaining `partOf` at the previous slice made the third result start a message
  of its own. So **every** result of one crash round folds back into **one**
  aggregated `user` message, no matter how many there are (never one `user`
  message per result), and the `<runId>:msg:<round>:<seq>` sequence keeps the
  issue #326 order. The separate mid-sequence stub path,
  `journalResumeMidSequenceToolResults` (`src/loop/orchestrator.js`), uses that same first-slice anchor.
  Pinned by the `#430` end-to-end cases in
  `test/loop-resume-unpersisted-tool-results.test.js` (the shared crash scene is
  `threeToolCrashScene` (`test/loop-resume-unpersisted-tool-results.test.js`)),
  plus the four-row unit case in `test/store/message-rows-fold.test.js`; before
  the fix the measured fold for three tool calls was `[[t1,t2],[t3]]` and the
  next resume failed `invalid_messages` (issue #430). Before issue #420 that half
  was handed over
  on `resumeUnpersistedToolResults` with a comment promising it would be
  journaled, and nothing read it: its only carrier was the latest-only run
  snapshot, so the next round that really ran a tool overwrote it and that
  `runId` could never be resumed again (`invalid_messages` before the first
  model request, zero requests). **Upgrade-path guard (issue #424):** a ledger
  written before the per-message rows existed keeps the crash round's `assistant`
  body only in the run snapshot, so journaling those results would leave
  `tool_result` rows with no matching `assistant` and the next resume would fail
  the same way. `journalResumeUnledgeredToolResults` (`src/loop/orchestrator.js`)
  therefore first checks a fact `restoreResume` (`src/loop/resume-manager.js`)
  computed over the **folded** ledger entries — does the crash round's body
  already contain an `assistant` message? If it does not, the whole batch is
  skipped (the pre-#420 semantics: memory only, carried by the snapshot), the
  ledger ends up byte-identical to a pre-#420 journal, and exactly one
  `resume_journal_skipped` event (`{type, runId, round, reason, count}`) is
  emitted on `onEvent`. One host-visible ordering detail:
  the crash round's carrier row `…:engine:round:<n>:resume` is written **after**
  the host's `:input:` row, and folding places the body at the carrier's
  position (`load()` returns records in append order), so the resume prompt can
  precede the crash round's body in `load()` output; the model context is not
  affected by that order — `restoreResume` (`src/loop/resume-manager.js`) keeps
  the `:input:` row as a tail and splices it after the replayed results.
  Real model endpoint guard: `examples/resume-real-e2e.test.mjs` (`ERIX_E2E_MODEL=1`:
  real process SIGKILL → same `--session` resume → ledger closure / no loss /
  no duplicate execution / half-line quarantine).
- **Read the ledger through `load()`, never by re-folding raw rows by hand.**
  `foldMessageRows` (`src/store/message-rows.js`) is the only read side, and since issue
  #401 it is **public API**: `import { foldMessageRows } from "erix-agent"`. A host store
  that assembles its own `load()` return value calls it — the module's deep path is not in
  the package `exports`, and before #401 the function was not reachable from a packed
  install at all (`ERR_PACKAGE_PATH_NOT_EXPORTED`), so “implement the fold yourself” was
  the only thing on offer. A reader that re-implements the fold — de-duplicating messages on a
  content fingerprint, say — silently drops legitimate repeats: two long messages that
  share their first 400 characters collapse into one, and any census derived from that
  array is wrong in a way that depends on the payload text (a “did the CLI really run ≥2
  tool-result census from `createFileTranscriptStore({ dir }).load(runId)`.

### The row shape on disk is not the shape after `load()` (issue #361)

These are two different shapes, and only the second one is what a host reads.
Issue #353 was a host reading the first one and reporting a 0.23 regression that
does not exist.

**What `load(runId)` returns is the folded shape.** `foldMessageRows`
(`src/store/message-rows.js`) runs inside `load()` of both built-in stores —
`createMemoryTranscriptStore` (`src/store/memory.js`) and
`createFileTranscriptStore` (`src/store/file.js`) — and re-attaches the body of
every `kind: "message"` row to that round's carrier row before the array is
returned. `isRoundCarrier` (`src/store/message-rows.js`) is the predicate that
decides which row is the carrier. A host `TranscriptStore` must produce the same
result: folding is the read side, and it is not optional.

**What sits on disk is not that shape.** In the journal, the round carrier row
(`<runId>:engine:round:<n>`) carries metadata only and has **no `messages` key**
at all; the bodies live in their own `kind: "message"` rows. So counting rows,
counting rounds, and reading a body all have to go through `load()` — never
through a hand-rolled pass over the raw lines. A reader that takes the raw
journal and flattens `record.messages` gets an empty array, not a transcript.

**Row count ≥ round count is normal (since #326).** Besides the message rows, a
`load()` result also carries engine fact rows (`…:engine:round:<n>:fold:<fp>`
and `…:ttl:<fp>`, which are `messages: []` by construction) and engine control
rows (`…:engine:round:<n>:control:<slot>`, which do carry `messages` but no
`seq`). So “one record per round” has not been true since that change. A host
materializer — anything that turns `load()` output into rounds for display, for
a queue, or for a second store — must merge by `round` and de-duplicate by
`dedupKey`; it must not assume a one-to-one record-to-round mapping. That is
what issue #328 group C asks of the station and touwaka materializers, and this
paragraph is its authoritative source in this repository.

**One checkable criterion.** After `load()`, a round record's `messages` array
holds the `tool_use` block and its paired `tool_result` block — as two messages,
but inside the same record. That is the line between `[ok]` and `[pending]` in
the #353 probe: with folding in place, a resumed run rebuilds the governed
timeline with the tool call marked `[ok]`; without folding the use and the
result sit in different rows, cannot be paired, and the same timeline reads
`[pending]`.

### The fold is public API, and the engine covers one fallback (issue #401)

**Two symptoms of an unfolded store** (a `load()` that returns the on-disk rows as
they are — the real-upstream case behind issue #401):

1. **The governed timeline reads `[pending]` instead of `[ok]`.** A `tool_use` and its
   `tool_result` land in two different records, so they cannot be paired; the timeline
   entry for that round is built as “called, never answered”.
2. **One round is counted as many.** Every message row is its own record, so anything
   that counts records — the governor's round history, a `l0facts` re-extraction, a
   “how many tools did this run really call” census — reads the body of one round as
   several messages.

A third shape is not a symptom but a bug of its own: a store that folds **and** keeps the
raw message rows returns the same round body twice (measured: `assistant+user+assistant+user`
for a two-message round).

**What the engine does now.** `restoreResume` (`src/loop/resume-manager.js`) folds the
value `store.load()` returned once more before it rebuilds the context, so the resume path
no longer depends on the host having folded. The fold itself skips a round whose carrier
row **already holds that round's folded body** (`foldMessageRows`, exported from the
package root), which is what keeps the “both copies” shape from doubling the body.

**Still fold it yourself.** That fallback covers the **resume path only**. The display
projection (`projectTranscriptForDisplay`, `bin/display/projection.js`) reads `load()`
output directly and is still wrong on an unfolded store, and so is every other reader you
wrote against `records.flatMap((record) => record.messages ?? [])`. Folding belongs inside
`load()`; `foldMessageRows` is now reachable from a packed install so that the obligation
is actually fulfillable, and `test/contract/transcript-store.js` now asserts it — three
cells that a pass-through store fails (measured: 22 existing cells green, all three fold
cells red).

## Tool result fact and field ownership (issue #284 / #285)

Every `tool_result` the engine produces is one **fact object** built at a single
construction point: `buildToolResultFact()` in `src/tool-fact.js`, re-exported from the
package root together with the constant below. “Who owns which field” is itself a
published constant, `TOOL_RESULT_CONTRACT`, and three parties consume that one copy: the
constructor writes its paths from it, `test/contract/tool-result-envelope.js` generates
this section against it in both directions (including the EN/CN statement counts). Add or
rename an engine field anywhere and the other two go red instead of quietly disagreeing.

Three hard rules:

1. host extensions may only be written into `metadata`; the engine never reads them out
   again to overwrite an engine fact;
2. engine facts may only be written into `erix`; the constructor writes that namespace
   last, so a host key flattened onto the top level cannot overwrite it;
3. `is_error` stays at the top level — it is a wire field, not a namespace member.

`metadata` and `erix` are **reserved top-level key names**, registered as
`TOOL_RESULT_CONTRACT.reserved.topLevelKeys`. Since the retirement below there is no
flattening step left, so those two names are the constructor's outright rather than
"skipped by a filter": a host extension carrying one of them can only ever live inside the
host namespace, readable at `metadata.metadata` / `metadata.erix`. Before the retirement the
same-name key used to be written to the top level and then overwritten by its namespace one
statement later, so what survived depended on write order rather than on ownership. The
other four top-level names — `type`, `tool_use_id`, `content`, `is_error` — are **not**
registered as reserved, and this change deliberately does not change that registration (that
tightening is a separate decision, not this one's). What *did* change as a side effect is
worth knowing: while host keys were flattened onto the top level, a host extension spelled
`content` or `is_error` overwrote the protocol field; host extensions now have no path to the
top level at all, so they can no longer reach those fields.

The constructor never spreads `metadata` onto the top level, and since this change it writes
**no other top-level key at all**: an engine-built `tool_result` contains exactly the
protocol fields plus `metadata.*` plus `erix.*`. Nothing in `erix` or
`metadata` is sent to the provider: the wire converter serialises `tool_result` from
an explicit field list, so the two namespaces are `onWire: false`. The output-hygiene,
aggregation and fold layers only ever replace `content`; the fact fields survive them.

### The field lists (anchored against `TOOL_RESULT_CONTRACT`)

The required protocol fields are `type` / `tool_use_id` / `content`. There is exactly one
conditional protocol field, and it is `is_error`: present only when the result is an
error or an interruption. The engine namespace has exactly five fields, every one of them
addressed as `erix.<field>`: `toolCallKey` / `round` / `durationMs` / `executionStatus` /
`success`. The host namespace is a single key holding whatever the executor returned.

| Field | Owner | Written when | Meaning |
|---|---|---|---|
| `type`, `tool_use_id`, `content` | protocol | always | `tool_use_id` is the provider pairing key: the engine reads it and never rewrites it (`groupIntoRounds`/`validateMessages` and run-snapshot replay lookups depend on it). |
| `is_error` | protocol | only error/interrupted results | Wire field, top level by design. |
| `erix.toolCallKey` | engine | every `tool_use` the engine accepts, and every result built from one | Cross-channel identity: one allocation per accepted call, carried by the first recognisable stream fragment, the `tool_use` block (and therefore the persisted block and the `tool_use` event clone), the `tool_result`, and the projection. Resume and replay **reuse** the persisted value; a value is never regenerated for a call that already had one. A provider pairing id is **not** an identity and is not guaranteed unique inside a run (per-round index prefixes, or the `call_legacy` fallback for malformed responses), so the same id reappearing in a later round is a **new call** and gets a new key: a key is inherited only where the call is confirmed to be the same one — the replay window of the current round, or the one pending call restored from the crash site. **Pre-contract records stay keyless on both ends** (see the carve-out below). |
| `erix.round` | engine | the call actually executed | The **execution** round. It is not the event envelope’s `round` (the delivery round), and the two are deliberately not merged. |
| `erix.durationMs` | engine | the executor promise settled or rejected | Milliseconds from “immediately before the executor is invoked” to “that promise settled or rejected”. |
| `erix.executionStatus` | engine | special states only | `intercepted` / `interrupted` / `rejected`. The existence condition is machine-readable as well: `TOOL_RESULT_CONTRACT.engine.fields.executionStatus` carries `writtenFor: "special states only"` plus `presentValues` (`src/tool-fact.js`), so a host that reads only the constant must not assume the field exists on every result block (issue #286). `rejected` (issue #409) means the call's arguments could not be parsed, so the tool **never ran** and the result content is the parser's verdict. |
| `erix.success` | engine | every result whose executor settled | The engine-normalised boolean (`success !== false`). Written unconditionally since the retirement of the top-level `success` key: with the top level gone, writing it only when the host declared a verdict would make "succeeded" and "no verdict declared" indistinguishable. A call that never ran (judge interception, interrupted replay) has no verdict and therefore no field. |
| `metadata.*` | host | whenever the executor returned extensions | The only namespace a host may write. |

### `durationMs` is measured at executor settle, and absent means unknown

`durationMs` covers exactly one interval: from immediately before the executor is invoked
to the moment that promise settles or rejects. It deliberately **excludes** the
`onToolResult` rewrite, output hygiene, and the per-round aggregation budget. A missing
`durationMs` means **unknown — not 0**: a call that never ran (judge interception), an
unsafe call replayed as interrupted, and a call aborted before its executor settled all
report no duration, and rendering `?? 0` turns “we do not know” into “it was instant”.
All six executor return forms (`string`, `number`, `{content, metadata}`, the legacy
`{data}` shape, a returned `Error`, and a thrown non-abort error) carry a duration,
because “it threw after 40 ms” is a fact too.

This is a tightened definition on one path, and the retirement closed the gap: the legacy
top-level `duration` key used to keep its historical behaviour, which included the
`onToolResult` rewrite time **only** when that hook returned a structured object, so during
the dual-write window the two numbers legitimately differed on that path. That top-level key
is retired now, so `erix.durationMs` is the only duration the engine publishes — one
measurement, one口径, no pair of numbers to reconcile.

### What retired with the end of the dual write

T1 promised one minor of dual writing; this is the change that ends it. The engine **no
longer writes** any of these top-level names, so a host still reading them has to move
(recorded as `Changed (BREAKING)`):

| Retired top-level name | New home |
|---|---|
| `erixRound` | `erix.round` |
| `duration` | `erix.durationMs` |
| `executionStatus` | `erix.executionStatus` |
| `success` | `erix.success` |
| any host key flattened to the top level | `metadata.<host key>` |

Two halves to keep straight:

1. **Writes stopped.** `buildToolResultFact()` has no flattening parameter left, so a retired
   name cannot come back from any call site. An engine-built `tool_result` carries exactly
   `type` / `tool_use_id` / `content` (plus `is_error` for error and interrupted results),
   `metadata.*`, and `erix.*`. A host extension spelled `content` or `is_error` can no longer
   overwrite a protocol field either; it is readable at `metadata.content` / `metadata.is_error`.
2. **Reads stay for one generation.** Records written before this upgrade may still carry
   those names, and every reader prefers `erix` and falls back to the top level: the TTL fold
   (`src/loop/tool-result-ttl.js`, the age marker), the display projection
   (`bin/display/projection.js`, execution status), the resume replay path
   (`src/loop/orchestrator.js`, which returns the recorded block as it is instead of
   recomputing or back-filling), the per-round aggregate budget (`src/loop/aggregate-budget.js`,
   “an interception is not output”), the judge timeline and conversation renderer
   (`src/reflection/judge.js`), the L0 objective facts (`src/reflection/l0.js`), and
   `hasSuccessfulToolResult` (`src/loop/messages.js`). `TOOL_RESULT_CONTRACT.legacy` carries
   the same list with `written: false` and that read window, so the constant — not prose —
   is what says what is retired.

The one place where this change **adds** information instead of moving it: `erix.success` is
written for every result whose executor settled, not only when the host declared a verdict.
Its value is the same expression the retired top-level key used (`success !== false`), so
nothing a host relied on changed meaning; `success: 0` used to reach the top level as the raw
`0`, while `erix.success` has been the normalised `true` since T1 — that normalisation is not
new here.

### Existence matrix

The matrix is the acceptance table of `test/contract/tool-result-envelope.js`: one row per
row below, plus the reverse assertions (interception carries no duration, replay never
recomputes, a host key is present **only** in `metadata` and never at the top level, none of
the retired top-level names reappears anywhere, and the provider `id` is never rewritten).

| Case | erix.toolCallKey | erix.round | erix.durationMs | is_error | erix.executionStatus | record in B |
|---|---|---|---|---|---|---|
| success (string / number / structured / legacy all behave the same) | yes | yes | yes | absent | absent | yes |
| failure (returned Error / thrown non-abort) | yes | yes | yes | yes | absent | yes |
| judge interception | yes | absent | absent — never executed | absent | intercepted | yes |
| arguments could not be parsed (issue #409) | yes | absent | absent — never executed | yes | rejected | yes |
| resume replay of an unsafe interruption | yes, the persisted value | absent | absent | yes | interrupted | yes |
| replay of an already-completed result | yes, same value | original value | original value, never recomputed | original value | original value | reuses the original record |
| abort before the executor settles | present on the tool_use | absent | absent | absent | absent | may be absent |

`erix.success` is not a matrix column on purpose: the input side is the executor’s return
shape (`{content, success:false}`, with the historical `value.success ?? metadata.success`
compatibility read), while the output side is the normalised boolean in `erix.success`,
written for every result whose executor settled. The two sides must not be confused: an
**executor return** carrying `metadata.success` does participate in that normalisation (it is
the historical compatibility read above), so an executor can still report failure that way;
but a **host** that writes `metadata.success` into an already-produced `tool_result` (inside
`metadata.*`) changes only the record — `erix.success` is written by the engine at settle time
and is never re-derived from `metadata.*`.

### The one equation between the live event stream and the transcript

`tool_use` / `tool_result` events are emitted before the `RoundRecord` exists, so the
event stream is not derived from the record. Exactly one equality is promised: for a call
that was committed, the fact in the event and the block stored in the record carry the
same `toolCallKey`, the same pairing id, the same `is_error`, the same `erix.*`, and the
same `metadata` — two clones of one object. `content` is not part of the equation (a fold
may rewrite it), event envelopes and stream deltas never enter the record, folding never
flows back into an earlier event, and when a run aborts or the append fails the record may
simply be missing — the engine never invents a record to make the equation hold.

### Carve-out: replaying a record written before this contract

A run snapshot written before the fact contract carries no `erix` at all. Replaying such a
record is the one case where **both ends of one call legitimately have no `toolCallKey`**:
the engine replays the recorded result verbatim (it never rewrites a stored fact) and, for
that round, deliberately does **not** claim a key for the paired `tool_use` block either.
Missing on both ends is the truthful state — inventing a key would leave the `tool_use` end
carrying an identity the `tool_result` end does not have, which is worse than both being
absent, because a host could then not tell which side to trust. Concretely:

- the engine fabricates nothing: no `erix` object, no top-level `toolCallKey`, nothing
  derived from the pairing id;
- a host must therefore treat `toolCallKey` as **optional per call, not optional per
  version**: a run that resumes from a pre-contract checkpoint can intermit keyless facts
  with keyed ones, and must key its own card by the pairing id for the keyless ones;
- calls accepted after the upgrade are unaffected — they always carry a key on both ends.

This is asserted by `test/contract/tool-result-envelope.js` ("复放升级前的已记录结果").

## Event tiers and the cleanup predicate (issue #743)

A host that persists every `onEvent` record pays for it in bytes: on a real host database the
event table was **91.6% of the whole database**, and `*_delta` types were **99.2% of its rows**.
The contract never said which of these types are safe to delete, so the host's only safe default
was "delete nothing" and the table grew forever. This section is that missing statement: a tier for
every `LoopEvent` / `onEvent` type and every streaming-fragment name the engine emits (the
diagnostic error channel's records are deliberately outside this table — see "What this enumeration
deliberately does not cover" below), one executable predicate, and the shape of what is left behind
after a delete. The engine side is data, not prose — `src/loop/event-tiers.js`, re-exported from
the package root:
`EVENT_TIERS`, `EVENT_TIER_VALUES`, `EVENT_TIER_FACT` / `EVENT_TIER_STREAM` / `EVENT_TIER_DERIVED`,
`HOST_SIDE_EVENT_TYPE_NAMES`, `RUN_TERMINAL_STATUSES`, `RUN_CLEANUP_SAFE_STATUSES`, `eventTierOf()`
(and the predicate's own implementation `streamCleanupEligible()`).

The three tiers, and the failure direction:

- **`fact`** — the event is the only durable copy of that fact. Deleting it loses history. Never deletable.
- **`stream`** — a per-token fragment of something that has a durable assembled copy elsewhere. The
  only tier the predicate may ever delete — but “elsewhere” is a fact about the **host's** storage,
  which no tier column can prove, so the predicate additionally asks the host for that evidence.
- **`derived`** — a projection or counter over facts already durable elsewhere **and** carrying no
  field that copy lacks, so the host can recompute it or drop it.
  **No type in this table is currently `derived`.** The three candidates were demoted to `fact` when
  this slice could not establish a second durable copy for each one; the tier value stays so a future
  recomputable projection has a legal home instead of growing a fourth tier.
- **Unknown type ⇒ keep.** `eventTierOf()` answers `undefined` for a name this table does not know.
  A host that treats "unknown" as deletable deletes the next event type this engine grows.

Why those three are `fact` and not `derived` (issue #743 review, must-fix 2 — each claim was checked
at the emission site, and two of them were wrong in the first draft of this section):

- `recovering` is emitted **before** the retry backoff waits (`src/loop/provider-runner.js`: the
  emit, then `await waitForRetry(delay)`). Aborted during that wait and the next `attempt` never
  exists, so “which attempt, out of how many” has no second copy.
- `recovered` is a **retry**-success notification (same file, emitted after the provider returned,
  only when this round had failed once before) — **not** a resume notification, which is what the
  first draft of this section claimed. The assembled assistant message in the ledger does not record
  that   it was attempt N, and recovery rows do not persist this notification.
- `tool_output_aggregate` carries the **decision** fields (`action`, `reason`, `budgetTokens`,
  `inlineTokens`, `costTokens`, `projectedTokens`, `contentLength`). The transcript and the archive
  store the **bytes** and the rewritten `tool_result`; none of those numbers are persisted anywhere.
  “The output bytes exist elsewhere” is not “the aggregation decision was persisted too” — the review
  caught exactly that conflation.

| Event type | Tier | Deletable | Why |
|---|---|---|---|
| `delta` | `stream` | yes | One assistant-text fragment. The assembled text is in the round record's assistant message. |
| `tool_call` | `stream` | yes | One argument fragment. The assembled call is the `tool_use` event and the record's `tool_use` block, carrying the same `toolCallKey`. |
| `reasoning_delta` | `stream` | yes | Reasoning fragments. This is the engine's own name — it is **not** `thinking_delta`, which is a Responses-API wire value. |
| `assistant_delta` | `stream` | yes | A host-side spelling, not an engine name: the engine says `delta`. Registered in `HOST_SIDE_EVENT_TYPE_NAMES` so a lookup by the stored value still resolves. |
| `tool_call_delta` | `stream` | yes | Same, for `tool_call`. |
| `tool_use` | `fact` | no | Emitted once per accepted call, after the identity key was attached. No later event repeats it. |
| `tool_result` | `fact` | no | The fact clone. It is emitted **before** the `RoundRecord` exists, and `content` is explicitly outside the event↔record equation (a fold may rewrite the record's copy), so this event can be the only pre-fold copy. |
| `tool_replay_decision_required` | `fact` | no | The ask itself. Nothing durable else records it, and the host's answer has to be joinable to it. |
| `round_start` | `fact` | no | Round boundary. |
| `round_end` | `fact` | no | Round boundary and the per-round ledger line. **Payload is contract, not implementation detail** (issue #835): `round` (number), `finalText` (string, the round's complete accumulated assistant text — `""` when the round produced none), `stopReason` (string, the provider's own spelling) and `usage` (object, the same accounting shape as the `usage` event). Hosts read `finalText` as the durable text of a finished round; it is the **event face** of the same fact the ledger message rows carry, so it must not be removed, renamed, moved into the round record, or dropped in a file-layout migration (see the retirement work in #827). Removing it is a breaking change with an upgrade guide, not a "slimming" change. **Additive since issue #872**: `runStateInject` (object) appears **only when this round really performed a run-state injection** — absence is the negative answer, the key is **never written as `false`** (same convention as `finalTextFallback` in #476 / `finalTextShape` in #862). Sub-keys: `lowBudget` (boolean, this round was inside the low-budget gate `remainingRounds <= 2` at some injection), `request` (boolean, channel B ran at least once this round: the run-state block was appended to the request-view tail), `persist` (boolean, channel A ran at least once this round: the run-state block was persisted onto the summary block), `remainingRounds` (number, rounds left at that moment), `injections` (number, how many run-state injections happened **this round**, 1 or 2 — more for future shapes). ⚠ **A single round may inject more than once**: `compactBeforeRound` is called both at round start and again inside a `max_tokens` continuation, and each call may inject. The three booleans are therefore the **union of the channels used during the round, not the last injection** (a round that went channel B at start and channel A in a continuation reports both `request` and `persist` true, with `injections: 2`). `remainingRounds` is constant within a round (`effectiveMaxRounds - budgetRounds`; injecting neither adds round budget nor changes rounds already used), so it is simply the value at that round. It exists so a #862 reproducer can see at a glance whether a leaking round was exactly an injecting round; the key records the decision the engine already made — no injection behavior (threshold, content, round count, the two one-shot gates) changes. **Since issue #1261 (review round 2, additive) it also carries `budget` on **every** round: `{rounds, runRounds, maxRounds, remainingRounds}`, where `runRounds` and `remainingRounds` are counted against **this call's** budget (`runRounds` restarts from 0 on resume while `rounds` keeps the cross-resume identity number) — exactly the arithmetic the low-budget injection uses. `runStateInject` stays one-shot (its flags are consumed once), so before this key a host could not see the remaining rounds shrink inside one run. |
| `usage` | `fact` | no | The accounting line the round-ledger-vs-engine-overhead reading depends on. |
| `round_usage` | `fact` | no | issue #437 (observation slice, additive): the **per-round output** accounting line — emitted at round end **only for a round whose main model actually reported a finite `usage.output_tokens`**; a round that never got usage emits **nothing** and writes **no** ledger entry ("provider reported nothing" and "produced 0 tokens" are different facts, so `0` is not substituted). Carries `round` (number), `outputTokens` (this round's main-model output, `max_tokens` continuations folded into one entry; a retry attempt that threw contributes nothing), and `inputTokens` (only when > 0). Sibling of `usage` at the round boundary, same accounting-fact precedent — the host's "how much did each round output" reading depends on it, so `fact`, not deletable. The same numbers also land durably in `deterministic.roundOutputTokens` (run state: last 32 entries, restored across resume) and the round record's `usage`, so this event is the live face of a fact that is also queryable after the fact. **Ordering boundary (not atomic)**: the event fires *before* the run-state save and the round-record append, so on a persistence failure or a crash mid-round the host may have seen an event whose ledger entry does not exist yet, and a resume that replays a round can emit that `round` again. Treat the durable ledger as authoritative and de-duplicate events by `round`. |
| `attempt` | `fact` | no | One per retry attempt. Delete it and "which attempt produced this" is gone, including the retried-call count. |
| `compaction` | `fact` | no | That a compaction happened at this round is the fact. |
| `compaction_deferred` | `fact` | no | A compaction was deferred — nothing durable records the deferral. |
| `max_tokens_tool_use_dropped` | `fact` | no | A `max_tokens`-truncated response that carried a `tool_use` was discarded with its whole round — the ledger has no message row for it, so this event is the only durable copy of which calls were dropped, which `toolCallKey` they were streaming under, and what the `maxTokens` limit was. |
| `compaction_strategy_fallback` | `fact` | no | **Name kept, emission point gone (issue 261201-07).** The event stays in the tier table because it is a published contract name, but the mechanical budget fallback that used to emit it is deleted, so a run no longer emits it. A fold that still does not fit is handled by round splitting (`splitRoundForBudget`); if that also cannot fit, the request fails on its own (`context_window_exceeded`). |
| `board_rejected` | `fact` | no | The new whiteboard was rejected (over the window-derived board budget — `clamp(floor(window × 0.5%), 300, 4000)` tokens, `1500` when no window is configured (issue #1195) — / empty over non-empty) and the board kept its previous value — the only record that a fold's board was dropped, not silently truncated. One special case: on a resumed run whose context window shrank (no resize within a run), the rejection is reported with `round: 0` and **clears** the board instead of keeping it (the stored board no longer fits the current window's budget; `board` is absent from the persisted run state and the `board_rejected` record is the explanation). |
| `final_guard` | `fact` | no | The verification verdict for this run (see the verification section; `guard_error` / `unverified_error` runs are exactly the ones a host re-audits). |
| `final_guard_extend` | `fact` | no | The extension request and its outcome. |
| `forced_final` | `fact` | no | The wrap-up forced a final answer; it is part of the termination story. |
| `run_outcome` | `fact` | no | The terminal run-level aggregate (`runOutcomeRecord()`), appended once the run outcome is settled; the host joins it to the judge records by `runId`. |
| `judge` | `fact` | no | The decision record on the `onJudge` channel. It is **not** a `LoopEvent` type — the record carries no `type` field at all (`emitJudge` spreads `{ ...correlation, ...info }`) — so the tier is keyed by the channel name the host stores it under. |
| `resume_journal_skipped` | `fact` | no | A durability decision: the journal was skipped. The event is the record. |
| `history_block_budget` | `fact` | no | issue #1012 ②: emitted on **every** compaction pass where the API input projection is finite (not only when the block actually changed — a pass that strips and re-inserts the same text still emits), after the engine recomputes the two budget estimates against the **final** `compactedMessages` (`tokensAfter` and the co-sourced `apiInputAfter`). These are the exact numbers the safety layer acts on between the compaction point and the safety pass; the in-memory `compaction_budget` stat is computed separately by `buildCompactionStats` under its own projection, so this event is the only durable copy of "the safety layer used the final-message estimate, not the pre-insert stale one". |
| `resume_input_dropped` | `fact` | no | A resume call passed `initialUserMessage` / `initialMessages`, which a resume does **not** read (the ledger is the only source of the conversation). The event names the dropped fields (`fields[]`, names only — it never stores the text); nothing else records that the turn was dropped, so this is the only trace. Feed the new turn with `appendUserTurn` instead. |
| `model_metadata_missing` | `fact` | no | One-shot diagnostic; the event itself is the only durable record. |
| `persistence_capability_degraded` | `fact` | no | Same. |
| `store_folds_channel_absent` | `fact` | no | Same (ADR-022: store lacks the folds channel; one-shot degrade diagnostic). |
| `budget_below_working_set` | `fact` | no | Same. |
| `config_override_conflict` | `fact` | no | Same. |
| `context_unknown_option` | `fact` | no | Same. |
| `user_turn_guard_unrecoverable` | `fact` | no | Same. |
| `final_text_textualized_tool_call` | `fact` | no | issue #862: the engine judged the **final text** to be a textualized tool call (the upstream encoded the call into `content`). The verdict itself is the fact — `result.finalTextShape` lives only in memory, and the round record keeps the raw bytes without recording that judgment or which `marker` hit. Deleting this event makes a silently-undelivered `completed` run unaudit able again. |
| `host_steer_injected` | `fact` | no | issue #753（C1）: one per successful turn-boundary steer injection, carrying `round` and `chars`. The injected turn's prose is durable in the transcript, but "this user turn was host-steered, in round N" exists only here — and a host that never sees an injection cannot tell "declined" from "hook missing". |
| `deliverable_blind` | `fact` | no | issue #881: the deliverable criterion **could not decide** this run (any of the three `finalGuard` payload blind-spot keys — `fileWritesBlind` / `fileWritesBlindToExec` / `execWriteUnresolvedCount > 0`). Those three counters live **only inside the payload** (memory; they vanish with `result`, no ledger row), and the verdict side still says `ok: true` (#711's semantics, unchanged) — so this event is the only durable copy of "it could not be decided". Deleting it makes a "criterion passed" run indistinguishable from a "never decidable" one. |
| `tool_output_aggregate` | `fact` | no | The aggregation **decision** (`action`, `reason`, `budgetTokens`, `inlineTokens`, `costTokens`, `projectedTokens`, `contentLength`). The transcript/archive keep the bytes, not these numbers — see the demotion note above. |
| `recovering` | `fact` | no | Emitted before the retry backoff waits; aborted during the wait and no later `attempt` exists to reconstruct it from. |
| `recovered` | `fact` | no | A **retry**-success notification (not resume). Nothing durable records “this answer was attempt N”. |

**How the list is derived — it is not copied from this document.**
`test/event-tier-coverage-743.test.js` re-derives the emitted names from the emission call sites in
`src/` (six emitter families: `emitEvent({ type: "…" })`, the launch-time `onEvent?.({ type: "…" })`
direct calls, the assembly port's `port.emit("…", …)`, the event-assembly helper
`runOutcomeRecord()`, and the streaming `queueEvent({ type: "…" }, …)` plus
`dispatchAttemptEvent(…)`), and asserts in both directions: every emitted name has a tier (T1), and
every key in the table either has an emission site or is a registered host-side spelling (T2). The
extractor itself is pinned on a synthetic source (T3) so the guard cannot go green on an empty set,
and each family must still be present in the tree (T4). Adding an event type without grading it
therefore reddens that test — the defect this ticket is about cannot be introduced silently.

**Three names in the table are not engine emissions.** `assistant_delta` and `tool_call_delta` are
the spellings a host writes into its own column: a scan of `src/`, `bin/` and
`examples/` finds zero occurrences of either string **outside this table file** — T6's haystack
filters out `src/loop/event-tiers.js` itself, the one place the two host-side spellings legitimately
appear (the registered alias strings); the engine's own names are `delta`
and `tool_call`. `judge` names the `onJudge` **channel**, whose record has no `type` field at all.
They are registered in `HOST_SIDE_EVENT_TYPE_NAMES` so `eventTierOf("assistant_delta")` resolves to
the same tier as `delta`, and the table refuses a registered alias whose target has a different tier
at load time. No classification asked for by the ticket moved: `tool_call_delta` /
`reasoning_delta` / `assistant_delta` are `stream`, and `tool_use` / `tool_result` / `round_end` /
`usage` / `judge` / `compaction` are `fact`.

**What this enumeration deliberately does not cover.** The table covers the `LoopEvent` / `onEvent`
observer surface plus the three streaming-fragment names. It does **not** cover records that travel
the diagnostic **error** channel: `persistence_error` (`persistenceErrorEvent()` in
`src/loop/orchestrator.js`) is reported through `diagnostics.error` and `onPersistenceError` and
booked by `src/loop/error-ledger.js`; it never passes `emitEvent` / `onEvent`, so it is not an
`onEvent` row and it is not in `EVENT_TIERS`. A host that stores it anyway gets `undefined` from
`eventTierOf()` — “unknown ⇒ keep”, the safe side. `test/event-tier-coverage-743.test.js` (T10)
pins all of that, so nobody reads this table as “every engine diagnostic”. (T11 additionally reddens
when a **new emitter primitive** appears that neither the six families nor the registered
look-alike-non-emitters know, so the guard cannot quietly shrink to a smaller surface.)

### The cleanup predicate

`type ∈ stream ∧ run.status ∈ cleanup-safe terminal ∧ assembled copy durably readable ∧ ts < now − retention`
⇒ deletable. **All four**, in that order. Every one of them is fail-closed — a missing argument is
answered “keep”, never “delete”:

```js
import assert from "node:assert/strict";
import { streamCleanupEligible } from "erix-agent";

// The predicate lives in src/loop/event-tiers.js and is re-exported at the package root.
// `ageMs` is `now - ts`; `retentionMs` is the host's own window and stays the host's argument.
const retentionMs = 30 * 24 * 60 * 60 * 1000;
const olderThanThat = 45 * 24 * 60 * 60 * 1000;
const durable = { assembledCopyPersisted: true }; // the host's evidence: the round record is readable
assert.equal(
  streamCleanupEligible({ type: "assistant_delta", runStatus: "succeeded", ageMs: olderThanThat, retentionMs, ...durable }),
  true,
); // all four hold ⇒ deletable
assert.equal(
  streamCleanupEligible({ type: "tool_result", runStatus: "succeeded", ageMs: olderThanThat, retentionMs, ...durable }),
  false,
); // a fact is never deletable
assert.equal(
  streamCleanupEligible({ type: "assistant_delta", runStatus: "failed", ageMs: olderThanThat, retentionMs, ...durable }),
  false,
); // terminal but written on the throwing path: no assembled copy is guaranteed
assert.equal(
  streamCleanupEligible({ type: "assistant_delta", runStatus: "succeeded", ageMs: olderThanThat, retentionMs }),
  false,
); // no evidence the assembled copy landed ⇒ keep
assert.equal(
  streamCleanupEligible({ type: "assistant_delta", runStatus: "succeeded", ageMs: olderThanThat, retentionMs: -1, ...durable }),
  false,
); // a negative window is a typo, not “delete everything”
```

**Terminal is not the same as “the answer was persisted”.** `runStatus` is **this repo's** status
name, the status name the host derives from the result, not a host database column. The terminal
set is `RUN_TERMINAL_STATUSES` — `succeeded`, `unverified_error`, `guard_error` (all three chosen by
`finish()` from the verification status), `aborted`, `failed`
(`signal?.aborted ? "aborted" : "failed"` on the throwing path). The predicate accepts
only `RUN_CLEANUP_SAFE_STATUSES` = `succeeded` / `unverified_error` / `guard_error`: those are written
after the loop reached its normal end and produced a result. `failed` and `aborted` are excluded
because a throw can happen **after** the provider streamed fragments and **before** any assembled
assistant text exists — on those two the fragments may be the only bytes that round ever had. This
covers the half the engine can know; the other half is the host's evidence:

- `assembledCopyPersisted` — pass `true` only when the host can actually point at the assembled
  counterpart (e.g. the round record carrying the assistant message / the `tool_use` input reads back
  through `store.load(runId)`). A run whose store writes no round records, or a host that cannot show
  the copy, passes `false` (or omits it) and nothing is deleted. Only the literal `true` counts.
- `persistenceFailed` — `true` for a run whose persistence reported a failure (`persistence_error`, a
  throwing `appendRound`) refuses deletion regardless of the other three:
  the copy the predicate would be leaning on is exactly the one that failed.

`running` — written at start and at every resume — is deliberately **not** terminal, so an in-flight
or crashed-and-unfinished run keeps its fragments. Two host-side names worth naming: `cancelled` and
`expired` are host column values with no engine counterpart, and `persistence_failed` is a
`termination.reason`, not a status. `test/event-tier-coverage-743.test.js` re-derives both lists:
T7 checks the terminal names against the host upgrade guides and re-derives the safe subset from
what `finish()` writes (so `failed` / `aborted` cannot creep back in), and T8 pins every failure
direction of the predicate, including the negative window.

A host's cleanup statement is then one `DELETE` over its own table, with the tier column filled
from `EVENT_TIERS` at insert time (filling it at read time is how a tier migration silently changes
what old rows mean). The two evidence columns are host-computed columns, filled from what the host
can verify — not from the tier:

```sql
DELETE FROM run_events
 WHERE tier = 'stream'
   AND run_status IN ('succeeded', 'unverified_error', 'guard_error')
   AND assembled_copy_persisted
   AND NOT persistence_failed
   AND ts < now() - INTERVAL '30 days';
```

### What replay degrades into afterwards

- Typewriter replay of an old round is gone. Fragments are the only per-token record, so a re-render
  of a deleted round shows the final text arriving at once instead of typing out.
- Everything with a durable copy stays: the assembled `tool_use` / `tool_result` facts (same
  `toolCallKey`, same `erix`), the round boundaries and the `usage` ledger, the `attempt` retry
  trail, and the verdicts — `judge`, `final_guard`, `run_outcome`. The run stays auditable end to
  end; only the "how it was typed" layer is lost.
- `derived` is currently empty, so this predicate never has a “host's call” row: the three types that
  once sat there (`tool_output_aggregate`, `recovering`, `recovered`) are `fact` now, which is the
  conservative side of an unproven claim — a host that cannot delete them keeps bytes.
- Deleting `fact` rows is not this predicate's business, and nothing in this section licenses it.

### Do the final guard or recall read these rows? (verified, not assumed)

- **Final guard: no.** Its evidence source is the **transcript**, not the event stream. What it
  reads, positively — read out of `bin/final-guard-support.js`, nothing inferred:
  - `store.load(runId)`, then per round record: the `messages[].content[]` blocks whose
    `type === "tool_result"`, read via `block.tool_use_id` and `block.content` (a string, or an
    array of `{ text }` parts), and `record.round` (only when it is a safe integer — otherwise the
    label says `?` and the capture still counts). Since issue #1266 there is **no `toolOutputs`
    archive to read**: an over-limit result enters the candidate pool as the very head-plus-stub
    text the model saw, so anything that lived only in the discarded tail is not a candidate;
  - the legacy compatibility source, `<archiveDir>/*.meta.json`, through `readCaptureManifests` →
    `readArtifact`, which reads and *validates* `kind` (must be `erix.tool-capture`), `schemaVersion`
    (must be `1`), `truncated` (must be `false`), `digest` (re-hashed against the artifact),
    `archivePath` (must be the manifest's sibling `.txt`, inside the archive root, a regular
    non-symlink file) and `locator.lineStart` / `locator.lineEnd` (the slice it verifies), and uses
    `display` / `round` only for labels and warning text — plus the artifact file's bytes themselves;
  - for the deliverable checks, `facts.fileWrites[].path` resolved against `facts.cwd`, then the
    declared files on disk (`exists`, non-empty, not placeholder-only).
  Not read, whatever a reader might expect: `command` appears in no read path of that file, and
  `legacy: true` is a marker the guard **writes onto its own captures** (`archiveSourceTarget` reads
  it back off a capture, never off a manifest). There is no `delta` / `tool_call` /
  `reasoning_delta` read anywhere in `bin/final-guard*.js`. Deleting `stream` rows cannot change a
  verdict.
- **Recall: nothing to read.** Bounded recall is retired in this repo — there is no recall read
  method on the store; its read surface is `load` and `loadRawRows`. (The identifier `recall` still appears in `src/` — as the note-evidence
  parameter of the tool-result TTL retrieval hint: `resolveNoteRecall` in `src/loop/note-prompt-hint.js`
  and the `recall` option in `src/loop/tool-result-ttl.js` — but none of those is a recall read surface.)
  A host still on 0.6.x
  bounded recall has its own read surface, and this section says nothing about it: the tiers are
  facts about the engine's emission side.
- The one read side that *does* lose something is a host replaying fragments into its own UI. Read
  them before deleting, or accept the degradation above — that is the whole cost of this predicate.

## onEvent tool event field list (issue #284 / #285)

`onEvent` is one channel for structured events; the tool-related event types the loop
emits, and the payload fields each one carries, are listed here so a host does not have to
guess which identity field is where. Field names below are payload keys, not `erix` paths:
`toolUse` and `toolResult` are clones of the fact objects, so everything in the previous
section is reachable through them.

| Event type | Payload fields | Notes |
|---|---|---|
| `tool_use` | round, toolUse | Emitted once per accepted call, after the identity key has been attached to the block, so `toolUse.erix.toolCallKey` is always present for engine-accepted calls. |
| `tool_result` | round, toolResult | The fact clone described above. `round` is the delivery round: during a replay it can legitimately differ from the fact’s execution round. |
| `tool_replay_decision_required` | runId, round, toolUseId, toolName, replay, requiresHostDecision, partialOutputAvailable | Emitted immediately **before** the paired interrupted result. It still carries only the provider pairing key: adding the identity key here was out of scope for this ticket, so correlate the two by `toolUseId` for now. |
| `tool_output_aggregate` | round, toolUseId, name, action, reason, budgetTokens, inlineTokens, costTokens, projectedTokens, contentLength, archivedBytes | The per-round output budget. `projectedTokens` appears on the admission path and `archivedBytes` on the archive/unrecoverable paths; this event is about content size and never carries fact fields. |

Stream fragments are **not** an `onEvent` event: the engine loop delivers them through the
`onToolCall` callback, whose fragment keeps its historical shape (`index`, optional `id`,
optional `name`, optional `argumentsDelta`) and now also carries `toolCallKey` — the same
value the accepted `tool_use` block will carry, starting from the first recognisable
fragment. A provider invoked directly by a host can additionally emit its own `tool_call`
events to the `onEvent` callback it was handed; the loop does not inject that callback, so
an ordinary `runToolLoop` run emits none, and the shipped suite pins that fact.

## Host display projection

The transcript is the model-context truth: `RoundRecord` is byte-faithful for
replay and carries both model-facing payloads and display-oriented fields. Hosts
that need a human-readable chat view must derive it from the transcript instead
of maintaining a second lossy message table. `projectTranscriptForDisplay` is
the official, host-agnostic projection helper — **but as of issue #928 it is no longer an
`erix-agent` export** (BREAKING). The engine's only obligation is a self-describing ledger after
`store.load()`; rendering it is the host's taste. The implementation lives in the CLI tree at
`bin/display/projection.js` (a living example, consumed by `erix transcript <runId>`) and has no
`src/` coupling beyond `FOLD_SUMMARY_MARKER`. A host that wants it copies that file into its own
project:

```js
// Copy bin/display/projection.js into your project, then import it locally:
const turns = projectTranscriptForDisplay(await store.load(runId));
// [{ key, role, text, blocks, toolCalls?, reasoning?, folded?, round, ts, meta }]
```

The **input must be `store.load()`'s folded output, not the raw journal lines.** `load()` is
the read side of the journal: since the journal became one row per message, a run's file
holds two kinds of lines — round rows (carrying `response.content` and **no** `messages`) and
message rows (assistant text, written **before** the tool runs, so they never carry the
`erix` execution facts). Feeding raw lines straight into the projection therefore projects
the same round twice (duplicate `toolCallKey`s) and drops execution facts such as
`erix.durationMs` — the projection is not wrong, the host's input is. Take the array from
the same accessor the engine's own resume path uses: `createFileTranscriptStore({ dir }).load(runId)`
for a file journal, `createMemoryTranscriptStore().load(runId)` for a memory one, and hand
**that** array to the projection.

It is a pure function: no I/O, no model calls, no mutation of the input records
while producing the result, and no host-specific assumptions. It accepts any
subset of records (a filtered or sliced `load()` result is fine) and returns
turns ordered by `round` ascending;
records without a usable `round` keep their input order and sort last (ties on
the same `round` also keep their input relative order).

### Projected identity and tool-call shape

Every projected turn has a `key` derived as
`${roundToken}#${recordIndex}:${entryIndex}`. `roundToken` is `String(round)`
for a usable round and `?` otherwise; `recordIndex` is the record's zero-based
position in the input array, and `entryIndex` is the turn's zero-based position
among entries projected from that record. Every tool call has a `key` derived
as `${turnKey}:t${toolCallIndex}`, where `toolCallIndex` is its zero-based
position in that turn's `toolCalls` array. These keys are unique within one
projection and deterministic when projecting the same input array again.
They are not durable identifiers: filtering, slicing, or appending to the
input array can change keys, and key stability across different input arrays
is not guaranteed.

`toolCalls` is an array of summaries with this public shape:
`{ key, name, id?, toolCallKey?, argsSummary?, resultPreview?, isError?, executionStatus?, durationMs? }`.

| Field | Meaning |
|---|---|
| `key` | Non-empty host-rendering identity for this tool call, derived from its turn key and position; it is not the provider's tool-use ID and not the engine's identity key. |
| `name` | Tool name as supplied by the provider, or an empty string when absent. |
| `id?` | Provider-supplied `tool_use.id`, stringified when present and omitted when absent; it remains the result-association ID, while `blocks[].id` passes through unchanged. |
| `toolCallKey?` | Engine identity key of this call (issue #284): taken from the `tool_use` block’s engine namespace, and from the paired result when the block does not carry one. Unlike `key` it is durable — stable across filtering, slicing, re-projection, and resume — so it is the field to key a host-side card on. Omitted for records written before issue #284, never synthesised. |
| `argsSummary?` | Bounded, one-line summary of the tool input, omitted when there is nothing to summarize. |
| `resultPreview?` | Bounded preview of the associated tool result, omitted when no non-empty result text is available. |
| `isError?` | Whether the associated result explicitly marks an error; omitted when no error flag is present. |
| `executionStatus?` | String execution status supplied by the associated result (top-level key first, falling back to the engine namespace when absent), omitted otherwise. |
| `durationMs?` | Executor settle duration of the paired result (issue #285), copied verbatim from the engine namespace. Omitted when the result has none — interception, interruption, and a call aborted before settling all lack it, and `0` would be a lie. |

Within a record, results are indexed by `tool_use_id` in message order; when
multiple `tool_result` blocks reuse an ID, the last result wins. Every tool
call in that record with the repeated ID receives that same last result. This
is the current behavior, not occurrence-order pairing; provider reuse of a
tool-use ID is degenerate input. Results are matched within one record only,
not across records. A missing provider ID does not prevent the tool call from
having a display `key`.

The result is not frozen or deep-copied. Each turn's `blocks` is a new array,
but ordinary block elements are shared references to the input; changing one
changes the input record. Only a block split to remove a fold marker is rebuilt
as `{ ...block, text: head }`, so changing that block does not change the input
block (nested objects on it remain shallow-shared). Each turn's `meta` object
is new, while nested values such as `meta.usage`, `meta.navigationRecord`,
`meta.foldedRoundRange`, `meta.summary`, `meta.judge`, and `meta.wrapup` are
shared references when present. Treat shared values as immutable if the source
records must remain unchanged.

### Durability level of the file transcript store (issue #1266 D13)

The file store's `append` returns as soon as the bytes are handed to the OS: there is
**no `fsync`/`fdatasync`** on that path. The guarantee therefore stops at “handed to the
kernel”. A **process crash** (including `kill`) loses nothing that an append already
returned — the bytes sit in the page cache and the kernel finishes writing them — while a
**power loss or kernel crash can lose the tail** (the last few lines). That residue is
exactly what `repairTail` is for: it turns a torn tail fragment into something that never
splits a row, it does **not** pull back bytes that never reached the disk. A host that
needs “returned means durable” must add its own `fsync` outside this medium; the store
neither offers that level nor pretends to. The same paragraph sits in the header comment
of `src/store/file.js`, and the Chinese contract carries the matching section.

### Which `RoundRecord` fields a host may render

| Field | Channel | Host guidance |
|---|---|---|
| `textPreview` | display (legacy only) | **Stop-written (issue #1281, store v2 D8).** New round records no longer carry this key: it was a plain-text projection of `response.content` (`textFromBlocks(content)`), and the full text already lives in `response.content` and the `messages` channel, so it was pure duplication. Old records that still carry it are still read: the projection keeps a `textPreview` fallback for records with no `response` (legacy rows), so old ledgers keep rendering. Render new-round text from `response.content` (or the projection helper), not from this key. |
| `summary` | display | Per-round `{ action, note }` summary (or `"missing"`). Safe to render, typically as a one-line round caption. It is **not** the fold summary. |
| `folded` / `foldedRoundRange` | display | Marks a round whose earlier context was folded, and the folded round range. Safe to render as a "this span is collapsed" banner. |
| `foldedFacts` | display / forensics (bounded) | The **folded early history**'s body (since issue #1289: **LLM-only** — the engine no longer emits a mechanical stand-in; the body is the summariser's model text on the default `fold-llm` path, or a body a host strategy self-reports, and a fold whose body cannot be obtained is fail-closed with `KitError("fold_body_missing")`): the return value of `buildFoldedFacts()` in `src/compact/fold-summary-journal.js`, `{ text, source, strategy, from, to, rounds, partialRound?, bytes, truncated?, degradeReason?, foldId, seq }`, clamped to `FOLDED_FACTS_MAX_BYTES`. `foldId` / `seq` are the fold identity (issue #567: stable identity of this fold's input, plus the run-scoped ordinal) — absent on rows written before it. Purely additive: `summary` stays *this round's own* summary and is never overwritten by it, and `source` says whether the text came from the strategy or from the summarizer. **`bytes` is a body size, not a saving (issue #657):** it counts the bytes of the stand-in body itself, never how much context the fold released; since #657 the `fold-llm` success path no longer counts the original task text in it, so a host that read this figure as "how much context this fold freed" is reading a quantity whose meaning changed across versions. **`partialRound` (issue #261201-07, split-round):** the round that was folded **only in part** — split-round folded its head into the summary while its tail is still live in `messages`. It is reported as its own separate key: it is **not** counted in `rounds`, does **not** widen `from`/`to`, and does **not** advance the `foldedThrough` watermark. Absent when no round was partially folded. On resume, `planFoldedHistoryTrim` may use it as the stand-in to drop bodies below the watermark, and reports `strategy` in `summarySource` (the model may never have seen this text) — issue #470. |
| `foldedPayload` | display (legacy only) | **Stop-written (issue #1281, store v2 D8).** New round records no longer carry this key: it was a consultative verbatim archive of the fold, but the folded rounds' text is already persisted as `messages` rows (folded back into the carriers by `load()`), so the archive was a byte-for-byte copy. `resume` never re-read it and `recall_read` retrieves the folded text from the complete ledger, not from this copy. Old records that still carry it are still loaded verbatim. Render folded rounds from the projection's `role: "system"` turn + `foldedRoundRange` (never dump the archive into the chat view); take folded-round verbatim from `recall_read` / the `messages` channel. The fold's archive accounting (counts/bytes) still lands in the sibling `foldedPayloadMeta`, which is still written. |
> **Resume trims folded history (issue #462).** On resume the engine derives the fold watermark from round records (`foldedRoundRange.to`) and drops the rounds at or below it from the rebuilt context, then re-injects the fold summary the model was already shown (`record.foldedSummary`, planned by `planFoldedHistoryTrim` / `injectFoldSummaryIntoHead` in `src/compact/resume-fold-trim.js`). Hosts therefore see fewer round bodies replayed after a resume — the ledger is never rewritten, all dropped bodies keep their own rows. When **neither** key yields a fact that covers the watermark (transcripts written before these versions, or a fold whose text never reached either key), the resume context stays exactly as before and every body remains visible. Note the two keys carry **different interval shapes** — `foldedSummary` nests `foldedRoundRange.{from,to}` while `foldedFacts` is flat `{from,to}` — and the planner adapts to both (`pickCoveringFoldAlternative`). Since issue #470 a fold made by the built-in fallback strategy *does* carry a `foldedFacts` stand-in, so it is no longer byte-for-byte identical to pre-#462 behaviour: its bodies below the watermark are trimmed too. **Stop writing (issue #1284):** by default the engine no longer writes this key onto a round record — the durable copy of the stand-in is the `folds` channel row: `foldedFacts.text` goes into `description` verbatim (precedence `text` → `summary` → `increment.text`), and **the column is the body**: reading it back yields those bytes, nothing is recomputed and the read side no longer distinguishes mechanical from model folds (direction change 2026-12-30, issue #1289 — an interim build stored no body and recomposed mechanical folds from the folded rounds; that mechanism is gone, including the split-round boundary plumbing it needed). Two read-compatibility rules remain: a legacy row carrying its own `text` is returned verbatim, and a legacy **mechanical** row whose first line is the engine sentinel `[erix:fold-text mechanical sig=<10 hex>]` (optionally `round=` / `whole=` / `head=`) has exactly that line stripped — the `sig` covers the body itself, so model prose that merely *starts* with a sentinel-shaped line is not mistaken for one: `decodeFoldTextSentinel` verifies it and, on a mismatch, hands the text back untouched. All three read paths apply that strip — `load()`'s projection, `foldRecordsToFacts` (the merge read a resume uses, including the `summary` / `increment.text` it exports, which the renderer prefers) and `foldRowToRenderInput` (raw `loadFolds()` rows handed straight to the renderer); a host reading `loadFolds()` itself still sees the line. **Three exceptions keep (or write back) the full object on the round record**, so a fact never vanishes silently: the store lacks `appendFold` **or** `loadFolds` (the channel counts as having taken the fold only when it is writable *and* readable), `appendFold` failed for that fold, or the fold carries no `cut_round`. Apart from those, `load()` re-attaches a **read-side projection** onto the round record that carried the fold (matched by that record's own `foldedRoundRange`, then by cut point, then by fold order) exporting exactly `{ text, title?, from, to, rounds, bytes, foldId, seq }`; `source` / `origin` / `strategy` / `fingerprint` / `summary` / `increment` / `toolCalls` / `truncated` / `degradeReason` are absent on **new** ledgers (no column ⇒ no fact ⇒ no key), and a row whose `description` is blank gets **no** `text` key rather than a re-derived one. The full old shape still arrives on `onFoldSummary`, and an **old** record that already carries `foldedFacts` is returned verbatim (the projection never overwrites it).

> **Delivery hook `onFoldSummary` (issue #470).** The fold stand-in is a piece of **host-side data**, so hosts must not have to poll the ledger or re-derive what `record.foldedFacts` means. `onFoldSummary?.(payload)` is called **once per fold, at the exact point the stand-in is finalised**, with a clone of the very object that goes into the round record plus `round` (`{ ...foldedFacts, round }`: `text`, `source`, `strategy`, `from`, `to`, `rounds`, `bytes`, plus `truncated` / `degradeReason` when set, and a **conditional** `increment` sub-object (`{ text, origin, ... }`) that is present **only** when this fold actually carries a genuine per-fold increment — a host strategy that self-reported one, or a split-round fold whose `increment` is that fold's own LLM split body (`origin: "semantic"`) — and is **absent** on a plain `fold-llm` fold, because since issue #1289 the summariser's cumulative text is never re-labelled as a per-fold increment. Treat `increment` as an optional key: do not assume every fold payload carries it). Four boundaries are contractual: **no text ⇒ no call** (nothing is delivered, and no empty banner is invented); a throwing or rejecting hook is **not** reported through `reportObserverError` but through `reportHostPersistenceFailure`, i.e. a `persistence_error` fact with `port: "notes"`, `operation: "onFoldSummary"`, `phase: "fold_summary_delivery"`, `fatal: false` (ledger + `diagnostics.error` + `onPersistenceError`); such a failure **never rewrites the run's outcome** and never kills the loop; omitting the hook leaves behaviour byte-for-byte unchanged. Both shapes are checked, but with **two different mechanisms** (issue #554 — the two sentences this section used to quote are sentences the engine never prints): `onFoldSummary` is a **capability** (#499, #545), so a non-function value at `capabilities.hooks.onFoldSummary` throws `capabilities.hooks.onFoldSummary must be a function (or omitted)`, while writing it flat into `policy` is refused as data-only policy (`unknown assembly policy option: "onFoldSummary" (policy carries data only: …)`). The byte-cap knob `config.folding.context.maxFoldedFactsBytes` **never throws**: a value that is not a safe positive integer falls back to the default inside `buildFoldedFacts` (default unchanged at `FOLDED_FACTS_MAX_BYTES` = 2048, so input limit / output budget / host container limit can share one source).

> **Fold identity and delivery order (issue #567).** Every delivered payload — and every `record.foldedFacts` it clones — now carries two identity keys, both additive: `foldId`, a stable identity of **this fold's input**, and `seq`, the run-scoped fold ordinal. `foldId` is the same string as the engine's reuse fingerprint (`foldSummaryFingerprint` in `src/compact/fold-summary-journal.js`): the normalised-JSON hash of the folded messages, the round range and the recovery hint, plus the continuation base when a summarizer ran (issue #469). One identity, not two — a second hash over the same input could only drift away from the ledger's own key, so replaying the same fold input yields the same `foldId`, and a host can dedupe by it instead of by wall-clock time or by a per-worker counter that starts at 0 (erix-station's fold-note journal keyed notes on `fold-<time>-r<round>-s<seq>`, which duplicates on replay and can collide inside one second). `seq` is assigned by the engine, never by the host: strictly increasing within the run, one number per distinct `foldId` — delivering the same fold twice returns the first `seq`, so "same `foldId` ⇒ same `seq`" holds and `seq` stays usable as a sort key. On resume the allocator is seeded from the transcript (`foldedFacts.foldId` / `seq`, oldest first), so a replayed fold keeps its number and new folds continue above the ledger's maximum; rows written before #567 carry no `seq` and are numbered in ledger order. **The pair is not idempotent storage:** the host still owns "one row per `foldId`", and the identity is stable only within one engine version — a normalisation change moves every `foldId`, as #469 did when the continuation base joined the fingerprint.
>
> **Delivery happens before the round record is appended (issue #567, contractual).** `onFoldSummary` fires where the stand-in is finalised, i.e. **before** `appendRound` writes the round record that carries `record.foldedFacts`; a test reads the store from inside the hook and finds no row with that `foldId` yet. The remaining half-state is therefore "the note exists, the round record does not" — deliberately the lesser evil: it is **detectable and repairable**, because the host can look for the `foldId` in the ledger and because re-folding the same input re-delivers the same `foldId` / `seq` (the repair is an update, not a duplicate row). The opposite order would flip the failure into "the ledger row exists, the note was never written" — a silent loss for a host whose fold notes are its only fold index — and it would also move delivery to the end of a round that can take minutes, away from the #470 delivery point. Delivery stays best-effort: a throwing or rejecting hook is recorded as `persistence_error{port:"notes", operation:"onFoldSummary", phase:"fold_summary_delivery", fatal:false}`, is never retried, and never rewrites the run's outcome. (When the engine also writes the `foldedSummary` engine-fact row, that row is appended **before** delivery; only the round record carrying `foldedFacts` comes after.)
>
> **Where the hook lives, what the range keys scope to, and why `context.onFoldSummary` is retired (issue #499).** `onFoldSummary` is configured as the assembly policy option (`policy.onFoldSummary`) or as the top-level `runToolLoop({ onFoldSummary })` option — it is **not** read from `context`. A `context.onFoldSummary` is **retired** as of issue #499: the key was removed from the accepted `context` key set (`CONTEXT_OPTION_NAMES` (`src/assembly-validators.js`)), so it is now treated exactly like any other host-metadata key — the assembly-port route reports it in a `context_unknown_option` event, the fine-grained route passes it in silence, and **neither route throws**. Retiring rather than throwing is deliberate: a `context` key is a host-metadata shape, not a misspelled summarizer knob, so throwing would be a break (the #493 doctrine). Earlier revisions of this document described the key as "ignored", which is precisely the silent configuration this retirement removes: the engine never read it, and the whitelist entry only bought the host a green light and **no** event. The same payload carries the fold range (issue #479): `foldedRoundRange {from,to}` is **this** fold's round span, `foldedThrough` is the watermark **after** this fold, and `foldedRoundCount` is the **run-scoped** running total of rounds folded in this run — deliberately not a session/ledger total: a resumed run continues from the persisted values (`deterministic.fold`, restored at `src/loop/resume-manager.js`) and the round records rather than restarting at zero, so "run-scoped" here is not the same as "since this process started".
>
> **The four caps are `context` knobs (issue #469, host audit B1):** `context.summarizerTimeoutMs` (provider-level **per-call** timeout, default `30000`), `context.summarizerBudgetMs` (strategy-level **whole-step deadline** shared by the first attempt and the context-window self-heal retry; **no flat default on the chunked path** — see the derivation note below), `context.maxSummarizerInputBytes` (folded-window byte cap; `49152` is a **floor**, not the default — same note) and `context.maxPriorSummaryBytes` (continuation-base byte cap, default `24576`); **derivation note (issue #1138 — these two defaults are derived now, and in both cases an explicitly passed value stays authoritative verbatim):** an omitted `summarizerBudgetMs` becomes `max(30000, chunkCount × 15000)` on the chunked path, because a flat `30000` only ever funded two calls and call N of a long fold then inherits whatever milliseconds were left and dies (`15000` is margin over the 10–12 s a production summarizer call measures), while the **non-chunked single-shot path keeps `30000` byte-for-byte** and an explicit value such as `300000` is used as given — never widened to the derived number, never lowered to it; an omitted `maxSummarizerInputBytes` becomes `max(49152, floor(tokenBound / 8) * 4)`, where `tokenBound` is the same window-derived summarizer input bound the engine computes for itself (`max(1024, floor(budgetTokens) - 2048)` — the `1024` floor is in the implementation (`src/loop/orchestrator.js`), bytes/token taken at the CJK-wide side, `4`), and the engine hands the **derived byte cap** to the built-in fold as the **engine-internal** `maxSummarizerInputBytes` option — that byte cap (and the formula behind it) is not a host knob and reaches the built-in `fold-llm` only. The `tokenBound` itself is **not** handed to `fold-llm`: it goes solely to the provider summarizer, because `fold-llm` would otherwise read it as a **chunk token ceiling**, and on a small budget (`tokenBound` `1024`) that yields a `maxChunkTokens` so tight an atomic tool transaction cannot be split and the fold dies with `fold_chunk_oversized` (PR #1139 返修). The divisor `8` pins "one full-budget fold costs a handful of calls" (a 1 Mi window produced **49** sequential summarizer calls under the flat cap, about **7** after this derivation), and with no window configuration at all the cap stays `49152`, byte-for-byte the pre-#1138 value. The two timeout names are deliberately **not** collapsed into one: a per-call cap and a whole-step deadline answer different questions. Omitting a key leaves today's value byte-for-byte; an explicitly passed `summarizerTimeoutMs` acts as a **cap** (the smaller of it and the caller's remaining budget), otherwise the key would be silently overridden by the step deadline. Both entry routes validate both shapes up front through one shared gate (issue #496): a non-safe positive integer throws `TypeError: <key> must be a positive integer`, and an **unknown** `context` sub-key throws `unknown assembly policy context option: "…"` instead of being silently ignored (the `#331` shape). All four apply to the **engine's built-in `fold-llm`** only (i.e. when no object strategy is supplied — the name form was dropped by #261127-12); an object-form strategy brings its own summarizer, so those caps are the host's own. **`context.maxSummaryTokens` is the fifth knob (issue #493, downstream fde-station):** it sets the summary's output budget (default `1400`; issue #1195: with a known context window and no explicit value the default is `max(1400, boardBudget + 700)`, where `boardBudget = clamp(floor(window × 0.5%), 300, 4000)` — an explicitly passed value stays authoritative verbatim) and it also **caps that one request's `maxTokens`** — the summary call used to inherit the run's `maxTokens` verbatim (32768 measured), so the model filled 32k and the result was then trimmed back to 1400: pure waste. The two are now aligned as `min(run maxTokens, maxSummaryTokens)`. **Unknown `context` keys are validated by family, not wholesale:** a misspelled summarizer knob (`maxPriorSummaryByte`, `summarizeBudgetMs`) — detected as **edit distance ≤ 2 to a known knob name**, not as "anything containing `summar`", so business keys such as `summaryStyle` or `summarizerNote` stay legal — throws on both routes, while any other unknown key is **tolerated as host metadata** (`src/loop/budget.js` itself reads `toolContext`, `expert`, `user`, `session`, `requestId` from `context`, and the opening section tells hosts to keep private metadata there) — a tolerated key is reported through a `context_unknown_option` event on the assembly-port route (the fine-grained route never emits that event, so it passes silently) instead of blocking the host. **Two operational notes:** the reuse fingerprint now includes the continuation base, so an **existing ledger misses once after upgrading** and that first resumed fold recomputes one summary; and an over-long single round is **not** silently recoverable: the default chunked path splits the folded payload into transactions **first** and only then hands the chunks to the provider token guard, so an item that still cannot be cut after the per-block split — a `tool_use` opener whose own message is over cap (the multi-message transaction then fails whole), a block with no textualizable body (`image` / unknown), or a cap too small for one code point or one empty-body block — dies with `fold_chunk_oversized` **before** the token guard ever trims anything (a pure-text message is re-split by code point, and since issue #1149 so is a message carrying `tool_result` blocks, per block, each piece a legal `tool_result` carrying `partRange` and keeping `tool_use_id` / `is_error`; `src/compact/rolling-fold.js`). `droppedRounds` stays 0 because nothing is dropped in that case — the fold simply fails rather than quietly trimming.
>
> **The continuation base is ledger-scoped (issue #469, host ruling A):** on a resumed run the first fold is seeded from the ledger, using the same "pick the alternative that covers the current watermark" rule the read-side trim uses (`pickCoveringFoldSummary` first, then `record.foldedFacts`; both the nested `foldedRoundRange.{from,to}` and the flat `{from,to}` shapes are accepted). Priority is contractual: **explicit call argument > strategy construction option > in-run closure > ledger seed**, so a non-resumed run — or one where no fact covers the watermark — is byte-for-byte what it was before. `compactionStats[].foldSummary` gains `priorSummaryOrigin: "ledger" | "in-run"` (no base ⇒ no key, the family's "no fact, no key" rule). The reuse fingerprint **includes the base**, so the first fold of a resumed run recomputes once instead of silently ignoring the seeded base (deliberate trade: one fewer cache hit beats a silently dropped thread).
>
> **The fold-summary shape contract (issue #469 host audit C; current shape since issue #1195):** the prompt guide asks the summarizer for exactly three things — `标题：` (≤60 chars), `描述：` (≤500 tokens, four required items: change highlights + verification conclusion + 2–4 literal terms taken from the source — which double as the retrieval surface — and no context-dependent references), and a trailing `白板：` block (the next whiteboard in full, ≤ the window-derived board budget `clamp(floor(window × 0.5%), 300, 4000)` tokens, `1500` when no window is configured). No `## ` content sections are requested any more: `## 行动` / `## 遗留` / `## 关键词` were retired by issue #1195 (the engine never parsed them — `parseSummarizerMeta` only splits `标题：` / `描述：` / `白板：`), and their hard requirements moved into `描述：` (the four required items: change highlights, verification conclusion, literal terms, no context-dependent references) and into the board's `## 待办` (open items + "已完成项禁止重做"). Issue #1198 also dropped the recommended `## 事实` board section and forbade copying details into the board: file counts, module inventories, constant tables and class-name lists belong to the description, notes or the original transcript, not to the board. `## 教训与坑` had already been dropped (issue #261128-05): "pitfalls already hit" answers *what is true now*, which is the whiteboard's job (`runs.board`, its `## 教训` section) — the fold summary is past tense, the whiteboard is present tense, and writing both means the model maintains two inconsistent descriptions of one thing. `maxSummaryTokens` therefore defaults to `max(1400, boardBudget + 700)` when the context window is known (256k → 2010, 512k → 3321) and to `1400` when it is not; a host-supplied `context.maxSummaryTokens` stays authoritative verbatim. **If a summary does carry `## ` sections** (a host-supplied prompt guide, a legacy prompt, or a model that insists), `enforceSummarySize` still prunes them **lowest priority first while keeping the heading** (`## 标题` + a `[已修剪]` body) — `## 遗留` / `## 恢复提示` and `## 关键词` are kept first, then `## 行动`; a summary with **no content section at all** (the current default shape, the only `## ` heading being the appended `## 恢复提示`) is truncated as a whole instead — prefix kept plus a `[摘要已整体截断]` marker — so the description prefix survives instead of the whole body collapsing into `[已修剪]`. **`foldSummary.finishReason` value domain:** it is passed through as the provider normalized it (`end_turn`, `max_tokens`, `stop_sequence`, …); `max_tokens` means the summary itself was truncated by the model's output budget and is **not** a complete summary. Hosts must treat an unknown value as "unknown", never as "fine".
>
> **The fold summarizer call itself (issue #469 ①②③, erix-station ruling 2026-10-26).** Three boundaries are contractual, not configurable defaults. **(1) Thinking is explicitly off:** the request carries `reasoning_effort: "none"` **and** `enable_thinking: false` **and** `chat_template_kwargs: {"thinking": false}` — never relying on the model's default (a real run still produced 584 `reasoning_token` with `reasoning_effort` alone). A provider that rejects unknown fields may opt out with `thinkingMode: "inherit"`. **(2) 30 s is the deadline of the whole summarizer step, not of each attempt:** the remaining budget is handed to every attempt as `timeoutMs`, so the context-window self-heal retry shares the same 30 s; with less than 2 s left no retry happens and `budgetExhausted` is recorded. **A timeout is never retried.** **(3) Input scope is fixed:** only the rounds being folded **plus the previous fold summary** (the continuation base, separately budgeted at 24 KB, head-truncated and flagged as `priorSummaryTruncated`) — live, unfolded context is never fed (that is double spend *and* it invites the summary to restate what the model can still see). The folded window is capped in bytes (the cap's **floor** is 48 KB; when the host omitted `maxSummarizerInputBytes` the effective cap is derived from the window, see the four-caps derivation note above) and trimmed by **whole rounds**, oldest first, never mid-round; the separate token guard derived from `budgetTokens` is the last line of defence against the model window and **may** drop individual oldest messages, so the 48 KB cap must not be read as "rounds are never split". Note the ordering on the default chunked path: chunks are cut **first** (by transaction boundary), the token guard runs **after**, and a transaction that still cannot be cut after the per-block `tool_result` split (an over-cap `tool_use` opener, a non-textualizable block, or a cap too small for one code point) fails with `fold_chunk_oversized` at the chunking step rather than reaching the guard. Both layers leave an omission note.
| `foldedPayloadMeta` | display / forensics | **Still written (issue #1281).** `{ messages, bytes, capBytes, droppedMessages, droppedBytes, dedupedMessages, dedupedBytes }` — how much of the fold the bounded archive carried / clamped. Advisory; safe to render as an "archive truncated" caption. `rejectedByHost` is **no longer ever set** (issue #1281 removed the #460 "strip-the-archive-on-host-rejection" fallback, since a round record can no longer be rejected for archive size once the archive is stop-written). |
| `navigationRecord` | display | Bounded archive pointers `{ roundFrom, roundTo, artifacts[], truncated? }` for recovered tool outputs. Render as navigation links/pointers, never as message content. |
| `messages` | model | The exact model-context slice, including `tool_use`/`tool_result` blocks and fold placeholders. Do not render it raw; the projection extracts displayable text and tool-call summaries from it. Since issue #335 this is also the **canonical source of the projected assistant body** (a message is persisted the moment it forms); `response.content` is only the legacy/host-written fallback. |
| `messages[].meta` | model / engine | Preserve this object, including unknown keys. `meta.source` is an engine-reserved marker used by projection classification and judge visibility; do not reuse it for host-owned source information. |
| `response` | model | Full provider response content (`text`, `reasoning`, `tool_use` blocks), `stopReason`, `usage`. Projected display text/blocks come from `messages`, not from here; only `stopReason`/`usage` are copied into the projection's `meta`. Its block shape is model-facing and may change. **Its `usage` is the last response of the round only** — the round's complete ledger is the sibling key `record.usage` (see "Usage accounting: the round ledger vs engine overhead (issue #438)"). |
| `sentRequestParams` | model / forensics | **Additive (issue #785 P1).** What the engine actually wrote into the request body for the reasoning parameters of this round: `{ reasoningEffort: { hostValue, sentValue, source, translated? } }` — `hostValue` is what the host supplied **before** payload translation, `sentValue` the value that left the process (GLM `none → low`, ADR-017; the two differ and neither replaces the other), `source` the channel that supplied it (`request` / `slotDefault` / `providerOptions` / `extraBody`). Safe to render as a diagnostic caption; never render it as model content. **No fact, no key**: a round with no reasoning-related key carries no such cell, and a **host-authored provider** does not produce one (the engine cannot see the latter's wire body) — read absence as *not observed*, not as *not sent*. See "`reasoning_effort` is a provider string, and the four layers around it are separate (issue #785 P1)". |
| `l0facts`, `runState`, `runStateMeta`, `compactionStats`, `judge`, `wrapup`, `dedupKey`, `roundKey` | model / engine internals | Facts for the governor, resume, and diagnostics. (`toolOutputs` used to be listed here; issue #1266 removed it — an over-limit result persists only head + stub, and resume ignores the key when an old ledger still carries it.) **`l0facts` is stop-written (issue #1281):** new round records omit it; it is `extractL0Facts(roundMessages)`, recomputable from the round's own messages, and resume replays that extractor with the shared `errorSeen` map (the same algorithm the write side used) to rebuild the governor's cumulative error state. An old record that still carries `l0facts` is still preferred verbatim on resume. Only `judge`/`wrapup`/`summary`/`stopReason`/`usage`/`toolUses`/`dedupKey` are copied into the projection's `meta` for optional labelling; the rest is not part of the display surface. **`runState` is a conditional recovery carrier (#843):** it is written to a round record unless both `saveRunState` and `loadRunState` are callable; only then does the independent run-state channel close its write/read loop and omit the per-round copy. Stores missing either method retain the copy for fallback when independent state is absent; a paired store relies on its independent state path, has no new round-copy fallback when that load is absent, and does not fall back from a present-but-invalid state. **`runStateMeta`** `{ bytes, capBytes, truncated }` is an observation of this round's refreshed run-state snapshot, regardless of its storage route; it is not the byte size of the containing record or of the independent state file. On a paired store, it may appear on a record with no sibling `runState`; per-round size growth has moved to the independent state channel. `bytes` uses the clamp's `Buffer.byteLength(JSON.stringify(copy), "utf8")` ruler, `capBytes` is `RUN_STATE_MAX_SERIALIZED_BYTES`, and `truncated` is true when the snapshot is over cap or carries `bounds.truncated` (including a clamped snapshot below the cap; measured 64,893 B / 65,536 B). No measurable state means no key; absence means unknown, never `truncated: false`. The metadata has no in-engine reader and does not affect resume or stop gates; transcript savings come from omitting the duplicate `runState` copy. |

### Stability promise

The **projection output shape is the contract surface hosts may depend on long
term**: `key`, `role`, `text`, `blocks`, `toolCalls` (including each tool call's
`key`), `reasoning`, `folded`, `round`, `ts`, `meta`. `RoundRecord` internals
are not. Field names, nesting, and
block shapes inside `messages`/`response`/`foldedPayload`/`runState` may change
between minor versions as long as the projection keeps producing the same
shape. Additions to projection entries and to `meta` are non-breaking; hosts must
ignore unknown `meta` keys and must not assert on key order. Breaking changes to
the projection shape follow the normal versioned-migration policy and are
announced in the upgrade guide.

`blocks` is the passthrough block array for hosts that want richer rendering
(code blocks, images, structured tool input). Hosts that only show plain text
should use `text` and `reasoning` instead.

### Folded rounds

A folded round is rendered as **summary plus range**, never as the original
payload:

- The projection emits a `role: "system"`, `folded: true` turn before the
  round's own content. Its `text` is the engine's marked fold summary when the
  record carries it (a resumed seed record keeps the summary block inside the
  head task message; the projection splits it out of the user bubble), and
  otherwise a bounded composition of `foldedRoundRange`, `summary`, and the
  `navigationRecord` artifact count.
- `meta.foldedRoundRange`, `meta.navigationRecord`, and
  `meta.foldedPayloadMessages` are provided for the host's collapsed-segment UI
  ("this span is folded, summary below", plus archive links).
- The host must not render `foldedPayload` content in the chat stream. It is the
  folded-away original material — kept by *old* records only: new round records no
  longer carry it (see the stop-write note below), and recovery/anchoring never read
  it; showing it defeats the fold and re-introduces the payload the model no longer sees.
- **The archive is stop-written (issue #1281, store v2 D8).** A round record no
  longer carries the consultative `foldedPayload` copy, so a record can no longer
  be oversized *because of the archive* — the #460 "strip-the-archive-on-host-
  rejection" fallback (strip `foldedPayload`, retry once, set
  `foldedPayloadMeta.rejectedByHost: true`) is therefore retired: there is nothing
  to strip, and `rejectedByHost` is no longer set. A persistence failure on a
  round record for any *other* reason is a genuine store failure and propagates
  like any other ledger write (the `persist` wrapper already retries with backoff).
  Hosts must not read a missing archive as data loss: the folded originals are
  already persisted in their own message rows and folded back by `load()`, and
  `foldedRoundRange` plus `navigationRecord` remain the bounded pointers; take
  folded-round verbatim from `recall_read` / the `messages` channel.

### Reasoning

`reasoning` holds the round's reasoning text (canonical `reasoning` blocks plus
the provider-normalized `thinking`/`reasoning_content` shapes) and is **never**
merged into `text`. Recommendation: show it in a collapsed/expandable block by
default, since it is long and noisy, and keep it visually distinct from the
answer. Hosts must not silently drop reasoning from their own storage when they
also replay history to the model — reasoning replay is a model-side contract
(see the thinking-mode requirement), independent of this display field. Since
issue #407 the streaming path also folds `delta.reasoning` (either the string or
the `{ content: "…" }` shape) and `delta.reasoning_text` into that same canonical
`reasoning` block, so which name a relay uses no longer decides whether this
field has anything in it: the name follows the **request body**, not the model
(`streamReasoningText` (`src/providers/openai.js`)). One asymmetry is still open
— `reasoning_text` is not recognised on the non-streaming path.

### Synthetic messages

Runtime-injected messages are model-visible but not user-authored. The
projection keeps the underlying role (usually `user`, sometimes `system`) and
labels them:

- `meta.synthetic: true` for every non-user-authored turn; real user and
  assistant turns carry `meta.synthetic: false`.
- `meta.source` names the injector when the transcript carries the marker: `judge-control`
  (engine-authored control text: round-judge direction hints and continuation nudges, the
  extend / extend+redirect continuation text, the `finalGuard` `revise` message, the
  forced-wrap-up instruction, and the direction hint written into the snapshot by the
  blocked intercept path — issue #323), `audit-intercept`
  (repeated-command intercept text), `system`, `fold-summary` (the fold banner),
  `wrapup`, or `textPreview` (legacy preview fallback for the assistant turn).
- `judge-control` messages stay in the model-visible conversation (the main model must
  still see them); they are excluded only from the judge's own input, via the judge
  module's conversation rendering (`renderConversation`, same module as the
  `judge-control` exclusion documented above). Hosts must not delete them from
  transcript or context on the basis of that exclusion.
- `message.meta.source` is engine-reserved: the projection treats **any
  non-empty string** value as synthetic. Hosts must not store ordinary source
  information there, because that would misclassify a real message.
- `meta.sourceInferred: true` is added only when the projection classifies a
  synthetic message by matching a configured text prefix. It is an additive
  `meta` field (hosts must ignore unknown `meta` keys) that a UI may optionally
  show as "classification inferred heuristically". It is not a detector for a
  lossy store. It is absent when `message.meta.source` supplies the
  classification and when `role: "system"` alone makes the message synthetic.
- Round-level judgements appear in `meta.judge` and `meta.wrapup` when present,
  so a host can label a round without parsing prose.

Hosts should render synthetic turns distinctly (badge, muted style) or fold them
away, but should not drop them from a view that claims to mirror the transcript.

### Anti-pattern

Do not treat a second, lossy message table as the source of truth for model
context. A UI table that keeps only `{ role, text }` cannot round-trip tool
calls, reasoning, or fold state; once it exists, hosts are forced to re-inject
history into the model and thinking-mode providers reject text-only assistant
history. The supported pattern is single-store: the transcript stays the model
context, and every UI view is derived from it through
`projectTranscriptForDisplay` (the same theme as #91 and #135). Host-specific
anchors (session id, sequence number, attachments, run attribution) may live
beside the transcript, but message content must not be duplicated there.

## Run state

The engine builds a deterministic run state and can inject its bounded
rendering when context is folded. It replaces the single existing run-state
block rather than appending duplicates, and persists the current state with
the current state is no longer persisted separately (issue #1261). The
deterministic portion contains engine-known facts only: budget, tool call
counts and failures, written-file paths, injected todo state,
fold/navigation counts, termination, and tool/checkpoint/unpersisted error
counts. The current termination reason is exposed through the same
termination values as the loop, including `end_turn`, `no_tool`, `stall`,
`max_rounds_cap`, `judge_done`,
`continuation_exhausted`, `final_guard_unverified`, `aborted`, and `failed`.

`todoStateProvider` is an optional host callback for todo state.
`semanticStateProvider` is an optional host callback that supplies bounded
semantic text and a version. A version mismatch marks the semantic portion
`stale`; semantic data is additive and cannot overwrite deterministic facts.
The engine does not call a model to obtain semantic state.
**When the semantic portion is refreshed (issue #479, contractual):** `refreshRunState` is called with
`{ semantic: persistInject || requestInject, inject: persistInject }`, so `semanticStateProvider` runs only
when the engine is about to inject run state into the next request (low-budget injection or a requested
injection). A fold that happens **without** such an injection therefore still lands in the ledger and in the
session directory, but the note does not re-enter the model-visible context in that same round; it becomes
visible on the next ordinary injection. Hosts may rely on that boundary — it is behaviour, not an accident.

The persisted object is bounded by
`RUN_STATE_MAX_SERIALIZED_BYTES` (`64 * 1024`). The rendered prompt block is
bounded by `RUN_STATE_MAX_CHARS` (`1600`). The run-state helpers also cap tool
entries at 128, file entries at 128, todo entries at 64, ordinary bounded
name/path/id/status fields at 120 characters, and semantic source text at
1200 characters (multi-line: newlines are preserved so each directory entry
renders on its own line, at most 16 lines, and a line-count cut is reported as
`... (semantic lines truncated: N more)`). When entries or serialized state are
trimmed, `bounds.truncated` and the applicable omission counts are explicit;
the rendered block uses `[run state truncated]` when its 1600-character limit
is reached. Character-level trimming of the semantic text itself is reported by
the persisted `semantic.truncated` flag rather than rendered inline. The closing
`[/run state]` marker is always appended after rendering, so it survives
truncation and replaces the previous block in place instead of accumulating a
second copy.

`deterministic.compactionStats` is a **window**, not a full history: it keeps
only the last 32 entries so the state file stays bounded. Since issue #315 the
file says so itself — `deterministic.compactionStatsWindow`
(`{ limit, dropped, total }`) records the window size, how many entries were
dropped, and how many the run actually produced, so a host never has to read the
engine source to tell whether it is holding the whole array or its tail.
`total > limit` (equivalently `dropped > 0`) means the file is a tail; the run
result's `compactionStats` is still the full array. The field is present only
when the run produced at least one entry (`total > 0`); with no stats there is
nothing to truncate and the absence is not ambiguous. `bounds.truncated` covers
size-driven trims (tool/file/todo entries and serialized-size cuts), not this
fixed window; read the window field instead. A state written before this field
existed has no `compactionStatsWindow` and stays readable.

An unknown schema or incomplete persisted state is not silently treated as a
valid default. On resume it is exposed as
`runState.stateAvailability.status = "state_unavailable"` (for example,
`unknown_schema` or `missing_fields`). A corrupt file-store JSON state is also
reported as unavailable rather than restored. An entirely absent persisted
state is normal and is not the same as a present but invalid state.
`stateAvailability` is a diagnostic observation from the current resume attempt;
it is retained in persisted state but does not by itself reject a structurally
valid state on a later resume.

The writer matches the reader's tolerance for corrupt state (issue #1233): when
a legacy `.state.json` file is unparsable the loader quarantines the old
file as `<runId>.state.json.corrupt.<ts>.<uuid>`, merges the new snapshot over an
empty object, and writes normally — a damaged snapshot no longer wedges the run
in permanent `persistence_failed`. Because the old values are unreadable, the
two one-shot cost gates (`deterministic.guardExtension`,
`deterministic.contextWindowRecovery`) are persisted as used; a corrupt archive
never silently re-grants an extension. This applies only to parse failures:
an absent file stays a plain empty merge, and any other I/O error still throws.

## Delegation bookkeeping (issue #617 / #626 / #630)

`createDelegateTool` (`src/tools/delegation/tool.js`) is the library's child-run surface: the host
injects `runChild` (the library never forks, spawns or imports `child_process`), and the library owns
only the bookkeeping — one roster record per child (`src/tools/delegation/roster.js`), a concurrency
lease, and completion-notification dedupe. Seven properties of that surface are contract rather than
sample detail, because a host that reads them differently will build a wrong orchestrator.

* **The concurrency quota is cross-process atomic, and a crashed holder's slot is reclaimed.** The
  quota is a fixed pool of slot files in the lease directory, and taking one is a **single exclusive
  publish** — the whole lease is written to a sibling temp file first and then published under the
  slot name (see the reclaim-boundary subsection below; issue #652) — so "count the leases, then
  create one" is gone, and two processes racing for the last slot can no longer both win (before
  issue #630 S3 they could, and the pool silently over-issued). When the slot a process wants is
  already taken, the library reads that holder and reclaims the slot only if it can prove the holder
  is gone: your `isProcessAlive` predicate decides whenever the
  lease carries a pid (a pid the predicate calls alive is never taken, however old the lease), and
  only when no predicate was supplied (or the lease carries no pid) does an age threshold apply —
  30 minutes by default, a **fallback** rather than an authority, which is why a child's own time
  budget should stay well below it. Reclaiming re-reads the slot and unlinks only the exact holder
  it judged dead, so a slot that changed hands in between is left untouched; `release` is just as
  strict and removes a slot only when the identity recorded inside it is the caller's. Lock files
  written by older versions (one file per child, named after the child) no longer count against the
  quota and are never deleted — they were short-lived by nature, so leaving them is harmless. There
  is **no daemon and no timer**: a slot is reclaimed only on the path where some process fails to
  take one.
* **A live child is never written off by a process that cannot prove it is dead.** The roster record
  of a child moves `queued` → `running` → a terminal state, and `running` is written **before** the
  library calls your run function, so "still queued" and "actually working" are distinguishable. The
  stale-recompute step (`reconcile`) has exactly one source of truth for "is that process still
  alive": the port `isProcessAlive(pid) => boolean` you hand the factory. A live record that this
  process does not own and whose pid the predicate calls alive is listed in `foreignOwned` with the
  record left **byte-for-byte untouched**; a record the predicate calls dead becomes `interrupted`
  with its `endedAt` set to that record's own `updatedAt` (the last moment anything was known), never
  to the moment the probe ran. **If you do not supply the predicate, the library refuses to judge at
  all**: live records that carry a pid land in a separate `unverified` bucket (each entry names the
  child, its pid and its `updatedAt`) and stay on disk exactly as they were. That is a deliberate
  trade, not an oversight — without the port a host gets **no stale cleanup**, because inventing a
  death for another process's live child is the worse failure. The roster directory is shared by
  default (the CLI uses `~/.erix/delegation/`), so two concurrent sessions of the same host hit this
  path routinely, not only under a long-running daemon.
* **`action: "result"` carries the child's final text.** The terminal roster write stores `resultText`
  (the child's final answer), `resultTruncated` (present and `true` only when that text was cut) and
  `errorMessage` (the child's error, written only when the child threw) in the **same atomic write**
  that stores the terminal `state`; there is no second patch pass, so a parent that reads the record
  immediately after the state turns terminal never sees a half-filled answer. `result` returns the
  record's terminal fields (ok / runId / state / endedAt / termination / verification) plus `text`,
  and `text` is capped at **4000** characters (`truncated: true` when it was cut) while `error` is
  capped at **1000**. A host that started a child in the background therefore reads the answer itself
  instead of inferring it from `tail`. **Issue #682 adds one opaque field:** when the host's
  `runChild` returns `budgetSource` (`flag` / `config` / `derived` / `disabled`), the same terminal
  write stores it and `result` returns it, so "why does the child fold under a different budget than
  the parent" is readable from the roster instead of re-derived from configuration.
* **`runChild` learns whether the call was a background one — the library only states the fact (issue
  #1221).** When the model asked for `background: true`, the request handed to the host's `runChild`
  carries `background: true`; on a foreground call **that key is absent**, so a host decides with
  `request.background === true` and never with a default it has to guess. The boundary is deliberate:
  **whether a background child is cancelled when the parent aborts is the host's decision** — the
  library passes the fact through and does not choose on the host's behalf. The roster does not record
  this field: it is a property of this call on the parent side, not a lifecycle fact about the child
  run.
* **The roster's cwd field is the directory the child actually ran in — when the host says so.** The
  cwd a model asks for is a request, not a fact: the library does not resolve relative paths and does
  not know your default directory. The port is `cwdFor(requested, runId) => string`; when it is
  supplied, the library resolves the value **once** and uses that same value both for the record and
  for `runChild`, so "record one path, execute in another" cannot happen, and a return value that is
  not a non-empty string is a `TypeError` at run time (before any lease or record is written). Without
  the port the old behaviour stands — the record stores the model's raw request and the field is
  absent when the model asked for nothing — but then the roster's cwd field **does not describe where
  the child ran**, so a host that wants a true record should always supply it.
* **A roster file that does not have the shape of a record is named as corrupt, never repaired.**
  Reading validates three things: the file parses into a JSON object, the identity inside it equals
  the file name, and the record's own shape holds — `state` is one of the seven closed values and
  `updatedAt` is a finite number. Anything else is reported through the existing `corrupt` channel
  (the file and the reason, plus the identity the file name implies) and is **not** treated as a
  record, not guessed at, and not fixed in place. The write path always had those two shape checks;
  before issue #630 S2 the read path did not, so a hand-edited or half-written file could be read as
  a live child with a string watermark.
* **A child's tool face is a subset of the parent's.** Delegation never widens permissions: the child
  tool set is filtered with the parent's allowlist (`filterToolsByAllowlist`, `bin/tools.js`) before
  the engine sees it, and `delegate` itself is never handed down (v1 does not recurse). With no
  allowlist the child keeps the full face, exactly as before.
* **A background child can outlive the parent process — the library accepts the fact only when the
  host names the owner (issue #1227).** The background branch's terminal handlers (`finishRun`) run
  in the process that dispatched the child. When the host's parent process exits while the child
  keeps running elsewhere (a per-run worker that exits at the end of the parent run, with the child
  held by a long-lived supervisor), nothing ever writes the terminal record: the roster stays
  `running`, a later `reconcile` reads the dead parent's pid and writes `interrupted`, the lease slot
  is reclaimed as pid-dead and the quota over-issues, and `cancel` cannot reach the child. Four
  additive ports hand the lifecycle to the host — with none of them supplied, behaviour is
  byte-for-byte unchanged:
  * `recordChildTerminal({ rosterDir, leaseDir?, maxConcurrent?, clock?, runId, outcome,
    notifyParent?, collected?, createIfMissing? })` — exported from `erix-agent/tools`, free of any
    tool-instance closure, so **any process that sees the same roster and lease directory can report
    the child's terminal state**. It is the single terminal write path (`finishRun` delegates to it).
    A record already terminal returns `{ ok: true, record, alreadyTerminal: true }` and touches
    nothing (no write, no lease release, no notification); a missing record returns `{ ok: false,
    reason: "not_found", runId }` unless `createIfMissing: true` (the in-process `finishRun` passes
    it, restoring the old recreate-and-release cleanup when a host deleted the record mid-run).
    Concurrent reporters are **last-writer-wins, not a CAS** — `writeRecord` is atomic but not
    conditional; the write-then-re-read step keeps the **notification** at most once.
  * `detachedBackground: true` — with `background: true` the library attaches no terminal handlers
    (only a swallowed catch, so a rejecting child promise never becomes an unhandled rejection), keeps
    the child out of `owned`, returns `{ ok: true, runId, state: "running", background: true,
    detached: true }` and leaves the lease in place for `recordChildTerminal` to release. Foreground
    calls are unaffected.
  * `isRunAlive({ runId, pid? }) => boolean` — the host's own answer to "is this child still alive",
    **authoritative over `isProcessAlive(pid)`** (the recorded pid is the dispatching parent's, which
    may be long gone while the child runs). Threaded into `reconcile` (`true` ⇒ record untouched,
    listed in `foreignOwned`; `false` ⇒ `interrupted` without probing the pid; throw or non-boolean ⇒
    `unverified`, record untouched) and into `acquire`/`sweep` (`true` ⇒ slot kept; `false` ⇒
    reclaimed with reason `"run-dead"`; throw or non-boolean ⇒ kept).
  * `cancelChild({ runId })` — `cancel` for a runId this process does not own is forwarded to the
    host; a throw becomes `{ ok: false, reason: "cancel_failed", error }`, and without the port the
    old `not_owned` stands.

### The reclaim boundary: the corrupt channel and the two-reclaimer window

The quota property above stops at "the slot is reclaimed". **How far that reclaim reaches is
contract too**, because a host that reads it as stronger than it is will build the wrong retry
policy. This subsection refines the first property rather than adding a seventh, and it is the
part a host is most likely to over-read. Everything below is what
`src/tools/delegation/capacity.js` does today.

* **A slot whose bytes do not parse into a holder is named corrupt: it is not a known holder, but
  it is still occupied.** The reader (`parseHolder`) refuses the bytes when the JSON does not
  parse, when it is not an object, when the holder identity fields (`runId` and `pid`) or
  `acquiredAt` are missing or of the wrong type, and when the `slot` recorded inside disagrees
  with the file name; the snapshotter
  (`snapshotSlot`) reports that as `kind: "corrupt"`. Such a slot never appears in a `holders`
  array — the library cannot name an occupant it cannot read — and it is **not free either**:
  while it is young it is not available for a new lease (that one slot, not the whole pool), so it
  can be exactly what makes `acquire` return `capacity_full` — a pool of one whose only slot is a
  young corrupt file fails that way with an empty `holders` array — and that same result names it
  in a separate `corrupt` array (each entry carries the file, the slot number and the reason),
  so the block is never silent. `list` reports it in its own `corrupt` array and never counts it
  as a lease. Read that array as "occupied by something I cannot identify" — never as "free",
  and never as "safe to delete".
* **A corrupt slot is reclaimed only on the acquire path, and only by the filesystem's own
  mtime.** The liveness predicate cannot help here: a corrupt slot carries no pid to ask about, so
  the age fallback is all that is left — `judgeCorruptReclaimable` compares `Date.now()` with the
  slot's own `mtimeMs` (the `now` you pass in describes your lease clock and has no say over a
  file whose content cannot be read) against the same `maxAgeMs` (30 minutes by default). An
  explicit `sweep` never deletes one: it names it in `corrupt`, counts it in `kept` and moves on —
  `sweep` reclaims only readable holders it can prove dead or stale, and it skips the run ids you
  list as owned (`ownedRunIds`). `release` cannot remove a corrupt slot either: it deletes only a slot whose
  recorded identity is the caller's, and a corrupt slot has no identity.
* **The known residual window: two reclaimers judging one dead holder.** Reclaim is read → judge →
  read again (same inode, same bytes) → `unlink` → exclusive create again, so the target is always
  the holder that was read twice. What is **not** closed is the few microseconds between that
  second read and the `unlink`: to land in it, two processes must judge the same dead holder on
  the same slot at the same moment, and Node core offers neither `flock` nor a conditional unlink.
  The consequences are bounded and known. In the simple interleaving both unlinks hit the holder
  both of them confirmed; the first exclusive create after them wins the slot, and the loser sees
  `EEXIST` and **retreats to the next slot instead of retrying this one**. The expensive shape is
  the interleaving unlink → create → unlink: the second unlink then removes the winner's freshly
  written slot file and the second create succeeds, so **two processes each believe they hold the
  same slot while only one file exists** — `list` under-counts by one lease (two children alive,
  one lease visible) until one of them releases, and the invisible holder's own `release` finds no
  slot carrying its identity and answers `released: false` without throwing. Nothing is repaired
  in place and nothing raises, so **this is not an error signal to branch on**: it is a bounded
  over-issue risk. Do not derive the live set from `list` alone, and do not retry in a loop when a
  slot will not come.
  **This window has no deterministic concurrency test.** It is reasoned out from the syscall
  order and reported here as a bounded risk, not pinned by a test: nothing in the suite forces two
  processes to judge the same dead holder on the same slot at the same instant. What *is* pinned
  deterministically is the single-reclaimer path and the exclusive publish below (issue #652). Read
  the gap as a gap, not as a guarantee.
* **No observer ever sees a half-written slot (issue #652).** Taking a slot is two steps, and the
  slot name only exists after the second one: `writeTempSlot` writes the complete lease bytes into a
  sibling temp file (`slot-<i>.lock.tmp-<pid>-<seq>-<rand>`, created `wx`, written once, `fsync`ed),
  then `publishSlot` publishes that file under the slot name with **`link(2)`** and unlinks the temp
  name. A concurrent reader therefore sees either **no such file name** or a **complete** lease —
  never an empty or partial one, which is what the pre-#652 "exclusive create, then write" order
  could show it. `link` is not `rename`: it answers `EEXIST` when the target name exists, so "is this
  slot free?" and "do I own this slot?" are still one system call (POSIX `link()`'s `EEXIST` case;
  on Linux the name check and the directory entry are one atomic operation inside a filesystem, and
  the temp file lives in the same directory, so `EXDEV` cannot arise). A plain `rename` would
  silently replace another holder's freshly published slot — it would void the exclusion — and is
  therefore **not** the primitive this library uses.
* **A publish that loses the slot is not an error, and it leaves nothing behind.** `EEXIST` from the
  publish means someone else took that slot in between: the temp file is deleted and `acquire` moves
  on to the next slot under exactly the old rule (`capacity_full` once every slot is held, naming the
  holders). Any other failure deletes the temp file and rethrows. No temp file survives a failed
  publish, so a loser never leaves a file that a later reader could mistake for something.
* **A crashed publisher leaves garbage, never a slot, and the garbage is collected.** A process that
  dies between "temp file written" and "published" leaves a `slot-<i>.lock.tmp-…` file behind. It is
  **not** a slot: only `slot-<i>.lock` is a slot name, so `list`, `acquire`, `release` and `sweep`
  never read it as a holder and it never consumes quota. Two fallback paths collect it, and both
  delete **only** temp files older than `maxAgeMs` (judged by the filesystem's own mtime — a younger
  one may be another process's in-flight publish and is never touched): `acquire` does it silently at
  the start of every call (`reclaimStaleTemps`), and `sweep` does it explicitly and reports every
  deleted name in its `temps` array. Consequently a `corrupt` slot is now only what a hand-edited or
  foreign file makes it — this library's own write path can no longer produce one — and a transient
  `corrupt` entry is no longer a sign of a healthy holder in the middle of acquiring.

## erix_run final face: per-layer compaction and notes counters (issue #313)

The engine has reported per-layer compaction for every round all along: each `compactionStats`
entry carries a `layers` map keyed by the real layer ids that `COMPACTION_LAYER_IDS`
(`src/compact/pipeline.js`) derives from `COMPACTION_PIPELINE`, filled by
`observeCompactionLayer` (`src/compact/pipeline.js`) at
the loop's observation points and normalized by `createCompactionStat` (`src/compact/pipeline.js`).
The `erix_run` host extension used to fold those entries into three scalars and drop the map, so
a run whose `ttl` layer folded 69 tool results and saved 650,581 tokens still printed
`compaction=0/1` and was read as "compaction did nothing". `buildDiagnostics`
(`examples/pi-extension/erix-run-core.js`) now keeps the layers and the notes counters in the
final face. **Additive only**: the meaning and the values of `compacted` and `foldedRounds` are
unchanged, and `diagnostics.compaction.events` / `.compactedRounds` / `.foldedRounds` are exactly
what they were before this section exists.

| Final-face field | Real source | Meaning |
| --- | --- | --- |
| `diagnostics.compaction.events` / `.compactedRounds` / `.foldedRounds` | the `compactionStats` array | unchanged since before #313. The pair printed as `compaction=<compactedRounds>/<events>` is **not** "compaction had no effect" |
| `diagnostics.compaction.layers.roundsObserved` | stats entries that carry a `layers` object | how many round entries were actually evaluated for layers; `0` makes the text render `unknown` rather than "saved nothing" |
| `diagnostics.compaction.layers.tokensBeforePeak` | the maximum `tokensBefore` over those entries | the largest pre-compaction context the run reached |
| `diagnostics.compaction.layers.byLayerId.<id>` | `summarizeCompactionLayers` (`examples/pi-extension/erix-run-core.js`) summing `layers.<id>` across entries | `{triggered, tokensSaved}` per **engine-declared layer id**; this layer never invents or renames an id |
| `diagnostics.compaction.layers.roles[]` | `COMPACTION_LAYER_ROLES` (`examples/pi-extension/erix-run-core.js`) | the separately named buckets the text renders: `wholeRoundFold` (`slidingWindow`+`foldStatistical`+`foldLlm`), `ttlResultFold` (`ttl`), `outputClamp` (`enforceSize`), `foldFidelity` (`anchors`) |
| `diagnostics.compaction.layers.unattributed[]` | layer ids present in the data that no bucket names | forward-compatibility rail: a layer the engine adds later is still rendered, it cannot be swallowed by the bucket table |
| `diagnostics.notes.writes` / `.reads` / `.byName` / `.unclassified` | `countNoteToolEvent` (`examples/pi-extension/erix-run-core.js`) counting `tool_use` events off `onEvent` | write = `note_take` / `note_forget` (both move the store), read = `note_read` / `note_list`; an unrecognized `note_*` name goes only into `byName` / `unclassified` and is never folded into those two numbers |
| `diagnostics.notes.source` | `NOTE_COUNT_SOURCE` (`examples/pi-extension/erix-run-core.js`) | always `onEvent:tool_use`: the counters read the event stream, they are not computed out of some other field |
| `diagnostics.modelMetadataMissingEvents.count` | the `model_metadata_missing` events received by `onEvent` | event count. The pre-existing `modelMetadataMissing` flag keeps its own meaning and value |
| `diagnostics.notes.observed` / `diagnostics.modelMetadataMissingEvents.observed` | set when the inner loop was entered | `false` ⇒ the text renders `unknown`. A run that failed during assembly produced no event at all, and "no events" is not "zero calls" |

| `diagnostics.compaction.layers.source` / `.truncationNote` / `.compactionStatsWindow` | `COMPACTION_STATS_SOURCE` / `COMPACTION_STATS_TRUNCATION_NOTE` (`examples/pi-extension/erix-run-core.js`); the window account is read from `<runId>.state.json` (`readRunStateFile`) | which `compactionStats` the summary read: the **full** array on the run result (or the throw payload). The copy in `<runId>.state.json` goes through `normalizeCompactionStats(value, limit)` (`src/compact/pipeline.js`) from `createDeterministicRunState` (`src/run-state.js`), i.e. `value.slice(-limit)` keeps only the **last `limit`** entries — on a long run, counting off that file silently under-counts. Since issue #315 the file self-reports that window as `deterministic.compactionStatsWindow` (`{ limit, dropped, total }`); since issue #373 `truncationNote` **quotes those numbers from the file** (`layers.compactionStatsWindow` carries the same account structurally), and a file without that field (older run) says plainly that its entry count must not be read as the number of compactions |

`formatCompactionLayerSummary` (`examples/pi-extension/erix-run-core.js`) renders the buckets one
per line, so the accident run above now reads:

```text
[diagnostics] model=… compaction=0/2（=compactedRounds/events，不等于「压缩没生效」） … model_metadata_missing=YES events=1
  ↳ 整轮折叠（slidingWindow+foldStatistical+foldLlm）=0 次/0 tok
  ↳ 逐条TTL削减（ttl）=69 次/650581 tok
  ↳ 输出钳制（enforceSize）=0 次/0 tok
  ↳ 折叠锚点（anchors）=0 次/0 tok
  ↳ 分层观测=2 条评估条目，tokensBefore 峰值 130000
  ↳ 来源 runResult.compactionStats（全量）；若改读 state.json：该文件自报 deterministic.compactionStatsWindow：limit=32、dropped=0、total=2——没有丢条目，这份窗口就是全量
  ↳ notes 写=2/读=2 ｜ note_take=2 note_read=1 note_list=1 ｜ 来源 onEvent:tool_use
```

Host rules:

- Read layer savings from `layers.byLayerId` / `layers.roles`, never off `compacted` /
  `compactedRounds`: a run with `foldedRounds = 0` can still carry the whole savings in `ttl`.
- Treat `unknown` as "not measured", not as `0`; the extension renders it whenever the source of
  a counter did not exist, and it never estimates a number out of a neighbouring field.
- Do not match on layer ids that are not in `COMPACTION_LAYER_IDS` (`src/compact/pipeline.js`):
  the buckets above name engine ids, and anything new shows up in `layers.unattributed`.
- The final face reports its own data source (`layers.source`). Read it off the run result; if a
  host instead re-reads `<runId>.state.json`, it is reading a **last-32** window and must not
  present the totals as whole-run savings. That file self-reports the window since issue #315 as
  `deterministic.compactionStatsWindow` (`{ limit, dropped, total }`, see the Run state section).

## Contract test suites (issue #183)

`erix-agent/contract-tests` (the `./contract-tests` subpath export,
`test/contract/index.js`) ships ten suite files exposing **twelve** reusable
`node:test` registration functions (`execute-tool.js` carries two: the current and
the migration shape; `notes-store.js` carries two since issue #183: the general
suite and the optional CAS sub-suite). Every one is shaped `xxxContract(label, factory)`:
calling it registers assertions titled with `label`, and nothing executes until
`test/contract/index.js` re-exports but the packaged `files` list omits (it is a
unnoticed. **What ships is those files one by one**: `package.json`'s `files`
enumerates `test/contract/*.js` entry by entry — it does **not** take the
directory — so a `node --test` suite in the same folder is deliberately left
out. Measured: `npm pack --dry-run --json` lists **zero** `.test.js` files
(which is why `boundary-parity.test.js` (`test/contract/boundary-parity.test.js`),
which imports `test/helpers/`, never lands in a tarball), while the ten suite
files above are all listed by name. `toolResultEnvelopeContract` is the newest of the twelve (issue #284 / #285),
`skillsLoaderContract` is next (issue #197) and `fileToolsContract` follows
(issue #184): a host on an installed 0.18.0
has nine suite files and eleven registration functions, not ten and twelve.

**What each of the two numbers counts (measured)**: suite files = the `.js` files under
`test/contract/` other than `test/contract/index.js`, ten of them
(`test/contract/transcript-store.js`, `test/contract/model-config-provider.js`,
`test/contract/execute-tool.js`, `test/contract/assembly-port.js`,
`test/contract/notes-store.js`, `test/contract/engine-api.js`,
`test/contract/termination-payload.js`, `test/contract/file-tools.js`,
`test/contract/skills-loader.js`, `test/contract/tool-result-envelope.js`);
registration functions = the names `test/contract/index.js` re-exports, twelve of them
(`Object.keys(await import("erix-agent/contract-tests")).length` measured 12). Neither number
includes `test/contract/index.js` itself, and neither includes the same-directory `*.test.js`
files that are deliberately left out of the tarball.

### What the suites prove, and what they cannot prove (issue #183)

**A suite asserts the behaviour of the upstream implementation at the version
you installed.** Its value is a **drift sentinel for engine upgrades**: when you
bump `erix-agent`, re-run the suites against your own adapters and a red
assertion names the contract that moved. It is **not** a host conformance test,
and it cannot replace the host's own consistency tests:

- A suite pins only the assertions upstream actually wrote. Semantics your
  implementation adds, omits, or reinterprets *beyond* upstream's surface are
  invisible to it — nothing asserts what upstream never exercises.
- touwaka's evidence: deliberately changing its transcript store into a semantic
  upstream does not have left every shipped suite **green**. The suite did not
  disagree with the change because the change was outside its field of view.
- The same asymmetry cuts the other way: a green suite says nothing about your
  schema, your migration, your connection handling, or your cleanup. Those are
  adapter tests and stay yours (this is the standing rule in each suite header).
- So wire them as a **sentinel, not a gate on your own semantics**: run them on
  every engine version bump and treat a red assertion as a changelog line; keep
  a separate host-owned suite for the behaviour your implementation invented.
  Weakening a shipped assertion to make an upgrade pass discards the only signal
  the suite carries (the 0.16.0 guide says the same thing for the fidelity and
  ordering pair).
- A **relaxation is also a signal.** When a bump turns a previously red suite
  green, upstream widened a promise — read that as a changelog line too, because
  it is usually the licence your adapter was waiting for. Issue #183 is exactly
  that shape: `revoke` now promises observable disappearance (a tombstone *or*
  physical deletion), the last-write-wins concurrency assertion moved out of the
  general notes suite into the file adapter's own tests, and a compare-and-swap
  host gained the optional `notesStoreCasContract`. Nothing in that list makes an
  adapter that already passed go red, and nothing in it certifies a host either:
  the assertions that were relaxed stopped testing the relaxed-away behaviour
  upstream, so the host-side guarantee (if you want one) is now yours.
- A **tightening is the mirror case (issue #265).** The notes suite gained four
  assertions for behaviour the port typedef had already promised but the suite
  never exercised: an empty `filters.state` array and an unknown `filters.source`
  must throw `TypeError`, a visible revoke tombstone must carry `revoked_at` and
  `revoke_reason`, and `purge` must count scopes (not records) in `scanned` while
  `before` only shrinks the deletion window. They were added after the engine's
  own hand-ported in-memory adapter measured red on the suite — so a host adapter
  that silently ignored one of these behaviours will see **new failures** on the
  next engine bump. That is the sentinel reporting drift, not a new promise
  invented at suite level: every one of the four was already in the typedef.

**Where a suite asserts `deepEqual` on a record, that assertion is JSON-value
equality (issue #183 item 6).** It is testable and it is bounded, and both halves
are part of the promise:

- **every field of the JSON value comes back**, not a whitelisted subset: fields
  upstream does not know about (`extension`, a future metadata key) must survive
  the round trip exactly as written;
- **array order is part of the value**: `superseded`, `tags`, and `current.content`
  blocks come back element-for-element in the same order;
- **object key order carries no meaning** — two records that differ only in key
  order are equal, and a host is free to re-serialize;
- **values JSON cannot express are outside the promise**: `undefined` members, a
  value the JSON encoder drops, a `Date`/`BigInt`/`RegExp` instance, a function,
  `NaN`/`Infinity`, or a shared/cyclic reference. A record that reached the store
  through JSON is compared as JSON; a host that keeps such a value must project
  it to a JSON form at the port exit, which is exactly what the ruling asks of
  host-owned metadata columns (`record_version`, `expires_at`): keep them in the
  schema, drop them from the public record shape so the shape that goes in is the
  shape that comes out.

### Standard usage (issue #183)

Inject your implementation as the factory argument; `label` is the prefix of
every generated test title, so use one stable name per adapter. The suites are
registration-only, so an ordinary `node --test` run of your test tree executes
them. The factory must hand out a **clean** implementation on every call — each
assertion group treats it as a fresh namespace and several suites re-enter it:

```js
import { notesStoreCasContract, notesStoreContract, transcriptStoreContract } from "erix-agent/contract-tests";
import { createFileNotesStore, createMemoryNotesStore, createMemoryTranscriptStore } from "erix-agent";

transcriptStoreContract("my-host-store", () => createMemoryTranscriptStore());
// "clean on every call": hand out a fresh namespace per factory call — here a
// fresh subdirectory under the host's notes root
notesStoreContract("my-host-store", () => createFileNotesStore({ dir: mkdtempSync(notesDir + "/general-") }));
// the engine ships an in-memory NotesStore adapter since issue #265: register the
// same suite under a second label — the shape a host adapter is held to as well
notesStoreContract("my-memory-adapter", () => createMemoryNotesStore());
// optional sub-suite for a compare-and-swap store: it only requires at most one
// concurrent writer to fail and the winner to stay readable
notesStoreCasContract("my-host-store", () => createFileNotesStore({ dir: mkdtempSync(notesDir + "/cas-") }));
```

Since issue #265 the engine itself ships two NotesStore adapters — the file one
(`createFileNotesStore`) and an in-memory one (`createMemoryNotesStore`) — and
both run against this same suite in-repo, table-driven, under distinct labels.
They share a single implementation of the port semantics
(`src/store/notes-port.js`, internal, not exported): a host writing a third
adapter is held to exactly the same bar and gets the same failures for the same
omissions.

The same shape covers the rest; only the second argument differs:

| suite | second argument | what the factory must hand back |
|---|---|---|
| `transcriptStoreContract(label, createStore, options?)` | factory (+ an optional declaration) | a clean `TranscriptStore` (required tier `appendRound`/`load`; the run-snapshot, run-state, `loadRunStateStatus`, `loadRawRows` and issue #157 probe methods are optional **per capability group**, and issue #739 made that self-enforcing: a group that is entirely absent is skipped **and counted as skipped**, a group that is present must have every guarded cell actually reach its assertions (call-counted too), and a half-implemented group is a contract violation — so a store implementing only `appendRound`/`load` passes the whole suite, while deleting a built-in optional implementation goes red. `options.optionalCapabilities` = the group names this implementation claims to provide (built-in memory/file declare run-snapshot, run-state, `loadRunStateStatus`, `loadRawRows`); declaring one and never exercising it is red. Two limits of that guarantee, stated because the guard cannot prove them: it shows a cell was **reached** and a capability's methods were **invoked**, not that the cell's assertions still mean anything (a tautological `assert.ok(true)` over a wrong implementation passes), and the suite never writes onto the object your factory returns — counting and the write-failure stubs live on the suite's own view, so `Object.freeze(createYourStore())` is fine) |
| `notesStoreContract(label, createStore)` | factory | a clean `NotesStore` (write/read/list/complete/revoke/purge) |
| `notesStoreCasContract(label, createStore)` | factory | the same `NotesStore`, registered **in addition** by a compare-and-swap host (issue #183): the concurrency assertion tolerates one writer being rejected instead of requiring both writes to land |
| `modelConfigProviderContract(label, setup, unknownSlot)` | async setup + a **mandatory** shape declaration | `{ provider, slot, expect: { defaultModel, slotModel, materializedKey } }`; the provider needs a `default` slot plus `slot`, whose key is reachable through an indirect reference. `unknownSlot` says which shape the provider is (issue #518): `{ mode: "throws", name, available }` for a slot map (an explicit unknown name must throw, naming the name and listing `available`), `{ mode: "single-config", name }` for a provider that carries exactly one config and ignores the slot name |
| `executeToolContract(label, createExecutor)` | factory | your `executeTool` function (or `{ executeTool }`) |
| `executeToolMigrationContract(label, createExecutor)` | factory | the same executor, asserted against the retired positional call shape |
| `assemblyPortContract(label, createPort)` | factory | your `AssemblyPort` object; the suite starts a real `runToolLoop` on it |
| `engineApiContract(label, getEntry)` | factory | the **package entry namespace**, i.e. `() => import("erix-agent")` — it asserts exported engine API, not your code |
| `terminationPayloadContract(label, getEntry)` | factory | the same entry namespace (`{ runToolLoop }`); it brings its own provider stub |
| `skillsLoaderContract(label, { discoverSkills, loadSkill, buildSkillTools })` | three functions, not a factory | the skill-package loader a host wires in; it asserts the caller-owned `bundledDir`, the bundled → global → project precedence, the non-blocking `{skillId, dir, error}` failure shape, and the `ToolSchema` output shape |
| `toolResultEnvelopeContract(label, getEntry)` | factory | the same entry namespace (`{ runToolLoop, createMemoryTranscriptStore, projectTranscriptForDisplay, TOOL_RESULT_CONTRACT }`); it brings its own provider stubs and asserts the engine’s own tool-fact output, so it is a sentinel rather than a host conformance test |

### Suite inventory (issue #183)

"Harness" is what the suite runs against: your factory (host-side) or the
packaged engine (upstream-side, i.e. a pure drift sentinel). The per-suite test counts below are
re-derivable — register the suite's contract function under `node --test` (a memory store for the
store suites, the package entry for the sentinels) and read the TAP `# tests` line; they move when a
case is added, so recount rather than trusting the printed figure.

| suite | what it asserts | yours to satisfy | upstream-internal detail it also pins |
|---|---|---|---|
| `transcript-store.js` (32 tests) | record round-trip fidelity (blocks, metadata, unknown fields, `meta.source`), same-round append order, unknown-key → `[]`, multi-run isolation, run-state snapshot without `state`, throw-on-write-failure, `round: 0` seed, folded payload round-trip, the paired probe tier, the same-key idempotency/conflict tier (issue #326: same payload replays — including drifted top-level `ts`/`round` and reordered fields — are no-ops, a differing payload rejects with `code` `dedup_payload_conflict`, array order and host-owned fields count as payload, and the fallback `roundKey`/`<runId>:round:<n>` keys are covered), the issue #1255 **events-channel tier** (append/load fidelity with channel isolation from `load`/`loadRawRows`/recovery rows, replay idempotency with drifting `ts`/`invocationId`, same-key-different-payload conflict keyed by `eventKey`, write-side guards: missing/non-string `eventKey` and present-but-non-integer `round` reject as `TypeError` leaving no row), and \u2014 since issue #739 \u2014 the **optional-capability guard ledger**: every optional group (run-state, `loadRunStateStatus`, `loadRawRows`, the #157 probes, the #1255 events channel) is guarded cell by cell and cross-checked by one accounting case per label, so absent means \u201cjumped over **and recorded as skipped**\u201d while present means \u201cevery guarded cell reached its assertions and the methods were really called\u201d \u2014 a store providing only the required tier passes the whole suite, and an implementation that quietly drops an optional method it used to have goes red instead of hiding inside the guard) | every one of them: it is the `TranscriptStore` contract, and the shipped fidelity/ordering assertions are exactly the ones a rebuild-from-whitelist adapter fails | the `:input:`/`:engine:round:` key shapes, the `(record.dedupKey ?? record.roundKey)` predicate and its `??`-not-`OR` fork (issue #171), `null`/`undefined` probe-result tolerance, the `dedup_payload_conflict` code |
| `notes-store.js` (9 tests) | port validation (`assertNotesStore`), malformed-record rejection before persistence, full record round-trip, scope isolation and explicit misses, unsafe-scope round-trip through lifecycle, the `limit` threshold (more than 200 stored records: a given limit clamps to exactly 200, an illegal limit throws), `revoke`'s observable disappearance with the `expectedState`/`expectedUpdatedAt` guards, and — since issue #265 — rejection of an empty `filters.state` array and an unknown `filters.source`, `revoked_at`/`revoke_reason` visible on a revoke tombstone, and `purge` scanning scopes (not records) with `before` only shrinking the window | the port surface and the record/guard semantics. Since issue #183 the split between upstream mandate and host policy is explicit: the port mandates observable disappearance (tombstone **or** physical delete) and leaves record expiry to the host, while the one-writer last-write-wins behaviour is the file adapter's own business and is no longer asserted here. The #265 additions only assert typedef-promised behaviour, but they are new assertions on a published surface: a host adapter that ignored one of them goes red after the bump | the file-store-shaped error texts (`/valid NoteRecord/`, `/parseable date/`, `/positive safe integer/`, `/filters\.state/`, `/filters\.source/`), retention/purge timing |
| `notes-store.js` → `notesStoreCasContract` (1 test, optional; issue #183) | concurrent same-key writers: at most one may fail, a failure must be a thrown error rather than a silent drop, and the winner is the record that stays readable in its full shape | compare-and-swap hosts only, and only in addition to `notesStoreContract` — this sub-suite is deliberately weaker than the retired last-write-wins assertion, so passing it says nothing about a store that serializes writers | the two payload contents it happens to exercise (`left`/`right`), not any conflict error text |
| `assembly-port.js` (5 tests) | a port boots a real loop to completion, `emit(type, payload)` receives the event types with their payload, an explicit fine-grained `provider` option overrides the port's provider on the **direct** route, `assemblyPortOptions(port, { provider })` is rejected at startup on the **override channel** (issue #498), and a provider missing `chat`/`chatStream` is rejected at startup by both `createAssemblyPort` and `runToolLoop` | your port's required adapters and its `emit` sink | the precedence rule (explicit option over port, direct route), the override-channel conflict text, the startup-validation error text |
| `execute-tool.js` (7 tests) + `execute-tool-migration-contract` (2 tests) | your executor receives exactly one structured execution object, and each canonical return form (`string`, `{content, metadata, success}`, legacy `{data}`, returned `Error`, thrown `Error`) becomes the documented `tool_result` | the call shape and the return shapes. The migration suite additionally proves that a bare positional `(name, input)` executor is **rejected**, not silently supported | that the assertions are observed through `runToolLoop`'s provider request rather than through a public result field |
| `model-config-provider.js` (4 tests) | `resolve()` → default slot, `resolve(slot)` → named slot, `apiKey` indirect-reference materialisation (ADR-001), and the unknown-slot answer stated **per provider shape** (issue #518): a slot-map provider (static / json-file) must **throw**, naming the unknown slot and listing the available ones, never falling back to default, while a single-config provider returns the same config under any slot name — that is a shape difference, not an unknown-slot fallback to default | your provider's slot resolution and key materialisation, plus its mandatory unknown-slot shape declaration | nothing engine-side: it never loads the engine |
| `engine-api.js` (6 tests) | the package entry exports `appendUserTurn` and `projectTranscriptForDisplay` as functions, `parseReflectionDecision` returning an object tagged with its `via` source (issue #305), `parseModelJson` with three distinguishable failure states and no `value` on failure (issue #307), `normalizeModelJson` (async, with a fallback) kept distinct from the synchronous L0 `parseModelJson` (issue #406), and the slot→provider constructors `loadModelSlot` + `createProviderForSlot` (issue #406 C-a); `appendUserTurn` also completes one pre-write against a minimal store stub (including the `dedupKey`/`roundKey` shape and that the pre-write feeds the display projection) | nothing — this is an entry-surface sentinel; it goes red when an upstream bump renames or drops engine API | the exact pre-write record shape (`round: 0`, `dedupKey`, `roundKey`, `ts`) |
| `termination-payload.js` (4 tests) | a `failed` terminal outcome carries `termination.errorCode` (classification passthrough, `unknown` fallback), an abort throws with `usage`/`rounds`/`finalText` and `termination.partial`, cumulative usage is attributed per round, and the success path keeps its old shape (no `errorCode`/`partial`/`usage` appearing out of nowhere) | nothing directly — it is your host-side decision table's regression net (issue #170 / #176 / #180) | the stubbed provider script, the zero-vs-missing-field rule for `usage` |
| `tool-result-envelope.js` (28 tests) | the field ownership of every `tool_result` the engine builds, asserted against `TOOL_RESULT_CONTRACT` itself: the protocol fields stay at the top level, engine facts only appear under `erix`, host extensions appear only under `metadata` (no host key is flattened to the top level any more, and none of the retired top-level names may reappear), all six executor return forms carry `toolCallKey`/`round`/`durationMs`, interception and interrupted replay carry **no** `durationMs` and no `round`, a replayed completed result is returned with its original values (`durationMs` never recomputed, the executor never re-invoked), the stream fragment, the `tool_use` block, the `tool_result` and the projection all carry one identity key, the provider pairing id is never rewritten, and the projection omits `toolCallKey`/`durationMs` for pre-issue-#284 records instead of inventing them | nothing — the fact surface is engine-owned, so this is a pure drift sentinel (it also fails if the constant itself is trimmed) | the stubbed provider/judge scripts and the run-snapshot shapes it hand-writes, the `tc_` key format, the fact that the loop forwards no `tool_call` event to `onEvent` |

### Wiring rule for hosts

- Run every host-side suite (transcript store, notes store, model config
  provider, execute tool, assembly port) from your own test tree with your real
  adapter, on each engine bump, before the release-acceptance run.
- Add the entry-level sentinels (`engineApiContract`,
  `terminationPayloadContract`, `toolResultEnvelopeContract`) once; they cost three
  registrations and catch the
  "upstream renamed something I forgot to grep" class.
- Keep host-invented behaviour in host-owned tests. If a shipped suite disagrees
  with a host requirement, file it (issue tracker) rather than forking the
  suite: the fork loses the sentinel.

## Ledger recovery rows — one extra `.jsonl` file per run (issue #769; #1250)

The append-only ledger writes **one extra file per run** next to the existing `<dir>/<runId>.jsonl`:
`<dir>/<runId>.recovery.jsonl` (**events**: `tool-result-unledgered`; issue #1273 retired the former
`tool-executed` event — execution evidence is now read from the message ledger's own `tool_result` rows,
so the row that only carried a bare `toolUseId` is no longer written), append-only,
never rewritten). Issue #827 slice 3 had split off a second file, `<dir>/<runId>.partial.jsonl`, for
the half-written assistant-text slot and its whole-file rewrite; **issue #1250 deleted that channel**,
so there is one file again and nothing in it is ever rewritten. **The round-record file is
byte-for-byte unchanged** — one line is still exactly one round, and nothing moved out of it (message
bodies included).

- `kind: "recovery"` — the discriminator a host filters on. The file carries only *recovery rows*.
  **Only one event is produced today** (issue #1273): `recoveryEvent: "tool-result-unledgered"`
  (carries `toolUseId` plus a full `toolResult` object and `notYetLedgered: true` — the fallback row the
  engine appends when a tool result could not be committed to the message ledger, so the result content
  survives instead of only the tool identity; built by `buildUnledgeredToolResultRecoveryRow` and appended
  through `appendRecoveryRow` in `src/loop/orchestrator.js`, then read back by
  `readUnledgeredToolResultRecoveryRows`). On resume the engine now reads execution evidence from the
  message ledger's `tool_result` rows **union** these fallback rows (engine settlement stubs `PENDING` /
  `UNPERSISTED` / `NO_EVIDENCE` are excluded so a prior run's stub is never mistaken for a real result),
  and a fallback row's `toolResult` is **restored into the context and folded back into the ledger**.
  `recoveryEvent: "tool-executed"` was **removed by issue #1273** (it always duplicated what the ledger
  already recorded — the #1272 equivalence proof); a leftover `tool-executed` row from an older engine is
  returned by `listRecoveryRows` like any unknown `recoveryEvent` and **ignored** (no throw, no compatibility
  shim, no back-fill — same policy as #1266's `toolOutputs`). A third event, the half-written assistant-text
  row of issue #827, was deleted by issue #1250 and is likewise unrecognized on read.
- Which file holds the rows is part of the contract (`recoveryRowsPath` in `src/store/file.js` derives
  the name — do not hard-code the suffix): the event goes to `.recovery.jsonl`. `listRecoveryRows`
  returns that file's lines **in append order**; readers select by `recoveryEvent` and do not depend on
  the order, but a host reading the file directly does — so it may not change. Old data stays readable
  and a legacy file is never rewritten into a new shape.
- `tool-result-unledgered` rows: one row = **one event**, appended, never replaced and never rewritten — more than one per
  round is normal (one per distinct `toolUseId`). They live in a file that is only ever appended to
  and `rm`'d, so a line that landed there stays put until `clearRecoveryRows`. The slot semantics
  issue #827 gave the half-text rows (one row per round, replaced by an atomic whole-file rewrite,
  older rounds pruned, two guards against a dead row evicting a live one) left with the channel:
  **no row in this file is ever rewritten or removed before `clearRecoveryRows`**.
  `messages: []` always, for every event: a recovery row **never carries message
  bodies**, so reading the transcript and recovery rows side by side cannot double a message body.
- `dedupKey` is the **event key**, built by `recoveryEventKey(runId, round, event, discriminator)` in `recovery-rows.js`. Exact shape, sampled from
  the store test's own fixtures: a `tool-result-unledgered` row carries the `toolUseId`, the saved
  `toolResult` payload and `notYetLedgered: true`. Re-appending the
  same event key with the same payload is skipped (`appendRecoveryRow` returns `false`); a different payload under the
  same key is rejected, not overwritten. The channel assumes **one writer per run**: the append lock lives on the
  store instance, not on the directory, so a host pointing two instances at one directory must serialize at the host
  boundary (the same rule the notes adapter states above). Recovery rows are cleared **only at run start**, by
  `clearRecoveryRows` (it removes the file with a whole-file `rm`, deliberately not at round start).
  **Tailing** `.recovery.jsonl` needs no special care: nothing rewrites it, so a line that appeared stays until the
  run-start clear.

Write timing: the **result row comes first** — `journalToolResult` writes the `tool_result` message row, and only
if that write is refused does the engine append a `tool-result-unledgered` recovery row carrying the same content.
Issue #1273 deleted the old `tool-executed` row (its evidence was always a subset of those two — issue #1272), so
"did it run" is now answered from the ledger itself: a real `tool_result` row in the message ledger ∪ a
`tool-result-unledgered` row. A residual `tool-executed` row in an older ledger is ignored on read. The old rule
still holds in this form: *"`tool_use` with no `tool_result`" does not imply "the tool did not run"* — a call whose
result never reached the ledger is unknown, not "not executed".

Store surface: `appendRecoveryRow(runId, row)` → `true` (appended) / `false` (deduped), `listRecoveryRows(runId)` →
that file's rows in append order, `clearRecoveryRows(runId)` → removes **the file**,
`true` when it was removed / `false` when it was not there. All three are **optional**,
and absence and failure are two different things:

- **Absent** (the method is not on the store) is a legal degradation: the engine skips that step; the
  corresponding recovery row is unavailable, with no snapshot fallback — there is no snapshot channel left to fall
  back to (issue #1250 removed it). Other transcript and run-state facts
  remain available through their own channels. **How loudly it degrades depends on which side is missing** — a
  host must not expect one channel for all three:
  - a missing **write** method `appendRecoveryRow`, or a missing **clear** method `clearRecoveryRows`, emits one
    `persistence_capability_degraded` event per method name (`{type, runId, method, detail}`, deduped for the whole
    run like every other optional capability);
  - a missing **read** method `listRecoveryRows` is **silent**: `readRecoveryRowsOrRefuse`
    (`src/loop/resume-manager.js`) returns no rows and emits nothing, so there is no event to subscribe to — a host
    that needs the answer checks whether its own store implements that method. Staying quiet is the adjudication,
    not an oversight: every resume of a store without the method reaches this same branch, so an event there would
    re-announce a static fact once per resume and turn the degradation face into noise.
- **Present and rejecting** is not a degradation. A store that implements `listRecoveryRows` and rejects it (I/O
  error, unreadable line) ends the resume with the terminal error `recovery_rows_unreadable`: swallowing that read
  would drop the only evidence that a tool already ran and replay its side effect. An empty array means "this run has
  no recovery rows" and is the only answer that falls back quietly. A store that **resolves** the call to a
  **non-array** (`undefined`, `{}`, a string) is that same bad channel rather than an empty one: the engine raises
  the **same** `recovery_rows_unreadable` with the same terminal fields — no second code — and its `errorCode` is
  `unknown`, because a malformed return value carries no underlying error code; the shape actually received is named
  in `cause`.
  A row that **parses** but does not match the shape above is that same bad channel: a `tool-result-unledgered` row whose
  `toolUseId`, `round` or `dedupKey` is missing or malformed ends the resume with the **same**
  `recovery_rows_unreadable` (the offending field is named in `cause`) — the engine does **not** skip it, because
  skipping repeats the very mistake this section exists to prevent: counting the only evidence of an execution as
  "no evidence". Only an **unrecognised `recoveryEvent` name** is skipped (forward compatibility, see below).
  Field face of that terminal error: `reason: "persistence_failed"`,
  `operation: "listRecoveryRows"`, `phase: "resume_recovery_rows"`, `sideEffect: "not_started"` — the failure happens
  during a resume, before this process has executed anything, so replaying the whole run owes no external side effect
  — plus `errorCode` with the root cause (`unknown` when the cause carries no code) and the cause chained as `cause`.
  `phase` says **which step** failed and is deliberately split three ways:
  `transcript` (a recovery row could not be written), `resume_recovery_rows` (the rows could not be read here) and
  `recovery_rows_clear` (the fresh-start clear failed). A host must not collapse those three into one bucket.

**runId lifecycle.** `runId` names one **persisted run lineage**, not one logical run. Since issue #1263
(store v2 **P1(b)**) that sentence is **enforced**, not merely phrased: a start that does **not** resume and runs
with persistence on **reads the ledger before it writes anything**, and if that ledger is **not empty** the start is
**refused on the spot** — it does not append into the previous lineage.

- **What is probed, and in what order.** All three channels count: round records (`load`), events (`loadEvents`),
  recovery rows (`listRecoveryRows`). A single row in **any** one of them makes the ledger non-empty. An absent
  **read** method does not prove the data is absent (review round 2 of #1263), so what decides "unknown" is the
  **recovery-row surface**, not the read method alone: if the store implements `appendRecoveryRow` (it can put
  rows there) *or* `clearRecoveryRows` (a start the engine lets through would clear rows it never read), then
  that channel is live but unreadable ⇒ occupancy is **unknown** ⇒ the start is **refused**
  (`run_id_occupancy_unknown`, below). The second half is the one that used to leak: "can clear, cannot read" is
  precisely "cleared a table it never read".
- **All three methods absent is a *host declaration*, not an engine guarantee.** With no `listRecoveryRows`, no
  `appendRecoveryRow` **and** no `clearRecoveryRows`, the only surface the engine can see says "this store has no
  such channel" ⇒ the channel is skipped and the start proceeds — and the engine then neither reads nor clears
  that table, so **rows that exist anyway stay there, uncleared**. The obligation is the host's: by shipping that
  shape it declares recovery rows not to be a channel of this store, and if the same persisted data is ever
  opened by a store shape that *does* carry the channel (or an earlier generation wrote rows through one), the
  host must give the new generation a **new `runId`** on its own word — the engine cannot see through methods it
  was never given. It is deliberately not promoted to a required method: a store that truly never had this
  channel keeps running on the documented required surface (see the capability table), at the price of this
  paragraph being a promise the host makes rather than one the engine checks.
- **`run_id_occupancy_unknown` — "not provably empty" is refused too.** Same family, different diagnosis, and
  deliberately a different value: `run_id_not_fresh` means the engine **saw** rows (the only exit is a new
  `runId`), while this one means a channel could not be read (the host has an extra exit: implement
  `listRecoveryRows`). Shape matches its sibling: `termination.reason` equals the error's own `code`, plus
  `runId` / `unknownChannels` / `ledgerRowCounts` — where a channel that was never read reports `null`, **not**
  `0`, because `0` would report "looked, and it was empty". Like the refusal above it carries **no**
  `operation` / `phase` / `sideEffect`, and non-empty still wins over unknown (a stronger diagnosis beats a
  weaker one).
- **Nothing is written first.** The probe runs **before** `clearRecoveryRows` and **before** the first provider
  request, so a refused start leaves **zero** new rows on disk and leaves the previous lineage's rows — including
  its execution evidence — untouched. That is what keeps both exits available afterwards.
- **Terminal shape.** `termination.reason: "run_id_not_fresh"`, and the same value as the thrown error's own
  `code`, so a host that only catches can branch without parsing prose. Machine-readable fields on that
  termination: `runId`, `nonEmptyChannels` (the subset of `"rounds" | "events" | "recoveryRows"` that actually had
  rows) and `ledgerRowCounts`. The `detail` names both exits. Note what the reason is **not**: it is **not**
  `persistence_failed`, because the store answered every read successfully — what was illegal was the combination
  of a reused `runId` and a non-resuming start. A host that sees `persistence_failed` should look at its store;
  a host that sees `run_id_not_fresh` has to change the `runId` it passed (or resume).
- **What counts as “does not resume”** is one strict test, `resume !== true`, shared by this gate and the
  recovery-row clear that follows it (review round 1 of #1263): only `resume === true` continues a lineage.
  `undefined` / `false` / `null` / `0` / empty string **and truthy non-booleans such as `"yes"` or `1`** are
  all new starts — probed and cleared under the same rule, so no value can be told “you are continuing” by
  one line and “you are a new generation” by the next. `src/loop/resume-manager.js` keeps its truthiness
  test, but it answers a different question (whether to rebuild context from the ledger) and cannot let a
  value that is not exactly `true` bypass this gate. Both built-in hosts pass a real boolean.
- **The three “carry on as before” cases.** `resume === true` (that is how a lineage continues); `persistence: "none"`
  (`persistenceRequired === false` — there is no store to probe, and **no** diagnostic is emitted, so a host with
  persistence off must not read a refusal out of this paragraph either); and an **empty** ledger — a new `runId` on
  a fresh container is the normal path and costs nothing.
- **A probe that cannot read is not “empty”.** If one of those three reads throws or answers with a non-array, the
  start ends terminally with `reason: "persistence_failed"`, `operation` naming the failing method
  (`load` / `loadEvents` / `listRecoveryRows`), `phase: "run_start_ledger_probe"`, `sideEffect: "not_started"`
  (this process has done nothing yet, so a full retry owes no external side effect) plus `errorCode` with the root
  cause. Treating “could not read” as “nothing there” would let a new start append into a ledger it never looked at.

Why refuse instead of running: appending a new generation into an existing ledger collides on dedup keys — the
events channel hardest, because its keys are `<kind>:<sequence>` and a new start does not read `loadEvents` to seed
those counters, so the first `todo-update:1` hits a key that already exists. Since issue #769 that conflict is
fatal, and it reached hosts as an unexplainable `persistence_failed` that read like “my store is broken”.

The recovery-row clear, after #1263. A non-resuming start still clears that lineage's recovery rows before the
first round writes, but the rule above means it now only ever meets **residual** rows on a ledger the probe read as
empty (the store lacking `listRecoveryRows` case). The clear stays **conditional on two things**, both of which a
host has to check rather than assume:

- **persistence is on.** When `persistenceRequired === false` the write helper returns before it ever touches the
  store (`persistClassified` in `src/loop/orchestrator.js`): nothing is cleared and **no** diagnostic is emitted, so
  a host running with persistence off must not read "the clear happened" out of this paragraph.
- **the store implements `clearRecoveryRows`.** Without that method the engine emits one
  `persistence_capability_degraded` notice and carries on — the rows an earlier process wrote are **still on the
  shelf**. The capability table above records that absence; the lifecycle claim below holds only where the method
  exists.

Where both hold, rows from an earlier process cannot be mistaken for evidence of this one. That clear removes
recovery rows only: the round-record ledger keeps its history (append-only, its event keys carry the round), and
there is **no** snapshot channel left to clean up — issue #1250 removed the latest-only `.state.json` /
`.status.json` slots, so “the clear also handles the snapshot” is no longer true because there is no snapshot.
**A clear that is attempted and fails is terminal**: a store that implements `clearRecoveryRows` and throws ends the fresh start with
`reason: "persistence_failed"`, `operation: "clearRecoveryRows"`, `phase: "recovery_rows_clear"`,
`sideEffect: "not_started"`. The reason for that asymmetry is a promise, not a stack trace: **absence** means the
host never promised this capability (and this contract asks such a host to move to a new `runId`), while
**presence plus failure** means the promise was made and "cleared" is now a lie — resuming later would read the
previous lineage's rows as evidence for this run.
Host obligation, stated as a rule: a host that implements `appendRecoveryRow` / `listRecoveryRows` but **not**
`clearRecoveryRows` must either give every new logical run a **new `runId`** or **never resume**. Wanting both
reuse and resume means implementing the clear.

**Unknown `kind`, and what a host must do.** This contract has **no** blanket "ignore what you do not recognise"
promise — hosts are allowed to validate the ledger strictly. So the consequence is stated plainly: a host that throws on
an unknown `kind`, or that assumes `<dir>` contains exactly one file per run, or that globs `*.jsonl` and feeds every
line to a round-record parser, **will break on this slice**. A host that only reads `<runId>.jsonl` (or the folded
`load()` / `loadRawRows()` API) is unaffected: recovery rows appear in neither place. To read the new file, filter by
`kind === "recovery"` and ignore the rest.
The engine's read side makes **one** forward-compatibility promise of its own, and it is engine-local rather than a
host rule: an unrecognised `recoveryEvent` value is **ignored** when rows are read back
(`readExecutedToolIdRecoveryRows` / `readUnledgeredToolResultRecoveryRows` in `src/store/recovery-rows.js`), so a newer engine
that starts writing a new event cannot break an older reader. A host that parses that file itself has to pick its
own policy for unknown events — nothing here stops it from rejecting them, and the absence-of-promise above still
applies to unknown `kind` values.

Measured cost, this tree, one tool execution per round (`node --test test/store/ledger-recovery-rows-769.test.js`, the
byte test prints these): a `tool-result-unledgered` fallback row is **~290 B** and is written only when a result
could not be committed to the message ledger (issue #1273 removed the ~226 B `tool-executed` carrier row). A round in which the result row landed
writes **one row** (~234 B measured). No write
amplification is saved by this slice: the latest-only `.state.json` channel (its two write sites in
`src/loop/orchestrator.js`) is **gone** — removed by issue #1250 — so a "we saved bytes" claim has to name the rows
it actually removed, and must not count a channel that no longer exists.
Two limits on how those figures may be quoted: the fallback row's number is a **sample measurement** whose
`toolResult` already carries a short sample body — the row holds the **whole result content**, so the real cost grows
with it (the byte test in that same file asserts that emptying the result body shrinks the line). And the per-round
figure is per **distinct event**: `K` different `tool_use_id` values in one round produce `K` rows. Issue #1250
removed the per-commit half-text rows entirely, so the only uncapped growth left inside one round is the
`tool-result-unledgered` event count.


## Event channel — one more `.events.jsonl` sidecar per run (issue #1255; store v2 phase 2-a)

**Store-side capability only — the engine does not write to it yet.** This is where the `events` table of
`docs/design/2026-12-27-store-v2-shape.md` §2.3 lands: both built-in stores grew an optional method pair
`appendEvent(runId, event)` / `loadEvents(runId)`, and the file store keeps the rows in a new append-only
sidecar `<dir>/<runId>.events.jsonl`. The engine's first write sites arrive with phase 2-b (dual-write); until
then a host that does not write sees nothing, and no engine code reads this channel, so a missing pair **never**
emits `persistence_capability_degraded`. **That paragraph is history**: from issue #1261 phase 2-b/2-c the engine
both writes and reads this channel, and review ① made the pair a **required** contract method — absence now throws
`TypeError` at assembly (or emits `persistence_capability_degraded` when a host removes it mid-run), a write failure
is retried and then terminates the run with `persistence_failed`, and an unreadable `loadEvents` refuses the resume
with `run_state_events_unreadable`.

- **Event shape (as in §2.3)**: `{ eventKey, kind, round?, payload?, invocationId?, ts }`. The store does
  **not** validate the `kind` closed set — that set is the engine's business and does not enter the contract
  before P8 is final — so a row with an unknown `kind` persists and reads back as-is. `round` is optional:
  absent is legal; present it must be a safe integer (anything else ⇒ `TypeError` naming the entry point,
  the same #811 rule as `appendRound`).
- **`eventKey` is the idempotency key** (shape `<kind>:<natural key>`, derived deterministically — no
  timestamps, no randomness). It must be a non-empty string; missing / empty / non-string ⇒ `TypeError`
  naming the entry point, and a rejected write leaves nothing behind — no row, no file, not even the lock.
- **Idempotency and conflict follow the same discipline as `appendRound` (issue #326)**: same `eventKey` and
  same payload ⇒ returns `false` (no second row); same `eventKey` and different payload ⇒
  `TranscriptDedupConflictError` (`code: "dedup_payload_conflict"`, `key` = that eventKey, both fingerprints
  and the differing fields included); a new `eventKey` ⇒ appended, returns `true`. Never overwrites and never
  silently drops a conflicting row. Top-level `ts` and `invocationId` are envelope, not payload — the rule
  that makes a crash-resume `appendRound` replay idempotent also makes an event replay idempotent when its
  uuid and wall clock drift.
- **One table, one file; read faces do not interfere**: `load()`, `loadRawRows()` and `listRecoveryRows()`
  never see event rows; `loadEvents(runId)` returns only the event file's rows, **in append order** (`[]`
  when nobody wrote). The path derives from `eventsPath(dir, runId)` exported by `src/store/file.js` (next to
  `foldsPath`; do not hardcode the suffix). `.events` joined the reserved sidecar suffixes (the issue #1232
  alias trap: a runId ending in `.events` would make its own main ledger exactly `job`'s sidecar), so
  **runIds ending in `.events` now take the hashed name** — the same announced path-migration rule as
  `.recovery`/`.partial`/`.folds`, spelled out in CHANGELOG.
- **Contract**: `test/contract/transcript-store.js` gained the optional capability group `events` (four
  cells: append/load fidelity and channel isolation, replay idempotency with drifting `ts`/`invocationId`,
  same-key-different-payload conflict keyed by `eventKey`, write-side guards), guarded and accounted the same
  way as every other group since issue #739: the built-in memory/file stores declare it; a host store that
  implements only the required tier skips the whole group and counts it as skipped and still passes; half a
  group, or deleting the built-in implementation ⇒ red.

## Messages channel — one more `.messages.jsonl` sidecar per run (issue #1270; store v2 phases 3-a-1 → 3-a-2)

**Store-side capability, required from birth — and the engine writes it from phase 3-a-2 onward.** This is where the `messages` table of `docs/design/2026-12-27-store-v2-shape.md` §2.1 lands: both built-in stores grew the method pair `appendMessage(runId, message)` / `loadMessages(runId)`, and the file store keeps the rows in a new append-only sidecar `<dir>/<runId>.messages.jsonl`. Like `appendEvent`/`loadEvents` after #1261, this pair is a **required** contract method — a host store that cannot carry it fails at assembly with `TypeError` naming the missing method, instead of silently lacking the channel. **From phase 3-a-2 the engine both writes and reads this channel**: `orchestrator.js#appendMessageRowToTranscript` appends every message row through `appendMessage`, declaring `origin` at the call site (`model` for engine-visible body text, `tool` for engine-only tool results, `host` for engine-generated context text), so a run's body text lives here and the main ledger carries only round records, seed rows and host rows. If the host store does not implement `appendMessage`, the engine falls back to the pre-swap round-channel `kind:"message"` row (same `dedupKey`/`roundKey`/`partOf`) — an existing ledger and a host with only the pre-3-a surface keep working byte-for-byte and lose no body text.

- **Message shape (as in §2.1)**: `{ round, seq, role, origin, message, extId?, ts? }`. `role` and `origin` are write-declared **closed sets** — `role ∈ {system, user, assistant}`, `origin ∈ {host, model, tool, engine, judge}` — the store validates them at the write side and does not reverse-infer them from the body **on the write path** (issue #1285, gap 2). **Read-side legacy compatibility:** a **new** row carries its declared `origin`; an **old** ledger row (written before the messages channel, or a capability-fallback row) may lack it, and the read layer then reverse-infers it from what the row already carries — a `tool_result` block ⇒ `tool`, `role: "assistant"` ⇒ `model`, a `role: "user"` row with no `tool_result` ⇒ `host`, anything else (e.g. `system`) ⇒ **left blank** (no closed-set default is force-written). A **declared** `origin` always wins over inference, so the write-side rule above is unchanged; only rows that never had a declaration are filled (see `src/store/message-rows.js#inferLegacyMessageOrigin`). The write-side guard `assertMessageRow` rejects, as a `TypeError` naming `appendMessage` and before anything touches the medium: a `round` that is not a safe integer (the #811 rule, value and type both named, as in `appendRound`), a `seq` that is not a non-negative safe integer, a `role`/`origin` outside its closed set, a `message` that is not an object, an `extId` that is present but not a non-empty string, or a `ts` that is present but not a string. A rejected write leaves nothing behind — no row, no file.
- **`(round, seq)` is the idempotency key** (the first slot of `recordKey`'s fallback chain): same `(round, seq)` and same payload ⇒ returns `false` (no second row); same `(round, seq)` and different payload ⇒ `TranscriptDedupConflictError` (`code: "dedup_payload_conflict"`, `key` = `<round>:<seq>`, both fingerprints and the differing fields included); a new `(round, seq)` ⇒ appended, returns `true`. `seq` and top-level `ts` are envelope, not payload — a crash-resume replay whose wall clock drifted stays idempotent — while `role`/`origin`/`message`/`extId` stay in the payload, so a different `extId` in the same `(round, seq)` slot is a conflict, not a silent skip. This is the same discipline as `appendEvent`/`appendRound`, reusing `payloadFingerprint` / `dedupConflictError`.
- **`extId` uniqueness is a second, independent key** (the design §2.1 `UNIQUE (key, ext_id)`, `key` = runId): same `extId` and same payload ⇒ idempotent `false`; same `extId` and different payload ⇒ `TranscriptDedupConflictError` with `key` = `ext:<extId>`. It runs **inside the medium's write lock**, alongside the `(round, seq)` check (not as a check-then-act outside it), so both built-in stores produce byte-identical results for any write sequence — concurrent `appendMessage` calls carrying the same `extId` under different `(round, seq)` append exactly one row (review P2 fix). That lock is **per store instance** (in-process, like the append locks of every other channel) — two store instances pointing at the same directory are outside the guarantee, exactly as for `appendRound` / `appendEvent`; the engine's single-writer-per-run model is preserved; the cost is an O(n²) sidecar scan for extId-bearing rows (known residual risk, unchanged).
- **One table, one file; the read side projects (changed in 3-a-2)**: `loadMessages(runId)` still returns only that channel's rows, **in append order** (`[]` when nobody wrote). What changed: `load()` and `loadRawRows()` now **merge** the round channel with `loadMessages(runId)` **before** folding, so engine-written message rows are visible there, materialised into the legacy `kind:"message"` row shape with `dedupKey` = `<runId>:msg:<round>:<seq>` and `roundKey` = `<runId>:round:<round>` — both derived deterministically from `(round, seq)` and kept one more version as compatibility columns (design §3 rule 6 / P4, so `recall`'s `evidenceRef` still resolves). Same-round `tool_result` rows aggregate by `(round, seq)` (design §3 rule 2), not by `partOf`: `partOf` is no longer written for channel rows. **Where that projection lives**: inside the built-in stores (`createFileTranscriptStore` / the in-memory store), implemented by `mergeMessageChannelRows` from `src/store/message-rows.js`. The engine consumes `store.load()` / `store.loadRawRows()` **directly** — the resume path calls `loadMessages()` only to seed the per-round `seq` — so a **custom store** must merge the sidecar into its own two readers (reuse `mergeMessageChannelRows`); otherwise the engine sees round rows only and every body text is invisible. `listRecoveryRows()` still never sees message rows. Consequences a host must handle: hosts that read `<runId>.jsonl` directly for body text must also read `<runId>.messages.jsonl` (or use `loadMessages`); transcript-directory file-list assertions need the extra sidecar; and `src/tools/delegation/tail.js`, which deliberately reads only the file tail instead of `load()`, reads both files (a parent tailing a child sees the child's tool trace again). The path derives from `messagesPath(dir, runId)` exported by `src/store/file.js` (next to `eventsPath`/`foldsPath`; do not hardcode the suffix). `.messages` joined the reserved sidecar suffixes (the issue #1232 alias trap: a runId ending in `.messages` would make its own main ledger exactly `job`'s `.messages` sidecar), so **runIds ending in `.messages` now take the hashed name** — the same announced path-migration rule as `.recovery`/`.partial`/`.folds`/`.events`, spelled out in CHANGELOG.
- **Contract**: `test/contract/transcript-store.js` gained the **required** capability group `messages` (five cells: append/load fidelity + append order + channel isolation, `(round,seq)` replay idempotency, same-`(round,seq)`-different-payload conflict, `extId` uniqueness, write-side guards). Unlike the optional groups, a required group is never skipped — the final per-label check fails if any cell did not run (the issue #739 pair-guard discipline, extended to required tiers in #1261/#1270).

## Scene store and scene surface — allocating scenes to an agent (issue #1095)

**Motivation.** *Which* scenes an agent gets used to be hardcoded in the CLI (the `toolParts` list in
`bin/cli.js` / `bin/repl.js`). `createSceneStore` + `createSceneSurface` move that decision into a
host-owned store, so a host decides the scene set instead of the library's call sites.

**A colliding scene id is a host configuration error, and it fails loud (issue #1105).** A skill whose
scene id equals `cli` / `notes` / `scene_tools` / an MCP server scene id (`srv_…`) — or another skill's id
— used to be **skipped** with a warning. That is not a runtime condition to absorb: the REPL's
`/skills` then listed tools that were never registered, and the process kept running with a silently
incomplete surface. Assembly now throws and names the offender (`技能场景 id 与内置场景冲突：srv_x（改掉那个技能目录名或 skill.id…）`). This is
deliberately **different** from a **tool-name** collision (a skill tool called `readFile`), which still
skips the whole skill with a warning (#65): that one is about which implementation wins on one surface,
this one is about two entries with the same id in a registry.

**The allocation layer, `createSceneStore()`** (`src/tools/scene-store.js`, re-exported by
`erix-agent/tools`). It **only allocates**: it holds no load state (`load` / `loaded` appear nowhere in
it — loading is a host concern held by `createToolLoadState`), does not persist (there is no file format,
no config-file notion), and does not know tool origins (file / skills / notes / MCP server scenes
(`srv_…`) / a host's own scene are identical to it — no per-origin special-casing). Methods:

- `register(scene)` — `scene` must **conform to the structure** `{ id, summary, definitions, executeTool }`
  (`id` a non-empty string, `summary` a non-empty string, `definitions` an array, `executeTool` a function);
  a missing field is a **`TypeError`** (fail-loud, same posture as `createScene`). This is a **structural**
  check, not an identity check: a hand-built object of the same shape is accepted too, and `createScene`'s
  extra constraints (e.g. that the id contains no newline) are **not** re-validated here — pass a
  `createScene` output when you want those guarantees. Ids are unique across
  scenes: registering the same id twice is a **`TypeError`**, never a silent overwrite.
- `list()` → `[{ id, summary, toolCount, deferredCount }]`. `toolCount` / `deferredCount` are computed
  **fresh** from `definitions[].exposure` (a stored count would drift from the definitions; recomputing
  cannot).
- `get(id)` → the scene, or `undefined`.
- `resolve(ids)` → `{ parts, missing: string[] }`. Missing ids land in `missing` and are **not thrown**;
  `parts` keeps the order of `ids`, so the caller can preserve the declared-set order (`cli-golden.json`
  depends on this).

**Three hard boundaries.** (1) `register` of the same id twice → `TypeError` (not a silent overwrite).
(2) `resolve` of a missing id → it goes into `missing`, **not thrown**; `createSceneSurface` is the place
that **throws** on a missing id, because it knows before assembling that the manifest is invalid.
(3) `selected: []` is **allowed** and yields `tools() === []` — an empty selection means "give it nothing",
not "give it everything".

**The host-facing surface, `createSceneSurface({ store, selected = [], loadState })`**
(`src/tools/scene-surface.js`, re-exported by `erix-agent/tools`). It returns a **superset** of
`assembleToolSurface`'s return: `{ tools(), executeTool, scenes(), catalog(), deferred(), executors,
errors }`.

- Construction runs `store.resolve(selected)`; a non-empty `missing` throws a `TypeError` listing the ids.
- `tools()` recomputes **every call**: `assembleToolSurface({ parts: store.resolve(selected).parts,
  loaded: loadState.loaded }).definitions` (direct + loaded). Loading happens mid-run, so this is a live
  reference, not a snapshot.
- `scenes()` and `catalog()` recompute live too, reflecting the current load: a scene drops out of the
  catalog once its deferred tools are all loaded; `catalog()` is exactly `renderSceneCatalog(scenes())`.
- `executeTool` accepts the structured single object `runToolLoop` passes (`{ id, name, input, context,
  signal }`, with `id → context.toolUseId` and top-level `signal → context.signal`) as well as the
  positional form `(name, input, context)`. `executors` / `errors` are loaded-independent passthroughs
  from the underlying assembly, which makes the surface a drop-in for a host that wraps it with
  `createCliExecuteTool` and warns on `errors`.
- `selected` is an array (**`[]` allowed**). `loadState` may be a `createToolLoadState()` object (its
  `loaded` is read) or a raw `Set` / array / `{ has }`.

**The library still auto-attaches nothing.** `runToolLoop`'s `tools` default is still `[]`. A host may skip
importing `erix-agent/tools` entirely — it builds its own `createScene(...)` and registers it into the store.
This is proven by an offline, scripted-provider e2e (`test/e2e-scene-store-api-only-1095.test.js`): with two
scenes registered (`api_billing` = 3 `direct` tools, `fs` = `readFile`/`writeFile`/`edit`/`tree`/`glob`) and
`selected: ["api_billing"]`, **every round's** `request.tools` is exactly those 3 names (length 3, no
`readFile`/`writeFile`/`edit`/`tree`/`glob`/`sqlite_query`), and `deferredByScene()` (the source `scene_tools`
reads) contains no `fs` scene. The control case selects `["api_billing", "fs"]` and the file tools
appear — so exclusion is the store's allocation, not a hardcoded blacklist.

**Freeze policy for `erix-agent/tools`.** The reference tool implementations behind the `erix-agent/tools`
subpath are **frozen**: bug fixes only, no new tools. A new tool is implemented by the host — its own
`createScene(...)` — and registered into the store; the library does not grow the reference set. The subpath
stays optional: a host can use the store without ever importing `erix-agent/tools`.

**Out of scope (deliberately).** Store persistence / a config-file format, splitting scenes per skill,
carrying load state across runs, per-scene permissions.

**The CLI now goes through the store with unchanged behaviour.** `bin/tools.js`'s
`assembleCliScenes({ cliTools, skillTools, notesAssembler, mcpScenes })` wraps each origin into a
`createScene` (ids `cli` / `skills` / `notes` / `srv_<server>`), registers them, and sets `selected` to all
of them. `test/fixtures/cli-golden.json` is byte-for-byte unchanged, and the store applies no per-origin
special-casing — `file`, `skills`, `notes`, the MCP server scenes are all just registered scenes resolved by id.


## Run-state lifecycle (issue #1261, store v2 phase 2-d)

The run-state **snapshot channel is gone**. The four contract methods `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` no longer exist on `TranscriptStore`, and neither do the `<runId>.state.json` / `<runId>.status.json` sidecars.

The lifecycle now has exactly three surfaces:

1. **Durable ledger** — round records, message rows, fold rows, recovery rows and `events` rows. `events` carries the facts that cannot be recomputed; everything else is recomputed from the ledger at resume. Keep the `events` rows of any run you may still resume.
2. **In-memory run state** — rebuilt each round inside the engine and injected into the model as `runState.rendered`; the same object is handed to the host as `result.runState` (and as `error.runState` on the throwing path). It is a per-run value, never a persisted shape.
3. **Host-owned status** — the engine no longer writes any run status. Derive it yourself: `succeeded` / `unverified_error` / `guard_error` from `result.verification.status` when a result was built, `aborted` / `failed` from `error.termination.reason` when the run threw. `RUN_TERMINAL_STATUSES`, `RUN_CLEANUP_SAFE_STATUSES` and `streamCleanupEligible` remain the vocabulary for stream cleanup decisions.

Round records no longer carry `runState` or `runStateMeta`, and `deterministic.eventsWatermark` is gone. A store that still implements the four removed methods is accepted (extra properties are ignored) but nothing calls them.


## Input pending queue — host "receive only", engine materialises (issue #1277; store v2 phase 3-b, Method C)

**Opt-in, non-breaking at the call site.** `appendUserTurn(store, options)` gained `options.mode`. The default (`"row"`, or omitted) is the pre-3-b behaviour written **byte-for-byte unchanged** — it allocates `(round, seq)`, reuses `max(round)`, settles dangling `tool_use` first, and writes a round-channel host row. Every existing host and the `crash-resume` golden fixture ride this default and lose nothing. Passing `mode: "pending"` switches to **Method C**: the host **only receives** — it appends one `events`-channel row `kind: "input-pending"` with payload `{ extId, message, ts }` through `store.appendEvent` and **does not touch `messages` or the round counter, and does not settle dangling `tool_use`** (settlement belongs to the engine's materialise step, which owns the private round state the host cannot see). `extId` is `String(messageId)` when supplied, otherwise a one-shot `anon-<uuid>`. The return value on this leg is `{ key, dedupKey: "input-pending:<extId>", extId, pending: true, round: null, written, record }` — `round` is `null` because receiving allocates no round. A store without `appendEvent` on this leg throws a `TypeError` naming `appendEvent` (loudly, before any write).

**Engine materialises before opening the round.** At each round boundary — after the crash scene is settled (`restoreResume`, before entering the loop) and before the round's model call — the engine reads `loadEvents`, collects the **unmaterialised** pending inputs (those whose `extId` is not yet a `messages`-channel row), and writes each as a `messages` row with `round = the round being opened`, `seq` starting at `0` from the round's own counter, and `origin: "host"`. It also pushes the message into the in-memory `messages` so the model sees it this round. When `persistence: "none"` the engine touches no read port and materialisation simply does not happen (there is no store to materialise into). With no pending inputs materialisation is a no-op, so an ordinary run is byte-identical.

**Invariants (the reason Method C exists).**
- **C1 — "take a pending item + write the message" is atomic / asked exactly once.** Pending event rows are only ever appended, never deleted; "consumed" is a **derived predicate** (is the pending `extId` already present as a `messages` row's `extId`?). Materialising therefore writes through `appendMessage`, whose `extId` uniqueness makes a replay idempotent — so a crash-replay neither re-asks nor drops the question. There is no two-step "withdraw then consume" window to get wrong.
- **C2 — a fresh start consumes pending too.** The same materialise step runs on both the fresh and the resume path; nothing branches on the start kind.
- **C3 — the engine's own read of the ledger must not mix in the projection.** `load()` projects unmaterialised pending inputs at the **tail** as pseudo-rows carrying `pending: true` + `extId` (so a host/display still sees "one more question waiting"), but the engine strips every `pending: true` row before rebuilding the conversation, and `loadMessages()` (the raw message channel the engine re-seeds from) never contains pseudo-rows. Projection is for the host view; the engine read mouth stays clean.
- **C4 — resuming an empty ledger works.** With no materialised messages but an unmaterialised pending input, resume no longer throws `resume: 无可恢复记录` (the engine materialises it into round 1), and the resume round derivation is floored at `0` so an empty record set yields round 1 instead of `-Infinity`.

**Two behaviour changes a host can observe (only on the `mode: "pending"` leg).**
1. On a crash-then-resume where the host pre-wrote the follow-up via `mode: "pending"`, a tool declared `replay: "safe"` is now replayed **twice** (0 → 2) across the crash and the resumed run, because the follow-up is now materialised by the engine into the resumed round instead of being a settled pre-written row the first run had already answered. Hosts that relied on "exactly one execution across a crash boundary" for `replay: "safe"` tools must account for this.
2. **Calling `load()` on a crash scene before resuming is no longer a settled conversation.** Under Method C the follow-up lives as an `input-pending` event until the engine materialises it, so `load()` before resume shows it as a trailing `pending: true` pseudo-row, not as an ordered host turn already paired with an answer. Read `load()` only after the resumed run reaches a settled state (or treat `pending: true` rows as "not yet an asked question").

**Migration.** Keep using the default (`mode` omitted) to stay on the pre-3-b path with zero change. To adopt Method C, pass `mode: "pending"` to `appendUserTurn` and keep using `load()`/`loadMessages()` for reads (the projection and the C1/C3 stripping are done for you); display/UI code that reads `load()` should skip `pending: true` pseudo-rows when it wants only settled messages, and may surface them as "queued, not yet answered". `store.appendEvent` is now required for the `mode: "pending"` leg.
