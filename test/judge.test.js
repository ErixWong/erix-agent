import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_WRITE_TOOL_NAMES,
  buildJudgePrompt,
  buildTimeline,
  parseJudgeDecision,
  rawWritePaths,
  renderConversation,
} from "../src/reflection/judge.js";
import { runToolLoop } from "../src/loop/orchestrator.js";
import { runDirect } from "./helpers/run-direct.js";
import { createMemoryTranscriptStore } from "../src/store/memory.js";
import { createFakeProvider } from "./helpers/fake-provider.js";

function toolResponse(id, name, input) {
  return {
    content: [{ type: "tool_use", id, name, input }],
    stopReason: "tool_use",
  };
}

function writeFileResponse(round, path = `file-${round}.txt`) {
  return toolResponse(`write-${round}`, "writeFile", { path, content: "x" });
}

function judgeResponse(value) {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

test("buildTimeline extracts tool arguments and result statuses", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "task" }] },
    {
      role: "assistant",
      content: [
        { type: "tool_use", id: "exec-1", name: "exec", input: { command: "./sim 208" } },
        { type: "tool_use", id: "write-1", name: "writeFile", input: { path: "gates.txt", content: "x" } },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "exec-1", content: "104" },
        { type: "tool_result", tool_use_id: "write-1", content: "exit 0（无输出）" },
      ],
    },
  ];

  assert.deepEqual(buildTimeline(messages, 1), {
    toolCalls: [
      { name: "exec", arg: "./sim 208", status: "ok" },
      { name: "writeFile", arg: "gates.txt", status: "ok" },
    ],
    outputs: [],
    exitOk: true,
    errors: [],
    errorRepeat: 0,
  });
});

test("buildTimeline 的默认写工具集认 edit（参数摘要取 path，issue #191）", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "task" }] },
    {
      role: "assistant",
      content: [
        { type: "tool_use", id: "edit-1", name: "edit", input: { path: "gates.txt", edits: [{ oldText: "a", newText: "b" }] } },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "edit-1", content: "已编辑 gates.txt：1 处替换" }] },
  ];

  assert.deepEqual(buildTimeline(messages, 1).toolCalls, [
    { name: "edit", arg: "gates.txt", status: "ok" },
  ], "不传 writeToolNames 时 edit 也必须被当成写工具，摘要取它的 path 而不是整包 edits");
});

// —— 默认值守护（issue #618 表 1 的「零守护」补口）——
// 双层：名字级（常量逐字相等 ⇒ 改这个清单就红）+ 行为级（judge 认哪些工具是写操作确实由它决定）。
// 落点选本文件：judge 的 timeline / rawWritePaths 夹具都在这里（上面那一格就是 edit 的口径）。
test("默认值守护：DEFAULT_WRITE_TOOL_NAMES 逐字 [writeFile, edit]，且默认清单把 writeFile/edit 判为写、readFile 判为非写", () => {
  assert.deepEqual(DEFAULT_WRITE_TOOL_NAMES, ["writeFile", "edit"], "judge 的默认写工具集（改这个清单就该有题红）");
  const messages = [
    { role: "user", content: [{ type: "text", text: "task" }] },
    {
      role: "assistant",
      content: [
        { type: "tool_use", id: "w1", name: "writeFile", input: { path: "a.txt", content: "x" } },
        { type: "tool_use", id: "e1", name: "edit", input: { path: "b.txt", edits: [{ oldText: "a", newText: "b" }] } },
        { type: "tool_use", id: "r1", name: "readFile", input: { path: "c.txt" } },
      ],
    },
  ];
  // 不传 writeToolNames ⇒ 走默认清单：writeFile / edit 各认出一条原始路径，readFile 不算写。
  assert.deepEqual(
    rawWritePaths(messages),
    [{ name: "writeFile", path: "a.txt" }, { name: "edit", path: "b.txt" }],
    "默认清单下 readFile 不是写操作（filesWritten 不许被读操作灌水）",
  );
  // 行为级对照：同一份消息，显式换一份清单 ⇒ 结果随它变（证明这条断言咬的是这个常量）。
  assert.deepEqual(
    rawWritePaths(messages, 0, { writeToolNames: ["readFile"] }),
    [{ name: "readFile", path: "c.txt" }],
    "显式清单仍然以宿主为准（默认常量只做缺省）",
  );
});

test("buildJudgePrompt includes the recent timeline, files, and errors", () => {
  const prompt = buildJudgePrompt(
    "generate gates",
    3,
    [{
      round: 3,
      toolCalls: [{ name: "exec", arg: "./sim 208", output: "104" }],
    }],
    [{ path: "gates.txt", round: 3 }],
    ["expected 377, got 104"],
  );

  assert.match(prompt, /任务目标：generate gates/);
  assert.match(prompt, /R3: exec \.\/sim 208 \[pending\]/);
  assert.doesNotMatch(prompt, /输出: 104/);
  assert.match(prompt, /gates\.txt\(R3\)/);
  assert.match(prompt, /expected 377, got 104/);
  assert.match(prompt, /"confidence":0-1/);
  assert.match(prompt, /"direction":"on_track\|uncertain\|off_track"/);
  assert.match(prompt, /direction 只是提示，不影响 done/);
});

test("buildJudgePrompt adds budget facts and extension fields only near the limit", () => {
  const outside = buildJudgePrompt(
    "task",
    6,
    [],
    [],
    [],
    "",
    {
      budgetRounds: 6,
      effectiveMaxRounds: 10,
      extensionCount: 0,
      maxExtensions: 2,
      nearLimit: false,
    },
  );
  assert.match(outside, /预算事实：当前预算轮 r=6\/10；扩轮次数 0\/2/);
  assert.doesNotMatch(outside, /extend=true/);

  const near = buildJudgePrompt(
    "task",
    8,
    [],
    [],
    [],
    "",
    {
      budgetRounds: 8,
      effectiveMaxRounds: 10,
      extensionCount: 1,
      maxExtensions: 2,
    },
  );
  assert.match(near, /当前已进入 nearLimit 扩轮评估窗口/);
  assert.match(near, /"extend":true\|false/);
  assert.match(near, /"extendReason"/);
  assert.match(near, /"plan"/);
});

// issue #1119：judge 自由文本字段的语言。默认跟随「任务目标」语言，可配为任意非空字符串。
test("buildJudgePrompt 缺省提示自由文本字段跟随任务目标语言", () => {
  const prompt = buildJudgePrompt("task", 1, [], [], []);
  assert.match(prompt, /自由文本字段语言/);
  assert.match(prompt, /必须使用与「任务目标」相同的语言书写/);
});

test("buildJudgePrompt options.outputLanguage 按字面作为语言要求", () => {
  const prompt = buildJudgePrompt("task", 1, [], [], [], "", {}, undefined, { outputLanguage: "en" });
  assert.match(prompt, /必须使用 en 书写/);
  assert.doesNotMatch(prompt, /与「任务目标」相同的语言/);
});

test("buildJudgePrompt options.outputLanguage 空白回退为 task 句", () => {
  const prompt = buildJudgePrompt("task", 1, [], [], [], "", {}, undefined, { outputLanguage: "  " });
  assert.match(prompt, /必须使用与「任务目标」相同的语言书写/);
});

test("runToolLoop 将 reflection.judgeOutputLanguage 透传给 judge 提示词，空串拒为非空字符串", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    judgeResponse({ done: true, confidence: 1, reason: "done", evidence: "done" }),
  ]);
  await runDirect({
    provider,
    initialUserMessage: "write one file",
    executeTool: async () => "written",
    maxRounds: 2,
    completion: false,
    reflection: {
      enabled: true,
      roundJudge: true,
      judgeOutputLanguage: "en",
      judge: { provider: judge },
    },
  });
  const prompt = judge.requests[0].messages[0].content[0].text;
  assert.match(prompt, /必须使用 en 书写/);

  await assert.rejects(
    () => runDirect({
      provider: createFakeProvider([
        { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
      ]),
      initialUserMessage: "write one file",
      executeTool: async () => "written",
      maxRounds: 2,
      completion: false,
      reflection: {
        enabled: true,
        judgeOutputLanguage: "",
        judge: { provider: createFakeProvider([]) },
      },
    }),
    (err) => err instanceof TypeError
      && err.message.includes("reflection.judgeOutputLanguage must be a non-empty string"),
  );
});

test("buildTimeline labels errors, interceptions, pending calls, and repeated parameters", () => {
  const messages = [
    {
      role: "assistant",
      content: [
        { type: "tool_use", id: "a", name: "exec", input: { command: "npm test" } },
        { type: "tool_use", id: "b", name: "exec", input: { command: "npm test" } },
        { type: "tool_use", id: "c", name: "writeFile", input: { path: "out.txt", content: "x" } },
        { type: "tool_use", id: "d", name: "readFile", input: { path: "missing.txt" } },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "a", is_error: true, content: "failed" },
        { type: "tool_result", tool_use_id: "b", is_error: true, content: "failed" },
        {
          type: "tool_result",
          tool_use_id: "c",
          executionStatus: "intercepted",
          content: "【审计拦截】未执行",
        },
      ],
    },
  ];

  assert.deepEqual(buildTimeline(messages).toolCalls, [
    { name: "exec", arg: "npm test", status: "error" },
    { name: "exec", arg: "npm test", status: "error" },
    { name: "writeFile", arg: "out.txt", status: "intercepted" },
    { name: "readFile", arg: "missing.txt", status: "pending" },
  ]);
  assert.equal(buildTimeline(messages).errorRepeat, 2);
  assert.match(
    buildJudgePrompt("task", 1, [{ round: 1, ...buildTimeline(messages) }]),
    /R1: exec npm test \[error，重复第2次\]/,
  );
});

// #229 退役了 `config.run.writeToolNames` / `config.run.writeToolPathKeys` 两个叶子：
// 「宿主配置写工具集与路径键」这个前提消失了，但**默认值本身的行为**还在（引擎内部
// `DEFAULT_WRITE_TOOL_NAMES = ["writeFile","edit"]`、路径键 `["path","file_path"]`）。
// 于是这一格从「宿主传 fs_write/file_path 被认」改写成「默认集里的 writeFile + 默认第二个
// 路径键 file_path 被认」——钉的是同一条读侧链路，只是不再依赖被删的叶子。
test("默认写工具集里的 writeFile 走默认第二个路径键 file_path，judge 的 filesWritten 仍能提取", async () => {
  const provider = createFakeProvider([
    toolResponse("write-1", "writeFile", { file_path: "custom.txt", contents: "x" }),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    { content: [{ type: "text", text: JSON.stringify({
      done: true,
      confidence: 1,
      reason: "done",
      evidence: "written",
    }) }] },
  ]);

  await runDirect({
    provider,
    initialUserMessage: "write one file",
    executeTool: async () => "written",
    maxRounds: 2,
    completion: false,
    reflection: {
      enabled: true,
      judgeIntercept: false,
      maxExtensions: 0,
      judge: { provider: judge },
    },
  });

  const prompt = judge.requests[0].messages[0].content[0].text;
  assert.match(prompt, /custom\.txt\(R1\)/);
});

test("默认写工具集把 edit 计入 judge 的 filesWritten（issue #191）", async () => {
  // edit 是第二个写工具：漏进默认集时 judge 会**静默看不见**这次写入（不是错报，是没看见），
  // 所以默认集本身要有断言，不能只靠「宿主记得显式传」。
  const provider = createFakeProvider([
    toolResponse("edit-1", "edit", { path: "touched.txt", edits: [{ oldText: "a", newText: "b" }] }),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    judgeResponse({ done: true, confidence: 1, reason: "done", evidence: "written" }),
  ]);

  await runDirect({
    provider,
    initialUserMessage: "edit one file",
    executeTool: async () => "已编辑 touched.txt：1 处替换",
    maxRounds: 2,
    completion: false,
    reflection: {
      enabled: true,
      judgeIntercept: false,
      maxExtensions: 0,
      judge: { provider: judge },
    },
  });

  const prompt = judge.requests[0].messages[0].content[0].text;
  assert.match(prompt, /touched\.txt\(R1\)/, `edit 的 path 必须进 judge 的文件足迹：${prompt}`);
});

