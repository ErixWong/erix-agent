// @ts-check
// issue #261130-01 —— session continuity（#568 / #589 / #598 / #640）**整包退役**的三格自证。
//
// 裁决（已定，不重新论证）：会话续接块这一整套机制全部退役。退役的**口径**不是「静默忽略」，
// 而是回到本仓对未知键的既有纪律：三个宿主旋钮在退役后都是**硬拒绝**。
//
// 三格分别钉（基点 = 退役前的 main，三格在那里全红）：
//   1. `config.continuity.handoff`（#598 的 `continuity` 组）⇒ 装配/归一化期 `TypeError`
//      `unknown config namespace: "continuity"`，不是被当成没配。
//   2. `config.folding.context.continuityMaxTokens`（#568）⇒ 已从 `CONTEXT_OPTION_NAMES`
//      白名单移除 ⇒ `collectUnknownContextOptions` 点名它，装配口发 `context_unknown_option`
//      （本仓对未知 context 子键的既有处理：报事件，不静默）。
//   3. `capabilities.hooks.continuityProvider`（#568）⇒ 构造期 `TypeError` 点名这个名字。
//
// 第 4 格钉**退役带来的行为变化**（判据 3）：`#589` 那条「带续接块的那一轮永不可折」是
// `selectFoldedRounds` 里最后一条**内容级**跳选；它随模块一起没了 ⇒ 选中集合只剩**连续前缀**
// （工作集地板是尾部偏好、`MIN_KEEP_ROUNDS` 是尾部保留，两者都不在中间留洞）。夹具刻意让
// 中间某一轮带着**退役前的旧块文本**：今天它是一段普通用户文本，没有任何豁免。
//
// 零真实 LLM（fake provider）、内存 store、不写盘、不碰真实 `~/.erix`。
import assert from "node:assert/strict";
import test from "node:test";

import { createAssemblyPort } from "../src/assembly.js";
import {
  CONTEXT_OPTION_NAMES,
  collectUnknownContextOptions,
} from "../src/assembly-validators.js";
import { selectFoldedRounds } from "../src/compact/helpers.js";
import { CAPABILITY_HOOK_NAMES } from "../src/loop/capabilities-namespace.js";
import {
  CONFIG_LEAF_BINDING,
  CONFIG_NAMESPACE_GROUPS,
  assertConfigNamespace,
} from "../src/loop/config-namespace.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { runDirect } from "./helpers/run-direct.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

const MODEL_METADATA = { contextWindowTokens: 100000, maxOutputTokens: 1024 };

function makeProvider() {
  return createFakeProvider([
    { content: [{ type: "text", text: "收尾结论" }], stopReason: "end_turn" },
  ]);
}

function makeModelConfig() {
  return { resolve: async () => ({ ...MODEL_METADATA }) };
}

// ─── 格 1：`config.continuity` 整组是未知命名空间 ────────────────────────────

test("#261130-01-1 宿主给 config.continuity.handoff ⇒ 硬拒绝（unknown config namespace，不是静默当成没配）", () => {
  // 名单侧：组和叶子都不在了（这条是第 2 句「抛」的对照物，单独红了就说明只删了一半）。
  assert.equal(
    CONFIG_NAMESPACE_GROUPS.includes("continuity"),
    false,
    `continuity 组必须已从 CONFIG_NAMESPACE_GROUPS 移除，实测：${JSON.stringify(CONFIG_NAMESPACE_GROUPS)}`,
  );
  assert.equal(
    Object.hasOwn(CONFIG_LEAF_BINDING, "continuity.handoff"),
    false,
    "绑定表里不许留着 continuity.handoff 这条死条目",
  );

  // 行为侧：给了就抛，且报错点名这个组与**当前接受的全部组**（里面没有 continuity）。
  assert.throws(
    () => assertConfigNamespace({ continuity: { handoff: "prompt" } }),
    (error) => {
      assert.ok(error instanceof TypeError, `必须是 TypeError，实测 ${error?.constructor?.name}`);
      assert.match(error.message, /unknown config namespace: "continuity"/u);
      assert.doesNotMatch(error.message, /accepted:[^)]*\bcontinuity\b/u,
        `报错里的 accepted 名单不该再含 continuity，实测：${error.message}`);
      return true;
    },
  );
  // 组在场但值形态不对（`"off"` 是个字符串而不是对象）同样抛——不能因为「值看着眼熟」就放过。
  assert.throws(() => assertConfigNamespace({ continuity: "off" }), /unknown config namespace/u);
});

