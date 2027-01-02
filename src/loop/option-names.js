// @ts-check
// issue #1180：runToolLoop 选项名面（白名单 + 查询视图 + 未知键建议 + 名称闸口）的**叶子模块**。
// 从 src/loop/option-normalization.js 抽出来，好让 src/assembly.js 与 option-normalization.js 都从这里取，
// 而不是互相 import（assembly ↔ option-normalization 曾是一处 ESM 循环依赖）。
// 只依赖更底层的命名空间模块（capabilities-namespace / config-namespace），**不许**依赖 assembly.js。
import { capabilityDestinationsForShell } from "./capabilities-namespace.js";
import { configPathForOption } from "./config-namespace.js";

/**
 * `runToolLoop` 接受的选项名白名单。
 *
 * ⚠ 这份名单的**顺序**同时是未知键建议的平局优先级（`optionSuggestion` 用严格 `<`），
 * 所以它不是集合语义、不许排序、不许增删项而不同时确认建议行为。
 * 计数与顺序都由 `test/loop-option-normalization.test.js` 钉住；**条数不再手抄**——`test/` 里
 * 任何「顶层总数」都由符号派生（`RUN_TOOL_LOOP_OPTION_NAMES.length` 与三个面的并集对账）。
 * #498 S3（`timing` 组垂直切片）：`timeoutMs` / `deadlineMs` / `retry` 已从这里删掉，它们的家是
 * `config.timing.*`（展开相写回 `effectiveOptions`，引擎读侧不变）。
 * #498 S3 (`input` group, segment A): `initialMessages` left the allowlist. Its home is
 * `config.input.messages` — the **only** registered leaf alias (`CONFIG_LEAF_ALIASES`), and the
 * expansion phase writes it back onto `effectiveOptions.initialMessages`.
 * (`cacheStablePrefix` left with it in that same segment, but #926 retired the whole leaf: the
 * Anthropic cache-breakpoint machinery it switched is gone.)
 * #498 S3 (segment A2b): `initialUserMessage` left as well. Its home is
 * `config.input.initialUserMessage`; the leaf stays in `CONFIG_NAMESPACE_SCHEMA.input` (a leaf may
 * exist without a top-level option — that is the S3 shape), and the expansion phase writes it back
 * onto `effectiveOptions.initialUserMessage`, so every engine-side reader is unchanged. Only the
 * *write* spelling moved: the flat key is now rejected at the name gate, and the error names the new
 * home. `test/helpers/run-direct.js` is the single translation point on the test side.
 *
 * @type {string[]}
 */
