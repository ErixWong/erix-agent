// 金样夹具生成器 + 对撞器（工单 261021「一条消息一落盘」读侧折叠层的真对照）。
//
// 用法：
//   node scripts/message-journal-golden.mjs --check      # 用**当前代码**重算，与已提交夹具比对（日常默认）
//   node scripts/message-journal-golden.mjs --write      # 用**改造前的基线代码**重写夹具（见下方方法论）
//
// ── 方法论（为什么 `--write` 绝不能在改后代码上跑）───────────────────────────────
// 折叠层（`src/store/message-rows.js`）的唯一职责是：让改造后的 `store.load()` 与改造前**逐字一致**。
// 如果夹具是拿改后代码生成、再拿同一份改后代码去比，那是**自己证明自己**——折叠层哪怕把正文
// 折乱了、折丢了，`--check` 也永远是绿的，等于什么都没钉（上一轮就错在这）。
//
// 正确做法（夹具必须由基线代码产出，已在 2ca60bc 上执行并提交了产物）：
//   git worktree add /tmp/base-<sha> 2ca60bc        # 改造前的最后一手
//   git -C <本仓库> show 2ca60bc:scripts/message-journal-golden.mjs > /tmp/base-<sha>/scripts/message-journal-golden.mjs
//   # ⚠ 必须用**基线那一版**的脚本（`git show 2ca60bc:…`）：当前脚本静态 import 了基线不存在的模块
//   #   （`cancel-user-turn.js` / `recovery-rows.js`）与三个新场景 ⇒ 直接拷当前脚本过去会在加载
//   #   `import` 时就失败（评审 P2）。基线版脚本只认识两个基线场景，正好只重写它们。
//   cd /tmp/base-<sha> && node scripts/message-journal-golden.mjs --write
//   cp /tmp/base-<sha>/test/fixtures/message-journal-golden.json <本仓库>/test/fixtures/   # 只取基线两场景
//   # 回到工作树（新场景由当前脚本的机械重放保留/重写）：
//   node scripts/message-journal-golden.mjs --check  # 改后代码的折叠输出 vs 基线夹具
//
// 「老账本原样透传」不需要另一份夹具：基线代码跑出来的账本天然没有 `kind:"message"` 行，
// 同一份夹具即同时钉住老账本路径（`test/store/message-journal-golden.test.js` 里有守卫断言
// 夹具里不得出现消息行 ⇒ 谁拿改后代码重写了夹具，测试会立刻红，防止方法论再退化）。
//
// 场景是纯 fake provider + memory store，无时钟/网络依赖；比对前统一剥掉墙钟与随机身份
// （见 VOLATILE_KEYS：`ts` / `duration` / `toolCallKey` 等），其余字段全部参与深比较。
//
// ── 扩样（issue #1249）：新场景的出处声明（方法论从「基线捕获」扩展为「基线捕获 + 机械重放」）────
// `single-run` / `crash-resume` 仍是**基线捕获**（2ca60bc 上 --write 的产物，基线可生成性守卫照旧
// 只裁决这两个条目）。新增的 `fold-summary-hygiene` / `settle-cancel-resume` / `dangling-no-resume`
// 三个场景**基线代码根本跑不出来**（2ca60bc 上 message 行、cancel、settle、recovery、折叠通道都
// 不存在），也就会被基线对撞器 --write 一把洗掉——所以它们的出处是**机械重放**：固定脚本 fake
// provider + 内存 store + 确定性 fold 策略，逐键捕获**当前引擎**的真实产出（load() 折叠视图、
// loadRawRows() 原始账本、listRecoveryRows() 恢复通道、loadFolds() 折叠通道），不手写 JSON、不
// 猜值。它们的约束是字节级可复现（capture() 连跑两次必相等，测试里钉）；而基线可生成性守卫
// （fixtureHasMessageRows）只裁决基线条目——新场景的条目**必须**含 kind:"message" 行，那正是
// message 通道的存在性断言（方向与守卫相反，故守卫必须按场景圈界，见测试注释）。
// 另：折叠指纹（foldId / fingerprint / `:fold:<fp>` 行尾）是对被折叠内容的哈希，哈希材料里含
// toolCallKey（随机身份）⇒ 同族归一化为 `sha256:<volatile-hash>`（见 normalize）；折叠行自己的
// `createdAt` 只在 `capture()` 的 `folds` 那一处逐行剥（`stripFoldClock`），**不进**递归的
// VOLATILE_KEYS（评审 P2：否则任意位置的同名字段都会被剥掉）。volatileKeys 数组与上一版一致。
// 基线两场景的字节另有 `BASELINE_FIXTURE_SHA256` 指纹钉死（评审 P1，见该常量注释）。
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runToolLoop } from "../src/loop/orchestrator.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { appendUserTurn } from "../src/store/append-user-turn.js";
import { cancelUserTurn } from "../src/store/cancel-user-turn.js";
import { createFakeProvider } from "../test/helpers/fake-provider.js";
import { createFoldStatisticalStrategy } from "../test/helpers/fold-statistical-strategy.js";

