// 工单 261021 第一刀：金样对撞——「改造前后宿主 `store.load()` 读到的形状逐字一致」。
// ⚠ **第五次机械重放（issue #1274，阶段 3-a-2）**：引擎的正文行换道到 `messages` 侧车
//   （`appendMessage`，`<runId>.messages.jsonl`）后，`settle-cancel-resume` 场景里 t1 的真结果行抢在
//   abort 前落盘（`rawRows` 多出 `<run>:msg:2:1`），宿主结清行随之只覆盖 t2（`:settle:2:t2`），
//   恢复通道的 `tool-result-unledgered` 兜底行归零 ⇒ 只重捕了 `settle-cancel-resume` 一个场景。
//   两条基线场景（`single-run` / `crash-resume`）与 `BASELINE_FIXTURE_SHA256` 逐字未动。
//   被同步的结构钉那三格（结清行键 / `partOf` / 兜底行清单）在断言旁都写明了「换道前钉什么、现在钉什么」。
//
// 夹具（test/fixtures/message-journal-golden.json）里**基线两场景**（single-run / crash-resume）
// **必须**由改造前的基线代码（scripts/message-journal-golden.mjs 里的 BASELINE_COMMIT = 2ca60bc）
// 生成：只有拿「基线的输出」当期望值，改后代码的折叠层才是被外部对照检验的。若夹具是拿改后代码
// `--write` 出来的，那就是自己证明自己 ⇒ 下面的 fixtureHasMessageRows 守卫会红。
//
// ⚠ **产出基点（issue #608 起）**：夹具**不再逐字等于 2ca60bc 的输出**——issue #608 给 run-state
// 加了模型可见的 `last=` 一格（`deterministic.lastToolCall` + 渲染行），那是**有意**的格式变更，
// 而基线代码不可能产出它。所以夹具按下面的**机械重放**更新了一次，其余字段仍是 2ca60bc 的产出：
//   · 只改两条路径：每条记录上的 `runState.deterministic.lastToolCall` 与 `runState.rendered`
//     （state.json 那一行同理）；
//   · 取值来源 = 引擎**自己**：`scripts/message-journal-golden.mjs` 的 `capture()`（当前代码跑同一批
//     场景）里同名两条路径，逐条拷贝 —— 不手写 JSON、不猜值；
//   · 因此 diff 可核对：`git diff test/fixtures/message-journal-golden.json` 只有
//     `lastToolCall` / `rendered` 两种行（10 条记录 × 2 处），零其它差异。
// 这条自述是**如实**的：夹具里除那两条路径外的一切仍是基线产出，`fixtureHasMessageRows` 守卫
// 也仍然成立（重放没有掺进 `kind:"message"` 行）。
//
// ⚠ **第二次机械重放（issue #261127-15）**：`store.load()` 的折叠层现在还给每条消息 stamp 上
// **本轮内稳定位置** `round_no` + `msg_seq`（`recallEvidence` 的行主键；`src/store/message-rows.js`
// 的 `stampRowPosition`）。那是基线代码同样不可能产出的**有意**形状变更，所以夹具又重放了一次：
//   · 只补两类键：每条记录 `records[*].messages[*]` 与 `messagesFlat[*]` 上的 `round_no` / `msg_seq`；
//   · 取值来源仍是引擎自己（`capture()` 的同名路径），逐键拷贝、不手写值；
//   · 可核对：`git diff test/fixtures/message-journal-golden.json` 只有这两类键的新增行
//     （60 个键）与因它们而多的尾逗号，零其它差异。
//
// ⚠ **第三次扩样（issue #1249，本文件当前的形态）**：夹具从 2 个场景扩到 5 个。出处分两类：
//   · `single-run` / `crash-resume`：**基线捕获**不变——基线可生成性守卫（fixtureHasMessageRows）
//     从此**只裁决这两个条目**，且这两个条目的字节自上一版夹具**一字未动**（`git diff` 只有新场景
//     的追加行；`volatileKeys` 元数据数组也一字未动）。另外补了一道**字节指纹**守卫
//     （`BASELINE_FIXTURE_SHA256`）：`fixtureHasMessageRows` 只查 `records` 里的 kind:"message"
//     —— 折叠层落地后 `load()` 把消息行折进载体，拿当前代码 `--write` 重写基线场景时 `records`
//     里看不到消息行 ⇒ 那道守卫是瞎的（评审 P1）。指纹把基线两场景的字节钉死。
//   · `fold-summary-hygiene` / `settle-cancel-resume` / `dangling-no-resume`：**机械重放**——
//     基线代码根本跑不出这些场景（2ca60bc 上 message 行 / cancel / settle / recovery / 折叠通道
//     都不存在），它们由 `capture()` 在当前引擎上逐键产出：固定脚本 fake provider + 内存 store +
//     确定性 fold 策略，捕获 load() 折叠视图、loadRawRows() 原始账本、listRecoveryRows() 恢复通道、
//     loadFolds() 折叠通道；不手写 JSON、不猜值。硬约束是**字节级可复现**（下面的连跑两次对拍）。
//     折叠指纹（foldId/fingerprint/`:fold:<fp>`）因哈希材料含随机 toolCallKey 而归一化为
//     `sha256:<volatile-hash>`——归一化只作用于哈希值本身，形状与归属照钉。
//     新场景条目**必须**含 `kind:"message"` 行（message 通道的存在性断言）——方向与基线守卫相反，
//     这正是守卫必须按场景圈界的原因，两边各有一条断言看着。
// ⚠ **金样与 `usageReported`（issue #1259，PR #1260 第二/三轮）**：这一轮**没有**机械重放——夹具字节与
//   上一版逐字相同（`git diff` 对夹具为空）。两条相关事实记在这里，免得被当成漏更新：
//   · 轮记录新增纯加法键 `usageReported`（写侧把内存态 `roundSawUsage` 落盘，补掉「较早响应回报 0 输出、
//     末次响应没回报」与「provider 从没回报 usage」在账本上**同形**那个盲区）。基线 `2ca60bc` 同样产不出
//     它 ⇒ 走 #438 那条既有豁免通道（`ADDITIVE_USAGE_KEYS` 第三键）。本夹具的场景里 provider 不回报
//     usage ⇒ 豁免 census 一条没变，基线两场景字节与 `BASELINE_FIXTURE_SHA256` 一字未动。
//   · `settle-cancel-resume` 的 `work.calls` **保持 2**，但要说清这个 2 是什么：场景脚本是在 `t2` 的
//     executor 里才 abort（`scripts/message-journal-golden.mjs:319-324`），而写侧在执行器入口就
//     `calls += 1`（`src/loop/run-snapshot-executor.js:295-297`）⇒ **实际调用数是 4**（`a1`/`t1`/`t2`
//     加恢复后的 `r1`）。账本对此只能给出：`a1` 成功、`t1` 的 `UNPERSISTED` 桩（引擎**有** `tool-executed`
//     证据才写的那句）、`t2` 的 `NO_EVIDENCE` 桩（引擎自陈「没有任何执行证据」）、`r1` 成功。
//     `NO_EVIDENCE` 不是结局，是「跑没跑我不知道」⇒ 那条调用**未结清** ⇒ `evidence.tools` 为假 ⇒
//     工具那几格**保留快照**那份 2。所以金样钉住的是「账本说不准时保守保留快照」这条行为，
//     **不是**「`t2` 没被调用」——它确实被调用了（旧版本这里误写过「t2 从未执行」，已改正）。
// ⚠ **第四次机械重放（真机 e2e C2，261229）**：结清桩现在从被结清那条 `tool_use` 上搬运已落盘的
//   `erix.toolCallKey`（此前只有执行器与续跑复放搬运，补桩不搬 ⇒ e2e C2「复放必须沿用已落盘值」红在
//   `tc_… → undefined`）。那是**纯加法**的形状变更，所以夹具又重放了一次：
//   · 只补一类键：结清桩 `tool_result` 块上的 `erix`，共 **14 处**，全部落在机械重放条目
//     （`settle-cancel-resume` / `dangling-no-resume` 的 `rawRows` / `records` / `messagesFlat` /
//     `resumedModelMessages`）；
//   · 取值来源仍是引擎自己（`capture()`），做法是**逐路径 merge**（只把夹具里缺失的叶子拷进来，
//     其余字节不动；脚本 `/tmp/replay-golden.mjs`），不手写 JSON、不猜值；整条目 `--write` 会把
//     #1261 起不再产出的 `runState` / `runStateMeta` 一起洗掉，那不在本次口径内；
//   · 值本身被 `VOLATILE_KEYS` 里的 `toolCallKey` 剥掉 ⇒ 夹具里那份是 `"erix": {}`：**钉形状**
//     （桩带身份命名空间、且与 `tool_use` 块同一份形状），**不钉**那个随机值；
//   · 「桩必须沿用被结清那条 `tool_use` 上**那个**值」这条真判据在没做归一化的地方钉：
//     `test/store/append-user-turn-settle-toolcallkey-261229.test.js`（含反向证：无 key ⇒ 整键不写）；
//   · 基线两场景条目、`volatileKeys` 元数据数组、`BASELINE_FIXTURE_SHA256` 一字未动（重放脚本里
//     有守卫：基线条目或指纹动了就直接报错退出）。

