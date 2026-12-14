<!-- doc-version: 0.38.2 -->
# Host upgrade guide: 0.38.2
> Chinese version: [host-upgrade-guide-0.38.2_cn.md](host-upgrade-guide-0.38.2_cn.md).

> Scope: the 0.38.2 version cut. **Purely additive — nothing is removed, renamed or re-defaulted in the
> API.** Three new configuration leaves make built-in prompts configurable or multilingual, and one
> behaviour change is deliberate: the control text the engine injects into the **main model's** context now
> follows the task's language instead of always being Chinese. With the default `"auto"` and a Chinese task
> brief, every injected string is byte-for-byte identical to 0.38.1.

## 1. Read this first

| If you … | then in 0.38.2 |
|---|---|
| run tasks that are not in Chinese | the engine's own control messages (forced wrap-up, low-budget hint, audit intercept, judge-opinion nudges, deliverable backfill, done advisory, direction hint) now come in English (§2.3) — no config needed |
| want the judge's own prompt sentences changed | `config.run.reflection.judgePrompt` (§2.1) |
| want the fold summarizer's prompt changed | `config.folding.context.summarizerPrompt` (§2.2) |
| want to pin the control-text language regardless of the task | `config.run.controlTextLanguage = "zh" | "en"` (§2.3) |
| parse the judge prompt or diff injected control text | three new fixed lines/blocks exist (judge language rule + golden defaults), and English briefs now yield English control text |

## 2. What changes

### 2.1 `config.run.reflection.judgePrompt` (#1124)

An optional object with five optional non-empty string keys — `system`, `intro`, `instruction`, `direction`,
`appendix` — each used verbatim as one semantic sentence of the judge prompt (`appendix` is followed by one
separator newline). When omitted, the judge prompt is byte-for-byte identical to 0.38.1. The engine-owned
segments (task goal, round count, budget, deliverable machine-facts and hard rules, the language rule, the
`nearLimit` extension block, the JSON schema) are **not** overridable. Validation is fail-loud at run start:
`reflection.judgePrompt must be a plain object`, `reflection.judgePrompt.<key> is not accepted (accepted:
system, intro, instruction, direction, appendix)`, `reflection.judgePrompt.<key> must be a non-empty string`.

### 2.2 `config.folding.context.summarizerPrompt` (#1126)

An optional object with two optional non-empty string keys — `system`, `promptGuide` — overriding the fold
summarizer's system sentence and the guide that opens the summarizer request's user text. Both are used
verbatim; omitting both keeps the summarizer request byte-for-byte identical. Validation wording:
`config.folding.context.summarizerPrompt must be a plain object` / `…<key> is not accepted (accepted:
system, promptGuide)` / `…<key> must be a non-empty string`. The key is listed in `CONTEXT_OPTION_NAMES`.

### 2.3 `config.run.controlTextLanguage` (#1127)

`"auto"` (default) | `"zh"` | `"en"`. `"auto"` decides per run from the task brief: strictly more Latin
letters than CJK characters ⇒ `"en"`, otherwise `"zh"` (an empty brief is `"zh"`). An invalid value throws
`TypeError: controlTextLanguage must be "auto", "zh" or "en"` before any model request. The leaf is
nested-only like every other `run` leaf (#530).

Covered texts (all literals now live in `src/loop/control-text.js`): forced wrap-up instruction, low-budget
hint, audit intercept block, the two judge-opinion nudges, the deliverable backfill instruction, and the two
advisory texts attached to a judge decision (`judgeDoneAdvisoryText` / `directionHintText`, which keep their
exports and signatures and gained an optional trailing `lang = "zh"`). **Still Chinese on purpose:** the
aggregate-budget stubs, truncation markers, `OMIT_UNRECORDED_CLAUSE`, the recovery notification, the note
prompt hints, the argument-repair hints — and judge-authored content (`reason` / `evidence` /
`directionReason`) is never translated.

One side fix: `src/reflection/l0.js` now strips **both** the Chinese and the English budget-hint suffix from
error evidence. Without it the per-round hint made the same error hash differently each round, so
`errorRepeat` stayed at 1 and the governor's repeated-error nudge silently stopped firing.

## 3. What you do not have to change

No export, option, store signature or dependency moved. `package.json` `files` ships the 0.38.0, 0.38.1 and
0.38.2 upgrade guides.
