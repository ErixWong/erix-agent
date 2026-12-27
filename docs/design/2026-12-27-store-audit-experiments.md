# Store v2 三个替代方案实验 + 前两轮 ⟲ 结论复核（第四次派单）

> 2026-12-27 落库。原文件为 `/tmp/store-audit-261227/gap-audit-experiments.md`；实验脚本原在 `/tmp/store-audit-261227/exp4/`（未入库）。

## 取证边界

**基线**：`/home/eric/projects/erix-llm-kit` @ `daf135a6`（`package.json:3` = 0.40.0），`/home/eric/projects/erix-station` @ `e7047031`，开工时两仓 `git status --porcelain` 均为空；Node v22.23.2。

**本轮打开成功**：
- `/tmp/store-audit-261227/gap-audit.md`、`prior-run-findings.md`、`prior-run-findings-2.md`
- `/home/eric/.copilot/session-state/609b036b-f1b8-4915-8400-372d1ab3848e/files/`（上轮标 `BLOCKED`，本轮可读）：10 个 `exp-*.mjs`、`intent-run.log`、`partof.jsonl`

本轮无 `BLOCKED` 项。两个仓库只读，实验脚本全部在 `/tmp/store-audit-261227/exp4/`；另读了同目录的 `design-v2-and-gaps.md`。

**实际打开过的仓库文件**（多数只看相关区段或检索命中段）：
- kit：`src/loop/{orchestrator,resume-manager}.js`；`src/store/{append-user-turn,cancel-user-turn,message-rows,memory}.js`；`bin/{cli,repl}.js`；`docs/host-consumer-contract_cn.md`；`test/store/cancel-user-turn.test.js`。实验脚本另导入了 `test/helpers/{fake-provider,run-direct}.js`；节中列出的测试文件是跑过、没有逐个通读。
- station：`portal/src/transcript-store.js`、`deploy/migrations/0016-transcript-append-seq.sql`、`runner/lib/transcript-seed.js`、`runner/worker.js`。

## 方案 C 实验

**结论：有条件可行。** 「先结清、再物化」的顺序在 `(round, seq)` 读序下成立；但 `gap-audit.md` 写的那版少了 4 个条件，照它直接做会丢撤回、重复提问。

### 做法与判据

内存 ESM loader 只改加载到内存的源码（`exp4/loader.mjs`，每个补丁断言锚点唯一），仓库未动：
- **C**：在 `appendResumeTailMessages()`（`orchestrator.js:5870`）之后，先 `answerPendingTailToolUses`，再把待办写成 `kind:"message"` 行 `(rounds+1, seq)` 并带 `ext_id`。空账本时在 `restoreResume` 里先播种 round 0（不补会在 `resume-manager.js:672` 抛 `无可恢复记录`）。
- **现状**：真 `appendUserTurn`（`round = max`、无 `seq`，`append-user-turn.js:369-373`）。
- **A写侧**：只把预写改成 `max+1`。**A全量**：再加推导「最后一个有 assistant 的轮 + 1」（`design-v2-and-gaps.md:89` 的原定义，改的是 `resume-manager.js:821`）。
- **C误配**：C，但引擎读账本时不剔除 `load()` 里的待办投影行。
- 崩溃现场由真引擎跑出（一轮两个调用 a/b，在已落盘 0/1/2 条结果处克隆账本）。

判据：引擎首个请求、`load()`、`(round,seq)` 读序三者分别过 `validateMessages`；问答顺序（追问排在崩溃轮结果之后、回答之前）；提问恰一次；`(round,seq)` 无碰撞。
两种读序分开报：**load** = 今天内置 store 的数组序 + 载体折叠；**v2** = 按 `round` 稳定排序、同轮 `tool_result` 归并（`messages(round,seq)` 的代理，不是真表）。

### 命令

```
node --import /tmp/store-audit-261227/exp4/hook.mjs /tmp/store-audit-261227/exp4/exp-c.mjs        # 矩阵；加参数 C / 现状 看逐场景明细
node /tmp/store-audit-261227/exp4/exp-c-control.mjs                                                # 无新输入对照
node --import /tmp/store-audit-261227/exp4/hook.mjs /tmp/store-audit-261227/exp4/exp-c-idem.mjs   # 幂等/二次崩溃/撤回/竞态
node --import /tmp/store-audit-261227/exp4/hook.mjs /tmp/store-audit-261227/exp4/exp-c-fresh.mjs  # 全新启动
node --import /tmp/store-audit-261227/exp4/hook.mjs /tmp/store-audit-261227/exp4/exp-1192.mjs     # 作废轮
```

### 原样输出：可见消息序列对照（落了 1/2 条结果，`replay:"safe"`）

```
--- 现状 / crash1 / replay=safe ok
  resume前load(): U[go] A[use:a,use:b] U[res:a] U[NEW ask] => ✗ Invalid message at index 2: tool_result ids do not match assistant tool_use ids
  首个请求      : U[go] A[use:a,use:b] U[res:a,res:b] U[告示] U[NEW ask]
  之后load()    : U[go] U[NEW ask] A[use:a,use:b] U[res:a,res:b] U[告示] A[done]
  之后v2序      : U[go] A[use:a,use:b] U[res:a,res:b] U[NEW ask] U[告示] A[done]
--- A写侧 / crash1 / replay=safe ok
  之后load()    : U[go] A[use:a,use:b] U[res:a] U[NEW ask] U[res:b] U[告示] A[done]
  之后v2序      : U[go] A[use:a,use:b] U[res:a] U[NEW ask] U[res:b] U[告示] A[done]
--- A全量 / crash1 / replay=safe ok
  之后load()    : U[go] U[NEW ask] A[use:a,use:b] U[res:a,res:b] U[告示] A[done]
  之后v2序      : U[go] A[use:a,use:b] U[res:a,res:b] U[告示] U[NEW ask] A[done]
--- C / crash1 / replay=safe ok
  resume前load(): U[go] A[use:a,use:b] U[res:a] U[NEW ask] => ✗ Invalid message at index 2: tool_result ids do not match assistant tool_use ids
  首个请求      : U[go] A[use:a,use:b] U[res:a,res:b] U[告示] U[NEW ask]
  之后load()    : U[go] A[use:a,use:b] U[res:a,res:b] U[告示] U[NEW ask] A[done]
  之后v2序      : U[go] A[use:a,use:b] U[res:a,res:b] U[告示] U[NEW ask] A[done]
  账本行        : engine:round:0:seed@r0  msg:1:0@r1  msg:1:1@r1  msg:1:2@r1  engine:round:1:resume@r1  engine:round:1:control:resume-notice@r1  msg:2:0@r2  msg:2:1@r2  engine:round:2@r2
```

### 原样输出：矩阵

`提问轮=回答轮` 只是描述量（种子轮按惯例 0 问 1 答），不计成败；下面结论不用它。

