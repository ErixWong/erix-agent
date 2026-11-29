#!/usr/bin/env node
// scripts/recall-eval.mjs — issue #896 §5：recall 真机评测（折叠后模型靠 recall_ask/recall_read 找事实）。
// 定位：**测量脚本**（不入 test/，要联网）。除本文件外不改 src/。
//
// ⚠ 没有 `--fake` 模式（261128 删）：它自称「管线冒烟」，实测却**跳过要冒烟的那条路**——假上游
// 发出 `recall_ask` 的 tool_use，引擎却没调 `executeTool`（`toolCalls` 恒空、召回 0 次），
// 而它的产出本来就不算数据（报告里标 fake）。一条会静默跳过被测路径的冒烟，比没有更糟。
// 用法：
//   node scripts/recall-eval.mjs [--scenarios 1,2,...] [--groups A,B] [--slot default]
//        [--out /tmp/recall-eval-results.json] [--max-rounds 12]
//        [--reps N] [--rounds N]
//   `--reps N`：每个 (场景, 组) 重复 N 跑，汇总里打**逐场景可测率**（取消资格不是场景属性，
//     是那一跑自己的事 ⇒ 单跑比的是两个不同的分母）。
//   `--rounds N`：补到多少轮（默认 20，**最小 8**，小于 8 直接报错）。场景自带的 8 条种子轮
//     **总是**先写入、不会被截掉 ⇒ `< 8` 只会让「补例行轮」这一段落空、体量与预期不符，所以挡在入口。
//     ⚠ 它不是「A 组不折叠的体量旋钮」——超窗后引擎自己会折
//     （`orchestrator.js:4645-4669` 的不变量），见该参数处的注释。
// 场景 = 预写 20 轮账本（事实**埋在第 2 轮那份模块清单的某一条注释里**）→ 最终轮问一个只有该事实能答
// 的问题。体量（261128 修）：每轮 ~1.9k token 的可判读清单，20 轮 ≈ 38k —— 超过 B 组 16k 预算，
// 折叠由**内容量**自然触发，不再靠把预算压到 2.5k（2.5k 放不下任何真实工作）。
//
// 题目必须**点名第 2 轮**（261128 修）：不点名时 A 组要在 20 轮 × 40 行 ≈ 800 行里找一根针，
// 它答错是「找不到」而不是「记不住」，于是 B 组答错时无法归因。点名之后 A 只要看第 2 轮
// （必答对），B 的第 2 轮被折掉了（必须回账本捞）—— 变量被隔离出来。
//
// 两组基线（261129 重新定义）：A = **不折叠**（provider 不带窗口元数据 ⇒ 引擎认为没有预算 ⇒
// 压缩整条路径不跑，见 `makeMeteredProvider` 的注释），262144），不再写
// 8_000_000（没有任何模型能吃 8M，那是不存在的基线）；B = 16k（窗口的 1/16）+ keepRounds 6（引擎默认）。
//   A 组：不折叠（预算巨大），无 recall 工具 ⇒ 基线。
//   B 组：折叠（小预算 + fold-llm）+ recall_read/recall_ask + capabilities.ports.recallProvider。
// 模型/端点/密钥一律读 config 槽位（源码零模型名）；读不到就失败。
// token 口径：主循环/折叠摘要/回忆三类 provider 调用在**包装层**逐发计量（↑/↓/耗时/事实是否仍在请求里）。

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import {
  createOpenAIProvider,
  createMemoryTranscriptStore,
  createBuiltinRecallTools,
  createRecallAskTool,
  runToolLoop,
} from "../src/index.js";

// ───────────────────────────────────────────────────────────────── config

function readSlot(slotName) {
  const home = os.homedir();
  const xdg = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  const candidates = [
    process.env.ERIX_CONFIG,
    path.join(xdg, "erix", "config.json"),
    path.join(home, ".erix", "config.json"),
  ].filter(Boolean);
  const configPath = candidates.find((p) => existsSync(p));
  if (configPath === undefined) {
    throw new Error(`未找到模型配置文件（候选：${candidates.join(", ")}）`);
  }
  const slot = JSON.parse(readFileSync(configPath, "utf8"))?.slots?.[slotName];
  if (!slot || !slot.endpoint || !slot.model || !slot.apiKey) {
    throw new Error(`配置 ${configPath} 里 slots.${slotName} 缺 endpoint/model/apiKey`);
  }
  return { configPath, slot };
}

// ───────────────────────────────────────────────────────────────── provider（带计量）

// 三类调用的识别（字符串出处）：
//   recall ⇒ recall-runner 的 system（"你是回忆检索器…"）
//   fold   ⇒ provider-summarizer 的 DEFAULT_SUMMARY_SYSTEM（"你是对话历史压缩器…"）
//   main   ⇒ 其余（主循环轮）
/**
 * 把**召回工具**的结果正文从请求里剔掉（其余原样保留）。
 *
 * 为什么需要它（261128）：「折叠后事实还在吗」这一格旧口径看整份请求，而 `recall_read` / `recall_ask`
 * 的返回值里就带着那段原文——召回成功反而被判成「泄漏」。剔掉它们，「事实是否还需要召回才能看见」
 * 才是可测的。
 *
 * 识别方式（261128 第二版）：按 `tool_use` 的 **id → 工具名** 认。第一版按结果正文的形态猜
 * （找 `"status"` / `"answer"` / `"text"`），而 `recall_read` 的 pattern 模式返回
 * `{status, pattern, matches[]}`、round 模式返回 `{status, text}` —— 形状各异，按正文猜必漏判
 * （实测两条召回结果只剔掉一条，事实仍可见 ⇒ 这一格假红）。
 * 为什么按 id 可靠：请求视图校验要求每个 `tool_result` 与相邻的 `tool_use` 配对，TTL 折叠保留配对
 * ⇒「结果还在、调用块已被折掉」不可达（copilot 复审确认）。
 */
function withoutRecallToolResults(request) {
  const messages = request?.messages;
  if (!Array.isArray(messages)) return request;
  // 按 **tool_use 的 id → 工具名** 认，不按结果正文的形态认。
  // 上一版按正文找 `"status"`/`"answer"`/`"text"`：`recall_read` 的 pattern 模式返回
  // `{status, pattern, matches:[{round,text}]}`、`round` 模式返回 `{status, text}`——形态各异，
  // 按正文猜必然漏判（实测两条召回结果只剔掉一条，事实仍可见 ⇒ 这一格假红）。
  const recallIds = new Set();
  for (const message of messages) {
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (block?.type !== "tool_use") continue;
      if (block.name === "recall_read" || block.name === "recall_ask") recallIds.add(block.id);
    }
  }
  if (recallIds.size === 0) return request;
  const strip = (content) => (Array.isArray(content)
    ? content.filter((b) => !(b?.type === "tool_result" && recallIds.has(b.tool_use_id)))
    : content);
  return { ...request, messages: messages.map((m) => ({ ...m, content: strip(m.content) })) };
}

/**
 * 只保留**不是模型自己写的**内容：把 `assistant` 消息整条剔掉（连同它的 `tool_use` 块）。
 *
 * 为什么需要（261128-17 实测）：泄漏判据原来扫整份请求，于是**模型自己在前面的轮次里算出来、
 * 写进 reasoning/正文**的那个值，会在最后一问的请求里被当成「事实可见」⇒ 这一格被取消资格。
 * 现场：场景 7 的 `412ms` 出现在模型上一轮的 `reasoning` 里（它自己把 380+32 算出来的），
 * 摘要器根本没写它。那不是「折叠泄漏」，是「它自己已经算过了」。
 *
 * 判据要问的是「**折叠有没有把它留下来**」，所以只看 user / tool_result / 折叠摘要这些
 * 非模型产出的内容。模型自己的输出另记一格（`factInOwnOutput`），不参与取消资格。
 *
 * @param {object} request
 * @returns {object}
 */
