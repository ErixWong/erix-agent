// 工单 261210 复审 ①③④⑤：`scripts/fold-e2e.mjs` 里 `real` vs `realRecall` 必须是**单变量**对照。
//
// 复审判定上一版不可归因，四处都要堵死：
//   · 两组只差 `tools`（`maxTokens`/`system`/`toolContext` 一律不分组）；
//   · 有效性检查对所有组对称（消融组调用出错不许以「答错」蒙过门槛）；
//   · 消融是同上下文替换（拿 `real` 真发出去的窗口，只换历史层那一条）；
//   · S4 的 VALID 必须同时要求「真拆了轮」；裁判判两次、不一致记 UNDECIDABLE，且不再有
//     「单字符增删可算正确」这类宽恕。
// 脚本不发真实调用（真机成本另算），这里只把「不许再退回去」的写法钉住。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { createBuiltinRecallTools, createRecallAskTool } from "../src/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = readFileSync(path.join(here, "..", "scripts", "fold-e2e.mjs"), "utf8");
// 场景定义内联在脚本里（夹具是 `scripts/fold-e2e.mjs` 自己生成的 log），所以全部断言只看这一个文件。
const ALL_SCENARIOS = SCRIPT;

test("① 两组只差 tools：maxTokens/system/toolContext 一律不分组", () => {
  // 单值常量本身（261201-11 从 2048 抬到 8192：思考型模型在 103k token 窗口下 2048 会把**可见正文**
  // 挤空；抬上限是**两组同步抬**，仍是单变量，理由写在脚本头①）。
  assert.match(SCRIPT, /const\s+GEN_MAX_TOKENS\s*=\s*8192/, "输出上限必须是单值常量 8192（261201-11 从 2048 抬上来，理由写在脚本头①）");
  assert.doesNotMatch(SCRIPT, /maxTokens:\s*recall\s*\?/, "不许再有 recall ? 2048 : 1024 这种按组取值的写法");
  assert.doesNotMatch(SCRIPT, /maxTokens:\s*[^\n]*\?\s*\d+\s*:\s*\d+/, "生成上限不许在任何地方按组三元取值");
  assert.doesNotMatch(SCRIPT, /SYSTEM_RECALL/, "第二版系统提示必须已删除（提示词差异 = 第二个自变量）");
  assert.match(SCRIPT, /system:\s*SYSTEM\b/, "两组都取同一个 SYSTEM（逐字相同）");
  assert.match(SCRIPT, /toolContext:\s*\{\s*\.\.\.SHARED_TOOL_CONTEXT\s*\}/, "toolContext 两组同值");
  assert.match(SCRIPT, /recallTimeoutMs:\s*45_000/, "同值就是 recall 侧原来那个超时（只作用于工具执行）");
  assert.doesNotMatch(SCRIPT, /toolContext:\s*recall\s*\?/, "toolContext 不许按组三元");
  // 唯一真相源：每组配置都从同一个函数取，且只有 tools 分组。
  assert.match(SCRIPT, /function\s+groupRequestConfig\s*\(/, "必须有单变量配置的唯一真相源");
  assert.match(SCRIPT, /maxTokens:\s*GEN_MAX_TOKENS,/, "配置函数里的 maxTokens 取单值常量");
  assert.match(SCRIPT, /systemHashSource:\s*SYSTEM,/, "system 的指纹源就是 SYSTEM 本身（供逐项对照）");
  assert.match(SCRIPT, /const\s+RECALL_TOOL_NAMES\s*=\s*\[\s*"recall_read",\s*"recall_ask"\s*\]/,
    "recall 工具名在脚本里只写一处");
});

test("① recall 工具的名字与引擎实侧一致（模型看到的就是这两个）", () => {
  const names = [
    ...createBuiltinRecallTools({ readLedgerRows: () => [] }).definitions.map((d) => d?.name),
    ...createRecallAskTool({ readLedgerRows: () => [] }).definitions.map((d) => d?.name),
  ];
  assert.ok(names.includes("recall_read"), `引擎必须提供 recall_read，实际：${JSON.stringify(names)}`);
  assert.ok(names.includes("recall_ask"), `引擎必须提供 recall_ask，实际：${JSON.stringify(names)}`);
  const SCRIPT_NAMES = [...SCRIPT.matchAll(/"(recall_(?:read|ask))"/g)].map((m) => m[1]);
  assert.ok(new Set(SCRIPT_NAMES).size >= 1, "脚本里必须出现 recall 工具名字面量");
  for (const n of new Set(SCRIPT_NAMES)) {
    assert.ok(names.includes(n), `脚本写死的名字 "${n}" 在引擎侧不存在`);
  }
});

test("① 冻结 payload + 本地小循环：real/realRecall 第一个请求体除 tools 外 JSON 逐字相等", () => {
  // 根因：以前 realRecall 走 runToolLoop（窗口重放）⇒ 会重建消息/重算配置/翻元数据开关。
  // 现在提问阶段绕开 runToolLoop：两组都在 real 种子的冻结 body 上直接调 provider，只换 tools。
  // realRecall 不再经 runFoldRunWithRetry（那条路径会走 runToolLoop）；runFoldRun 里的 windowReplay
  // 分支已无人传入（死代码），不影响——只看 realRecall 的实际来路。
  assert.doesNotMatch(SCRIPT, /realRecall\s*=\s*await runFoldRunWithRetry/, "realRecall 不再经 runFoldRun/runToolLoop");
  assert.match(SCRIPT, /function runFrozenQuestion/, "提问走本地小循环 runFrozenQuestion");
  assert.match(SCRIPT, /realRecall = await runFrozenQuestion/, "realRecall 由 runFrozenQuestion 产生");
  assert.match(SCRIPT, /realAsk = await runFrozenQuestion/, "real 也由 runFrozenQuestion 产生（同一口径）");
  assert.match(SCRIPT, /delete bodyBase\.tools/, "从冻结 body 剔 tools 后按组重挂 ⇒ 除 tools 外同一展开");
  assert.match(SCRIPT, /exposeWindowMetadata:\s*true/, "两组 provider 同一个元数据开关（true）");
  // ★ 主断言：除 tools 外第一个请求体 JSON.stringify 逐字相等；不等 ⇒ BLOCKED（非 sha 近似）。
  assert.match(SCRIPT, /requestBodyIdenticalIgnoringTools/, "主断言字段存在");
  assert.match(SCRIPT, /JSON\.stringify\(stripToolsFromBody/, "用 JSON.stringify 直接比（非 sha 近似）");
  assert.match(SCRIPT, /!requestBodyIdenticalIgnoringTools \? "config_not_single_variable"/, "不等 ⇒ config_not_single_variable");
  assert.match(SCRIPT, /frozenMessageCount/, "打印冻结消息条数");
  assert.match(SCRIPT, /frozenHasResumeNote/, "打印含不含恢复告示（应含）");
  assert.match(SCRIPT, /get firstMainBody\(\)/, "计量层记录完整首请求 body");
  assert.match(SCRIPT, /firstMainBody:\s*mp\.firstMainBody/, "runFoldRun 把 firstMainBody 带回做冻结源");
  // 辅助核验（快照/历史层/窗口）与发散原因仍在（非唯一判据，但保留）。
  assert.match(SCRIPT, /get firstMainRequest\(\)/, "快照基准取第一次 main 请求");
  assert.match(SCRIPT, /function windowSnapshotFingerprint\(/, "快照指纹函数存在");
  assert.match(SCRIPT, /snapshotShaReal/, "记录两组快照 sha");
  assert.match(SCRIPT, /snapshotIdentical/, "比对两组快照是否同一份");
  assert.match(SCRIPT, /RESUME_NOTE_PREFIX\s*=\s*"【恢复运行】"/, "恢复告示前缀常量");
  assert.match(SCRIPT, /replay_refolded/, "本地循环又折了 ⇒ INVALID");
  assert.match(SCRIPT, /history_block_diverged/, "历史层发散 ⇒ INVALID");
  assert.match(SCRIPT, /window_diverged/, "窗口发散 ⇒ INVALID");
  assert.match(SCRIPT, /config_not_single_variable/, "除 tools 外有差异 ⇒ INVALID");
});

test("② 有效性检查对称：所有组过同一套，命中任一条整个 rep INVALID", () => {
  assert.match(SCRIPT, /function\s+groupInvalidReason\s*\(/, "必须有一个对所有组通用的判据函数");
  for (const reason of ["summarizer_failed", "no_fold_occurred", "context_window_rejected"]) {
    assert.ok((SCRIPT.match(new RegExp(reason, "g")) ?? []).length >= 2,
      `${reason} 必须在判据函数与组表两处都出现（分母对称）`);
  }
  // 每组都过（full/real/realRecall/empty/noise/handoff/handoffRecall）。
  for (const group of ["full", "real", "realRecall", "empty", "noise", "handoff", "handoffRecall"]) {
    assert.match(SCRIPT, new RegExp(`\\b${group}:\\s*groupInvalidReason|\\b${group}:\\s*empty\\s*\\?\\s*groupInvalidReason|${group}\\s*\\?\\s*groupInvalidReason`),
      `${group} 必须过 groupInvalidReason（分母对称）`);
  }
  // 消融组/两组：调用出错必须是 INVALID（不能以「空回答被判错」蒙过门槛）。原因统一为 `request_error:<code>`。
  assert.match(SCRIPT, /request_error:\$\{run\.error\.code \?\? "unknown"\}/,
    "① 调用出错 ⇒ INVALID，原因 request_error:<code>（不再只回 ablation_call_failed）");
  assert.doesNotMatch(SCRIPT, /"ablation_call_failed"/, "旧的 ablation_call_failed 作为返回原因必须已被 request_error 取代");
  // ★ 变异自检（①）：`real` 组的答对信号来自 `realAsk`，其请求异常必须进 groupInvalid（旧版根本没查 realAsk）。
  assert.match(SCRIPT, /real:\s*groupInvalidReason\(\s*realAsk/, "① realAsk 的请求异常必须进 groupInvalid.real");
  assert.match(SCRIPT, /const judgeUnlessRequestError = async \(run\) => \(run\?\.error/,
    "① 异常格不许交给裁判（judgeUnlessRequestError 跳过）");
  assert.match(SCRIPT, /\.filter\(\(j\) => j && j\.skipped !== true\)/, "① 异常格(skipped)不进裁判不一致/不可解析/undecidable 计数");
  assert.match(SCRIPT, /expect[^\n]*shared/, "重放/消融组走同一判据（只免掉「必须自己折过」那条）");
  assert.match(SCRIPT, /const\s+invalidGroups\s*=/, "命中原因要收拢成组表");
  assert.ok((SCRIPT.match(/validity\s*[:=]\s*"INVALID"/g) ?? []).length >= 2,
    "命中原因与形状不符都必须作废该 rep（赋值式与 classifyScenario4 里的对象属性式合计 >= 2）");
});

test("③ 消融是同上下文替换：拿 real 真发出去的窗口，只换历史层那一条", () => {
  assert.match(SCRIPT, /function\s+replaceHistoryBlock\s*\(/, "必须有一处「只换历史层那一条」的替换逻辑");
  assert.match(SCRIPT, /HISTORY_BLOCK_PREFIX/, "替换认的是引擎历史层的前缀（不自己写死字面量）");
  assert.match(SCRIPT, /function\s+historyBlockOfWindow\s*\(/, "必须从真发出去的窗口里取出历史层");
  assert.match(SCRIPT, /lastMainRequest/, "消融的基底是 lastMainRequest（真发出去的那次请求）");
  assert.doesNotMatch(SCRIPT, /messages:\s*\[\s*userText\(summary\s*\+\s*"\n\n问题："/,
    "不许再另起「摘要+问题」的短请求（那省掉了折叠窗口的尾部）");
  assert.match(SCRIPT, /noiseOfLength\(Buffer\.byteLength\(/, "噪声必须是同字节长替换");
  assert.match(SCRIPT, /summaryBytes/, "必须落账摘要字节数（可审计）");
  // 消融与两组同 maxTokens：不允许消融自己写数字。
  assert.doesNotMatch(SCRIPT, /maxTokens:\s*1024/, "不许残留 1024 的输出上限");
});

test("④ S4 的 VALID 必须同时要求「真拆了轮」+ 尾部哨兵仍在窗口", () => {
  assert.match(SCRIPT, /splitHappened/, "必须有「拆轮真的发生」这一条判据");
  assert.match(SCRIPT, /function\s+classifyScenario4\s*\(/, "② S4 三态判据抽成纯函数（两分支都能走到）");
  // ★ 变异自检（②）：两个原因都改名到位，旧名（尤其那个恒不成立的证据分支）不许残留。
  assert.match(SCRIPT, /no_split_observed/, "② 读到了但确实没拆轮 ⇒ INVALID / no_split_observed");
  assert.match(SCRIPT, /split_evidence_unavailable/, "② 证据读不出来 ⇒ UNDECIDABLE / split_evidence_unavailable");
  assert.doesNotMatch(SCRIPT, /split_round_not_observed/, "旧原因名 split_round_not_observed 必须已改名");
  assert.doesNotMatch(SCRIPT, /split_round_evidence_unavailable/, "旧原因名 split_round_evidence_unavailable 必须已改名");
  assert.match(SCRIPT, /if \(splitHappened && tailSentinelInWindow === true\)/, "两条同时成立才 VALID（在 classifyScenario4 内）");
  assert.match(SCRIPT, /splitEvidence\.splitHappened\s*=\s*splitEvidence\.partialRoundLanded\.length\s*>\s*0/, "拆轮判据只认 partialRoundLanded 直接证据");
  assert.doesNotMatch(SCRIPT, /splitEvidence\.splitHappened\s*=[^\n]*tokensSaved/, "tokensSaved 不得进拆轮判据（普通折叠也省 token，不能证明拆轮）");
  assert.match(ALL_SCENARIOS, /tokensSaved/, "tokensSaved 仍作为旁证记录（但仅记录、非判据）");
  // ★ 变异自检（②）：证据可用性必须来自「账本真读不出来」的标记，而不是那个恒 false 的 !Array.isArray。
  assert.match(SCRIPT, /splitEvidence\.splitEvidenceUnavailable\s*=\s*real\.splitEvidenceUnavailable === true/,
    "② splitEvidenceUnavailable 由真实读失败标记驱动");
  assert.doesNotMatch(SCRIPT, /splitEvidenceUnavailable\s*=\s*!Array\.isArray\(real\.partialRound\)/,
    "② 旧的恒 false（!Array.isArray(real.partialRound)）必须已删除（它把 UNDECIDABLE 分支吃掉了）");
  assert.match(SCRIPT, /catch \{ splitEvidenceUnavailable = true/, "② loadFolds 抛错必须记成 splitEvidenceUnavailable（不再塌成 []）");
  assert.match(ALL_SCENARIOS, /partialRound/, "拆轮证据取的是 fold 行的 partialRound");
});

test("⑤ 裁判：判两次、不一致记 UNDECIDABLE、关键数值错一个字符就是错", () => {
  assert.match(SCRIPT, /const JUDGE_SYSTEM = /, "裁判提示词必须是常量（两次调用共用同一个）");
  assert.match(SCRIPT, /temperature: 0/, "两次判定温度固定为 0（可重复）");
  const calls = SCRIPT.match(/await judgeOnce\(/g) ?? [];
  assert.ok(calls.length >= 2, `每个答案必须判两次（实际 judgeOnce 调用 ${calls.length} 处）`);
  assert.match(SCRIPT, /disagreement: true/, "两次不一致要标 disagreement");
  assert.match(SCRIPT, /judgeDisagreements/, "不一致必须单独计数上报");
  assert.match(SCRIPT, /undecidable/, "不一致 ⇒ 该 rep UNDECIDABLE，不硬判");
  assert.match(SCRIPT, /validity\s*=\s*"UNDECIDABLE"/, "UNDECIDABLE 是独立的第三态");
  // 宽恕条款的删除要看**提示词本体**（脚本头里提到旧写法是允许的）。
  const startJudge = SCRIPT.indexOf("const JUDGE_SYSTEM = ");
  const endJudge = SCRIPT.indexOf("async function judgeOnce");
  assert.ok(startJudge > 0 && endJudge > startJudge, "找不到裁判提示词本体");
  const JUDGE_PROMPT = SCRIPT.slice(startJudge, endJudge);
  assert.doesNotMatch(JUDGE_PROMPT, /可算正确/, "裁判提示词里不许再有「…可算正确」这类宽恕");
  assert.match(JUDGE_PROMPT, /只容忍纯排版差异/, "只允许纯排版差异（空格/大小写/Markdown）");
  assert.match(JUDGE_PROMPT, /任何一个字符的增、删、替换都算错/, "关键数值/标记错一个字符就是错");
});

// 工单 261201-11：S1 那 3 格「被测回答为空」是**测量工具的假失败**——小循环撞 MAX_TOOL_ROUNDS
// 时直接空跳（`answerText` 留空 ⇒ 裁判判空=错），而产品 `runToolLoop` 会补一发无工具请求作答。
// 这里把「必须补那一发」与「补完仍空 ⇒ 单列 UNDECIDABLE、不许算答错」钉死，不许退回去。
test("①② 撞上限必须补一发「拿掉工具强制作答」，补完仍空 ⇒ UNDECIDABLE 单列（不算答错）", () => {
  // ① 那一发的请求体：除 `tools: []` 外与前面同一展开（同一累积 messages / 同一 bodyBase）。
  assert.match(SCRIPT, /provider\.chat\(\{ \.\.\.bodyBase, messages: msgs, tools: \[\] \}\)/,
    "撞上限后必须再发一次 `tools: []` 的请求（bodyBase 同展开、messages 同一份累积）");
  assert.doesNotMatch(SCRIPT, /if \(round === MAX_TOOL_ROUNDS\) \{ termination = "max_tool_rounds"; broke = true; break; \}/,
    "旧的「撞上限直接空跳」必须已删除（那正是 S1 三格假失败的来源）");
  assert.match(SCRIPT, /termination = "max_tool_rounds_answered"/, "补的那一发有 text ⇒ 记已作答");
  assert.match(SCRIPT, /termination = "max_tool_rounds_no_answer"/, "补的那一发仍无 text ⇒ 才记 no_answer");
  // `real` 组（无工具）一次就终止 ⇒ 强制作答对它恒 false。
  assert.match(SCRIPT, /real: realAsk\.forcedAnswer === true,/, "real 组的 forcedAnswer 照口径落字段（恒 false）");
  // ② 空答不许混进答错：该格 `correct=null`、rep 记 UNDECIDABLE 并给可区分理由。
  assert.match(SCRIPT, /const realRecallCorrect = noAnswerAfterCap\s*\?\s*null/, "强制作答后仍空 ⇒ 该格 null（不是 false）");
  assert.match(SCRIPT, /allJudges\.some\(\(j\) => j && j\.correct === null\) \|\| noAnswerAfterCap/, "noAnswerAfterCap 也算 UNDECIDABLE");
  assert.match(SCRIPT, /validityReason = "no_answer_after_cap"/, "这类 UNDECIDABLE 有独立理由（与裁判不可解析/两次不一致分开）");
  // ② 单列计数 + ③ 每组 recall 调用次数分布（0/1/2/3/4/5+）。
  assert.match(SCRIPT, /noAnswerAfterCap: 0, forcedAnswer: 0,/, "按组单列 noAnswerAfterCap / forcedAnswer");
  assert.match(SCRIPT, /recallCallDistribution: \{ 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, "5\+": 0 \}/, "recall 调用次数分布桶（0/1/2/3/4/5+）");
  // 证据面：空回答到底是「真空 content」还是「有块但不是 text」，必须能事后查。
  assert.match(SCRIPT, /function describeResponse\(/, "响应形状抽取器（keys/content 是否数组/块类型与字数/stopReason/usage）");
  assert.match(SCRIPT, /loopRoundTrace/, "逐轮证据进结果 JSON");
  assert.match(SCRIPT, /forcedAnswerRaw/, "强制作答那一发的原始形状进结果 JSON");
});

// 工单 261201-11 复审③：S4 明确跳过消融（结果 null），但 summarize 旧写法仍对每个 VALID rep 给
// empty/noise 加分母 ⇒ 把 N/A 算进去；分析脚本 cell() 却跳过 null ⇒ 两者分母不一致。
// 现在 summarize 也跳过 null（分子分母都不加）并单列 notApplicable；与分析脚本同一个分母。
test("③ 消融 N/A 不进分母：summarize 与 cell() 同一个分母、N/A 单列", () => {
  assert.match(SCRIPT, /if \(c === null \|\| c === undefined\) b\.notApplicable \+= 1/,
    "③ N/A 格分子分母都不加，单列 notApplicable");
  assert.match(SCRIPT, /forcedAnswer: 0, notApplicable: 0,/, "③ 每桶初始化 notApplicable 计数");
  // 旧写法（VALID 就 b.valid+=1，不看这组到底跑没跑）必须已删。
  assert.doesNotMatch(SCRIPT, /if \(r\.validity === "VALID"\) \{ b\.valid \+= 1; if \(r\.groupCorrect/,
    "③ 旧「每个 VALID rep 无条件加分母」必须已删（那把 N/A 算进了 empty/noise）");
  assert.match(SCRIPT, /notApplicableByGroup/, "③ N/A 按组汇总进 summary");
  // 与分析脚本 cell() 同一把尺：cell() 本就跳过 null/undefined 的组结果。
  const ANALYZE = readFileSync(path.join(here, "..", "scripts", "analyze-fold-e2e-40reps.mjs"), "utf8");
  assert.match(ANALYZE, /if \(c === null \|\| c === undefined\) continue;/,
    "③ 分析脚本 cell() 跳过 null ⇒ 与 summarize 同一分母");
});

// 工单 261201-11 复审：`maxTokens: 8192` 是统一的实验上限（provider 用请求级 maxTokens 覆盖 slot
// 默认），不是「产品真实预算」；删掉残留的「取 2048」旧说明。
test("⑤ 措辞：8192 是统一实验上限（请求级覆盖 slot 默认）、非产品真实预算，删残留取 2048", () => {
  assert.doesNotMatch(SCRIPT, /取 2048/, "残留的「取 2048 而不是 1024」旧说明必须已删");
  assert.match(SCRIPT, /统一的实验上限/, "⑤ 8192 是统一实验上限");
  assert.match(SCRIPT, /不是「产品真实预算」/, "⑤ 明确这不是产品真实预算");
  assert.match(SCRIPT, /请求级 `maxTokens` 覆盖 slot 默认/, "⑤ provider 用请求级 maxTokens 覆盖 slot 默认");
});

// 工单 261201-11 复审④：冻结源只深冻结一次，两组从**同一份冻结源**读（不再各自再深拷贝一遍）。
test("④ 冻结源：深冻结一次、两组从同一份冻结源读（小循环不再逐组深拷贝）", () => {
  assert.match(SCRIPT, /deepFreeze\(deepCloneJson\(real\.firstMainBody\)\)/,
    "④ 冻结源只深拷贝一次并深冻结");
  assert.match(SCRIPT, /function deepFreeze\(/, "④ 深冻结辅助存在");
  assert.doesNotMatch(SCRIPT, /const msgs = deepCloneJson\(frozenMessages\);/,
    "④ 小循环不再逐组深拷贝冻结源（改用同一批冻结消息对象的可变数组）");
  assert.match(SCRIPT, /const msgs = Array\.isArray\(frozenMessages\) \? \[\.\.\.frozenMessages\] : \[\];/,
    "④ 工作数组复用同一批冻结消息对象");
});
