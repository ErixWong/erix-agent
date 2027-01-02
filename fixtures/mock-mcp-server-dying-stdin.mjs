// @ts-check
// issue #1303 夹具：一个会在工具调用后**关掉自己这头读管道**的最小 MCP stdio server。
//
// 为什么需要它：`bin/mcp.js` 原先只挂了 `child.on("error")`（进程级），没挂 `child.stdin` 的
// `error` 监听。server 的读端一旦关闭，客户端下一次 `proc.stdin.write()` 就会在**这条流**上
// emit EPIPE / ERR_STREAM_DESTROYED —— 无人监听 ⇒ 未处理的 stream error 打死宿主进程。
// 本夹具把这一格变得可测：`kill_stdin` 这一枪**先答完**再关掉自己这头的读管道（`closeSync(0)`），
// 于是「第一次调用成功、第二次写撞断管道」是确定性的，而子进程**故意留着**（`setInterval`）。
// 实测记录（两条探不到的弯路，别再走）：
//   - `process.stdin.destroy()` **不关** OS 那头的读端 ⇒ 写进去静默成功、什么也不报；
//   - 子进程直接 `process.exit(0)` 会被 `child.stdout` 的 close → `status = "error"` ⇒ 下一次
//     调用**自动重连**抢走，同样写不到断掉的管道上。
import { closeSync } from "node:fs";
import { createInterface } from "node:readline";

/** @param {any} message */
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  /** @type {any} */
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  if (!request || typeof request !== "object") return;
  const { id, method, params } = request;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-06-18",
        serverInfo: { name: "mock-mcp-server-dying-stdin", version: "1.0.0" },
        capabilities: { tools: {} },
      },
    });
    return;
  }
  if (method === "notifications/initialized") return;

  if (method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        tools: [{
          name: "kill_stdin",
          description: "Close this server's stdin so the client's next write hits a broken pipe.",
          inputSchema: { type: "object", properties: {}, required: [] },
        }],
      },
    });
    return;
  }

  if (method === "tools/call" && params?.name === "kill_stdin") {
    send({
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: "stdin closing" }] },
    });
    // 答完这一枪再关掉**自己这头的读管道**（`fs.closeSync(0)`）：客户端的下一次写必撞 EPIPE，
    // 而进程**故意留着** ⇒ 测的是 stdin 这条流，不会被 exit / stdout-close 的重连路径抢走。
    // 实测记录：`process.stdin.destroy()` 不关 OS 读端（写进去静默成功，测不到）；让子进程
    // 直接 exit 也会被 `reader` 的 close → `status = "error"` → 自动重连抢走，同样撞不上。
    setTimeout(() => {
      closeSync(0);
    }, 0);
    setInterval(() => {}, 1000);
    return;
  }

  send({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${String(method)}` },
  });
});
