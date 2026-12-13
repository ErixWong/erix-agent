// @ts-check
// 真机冒烟：懒加载（场景 → scene_tools → 下一轮直调）在**真实模型**上仍然成立。
//
// 为什么不进 `npm test`：它要调真实 provider，成本与结果都不确定（模型可能换措辞、换调用顺序）。
// 单元/e2e 用脚本化 provider 钉的是「机制」，这里钉的是「模型真的会用」——两件事，别混。
//
// 用法：
//   node scripts/soak-lazy-load.mjs            # 只打印计划（fixture 目录、模型、预估成本），不发请求
//   node scripts/soak-lazy-load.mjs --yes      # 真跑一次
//
// 判据（任一不成立即 exit 1）：
//   1. `scene_tools` 被调用**恰好一次**（一次装完两个场景；多调说明参数形状或目录段有问题）；
//   2. 三个必需工具都真的执行过（`stats_mean` / `stats_stddev` / `text_slugify`）；
//   3. 诱饵场景 `net` 的工具**从头到尾没有出现**在声明集里；
//   4. 产物文件存在且内容等于期望值（由脚本独立复算，不信模型自述）。
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

const REPO = path.resolve(new URL("..", import.meta.url).pathname);
const CLI = path.join(REPO, "bin", "cli.js");

/** 期望值（脚本自己算，不看模型怎么说）。 */
const NUMBERS = [12, 7, 3, 19, 25, 8, 14, 6, 21, 10, 17, 4];
const MEAN = (NUMBERS.reduce((sum, x) => sum + x, 0) / NUMBERS.length).toFixed(2);
const STDDEV = (() => {
  const mean = NUMBERS.reduce((sum, x) => sum + x, 0) / NUMBERS.length;
  const variance = NUMBERS.reduce((sum, x) => sum + (x - mean) ** 2, 0) / NUMBERS.length;
  return Math.sqrt(variance).toFixed(2);
})();
const TITLE = "Stats Report Q4";
const SLUG = TITLE.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const EXPECTED_FILE = `${SLUG}.md`;
const EXPECTED_BODY = `mean=${MEAN} sd=${STDDEV}`;

const PROMPT = `读当前目录的 data.txt（每行一个数字）。用工具算出这批数字的算术平均值和总体标准差`
  + `（都保留两位小数）。再用工具把标题 "${TITLE}" 转成 slug，把结果写成 <slug>.md，`
  + `文件内容只有一行：mean=<平均值> sd=<标准差>。完成后告诉我文件名和这一行内容。`;

/** 一个技能：N 个 `${id}_*` 工具，描述里刻意混中文（真机场景就是这样）。 */
function skillSource(id, description, tools) {
  // issue #1103：`exposure:"auto"` 改为按 schema token 判定后，这些小诱饵技能（schema < 2,000 token）
  // 会被判 direct ⇒ 每轮都声明、冒烟失效。所以这里给每个工具**显式**标 deferred（它们测的是懒加载机制）。
  const defs = tools.map(([name, text]) => `      { name: ${JSON.stringify(name)}, `
    + `description: ${JSON.stringify(text)}, `
    + "exposure: 'deferred', "
    + "inputSchema: { type: 'object', properties: { values: { type: 'array', items: { type: 'number' } }, "
    + "text: { type: 'string' } }, required: [] } }").join(",\n");
  const execs = tools.map(([name]) => `export function ${name}(input = {}) { return ${JSON.stringify(name)} + ":ok"; }`).join("\n");
  return `export function getSkillDefinition() {
  return {
    schema_version: 1,
    skill: { id: ${JSON.stringify(id)}, entrypoint: "skill.mjs", description: ${JSON.stringify(description)} },
    tools: [
${defs}
    ],
  };
}
${execs}
`;
}