export const RUN_TOOL_LOOP_OPTION_NAMES = [
  "assemblyPort",
  "provider",
  // #498 S3 (`input` group, segment A6): `system` left the allowlist. Its canonical home is
  // `config.input.system` (`CONFIG_NAMESPACE_SCHEMA.input` in `src/loop/config-namespace.js`), and the
  // expansion phase writes it back onto `effectiveOptions.system` — so the engine's read side (the
  // system-prompt assembly that folds in the wrap-up instruction, `src/loop/orchestrator.js`) is
  // unchanged. Only the *write* spelling moved, and the name gate now rejects the flat one while
  // naming the new home. The other `system` words are deliberately untouched: the provider request
  // field `system` (the wire body the OpenAI adapter builds, `src/providers/openai.js`) and the
  // CLI/README wording are not runToolLoop options.
  // issue #527: `tools` stays here **permanently**. The #498 S3 A6 reachability check proved that a
  // tool declaration may carry function members (`handler` / `validate` / `execute` / a function inside
  // `inputSchema`); the config subtree holds data only, so `config.input.tools` was **flat-reachable,
  // nested-unreachable**. The ruling removed that leaf: `tools` is a **permanent top-level option**
  // (the third station, alongside `provider` / `executeTool` / `store`), and writing
  // `config.input.tools` is now rejected as an unknown leaf whose message points at the top level.
  // The engine's read side is unchanged: it still reads `effectiveOptions.tools`.
  // #498 S3 A18: `wrapup` retired (last flat twin of `input`; see slice a18 segment N).
  "tools",
  // #498 S3 (`run` slice, segment A11): `writeToolNames` / `writeToolPathKeys` / `replayPolicy` /
  // `invalidArguments` left the allowlist here. Their canonical home was `config.run.*`
  // (`CONFIG_NAMESPACE_SCHEMA.run` in `src/loop/config-namespace.js`), and the expansion phase wrote
  // them back onto `effectiveOptions.writeToolNames` / `.writeToolPathKeys` / `.replayPolicy` /
  // `.invalidArguments` — so every engine-side reader is unchanged (`normalizeToolNameSet` in
  // `src/loop/budget.js`, the write-path key picker in `src/reflection/judge.js`, the resume replay
  // branch and the invalid-arguments verdict in `src/loop/orchestrator.js`). Only the *write*
  // spelling moved: the flat four are rejected at the name gate, and the message names the new home.
  // **issue #229 then retired the two write leaves entirely** (`writeToolNames` /
  // `writeToolPathKeys`): no home is left to point at, and those two values are engine-internal
  // defaults in `orchestrator.js` — the read side named above is still unchanged.
  //
  // The gate-2 reachability check ran all eight legal value shapes through the real `runToolLoop`
  // (two enum literals each for the two policy keys, one non-empty and one empty array for the two
  // name lists): every shape is **flat-accepted and nested-accepted** (exit 0 on both sides), so no
  // key was returned. The one delta it did find is *not* a legal shape: an array that carries a
  // function element is silently filtered flat (`normalizeToolNameSet` drops non-strings) and refused
  // nested (the config subtree holds data only) — the same intended narrowing the A8 slice pinned for
  // `metadata.*`, not a lost capability: the engine never calls those elements.
  //
  // Single-key red-cell measurement (one entry removed, full suite): `invalidArguments` 4,
  // `replayPolicy` 9, `writeToolNames` 6, `writeToolPathKeys` 5 (sum 24); all four removed together
  // is 14 ⇒ overlap 10. Every count is far below the ~150 fixture-level threshold, so this slice
  // needs no #521-style translation point.
  "executeTool",
  // #498 S3 (`run` slice, segment A12) retired the flat spelling of the interval-durability knob
  // (its home then was a `config.run` leaf); issue #1250 then deleted that leaf itself together
  // with the whole half-written-text persistence channel. So neither spelling exists any more:
  // the flat name now hits the plain `unknown runToolLoop option` text (no canonical-home hint,
  // because `configPathForOption` has no answer for it), and the nested spelling hits the
  // unknown-leaf gate. Both are hard errors, not silent ignores — a host still passing the old
  // knob must hear about it, which is the point of the breaking release.
  // #498 S3 (`tuning` slice): `cacheCapable` left the allowlist. Its canonical home is
  // `config.tuning.cacheCapable` (`CONFIG_NAMESPACE_SCHEMA.tuning` in `src/loop/config-namespace.js`).
  // The expansion phase writes it back onto `effectiveOptions.cacheCapable`, so the engine's read side
  // (`orchestrator.js`: "no explicit toolResultTtl + cacheCapable === true ⇒ TTL folding off") is
  // unchanged; only the *write* spelling moved, and the name gate now rejects the flat one while
  // naming the new home.
  // #498 S3 (`timing` slice): `timeoutMs` / `deadlineMs` / `retry` used to sit here. Their canonical
  // home is now `config.timing.*` (`CONFIG_NAMESPACE_SCHEMA.timing` in `src/loop/config-namespace.js`).
  // The expansion phase writes them back to `effectiveOptions.timeoutMs` / `.deadlineMs` / `.retry`,
  // so every engine-side reader keeps working unchanged; only the *write* spelling moved.
  // #498 S3 (`tuning` slice, segment A5): `maxTokens` / `temperature` / `topP` used to sit between the
  // `cacheCapable` note above and this `timing` note. Their canonical home is `config.tuning.*`
  // (`CONFIG_NAMESPACE_SCHEMA.tuning` in `src/loop/config-namespace.js`), and the expansion phase
  // writes them back onto `effectiveOptions.maxTokens` / `.temperature` / `.topP` — so every
  // engine-side reader (request assembly in `src/loop/provider-runner.js` / `src/loop/termination.js`)
  // is unchanged. Only the *write* spelling moved, and the name gate now rejects the flat spellings
  // while naming the new home. The planes that carry the **same word** are deliberately untouched:
  // the model-slot / config-file field `slots.default.maxTokens` (`src/config/slot-provider.js`), the
  // config-file sampling defaults (`src/config/env.js`), the provider request field `maxTokens`
  // (`src/providers/openai.js`), and the assembly `policy.maxTokens` (`src/assembly.js`) — none of
  // them goes through this allowlist.
  // #498 S3 A13: three data shells left this list.
  // `stallDetection` / `outputHygiene` / `persistence` now
  // live at `config.run.<key>`; expansion writes each one
  // back onto `effectiveOptions.<key>`, so every engine
  // reader is unchanged and the name gate names the home.
  // Gate-2 parity + red-cell counts: the A13 slice test.
  // #498 S3 A23b: `completion` left this list; home `config.run.completion`.
  // Expansion writes it back onto `effectiveOptions.completion`, so every engine
  // reader (`completion !== false`, `?.signals`, `?.maxNoToolRounds` in orchestrator.js)
  // is unchanged. A function is rejected on **both** spellings (the `stream`
  // precedent: the engine only tests `false` / reads two fields, never calls it)
  // ⇒ a narrowing, not a lost capability. Gate 2: `test/loop-run-slice-498s3a23b.test.js`.
  // #498 S3 (`guard` slice): `finalGuardMaxRetries` / `finalGuardTimeoutMs` left the allowlist here.
  // Their canonical home is `config.guard.*` (`CONFIG_NAMESPACE_SCHEMA.guard` in
  // `src/loop/config-namespace.js`). The expansion phase writes them back onto
  // `effectiveOptions.finalGuardMaxRetries` / `.finalGuardTimeoutMs`, so the engine's read side is
  // unchanged; only the *write* spelling moved, and the name gate now rejects the flat ones while
  // naming the new home. `finalGuard` itself is **not** part of this slice: it is a hook whose value
  // must be a function, so it lives in `capabilities.hooks.finalGuard` and retires in S9.
  // #498 S3 A14: `maxTokenContinuations` left this list too.
  // Its canonical home was `config.run.maxTokenContinuations` until issue #229 retired that leaf:
  // the name is now rejected in every spelling and `3` is an engine-internal default;
  // expansion no longer writes the value back onto
  // `effectiveOptions.maxTokenContinuations`, so the same-round
  // continuation budget reader in `src/loop/orchestrator.js` is
  // untouched. Red cells: 18 before the fixture, 8 after it, 0 once
  // migrated; gate-2 exit codes and the verbatim rejection text live in
  // `test/loop-run-slice-498s3a14.test.js`.
  "todoStateProvider",
  "semanticStateProvider",
  // issue #1093（M4）：每轮重算的 system 追加段（目录段）。函数形态⇒不能进 data-only 的 config，
  // 与 `todoStateProvider` / `semanticStateProvider` 同站（永久顶层）。
  "systemCatalog",
  "modelConfig",
  // #498 S3 (`metadata` slice, segment A8): `modelMetadata` / `expert` / `requestId` / `toolContext`
  // used to sit here. Their canonical home is `config.metadata.*`
  // (`CONFIG_NAMESPACE_SCHEMA.metadata` in `src/loop/config-namespace.js`), and the expansion phase
  // writes them back onto `effectiveOptions.modelMetadata` / `.expert` / `.requestId` /
  // `.toolContext` — so every engine-side reader (`modelMetadataFor` / `toolContextFor` in
  // `src/loop/budget.js`, and the orchestrator destructuring that hands them over) is unchanged.
  // Only the *write* spelling moved: the flat ones are now rejected at the name gate, and the message
  // names the new home.
  // #498 S3 (`metadata` slice, segment A9): `user` leaves this list too — the measured red-cell count
  // was 6, far below the fixture-level threshold, so no #521-style translation point was needed.
  // `model` leaves it in the same segment (5 red cells): its canonical home is `config.metadata.model`,
  // and `budget.js`'s `modelMetadataFor` still reads it from the expanded option — read side untouched.
  // `task` is the last one of the three (13 red cells): home `config.metadata.task`; the judge brief
  // reads it from the expanded option (`task-brief.js` only string-checks it), unchanged.
  // `session` is deliberately **not** part of A9: the assembly port's `session` member and the
  // top-level `session` option are the *same value* (`assemblyPortOptions(port).session ===
  // port.session`), and the repo's ruling says `config.metadata.session` is not a second home for
  // the session port — so retiring the flat spelling would promote that leaf into one. Returned.
  "session",
  "store",
  // #498 S3 A19: `resume` left this list; home
  // `config.run.resume`. Expansion writes it back onto
  // `effectiveOptions.resume`, so the read side (the two
  // truthiness tests in `resume-manager.js`) is unchanged.
  // Gate 2: data shapes are nested-accepted and flat-rejected;
  // a function is rejected on **both** spellings — the engine
  // never calls it, only tests it (the `stream` / `metadata`
  // precedent: a narrowing, not a lost capability).
  "onRound",
  "onJudge",
  "onToolResult",
  "onPersistenceError",
  "diagnostics",
  "onObserverError",
  "signal",
  // #498 S3 A16: `stream` left this list; home `config.run.stream`.
  // A15 returned it (a function value was flat-reachable but rejected at
  // the canonical home) and the ruling retired it anyway: the config plane
  // holds data, and the engine only ever *tests* `stream` — it never calls
  // it, so a function was never behaviour at this position. That accepts the
  // narrowing (a function value is now rejected on both spellings) instead
  // of adding a boolean validator first; the mixed read in
  // `src/loop/provider-runner.js` is issue #538, untouched here. (The other
  // truthiness read A16 saw, the durability knob's `requires stream: true`
  // check, is gone with issue #1250 — `streamsThisRun` is now the only read.)
  "onDelta",
  "onReasoningDelta",
  "onToolCall",
  "onUsage",
  "onEvent",
  // #498 S3 A15: `cwd` left this list; home `config.run.cwd`.
  // Expansion writes it back onto `effectiveOptions.cwd`, so the type
  // check (issue #386: a non-string is `cwd must be a string` on both
  // sides) and the `finalGuard` payload path are unchanged. Cells: 29
  // single-delete, 0 after the fixture moved the spelling — see
  // `test/loop-run-slice-498s3a15.test.js`.
  // issue #386 切片 2：`deliverables` 是宿主声明的交付物判据（引擎在每次 guard 调用前核一遍，
  // 核不过就不许盖 `verified` 章）。同样追加在末尾，理由同上（旧未知键的建议结果一字不改）。
  "deliverables",
  // issue #386 切片 3：`finalGuardExtend` 是**预算类停机**上的补跑开关（默认 `false` = 今天的行为）。
  // 它**会改停机时的行为**（不是纯加法），所以默认关、只在宿主显式 opt-in 时生效。
  // #498 S3 (`guard` slice): it left the allowlist — its canonical home is `config.guard.finalGuardExtend`,
  // and the expansion phase writes it back onto `effectiveOptions.finalGuardExtend`.
  // issue #409 需求②：`invalidArguments` 决定「工具引数解析失败时要不要执行该工具」。
  // 默认 `"reject"`（不执行 + 把解析器原判词作为 `is_error` 的 `tool_result` 回给模型），
  // `"execute"` 是显式回退（行为逐字等于 #409 之前）。
  // #498 S3 (`run` slice A11): the flat spelling left the allowlist — its home is
  // `config.run.invalidArguments` (see the note where it used to sit, above `executeTool`).
  // issue #470-D：`onFoldSummary` 是折叠替代物（`record.foldedFacts`）的**强制投递出口**。
  // 纯加法（默认未传 = 今天的行为）。同样追加在末尾：旧未知键的「did you mean」建议逐字不变。
  "onFoldSummary",
  // issue #497（S2）：`config` 是嵌套命名空间（别名 = schema 路径，见 `src/loop/config-namespace.js`）。
  // 它**不进** `effectiveOptions`——展开后就地消失，下游看到的仍是扁平表示。同样追加在末尾：
  // 旧未知键的「did you mean」建议逐字不变（新名字只会影响离 `config` 更近的未知键）。
  "config",
  // issue #498（S4a）：`capabilities` 是**第二个容器**（`capabilities.hooks` = 12 个宿主回调、
  // `capabilities.checks` = 交付物判据的规范之家，见 `src/loop/capabilities-namespace.js`）。
  // 它同样追加在末尾，理由同上。
  // 为什么必须进这份名单：本品「被接受的选项」只有一个来源（#496 / #502 立的规矩），另开一条
  // 容器豁免路径就等于把「接受面 ≠ 白名单」那张第二张表请回来。代价是条数 66 → 67，
  // `test/loop-option-normalization.test.js` 的三处字面值与 A0 对账一并跟进。
  "capabilities",
  // issue #1127：`controlTextLanguage`（引擎注入主模型的控制文案语言）**不在**这份名单里——它是
  // `config.run.controlTextLanguage` 的嵌套 only 叶子，与 `run` 组其余叶子同形状（#530 之后配置面
  // 在顶层清零：`test/loop-config-namespace-497.test.js` A3 钉住 `configPlane.length === 0`）。
  // 写扁平名会被名称闸口拒，文案点名 `config.run.controlTextLanguage`。
];

