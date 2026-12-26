export { createToolRegistry } from "./registry.js";
// issue #1093（M1）：通用场景工厂（全库唯一的「按名分发」处）。
export { createScene } from "./scene.js";
// issue #1060（M2）：唯一的工具面装配器。导出供库内与宿主（经 bin/tools.js re-export）复用。
export { assembleToolSurface } from "./surface.js";
// issue #1093（M3）：目录段渲染（纯函数）：把 `scenes` 渲染成注入 system prompt 末尾的清单。
export { renderSceneCatalog } from "./scene-catalog.js";
// issue #1095（M1）：场景分配层——只管「哪些场景存在、按 id 取回/解析」，不持装载状态、不持久化、不认识工具来源。
export { createSceneStore } from "./scene-store.js";
// issue #1095（M2）：宿主用的场景工具面——把 store + selected + loadState 接成每轮重算的工具面。
export { createSceneSurface } from "./scene-surface.js";
// issue #1099：`scene_tools`——按场景 id 展开 deferred 工具的装载入口（opt-in：库不自己挂进任何工具面，
// 由宿主自己往场景面上挂）。装载状态（`{ loaded, load }`）归宿主持有，库不猜 catalog。
export { createSceneToolsTool, SCENE_TOOLS_DEFINITION, compactSignature } from "./scene-tools.js";
// issue #1091（M4）：装载状态的宿主侧夹具 + 从轮记录增量重建（事实来源 = `record.toolSurface`）。
export { createToolLoadState, rebuildLoadedToolNames, loadedToolNamesFromRunState, TOOL_SURFACE_RECORD_FIELD } from "./tool-load-state.js";
// 文件工具规范实现（issue #184）：**只从 `erix-agent/tools` 子路径导出**，不在包根
// （ADR-005 第二层：「不属于主导出」；实测 `src/index.js` 不转出 `createFileTools`），CLI 反过来 import 它。
export {
  createFileTools,
  truncateDisplayText,
  FILE_TOOL_DEFINITIONS,
  FILE_READ_MAX_BYTES_DEFAULT,
  MAX_FILE_BYTES,
  MAX_TREE_ENTRIES,
  GREP_MAX_RESULTS_HARD_CAP,
  // issue #220：成功返回形态的判别式（宿主 switch 的 default 靠它在编译期钉死未知形态）
  classifyFileToolResult,
  // issue #375：参数错误的统一出口（`[参数错误：…]`）与它的事实集。四条旧通道在 0.29 上保留，
  // 宿主给自己的工具补参数校验时用这一条，不要自己拼方括号文案。
  paramError,
  paramErrorFacts,
} from "./file-tools.js";
// 技能包 loader（issue #197）：机制进库，公开导出并入本子路径（**不新增 `./skills` 子路径**，
// 打包面不扩）。内置技能目录由调用方显式传 `bundledDir`，库内不猜路径；CLI 的
// `bin/skills.js` 只做装配（注入 `<package>/skills`）与 re-export。
export {
  skillDirectories,
  discoverSkills,
  loadSkill,
  loadAllSkills,
  buildSkillTools,
  warnBuiltinToolConflicts,
} from "../skills/loader.js";
export {
  createBuiltinNotesTools,
  completeRun,
  note_forget,
  note_list,
  note_read,
  note_take,
  resolveNotesDir,
  MAX_CONTENT_LENGTH,
} from "./notes.js";
// 派生（子 run）簿记件（issue #617 P1a）：名册 / 并发配额租约 / 完成通知去重。
// 纯簿记——不 fork / 不 spawn / 不等子进程，不解释 opaque 字段，进程存活这类外部事实
// 一律由宿主注入谓词。派生工具本身与 CLI 装配是后续刀（P1b / P2），这里只有库面。
export {
  ROSTER_STATES,
  ROSTER_LIVE_STATES,
  writeRecord,
  readRecord,
  listRecords,
  reconcile,
} from "./delegation/roster.js";
export {
  acquire,
  release,
  sweep,
  list,
} from "./delegation/capacity.js";
export {
  NOTIFICATION_PREFIX,
  completionMarkerKey,
  markCollected,
  isCollected,
  shouldNotify,
  notificationText,
} from "./delegation/notify.js";
// 派生工具本体（issue #617 P1b）：`delegate` 工具的工厂。仍然零子进程——`runChild` 由宿主注入；
// 终止词汇（TERMINATION_TO_STATE）归库并导出给宿主审；父身份从执行上下文自取，schema 无 parentRunId。
// issue #1227：`recordChildTerminal` 是子 run 终态的唯一写路径，**独立导出**供宿主从任意进程上报
// 后台子的终态（父 worker 已退出时，名册与租约槽靠它收尾）。
export {
  createDelegateTool,
  recordChildTerminal,
  TERMINATION_TO_STATE,
  DEFAULT_TERMINATION_STATE,
  DELEGATE_ACTIONS,
  DELEGATE_DEFINITION,
} from "./delegation/tool.js";
// issue #896 C1：确定性召回工具（opt-in，默认不挂进任何既有工具列表）。
export {
  createBuiltinRecallTools,
} from "./recall.js";
// issue #896 §3-C（PR #969 复审①）：单发回忆检索工具 `recall_ask`（opt-in，同由宿主显式挂载）。
export {
  createRecallAskTool,
} from "./recall-ask.js";