function buildFixture() {
  const root = mkdtempSync(path.join(tmpdir(), "erix-soak-lazy-"));
  const skills = path.join(root, ".erix", "skills");
  mkdirSync(skills, { recursive: true });
  writeFileSync(path.join(root, "data.txt"), `${NUMBERS.join("\n")}\n`, "utf8");

  // 真实实现（让任务真的能做完）：stats 与 strings 的 execute 用真算，不是占位。
  const statsDir = path.join(skills, "stats");
  mkdirSync(statsDir, { recursive: true });
  writeFileSync(path.join(statsDir, "skill.mjs"), `const nums = (v) => (Array.isArray(v?.values) ? v.values.map(Number) : []);
export function stats_mean({ values }) { const a = nums({ values }); return String(a.reduce((s, x) => s + x, 0) / a.length); }
export function stats_stddev({ values }) {
  const a = nums({ values }); const m = a.reduce((s, x) => s + x, 0) / a.length;
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length).toFixed(2);
}
export function stats_median({ values }) { const a = [...nums({ values })].sort((x, y) => x - y); return String(a[Math.floor(a.length / 2)]); }
export function stats_minmax({ values }) { const a = nums({ values }); return Math.min(...a) + ".." + Math.max(...a); }
export function stats_histogram({ values }) { return String(nums({ values }).length); }
export function getSkillDefinition() {
  const one = (name, text) => ({ name, description: text, exposure: "deferred", inputSchema: { type: "object", properties: { values: { type: "array", items: { type: "number" } } }, required: ["values"] } });
  return {
    schema_version: 1,
    skill: { id: "stats", entrypoint: "skill.mjs", description: "数值统计（平均/标准差/中位数/极值/直方图）" },
    tools: [one("stats_mean", "算术平均值"), one("stats_stddev", "总体标准差（保留两位小数）"),
      one("stats_median", "中位数"), one("stats_minmax", "最小/最大值"), one("stats_histogram", "计数")],
  };
}
`, "utf8");

  const stringsDir = path.join(skills, "strings");
  mkdirSync(stringsDir, { recursive: true });
  writeFileSync(path.join(stringsDir, "skill.mjs"), `export function text_slugify({ text }) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
export function text_wordcount({ text }) { return String(String(text).trim().split(/\\s+/).filter(Boolean).length); }
export function text_upper({ text }) { return String(text).toUpperCase(); }
export function text_reverse({ text }) { return [...String(text)].reverse().join(""); }
export function getSkillDefinition() {
  const one = (name, text) => ({ name, description: text, exposure: "deferred", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
  return {
    schema_version: 1,
    skill: { id: "strings", entrypoint: "skill.mjs", description: "文本处理（slug/字数/大写/反转）" },
    tools: [one("text_slugify", "转成 URL slug"), one("text_wordcount", "统计词数"), one("text_upper", "转大写"), one("text_reverse", "反转字符")],
  };
}
`, "utf8");

  // 诱饵：与任务无关，但同样显式 deferred（会出现在目录段里；issue #1103 后小技能不再靠 auto 判 deferred）。
  const netDir = path.join(skills, "net");
  mkdirSync(netDir, { recursive: true });
  writeFileSync(path.join(netDir, "skill.mjs"), skillSource("net", "网络请求（本机未联网，仅占位）", [
    ["net_get", "HTTP GET"], ["net_post", "HTTP POST"], ["net_dns", "DNS 查询"], ["net_ping", "PING"],
  ]), "utf8");

  const transcripts = path.join(root, "transcripts");
  mkdirSync(transcripts, { recursive: true });
  return { root, transcripts };
}