import test from "node:test";
import assert from "node:assert/strict";

import {
  BASELINE_COMMIT,
  BASELINE_FIXTURE_SHA256,
  BASELINE_SCENARIO_NAMES,
  NEW_SCENARIO_NAMES,
  baselineFingerprintOf,
  additiveUsageCensus,
  capture,
  diffLines,
  fixtureHasMessageRows,
  readFixture,
  resumeNoticeCensus,
  projectedFoldFactsCensus,
  projectedFoldFactsTexts,
} from "../../scripts/message-journal-golden.mjs";

const committed = await readFixture();
const captured = await capture();

// issue #1261（store v2 阶段 2-d）：基线夹具里的引擎轮记录带 `runState` / `runStateMeta`，
// 而现实现已经不再产出它们（快照通道删除，轮记录上那份 run-state 副本随之外迁）。
// issue #1281（D8 剩余）：同理停写 `textPreview` / `l0facts` / `foldedPayload`（均为从账本可重算/冗余的派生副本）。
// 这些都是**有意**的形状变更，不是漂移 ⇒ 与 #438/#742 那条豁免通道方向相反：那条剥**捕获侧**
// （基线产不出的新键），这条剥**夹具侧**（现实现不再产出的退役键）。剥什么逐条记进
// `retiredRunStateCensus` 并由下面的用例钉住：引擎若哪天重新往轮记录写这几个键，
// 捕获侧会带上而夹具侧已被剥 ⇒ 差异当场重现，不会悄悄吞掉。
// issue #1284：同理停写轮记录上的 `foldedFacts` —— 现实现里 `store.load()` 出现的这一格是**读侧
// 投影**现场拼的（只有 folds 十二列能导出的那几键），夹具那份是当年引擎真写的完整旧形状。两边都剥
// （捕获侧由 `scripts/message-journal-golden.mjs` 的 `stripProjectedFoldFacts` 剥），而「投影有没有
// 拼出同一份替代物正文」由下面的专格逐字钉住，不在剥键里把它糊掉。
const RETIRED_ROUND_RECORD_KEYS = ["runState", "runStateMeta", "textPreview", "l0facts", "foldedPayload", "foldedFacts"];
const ENGINE_ROUND_ROW = /:engine:round:\d+(?::|$)/u;
/** @type {Array<{name: string, detail: Array<{round: number|undefined, keys: string[]}>}>} */
const retiredRunStateCensus = [];
function looksLikeEngineRoundRecord(record) {
  if (Object.hasOwn(record, "response")) return true;
  return ENGINE_ROUND_ROW.test(String(record?.dedupKey ?? record?.roundKey ?? ""));
}
/**
 * 只剥引擎轮记录**顶层**的退役键（宿主自写行一个字节都不动）。
 * 通道覆盖 `records` 与 `rawRows` 两份（后者是 raw 通道的同一批行，两个面都带这些键）；
 * 明细带 `channel`  ⇒ 「哪个通道、哪一轮、剥了哪几个键」逐条可核对。
 */
