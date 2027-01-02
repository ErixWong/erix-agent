# ADR-013: Guard Charter—A Mechanical Checker That Must Not Expand

> **Status (2026-10-29) — retired spelling in the body.** This document records a decision **as it was
> made**. It was written in the flat-spelling era (≤ 0.27 — and **0.27 was never released**), so the
> option names in its body are the flat spellings the name gate now rejects (`timeoutMs`,
> `toolResultTtl`, `initialMessages`, …). The spelling in force today is the `config.*` path for the
> same knob; the authoritative table is in `docs/host-consumer-contract.md`. The body below is left
> **verbatim on purpose** — rewriting a decision record into today's spelling would forge history.

> Chinese version: [013-guard-charter_cn.md](013-guard-charter_cn.md)

- Status: Decided (2026-09-15)
- **Amended by ADR-016 (2026-09-17)**: the guard no longer verifies only non-replayable
  captured values; it verifies explicit `label=value` attributions against **all** archived
  tool outputs. Source-reference requirements and `rerun_cited` are retired.
- Background: The final-draft provenance gate (guard) went through multiple attempts to "make it smarter" during 2026-09-12~14, all disproved by evidence:
  - **Form-based token scanning** (guessing "which string is the value" from final-draft prose): it both **wrongly killed correct answers**
    (when the final draft contained the archive path `001-exec.txt`, it treated `001-exec` as an unknown value → marked `unverified`)
    and **failed to catch genuine fabrication** (a free-floating token without a label → `accept`).
  - Among effective samples with guard enabled: `skipped ≈ 93%`, `revised = 0`, `rerun_cited = 0` (almost entirely spinning).
  - Root cause: **inferring provenance from the result (natural language)** is inherently unreliable—it is not an implementation defect, but the wrong direction.
  - The default has now been changed to opt-in (`--final-guard`).
- Risk: later people (or agents) will continue to "add intelligence" to it because it looks like a "security mechanism", and every expansion will reintroduce false kills/misses and complexity.
- Related: **ADR-012** (engine truth / model efficiency / host policy), ADR-010 (context shaping and the two problem domains),
  `docs/design/2026-09-14-memory-and-compaction-rfc.md` and two review/evaluation documents.

## Decision (five charter rules, applicable to all guard-like mechanisms)

### 1. Perform exact comparison only
The guard's inputs are **limited to data recorded by the engine itself** (capture manifest, artifact digest/locator/status, tool-call metadata),
and comparisons must be **exact string/set equality** (or an equivalent mechanical judgment). No "approximate", "similarity", or "semantic" judgment may be introduced.

### 2. Do not parse model natural language
**Do not** apply form matching, length/charset guessing, keyword/regular-expression heuristics, or intent inference to the final draft.
Only declarations that are **explicit, formatted, and anchored to a known label/source** in the final draft may participate in comparison; everything else is `skipped`.

### 3. Before adding a rule, first answer "can it be eliminated at the source?"
Any proposal to "add a rule to the guard" must first prove that the failure mode **cannot** be solved through a source mechanism:
`compaction stub (value remains in context)` / `structured notice (rerunOf, artifact status)` / `producer declaration (replayable/effect)` / `bounded retrieval (return exactly by address)`.
**If it can → fix the source; if it cannot → only then consider adding a rule, and the ADR must record why the source is infeasible.**

### 4. Every new state must have a clear consumer
The guard's output is a **state** (`verified` / `suspect` / `mismatch` / `skipped` / `unverified` / `error` / `rerun_cited`), **not an evaluation**.
- Do not output judgments such as "quality/compliance/whether requirements are met" (those belong to the host, tests, or people).
- Every new state must be **read in code or the host contract**; otherwise it must not be added.