// 【#229 退役该叶子 ⇒ 这一格的前提消失，已删】
// 本格钉的是「宿主显式传 `writeToolNames` 时**整体替换**默认集（不与默认值合并）」。
// `config.run.writeToolNames` 随 #229 退役后，宿主再没有替换默认集的入口（两种拼写都被
// 名称闸口拒），「替换 vs 合并」这个区分本身不存在了。默认集仍认 writeFile/edit 由
// 上面两格（`默认写工具集把 edit 计入…` 与 file_path 那格）以及
// `test/loop-run-knobs-retired-261129.test.js` 的 B1/B2 兜住；「传这个名字现在是未知叶子」
// 由同一条闸口的 R1–R3 格钉。

test("loop keeps at most the latest 50 distinct written files for the judge", async () => {
  const provider = createFakeProvider([
    ...Array.from({ length: 100 }, (_value, index) => writeFileResponse(index + 1)),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    judgeResponse({ done: true, confidence: 1, reason: "done", evidence: "done" }),
  ]);

  await runDirect({
    provider,
    initialUserMessage: "write files",
    executeTool: async () => "written",
    maxRounds: 101,
    completion: false,
    stallDetection: false,
    reflection: {
      enabled: true,
      judgeIntercept: false,
      maxExtensions: 0,
      judge: { provider: judge },
    },
  });

  const prompt = judge.requests[0].messages[0].content[0].text;
  const writtenFiles = prompt.split("写过的文件：")[1].split("\n最近验证输出：")[0];
  const entries = writtenFiles.split(", ").filter(Boolean);
  assert.equal(entries.length, 50);
  assert.match(writtenFiles, /file-100\.txt\(R100\)/);
  assert.doesNotMatch(writtenFiles, /file-50\.txt\(R50\)/);
});

test("loop keeps only the latest entry when a file is written repeatedly", async () => {
  const provider = createFakeProvider([
    ...Array.from({ length: 100 }, (_value, index) => writeFileResponse(index + 1, "same.txt")),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    judgeResponse({ done: true, confidence: 1, reason: "done", evidence: "done" }),
  ]);

  await runDirect({
    provider,
    initialUserMessage: "rewrite one file",
    executeTool: async () => "written",
    maxRounds: 101,
    completion: false,
    stallDetection: false,
    reflection: {
      enabled: true,
      judgeIntercept: false,
      maxExtensions: 0,
      judge: { provider: judge },
    },
  });

  const prompt = judge.requests[0].messages[0].content[0].text;
  const writtenFiles = prompt.split("写过的文件：")[1].split("\n最近验证输出：")[0];
  assert.equal(writtenFiles, "same.txt(R100)");
});

test("parseJudgeDecision accepts clean and noisy JSON and rejects invalid output", () => {
  assert.deepEqual(
    parseJudgeDecision('```json\n{"done":true,"confidence":0.9,"reason":"完成","evidence":"测试通过"}\n```'),
    {
      done: true,
      confidence: 0.9,
      reason: "完成",
      evidence: "测试通过",
      direction: undefined,
      directionReason: "",
    },
  );
  assert.deepEqual(
    parseJudgeDecision('评审结果：{"done":false,"confidence":0.2,"reason":"缺文件","evidence":"无 gates","direction":"off_track","directionReason":"反复调试同一实现"}'),
    {
      done: false,
      confidence: 0.2,
      reason: "缺文件",
      evidence: "无 gates",
      direction: "off_track",
      directionReason: "反复调试同一实现",
    },
  );
  assert.equal(parseJudgeDecision("不是 JSON"), null);
  assert.equal(parseJudgeDecision('{"done":"true","confidence":1}'), null);
});

test("parseJudgeDecision ignores invalid direction values while preserving compatibility", () => {
  assert.deepEqual(
    parseJudgeDecision('{"done":true,"confidence":0.8,"direction":"sideways","directionReason":42}'),
    {
      done: true,
      confidence: 0.8,
      reason: "",
      evidence: "",
      direction: undefined,
      directionReason: "",
    },
  );
});

test("parseJudgeDecision preserves the near-limit extension decision fields", () => {
  assert.deepEqual(
    parseJudgeDecision(JSON.stringify({
      done: false,
      confidence: 0.8,
      reason: "尚未完成",
      evidence: "还缺验证",
      direction: "off_track",
      extend: true,
      extendReason: "当前上限不足",
      plan: "换方法完成验证",
    })),
    {
      done: false,
      confidence: 0.8,
      reason: "尚未完成",
      evidence: "还缺验证",
      direction: "off_track",
      directionReason: "",
      extend: true,
      extendReason: "当前上限不足",
      plan: "换方法完成验证",
    },
  );
  assert.equal(
    parseJudgeDecision('{"done":false,"confidence":0.5,"extend":"true"}'),
    null,
  );
});

test("judge runs on non-tool rounds only, with reasoning disabled (tool rounds skipped)", async () => {
  const provider = createFakeProvider([
    toolResponse("main-1", "work", { round: 1 }), // tool 轮：不调 judge
    { content: [{ type: "text", text: "干完了" }], stopReason: "end_turn" }, // end_turn：调 judge
  ]);
  const judge = createFakeProvider([
    judgeResponse({ done: true, confidence: 0.9, reason: "完成", evidence: "产物就绪" }),
  ]);

  await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async () => "ok",
    maxRounds: 3,
    completion: false,
    reflection: { enabled: true, judge: { provider: judge } },
  });

  // tool_use 轮不调 judge；仅 end_turn 轮调 1 次 → judge_done 停
  assert.equal(judge.requests.length, 1);
  // 端口边界上 judge 恒发 reasoning_effort:"none"（统一语义 = 不思考）。
  // ⚠ 这里曾经写着「它是该 relay 上唯一能真正关思考的参数」（2026-09-20 的现场结论），那是
  // ADR-017 **之前**的旧口径，与 `src/providers/payload.js` 的 `none→low` 翻译直接冲突：
  // GLM 载荷上这个值会被改写成 "low"，所以「发了 none」≠「上游按 none 执行」。
  // 现行结论与它的不可回放状态见 docs/decisions/017-glm-reasoning-effort-translation.md
  // 正文与其 2026-11-08 的 Status note。**断言本身没动**：它断的是端口上发出去的值。
  assert.equal(judge.requests[0].reasoning_effort, "none");
  // judge 只输出一段 JSON，maxTokens 收敛到 1024（原 8000 实测致输出漂移变长 4 倍；
  // 512 实测会被 glm 冗长 JSON 截断致 parse 失败）
  assert.equal(judge.requests[0].maxTokens, 1024);
  assert.equal(judge.requests[0].temperature, 0);
});

test("high-confidence judge completion on an end-turn round stops with judge_done", async () => {
  // 模型先干活（tool_use），随后 end_turn 给结论 → judge 判 done 才终止
  const provider = createFakeProvider([
    toolResponse("main-1", "work", { round: 1 }),
    { content: [{ type: "text", text: "结果 42" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    // end_turn 轮 judge（允许完成判定）
    judgeResponse({ done: true, confidence: 0.9, reason: "已完成", evidence: "验证通过" }),
  ]);
  const result = await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async () => "ok",
    maxRounds: 5,
    completion: { maxNoToolRounds: 3 },
    reflection: { enabled: true, judge: { provider: judge } },
  });

  assert.deepEqual(result.termination, { reason: "judge_done" });
  assert.equal(result.rounds, 2);
  assert.equal(provider.requests.length, 2);
});

test("round judge emits an onJudge decision event", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "完成" }], stopReason: "end_turn" },
  ]);
  const judgeDecision = {
    done: true,
    confidence: 0.9,
    reason: "已完成",
    evidence: "验证通过",
    direction: "on_track",
    directionReason: "已接近验证",
  };
  const judge = createFakeProvider([judgeResponse(judgeDecision)]);
  const events = [];

  await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async () => "unused",
    maxRounds: 1,
    completion: false,
    reflection: { enabled: true, judge: { provider: judge } },
    capabilities: { hooks: { onJudge: (info) => events.push(info) } },
  });

  assert.deepEqual(events, [{
    model: "fake-model",
    round: 1,
    kind: "round",
    decision: judgeDecision,
    action: "judge_done",
    raw: JSON.stringify(judgeDecision),
  }]);
});

test("onJudge callback errors do not abort the loop", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "完成" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    judgeResponse({ done: true, confidence: 0.9, reason: "完成", evidence: "通过" }),
  ]);

  const result = await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async () => "unused",
    maxRounds: 1,
    completion: false,
    reflection: { enabled: true, judge: { provider: judge } },
    capabilities: {
      hooks: {
        onJudge: () => {
          throw new Error("observer failed");
        },
      },
    },
  });

  assert.deepEqual(result.termination, { reason: "judge_done" });
});

test("tool-use round judge done does not preempt the model's own wind-down (real-run regression)", async () => {
  // 实测 bug：模型 exec echo hello 后 judge 判 done 抢停，模型没机会输出最终文本
  const provider = createFakeProvider([
    toolResponse("main-1", "work", { round: 1 }),
    { content: [{ type: "text", text: "echo 输出 hello" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    judgeResponse({ done: true, confidence: 1.0, reason: "已运行且模型收尾", evidence: "有输出" }), // end_turn 轮: 允许 judge_done
  ]);
  const result = await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async () => "ok",
    maxRounds: 5,
    completion: { maxNoToolRounds: 3 },
    reflection: { enabled: true, judge: { provider: judge } },
  });
  // 工具调用未达到默认审计阈值，模型活到 end_turn 输出文本 → end_turn 轮才 judge_done
  assert.deepEqual(result.termination, { reason: "judge_done" });
  assert.equal(result.rounds, 2);
  // 关键断言：主模型第二次调用存在（end_turn 文本轮发生了）
  assert.equal(provider.requests.length, 2);
});

test("not-done round judge evidence is injected into the next user request", async () => {
  // round 1 tool 干活；round 2 end_turn（judge 判 done:false）→ evidence 注入 round 3 请求
  const provider = createFakeProvider([
    toolResponse("main-1", "work", { round: 1 }),
    { content: [{ type: "text", text: "我认为完成了" }], stopReason: "end_turn" }, // round 2: judge 打回
    { content: [{ type: "tool_use", id: "w2", name: "work", input: { round: 3 } }], stopReason: "tool_use" }, // round 3: 收到 evidence 后继续干
    { content: [{ type: "text", text: "cannot recover" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    judgeResponse({ done: false, confidence: 0.8, reason: "方向偏了", evidence: "期望 377，实际 104" }),
  ]);
  await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async () => "ok",
    maxRounds: 3,
    completion: false,
    reflection: { enabled: true, judge: { provider: judge } },
  });

  // round 3 请求（provider.requests[2]）的 user 消息含 judge evidence
  const round3Request = provider.requests[2];
  const lastText = round3Request.messages.at(-1).content
    .filter((b) => b.type === "text").map((b) => b.text).join("");
  assert.match(lastText, /期望 377，实际 104/);
});

test("off-track round judge nudge includes the direction hint", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "我认为完成了" }], stopReason: "end_turn" },
    { content: [{ type: "text", text: "继续处理" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    judgeResponse({
      done: false,
      confidence: 0.8,
      reason: "还未完成",
      evidence: "验证输出不符合目标",
      direction: "off_track",
      directionReason: "持续反复调试同一实现细节",
    }),
  ]);
  await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async () => "unused",
    maxRounds: 2,
    completion: false,
    reflection: { enabled: true, judge: { provider: judge } },
  });

  const continuation = provider.requests[1].messages.at(-1).content
    .filter((block) => block.type === "text").map((block) => block.text).join("");
  assert.match(continuation, /方向提示：持续反复调试同一实现细节/);
});