function stripRetiredRunStateKeys(fixture) {
  const clone = structuredClone(fixture);
  for (const scenario of clone.scenarios ?? []) {
    const detail = [];
    for (const channel of ["records", "rawRows"]) {
      for (const record of scenario[channel] ?? []) {
        if (record === null || typeof record !== "object" || !looksLikeEngineRoundRecord(record)) continue;
        const keys = RETIRED_ROUND_RECORD_KEYS.filter((key) => Object.hasOwn(record, key));
        for (const key of keys) delete record[key];
        if (keys.length > 0) detail.push({ channel, round: record.round, keys });
      }
    }
    if (detail.length > 0) retiredRunStateCensus.push({ name: scenario.name, detail });
  }
  return clone;
}
const committedStripped = stripRetiredRunStateKeys(committed);


const scenarioOf = (fixture, name) => {
  const found = fixture.scenarios.find((s) => s.name === name);
  assert.ok(found !== undefined, `夹具缺少场景 ${name}`);
  return found;
};

test(`261021 golden: 基线两场景出自基线 ${BASELINE_COMMIT}（改造前的代码），不是改后代码自证（#1249 后按场景圈界）`, () => {
  assert.equal(fixtureHasMessageRows(committed), false,
    "基线条目里出现了 kind:\"message\" 行 ⇒ 它被折叠层落地后的代码重写过了，请在基线提交上重新 --write");
  assert.equal(committed.generator, "scripts/message-journal-golden.mjs");
  assert.deepEqual(committed.scenarios.map((s) => s.name),
    ["single-run", "crash-resume", "fold-summary-hygiene", "settle-cancel-resume", "dangling-no-resume"]);
  // 场景数必须 > 2（#1249 的扩样要求），且基线/新场景的圈界就是上面守卫的作用域。
  assert.ok(committed.scenarios.length > 2);
  assert.deepEqual([...BASELINE_SCENARIO_NAMES, ...NEW_SCENARIO_NAMES],
    committed.scenarios.map((s) => s.name));
});

// 评审 P1 补的洞：`fixtureHasMessageRows` 只查 `records` 里有没有 kind:"message" —— 折叠层落地后
// `load()` 会把消息行折进载体，拿当前代码 `--write` 重写基线两场景时 `records` 里看不到消息行
// ⇒ 那道守卫是瞎的。字节指纹补上：拿当前代码 `--write` 会改掉基线条目的字节（键序/字段），
// 指纹立刻对不上。要改基线条目 = 一次有意的机械重放：同时改 `BASELINE_FIXTURE_SHA256` 并在此写明。
test("261228 golden: 基线两场景条目的字节指纹钉死（拿当前代码 --write 会改字节 ⇒ 指纹红，#1249 评审 P1）", () => {
  assert.equal(baselineFingerprintOf(committed), BASELINE_FIXTURE_SHA256,
    "基线两场景的字节变了 ⇒ 要么是一次有意的机械重放（改 BASELINE_FIXTURE_SHA256 并写明），"
    + "要么是拿改后代码 --write 洗掉了基线出处");
});

