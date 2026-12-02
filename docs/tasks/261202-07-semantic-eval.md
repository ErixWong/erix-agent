# 261202-07：语义型题库四组对比 —— `recall_ask` 到底有没有存在理由

## 目标

在**语义型**回忆题库（`scripts/recall-semantic-fixture.mjs`，10 题，129,516 tokens / 2,637 轮，满足判据 A：题面任何内容词 grep 都指不到答案轮）上跑四组对比，判定 `recall_ask` 有没有存在理由。

四组只差 `tools`（单变量纪律，照 `scripts/fold-e2e.mjs`）：

| 组 | 工具面 |
|---|---|
| `real` | 无 |
| `grepOnly` | `recall_read` |
| `askOnly` | `recall_ask` |
| `realRecall` | 两个都有 |

模型 `qwen3.8-flash-next`，所有请求 `maxTokens=8192`。

## 方法

- 归档只生成一次（确定 seed）；**只折一次**（引擎缺省 fold-llm 策略 + 生产折叠配置，budget 16000、keepRounds 4），把折叠后 provider 实际收到的 `messages` 深拷贝冻结成快照。
- 四组全部在同一份冻结快照上提问；**除 `tools` 外，首个请求体 `JSON.stringify` 必须逐字节相同**（不等 ⇒ 该题四组全记 INVALID）。
- 本地 mini-loop：执行 `tool_use` → 追加 `tool_result` → 重发，最多 4 轮；撞上限补一发 `tools: []` 强制作答。
- 判分：另一次模型调用当裁判（两票，`temperature:0`，不一致 ⇒ UNDECIDABLE）。
- 会计纪律：强制作答返回空 ⇒ UNDECIDABLE；请求异常 ⇒ INVALID；UNDECIDABLE/INVALID **单列，不混进分母**。
- 测量缺口（本轮补齐）：每题每组**按工具分开**记 `grepCalls` / `askCalls`。

## 在飞进程（detached，独立于 agent 轮数上限）

| 项 | 值 |
|---|---|
| PID | `2390967`（亦见 `/tmp/sem/pid.txt`） |
| 完整命令行 | `node scripts/recall-semantic-eval.mjs --questions 10 --out /tmp/sem/recall-semantic-results-261202.json` |
| 工作目录 | `/home/eric/projects/erix-llm-kit` |
| 输出（每题落一次盘） | `/tmp/sem/recall-semantic-results-261202.json` |
| 日志 | `/tmp/sem/run.log` |

进程用 `nohup ... &` 起，与 agent 会话解耦；即使本会话结束仍在跑。
**收结果方法**：轮询 `/tmp/sem/run.log`（`[fold-done]` 行给出折叠形状：`折叠 N 次 / main 请求 N 次 / 冻结源 / 窗口 token / 历史层 present|ABSENT`），每题四组落一行到 `/tmp/sem/recall-semantic-results-261202.json` 的 `cells[questionId][group]`。

> ⚠ 已知风险（launch 时正验证）：`runToolLoop(resume:true)` 在预置的 2,637 轮归档上会做多次折叠（实测 15 次），但**是否给被测 provider 发出可冻结的 main 请求**仍待 `[fold-done]` 行确认（看 `main 请求 N 次` 与 `冻结源=firstMain|lastMain|none`）。若 `冻结源=none` / 历史层 ABSENT ⇒ 快照为空，本轮结果作废，需回到 harness 调整折叠触发方式（见「已知问题」）。

## 结果（待进程跑完后填）

- 四组正确数 / 分母（VALID 口径）：待填
- 逐题四组表：待填
- `grepCalls` / `askCalls` 分布：待填
- 结论（`recall_ask` 有没有存在理由）：待填

## 已知问题

**折叠 `bad_range` bug**：`runToolLoop(resume:true)` 上对预置归档做折叠时，种子若用「单条 assistant 轮」形状，`compactBeforeRound` 会算出非法轮范围并抛 `fold_row_skipped / bad_range`，导致折叠前循环中断、捕不到 main 请求。
**修复**：种子每轮改为 **user（载正文）+ assistant（登记回执）** 两条形状（照 `scripts/recall-eval.mjs:463-472` 的 `seedStore`），引擎按 user 载体算折叠范围即正常。
见 `scripts/recall-semantic-eval.mjs` 的 `seedAndFold()`（约 L245 的种子循环）。