test("renderConversation keeps the task and the latest answer, and labels pending/intercepted calls", () => {
  const text = renderConversation([
    { role: "user", content: [{ type: "text", text: "任务：只读分析，输出问题清单" }] },
    { role: "assistant", content: [
      { type: "tool_use", id: "t1", name: "readFile", input: { path: "AGENTS.md" } },
      { type: "tool_use", id: "t2", name: "exec", input: { command: "ls" } },
      { type: "tool_use", id: "t3", name: "tree", input: { path: "." } },
    ] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "文件内容" }] },
    { role: "user", content: [{
      type: "tool_result",
      tool_use_id: "t2",
      executionStatus: "intercepted",
      content: "【审计拦截】方向可能偏: x/y。原工具调用未执行。",
    }] },
    { role: "assistant", content: [{ type: "text", text: "问题清单：1. 回滚资产失效" }] },
  ]);
  assert.match(text, /任务：只读分析/);
  assert.match(text, /问题清单：1\. 回滚资产失效/);
  assert.match(text, /工具结果\n文件内容/);
  assert.match(text, /控制事件（该工具调用未执行）/);
  // 未执行的调用不能被当成已执行
  assert.match(text, /tree（本轮尚未执行，等待结果）/);
});

test("renderConversation excludes judge-control messages", () => {
  const text = renderConversation([
    { role: "user", content: [{ type: "text", text: "真实任务" }] },
    { role: "user", meta: { source: "judge-control" }, content: [{ type: "text", text: "【Judge 评审意见】继续" }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "工具输出原文" }] },
    { role: "assistant", content: [{ type: "text", text: "最新答复" }] },
  ]);
  assert.doesNotMatch(text, /Judge 评审意见/);
  assert.match(text, /工具输出原文/);
});

test("renderConversation always keeps the task and latest answer under a tiny budget", () => {
  const filler = Array.from({ length: 40 }, (_, index) => ({
    role: "assistant",
    content: [{ type: "text", text: `中间内容 ${index} ${"x".repeat(200)}` }],
  }));
  const text = renderConversation([
    { role: "user", content: [{ type: "text", text: "任务原文：只读分析" }] },
    ...filler,
    { role: "assistant", content: [{ type: "text", text: "最终交付：问题清单已完成" }] },
  ], { maxTokens: 60 });
  assert.match(text, /任务原文：只读分析/);
  assert.match(text, /最终交付：问题清单已完成/);
  assert.match(text, /省略/);
});

test("buildJudgePrompt appends the untrusted conversation section only when provided", () => {
  const without = buildJudgePrompt("task", 1, [], [], []);
  assert.doesNotMatch(without, /完整对话记录/);
  assert.match(without, /若方向错误、关键产物缺失或验证输出不符合目标/);
  const withConversation = buildJudgePrompt("task", 1, [], [], [], "### user\n只读分析");
  assert.match(withConversation, /完整对话记录（原始材料/);
  assert.match(withConversation, /### user\n只读分析/);
});

test("round judge sees the inline deliverable in the full conversation", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "问题清单：1. 回滚资产失效 2. 端口暴露" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    judgeResponse({ done: true, confidence: 0.9, reason: "已交付清单", evidence: "对话中已给出清单" }),
  ]);

  await runDirect({
    provider,
    initialUserMessage: "只做只读分析，输出问题清单，不要修改任何文件",
    executeTool: async () => "unused",
    maxRounds: 1,
    completion: false,
    config: { input: { wrapup: false } },
    reflection: { enabled: true, judge: { provider: judge } },
  });

  const prompt = judge.requests[0].messages[0].content[0].text;
  assert.match(prompt, /问题清单：1\. 回滚资产失效 2\. 端口暴露/);
  assert.match(prompt, /不能因为“没有写过文件”判 done=false/);
});

test("round judge fallback uses the latest non-empty user task from a multi-turn entry", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "我认为完成了" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    judgeResponse({ done: false, confidence: 0.8, reason: "继续", evidence: "还需工作" }),
  ]);

  // #498 S3 A21：`maxRounds` 退役扁平写法 ⇒ 这些格子改走 `runDirect`（同一个夹具出口
  // `withSeed` → `withRunFamily`，它把扁平 `maxRounds` 并进唯一的 `config.run`），
  // 于是本文件不必为同一件事再造一套翻译。
  await runDirect({
    provider,
    config: { input: { messages: [
      { role: "user", content: "请用一句话介绍你自己" },
      { role: "assistant", content: "我是助手" },
      { role: "user", content: "哈罗" },
      { role: "assistant", content: "你好" },
      { role: "user", content: "新任务：在当前任务目录创建一个俄罗斯方块网页游戏，网页版的。" },
    ], wrapup: false } },
    executeTool: async () => "unused",
    maxRounds: 1,
    completion: false,
    reflection: { enabled: true, judge: { provider: judge } },
  });

  const prompt = judge.requests[0].messages[0].content[0].text;
  const taskLine = prompt.match(/任务目标：([^\n]*)/)?.[1] ?? "";
  assert.match(taskLine, /俄罗斯方块/);
  assert.doesNotMatch(taskLine, /介绍你自己/);
  // 早期对话按设计进入完整记录
  assert.match(prompt, /完整对话记录（原始材料/);
});

test("explicit task overrides the multi-turn entry messages for the round judge", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "我认为完成了" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    judgeResponse({ done: false, confidence: 0.8, reason: "继续", evidence: "还需工作" }),
  ]);

  await runDirect({
    provider,
    // #498 S3 A9：`task` 的扁平写法已退役，写点并进**同一个** `config` 容器
    // （同一对象字面量里两个 `config` 键是后者静默胜）。
    config: {
      input: { messages: [
        { role: "user", content: "请用一句话介绍你自己" },
        { role: "assistant", content: "我是助手" },
        { role: "user", content: "哈罗" },
        { role: "assistant", content: "你好" },
        { role: "user", content: "新任务：在当前任务目录创建一个俄罗斯方块网页游戏，网页版的。" },
      ], wrapup: false },
      metadata: { task: "全新任务：写一个俄罗斯方块网页游戏" },
    },
    executeTool: async () => "unused",
    maxRounds: 1,
    completion: false,
    reflection: { enabled: true, judge: { provider: judge } },
  });

  const prompt = judge.requests[0].messages[0].content[0].text;
  const taskLine = prompt.match(/任务目标：([^\n]*)/)?.[1];
  assert.equal(taskLine, "全新任务：写一个俄罗斯方块网页游戏");
  assert.doesNotMatch(taskLine, /介绍你自己/);
});

test("context.task takes precedence over the multi-turn entry messages for the round judge", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "我认为完成了" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    judgeResponse({ done: false, confidence: 0.8, reason: "继续", evidence: "还需工作" }),
  ]);

  await runDirect({
    provider,
    config: { input: { messages: [
      { role: "user", content: "请用一句话介绍你自己" },
      { role: "assistant", content: "我是助手" },
      { role: "user", content: "新任务：在当前任务目录创建一个俄罗斯方块网页游戏，网页版的。" },
    ], wrapup: false }, folding: { context: { task: "CTX任务摘要" } } },
    executeTool: async () => "unused",
    maxRounds: 1,
    completion: false,
    reflection: { enabled: true, judge: { provider: judge } },
  });

  const prompt = judge.requests[0].messages[0].content[0].text;
  assert.equal(prompt.match(/任务目标：([^\n]*)/)?.[1], "CTX任务摘要");
});

test("whitespace task falls back to the latest non-empty entry user text", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "我认为完成了" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    judgeResponse({ done: false, confidence: 0.8, reason: "继续", evidence: "还需工作" }),
  ]);

  await runDirect({
    provider,
    // #498 S3 A9：同上，并进同一个 `config` 容器。
    config: {
      input: { messages: [
        { role: "user", content: "请用一句话介绍你自己" },
        { role: "assistant", content: "我是助手" },
        { role: "user", content: "新任务：在当前任务目录创建一个俄罗斯方块网页游戏，网页版的。" },
      ], wrapup: false },
      metadata: { task: "   " },
    },
    executeTool: async () => "unused",
    maxRounds: 1,
    completion: false,
    reflection: { enabled: true, judge: { provider: judge } },
  });

  const prompt = judge.requests[0].messages[0].content[0].text;
  const taskLine = prompt.match(/任务目标：([^\n]*)/)?.[1];
  assert.equal(taskLine, "新任务：在当前任务目录创建一个俄罗斯方块网页游戏，网页版的。");
  assert.doesNotMatch(taskLine, /介绍你自己/);
});

test("explicit task briefs keep content beyond the legacy 500-code-point cap", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "我认为完成了" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    judgeResponse({ done: false, confidence: 0.8, reason: "继续", evidence: "还需工作" }),
  ]);
  const task = `${"任务内容".repeat(220)}TAIL_MARKER_9F3C`;

  await runDirect({
    provider,
    initialUserMessage: "task",
    config: { metadata: { task } },
    executeTool: async () => "unused",
    maxRounds: 1,
    completion: false,
    reflection: { enabled: true, judge: { provider: judge } },
  });

  const prompt = judge.requests[0].messages[0].content[0].text;
  assert.match(prompt, /TAIL_MARKER_9F3C/);
  // issue #1119 给每条 judge 提示词多了一条固定长度的「自由文本字段语言」规则句（约 90 字），
  // 故把界值从 2000 放宽到 2200：仍足以证明 taskBrief 有界、未被整段倾倒（本例 task 仅 896 字）。
  assert.ok(prompt.length < 2200);
});

test("resumed judge briefs scan only the original round-zero seed messages", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "task-brief-resume";
  const firstProvider = createFakeProvider([
    {
      content: [
        { type: "tool_use", id: "work-1", name: "work", input: { step: 1 } },
        { type: "tool_use", id: "work-2", name: "work", input: { step: 2 } },
      ],
      stopReason: "tool_use",
    },
    { content: [{ type: "text", text: "我认为完成了" }], stopReason: "end_turn" },
  ]);
  const firstJudge = createFakeProvider([
    judgeResponse({
      done: false,
      confidence: 0.8,
      reason: "偏离",
      evidence: "需要继续",
      direction: "off_track",
      directionReason: "偏离",
    }),
    judgeResponse({
      done: false,
      confidence: 0.8,
      reason: "偏离",
      evidence: "需要继续",
      direction: "off_track",
      directionReason: "偏离",
    }),
  ]);

  await runDirect({
    provider: firstProvider,
    config: { input: { messages: [{ role: "user", content: "任务A：修登录bug" }], wrapup: false }, run: { runId } },
    executeTool: async () => "ok",
    maxRounds: 2,
    completion: false,
    reflection: {
      enabled: true,
      judgeIntervalRound: 1,
      judge: { provider: firstJudge },
    },
    store,
  });

  const records = await store.load(runId);
  assert.ok(records.some((record) => (
    (record.messages ?? []).some((message) => (
      message.role === "user"
      && JSON.stringify(message.content).includes("附方向提示")
    ))
  )), "run A should persist the synthetic direction hint");

  const resumedProvider = createFakeProvider([
    { content: [{ type: "text", text: "继续完成" }], stopReason: "end_turn" },
  ]);
  const resumedJudge = createFakeProvider([
    judgeResponse({ done: true, confidence: 0.9, reason: "完成", evidence: "已完成" }),
  ]);

  await runDirect({
    provider: resumedProvider,
    // #498 S3 A19：`resume` 退役扁平写法，并进**同一个** `config` 容器（家 `config.run.resume`）。
    executeTool: async () => "unused",
    maxRounds: 3,
    completion: false,
    config: { input: { wrapup: false }, run: { resume: true, runId } },
    reflection: { enabled: true, judge: { provider: resumedJudge } },
    store,
  });

  assert.ok(resumedJudge.requests.length >= 1, "resume run should trigger at least one judge call");
  const prompt = resumedJudge.requests[0].messages[0].content[0].text;
  const taskLine = prompt.match(/任务目标：([^\n]*)/)?.[1];
  assert.equal(taskLine, "任务A：修登录bug");
  assert.doesNotMatch(taskLine, /附方向提示|偏离/);
});

