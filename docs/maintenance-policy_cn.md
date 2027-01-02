# 维护策略（内部决策，不对外发布）

> English version: [maintenance-policy.md](maintenance-policy.md)

## 文档修订约定

- **活文档**（architecture.md、testing.md、charts.md、README 等）描述「现在」——行为变更时更新到最新状态；
- **带日期的快照文档**（docs/design/<日期>-*.md、docs/tasks/、docs/research/、评审/会议记录）是时点历史——**不许改写**，变更只在对应 ADR 末尾追加修订记录（如 ADR-007 §issue #55）。

## 文件摆放决定

每条连同它**不肯付的代价**一起记，免得下次再争一遍。

- **宿主升级指南继续平铺在 `docs/` 根。** `README.md` 点名了 72 个不同的指南文件名，`README_cn.md` 点名 71 个，`test/host-cwd-wiring.test.js:61` 还按路径读 `docs/host-upgrade-guide-0.24.0.md`。把 78 份指南文件（42 份 EN + 36 份 `_cn`）拐进子目录要同时付这三处的代价，而买到的只是摆放 ⇒ 不做。
- **`docs/eval/` 只有一份报告也留着。** 它放的是**运行时行为评估**，`docs/harness-comparison/` 放的是**静态代码横向对比**，是两个类别；把小的那个合并进 `docs/research/` 会抹掉读者需要的这个区分 ⇒ 不做。
- **带日期的实测台账落 `docs/research/<YYYY-MM-DD>-<名>.md`，与自己的 `_cn` 副本相邻，并且不需要入链** —— 研究台账靠检索到，不靠导航到。先例：`docs/research/2026-11-30-config-leaf-value-status.md`（+_cn，issue #586），2026-12-04 从 `docs/` 根移出，原因是跟踪面没有任何地方引用它。

## 技术替代触发条件

1. **需要集成第三个非 OpenAI 兼容的原生协议（Gemini native / Bedrock / Azure）时**，迁移到 AI SDK 作为底座。

### 修订注（2026-10-10，issue #189）——把规则 1 里的「第三种协议」定义清楚

上面的规则 1 **原文一字未改**；本注只钉住它没定义清楚的那个词（「第三个非 OpenAI 兼容的原生协议」），并记录一次裁定，避免后人重新探一遍。

- **计入什么**：计数单位是**非 OpenAI 系厂商**且需要自己的适配器的原生协议。已交付的只有 OpenAI 兼容的 `chat/completions` 一种（Anthropic 的 `messages` 已由 issue #926 撤回，计数器因此归零）；触发器是下一种非 OpenAI 系的原生协议，且它必须来自 **OpenAI 系以外的厂商**——规则 1 已列的三个名字（Gemini native / Bedrock / Azure）是**例示而非穷举**。
- **不计入什么**：OpenAI 系自己多一个 API 形状。**OpenAI Responses（`/v1/responses`）已裁定为范围外，明确不构成触发器**（issue #189，maintainer 2026-10-10 定案原话：「不需要考虑 response api 吧，没有刚需」）。按字面读，规则 1 会把它吞进来——Responses 不是 `chat/completions` 兼容协议，看上去恰好就是「第三种协议」——但计入它从来不是本意，本注关的就是这个字面读数。
- **为什么**：reasoning item 跨轮携带本质是**宿主**的多轮编排，它在库边界的另一侧（`AGENTS_cn.md` §1（对应英文 `AGENTS.md` §1）：「**边界止于单个任务生命周期**」），也与 `docs/requirements.md` §2 那条「不要成为“mini pi”」的非目标一致。这是**范围决定，不是能力缺失**——该端点在我们 relay 上确实进了 API 层（issue #189 实测：`/v1/responses` 返回网关 401，对照组 `/responses` 与 `/bogus` 都是 200 + 同一份前端 HTML），宿主真要 OpenAI reasoning 模型的跨轮 reasoning item，走它自己的 relay / 适配器。
- **对计数器的影响**：Responses 永不进入这个账，AI SDK 迁移的触发条件仍由**第一个非 OpenAI 系厂商**的原生协议决定。

对应的范围条目已同时写进 `docs/requirements.md` §2「非目标（永远不做）」。

## 升级指南豁免清单（issue #1068）

面向宿主的每一个**新**版本都要带一份 `docs/host-upgrade-guide-<版本>.md`（是否成对见下一节）。制度落地之前的八个老版本没有指南，**明确豁免、不补**——它们早于升级指南制度，补写只会给历史造第二份可能走样的副本：

