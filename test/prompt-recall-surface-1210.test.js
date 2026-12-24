// @ts-check
// issue #1210 A（P1-1）：系统提示的 recall_read 指引必须按工具面条件化——
//   · recallRead=false ⇒ 提示词里一个 `recall_read` 字样都不许出现（notes 有/无两分支都测）；
//   · recallRead=true（缺省）⇒ 含 recall_read 指引 + 数值来源 bullet 含「含 recall_read」；
//   · mountedNames ⇒ 追加「本工具面另注册」行，且只出现在名字 ∩ 短语表交集里的名字；
//   · buildCliSystemPrompt 从传入 tools 现推 recallRead / mountedNames（没给 tools 不表态=缺省有）。

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildCliToolsSystemPrompt } from "../bin/tools.js";
import { buildCliSystemPrompt } from "../bin/system-prompt.js";

test("#1210 recallRead=false 时一个 recall_read 字样都不出现（notes 有/无都测）", () => {
  for (const notes of [true, false]) {
    const prompt = buildCliToolsSystemPrompt({ recallRead: false, notes });
    assert.equal(
      (prompt.match(/recall_read/gu) ?? []).length,
      0,
      `recallRead=false（notes=${notes}）时提示词里不许出现 recall_read`,
    );
  }
});

test("#1210 缺省 recallRead=true 含 recall_read 指引与数值来源 bullet", () => {
  const prompt = buildCliToolsSystemPrompt();
  assert.match(prompt, /recall_read\(\{pattern, fromRound, toRound\}\)/u, "必须含 recall_read 检索指引");
  assert.match(prompt, /换 pattern 或收窄轮区间/u, "指引要教换 pattern / 收窄轮区间");
  // notes 缺省 true ⇒ 数值 bullet 是「（含 recall_read）或 note_read」那一份。
  assert.match(prompt, /具体数值必须来自当前工具返回（含 recall_read）或 note_read/u);
  // notes=false 变体的 bullet 也要含「含 recall_read」。
  const noNotes = buildCliToolsSystemPrompt({ notes: false });
  assert.match(noNotes, /具体数值必须来自当前工具返回（含 recall_read），不得编造/u);
});

test("#1210 有笔记时 recall_read 指引接在 note_list→note_read 锚点句之后", () => {
  const prompt = buildCliToolsSystemPrompt({ notes: true, recallRead: true });
  const anchor = "需要早期细节而想不起来时，先 note_list 再 note_read，不要猜。";
  const idx = prompt.indexOf(anchor);
  assert.ok(idx >= 0, "笔记分支的锚点句必须在场");
  const after = prompt.slice(idx + anchor.length, idx + anchor.length + 1 + 20);
  assert.ok(after.includes("笔记没记过"), "recall_read 指引须紧跟锚点句（下一行）");
});

test("#1210 mountedNames 追加「本工具面另注册」行且只含交集名字", () => {
  const prompt = buildCliToolsSystemPrompt({ mountedNames: ["recall_read", "note_read"] });
  const line = /本工具面另注册：[^\n]*/u.exec(prompt)?.[0];
  assert.ok(line, "必须出现「本工具面另注册」行");
  assert.ok(line.includes("recall_read"), "行内应含已传的 recall_read");
  assert.ok(line.includes("note_read"), "行内应含已传的 note_read");
  for (const absent of ["note_take", "note_list", "note_forget", "recall_ask", "scene_tools"]) {
    assert.ok(!line.includes(absent), `未传的名字 ${absent} 不该出现在补充行`);
  }
  // 缺省（不给 mountedNames）⇒ 不输出该行（保持既有 golden 用法）。
  assert.ok(!buildCliToolsSystemPrompt().includes("本工具面另注册："), "缺省不输出补充行");
  // 交集为空 ⇒ 不输出该行。
  assert.ok(!buildCliToolsSystemPrompt({ mountedNames: ["__nope__"] }).includes("本工具面另注册："));
});

