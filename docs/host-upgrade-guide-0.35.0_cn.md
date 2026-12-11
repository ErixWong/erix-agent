<!-- doc-version: 0.35.0 -->
# 宿主升级指南：0.35.0
> 英文版：[host-upgrade-guide-0.35.0.md](host-upgrade-guide-0.35.0.md)。

> 范围：0.35.0 这一版切割。**这是一次公开面的破坏性变更，不是引擎的破坏性变更。** 有八个名字不再从
> 包根（`.`）导出；它们所在的模块原地不动，`bin/` 仍按模块路径直引，所以那些摘名不影响 CLI。承担
> 「从 store 拿定义 → 造连接」这条链的三个名字被保留，且是官方替代。已经在跑的进程不做原地迁移。
> 同一版还退役了**内容搜索工具三件套**，并新增 `glob` / `sqlite_query` —— 见 §3；
> 并删除文件工具的 `allowRead` / `allowWrite` 边界谓词 —— 见 §4。

## 1. 先读这一节

包的 `exports` 只开放 `.`、`./tools`、`./contract-tests` 三道门，所以从 `.` 摘掉一个名字，就等于包外
不可达。本版摘掉**配置间接层**（五个名字），保留**连接链**（三个名字）：

| 保留（连接链） | 来源模块 |
|---|---|
| `createOpenAIProvider` | `src/providers/openai.js` |
| `loadModelSlot` | `src/config/slot-provider.js` |
| `createProviderForSlot` | `src/config/slot-provider.js` |

| 从包入口摘掉（原属配置间接层） | 模块（留在原处） |
|---|---|
| `CONFIG_LEAF_BINDING` | `src/loop/config-namespace.js` |
| `createStaticModelConfigProvider` | `src/config/static.js` |
| `createModelConfigResolver` | `src/config/static.js` |
| `createJsonFileModelConfigProvider` | `src/config/json-file.js` |
| `resolveApiKey` | `src/config/api-key.js` |

理由：`createOpenAIProvider` 是包外唯一一道通向网线的门。摘掉它（或把整层配置一起摘掉）会逼每个宿主
重写传输层。而配置间接层只做两件事——重读 `{ "slots": { … } }`、落一个 api key——宿主这两件都能自己做，
或用 `loadModelSlot` / `createProviderForSlot`。

## 2. 每个被摘名字的替代做法

五个名字的配方是同一个：**自己读配置、自己拼 `endpoint` / key / model，喂给 `createOpenAIProvider`**
（直接喂，或经 `createProviderForSlot`）。

### 2.1 `createJsonFileModelConfigProvider` 与 `createModelConfigResolver`

两者都是「给我一个带 `async resolve(slot)` 的对象」。自己造这个对象——读同一份
`{ "slots": { "<name>": { … } } }` 文件并返回选中的 slot：

```js
import { readFile } from "node:fs/promises";

const modelConfig = {
  async resolve(name) {
    const { slots } = JSON.parse(await readFile(configPath, "utf8"));
    const entry = slots[name ?? "default"];
    return entry?.apiKey === undefined && entry?.apiKeyEnv !== undefined
      ? { ...entry, apiKey: process.env[entry.apiKeyEnv] }
      : entry;
  },
};
```

把 `modelConfig` 像以前一样喂给 `runToolLoop`（它仍要 resolver 形态的对象），再用
`createProviderForSlot`（§2.3）或直接用 `createOpenAIProvider` 从解析出的 slot 造 provider。

### 2.2 `createStaticModelConfigProvider`

它接的是内存里的同一份 `{ "slots": { … } }` 形状。替代同 §2.1，只是不读文件：保留那个对象，
返回 `slots[name ?? "default"]`。

### 2.3 `loadModelSlot` → `createProviderForSlot`（最短路径）

只需要 `default` 槽位时，保留的这一对一步到位：

```js
import { loadModelSlot, createProviderForSlot } from "erix-agent";

const { slot } = await loadModelSlot({ configPath });   // 校验 endpoint / model / apiKey
const provider = createProviderForSlot(slot);           // 把 slot 摊平给 createOpenAIProvider
```

### 2.4 `resolveApiKey`

把三步查找就地写出来——`apiKey`，其次 `apiKeyEnv`（一个环境变量），再次 `apiKeyFile`（内容即密钥的
文件）：