```
现状   crash0 unsafe  exec=0 问@r1(无seq) 答@r2/s0 结果行轮={1} | FAIL: 提问轮=回答轮
现状   crash1 unsafe  exec=0 问@r1(无seq) 答@r2/s0 结果行轮={1} | FAIL: load问答序,提问轮=回答轮
现状   crash2 unsafe  exec=0 问@r1(无seq) 答@r2/s0 结果行轮={1} | FAIL: load合法,提问轮=回答轮
现状   empty  unsafe  exec=0 问@r0(无seq) 答@r1/s0 结果行轮={} | FAIL: 提问轮=回答轮
现状   normal unsafe  exec=0 问@r2(无seq) 答@r3/s0 结果行轮={1} | FAIL: 提问轮=回答轮
现状   crash0 safe    exec=0 问@r1(无seq) 答@r2/s0 结果行轮={1} | FAIL: 提问轮=回答轮
现状   crash1 safe    exec=1 问@r1(无seq) 答@r2/s0 结果行轮={1} | FAIL: load问答序,提问轮=回答轮
现状   crash2 safe    exec=0 问@r1(无seq) 答@r2/s0 结果行轮={1} | FAIL: load合法,提问轮=回答轮
现状   empty  safe    exec=0 问@r0(无seq) 答@r1/s0 结果行轮={} | FAIL: 提问轮=回答轮
现状   normal safe    exec=0 问@r2(无seq) 答@r3/s0 结果行轮={1} | FAIL: 提问轮=回答轮
A写侧  crash0 unsafe  exec=0 问@r2(无seq) 答@r3/s0 结果行轮={1} | FAIL: 提问轮=回答轮
A写侧  crash1 unsafe  exec=0 问@r2(无seq) 答@r3/s0 结果行轮={1,2} | FAIL: load合法,v2序合法,load问答序,v2问答序,提问轮=回答轮
A写侧  crash2 unsafe  exec=0 问@r2(无seq) 答@r3/s0 结果行轮={1} | FAIL: load合法,提问轮=回答轮
A写侧  empty  unsafe  exec=0 问@r0(无seq) 答@r1/s0 结果行轮={} | FAIL: 提问轮=回答轮
A写侧  normal unsafe  exec=0 问@r3(无seq) 答@r4/s0 结果行轮={1} | FAIL: 提问轮=回答轮
A写侧  crash0 safe    exec=0 问@r2(无seq) 答@r3/s0 结果行轮={1} | FAIL: 提问轮=回答轮
A写侧  crash1 safe    exec=1 问@r2(无seq) 答@r3/s0 结果行轮={1,2} | FAIL: load合法,v2序合法,load问答序,v2问答序,提问轮=回答轮
A写侧  crash2 safe    exec=0 问@r2(无seq) 答@r3/s0 结果行轮={1} | FAIL: load合法,提问轮=回答轮
A写侧  empty  safe    exec=0 问@r0(无seq) 答@r1/s0 结果行轮={} | FAIL: 提问轮=回答轮
A写侧  normal safe    exec=0 问@r3(无seq) 答@r4/s0 结果行轮={1} | FAIL: 提问轮=回答轮
A全量  crash0 unsafe  exec=0 问@r2(无seq) 答@r2/s0 结果行轮={1} | PASS(8/8)
A全量  crash1 unsafe  exec=0 问@r2(无seq) 答@r2/s1 结果行轮={1} | FAIL: load问答序
A全量  crash2 unsafe  exec=0 问@r2(无seq) 答@r2/s0 结果行轮={1} | FAIL: load合法
A全量  empty  unsafe  exec=0 问@r0(无seq) 答@r1/s0 结果行轮={} | FAIL: 提问轮=回答轮
A全量  normal unsafe  exec=0 问@r3(无seq) 答@r3/s0 结果行轮={1} | PASS(8/8)
A全量  crash0 safe    exec=0 问@r2(无seq) 答@r2/s0 结果行轮={1} | PASS(8/8)
A全量  crash1 safe    exec=1 问@r2(无seq) 答@r2/s1 结果行轮={1} | FAIL: load问答序
A全量  crash2 safe    exec=0 问@r2(无seq) 答@r2/s0 结果行轮={1} | FAIL: load合法
A全量  empty  safe    exec=0 问@r0(无seq) 答@r1/s0 结果行轮={} | FAIL: 提问轮=回答轮
A全量  normal safe    exec=0 问@r3(无seq) 答@r3/s0 结果行轮={1} | PASS(8/8)
C    crash0 unsafe  exec=0 问@r2/s0 答@r2/s1 结果行轮={1} | PASS(8/8)
C    crash1 unsafe  exec=0 问@r2/s0 答@r2/s1 结果行轮={1} | PASS(8/8)
C    crash2 unsafe  exec=0 问@r2/s0 答@r2/s1 结果行轮={1} | FAIL: load合法
C    empty  unsafe  exec=0 问@r0/s0 答@r1/s0 结果行轮={} | FAIL: 提问轮=回答轮
C    normal unsafe  exec=0 问@r3/s0 答@r3/s1 结果行轮={1} | PASS(8/8)
C    crash0 safe    exec=2 问@r2/s0 答@r2/s1 结果行轮={1} | PASS(8/8)
C    crash1 safe    exec=1 问@r2/s0 答@r2/s1 结果行轮={1} | PASS(8/8)
C    crash2 safe    exec=0 问@r2/s0 答@r2/s1 结果行轮={1} | FAIL: load合法
C    empty  safe    exec=0 问@r0/s0 答@r1/s0 结果行轮={} | FAIL: 提问轮=回答轮
C    normal safe    exec=0 问@r3/s0 答@r3/s1 结果行轮={1} | PASS(8/8)
C误配  crash0 unsafe  exec=0 问@r3/s0 答@r3/s1 结果行轮={2} | FAIL: 提问恰一次
C误配  crash1 unsafe  exec=0 问@r3/s0 答@r3/s1 结果行轮={1,2} | FAIL: load合法,v2序合法,提问恰一次
C误配  crash2 unsafe  exec=0 问@r3/s0 答@r3/s1 结果行轮={1} | FAIL: load合法,提问恰一次
C误配  empty  unsafe  exec=0 问@r0/s0 答@r1/s0 结果行轮={} | FAIL: 提问轮=回答轮
C误配  normal unsafe  exec=0 问@r4/s0 答@r4/s1 结果行轮={1} | FAIL: 提问恰一次
C误配  crash0 safe    exec=0 问@r3/s0 答@r3/s1 结果行轮={2} | FAIL: 提问恰一次
C误配  crash1 safe    exec=1 问@r3/s0 答@r3/s1 结果行轮={1,2} | FAIL: load合法,v2序合法,提问恰一次
C误配  crash2 safe    exec=0 问@r3/s0 答@r3/s1 结果行轮={1} | FAIL: load合法,提问恰一次
C误配  empty  safe    exec=0 问@r0/s0 答@r1/s0 结果行轮={} | FAIL: 提问轮=回答轮
C误配  normal safe    exec=0 问@r4/s0 答@r4/s1 结果行轮={1} | FAIL: 提问恰一次
```

