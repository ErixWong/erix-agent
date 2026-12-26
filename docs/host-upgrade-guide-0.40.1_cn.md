<!-- doc-version: 0.40.1 -->
# 宿主升级指南：0.40.1
> English version: [host-upgrade-guide-0.40.1.md](host-upgrade-guide-0.40.1.md).

> 范围：0.40.1 切版（issue #1227；PR #1228）。**没有导出、选项或行为被删除或改名；不传那四个新端口时
> 什么都不变。** 后台子 run 现在可以比父进程活得久：由宿主指出所有者。

## 1. 先读这一节

| 如果你的…… | 那么 0.40.1 里 |
|---|---|
| 宿主从**父进程会退出**的地方派后台子（每 run 一个的短命 worker + 长寿的监管进程），子在别处继续跑 | 传 `detachedBackground: true`，并由看得见子的那个进程调 `recordChildTerminal` 上报终态。不接的话名册停在 `running`，之后的 `reconcile` 会写成 `interrupted` |
| 在子可能还活在别的进程里的时候调 `reconcile` / `acquire` / `sweep` | 传 `isRunAlive({ runId, pid? }) => boolean`；它**优先于 `isProcessAlive(pid)`**（记录里的 pid 是派发它的父进程的） |
| 要 `cancel` 能够到本进程不持有的子 | 传 `cancelChild({ runId })`；抛错变成 `{ ok: false, reason: "cancel_failed", error }` |
| 四个端口一个都不传 | 什么都不变：后台分支仍由父进程的 promise 写终态，`cancel` 对外来 runId 仍答 `not_owned`，`reconcile` 仍用 `isProcessAlive(pid)` |

## 2. 变的是什么

### 2.1 `recordChildTerminal`——任何进程都能调的终态写

从 `erix-agent/tools` 导出（`src/tools/delegation/tool.js`）：

```js
recordChildTerminal({
  rosterDir, leaseDir?, maxConcurrent?, clock?,
  runId, outcome, notifyParent?, collected?, createIfMissing?,
})
// { ok: true, record, notificationText?, alreadyTerminal? }
// | { ok: false, reason: "not_found", runId }
```

它不带任何工具实例闭包，所以**任何看得见同一名册与租约目录的进程都能上报子的终态**。它是终态的**唯一**
写路径——`finishRun` 也调它。记录已是终态 ⇒ 返回 `alreadyTerminal: true` 且一个字节不动（不写、不还租约、
不发通知）。记录不存在 ⇒ 返回 `not_found`，除非 `createIfMissing: true`（进程内的 `finishRun` 传它：
宿主在 run 中途删了记录文件，仍得到旧的「重建 + 还槽」清理）。多进程同报时是**末写者胜、不是 CAS**——
`writeRecord` 原子但不带条件；写完回读那一步把**通知**收敛成至多一次。

### 2.2 `detachedBackground: true`

`background: true` 时库不挂终态处理（只挂一个吞掉的 catch，子 promise 最终 reject 也不会变成
unhandled rejection）、不把子放进 `owned`、立刻返回 `{ ok: true, runId, state: "running", background:
true, detached: true }`，并把租约留在盘上等 `recordChildTerminal` 还。前台调用不受影响。

### 2.3 `isRunAlive`——宿主自己回答存活

`isRunAlive({ runId, pid? }) => boolean` 透传进 `reconcile`（`true` ⇒ 记录不动、进 `foreignOwned`；
`false` ⇒ 直接 `interrupted`、不再探 pid；抛错或非布尔 ⇒ `unverified`、记录不动）与 `acquire` /
`sweep`（`true` ⇒ 保留槽位；`false` ⇒ 回收，理由是新值 `"run-dead"`；抛错或非布尔 ⇒ 保留）。

### 2.4 `cancelChild`

不在本进程 `owned` 表里的 runId 的 `cancel` 转交 `cancelChild({ runId })`；抛错变成
`{ ok: false, reason: "cancel_failed", error }`。没给这个端口就还是旧的 `not_owned`。

## 3. 不需要改什么

既有面一个都没动。`docs/host-consumer-contract.md`（+`_cn`）的「派生（子 run）簿记」段带着更新后的第 7 条
契约。仓库自带 CLI 宿主四个端口一个都不传，行为与以前逐字一致。