// 新场景的存在性断言（与上一条的守卫**方向相反**，两边各钉一边）：message 行是写侧的正当新事实，
// 只许出现在机械重放条目里；「无载体轮」场景（dangling-no-resume）的折叠视图里也必须看得到它们。
test("261228 golden: 每个新场景条目都含 kind:\"message\" 行（message 通道存在性；dangling 的折叠视图照见）", () => {
  for (const name of NEW_SCENARIO_NAMES) {
    const scenario = scenarioOf(committed, name);
    assert.ok((scenario.rawRows ?? []).some((record) => record?.kind === "message"),
      `${name} 的原始账本里没有消息行`);
  }
  const dangling = scenarioOf(committed, "dangling-no-resume");
  assert.ok(dangling.records.some((record) => record.kind === "message"),
    "崩溃未续跑的场景，折叠视图里应原样看到裸消息行（无载体可折）");
});

test("261021 golden: 全部场景的 store.load() 全量行、模型可见正文序列与终局元数据，与已提交夹具逐字一致", () => {
  const differences = diffLines(committedStripped, captured, "$");
  assert.deepEqual(differences.slice(0, 20), [], `与已提交夹具存在 ${String(differences.length)} 处差异`);
});

// #1249：机械重放条目没有第二份「基线出处」可对照 ⇒ **字节级可复现**是它们的硬约束。
// capture() 再跑一遍，与本次加载结果逐字节对拍（fake provider + 确定性 fold 策略 ⇒ 应当零差异；
// 随机身份/哈希漂移由 normalize() 归一化，漂了却没被归一化的东西会在这里现形）。
test("261228 golden: capture() 字节级可复现（机械重放条目的硬约束，#1249）", async () => {
  const again = await capture();
  // 评审 P1：以前这里用 `diffLines`（解析后的对象比较）—— 它**不看键序**，把重排判成一致，
  // 兑现不了「字节级」这个词。改成真字节比较：JSON.stringify 连键序一起比。
  assert.equal(JSON.stringify(again), JSON.stringify(captured),
    "连跑两次 capture() 必须逐字节相等（键序 + 值）");
  // 机械重放条目（新场景）的已提交字节也必须与本次 capture 逐字节相等（同样带键序）。
  const newOf = (fixture) => JSON.stringify(fixture.scenarios.filter((s) => NEW_SCENARIO_NAMES.includes(s.name)));
  assert.equal(newOf(committedStripped), newOf(captured), "新场景条目的已提交字节与 capture() 不逐字节相等");
});

// issue #404：金样是「折叠层逐字一致」的对照，而恢复告示是基线代码**不可能产出**的新事实
// （`2ca60bc` 上没有这条注入）⇒ 捕获侧把它逐条剥掉。这条断言把**豁免面**钉住：
// 只有带 resume 的场景允许出现告示（crash-resume 与 settle-cancel-resume），而且**各恰好两条**
// （账本那条 `:control:` 行 + 那次请求里的那条消息）。多一条 = 豁免在替别的漂移打掩护；
// 少一条 = 槽位名/正文标记变了，豁免已失效。
test("261021 golden: 恢复告示的豁免面恰是「每个 resume 场景 1 行 + 1 条请求消息」（issue #404）", () => {
  assert.deepEqual(resumeNoticeCensus, [
    { name: "single-run", stripped: 0 },
    { name: "crash-resume", stripped: 2 },
    { name: "fold-summary-hygiene", stripped: 0 },
    { name: "settle-cancel-resume", stripped: 2 },
    { name: "dangling-no-resume", stripped: 0 },
  ]);
});