```js
function resolveApiKey(config, env = process.env) {
  if (config.apiKey != null) return config.apiKey;
  if (config.apiKeyEnv !== undefined && env[config.apiKeyEnv] !== undefined) return env[config.apiKeyEnv];
  if (config.apiKeyFile !== undefined) return readFileSync(config.apiKeyFile, "utf8").trim();
  return undefined;
}
```

### 2.5 `CONFIG_LEAF_BINDING`

它当初被导出，是为了让宿主算「哪个键属于初始化、哪个属于每次调用」。这份绑定现在是
`src/loop/config-namespace.js` 的内部件（引擎在同一处对着 `CONFIG_NAMESPACE_SCHEMA` 跟它对账）。
需要这一拆分的宿主应改读契约里的 config 面那一节，而不是 import 这张表。

## 2.4 三个 Anthropic 协议助手已退役（issue #926）

0.35.0 同时落地**内置 Anthropic 线协议适配器**的退役，连带三个原本从包根导出的名字。它们与配置层同一次
切割被摘掉，理由相同：那是一层**转换**，而本包现在只说**一种**线协议（OpenAI 兼容）。

| 从包入口摘掉 | 原本做什么 | 代码原址 |
|---|---|---|
| `canonicalToAnthropicRequest` | canonical 消息/工具 → Anthropic 请求体 | `src/messages/anthropic.js` |
| `anthropicResponseToCanonical` | Anthropic 响应 JSON → canonical 响应 | `src/messages/anthropic.js` |
| `createAnthropicStreamAssembler` | Anthropic SSE → 流式 canonical 增量 | `src/messages/anthropic.js` |

**替代做法。** 包内**没有**一对一替代，以后也不会有：引擎不再携带第二种线协议方言。具体地：

- **OpenAI 兼容端点** —— 什么都不用做。`createOpenAIProvider` 未变，它仍是包外通向线协议的唯一一道门。
- **Anthropic 端点** —— 由**宿主**提供 provider。`runToolLoop` 接受任何 `{ protocol, model, chat, chatStream }`
  形状的对象；自己造这个对象，按你面向的 Anthropic API 实现请求编码、响应映射与流装配。你必须产出/消费的
  canonical 形状见 `docs/host-consumer-contract.md`（消息、工具调用、usage、`stopReason`）。
- **压缩摘要** —— 不受影响。`summaryRole: "system"` 仍然是「把摘要前置成 system 消息」；线协议归宿主时，
  把它并进 provider 自己的 `system` 字段是**宿主**的事（这段合并原本住在被退役的适配器里）。

如果你原来直接调这三个助手去对接 Anthropic，迁移就是：保留你的 HTTP 代码，删掉这些 import，
按契约文档读 canonical 形状，而不是从退役的转换器读。

## 3. 内容搜索工具退役（issue #261202-07）

同一版切割把**内容搜索三件套**拿掉了：`searchText`、`rg`、`grep` 不再是注册工具——不在
`createFileTools().definitions` 里、不在 CLI 的工具清单里、也不在模型的工具面上。读文件**内容**
从此不再是库的能力：它走 `exec` 加宿主提供的 `grep` / `rg`。两把新工具落在同一个位置。