test("#1210 buildCliSystemPrompt 从 tools 现推 recallRead / mountedNames", () => {
  const cwd = mkdtempSync(join(tmpdir(), "erix-1210-"));
  const withRecall = buildCliSystemPrompt({ cwd, agents: false, tools: [{ name: "readFile" }, { name: "recall_read" }] });
  assert.match(withRecall.systemPrompt, /recall_read\(\{pattern, fromRound, toRound\}\)/u, "有 recall_read ⇒ 含指引");
  assert.match(withRecall.systemPrompt, /本工具面另注册：[^\n]*recall_read/u, "recall_read 不在 CLI 注册面 ⇒ 进补充行");

  const withoutRecall = buildCliSystemPrompt({ cwd, agents: false, tools: [{ name: "readFile" }] });
  assert.equal(
    (withoutRecall.systemPrompt.match(/recall_read/gu) ?? []).length,
    0,
    "tools 不含 recall_read ⇒ 一个 recall_read 字样都不出现",
  );

  // 没给 tools ⇒ 不表态 = 缺省有（含指引）。
  const defaultSurface = buildCliSystemPrompt({ cwd, agents: false });
  assert.match(defaultSurface.systemPrompt, /recall_read\(\{pattern, fromRound, toRound\}\)/u);
});

test("#1210 评审① MCP 通告按真工具面门控（--tools 滤掉 mcp 就不再说它可用）", () => {
  const cwd = mkdtempSync(join(tmpdir(), "erix-1210-mcp-"));
  // mcpEnabled:true 但 tools 在场且不含 mcp ⇒ 一个「MCP 代理工具」都不出现。
  const filteredOut = buildCliSystemPrompt({ cwd, agents: false, mcpEnabled: true, tools: [{ name: "readFile" }] });
  assert.equal(
    (filteredOut.systemPrompt.match(/MCP 代理工具/gu) ?? []).length,
    0,
    "tools 在场且不含 mcp ⇒ 不得再说 MCP 可用",
  );
  // tools 含 mcp ⇒ 含通告且含新增的 action=status。
  const withMcp = buildCliSystemPrompt({ cwd, agents: false, mcpEnabled: true, tools: [{ name: "mcp" }] });
  assert.match(withMcp.systemPrompt, /MCP 代理工具/u, "tools 含 mcp ⇒ 含通告");
  assert.match(withMcp.systemPrompt, /action=status/u, "通告含 action=status");
  // tools 缺席 ⇒ 不表态 = 沿用 mcpEnabled:true（保持既有行为，project-instructions 测试钉这一点）。
  const noTools = buildCliSystemPrompt({ cwd, agents: false, mcpEnabled: true });
  assert.match(noTools.systemPrompt, /MCP 代理工具/u, "无 tools ⇒ 回退 mcpEnabled");
});

test("#1210 评审② 无笔记+有 recall_read 用专用处境段（不再两条重读指引矛盾）", () => {
  const noNotes = buildCliToolsSystemPrompt({ notes: false, recallRead: true });
  // 新口径：历史原文先 recall_read 检索；确实要最新文件内容才重读源文件。
  assert.match(noNotes, /先用 recall_read\(\{pattern, fromRound, toRound\}\) 在账本里检索/u, "无笔记面要教先 recall_read 检索");
  assert.match(noNotes, /确实要最新文件内容时再重读源文件/u, "重读只在确实要最新内容时");
  // 旧的矛盾追加句（notes 版指引尾巴）不该出现在无笔记专用段里。
  assert.doesNotMatch(noNotes, /确实要最新内容时再重读源文件，并在可见输出说明理由/u, "无笔记段不许是 replace 拼出的矛盾追加句");
  assert.doesNotMatch(noNotes, /需要早期细节而想不起来时，请重读源文件（或改用只读方式复核），不要凭记忆，也不要猜。\n/u, "旧的独立「请重读源文件」句已被专用段取代");
});