// issue #438：`record.usage` / `record.engineUsage` 是基线不可能产出的新增事实 ⇒ 捕获侧剥掉。
//
// 这条断言钉的是**逐条明细**，不是总数：只钉总数时，把 `engineUsage` 从 round 2 挪到 round 3
// 总数一模一样（评审实测：照样绿），而「哪个键属于哪一轮」正是本单的分账契约要保证的东西。
// 明细同时钉住三件事——哪些轮带了键（少一条 = 某个键没写）、每轮带了哪几个（多/少一个 = 豁免在
// 替别的漂移打掩护）、以及**归属**（同一组键换一轮就红）。数值本身由
// `test/loop-usage-accounting.test.js` 钉。
//
// 实测口径：带引擎开销的是 **5 条**轮记录（single-run 的 round 2/4/5 + crash-resume 的 round 2/5），
// 其余轮各 1 个 `usage`；合计 8 个键（single-run 5 条轮 × `usage` + 3 个 `engineUsage`）与
// 7 个键（crash-resume 5 × `usage` + 2 个 `engineUsage`）。上一版标题写的「带引擎开销的 4 条」是
// 自述与实现不符（评审点名），本版按实测改成逐条明细。
//
// issue #742 切片 A 把**第三个**新增键 `runStateMeta` 接在同一条豁免通道上 ⇒ 本豁免面按实测长大：
// 每一条引擎轮记录都多剥一个 `runStateMeta`（single-run +5 ⇒ 13 个键；crash-resume +5 ⇒ 12 个键）。
// 逐条明细仍然是逐条明细：「哪一轮剥了哪几个键」一个也没合并。
//
// #1249 的三个新场景走**同一条**豁免通道，明细按实测追加（新场景不开 reflection ⇒ 无 engineUsage；
// settle 场景的 round 2 载体行被 `:resume` 载体取代、dangling 场景的轮 2 根本没有载体行 ⇒ 它们的
// 明细里轮次不齐是如实的）。
test("261021 golden: 新增键（分账键 #438 + 体积账 #742）的豁免面逐条钉住「哪一轮剥了哪几个键」", () => {
  assert.deepEqual(additiveUsageCensus, [
    {
      name: "single-run",
      detail: [
        { round: 1, keys: ["usage"] },
        { round: 2, keys: ["usage", "engineUsage"] },
        { round: 3, keys: ["usage"] },
        { round: 4, keys: ["usage", "engineUsage"] },
        { round: 5, keys: ["usage", "engineUsage"] },
      ],
    },
    {
      name: "crash-resume",
      detail: [
        { round: 1, keys: ["usage"] },
        { round: 2, keys: ["usage", "engineUsage"] },
        { round: 3, keys: ["usage"] },
        { round: 4, keys: ["usage"] },
        { round: 5, keys: ["usage", "engineUsage"] },
      ],
    },
    {
      name: "fold-summary-hygiene",
      detail: [
        { round: 1, keys: ["usage"] },
        { round: 2, keys: ["usage"] },
        { round: 3, keys: ["usage"] },
        { round: 4, keys: ["usage"] },
        { round: 5, keys: ["usage"] },
      ],
    },
    {
      name: "settle-cancel-resume",
      detail: [
        { round: 1, keys: ["usage"] },
        { round: 3, keys: ["usage"] },
        { round: 4, keys: ["usage"] },
      ],
    },
    {
      name: "dangling-no-resume",
      detail: [
        { round: 1, keys: ["usage"] },
      ],
    },
  ]);
  // issue #1261（store v2 阶段 2-d）的**反向**豁免面：`runState` / `runStateMeta` 引擎不再产出。
  // issue #1281（D8 剩余）：同理 `textPreview` / `l0facts` 引擎不再产出（均为可重算的派生副本）。
  // 基线两场景（single-run/crash-resume）字节被 SHA 钉住，夹具里仍带着 runState 副本 ⇒ 逐轮被剥。
  // #1281 后五个场景都因 textPreview/l0facts 贡献剥离面（基线场景额外带 runState），
  // round 0 的种子行只带 l0facts（无 response，但 dedupKey 命中引擎轮行正则 ⇒ 被识别并剥）。
  // 引擎若哪天重新写这几个键，捕获侧会带上 ⇒ 当场重现差异。
  assert.deepEqual(
    retiredRunStateCensus.map((entry) => [
      entry.name,
      entry.detail.filter((row) => row.channel === "records").map((row) => [row.round, row.keys]),
      entry.detail.filter((row) => row.channel === "rawRows").map((row) => [row.round, row.keys]),
    ]),
    [
    ["single-run", [[0, ["l0facts"]], [1, ["runState", "textPreview", "l0facts"]], [2, ["runState", "textPreview", "l0facts"]], [3, ["runState", "textPreview", "l0facts"]], [4, ["runState", "textPreview", "l0facts"]], [5, ["runState", "textPreview", "l0facts"]]], []],
    ["crash-resume", [[0, ["l0facts"]], [1, ["runState", "textPreview", "l0facts"]], [2, ["runState", "textPreview", "l0facts"]], [3, ["runState", "textPreview", "l0facts"]], [4, ["runState", "textPreview", "l0facts"]], [5, ["runState", "textPreview", "l0facts"]]], []],
    ["fold-summary-hygiene", [[0, ["l0facts"]], [1, ["textPreview", "l0facts"]], [2, ["textPreview", "l0facts"]], [3, ["textPreview", "l0facts"]], [4, ["textPreview", "l0facts", "foldedPayload", "foldedFacts"]], [5, ["textPreview", "l0facts", "foldedPayload", "foldedFacts"]]], [[0, ["l0facts"]], [1, ["textPreview", "l0facts"]], [2, ["textPreview", "l0facts"]], [3, ["textPreview", "l0facts"]], [4, ["textPreview", "l0facts", "foldedPayload", "foldedFacts"]], [5, ["textPreview", "l0facts", "foldedPayload", "foldedFacts"]]]],
    ["settle-cancel-resume", [[0, ["l0facts"]], [1, ["textPreview", "l0facts"]], [3, ["textPreview", "l0facts"]], [4, ["textPreview", "l0facts"]]], [[0, ["l0facts"]], [1, ["textPreview", "l0facts"]], [3, ["textPreview", "l0facts"]], [4, ["textPreview", "l0facts"]]]],
    ["dangling-no-resume", [[0, ["l0facts"]], [1, ["textPreview", "l0facts"]]], [[0, ["l0facts"]], [1, ["textPreview", "l0facts"]]]],
    ],
    "退役键的剥离面（哪个场景、哪个通道、哪一轮、剥了哪几个键）必须逐字如此",
  );
});

