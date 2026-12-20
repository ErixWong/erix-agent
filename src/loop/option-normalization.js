// @ts-check
// runToolLoop 的「选项规范化」（issue #177 刀1）：从 src/loop/orchestrator.js 原样外提，
// 公共 API 与行为零变化。职责边界**只有**下面五件事，其余选项校验仍留在 orchestrator 里
// ——它们消费的是参数解构里的默认值（`maxRounds = 8` 之类），搬过来会把默认值复制成两份：
//   1. 选项对象形状检查（`options` 必须是非数组对象）；
//   2. 未知键白名单检查（`RUN_TOOL_LOOP_OPTION_NAMES`）；
//   3. 未知键的「did you mean」建议（编辑距离 + 阈值 `Math.max(2, ⌊len/3⌋)`）；
//   4. 把 `assemblyPortOptions(assemblyPort)` 的结果与显式选项合并成 `effectiveOptions`；
//   4b. #519（破坏性）：两边都给 ⇒ 抛（`assertDirectRouteConflicts`）。
//   5. issue #496（S1）：合并之后的**语义相**校验（`assertSemanticOptionValues`，规则与文案
//      的唯一来源在 `src/assembly-validators.js`，装配口调的是同一个函数）；
//   6. issue #497（S2）：`config` 嵌套命名空间的展开（`expandConfigNamespace`，schema 与
//      别名表都在 `src/loop/config-namespace.js`）——它把 `config.<group>.<leaf>` 写回顶层
//      扁平键、让 config 赢过同名扁平键，并把冲突交给调用方发事件。
//      复审 R4: the two config sources (`policy.config` vs the call-level `config`) keep the
//      "last writer wins" merge, but their per-leaf conflicts go out through the same channel
//      (`collectConfigSourceConflicts` in `src/loop/config-namespace.js`).
//   7. issue #498（S4a）：`capabilities` 容器的展开（`expandCapabilitiesNamespace`，schema 在
//      `src/loop/capabilities-namespace.js`）——`capabilities.hooks.<name>` 写回顶层同名回调键，
//      与扁平键冲突时同样记一条（path 形如 `hooks.onEvent`，走**同一条**事件）。两个容器
//      **同等待遇**：同一道预检相位、同一套「容器赢扁平」优先级、同一条冲突出口。
//   8. issue #498 (S4c): the nine capability leaves that have **no top-level flat alias** (`ports.*`
//      and six `hooks.*`) are not written back as flat keys; they come back on the `capabilitySlots`
//      side channel — they are the **destination** of in-shell behaviour carriers, not a move (which
//      is why the top-level allowlist does not grow). The conflict comparison still runs, and its
//      `path` is the real destination (`ports.sleepImpl` / `hooks.onBeforeFold` /
//      `folding.context.protectedMessage`).
//   9. issue #498 (S3, first vertical slice = the `timing` group): `timeoutMs` / `deadlineMs` /
//      `retry` leave the top-level allowlist. They are **not** gone — they move to
//      `config.timing.*`, and the expansion phase writes them back to `effectiveOptions.<flat name>`,
//      which is exactly why the engine's read side (`effectiveOptions.timeoutMs` …) needs no change.
//      Writing the old flat spelling is now rejected at the name gate, and the message names the new
//      home (`configPathForOption`, `src/loop/config-namespace.js`) so a host upgrading from 0.26
//      is told where to put the value instead of just "unknown option".
//  10. issue #498 (S3, `tuning` group, segment A5): `maxTokens` / `temperature` / `topP` leave the
//      top-level allowlist as well. They are not gone — they move to `config.tuning.*`, and the
//      expansion phase writes them back onto `effectiveOptions.maxTokens` / `.temperature` / `.topP`,
//      which is exactly why the engine's read side (request assembly) needs no change. The other
//      planes that spell the same word (the config-file / model-slot field `slots.default.maxTokens`,
//      the provider request field, and the assembly `policy.maxTokens`) never went through this
//      allowlist and are untouched.
//  11. issue #498 (S3, `metadata` group, segment A8): `modelMetadata` / `requestId` / `toolContext` /
//      `expert` leave the top-level allowlist. They are **not** gone — they move to
//      `config.metadata.*`, and the expansion phase writes them back onto
//      `effectiveOptions.modelMetadata` / `.requestId` / `.toolContext` / `.expert`, which is exactly
//      why the engine's read side (`budget.js` `modelMetadataFor` / `toolContextFor`, and the
//      orchestrator destructuring that feeds them) needs no change. Writing the old flat spelling is
//      now rejected at the name gate, and the message names the new home. The other three members of
//      the `metadata` group (`user` / `task` / `session`) were **not** part of that slice; the next
//      entry retires three of them.
//  12. issue #498 (S3, `metadata` group, segment A9): `user` / `model` / `task` leave the top-level
//      allowlist as well, same mechanism (`config.metadata.*` → expansion writes back onto
//      `effectiveOptions.user` / `.model` / `.task`, read side untouched). Sized before it was
//      written: removing one key at a time reddened 6 / 5 / 13 cells (sum 24; all three together 15
//      ⇒ 9 overlap), far below the ~150-cell threshold that would have needed a #521-style fixture
//      translation point — so no write point was translated behind the host's back. `session` is
//      **deliberately returned**: the assembly port's `session` member and the top-level `session`
//      option are the *same value* (`assemblyPortOptions(port).session === port.session`), and the
//      repo's ruling says `config.metadata.session` is not a second home for that port — retiring
//      the flat spelling would have promoted the leaf into one.
//
// 顺序即语义，且被 test/loop-option-normalization.test.js 逐条钉住，所以本模块严格按
//   形状检查 → 未知键检查 → config 名称/形状预检 → capabilities 名称/形状预检 →
//   assemblyPortOptions → #519 闸口 → 显式值合并 → config 展开 →
//   capabilities 展开 → 语义相校验
// 的次序执行；调用方（orchestrator）在此之后才做「解构默认值 → 能力缺失检查 →
// modelConfig.resolve」，能力缺失检查早于 resolve 的那条次序不受本模块影响。
//
// 两个容器的名称/形状预检刻意**早于** `assemblyPortOptions`：那是「读宿主端口之前」的相位
// （与顶层名称检查同相），配置/能力写错不该等到端口被解析完才说。展开本身必须在合并**之后**——
// 冲突与优先级都是「同一个键两种写法」的性质，只有合并后的表示才看得见两边。
//
// issue #496 的「两相」在这里是分开的两步，刻意**不**把全部校验推到合并之后：
// 预检相（形状 + 顶层名称）必须在任何宿主端口被读取之前抛（`test/loop-option-normalization.test.js`
// 的「次序①」用 `Proxy` 钉住「端口未被触碰、`modelConfig.resolve` 未被调用」），
// 语义相（取值 + 回调形状）需要的是**合并后**的表示（装配口给的值也要被同一套规则覆盖）。
//
// 两处「顺手就会改错」的写法，刻意保留原样，勿改：
//   · 合并条件必须是 `value !== undefined`：`false`/`null` 要能覆盖 assembled 值，
//     `undefined` 不能覆盖（改成 `??`/`!= null`/truthy 都会红）。
//   · 建议阈值必须是 `Math.max(2, Math.floor(len / 3))`，且平局用严格 `<` 比较，
//     于是**白名单顺序**就是平局优先级（不是字典序）。
//
// 本模块不发事件、不读 HOME/cwd、不需要任何事件发射回调，因此与 orchestrator 内部的
// 声明顺序依赖（`notifyCapabilitySkipped` 等 TDZ 陷阱）无关。
// 零运行时依赖：只用相对路径。

