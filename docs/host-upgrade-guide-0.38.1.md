<!-- doc-version: 0.38.1 -->
# Host upgrade guide: 0.38.1
> Chinese version: [host-upgrade-guide-0.38.1_cn.md](host-upgrade-guide-0.38.1_cn.md).

> Scope: the 0.38.1 version cut. **Nothing is removed, renamed or re-defaulted in the API.** One thing
> changes in behaviour: the judge now writes its free-text fields in the language of the task goal
> instead of always Chinese, and that language is configurable through one new config leaf.

## 1. Read this first

| If you … | then in 0.38.1 |
|---|---|
| run tasks that are not in Chinese | the judge's `reason` / `evidence` / `directionReason` / `extendReason` / `plan` come back in the task's language (§2.1) — no config needed |
| want a fixed language regardless of the task | set `config.run.reflection.judgeOutputLanguage` to a non-empty string such as `"en"` (§2.2) |
| pass a non-string or blank `judgeOutputLanguage` | the run throws `TypeError: reflection.judgeOutputLanguage must be a non-empty string` at start, like `judgeDoneAdvisory` |
| pin or diff the judge prompt | it carries one extra fixed rule line (`自由文本字段语言：…`), and the judge request's `system` has one more sentence |

## 2. What changes

### 2.1 The judge's free-text fields follow the task's language (#1119)

`buildJudgePrompt` (`src/reflection/judge.js`) had no language instruction and was itself Chinese, so a
judge call for an English or Japanese task answered with Chinese `reason` / `evidence` /
`directionReason` / `extendReason` / `plan`. The prompt now always carries a rule line requiring those
fields to be written in the same language as the task goal, and the judge request's `system` points at
it. The enumerated fields are unchanged: `done` (boolean), `confidence` (number), `direction`
(`on_track` / `uncertain` / `off_track`).

Out of scope: the texts the **engine** injects into the main model's context — `directionHintText`,
`judgeDoneAdvisoryText`, `WRAPUP_INSTRUCTION`, the budget truncation marker — are still Chinese.

### 2.2 `config.run.reflection.judgeOutputLanguage` (#1119)

| Value | Meaning |
|---|---|
| absent (default) / `"task"` | the judge's free-text fields use the language of the task goal |
| any other non-empty string (`"en"`, `"English"`, `"日本語"` …) | used verbatim as the required language in the prompt |
| non-string or blank string | `TypeError: reflection.judgeOutputLanguage must be a non-empty string` at run start |

`buildJudgePrompt(taskBrief, rounds, timeline, filesWritten, recentErrors, conversationText, budget,
facts, options)` takes the language as its **9th** argument `options.outputLanguage`; the 8 earlier
parameters are unchanged, so existing callers keep working. When the function is called directly with a
blank or non-string `outputLanguage` it falls back to `"task"` — the validation lives in `runToolLoop`'s
option parsing, not in the prompt builder.

## 3. What you do not have to change

No export, option, store signature or dependency moved. `package.json` `files` now also ships the 0.38.0
upgrade guides, which the 0.38.0 tarball omitted.