读法：
- **C 在 v2 读序下 10/10 合法、顺序对、恰一次、无碰撞**。`load合法` 只挂 crash2。现状行没有 `seq`，它的「无碰撞」是空判定。
- **crash2 的 `load()` 不合法与方案无关，是现状缺陷（本轮新发现）**。无任何新输入的对照同样挂：

```
对照 crash1 safe: :resume 载体=true | 续跑1次 load 合法 | 续跑2次 load 合法 :: U[go] A[use:a,use:b] U[res:a,res:b] U[告示] A[done] U[告示] A[done]
对照 crash2 unsafe: :resume 载体=false | 续跑1次 load 不合法 | 续跑2次 load 不合法 :: U[go] A[use:a,use:b] U[res:a] U[res:b] U[告示] A[done] U[告示] A[done]
```
  原因：结果全落盘、轮记录没写时，续跑没有桩要补 ⇒ 不写 `:resume` 载体 ⇒ `foldMessageRows` 对无载体的轮原样留分片（`message-rows.js:405`），`load()` **永久**是两条相邻 `tool_result` 消息。v2 投影定义成「按 `(round,seq)` + 归并、不依赖载体」即可消除。
- **现状在 v2 读序下也全部合法**，靠的是「同轮**不相邻**的 `tool_result` 也归并」这条投影规则（crash1 账本里输入行夹在 `msg:1:1` 与 `msg:1:2` 之间）。
- **C 改了一个行为**：crash0 + `replay:"safe"` 下 C 重放 2 次，现状 0 次。现状是宿主结清时先塞了桩（`settle:1:a+b`），引擎就不重放了。C 拿到真结果，但副作用会再发生一次，只受 `replay` 声明约束。
- **C 有一处比现状退步**：续跑前没人结清，`load()` 在 crash0 就不合法（现状 crash0 是合法的）。run 迟迟起不来时，展示面会看到悬空的 `tool_use`。
- C 里告示排在追问**之前**（现状在之后），模型最后看到的是用户问题。

### 原样输出：幂等、二次崩溃、撤回、竞态、全新启动

```
T1[推导=现状max轮] 二次续跑请求: U[go] A[use:a,use:b] U[res:a,res:b] U[告示] U[NEW ask] U[告示] => ok
  v2序: U[go] A[use:a,use:b] U[res:a,res:b] U[告示] U[NEW ask] U[告示] A[done] => ok | 账本内提问次数=1 | 待办=0 | PK=1/0 1/1 1/2 2/0 3/0 唯一=true
T2[推导=现状max轮] 二次续跑请求: U[go] A[use:a,use:b] U[res:a,res:b] U[告示] U[Q-one] U[告示] U[Q-two] => ok
  v2序: U[go] A[use:a,use:b] U[res:a,res:b] U[告示] U[Q-one] U[告示] U[Q-two] A[done] | Q-one=1 Q-two=1 | PK=1/0 1/1 1/2 2/0 3/0 3/1 唯一=true
T3 物化前撤回: {"status":"cancelled"} | load()含它: 0
  续跑后 账本含被撤回项: 0 | 物化后撤回 keep: {"status":"refused","reason":"turn_already_consumed"}
T4 重复投递后 keep 出现次数: 1
T5 撤回返回: {"status":"cancelled"} | 账本仍含 RACE: 1
T6 全新启动后 load(): U[fresh] A[done] U[PENDING] | 仍待办: 1
账本空时 load() 行数: 0                                     # 以下 exp-c-fresh：station 式首轮
首轮后: U[TASK] A[done] | 仍待办: 1
续跑后: U[TASK] A[done] U[告示] U[TASK] U[NEXT] A[done]
```

### 原样输出：作废轮（#1192）× 推导改动

`gap-audit.md` 1-3 第 2 点当时标「推断」，本轮**实证**：

```
--- 现状 / 续跑带追问 => ok
--- A全量 / 续跑无追问 => threw persistence_failed ... | cause: transcript appendRound dedup conflict (runId=d1192-A全量-false, key=d1192-A全量-false:engine:round:2): a record with this key is already persisted but its payload d
--- A全量 / 续跑带追问 => threw persistence_failed ... (同上，key=…:engine:round:2)
--- C / 续跑带追问 => ok
  之后 v2 序: U[go] A[use:a] U[res:a] U[[ROUND ] U[告示] U[NEW ask] A[done] => ok
```
（崩溃账本：`… engine:round:1  engine:round:2  engine:round:2:control:judge-nudge`，第 2 轮作废，无 assistant 行。）**不带追问也挂**：问题在推导本身，不在预写。

### C 要落地必须补的条件

| # | 条件 | 证据 |
|---|---|---|
| C1 | 「取待办 + 写消息」必须是一个原子口（单事务认领即写入）。分两步会「撤回成功但消息照样被消费」；先认领后写又会在崩溃时丢输入 | T5 |
| C2 | 全新启动路径也要消费待办（或首轮种子取自待办）。station 账本空时走 `resume:false` + `task` 种子（`runner/lib/transcript-seed.js:17-22,39-43`、`runner/worker.js:1415,1517,1687`），同一句话会问两遍 | T6、exp-c-fresh |
| C3 | 引擎读账本的口不能混入待办投影（另开读口，或打标并强制过滤 + 能力协商） | C误配 10 行里 8 行「提问恰一次」失败 |
| C4 | 空账本续跑要在引擎里处理 | `resume-manager.js:672` 会抛 |

另：**不要**顺手改轮号推导。C 沿用 `max(round)` 就对；代价只是二次崩溃时回答落到提问的下一轮（T1），序列仍合法。运行中插话（host steer）谁来物化，本轮没有实验。

## epoch 实验

**结论：`events` 表这一层可行**（三条判据全过）；**作为「同 key 全新启动」的完整方案只能算有条件可行**——只给 `events` 加 `epoch` 不够。

### 做法

`exp4/exp-epoch.mjs`：真引擎 + 内存账本，外包一层「v2 `events` 表」模型。每个进程一个 store 实例、一个 `run` id；`clearRecoveryRows`（引擎只在 `resume !== true` 时调，`orchestrator.js:2536-2537`）在模型里 = 追加一条开代事件，不删任何行。
- `tool-executed` / `tool-result-unledgered` 走真实恢复行口。
- 配额 / 白板 / `todo` 是**模型**：快照里这三项被剥掉，只从事件恢复；事件在 `saveRunState` 里事实发生变化时追加。键按 `design-v2-and-gaps.md` 1-4：`quota:guard-extend:<round>`、`board:<seq>`。v2 的真写点还不存在，写失败、写序问题本实验不覆盖。
- 四种读策略：只认当前 run（设计原文）、认最新 run、epoch（主键含 epoch）、epoch（主键不含 epoch）。

