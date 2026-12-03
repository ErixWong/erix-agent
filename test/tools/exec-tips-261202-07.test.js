// bin/tools.js 的 exec 两条尾部提示（工单 261202-07 / M4）：
//   ① 命令未找到（exit 127 / not found）⇒ 结果尾部追加一行安装建议，不改退出码语义、不改结果主体；
//   ② exec 的 4096 字符截断 ⇒ 除「中间省略 N 字符」外，再给一条可执行的续读写法并说明省略的是中段。
// 都是 CLI 面（bin/tools.js）行为；测试直接走 createCliTools 的 exec 与导出的 summarizeToolResult。
import assert from "node:assert/strict";
import test from "node:test";
import { rm } from "node:fs/promises";

import { makeTmp } from "../helpers/tmp.js";
import { createCliTools, summarizeToolResult, truncateResult, firstCommandName } from "../../bin/tools.js";

async function withDirectory(callback) {
  const directory = await makeTmp("erix-exec-tips-");
  try {
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("① 已知命令名未找到 ⇒ 尾部给该命令的安装建议 + 『或由宿主提供该命令』，主体（not found）不变", async () => {
  await withDirectory(async (cwd) => {
    const { executeTool } = createCliTools({ cwd });
    // 用一个必定不存在的绝对路径，但 basename 是安装表里登记的 rg ⇒ 命中 ripgrep 建议。
    const out = String(await executeTool("exec", { command: "/no/such/dir/rg needle" }));
    assert.match(out, /not found/u, "结果主体应仍含 sh 的 not found 原文（未改主体）");
    assert.match(out, /提示：/u, "尾部应有一行提示");
    assert.match(out, /ripgrep/u, "rg 未找到应给 ripgrep 的安装建议");
    assert.match(out, /apt-get install ripgrep/u, "应给 debian 安装命令");
    assert.match(out, /apk add ripgrep/u, "应给 alpine 安装命令");
    assert.match(out, /或由宿主提供该命令/u, "务必附『或由宿主提供该命令』");
  });
});

test("① 未登记的命令名未找到 ⇒ 通用措辞 + 『或由宿主提供该命令』", async () => {
  await withDirectory(async (cwd) => {
    const { executeTool } = createCliTools({ cwd });
    const out = String(await executeTool("exec", { command: "/no/such/dir/qqq_nope notfound" }));
    assert.match(out, /not found/u, "主体仍含 not found");
    assert.match(out, /提示：.*qqq_nope.*未找到/u, "应点名命令名");
    assert.match(out, /或由宿主提供该命令/u, "通用分支也要给『或由宿主提供该命令』");
    assert.doesNotMatch(out, /apt-get/u, "未登记命令不该有具体 apt 建议");
  });
});

test("① 正常命令不受影响：成功 / 退出码 1 的命令都不会被追加安装提示", async () => {
  await withDirectory(async (cwd) => {
    const { executeTool } = createCliTools({ cwd });
    const ok = String(await executeTool("exec", { command: "printf found-me" }));
    assert.equal(ok, "found-me", "成功输出逐字不变（无提示污染）");
    const fail1 = String(await executeTool("exec", { command: "exit 3" }));
    assert.doesNotMatch(fail1, /提示：/u, "非 127、非 not found 的失败不该被追加提示");
    assert.match(fail1, /exit 3/u, "退出码文本保留");
  });
});

test("② exec 截断给出可执行的续读写法，并说明省略的是中段", () => {
  const body = `head-line\n${"m".repeat(6000)}\nexit 1: boom at the end`;
  const line = summarizeToolResult("exec", body);
  // 原有主体：头尾都在。
  assert.match(line, /^head-line/u);
  assert.match(line, /exit 1: boom at the end$/u, "尾部报错仍保留（head+tail 语义不变）");
  // 原有子串仍在（既有断言依赖它）。
  assert.match(line, /中间省略 \d+ 字符，共 \d+ 字符/u);
  // 新增：说明中段 + 可执行续读写法。
  assert.match(line, /被省略的是中段/u, "应说明被省略的是中间段");
  assert.match(line, /重跑/u, "应给续读方向：重跑并限行");
  assert.match(line, /sed -n/u, "示例续读命令 sed -n");
  assert.match(line, /tail -n \+N/u, "示例续读命令 tail -n +N");
});

test("② 引擎级 truncateResult 的标记格式逐字节不变（续读提示只加在 exec 回显分支）", () => {
  const oversized = `HEAD-${"x".repeat(4100)}-TAIL-ERROR`;
  const result = truncateResult(oversized);
  // 严格：方括号后紧跟换行，方括号内不含续读提示（没被 M4 污染）。
  assert.match(result, /\n\[中间省略 \d+ 字符，共 \d+ 字符\]\n/u);
  assert.doesNotMatch(result, /被省略的是中段/u, "truncateResult 不该带 exec 回显分支的续读提示");
  assert.doesNotMatch(result, /sed -n/u);
});

test("S4 firstCommandName 跳过 KEY=VALUE 前缀与 sudo/env 包装词、剥引号（旧实现只取首 token）", () => {
  // 工单点名要钉的两条。
  assert.equal(firstCommandName("FOO=1 rg --version"), "rg", "KEY=VALUE 前缀应被跳过");
  assert.equal(firstCommandName("sudo rg x"), "rg", "sudo 包装词应被跳过");
  // 同一机制的其余形式：多个包装词/环境变量、env、引号包裹、绝对路径 basename。
  assert.equal(firstCommandName("env rg x"), "rg", "env 包装词应被跳过");
  assert.equal(firstCommandName("A=1 B=2 sudo rg"), "rg", "多个环境变量 + 包装词都要跳过");
  assert.equal(firstCommandName("'rg' x"), "rg", "包裹引号应剥掉");
  assert.equal(firstCommandName("/usr/bin/rg x"), "rg", "绝对路径取 basename");
});