const FIXTURE_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "test", "fixtures",
  "message-journal-golden.json");

// 每次运行都会漂的键：墙钟、实测耗时、随机分配的工具调用身份键（tc_<6 hex>）。
// 内容哈希的随机派生（foldId/fingerprint/`:fold:<fp>`）不在这里处理，在 normalize() 里归一化
// （它们是哈希，不是独立字段，剥键会连形状一起丢）。
// ⚠ 折叠行的 `createdAt` **不在**这里（评审 P2）：`normalize()` 是递归的，把它放进 VOLATILE_KEYS
// 会连任意位置同名字段一起剥掉 ⇒ 别处真漂了也看不见。它只在 `capture()` 的 `folds` 那一处逐行剥
// （见 `stripFoldClock`）。
const VOLATILE_KEYS = new Set([
  "ts", "at", "updatedAt", "elapsedMs", "duration", "durationMs", "tookMs",
  "toolCallKey", "startedAt", "finishedAt",
]);

// 折叠指纹族：sha256:<24hex>。它们是对「被折叠内容」的哈希，而哈希材料含 toolCallKey（随机身份）
// ⇒ 逐次漂移，与随机身份同族；归一化成形状占位，与 dedupKey 随机段的既有处理一脉相承。
const VOLATILE_HASH_RE = /sha256:[0-9a-f]{24}/gu;
const VOLATILE_HASH_MARK = "sha256:<volatile-hash>";
const VOLATILE_HASH_KEYS = new Set(["foldId", "fingerprint", "factFingerprint"]);

/** 递归剥掉墙钟/随机身份，并把 dedupKey 里的随机段归一化。 */
export function normalize(value) {
  if (Array.isArray(value)) return value.map((item) => normalize(item));
  if (value === null || typeof value !== "object") return value;
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (VOLATILE_KEYS.has(key)) continue;
    if ((key === "dedupKey" || key === "roundKey") && typeof child === "string") {
      // appendUserTurn 无稳定 messageId 时的 dedupKey 带 Date.now()+uuid：归一化成同一形状；
      // `:fold:<fp>` 尾段与折叠指纹同族（见 VOLATILE_HASH_RE 注释），同路归一化。
      out[key] = child
        .replace(/:\d{13}:[0-9a-f-]{36}$/u, ":<volatile>")
        .replace(VOLATILE_HASH_RE, VOLATILE_HASH_MARK)
        .replace(/:(fold):[0-9a-f]{24}$/u, ":$1:<volatile-hash>");
      continue;
    }
    if (VOLATILE_HASH_KEYS.has(key) && typeof child === "string") {
      out[key] = child.replace(VOLATILE_HASH_RE, VOLATILE_HASH_MARK);
      continue;
    }
    out[key] = normalize(child);
  }
  return out;
}

const text = (v) => ({ type: "text", text: v });
const toolUse = (id) => ({ type: "tool_use", id, name: "work", input: { step: id } });
const toolTurn = (...ids) => ({ content: ids.map((id) => toolUse(id)), stopReason: "tool_use" });
const textToolTurn = (t, ...ids) => ({ content: [text(t), ...ids.map((id) => toolUse(id))], stopReason: "tool_use" });
const endTurn = (v) => ({ content: [text(v)], stopReason: "end_turn" });
const judgeJson = (decision) => ({ content: [text(JSON.stringify(decision))], stopReason: "end_turn" });
const judgeNotDone = (reason) => judgeJson({
  done: false, confidence: 0.6, reason, evidence: "本地证据", direction: "on_track",
});
const judgeDone = () => judgeJson({
  done: true, confidence: 0.95, reason: "已达成", evidence: "本地证据", direction: "on_track",
});

const TOOLS = [{ name: "work", replay: "safe", inputSchema: { type: "object" } }];
const BASE = {
  tools: TOOLS,
  // #498 S3（`run` 片 A13）：顶层 `stallDetection` 已退役，家是 `config.run.stallDetection`
  // （展开相写回 `effectiveOptions.stallDetection`，引擎读侧不变）。本脚本是**观察脚本**：
  // 只改拼写，观察逻辑与金样字节都一字未改（`false` 仍是 `false`）。
  // #498 S3 A18：`wrapup` 同样退役（家 `config.input.wrapup`）——同一个 `config` 容器里并进
  // `input`，观察逻辑与金样字节照旧一字未改。
  // #498 S3 A23b：`completion` 的扁平写法退役（家 `config.run.completion`），并进**同一个**
  // `run` 组——本脚本是**观察脚本**：只改拼写，观察逻辑与金样字节都一字未改（`false` 仍是 `false`）。
  config: { input: { wrapup: false }, run: { stallDetection: false, completion: false } },
  executeTool: async ({ id }) => `done-${id}`,
};

// The committed golden pins the legacy fallback-row shape; #843's capability-bearing path has its own tests.
function createRecordFallbackStore() {
  const {
    saveRunState: _saveRunState,
    loadRunState: _loadRunState,
    ...store
  } = createMemoryTranscriptStore();
  return store;
}