### 命令

```
node /tmp/store-audit-261227/exp4/exp-epoch.mjs
```

### 原样输出

```
=== Q 链：P1 全新 → P2 续跑 → P3 续跑（同一账本、同一 events 表）；随后 F1 全新同 key → F2 续跑 ===

[只认当前run] 补跑次数 P1/P2/P3 = 1/1/1（应为 1/0/0） | P2 白板=丢 todo=丢 | P3 白板=丢 todo=丢
  F1 全新启动补跑=1（应为 1） | F1 实际落账事件: 无
  F1+F2 被当幂等吞掉: q:engine:round:1:recovery:tool-executed:c1(旧代 e1，本代 e2) , quota:guard-extend:1(旧代 e1，本代 e2) , quota:guard-extend:4(旧代 e1，本代 e2)
  F2 续跑补跑=1（应为 0） | 旧代白板泄漏=否 旧代todo泄漏=否

[认最新run] 补跑次数 P1/P2/P3 = 1/0/1（应为 1/0/0） | P2 白板=在 todo=在 | P3 白板=丢 todo=在
  F1 全新启动补跑=1（应为 1） | F1 实际落账事件: 无
  F1+F2 被当幂等吞掉: q:engine:round:1:recovery:tool-executed:c1(旧代 e1，本代 e2) , quota:guard-extend:1(旧代 e1，本代 e2)
  F2 续跑补跑=0（应为 0） | 旧代白板泄漏=否 旧代todo泄漏=否

[epoch·PK含epoch] 补跑次数 P1/P2/P3 = 1/0/0（应为 1/0/0） | P2 白板=在 todo=在 | P3 白板=在 todo=在
  F1 全新启动补跑=1（应为 1） | F1 实际落账事件: round:1:recovery:tool-executed:c1 , quota:guard-extend:1
  F1+F2 被当幂等吞掉: 无
  F2 续跑补跑=0（应为 0） | 旧代白板泄漏=否 旧代todo泄漏=否

[epoch·PK不含] 补跑次数 P1/P2/P3 = 1/0/0（应为 1/0/0） | P2 白板=在 todo=在 | P3 白板=在 todo=在
  F1 全新启动补跑=1（应为 1） | F1 实际落账事件: 无
  F1+F2 被当幂等吞掉: q:engine:round:1:recovery:tool-executed:c1(旧代 e1，本代 e2) , quota:guard-extend:1(旧代 e1，本代 e2)
  F2 续跑补跑=1（应为 0） | 旧代白板泄漏=否 旧代todo泄漏=否

=== G：新代启动后一条事件都没写就崩 → 续跑读到谁 ===
[只认当前run] 续跑读到旧代恢复行 0 条（应为 0）
[认最新run] 续跑读到旧代恢复行 1 条（应为 0）
[epoch·PK含epoch] 续跑读到旧代恢复行 0 条（应为 0）
[epoch·PK不含] 续跑读到旧代恢复行 0 条（应为 0）

=== T 链：结果行写失败只剩 tool-result-unledgered 恢复行 → 另一进程续跑 ===
[只认当前run] 崩溃时恢复行=tool-result-unledgered+tool-executed | 两进程执行总次数=2（应为 1） | 续跑后账本结果=SIDE-EFFECT-2
[认最新run] 崩溃时恢复行=tool-result-unledgered+tool-executed | 两进程执行总次数=1（应为 1） | 续跑后账本结果=SIDE-EFFECT-1
[epoch·PK含epoch] 崩溃时恢复行=tool-result-unledgered+tool-executed | 两进程执行总次数=1（应为 1） | 续跑后账本结果=SIDE-EFFECT-1

=== 对照：今天的内置 store，同一账本键第二次 fresh start ===
第二次 threw persistence_failed: transcript appendRound dedup conflict (runId=same, key=same:msg:1:0): a record with this key is already persisted but its payload differs (e
输入输出都相同: 第二次 ok，账本行数 3 → 3（整代被当幂等吞掉）
```

### 逐条判据

| 判据 | 结果 |
|---|---|
| 「只认当前 run = 零证据」反例 | **复现**。T 链：副作用工具执行 2 次；Q 链：一次性配额每个进程重发一次，白板 / `todo` 丢失 |
| epoch 能救回跨进程事实 | **成立**。`tool-result-unledgered`、配额、白板、`todo` 经三个进程都在 |
| 全新启动看不到旧代 | **成立**（两种 epoch 变体）。「认最新 run」不成立：G 场景读到旧代行。它 Q 链里 F2 的「0」不是对的，而是因为 F1 没写进任何事件、读到了旧代 |
| 同 key 重开、旧键不撞 | **主键含 `epoch` 才成立**。不含时新代的 `quota:guard-extend:1`、`tool-executed` 被静默吞掉，下一次续跑重发配额 |

`gap-audit.md` 1-6 的三条反对理由和替代方案**全部得到实测支持**。

### 实验暴露的缺口

1. **只改 `events` 主键不够**。1-6 节末尾那句「`rounds (key, round)` 撞轮号是今天就有的行为……推断，未跑」现在跑了：第二次全新启动，输出不同 ⇒ `persistence_failed`（`same:msg:1:0`）；输出相同 ⇒ **整代静默消失**。v2 的 `messages (key, round, seq)`、`rounds (key, round)` 照旧会撞。要支持同 key 重开，四张表主键都得带 `epoch`；`folds` 也得按代过滤（续跑时 `loadFolds(runId)` 取整 key，`orchestrator.js:2573-2575`，不过滤就会拿旧代折叠盖新代；**推断**，未跑）。
2. **这个场景在仓内两个宿主里走不到**。CLI：账本非空且指定会话 ⇒ `resume=true`（`bin/cli.js:1194`）；station：只有账本空才 `resume:false`（`runner/lib/transcript-seed.js:17-22`）。契约把 `runId` 定义为一条持久化 lineage（`docs/host-consumer-contract_cn.md:6323`）。所以还有一个更小的选项（**设计建议，未实验**）：**非空账本拒绝全新启动**（fail-closed，新一代 = 新 key），`events` 直接读整个 key，四张表都不用 `epoch`。代价是收紧现有契约里「复用 `runId` 新起会清恢复行」这一条（同处 `:6323-6326`）。
3. **开代方法必须是强制能力**。今天 `clearRecoveryRows` 缺席只降级告警（`orchestrator.js:2510`）；换成 epoch 后缺席 = 永远停在旧代。
4. **未测**：两个进程同时全新启动会算出同一个新 `epoch`（开代事件同键同内容 ⇒ 幂等返回）。需要开代口返回「是否由我开出」，或在库里用序列分配。