/** 从 transcript 里抽事实：每条消息里的 tool_use 名字、每轮 toolSurface.added。 */
function readFacts(transcriptPath) {
  const names = [];
  const added = [];
  const declared = [];
  /** @type {Set<string>} */
  const seen = new Set();
  const lines = readFileSync(transcriptPath, "utf8").trim().split("\n");
  for (const line of lines) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (Array.isArray(record.toolSurface?.added)) added.push(...record.toolSurface.added);
    // `added` 只记**变化**；首轮就声明的 direct 工具不在这里。`declared` 是该轮完整声明集，
    // 「诱饵没被声明过」必须靠它才查得到（否则诱饵变成 direct 也能混过去）。
    if (Array.isArray(record.toolSurface?.declared)) declared.push(...record.toolSurface.declared);
    // 同一次 tool_use 会同时出现在轮记录的 `messages` 与 `response` 里 ⇒ 必须去重，
    // 否则「scene_tools 调了几次」会被数成两倍（实测踩过）。键用「轮号 + tool_use id」。
    /** @type {Array<{ block: any, key: string }>} */
    const blocks = [];
    for (const message of Array.isArray(record.messages) ? record.messages : []) {
      for (const block of Array.isArray(message?.content) ? message.content : []) blocks.push({ block, key: `${record.round}:${block?.id}` });
    }
    for (const block of Array.isArray(record.response?.content) ? record.response.content : []) blocks.push({ block, key: `${record.round}:${block?.id}` });
    for (const [index, { block, key }] of blocks.entries()) {
      if (block?.type !== "tool_use" || typeof block.name !== "string") continue;
      // 缺 id 的块不能用同一个键去重（会把同一轮的多次调用合并成一次 ⇒ 假通过）。
      const dedupKey = typeof block.id === "string" && block.id !== "" ? key : `${key}#${index}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      names.push(block.name);
    }
  }
  return { toolUses: names, added, declared };
}

function main() {
  const confirmed = process.argv.includes("--yes");
  const { root, transcripts } = buildFixture();
  const model = (() => {
    try {
      const config = JSON.parse(readFileSync(path.join(homedir(), ".erix", "config.json"), "utf8"));
      return config?.slots?.default?.model ?? "(未知)";
    } catch {
      return "(读不到 ~/.erix/config.json)";
    }
  })();

  console.log("== 真机冒烟：懒加载 ==");
  console.log(`fixture: ${root}`);
  console.log(`模型: ${model}（~/.erix/config.json 的 default 槽位）`);
  console.log(`场景: stats(5, deferred) / strings(4, deferred) / net(4, deferred, 诱饵)`);
  console.log(`预估: 1 次 run，约 4–8 轮，≈ 25k input / 1k output token`);

  if (!confirmed) {
    console.log("\n未加 --yes ⇒ 只打印计划，不发请求。");
    rmSync(root, { recursive: true, force: true });
    return 0;
  }

  // `--no-notes --no-todo`：这两组工具的默认落点是真实 `~/.erix/{notes,todos}`，
  // 冒烟不该碰用户数据（任务本身也不需要它们）。
  const run = spawnSync(process.execPath, [CLI, "chat", PROMPT, "--max-rounds", "10", "--dir", transcripts, "--no-notes", "--no-todo"], {
    cwd: root,
    encoding: "utf8",
    timeout: 15 * 60 * 1000,
  });
  const log = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  const failures = [];
  if (run.status !== 0 && run.status !== 4) failures.push(`CLI 退出码 ${run.status}（0/4 才算正常收尾）`);

  // 目录里会有 `<run>.jsonl` 与 `<run>.recovery.jsonl`：后者是续跑账本，工具调用不在里面。
  // 选**主 transcript**（按体积最大那条最稳，不依赖命名细节）。
  const files = readdirSync(transcripts)
    .filter((name) => name.endsWith(".jsonl") && !name.endsWith(".recovery.jsonl"))
    .map((name) => ({ name, size: statSync(path.join(transcripts, name)).size }))
    .sort((left, right) => right.size - left.size)
    .map((entry) => entry.name);
  if (files.length === 0) failures.push("transcript 目录里没有 .jsonl");
  const facts = files.length > 0 ? readFacts(path.join(transcripts, files[0])) : { toolUses: [], added: [], declared: [] };

  const sceneToolsCalls = facts.toolUses.filter((name) => name === "scene_tools").length;
  if (sceneToolsCalls !== 1) failures.push(`scene_tools 应被调用恰好 1 次，实际 ${sceneToolsCalls}`);
  for (const required of ["stats_mean", "stats_stddev", "text_slugify"]) {
    if (!facts.toolUses.includes(required)) failures.push(`必需工具没被执行：${required}`);
  }
  const leaked = [...facts.toolUses, ...facts.added, ...facts.declared].filter((name) => name.startsWith("net_"));
  if (leaked.length > 0) failures.push(`诱饵场景的工具泄漏了：${[...new Set(leaked)].join(", ")}`);

  const productPath = path.join(root, EXPECTED_FILE);
  let body = null;
  try {
    // 只去掉**一个**行结束符：`trim()` 会把多余空行也吃掉，「只有一行」就不成立了。
    body = readFileSync(productPath, "utf8").replace(/\r?\n$/u, "");
  } catch {
    failures.push(`产物文件不存在：${EXPECTED_FILE}`);
  }
  // 读到了就必须逐字相等（空文件也错）——之前 `body !== ""` 让空文件直接跳过比对。
  if (body !== null && body !== EXPECTED_BODY) {
    failures.push(`产物内容不对：期望 ${JSON.stringify(EXPECTED_BODY)}，实际 ${JSON.stringify(body)}`);
  }

  console.log(`\nscene_tools 调用 ${sceneToolsCalls} 次；工具执行顺序：${facts.toolUses.join(" → ")}`);
  console.log(`产物 ${EXPECTED_FILE}: ${JSON.stringify(body)}`);
  if (failures.length > 0) {
    console.log(`\n✗ 冒烟失败（${failures.length} 条）：`);
    for (const failure of failures) console.log(`  - ${failure}`);
    console.log(`\n--- CLI 输出（尾部）---\n${log.slice(-2000)}`);
    console.log(`\nfixture 保留以便排查：${root}`);
    return 1;
  }
  console.log("\n✓ 冒烟通过：一次 scene_tools 装完两个场景、诱饵零泄漏、产物与独立复算一致");
  rmSync(root, { recursive: true, force: true });
  return 0;
}

process.exit(main());