/** 场景 1：单段跑完——并行工具结果、judge nudge、finalGuard revise、终稿。 */
export async function scenarioSingleRun() {
  const store = createRecordFallbackStore();
  const provider = createFakeProvider([
    toolTurn("a1", "a2"),
    endTurn("第二段正文"),
    toolTurn("a3"),
    endTurn("第一版终稿"),
    endTurn("第二版终稿"),
  ]);
  let guardCalls = 0;
  const result = await runToolLoop({
    ...BASE,
    store,
    // 并进**同一个** `config` 容器：写第二个 `config` 键会让 BASE 里的 `run.stallDetection` 静默消失。
    // #498 S3 A20: `runId` 也退役了扁平写法（家 `config.run.runId`），同样并进这棵树。
    // #498 S3 A21: `maxRounds` 同样退役（家 `config.run.maxRounds`）——本脚本是**观察脚本**，
    // 只改拼写，观察逻辑与金样字节都一字未改。
    config: {
      ...BASE.config,
      input: { ...BASE.config.input, initialUserMessage: "金样任务" },
      // #530: `reflection` 退役扁平写法 —— 数据半边并进**同一棵** `run` 子树，评估器走端口位。
      // 本脚本是**观察脚本**（金样的生产者）：只改拼写，观察逻辑与金样字节一字未改。
      run: {
        ...BASE.config.run,
        runId: "golden-single",
        maxRounds: 8,
        reflection: { enabled: true, roundJudge: true, judgeIntercept: false },
      },
    },
    provider,
    finalGuard: async () => {
      guardCalls += 1;
      return guardCalls === 1
        ? { action: "revise", message: "请补充证据后再收口" }
        : { action: "accept" };
    },
    capabilities: {
      ports: { judgeProvider: createFakeProvider([judgeNotDone("还差证据"), judgeDone(), judgeDone()]) },
    },
  });
  return { store, runId: "golden-single", termination: result.termination.reason, rounds: result.rounds };
}

/** 场景 2：崩溃 → 宿主追问 → resume（覆盖 :resume 载体、种子行、快照恢复）。 */
export async function scenarioCrashResume() {
  const store = createRecordFallbackStore();
  const runId = "golden-resume";
  const first = createFakeProvider([
    toolTurn("a1"),
    endTurn("第一段正文"),
    toolTurn("a2"),
    { throw: new Error("golden crash after tool a2") },
  ]);
  let thrown = "";
  try {
    await runToolLoop({
      ...BASE, store,
      // #498 S3 A20: `runId` 的家是 `config.run.runId`（与下面的种子并进同一棵树）。
      // #498 S3 A21: `maxRounds` 的家是 `config.run.maxRounds`（同上）。
      config: {
        ...BASE.config,
        input: { ...BASE.config.input, initialUserMessage: "金样任务" },
        run: {
          ...BASE.config.run,
          runId,
          maxRounds: 8,
          // #530: 数据半边进规位（拼写搬家，观察逻辑不动）。
          reflection: { enabled: true, roundJudge: true, judgeIntercept: false },
        },
      },
      provider: first,
      capabilities: {
        ports: { judgeProvider: createFakeProvider([judgeNotDone("还没完"), judgeNotDone("还没完"), judgeDone()]) },
      },
    });
  } catch (error) {
    thrown = error?.message ?? String(error);
  }
  await appendUserTurn(store, { key: runId, text: "追问：还剩什么没做？", messageId: "host-followup-1" });
  const resumed = createFakeProvider([toolTurn("a3"), endTurn("恢复后的终稿")]);
  const result = await runToolLoop({
    // #498 S3 A19: `resume` left the top-level allowlist; home `config.run.resume`. This script is an
    // **observation** producer (the golden fixture's generator): only the spelling moves.
    // #498 S3 A21: `maxRounds` home is `config.run.maxRounds` — merged into the **same** `run` group.
    ...BASE, store,
    config: {
      ...BASE.config,
      run: {
        ...BASE.config.run,
        resume: true,
        runId,
        maxRounds: 8,
        // #530: 同上——拼写搬家，观察逻辑不动。
        reflection: { enabled: true, roundJudge: true, judgeIntercept: false },
      },
    },
    provider: resumed,
    capabilities: { ports: { judgeProvider: createFakeProvider([judgeDone()]) } },
  });
  return {
    store,
    runId,
    thrown,
    termination: result.termination.reason,
    rounds: result.rounds,
    resumedModelMessages: normalize(resumed.requests.at(-1)?.messages ?? []),
  };
}

/**
 * 场景 3（issue #1249，**机械重放**，基线跑不出）：折叠全链 + 真 summary + 超限输出归档。
 * 确定性 fold 策略（test/helpers/fold-statistical-strategy.js，无 LLM）+ 预算调到一个恰能装下
 * 折叠块的额度（避免 CANNOT_FIT 降级路径的噪声），产出：载体行上的 folded/foldedRoundRange/
 * foldedFacts/foldedPayloadMeta、`:fold:<fp>` 事实行、折叠通道快照（loadFolds）、compactionStats、
 * 超限工具输出的 toolOutputs，以及从 <erix-summary> 标记解析出的**真** summary 对象（非 "missing"）。
 */