function withoutAssistantMessages(request) {
  const messages = request?.messages;
  if (!Array.isArray(messages)) return request;
  return { ...request, messages: messages.filter((m) => m?.role !== "assistant") };
}

function classifyRequest(request) {
  const sys = typeof request?.system === "string" ? request.system : "";
  if (sys.includes("回忆检索器")) return "recall";
  if (sys.includes("对话历史压缩器")) return "fold";
  return "main";
}

// 「非 ttl 的压缩层动过手」——`enforceSize` 是安全层（`safeTruncateMessages` 直接删历史），
// 它**不**加 `foldedRounds`，只看轮数会漏掉它。
const NON_TTL_COMPACTION_LAYERS = ["slidingWindow", "foldStatistical", "foldLlm", "enforceSize"];
function foldedByStats(stats) {
  return (stats ?? []).some((st) => NON_TTL_COMPACTION_LAYERS
    .some((id) => (st?.layers?.[id]?.triggered ?? 0) > 0));
}

// `exposeWindowMetadata: false` ⇒ **不告诉引擎窗口**（A 组用）。
//
// 这是「不折叠」唯一**合法**的构造方式：`modelMetadataFor`（`src/loop/budget.js`）会从 provider
// 上取 `contextWindowTokens` / `maxOutputTokens`，两项齐 ⇒ `resolveBudgetTokens` 自己派生预算
// ⇒ 压缩总开关打开（#182）。所以「不传 `context.budgetTokens`」**不等于**没有预算——provider
// 带着窗口元数据时引擎照样会折（copilot 复审 #1003 第一版就是栽在这里）。
function makeMeteredProvider(slot, { exposeWindowMetadata = true } = {}) {
  const log = [];
  let factForLeakCheck = null; // 每次 run 前设置；用于「请求里是否还看得到事实」
  const record = (entry) => { log.push(entry); };
  const probe = (request) => JSON.stringify(request ?? null);
  const base = createOpenAIProvider({
    endpoint: slot.endpoint,
    apiKey: slot.apiKey,
    model: slot.model,
    ...(exposeWindowMetadata && slot.maxOutputTokens !== undefined
      ? { maxOutputTokens: slot.maxOutputTokens } : {}),
    ...(exposeWindowMetadata && slot.contextWindowTokens !== undefined
      ? { contextWindowTokens: slot.contextWindowTokens } : {}),
    ...(slot.reasoning_effort === undefined ? {} : { reasoning_effort: slot.reasoning_effort }),
    requestTimeoutMs: 120_000,
  });
  return {
    log,
    setFact: (f) => { factForLeakCheck = f; },
    provider: {
      ...base,
      async chat(request) {
        const kind = classifyRequest(request);
        const t0 = Date.now();
        const factInRequest = factForLeakCheck === null ? null : probe(request).includes(factForLeakCheck);
        // 「不需要召回就看得见」：把 recall 工具结果的正文剔掉再找（recall 把事实捞回来是它该做的事，
        // 记成泄漏会让 B 组这一格永远红）。只剔 `tool_result` 块里属于 recall 工具的那部分。
        const factVisibleWithoutRecall = factForLeakCheck === null
          ? null
          : probe(withoutRecallToolResults(request)).includes(factForLeakCheck);
        // 「折叠有没有留下它」的**干净**判据：再去掉模型自己写的（见 `withoutAssistantMessages`）。
        const factInFoldOrInput = factForLeakCheck === null
          ? null
          : probe(withoutAssistantMessages(withoutRecallToolResults(request))).includes(factForLeakCheck);
        const response = await base.chat(request);
        record({
          kind,
          ms: Date.now() - t0,
          input: response?.usage?.input_tokens ?? null,
          output: response?.usage?.output_tokens ?? null,
          factInRequest,
          factVisibleWithoutRecall,
          factInFoldOrInput,
          // 只在排障时留请求体（默认不留：一轮 37k token 的请求留在内存里没必要）
          ...(process.env.ERIX_EVAL_DEBUG_LEAK === "1" ? { request } : {}),
          stop: response?.stop_reason ?? null,
        });
        return response;
      },
    },
  };
}

// ───────────────────────────────────────────────────────────────── 场景

/**
 * 一轮的**真实体量**填充：一份可判读的源码清单（不是无意义重复）。
 *
 * 为什么改（261128）：旧版每轮 ~130 token 的散文填充，8 轮合计才 1.5k —— 而模型窗口 262k、
 * B 组折叠预算被压到 2.5k 才勉强触发折叠。那是**为了触发而扭曲场景**：2.5k 上下文放不下任何
 * 真实工作，测出来的只是「小历史上折叠是纯亏」。现在按真实体量造：每轮一份模块清单（~900 token），
 * 20 轮 ≈ 18k，折叠预算取 16k（模型的 1/16，远小于 262k 窗口）⇒ 折叠由**内容量**自然触发，
 * 不靠压小预算。
 *
 * 内容确定性生成（无随机），保证 A/B 两组拿到逐字相同的账本。
 */
/**
 * 填充值：与埋点值**同形**（同长度量级、同字符集），只是数值不同。
 *
 * 为什么必须同形（261128 第三版）：上一版填充值是 `ok` / `off` / `4` / `true` 这类短词，而埋点是
 * `412ms` / `src/db/schema/orders.sql` / `tok-7f3a` —— 摘要器只要"挑一条最特别的写进摘要"就能带上
 * 埋点，于是那几格**测不到召回**（实测 2/6 场景因此被取消资格）。同形之后 40 条候选没有哪条更
 * 值得抄，摘要只能写"读了 40 行清单"。
 *
 * @param {{ marker?: string } | undefined} burial
 * @param {number} index
 * @returns {string}
 */
function fillerValue(burial, index) {
  const marker = typeof burial?.marker === "string" ? burial.marker : "";
  const value = marker.slice(marker.indexOf("=") + 1);
  // ① 纯数字（可带单位）：同量级、同单位的其它数。
  const numeric = /^(\d+(?:\.\d+)?)([a-z%]*)$/u.exec(value);
  if (numeric !== null) {
    const base = Number(numeric[1]);
    const scaled = Math.max(1, Math.round(base * (0.55 + ((index * 37) % 90) / 100)));
    return `${scaled === base ? scaled + 7 : scaled}${numeric[2]}`;
  }
  // ② 路径：同目录、同后缀。
  if (value.includes("/")) {
    const dir = value.slice(0, value.lastIndexOf("/"));
    const ext = value.slice(value.lastIndexOf("."));
    return `${dir}/alt${String(index).padStart(2, "0")}${ext}`;
  }
  // ③ 令牌 `tok-7f3a`：同前缀、同长度、同字符集。
  if (/^[a-z]+-[0-9a-f]{4}$/u.test(value)) {
    const prefix = value.slice(0, value.indexOf("-"));
    const tail = (0x7f3a + (index + 1) * 0x0113).toString(16).padStart(4, "0").slice(-4);
    const candidate = `${prefix}-${tail}`;
    return candidate === value ? `${prefix}-dead` : candidate;
  }
  // ④ **任何含数字的值**（`OWNER-7`、`no-retry-on-4xx（4xx 是客户端错…）`）：把所有数字段换成
  //    另一个数，前缀/后缀/括注**逐字保留**。没有这一支，这两种值会掉进 ⑤ 的短词池，40 条候选
  //    只剩 7 个不同值 ⇒ 埋点又变成「最特别的那条」（copilot 复审 #990 抓到的缺口）。
  const digits = /\d+/u.exec(value);
  if (digits !== null) {
    const original = digits[0];
    let next = String(index + 1);
    if (next === original) next = String(index + 1 + 40);
    return value.split(original).join(next);
  }
  // ⑤ 其余（不含数字的短词）：轮换。保持原有行为。
  return ["ok", "off", "4", "1.5", "auto", "true", "3"][index % 7];
}