test("resume without a round-zero seed keeps the judge brief empty", async () => {
  const store = createMemoryTranscriptStore();
  const runId = "task-brief-resume-without-seed";
  await store.appendRound(runId, {
    round: 1,
    dedupKey: `${runId}:round:1`,
    messages: [{
      role: "user",
      content: [{ type: "text", text: "（附方向提示：不要继续当前实现）" }],
    }],
  });

  const resumedProvider = createFakeProvider([
    { content: [{ type: "text", text: "继续完成" }], stopReason: "end_turn" },
  ]);
  const resumedJudge = createFakeProvider([
    judgeResponse({
      done: false,
      confidence: 0.2,
      reason: "无法判断",
      evidence: "缺少任务目标",
    }),
  ]);

  await runDirect({
    provider: resumedProvider,
    // #498 S3 A19：`resume` 退役扁平写法，并进**同一个** `config` 容器（家 `config.run.resume`）。
    executeTool: async () => "unused",
    // 预算计数器拆分（issue #32 #8）后 resume 的轮预算从 0 起算，
    // maxRounds=1 即续接会话只跑一轮（judge 恰好被调用一次）
    maxRounds: 1,
    completion: false,
    config: { input: { wrapup: false }, run: { resume: true, runId } },
    reflection: { enabled: true, judge: { provider: resumedJudge } },
    store,
  });

  assert.equal(resumedJudge.requests.length, 1);
  const prompt = resumedJudge.requests[0].messages[0].content[0].text;
  // 任务目标行仍取最新快照，不受历史/方向提示污染
  assert.match(prompt, /任务目标：\（未提供\）/);
  assert.doesNotMatch(prompt.split("完整对话记录")[0], /附方向提示/);
});

test("single-task entry fallback remains the same for the round judge", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "我认为完成了" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    judgeResponse({ done: false, confidence: 0.8, reason: "继续", evidence: "还需工作" }),
  ]);

  await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async () => "unused",
    maxRounds: 1,
    completion: false,
    config: { input: { wrapup: false } },
    reflection: { enabled: true, judge: { provider: judge } },
  });

  const prompt = judge.requests[0].messages[0].content[0].text;
  assert.equal(prompt.match(/任务目标：([^\n]*)/)?.[1], "task");
});

test("round judge task brief stays on the entry snapshot after injecting direction hints", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "我认为完成了" }], stopReason: "end_turn" },
    { content: [{ type: "text", text: "继续处理" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    judgeResponse({
      done: false,
      confidence: 0.8,
      reason: "还未完成",
      evidence: "继续工作",
      direction: "off_track",
      directionReason: "持续反复调试",
    }),
    judgeResponse({ done: false, confidence: 0.8, reason: "继续", evidence: "还需工作" }),
  ]);

  await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async () => "unused",
    maxRounds: 2,
    completion: false,
    config: { input: { wrapup: false } },
    reflection: { enabled: true, judge: { provider: judge } },
  });

  assert.equal(judge.requests.length, 2);
  for (const request of judge.requests) {
    const prompt = request.messages[0].content[0].text;
    const taskLine = prompt.match(/任务目标：([^\n]*)/)?.[1];
    assert.equal(taskLine, "task");
    // task 行不受污染；且 judge 自己的方向提示/评审意见带 meta，不进完整对话（避免自证循环）
    assert.doesNotMatch(prompt.split("完整对话记录")[0], /附方向提示|持续反复调试/);
    assert.doesNotMatch(prompt, /【Judge 评审意见】|附方向提示/);
  }
});

test("round judge errors degrade to the existing loop path", async () => {
  const provider = createFakeProvider([
    toolResponse("main-1", "work", { round: 1 }),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([{ throw: new Error("judge unavailable"), times: 20 }]);
  const events = [];
  const result = await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async () => "ok",
    maxRounds: 2,
    completion: false,
    reflection: { enabled: true, judge: { provider: judge } },
    capabilities: { hooks: { onJudge: (info) => events.push(info) } },
  });

  assert.deepEqual(result.termination, { reason: "end_turn" });
  assert.equal(provider.requests.length, 2);
  // round judge 抛错也应 emit degraded（审计完整性——阻断项修复）
  const degraded = events.find((event) => event.action === "degraded" && event.kind === "round");
  assert.ok(degraded, "round judge 抛错应 emit degraded 事件");
  assert.equal(degraded.decision, null);
  assert.equal(degraded.error, "error");
});

test("reflection false does not call the round judge", async () => {
  const provider = createFakeProvider([{
    content: [{ type: "text", text: "done" }],
    stopReason: "end_turn",
  }]);
  await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async () => "unused",
    maxRounds: 1,
    completion: false,
    reflection: false,
  });

  assert.equal(provider.requests.length, 1);
});

test("long runs enable the round judge by default", async () => {
  const previous = process.env.ERIX_NO_REFLECTION;
  delete process.env.ERIX_NO_REFLECTION;
  try {
    const provider = createFakeProvider([
      toolResponse("main-1", "work", { round: 1 }),
      { content: [{ type: "text", text: "完成" }], stopReason: "end_turn" },
      judgeResponse({ done: true, confidence: 0.9, reason: "完成", evidence: "已验证" }),
    ]);

    await runDirect({
      provider,
      initialUserMessage: "task",
      executeTool: async () => "ok",
      maxRounds: 16,
      completion: false,
    });

    const judgeRequests = provider.requests.filter((request) => request.messages?.some((message) => (
      message.content?.some((block) => block.type === "text" && block.text.includes("【每轮 Judge】"))
    )));
    assert.equal(judgeRequests.length, 1);
  } finally {
    if (previous === undefined) delete process.env.ERIX_NO_REFLECTION;
    else process.env.ERIX_NO_REFLECTION = previous;
  }
});

test("short runs do not enable the round judge by default", async () => {
  const previous = process.env.ERIX_NO_REFLECTION;
  delete process.env.ERIX_NO_REFLECTION;
  try {
    const provider = createFakeProvider([
      toolResponse("main-1", "work", { round: 1 }),
      { content: [{ type: "text", text: "完成" }], stopReason: "end_turn" },
    ]);

    await runDirect({
      provider,
      initialUserMessage: "task",
      executeTool: async () => "ok",
      maxRounds: 15,
      completion: false,
    });

    assert.equal(provider.requests.some((request) => request.messages?.some((message) => (
      message.content?.some((block) => block.type === "text" && block.text.includes("【每轮 Judge】"))
    ))), false);
  } finally {
    if (previous === undefined) delete process.env.ERIX_NO_REFLECTION;
    else process.env.ERIX_NO_REFLECTION = previous;
  }
});

test("explicit reflection false disables the default round judge", async () => {
  const provider = createFakeProvider([
    toolResponse("main-1", "work", { round: 1 }),
    { content: [{ type: "text", text: "完成" }], stopReason: "end_turn" },
  ]);

  await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async () => "ok",
    maxRounds: 16,
    completion: false,
    reflection: false,
  });

  assert.equal(provider.requests.some((request) => request.messages?.some((message) => (
    message.content?.some((block) => block.type === "text" && block.text.includes("【每轮 Judge】"))
  ))), false);
});

test("ERIX_NO_REFLECTION disables automatic reflection", async () => {
  const previous = process.env.ERIX_NO_REFLECTION;
  process.env.ERIX_NO_REFLECTION = "1";
  try {
    const provider = createFakeProvider([
      toolResponse("main-1", "work", { round: 1 }),
      { content: [{ type: "text", text: "完成" }], stopReason: "end_turn" },
    ]);

    await runDirect({
      provider,
      initialUserMessage: "task",
      executeTool: async () => "ok",
      maxRounds: 16,
      completion: false,
    });

    assert.equal(provider.requests.some((request) => request.messages?.some((message) => (
      message.content?.some((block) => block.type === "text" && block.text.includes("【每轮 Judge】"))
    ))), false);
  } finally {
    if (previous === undefined) delete process.env.ERIX_NO_REFLECTION;
    else process.env.ERIX_NO_REFLECTION = previous;
  }
});

test("round judge decisions are persisted in round records", async () => {
  const store = createMemoryTranscriptStore();
  const judge = createFakeProvider([
    judgeResponse({ done: true, confidence: 0.9, reason: "交付", evidence: "产物存在" }),
  ]);
  await runDirect({
    provider: createFakeProvider([{
      content: [{ type: "text", text: "完成" }],
      stopReason: "end_turn",
    }]),
    initialUserMessage: "task",
    executeTool: async () => "unused",
    maxRounds: 1,
    completion: false,
    reflection: { enabled: true, judge: { provider: judge } },
    store,
    runId: "judge-record",
  });

  const record = (await store.load("judge-record")).find((entry) => entry.round === 1);
  // issue #1251：入账快照改 JSON 往返后，值为 `undefined` 的 `direction` 成员与 file store（落 JSON
  // 盘）同形：**缺席**而不是带一个 `undefined` 值。旧断言里的 `direction: undefined` 钉的正是
  // 「memory 用 structuredClone 把 undefined 养回值域」这条已修除的分叉（判据一）。
  assert.deepEqual(record.judge, {
    done: true,
    confidence: 0.9,
    reason: "交付",
    evidence: "产物存在",
    directionReason: "",
  });
});

test("low-confidence done falls back to existing logic, no deadlock (reviewer P2#1)", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: '{"done":true,"summary":"完成","output":"结果"}' }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    { content: [{ type: "text", text: '{"done":true,"confidence":0.5,"reason":"低置信"}' }], stopReason: "end_turn" },
  ]);
  const result = await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async () => "ok",
    maxRounds: 3,
    completion: false,
    reflection: { enabled: true, judge: { provider: judge } },
  });
  // conf<0.7: 不走 judge_done；end_turn 无工具 → 正常 complete 停，不死锁
  assert.notEqual(result.termination.reason, "judge_done");
  assert.ok(result.rounds <= 2);
});

test("judge disables after consecutive failures reaching the limit (reviewer P2#2)", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "tool_use", id: "w1", name: "work", input: {} }], stopReason: "tool_use" },
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([{ throw: new Error("boom"), times: 20 }]);
  const result = await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async () => "ok",
    maxRounds: 5,
    completion: { signals: [], maxNoToolRounds: 3 },
    reflection: { enabled: true, judgeFailureLimit: 2, judge: { provider: judge } },
  });
  // judge 失败 2 次后关闭 → judge.requests 停在 2，后续轮不再调
  assert.equal(judge.requests.length, 2);
  assert.ok(result.rounds >= 2);
  assert.ok(["end_turn", "no_tool"].includes(result.termination.reason));
});

test("ERIX_NO_ROUND_JUDGE env disables the round judge (reviewer P2#3)", async () => {
  const prev = process.env.ERIX_NO_ROUND_JUDGE;
  process.env.ERIX_NO_ROUND_JUDGE = "1";
  try {
    const provider = createFakeProvider([
      { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
    ]);
    const judge = createFakeProvider([{ content: [{ type: "text", text: '{"done":true,"confidence":0.9}' }], stopReason: "end_turn" }]);
    await runDirect({
      provider,
      initialUserMessage: "task",
      executeTool: async () => "ok",
      maxRounds: 2,
      completion: false,
      reflection: { enabled: true, judge: { provider: judge } },
    });
    // round judge 关闭时不应发出 round-judge 请求。
    const roundJudgeCalls = judge.requests.filter((r) => (
      r.temperature === 0 && r.maxTokens === 1024
    )).length;
    assert.equal(roundJudgeCalls, 0);
  } finally {
    if (prev === undefined) delete process.env.ERIX_NO_ROUND_JUDGE;
    else process.env.ERIX_NO_ROUND_JUDGE = prev;
  }
});

test("buildTimeline pairs outputs by tool_use_id even when results arrive out of order (reviewer)", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "task" }] },
    {
      role: "assistant",
      content: [
        { type: "tool_use", id: "a", name: "exec", input: { command: "./sim 208" } },
        { type: "tool_use", id: "b", name: "writeFile", input: { path: "g.txt", content: "x" } },
        { type: "tool_use", id: "c", name: "exec", input: { command: "./sim 20000" } },
      ],
    },
    {
      role: "user",
      content: [
        // b 的结果先到，然后 a、c —— 乱序
        { type: "tool_result", tool_use_id: "b", content: "written" },
        { type: "tool_result", tool_use_id: "c", content: "10000" },
        { type: "tool_result", tool_use_id: "a", content: "104" },
      ],
    },
  ];

  const result = buildTimeline(messages, 1);
  // 状态按 tool_use_id 配对到正确调用，不因结果乱序错配
  const sim208 = result.toolCalls.find((c) => c.arg === "./sim 208");
  const sim20000 = result.toolCalls.find((c) => c.arg === "./sim 20000");
  const write = result.toolCalls.find((c) => c.arg === "g.txt");
  assert.equal(sim208.status, "ok");
  assert.equal(sim20000.status, "ok");
  assert.equal(write.status, "ok");
});

