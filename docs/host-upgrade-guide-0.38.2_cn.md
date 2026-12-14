<!-- doc-version: 0.38.2 -->
# 宿主升级指南：0.38.2
> English version: [host-upgrade-guide-0.38.2.md](host-upgrade-guide-0.38.2.md).

> 范围：0.38.2 这次切版。**纯加法——API 上没有删除、改名或改默认值。** 三个新配置叶子让内置提示词可配/多语言；
> 一处有意的行为变更：引擎注入**主模型**上下文的控制文案改为跟随任务语言，不再一律中文。缺省 `"auto"` +
> 中文 task brief 时，每一句注入文本与 0.38.1 逐字相同。

## 1. 先看这张表

| 如果你…… | 那么在 0.38.2 |
|---|---|
| 跑的不是中文任务 | 引擎自写的控制消息（强制收尾、低预算提示、审计拦截、两条评审意见 nudge、交付物补齐、done 建议、方向提示）现在是英文（§2.3），不用配置 |
| 想改 judge 自己的提示词句 | `config.run.reflection.judgePrompt`（§2.1） |
| 想改折叠摘要器的提示词 | `config.folding.context.summarizerPrompt`（§2.2） |
| 想固定控制文案语言、不跟随任务 | `config.run.controlTextLanguage = "zh" \| "en"`（§2.3） |
| 钉住 judge 提示词或比对注入的控制文案 | 新增固定文本（judge 语言规则句 + 默认 golden）；英文简报现在出英文控制文案 |

## 2. 变了什么

### 2.1 `config.run.reflection.judgePrompt`（#1124）

可选对象，含 5 个可选非空字符串键——`system`、`intro`、`instruction`、`direction`、`appendix`——每个逐字用作
judge 提示词的一句语义提示词（`appendix` 之后引擎固定补一个换行作段分隔）。不传时 judge 提示词与 0.38.1
**逐字相同**。引擎自己拥有的段落（任务目标、轮数、预算、交付物机器事实与硬规则、语言规则、`nearLimit` 扩轮段、
JSON schema）**不可覆盖**。校验在启动期 fail-loud：`reflection.judgePrompt must be a plain object`、
`reflection.judgePrompt.<key> is not accepted (accepted: system, intro, instruction, direction, appendix)`、
`reflection.judgePrompt.<key> must be a non-empty string`。

### 2.2 `config.folding.context.summarizerPrompt`（#1126）

可选对象，含 2 个可选非空字符串键——`system`、`promptGuide`——覆盖折叠摘要器的 system 句与摘要请求 user
正文开头的 guide。两个都逐字使用；都不给时摘要请求**逐字相同**。校验文案：
`config.folding.context.summarizerPrompt must be a plain object` / `…<key> is not accepted (accepted:
system, promptGuide)` / `…<key> must be a non-empty string`。该键已收进 `CONTEXT_OPTION_NAMES`。

### 2.3 `config.run.controlTextLanguage`（#1127）

`"auto"`（缺省）| `"zh"` | `"en"`。`"auto"` 逐 run 按 task brief 判：拉丁字母数严格多于 CJK 字数 ⇒ `"en"`，
否则 `"zh"`（空简报 ⇒ `"zh"`）。非法值在一发模型请求之前抛
`TypeError: controlTextLanguage must be "auto", "zh" or "en"`。该叶子与 `run` 组其余叶子同形，是 nested-only（#530）。

覆盖的文案（字面现在都在 `src/loop/control-text.js`）：强制收尾指令、低预算提示、审计拦截正文、两条评审意见
nudge、交付物补齐指令，以及评审判定附带的两个提示文案（`judgeDoneAdvisoryText` / `directionHintText`，导出与
签名不变，只多一个可选末尾参数 `lang = "zh"`）。**有意仍为中文**：聚合预算桩、截断标记、
`OMIT_UNRECORDED_CLAUSE`、恢复通知、note 提示、参数修复提示——而 judge 自写的内容（`reason` / `evidence` /
`directionReason`）永不翻译。

一处连带修复：`src/reflection/l0.js` 现在把**中英两种**预算提示后缀都从错误证据里剥掉。不剥的话每轮那句提示
让同一错误哈希各不相同，`errorRepeat` 恒为 1，governor 的「同一错误重复出现」nudge 会静默不触发。

## 3. 不需要改的地方

没有导出、选项、store 签名或依赖搬家。`package.json` 的 `files` 随包发 0.38.0 / 0.38.1 / 0.38.2 三版升级指南。