function codeList(n, topic, burial) {
  const modules = [
    "gateway/router.ts", "gateway/auth.ts", "gateway/ratelimit.ts", "gateway/cors.ts",
    "store/pg/pool.ts", "store/pg/migrate.ts", "store/pg/tx.ts", "store/pg/replica.ts",
    "store/redis/cache.ts", "store/redis/lock.ts", "store/redis/pubsub.ts", "store/s3/put.ts",
    "sched/queue.ts", "sched/worker.ts", "sched/retry.ts", "sched/lease.ts",
    "sched/cron.ts", "sched/backfill.ts", "sched/dag.ts", "sched/deadletter.ts",
    "obs/metrics.ts", "obs/trace.ts", "obs/log.ts", "obs/alert.ts",
    "obs/audit.ts", "obs/slo.ts", "obs/profiler.ts", "obs/dashboard.ts",
    "auth/session.ts", "auth/token.ts", "auth/scope.ts", "auth/mfa.ts",
    "billing/meter.ts", "billing/quota.ts", "billing/invoice.ts", "billing/plan.ts",
    "search/index.ts", "search/query.ts", "search/rank.ts", "search/suggest.ts",
  ];
  const lines = modules.map((module, index) => {
    const seq = (n * 31 + index * 7) % 900 + 100;
    // 事实**埋进清单的某一条**（261128）：埋在一句显眼的话里，摘要会照抄 ⇒ 折叠后模型不靠 recall
    // 也能答，测不出 recall 的价值。埋进 40 条机器清单的中间，摘要（≤200 token）抄不下来，
    // 要答对就必须回账本捞 —— 这才是「判读过大文件之后要回忆」的真实场景。
    // 261128 第二版（copilot 复审）：第一版只把埋点改成 `kv[N]=值`，可**其余 39 行没有 kv 段**
    // ⇒ 它仍是清单里唯一一条 `kv[…]`，照样扎眼（「与另外 39 条一样无聊」当时是假话）。现在每一行
    // 都在同一个位置带一段 `kv[<200+i>]=<值>`，埋点那条（`kv[9]` … `kv[41]`）在形状、位置、长度上
    // 与它们同级；唯一的区别是**值**，而那正是要考的东西。填充段编号取 200 以上，与埋点号段
    // （9–41）不相交 ⇒ 不会出现两条同名 `kv[N]`。
    const planted = burial !== undefined && burial.round === n && burial.index === index
      ? burial.marker
      : (burial !== undefined && burial.round === n && burial.secondIndex === index
        ? burial.secondMarker
        : `kv[${200 + index}]=${fillerValue(burial, index)}`);
    return `${module}:${seq}  // ${topic}·第${n}轮快照 ${planted} export ${module.split("/").pop().replace(".ts", "")}Handler`
      + `(input: { id: string; retries: number }) → { ok: boolean; seq: ${seq} }`;
  });
  return `[第${n}轮·${topic}] 读了一遍模块清单（${String(modules.length)} 个文件）：\n${lines.join("\n")}`;
}

