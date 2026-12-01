// issue 261201-07 判据 A-D：拆轮取代机械兜底与安全层截断。
import { test } from "node:test";
import assert from "node:assert/strict";

// ── 判据 A：createSlidingWindowStrategy 不再从 src/ 任何模块导出 ──
test("判据A：createSlidingWindowStrategy 已从 src/index.js 移除", async () => {
  const mod = await import("../../src/index.js");
  assert.equal(
    mod.createSlidingWindowStrategy,
    undefined,
    "src/index.js 不得再导出 createSlidingWindowStrategy",
  );
});

test("判据A2：import sliding-window.js 抛 ERR_MODULE_NOT_FOUND", async () => {
  await assert.rejects(
    () => import("../../src/compact/sliding-window.js"),
    (err) => err.code === "ERR_MODULE_NOT_FOUND" || err.code === "ENOENT",
  );
});

// ── 判据 B：safeTruncateMessages 不再存在 ──
test("判据B：safeTruncateMessages 已从 budget.js 移除", async () => {
  const budget = await import("../../src/loop/budget.js");
  assert.equal(
    budget.safeTruncateMessages,
    undefined,
    "src/loop/budget.js 不得再导出 safeTruncateMessages",
  );
});

// ── 判据 C：单轮超大时引擎拆轮而不是丢消息 ──
test("判据C：拆轮后尾部内容仍在且 foldedPayload 有被折掉的部分", async () => {
  const { splitRoundForBudget } = await import("../../src/compact/split-round.js");

  // 构造多条消息使保留区有多个事务（无 tool_use 的消息各自独立事务）
  // head = 第一条 user（被 groupIntoRounds 吃进 head）
  // rounds = 后续消息，各自一轮
  const bigText = "HEADSENTINEL甲轮正文" + "这是大量文本内容用于测试拆轮逻辑是否正常工作。".repeat(100);
  const midText = "MIDSENTINEL乙轮正文" + "中间那一段也不能静默消失。".repeat(60);
  const messages = [
    { role: "user", content: "任务开始" },
    { role: "assistant", content: [{ type: "text", text: bigText }] },
    { role: "user", content: midText },
    { role: "assistant", content: [{ type: "text", text: bigText }] },
    { role: "user", content: "TAILSENTINEL尾部哨兵：最后的消息必须保留" },
  ];

  const budgetTokens = 500;
  const result = await splitRoundForBudget({
    messages,
    budgetTokens,
    keepRatio: 0.5,
    summarizer: async () => "拆轮摘要内容",
  });

  assert.ok(result !== null, "拆轮应返回结果（不是 null）");

  // 尾部内容仍在：拆后 messages 的最后一条必须含尾部哨兵
  const lastMsg = result.messages[result.messages.length - 1];
  const lastText = typeof lastMsg.content === "string"
    ? lastMsg.content
    : (lastMsg.content?.[0]?.text ?? JSON.stringify(lastMsg.content));
  assert.ok(
    lastText.includes("最后") || lastText.includes("保留") || lastText.includes("尾部"),
    "尾部消息必须保留",
  );

  // 判据强化（copilot 复审 #1044）：**断具体内容**，不再只断 `length > 0`——
  // 被折掉的那段正文（哨兵）必须真的在 `foldedPayload` 里，且**不在** `messages` 里。
  const foldedText = JSON.stringify(result.foldedPayload);
  for (const sentinel of ["HEADSENTINEL甲轮正文", "MIDSENTINEL乙轮正文"]) {
    assert.ok(
      foldedText.includes(sentinel),
      `被折掉的正文哨兵必须在 foldedPayload 里（实际缺：${sentinel}）`,
    );
    assert.ok(
      !JSON.stringify(result.messages).includes(sentinel),
      `被折掉的哨兵不许还在 messages 里：${sentinel}`,
    );
  }
  // 尾部哨兵反过来：在 messages、不在 foldedPayload。
  assert.ok(
    !foldedText.includes("TAILSENTINEL尾部哨兵"),
    "保留区的尾部哨兵不许出现在 foldedPayload 里",
  );
});