import { assertDirectRouteConflicts, assemblyPortOptions, assertMergedOptionNames, collectAssemblyDerivedConfigConflicts, collectAssemblyPolicyConfigConflicts, withAssemblyPolicyConfigLeaves, withSessionDerivedConfigLeaves } from "../assembly.js";
import { assertSemanticOptionValues } from "../assembly-validators.js";
import {
  assertCapabilitiesNamespace,
  collectCapabilitiesSourceConflicts,
  expandCapabilitiesNamespace,
} from "./capabilities-namespace.js";
import {
  assertConfigNamespace,
  collectConfigSourceConflicts,
  expandConfigNamespace,
} from "./config-namespace.js";

export {
  RUN_TOOL_LOOP_OPTION_NAMES,
  RUN_TOOL_LOOP_OPTION_SET,
  levenshteinDistance,
  optionSuggestion,
  assertRunToolLoopOptionNames,
} from "./option-names.js";
import { assertRunToolLoopOptionNames } from "./option-names.js";

/**
 * 规范化 `runToolLoop` 的入参：形状/未知键检查 → `assemblyPortOptions` → 显式值合并 → 语义相校验。
 *
 * 合并语义（`value !== undefined` 才覆盖）与调用顺序全部沿用外提前的实现，
 * 见文件头的两处「勿改」说明。
 *
 * issue #496（S1）：合并出 `effectiveOptions` **之后**再跑一次语义相校验。以前校验只绑在
 * **入口路线**上（`context` 子键只有装配口校），于是同一份配置走直连会静默按默认跑。
 * 现在两条路线共用同一个闸口（`collectSemanticOptionProblems`，在 `src/assembly-validators.js`），
 * 只差 `via` 标签：装配口 `"assembly"`、直连 `"direct"`。
 *
 * @param {Record<string, any>} options
 * @returns {Promise<{
 *   assemblyPort: import("../assembly.js").AssemblyPort | undefined,
 *   explicitOptions: Record<string, any>,
 *   effectiveOptions: Record<string, any>,
 *   configConflicts: Array<{path: string, key: string}>,
 *   capabilitySlots: Record<string, Record<string, any>>,
 * }>} `effectiveOptions` 是 assembled 值与显式值的合并结果（`config` / `capabilities` 已展开、已消失），
 *   由调用方继续做解构默认值与后续校验；`configConflicts` 是冲突清单（issue #497 / #498）：既含
 *   「同一个键既写了扁平又写了 `config.<path>`，且值不同」，也含「`policy.config` 与调用级
 *   `config` 里同一个叶子值不同」（复审 R4），又含「`capabilities.hooks.<name>` 与扁平同名键值不同」
 *   （S4a，path 形如 `hooks.onEvent`）；按 path 去重、只带路径与键名——调用方负责发事件，
 *   This module emits no events. `capabilitySlots` holds the values of the nine "nested slot" leaves
 *   from #498 S4c (`ports.*` and
 *   `hooks.{onReflection,onBeforeFold,onAfterFold,stubFor,protectedMessage,recoveryHint}`), grouped
 *   by group; it is `{}` when none were given.
 */
