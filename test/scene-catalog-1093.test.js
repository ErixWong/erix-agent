// @ts-check
// issue #1093（M3）：目录段渲染（纯函数）的预算与裁剪判据。
import assert from "node:assert/strict";
import test from "node:test";

import { renderSceneCatalog } from "../src/tools/scene-catalog.js";

test("无 deferred 场景（全 direct）⇒ undefined（不注入空段）", () => {
  const scenes = [{ id: "fs", summary: "读写文件", declared: ["readFile"], deferred: [] }];
  assert.equal(renderSceneCatalog(scenes), undefined);
});

test("空清单 / 非法入参 ⇒ undefined", () => {
  assert.equal(renderSceneCatalog([]), undefined);
  assert.equal(renderSceneCatalog(undefined), undefined);
});

test("有未装载 deferred 的场景 ⇒ 逐字渲染一行", () => {
  const scenes = [{ id: "fs", summary: "读写文件、目录与本地 SQLite", declared: ["readFile"], deferred: ["glob", "tree"] }];
  assert.equal(renderSceneCatalog(scenes), "- fs — 读写文件、目录与本地 SQLite（2 个未声明工具）");
});

test("只列还有 deferred 的场景：混合时全 direct 的场景不出现", () => {
  const scenes = [
    { id: "direct_one", summary: "全 direct", declared: ["a"], deferred: [] },
    { id: "has_deferred", summary: "有 deferred", declared: [], deferred: ["x"] },
  ];
  const out = renderSceneCatalog(scenes);
  assert.equal(out, "- has_deferred — 有 deferred（1 个未声明工具）");
  assert.ok(!out.includes("direct_one"));
});

test("行内摘要超长要截断（不得把整段撑爆）", () => {
  const long = "很长".repeat(120); // 240 字符
  const scenes = [{ id: "db", summary: long, declared: [], deferred: ["m"] }];
  const out = renderSceneCatalog(scenes);
  assert.ok(out.length < long.length, "摘要被截断后整行应显著短于原摘要");
  assert.ok(out.endsWith("（1 个未声明工具）"), "截断只作用在摘要段，行尾计数仍在");
  assert.ok(out.includes("…"), "超长摘要带省略号");
});

test("超预算 ⇒ 长度 ≤ maxChars 且尾部有被裁场景的计数", () => {
  const scenes = Array.from({ length: 200 }, (_, i) => ({
    id: `scene_${i}`,
    summary: `第 ${i} 个场景的摘要`,
    declared: [],
    deferred: [`t_${i}`],
  }));
  const maxChars = 400;
  const out = renderSceneCatalog(scenes, { maxChars });
  assert.ok(out.length <= maxChars, `长度 ${out.length} 必须 ≤ ${maxChars}`);
  const m = out.match(/\(\+(\d+) more scene\(s\); narrow with scene_tools\)$/u);
  assert.ok(m, `尾部必须带裁剪计数，实际结尾：${out.slice(-60)}`);
  assert.ok(out.endsWith("more scene(s); narrow with scene_tools)"));
  const omitted = Number(m[1]);
  assert.ok(omitted > 0 && omitted < 200);
  // 已列出的行数 + 被裁掉的场景数 = 总数。
  const shownLines = out.split("\n").length - 1; // 减去尾注那一行
  assert.equal(shownLines + omitted, 200);
});

test("默认上界 4096：大量场景仍不越界", () => {
  const scenes = Array.from({ length: 1000 }, (_, i) => ({
    id: `s${i}`, summary: "摘要", declared: [], deferred: ["d"],
  }));
  const out = renderSceneCatalog(scenes);
  assert.ok(out.length <= 4096, `默认上界必须 ≤ 4096，实际 ${out.length}`);
});