export async function scenarioFoldSummaryHygiene() {
  const store = createRecordFallbackStore();
  const runId = "golden-fold";
  const para = (n) => `第${n}段：` + "金样折叠场景的确定性正文。".repeat(26);
  const result = await runToolLoop({
    ...BASE, store,
    // big1 的输出超过 outputHygiene.limit ⇒ 结果行上是「开头 + 桩」，全文不保留（issue #1266 D2
    // 起轮记录上不再有全文归档键；旧文案在这一格写的是「载体行上出现 toolOutputs」）。
    executeTool: async ({ id }) => (id === "big1" ? `超限输出-${id}-` + "z".repeat(300) : `done-${id}`),
    // 观察者噪声兜底：折叠通道的诊断若在未来版本变响，不让它污染测试输出（金样不捕事件）。
    onObserverError: () => {},
    config: {
      ...BASE.config,
      input: { ...BASE.config.input, initialUserMessage: "金样折叠任务" },
      run: { ...BASE.config.run, runId, maxRounds: 8, outputHygiene: { limit: 200 } },
      folding: { context: { budgetTokens: 1600, keepRounds: 2 } },
    },
    capabilities: { ports: { strategy: createFoldStatisticalStrategy() } },
    provider: createFakeProvider([
      textToolTurn(para(1), "big1"),
      textToolTurn(para(2), "b2"),
      textToolTurn(para(3), "b3"),
      textToolTurn(para(4), "b4"),
      endTurn(`${para(5)} <erix-summary>{"action":"收尾","note":"金样真 summary"}</erix-summary>`),
    ]),
  });
  return {
    store, runId,
    termination: result.termination.reason,
    rounds: result.rounds,
    rawRows: await store.loadRawRows(runId),
    folds: await store.loadFolds(runId),
  };
}

/**
 * 场景 4（issue #1249，**机械重放**）：工具执行中崩溃 → 宿主结清 → 追问 + 撤回 → resume。
 * 一次跑齐：t1 结果行一次瞬时落盘失败（recovery 通道的 tool-result-unledgered 兜底行）、t2 执行中
 * abort（轮 2 只有调用行，无结果行）、appendUserTurn 产出**无 partOf** 的结清行（t1+t2 都无账）、
 * 宿主 `:input:` 行夹在结果行与后续调用行之间、cancelUserTurn 的 `:cancel:` 标记行与投影后的
 * cancelled:true，最后 resume：同轮混排的 `:resume` 载体行 + 恢复告示（被 #404 豁免剥除、census
 * 钉数），并捕获恢复段最后一次请求的 wire 视图（cancelled 行不得出现在模型上下文）。
 * （issue #1250 删掉了 partial 通道：这里不再手工补 `partial-text` 恢复行。）
 */
export async function scenarioSettleCancelResume() {
  const store = createRecordFallbackStore();
  const runId = "golden-settle";
  const ac = new AbortController();
  let hiccup = false;
  const hiccuper = {
    ...store,
    async appendRound(key, record) {
      const hasT1Result = (record?.messages ?? []).some((message) => (message?.content ?? [])
        .some((block) => block?.type === "tool_result" && block?.tool_use_id === "t1"));
      if (!hiccup && hasT1Result) {
        hiccup = true;
        throw new Error("golden transient result-row failure");
      }
      return store.appendRound(key, record);
    },
  };
  let thrown = "";
  try {
    await runToolLoop({
      ...BASE, store: hiccuper, signal: ac.signal,
      executeTool: async ({ id }) => {
        if (id === "t2") {
          ac.abort(new Error("golden abort mid-t2"));
          await new Promise((resolve) => { setTimeout(resolve, 5); });
        }
        return `done-${id}`;
      },
      config: {
        ...BASE.config,
        input: { ...BASE.config.input, initialUserMessage: "金样任务" },
        run: { ...BASE.config.run, runId, maxRounds: 8 },
      },
      provider: createFakeProvider([
        toolTurn("a1"), toolTurn("t1", "t2"), endTurn("不该到达"),
      ]),
    });
  } catch (error) {
    thrown = error?.message ?? String(error);
  }
  await appendUserTurn(store, { key: runId, text: "追问：t2 后来怎么样了？", messageId: "host-q1" });
  await appendUserTurn(store, { key: runId, text: "这句被撤回", messageId: "host-q2" });
  await cancelUserTurn(store, { key: runId, messageId: "host-q2" });
  const resumed = createFakeProvider([toolTurn("r1"), endTurn("恢复后的终稿")]);
  const result = await runToolLoop({
    ...BASE, store,
    config: {
      ...BASE.config,
      run: { ...BASE.config.run, resume: true, runId, maxRounds: 8 },
    },
    provider: resumed,
  });
  return {
    store, runId, thrown,
    termination: result.termination.reason,
    rounds: result.rounds,
    resumedModelMessages: normalize(resumed.requests.at(-1)?.messages ?? []),
    rawRows: await store.loadRawRows(runId),
    recoveryRows: await store.listRecoveryRows(runId),
  };
}