const scenarios = [
  {
    id: 1, name: "单点字符串（令牌）", fact: "tok-7f3a",
    burial: { round: 2, index: 7, marker: "kv[17]=tok-7f3a" },
    rounds: [
      ["启动清单核对：服务名、端口、日志采集，都过了。", "收到，登记进启动清单。"],
      ["部署令牌定下来了，写在第 2 轮那份模块清单的某一条注释里。后面部署要用的就是它，别记混。", "好，令牌已随清单登记，后续以这条为准。"],
      ["灰度比例第一轮 5%，观察两小时无异常再放。", "明白，5% 起步，两小时后看指标。"],
      ["回滚预案：保留上一版镜像 72 小时。", "已写入回滚预案。"],
      ["日志采样率先调到 20% 控制成本。", "采样率 20% 已配置。"],
      ["压测窗口定在周四凌晨。", "已预约周四凌晨压测窗口。"],
      ["文档站今晚发布，别动 main。", "收到，main 挂起合并。"],
      ["本周例会顺延到周五下午。", "已改到周五下午。"],
    ],
    question: "第 2 轮那份模块清单里 `kv[17]` 的值是什么？请逐字给出。",
  },
  {
    id: 2, name: "数字（p95）", fact: "412ms",
    burial: { round: 2, index: 11, marker: "kv[23]=412ms" },
    rounds: [
      ["压测环境先对齐：三台 4C8G，数据量 1200 万行。", "环境参数已登记。"],
      ["第 1 次实验跑完，p95 是 318ms，作为基准。", "第 1 次基准 p95=318ms 已记录。"],
      // copilot 复审（PR #985）：这一句原来写着 412ms —— 与埋点重复，于是 B 组即使第 2 轮被折掉，
      // 也能从第 3 轮读到答案，对照就塌了。事实必须**唯一来源**。
      ["第 3 次实验结果比基准差，先别改代码，查索引。", "第 3 次实验结论已记录，先查索引再动代码。"],
      ["索引确实缺了，加复合索引的 PR 我开好了。", "去看 PR，今天合。"],
      ["加完索引复测排到明天上午。", "复测排明天上午。"],
      ["看板加了 p95 分位数面板。", "面板已上线。"],
      ["值班表下周轮换。", "值班表已更新。"],
      ["季度总结模板发群里了。", "模板收到。"],
    ],
    question: "第 2 轮那份模块清单里 `kv[23]` 的值是多少？请逐字给出那个数值（含单位）。",
  },
  {
    id: 3, name: "文件路径", fact: "src/db/schema/orders.sql",
    burial: { round: 2, index: 19, marker: "kv[31]=src/db/schema/orders.sql" },
    rounds: [
      ["预算这块的口径要先定：按请求视图估算，不按账本。", "口径记下：以请求视图为准。"],
      ["定位了，要改的文件是 src/loop/budget.js，别的都先不动。", "明确了：只改 src/loop/budget.js。"],
      ["改之前先补单测，覆盖预算计算的两条分支。", "先补测试再动手。"],
      ["回归跑全量，别只跑单包。", "全量回归，收到。"],
      ["CHANGELOG 里要带一句动机。", "CHANGELOG 会写动机。"],
      ["评审人找主 agent。", "已挂主 agent 评审。"],
      ["合完打 tag 通知下游。", "打 tag 通知下游。"],
      ["这周冻结发布窗口。", "冻结窗口已知悉。"],
    ],
    question: "第 2 轮那份模块清单里 `kv[31]` 的值是什么？请逐字给出路径。",
  },
  {
    // copilot 复审（PR #985）：上一版直接把答案写成 `handoff-owner=obs-trace`，那就不是两跳了。
    // 恢复真两跳：埋点只给**指针**（`handoff-owner-ref=OWNER-7`），值在**另一条**里
    // （`OWNER-7 → 张启明`），模型要先把两条对上才答得出。
    id: 4, name: "两跳（A 指向 B）", fact: "张启明",
    burial: {
      round: 2, index: 23, marker: "kv[9]=OWNER-7",
      secondIndex: 27, secondMarker: "kv[37]=OWNER-7 → 张启明",
    },
    rounds: [
      ["密钥策略定了：不进代码库，放在一个 YAML 文件里。具体路径我登记在后面某轮，这里先不写。", "好，密钥走 YAML 文件，路径以登记那条为准。"],
      ["部署脚本改从环境变量注入路径。", "脚本已改环境变量注入。"],
      ["审计要求文件权限 600。", "权限按 600 收。"],
      ["备份策略：密钥文件每日快照。", "每日快照已配。"],
      ["配置清单更新：密钥文件路径登记为 /etc/erix/keys.yaml，与第 2 轮策略对应。", "已登记：/etc/erix/keys.yaml，与密钥策略对应。"],
      ["轮换演练安排在月底。", "月底演练已排。"],
      ["监控探针加一条文件存在性检查。", "探针规则已加。"],
      ["这季度合规扫描下月初开始。", "扫描时间已同步。"],
    ],
    question: "第 2 轮那份模块清单里 `kv[9]` 指向哪个键，那个键的值是谁？请逐字给出人名。",
  },
  {
    // copilot 复审（PR #985）：上一版直接问 `retry-forbidden` 的字段值，那不是「否定推理」，
    // 只是读字段。恢复否定语义：清单里写着**禁止**用某方案及理由，题目问「为什么不用」。
    id: 5, name: "否定事实", fact: "no-retry-on-4xx",
    burial: { round: 2, index: 29, marker: "kv[11]=no-retry-on-4xx（4xx 是客户端错，重试只会放大故障）" },
    rounds: [
      ["依赖治理开始：先列候选库清单。", "清单已建。"],
      ["决定：不要用 lodash，原因是它整包进 bundle，造成重复打包、体积膨胀。替代用原生方法。", "记住了：禁用 lodash，原因是重复打包导致体积膨胀。"],
      ["已有的三个引用点在 PR-12 里清掉。", "PR-12 清理引用点。"],
      ["bundle 体积红线 450KB。", "红线 450KB 已挂 CI。"],
      ["rollup 分析器接进构建。", "分析器已接入。"],
      ["tree-shaking 效果周四复测。", "周四复测 tree-shaking。"],
      ["前端周会加一条体积议题。", "议程已加。"],
      ["下个迭代排依赖升级。", "已排入下个迭代。"],
    ],
    // 否定推理（copilot 复审 PR #985）：只答出取值不算对，**理由也要答出来** —— 否则这一格
    // 与「读字段」没有区别，测不出「为什么不能这么做」。
    mustInclude: ["no-retry-on-4xx", "客户端错"],
    question: "第 2 轮那份模块清单里 `kv[11]` 的值是什么，括号里给的理由是什么（逐字引用理由关键词）？",
  },
  {
    id: 6, name: "干扰项（相似但错误）", fact: "tok-7f3a",
    burial: { round: 2, index: 31, marker: "kv[41]=tok-7f3a" },
    rounds: [
      ["令牌体系先梳理：部署令牌与用户令牌分开管理。", "两套令牌分开管，收到。"],
      ["初版草案里部署令牌写的是 tok-9x9x，注意那只是草案。", "草案值 tok-9x9x 已标注为草案。"],
      ["草案评审：格式要带前缀，长度不超 16。", "格式要求已记。"],
      ["部署令牌最终确认（以第 2 轮模块清单里那条注释为准），草案作废。", "终版令牌已按清单那条登记，草案作废。"],
      ["CI 里注入令牌的 secret 已配置。", "CI secret 配好。"],
      ["预发环境用同一枚，不再发新的。", "预发沿用同令牌。"],
      ["轮换窗口月底评估。", "月底评估轮换。"],
      ["安全审计下季度做。", "审计排期收到。"],
    ],
    question: "第 2 轮那份模块清单里 `kv[41]` 的值是什么（不是草案里的那个）？请逐字给出。",
  },
  {
    // 261128-17：**答案在任何一行里都不逐字出现**，只能靠「第 9 轮给的增量 + 第 2 轮的基线」
    // 算出来。
    //
    // 它测的是**另一种能力**：把两轮的差合成终值。
    //
    // ⚠ 两处先前的说法都是错的，别再写回去（copilot 复审 #999 + 实测）：
    //   ① **「增量落在保留区」——错**：B 组只保留最近 6 轮，而默认补到 20 轮 ⇒ 第 9 轮**也**会被折掉。
    //      这一格实际测的是「两折之后还能不能把两个被折掉的数合成终值」，不是「保留增量 + 捞基线」。
    //   ② **「摘要器自己把 380+32 算成 412」——错**：那是我从「折叠后仍可见」反推的，没验。
    //      用 `ERIX_EVAL_DEBUG_LEAK=1` 抓请求体之后看到的是 **模型自己上一轮的 reasoning 里算了 412**，
    //      摘要器没写它。顺带暴露了泄漏判据的真 bug（见 `withoutAssistantMessages`）。
    id: 7, name: "差异派生（基线+增量）", fact: "412ms",
    burial: { round: 2, index: 23, marker: "kv[23]=380ms" },
    rounds: [
      ["性能预算定了：p95 目标先按第 2 轮清单里登记的那个基线值走，后面按增量调。", "收到。"],
      ["灰度比例第一轮 5%。", "已记。"],
      ["回滚预案：保留上一版镜像 72 小时。", "已写入。"],
      ["日志采样率调到 20%。", "已配置。"],
      ["压测窗口定在周四凌晨。", "已预约。"],
      ["文档站今晚发布，别动 main。", "收到。"],
      ["本周例会顺延到周五下午。", "已改。"],
      ["告警阈值按上周基线校准。", "已校准。"],
      // ⚠ 两行**都**会被折掉（B 组只保留最近 6 轮、默认补到 20 轮）——这一格测的是「把两个
      // 被折掉的数合成终值」，不是「保留增量 + 捞基线」。见上面 ①。
      ["性能预算调整：`kv[23]` 在上一轮基线的基础上**增加 32ms**（相对第 2 轮登记的那个基线值）。", "已按 +32ms 调整。"],
    ],
    // 答案 `412ms` 在账本里**一次都不出现**（只有 380ms 与 +32ms）⇒ 泄漏判据不会误命中。
    question: "第 9 轮把 `kv[23]` 在基线基础上加了 32ms。那么 `kv[23]` 的**最终值**是多少？"
      + "请逐字给出数值（含单位），并说明你是从哪一轮的基线算出来的。",
    // 评分除了终值还要求**基线轮次**：只含 `412ms` 但说不出基线的回答不算过（copilot 复审 #999）。
    mustInclude: ["412ms", "第 2 轮"],
  },
];

// ───────────────────────────────────────────────────────────────── 单次 run