test("tool-use rounds get transparent interception without preempting prior work", async () => {
  // 前 5 次工具调用照常执行，第 6 次先审计；拦截不影响模型自然收尾
  const provider = createFakeProvider([
    toolResponse("t1", "work", { round: 1 }),
    toolResponse("t2", "work", { round: 2 }),
    toolResponse("t3", "work", { round: 3 }),
    toolResponse("t4", "work", { round: 4 }),
    toolResponse("t5", "work", { round: 5 }),
    toolResponse("t6", "work", { round: 6 }), // 第 6 次调用触发透明审计
    { content: [{ type: "text", text: "任务完成" }], stopReason: "end_turn" }, // 模型自然收尾
  ]);
  const judge = createFakeProvider([
    judgeResponse({ done: false, confidence: 0.8, reason: "方向偏了", evidence: "在写 microsim 而非 gates.txt" }),
    judgeResponse({ done: true, confidence: 0.9, reason: "确认完成", evidence: "允许收尾" }),
  ]);
  const executed = [];
  const result = await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async ({ input }) => {
      executed.push(input.round);
      return "ok";
    },
    maxRounds: 30,
    completion: false,
    reflection: { enabled: true, judgeIntervalRound: 5, judge: { provider: judge } },
  });
  // 第 6 次调用被拦截；随后 end_turn judge 独立完成最终判定
  assert.equal(judge.requests.length, 2);
  assert.equal(result.rounds, 7);
  assert.deepEqual(executed, [1, 2, 3, 4, 5]);
  assert.deepEqual(result.termination, { reason: "judge_done" });
});

test("near-limit interception feeds an extension decision back into the governor", async () => {
  const provider = createFakeProvider([
    ...Array.from({ length: 6 }, (_value, index) => (
      toolResponse(`work-${index + 1}`, "work", { step: index + 1 })
    )),
    { content: [{ type: "text", text: "最终结论" }], stopReason: "end_turn" },
  ]);
  const decision = {
    done: false,
    confidence: 0.8,
    reason: "仍需验证",
    evidence: "验证尚未完成",
    direction: "on_track",
    directionReason: "",
    extend: true,
    extendReason: "当前上限不足",
    plan: "完成最后验证",
  };
  const judge = createFakeProvider([judgeResponse(decision)]);
  const events = [];
  const executed = [];

  const result = await runDirect({
    provider,
    initialUserMessage: "完成验证任务",
    executeTool: async ({ input }) => {
      executed.push(input.step);
      return "ok";
    },
    maxRounds: 5,
    completion: false,
    reflection: {
      enabled: true,
      roundJudge: false,
      judgeIntervalRound: 3,
      extensionStep: 2,
      maxExtensions: 1,
      maxRoundsCap: 20,
      judge: { provider: judge },
    },
    capabilities: { hooks: { onJudge: (info) => events.push(info) } },
  });

  assert.equal(result.rounds, 7);
  assert.equal(executed.length, 6);
  assert.equal(judge.requests.length, 1);
  const prompt = judge.requests[0].messages[0].content[0].text;
  assert.match(prompt, /预算事实：当前预算轮 r=4\/5；扩轮次数 0\/1/);
  assert.match(prompt, /"extend":true\|false/);
  assert.deepEqual(events[0], {
    model: "fake-model",
    round: 4,
    kind: "round",
    tool: {
      id: "work-4",
      name: "work",
      input: { step: 4 },
    },
    decision,
    action: "extend",
    passThrough: "on_track",
    raw: JSON.stringify(decision),
  });
  assert.match(
    provider.requests[4].messages.at(-1).content[0].text,
    /下一步：完成最后验证/,
  );
});

test("transparent interception returns correction evidence without executing the tool", async () => {
  const provider = createFakeProvider([
    toolResponse("t1", "work", { round: 1 }),
    toolResponse("t2", "work", { round: 2 }),
    toolResponse("t3", "work", { round: 3 }),
    toolResponse("t4", "work", { round: 4 }),
    toolResponse("t5", "work", { round: 5 }),
    toolResponse("t6", "work", { round: 6 }), // 第 6 次调用触发审计
    { content: [{ type: "text", text: "收到，改方向" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    judgeResponse({ done: false, confidence: 0.8, reason: "方向偏了", evidence: "写 microsim 而非 gates.txt" }),
  ]);
  const executed = [];
  await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async ({ input }) => {
      executed.push(input.round);
      return "ok";
    },
    maxRounds: 20,
    completion: false,
    reflection: {
      enabled: true,
      roundJudge: false,
      judgeIntervalRound: 5,
      judge: { provider: judge },
    },
  });
  assert.deepEqual(executed, [1, 2, 3, 4, 5]);
  const text = provider.requests.at(-1).messages.flatMap((m) => m.content ?? [])
    .filter((b) => b.type === "tool_result").map((b) => b.content).join("");
  // issue #1127：本夹具的 task brief 是拉丁的 `"task"` ⇒ 缺省 `"auto"` 判成英文，
  // 所以审计拦截那句钉英文那份字面（中文钉在 `test/control-text-1127.test.js` C 组）。
  assert.match(text, /\[AUDIT INTERCEPT\] The direction may be off/u);
  assert.match(text, /写 microsim 而非 gates\.txt/);
});

test("judge intercept interval defaults to 10 (runtime eval §5.1: the denser default caused false blocks)", async () => {
  const previous = process.env.ERIX_JUDGE_INTERVAL;
  delete process.env.ERIX_JUDGE_INTERVAL;
  try {
    // 6 次工具执行：默认间隔 10 时都不该触发审计（默认 5 时第 6 次会被拦截）
    const provider = createFakeProvider([
      toolResponse("t1", "work", { round: 1 }),
      toolResponse("t2", "work", { round: 2 }),
      toolResponse("t3", "work", { round: 3 }),
      toolResponse("t4", "work", { round: 4 }),
      toolResponse("t5", "work", { round: 5 }),
      toolResponse("t6", "work", { round: 6 }),
      { content: [{ type: "text", text: "收尾" }], stopReason: "end_turn" },
    ]);
    const judge = createFakeProvider([
      judgeResponse({ done: false, confidence: 0.8, reason: "方向偏了", evidence: "未创建产物" }),
    ]);
    const executed = [];
    await runDirect({
      provider,
      initialUserMessage: "task",
      executeTool: async ({ input }) => {
        executed.push(input.round);
        return "ok";
      },
      maxRounds: 20,
      completion: false,
      reflection: { enabled: true, roundJudge: false, judge: { provider: judge } },
    });
    assert.deepEqual(executed, [1, 2, 3, 4, 5, 6]);
    assert.equal(judge.requests.length, 0);
  } finally {
    if (previous === undefined) delete process.env.ERIX_JUDGE_INTERVAL;
    else process.env.ERIX_JUDGE_INTERVAL = previous;
  }
});

test("ERIX_JUDGE_INTERVAL overrides the intercept interval and invalid values fall back to the default", async () => {
  const previous = process.env.ERIX_JUDGE_INTERVAL;
  const runWithTools = async (toolCount) => {
    const responses = [];
    for (let round = 1; round <= toolCount; round += 1) {
      responses.push(toolResponse(`t${round}`, "work", { round }));
    }
    responses.push({ content: [{ type: "text", text: "收尾" }], stopReason: "end_turn" });
    const provider = createFakeProvider(responses);
    const judge = createFakeProvider([
      judgeResponse({ done: false, confidence: 0.8, reason: "方向偏了", evidence: "未创建产物" }),
    ]);
    const executed = [];
    await runDirect({
      provider,
      initialUserMessage: "task",
      executeTool: async ({ input }) => {
        executed.push(input.round);
        return "ok";
      },
      maxRounds: 20,
      completion: false,
      reflection: { enabled: true, roundJudge: false, judge: { provider: judge } },
    });
    return { executed, judgeCalls: judge.requests.length, provider };
  };
  try {
    // 间隔 3：前 3 次执行计数到 3，第 4 次先审计（done:false → 拦截未执行）
    process.env.ERIX_JUDGE_INTERVAL = "3";
    const overridden = await runWithTools(4);
    assert.deepEqual(overridden.executed, [1, 2, 3]);
    assert.equal(overridden.judgeCalls, 1);
    const intercepted = overridden.provider.requests.at(-1).messages
      .flatMap((m) => m.content ?? []).filter((b) => b.type === "tool_result")
      .map((b) => b.content).join("");
    // issue #1127：夹具 brief `"task"`（拉丁）⇒ 拦截正文现在是英文。
    assert.match(intercepted, /\[AUDIT INTERCEPT\] The direction may be off/u);

    // 非法值（非正整数）忽略 → 回退默认 10：6 次执行都不触发审计
    process.env.ERIX_JUDGE_INTERVAL = "abc";
    const invalid = await runWithTools(6);
    assert.deepEqual(invalid.executed, [1, 2, 3, 4, 5, 6]);
    assert.equal(invalid.judgeCalls, 0);
  } finally {
    if (previous === undefined) delete process.env.ERIX_JUDGE_INTERVAL;
    else process.env.ERIX_JUDGE_INTERVAL = previous;
  }
});

test("transparent interception releases the exact cached tool call when approved and keeps on-track execution unannotated", async () => {
  const provider = createFakeProvider([
    toolResponse("first", "work", { step: 1 }),
    toolResponse("second", "writeFile", { path: "result.txt", content: "42" }),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    judgeResponse({
      done: true,
      confidence: 0.9,
      reason: "方向正确",
      evidence: "目标一致",
      direction: "on_track",
      directionReason: "正在推进目标",
    }),
  ]);
  const calls = [];
  const result = await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async (options) => {
      calls.push(options);
      return "ok";
    },
    maxRounds: 5,
    completion: false,
    reflection: {
      enabled: true,
      roundJudge: false,
      judgeIntervalRound: 1,
      judge: { provider: judge },
    },
  });

  assert.equal(judge.requests.length, 1);
  assert.deepEqual(calls.map(({ id, name, input }) => ({ id, name, input })), [
    { id: "first", name: "work", input: { step: 1 } },
    { id: "second", name: "writeFile", input: { path: "result.txt", content: "42" } },
  ]);
  const secondResult = result.transcript.flatMap((message) => message.content ?? [])
    .find((block) => block.tool_use_id === "second");
  assert.equal(secondResult.content, "ok");
});

