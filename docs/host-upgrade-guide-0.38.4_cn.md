<!-- doc-version: 0.38.4 -->
# 宿主升级指南：0.38.4
> English version: [host-upgrade-guide-0.38.4.md](host-upgrade-guide-0.38.4.md).

> 范围：0.38.4 切版（issue #1144、#1149、#1152、#1154、#1155）。**不删除、不改名、也不为库改默认值。**
> 有一条缺省值对 `erix_run` pi 扩展的调用方改变（`async` 现在缺省为 `true`），三条修复落在滚动折叠 / 回忆，
> `collectRoundMessagesInRange` 的行多一个 additive 字段（`unitRanges`）。

## 1. 先读这一张

| 如果你…… | 在 0.38.4 |
|---|---|
| 调 `erix_run` pi 扩展时不传 `async` | 现在**异步派工**，立即返回句柄 `{runId, status, cwd, model, maxRounds, timeoutMs, sessionDir, statusPath, quiet}`；要保留旧的阻塞语义请显式传 `async: false`。库的入口 API（`runToolLoop` / `runErixRun`）不变 |
| 跑折叠时某一轮并发工具结果超过块上界 | 折叠把那条 `tool_result` 消息切成**只喂摘要器**的片（canonical transcript 一字不动），不再以 `fold_chunk_oversized` 判死整条 run；切不动的内容仍 fail-closed |
| 用 `recall_read({ pattern })` / `recall_ask` 搜工具结果里的正文 | 现在搜得到：`tool_result` 块正文与 `tool_use` 块**入参**都贡献可搜正文（工具 `name` 不搜） |
| 读 `collectRoundMessagesInRange(rows, from, to)` 的输出 | 每行多一个 `unitRanges`（`Array<[start, end)>`，合成 `text` 里每个原始块一个）；`text` 本身逐字不变 |
| 依赖 `recall_ask` 的 `grep` / `evidenceRefs` | `grep` **逐 unit** 匹配（±40 上下文夹在该 unit 内）、每个命中块各报一条；跨 unit 的 `charRange` 被拒收；只有整段落在模型真的收到的结果文本里才记「展示过」 |

## 2. 改了什么

### 2.1 `erix_run` 的 `async` 缺省为 `true`（#1144）

不传 `async` 时立即返回句柄，内层 run 在同进程后台继续跑，终局经通知回到会话。依赖阻塞调用的调用方
必须显式传 `async: false`。该扩展在 `examples/pi-extension`；库 API 未动。

### 2.2 滚动折叠把超块上界的 `tool_result` 消息分片（#1149）

`chunkFoldPayload` 从不切消息内部，于是一轮里工具结果超过块上界（例如四个并发 `readFile limit:2000`）
就让整折 fail-fast 抛 `fold_chunk_oversized`、run 无终稿结束。超过上界的 `tool_result` 消息现在切成只喂
摘要器的片（每片保留 `tool_use_id` / `is_error`、连续的 `partRange`，canonical transcript 不变）；多消息
事务同理。分块诊断带 `reason` 与 `items[]`（含轮号）。

### 2.3 回忆看得到 `tool_result` 正文与 `tool_use` 入参，逐块、逐 unit（#1152 #1154 #1155）

- `messageTextUnits` 现在贡献 `tool_result` 块正文（字符串 content = 一个 unit；`{type: "text"}` 数组 =
  逐个内层 text 块各一个 unit，绝不拼接）与 `tool_use` 块入参（字符串原样；对象/数组
  `JSON.stringify(input)`；缺席 / `null` / 空串不产 unit；工具 `name` 不搜）。
- `collectHits` 每个命中块各报一条命中（不再在第一个命中块就停），于是由多个 `tool_result` 块合成的
  消息（`partOf` 分片）会把每条命中都报出来。
- `collectRoundMessagesInRange` 报出 `unitRanges`；`recall_ask` 的 `grep` 逐 unit 匹配、±40 字上下文夹在
  该 unit 内；`buildEvidenceForPointers` 拒收跨 unit 的 `charRange`；`markShown` 移到结果文本截断之后、
  按每个候选的真实偏移判定。
- `unitRanges` 在场但损坏（空数组、非法项、显式 `null`）时 fail-closed（该行不产命中），不退回整行匹配；
  缺字段时保持旧的整行行为。

## 3. 不需要改什么

没有导出、选项名、store 签名或依赖改动；`collectRoundMessagesInRange` 行的 `text` 与所有既有
`evidenceRef` 坐标都不变。给 `erix_run` 传 `async: false`（或不用该扩展）的宿主、以及不依赖回忆的宿主
不需要任何修改。
