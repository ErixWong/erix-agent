<!-- doc-version: 0.39.0 -->
# 宿主升级指南：0.39.0
> English version: [host-upgrade-guide-0.39.0.md](host-upgrade-guide-0.39.0.md).

> 范围：0.39.0 这次切版。**API 上没有删除、改名或改默认值。** 有一处行为变更：judge 的自由文本字段改为
> 按任务目标的语言书写，不再一律中文；而这个语言可以用一个新配置叶子指定。

## 1. 先看这张表

| 如果你…… | 那么在 0.39.0 |
|---|---|
| 跑的不是中文任务 | judge 的 `reason` / `evidence` / `directionReason` / `extendReason` / `plan` 会按任务的语言回来（§2.1），不用配置 |
| 想固定一种语言、不跟随任务 | 把 `config.run.reflection.judgeOutputLanguage` 设成非空字符串（如 `"en"`）（§2.2） |
| 传了非字符串或空白的 `judgeOutputLanguage` | run 在启动期抛 `TypeError: reflection.judgeOutputLanguage must be a non-empty string`，与 `judgeDoneAdvisory` 同形态 |
| 钉住或比对 judge 提示词 | 提示词固定多一条规则句（`自由文本字段语言：…`），judge 请求的 `system` 多一句 |

## 2. 变了什么

### 2.1 judge 的自由文本字段跟随任务语言（#1119）

`buildJudgePrompt`（`src/reflection/judge.js`）原本全中文且没有任何语言指令，于是英文或日文任务的 judge
调用回的是中文的 `reason` / `evidence` / `directionReason` / `extendReason` / `plan`。现在提示词固定带一条
规则句，要求这些字段使用与「任务目标」相同的语言书写，judge 请求的 `system` 也指向它。枚举字段没变：
`done`（布尔）、`confidence`（数字）、`direction`（`on_track` / `uncertain` / `off_track`）。

不在本版范围：**引擎**自己注入主模型上下文的文案——`directionHintText`、`judgeDoneAdvisoryText`、
`WRAPUP_INSTRUCTION`、预算截断标记——仍是中文。

### 2.2 `config.run.reflection.judgeOutputLanguage`（#1119）

| 值 | 含义 |
|---|---|
| 缺省 / `"task"` | judge 的自由文本字段使用「任务目标」的语言 |
| 其他非空字符串（`"en"`、`"English"`、`"日本語"` …） | 按字面作为提示词里的语言要求 |
| 非字符串或空白串 | 启动期抛 `TypeError: reflection.judgeOutputLanguage must be a non-empty string` |

`buildJudgePrompt(taskBrief, rounds, timeline, filesWritten, recentErrors, conversationText, budget,
facts, options)` 用**第 9 个**参数 `options.outputLanguage` 接收语言；前 8 个参数不变，既有调用方照旧可用。
直接调用该函数并传空白或非字符串的 `outputLanguage` 时回退 `"task"`——校验在 `runToolLoop` 的选项解析段，
不在提示词构造函数里。

## 3. 不需要改的地方

没有导出、选项、store 签名或依赖搬家。`package.json` 的 `files` 现在还补上了 0.38.0 的两份升级指南
（0.38.0 的 tarball 漏了它们）。