// issue #1284（停写轮记录 `foldedFacts` → 读侧现场拼）。上面那格把两边的这一格都剥了 ⇒
// 如果只到那里，「投影到底有没有拼出东西」就被剥键掩盖了（两边都空必绿）。本格把回归力补回来：
// ① 投影面逐字钉住；② 拼出的**替代物正文**与夹具里当年引擎真写的那一份逐字相等。
test("261021 golden · #1284: 停写之后，读侧投影必须把同一份替代物正文拼回同一批载体轮", () => {
  // ① 只有 `fold-summary-hygiene` 的载体轮 4/5，且只出现在 `records`（折叠视图）：`rawRows` 是
  //    **原样账本**，停写之后一个字节都不该带 `foldedFacts`（那里只有九列行）。
  assert.deepEqual(projectedFoldFactsCensus, [
    { name: "single-run", detail: [] },
    { name: "crash-resume", detail: [] },
    {
      name: "fold-summary-hygiene",
      detail: [
        { channel: "records", round: 4, keys: ["foldedFacts"] },
        { channel: "records", round: 5, keys: ["foldedFacts"] },
      ],
    },
    { name: "settle-cancel-resume", detail: [] },
    { name: "dangling-no-resume", detail: [] },
  ], "投影面（哪个场景、哪个通道、哪一轮）必须逐字如此");
  // ② 正文逐字：夹具里当年引擎真写的 `foldedFacts.text` 必须与今天现拼的那一份**逐字**相同。
  //    这条红了 = 现场拼的口径与当年落盘的不一致（不是「少了一个键」，是正文变了）。
  assert.equal(projectedFoldFactsTexts.length, 2, `实测 ${JSON.stringify(projectedFoldFactsTexts.map((e) => [e.name, e.channel, e.round]))}`);
  for (const entry of projectedFoldFactsTexts) {
    const scenario = scenarioOf(committed, entry.name);
    const row = (scenario[entry.channel] ?? []).find((candidate) => (
      candidate?.round === entry.round && Object.hasOwn(candidate ?? {}, "foldedFacts")
    ));
    assert.ok(row !== undefined, `夹具里 ${entry.name}/${entry.channel} 轮 ${String(entry.round)} 必须带当年的 foldedFacts`);
    assert.equal(entry.text, row.foldedFacts.text,
      `${entry.name} 轮 ${String(entry.round)}：现场拼的替代物正文必须与当年落盘那份逐字一致`);
  }
});

test("261021 golden: 基线条目本身是无消息行的老账本形状 ⇒ 折叠层对它是零改写（透传口径的实证）", () => {
  for (const name of BASELINE_SCENARIO_NAMES) {
    const scenario = captured.scenarios.find((s) => s.name === name);
    const baseline = scenarioOf(committed, name);
    assert.ok(baseline.records.length > 0 && baseline.messagesFlat.length > 0);
    for (const record of baseline.records) assert.notEqual(record.kind, "message");
    // 改后代码读出来的行数与正文条数一字不差（折叠层没有多塞/少塞任何行）。
    assert.equal(scenario.records.length, baseline.records.length, name);
    assert.equal(scenario.messagesFlat.length, baseline.messagesFlat.length, name);
  }
});

// ── #1249：命名键覆盖断言（不数行数，逐项点名）─────────────────────────────────
// 断言对象是**已提交夹具**（交付物本体）；「夹具 vs 现捕」的一致性由上面的逐字一致测试负责。

