# 测试 — erix-agent

> English version: [testing.md](testing.md)

测试套件零依赖：使用 `node:test` 和 `node:assert/strict`，在协议边界 mock `fetch`，并使用 fake provider 测试循环编排。真实 LLM 调用仅限于可选的示例 E2E 测试。本项目没有浏览器 UI，因此不需要 Playwright 或 vision 工具。

## 0. 测试分层与基础设施

### 分层

| 层 | 命令 | 范围 | 运行时机 |
|---|---|---|---|
| 单元测试与本地集成测试 | `npm test`（`node --test --test-reporter=tap`——issue #774 把 reporter 钉在 argv 里，汇总形状不再取决于跑它的是哪个 runner 版本） | 仓库的 test tree；无需外部 LLM 或网络服务 | 每次提交前；套件必须全绿 |
| 语法检查 | `npm run check`（`node --check src/index.js`） | 当前由 `check` script 配置的命令 | 作为工程 sanity check |
| 单个测试文件 | `node --test test/loop.test.js` | 聚焦某一区域时，将路径替换为任意单个测试文件 | 聚焦开发期间 |
| 可选的真实 relay E2E | `LLM_KIT_E2E=1 node --test examples/*.test.mjs` | `examples/exec-demo.test.mjs`、`examples/memory-benchmark.test.mjs` 和 `examples/provenance-repro.test.mjs`；只有设置 `LLM_KIT_E2E=1` 才会运行，否则跳过。provider 槽位与模型 id 按 `LLM_KIT_RELAY_PROVIDER`、`LLM_KIT_RELAY_URL` 或 `LLM_KIT_MODEL` 解析（或 `~/.pi/agent/models.json` 只有一个槽位时直接用它），两者都不写死 | 手动里程碑或发布验收 |

package 将 `./contract-tests` 导出定义为 `./test/contract/index.js`。契约测试是供消费者提供的适配器注册的可复用 `node:test`，不是 `package.json` 中的独立命令。消费者适配器测试导入公共入口并调用相应契约：

```js
import { transcriptStoreContract, modelConfigProviderContract } from "erix-agent/contract-tests";
transcriptStoreContract("mariadb", () => createMariaTranscriptStore(...));
modelConfigProviderContract("mariadb", async () => ({ provider, slot, expect }), {
  mode: "throws", name: "no-such-slot", available: ["default", "audit"],
});
```

### 测试基础设施

1. **Mock fetch**（`test/helpers/mock-fetch.js`）提供可编程的 `fetchImpl`。它记录请求 URL、方法、请求头和解析后的请求体，然后返回脚本化的 JSON、文本、字节或流式响应，也可以抛出脚本化错误。协议适配器测试使用它而不是网络。
2. **Fake provider**（`test/helpers/fake-provider.js`）是内存中的、符合 `LlmProvider` 形状的 provider。它记录请求，返回脚本化文本和 `tool_use` 内容，支持重复的脚本步骤，也可以抛出脚本化错误。循环测试直接使用它，因为测试对象是编排而不是 HTTP。
3. **Canonical round fixtures**（`test/fixtures/rounds-fixtures.mjs`）提供具有代表性的纯文本、单工具、多工具和混合多轮对话，供消息转换和压缩测试使用。
4. **本地 MCP fixtures** 位于仓库根目录的 `fixtures/` 目录：`fixtures/mock-mcp-server.mjs` 和 `fixtures/mock-mcp-http-server.mjs`。它们是供 `test/mcp.test.js` 使用的可执行 stdio 和 HTTP server。请将这些 server 保持在 `test/` 之外：`node --test` 会发现 test tree 下的文件，将长驻 fixture server 当作测试文件执行可能导致测试运行挂起。`test/fixtures/` 下的数据 fixture 由测试导入，并不是 server 入口。
5. **契约 helpers**（`test/contract/index.js`、`test/contract/transcript-store.js`、`test/contract/model-config-provider.js`、`test/contract/assembly-port.js`、`test/contract/execute-tool.js` 和 `test/contract/notes-store.js`）定义宿主端口的共享断言。内置的 memory/file store 和 config provider 会在各自测试中注册这些契约。

   **豁免必须显式且逐行。** 确实不能走 `makeTmp` 的调用点（例如目录必须在文件级 `after()` 里删——`makeTmp` 的钩子作用域是注册它的那个上下文；或必须留在工作目录下），在调用所在行或紧邻的上一行写：

   ```js
   // test-hygiene-exempt: 这个目录必须在文件级 after() 里删，makeTmp 的钩子作用域是 before()
   const dir = await mkdtemp(join(tmpdir(), "erix-something-"));
   ```

   只写标记不写理由**本身即违规**，豁免不会退化成静音开关；守卫会把每一条生效的豁免连同理由打印出来。