/**
 * 场景 5（issue #1249，**机械重放**）：崩溃后**不续跑**——最终账本里留着一个无载体行的轮。
 * 轮 2 在首个工具执行中就 abort：账本里只有该轮的裸调用行（kind:"message"），无载体行；
 * appendUserTurn 产出无 partOf 的结清行（kind:"message"）+ 宿主 `:input:` 行。折叠视图里这些行
 * 因无载体可折而**原样出现在 load() 输出**——这是前四个场景都给不出的形状（它们的崩溃轮次最后
 * 都被 `:resume` 载体接住）。rounds 取自账本实据（最大轮号），不手写。
 */
export async function scenarioDanglingNoResume() {
  const store = createRecordFallbackStore();
  const runId = "golden-dangling";
  const ac = new AbortController();
  let thrown = "";
  try {
    await runToolLoop({
      ...BASE, store, signal: ac.signal,
      executeTool: async ({ id }) => {
        if (id === "t1") {
          ac.abort(new Error("golden abort mid-t1"));
          await new Promise((resolve) => { setTimeout(resolve, 5); });
        }
        return `done-${id}`;
      },
      config: {
        ...BASE.config,
        input: { ...BASE.config.input, initialUserMessage: "金样任务" },
        run: { ...BASE.config.run, runId, maxRounds: 8 },
      },
      provider: createFakeProvider([
        toolTurn("a1"), toolTurn("t1", "t2"), endTurn("不该到达"),
      ]),
    });
  } catch (error) {
    thrown = error?.message ?? String(error);
  }
  await appendUserTurn(store, { key: runId, text: "追问：刚才那两个工具呢？", messageId: "host-q1" });
  const rows = await store.load(runId);
  const rounds = rows.reduce((max, row) => Math.max(max, Number.isInteger(row?.round) ? row.round : 0), 0);
  return {
    store, runId, thrown,
    termination: "aborted",
    rounds,
    rawRows: await store.loadRawRows(runId),
  };
}

const SCENARIOS = [
  { name: "single-run", run: scenarioSingleRun },
  { name: "crash-resume", run: scenarioCrashResume },
  { name: "fold-summary-hygiene", run: scenarioFoldSummaryHygiene },
  { name: "settle-cancel-resume", run: scenarioSettleCancelResume },
  { name: "dangling-no-resume", run: scenarioDanglingNoResume },
];

/** 基线可生成性守卫只裁决这两个条目（其余条目是 #1249 的机械重放，基线跑不出，见文件头）。 */
export const BASELINE_SCENARIO_NAMES = Object.freeze(["single-run", "crash-resume"]);
export const NEW_SCENARIO_NAMES = Object.freeze(["fold-summary-hygiene", "settle-cancel-resume",
  "dangling-no-resume"]);

/** 基线提交：夹具必须在它上面 `--write` 生成（口径见文件头「方法论」）。 */
export const BASELINE_COMMIT = "2ca60bc";

/** issue #404（工单 BB「复活赛告示」）的**豁免**：恢复告示是基线代码**不可能产出**的新事实
 *  （`2ca60bc` 上根本没有这条注入），所以它没法出现在基线夹具里，也不该让「折叠层逐字一致」这条
 *  对照判据变红。这里把它从**捕获侧**逐条剥掉，并把剥掉的条数交回去由测试断言——
 *  多剥一条就等于这条豁免在替别的漂移打掩护，少剥一条说明槽位名变了（两条都会当场红）。
 *
 *  剥三处：账本里的 `…:control:resume-notice:<fp>` 行、它的正文（`messagesFlat` 由 records 派生，
 *  剥行即剥正文）、以及恢复那次请求里的那条消息（`resumedModelMessages`）。
 *  告示自己的行为锚在 `test/loop-resume-notice.test.js`，不靠这份金样。 */
const RESUME_NOTICE_ROW = /:engine:round:\d+:control:resume-notice:/u;
export const RESUME_NOTICE_MARKER = "【恢复运行】";

function isResumeNoticeMessage(message) {
  return message?.meta?.source === "judge-control"
    && (Array.isArray(message?.content) ? message.content : [])
      .some((block) => typeof block?.text === "string" && block.text.includes(RESUME_NOTICE_MARKER));
}

/** @returns {number} 本次真的剥掉了几条（行 + 请求消息各算一条） */
function stripResumeNotice(scenario) {
  let stripped = 0;
  const before = scenario.records.length;
  scenario.records = scenario.records.filter((record) => {
    const key = String(record?.dedupKey ?? record?.roundKey ?? "");
    if (!RESUME_NOTICE_ROW.test(key)) return true;
    stripped += 1;
    return false;
  });
  if (scenario.records.length !== before) scenario.messagesFlat = null; // 由下面重算
  if (scenario.resumedModelMessages !== undefined) {
    const kept = scenario.resumedModelMessages.filter((message) => {
      if (!isResumeNoticeMessage(message)) return true;
      stripped += 1;
      return false;
    });
    scenario.resumedModelMessages = kept;
  }
  return stripped;
}