## 全局追加序实验

### 判据与做法

题面三条：(1) `turn_already_consumed`（`src/store/cancel-user-turn.js:110-115`，判定函数 `:46-51`）拆表后是否成立；(2) `countResumeAnchor`（`src/loop/resume-manager.js:249-256`）与补水切分（`:517-526`）是否成立；(3) 两方案各跑一遍。

做法（`exp4/exp-order.mjs`）：物理账本仍是内置内存 store（数组序 = 追加序），各变体只改**读回来的行序**和判定依据；引擎、`appendUserTurn`、`cancelUserTurn` 是仓库原代码。"messages 表" = 带正文的行，"rounds 表" = `messages: []` 的轮信封行，"events 表" = `cancel` 行。

| 变体 | 读回顺序 / 判据 |
|---|---|
| 今天 | 原追加序 |
| V0a / V0b | 无全局序：按 `round` 归并，同轮内固定 messages→rounds→events（a）或 rounds→messages→events（b） |
| V1 | `(round, append_seq)`（station 现行读法，`portal/src/transcript-store.js:103`） |
| V2 | 叠在最差的 V0a 上：未消费的输入行一律排最后；撤回只看「已消费」事实，不看位置 |

建模限制：V2 的「已消费」事实由实验在 provider 请求发出前记进内存集合，**引擎里没有这个写点**；拆表是读序模拟，没有建真表、没有并发。

判例：`crash0/1/2` = 两个工具的轮崩溃时已落 0/1/2 条结果；「两轮崩」= 第 2 轮工具执行中崩；「正常续跑」= 跑完后追问。

### 命令与原样输出

`node /tmp/store-audit-261227/exp4/exp-order.mjs`

```
=== A. countResumeAnchor（预写 NEW 之后，期望 = 去掉宿主写的 :input:/:settle: 行后的逻辑消息数） ===
今天                     crash0=2/2  crash1=3/3  crash2=3/3  两轮崩=4/4  正常续跑=4/4
V0a 无全局序(轮信封在后)        crash0=2/2  crash1=3/3  crash2=3/3  两轮崩=4/4  正常续跑=5/4 ✗
V0b 无全局序(轮信封在前)        crash0=2/2  crash1=3/3  crash2=3/3  两轮崩=4/4  正常续跑=4/4
V1 (round,append_seq)  crash0=2/2  crash1=3/3  crash2=3/3  两轮崩=4/4  正常续跑=4/4
V2 显式已消费(叠在V0a)        crash0=2/2  crash1=3/3  crash2=3/3  两轮崩=4/4  正常续跑=4/4

=== B. 真续跑（预写 → resume）；C. 二次崩溃（第一次续跑在发请求时被杀 → 再追问 → 再续跑） ===
今天                     crash0 续跑: ok | 二次崩溃: ok
今天                     crash1 续跑: ok | 二次崩溃: ok
今天                     crash2 续跑: ✗ 续跑后load不合法 | 二次崩溃: ✗ 续跑后load不合法
今天                     两轮崩    续跑: ok | 二次崩溃: ok
今天                     正常续跑   续跑: ok | 二次崩溃: ok
V0a 无全局序(轮信封在后)        crash0 续跑: ok | 二次崩溃: ok
V0a 无全局序(轮信封在后)        crash1 续跑: ok | 二次崩溃: ✗ 请求里追问排在结果前
V0a 无全局序(轮信封在后)        crash2 续跑: ✗ 续跑后load不合法 | 二次崩溃: ✗ 续跑后load不合法
V0a 无全局序(轮信封在后)        两轮崩    续跑: ok | 二次崩溃: ok
V0a 无全局序(轮信封在后)        正常续跑   续跑: ok | 二次崩溃: ok
V0b 无全局序(轮信封在前)        crash0 续跑: ok | 二次崩溃: ok
V0b 无全局序(轮信封在前)        crash1 续跑: ok | 二次崩溃: ok
V0b 无全局序(轮信封在前)        crash2 续跑: ✗ 续跑后load不合法 | 二次崩溃: ✗ 续跑后load不合法
V0b 无全局序(轮信封在前)        两轮崩    续跑: ok | 二次崩溃: ok
V0b 无全局序(轮信封在前)        正常续跑   续跑: ok | 二次崩溃: ok
V1 (round,append_seq)  crash0 续跑: ok | 二次崩溃: ok | 与今天逐条一致: true
V1 (round,append_seq)  crash1 续跑: ok | 二次崩溃: ok | 与今天逐条一致: true
V1 (round,append_seq)  crash2 续跑: ✗ 续跑后load不合法 | 二次崩溃: ✗ 续跑后load不合法 | 与今天逐条一致: true
V1 (round,append_seq)  两轮崩    续跑: ok | 二次崩溃: ok | 与今天逐条一致: true
V1 (round,append_seq)  正常续跑   续跑: ok | 二次崩溃: ok | 与今天逐条一致: true
V2 显式已消费(叠在V0a)        crash0 续跑: ok | 二次崩溃: ok
V2 显式已消费(叠在V0a)        crash1 续跑: ok | 二次崩溃: ok
V2 显式已消费(叠在V0a)        crash2 续跑: ✗ 续跑后load不合法 | 二次崩溃: ✗ 续跑后load不合法
V2 显式已消费(叠在V0a)        两轮崩    续跑: ok | 二次崩溃: ok
V2 显式已消费(叠在V0a)        正常续跑   续跑: ok | 二次崩溃: ok

=== D. 撤回（期望 t1=cancelled 起跑前；t2=refused 请求在途；t3=refused 跑完后） ===
今天                     正常续跑   t1=cancelled  t2=refused  t3=refused
今天                     crash1 t1=cancelled  t2=refused  t3=refused
V0a 无全局序(轮信封在后)        正常续跑   t1=refused ✗  t2=refused  t3=refused
V0a 无全局序(轮信封在后)        crash1 t1=cancelled  t2=refused  t3=refused
V0b 无全局序(轮信封在前)        正常续跑   t1=cancelled  t2=refused  t3=refused
V0b 无全局序(轮信封在前)        crash1 t1=cancelled  t2=refused  t3=refused
V1 (round,append_seq)  正常续跑   t1=cancelled  t2=refused  t3=refused
V1 (round,append_seq)  crash1 t1=cancelled  t2=refused  t3=refused
V2 显式已消费(叠在V0a)        正常续跑   t1=cancelled  t2=refused  t3=refused
V2 显式已消费(叠在V0a)        crash1 t1=cancelled  t2=refused  t3=refused

=== F. 第一次续跑在发请求时被杀：撤回 m2；再追问 m3 → 第二次续跑请求在途时撤回 m3（都应 refused） ===
今天                     正常续跑   撤 m2=refused | 二次续跑请求前新写 1 行, 撤 m3=refused
今天                     crash1 撤 m2=refused | 二次续跑请求前新写 0 行, 撤 m3=cancelled ✗
V0a 无全局序(轮信封在后)        正常续跑   撤 m2=refused | 二次续跑请求前新写 1 行, 撤 m3=refused
V0a 无全局序(轮信封在后)        crash1 撤 m2=refused | 二次续跑请求前新写 0 行, 撤 m3=refused
V0b 无全局序(轮信封在前)        正常续跑   撤 m2=refused | 二次续跑请求前新写 1 行, 撤 m3=refused
V0b 无全局序(轮信封在前)        crash1 撤 m2=refused | 二次续跑请求前新写 0 行, 撤 m3=cancelled ✗
V1 (round,append_seq)  正常续跑   撤 m2=refused | 二次续跑请求前新写 1 行, 撤 m3=refused
V1 (round,append_seq)  crash1 撤 m2=refused | 二次续跑请求前新写 0 行, 撤 m3=cancelled ✗
V2 显式已消费(叠在V0a)        正常续跑   撤 m2=refused | 二次续跑请求前新写 1 行, 撤 m3=refused
V2 显式已消费(叠在V0a)        crash1 撤 m2=refused | 二次续跑请求前新写 0 行, 撤 m3=refused

=== E. 整轮补水分支（宿主 load() 折丢崩溃轮 = 第 2 轮的消息行） ===
今天                     ok 请求: U[go] A[use:x] U[res:x] A[use:a] U[res:a] U[告示] U[NEW]
V0a 无全局序(轮信封在后)        ✗ 请求: U[go] U[NEW] A[use:x] U[res:x] A[use:a] U[res:a] U[告示]
V0b 无全局序(轮信封在前)        ok 请求: U[go] A[use:x] U[res:x] A[use:a] U[res:a] U[告示] U[NEW]
V1 (round,append_seq)  ok 请求: U[go] A[use:x] U[res:x] A[use:a] U[res:a] U[告示] U[NEW]
V2 显式已消费(叠在V0a)        ok 请求: U[go] A[use:x] U[res:x] A[use:a] U[res:a] U[告示] U[NEW]
```