7. **套件汇总数字不再对账**（真判据是 `npm test` 的退出码，issue #905）—— `node --test` 每一次 reporter 是 TAP 的运行都会打一段汇总（`# tests` / `# pass` / `# fail` / `# skip`），reporter 是在 argv 里点名的（`npm test`，issue #774），不是继承来的，因为 node 24 把默认换成了 spec。issue #905 删掉了那一步把打印出的总数与一张手工维护的登记表对账的 CI 步骤：把一个登记值维持同步原来是记账税、不是判定（并行的另一笔 commit 整笔内容就是「套件改后把数字重登一次」）。留下来的判据是全量套件本身——**`npm test` 是本仓唯一的自动判据（CI 工作流已随其余门禁删除），非 0 退出就是红；过了就是过了。** 不要为了对上一个数字去加 `skip`、删用例、把断言弱化成恒真——那是拿覆盖面换绿灯。

完整的、已跟踪的 `test/` tree 如下：

```text
test/
├── app-container-p0.test.js
├── capture-honesty.test.js
├── cli.test.js
├── codewrite.test.js
├── config.test.js
├── error-ledger.test.js
├── governor.test.js
├── judge.test.js
├── loop-callback-this.test.js
├── loop-final-guard.test.js
├── loop-fr2.test.js
├── loop-resume.test.js
├── loop-stream.test.js
├── loop-termination.test.js
├── loop-v020-beta.test.js
├── loop-v020-rc.test.js
├── loop-v020.test.js
├── loop.test.js
├── mcp.test.js
├── notes-candidates-and-scopes.test.js
├── notes-directory.test.js
├── notes-experiment-script.test.js
├── notes-final-guard.test.js
├── notes.test.js
├── output-aggregate-budget.test.js
├── output-hygiene.test.js
├── persistence-diagnostics.test.js
├── tool-result-ttl.test.js
├── reflection.test.js
├── repl.test.js
├── run-state.test.js
├── skills.test.js
├── tokens.test.js
├── tools.test.js
├── wrapup.test.js
├── compact/
│   ├── anchors.test.js
│   ├── budget.test.js
│   ├── enforce-size.test.js
│   ├── fold-fidelity.test.js
│   ├── fold-llm.test.js
│   ├── fold-statistical.test.js
│   ├── sliding-window.test.js
│   └── v020-rc.test.js
├── config/
│   ├── api-key.test.js
│   ├── env.test.js
│   ├── json-file.test.js
│   └── static.test.js
├── contract/
│   ├── assembly-port.js / assembly-port.test.js
│   ├── execute-tool.js / execute-tool.test.js
│   ├── index.js
│   ├── model-config-provider.js
│   ├── notes-store.js
│   └── transcript-store.js
├── fixtures/
│   ├── notes/
│   └── rounds-fixtures.mjs
├── helpers/
│   ├── fake-provider.js
│   └── mock-fetch.js
├── integration/
│   └── memento-scenario.test.js
├── messages/
│   ├── canonical.test.js
│   ├── openai-normalization.test.js
│   ├── rounds.test.js
│   └── v020-alpha.test.js
├── providers/
│   ├── openai-stream.test.js
│   ├── openai.test.js
│   ├── v020-alpha.test.js
│   ├── v020-beta.test.js
│   └── v020-rc.test.js
├── store/
│   ├── file.test.js
│   ├── memory.test.js
│   └── v020-rc.test.js
└── tools/
    ├── providers.test.js
    └── registry.test.js
```