/** 白名单的查询视图（与 `RUN_TOOL_LOOP_OPTION_NAMES` 同源，勿另行维护）。 */
export const RUN_TOOL_LOOP_OPTION_SET = new Set(RUN_TOOL_LOOP_OPTION_NAMES);

/**
 * 已退役扁平名的**文案之家**（issue #1338）：只参与闸口判词的措辞，**不是**接受面、也不是活的配置叶子。
 *
 * 为什么需要它：`config.guard.finalGuardTimeoutMs` 这个叶子已被改名为
 * `config.guard.deliverablesTimeoutMs`，于是 `configPathForOption("finalGuardTimeoutMs")` 回答了「无家」，
 * 闸口那句降级成光秃秃的 `unknown runToolLoop option: "finalGuardTimeoutMs"`。但契约中英两份的「扁平拼写版本政策」
 * 表里那一行仍然**逐字引用**带家的整句（`docs/host-consumer-contract.md` 的 0.28.0 行 / `_cn.md` 同位行），
 * 而 `test/contract-verbatim-verdicts-553.test.js` 把「文档里的逐字引用 == 运行时真值」钉成机器判据（#553）：
 * 宿主照文档抄到的那句必须是引擎真的会说的。改名是叶子的改名，不是那句升级线索的消失。
 *
 * 家必须填**现在活着的那个叶子**（`guard.deliverablesTimeoutMs`），而不是被改名抹掉的旧名：
 * 文案之家里登 `guard.finalGuardTimeoutMs` 时，闸口会教宿主去写一个 `CONFIG_NAMESPACE_SCHEMA.guard`
 * 里已经不存在的叶子（`config.guard` 现在只有 `deliverablesTimeoutMs` 一个），宿主照提示改写完
 * 再吃一次未知名错误——升级线索把自己升级丢了。这一格就是那条提示的真值来源。
 *
 * 只登那一个名字：`finalGuardMaxRetries` / `finalGuardExtend` 在 #1338 里**整块删除**（没有家可指），
 * 契约对它们的写法是「deleted outright (no canonical home to name)」⇒ 它们的判词就是无前缀的短句。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const RETIRED_FLAT_OPTION_CONFIG_HOMES = Object.freeze({
  // 旧扁平名 ⇒ 它**改名后的新家**（不是被改名抹掉的旧叶子；见上面那段）。
  finalGuardTimeoutMs: "guard.deliverablesTimeoutMs",
});

/**
 * 已退役扁平名的文案之家（`config.<group>.<leaf>` 去掉 `config.` 前缀的形式），没有则 `undefined`。
 *
 * @param {string} optionName
 * @returns {string|undefined}
 */