test("261228 golden: fold-summary-hygiene 钉住折叠全链（folded/foldedRoundRange/foldedFacts/事实行/折叠通道）与真 summary、超限只留桩", () => {
  const fold = scenarioOf(committed, "fold-summary-hygiene");
  // ① 折叠家族键在载体行上：folded: true + 轮区间 + 折叠账 + 被折载荷。
  const carriers = fold.records.filter((record) => record.folded === true);
  assert.ok(carriers.length >= 2, "至少两条 folded:true 载体行");
  for (const carrier of carriers) {
    assert.ok(Number.isInteger(carrier.foldedRoundRange?.from) && Number.isInteger(carrier.foldedRoundRange?.to),
      `round ${String(carrier.round)} 缺 foldedRoundRange`);
    assert.equal(typeof carrier.foldedFacts?.foldId, "string", `round ${String(carrier.round)} 缺 foldedFacts.foldId`);
    assert.ok(carrier.foldedPayload !== undefined, `round ${String(carrier.round)} 缺 foldedPayload`);
    assert.ok(carrier.foldedPayloadMeta !== undefined, `round ${String(carrier.round)} 缺 foldedPayloadMeta`);
    assert.ok(Array.isArray(carrier.compactionStats) && carrier.compactionStats.length > 0,
      `round ${String(carrier.round)} 缺 compactionStats`);
  }
  // ② 折叠事实行（fold 摘要进账本）：`<round>:fold:<fp>` 形态 + 策略名。fp 归一化，形状照钉。
  const factRows = fold.rawRows.filter((row) => /:fold:(?:<volatile-hash>|sha256:<volatile-hash>|[0-9a-f]{24})$/u
    .test(String(row.dedupKey ?? "")));
  assert.equal(factRows.length, 2, "折叠事实行恰两条");
  for (const row of factRows) assert.equal(row.foldedSummary.strategy, "fold-statistical");
  // ③ 折叠通道快照（loadFolds）：seq 单调、指纹形状归一化、前后 token 账在。
  assert.deepEqual(fold.folds.map((f) => f.seq), [1, 2]);
  for (const f of fold.folds) {
    assert.match(f.foldId, /^sha256:<volatile-hash>$/u);
    assert.ok(Number.isInteger(f.tokensBefore) && Number.isInteger(f.tokensAfter)
      && f.tokensBefore > f.tokensAfter, `fold seq ${String(f.seq)} 的 token 账不成立`);
  }
  // ④ 超限输出只留桩（issue #1266 D2 / P9 拍板）：round 1 的 big1 输出超 outputHygiene.limit(200)
  //    ⇒ 落盘的那一份是「开头 200 字符 + 桩」，**全文不再保留**：
  //    · 没有任何一行带已删的全文归档键（旧代码在这一格断言载体行带 toolOutputs）；
  //    · 桩仍报出原文长度，且落盘内容确实比原文短（= 钉住「桩而非全文」）。
  for (const [channel, rows] of [["rawRows", fold.rawRows], ["records", fold.records]]) {
    assert.deepEqual(
      rows.filter((row) => row?.toolOutputs !== undefined).map((row) => row.dedupKey ?? row.round),
      [],
      `${channel} 里仍有带已删全文归档键的行`);
  }
  const bigResult = fold.messagesFlat
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .find((block) => block?.type === "tool_result" && block.tool_use_id === "big1");
  assert.ok(bigResult !== undefined, "必须找到 big1 的 tool_result");
  const stubbed = String(bigResult.content);
  assert.match(stubbed, /完整输出不再保留（第/u, "超限桩文本必须随结果行落盘");
  const claimed = /共 (\d+) 字符）/u.exec(stubbed);
  assert.ok(claimed !== null, `桩必须报出原文长度（现文：${stubbed.slice(-160)}）`);
  // 场景把 outputHygiene.limit 设为 200 ⇒ 落盘的只有「开头 200 字符 + 桩」：桩从第 200 字符
  // 处接上，开头之外的原文当场丢弃（旧代码在这一格看到的是载体行上的全文）。
  assert.ok(Number(claimed[1]) > 200, `原文必须确实超阈值（现文 ${claimed[1]} 字符）`);
  assert.equal(stubbed.indexOf("\n[完整输出不再保留（第"), 200,
    `落盘的开头片段必须恰好 200 字符（现位 ${String(stubbed.indexOf("\n[完整输出不再保留（第"))}）`);
  // ⑤ 真 summary：从 <erix-summary> 标记解析出的对象（不是 "missing" 哨兵），且标记已从
  //    模型可见正文里剥掉（hygiene）。
  const summarized = fold.records.filter((record) => record.summary !== undefined && record.summary !== "missing");
  assert.equal(summarized.length, 1, "恰一条轮记录带真 summary");
  assert.deepEqual(summarized[0].summary, { action: "收尾", note: "金样真 summary" });
  assert.ok(!fold.messagesFlat.some((message) => JSON.stringify(message).includes("<erix-summary>")),
    "<erix-summary> 标记泄漏进了模型可见正文");
});