（上图是地图，不是清单；权威目录以 `find test -name "*.js" | sort` 为准。）

## 1. v0.0（MVP）——基础路径可用

原始 MVP 覆盖仍由以下测试表示：

| 区域 | 文件 | 覆盖内容 |
|---|---|---|
| Provider 与错误 | `test/providers/openai.test.js`、`test/app-container-p0.test.js` | OpenAI 请求/响应映射、工具调用、endpoint 规范化、配置校验、错误分类、abort 行为，以及基础 provider/loop 路径 |
| Canonical 消息 | `test/messages/canonical.test.js` | Canonical 转换、tool-result 顺序、工具 schema、旧版 function calls、无效响应诊断和原始协议字段 |
| Token 估算 | `test/tokens.test.js` | CJK 与非 CJK 估算、安全余量、可配置系数、消息/块成本和工具标识符 |
| 工具循环 | `test/loop.test.js` | 文本完成、工具结果反馈、`config.run.maxRounds`、stall 提示与终止、工具错误、`onToolResult`、轮次快照和 usage 累计 |
| Memory transcript store | `test/store/memory.test.js` | Memory-store 行为以及可复用的 transcript-store 契约 |

示例 E2E 覆盖已不再是单独执行 `node examples/exec-demo.test.mjs`。当前的可选集合是上方分层表中的 `examples/*.test.mjs` 命令。`examples/exec-demo.test.mjs` 仍会检查真实的多轮工具任务和压缩行为；另外两个示例文件覆盖 memory benchmark 和 provenance reproducibility。demo 的 `exec` 工具仍采用 allowlist 并受时间限制，用于示范调用方的安全责任。

## 2. v0.1（完整 FR-1/FR-2 与首批压缩策略）——行为正确

| 区域 | 文件 | 覆盖内容 |
|---|---|---|
| OpenAI 协议路径 | `test/providers/openai-stream.test.js`、`test/messages/rounds.test.js` | 非流式和 SSE 转换、流式文本与工具调用组装、usage、畸形流式输入、错误分类、工具配对和校验错误。（Anthropic 那几格随适配器一并删除，issue #926。） |
| Loop 重试与完成 | `test/loop-fr2.test.js`、`test/loop-stream.test.js`、`test/loop-termination.test.js` | 可重试与不可重试错误、原始消息重试、退避上限、完成信号、无工具完成、`max_tokens` continuation、相邻 assistant 合并、流式 observer、流式重试、回退到 `chat` 和终止原因 |
| 预算与压缩 | `test/compact/budget.test.js`、`test/compact/sliding-window.test.js`、`test/compact/fold-statistical.test.js`、`test/compact/enforce-size.test.js` | 预算计算、完整轮次滑动窗口、确定性的统计折叠、有界导航与恢复 stub、受保护的头部，以及确定性的字段优先级尺寸执法 |
| Model 配置 | `test/config/static.test.js`、`test/config/env.test.js`、`test/config/api-key.test.js` | 静态和基于环境的 provider、数字和布尔解析、无效配置错误，以及直接/environment/file API-key 优先级 |

迁移验收标准仍在仓库之外：`app_container` 完成 `runToolLoop` 迁移后，其自身的 `npm test` 必须全绿。仓库测试覆盖库的行为；它们不声称度量独立的 24 轮应用对比。

## 3. v0.2（持久化、恢复、LLM 折叠、工具和 CLI 表面）——可承受中断并保持可恢复