| 版本 | 状态 |
| --- | --- |
| 0.4.0 | 豁免——无指南，不补 |
| 0.5.0 | 豁免——无指南，不补 |
| 0.5.1 | 豁免——无指南，不补 |
| 0.7.0 | 豁免——无指南，不补 |
| 0.8.0 | 豁免——无指南，不补 |
| 0.9.0 | 豁免——无指南，不补 |
| 0.11.0 | 豁免——无指南，不补 |
| 0.13.0 | 豁免——无指南，不补 |

核实现树（`ls docs/host-upgrade-guide-*.md`）：EN 指南共 42 份，跨度是 `0.3.x`、`0.6.0`、`0.12.0` 以及 `0.14.0`…`0.45.0`，上面八个版本正是缺口。这份清单是**封闭的，不是先例**——清单之外的新版本缺指南就是缺陷。

## 哪些文档必须中英成对（issue #1067）

只用一个问题定归属：**它是不是读者今天就要照着办的活契约？** 活契约成对；带日期的历史不成对（历史不改写，翻译只会在快照旁边化石成第二份副本）。

| 类别 | 文件 | 是否需要成对 |
| --- | --- | --- |
| **活契约** | `docs/host-consumer-contract.md`（+`_cn`）、`README.md`（+`_cn`）、`AGENTS.md`（+`_cn`）、`docs/maintenance-policy.md`（+`_cn`）、新版本的 `docs/host-upgrade-guide-<版本>.md` | **必须**——同一个 PR，EN 先写（issue #164） |
| **历史记录** | `docs/decisions/`（旧 ADR）、`docs/design/`、`docs/delivery/`、`docs/research/` | **豁免** |

附注：

- `docs/delivery/` 被 `AGENTS.md` 点名为历史落点，**当前树里没有这个目录**；本规则按名覆盖它，目录一出现即适用。
- 已经带 `_cn` 的旧 ADR（`001`–`013`、`021`）保留原有副本。豁免的意思是「不再欠新译文」，不是「删掉已有副本」。
- `0.18.0` 以前的指南没有 `_cn` 副本，也不欠：这个集合是 `0.6.0`、`0.12.0`、`0.14.0`–`0.17.0`——共六份。`0.3.x` **不在**其中：`docs/host-upgrade-guide-0.3.x_cn.md` 存在（后来的补译），说它没副本是错的。它们是已发货的历史，不是活契约。从 `0.18.0` 起指南成对——已对树核实：`0.18.0` 到 `0.45.0` 每一份 EN 指南都带 `_cn` 副本——新指南照此办理。
- `docs/soak.md`（内部 `scripts/soak.mjs` 长跑观察脚本的用法）两行都不属于。把它交给那一个问题：它**不是**活契约——没有任何宿主集成或引擎变化要求读者照着办——而且文件自己的抬头就写明「本文件只有中文版，没有英文对照」。它也不是带日期的快照。按表中现有判据得出的结论：**今天不欠配对**；哪天它变成宿主要遵循的过程文档，就归入活契约行，与其他活文档一样成对。

## 稳定性分层与 1.0 退出条件（issue #1066）

宿主可以放心依赖什么，分三层。每一行都只是把契约或 `AGENTS.md` 里已有的说法摆到一张表上，不新增承诺。

| 层级 | 覆盖什么 | 承诺 |
| --- | --- | --- |
| **Stable** | 公开导出（`src/index.js`、`./tools` barrel、`./contract-tests` —— `package.json` `exports` 里的三项）；契约里点名的选项 / 事件 / 存储形状 | Semver：破坏性变更只在 major（0.x 期间只在 minor，并随附宿主升级指南） |
| **Experimental** | 契约标注 Experimental 的面——按 issue #188 三层分类的标记字面（`[已跳过 …]`、`[另有 N 条未列出 …]`、`[共 N 行…；下一步：…]`、`（无命中）`） | 任何 minor 都可能变；要分支请读结构化结果 / `metadata`，不要读标记文本 |
| **Internal** | `bin/`（验证器/调试器，不是契约面——`AGENTS.md` §1）、未导出的 `src/` 模块（`package.json` `exports` 不映射深层路径）、测试夹具 | 无承诺；任何版本都可改可删 |

**1.0 退出条件。** 1.0 不是日历事件，而是上面三层不再移动：(1) Stable 面在整个 0.x 尾部没有发生破坏性变更（若仍需要，版本就留在 0.x 并随附升级指南）；(2) 公开导出面上不再有被标 Experimental 的东西——或者契约明确在 1.0 保留某个标记仍为 Experimental，并保留同一句「任何 minor 都可能变」；(3) 下面的季度止损阈值未被触发。

## 季度审查（止损阈值）

如果连续 6-12 个月 `app_container` 仍是唯一消费方，且没有启动新的无头用例
→ 收缩为 `app_container` 私有 package，停止维护公共 npm package（将版本管理和 contract-tests 移交给 app_container）。