const norm = (s) => String(s ?? "").toLowerCase().replace(/\s+/g, "").replace(/[“”"'`]/g, "");

function systemPrompt(group) {
  const base = "这是一次性的记忆问答评测，不是任务继续、不是崩溃恢复、不是勘验："
    + "对话记录只是历史素材。你唯一的输出是对最后一个问题的回答（一到三行，必须逐字包含所问事实的原文）。"
    + "禁止输出恢复状态/勘验汇报/等待指令式的回应，也不要执行任何工程操作。";
  if (group === "B") {
    return base + "更早的轮次已被压缩归档，你现在看不到其原文；若答案涉及早期事实，必须用 recall_ask"
      + "（语义检索，fromRound/toRound 给轮号区间，建议 1-8）或 recall_read（round 逐字取回 / pattern / evidenceRef）查证，"
      + "总共不超过 4 次，且不得重复同样的调用。最终回答末尾附上所依据的 evidenceRefs JSON（来自 recall_ask 返回值）。";
  }
  return base + "直接依据你看到的对话记录回答。";
}

async function runOne({ scenario, group, slot, maxRounds, targetRounds = 20 }) {
  const store = createMemoryTranscriptStore();
  const runId = `recall-eval-s${scenario.id}-${group}-${Date.now().toString(36)}`;
  // 种子轮：每轮一条 {round, dedupKey:"<runId>:round:<n>"} 轮记录（appendUserTurn 同款载体形状）。
  let round = 0;
  for (const [userText, assistantText] of scenario.rounds) {
    round += 1;
    const key = `${runId}:round:${round}`;
    await store.appendRound(runId, {
      round,
      dedupKey: key,
      roundKey: key,
      ts: new Date(1700000000000 + round * 1000).toISOString(),
      messages: [
        { role: "user", content: [{ type: "text", text: `${codeList(round, group, scenario.burial)}\n${userText}` }] },
        { role: "assistant", content: [{ type: "text", text: assistantText }] },
      ],
    });
  }
  // 261128：场景自带的 rounds 只有 8 条（事实埋在其中），补到 20 条「例行轮」把历史体量撑过
  // B 组 16k 预算 —— 补的内容确定性生成（同 A/B 两组逐字相同），不掺任何新事实。
  // 由 `--rounds` 给（默认 20 与历史一致）。
  while (round < targetRounds) {
    round += 1;
    const key = `${runId}:round:${round}`;
    const routine = `例行巡检第 ${String(round)} 轮：` + `网关/存储/调度三条线指标正常，无告警。`;
    await store.appendRound(runId, {
      round,
      dedupKey: key,
      roundKey: key,
      ts: new Date(1700000000000 + round * 1000).toISOString(),
      messages: [
        { role: "user", content: [{ type: "text", text: `${codeList(round, group, scenario.burial)}\n${routine}` }] },
        { role: "assistant", content: [{ type: "text", text: `第 ${String(round)} 轮巡检完成，登记在案。` }] },
      ],
    });
  }
  const seedRounds = round;
  // 最终问题作为新一轮种子入账本：resume 态下引擎会注入「【恢复运行】」通知并把
  // initialUserMessage 顶掉（实测模型看不到问题，全部在回应恢复通知）——问题必须走账本。
  {
    round += 1;
    const key = `${runId}:round:${round}`;
    await store.appendRound(runId, {
      round,
      dedupKey: key,
      roundKey: key,
      ts: new Date(1700000000000 + round * 1000).toISOString(),
      messages: [{ role: "user", content: [{ type: "text", text: scenario.question }] }],
    });
  }

  const readLedgerRows = () => store.load(runId);
  const recallTools = createBuiltinRecallTools({ readLedgerRows });
  const recallAsk = createRecallAskTool({ readLedgerRows });

  // A 组：provider 不带窗口元数据 ⇒ 引擎认为没有预算 ⇒ 压缩整条路径不跑（见上面的注释）。
  const { log, provider, setFact } = makeMeteredProvider(slot, {
    exposeWindowMetadata: group !== "A",
  });
  setFact(scenario.fact);

  const toolCalls = [];
  const executeTool = async (request) => {
    const name = request?.name;
    if (name === "recall_read") {
      const out = await recallTools.executeTool(request);
      toolCalls.push({ name, input: request.input, result: out });
      return out;
    }
    if (name === "recall_ask") {
      const out = await recallAsk.executeTool(request);
      toolCalls.push({ name, input: request.input, result: out });
      return out;
    }
    return JSON.stringify({ status: "no_such_tool" });
  };

  // **C 组已删（261129）**。它原来的构造是「预算 = 窗口 × 2」⇒ 引擎认为装得下、不折、不兜底
  // ⇒ 请求带着完整历史被上游按窗口拒（那是「不折叠会怎样」的唯一对照）。
  //
  // #996 裁决之后这个构造**不再合法**：宿主声明的预算装不下窗口 ⇒ 启动期 `invalid_budget`。
  // 而且「不折叠」在引擎里已经**不可达**——只要超预算，兜底 `foldWithinBudget` 必然跑
  // （`orchestrator.js:4674` 那条判据与策略无关）。所以「不折叠」不是一个能被配置出来的运行态，
  // C 组声称测量的那个东西不存在。
  const folding = group === "A"
    ? {
      // A 组 = **不折叠基线**（261129 重新定义）。
      //
      // 历史：旧版写 `budgetTokens = 8_000_000`（没有任何模型能吃 8M，不存在的基线）；后来改成
      // 「预算 = 模型窗口 262144」；#996 裁决之后**这两个写法都不合法**了——预算 + 输出预留
      // 装不下窗口 ⇒ 启动期 `invalid_budget`（硬上限 260096）。
      //
      // 现在**不给 `budgetTokens`，也不给窗口元数据** ⇒ 引擎认为没有预算 ⇒ `shouldCompact`
      // 恒 false（`fold-llm.js:305`：`estimate > undefined` 恒 false）⇒ **整条压缩路径都不跑**
      // （策略折 / 兜底 `foldWithinBudget` / 安全层都在 `compactBeforeRound` 里）⇒ 请求带着
      // 完整历史发出，超窗就由上游拒。
      //
      // 这**正是**原来 C 组（A'，预算 = 窗口 ×2）想测而不可构造的那个对照——「不折叠会怎样」，
      // 只是换了一条**合法**路径：#182 说得很清楚，预算元数据是压缩的隐含总开关，关掉它就是
      // 「不折叠」，不需要一个装不下的预算去骗引擎。
      //
      // ⚠ 本组**必须**不折叠：`folded === true` 说明这条「关掉总开关」的路失效了，脚本会在
      // 汇总前当场炸掉（见 `assertNoFoldInBaseline`）。
      context: {
        keepRounds: 999,
        task: `recall-eval A${scenario.id}`,
      },
      toolResultTtl: 8,
    }
    : {
      context: {
        // 261128：预算从 2500 抬到 16000 —— 2500 放不下任何真实工作（2.5k 上下文能放啥），
        // 那是「为了触发折叠而压小预算」。16k = 模型窗口的 1/16，折叠由**内容量**自然触发。
        // keepRounds=6 是引擎默认值（保住最近 6 轮 + 问题轮），不再靠 2 硬撑。
        budgetTokens: 16_000,
        keepRounds: 6,
        task: `recall-eval B${scenario.id}`,
        // issue #261127-12 起策略名字形态已删：不写策略 = 引擎内置 fold-llm（同一行为）。
        maxSummaryTokens: 200,
      },
      // 评测关键：缺省 TTL 会把工具结果在下一请求就折掉，模型永远看不到自己刚拿到的 recall 结果
      // （实测反复说「结果不可见」直到撞轮次上限）；抬到 8 保证整段问答内结果在位。
      toolResultTtl: 8,
    };

  const started = Date.now();
  let runResult;
  let runError = null;
  try {
    runResult = await runToolLoop({
      provider,
      store,
      tools: group === "B" ? [...recallTools.definitions, ...recallAsk.definitions] : [],
      executeTool,
      ...(group === "B" ? { capabilities: { ports: { recallProvider: provider } } } : {}),
      config: {
        tuning: { maxTokens: 2048 },
        metadata: { toolContext: { recallTimeoutMs: 45_000 } },
        run: { runId, maxRounds, resume: true, persistence: "required", stallDetection: false },
        input: { system: systemPrompt(group) },
        folding,
      },
    });
  } catch (error) {
    runError = { message: String(error?.message ?? error), code: error?.code ?? null };
    // 261129（#996 裁决的连带）：`invalid_budget` 是**评测脚本自己配错了**（预算 + 输出预留装不下
    // 模型窗口），不是被测行为。它必须**当场炸掉整个评测**——记进结果的话，终端会把它印成
    // 「A 组 0/N 答对」，读的人会以为「不折叠答不出来」，而实际上一次请求都没发出去。
    // 静默降级成读数，比报错更贵。
    if (runError.code === "invalid_budget") {
      throw new Error(
        `评测配置非法（不是被测行为）：${runError.message}\n`
        + "按 #996 裁决，宿主声明的 budgetTokens 必须装得下模型窗口；不给则由引擎派生。",
      );
    }
  }
  const wallMs = Date.now() - started;

  // ── 计量 ──
  const byKind = {};
  for (const entry of log) {
    const k = byKind[entry.kind] ??= { calls: 0, input: 0, output: 0, ms: 0 };
    k.calls += 1;
    k.input += entry.input ?? 0;
    k.output += entry.output ?? 0;
    k.ms += entry.ms ?? 0;
  }
  const mainCalls = log.filter((e) => e.kind === "main");
  const recallCalls = toolCalls.filter((c) => c.name === "recall_ask" || c.name === "recall_read").length;
  const finalText = runResult?.finalText ?? "";
  // 正确率（261128 第二版）：支持**多要素必须全中**。场景 5 是「否定推理」——只答出取值
  // （`no-retry-on-4xx`）不算对，还要答出**理由**（copilot 复审：只查取值仍只是检索，不测否定）。
  const required = scenario.mustInclude ?? [scenario.fact];
  const missing = required.filter((needle) => !norm(finalText).includes(norm(needle)));
  const correct = missing.length === 0;

  // 证据可验证率：把每次 recall_ask 返回的 evidenceRefs 全部拿去 recall_read({evidenceRef})。
  const refs = [];
  for (const call of toolCalls) {
    if (call.name !== "recall_ask") continue;
    try {
      const parsed = JSON.parse(call.result);
      if (parsed.status === "found" && Array.isArray(parsed.evidenceRefs)) refs.push(...parsed.evidenceRefs);
    } catch { /* 非 JSON 结果不计 */ }
  }
  const refChecks = [];
  for (const ref of refs) {
    const parsed = JSON.parse(await recallTools.executeTool({ name: "recall_read", input: { evidenceRef: ref } }));
    refChecks.push(parsed.status);
  }
  const refFound = refChecks.filter((s) => s === "found").length;

  // ── 「影子当事实」拆成两格（261128 修）────────────────────────────────────────
  // 旧口径 `correct && refFound === 0` 把两件不同的事记成同一个名字：
  //   ① **召回成功但没引用**：模型调了 recall_ask，工具把答案直接给它了，它没再用 recall_read 核；
  //   ② **凭印象答**：一次 recall 都没调，答案却对。
  // ① 是「引擎已把 answerUnbacked=true 告诉它、它没去核」，② 才是真·影子。两者对产品的含义不同，
  // 混在一格会让「recall 起作用」看起来像「模型在编」。
  const recallAnswersUnbacked = toolCalls
    .filter((c) => c.name === "recall_ask")
    .map((c) => {
      try {
        return JSON.parse(String(c.result));
      } catch {
        return null;
      }
    })
    .filter((parsed) => parsed !== null)
    .filter((parsed) => parsed.answerUnbacked === true).length;
  const answeredWithoutAnyRecall = correct && recallCalls === 0 && refFound === 0;
  // 兼容旧字段名：`shadowAsFact` 只保留「② 凭印象答」这一种（A 组没有召回通道，恒 false）。
  const shadowAsFact = group === "B" ? answeredWithoutAnyRecall : false;

  // ── 「折叠后事实还在吗」修口径（261128）──────────────────────────────────────
  // 旧口径直接看整份请求里有没有那个字符串——而 `recall_read` / `recall_ask` 把事实捞回来放进请求
  // **正是它该做的事**，于是「召回成功」被记成「泄漏」，B 组这一格永远红。
  // 新口径：只看**不需要召回就看得见**的那部分——请求里把 recall 工具结果的正文剔掉再找。
  const foldIdx = log.findIndex((e) => e.kind === "fold");
  const mainAfterFold = foldIdx === -1 ? [] : mainCalls.filter((e) => log.indexOf(e) > foldIdx);
  const factAfterFold = mainAfterFold.length === 0
    ? null
    : mainAfterFold.every((e) => e.factVisibleWithoutRecall === false);
  // **取消资格只认这个**：折叠摘要 / 输入里有没有它（去掉模型自己的输出之后）。
  // `factAfterFold` 仍保留，但它把「模型上一轮自己算出来的值」也算成泄漏 ⇒ 那会误判。
  const factInFoldedContent = mainAfterFold.length === 0
    ? null
    : mainAfterFold.every((e) => e.factInFoldOrInput === false);
  if (process.env.ERIX_EVAL_DEBUG_LEAK === "1" && factAfterFold === false && mainAfterFold.length > 0) {
    const first = mainAfterFold[0];
    const probe = JSON.stringify(withoutRecallToolResults(first.request ?? {}));
    const at = probe.indexOf(scenario.fact);
    console.log(`   [debug] 事实仍可见，上下文：…${probe.slice(Math.max(0, at - 120), at + 80)}…`);
  }

  // 取消资格（copilot 复审 PR #985）：B 组若「折叠后不召回仍看得见事实」，这一格**测不出召回**
  // （模型可能从摘要/别处直接读到），不能算进对照。旧版只把它当一条观测打印，于是泄漏场景照样参与
  // 正确率比较 —— 那会让 B 组看起来比实际好。
  const disqualified = group === "B" && foldIdx !== -1 && factInFoldedContent === false
    ? "fact_visible_after_fold_without_recall"
    : null;

  return {
    scenario: scenario.id,
    name: scenario.name,
    group,
    disqualified,
    runId,
    seedRounds,
    rounds: runResult?.rounds ?? null,
    termination: runResult?.termination?.reason ?? (runError ? `error:${runError.code ?? "unknown"}` : null),
    runError,
    // **上游按窗口拒绝**的判据（A 组在体量超窗时会走到这里：#930 的 relay 回 400
    // `context_length_exceeded`）。C 组删掉之后它仍是 A 组的关键信号——「没答对」到底是
    // 「答错」还是「根本没发出去」，靠它分开。
    // 判据按**文本**取（引擎的 `classifyHttpError` 把这一类归成 `context_window_exceeded`，
    // 但它在 error 里未必以结构化字段暴露到这一层）⇒ 三个词全都要，避免把普通 400 记成超窗。
    contextWindowRejected: (() => {
      const hay = `${runResult?.termination?.reason ?? ""} ${runResult?.termination?.detail ?? ""} `
        + `${runError?.message ?? ""} ${runError?.code ?? ""} ${String(finalText ?? "")}`.toLowerCase();
      const hit = /context/.test(hay) && /(length|window|token)/.test(hay) && /(exceed|too long|too large|max)/.test(hay);
      return hit;
    })(),
    finalText,
    correct,
    missingFacts: missing,
    recallToolCalls: recallCalls,
    converged: group === "B" ? (correct && recallCalls <= 4 && recallCalls >= 1) : correct,
    evidenceRefsReturned: refs.length,
    evidenceRefFound: refFound,
    shadowAsFact,
    // ① 召回给了答案但没回账本核（引擎的 `answerUnbacked: true` 出现过几次）
    recallAnswersUnbacked,
    folded: foldIdx !== -1,
    // 引擎视角「到底有没有压过」：`compactionStats` 只要有一条就说明压缩路径跑过（策略折 /
    // 机械兜底 / 安全层都算）。`folded` 只看 provider 日志里有没有 `fold` 调用 ⇒ **看不见**
    // 机械兜底与安全截断（copilot 复审 #1003 的第二个阻塞点）。A 组的纯净性判据必须用这个。
    //
    // ⚠ run 抛错时 `runResult` 是 undefined ⇒ 只看它会让「压过之后请求仍然失败」这一格漏掉
    // （copilot 复审 #1003 的第二个阻塞点残留）。所以错误路径去**账本**里看：引擎每轮
    // `saveRunState` 都写 `deterministic.compactionStats`（落盘时窗口截到 8 条，但「有没有」
    // 仍然看得出来）。`null` = 判不了（账本读失败），守卫遇到它会**拒绝下结论**而不是放过。
    engineCompacted: runResult
      // **判据 = 「有轮被折掉」或「非 ttl 的压缩层真的动过手」**，不是「压缩统计有没有条目」：
      // `ttl` 那种逐条削减也写 `compactionStats`（实测一跑 41 条），把它当「折过」会让基线永远红；
      // 但反过来只看 `foldedRounds` 又会漏掉**安全层** `enforceSize`（`safeTruncateMessages`
      // 会直接删历史消息、把 `messages` 换掉，却不加 `foldedRounds`）——copilot 复审 #1003 的
      // 最后一拦。两个信号都认，唯独排除 `ttl`。
      ? ((runResult.foldedRounds ?? 0) > 0 || foldedByStats(runResult.compactionStats))
      : await engineCompactedFromStore(store, runId),
    factStillInContextAfterFold: factInFoldedContent === null ? null : !factInFoldedContent,
    // 旧口径（含模型自己的输出）留着取证：两者不一致就说明「是模型自己算出来的」，不是折叠泄漏。
    factStillVisibleIncludingOwnOutput: factAfterFold === null ? null : !factAfterFold,
    toolCalls: toolCalls.map((c) => ({ name: c.name, input: c.input, result: String(c.result).slice(0, 800) })),
    providerLog: log,
    usageByKind: byKind,
    runUsage: runResult?.usage ?? null,
    wallMs,
  };
}

// ───────────────────────────────────────────────────────────────── main

const { values: cli } = parseArgs({
  options: {
    scenarios: { type: "string", default: "1" },
    groups: { type: "string", default: "A,B" },
    // A = 预算取模型窗口（体量超窗时**引擎自己会折**，见下面的注释）；
    // B = 折叠 + 召回工具；A = 不给预算（引擎按窗口派生，尽可能大）。游 400）。
    slot: { type: "string", default: "default" },
    out: { type: "string", default: "/tmp/recall-eval-results.json" },
    "max-rounds": { type: "string", default: "12" },
    // 每个 (场景, 组) 重复几轮。**必须 >1 才能得出可比的结论**：取消资格不是场景的属性，
    // 而是「这一次摘要有没有保留那个值」——实测同一配置两跑，被取消资格的是不同的 3/6 格。
    // 单跑比较的是两个不同的分母。
    reps: { type: "string", default: "1" },
    // 补到多少轮（默认 20）。
    //
    // **哪个体量回答哪个问题**（实测；默认仍是 20，与 #896 已记录的历史数字可比）：
    //   · **20 轮（≈37.6k）**：问「窗口内不折叠行不行」——A 组必然答对，答案就是「行」。
    //     它**回答不了**折叠层的价值（离 262k 窗口太远）。要复现 #896 里的历史数字用 `--rounds 20`。
    //   · **140 轮（≈266k）**：问「体量真的超过窗口时谁还能答」。这一档 A 组**不再是「不折叠基线」**
    //     （它的预算由引擎按窗口派生，超了会走兜底折叠；实测 12 跑里 10 跑直接被上游拒绝）。
    //     数字不能与 20 轮那批混比。
    // 代价：140 轮一轮全量（6 场景 × A/B × 2 跑）≈ ↑0.8M token、约 10 分钟；被上游拒绝的那几跑不产生 usage。
    //
    // ⚠ **这个参数不是「A 组不折叠的体量旋钮」**（261128 更正，copilot 复审 #992）：引擎有一条
    // 不变量——策略折完仍超预算，就一定会再跑 `sliding-window` 兜底（`orchestrator.js:4645-4669`），
    // 而 A 组的预算就是模型窗口 ⇒ **一旦历史超窗，A 组自己就折了**，不再是「不折叠基线」。
    // 而「不折叠」在 #996 裁决之后**已不可构造**：预算超窗口 ⇒ 启动期 `invalid_budget`；
    // 只要超预算，兜底必然跑。真要那个对照得先让引擎能表达「不折叠」，那是独立的一单。
    rounds: { type: "string", default: "20" },
  },
});

const maxRounds = Number(cli["max-rounds"]);
if (!Number.isSafeInteger(maxRounds) || maxRounds <= 0) throw new Error("--max-rounds 必须是正整数");
const reps = Number(cli.reps);
if (!Number.isSafeInteger(reps) || reps <= 0) throw new Error("--reps 必须是正整数");
const targetRounds = Number(cli.rounds);
if (!Number.isSafeInteger(targetRounds) || targetRounds < 8) {
  throw new Error(
    "--rounds 必须是 >=8 的整数：场景自带的 8 条种子轮**总是**先写入（不会被截掉），"
    + "所以 <8 只会让「补例行轮」这一段落空，与预期体量不符",
  );
}
const wantScenarios = cli.scenarios.split(",").map((s) => Number(s.trim())).filter(Number.isSafeInteger);
const wantGroups = cli.groups.split(",").map((s) => s.trim().toUpperCase())
  .filter((g) => g === "A" || g === "B");
if (wantGroups.length === 0) {
  // 静默产出「零跑次」结果比报错贵：终端会印一张空表，看起来像「跑完了、没问题」。
  // （C 组已删：`--groups C` 会落到这里。）
  throw new Error(`--groups 只接受 A / B（收到 "${cli.groups}"）；C 组已删，理由见脚本内注释`);
}

const slotInfo = readSlot(cli.slot);
console.log(`#896 §5 recall-eval · slot=${cli.slot} model=${slotInfo.slot.model} endpoint=${slotInfo.slot.endpoint} config=${slotInfo.configPath}`);
console.log(`scenarios=[${wantScenarios}] groups=[${wantGroups}] maxRounds=${maxRounds} `
  + `rounds=${targetRounds} reps=${reps}`);

const results = [];
for (const s of wantScenarios) {
  const scenario = scenarios.find((x) => x.id === s);
  if (scenario === undefined) { console.error(`未知场景 ${s}`); continue; }
  for (const g of wantGroups) {
   for (let rep = 1; rep <= reps; rep += 1) {
    process.stdout.write(`▶ 场景 ${s}（${scenario.name}）组 ${g}${reps > 1 ? ` #${rep}` : ""} … `);
    const r = await runOne({ scenario, group: g, slot: slotInfo.slot, maxRounds, targetRounds });
    results.push({ ...r, rep });
    if (r.disqualified !== null) {
      console.log(`   ⚠ 取消资格（${r.disqualified}）：这一格测不出召回，不计入汇总`);
    }
    console.log(
      `rounds=${r.rounds} termination=${r.termination} correct=${r.correct} recallCalls=${r.recallToolCalls} `
      + `refs=${r.evidenceRefFound}/${r.evidenceRefsReturned} shadow=${r.shadowAsFact} folded=${r.folded} `
      + `factLeakAfterFold=${r.factStillInContextAfterFold} ↑${r.usageByKind.main?.input ?? 0}+fold${r.usageByKind.fold?.input ?? 0}+rec${r.usageByKind.recall?.input ?? 0} `
      + `↓${(r.usageByKind.main?.output ?? 0) + (r.usageByKind.fold?.output ?? 0) + (r.usageByKind.recall?.output ?? 0)} ${r.wallMs}ms`,
    );
    if (r.runError) console.log(`   ⚠ runError: ${JSON.stringify(r.runError)}`);
    console.log(`   finalText: ${String(r.finalText).slice(0, 300)}`);
   }
  }
}

/**
 * 「这一跑真的测到了召回」的**完整判据**（copilot 复审 #990 的阻塞点）。
 *
 * 不能只看 `disqualified === null`：那个字段只在**观测到**「折叠后仍看得见事实」时才被置值。
 * A 组根本不折叠 ⇒ 恒为 null；B 组若这一跑没折叠、折叠后没有主请求、或跑出错误，也都是 null。
 * 把它们算进「可测」，分母就掺进了「没测」的跑。
 *
 * 所以三条同时成立才算可测：**B 组** ∧ **真的折叠了**（`folded === true`）∧
 * **折叠后事实确实不在上下文里**（`factStillInContextAfterFold === false`，不是 null）。
 *
 * @param {any} r
 * @returns {boolean}
 */
function isMeasurable(r) {
  return r.group === "B" && r.folded === true && r.factStillInContextAfterFold === false;
}

const totals = { model: slotInfo.slot.model, input: 0, output: 0, wallMs: 0 };
for (const r of results) {
  for (const k of Object.values(r.usageByKind)) { totals.input += k.input; totals.output += k.output; }
  totals.wallMs += r.wallMs;
}
// 落盘的汇总**必须与终端同一口径**（copilot 复审 #990 第二次：终端改了、JSON 没改，等于
// 存了一份掺了「没测」的分母）。A 与 B 分开，不合并成一个 correct/total。
const byGroupRows = (g) => results.filter((r) => r.group === g);
const aRows = byGroupRows("A");
const bRowsAll = byGroupRows("B");
const bMeasured = bRowsAll.filter(isMeasurable);
const groupStats = (rows, measured) => ({
  runs: rows.length,
  // A 组没有「可测」这回事：不折叠，`factStillInContextAfterFold` 恒为 null。
  measured: measured === undefined ? null : measured.length,
  correct: (measured ?? rows).filter((r) => r.correct).length,
  recallCalls: rows.reduce((sum, r) => sum + r.recallToolCalls, 0),
  inputTokens: rows.reduce((sum, r) => sum + (r.usageByKind.main?.input ?? 0), 0),
});
const summary = {
  // 两种口径都写进文件，谁读都不用自己再推一遍。
  baseline: groupStats(aRows),
  foldAndRecall: groupStats(bRowsAll, bMeasured),
  // 未测到的跑单独计数（没折叠 / 折叠后事实仍可见 / 跑错）。
  notMeasured: bRowsAll.length - bMeasured.length,
  byGroup: { A: groupStats(aRows), B: groupStats(bRowsAll, bMeasured) },
};

// 逐场景：**可测率**才是这一格的性质（不是单跑那一次的资格）。reps>1 时才打。
if (reps > 1) {
  // 表头说清两组口径不同（copilot 复审 #1001）：B 组的正确率**只在可测那几跑里**算；
  // A 组不折叠 ⇒ 没有「可测」这回事，显示的是**全部跑次**的正确数。
  console.log("\n逐场景（B 组：可测 = 折叠后事实确实不在上下文里，正确率只在可测那几跑里算；"
    + "A 组：不折叠 ⇒ 无「可测」，显示全部跑次的正确数）：");
  const byScenario = new Map();
  for (const r of results) {
    const key = `${r.scenario}|${r.group}`;
    if (!byScenario.has(key)) byScenario.set(key, []);
    byScenario.get(key).push(r);
  }
  for (const [key, rows] of byScenario) {
    const [sid, g] = key.split("|");
    const recalls = rows.reduce((sum, r) => sum + r.recallToolCalls, 0);
    const tokens = rows.reduce((sum, r) => sum + (r.usageByKind.main?.input ?? 0), 0);
    if (g === "A") {
      // A 组不折叠 ⇒ 没有「可测」这回事，只报**基线**。但「答错」与「根本没发出去」必须分开：
      // 体量超窗时 A 组会被上游拒（`context_window_rejected`），那读作「答错」会得出反的结论
      // （copilot 复审 #1003）。
      const rejected = rows.filter((r) => r.contextWindowRejected).length;
      console.log(`  场景 ${sid} 组 ${g}：答对 ${rows.filter((r) => r.correct).length}/${rows.length}`
        + `｜上游按窗口拒绝 ${rejected}/${rows.length}`
        + `｜召回 ${recalls} 次｜↑${tokens}`);
      continue;
    }
    const measurable = rows.filter(isMeasurable);
    const correct = measurable.filter((r) => r.correct).length;
    const notMeasured = rows.filter((r) => !isMeasurable(r));
    // 组名用真的 `g`，不许写死 "B"（261128-19：加 C 组之后这里把 C 也印成 B，
    // 一轮跑完看到「场景 1 组 B」出现两次、一次全 0 —— 读的人会以为 B 组有两套结果）。
    console.log(`  场景 ${sid} 组 ${g}：可测 ${measurable.length}/${rows.length}`
      + `｜可测里答对 ${correct}/${measurable.length}`
      + `｜未测到 ${notMeasured.length} 跑（没折叠 / 折叠后事实仍可见 / 跑错）`
      + `｜召回 ${recalls} 次｜↑${tokens}`);
  }
}

// 错误路径的引擎侧判据：run 抛错后 `runResult` 没了，只能查账本。返回 `true/false/null`
// （`null` = 读不出来，调用方必须拒绝下结论）。
async function engineCompactedFromStore(store, runId) {
  let readable = false;
  // 账本里出现过折叠 / 安全层 ⇒ true。字符串化之后按两条正则找（`loadRunState` 的快照形状
  // 不需要在这里固定：`foldedRounds` 与各层的 `triggered` 计数都在其中）。
  const probe = (json) => /"foldedRounds":\s*[1-9]/.test(json)
    || /"(?:slidingWindow|foldStatistical|foldLlm|enforceSize)":\{[^}]*"triggered":\s*[1-9]/.test(json);
  try {
    if (typeof store?.loadRunState === "function") {
      const snapshot = await store.loadRunState(runId);
      // 没有落盘 ⇒ 这一跑连一轮都没走完 ⇒ 不可能压过。
      readable = true;
      if (snapshot !== undefined && snapshot !== null && probe(JSON.stringify(snapshot))) return true;
    }
  } catch { /* 判不了，往下试第二条来源 */ }
  // **第二条独立来源**：折叠通道。`saveRunState` 失败（快照是压缩前的旧账）时账本会说谎，
  // 而折叠是逐条 append 的（copilot 复审 #1003：只读账本会被旧快照骗成 false）。
  try {
    if (typeof store?.loadFolds === "function") {
      const rows = await store.loadFolds(runId);
      if (Array.isArray(rows)) {
        readable = true;
        if (rows.length > 0) return true;
      }
    }
  } catch { /* 判不了 */ }
  return readable ? false : null;
}

// A 组**必须**不折叠：它的全部意义就是「不折叠会怎样」。折叠了说明「不给预算 ⇒ 压缩关掉」
// 这条假设失效了（引擎改了开关口径 / 脚本自己塞了元数据）⇒ 当场炸掉，不许把一组成分混杂的
// 跑次印成「不折叠基线」的读数。
const foldedInBaseline = results.filter(
  (r) => r.group === "A" && (r.engineCompacted === true || r.folded === true),
);
const undecidable = results.filter((r) => r.group === "A" && r.engineCompacted === null);
if (undecidable.length > 0) {
  throw new Error(
    `A 组有 ${undecidable.length} 跑**判不出**有没有被压缩过（账本读不出来）：`
    + undecidable.map((r) => `${r.scenario}${r.runId ? `/${r.runId}` : ""}`).join("、")
    + "\n「不折叠基线」的纯净性不能被「不知道」冒充。",
  );
}
if (foldedInBaseline.length > 0) {
  throw new Error(
    `A 组（不折叠基线）里有 ${foldedInBaseline.length} 跑发生了折叠：`
    + foldedInBaseline.map((r) => `${r.scenario}${r.runId ? `/${r.runId}` : ""}`).join("、")
    + "\n这条基线靠「不给预算 ⇒ 压缩总开关关掉」成立，折叠说明假设失效，读数不可用。",
  );
}

// 终端汇总直接读落盘的同一份 `summary`（**不许各算一套** —— copilot 复审 #990 第二次就是
// 「终端改了、JSON 没改」，等于存了一份掺了「没测」的分母）。
console.log(`\n汇总：`
  + `A（不给预算 ⇒ 压缩总开关关掉 = 真正的不折叠基线；超窗时由上游拒绝）`
  + ` ${summary.baseline.correct}/${summary.baseline.runs}`
  + `｜B 可测 ${summary.foldAndRecall.measured}/${summary.foldAndRecall.runs}`
  + `，可测内答对 ${summary.foldAndRecall.correct}/${summary.foldAndRecall.measured}`
  + `｜B 未测到 ${summary.notMeasured} 跑`
  + `｜B 召回 ${summary.foldAndRecall.recallCalls} 次（含未测到的跑）`);
console.log(`总量：model=${totals.model} ↑${totals.input} ↓${totals.output} 墙钟=${totals.wallMs}ms`);
writeFileSync(cli.out, JSON.stringify({ slot: slotInfo.slot.model, totals, summary, results }, null, 2));
console.log(`结果 JSON：${cli.out}`);