| 区域 | 文件 | 覆盖内容 |
|---|---|---|
| Provider/message 版本回归 | `test/providers/v020-alpha.test.js`、`test/providers/v020-beta.test.js`、`test/providers/v020-rc.test.js`、`test/messages/v020-alpha.test.js` | 可选 provider payload、reasoning 和 image block、provider options、流式 reasoning/tool 事件、timeout 阶段、重试分类、transport 转发|
| Loop 版本回归 | `test/loop-v020.test.js`、`test/loop-v020-beta.test.js`、`test/loop-v020-rc.test.js` | 消息重新校验、continuation 压缩、snapshot 重试、结构化和位置式工具执行、完成默认值、压缩预算、checkpoint 行为和持久化失败处理 |
| Resume 与 run state | `test/loop-resume.test.js`、`test/run-state.test.js` | 恢复时不重放付费 provider 调用或已执行工具、部分工具结果、折叠 checkpoint、有界 run state（agent 层凭据脱敏已退役，#55）、schema 可用性、幂等替换和持久化的工具事实 |
| Store 与压缩 | `test/store/file.test.js`、`test/store/v020-rc.test.js`、`test/compact/fold-llm.test.js`、`test/compact/v020-rc.test.js`、`test/tool-result-ttl.test.js` | JSONL append/load、畸形尾部和崩溃安全处理、原子 state 写入、去重、注入的 LLM summarizer、尺寸执法、受保护轮次、全局轮次偏移、image 清理、request-view TTL 折叠、warning round、navigation digest 和 JSON skeleton |
| 配置 | `test/config/json-file.test.js`、`test/config.test.js` | JSON-file slot、API-key materialization、default-slot 回退、CLI 配置路径、环境覆盖、context-window 解析和压缩上下文构建 |
| 工具 | `test/tools/providers.test.js`、`test/tools/registry.test.js`、`test/tools.test.js` | tool-provider 组合、note 工具与折叠 payload、schema 交集和输入校验、CLI 工具执行、`grep`、归档和输出限制 |
| CLI、REPL、MCP 与 skills | `test/cli.test.js`、`test/repl.test.js`、`test/mcp.test.js`、`test/skills.test.js`、`test/codewrite.test.js` | CLI/repl 参数和 session 处理、MCP stdio 与 HTTP fixtures、工具发现/调用/错误、skill 发现/加载/冲突，以及 CLI 写代码工具 |

仓库还有一个场景级测试 `test/integration/memento-scenario.test.js`。它跨 loop、tools、compaction 和 memory store，测试折叠、折叠 stub 原样保留（agent 层凭据过滤已退役，#55）、归档指针、重复折叠以及 note-first 恢复。

## 4. v0.3 及当前行为——判定、反思、笔记和恢复无回归

后续/当前套件由以下测试表示：

| 区域 | 文件 | 覆盖内容 |
|---|---|---|
| Judge 与 governor | `test/judge.test.js`、`test/governor.test.js` | 轮次和工具使用判定、透明拦截、方向提示、降级 judge 行为、进度/错误治理、反思请求、收尾提示和可观测的 judge 决策 |
| Reflection 与最终校验 | `test/reflection.test.js`、`test/wrapup.test.js`、`test/loop-final-guard.test.js` | 反思决策、收尾解析与循环行为、final-guard 验收/修订、provenance、重试上限、超时/错误报告和 fail-closed 校验 |
| Notes 与 capture | `test/notes.test.js`、`test/notes-candidates-and-scopes.test.js`、`test/notes-final-guard.test.js`、`test/notes-experiment-script.test.js` | 笔记生命周期和作用域、provenance、自动捕获和归档（凭据过滤已退役，#136/#55）、final-guard 集成、实验规划/成本门槛、usage 摘要和可复现性报告 |
| 输出卫生与折叠 | `test/output-hygiene.test.js`、`test/output-aggregate-budget.test.js`、`test/persistence-diagnostics.test.js`、`test/error-ledger.test.js`、`test/capture-honesty.test.js`、`test/compact/anchors.test.js`、`test/compact/fold-fidelity.test.js`、`test/tool-result-ttl.test.js` | checkpoint 保留完整输出、request-view TTL 占位符、warning round 的 note 提取、单轮聚合闸门、持久化诊断、重复错误记账、机械锚点、用户输入逐字保真和 capture 诚实性 |

这些是当前产品表面的测试，不是对上面按版本标记的回归文件的新替代；`npm test` 会将它们一起运行。

## 5. v1.0（消费者迁移与兼容性）

纯函数和应用行为的消费者侧迁移仍是外部验收活动。`app_container` 和 `touwaka` 应运行各自迁移后的测试，并针对共享对话 fixtures 比较压缩边界和摘要输出；这些消费者项目测试不属于本仓库的 `test/` tree。

