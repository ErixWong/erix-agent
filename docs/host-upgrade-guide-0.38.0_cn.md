<!-- doc-version: 0.38.0 -->
# 宿主升级指南：0.38.0
> English version: [host-upgrade-guide-0.38.0.md](host-upgrade-guide-0.38.0.md).

> 范围：0.38.0 这次切版。**有三处会破**（§2）：延迟装载的工具改名并按场景 id 取；`exposure: "auto"` 改按
> schema token 判定而不是工具个数；技能场景 id 撞上内置场景会让装配失败而不是被跳过。其余都是增量：场景、
> store、surface、目录段、每轮重算的工具面。一个不挂 deferred 工具、不注册技能场景的宿主不受 §2.1–§2.3
> 影响，可以直接读 §3。

## 1. 先看这张表

| 如果你…… | 那么 0.38.0 里 |
|---|---|
| 挂过 `tool_search` 工具 | 它现在叫 `scene_tools({ scene })`，吃场景 id，不吃查询词（§2.1） |
| 依赖过「超过 3 个工具 ⇒ deferred」 | 规则是 `> 2,000 schema token`；小技能现在直接声明（§2.2） |
| 有个技能的目录名（或 `skill.id`）等于 `cli` / `notes` / `mcp` / `scene_tools` | 装配抛错并点名它；改掉那个技能（§2.3） |
| 用数组传 `tools` | 不变；传**函数**是新增能力，工具面变成每轮重算（§3.1） |
| 想让一个 agent 只看到少数几个技能 | `buildSkillTools({ perSkillScenes: true })` 一技能一场景（§3.2） |
| 什么都不挂 | 不变：`runToolLoop` 仍然从 `tools = []` 开始 |

## 2. 破的三处

### 2.1 `tool_search` → `scene_tools`（#1099）

旧工具按关键词给工具元数据打分。真机上模型用英文查 `mean standard deviation statistics`，而工具描述是中文
「总体标准差」：**五个工具只命中一个**，那一轮白跑，改用中文重搜才拿到。目录段本来就带 id 和摘要，所以工具
改成吃 id：

```js
// 之前
tool_search({ query: "standard deviation", limit: 8 })
// 现在
scene_tools({ scene: "stats" })          // 或 scene: ["stats", "strings"]
```

导出：`createToolSearchTool` → `createSceneToolsTool`，`TOOL_SEARCH_DEFINITION` →
`SCENE_TOOLS_DEFINITION`，`searchDeferred` **删除**（`compactSignature` 保留）。未命中时列出可装载的 id
而不是返回空清单；单个场景超过 40 个工具会被拒，并提示「拆细场景」。

同一个任务实测：装载调用 4 → 1、轮数 7 → 4、input 47,101 → 23,372。

### 2.2 `exposure: "auto"` 改按 schema token 判定（#1103）

一次往返 ≈6,000 input token（整个上下文重发），所以只有「场景很大」或「根本不用」才值得 defer。阈值从
「超过 3 个工具」改成 `estimateToolDefinitionTokens(tools) > 2,000`：

| 场景 | 工具数 | token | 之前 | 现在 |
|---|---|---|---|---|
| `getTime` | 1 | 49 | direct | direct |
| `todo` | 4 | 254 | **deferred** | **direct** |
| `notes` | 4 | 940 | deferred | direct |
| `file tools` | 6 | 2,860 | deferred | deferred |

**后果**：按今天的技能，`auto` 不再 defer 任何东西。想懒加载的技能必须自己说：manifest 里每个工具写
`exposure: "deferred"`（这个覆盖一直存在，且仍然优先于策略）。显式 `"direct"` / `"deferred"` 不受影响。

### 2.3 技能场景 id 撞车会让装配失败（#1105）

技能的 scene id 等于 `cli` / `notes` / `mcp` / `scene_tools` 或另一个技能的 id 时，原来会跳过并告警。结果是
REPL 的 `/skills` 列出根本没注册的工具，进程带着一份残缺的工具面继续跑。现在装配期直接抛：

```
技能场景 id 与内置场景冲突：mcp（改掉那个技能目录名或 skill.id，内置 id 保留）
```

**工具名**冲突（技能里有个工具叫 `readFile`）是另一回事，仍是整份技能跳过 + 告警（#65）——那是「同一张面上
谁赢」，不是「登记册里同名两条」。

## 3. 这一版新增

### 3.1 场景、store、surface、目录段（#1091、#1093、#1095）

```js
const store = createSceneStore();
store.register(createScene({ id: "fs", summary: "读写文件与目录", tools: [...] }));
const surface = createSceneSurface({ store, selected: ["fs", "todo"], loadState });
runToolLoop({
  tools: () => surface.tools(),              // 函数 ⇒ 每轮重算
  systemCatalog: () => surface.catalog(),    // 追加在固定 system 之后
  executeTool,
});
```

- `createScene({ id, summary, tools })` —— 全库唯一的按名分发处；`execute` 必填（缺了抛错），id 与名字有校验，
  `exposure` / `replay` 有取值校验。
- `createSceneStore()` —— `register` / `list` / `get` / `resolve`；**不持**装载状态、**不**持久化、不知道场景从哪来。
  同 id 重复 ⇒ `TypeError`。
- `createSceneSurface({ store, selected, loadState })` —— **每次调用**都重新 resolve `store`，所以构造之后注册的
  场景可见；`selected` 里有未注册的 id ⇒ 构造时抛。
- `renderSceneCatalog(scenes)` —— 只列还有未装载 deferred 工具的场景，4,096 字符预算，按整行裁（绝不半行），
  没有可列的返回 `undefined`。

### 3.2 一技能一场景（#1097）

`buildSkillTools({ perSkillScenes: true, exposure: "auto" })` 返回 `{ scenes, errors }`，每个技能一个场景，
`id` = 技能 id。不传 `perSkillScenes` 则保持单个 `skills` 场景，逐字不变，既有宿主不受影响。

## 4. 不变的

- `runToolLoop` 仍然**什么都不挂**：`tools` 默认 `[]`。
- 工具 part 契约 `{ definitions, executeTool(name, input, context) }` 与唯一装配点
  `assembleToolSurface({ parts, loaded })` 不变；`parts` 现在可以带 `id` / `summary` 以出现在 `scenes` 里。
- 零 npm 依赖、纯 ESM、Node ≥ 22.5（不变）。
- CLI 默认工具集的**名字与顺序**不变（`cli-golden.json` 在 §2.2 与 §2.3 之后仍逐字一致；§2.1 的改名只出现在
  挂过 `tool_search` 的地方）。

## 5. 你那边怎么验

1. 本仓库 `npm test`：4,150 条测试、4,137 通过、0 失败、13 跳过。
2. 如果你挂了 deferred 工具：跑一次真机，用一个 schema > 2,000 token 的场景，断言模型调 `scene_tools` **一次**、
   下一轮声明了整个场景。
3. 本仓库 `npm run soak:lazy -- --yes` 就是把这条对着配置的 provider 跑一遍（≈30k input token；必须带 `--yes`，
   不带只打印计划）。