test("transparent interception executes done tools marked off-track and appends a direction hint", async () => {
  const provider = createFakeProvider([
    toolResponse("first", "work", { step: 1 }),
    toolResponse("second", "work", { step: 2 }),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    judgeResponse({
      done: true,
      confidence: 0.9,
      reason: "允许执行",
      evidence: "工具调用本身有效",
      direction: "off_track",
      directionReason: "连续反复调试同一实现细节",
    }),
  ]);
  const executed = [];
  const result = await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async ({ input }) => {
      executed.push(input.step);
      return "ok";
    },
    maxRounds: 5,
    completion: false,
    reflection: {
      enabled: true,
      roundJudge: false,
      judgeIntervalRound: 1,
      judge: { provider: judge },
    },
  });

  assert.deepEqual(executed, [1, 2]);
  // 方向提示为独立 user text 消息（不污染 tool_result 事实链）
  // issue #1127：夹具 brief `"task"`（拉丁）⇒ 提示外壳现在是英文（`directionReason` 本身是
  // judge 给的中文，逐字透传，不在本单翻译范围）。
  const toolResultBlock = result.transcript.flatMap((message) => message.content ?? [])
    .find((block) => block.tool_use_id === "second");
  assert.doesNotMatch(toolResultBlock.content, /direction hint/u);
  assert.doesNotMatch(toolResultBlock.content, /AUDIT INTERCEPT/u);
  const hintText = result.transcript
    .filter((message) => message.role === "user")
    .flatMap((message) => message.content ?? [])
    .filter((block) => block?.type === "text")
    .map((block) => block.text)
    .find((text) => /direction hint: 连续反复调试同一实现细节/u.test(text ?? ""));
  assert.ok(hintText, "应存在独立的方向提示 user 消息");
});

test("transparent interception emits an executed onJudge event when approved", async () => {
  const provider = createFakeProvider([
    toolResponse("first", "work", { step: 1 }),
    toolResponse("second", "writeFile", { path: "result.txt", content: "42" }),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const decision = {
    done: true,
    confidence: 0.9,
    reason: "方向正确",
    evidence: "目标一致",
    direction: "on_track",
    directionReason: "正在推进目标",
  };
  const judge = createFakeProvider([judgeResponse(decision)]);
  const events = [];

  await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async () => "ok",
    maxRounds: 5,
    completion: false,
    reflection: {
      enabled: true,
      roundJudge: false,
      judgeIntervalRound: 1,
      judge: { provider: judge },
    },
    capabilities: { hooks: { onJudge: (info) => events.push(info) } },
  });

  assert.deepEqual(events, [{
    model: "fake-model",
    kind: "intercept",
    tool: { id: "second", name: "writeFile", input: { path: "result.txt", content: "42" } },
    decision,
    action: "executed",
    // judge 原文落盘（未截断，此处短）
    raw: JSON.stringify(decision),
  }]);
});

test("transparent interception emits a blocked onJudge event when denied", async () => {
  const provider = createFakeProvider([
    toolResponse("first", "work", { step: 1 }),
    toolResponse("second", "work", { step: 2 }),
    { content: [{ type: "text", text: "改方向后收尾" }], stopReason: "end_turn" },
  ]);
  const decision = {
    done: false,
    confidence: 0.8,
    reason: "方向偏了",
    evidence: "需要重新确认目标",
    direction: "off_track",
    directionReason: "当前方法反复失败",
  };
  const judge = createFakeProvider([judgeResponse(decision)]);
  const events = [];
  const executed = [];

  await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async ({ input }) => {
      executed.push(input.step);
      return "ok";
    },
    maxRounds: 5,
    completion: false,
    reflection: {
      enabled: true,
      roundJudge: false,
      judgeIntervalRound: 1,
      judge: { provider: judge },
    },
    capabilities: { hooks: { onJudge: (info) => events.push(info) } },
  });

  assert.deepEqual(executed, [1]);
  assert.deepEqual(events, [{
    model: "fake-model",
    kind: "intercept",
    tool: { id: "second", name: "work", input: { step: 2 } },
    decision,
    action: "blocked",
    raw: JSON.stringify(decision),
  }]);
});

test("transparent interception executes on-track calls even when the judge reports done:false", async () => {
  // issue #32 / 运行时评估 §5：任务中途 done:false 是常态，direction 自评 on_track 的调用不该被拦截
  const provider = createFakeProvider([
    toolResponse("first", "work", { step: 1 }),
    toolResponse("second", "writeFile", { path: "result.txt", content: "42" }),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const decision = {
    done: false,
    confidence: 0.6,
    reason: "任务尚未完成",
    evidence: "还剩两项验证",
    direction: "on_track",
    directionReason: "正在按计划推进",
  };
  const judge = createFakeProvider([judgeResponse(decision)]);
  const events = [];
  const calls = [];

  const result = await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async ({ id, name, input }) => {
      calls.push({ id, name, input });
      return "ok";
    },
    maxRounds: 5,
    completion: false,
    reflection: {
      enabled: true,
      roundJudge: false,
      judgeIntervalRound: 1,
      judge: { provider: judge },
    },
    capabilities: { hooks: { onJudge: (info) => events.push(info) } },
  });

  // 工具照常执行（第二个调用没有被取消）
  assert.deepEqual(calls, [
    { id: "first", name: "work", input: { step: 1 } },
    { id: "second", name: "writeFile", input: { path: "result.txt", content: "42" } },
  ]);
  const secondResult = result.transcript.flatMap((message) => message.content ?? [])
    .find((block) => block.tool_use_id === "second");
  assert.equal(secondResult.content, "ok");
  // 执行状态只住 `erix.executionStatus`（工单 261014 T2 停写顶层旧同名键）。
  assert.equal(secondResult.erix?.executionStatus, undefined);
  // 无【审计拦截】文本注入
  const toolResultText = result.transcript.flatMap((message) => message.content ?? [])
    .filter((block) => block?.type === "tool_result")
    .map((block) => String(block.content)).join("\n");
  assert.doesNotMatch(toolResultText, /审计拦截/);
  // judge 事件仍可区分放行：action=executed + passThrough=on_track
  assert.deepEqual(events, [{
    model: "fake-model",
    kind: "intercept",
    tool: { id: "second", name: "writeFile", input: { path: "result.txt", content: "42" } },
    decision,
    action: "executed",
    passThrough: "on_track",
    raw: JSON.stringify(decision),
  }]);
});

test("transparent interception still blocks done:false calls marked off-track", async () => {
  const provider = createFakeProvider([
    toolResponse("first", "work", { step: 1 }),
    toolResponse("second", "work", { step: 2 }),
    { content: [{ type: "text", text: "改方向后收尾" }], stopReason: "end_turn" },
  ]);
  const decision = {
    done: false,
    confidence: 0.8,
    reason: "方向偏了",
    evidence: "需要重新确认目标",
    direction: "off_track",
    directionReason: "当前方法反复失败",
  };
  const judge = createFakeProvider([judgeResponse(decision)]);
  const events = [];
  const executed = [];

  const result = await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async ({ input }) => {
      executed.push(input.step);
      return "ok";
    },
    maxRounds: 5,
    completion: false,
    reflection: {
      enabled: true,
      roundJudge: false,
      judgeIntervalRound: 1,
      judge: { provider: judge },
    },
    capabilities: { hooks: { onJudge: (info) => events.push(info) } },
  });

  // done:false + 非 on_track（off_track/uncertain/缺失）维持拦截：第二个调用未执行
  assert.deepEqual(executed, [1]);
  const auditText = result.transcript.flatMap((message) => message.content ?? [])
    .filter((block) => block?.type === "tool_result")
    .map((block) => String(block.content)).join("\n");
  // issue #1127：夹具 brief `"task"`（拉丁）⇒ 拦截正文现在是英文。
  assert.match(auditText, /\[AUDIT INTERCEPT\] The direction may be off/u);
  assert.deepEqual(events, [{
    model: "fake-model",
    kind: "intercept",
    tool: { id: "second", name: "work", input: { step: 2 } },
    decision,
    action: "blocked",
    raw: JSON.stringify(decision),
  }]);
});

test("transparent interception emits degraded when the judge fails", async () => {
  const provider = createFakeProvider([
    toolResponse("first", "work", { step: 1 }),
    toolResponse("second", "work", { step: 2 }),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([{ throw: new Error("judge unavailable") }]);
  const events = [];

  await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async () => "ok",
    maxRounds: 5,
    completion: false,
    reflection: {
      enabled: true,
      roundJudge: false,
      judgeIntervalRound: 1,
      judge: { provider: judge },
    },
    capabilities: { hooks: { onJudge: (info) => events.push(info) } },
  });

  assert.deepEqual(events, [{
    model: "fake-model",
    kind: "intercept",
    tool: { id: "second", name: "work", input: { step: 2 } },
    decision: null,
    action: "degraded",
    error: "error",
    errorDetail: "judge unavailable",
  }]);
});

test("transparent interception degrades to direct execution when the judge fails", async () => {
  const provider = createFakeProvider([
    toolResponse("first", "work", { step: 1 }),
    toolResponse("second", "work", { step: 2 }),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([{ throw: new Error("judge unavailable") }]);
  const executed = [];
  await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async ({ input }) => {
      executed.push(input.step);
      return "ok";
    },
    maxRounds: 5,
    completion: false,
    reflection: {
      enabled: true,
      roundJudge: false,
      judgeIntervalRound: 1,
      judge: { provider: judge },
    },
  });

  assert.deepEqual(executed, [1, 2]);
  assert.equal(judge.requests.length, 1);
});

test("transparent interception degrades to direct execution on timeout", async () => {
  const provider = createFakeProvider([
    toolResponse("first", "work", { step: 1 }),
    toolResponse("second", "work", { step: 2 }),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const requests = [];
  const judge = {
    requests,
    async chat(request) {
      requests.push(request);
      await new Promise((resolve) => setTimeout(resolve, 30));
      return judgeResponse({ done: false, confidence: 1, reason: "late", evidence: "late" });
    },
  };
  const executed = [];
  await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async ({ input }) => {
      executed.push(input.step);
      return "ok";
    },
    maxRounds: 5,
    completion: false,
    reflection: {
      enabled: true,
      roundJudge: false,
      judgeIntervalRound: 1,
      judgeInterceptTimeoutMs: 5,
      judge: { provider: judge },
    },
  });

  assert.deepEqual(executed, [1, 2]);
  assert.equal(judge.requests.length, 1);
});

test("transparent interception resets its counter after an audit", async () => {
  // 关闭 wrapup 归一化（它与 intercept 共用 judge provider，会干扰计数断言）
  // 确保 wrapup 归一化关闭（代码读 ERIX_WRAPUP_NORMALIZE，非 "1" 即关）——避免纯文本 end_turn 触发归一化消耗共享 judge provider
  const prev = process.env.ERIX_WRAPUP_NORMALIZE;
  process.env.ERIX_WRAPUP_NORMALIZE = "";
  try {
    const provider = createFakeProvider([
      toolResponse("first", "work", { step: 1 }),
      toolResponse("second", "work", { step: 2 }),
      toolResponse("third", "work", { step: 3 }),
      { content: [{ type: "text", text: '{"done":true,"output":"收尾"}' }], stopReason: "end_turn" },
    ]);
    const judge = createFakeProvider([
      judgeResponse({ done: true, confidence: 0.9, reason: "继续", evidence: "仍在目标方向" }),
    ]);
    const executed = [];
    await runDirect({
      provider,
      initialUserMessage: "task",
      executeTool: async ({ input }) => {
        executed.push(input.step);
        return "ok";
      },
      maxRounds: 5,
      completion: false,
      reflection: {
        enabled: true,
        roundJudge: false,
        judgeIntervalRound: 1,
        judge: { provider: judge },
      },
    });

    assert.deepEqual(executed, [1, 2, 3]);
    // judgeIntervalRound=1: 工具1 计数到 1，工具2 拦截审计（重置），工具3 不再拦截 → 仅 1 次 judge
    assert.equal(judge.requests.length, 1);
  } finally {
    if (prev === undefined) delete process.env.ERIX_WRAPUP_NORMALIZE;
    else process.env.ERIX_WRAPUP_NORMALIZE = prev;
  }
});