仓库侧可复用的兼容层是 `test/contract/` 中的契约套件。它通过 `./contract-tests` 导出为 `./test/contract/index.js`，因此 MariaDB、PostgreSQL 或其他适配器都可以注册同一组 transcript-store 和 model-config-provider 断言。内置的 memory/file store 和 config provider 在测试中使用同一批 helpers。适配器特有的连接管理、清理和崩溃恢复仍属于适配器测试，而不是契约断言。导入和注册示例见 §0。

## 6. 跨领域约定

- **单元测试不调用外部服务。** 协议测试使用 `test/helpers/mock-fetch.js`；循环测试使用 `test/helpers/fake-provider.js`。MCP 覆盖使用仓库根目录 `fixtures/` 中的本地 server。
- **测试不得依赖调用者的特权级别。** 用 `chmod 0o000`/`0o500` 造的「扫不到 / 删不掉」目录，对持有 `DAC_OVERRIDE` 的 uid（容器里的 root）不报错，于是被测的「吞掉错误」分支根本没被执行到，红出来的断言只是症状。改用与 uid 无关的失败源制造失败——把路径分量中本应是目录的那一段换成普通文件（`ENOTDIR`）、指向不存在目标的 symlink（`ENOENT`）、或成环的 symlink（`ELOOP`）——让特权与非特权跑同一条路径。`t.skip()` 是兜底而非首选，且必须写明原因。
- **测试不得依赖外部二进制。** 不是声明依赖的二进制（例如 `git`）在 slim 镜像与多数 CI 镜像里都不存在；缺失就探测出来并带原因 skip，同时用测试自己写出的夹具把契约本身常驻跑住（见 `test/codewrite.test.js` 的 exec 夹具用例）。「装个二进制就好」不算修法。
- **对确定性行为使用确定性断言。** 预算计算、统计折叠、`enforce-size`、run-state 渲染、TTL 折叠、note 行为以及 provenance 行为都必须精确断言。不要为本质上可变的 LLM 输出做 snapshot。
- **主动覆盖失败路径。** 错误分类、可重试性、abort、畸形数据、持久化失败、过期或被篡改的 cursor、无效工具输入以及 fail-closed 行为，都是套件的一部分，而不是事后补充。
- **保持测试状态隔离。** 触及 `~/.erix`、`~/.pi`、环境变量、sessions 或 MCP 配置的测试必须注入 `home`、`cwd`、临时目录，或恢复环境，避免使用真实用户的配置。
- **示例是集成文档。** `examples/` 程序展示调用方集成和可选的真实 relay 行为；保持可读，并使用 `LLM_KIT_E2E=1` 显式运行。
- **Node 版本范围。** `package.json` 声明 Node `>=22`。仓库 README 另行说明 `app_container` 消费者侧需要 Node 24 才能使用 `await using`；库自身的测试目标仍为 Node 22+。
- **库不提供浏览器测试层。** 终端 REPL 在 `test/repl.test.js` 中有直接覆盖，但浏览器自动化和 vision 测试不在本项目范围内。

## 7. pi 扩展自己的测试（`examples/pi-extension/`）

```bash
node --test test/examples/*.test.js                                   # 离线：core 单测 + 异步面 + details 形状 + pi 装载自证
ERIX_PI_SMOKE=1 node --test test/examples/erix-run-core.smoke.test.js   # 真机冒烟（一次真调用）
```

- **异步 steer 的投/拒/账（issue #753 C2）**：`test/examples/erix-run-steer.test.js` 钉住上节「行为」与
  「拒绝面」两张表的每一格：真 `runToolLoop` 下轮边界真的被问、队首那条真的进内层 run 的 `messages`、
  多条按 FIFO 每轮一条、队列空后回 `null`；**没 steer ⇒ 不装钩子**（`options.capabilities.hooks` 里连那个键
  都没有，且「装了但始终回 `null`」与「从不装」两个 run 的账本行与事件序列逐字全等）；`disk-only` 与
  `settled` 两面被拒且 `steerPending` 不变；`steerPending` 与 `diagnostics.steer` 在 `status`/`result`/
  `status.json`/同步载荷四面同形；`bad_params`（缺 `runId` / 缺 `message` / 空串 / 只含空白 / 非字符串）。
