import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createFileTranscriptStore, eventsPath, foldsPath, recoveryRowsPath, safeRunId, transcriptPath,
} from "../../src/store/file.js";
import { transcriptStoreContract } from "../contract/transcript-store.js";
import { makeTmp } from "../helpers/tmp.js";

async function makeTempDir() {
  return makeTmp("erix-llm-kit-file-store-");
}

// 通用行为：契约套件（每次给干净目录 = 干净 store）
transcriptStoreContract("file", async () => {
  const dir = await makeTempDir();
  return createFileTranscriptStore({ dir });
}, {
  // issue #739：同 memory store——声明内置实现提供的可选能力，删掉任一实现都会让收尾核对红。
  // issue #1255：events 通道同法声明。
  optionalCapabilities: ["runState", "runStateStatus", "rawRows", "events"],
});

// ---- 以下为 file 实现特有行为（不进契约）----

test("file: 自动创建嵌套目录", async () => {
  const root = await makeTempDir();
  const dir = join(root, "nested", "transcripts");
  try {
    const store = createFileTranscriptStore({ dir });
    await store.appendRound("run-1", {
      round: 1,
      messages: [{ role: "user", content: [{ type: "text", text: "start" }] }],
    });
    assert.deepEqual(await readdir(dir), ["run-1.jsonl"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file: runId 安全化为合法文件名", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const unsafeRunId = "../odd run?*";
    await store.appendRound(unsafeRunId, {
      round: 1,
      messages: [{ role: "assistant", content: [{ type: "text", text: "one" }] }],
    });

    const files = await readdir(root);
    assert.equal(files.length, 1);
    assert.match(files[0], /^[A-Za-z0-9._-]+\.jsonl$/);
    assert.equal((await store.load(unsafeRunId)).length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file: unsafe runId 与旧 hash 形态合法 id 隔离", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const unsafeRunId = "../constructed-collision";
    const hashedRunId = safeRunId(unsafeRunId);
    const legacyCollisionId = `run-${hashedRunId.slice("run-h-".length)}`;
    const unsafeRecord = {
      round: 1,
      messages: [{ role: "assistant", content: [{ type: "text", text: "unsafe" }] }],
    };
    const legalRecord = {
      round: 1,
      messages: [{ role: "assistant", content: [{ type: "text", text: "legal" }] }],
    };

    await store.appendRound(unsafeRunId, unsafeRecord);
    await store.appendRound(legacyCollisionId, legalRecord);

    assert.notEqual(hashedRunId, legacyCollisionId);
    assert.deepEqual(await store.load(unsafeRunId), [unsafeRecord]);
    assert.deepEqual(await store.load(legacyCollisionId), [legalRecord]);
    assert.equal((await readdir(root)).filter((name) => name.endsWith(".jsonl")).length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// issue #1232（store 审计 D3）：以 `.recovery`/`.partial`/`.folds` 结尾的 id，其主账本会撞成
// base 的侧车；`safeRunId` 现把这类 id 归入不安全 ⇒ 走哈希名，从源头消除文件级别名。
test("file#1232: 侧车后缀 id 不再与 base 撞名——base 清恢复行不删另一 run 的账本", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    // 复现：`job.partial` 的主账本原本就是 `job` 的 `.partial` 侧车 ⇒ `clearRecoveryRows("job")`
    // 会连它整本删掉（修前 rows left: 0）。
    await store.appendRound("job.partial", { round: 1, dedupKey: "k", messages: [] });
    await store.clearRecoveryRows("job");
    assert.equal((await store.load("job.partial")).length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file#1232: 四个侧车后缀都与 base 走不同路径；普通含点 id 仍不哈希", async () => {
  const root = await makeTempDir();
  try {
    // ① 四个后缀：safeRunId 不再原样，且主账本路径与「base 侧车」分开。
    //    （评审修正：侧车路径要拿真正的路径算子来比 —— 以前写成
    //    `transcriptPath(root, "job") + suffix + ".jsonl"` 得到的是 `job.jsonl.partial.jsonl`，
    //    那个式子修前修后都不相等，是恒绿的假断言。）
    //    `.partial` 那一格仍要验：issue #1250 删掉了半截正文那条通道（helper 与文件都不再存在），
    //    但哈希规则**留着** —— 存量 `<base>.partial.jsonl` 还在盘上，且摘掉后缀会让这类 id 的账本名
    //    从哈希名改回可读名（第二次路径迁移）。路径在此现拼，不再从引擎 helper 推。
    //    `.events` 是 issue #1255 新侧车：同一个坑的第四次重复，哈希规则同式。
    const legacyPartialSidecar = (dir, runId) => join(dir, `${safeRunId(runId)}.partial.jsonl`);
    const sidecarPathOf = { ".recovery": recoveryRowsPath, ".partial": legacyPartialSidecar, ".folds": foldsPath, ".events": eventsPath };
    for (const suffix of [".recovery", ".partial", ".folds", ".events"]) {
      const suffixed = `job${suffix}`;
      assert.notEqual(safeRunId(suffixed), suffixed, `${suffix} 结尾应走哈希名`);
      assert.match(safeRunId(suffixed), /^run-h-[0-9a-f]{24}$/u, `${suffix} 应产出哈希名`);
      assert.equal(safeRunId("job"), "job", "base id 仍原样");
      assert.notEqual(
        sidecarPathOf[suffix](root, "job"),
        transcriptPath(root, suffixed),
        `${suffix} 的主账本不得等于 base 的侧车`,
      );
      // 大小写变体同样不能撞（评审：不区分大小写的卷上 `job.PARTIAL.jsonl` 与 `job.partial.jsonl` 是同一文件）。
      const upper = `job${suffix.toUpperCase()}`;
      assert.notEqual(safeRunId(upper), upper, `${suffix.toUpperCase()} 结尾也要走哈希名（大小写不敏感）`);
      assert.match(safeRunId(upper), /^run-h-[0-9a-f]{24}$/u, `${suffix.toUpperCase()} 应产出哈希名`);
    }
    // ② 普通含点 id 仍按原规则：安全、原样、不哈希（否则改存量路径）。
    for (const dotted of ["a.b", "run-2.partial.7", "v1.2.3"]) {
      assert.equal(safeRunId(dotted), dotted, `${dotted} 应原样保留`);
    }
    // ③ 落盘层面再验一次：四个后缀各自与 base 的账本互不干扰。
    const store = createFileTranscriptStore({ dir: root });
    await store.appendRound("job", { round: 1, dedupKey: "b1", messages: [] });
    for (const suffix of [".recovery", ".partial", ".folds", ".events"]) {
      await store.appendRound(`job${suffix}`, { round: 1, dedupKey: "s1", messages: [] });
    }
    // `.folds`/`.events` 的隔离用真写侧车来验（评审：只写主账本验不出侧车那条路）：
    // base 写一条折叠 ⇒ 落在 `foldsPath(root, "job")`；runId `job.folds` 的主账本必须在别处。
    await store.appendFold("job", { foldId: "fold-1", cutRound: 1, cutMsgSeq: 0, fromRound: 1, rounds: 1 });
    assert.equal((await store.loadFolds("job")).length, 1, "base 折叠通道有一条");
    assert.equal((await store.loadFolds("job.folds")).length, 0, "job.folds 的折叠通道不共享 base 的侧车");
    // #1255：事件侧车同理——base 写一条事件落在 `eventsPath(root, "job")`；runId `job.events`
    // 的主账本与自己的事件容器都在别处，互不可见。
    await store.appendEvent("job", { eventKey: "cancel:t1", kind: "cancel", round: 1 });
    assert.equal((await store.loadEvents("job")).length, 1, "base 事件通道有一条");
    assert.equal((await store.loadEvents("job.events")).length, 0, "job.events 的事件容器不共享 base 的侧车");
    assert.equal((await store.load("job.events")).length, 1, "job.events 的主账本没被 base 的侧车顶掉");
    // base 清恢复行 + 清侧车，不该动到任何一个 suffixed run 的账本。
    await store.clearRecoveryRows("job");
    assert.equal((await store.load("job")).length, 1, "base 账本不动");
    assert.equal((await store.loadEvents("job")).length, 1, "base 事件侧车也不被 clearRecoveryRows 误删");
    for (const suffix of [".recovery", ".partial", ".folds", ".events"]) {
      assert.equal((await store.load(`job${suffix}`)).length, 1, `job${suffix} 账本不动`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file#1255: events 侧车——路径由 eventsPath 唯一实现、只追加、跨实例幂等、崩溃残尾可修", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const runId = "evt-run";
    // ① 命名口径：路径只由 `eventsPath`/`safeRunId` 派生；事件不碰主账本。
    assert.equal(eventsPath(root, runId), join(root, "evt-run.events.jsonl"));
    const ev = { eventKey: "cancel:t1", kind: "cancel", round: 2, payload: { extId: "t1" } };
    assert.equal(await store.appendEvent(runId, ev), true);
    assert.deepEqual(await readdir(root), ["evt-run.events.jsonl"], "只建事件侧车，不碰主账本");
    await store.appendEvent(runId, { eventKey: "governance:seed:1", kind: "governance", round: 1 });
    const lines = (await readFile(join(root, "evt-run.events.jsonl"), "utf8")).split("\n").filter((l) => l !== "");
    assert.equal(lines.length, 2, "一行一事件，只追加");
    assert.deepEqual(JSON.parse(lines[0]), ev, "落盘行逐字段等于写入形状（不注入不剥键）");
    assert.deepEqual(await store.load(runId), [], "轮记录读口零改动");

    // ② 跨实例幂等：另一个 store 实例（新缓存）扫盘重建 key 集 ⇒ 同键同 payload 仍返 false，
    //    同键异 payload 仍报冲突（缓存分文件不污染轮记录；盘上是真相源）。
    const reopened = createFileTranscriptStore({ dir: root });
    assert.equal(await reopened.appendEvent(runId, ev), false, "重开实例重放同事件 ⇒ 幂等跳过");
    await assert.rejects(
      reopened.appendEvent(runId, { ...ev, payload: { extId: "t1", reason: "异体" } }),
      (error) => error?.code === "dedup_payload_conflict" && error.key === "cancel:t1",
      "重开实例同键异 payload ⇒ 冲突，key 就是 eventKey",
    );
    // 轮记录与事件的键集互不污染：同名字符串在两份文件里各自一条，互不遮挡。
    await reopened.appendRound(runId, { round: 2, dedupKey: "cancel:t1", messages: [] });
    assert.equal((await reopened.load(runId)).length, 1, "轮记录的 dedupKey 与事件 eventKey 同名互不干扰");
    assert.equal((await reopened.loadEvents(runId)).length, 2, "事件也不被轮记录的同名键顶掉");

    // ③ 崩溃残尾：事件侧车尾半行是写盘进行中的正常形状，下一次追加前先修尾，不粘成残骸。
    await appendFile(join(root, "evt-run.events.jsonl"), `{"eventKey":"half-cut",`);
    assert.equal((await reopened.loadEvents(runId)).length, 2, "残尾不算一行");
    assert.equal(await reopened.appendEvent(runId, { eventKey: "todo-update:9", kind: "todo-update", round: 9 }), true);
    const after = await reopened.loadEvents(runId);
    assert.deepEqual(after.map((row) => row.eventKey),
      ["cancel:t1", "governance:seed:1", "todo-update:9"], "修尾后新行照常可读，旧行不被粘碎");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file#1251 评审 P2：appendRound 先固定写入快照——调用方在 await 之间改 record 的 key 不影响落盘", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const record = {
      round: 1, dedupKey: "r:msg:1:0", kind: "message", seq: 0,
      messages: [{ role: "user", content: [{ type: "text", text: "x" }] }],
    };
    const pending = store.appendRound("r", record);
    // 调用方在 await 之间改 key：修前文件介质在锁内才序列化 record ⇒ 盘上按新 key、缓存登记旧 key。
    record.dedupKey = "r:msg:1:0-MUTATED";
    await pending;
    const rows = await store.loadRawRows("r");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].dedupKey, "r:msg:1:0", "落盘的 key 必须与本次调用算出的 key 同源（快照）");
    // 缓存登记的也是原 key ⇒ 同 key 重投仍幂等（不新增第二行）
    await store.appendRound("r", {
      round: 1, dedupKey: "r:msg:1:0", kind: "message", seq: 0,
      messages: [{ role: "user", content: [{ type: "text", text: "x" }] }],
    });
    assert.equal((await store.loadRawRows("r")).length, 1, "重投同 key 不新增行");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file: load 保留无尾换行的完整记录（读不改盘：不替它补 LF）", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const record = {
      round: 1,
      messages: [{ role: "assistant", content: [{ type: "text", text: "complete" }] }],
    };
    await writeFile(join(root, "run.jsonl"), JSON.stringify(record), "utf8");

    assert.deepEqual(await store.load("run"), [record]);
    // issue #1231：读路径不再修尾 ⇒ 那根 `\n` 由**下一次写**补（原来这里钉的是「load 会把文件补上 LF」，
    // 而那是读路径在改盘：并发追加时同样的写法会把对方刚写完的行截掉）。
    assert.equal(await readFile(join(root, "run.jsonl"), "utf8"), JSON.stringify(record));
    // 正向对照：写路径照常修尾 —— 下一次追加先把缺的 LF 补上，再落新行。
    await store.appendRound("run", {
      round: 2,
      messages: [{ role: "assistant", content: [{ type: "text", text: "next" }] }],
    });
    assert.equal((await readFile(join(root, "run.jsonl"), "utf8")).endsWith("\n"), true);
    assert.equal((await store.load("run")).length, 2);
    assert.deepEqual(
      (await readdir(root)).filter((name) => name.includes(".corrupt.")), [],
      "完整 JSON 缺 LF 是补换行而不是隔离，写路径也不许多出 .corrupt.*",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file: 崩溃安全——容忍末行写一半（残段丢弃）", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const complete = {
      round: 1,
      messages: [{ role: "assistant", content: [{ type: "text", text: "complete" }] }],
    };
    await store.appendRound("run", complete);
    await appendFile(
      join(root, "run.jsonl"),
      '{"round":2,"messages":[{"role":"assistant"',
      "utf8",
    );

    assert.deepEqual(await store.load("run"), [complete]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---- issue #1231：读路径不改盘（`load()` / `loadRawRows()` 不许动盘上字节）───────────────────
// 修前 `loadRecords` 第一句是 `repairTranscriptTail(path)`：`open(path, "r+")` + 半行残段隔离成
// `.corrupt.*` + `truncate`，而追加锁 `withAppendLock` **只包写方** ⇒ 另一个进程正在追加时读一次，
// 能把**已经返回写成功**的那一行截掉（issue 正文实测：4 MB 行 29/200 丢、512 KB 12/200）。
// 修法：修尾只留在持锁的写路径，读侧对「半行残段」与「非对象尾行」一律跳过。
// 三条判据各钉一刀：字节不变（现场）、垃圾行（读口径的新代价）、并发丢行（真正的病）。

test("file#1231: load/loadRawRows 不改盘——尾部半行残段逐字不变，也不隔离出 .corrupt.*", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const path = join(root, "run.jsonl");
    // issue 正文里那条确定性复现：一条完整行 + 一条被切断的尾行（正是并发追加时的现场）
    const contents = '{"round":1,"messages":[]}\n{"round":2,"mess';
    await writeFile(path, contents, "utf8");
    const before = await readFile(path);

    assert.deepEqual(await store.load("run"), [{ round: 1, messages: [] }],
      "完整行照旧读出，残段不算一条记录");
    assert.deepEqual(await store.loadRawRows("run"), [{ round: 1, messages: [] }],
      "两个读口同一条读路径，口径必须一致");

    assert.equal(Buffer.compare(await readFile(path), before), 0,
      "读把盘改了 ⇒ 读路径还在修尾：并发追加时这一刀会截掉对方已写成功的行");
    assert.deepEqual((await readdir(root)).filter((name) => name.includes(".corrupt.")), [],
      "读不许隔离出 .corrupt.*（它现在只由下一次**写**产生）");

    // 正向对照：修尾没被删掉，只是收回到持锁的写路径 —— 下一次 append 才隔离那段残骸。
    await store.appendRound("run", { round: 2, messages: [{ role: "user", content: [] }] });
    const quarantined = (await readdir(root)).filter((name) => name.startsWith("run.jsonl.corrupt."));
    assert.equal(quarantined.length, 1, "残段应在下一次写时被隔离");
    assert.equal(await readFile(join(root, quarantined[0]), "utf8"), '{"round":2,"mess');
    assert.deepEqual((await store.load("run")).map((record) => record.round), [1, 2],
      "隔离后新行照常落账（读不改盘不得把写侧的修复一并拆掉）");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** `[那一行的名字, 那一行的字面文本]`：全都 `JSON.parse` 得出来，但都不是记录（`record.messages` 取不到）。 */
const NON_OBJECT_ROWS = [
  ["null", "null"],
  ["空数组", "[]"],
  ["字符串标量", '"str"'],
  ["数字标量", "42"],
];

test("file#1231: 读跳过非对象行（null/数组/标量）——不进返回值、不抛、也不改盘", async () => {
  const root = await makeTempDir();
  try {
    const complete = { round: 1, messages: [] };
    for (const [label, row] of NON_OBJECT_ROWS) {
      // 两种形状都得跳：无尾换行（修前被隔离）与带尾换行（修前会被当一条记录返回）
      for (const [shape, suffix] of [["无尾换行", ""], ["带尾换行", "\n"]]) {
        const dir = join(root, `${label}-${suffix === "" ? "no-lf" : "lf"}`);
        const store = createFileTranscriptStore({ dir });
        const path = join(dir, "run.jsonl");
        await mkdir(dir, { recursive: true }); // 读侧不建目录（本用例要的正是「读不碰盘」）
        await writeFile(path, `${JSON.stringify(complete)}\n${row}${suffix}`, "utf8");
        const before = await readFile(path);

        assert.deepEqual(await store.load("run"), [complete], `${label}(${shape})：不该进 load()`);
        assert.deepEqual(await store.loadRawRows("run"), [complete], `${label}(${shape})：不该进 loadRawRows()`);
        assert.equal(Buffer.compare(await readFile(path), before), 0, `${label}(${shape})：读不许改盘`);
        assert.deepEqual((await readdir(dir)).filter((name) => name.includes(".corrupt.")), [],
          `${label}(${shape})：读不许隔离`);
      }
    }
    // 反向证：垃圾行只被跳过，**不是「读到它就停」**——它后面的好行一行不少
    const midDir = join(root, "mid-file");
    await mkdir(midDir, { recursive: true });
    await writeFile(
      join(midDir, "run.jsonl"),
      `${JSON.stringify(complete)}\nnull\n${JSON.stringify({ round: 2, messages: [] })}\n`,
      "utf8",
    );
    assert.deepEqual(
      (await createFileTranscriptStore({ dir: midDir }).load("run")).map((record) => record.round),
      [1, 2], "中间那行 null 被跳过，后面的 round 2 仍读得到",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file#1231: 另一个写者正在追加时读一次——它补完的那一行不丢（修前拼不回来）", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const path = join(root, "run.jsonl");
    await store.appendRound("run", { round: 1, messages: [] });
    // 写者（另一个进程，本实例的追加锁管不到它）写到一半：前半段已在文件里
    await appendFile(path, '{"round":2,"messages":[{"role":"user","content":"hi', "utf8");

    await store.load("run"); // 修前：这一句 `truncate` 回上一个换行，写者那半行当场消失

    // 写者把剩下那半段写完（`appendFile` = `O_APPEND`，接在**当前**文件尾）
    await appendFile(path, '"}]}\n', "utf8");

    assert.deepEqual((await store.load("run")).map((record) => record.round), [1, 2],
      "读动过盘 ⇒ 补完的半行落在被截断的位置上，那一行再也拼不回来（就是 issue 里那个丢行）");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file#1231: 非对象行不占去重键——先 load() 与不先 load() 的追加判定必须一致", async () => {
  // 评审 finding（P2）：`loadRecords` 只把对象行灌进 dedup 缓存，而冷扫描 `dedupKeysFor` 把任意非 null
  // JSON 值都算一个键（`recordKey(runId, [])` 的兜底是 `run:round:undefined`）⇒ 同一本账本的幂等判定
  // 取决于「之前有没有调过 load()」。现在所有读侧统一走 `isRecordShaped`：非对象行不是记录、也不占键。
  const root = await makeTempDir();
  try {
    for (const [label, warmCache] of [["冷缓存（不先 load）", false], ["先 load 暖缓存", true]]) {
      const dir = join(root, warmCache ? "warm" : "cold");
      await mkdir(dir, { recursive: true });
      const path = join(dir, "run.jsonl");
      await writeFile(path, "[]\n", "utf8"); // 非对象行：不是记录
      const store = createFileTranscriptStore({ dir });
      if (warmCache) await store.load("run");

      // 这一条的 key 恰好等于 `recordKey(runId, [])` 的兜底值 `run:round:undefined`
      await store.appendRound("run", { round: 1, roundKey: "run:round:undefined", messages: [] });

      const records = await store.load("run");
      assert.equal(records.length, 1, `${label}：非对象行不该占键，追加必须落账`);
      assert.equal(records[0].roundKey, "run:round:undefined", `${label}：落的是那条合法记录`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file: markRunState 使用临时文件原子替换", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    await store.markRunState("run", "running");
    await store.markRunState("run", "succeeded");

    assert.equal(await store.loadRunStateStatus("run"), "succeeded");
    assert.deepEqual(await readdir(root), ["run.status.json"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file: loadRunStateStatus 解构调用可回落旧快照", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    await writeFile(
      join(root, "status-run.state.json"),
      JSON.stringify({ runId: "status-run", state: "succeeded" }),
      "utf8",
    );
    const { loadRunStateStatus } = store;

    assert.equal(await loadRunStateStatus("status-run"), "succeeded");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file: loadRunStateStatus 回落旧内嵌终态且 loadRunState 原样透传", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const legacy = {
      runId: "legacy-run",
      state: "failed",
      stateVersion: 2,
      deterministic: { rounds: 3 },
    };
    await writeFile(join(root, "legacy-run.state.json"), JSON.stringify(legacy), "utf8");

    assert.equal(await store.loadRunStateStatus("legacy-run"), "failed");
    assert.deepEqual(await store.loadRunState("legacy-run"), legacy);
    assert.deepEqual(await readdir(root), ["legacy-run.state.json"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file: 损坏的 run-state status 文件抛出含 runId 的错误", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    await writeFile(join(root, "corrupt-status-run.status.json"), "{not-json", "utf8");

    await assert.rejects(
      store.loadRunStateStatus("corrupt-status-run"),
      (error) => {
        assert.match(error.message, /corrupt/);
        assert.match(error.message, /runId=corrupt-status-run/);
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file: 畸形的 run-state status 文件抛错且不回落旧内嵌终态", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    await writeFile(join(root, "malformed-status-run.status.json"), "{}", "utf8");
    await writeFile(
      join(root, "malformed-status-run.state.json"),
      JSON.stringify({ runId: "malformed-status-run", state: "failed" }),
      "utf8",
    );

    await assert.rejects(
      store.loadRunStateStatus("malformed-status-run"),
      (error) => {
        assert.match(error.message, /malformed/);
        assert.match(error.message, /runId=malformed-status-run/);
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file: saveRunState 不把旧快照中的内嵌终态续写到新快照", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    await writeFile(
      join(root, "legacy-run.state.json"),
      JSON.stringify({
        runId: "legacy-run",
        state: "failed",
        stateVersion: 1,
      }),
      "utf8",
    );

    await store.saveRunState("legacy-run", { stateVersion: 2 });

    const snapshot = await store.loadRunState("legacy-run");
    assert.equal(Object.hasOwn(snapshot, "state"), false);
    assert.equal(snapshot.stateVersion, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file: 损坏 run state 返回显式 state_unavailable", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    await writeFile(join(root, "run.state.json"), "{not-json", "utf8");
    const state = await store.loadRunState("run");
    assert.equal(state.stateStatus, "state_unavailable");
    assert.equal(state.stateError, "corrupt");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---- issue #1233（store 审计 D4）：损坏的 `state.json` 不许卡死 run ----
// 读侧容忍早已有上面那条钉着；这组钉的是**写侧同口径**：旧值读不出时 saveRunState 从
// 「每次必抛（续跑永远 persistence_failed）」收窄成「隔离旧档 + 按空对象合并继续写」。

test("file#1233: saveRunState 遇损坏旧值不再抛——旧档隔离 .corrupt.*，按空对象合并继续写", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    await writeFile(join(root, "d4-run.state.json"), "{bad", "utf8");

    // 修前：这里直接 threw SyntaxError，且该 run 之后**每次** saveRunState 都抛。
    await store.saveRunState("d4-run", { stateVersion: 7, deterministic: { budget: { maxRounds: 3 } } });

    // 旧坏档被改名隔离存档（不是原地覆盖丢证据）：原文逐字还在 `.corrupt.*` 里。
    const quarantined = (await readdir(root)).filter((name) => name.startsWith("d4-run.state.json.corrupt."));
    assert.equal(quarantined.length, 1);
    assert.equal(await readFile(join(root, quarantined[0]), "utf8"), "{bad");

    // 新值真的落盘、之后能读回；坏档里的内容不再参与合并（按空对象）。
    const snapshot = await store.loadRunState("d4-run");
    assert.equal(snapshot.stateVersion, 7);
    assert.equal(snapshot.deterministic.budget.maxRounds, 3);
    assert.equal(snapshot.runId, "d4-run");

    // 恢复后的下一次保存走正常路径：文件已合法，不再产生第二份 .corrupt.*，且照旧读得到。
    await store.saveRunState("d4-run", { stateVersion: 8 });
    assert.equal((await readdir(root)).filter((name) => name.includes(".corrupt.")).length, 1);
    assert.equal((await store.loadRunState("d4-run")).stateVersion, 8);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file#1233: 坏档读不出 ⇒ 一次性配额保守按「已用过」落盘（宁可白扣，不给无界成本）", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    await writeFile(join(root, "quota-run.state.json"), "{bad", "utf8");

    await store.saveRunState("quota-run", { stateVersion: 1 });
    const snapshot = await store.loadRunState("quota-run");
    // #386 guard 补跑 与 #930 超窗自恢复 两条跨 resume 成本闸：旧值读不出时按 used=true 写，
    // 下一次续跑读法（`deterministic.guardExtension?.used === true`）不会再白领一份。
    assert.equal(snapshot.deterministic.guardExtension.used, true);
    assert.equal(snapshot.deterministic.contextWindowRecovery.used, true);
    // 只塞这两条配额键，snapshot 其余部分不被顺手加工。
    assert.equal(snapshot.stateVersion, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file#1233 评审 P2：发布前崩溃不许把损坏档变成 ENOENT——隔离是复制，保守关门不失效", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    await writeFile(join(root, "win-run.state.json"), "{bad", "utf8");

    // 模拟「隔离之后、新状态发布之前」的失败：让本次保存序列化不出来（循环引用 ⇒ JSON 抛错），
    // 于是 writeFile/rename 都没发生。旧实现（先改名隔离）此刻目标已是 ENOENT ⇒ 下一次保存把
    // 损坏档当全新 run，一次性配额被重新开放。
    const cyclic = { stateVersion: 1 };
    cyclic.self = cyclic;
    await assert.rejects(store.saveRunState("win-run", cyclic));

    assert.equal(await readFile(join(root, "win-run.state.json"), "utf8"), "{bad",
      "发布没发生 ⇒ 目标仍是那份坏 JSON（不是 ENOENT）");

    // 下一次正常保存：仍必须走损坏分支 ⇒ 两条一次性配额保守按 used 落盘。
    await store.saveRunState("win-run", { stateVersion: 2 });
    const snapshot = await store.loadRunState("win-run");
    assert.equal(snapshot.deterministic.guardExtension.used, true);
    assert.equal(snapshot.deterministic.contextWindowRecovery.used, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file#1233 评审 P3：隔离档逐字节存档——非法 UTF-8 字节不许被 U+FFFD 顶掉", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    // 非法 UTF-8：0xff 0xfe 解码会变 U+FFFD（EF BF BD）⇒ 按字符串读写的实现会把隔离档写坏。
    const brokenBytes = Buffer.from([0x7b, 0xff, 0xfe, 0x7d]);
    await writeFile(join(root, "bytes-run.state.json"), brokenBytes);

    await store.saveRunState("bytes-run", { stateVersion: 1 });

    const quarantined = (await readdir(root)).filter((name) => name.startsWith("bytes-run.state.json.corrupt."));
    assert.equal(quarantined.length, 1);
    const archived = await readFile(join(root, quarantined[0]));
    assert.deepEqual([...archived], [...brokenBytes], "隔离档必须是原文件的精确字节副本");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file#1233: 正常路径形状逐字不变——不在场不塞配额键，好档照旧参与合并", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });

    // 全新 run（ENOENT）：不虚构 guardExtension / contextWindowRecovery，也不隔离出文件。
    await store.saveRunState("fresh-run", { stateVersion: 1 });
    const fresh = await store.loadRunState("fresh-run");
    assert.equal(Object.hasOwn(fresh, "deterministic"), false);
    assert.deepEqual((await readdir(root)).filter((name) => name.includes(".corrupt.")), []);

    // 旧档合法：浅合并语义不变（snapshot 没带的键保留），也没被隔离。
    await store.saveRunState("merge-run", { stateVersion: 1, deterministic: { board: "旧白板" } });
    await store.saveRunState("merge-run", { stateVersion: 2 });
    const merged = await store.loadRunState("merge-run");
    assert.equal(merged.stateVersion, 2);
    assert.equal(merged.deterministic.board, "旧白板");
    assert.equal(merged.deterministic.guardExtension, undefined);
    assert.equal((await readdir(root)).filter((name) => name.includes(".corrupt.")).length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file#1233: 真 I/O 错误（非 ENOENT / 非 SyntaxError）照旧抛——隔离只认坏 JSON", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    // 用目录占住 state 路径：readFile 得 EISDIR——既不是缺席也不是坏 JSON，必须原样抛。
    await mkdir(join(root, "eio-run.state.json"));
    await assert.rejects(
      store.saveRunState("eio-run", { stateVersion: 1 }),
      (error) => {
        assert.equal(error?.code, "EISDIR");
        return true;
      },
    );
    // 没被隔离、没被覆盖、不留 tmp 垃圾：目录原样在位。
    assert.deepEqual((await readdir(root)).filter((name) => name.includes(".corrupt.")), []);
    assert.deepEqual((await readdir(root)).filter((name) => name.includes(".tmp")), []);
    assert.ok((await readdir(root)).includes("eio-run.state.json"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file: appendRound 修复并隔离无换行结尾的损坏残行", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const complete = {
      round: 1,
      messages: [{ role: "assistant", content: [{ type: "text", text: "complete" }] }],
    };
    const appended = {
      round: 2,
      messages: [{ role: "assistant", content: [{ type: "text", text: "appended" }] }],
    };
    await store.appendRound("run", complete);
    await appendFile(join(root, "run.jsonl"), '{"round":2,"messages":[', "utf8");

    await store.appendRound("run", appended);

    assert.deepEqual(await store.load("run"), [complete, appended]);
    const transcript = await readFile(join(root, "run.jsonl"), "utf8");
    assert.doesNotMatch(transcript, /\{"round":2,"messages":\[$/);
    assert.equal(transcript.endsWith("\n"), true);
    const quarantined = (await readdir(root))
      .filter((name) => name.startsWith("run.jsonl.corrupt."));
    assert.equal(quarantined.length, 1);
    assert.equal(
      await readFile(join(root, quarantined[0]), "utf8"),
      '{"round":2,"messages":[',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file: appendRound 补完整 JSON 缺末尾换行的尾部（不隔离不丢弃）", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const complete = {
      round: 1,
      messages: [{ role: "assistant", content: [{ type: "text", text: "complete" }] }],
    };
    const appended = {
      round: 2,
      messages: [{ role: "assistant", content: [{ type: "text", text: "appended" }] }],
    };
    // 完整 JSON 记录但缺末尾 \n（syscall 截断在 LF 前）——应补 \n，不应当残段隔离
    await writeFile(
      join(root, "run.jsonl"),
      `${JSON.stringify(complete)}\n${JSON.stringify({ round: 99, messages: [] })}`,
    );

    await store.appendRound("run", appended);

    assert.deepEqual(await store.load("run"), [complete, { round: 99, messages: [] }, appended]);
    const transcript = await readFile(join(root, "run.jsonl"), "utf8");
    assert.equal(transcript.endsWith("\n"), true);
    const quarantined = (await readdir(root))
      .filter((name) => name.startsWith("run.jsonl.corrupt."));
    assert.equal(quarantined.length, 0, "完整 JSON 尾部不应被隔离");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file: appendRound 隔离非对象 JSON 尾部（null/数组/标量——resume 会崩）", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const complete = {
      round: 1,
      messages: [{ role: "assistant", content: [{ type: "text", text: "complete" }] }],
    };
    // 非对象 JSON 尾部（如 null）——不是合法 RoundRecord，resume 访问 record.messages 会崩 → 应隔离
    await writeFile(
      join(root, "run.jsonl"),
      `${JSON.stringify(complete)}\nnull`,
    );

    const appended = {
      round: 2,
      messages: [{ role: "assistant", content: [{ type: "text", text: "appended" }] }],
    };
    await store.appendRound("run", appended);

    assert.deepEqual(await store.load("run"), [complete, appended]);
    const quarantined = (await readdir(root))
      .filter((name) => name.startsWith("run.jsonl.corrupt."));
    assert.equal(quarantined.length, 1, "非对象尾部应被隔离");
    assert.equal(await readFile(join(root, quarantined[0]), "utf8"), "null");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file: appendRound 无 LF 尾部同 key 不重复写入（幂等）", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const record = {
      round: 5,
      messages: [{ role: "assistant", content: [{ type: "text", text: "payload" }] }],
    };
    // 文件尾部是完整同 key 记录但缺末尾 \n（上次崩溃残留）
    await writeFile(join(root, "run.jsonl"), JSON.stringify(record));

    await store.appendRound("run", record);

    // 修复补 \n 后 dedup 应发现同 key → 不重复写入
    const loaded = await store.load("run");
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].round, 5);
    const transcript = await readFile(join(root, "run.jsonl"), "utf8");
    assert.equal((transcript.match(/"round":5/g) ?? []).length, 1, "不应重复写入同 round");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file: appendRound 按 dedupKey 幂等，同 payload 重放不重复写入", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const record = {
      round: 3,
      dedupKey: "run:round:3",
      messages: [{ role: "assistant", content: [{ type: "text", text: "once" }] }],
    };
    await store.appendRound("run", record);
    // issue #326 事实①：同 key 的幂等重放只覆盖**同 payload**（这里连字段顺序都换了，
    // 仍不得判冲突）；旧用例拿异 payload 当幂等样本，钉的是被修掉的静默丢弃。
    await store.appendRound("run", {
      messages: record.messages,
      dedupKey: record.dedupKey,
      round: record.round,
    });

    assert.deepEqual(await store.load("run"), [record]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file: appendRound 同 dedupKey 异 payload 明确报冲突（不覆盖、不静默丢、不落新行）", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const record = {
      round: 3,
      dedupKey: "run:round:3",
      messages: [{ role: "assistant", content: [{ type: "text", text: "once" }] }],
    };
    await store.appendRound("run", record);

    await assert.rejects(
      store.appendRound("run", {
        ...record,
        messages: [{ role: "assistant", content: [{ type: "text", text: "different" }] }],
      }),
      (error) => error.code === "dedup_payload_conflict"
        && error.key === "run:round:3"
        && /^sha256:[0-9a-f]{24}$/u.test(error.existingFingerprint)
        && /^sha256:[0-9a-f]{24}$/u.test(error.incomingFingerprint)
        && error.existingFingerprint !== error.incomingFingerprint
        && error.differingFields.includes("messages"),
    );

    // 既没覆盖也没丢弃：盘上仍是那一条，且冲突后同 payload 重放照常幂等
    assert.deepEqual(await store.load("run"), [record]);
    const transcript = await readFile(join(root, "run.jsonl"), "utf8");
    assert.equal(transcript.trim().split("\n").length, 1, "冲突那次不得往 journal 里落新行");
    await store.appendRound("run", { ...record });
    assert.deepEqual(await store.load("run"), [record]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file: appendRound 遇中间损坏行抛错不追加（fail-closed）", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const good = {
      round: 1,
      messages: [{ role: "assistant", content: [{ type: "text", text: "good" }] }],
    };
    const appended = {
      round: 2,
      messages: [{ role: "assistant", content: [{ type: "text", text: "appended" }] }],
    };
    // 中间行损坏（非尾部——尾部已 \n 结尾，repair 不处理中间行）
    await writeFile(
      join(root, "run.jsonl"),
      `${JSON.stringify(good)}\n{"round":2,"messages":[broken\n`,
    );

    await assert.rejects(
      store.appendRound("run", appended),
      /malformed line/,
    );
    // 未追加——文件保持原样
    const transcript = await readFile(join(root, "run.jsonl"), "utf8");
    assert.equal(transcript.includes("appended"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// 载体已退役（#838 S2），#735 写侧字段格及上述六格随之退役。

// ---- issue #160：进程内 dedup key 缓存（(size,mtimeMs) 失效校验）特有行为 ----

test("file#160: 缓存预热后幂等仍成立（同 key 二次 append 仍只 1 条）", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const record = { round: 1, dedupKey: "run:input:m1", messages: [] };
    await store.appendRound("run", record);
    // load 顺手填充缓存（issue #160 设计点 1），二次 append 走缓存命中路径
    await store.load("run");
    await store.appendRound("run", { ...record });
    assert.deepEqual(await store.load("run"), [record]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file#160+#326: 缓存命中路径上也报冲突（正文取盘上那份，不是缓存副本）", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const record = { round: 1, dedupKey: "run:input:m1", messages: [] };
    await store.appendRound("run", record);
    await store.load("run"); // 预热：下一次同 key append 走缓存命中路径
    // 盘上那份被外部改写成正文不同的版本——冲突判定必须拿盘上内容比，而不是拿缓存里的旧值
    await writeFile(
      join(root, "run.jsonl"),
      `${JSON.stringify({ ...record, messages: [{ role: "user", content: [] }] })}\n`,
      "utf8",
    );
    await assert.rejects(store.appendRound("run", record), /dedup conflict/u);
    assert.equal(errorLineCount(await readFile(join(root, "run.jsonl"), "utf8")), 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function errorLineCount(text) {
  return text.trim().split("\n").length;
}

test("file#160: 跨实例写靠 (size,mtimeMs) 失效检测兜底（同 key no-op、新 key 正常落）", async () => {
  const root = await makeTempDir();
  try {
    const storeB = createFileTranscriptStore({ dir: root });
    const x = { round: 1, dedupKey: "run:input:x", messages: [] };
    await storeB.appendRound("run", x); // B 先建缓存（stamp s1）
    const storeA = createFileTranscriptStore({ dir: root });
    const y = { round: 2, dedupKey: "run:input:y", messages: [] };
    await storeA.appendRound("run", y); // A 追加 → 文件戳变化
    await storeB.appendRound("run", x); // B 缓存已过期 → 必须靠戳失效重建 → no-op
    const z = { round: 3, dedupKey: "run:input:z", messages: [] };
    await storeB.appendRound("run", z); // 新 key 正常写入
    assert.deepEqual(await storeB.load("run"), [x, y, z]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file#160: 外部进程直接改文件后，append 已存在 key 为 no-op（缓存重建）", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const x = { round: 1, dedupKey: "run:input:x", messages: [] };
    await store.appendRound("run", x);
    await store.load("run"); // 预热缓存
    // 模拟另一进程直接追加 y 行（fs 直写，store 不知情）
    const y = { round: 2, dedupKey: "run:input:y", messages: [] };
    await appendFile(join(root, "run.jsonl"), `${JSON.stringify(y)}\n`, "utf8");
    await store.appendRound("run", x); // x 已在文件里 → 缓存重建后必须判为 no-op
    await store.appendRound("run", y); // y 同理
    const transcript = await readFile(join(root, "run.jsonl"), "utf8");
    assert.equal(transcript.trim().split("\n").length, 2, "外部写入后重复 append 不得重复落行");
    assert.deepEqual(await store.load("run"), [x, y]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file#160: 修复尾部路径不污染缓存（隔离/补 LF 后幂等仍成立）", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const x = { round: 1, dedupKey: "run:input:x", messages: [] };
    await store.appendRound("run", x);
    await store.load("run"); // 预热缓存
    // 崩溃残留：完整 JSON 缺末尾 LF（repair 应补 \n），且是缓存里没有的新 key y
    const y = { round: 2, dedupKey: "run:input:y", messages: [] };
    await appendFile(join(root, "run.jsonl"), JSON.stringify(y), "utf8");
    await store.appendRound("run", y); // repair 补 \n 后：y 已在文件 → no-op（修复不得骗过缓存）
    // 再隔离半行残段：截断后 append 新 key 正常，且同 key 重放仍 no-op
    await appendFile(join(root, "run.jsonl"), '{"round":3,"messages":[', "utf8");
    const z = { round: 4, dedupKey: "run:input:z", messages: [] };
    await store.appendRound("run", z); // repair 截断残段后 z 正常写入
    await store.appendRound("run", z); // 缓存已刷新 → no-op
    await store.appendRound("run", x); // 旧 key 重放 → no-op（缓存含 x/y/z 全集）
    assert.deepEqual(await store.load("run"), [x, y, z]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file#160: 中间损坏行抛错不落脏缓存（fail-closed 不回归，恢复后幂等正常）", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const x = { round: 1, dedupKey: "run:input:x", messages: [] };
    await store.appendRound("run", x);
    await store.load("run"); // 预热缓存（戳 s1）
    // 外部写入一个含中间损坏行的文件（戳变化 → 触发流式重建 → 必须抛错）
    await writeFile(
      join(root, "run.jsonl"),
      `${JSON.stringify(x)}\n{"round":2,"messages":[broken\n`,
      "utf8",
    );
    const y = { round: 2, dedupKey: "run:input:y", messages: [] };
    await assert.rejects(store.appendRound("run", y), /malformed line/);
    // 恢复：外部写回干净文件（含外部写入的 y）。缓存不得是抛错前的脏数据
    await writeFile(join(root, "run.jsonl"), `${JSON.stringify(x)}\n${JSON.stringify(y)}\n`, "utf8");
    await store.appendRound("run", y); // 必须靠重建发现 y → no-op
    assert.deepEqual(await store.load("run"), [x, y]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("file#160: 空 store 首次 append 走空集快速路径，随后同 key 重放 no-op", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    const x = { round: 0, dedupKey: "run:input:x", messages: [] };
    await store.appendRound("run", x);
    await store.appendRound("run", x);
    assert.deepEqual(await store.load("run"), [x]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---- issue #811：写侧轮号守卫（`round` 不是安全整数 ⇒ `TypeError`，连文件都不建）──────────────
// 与 `test/store/memory.test.js` 同一条判据、各钉一份：守卫的**实现**共用
// （`src/store/transcript-dedup.js#assertSafeRound`），但守卫**装在哪**是各自对外的写入口。
// file 版多钉两格介质事实：守卫跑在拿锁与建目录**之前** ⇒ 一次被拒的写不留空目录、不留空文件、
// 也不进该 runId 的追加锁队列（否则宿主按「有文件」判断有没有写过，会被一次失败的写骗到）。
// 类型是契约的一部分：宿主只把 `TypeError` 映射成 4xx，其它异常一律 5xx。

/** `[现场, 那一行的 round 写法, 错误信息里必须出现的「收到的值与类型」]`。 */
const UNSAFE_ROUNDS = [
  ["驱动把整型列返回成字符串", "2", '"2" (string)'],
  ["小数轮号", 2.5, "2.5 (number)"],
  ["null", null, "null"],
  ["压根没有 `round` 键", undefined, "undefined (the row carries no `round` key at all)"],
];

test("file: 非安全整数的 round 当场拒收（TypeError，点名入口/哪一行/收到的值与类型，且不留文件）", async () => {
  const root = await makeTempDir();
  try {
    const store = createFileTranscriptStore({ dir: root });
    for (const [label, round, expected] of UNSAFE_ROUNDS) {
      const record = round === undefined
        ? { dedupKey: "run-1:absent", messages: [] }
        : { dedupKey: `run-1:${String(round)}`, round, messages: [] };
      await assert.rejects(
        () => store.appendRound("run-1", record),
        (error) => {
          assert.ok(error instanceof TypeError, `${label}：必须 TypeError（宿主据此映射 4xx），实得 ${String(error)}`);
          assert.match(error.message, /^appendRound: /u, `${label}：必须点名入口，实得 ${error?.message}`);
          assert.match(error.message, /run-1:(absent|2|2\.5|null)/u,
            `${label}：必须点名是哪一行（dedupKey），实得 ${error?.message}`);
          assert.ok(error.message.includes(expected),
            `${label}：必须点名收到的值与类型「${expected}」，实得 ${error?.message}`);
          assert.match(error.message, /not a safe integer/u, `${label}：实得 ${error?.message}`);
          return true;
        },
        `${label} 必须被当场拒掉`,
      );
      // 介质事实：被拒的写不建目录里的任何文件（读起来仍是「没写过」）。
      assert.deepEqual(await readdir(root), [], `${label}：被拒之后目录里不许多出文件`);
      // 同一份判据也装在恢复行通道上（恢复行的事件键含轮号）。
      await assert.rejects(
        () => store.appendRecoveryRow("run-1", { dedupKey: "r-1", round: "3", kind: "recovery" }),
        (error) => error instanceof TypeError && /^appendRecoveryRow: /u.test(error.message),
        "appendRecoveryRow 同样拒非整数轮号",
      );
      assert.deepEqual(await store.listRecoveryRows("run-1"), [], "被拒的恢复行也不留");
      assert.deepEqual(await readdir(root), [], "恢复行那一写同样不留文件");
      // 事件通道（#1255）：round 在场则同判据；守卫同样跑在拿锁与建目录之前，不留空文件。
      await assert.rejects(
        () => store.appendEvent("run-1", { eventKey: "cancel:t1", kind: "cancel", round: "3" }),
        (error) => error instanceof TypeError && /^appendEvent: /u.test(error.message),
        "appendEvent 同样拒非整数轮号（round 在场时）",
      );
      assert.deepEqual(await readdir(root), [], "被拒的事件写同样不建任何文件（含事件侧车）");
    }
    // 正向对照：合法轮号照写（守卫只挡不可用的值，不改变任何合法写）。
    await store.appendRound("run-1", { round: 0, dedupKey: "run-1:zero", messages: [] });
    await store.appendRound("run-1", { round: Number.MAX_SAFE_INTEGER, dedupKey: "run-1:max", messages: [] });
    assert.equal((await store.load("run-1")).length, 2, "round=0 与最大安全整数都是合法写");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