| 变更 | 发生了什么 | 宿主必须做什么 |
|---|---|---|
| **破坏性** | 三个名字没了，引擎的只读放行集合 `READONLY_INTERCEPT_TOOLS` 随之少两项（去掉 `rg` 与 `searchText`）——现在是 `readFile` / `tree` / `glob` / `note_read` / `note_list`。 | 更新点名这三个的提示词、工具白名单与副作用表（记账 / 权限确认 / TUI 写徽标）；它们现在指向不存在的工具。 |
| **新增** | `glob(pattern, path?, exclude?)`——Node 22 `fs.globSync` 的薄封装。匹配**文件名 / 路径，从不匹配内容**；内置排除表（`node_modules` / `dist` / `build` / `target` / `vendor`、`.git` 与点目录）**永远先生效**，用户 `exclude` 数组**追加其后**；结果上限 **1000** 条，触顶的结果带一行报总条数的截断说明，且每个结果都以**作用域回显**收尾，说清搜了什么、什么被藏了。 | 用它做文件发现。它是纯 Node 子集——**完全不读 `.gitignore`**——所以别把它对模型或用户说成 shell `find`。 |
| **新增** | `sqlite_query(path, sql)`——经 Node 内置 `node:sqlite`（`DatabaseSync`）对一个 SQLite 文件执行一条 SQL。按运行时版本注册（有 `process.getBuiltinModule` **且** Node ≥ 22.5），且模块在**首次调用**时才取，装配期一律不碰（在 Node 22 上 import 它会每次启动往 stderr 打一条 `ExperimentalWarning`）。它是**可写**工具——`CREATE TABLE` / `INSERT` 都能跑——所以**故意不在** `READONLY_INTERCEPT_TOOLS` 里；行数上限 **200**，超出附截断说明。 | 把它归为**写**。注册是按版本门控的，所以工具存在**并不**保证模块能 import——一个未编入 SQLite 的 Node ≥ 22.5 运行时仍会挂出该工具并在**首次调用**返回明确错误文本——要处理那段文本。想在任何运行时都移掉它，传 `createFileTools({ sqlite: null })`。 |
| **非破坏** | `exec` 新增两条**尾部提示**。命令未找到（exit `127`，或 stderr 命中 `command not found` / `: not found`）追加一行——已知名（`grep` / `rg` / `find` / `sed` / `awk` / `sqlite3`）给具体安装建议，未知名给通用措辞，两者都以 `；或由宿主提供该命令。` 收尾。而 4096 字符的头尾保留式截断现在也给出取回中段的写法：`（被省略的是中段，头尾已保留）；要看中段请重跑原命令并限行，例如末尾接 `| sed -n 'A,Bp'` 或 `| tail -n +N``。结果主体、退出码语义与引擎级的 `[中间省略…]` 标记逐字节不变。 | 什么都不用做。两条都只是「本来就失败 / 本来就触顶」的调用上追加的文本。 |

**迁移建议，逐条。**

- `searchText { pattern, mode, name_pattern }` → 一条 `exec` 命令：
  `mode: "regex"` → `grep -rnE '<pattern>' <path>` 或 `rg '<pattern>' <path>`；
  `mode: "literal"` → `grep -rnF …` 或 `rg --fixed-strings …`；
  `name_pattern`（只匹配文件名、从不跨 `/`）→ 改由命令自己的旗标承担，
  `grep --include='*.test.js'` / `rg -g '*.test.js'`。正则方言从此是命令自己的
  （`grep -E` 是 ERE，`rg` 内置另一套引擎），不再是 JavaScript 的。
 - 旧 `searchText` 的 `include_vendor` / `include_hidden` 两个布尔也一并没了——该工具默认跳过
   `node_modules` / `dist` / `build` / `target` / `vendor` 与点目录，而**工具侧不再有对应开关**。这层控制
   搬到命令自己的旗标上：`rg` 用 `--hidden` 把点文件纳回来、`--no-ignore` 停止按 `.gitignore` 跳过（都不传
   就维持跳过；要排除则加 `--glob '!vendor/'` / `--glob '!*/'`），`grep` 本来就会走 vendor 与隐藏文件，
   要排除用 `--exclude-dir=node_modules`（每个目录重复一次）。新的 `glob` 工具**没有**等价开关：它的内置
   排除表永远生效，用户 `exclude` 只能往后追加。
- `rg` / `grep` 别名（含 `is_regex=false` 逃生口、`glob`、`max_results` / `maxResults`）→ 同上两条
  命令。原先的结果上限改由 shell 承担：命中条数用 `| head -n N`，而**行不再被截**——真实命令
  把超长行整行输出。
- 原先靠 `metadata.searchNextOffset` 续读截断搜索的 → 在 `exec` 里重跑原命令并限行
  `| sed -n 'A,Bp'`（或 `| tail -n +N`）。如果被卡住的是 `exec` 自己的输出上限，它的新尾部提示
  点名的正是这组坐标。
- 按 `classifyFileToolResult().kind === "content-metadata"` 分支的代码仍能通过类型检查——那个
  kind 留在联合里——但已没有任何内置工具产出它：退役工具的 `{ content, metadata }` 结果形状与
  `metadataOf` 读取子都已消失。
- `GREP_MAX_RESULTS_HARD_CAP`（**200**）**保留导出**。三个搜索工具没了，但宿主自建 grep 类工具时
  仍可用这个常量当共享命中上限（ADR-023）。

## 4. `allowRead` / `allowWrite` 已删除（issue #1051）

文件工具的宿主注入边界谓词**已删除**。`createFileTools` 不再接受 `allowRead` /
`allowWrite`，传其中任何一个现在都抛 `TypeError`（fail-loud——静默忽略一个宿主
以为正在生效的安全谓词，比抛错更危险）。

**为什么留不下。** 它们装不出路径边界：

