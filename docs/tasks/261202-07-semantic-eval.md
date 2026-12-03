# 261202-07 · 语义题库四组对比：`recall_ask` 到底有没有存在理由

- 分支 `feat-261202-01-recall-hard-fixture`，HEAD 起点 `86a4e500`（已含语义题库）
- 模型 `qwen3.8-flash-next`，所有请求 `maxTokens=8192`
- 题库：`scripts/recall-semantic-fixture.mjs`（10 题，判据 A：题面任何内容词 grep 都指不到答案那一轮）
- 评测脚本：`scripts/recall-semantic-eval.mjs`（`// @ts-check`，照 `fold-e2e.mjs` 的单变量纪律）
- 结果 JSON：`scripts/recall-semantic-results-261202.json`

## 0. 实验设置（折叠一次，冻结快照）

- 归档：**129,516 tokens / 2,637 轮**
- 真实折叠（`fold-llm` + 生产配置，budget=60000）一次：**折叠 14 次，main 请求 1 次**，冻结源 = firstMain
- 冻结后送给 provider 的窗口 ≈ **460 tokens**（历史层 `present`，摘要约 177c）——答案事实**不在窗口内**
- 四组**全部在同一份冻结快照上**提问；逐题核验「除 `tools` 外首请求体 `JSON.stringify` 逐字节相同」：**10/10 全部 identical**（`snapshotChecks.identicalExceptTools` 全 true）⇒ **INVALID=0**（无快照分叉）

四组工具面：`real`=无 / `grepOnly`=`recall_read` / `askOnly`=`recall_ask` / `realRecall`=两者都有。
本地 mini-loop ≤4 轮工具，撞上限补一发 `tools:[]` 强制作答；裁判两次投票，不一致→`UNDECIDABLE`；强制作答空→`UNDECIDABLE`；请求异常→`INVALID`（均不计入分母）。

## 1. 四组正确数 / 分母（VALID 口径；INVALID/UNDECIDABLE 单列）

| 组 | 正确 / 分母 | accuracy | INCORRECT | UNDECIDABLE | INVALID |
|---|---|---|---|---|---|
| `real` | **0 / 10** | 0.000 | 10 | 0 | 0 |
| `grepOnly` | **1 / 6** | 0.167 | 5 | 4 | 0 |
| `askOnly` | **0 / 9** | 0.000 | 9 | 1 | 0 |
| `realRecall` | **1 / 3** | 0.333 | 2 | 7 | 0 |

> 分母只数 VALID（产生可信裁决的格）。`realRecall` 分母塌到 3：7/10 题在 4 轮里把回合耗在两个工具上、到上限没作答→`max_tool_rounds_no_answer`→`UNDECIDABLE`。分母 3、正确 1 不具统计意义。

## 2. 逐题四组表（含每题每组 grep/ask 调用次数）

| 题目（答案 / 事实轮） | real | grepOnly | askOnly | realRecall |
|---|---|---|---|---|
| q01 最先吃不消的地方（north / 92） | INCORRECT `0/0` | INCORRECT `0/0` | INCORRECT `0/0` | INCORRECT `0/0` |
| q02 最早垮掉的依赖谁负责（陈屿 / 317） | INCORRECT `0/0` | INCORRECT `2/0` | INCORRECT `0/4` | UNDECIDABLE `5/0` |
| q03 哪条表现不正常（丙通道 / 550） | INCORRECT `0/0` | INCORRECT `2/0` | INCORRECT `0/0` | INCORRECT `1/1` |
| q04 失败空档放大规律（三倍 / 788） | INCORRECT `0/0` | INCORRECT `0/0` | INCORRECT `0/1` | UNDECIDABLE `4/1` |
| q05 购物车变钝原因（全表扫 / 1023） | INCORRECT `0/0` | UNDECIDABLE `1/0` | INCORRECT `0/1` | **CORRECT** `0/0` |
| q06 数据没保住空多久（九分钟 / 1258） | INCORRECT `0/0` | INCORRECT `6/0` | UNDECIDABLE `0/4` | UNDECIDABLE `5/0` |
| q07 被挡流量比例（百分之九十五 / 1513） | INCORRECT `0/0` | UNDECIDABLE `7/0` | INCORRECT `0/3` | UNDECIDABLE `4/0` |
| q08 哪个包编译最难看（ledger-core / 1777） | INCORRECT `0/0` | UNDECIDABLE `6/0` | INCORRECT `0/0` | UNDECIDABLE `4/0` |
| q09 谁拍板缩小数值（柳含光 / 2041） | INCORRECT `0/0` | **CORRECT** `3/0` | INCORRECT `0/2` | UNDECIDABLE `3/1` |
| q10 任务卡在哪环节（第七步 / 2313） | INCORRECT `0/0` | UNDECIDABLE `4/0` | INCORRECT `0/3` | UNDECIDABLE `4/0` |