// ── 判据 D：拆轮后 tokensAfter ≤ budgetTokens（能装下就该装下）──
test("判据D：拆轮后 tokensAfter ≤ budgetTokens", async () => {
  const { splitRoundForBudget } = await import("../../src/compact/split-round.js");
  const { estimateMessageTokens } = await import("../../src/tokens.js");

  const bigText = "大量内容文本测试拆轮后能否装进预算。".repeat(100);
  const smallText = "小内容";
  const messages = [
    { role: "user", content: "任务" },
    { role: "assistant", content: [{ type: "text", text: bigText }] },
    { role: "user", content: [{ type: "text", text: bigText }] },
    { role: "assistant", content: [{ type: "text", text: smallText }] },
  ];

  const budgetTokens = 600;
  const result = await splitRoundForBudget({
    messages,
    budgetTokens,
    keepRatio: 0.5,
    summarizer: async () => "摘要",
  });

  assert.ok(result !== null, "应成功拆轮");

  const actualTokens = estimateMessageTokens(result.messages);
  assert.ok(
    actualTokens <= budgetTokens,
    `拆轮后实际 tokens=${actualTokens} 应 ≤ budget=${budgetTokens}`,
  );
  assert.ok(
    result.tokensAfter <= budgetTokens,
    `报告 tokensAfter=${result.tokensAfter} 应 ≤ budget=${budgetTokens}`,
  );
});

// ── 判据 D2：最新一轮**只有一个事务**且它自己就超预算 ⇒ 必须走码点切片保留尾部 ──
test("判据D2：单事务超预算走 splitMessageTail——尾部在 messages、头部进 foldedPayload", async () => {
  const { splitRoundForBudget } = await import("../../src/compact/split-round.js");

  // head = 第一条 user；保留区只有一条消息 = 单事务单消息 ⇒ 唯一出路是码点切片
  const one = `HEADSENTINEL甲段开头${"内容".repeat(4000)}TAILSENTINEL乙段结尾`;
  const messages = [
    { role: "user", content: "任务" },
    { role: "assistant", content: one },
  ];

  const result = await splitRoundForBudget({
    messages,
    budgetTokens: 400,
    roundOffset: 3,
    summarizer: async () => "摘要",
  });

  assert.ok(result !== null, "单事务超预算必须能靠码点切片拆动");
  const keptText = typeof result.messages.at(-1).content === "string"
    ? result.messages.at(-1).content
    : JSON.stringify(result.messages.at(-1).content);
  assert.ok(keptText.includes("TAILSENTINEL乙段结尾"), "尾部内容必须还在（哨兵在尾部）");
  assert.ok(!keptText.includes("HEADSENTINEL甲段开头"), "被折掉的头部不许还留在保留区");

  const foldedText = JSON.stringify(result.foldedPayload);
  assert.ok(
    foldedText.includes("HEADSENTINEL甲段开头"),
    "头部必须进了 foldedPayload（否则就是静默丢失）",
  );
  assert.ok(!foldedText.includes("TAILSENTINEL乙段结尾"), "保留的尾部不许被记成已折");

  // 这一轮**只折了一半** ⇒ 不许记成「整轮已折」：整轮数 = 0，轮号记在 partialRoundNumber 上。
  assert.equal(result.foldedRounds, 0, "只折了一半的那一轮不许计入整轮数");
  assert.deepEqual(result.foldedRoundNumbers, [], "没有整轮被折 ⇒ 整轮轮号必须为空");
  assert.equal(result.partialRoundNumber, 4, "partialRoundNumber = roundOffset + 该轮的相对序号");
});

// ── 判据 E：摘要失败 ⇒ 整体回滚（消息原样不动，不是删了再返回）──
test("判据E：摘要抛错时拆轮整体回滚——返回 null 且入参 messages 未被改动", async () => {
  const { splitRoundForBudget } = await import("../../src/compact/split-round.js");

  const bigText = `HEADSENTINEL甲轮正文${"大量文本内容用于测试回滚行为。".repeat(120)}`;
  const messages = [
    { role: "user", content: "任务开始" },
    { role: "assistant", content: bigText },
    { role: "user", content: "MIDSENTINEL中间消息" },
    { role: "assistant", content: bigText },
    { role: "user", content: "TAILSENTINEL最后的消息" },
  ];
  const snapshot = JSON.stringify(messages);

  const result = await splitRoundForBudget({
    messages,
    budgetTokens: 500,
    summarizer: async () => {
      throw new Error("摘要器炸了");
    },
  });

  assert.equal(result, null, "摘要失败必须返回 null（拆轮没做成），而不是返回一份「消息被删、摘要为空」的结果");
  assert.equal(JSON.stringify(messages), snapshot, "回滚不许动入参数组：调用方保持原消息不动");
});