export function retiredFlatOptionConfigHome(optionName) {
  return Object.hasOwn(RETIRED_FLAT_OPTION_CONFIG_HOMES, optionName)
    ? RETIRED_FLAT_OPTION_CONFIG_HOMES[optionName]
    : undefined;
}

/**
 * 编辑距离（Levenshtein），滚动数组实现。
 *
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
export function levenshteinDistance(left, right) {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 0; leftIndex < left.length; leftIndex += 1) {
    const current = [leftIndex + 1];
    for (let rightIndex = 0; rightIndex < right.length; rightIndex += 1) {
      current.push(Math.min(
        current[rightIndex] + 1,
        previous[rightIndex + 1] + 1,
        previous[rightIndex] + (left[leftIndex] === right[rightIndex] ? 0 : 1),
      ));
    }
    for (let index = 0; index < current.length; index += 1) previous[index] = current[index];
  }
  return previous[right.length];
}

/**
 * 为未知选项键挑一个「did you mean」建议。
 *
 * 阈值 `Math.max(2, Math.floor(unknownName.length / 3))`；等距平局由
 * `RUN_TOOL_LOOP_OPTION_NAMES` 的顺序决定（严格 `<` ⇒ 名单在前者赢）。
 *
 * @param {string} unknownName
 * @returns {string|undefined} 距离超过阈值（含「名单为空」）时返回 undefined
 */