- **`exec` 绕过它们。** `exec` 住在 CLI 装配层（`bin/tools.js`）、在库外（ADR-005
  把会执行的工具挡在库外），所以模型能读写 `exec` 所及的一切，两个谓词都不被咨询。
- **symlink 也绕过它们。** 库用 `path.resolve(root, value)` 归一路径且**不** `realpath`，
  于是谓词收到的是 symlink 自身的路径、不是它的目标：cwd 里一个指向外部的 symlink
  仍能读出外部文件，哪怕谓词对这个链接本身返回 `true`。

库从来没有真正执行它所呈现的那个边界。按 ADR-009 牢笼归宿主，边界因此移到宿主的运行环境。

**宿主改怎么做。** 这是**两条各自独立的边界**，各有各的手段，彼此**不能**互相替代：

1. **路径边界**（原来 `allowRead` / `allowWrite` 想装的那个）：只能用**运行环境的文件系统视图**来约束——把进程跑在文件系统视图**就是**允许集的**容器**（或 chroot / 只读挂载 / 受限 cwd）里，或把文件访问走**你自己的文件服务**、由它做 containment 来替代直接文件工具。**仅仅不暴露 `exec` 或加 `exec` 策略，并不能限制文件工具读写的路径**——这些工具仍走 `path.resolve(root, value)`（绝对路径、`..`、symlink 全不受影响），所以路径边界**只能**靠上面的文件系统视图来兜。
2. **命令执行边界**：不暴露 `exec`、或把它挡在你自己的 exec 策略之后，关掉的是「模型能执行任意命令」这条绕过路径。它与路径边界是两件事：exec 策略管的是命令执行，管不到文件工具的路径逃逸，替代不了文件系统视图。

**迁移，逐条。**

- 从每一处 `createFileTools({ … })` 调用里删掉 `allowRead` / `allowWrite`——现在传它们会抛 `TypeError`。
- 原来靠谓词返回 `false` 挡住的某条路径，改用**运行环境的文件系统视图**去挡（容器挂载 / 只读挂载 / 受限 cwd / 你自己的文件服务）——**而不是**用 `exec` 策略：exec 策略管的是命令执行，对文件工具的路径一点作用都没有。工具不再对被挡的路径返回「越界 → 错误结果」——它们根本从不拒绝任何路径——遍历也不再打印「被宿主边界拒绝」的排除账行。

## 5. 不变的部分

- **选项——** 本版没有任何 `runToolLoop` 选项、它的键、类型或默认值变化；包入口导出清单只是少了上面那五个名字。
- **默认值——** 除**一处**外不变：`context.recallProtocol` 的缺省改为 `"subagent"`（见 §6）；
  `maxRounds`、`stallDetection`、`finalGuardTimeoutMs` 与 summarizer 那几个旋钮照旧。
- **观察者事件——** 没有事件被改名、删除或新增。
- **诊断字段——** 不变。
- **磁盘格式——** 不变；不新写任何东西，也不丢弃任何东西。
- **终局载荷——** 不变。
- **CLI——** 不受导出摘名的影响：`bin/config.js` 按模块路径直引 `../src/config/json-file.js`，不走包入口，
  所以它继续用 `createJsonFileModelConfigProvider`，与那些摘名无关。它的**工具清单**确实变了——见 §3。

## 6. 在你这边验证

- 在宿主里 grep 那五个被摘的名字；每一处命中要么改成 `loadModelSlot` / `createProviderForSlot` 调用，
  要么改成 §2.1–§2.4 那样的本地读取。
- 若你 import 包入口（`import { … } from "erix-agent"`），那五个名字现在在那里是 `undefined`——
  `typeof index.resolveApiKey === "function"` 这样的运行时探测，是看清还有没有调用点指望它们的最快办法。
- 在宿主里 grep 退役的工具名 `searchText` / `rg` / `grep`——提示词、工具白名单、副作用表，以及任何
  `READONLY_INTERCEPT_TOOLS` 的本地拷贝——每一处命中按 §3 迁移。

## 6. `recall_ask` 改为子代理并成为缺省（issue #261202）

`recall_ask`（从账本里读**已折叠**历史的工具）不再把请求的轮区间一次性塞进一个请求。它跑一个
**子代理**，带两个原生工具：`grep`（主路）与 `slice`（兜底）——子代理用 grep 检索归档正文，只读
命中部分，返回答案与 `evidenceRefs`；每条引证由引擎回账本重算 sha256 校验，归档正文**永不进主
上下文**。

