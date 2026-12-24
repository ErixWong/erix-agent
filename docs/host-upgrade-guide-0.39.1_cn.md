<!-- doc-version: 0.39.1 -->
# 宿主升级指南：0.39.1
> English version: [host-upgrade-guide-0.39.1.md](host-upgrade-guide-0.39.1.md).

> 范围：0.39.1 切版（issue #1205，PR #1206）。**不删除、不改名、也不为库改任何默认值**；TTL 默认值
> （2 轮 / 4000 token）与 `recall_ask` 预算缺省都不变。本版补上一个模型可见的提示缺口（TTL 折叠占位符与
> `recall_ask` 的 `nextStep` 现在只在 `recall_read` 真的在工具面上时才提它），并给工具上下文加一个
> additive 的引擎派生键（`recallTools`）。

## 1. 先读这一张

| 如果你…… | 在 0.39.1 |
|---|---|
| 依赖 TTL 折叠占位符告诉模型怎么取回被折内容 | `recall_read` 在工具面上时，占位符首行还会带一句 `账本仍有全文：recall_read({pattern, fromRound, toRound}) 检索`（在原有笔记指引 / 重读命令之上）；`recall_read` 不在面上（或工具面未知）时，占位符一个字也不提 `recall_read` / `recall_ask`，与改动前逐字一致 |
| 只挂 `recall_ask` 而不挂 `recall_read`（如 `--tools recall_ask`） | `recall_ask` 信封的 `nextStep` 不再提 `recall_read`：改走不含 `recall_read` 半句的变体，可执行指引（缩窄 `fromRound`/`toRound`、调高预算旋钮、重试）保留。`recall_read` 在面上时 `nextStep` 文案不变，只有 `budget_exhausted` 末尾多了 `，或用 recall_read({pattern}) 自行检索` |
| 给 `foldToolResultsForRequest` 传自定义 `retrievalHint` | 不变：它仍整句覆盖默认提示，引擎不会往里追加 recall 指引 |
| 读交给 `executeTool` 的工具上下文 | 多一个 additive 键：`context.recallTools`（本轮工具面上 `recall_read` / `recall_ask` 里命中的名字；每轮重算，没有就是 `[]`）。忽略未知键的宿主无需改动 |

## 2. 改了什么

### 2.1 TTL 折叠占位符在 `recall_read` 在面上时指向它（#1205）

TTL 折叠只改 provider 请求视图——账本始终保留完整 `tool_result` 正文，而 `recall_read` 自 issue #1152
起已能检索 `tool_result` 正文。占位符此前只广告 `note_list`/`note_read` 与重读命令，于是被折结果离开请求
视图后，模型要么重读源文件、要么调 `recall_ask` 撞预算。现在占位符在「有笔记证据」与「无笔记证据」两条
分支都追加 `账本仍有全文：recall_read({pattern, fromRound, toRound}) 检索`，**仅当 `recall_read` 在工具面
上**（只有 `recall_ask` 不算：它还要 `recallProvider` 端口且有自身额度上限）。这句落在占位符首行内，
并控制在 200 字符 stub 上限（`FOLD_STUB_CHAR_LIMIT`）内。

### 2.2 `recall_ask` 的 `nextStep` 按工具面条件化；工具上下文新增 `recallTools`（#1205）

`recall_ask` 读 `context.recallTools`（工具上下文上的引擎派生 getter，每轮随声明集重算；不是宿主配置，
也不在 `CONTEXT_OPTION_NAMES` 里）。它不含 `recall_read` 时，`recall-runner` 为 `found`、
`budget_exhausted`、`parse_failed`、`model_insufficient` 选不含 `recall_read` 半句的 `nextStep` 变体；
在挂载了 `recall_read` 的面上，各 `nextStep` 文案与 0.39.1 之前逐字一致，只有 `budget_exhausted` 末尾
多了 `，或用 recall_read({pattern}) 自行检索`。

## 3. 不需要改什么

没有导出、选项名、store 签名、依赖或默认值改动。TTL 降级记录上的 `retrievalCommand` 与占位符里的
`取回:` 行不变；200 字符 stub 收集（`collectTtlFoldStubs`）逻辑不变。不给
`foldToolResultsForRequest` 传 `recallTools` 的宿主看到的占位符文本逐字不变。
