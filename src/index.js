// erix-agent 公共导出（tools 子路径 v0.2 才落地，见 package.json exports）
export { KitError, classifyHttpError, classifyFetchException } from "./providers/errors.js";
export { createOpenAIProvider } from "./providers/openai.js";
export {
  canonicalToOpenAIMessages,
  canonicalToolsToOpenAI,
  openAIResponseToCanonical,
} from "./messages/canonical.js";
export {
  normalizeOpenAIUsage,
  normalizeOpenAIStopReason,
  parseOpenAIToolArguments,
  createOpenAIStreamAccumulator,
} from "./messages/openai-normalization.js";
export { groupIntoRounds, validateMessages } from "./messages/rounds.js";
// 工具事实契约面（工单 261014 T1）：宿主与契约测试都要能 import 到同一份字段归属常量。
export {
  TOOL_RESULT_CONTRACT,
  TOOL_FACT_ENGINE_NS,
  TOOL_FACT_HOST_NS,
  buildToolResultFact,
  allocateToolCallKey,
  ensureToolCallKeyOnBlock,
} from "./tool-fact.js";
export {
  estimateTokens,
  estimateMessageTokens,
  IMAGE_TOKEN_COST,
  MESSAGE_OVERHEAD,
} from "./tokens.js";
export { computeBudget } from "./compact/budget.js";
// issue #1289（BREAKING，走 minor + 升级指南）：`buildFoldNavigationRecord` / `mergeFoldNavigationRecords`
// 从包入口摘除。导航记录不再由引擎在折叠时自报（`fold-llm` 已删 `navigationRecord`），
// 机械折叠也整体退役 ⇒ 这两个名字不再是公开契约的一部分。实现仍留在
// `src/compact/fold-statistical.js`（`mergeFoldNavigationRecords` 仍被 orchestrator 深路径消费——
// 导航计数的合并属产品决策），只是不再从 `.` 可达；包外拿到的宿主见
// `docs/host-upgrade-guide-0.44.0.md`（+ `_cn.md`）。
export { enforceSize } from "./compact/enforce-size.js";
export { createMemoryTranscriptStore } from "./store/memory.js";
export { createFileTranscriptStore } from "./store/file.js";
// 折叠义务必须可履行（issue #401）：宿主自研 store 的 `load()` 要做与内置 store 同一件事，
// 而在此之前这个函数**拿不到**——packed install 里 `'foldMessageRows' in await import("erix-agent")`
// 为 false，深路径 `erix-agent/src/store/message-rows.js` 又是 `ERR_PACKAGE_PATH_NOT_EXPORTED`。
// `isRoundCarrier` 是内部判据，刻意**不外露**（载体形态属于实现口径，宿主不该依赖它）。
export { foldMessageRows } from "./store/message-rows.js";
// issue #1274（store v2 阶段 3-a-2）：正文换道到 `messages` 通道后，`store.load()` / `store.loadRawRows()`
// 的投影需要先把两个通道的行拼成「一条消息一行」的未折叠输入。自研 store 的宿主拿同一个函数，
// 才不会自己拄一份归并口径（同轮 `tool_result` 归并、按 `(round, seq)` 排序、`row_key` 兼容列）。
// 内置两个 store 走的也是这一句（`src/store/transcript-core.js`）。
export { mergeMessageChannelRows, materializeMessageChannelRow } from "./store/message-rows.js";
// issue #928：`projectTranscriptForDisplay` 已从公共面摘除（BREAKING）——它是**一个具体宿主**的
// 渲染口味，不是库的契约。实现搬到了 `bin/display/projection.js`（活示例 + `erix transcript` 消费），
// 想继续用这份投影的宿主把那个文件抄进自己项目即可（对 `src/` 只有一处 `FOLD_SUMMARY_MARKER` 依赖）。
export { appendUserTurn } from "./store/append-user-turn.js";
// issue #1277（store v2 阶段 3-b，方案 C）：宿主预写「只收件、引擎物化」的共用原语对外开。
// 宿主侧用 `appendUserInputPending` 把一句输入写成 `events` 通道的 `input-pending` 行（不碰轮号）；
// 显示侧用 `projectPendingInputs` 把未物化待办投影在账本尾部（伪行带 `pending` 标记，引擎读口据此剥离，C3）。
// 编解码/取未物化的几个纯函数一并转出来，宿主与引擎共用一份口径（自研 store 不必拄第二份）。
export {
  INPUT_PENDING_EVENT_KIND,
  inputPendingEventKey,
  encodeInputPendingEvent,
  decodeInputPendingEvent,
  isInputPendingEvent,
  collectUnmaterializedPending,
  collectMaterializedExtIds,
  appendUserInputPending,
  projectPendingInputs,
  planPendingMaterialization,
  materializePendingInputs,
} from "./store/input-pending.js";
export { cancelUserTurn, CANCEL_ROW_KIND } from "./store/cancel-user-turn.js";
// issue #1073：`projectCancelledRows` 一起放出来。契约第 5 条（`docs/host-consumer-contract.md`
// 的撤回一节）要求**读原始行（`loadRawRows`）的消费者自己投影撤回标记**——而在此之前包根只给了
// `CANCEL_ROW_KIND`：宿主认得出标记行，却**投影不出**该滤掉的行，只能自己再抄一份标记语义
// （第二份口径）或保守降级自己的判定。实现语义未改，只是把既有导出转出来。
export { projectCancelledRows } from "./store/message-rows.js";
export {
  createAssemblyPort,
  assemblyPortOptions,
} from "./assembly.js";
export {
  NotesStoreError,
  assertNotesStore,
  createFileNotesStore,
  isNoteRecord,
} from "./store/notes.js";
export { createMemoryNotesStore } from "./store/notes-memory.js";
export {
  createBuiltinNotesTools,
  MAX_CONTENT_LENGTH,
  resolveNotesDir,
} from "./tools/notes.js";
export {
  createDeterministicRunState,
  renderRunState,
  upsertRunStateInMessages,
  appendRunStateToRequestView,
  withSemanticRunState,
  RUN_STATE_MAX_CHARS,
} from "./run-state.js";
// issue #929：配置间接层的 5 个导出已从包入口摘掉（模块留在原处，bin/ 仍按模块路径直引）。
// 宿主改用下面这条链：`loadModelSlot` 从配置对象/路径取 slot 定义 → `createProviderForSlot`
// 摊平成 provider → 或直接把 endpoint/key/model 喂给 `createOpenAIProvider`。
// 被摘掉、不再从 `.` 可达的名字：createStaticModelConfigProvider / createModelConfigResolver /
// createJsonFileModelConfigProvider / resolveApiKey / CONFIG_LEAF_BINDING。
export { loadModelSlot, createProviderForSlot } from "./config/slot-provider.js";
export { createFoldLlmStrategy, SUMMARIZER_PROMPT_GUIDE } from "./compact/fold-llm.js";
export { resolveCompactionStrategy } from "./compact/strategy-resolution.js";
export { createProviderSummarizer } from "./compact/provider-summarizer.js";
export { createAgent, runToolLoop } from "./loop/orchestrator.js";
// issue #571 的逐叶绑定事实 `CONFIG_LEAF_BINDING`（原住在 `src/loop/config-namespace.js`）已随
// issue #929 从包入口摘掉：它是内部口径，宿主不再从 `.` 取；模块仍在原处供引擎与自检对账。
export { parseReflectionDecision } from "./loop/reflection.js";
// issue #743：事件分级表（宿主清理 `run_events` 那一类表时的唯一分流依据）。`fact` / `stream` /
// `derived` 三档的定义、逐类理由与「删完回放退化成什么形状」在 `docs/host-consumer-contract.md`
// 的「Event tier table and the cleanup predicate」一节；这里导出的是那份判据的**机器可读面**。
// `streamCleanupEligible` 是那条判据的可执行形态（档位 + 有成型结果保证的终态 + 宿主给得出的
// 落盘证据 + 保留窗口；任何一条缺或非法都不删），契约与代码同一份。
export {
  EVENT_TIERS,
  EVENT_TIER_VALUES,
  EVENT_TIER_FACT,
  EVENT_TIER_STREAM,
  EVENT_TIER_DERIVED,
  HOST_SIDE_EVENT_TYPE_NAMES,
  RUN_TERMINAL_STATUSES,
  RUN_CLEANUP_SAFE_STATUSES,
  eventTierOf,
  canonicalEventTypeName,
  streamCleanupEligible,
} from "./loop/event-tiers.js";
// issue #862：终稿正文的「文本化工具调用」形态识别（宿主与引擎共用**一份**特征集）。
// 成因是「上游把 tool call 编进 `content`」，不同上游编码不同，而引擎此前零判据
// （`end_turn` + 正文非空 ⇒ 直接当交付物收下）。宿主 `fde-station` 自己有一份同款，
// 但它只覆盖顶层 run 的终局信封 ⇒ `delegate` 子 run 的 `resultText` 一个标记都不带。
// 两个真相源是那张票写死的禁止项 ⇒ 特征集从本包出口给，宿主删自己那份拷贝。
// 逐条取证（前三条真样本、后两条**预防性覆盖零实证**）住在模块头里，这里不抄。
export {
  DEFAULT_TOOLCALL_MARKERS,
  detectTextualizedToolCall,
  textualizedToolCallField,
} from "./loop/final-text-shape.js";
export { parseModelJson } from "./text/parse-model-json.js";
// 模型输出归一化底座（issue #406 B2-a）：**异步**、L1 保字节修复 + 闸门 + L2 兜底。
// 与上面那条同步 L0 入口是**两个函数**（设计稿 §10 的分工），不许合并、不许改名：
// `parseModelJson` 是 #307 钉死的同步 L0 面，`normalizeModelJson` 是带兜底的异步入口。
export { normalizeModelJson } from "./normalization/parse-model-json.js";
export { tryParseWrapupJson, normalizeWrapupWithLlm } from "./reflection/wrapup.js";
export {
  buildTimeline,
  buildJudgePrompt,
  parseJudgeDecision,
} from "./reflection/judge.js";
export {
  decide,
  decideRoundAction,
  decideWithEvaluation,
  isStuckOnRepeatedError,
  shouldWrapUp,
} from "./reflection/governor.js";
export { extractL0Facts, parseL1Summary } from "./reflection/l0.js";
export { DEFAULT_REFLECTION_MIN_ROUNDS } from "./loop/reflection.js";
// issue #896 C1：确定性召回工具工厂（opt-in，默认不挂进任何既有工具列表）。
export { createBuiltinRecallTools } from "./tools/recall.js";
// issue #896 §3-C（PR #969 复审①）：单发回忆检索工具 `recall_ask`（opt-in，同由宿主显式挂载）。
export { createRecallAskTool } from "./tools/recall-ask.js";
// issue #1099：`scene_tools`（按场景 id 展开的 deferred 工具装载入口，opt-in，同由宿主显式挂载）。
// 装载状态归宿主持有：`createSceneToolsTool({ getDeferredByScene, getLoaded, load })`。
export {
  createSceneToolsTool,
  SCENE_TOOLS_DEFINITION,
  compactSignature,
} from "./tools/scene-tools.js";
// issue #1091 M4：装载状态夹具与重建器（事实来源 = 轮记录上的逐轮增量 `record.toolSurface`）。
export {
  createToolLoadState,
  rebuildLoadedToolNames,
  loadedToolNamesFromRunState,
  TOOL_SURFACE_RECORD_FIELD,
} from "./tools/tool-load-state.js";
