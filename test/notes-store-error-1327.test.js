// @ts-check
// issue #1327（P2）：store 抛出的错误文本不得把宿主绝对路径原样回给模型。
//
// 症状：`return invalid(key, error?.message ?? String(error))` 直接回显 store 的原始文案，
// 而 `src/store/notes.js` 的 `NotesStoreError` 文案里嵌着绝对路径
// （`拒绝使用符号链接目录：/home/<user>/.erix/notes/run/<id>`）⇒ 宿主的目录布局、用户名与磁盘
// 结构泄进模型上下文，且同一事实的文案随宿主而变。
//
// 修法：回「错误码 + 路径打码后的文案」——码取 `NotesStoreError.code`（无码 ⇒ `store_error`），
// 绝对路径（含 homedir / cwd）一律换成 `<path>`。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { note_forget, note_list, note_read, note_take } from "../src/tools/notes.js";
import { NotesStoreError } from "../src/store/notes.js";

/** @param {(dir: string) => Promise<void>} fn */
async function withDirectory(fn) {
  const directory = await mkdtemp(path.join(tmpdir(), "erix-notes-1327-"));
  try {
    await fn(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** 六方法齐全、指定方法抛错的假 store（其余方法返回无害值）。 */
function throwingStore(failOn, error) {
  const noop = async () => null;
  const store = {
    write: noop, read: noop, list: async () => [], complete: noop, revoke: noop, purge: noop,
  };
  store[failOn] = async () => {
    throw error;
  };
  return store;
}

/** @param {string} directory @param {any} notesStore */
const scopeOf = (directory, notesStore) => ({ runId: "run-1327", notesDir: directory, notesStore });

test("#1327 NotesStoreError 的 reason：回错误码、宿主绝对路径被打码", async () => {
  await withDirectory(async (directory) => {
    const leaked = "/home/alice/.erix/notes/run/run-1327";
    const store = throwingStore("read", new NotesStoreError(`拒绝使用符号链接目录：${leaked}`, "unsafe_path"));
    const parsed = JSON.parse(await note_read({
      key: "k",
      __erix: scopeOf(directory, store),
    }));
    assert.equal(parsed.status, "invalid");
    assert.match(parsed.reason, /^unsafe_path：/u, "reason 以错误码开头（机器可判）");
    assert.ok(!parsed.reason.includes("/home/alice"), `宿主绝对路径不得进模型可见结果：${parsed.reason}`);
    assert.ok(!parsed.reason.includes(leaked), `原始路径片段整段消失：${parsed.reason}`);
    assert.ok(parsed.reason.includes("<path>"), "打码后仍有可读占位");
    assert.ok(parsed.reason.includes("符号链接"), "可读的那半句要留住");
  });
});

test("#1327 无 code 的宿主 store 错误 ⇒ store_error 前缀，路径同样打码", async () => {
  await withDirectory(async (directory) => {
    const store = throwingStore("list", new Error(`读不到 ${path.join(homedir(), "secrets")}`));
    const parsed = JSON.parse(await note_list({ __erix: scopeOf(directory, store) }));
    assert.equal(parsed.status, "invalid");
    assert.match(parsed.reason, /^store_error：/u);
    assert.ok(!parsed.reason.includes(homedir()), `homedir 不得泄漏：${parsed.reason}`);
  });
});

test("#1327 写侧（note_take）与撤销侧（note_forget）同口径", async () => {
  await withDirectory(async (directory) => {
    const leaked = "/srv/host-notes/run/x";
    const writeStore = throwingStore("write", new NotesStoreError(`笔记路径不是目录：${leaked}`, "unsafe_path"));
    // read 先跑（返回 null ⇒ 当作新记录），write 才抛。
    const taken = JSON.parse(await note_take({
      key: "k",
      content: "v",
      __erix: scopeOf(directory, { ...writeStore, read: async () => null }),
    }));
    assert.equal(taken.status, "invalid");
    assert.match(taken.reason, /^unsafe_path：/u);
    assert.ok(!taken.reason.includes("/srv/host-notes"), `写侧也不泄漏：${taken.reason}`);

    const revokeStore = throwingStore("revoke", new NotesStoreError(`落盘失败：${leaked}`, "io_error"));
    const readOk = async () => ({
      key: "k",
      scope: "run",
      scopeRef: "run-1327",
      current: { content: "v", ts: "2026-01-01T00:00:00.000Z" },
      superseded: [],
      folded: 0,
      pinned: false,
      tags: [],
      state: "active",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    });
    const forgot = JSON.parse(await note_forget({
      key: "k",
      __erix: scopeOf(directory, { ...revokeStore, read: readOk }),
    }));
    assert.equal(forgot.status, "invalid");
    assert.match(forgot.reason, /^io_error：/u);
    assert.ok(!forgot.reason.includes("/srv/host-notes"), `撤销侧也不泄漏：${forgot.reason}`);
  });
});

// issue #1327 复审（major）：上一格只钉住了**带码的** `NotesStoreError`。旧写法在写入路径上只按
// `error?.name === "NotesStoreError"` 分流，其余错误 `throw error` 原样上抛 ⇒ 工具执行层
// （`src/loop/run-snapshot-executor.js`）把 `error.message` 放进**模型可见结果**，于是 store 抛的普通
// `Error`（文案里嵌着宿主绝对路径）照样泄路径。现在写入路径上任何 store 错误都走 `storeErrorReason`。
test("#1327 写侧普通 Error（非 NotesStoreError）：不泄漏宿主路径，且仍是 invalid 形状", async () => {
  await withDirectory(async (directory) => {
    const leaked = "/home/someone/secret/path";
    const store = throwingStore(
      "write",
      new Error(`ENOSPC: no space left on device, write ${leaked}/k.json`),
    );
    // read 先跑（返回 null ⇒ 当作新记录），write 才抛；错误是普通 Error，没有 name/code。
    const taken = JSON.parse(await note_take({
      key: "k",
      content: "v",
      __erix: scopeOf(directory, { ...store, read: async () => null }),
    }));
    assert.equal(taken.status, "invalid", "必须是 invalid(...) 形状，不得上抛");
    assert.equal(taken.key, "k", "invalid 形状仍带 key");
    assert.match(taken.reason, /^store_error：/u, "无 code ⇒ store_error 前缀（机器可判）");
    assert.ok(!taken.reason.includes(leaked), `绝对路径整段不得泄漏：${taken.reason}`);
    assert.ok(!taken.reason.includes("/home/someone"), `宿主目录布局不得泄漏：${taken.reason}`);
    assert.ok(taken.reason.includes("<path>"), "打码后仍有可读占位");
    assert.ok(taken.reason.includes("ENOSPC"), "可读的那半句（ errno 文案）要留住");
    // 无码的普通 Error 上抛时代码不同：同样不得把绝对路径漏进模型可见结果。
    assert.ok(!JSON.stringify(taken).includes("someone"), `整个结果体里找不到路径片段：${JSON.stringify(taken)}`);
  });
});

test("#1327 写侧普通 Error 里路径前是 ASCII `(`：一样要打码", async () => {
  await withDirectory(async (directory) => {
    // 复审第二轮（major）：边界集原本只有全角括号，`failed (/srv/tenant/db)` 这种文案里的
    // 路径（又不在 home/cwd 下）根本进不了打码分支。
    const store = throwingStore(
      "write",
      new Error("mount failed (/srv/tenant/db) for key k"),
    );
    const taken = JSON.parse(await note_take({
      key: "k",
      content: "v",
      __erix: scopeOf(directory, { ...store, read: async () => null }),
    }));
    assert.equal(taken.status, "invalid");
    assert.ok(!taken.reason.includes("/srv/tenant/db"), `ASCII 括号后的路径不得泄漏：${taken.reason}`);
    assert.ok(taken.reason.includes("<path>"), "打码后仍有可读占位");
  });
});

// issue #1327 复审三轮（minor）：上一格为了接住 `(/srv/…)` 把 ASCII `(` 无条件当成边界，
// 连带把 Markdown 链接也打了码：`[guide](/docs/setup)` ⇒ `[guide](<path>)`。那是错误文案里的
// 站内相对链接，不是宿主路径。现在 `(` 在 `](` 形态下不算边界（负向后顾），
// 其余边界行为一字不动 ⇒ 同一句里的 `(/srv/tenant/db)` **仍要打码**（不能为了链接把 `(` 整个撤掉）。
test("#1327 Markdown 链接 `](/docs/setup)` 原样保留，同一句里的 `(/srv/tenant/db)` 照旧打码", async () => {
  await withDirectory(async (directory) => {
    const store = throwingStore(
      "write",
      new Error("see [guide](/docs/setup) for help; mount failed (/srv/tenant/db) for key k"),
    );
    const taken = JSON.parse(await note_take({
      key: "k",
      content: "v",
      __erix: scopeOf(directory, { ...store, read: async () => null }),
    }));
    assert.equal(taken.status, "invalid");
    assert.ok(taken.reason.includes("[guide](/docs/setup)"),
      `站内链接必须逐字留住，不被当成宿主路径：${taken.reason}`);
    assert.ok(!taken.reason.includes("/srv/tenant/db"),
      `ASCII 括号后的路径仍要打码：${taken.reason}`);
    // 只有一处被码：多出一个 `<path>` 就意味着链接也被吃了。
    assert.equal(taken.reason.split("<path>").length - 1, 1,
      `整句只能有 1 个占位（链接那半不得码）：${taken.reason}`);
  });
});

// 两道口的分工：链接里真的是宿主根目录时，不靠边界集也能拦住 —— ①的 homedir/cwd 整串
// 替换与 `](` 例外无关，照旧生效。
test("#1327 链接里嵌真实 homedir：`](` 形态例外不致泄露（走①的根目录整串替换）", async () => {
  await withDirectory(async (directory) => {
    const store = throwingStore("write", new Error(`see [guide](${homedir()}/docs) first`));
    const taken = JSON.parse(await note_take({
      key: "k",
      content: "v",
      __erix: scopeOf(directory, { ...store, read: async () => null }),
    }));
    assert.equal(taken.status, "invalid");
    assert.ok(!taken.reason.includes(homedir()), `homedir 不得漏进模型可见结果：${taken.reason}`);
    assert.ok(taken.reason.includes("<path>"), `根目录仍被打码：${taken.reason}`);
  });
});

test("#1327 真 store 的符号链接目录：模型可见结果里找不到真实路径", async () => {
  await withDirectory(async (directory) => {
    const real = path.join(directory, "real");
    const link = path.join(directory, "link");
    await symlink(real, link);
    const parsed = JSON.parse(await note_take({ key: "k", content: "v", __erix: { runId: "run-1327", notesDir: link } }));
    assert.equal(parsed.status, "invalid");
    assert.match(parsed.reason, /^unsafe_path：/u, "真 store 的码照旧回出来");
    assert.ok(!parsed.reason.includes(directory), `本次跑批的临时根目录不得出现：${parsed.reason}`);
  });
});