export async function normalizeRunToolLoopOptions(options) {
  assertRunToolLoopOptionNames(options);

  const {
    assemblyPort,
    config: explicitConfig,
    capabilities: explicitCapabilities,
    ...explicitOptions
  } = options;
  // 路线标签取**入口形状**（宿主调的是哪条 API），不是「这个值来自哪一层」：
  // 显式选项与端口 policy 都会汇进同一份 `effectiveOptions`，按来源拆标签只会让宿主
  // 在同一个 run 里看到两种标签。
  const via = assemblyPort === undefined ? "direct" : "assembly";
  // issue #497：`config` 的名称/形状预检在**读任何宿主端口之前**抛（与顶层名称检查同相）。
  // 展开则必须在合并之后（见文件头）：优先级与冲突都是「同一个键两种写法」的性质。
  assertConfigNamespace(explicitConfig, { via });
  // #498 S4a：第二个容器走同一道相位与同一条规则（对称，不是复制一份逻辑）。
  assertCapabilitiesNamespace(explicitCapabilities, { via });
  const assembledOptions = assemblyPort === undefined
    ? {}
    : await assemblyPortOptions(
      assemblyPort,
      explicitOptions.modelConfig === undefined
        ? {}
        : { modelConfig: explicitOptions.modelConfig },
    );
  const mergedOptions = { ...assembledOptions };
  // #519（破坏性）：两边都给 ⇒ 抛。
  assertDirectRouteConflicts(assembledOptions, explicitOptions);
  for (const [key, value] of Object.entries(explicitOptions)) {
    if (value !== undefined) mergedOptions[key] = value;
  }
  // The assembly port's `policy.config` and the call-level `config` are the same tree: the
  // explicit value overrides the policy one wholesale (the pre-existing merge rule), no new rule.
  // R4: the value semantics stay; the override is reported leaf by leaf (same event, same fields).
  const policyConfig = assembledOptions.config;
  const configSourceConflicts = [];
  if (explicitConfig !== undefined) {
    configSourceConflicts.push(...collectConfigSourceConflicts(policyConfig, explicitConfig));
    mergedOptions.config = explicitConfig;
  }
  // 同一个合并规则也适用于第二个容器：调用级 `capabilities` 整棵覆盖 `policy.capabilities`。
  // 覆盖同样**不许静默**（与 R4 的 config 那一侧逐条同构）：逐叶冲突走同一条事件。
  if (explicitCapabilities !== undefined) {
    configSourceConflicts.push(
      ...collectCapabilitiesSourceConflicts(assembledOptions.capabilities, explicitCapabilities),
    );
    mergedOptions.capabilities = explicitCapabilities;
  }
  // #544: derived config leaves survive a `config` override (host wins
  // per leaf) and still report one `config_override_conflict` vs
  // `policy.config`; the name gate runs on this tree before expansion
  // writes the retired names back.
  // #545: translated `policy` leaves ride the same tree and the same conflict list.
  if (assemblyPort !== undefined) {
    mergedOptions.config = withAssemblyPolicyConfigLeaves(mergedOptions.config, assemblyPort);
    configSourceConflicts.push(...collectAssemblyDerivedConfigConflicts(assemblyPort));
    configSourceConflicts.push(...collectAssemblyPolicyConfigConflicts(assemblyPort));
  }
  // #550: both routes honour the session container alike (rung 3, holes only; no invented config key).
  const sessionDerived = withSessionDerivedConfigLeaves(mergedOptions.config, mergedOptions.session);
  if (sessionDerived !== undefined) mergedOptions.config = sessionDerived;
  assertMergedOptionNames(mergedOptions);
  const configExpansion = expandConfigNamespace(mergedOptions, { via });
  // #498 S4a：容器展开按 config → capabilities 的顺序跑（两个容器的叶子集不相交，顺序只为确定性）。
  // #498 S4c: `slots` holds the nine leaves that have **no top-level flat alias** (`ports.*` and six
  // `hooks.*`). They do not enter `effectiveOptions` (that would mean inventing flat keys for them);
  // they go to the orchestrator on a side channel, which resolves them against the shell's old slot
  // with a `??` chain — so "this slice only adds destinations, it invents no flat alias" is machine
  // checkable.
  const {
    options: effectiveOptions,
    conflicts: capabilityConflicts,
    slots: capabilitySlots,
  } = expandCapabilitiesNamespace(
    configExpansion.options,
    { via },
  );
  const expansionConflicts = [...configExpansion.conflicts, ...capabilityConflicts];
  // One leaf can be hit by both rules (flat vs config, policy vs call): the payload is only
  // `{ path, key }`, so duplicates carry no information — dedupe by path, keep first-seen order.
  const configConflicts = [];
  for (const conflict of [...configSourceConflicts, ...expansionConflicts]) {
    if (configConflicts.some((seen) => seen.path === conflict.path)) continue;
    configConflicts.push(conflict);
  }
  // ⚠ 这一行必须校**合并后**的表示。今天改校 `explicitOptions` 是可观察等价的，前提有两条：
  //   ① `assemblyPortOptions` 第一行无条件重跑 `createAssemblyPort`，policy 的坏值到不了这里；
  //   ② `assembledOptions` 的派生键（provider / tools / modelConfig / onEvent …）都不在语义相规则集内（`session` 除外）。
  // 任一前提变了（新增一条未经闸口的选项来源、或给派生键加进规则集里的字段），这条性质会**静默失效**——测试不红。
  assertSemanticOptionValues(effectiveOptions, { via });

  return { assemblyPort, explicitOptions, effectiveOptions, configConflicts, capabilitySlots };
}