export function optionSuggestion(unknownName) {
  let best;
  for (const optionName of RUN_TOOL_LOOP_OPTION_NAMES) {
    const distance = levenshteinDistance(unknownName, optionName);
    if (best === undefined || distance < best.distance) {
      best = { name: optionName, distance };
    }
  }
  const threshold = Math.max(2, Math.floor(unknownName.length / 3));
  return best?.distance <= threshold ? best.name : undefined;
}

/**
 * 选项对象形状 + 未知键检查：必须在任何宿主端口被读取之前抛出。
 *
 * 抛错文案（`unknown runToolLoop option: "x" (did you mean "y"?)`）是宿主可见的，逐字保留。
 *
 * #498 S3 在它上面加了一条**升级救命索**：一个键被移出白名单之后，只说「未知 + 接受名单」
 * 等于让宿主自己猜它搬去了哪。所以当这个名字在配置树里有家时，报错**指向新家**
 * （`config.timing.timeoutMs`）——这是 0.26 → 0.28 升级时唯一能自己找到出路的线索。
 * 没有配置之家的未知键逐字维持旧文案（宿主与既有测试都依赖那句原文）。
 *
 * ⚠ 只指一站是**不够的**（#498 S3 收尾时实测到的缺陷，本片修）：`context` / `retry` 这类**壳**同时
 * 容得下数据成员与函数成员，而 `config` 只装数据（函数叶子 intake 当场拒）。宿主照着
 * 「canonical home is config.folding.context」把 `onBeforeFold` 写进去，会撞**第二次**，且只有第二次
 * 的文案才告诉他 `capabilities.hooks.onBeforeFold`。所以「壳有行为成员」时，一次就要把两站都点名
 * （数据 ⇒ `config.<home>.<leaf>`，函数 ⇒ `capabilities.<group>.<leaf>`）。
 * 两站由 `capabilityDestinationsForShell` 从 `CAPABILITY_SLOT_DESTINATIONS` 派生——不写死 `context`，
 * 于是将来任何一个混装壳都自动带上这条。
 *
 * @param {Record<string, any>|null|undefined} options
 * @returns {void}
 */