- 冒烟默认跳过（`npm test` 必须离线可重复）；`ERIX_PI_SMOKE=1` 才打真 relay，用 `~/.erix/config.json`
  真配置、在 `mkdtemp` 的临时目录里修一个注入的小 bug，断言「`node check.js` 打印 OK + 载荷形状正确 +
  `model_metadata_missing` 不出现」；它同时跑一次 `sessionDir` 落盘，断言 `artifacts` 里的路径真在盘上。
- `erix-run-pi-load.test.js` 在找不到已安装的 `@earendil-works/pi-coding-agent` 时整条跳过；
  指路变量：`PI_CODING_AGENT_ROOT=<pi-coding-agent 安装目录>`。
- `erix-run-async.test.js`（#234）全离线：内层 run 走注入的 `runJob`（或假 lib + 假 provider 的真
  `runToolLoop`），`cwd` / `home` / `sessionDir` 一律临时目录 —— 不碰真实 `~/.erix`（跑完
  `find ~/.erix -newermt '-25 minutes'` 应为空）。看门狗那两条用 `timeoutMs = MIN_TIMEOUT_MS`（1s），
  所是整个文件比纯静态用例多花约 2s。
- `erix-run-readchain.test.js`（**issue 261013**）也全离线（真 `src/index.js` + 真 `bin/tools.js` + 临时 cwd）：
  钉住「宿主层不截工具结果」（>4,096 字符的 `readFile`/`exec` 结果逐字等于工具原样输出、中段哨兵在场）、
  「`note_*` 四件在内层工具面里且真可执行」、以及「**不传 `sessionDir` 时真实 `~/.erix` 不得多出文件**」
  （只**读** home 做前后对比）与「`readFile` 的续读 marker 带 `formatSize` 形态的文件大小」。
  反向证入口：把截断加回 `executeTool` → 前两条当场红；把 `createInnerNotesTools` 的注册拆掉 → notes 那三条红。
- `erix-run-details.test.js`（**#237 R2**）也全离线：把形状层（`erix-run-format.js`）的**每一条返回路径**
  跑一遍——`JSON.stringify(details)` 不抛、`content[0].text` 非空、`details` 只含 plain 数据（拿
  `test/examples/plain-data.js` 里**独立实现**的扫描器判，不回读生产码的守卫）、每个 `kind` 的键集合钉死。
  它能杀什么：把活对象 `job` 塞回返回值（即 #237 的原始缺陷形式）它就红。
  **#276 另补 2 条**：终局视图加了嵌套的 `diagnostics` / `verification` 之后 `status`/`result` 两条路径仍须
  机读（不触发 `detailsDropped` 退化），且失败终局的 `details` 与**文本面**都点名 `termination.errorCode`
  （工具描述让模型「先读 `termination.errorCode` / `diagnostics`」，而模型读的是文本）。
- `erix-run-async.test.js` 里的 **#237 R4** 四条钉 `status.json` 的 tmp + rename 原子写（顺序、
  旧内容不被破坏、不留 `.tmp-` 残留、错误进 `statusWriteError` 而不抛）；注入缝是
  `writeStatusFile(input, deps)` 与 `createAsyncRuntime({deps})`。
- `erix-run-resume.test.js`（**#207 R2**）全离线：真 `runToolLoop` + 假 provider + 临时目录（`makeTmp`），
  不触网、不碰 `~/.erix`。它能杀什么：把 `config.run.resume` 从装配里摘掉 ⇒ 第二次 run 变成整单重跑
  （上下文里就没有第一次的 task / 工具结果，`rounds` 也从 1 重数）当场红；把坐标不成立的分支改成
  「静默起新 run」⇒ `provider.requests.length === 0` 那条断言红。
- `erix-run-pi-load.test.js` 除了装载自证，#237 之后还拿**真 `execute()`** 把 `started` / `status` /
  `cancel` / `result` / `list` / `unknown-run` / `error` / 同步失败八条路径的 `details` 各序列化一次
  （内层库指到不存在的路径 → 后台 run 秒回 `lib_missing`，不触网、不花模型钱）。