test("round judge decision event carries the call usage for transcript accounting (issue #33 B)", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "完成" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([{
    ...judgeResponse({ done: true, confidence: 0.9, reason: "已完成", evidence: "验证通过" }),
    usage: { input_tokens: 1234, output_tokens: 56 },
  }]);
  const events = [];

  await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async () => "unused",
    maxRounds: 1,
    completion: false,
    reflection: { enabled: true, judge: { provider: judge } },
    capabilities: { hooks: { onJudge: (info) => events.push(info) } },
  });

  assert.deepEqual(events, [{
    model: "fake-model",
    round: 1,
    kind: "round",
    decision: {
      done: true,
      confidence: 0.9,
      reason: "已完成",
      evidence: "验证通过",
      direction: undefined,
      directionReason: "",
    },
    action: "judge_done",
    usage: { input_tokens: 1234, output_tokens: 56 },
    raw: JSON.stringify({ done: true, confidence: 0.9, reason: "已完成", evidence: "验证通过" }),
  }]);
});

test("round judge parse failure still reports usage on the degraded event (review fix)", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  // decision 文本不可解析（parse 失败），但 response.usage 已可取得。
  const judge = createFakeProvider([{
    content: [{ type: "text", text: "totally not a json decision" }],
    usage: { input_tokens: 432, output_tokens: 7 },
    times: 5,
  }]);
  const events = [];

  const result = await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async () => "unused",
    maxRounds: 1,
    completion: false,
    reflection: { enabled: true, judge: { provider: judge } },
    capabilities: { hooks: { onJudge: (info) => events.push(info) } },
  });

  assert.deepEqual(result.termination, { reason: "end_turn" });
  assert.deepEqual(events, [{
    model: "fake-model",
    round: 1,
    kind: "round",
    decision: null,
    action: "degraded",
    error: "parse",
    usage: { input_tokens: 432, output_tokens: 7 },
    raw: "totally not a json decision",
  }]);
});

test("intercept judge parse failure still reports usage on the degraded event (review fix)", async () => {
  const provider = createFakeProvider([
    toolResponse("first", "work", { step: 1 }),
    toolResponse("second", "work", { step: 2 }),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([{
    content: [{ type: "text", text: "not parseable at all" }],
    usage: { input_tokens: 99, output_tokens: 3 },
  }]);
  const events = [];
  const executed = [];

  await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async ({ input }) => {
      executed.push(input.step);
      return "ok";
    },
    maxRounds: 5,
    completion: false,
    reflection: {
      enabled: true,
      roundJudge: false,
      judgeIntervalRound: 1,
      judge: { provider: judge },
    },
    capabilities: { hooks: { onJudge: (info) => events.push(info) } },
  });

  assert.deepEqual(events, [{
    model: "fake-model",
    kind: "intercept",
    tool: { id: "second", name: "work", input: { step: 2 } },
    decision: null,
    action: "degraded",
    error: "parse",
    usage: { input_tokens: 99, output_tokens: 3 },
    // parse 失败但 response 存在：raw 照常带出（可审计性）
    raw: "not parseable at all",
  }]);
  // degraded 后工具照常执行（既有行为不变）。
  assert.deepEqual(executed, [1, 2]);
});