export function assertRunToolLoopOptionNames(options) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("runToolLoop options must be an object");
  }
  for (const optionName of Object.keys(options)) {
    if (!RUN_TOOL_LOOP_OPTION_SET.has(optionName)) {
      const suggestion = optionSuggestion(optionName);
      // 活配置叶子优先；已退役的名字退到文案之家（见 `RETIRED_FLAT_OPTION_CONFIG_HOMES` 那段）。
      const configHome = configPathForOption(optionName) ?? retiredFlatOptionConfigHome(optionName);
      throw new TypeError(
        `unknown runToolLoop option: ${JSON.stringify(optionName)}`
        + (suggestion ? ` (did you mean ${JSON.stringify(suggestion)}?)` : "")
        + (configHome === undefined
          ? ""
          : ` (its canonical home is config.${configHome}; the flat spelling is rejected)`)
        + (configHome === undefined ? "" : shellBehaviourStationHint(optionName, configHome)),
      );
    }
  }
}

/**
 * The second station of a **mixed shell** (data + behaviour members), or `""` when the shell has none.
 *
 * `context` → `data as config.folding.context.<leaf>, functions as capabilities.hooks.<name>
 * (onBeforeFold / onAfterFold / …) or capabilities.ports.strategy`.
 * `retry` → `… capabilities.ports.sleepImpl`.
 * Derived from `CAPABILITY_SLOT_DESTINATIONS`, so no shell name is hard-coded here.
 *
 * @param {string} optionName
 * @param {string} configHome `configPathForOption(optionName)`
 * @returns {string}
 */
function shellBehaviourStationHint(optionName, configHome) {
  const byGroup = new Map();
  for (const { group, leaf } of capabilityDestinationsForShell(optionName)) {
    if (!byGroup.has(group)) byGroup.set(group, []);
    byGroup.get(group).push(leaf);
  }
  if (byGroup.size === 0) return "";
  const stations = [...byGroup].map(([group, leaves]) => (leaves.length === 1
    ? `capabilities.${group}.${leaves[0]}`
    : `capabilities.${group}.<name> (${leaves.join(" / ")})`));
  return ` — this shell holds both data and functions: write data as config.${configHome}.<leaf>,`
    + ` and behaviour members as ${stations.join(" or ")}`;
}