/** 每次 `capture()` 都会重填：`[{ name, stripped }]` —— 那条豁免剥掉了几条（0 = 该场景没有告示）。
 *  由 `test/store/message-journal-golden.test.js` 断言，防止豁免面悄悄变大。 */
export const resumeNoticeCensus = [];

/**
 * issue #438：轮记录上两个**新增**分账键——`usage`（本轮全部响应累计）与 `engineUsage`（本轮
 * 引擎自发起的调用）。基线 `2ca60bc` 上不可能产出它们（那个版本连 `record.usage` 都没有），
 * 而金样的职责是「折叠层把基线账本读成同一个形状」⇒ 与 #404 的恢复告示同口径：**捕获侧逐条剥掉**，
 * 再用下面的 census 把**豁免面**钉住（哪几条轮记录带了它们、各剥了几个键）。
 * 注意只剥轮记录**顶层**这两个键：`record.response.usage` 是历史形状，一个字都不许动。
 */
const ADDITIVE_USAGE_KEYS = ["usage", "engineUsage", "usageReported"];
// issue #1259（PR #1260 第二轮第 3 条）加进第三个键 `usageReported`：写侧把内存态 `roundSawUsage`
// （任一响应回报过 usage 就置真）落进轮记录，让「较早响应回报 0 输出、末次响应没回报」那一形
// 在账本里可与「从没回报 usage」区分（续跑重算逐轮输出账的唯一真相来源，2-d 删快照后只剩它）。
// 基线 `2ca60bc` 同样产不出这个键 ⇒ 走 #438 那条既有的豁免通道（只剥引擎轮记录顶层，census 钉住）。

/**
 * issue #742 切片 A：轮记录上又一个**新增**键——`runStateMeta`（那份 run-state 副本的体积账
 * `{ bytes, capBytes, truncated }`）。基线 `2ca60bc` 上同样不可能产出它，所以走与 #438 **同一条**
 * 豁免通道：只对「看得出是引擎轮记录」的行剥（`looksLikeEngineRoundRecord`），剥什么由下面的
 * census 逐条钉住。**它不是宿主写的**：宿主的 store 自己往行上放的 `runStateMeta` 不会被剥
 * （准入判据不过）⇒ 与基线夹具对不上 ⇒ 当场红。
 */
// issue #1261（store v2 阶段 2-d）：轮记录不再写 `runStateMeta`，豁免清单随之清空。
const ADDITIVE_RUN_STATE_META_KEYS = [];

/** 一条豁免通道、两份名单：#438 的分账键 + #742 的体积账（各自的语义由各自的注释负责）。 */
const ADDITIVE_ROUND_RECORD_KEYS = [...ADDITIVE_USAGE_KEYS, ...ADDITIVE_RUN_STATE_META_KEYS];

/** 引擎轮记录的身份形态（`<runId>:engine:round:<n>`，含 `:seed` / `:control:*` 这些后缀行）。 */
const ENGINE_ROUND_ROW = /:engine:round:\d+(?::|$)/u;

/**
 * 「这条记录看起来像引擎轮记录吗」——剥键的**准入判据**，不是摆设：
 *   · 轮记录一定带 `response`（`record.response` 是它的历史字段），或
 *   · 它的身份键是 `…:engine:round:<n>` 形态。
 * 收紧到这两条的理由（评审退回项）：原来的实现是对**任意**记录无脑 `delete usage`，于是宿主将来
 * 自己写的、**真带 `usage`** 的行（例如 `…:input:<id>` 这类宿主自写行）会被无声吞掉——金样照样绿，
 * 而宿主的账被悄悄改掉了。收紧后那种行会留在捕获结果里，与基线夹具对不上 ⇒ 当场红。
 * 注意只剥轮记录**顶层**这两个键：`record.response.usage` 是历史形状，一个字都不许动。
 */
function looksLikeEngineRoundRecord(record) {
  if (Object.hasOwn(record, "response")) return true;
  const key = String(record?.dedupKey ?? record?.roundKey ?? "");
  return ENGINE_ROUND_ROW.test(key);
}

/**
 * 每次 `capture()` 都会重填：`[{ name, detail: [{ round, keys }] }]` —— **逐条**记下
 * 「哪一轮剥掉了哪几个新增分账键」。只记总数是不够的（评审实测：把 `engineUsage` 从 round 2
 * 挪到 round 3，总数一模一样 ⇒ 照样绿），逐条明细才钉得住**归属**。
 */
export const additiveUsageCensus = [];

/** @returns {Array<{round: number|undefined, keys: string[]}>} 本次真的剥掉了哪些键（逐条） */
function stripAdditiveUsageKeys(scenario) {
  const detail = [];
  for (const record of scenario.records) {
    if (record === null || typeof record !== "object") continue;
    if (!looksLikeEngineRoundRecord(record)) continue;
    const keys = ADDITIVE_ROUND_RECORD_KEYS.filter((key) => Object.hasOwn(record, key));
    if (keys.length === 0) continue;
    for (const key of keys) delete record[key];
    detail.push({ round: record.round, keys });
  }
  return detail;
}

