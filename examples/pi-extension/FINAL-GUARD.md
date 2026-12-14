# erix_run — final-draft verification (finalGuard)

> Chinese version: [FINAL-GUARD_cn.md](FINAL-GUARD_cn.md).

## Final-draft verification finalGuard (issue #314, off by default)

In one sentence: **off by default ⇒ this extension claims no proof of delivery at all; and the `verified` you get after explicitly
enabling it proves exactly one thing — the bases claimed in the final draft really did come from this run's tool returns**. It is
not a stamp of "the task was done right" (the engine has no delivery-certification layer, see
`docs/host-consumer-contract_cn.md` "终答核验").

The predicate lives in `erix-run-final-guard.js`, layered exactly as the ticket says (**no extra hard gate self-added**):

1. **Format / required sections (written into both the prompt and the guard)**: when enabled the system prompt gains a section
   demanding slots, and the final draft must contain, in order, `## 取证边界` / `## 基点` / `## 结论` (each entry carrying a
   `文件:行` file:line reference) / `## 未验证`; whichever section is missing is named by name in the revise text. With the default
   off, the prompt is **unchanged by a single byte**.
2. **Base traceability = the only hard gate**: claimed values are scraped out of "## 基点" (backtick-wrapped / bare SHA / version
   numbers) and looked for verbatim in the `tool_result` text of **this** run's `messages` (hex is case-insensitive); **if it is not
   in the survival window, this run's ledger is consulted too** (#797, see "The evidence face" below). Found in neither place ⇒
   `revise`; no claimed value declared in the section (written as "none") ⇒ `revise`; retries exhausted ⇒ `unverified`
   (`max_retries`; since #797 there is also one honest `not_in_ledger`). **No branch accepts** (fail closed). The assistant
   reciting a value itself does not count as evidence (**only `tool_result` is looked at, and that does not loosen even with a new
   evidence face**). ⚠ **Writing a command name in the base section ⇒ guaranteed rejection** (#787): anything inside backticks is
   always treated as a claimed value, while the evidence face contains only the command's **output**, never the command string — so
   "the command I based my evidence on" written into "## 基点" can never be found. Re-running changes nothing: what is missing is
   not the evidence but the shape of that line. **Command names belong to `## 取证边界`**: that section only reports what was run
   and takes no part in traceability. Both the base entry of the prompt and the revise text carry the same pair of positive and
   negative examples, sharing one constant: `BASE_EXAMPLE_HINT`
   (`examples/pi-extension/erix-run-final-guard.js`) — the positive example is a line "- <value>", the negative one quotes the
   command name in backticks inside the base section.
3. **Ratios / totals only remind**: `1:N`, percentages and "总计"-style claims go into `diagnostics.finalGuard.ratioFlags` and are
   **never hard-rejected**.
4. "At least one non-filesystem probe" is **not done** (a single `date` would fake it).

### The evidence face: survival window ∪ ledger (issue #797)
In one sentence: **`payload.messages` is exactly the copy that context compaction rewrites**. Making "can the literals claimed in the
final draft be found verbatim in the `tool_result`s of `messages`" a hard gate amounts to punishing runs where "the evidence was gathered
before folding": the value went into the ledger verbatim at the moment of `appendRound`, and once compaction took it out of the survival
window the predicate could never see it again. One real-machine case (`/tmp/762/segment-09`, 68 rounds, 62 rounds folded into 57 layers):
the value in "## 基点" is **verbatim in the ledger** in round 23's `tool_result`, yet all three attempts were judged "not findable verbatim
in this run's tool results" ⇒ retries exhausted ⇒ `unverified / max_retries`. **The model did what the prompt asked; the predicate could not
see it.**

The evidence face is now **the survival window ∪ this run's ledger**, and something counts as missing only when neither side of the union
has it:

- **The ledger read lives in the host** (`readLedgerEvidence` in `erix-run-core.js`, which passes only the injected `store` port):
  `store.loadRawRows` first (raw rows, every `tool_result` verbatim in the ledger) → otherwise fall back to `store.load` (folded rows) →
  neither present means **there is no ledger**. The predicate layer still reads no disk (`buildLedgerEvidence` accepts pure data only), and
  **this read path is built only when `finalGuard` is on** ⇒ the default-off payload and option surface gain not a single byte.
- **No second set of criteria**: the hit test on ledger rows reuses the very same `isBaseTraceable` (still looks only at `tool_result`s);
  when "the same value hits both before and after folding", the **latest** hit is taken.
- **Folding facts are derived only from the ledger**: `foldRows` = the number of rows carrying `foldedRoundRange`, `foldCeiling` =
  `max(foldedRoundRange.to)` (the last round compaction reached); no folded rows in the ledger ⇒ `foldCeiling` is **`null`** (compaction was
  **not observed** this run, not "folded down to round 0").
- **`diagnostics.finalGuard.evidence`** records per entry `source` (`"messages"` = already present in the survival window / `"ledger"` = only
  in the ledger), `round` (the round number of the hit inside the ledger), and **`survivesLastCompaction`** (whether this value still lives
  **after** the last compaction): hit round number > `foldCeiling` ⇒ `true`; ≤ ⇒ `false`; no compaction observed ⇒ **`null`** (neither `true`
  nor `false`). This item exists only so humans can read "did the misjudgement happen before or after folding" and **takes no part in the
  criteria**.
- **An honest final state**: `verification.reason` is rewritten to `not_in_ledger` only when all four hold at once (the engine's original value
  stays in `verification.engineReason`): ① the engine gave `unverified` + `max_retries`; ② the last attempt had a batch of literals found in
  neither place (`notInLedgerBases` non-empty); ③ the ledger read was complete; ④ compaction was observed. **Only the single `reason` key is
  touched**: `status` stays `unverified` (**no new status value and no new event type**), and `guardVerdict` / `metrics` are untouched; if any
  one of the four fails, behaviour returns verbatim to today's `max_retries` (the criterion itself: `honestVerificationReason`).
- **An incomplete ledger ⇒ no conclusion that there were 0 hits may be drawn**: read failure / missing probe / row-limit truncation all merely set
  `ledgerComplete` to `false` and let the final-view line write "ledger incomplete", while behaviour returns verbatim to today's
  `max_retries` — **better to keep the old reason than to invent a new lie**.
- **Two limits** (following the #386 discipline: the payload is bounded and **must not be silent**): the evidence face
  `LEDGER_EVIDENCE_ROW_LIMIT = 4000` rows (there is exactly one order: **first keep the newest N raw rows** (`slice`), **then build the
  evidence face from that batch** — the folding facts and the `truncated` marker are both computed in this step; exceeding the limit sets
  `truncated` ⇒ ledger incomplete ⇒ no `not_in_ledger`); the diagnostics list `LEDGER_LITERAL_LIMIT = 20` entries (exceeding it sets
  `literalsTruncated`, dropping only list entries, **never the verdict**).
- **The sole producer of the metadata is `buildLedgerEvidence`** (R2 F1): whether the ledger came back from the `store` probe, or as an array
  of rows from an injected read path, or as an already-"shaped evidence" object injected by the caller, the latter may contribute only **two
  things** — its `rows` and its `source`; `ledgerComplete` / `truncated` / `foldCeiling` / `foldRows` are **always recomputed**. Otherwise a
  caller passing `{rows: [], ledgerComplete: true}` could walk around the "incomplete ⇒ no conclusion" discipline above, and `rowLimit` would
  be bypassed along with it (guards: P9 / H7). An error thrown by the injected function itself is swallowed by the read path into an incomplete
  evidence with `source: "injected:error"` (R2 F2; the read path's claim of "never throws" is therefore true, guard: P10). Likewise, **a 0-row
  ledger is not an evidence face either**: reading empty is still "read" (`source` and "ledger has 0 rows" are written out as they are), but
  "0 hits across the whole ledger" cannot be derived from an empty ledger ⇒ `ledgerComplete` is `false`.
- **The machine check for criterion ② is "is there still a hit after folding"**, not "in which round did it first appear" (R2 F4): in
  `evidence.bases[]` both `round` and `lastRound` are the **last** hit's round number (backwards compatibility), and `survivesLastCompaction`
  is exactly `lastRound > foldCeiling`; `firstRound` is **a diagnostic item, not a gate**, and when it differs from `lastRound` the final-view
  line spells out "first hit round X (≤ water mark) / last hit round Y", so that people can see the self-echo risk of "only repeated hits
  left". There are two reasons not to use "first occurrence round" as the gate: real-machine samples (`/tmp/762/segment-09`, the value present
  at r23/r59/r61 and r67, water mark 62) would be misjudged as "no surviving evidence"; and it directly contradicts the issue's own negative
  control (evidence before folding, final draft after folding ⇒ after the fix it must `accept`). Guards: P7 (the two differ), P8 (hits only
  before folding ⇒ `survivesLastCompaction:false` but **still accept**).

- **The injection surface (not a tool parameter)**: `deps.finalGuardLedger` default = on; `false` = turn off the ledger fallback (keep only
  `ctx.messages`, i.e. the pre-fix semantics — the second half of the negative control is exactly that); a function = replace the default read
  path (its return value is **always rebuilt**, see the item above). `deps.finalGuardLedgerRowLimit` supplies a small limit used to build the
  "truncation ⇒ no conclusion" case.
- **Known limitation (not solved in this issue)**: the predicate still has no **provenance chain** — that `tool_result` in the ledger holding
  the literal may well be nothing but a `grep` of its own report (a self-echo counts as "traceable" too), and values fetched in earlier rounds
  of a resumed run likewise count as "evidence of this run". Fixing provenance means changing the criteria and would shake the semantics
  already pinned by #787 (`docs/host-consumer-contract_cn.md` "`verified` ≠ provenance chain"); separate issue.
- **Both halves of the negative control are in the suite**: H1 (pre-seeded pre-folding evidence rows + the survival window does not contain the
  value ⇒ `accept` ⇒ final `verified`) and H2 (**the same fixture** with only `deps.finalGuardLedger: false` added ⇒ red again as
  `final_guard_unverified` + `unverified/max_retries`) ⇒ what is really being bitten is the evidence face, not somewhere else. R2 adds one more
  negative control: H7 (the same fixture swaps the read path for a shaped evidence that **claims to be complete yet actually has 0 rows** ⇒
  still `max_retries`, `not_in_ledger` not allowed). Case inventory: predicate-layer P1–P6 in `erix-run-final-guard.test.mjs`, host-layer H1–H6
  in `test/examples/erix-run-core.test.js`.

### Two semantics of the deliverable criterion: boolean vs named (issue #391)

`requireDeliverable: true` and `deliverablePaths: [...]` are **not the coarse and fine setting of one criterion**; they answer two different
questions, so both stay:

| Parameter | The question it asks | Criterion | When the model declares nothing |
|---|---|---|---|
| `requireDeliverable: true` | "are **the things you said you would write** still on disk?" | `createDeliverableChecks()`: reads `fileWrites` (raw write paths) | **passes** (`every()` over an empty set is always true) |
| `deliverablePaths: ["report.md"]` | "are **these files required by this task** on disk?" | `createNamedDeliverableChecks()`: reads the manifest declared by the host | **does not pass** (the criterion is independent of whatever the model said) |

- **Why the boolean one is not enough (the original #391 symptom)**: `fileWrites` is the ledger of "write paths the model itself declared".
  When the model called no tool at all and declared nothing it is an empty array, the criterion's `every()` over the empty set is always true ⇒
  the final `verification.status = "verified"`. What it judges is **not lying**, not **doing the work**. "Must deliver `report.md`" can only come
  from a named path: that is a host manifest, unrelated to the model's mouth.
- **Why the named one also does not replace the boolean**: a named path requires the host to know in advance what must be delivered. In
  exploratory tasks the host does not know the file names, yet "do not claim you wrote A and then leave A broken/missing" still has to be
  checked ⇒ both can be given at once (give both and both are checked, the counts add up).
- **There is exactly one copy of the criterion**: both factories live in `bin/final-guard.js` (`createDeliverableChecks` /
  `createNamedDeliverableChecks`); the CLI and the extension reuse the same copy and nobody hand-copies a second one. **The host still cannot
  shove in a custom `check` function** — passing functions across the extension boundary is unsafe (pi serialises `details` /
  `structuredContent`, and the extension loading surface is not a data channel), so "naming" is the only kind of extension available here.
- **`cwd` is the host's responsibility**: relative paths in the named criterion are resolved against the `facts.cwd` the criterion receives,
  and the engine **does not fill it in, does not `chdir`, does not check that it exists**. A host that never wires it ⇒ the criterion gets
  `undefined` ⇒ permanently `ok:false` (this is exactly the original #391 symptom; `docs/host-upgrade-guide-0.24.0.md` §9 has the recipe for the
  dual case). Absolute paths need no `cwd`.
- **Known limitation (the boolean one)**: `fileWrites` stores the **raw** paths the model gave. When the model writes relative paths and the
  host's `cwd` differs from the process working directory, `existsSync` resolves the original path against the process cwd ⇒ it can
  misjudge. If you
  need "this path must be on disk", use the named criterion.

### Worst-case cost and two traps (why the defaults are not enough)

- **Cost**: at worst **≤2 extra model round-trips** + **≤3 guard waits** (each ≤ `finalGuardTimeoutMs`); when `requireDeliverable` was
  declared, every attempt first runs the criteria, which consume the same `finalGuardTimeoutMs` ⇒ the ceiling doubles (1 criterion =
  `3 × (10s + 10s) = 60s`, without a declared criterion still `3 × 10s = 30s`). The count, the accumulated wall clock and the revise rounds
  are all in `diagnostics.finalGuard` (hung under the #313 tree, no new top-level field), and the final view adds a line
  `finalGuard calls=… 累计等待=…ms … verification=…`; when disabled that line reads `finalGuard=disabled` and never claims a pass. The engine's
  own `guardMetrics` stays in `verification.metrics`, each side carrying its own `source`, so host counts are never passed off as engine counts.
- **Trap ① (the host strangles the verification itself)**: the engine checks the deadline only **at round boundaries** (`remainingMs` in
  `orchestrator.js`); there is **no** deadline check between the stop decision and the guard. And this layer's `setTimeout` hard abort hangs on
  `params.timeoutMs` (`runErixRun`). Relying on the engine default `3 × 30s` puts all guard waits **after** the host timer expires ⇒ **the
  money is spent but `verified` is never obtained**. The fix: when enabled, **explicitly** send `finalGuardTimeoutMs=10000` and push the hard
  abort back by `finalGuardWorstCaseMs(...)` — with no declared criterion `3 × 10000 = 30000ms`, with 1 declared criterion
  `3 × (10000 + 10000) = 60000ms` (the run deadline sent to the engine is left alone; it is not used to paper over the overhead). Regression
  case: run deadline 1s, predicate takes 1.2s ⇒ must still be `verified`.
- **Trap ② (the predicate is asynchronous)**: the wrapper must `await` the predicate, otherwise the Promise is handed to the engine as a
  decision ⇒ `invalid decision` ⇒ `verification.status` is `error` (actually hit in this issue, with a case pinning it).

### The red line: no other surface was touched

- The engine is unchanged by a single character: `src/loop/termination.js`, `src/loop/orchestrator.js` (`finalGuardMaxRetries` default 2,
  `finalGuardTimeoutMs` default 30000, the three reasons in `FINAL_GUARD_NON_CONTINUABLE_REASONS`).
- **#797 likewise leaves the engine untouched**: `src/` and `bin/` are zero bytes (the ledger read path and the `not_in_ledger` rewrite all
  live in the host). The value set of `verification.status` is unchanged (`verified|skipped|unverified|error`), the event surface gains no new
  type; there is only one added value `not_in_ledger` for `verification.reason` (in that case the engine's original value moves to
  `verification.engineReason`), plus `evidence` / `notInLedgerBases` / `ledgerComplete` / `compactionObserved` / `ledgerSource` /
  `ledgerReadError` appended under `diagnostics.finalGuard`. The asynchronous side `erix-run-jobs.js` projects `payload.verification` whole ⇒
  automatically the same shape.
- The default segment of the real-machine e2e still asserts `skipped`; only **one** new assertion is added: "explicitly enabled ⇒
  `verification` is no longer `skipped`" (runs only with `ERIX_E2E_MODEL=1`).