V0a 二次崩溃那一格的实际请求（`node exp-order.mjs "V0a 无全局序(轮信封在后)"`）：

```
  [二次] 请求: U[go] U[NEW] U[告示] U[NEW2] A[use:a,use:b] U[res:a,res:b]
```

新追问被埋到崩溃轮之前，请求以旧工具结果结尾。

### 读表须知

- `crash2` 在所有变体（含今天）都不合法，是 E-A 已记的现存折叠缺陷（`src/store/message-rows.js:405` 的无载体跳过），与跨表顺序无关。
- B/C 的 `ok` 只表示"请求合法、**本次**追问排在结果之后、续跑后 `load()` 合法"。它**不**检查历史里旧追问的位置：今天（V1 同）续跑后 `load()` 是 `U[go] U[NEW] A[use:a,use:b] U[res:a,res:b] U[告示] A[done]`，`NEW` 排在崩溃轮之前。这个问题全局序解决不了，要靠方案 C。

### 拆表后到底依赖什么

依赖跨表顺序的是四处，`gap-audit.md:166-171`（M2）只列了三处：

1. 撤回：`cancel-user-turn.js:110-115`。无正文的轮信封行也算引擎行；V0a 下它排到预写行之后 ⇒ **从未起跑的输入撤不掉**（D 的 t1）。这违反撤回契约的本职（`docs/host-consumer-contract_cn.md` 撤回节第 6 条：只在从未起跑时置位）。
2. 定锚：`resume-manager.js:249-256`。V0a 下锚点多数 1 条（5/4）。本实验里 B 列该格仍是 `ok`，**没有观察到它单独造成的运行时故障**。
3. 补水切分：`resume-manager.js:517-526`。V0a 下追问插到全部历史之前（E）。
4. **（M2 漏列）消息折叠**：`foldMessageRows` 把整轮正文挂在**轮载体行所在的下标**上（`message-rows.js:374-446`，载体判定 `:130-134`）。载体换表后相对预写行的位置一变，整轮正文就跟着搬家（二次崩溃那一格）。

V0b 在本实验里全部通过（除 F，与今天相同），但那只是固定的同轮排序规则恰好与这些场景的真实写序一致，**不能当作"不需要全局序"的证据**。

### 附带发现：撤回的位置判据在今天就有缺口（F）

二次续跑时账本里该补的都补过、告示行已存在，引擎在请求发出前**一行不写**，于是请求在途时撤回被放行。无任何包装的复现（`node /tmp/store-audit-261227/exp4/exp-cancel-inflight.mjs`）：

```
第一次续跑被杀时的账本键: engine:round:0:seed  msg:1:0  msg:1:1  input:m2  msg:1:2  engine:round:1:resume  engine:round:1:control:resume-notice:bd71b400cfd16c2a
第二次续跑：请求发出前、NEW2 之后新写的行数 = 0
在途请求里含 NEW2 : true | U[go] U[NEW1] A[use:a,use:b] U[res:a,res:b] U[告示] U[NEW2]
cancelUserTurn 返回 : {"status":"cancelled","written":true}
跑完后的模型视图   : U[go] U[NEW1] A[use:a,use:b] U[res:a,res:b] U[告示] A[answer-]
```

定性：**契约外调用**（契约只允许 run 从未起跑时撤回），不算违约缺陷；树内 `erix repl` 只在 run 因 abort 退出后才调（`bin/repl.js:1188-1194`）。但它说明 `turn_already_consumed` 是"引擎碰巧写过东西"的代理指标，不是消费事实。宿主不能把它当并发保护。`append_seq` 原样保留这个缺口；V2 能关掉它（F 的 V2 两行都是 `refused`）。

### 结论

| 方案 | 结论 | 坑 |
|---|---|---|
| 不补全局序 | **不可行** | 撤回假拒、锚点偏 1、补水与二次续跑错序（V0a 实测） |
| 账本级 `append_seq`（V1） | **有条件可行**，本实验场景与今天逐条一致 | 见下 |
| 显式「已消费」事实（V2） | **有条件可行**，且顺带关掉 F 缺口 | 见下 |

V1 的条件（以下是**推断，本实验未覆盖**）：

- 三张表必须取**同一个**序列。station 现有的 `append_seq` 只是 `transcript_rounds` 单表序列（`deploy/migrations/0016-transcript-append-seq.sql:28-50`），不能直接当跨表序。回填按 `created_at, id` 近似（`:33-37`），旧数据跨表回填同样只能近似。
- 幂等重放必须保留原行的序号，不能重新分配。
- Postgres `nextval` 的分配序不等于提交可见序，需要按账本串行写。
- 读侧会同时存在两个顺序（v2 主键 `(round, seq)` 与追加序），契约要说清哪个是 `load()` 的序。