/**
 * issue #1284：轮记录上的 `foldedFacts` **已停写** ⇒ 捕获侧（现实现）出现的这一格是 `store.load()`
 * 的**读侧投影**现场拼的（只含 folds 十二列能导出的那几键），而夹具里那份是当年引擎真写的完整旧形状
 * （多 `source`/`origin`/`strategy`/`fingerprint`/`increment`/`toolCalls`）。两边都剥才能对拍，
 * 剥什么由 `projectedFoldFactsCensus` 逐条交出；「投影有没有拼出同一份替代物正文」另由
 * `projectedFoldFactsTexts` 交给 golden 用例逐字钉住（否则两边一剥就把回归力剥没了）。
 */
export const projectedFoldFactsCensus = [];
/** @type {Array<{name: string, channel: string, round: number|undefined, text: string}>} */
export const projectedFoldFactsTexts = [];

function stripProjectedFoldFacts(scenario) {
  const detail = [];
  for (const channel of ["records", "rawRows"]) {
    for (const record of scenario[channel] ?? []) {
      if (record === null || typeof record !== "object" || Array.isArray(record)) continue;
      if (!looksLikeEngineRoundRecord(record)) continue;
      if (!Object.hasOwn(record, "foldedFacts")) continue;
      const fact = record.foldedFacts;
      if (fact !== null && typeof fact === "object" && typeof fact.text === "string") {
        projectedFoldFactsTexts.push({ name: scenario.name, channel, round: record.round, text: fact.text });
      }
      delete record.foldedFacts;
      detail.push({ channel, round: record.round, keys: ["foldedFacts"] });
    }
  }
  return detail;
}

/** 折叠行自己的墙钟 `createdAt`（口径同 `src/store/folds.js` 的 volatile 清单）：**只在折叠行上剥**，
 *  不放进递归的 VOLATILE_KEYS（评审 P2：那样会剥掉任意位置的同名字段，把别处的漂移也一起盖住）。 */
function stripFoldClock(rows) {
  if (!Array.isArray(rows)) return rows;
  return rows.map((row) => {
    if (row === null || typeof row !== "object" || Array.isArray(row)) return row;
    const { createdAt: _createdAt, ...rest } = row;
    return rest;
  });
}

/** 跑全部场景，产出可提交的夹具对象。 */
export async function capture() {
  resumeNoticeCensus.length = 0;
  additiveUsageCensus.length = 0;
  projectedFoldFactsCensus.length = 0;
  projectedFoldFactsTexts.length = 0;
  const scenarios = [];
  for (const scenario of SCENARIOS) {
    const outcome = await scenario.run();
    const records = await outcome.store.load(outcome.runId);
    const entry = {
      name: scenario.name,
      runId: outcome.runId,
      termination: outcome.termination,
      rounds: outcome.rounds,
      ...(outcome.thrown === undefined ? {} : { thrown: outcome.thrown }),
      ...(outcome.resumedModelMessages === undefined
        ? {}
        : { resumedModelMessages: outcome.resumedModelMessages }),
      // #1249 新场景的多通道快照：原始账本 / 恢复通道 / 折叠通道。只对声明了这些视图的场景出现，
      // 基线条目的字节一字不改。rawRows 不参与 #438/#742 豁免剥键（那是「折叠视图对基线」的口径），
      // 它钉的正是「当前引擎往账本上原样写了什么」。
      ...(outcome.rawRows === undefined ? {} : { rawRows: normalize(outcome.rawRows) }),
      ...(outcome.recoveryRows === undefined ? {} : { recoveryRows: normalize(outcome.recoveryRows) }),
      ...(outcome.folds === undefined ? {} : { folds: normalize(stripFoldClock(outcome.folds)) }),
      records: normalize(records),
      // 模型可见正文序列（折叠层的第一判据：这条序列不得因存储改造而改变）
      messagesFlat: null,
    };
    resumeNoticeCensus.push({ name: scenario.name, stripped: stripResumeNotice(entry) });
    additiveUsageCensus.push({ name: scenario.name, detail: stripAdditiveUsageKeys(entry) });
    projectedFoldFactsCensus.push({ name: scenario.name, detail: stripProjectedFoldFacts(entry) });
    entry.messagesFlat = normalize(entry.records.flatMap((record) => record.messages ?? []));
    scenarios.push(entry);
  }
  return { generator: "scripts/message-journal-golden.mjs", volatileKeys: [...VOLATILE_KEYS], scenarios };
}