### 5. Keep it opt-in (the code-size limit was withdrawn — see the revision note)
- The guard is disabled by default and explicitly enabled by the host (`--final-guard` / `ERIX_FINAL_GUARD=1` / library parameter).
- ~~`bin/final-guard.js` **must not exceed 300 lines** (2026-09-14 baseline ≈215 lines). Exceeding the limit first requires review under rule 3 and an update to this ADR.~~ **Voided (2027-01-02, issue #1334)** — this line-count cap is withdrawn; see the revision note at the end of this file. The bullet above (opt-in by default) stands; the heading's code-size clause was withdrawn together with this bullet (heading reworded 2027-01-02, issue #1334).

## Known boundaries (explicit and not to be evaded)

- **A free-floating value without a label cannot be detected**: if the final draft fabricates a value that does not correspond to any known label, the guard can only return `skipped`.
  This is neither fixed nor concealed—**the host/consumer bears this risk through archive audits, tests, or manual verification**
  (ADR-009 safety layering: this library does not provide a security boundary).
- **`skipped` does not mean "no problem"**: it only means "there was nothing comparable". The host consumption contract must state:
  only `verified` may be considered source-verified (see the verification consumption contract in README).

## 修订注（2026-09-17，#124 / #126 / #127）

- **核验载体改为信封 findings（#126）**：guard 不再解析终稿散文。终稿的
  `label=value` 正则抽取被实证不可靠（`「TARGET=gold-4173」` 被抽成
  `gold-4173」`，诚实终稿被误杀），改为只比对结束协议信封 `findings`
  字段与归档捕获值的字符串相等——机器可比对的事实回到机器可读载体上。
- **「有捕获但未声明」不再算跳过（#127）**：`skip` 的语义收窄为"确实无可核验
  值"；有捕获却一条不声明是模型跳过声明流程，改为 `revise` 并在重试耗尽后
  fail-closed 到 `unverified`。配套：CLI 为 `skipped` 单列退出码 4，避免
  "没核验"与"核过了"在退出码上不可分（规则 4：状态必须有消费者，且不能被误读）。
- **未知 label 警告并跳过**：归档中不存在的 label（如 `重跑次数=0` 这类派生结论）
  既无法核验也无法证伪，打回只会诱发绕路风暴（实测 15 轮 / 152k tokens 全废）。
  这不违反规则 3（不做自然语言推断）——判据仍是字符串相等，未知即不比对。
- **LLM 只做协议归一化，不做核验**：`ERIX_WRAPUP_NORMALIZE` 路径允许 LLM 把
  散文搬进信封，但每个值必须是原文逐字子串（机械校验，非逐字即丢弃）。
  核验本身仍不调 LLM（规则 1/2 不变）。

## Consequences

- **Positive**: guard complexity remains controlled, false-kill risk is low, and responsibility boundaries are clear; failure modes are forced to be solved
  at the **source** (stub/notice/declaration/bounded retrieval), rather than through after-the-fact detection.
- **Negative**: sacrifice detection capability that "looks more comprehensive" in exchange for reliability and maintainability; known detection gaps
  (free-floating values) must be handled by the upper layer and explicitly documented.
- **Constraint**: every subsequent guard-related PR **must be reviewed against this charter**; violations of rules 1/2 are rejected directly,
  while violations of rules 3/4/5 require an additional record in this ADR.


---

## Revision note (2027-01-02, issue #1334) — the 300-line cap in rule 5 is withdrawn

This note does **not** change the decision recorded above; it withdraws one mechanical clause of rule 5 and records why.

1. **The cap was bypassed by file-splitting within a year of being written.** Commit `35143dd6` (2026-09-15) moved guard
   bodies into a newly created `bin/final-guard-support.js`, taking `bin/final-guard.js` from **381 lines down to 251**—
   back under the cap, with the code simply living elsewhere. Nothing about the guard got smaller.
2. **Today the family is 767 lines** (`bin/final-guard.js` 301 + `bin/final-guard-support.js` 466), and the host side
   (`examples/pi-extension/erix-run-final-guard.js`) is **751 lines**—about **3.6×** the ≈215-line baseline this rule
   quoted. The cap never stopped growth; it only relocated it.
3. **Line count is not a proxy for "must not bloat", so the cap is withdrawn rather than re-based to a family-level
   number.** A limit that can be satisfied by opening a second file carries no information. What actually holds the
   guard in check is rules 1–4 (no LLM in verification, no natural-language inference, ask at the source first, every
   state must have a consumer) plus review against this charter — rule 3 is exactly the clause that asks whether the
   need can be removed at the source instead of added here.
4. **Rule 5's first half stands**: the guard stays disabled by default and explicitly enabled by the host
   (`--final-guard` / `ERIX_FINAL_GUARD=1` / library parameter).
5. **Accompanying changes**: the test that pinned the cap (`test/notes-final-guard.test.js`, *"final guard stays within
   the ADR-013 size limit"*) is deleted, and the comment in `bin/final-guard.js` that cited "ADR-013's 300-line cap
   constrains this file" as the reason `final-guard-support.js` exists no longer cites it.
6. **Out of scope of this issue, still worded against the old cap**: `docs/decisions/012-engine-truth-model-efficiency-host-policy_cn.md`
   (a restatement), `docs/design/2026-09-15-release-0.5.0-review.md` (a dated review), and
   `docs/analysis/2027-01-02-deep-audit_cn.md` (W5-F58, which proposed re-basing the cap to file-family level; the
   decision taken here was to withdraw it instead).


## Revision note (2027-01-02, issue #1338) — the guard this charter governs is deleted; rules 1–5 no longer bind anything

**The body above is untouched: this note is an append.** The mechanism this charter bounds is removed
from the product — the final guard's provenance verification (read the captured tool evidence, compare
it against the `findings` the completion envelope declared, answer `accept` / `skip` / `revise`), its
flags (`--final-guard` / `--no-final-guard` / `ERIX_FINAL_GUARD`), its host hook (`finalGuard` /
`capabilities.hooks.finalGuard`), its knobs (`finalGuardMaxRetries` / `finalGuardExtend`), and the
`findings` field itself.

1. **Rules 1–5 lose their subject.** No guard-like mechanism is left in the product for them to
   constrain. Rule 1 ("exact comparison only") and rule 2 ("do not parse model natural language") were
   the rules the deleted comparison obeyed; rule 3 ("before adding a rule, first answer *can it be
   eliminated at the source?*") is now answered in the strongest available form — the mechanism itself
   was eliminated at the source; rule 4 ("every new state must have a clear consumer") is satisfied
   trivially by the three-state `verification` that replaced the guard's verdicts; rule 5 ("keep it
   opt-in") has nothing left to opt in.
2. **What survives is not under this charter.** The deliverable criteria
   (`files_written_exist`, `files_written_content_not_placeholder`, and host-declared
   `{ name, check }` entries) are still mechanical criteria, but they are evaluated by the engine's own
   **deliverables gate**: a terminal check with no verdict callback, no revise loop, and no
   natural-language reading, reporting `verified` / `unverified` (`reason: deliverables_failed`) /
   `skipped` (`reason: no_checks`), and on failure `termination.reason: deliverables_unverified`. The
   gate inherits no authority from this charter, and no new mechanism may cite this charter as a
   licence to grow it either — its face is pinned by `docs/host-consumer-contract.md`
   ("Final-answer verification") and its migration by `docs/host-upgrade-guide-0.45.0.md`.
3. **This charter remains as a record.** It stays the reason a mechanical checker is not allowed to
   turn into a semantic judge, which is why the body above is kept verbatim and rules 1–5 are not
   rewritten here.