// ─── 格 2：`config.folding.context.continuityMaxTokens` 按未知 context 子键处理 ──

test("#261130-01-2 宿主给 config.folding.context.continuityMaxTokens ⇒ 白名单外、按未知键点名（装配口发 context_unknown_option）", async () => {
  assert.equal(
    CONTEXT_OPTION_NAMES.includes("continuityMaxTokens"),
    false,
    `continuityMaxTokens 必须已从 CONTEXT_OPTION_NAMES 移除，实测：${JSON.stringify(CONTEXT_OPTION_NAMES)}`,
  );
  assert.deepEqual(
    collectUnknownContextOptions({ budgetTokens: 3000, keepRounds: 1, continuityMaxTokens: 1200 }),
    ["continuityMaxTokens"],
  );

  const events = [];
  const port = createAssemblyPort({
    modelConfig: makeModelConfig(),
    provider: makeProvider(),
    tools: { definitions: [], executeTool: async () => "unused" },
    session: { id: `continuity-retired-ctx-${process.pid}` },
    emit: (/** @type {string} */ type, /** @type {any} */ event) => events.push({ type, event }),
    policy: { context: { budgetTokens: 3000, keepRounds: 1, continuityMaxTokens: 1200 } },
  });
  const result = await runDirect({
    assemblyPort: port,
    initialUserMessage: "go",
    completion: false,
    maxRounds: 4,
    wrapup: false,
    stallDetection: false,
    store: createMemoryTranscriptStore(),
  });
  assert.ok(result, "run 照旧跑完（本仓对未知 context 子键的既有口径是报事件，不是让 run 失败）");
  const unknown = events.filter((entry) => entry.type === "context_unknown_option");
  assert.ok(
    unknown.length >= 1,
    `必须至少一条 context_unknown_option（静默忽略就是「配了等于没配」），实测事件：${JSON.stringify(events.map((e) => e.type))}`,
  );
  for (const entry of unknown) {
    assert.deepEqual(entry.event?.keys, ["continuityMaxTokens"],
      `事件必须点名 continuityMaxTokens，实测：${JSON.stringify(entry.event)}`);
  }
});

// ─── 格 3：`capabilities.hooks.continuityProvider` 这个名字已不存在 ───────────

test("#261130-01-3 宿主给 capabilities.hooks.continuityProvider ⇒ 构造期 TypeError 点名这个名字", () => {
  assert.equal(
    CAPABILITY_HOOK_NAMES.includes("continuityProvider"),
    false,
    `continuityProvider 必须已从 hooks 名单移除，实测：${JSON.stringify(CAPABILITY_HOOK_NAMES)}`,
  );
  assert.throws(
    () => createAssemblyPort({
      modelConfig: makeModelConfig(),
      provider: makeProvider(),
      tools: { definitions: [], executeTool: async () => "unused" },
      session: { id: `continuity-retired-hooks-${process.pid}` },
      emit: () => {},
      policy: { capabilities: { hooks: { continuityProvider: () => ({ text: "", version: 1 }) } } },
    }),
    (error) => {
      assert.ok(error instanceof TypeError, `必须是 TypeError，实测 ${error?.constructor?.name}`);
      assert.match(error.message, /continuityProvider/u);
      return true;
    },
  );
});

// ─── 格 4：折叠选择不再跳选（判据 3）────────────────────────────────────────