const diffLines = (left, right, path = "$", out = []) => {
  if (left === right) return out;
  const leftType = Array.isArray(left) ? "array" : typeof left;
  const rightType = Array.isArray(right) ? "array" : typeof right;
  if (leftType !== rightType || left === null || right === null) {
    out.push(`${path}: ${JSON.stringify(left)} → ${JSON.stringify(right)}`);
    return out;
  }
  if (leftType === "array") {
    if (left.length !== right.length) {
      out.push(`${path}.length: ${String(left.length)} → ${String(right.length)}`);
    }
    for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
      diffLines(left[index], right[index], `${path}[${String(index)}]`, out);
    }
    return out;
  }
  if (leftType === "object") {
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      if (!Object.hasOwn(left, key)) out.push(`${path}.${key}: <missing> → ${JSON.stringify(right[key])}`);
      else if (!Object.hasOwn(right, key)) out.push(`${path}.${key}: ${JSON.stringify(left[key])} → <missing>`);
      else diffLines(left[key], right[key], `${path}.${key}`, out);
    }
    return out;
  }
  out.push(`${path}: ${JSON.stringify(left)} → ${JSON.stringify(right)}`);
  return out;
};

export { diffLines, FIXTURE_PATH as FIXTURE };

/** 读已提交的基线夹具。 */
export async function readFixture() {
  return JSON.parse(await readFile(FIXTURE_PATH, "utf8"));
}

/** 夹具是否出自**改造前的基线代码**：基线不会写 `kind:"message"` 行（写侧尚未落地）。
 * 拿改后代码 `--write` 过的夹具会在这里被抓住，防止「自己证明自己」的退化。
 * issue #1249 后按场景圈界：只裁决**基线条目**（`BASELINE_SCENARIO_NAMES`）——新场景条目本来就
 * 必须含消息行（message 通道的存在性断言，方向与守卫相反），混进来会把守卫误杀。 */
export function fixtureHasMessageRows(fixture) {
  return (fixture?.scenarios ?? [])
    .filter((scenario) => BASELINE_SCENARIO_NAMES.includes(scenario.name))
    .some((scenario) => (scenario.records ?? [])
      .some((record) => record?.kind === "message"));
}

/**
 * 基线两场景条目的**字节指纹**（sha256 over `JSON.stringify` 的那两个条目，按文件顺序）。
 *
 * 为什么还要这一道（评审 P1）：`fixtureHasMessageRows` 只查 `records` 里有没有 `kind:"message"`
 * 行 —— 而折叠层落地后 `load()` 会把消息行折进载体行，**当前代码重写基线场景时 `records` 里根本
 * 看不到 kind:"message"** ⇒ 那道守卫是瞎的（拿当前代码 `--write` 能把基线两场景洗掉而守卫不红）。
 * 字节指纹补这个洞：拿当前代码 `--write` 会改掉基线条目的字节（键序/字段），指纹立刻对不上。
 * 要改基线条目 = 一次**有意的**机械重放：同时改这个常量，并在测试注释里写明是哪次重放。
 */
export const BASELINE_FIXTURE_SHA256 = "524664da9a44bc0efafc1e479de74eee037edf91c375b5e41376647d888a974c";

export function baselineFingerprintOf(fixture) {
  const entries = (fixture?.scenarios ?? [])
    .filter((scenario) => BASELINE_SCENARIO_NAMES.includes(scenario?.name));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href;
if (!invokedDirectly) {
  // 被测试 import：只导出函数，不跑 CLI。
} else {
const mode = process.argv.includes("--write") ? "write" : process.argv.includes("--check") ? "check" : "";
if (mode === "") {
  console.log("用法：node scripts/message-journal-golden.mjs --write|--check（--write 必须在基线提交上跑，见文件头）");
} else {
  const captured = await capture();
  if (mode === "write") {
    await mkdir(dirname(FIXTURE_PATH), { recursive: true });
    await writeFile(FIXTURE_PATH, `${JSON.stringify(captured, null, 2)}\n`, "utf8");
    console.log(`金样夹具已写入 ${FIXTURE_PATH}（场景 ${String(captured.scenarios.length)} 个）`);
    for (const scenario of captured.scenarios) {
      console.log(`  · ${scenario.name}: 行数 ${String(scenario.records.length)}`
        + ` 正文条数 ${String(scenario.messagesFlat.length)} termination=${String(scenario.termination)}`);
    }
  } else {
    const committed = await readFixture();
    if (fixtureHasMessageRows(committed)) {
      console.log("金样比对：夹具里出现了 kind:\"message\" 行 ⇒ 夹具不是基线代码产出的，"
        + `请在 ${BASELINE_COMMIT} 上重新 --write（见脚本头「方法论」）`);
      process.exitCode = 1;
    }
    if (baselineFingerprintOf(committed) !== BASELINE_FIXTURE_SHA256) {
      console.log("金样比对：基线两场景的字节指纹对不上（拿改后代码 --write 会改掉它们的键序/字段）"
        + " ⇒ 夹具的基线出处不成立；请在基线提交上重新 --write（见脚本头「方法论」）");
      process.exitCode = 1;
    }
    const differences = diffLines(committed, captured, "$");
    if (differences.length === 0) {
      console.log("金样比对：与基线夹具逐字一致 ✅（改前/改后宿主读到的形状相同）");
    } else {
      console.log(`金样比对：${String(differences.length)} 处差异（前 40 条）`);
      for (const line of differences.slice(0, 40)) console.log(`  ${line}`);
      process.exitCode = 1;
    }
  }
}
}