test("intercept judge event carries usage and omits it on timeout (issue #33 B)", async () => {
  const provider = createFakeProvider([
    toolResponse("first", "work", { step: 1 }),
    toolResponse("second", "work", { step: 2 }),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const usageDecision = {
    done: false,
    confidence: 0.6,
    reason: "任务尚未完成",
    evidence: "还剩两项验证",
    direction: "on_track",
    directionReason: "正在按计划推进",
  };
  const judge = createFakeProvider([{
    ...judgeResponse(usageDecision),
    usage: { input_tokens: 777, output_tokens: 12 },
  }]);
  const events = [];

  await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async () => "ok",
    maxRounds: 5,
    completion: false,
    reflection: {
      enabled: true,
      roundJudge: false,
      judgeIntervalRound: 1,
      judge: { provider: judge },
    },
    capabilities: { hooks: { onJudge: (info) => events.push(info) } },
  });

  assert.deepEqual(events, [{
    model: "fake-model",
    kind: "intercept",
    tool: { id: "second", name: "work", input: { step: 2 } },
    decision: {
      done: false,
      confidence: 0.6,
      reason: "任务尚未完成",
      evidence: "还剩两项验证",
      direction: "on_track",
      directionReason: "正在按计划推进",
    },
    action: "executed",
    passThrough: "on_track",
    usage: { input_tokens: 777, output_tokens: 12 },
    raw: JSON.stringify(usageDecision),
  }]);

  // 超时路径：usage 缺省、事件其余字段不变、不炸。
  const slowJudge = {
    async chat() {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return {
        ...judgeResponse({ done: false, confidence: 1, reason: "late", evidence: "late" }),
        usage: { input_tokens: 1, output_tokens: 2 },
      };
    },
  };
  const timeoutEvents = [];
  await runDirect({
    provider: createFakeProvider([
      toolResponse("first", "work", { step: 1 }),
      toolResponse("second", "work", { step: 2 }),
      { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
    ]),
    initialUserMessage: "task",
    executeTool: async () => "ok",
    maxRounds: 5,
    completion: false,
    reflection: {
      enabled: true,
      roundJudge: false,
      judgeIntervalRound: 1,
      judgeInterceptTimeoutMs: 5,
      judge: { provider: slowJudge },
    },
    capabilities: { hooks: { onJudge: (info) => timeoutEvents.push(info) } },
  });

  assert.deepEqual(timeoutEvents, [{
    model: "fake-model",
    kind: "intercept",
    tool: { id: "second", name: "work", input: { step: 2 } },
    decision: null,
    action: "degraded",
    error: "timeout",
    errorDetail: "Judge interception timed out",
  }]);
  assert.equal("usage" in timeoutEvents[0], false);
});

test("readonly tools pass through interception even when off-track, exec stays blocked (issue #33 C)", async () => {
  const provider = createFakeProvider([
    toolResponse("first", "readFile", { path: "src/a.js" }),
    toolResponse("second", "exec", { command: "rm -rf build" }),
    toolResponse("third", "readFile", { path: "src/b.js" }),
    toolResponse("fourth", "readFile", { path: "src/c.js" }),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  // 两次拦截（judgeIntervalRound=1：每第 2 个工具触发审计，1/3 直通）：
  // 工具2 exec（写路径，应 blocked），工具4 readFile（只读，应放行）。
  const decisionExec = {
    done: false,
    confidence: 0.8,
    reason: "方向偏了",
    evidence: "需要重新确认目标",
    direction: "off_track",
    directionReason: "当前方法反复失败",
  };
  const decisionRead = {
    done: false,
    confidence: 0.8,
    reason: "方向偏了",
    evidence: "需要重新确认目标",
    direction: "off_track",
    directionReason: "当前方法反复失败",
  };
  const judge = createFakeProvider([judgeResponse(decisionExec), judgeResponse(decisionRead)]);
  const events = [];
  const executed = [];

  const result = await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async ({ name, input }) => {
      executed.push({ name, input });
      return "ok";
    },
    maxRounds: 10,
    completion: false,
    reflection: {
      enabled: true,
      roundJudge: false,
      judgeIntervalRound: 1,
      judge: { provider: judge },
    },
    capabilities: { hooks: { onJudge: (info) => events.push(info) } },
  });

  // 只读 readFile 照常执行；exec 在同决策下仍 blocked。
  assert.deepEqual(executed, [
    { name: "readFile", input: { path: "src/a.js" } },
    { name: "readFile", input: { path: "src/b.js" } },
    { name: "readFile", input: { path: "src/c.js" } },
  ]);
  const readResult = result.transcript.flatMap((message) => message.content ?? [])
    .find((block) => block.tool_use_id === "fourth");
  assert.equal(readResult.content, "ok");
  assert.equal(readResult.erix?.executionStatus, undefined);
  const execResult = result.transcript.flatMap((message) => message.content ?? [])
    .find((block) => block.tool_use_id === "second");
  // issue #1127：夹具 brief 以拉丁为主 ⇒ 【审计拦截】那一句现在是英文那套字面。
  assert.match(String(execResult.content), /\[AUDIT INTERCEPT\] The direction may be off/u);
  assert.equal(execResult.erix?.executionStatus, "intercepted");
  assert.equal(Object.hasOwn(execResult, "executionStatus"), false, "顶层旧键已退役");

  assert.deepEqual(events, [{
    model: "fake-model",
    kind: "intercept",
    tool: { id: "second", name: "exec", input: { command: "rm -rf build" } },
    decision: decisionExec,
    action: "blocked",
    raw: JSON.stringify(decisionExec),
  }, {
    model: "fake-model",
    kind: "intercept",
    tool: { id: "fourth", name: "readFile", input: { path: "src/c.js" } },
    decision: decisionRead,
    action: "executed",
    passThrough: "readonly",
    raw: JSON.stringify(decisionRead),
  }]);

  // directionHint 照常附加（放行路径也注入提示，供模型换思路）。
  const hintText = result.transcript.flatMap((message) => message.content ?? [])
    .filter((block) => block?.type === "text")
    .map((block) => String(block.text)).join("\n");
  // issue #1127：夹具 brief 以拉丁为主 ⇒ 方向提示的外壳现在是英文（`directionReason` 本身照旧透传）。
  assert.match(hintText, /direction hint/u);
});

test("readonly pass-through also applies to uncertain direction", async () => {
  const provider = createFakeProvider([
    toolResponse("first", "note_read", { key: "nonce" }),
    toolResponse("second", "note_read", { key: "anchor" }),
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const decision = {
    done: false,
    confidence: 0.5,
    reason: "不确定",
    evidence: "上下文不足",
    direction: "uncertain",
    directionReason: "难以判断",
  };
  const judge = createFakeProvider([judgeResponse(decision)]);
  const events = [];
  const executed = [];

  await runDirect({
    provider,
    initialUserMessage: "task",
    executeTool: async ({ input }) => {
      executed.push(input.key);
      return "ok";
    },
    maxRounds: 5,
    completion: false,
    reflection: {
      enabled: true,
      roundJudge: false,
      judgeIntervalRound: 1,
      judge: { provider: judge },
    },
    capabilities: { hooks: { onJudge: (info) => events.push(info) } },
  });

  assert.deepEqual(executed, ["nonce", "anchor"]);
  assert.deepEqual(events, [{
    model: "fake-model",
    kind: "intercept",
    tool: { id: "second", name: "note_read", input: { key: "anchor" } },
    decision,
    action: "executed",
    passThrough: "readonly",
    raw: JSON.stringify(decision),
  }]);
});

// --- issue #307：judge 的候选扫描改由公共入口提供，语义必须一字不变（C2 对拍） ---

/**
 * 迁移前的 `parseJudgeDecision` 对照件（main `9021d74` 的 `src/reflection/judge.js` 逐字搬来，
 * 含它自己那份「从每个 `{` 起扫一次」的私有扫描）。
 * 它存在的唯一理由：证明「改成复用 `parseModelJson` 的 `topOnly:false` 档」没有动过任何语义——
 * 包括那个已知不合口味的行为（外层未闭合时返回**内层残片**，issue #309 才改）。
 */
function legacyJsonCandidates(text) {
  const value = String(text ?? "");
  const candidates = [];
  for (let start = 0; start < value.length; start += 1) {
    if (value[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < value.length; index += 1) {
      const character = value[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === "\"") inString = false;
        continue;
      }
      if (character === "\"") inString = true;
      else if (character === "{") depth += 1;
      else if (character === "}") {
        depth -= 1;
        if (depth === 0) {
          candidates.push(value.slice(start, index + 1));
          break;
        }
      }
    }
  }
  return candidates;
}

function legacyParseJudgeDecision(text) {
  for (const candidate of legacyJsonCandidates(text)) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      if (typeof parsed.done !== "boolean") continue;
      if (!Number.isFinite(parsed.confidence) || parsed.confidence < 0 || parsed.confidence > 1) continue;
      if (parsed.reason !== undefined && typeof parsed.reason !== "string") continue;
      if (parsed.evidence !== undefined && typeof parsed.evidence !== "string") continue;
      if (parsed.extend !== undefined && typeof parsed.extend !== "boolean") continue;
      if (parsed.extendReason !== undefined && typeof parsed.extendReason !== "string") continue;
      if (parsed.plan !== undefined && typeof parsed.plan !== "string") continue;
      const decision = {
        done: parsed.done,
        confidence: parsed.confidence,
        reason: String(parsed.reason ?? ""),
        evidence: String(parsed.evidence ?? ""),
        direction: parsed.direction === "on_track" || parsed.direction === "uncertain"
          || parsed.direction === "off_track" ? parsed.direction : undefined,
        directionReason: typeof parsed.directionReason === "string" ? parsed.directionReason : "",
      };
      if (parsed.extend !== undefined) decision.extend = parsed.extend;
      if (parsed.extendReason !== undefined) decision.extendReason = parsed.extendReason;
      if (parsed.plan !== undefined) decision.plan = parsed.plan;
      return decision;
    } catch {
      // Try the next balanced object in surrounding provider text.
    }
  }
  return null;
}

test("parseJudgeDecision: 外层未闭合 + 内层闭合 ⇒ 照样返回内层决策（every-start 没被动，#309 哨兵）", () => {
  assert.deepEqual(
    parseJudgeDecision('{"outer":{"done":true,"confidence":0.5,"reason":"内层残片"}'),
    {
      done: true,
      confidence: 0.5,
      reason: "内层残片",
      evidence: "",
      direction: undefined,
      directionReason: "",
    },
  );
  // 同上，但第一个不合格候选必须被跳过、继续试下一个（公共入口的单个 value 表达不了这条）
  assert.deepEqual(
    parseJudgeDecision('{"done":"true","confidence":1}{"done":true,"confidence":0.9}'),
    {
      done: true,
      confidence: 0.9,
      reason: "",
      evidence: "",
      direction: undefined,
      directionReason: "",
    },
  );
});

test("parseJudgeDecision 与迁移前逐字对拍：已知形状 + 确定性随机语料 0 差异（C2）", () => {
  const known = [
    '```json\n{"done":true,"confidence":0.9,"reason":"完成","evidence":"测试通过"}\n```',
    '评审结果：{"done":false,"confidence":0.2,"reason":"缺文件","evidence":"无 gates","direction":"off_track","directionReason":"反复调试同一实现"}',
    "不是 JSON",
    '{"done":"true","confidence":1}',
    '{"done":true,"confidence":0.8,"direction":"sideways","directionReason":42}',
    '{"outer":{"done":true,"confidence":0.5,"reason":"内层残片"}',
    '{"done":true,"confidence":1,"plan":"带 {占位} 的尾话"}',
    '{"a":1}{"done":true,"confidence":0}',
    "", null,
  ];
  const atoms = ['{', '}', '"', '\\', '{"done":true,"confidence":0.5}', '{"done":"true","confidence":2}',
    '{"outer":{"done":false,"confidence":0.1}', '{"a":,}', "散文", "```json", "```", " ", "\n",
    '{"confidence":0.4,"done":true,"extend":true,"plan":"p"}', '{"reason":"a\\"}b","done":true,"confidence":0}'];
  let seed = 30516307;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const random = [];
  for (let i = 0; i < 3000; i += 1) {
    const len = 1 + Math.floor(rnd() * 6);
    let s = "";
    for (let k = 0; k < len; k += 1) s += atoms[Math.floor(rnd() * atoms.length)];
    random.push(s);
  }
  for (const input of [...known, ...random]) {
    assert.deepEqual(
      parseJudgeDecision(input),
      legacyParseJudgeDecision(input),
      `迁移前后同输入必须同输出，输入：${JSON.stringify(input)}`,
    );
  }
});

test("buildJudgePrompt 支持 judgePrompt 五键覆盖（intro/instruction/direction/appendix）", () => {
  const prompt = buildJudgePrompt("task", 1, [], [], [], "", {}, undefined, {
    prompt: { intro: "INTRO_X", instruction: "INSTR_X", direction: "DIR_X", appendix: "APPENDIX_X" },
  });
  assert.match(prompt, /INTRO_X/);
  assert.match(prompt, /INSTR_X/);
  assert.match(prompt, /DIR_X/);
  assert.match(prompt, /APPENDIX_X/);
  assert.ok(!prompt.includes("【每轮 Judge】"));
  assert.ok(prompt.indexOf("APPENDIX_X") < prompt.indexOf("只输出 JSON"));
});

test("buildJudgePrompt 只覆盖 appendix 时默认首段/方向句/判定句仍在", () => {
  const prompt = buildJudgePrompt("task", 1, [], [], [], "", {}, undefined, {
    prompt: { appendix: "ONLY_APPENDIX" },
  });
  assert.match(prompt, /【每轮 Judge】/);
  assert.match(prompt, /额外判断方向（direction）/);
  assert.match(prompt, /判断是否已经满足原始任务目标/);
  assert.match(prompt, /ONLY_APPENDIX/);
});

test("buildJudgePrompt 默认（不传 prompt）未被改坏", () => {
  const prompt = buildJudgePrompt("task", 1, [], [], []);
  assert.match(prompt, /【每轮 Judge】/);
  assert.match(prompt, /额外判断方向（direction）/);
  assert.match(prompt, /判断是否已经满足原始任务目标/);
});

test("runToolLoop 将 reflection.judgePrompt 的 system/appendix 透传给 judge 请求", async () => {
  const provider = createFakeProvider([
    { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
  ]);
  const judge = createFakeProvider([
    judgeResponse({ done: true, confidence: 1, reason: "done", evidence: "done" }),
  ]);
  await runDirect({
    provider,
    initialUserMessage: "write one file",
    executeTool: async () => "written",
    maxRounds: 2,
    completion: false,
    reflection: {
      enabled: true,
      roundJudge: true,
      judgePrompt: { system: "CUSTOM_JUDGE_SYSTEM_X", appendix: "APPENDIX_IN_REQUEST" },
      judge: { provider: judge },
    },
  });
  assert.equal(judge.requests[0].system, "CUSTOM_JUDGE_SYSTEM_X");
  const prompt = judge.requests[0].messages[0].content[0].text;
  assert.match(prompt, /APPENDIX_IN_REQUEST/);
});

test("reflection.judgePrompt 校验：非法值启动期抛 TypeError", async () => {
  const base = () => ({
    provider: createFakeProvider([
      { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
    ]),
    initialUserMessage: "write one file",
    executeTool: async () => "written",
    maxRounds: 2,
    completion: false,
  });
  for (const bad of ["x", []]) {
    await assert.rejects(
      () => runDirect({
        ...base(),
        reflection: { enabled: true, judgePrompt: bad, judge: { provider: createFakeProvider([]) } },
      }),
      (err) => err instanceof TypeError
        && err.message.includes("reflection.judgePrompt must be a plain object"),
    );
  }
  await assert.rejects(
    () => runDirect({
      ...base(),
      reflection: {
        enabled: true,
        judgePrompt: { foo: "x" },
        judge: { provider: createFakeProvider([]) },
      },
    }),
    (err) => err instanceof TypeError
      && err.message.includes("reflection.judgePrompt.foo is not accepted"),
  );
  await assert.rejects(
    () => runDirect({
      ...base(),
      reflection: {
        enabled: true,
        judgePrompt: { intro: "" },
        judge: { provider: createFakeProvider([]) },
      },
    }),
    (err) => err instanceof TypeError
      && err.message.includes("reflection.judgePrompt.intro must be a non-empty string"),
  );
});

// issue #1124 评审补丁（第 3 条）：默认提示词**逐字**钉死——不传 options.prompt 时与改动前的完整输出
// 逐字节相等（片段断言看不出多一个空格/换行，这里用整份字面比）。
test("buildJudgePrompt 默认输出与改动前逐字节相同（golden）", () => {
  const prompt = buildJudgePrompt(
    "golden task",
    3,
    [{ round: 3, toolCalls: [{ name: "exec", arg: "npm test", status: "ok" }] }],
    ["src/a.js"],
    ["boom"],
    "### user\ngolden task\n\n### assistant\n已修好",
    { budgetRounds: 3, effectiveMaxRounds: 20, extensionCount: 0, maxExtensions: 2 },
    {
      roundDeliverable: {
        deliverableBlocks: 1, deliverableChars: 10, reasoningBlocks: 1, reasoningChars: 20,
        textualizedBlocks: 0,
      },
      roundStopReason: "end_turn",
    },
  );
  assert.equal(prompt, GOLDEN_DEFAULT_PROMPT);
});

// issue #1124 评审补丁（第 2 条）：appendix 逐字使用（不裁尾空白），只在后面补一个换行作段分隔。
test("judgePrompt.appendix 逐字使用，尾空白不裁", () => {
  const prompt = buildJudgePrompt("task", 1, [], [], [], "", {}, undefined, {
    prompt: { appendix: "RULE_A  \n\n" },
  });
  assert.ok(prompt.includes("RULE_A  \n\n\n"), "appendix 原样出现（尾空白不裁），后面只多一个换行");
  assert.ok(prompt.indexOf("RULE_A  \n\n\n") < prompt.indexOf("只输出 JSON"), "appendix 落在「只输出 JSON」之前");
});

// issue #1124 评审补丁（第 1 条）：非普通对象（带原型链的）必须在启动期被拒。
test("reflection.judgePrompt 拒绝非普通对象（原型链上的键不算）", async () => {
  const inherited = Object.create({ system: "CUSTOM" });
  await assert.rejects(
    () => runDirect({
      provider: createFakeProvider([
        { content: [{ type: "text", text: "done" }], stopReason: "end_turn" },
      ]),
      initialUserMessage: "write one file",
      executeTool: async () => "written",
      maxRounds: 2,
      completion: false,
      reflection: { enabled: true, judgePrompt: inherited, judge: { provider: createFakeProvider([]) } },
    }),
    (err) => err instanceof TypeError
      && err.message.includes("reflection.judgePrompt must be a plain object"),
  );
});

const GOLDEN_DEFAULT_PROMPT = "【每轮 Judge】你是交付评审者，独立判断任务是否完成。不要执行工具，不要相信模型自报。\n\n任务目标：golden task\n已运行轮数：3\n预算事实：当前预算轮 r=3/20；扩轮次数 0/2\n本轮交付物分类（引擎机器事实，与渲染器同一套分类）：assistant 正文块 1 个 / 10 字符；内部自述（reasoning）1 个 / 20 字符；本轮 stop_reason：end_turn。\n时间线（最新在前）：\nR3: exec npm test [ok]\n写过的文件：src/a.js\n最近验证输出：\n（详见完整对话记录）\n最近错误：\nboom\n完整对话记录（原始材料；模型自己写的文字是它的自述与计划，不是已核实的事实）：\n\n### user\ngolden task\n\n### assistant\n已修好\n\n判断是否已经满足原始任务目标。上面的时间线只是索引，完整对话记录才是原始依据；如果任务只在对话文本里交付（没有写文件），这属于正常交付，不能因为“没有写过文件”判 done=false；请依据对话中的实际交付内容判断。若方向错误、关键产物缺失或验证输出不符合目标，done 必须为 false。\n\n额外判断方向（direction）：看时间线模型是否在合理推进（尝试新方法、接近验证、产物渐进），还是深陷单一实现细节反复调试。direction 只是提示，不影响 done。\n交付物硬规则（与上面的机器分类绑定）：\n- assistant 正文块为 0 ⇒ 本轮**没有交付物**：内部自述按渲染器口径「内部自述，不可作为事实依据」，done 必须为 false。\n- 本轮正文若只是自述进度、自承缺项（承认还有东西没写/没做）、或声明还需要再跑一步，done 必须为 false。\n\n自由文本字段语言：reason / evidence / directionReason / extendReason / plan 必须使用与「任务目标」相同的语言书写（任务目标是英文就写英文，不要一律用中文）。\n只输出 JSON，不要输出其他文字：\n{\"done\":true|false,\"confidence\":0-1,\"reason\":\"一句话\",\"evidence\":\"支撑事实\",\"direction\":\"on_track|uncertain|off_track\",\"directionReason\":\"路线判断一句话（可选）\"}";