**为什么必须改：** 旧的一次性路径把区间内全部轮塞进一个请求，归档一超过模型窗口就直接失败——
337k token 夹具上中继返回 `context_window_exceeded`，报 `at least 253953 input tokens`。那是**硬
失败**，不是慢路径。

**已经在调用 `recall_ask` 的宿主会看到的变化：**

| | 以前 | 现在 |
|---|---|---|
| 每次调用的 provider 请求数 | 1 | 最多 `maxToolCalls + 4`（缺省 `6 + 4`）|
| `recallTimeoutMs` 作用于 | 那一个请求 | **每次**请求，不是整次回忆 |
| 主上下文 token | 返回的答案 | 返回的答案（不变）|
| 归档大于窗口时 | `context_window_exceeded` | 能跑，受工具预算约束 |

预算旋钮（宿主侧，`config.folding.context`）：`recallSubagentMaxToolCalls`（缺省 `6`）、
`recallSubagentBudgetTokens`（缺省 `32000`，累计输入）、`recallSliceTokens`（缺省 `15000`/片）。`recallProtocol` 是**封闭枚举**——`"subagent"`（缺省）或 `"pointers"`；
其它值（包括已退役的 `"rolling"`）在装配期报错，**不再静默退回**。

**需要旧行为**就把 `config.folding.context.recallProtocol` 设成 `"pointers"`。它逐字节保留，但在
归档大于模型窗口时仍然会失败——新缺省存在的原因正是「旧那条是坏的那条」。

## 7. 统一工具 part 契约，装配收成一处（issue #1060）

每个工具工厂现在都返回**同一个** part 形状，而把若干 part 装配成可执行面这件事现在只发生在
**一处**。

统一后的 part 契约：

```ts
type ToolPart = {
  definitions: ToolSchema[];
  executeTool(name, input, context): Promise<unknown>;   // 位置参数
};
```

已经支持结构化调用（`runToolLoop` 的 `executeTool({ id, name, input, context, signal })`）的 part
可以继续两种都吃，但**位置形态必须能调**——那是装配器唯一使用的形态。

**破坏性的返回形状变化：**

| 工厂 | 变化前 | 变化后（0.35.0） |
|---|---|---|
| `buildSkillTools` | `{ tools, executeTool, errors }` | `{ definitions, executeTool, errors }`——`tools` 改名 `definitions`，不留 alias |
| `createDelegateTool` | `{ definition, execute }` | `{ definitions, executeTool }`——内部 `execute(input, context)` 保留；`executeTool(name, input, context)` 校验 name 后转发 |

`createBuiltinRecallTools` 与 `createRecallAskTool` 保留结构化入口**并**新增了位置入口，于是也成了合法
part。`createFileTools` 与 `createBuiltinNotesTools` 未改（本来就两种形态都吃）。`createCliTools` 额外
多了一个 `definitions` 字段（与现有 `tools` 同形），于是整张 CLI 面本身就是一个 part。

**新增，且是唯一的装配点：**`assembleToolSurface({ parts })`（从 `erix-agent/tools` 导出、`bin/tools.js`
再导出一份）。它逐 part 收 `definitions`，重名**先到者赢**（往 `errors` 记一条 `{ name, error }`，不静默
覆盖），按名建 `executors` 去调 `part.executeTool(name, input, context)`，返回
`{ definitions, executeTool, executors, errors }`，其中 `executeTool` 由 `createToolRegistry` 生成——于是输入
校验与 `Unknown tool: <name>` 文案与库此前完全一致。空 `parts` 返回空面（不抛）。`executeTool` 缺失或
不是函数的 part **不贡献任何定义**（整份往 `errors` 记一条），`name` 不是非空字符串的定义单独跳过并
各记一条——面上不会出现「模型看得见却跑不了」的工具。保留了「未注册名字**抛** `未知工具：${name}`」
旧口径的宿主（CLI 与 REPL），用 `bin/tools.js` 导出的 `createCliExecuteTool(surface)` 复用那一份实现；
库面自己仍是返回 `Unknown tool:` 文案。

如果你以前手拼工具面（CLI 的 `combineTools`、repl 的 `buildExecuteTool`、或
`examples/pi-extension` 的 `createInnerTools`），把那一段手拼换成一次 `assembleToolSurface({ parts: [...] })`。
**工厂仍然是多个**——因为构造参数不同——被收成一个的只有**装配**。
