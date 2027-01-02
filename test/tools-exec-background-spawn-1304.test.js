// @ts-check
// issue #1304：后台 exec（命令以 `&` 结尾）的 **spawn 失败必须转成工具结果文本**，
// 不能把进程打死。
//
// 现象（缺陷）：`bin/tools.js` 的后台分支 `spawn("/bin/sh", …)` 之后直接 `child.unref()`，
// **没有 `error` 监听**。而 spawn 的失败（cwd 不存在 ⇒ ENOENT、EPERM、EMFILE …）是以
// **异步 `error` 事件**报出来的，不是同步抛 ⇒ 无人监听 ⇒ 未处理的 'error' 事件终止进程：
// 一次工具调用（模型完全可能给一个不存在的 cwd）把整个 CLI 带走。
//
// 判据：
//   1. spawn 失败时 `exec` 工具**返回**一段带真实错误信息的文本（不抛、不崩）；
//   2. 成功路径语义不变：仍是「立即返回 `服务已启动（PID …）`」，不变成等命令跑完；
//   3. 子进程跑同一场景退出码为 0（这条才是「没崩进程」的正证）。
import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createCliTools } from "../bin/tools.js";
import { makeTmp } from "./helpers/tmp.js";

/** 工具结果可能是 `{content}` 或裸字符串（与 test/examples 的取文本口径一致）。 */
function textOf(result) {
  if (result && typeof result === "object" && !Array.isArray(result) && "content" in result) {
    return String(result.content ?? "");
  }
  return typeof result === "string" ? result : String(result ?? "");
}

test("#1304：后台 spawn 失败（cwd 不存在）返回错误文本而不是崩进程", async () => {
  const cli = createCliTools({ cwd: "/nonexistent-dir-for-1304", todo: false });
  const text = textOf(await cli.executeTool("exec", { command: "sleep 1 &" }, {}));
  assert.match(text, /后台命令启动失败/u, `拿到的是：${JSON.stringify(text)}`);
  assert.match(text, /ENOENT|spawn/u, `错误文本要带上真实原因：${JSON.stringify(text)}`);
  assert.doesNotMatch(text, /^服务已启动/u, `spawn 失败却报了「已启动」：${JSON.stringify(text)}`);
});

test("#1304：后台成功路径语义不变（立即返回「服务已启动（PID …）」）", async () => {
  const dir = await makeTmp("tools-bg-spawn-1304-");
  const cli = createCliTools({ cwd: dir, todo: false });
  const startedAt = Date.now();
  const text = textOf(await cli.executeTool("exec", { command: "sleep 5 &" }, {}));
  const elapsed = Date.now() - startedAt;
  assert.match(text, /^服务已启动（PID \d+）：/u, `拿到的是：${JSON.stringify(text)}`);
  assert.ok(elapsed < 2000, `后台分支必须立即返回，实测等了 ${elapsed}ms`);
});

test("#1304：spawn 失败不以未捕获异常终止进程（子进程场景，退出码 0）", async () => {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const script = [
    'import { createCliTools } from "./bin/tools.js";',
    'const cli = createCliTools({ cwd: "/nonexistent-dir-for-1304", todo: false });',
    'const r = await cli.executeTool("exec", { command: "sleep 1 &" }, {});',
    'console.log("RESULT:", typeof r === "string" ? r : JSON.stringify(r));',
    'console.log("SURVIVED");',
  ].join("\n");
  const result = await new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--input-type=module", "-e", script],
      { cwd: repoRoot, timeout: 20_000 },
      (error, stdout, stderr) => resolve({
        code: error?.code ?? 0,
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? ""),
      }),
    );
  });
  assert.equal(result.code, 0, `子进程非 0 退出（未处理的 spawn error 会打死进程）：${result.stderr}`);
  assert.match(result.stdout, /SURVIVED/u, `stdout：${result.stdout}\nstderr：${result.stderr}`);
  assert.match(result.stdout, /RESULT:.*后台命令启动失败/u, `stdout：${result.stdout}`);
});