/**
 * 退役前引擎注进某一轮的那块文本。今天它只是一段普通用户文本：没有任何代码认得这些 marker。
 */
const OLD_CONTINUITY_TEXT = [
  "【会话续接】",
  "[contract] 夹具目标：中间那一轮当年不可折",
  "[unfinished] 夹具未完成项",
  "[evidence] verified: keepRounds 0 已实测",
].join("\n");

/** 六个「user → tool_use → tool_result」轮；index 2 那轮额外带着旧块文本。 */
/** 旧块落在**正中间**那一轮（12 轮的 index 6）：不是最老、也不是被 `keepRounds` 保护住的尾部。 */
const MIDDLE = 6;

function makeRounds() {
  const rounds = [];
  // 12 轮而不是 6：`MIN_KEEP_ROUNDS = 5` 是硬下限（`keepRounds: 0` 实际按 5 算）
  // ⇒ 6 轮时 `keepFloor = 1`，中间那一轮永远进不了可折范围，本格的前置不成立。
  for (let i = 0; i < 12; i += 1) {
    /** @type {object[]} */
    const messages = [{
      role: "user",
      content: i === MIDDLE ? `${OLD_CONTINUITY_TEXT}\nR${i} ${"u".repeat(300)}` : `R${i} ${"u".repeat(300)}`,
    }];
    if (i === MIDDLE) {
      // 旧块作为**独立的一条 user 消息**在场（当年引擎就是这么注的），且这一轮照样带 tool_result。
      messages.push({ role: "user", content: OLD_CONTINUITY_TEXT });
    }
    messages.push({
      role: "assistant",
      content: [{ type: "tool_use", id: `t${i}`, name: "read", input: { path: `/p-${i}.js` } }],
    });
    messages.push({
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: `t${i}`,
        content: [{ type: "text", text: `RES-${i} ${"r".repeat(600)}` }],
      }],
    });
    rounds.push({ messages });
  }
  return rounds;
}

test("#261130-01-4 折叠不再跳选：中间一轮带着旧续接块文本也照普通轮参与，选中集合恒为连续前缀", () => {
  const rounds = makeRounds();
  assert.ok(
    JSON.stringify(rounds[MIDDLE].messages).includes("[contract]"),
    "前置：夹具必须真把旧块文本放在中间那一轮里，否则下面的前缀断言在测空集",
  );

  // 扫一串目标 token 数：从「只折最老一轮」到「几乎全折」。每一个落点都必须是连续前缀。
  // 退役前这里会在 index 2 留一个洞（那一轮被 `roundHoldsContinuityBlock` 永久豁免）。
  let sawMiddleRoundFolded = false;
  for (let target = 200; target <= 4000; target += 200) {
    const selected = selectFoldedRounds(rounds, 0, 0, {
      targetTokens: target,
      headMessages: [],
      summaryOverheadTokens: 0,
    });
    const indexes = selected.foldedIndexes;
    assert.deepEqual(
      indexes,
      Array.from({ length: indexes.length }, (_, index) => index),
      `目标 ${target} 的选中集合必须是连续前缀（实测 ${JSON.stringify(indexes)}）——#589 的内容级豁免已随续接退役`,
    );
    if (indexes.includes(MIDDLE)) sawMiddleRoundFolded = true;
  }
  assert.ok(
    sawMiddleRoundFolded,
    "必须至少有一个目标把带旧块文本的那一轮折进去（否则「前缀」断言只是在小集合上空转）",
  );

  // 旧口径（无 target）同一条结论：折到只剩 keepRounds 轮，同样是前缀。
  const legacy = selectFoldedRounds(rounds, 2);
  assert.deepEqual(legacy.foldedIndexes, Array.from({ length: 10 }, (_, index) => index),
    `旧口径必须折最老的十轮、中间不留洞，实测 ${JSON.stringify(legacy.foldedIndexes)}`);
});