> 格内数字为 `grepCalls/askCalls`。仅两处 CORRECT：`grepOnly` q09、`realRecall` q05。
> `real` 四格**全程 `0/0`**：模型拿到 460-token 窗口后**直接从窗口臆答**、从不调工具，10/10 全错 ⇒ 证明答案确实不在窗口内（判据 A 生效）。

## 3. `grepCalls` / `askCalls` 分布（"模型偏好哪个"的唯一依据）

| 组 | grepCalls 合计 | askCalls 合计 | recall_ask 内部 input tokens | 生成 main input/output |
|---|---|---|---|---|
| `real` | 0 | 0 | 0 | 3,611 / 2,938 |
| `grepOnly` | **31** | 0 | 0 | 73,758 / 6,116 |
| `askOnly` | 0 | **18** | **218,790** | 272,893 / 17,854 |
| `realRecall` | **30** | **3** | 73,500 | 203,838 / 10,952 |

- **模型强烈偏好 grep**：同时有两工具时，`realRecall` grep 30 次 vs ask 仅 3 次（10:1）。
- `askOnly` 的 recall_ask 单次 input 最高冲到 **103k tokens**（线索轮索引 2,637 轮），全组 recall input 合计 **218,790**——最贵，却 **0 correct**。
- 唯一两处 CORRECT 都与 ask 无关：q09 grepOnly 靠 3 次 grep 命中"柳含光"；q05 realRecall grep=0/ask=0（从窗口蒙对，见下）。

## 4. 关键观察

1. **recall_ask 的滚动检索根本没捞回答案**。`askOnly` 反复自述：「多次回忆检索均未命中」「覆盖第 1–2637 轮均未成功解析出相关内容」「当前可见历史中没有记录」。它确实在调（18 次），但返回的证据里**没有答案轮**，于是只能凭窗口作答→与 `real` 同归于尽（0 correct）。
2. **grep 只在字面可 grep 时命中**（q09 人名"柳含光"）。判据 A 把答案内容词设计成 grep 指不到答案轮，故多数题（q06"九分钟"、q07"百分之九十五"、q08"ledger-core"、q10"第七步"）grep 调 4–7 次仍 `max_tool_rounds_no_answer`→UNDECIDABLE。grep 也没赢。
3. **`realRecall` 略高（1/3）是假象**：它 7/10 在两个工具间把 4 轮耗光、到上限没作答→UNDECIDABLE，分母塌到 3；其唯一 CORRECT（q05）grep=0/ask=0，是**裁判语义宽松**（模型答"前端渲染 O(n)"，事实是"全表扫"，两票却判 true），非工具功劳。q09 grepOnly 的"柳含光"是实打实的命中。

## 5. 结论：`recall_ask` 有没有存在理由？

**没有证据支持 `recall_ask` 在这类产品路径上有一席之地。** 照实说：

- `askOnly` **0/9**，没明显高于 `grepOnly`（0.167）——**不满足**"askOnly 明显高于 grepOnly ⇒ 有"这一支。
- `grepOnly` ≥ `askOnly`，且两组都极低；`realRecall` 略高但来自塌陷的分母与宽松裁判，不构成"配合"证据。
- 模型偏好 grep（30:3）；recall_ask 最贵（218k input）却 0 命中，且其内部线索轮在 2,637 轮归档上单次即近 100k token（另一轮实验中甚至直接撑爆 262k 上下文）。

⇒ **把力气放在 grep 的游标 / 索引上**（让 grep 能在"判据 A"类语义题上把答案轮捞出来），而不是修 `recall_ask` 的 JSON 鲁棒性/索引。

**更重要的是**：本轮 `askOnly` 在判据 A 这套题上**也不灵**——这意味着**"LLM 回忆"这条路目前没有任何证据支持**。且更深的信号是：**没有任何一组稳定超过 ~0.17 正确率**——在真实折叠后的 ~460-token 窗口上，无论给不给工具、给哪个工具，模型都很难把隐藏的语义事实还原出来。所以方向应转向 **grep 游标/索引的召回质量**（乃至折叠本身是否过早丢弃了可召回的索引线索），而非继续在 `recall_ask` 上投入。

## 6. 复现

```
node scripts/recall-semantic-eval.mjs --questions 10 --budget 60000 \
  --out scripts/recall-semantic-results-261202.json
```

（冻结一次折叠 + 四组在同一快照逐题问；每题每组先落盘。）