V2 的条件：

- 引擎要新增写点（发请求前记"这些输入已消费"），旧引擎/旧账本没有这个事实，需要回退规则（推断）。
- 读侧要认"未消费排最后"；撤回与消费之间要原子（同 E-A 的 C1）。
- 它只替掉"消费判定"和"待办排位"，**没有**证明引擎行之间（轮信封 / 控制消息 / 消息行）可以没有序；`rounds` 表里的正文挂载点仍需规则。
- 若采纳方案 C，物化本身就是这个事实（`ext_id` 进 `messages`），宿主不再预写带位置的行，V2 几乎是白送的。

建议：`append_seq` 作为 `load()` 顺序的兜底（与今天行为一致，风险最小）；撤回判定改认显式事实（随方案 C 一起）。两者不是二选一。

## 前两轮 ⟲ 结论复核

上轮读不到脚本，这次能读能跑。`$P` = `/home/eric/.copilot/session-state/609b036b-f1b8-4915-8400-372d1ab3848e/files`，`$K` = `/home/eric/projects/erix-llm-kit`。

### 命令

```
node $P/exp-option-a.mjs ; node $P/exp-reorder.mjs ; node $P/exp-settle-merge.mjs ; node $P/exp-resume.mjs
node --import $P/exp-intent-hook.mjs $P/exp-resume.mjs
node --test $K/test/loop-resume*.test.js $K/test/loop-journal-order-838.test.js                 # 基线与 --import $P/exp-intent-hook.mjs 各一次
node --test $K/test/store/ledger-recovery-rows-769.test.js                                       # 同上两次
PARTOF_LOG=/tmp/store-audit-261227/exp4/partof-rerun.jsonl node --import $P/exp-partof-hook.mjs --test $K/test/loop-resume*.test.js $K/test/loop-message-rows-crash-matrix.test.js $K/test/store/message-journal-golden.test.js
node /tmp/store-audit-261227/exp4/exp-n6.mjs
```

### 原样输出（节选关键行）

```
# exp-reorder.mjs
== 已落盘结果 1/2
resume 首个请求:  user[text:go] assistant[use:a,use:b] user[result:a,result:b] user[text:【恢复运] user[text:NEW ]
resume 后 load(): user[text:go] user[text:NEW ] assistant[use:a,use:b] user[result:a,result:b] user[text:【恢复运] assistant[text:done]

# exp-settle-merge.mjs
settle: undefined
今天 validateMessages throws: Invalid message at index 2: tool_result ids do not match assistant tool_use ids
resume 首个请求: user[text] assistant[tool_use+tool_use] user[tool_result:a+tool_result:b] user[text] user[text]
resume 后 load(): user[text] user[text] assistant[tool_use+tool_use] user[tool_result:a+tool_result:b] user[text] assistant[text]

# exp-option-a.mjs
== 已落盘结果 1/2，预写行 round=2(max+1)
resume 后 load(): user[text:go] assistant[use:a,use:b] user[result:a] user[text:NEW ] user[result:b] user[text:【恢复运] assistant[text:done]

# exp-resume.mjs
{"case":"今天(结果落盘后才写 executed)","recoveryRowsAtCrash":[],"executionsOnResume":1,"toolResult":"replayed","is_error":false}
{"case":"执行前写 intent(沿用 executed 判据)","recoveryRowsAtCrash":[],"executionsOnResume":0, …,"is_error":true}
{"case":"D5b 超窗恢复配额，崩溃点=compacting","firstRunCompactions":1,"persistedUsedAtCrash":false,"resumeCompactions":1,"resumeProviderCalls":2,"resumeOutcome":"completed"}
{"case":"D5b 超窗恢复配额，崩溃点=retry","firstRunCompactions":1,"persistedUsedAtCrash":true,"resumeCompactions":0,"resumeProviderCalls":1,"resumeOutcome":"threw context_window_exceeded"}
{"case":"今天：同一账本键第二次 fresh start","outcome":"threw persistence_failed"}

# 同一脚本挂变体代码（第一例没有任何手工注入）
{"case":"今天(结果落盘后才写 executed)","recoveryRowsAtCrash":["tool-executed"],"executionsOnResume":0, …

# exec-intent 变体跑测试
基线: resume 13 文件 + journal-order  # tests 112 / pass 112 ；recovery-rows-769  # tests 31 / pass 31
变体: resume 13 文件 + journal-order  # pass 109 / fail 3  ；recovery-rows-769  # pass 30 / fail 1

# exp-n6.mjs（本轮重建；原脚本未保留）
对照          首跑扩轮=1  注入次数=0  崩溃时快照 used=true  续跑扩轮=0
注入快照失败  首跑扩轮=1  注入次数=1  崩溃时快照 used=false  续跑扩轮=1

# partOf 探针
上轮 partof.jsonl: 336 行, same:true 336, 含 partOf 行 46
本轮重跑         : # tests 120 / pass 120 ；255 行, same:true 255, 含 partOf 行 39
```

### 逐条判定

| 结论 | `gap-audit.md` | 判定 | 说明 |
|---|---|---|---|
| N7 `exec-intent` 重放 1→0 | `:114` | **成立** | 上轮脚本靠手工追加恢复行模拟；本轮挂变体代码本身跑也是 0 次。根因 `resume-manager.js:999-1006` |
| 变体红 3 条 / 730 基线过 | `:114,:280` | 红 3 条**成立**；"730" **无法复现** | 文件集没记录；我跑的 15 个文件共 143 例 |
| 第一轮 "291 过 / 4 红" | `:114,:280` | 4 红**成立**；"291 过" **不成立** | `intent-run.log` 末尾是 291 总 / 287 过 / 4 红。原话（`prior-run-findings.md:20`）是"基线 291 全过，变体 4 红" |
| N8 方案 A `msg:2:1` 落错轮 | `:67` | **部分成立** | 见下 |
| N6 扩轮配额重发 | `:106,:270` | **成立** | 根因 `orchestrator.js:5528` 起、续跑只读快照 `resume-manager.js:590` |
| L5 超窗配额窗口在"已领、折叠中" | `:108,:271` | **成立**；"未复现完 / 没有证到缺口" **已过时** | 上轮脚本本身就含两个崩溃点：折叠中有缺口，重试中没有。折叠策略是假的。根因 `orchestrator.js:5981-5991`、`resume-manager.js:594` |
| L2 resume 后错序 | `:209` | **成立** | 仅 1/2 这一格（结清路径下 0/2、2/2 正常） |
| M6 半结清报 `clean` | `:199-208` | **成立** | 补一条：上轮写"引擎请求视图是否兜得住没验" — 实跑请求是配对的（兜得住），坏的是 `load()`。根因 `append-user-turn.js:56-70` |
| L6 `partOf` 归并零差异 | `:126,:286` | **有条件成立** | 见下 |
| N11 `partOf` 指向首条结果行 | `:126` | **成立** | 读码：`orchestrator.js:6203-6216` |
| N9 A/B/C/D/E 对照 | `:286` | **无法复现** | 第二轮没留脚本；不承载任何裁决 |