test("261228 golden: settle-cancel-resume 钉住结清行（partOf 指向侧车首片）、宿主 :input: 夹行、cancel 标记行与投影、恢复通道事件（#1250 后无 partial-text）", () => {
  const st = scenarioOf(committed, "settle-cancel-resume");
  const keyOf = (row) => String(row.dedupKey ?? row.roundKey ?? "");
  const indexOf = (suffix) => {
    const at = st.rawRows.findIndex((row) => keyOf(row).endsWith(suffix));
    assert.ok(at >= 0, `原始账本缺 ${suffix}`);
    return at;
  };
  // ① 结清行：轮 2 只缺 t2 的结果 ⇒ 结清行聚 t2、**无 partOf**、kind:"message"、seq 在本轮消息行之后。
  // issue #1274（阶段 3-a-2）：换道前这一格是 `:settle:2:t1+t2`——t1 的执行结果当时还没入消息账本。
  // 换道后结果行走 `appendMessage`（await 深度变了）⇒ t1 的**真结果**抢在 abort 前就落进了侧车
  // ⇒ 宿主只需结清 t2（下面 ⑤ 那格随之变空）。这一格因此从「t1 靠桩」改成钉「t1 有真行、
  // 只有 t2 靠桩」：结清面本身的形状判据（无 partOf / kind / 夹行位置）一字不改。
  const settle = st.rawRows[indexOf(":settle:2:t2")];
  assert.equal(settle.kind, "message");
  // issue #1274：换道前这一格是 `partOf === undefined`——当时本轮**还没有任何结果行**（t1 的结果
  // 没入消息账本）⇒ 宿主结清行只能另起一条聚合消息。换道后 t1 的真结果行在侧车、被读侧投影成
  // 本轮首片 ⇒ 结清行拿得到锚点，`partOf` 钉到 `msg:2:1`（同一轮的结果接成**同一条** user 消息，
  // 而不是另起一条去撞 `validateMessages` 的紧邻配对判据）。这一格从「无锚可指」改成钉「有锚且
  // 指得对」：结清行本身的形状判据（kind / 夹行位置 / 只覆盖 t2）一字不改。
  assert.equal(settle.partOf, `${st.runId}:msg:2:1`,
    "#1274：侧车首片行经读侧投影可见 ⇒ 结清行必须挂到它，而不是另起一条聚合消息");
  assert.deepEqual(
    (settle.messages ?? []).flatMap((message) => (Array.isArray(message?.content) ? message.content : []))
      .map((block) => block?.tool_use_id),
    ["t2"],
    "t1 的真结果已入账 ⇒ 结清行只覆盖 t2",
  );
  // ② 宿主 `:input:` 夹在结果行与后续调用行之间（v2 折叠判据的 station 形状）。
  assert.ok(indexOf(":msg:2:1") < indexOf(":settle:2:t2"),
    "#1274：t1 的结果行（侧车投影）必须排在宿主结清行之前");
  assert.ok(indexOf(":settle:2:t2") < indexOf(":input:host-q1"));
  assert.ok(indexOf(":input:host-q1") < indexOf(":msg:3:0"));
  // ③ cancel：标记行在原始账本里原样存在（targetKey 指向宿主行）；折叠视图吃掉标记行、把
  //    cancelled:true 投影到目标行——两个方向都钉。
  const cancel = st.rawRows.find((row) => row.kind === "cancel");
  assert.ok(cancel !== undefined, "原始账本缺 :cancel: 标记行");
  assert.equal(cancel.targetKey, `${st.runId}:input:host-q2`);
  assert.equal(st.records.filter((row) => row.kind === "cancel").length, 0, "标记行应被折叠层投影吃掉");
  assert.equal(st.records.find((row) => keyOf(row) === `${st.runId}:input:host-q2`).cancelled, true);
  assert.equal(st.records.find((row) => keyOf(row) === `${st.runId}:input:host-q1`).cancelled, undefined);
  // ④ 撤回的语义进模型上下文：cancelled 行不得出现在恢复段的 wire 里，未撤回的追问必须在。
  const wire = JSON.stringify(st.resumedModelMessages);
  assert.ok(!wire.includes("这句被撤回"), "cancelled 行泄漏进了模型上下文");
  assert.ok(wire.includes("t2 后来怎么样了"), "未撤回的宿主追问应当进模型上下文");
  // ⑤ 恢复通道事件（#1273 + #1274）：工具执行证据不再写 `tool-executed` 身份行；只剩「结果行落盘
  //    失败」那一格由 `tool-result-unledgered` 兜底行承载。issue #1274 换道后：t1 的结果行在 abort
  //    前就落进了 messages 侧车、t2 由宿主结清 ⇒ 这一格**一行兜底都不需要**（重捕后夹具里为空）。
  //    这一条是「换道把正文接住了」的直接证据：兜底面从 1 行变 0 行，而不是正文丢了。
  //    issue #1250 删掉了 partial 通道（`partial-text` 槽）⇒ 这里也不再有那一类行。
  const events = st.recoveryRows.map((row) => keyOf(row).split(":recovery:")[1]);
  assert.deepEqual(events, [],
    `#1274：结果行换道后 t1 已入账、t2 已结清 ⇒ 不该再留兜底行（实测：${JSON.stringify(events)}）`);
  assert.ok(!events.some((e) => e.startsWith("tool-executed:")),
    "#1273：tool-executed 恢复行已删 ⇒ 恢复通道不该再有这一类行");
  assert.ok(!events.some((e) => e.startsWith("partial-text:")),
    "partial-text 通道已删（issue #1250）⇒ 恢复通道不该再有这一类行");
  // ⑥ `:resume` 混排行：崩溃轮（轮 2）的残行被同轮 `:resume` 载体接住——折叠视图里轮 2 只有
  //    resume 载体一条，裸 msg/settle 行都已被折进它。
  assert.equal(st.records.filter((row) => row.round === 2 && row.kind === "message").length, 0,
    "轮 2 残行应被 :resume 载体接住，不该以裸行出现在折叠视图");
  assert.ok(st.records.some((row) => keyOf(row) === `${st.runId}:engine:round:2:resume`));
});

test("261228 golden: dangling-no-resume 钉住「无载体行的轮」原样穿过折叠视图 + 无 partOf 结清行", () => {
  const d = scenarioOf(committed, "dangling-no-resume");
  const keyOf = (row) => String(row.dedupKey ?? row.roundKey ?? "");
  // 轮 2 没有载体行（崩溃后没人续跑），但它的裸调用行与结清行**原样出现在 load() 输出**里。
  assert.ok(!d.records.some((row) => keyOf(row) === `${d.runId}:engine:round:2`),
    "轮 2 不该有载体行");
  const bare = d.records.filter((row) => row.round === 2 && row.kind === "message");
  assert.ok(bare.length >= 2, "轮 2 的裸调用行 + 结清行应原样可见");
  const settle = d.records.find((row) => keyOf(row).includes(":settle:"));
  assert.ok(settle !== undefined, "宿主追问应产出结清行");
  assert.equal(settle.partOf, undefined, "轮内无结果行 ⇒ 结清行无聚合锚，不得带 partOf");
  // 崩溃轮里 t1/t2 都没答案：结清行聚合两个 id。
  assert.ok(keyOf(settle).endsWith(":settle:2:t1+t2"));
});