// ── 判据 F：拆轮账本的 rounds / from_round 与 foldedPayload 一致 ──
test("判据F：账本 rounds/from/to 与 foldedPayload 同源，部分折轮单独记 partialRound", async () => {
  const { splitRoundForBudget } = await import("../../src/compact/split-round.js");
  const { buildFoldedFacts } = await import("../../src/compact/fold-summary-journal.js");
  const { reconstructRoundsFromBoundary } = await import("../../src/messages/rounds.js");

  const bigText = `HEADSENTINEL甲轮正文${"大量文本内容用于测试账本一致性。".repeat(120)}`;
  const whole = [
    { role: "user", content: "任务开始" },
    { role: "assistant", content: bigText },
    { role: "user", content: "MIDSENTINEL中间消息" },
    { role: "assistant", content: bigText },
    { role: "user", content: "TAILSENTINEL最后的消息" },
  ];
  const split = await splitRoundForBudget({
    messages: whole,
    budgetTokens: 500,
    roundOffset: 10,
    summarizer: async () => "摘要",
  });
  assert.ok(split !== null, "前提：这一格必须真的拆动了");

  // ① 整轮数 = 从 foldedPayload 重建出来的轮数（账本与素材同源，不是 +1）
  const payloadRounds = reconstructRoundsFromBoundary(split.foldedPayload);
  assert.equal(
    split.foldedRounds,
    payloadRounds.length,
    "回报的整轮数必须等于 foldedPayload 里的轮数",
  );
  assert.ok(split.foldedRounds > 1, "夹具必须一次折掉多轮，否则 +1 的错误写法测不出来");

  // ② 经调用方那套参数落进账本：rounds / from / to 三者自洽
  const facts = buildFoldedFacts({
    text: "被折掉的早期历史",
    roundRange: { from: split.foldedRoundNumbers[0], to: split.foldedRoundNumbers.at(-1) },
    rounds: split.foldedRounds,
    ...(split.partialRoundNumber === undefined ? {} : { partialRound: split.partialRoundNumber }),
  });
  assert.equal(facts.rounds, split.foldedRounds, "账本 rounds 就是实际折掉的整轮数");
  assert.equal(facts.from, split.foldedRoundNumbers[0], "账本 from（= from_round）必须是第一个真被折的轮");
  assert.equal(facts.to, split.foldedRoundNumbers.at(-1), "账本 to（= cut_round）必须是最后一个真被折的轮");
  assert.equal(facts.to - facts.from + 1, facts.rounds, "区间长度必须等于轮数（账本自洽）");

  // ③ 部分折的那一轮：单独一格，且**不许**被区间覆盖
  const partial = [
    { role: "user", content: "任务" },
    { role: "assistant", content: `HEADSENTINEL甲段开头${"内容".repeat(4000)}TAILSENTINEL乙段结尾` },
  ];
  const onlyPartial = await splitRoundForBudget({
    messages: partial,
    budgetTokens: 400,
    roundOffset: 3,
    summarizer: async () => "摘要",
  });
  assert.ok(onlyPartial !== null, "前提：码点切片这一格必须拆动");
  const partialFacts = buildFoldedFacts({
    text: "被折掉的早期历史",
    rounds: onlyPartial.foldedRounds,
    ...(onlyPartial.partialRoundNumber === undefined
      ? {}
      : { partialRound: onlyPartial.partialRoundNumber }),
  });
  assert.equal(partialFacts.partialRound, 4, "部分折掉的轮号要如实写进 partialRound");
  assert.equal(partialFacts.rounds, undefined, "只折了一半 ⇒ rounds 不许被写出来（不是整轮已折）");
  assert.equal(partialFacts.from, undefined, "只折了一半 ⇒ 不许凭空造一个 from_round");
  assert.equal(partialFacts.to, undefined, "只折了一半 ⇒ 不许凭空造一个 cut_round");
});