**N8 的限定。** "落错轮"只对**写侧单改**成立；设计稿的方案 A 还要改轮号推导（`design-v2-and-gaps.md:89`），完整版不落错轮：

```
A写侧  crash1 safe 账本行: … msg:1:0@r1  msg:1:1@r1  input:m2@r2  msg:2:1@r2  engine:round:2:resume@r2 …
A全量  crash1 safe 账本行: … msg:1:0@r1  msg:1:1@r1  input:m2@r2  msg:1:2@r1  engine:round:1:resume@r1 …
```

另外 `exp-option-a.mjs` 用 `replay:"unsafe"`，只写桩、桩回到崩溃轮，它自己看不到 `msg:2:1`；复现靠本轮 `exp-c.mjs`（`safe`）。方案 A 仍然不该照写法落地，理由换成：crash1 下今天读序的问答仍错（E-A 矩阵）和 #1192 撞键（E-A 实证）。

**L6 的限定。**
- 文件是 336 行不是"201 条账本"；每行是一次 `foldMessageRows` 调用，没有账本标识，201 这个数无法从文件推出。
- 探针只比 `(round, role, content)`（`$P/exp-partof-loader.mjs` 的 `__flat`），不比 `row_key` / `msg_seq` 等戳。
- 两边都走**今天的**折叠函数，无载体的轮两边都原样返回（`message-rows.js:405`），所以天然"相同"。不依赖载体的 v2 投影在 crash2 会与今天不同（E-A）：那是修复，但"逐字节一致"的 golden 会红。
- 上轮说"没读到可复跑的脚本"：脚本是 `exp-partof-hook.mjs` + `exp-partof-loader.mjs`，可复跑。

### `BLOCKED` 的影响

没有一条 ⟲ 结论被整个推翻。需要改的是三处表述：N8 的适用范围（影响 1-3 的论证）、L5 的"没证到缺口"、测试数字（291/730/201）。

## 结论与残余风险

### 三个方案能落地到什么程度

| 方案 | 结论 | 已验证 | 开工前还差什么 |
|---|---|---|---|
| **C**（宿主收件、引擎定位） | **有条件可行** | v2 读序下 10 个场景全部合法、问答序对、提问恰一次、无主键碰撞；不受 #1192 影响 | C1 原子"认领即写入"；C2 全新启动路径消费待办；C3 引擎读口不得混入待办投影；C4 空账本续跑。另需定：crash0 + `safe` 下重放次数变多是否接受；续跑前 `load()` 悬空怎么展示；host steer 谁物化（未测） |
| **epoch** | `events` 层**可行**；"同 key 重开"整体**有条件可行** | 跨进程事实能读到、旧代不可见、主键含 `epoch` 时旧键不撞 | `messages` / `rounds` / `folds` 主键与过滤也要带代，**或者**改为非空账本拒绝全新启动（更小，未实验）；开代口必须是强制能力；并发全新启动的代号分配 |
| **全局追加序** | `append_seq` 与显式事实都**有条件可行**；不补**不可行** | `append_seq` 与今天逐条一致；显式事实通过全部场景并关掉在途撤回缺口 | 三表共享序列、重放保号、Postgres 按账本串行写、旧数据回填只能近似；显式事实需要新写点和旧账本回退规则 |

组合建议：**C + 共享 `append_seq`**。C 让宿主不再预写带位置的行，"输入是否已消费"自然成为事实（`ext_id` 进了 `messages` 没有）；`append_seq` 保住其余依赖行序的逻辑。C 与 `append_seq` 是分开测的，**合在一起没有跑过**。

### `gap-audit.md` 要不要改

要改，条款如下（本轮按纪律未动该文件）：

| 位置 | 改法 |
|---|---|
| 1-3 踩空点 1（`:67`） | N8 限定为"只改写侧"；完整方案 A 不落错轮，反对理由换成 crash1 问答序仍错 + #1192 撞键 |
| 1-3 踩空点 2（`:68`） | "推断，未跑" → **实测** `persistence_failed`，且**不带追问也挂**，问题在推导本身 |
| 1-3 方案 C | 去掉"没有做过实验"；补 C1–C4 和两处行为变化 |
| 1-6 | 结论保留；括号里的"推断，未跑"改为实测；补"只改 `events` 不够"和"拒绝非空账本全新启动"这个备选 |
| M2（`:166-171`）、P3 | 依赖位置的从三处改为**四处**（加 `foldMessageRows` 按载体下标挂正文）；P3 不是二选一 |
| 2-1（`:108`）、判据节（`:271`） | L5 窗口已复现，删"未复现完 / 没有证到缺口" |
| 2-2（`:114,:280`） | "291 过 / 4 红" → 287 过 / 4 红（共 291） |
| 2-3（`:126,:286`） | "201 条账本" → 336 次折叠调用；脚本可复跑；写明探针只比三个字段、依赖载体 |
| 把握程度（约 `:335`） | 三个方案已有实验；⟲ 已复核 |
| 现网缺陷清单 / P12 | **新增**：结果全落盘、轮记录未写时崩溃 ⇒ 续跑不写 `:resume` 载体 ⇒ `load()` 永久是两条相邻 `tool_result`（`message-rows.js:405`）。与 v2 无关，建议和 L2、M6 一起单独修 |

`总评` 的五条"开工前必须改"**全部保留**：第 2 条换论据，其余不变。

### 残余风险

- 全部是内存 store + 假 provider；合法性以 `validateMessages` 为代理，没有打真模型。
- v2 的表没有建。`(round,seq)` 读序、拆表读序、`events` 里的配额 / 白板 / `todo`、"已消费"事实都是实验里的**模型**。
- 方案 C 是内存 loader 补丁，不是评审过的实现。
- 没测：Postgres、并发写、station 的两份折叠实现（`runner/lib/transcript-fold.js`、`portal/src/transcript-fold.js`）和 station 端到端。
- 没跑全量测试；方案 C 和全局序变体没有对仓库测试套件做回归。
- 在途撤回缺口（全局序节 F）是契约外调用场景；如果有宿主在 run 进行中调撤回，今天就会丢掉提问、留下孤儿回答。树内是否有这样的宿主只查了 `bin/repl.js`（没有）。

GAP_EXPERIMENTS_DONE: /tmp/store-audit-261227/gap-audit-experiments.md
