// @ts-check
// issue #1093（M3）：**目录段渲染（纯函数）**。把装配器产出的 `scenes` 渲染成一段注入 system prompt
// 末尾的「还有哪些场景的工具没给模型」清单。
//
// 规则（与 issue 契约逐条对齐）：
//   · **只列还有未装载 deferred 工具的场景**（`scene.deferred.length > 0`）——全 direct 的场景已经声明给
//     模型了，不列；
//   · 每行 `- <id> — <summary>（N 个未声明工具）`，N = `scene.deferred.length`；
//   · 单行摘要超长会**就地截断**（一条超长不得把整段撑爆）；
//   · 整段总长上界 `maxChars`（缺省 4096）；超了按**整行**裁剪，末尾补
//     `… (+N more scene(s); narrow with scene_tools)`（N = 被裁掉的场景数）；
//   · 没有任何可列场景 ⇒ 返回 `undefined`（不注入空段）。
//
// 纯函数：不读全局、不碰 IO，只依赖传入的 `scenes`；同一输入必得同一输出（system prompt 前缀稳定性靠它）。

/** 单行摘要的字符上界：超过就截断，避免一条超长把整段撑爆。 */
const SUMMARY_MAX_CHARS = 80;

/**
 * 把任意值折成单行：内部换行/回车压成空格并 trim。id 与 summary 共用同一处理（issue #1093 F5）。
 * @param {unknown} value
 * @returns {string}
 */
function foldToOneLine(value) {
  return String(value ?? "").replace(/[\r\n]+/gu, " ").trim();
}

/**
 * 把摘要压成一行并截断到上界（内部换行/回车折成空格，超长补省略号）。
 * @param {unknown} summary
 * @returns {string}
 */
function summarizeOneLine(summary) {
  const oneLine = foldToOneLine(summary);
  if (oneLine.length <= SUMMARY_MAX_CHARS) return oneLine;
  return `${oneLine.slice(0, SUMMARY_MAX_CHARS - 1)}…`;
}

/**
 * 渲染目录段。
 * @param {Array<{ id?: string, summary?: string, declared?: string[], deferred?: string[] }>} scenes
 * @param {{ maxChars?: number }} [options]
 * @returns {string | undefined} 无任何可列场景 ⇒ `undefined`（不注入空段）；否则一段以 `\n` 分隔的行。
 */
export function renderSceneCatalog(scenes, { maxChars = 4096 } = {}) {
  const list = Array.isArray(scenes) ? scenes : [];
  // 只列还有未装载 deferred 工具的场景（全 direct 的场景不列——它们已经声明给模型了）。
  const candidates = list.filter(
    (scene) => scene !== null && typeof scene === "object"
      && typeof scene.id === "string" && scene.id !== ""
      && Array.isArray(scene.deferred) && scene.deferred.length > 0,
  );
  if (candidates.length === 0) return undefined;

  const lines = candidates.map((scene) =>
    `- ${foldToOneLine(scene.id)} — ${summarizeOneLine(scene.summary)}（${scene.deferred.length} 个未声明工具）`);

  const full = lines.join("\n");
  if (full.length <= maxChars) return full;

  // 超预算：按整行裁剪，末尾补被裁掉的场景数。从全部行起逐行往回收，直到（已列行 + 尾部计数）落进预算。
  let shown = lines.length;
  for (;;) {
    shown -= 1;
    if (shown < 0) shown = 0;
    const remaining = candidates.length - shown;
    const note = `… (+${remaining} more scene(s); narrow with scene_tools)`;
    const shownLines = lines.slice(0, shown);
    const candidate = shownLines.length > 0 ? `${shownLines.join("\n")}\n${note}` : note;
    // shown === 0 时只剩尾注（一行不可再切），无论预算多小都返回它——循环必收敛。
    if (candidate.length <= maxChars || shown === 0) return candidate;
  }
}
