# 261202 滚动读取真机验证（三阶段）

分支 `feat-261202-01-recall-hard-fixture`，HEAD `f0f76c4f`（含 `recall_ask` 滚动读取实现）。

## 环境

- 模型：`qwen3.8-flash-next`，endpoint `https://api.ai.erix.vip/v1`。
  `~/.erix/config.json` 的 `default` 槽**本来就是**这个模型名与 endpoint，**无需覆盖**（已核对）。
- `maxTokens` 一律 **8192**（reasoning 模型；provider 包装把每一次 chat——线索轮 + 每个证据轮——的 `maxTokens` 都抬到 8192）。
- `reasoning_effort` 沿用槽位里的 `low`。
- 只改 `scripts/`，未碰 `src/`。

## 结果总览

| 阶段 | 结果 | 说明 |
|---|---|---|
| **A 硬夹具** | **FAIL** | `status=insufficient` `reason=parse_failed`，线索轮就挂 |
| B 60 题回归 | **未跑** | 闸门 A 未过，按纪律停止 |
| C 归因 | **未跑** | 同上 |

---

## 阶段 A：硬夹具（PASS 判定门槛）

夹具（`scripts/recall-hard-fixture.mjs`，确定性，sha256 对齐入库清单）：
- 规模 **337,170 token / 1,519 轮 / 6,065 条消息**，单次 `recall_ask` 装不下（超 `contextWindowTokens=262144`）。
- 问题：「OWNER-7 的队列最终迁到哪个目标？」；答案字面 `TANGO1`。
- 线索：near 第 31 轮 @ token 6441、far 第 1195 轮 @ token 266034（距离 259,577）；须两条线索合起来才答得出。
- 判定门槛（写死）：`status=found` 且 `answer` 含 `TANGO1` 且至少一条 `evidenceRefs.round_no ∈ [1190,1200]` ⇒ PASS；`insufficient` 或答案不含 `TANGO1` ⇒ FAIL。

驱动：`scripts/recall-rolling-probe.mjs`（照 `recall-breaks-probe.mjs`，唯一区别 = context 多传 `recallProtocol:"rolling"`，走 `runRollingRecall`）。滚动旋钮全用**生产缺省**（clueBudget 32768 / maxClueChars 120 / windowTokens 8192 / maxEvidenceRounds 4 / maxWindowsPerRound 4 / maxEvidenceRefs 5），不针对夹具调参。对整段区间 `{fromRound:1, toRound:1519}` 发一次调用。

### 完整记录（两次调用 = 1 次初始 + 1 次重试）

| 字段 | 初始（attempt 1） | 重试（attempt 2） |
|---|---|---|
| `status` | `insufficient` | `insufficient` |
| `reason` | `parse_failed` | `parse_failed` |
| `answer` | `""` | `""` |
| `evidenceRefs` | `[]`（round_no 无） | `[]` |
| `clueCalls` / `evidenceCalls` / `recallCalls` | 1 / 0 / 1 | 1 / 0 / 1 |
| `inputTokens` / `outputTokens` | 50453 / 561 | 50453 / 821 |
| `elapsedMs`（工具报） | 13598 | 10121 |
| `answerUnbacked` / `uncertain` | true / true | true / true |

结果 JSON：
- 初始：`/tmp/recall-rolling-probe.json`
- 重试：`/tmp/recall-rolling-probe-attempt2.json`
- 汇总（入库）：`scripts/recall-rolling-verify-results-261202.json`

### 判定：FAIL

`status=insufficient` ⇒ 直接判 FAIL（未拿到答案）。远端证据自然为 0 条。

### 根因（现场写清楚）

失败发生在**线索轮**（滚动第 1 步），根本没走到证据轮（`evidenceCalls=0`）：

- 线索轮把 1,519 轮的「轮首前 120 字」拼成压缩索引（实测发出 35,337 est token / API 记 `input=50453`），system prompt 要求 **只输出严格 JSON** `{clues, likelyWindows:[整数窗号]}`。
- `qwen3.8-flash-next`（reasoning、temperature 0）**没有遵守「只输出 JSON」**：两次返回的都是**散文推理**（"The question asks about… I'll guess windows…"），在吐出 JSON 对象之前就把输出预算烧完 / 结束（out 561→821 token 全是 prose）。
- `parseClueDecision` 严格 `JSON.parse` 失败 ⇒ 返回 `null` ⇒ `runRollingRecall` 判 `reason=parse_failed`，`insufficient`。
- 另有一层设计性困难：夹具的两条线索分别落在各自轮的 **msg_seq 7 / msg_seq 5**，而线索索引只取**每轮首条消息首行**，所以压缩索引里**根本没有线索文本**——线索轮模型对「哪个窗口藏着 OWNER-7」几乎无信号可抓（attempt2 原文明确写「fragments only show the beginning of each round's first line，details 不在里面」，只能瞎猜窗号）。

### 重试说明

**重试了 1 次**（共 2 次调用）。两次输出 token 数不同（561 vs 821）说明输出**非确定**，但**两次都 `parse_failed`**，根因是模型不产结构化 JSON（结构性，非网络/瞬时），故 1 次重试即可定论，不再消耗第 2 次重试。

### 与上一轮对比

- 上一轮（`feat-261202-02`，commit `a16c691e`）证的是**旧一次性路径**在 337k 上 `context_window_exceeded`（输入侧直接爆窗）——前提「装不下」成立。
- 本轮滚动路径确实绕过了爆窗（线索轮 input 50k 远小于 262k），但**卡在了下一环**：线索轮产不出可解析的窗口选择，滚动第一步即断，从没进到能读原文、出证据的证据轮。滚动实现在 `qwen3.8-flash-next` 上**端到端没跑通**。

---

## 阶段 B（未跑）

按纪律「阶段 A 若 FAIL 立刻停下，不进阶段 B」——**未跑** `fold-e2e.mjs` 的 `realRecall` / `real` 两组，无本轮 60 题数据。

## 阶段 C（未跑）

同上，**未跑** `grepOnly` / `askOnly` 归因组。

---

## 没验证到的地方

1. **证据轮从未被执行**（`evidenceCalls=0`）：滚动「读原文 → 指针 → 逐字回验」这半条链路本轮完全没被真机触碰；本轮只证到「线索轮在 qwen3.8-flash-next 上不产结构化 JSON」。
2. **B/C 两组回归数据缺失**：本轮没有新的 `realRecall`/`real` 正确率，也无法回答「+10 是哪组挣的」——因为闸门 A 未过就停了。
3. **线索索引设计性盲区未单独隔离**：本轮 FAIL 里「模型不产 JSON」与「压缩索引无线索信号」两个因素叠加，没做消融（例如把 `maxClueChars` 调大 / 把线索挪到轮首行 / 换更强模型 / 在线索轮放宽解析为「能抠出 likelyWindows 即算数」）来区分是**解析太严**还是**线索索引本身没信号**。
4. **未验证滚动在其它模型/其它 reasoning_effort 下的行为**（本轮只用 `qwen3.8-flash-next` + `low`）。

## 建议（不改 src 前提下的下一步排查）

- 先分清是「解析太严」还是「线索轮真的没信号」：可在 `scripts/` 里直接调 `recallClueOnce` + 打印原始 `clueRoundText` 与模型原始正文，试一个 `maxClueChars` 更大、把 far 线索放进轮首行的**小夹具**，看线索轮能否产出合法 `{clues,likelyWindows}`。