// ── 判据 G（copilot 复审 #1044 阻断 ③）：多事务 + 保留事务仍超预算 ⇒ 第二次切片；
//    第二次切片切下来的那段头部**必须进摘要**，不能只塞进 foldedPayload。──
test("判据G：第二次切片折下的头部进摘要（不是只进 foldedPayload），且不残留在 messages", async () => {
  const { splitRoundForBudget } = await import("../../src/compact/split-round.js");

  // 文本抽取：字符串或全 text block 数组都取回原文。
  const textOf = (m) =>
    typeof m.content === "string"
      ? m.content
      : Array.isArray(m.content)
        ? m.content.map((b) => (b && b.type === "text" && typeof b.text === "string" ? b.text : "")).join("")
        : "";

  // 摘要器**回显**入参正文：只有这样才能断言「某段正文真的进了摘要」。
  // 现有判据用的固定串摘要器（`async () => "摘要"`）吞掉入参，测不出这条。
  const echo = async ({ messages }) => messages.map(textOf).join(" ");

  // head = 第一条 user（小）；其后 ≥2 个早事务被折；最后一条是**单条巨大消息**：
  // 折掉早事务后保留区只剩它一个事务、它自己仍超预算 ⇒ 走第二次 splitMessageTail。
  const head = "任务开始";
  const early1 = "EARLYTX1早事务甲正文";
  const early2 = "EARLYTX2早事务乙正文";
  const huge = `SECONDSLICE头部哨兵${"填充正文甲段".repeat(1200)}SECONDSLICE尾部哨兵`;
  const messages = [
    { role: "user", content: head },
    { role: "user", content: early1 },
    { role: "assistant", content: [{ type: "text", text: early2 }] },
    { role: "user", content: huge },
  ];

  const result = await splitRoundForBudget({
    messages,
    budgetTokens: 500,
    roundOffset: 100,
    summarizer: echo,
  });

  assert.ok(result !== null, "前提：这一格必须走到第二次切片并成功返回（不是回滚 null）");
  assert.ok(
    typeof result.foldedSummaryText === "string" && result.foldedSummaryText !== "",
    "前提：必须产出了摘要文本",
  );

  // 第二次切片切下来的那段头部哨兵：**必须在摘要里**（这才是阻断③要买的东西）。
  assert.ok(
    result.foldedSummaryText.includes("SECONDSLICE头部哨兵"),
    "第二次切片折下的那段头部必须出现在 foldedSummaryText 里（否则就是阻断③：删了内容没替代物）",
  );
  // ……并且**不许**还留在 messages 里（它已经离开上下文）。
  assert.ok(
    !JSON.stringify(result.messages).includes("SECONDSLICE头部哨兵"),
    "被第二次切片折掉的头部不许还残留在 messages 里",
  );

  // 素材侧：头部仍在 foldedPayload（原文没丢），保留的尾部仍在 messages。
  assert.ok(
    JSON.stringify(result.foldedPayload).includes("SECONDSLICE头部哨兵"),
    "被切下来的头部仍在 foldedPayload 里（素材保留）",
  );
  const keptLast = textOf(result.messages[result.messages.length - 1]);
  assert.ok(keptLast.includes("SECONDSLICE尾部哨兵"), "保留的尾部哨兵必须还在 messages 里");
  // 摘要不许把**保留的**尾部也吞进去（只有离开 messages 的内容才该在摘要里）。
  assert.ok(
    !result.foldedSummaryText.includes("SECONDSLICE尾部哨兵"),
    "保留在 messages 里的尾部不许被算进摘要",
  );

  // 早事务的正文同样进摘要（一次摘要覆盖完整 foldedPayload）。
  assert.ok(
    result.foldedSummaryText.includes("EARLYTX1早事务甲正文") &&
      result.foldedSummaryText.includes("EARLYTX2早事务乙正文"),
    "被折掉的早事务正文也必须在这同一次摘要里",
  );

  // 账本：这一轮只折了一半 ⇒ partialRoundNumber 如实记下（= roundOffset + 该轮相对序号 2）。
  assert.ok(result.partialRoundNumber !== undefined, "第二次切片只折了最后一轮的一半 ⇒ 必须记 partialRoundNumber");
});
