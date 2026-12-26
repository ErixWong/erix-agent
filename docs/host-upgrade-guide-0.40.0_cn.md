<!-- doc-version: 0.40.0 -->
# 宿主升级指南：0.40.0
> English version: [host-upgrade-guide-0.40.0.md](host-upgrade-guide-0.40.0.md).

> 范围：0.40.0 切版（issue #1219、#1221；PR #1220、#1222、#1223、#1224）。**不删除、不改名任何库导出。**
> 两处改动：扩轮决策归 judge——`maxExtensions` 缺省按 `maxRoundsCap` 派生、不能扩轮的 run 跑满预算而
> 不是在 80% 提前停、终局补两个加法数字 `extensionCount` / `maxExtensions`（#1219）；以及 `delegate`
> 的 `background` 选择现在会交给宿主 `runChild` 的 request（#1221）。

## 1. 先读这一张

| 如果你…… | 在 0.40.0 |
|---|---|
| 依赖 `reflection.maxExtensions` 缺省是 `2` | 缺省改为按 `maxRoundsCap` 派生：`maxRoundsCap > maxRounds` 时为 `max(1, ceil((maxRoundsCap - maxRounds) / extensionStep))`，否则为 `1`（缺省 `extensionStep` = `max(8, floor(maxRounds / 2))`、`maxRoundsCap` = `max(maxRounds, 256)`）。要固定次数就显式给 `reflection.maxExtensions`（`0` 仍表示不扩轮） |
| 观察过在预算约 80% 处就以 `max_rounds_cap` 停下的 run | 不能扩轮的 run（额度用完，或 `effectiveMaxRounds` 已到 `maxRoundsCap`）现在会用满 `effectiveMaxRounds`，之后才以 `max_rounds_cap` / `truncated: true` 收口；这几轮里 `decideRoundAction` 的治理（stall / 无工具 / 重复错误）照旧生效。judge 一直不判 `extend` 时轮数与模型调用会变多 |
| 对 `termination.reason === "max_rounds_cap"` 做归因 | 读新增的 `result.extensionCount` 与 `result.maxExtensions`（顶层数字，只在 reflection 生效时存在）：`extensionCount >= maxExtensions` = 扩轮额度用完；`extensionCount < maxExtensions` = 其他原因（judge 未判 `extend`、`timeGuarded`、预算闸……） |
| 在 reflection 未生效时读 `result.extensionCount` / `result.maxExtensions` | 两个键都缺席（绝不写 `false` / `null`）。未生效指 `reflection: false`、未传且 `maxRounds < 16`、或未传且 `ERIX_NO_REFLECTION=1`——该环境变量只闸自动开启路径，显式 `reflection: true` 仍会开启 |
| 给 `delegate` 注入 `runChild(request)` | 后台 run 的 request 现在带 `background: true`，前台**省略该键**——按 `request.background === true` 判。后台子 run 在父 abort 时是否跟着取消归你决定；库只把事实透出去。名册不记这个字段 |
| 用 `examples/pi-extension` 宿主 | 它报的 `maxExtensions` 缺省跟随同一派生公式（`deriveEngineDefaultMaxExtensions`）；仍然不下发该值给引擎 |

## 2. 改了什么

### 2.1 扩轮决策归 judge（#1219）

**终局字段（PR #1220）。** 每条非抛错的 `finish()` 路径——`end_turn` 以及 `max_rounds_cap` /
`final_guard_unverified` / `no_tool` / `stall`——现在都带 `result.extensionCount`（本 run 真正落地了
几次中途扩轮；就是 governor 消耗的那一份计数器）与 `result.maxExtensions`（本 run 配置的额度上限）。
reflection 未生效时两个键都缺席。两个键都不改任何终态语义：`termination.reason`、`rounds`、`usage`、
`verification` 与之前逐字一致。

**`maxExtensions` 缺省（PR #1222）。** 宿主没设 `reflection.maxExtensions` 时，缺省不再是固定 `2`，
而是 `maxRoundsCap` 真能容纳的扩轮次数：

- `maxRoundsCap > maxRounds` 时为 `max(1, ceil((maxRoundsCap - maxRounds) / extensionStep))`，否则为 `1`；
- 缺省：`extensionStep` = `max(8, floor(maxRounds / 2))`、`maxRoundsCap` = `max(maxRounds, 256)`。

显式给的 `reflection.maxExtensions` 保持原值（含 `0`）。`examples/pi-extension` 宿主报同一个派生缺省
（`deriveEngineDefaultMaxExtensions`），但仍不下发。

**不再提前 `cap` 停（PR #1224）。** `decideWithEvaluation`（`src/reflection/governor.js`）不再在不能扩轮
时（`extensionCount >= maxExtensions`，或 `effectiveMaxRounds` 已到 `maxRoundsCap`）于 `nearLimit`（0.8）
处以 `cap` 提前停；它转交 `decideRoundAction`（stall / 无工具 / 重复错误等治理照旧生效），轮循环跑满
`effectiveMaxRounds`，终局落 `max_rounds_cap` / `truncated: true`。`extensionAllowed` 未动，仍是扩轮准入
的唯一判据；`maxRoundsCap` 是唯一的轮数硬顶。

### 2.2 `delegate`：`background` 透给宿主 `runChild`（#1221）

`delegate` 工具的 `run` 动作一直允许模型填 `background: true`，库自己也一直在用（立刻返回、名册终态、
`notifyParent`）。缺的是宿主侧的事实：交给注入的 `runChild` 的 request 现在在后台 run 时带
`background: true`，前台**省略该键**。宿主按 `request.background === true` 判。

边界是刻意划的：**后台子 run 在父 abort 时是否跟着取消归宿主决定**——库只把事实透出去。名册不记这个
字段（它是父侧这一次调用的属性，不是子 run 的生命周期事实）。仓库自带 CLI 宿主忽略这个字段；既有行为
零改动。

## 3. 不需要改什么

没有 `src/` 导出、选项名、store 签名或依赖被删除或改名；两处改动在输入/结果面上都是加法。总是显式给
`reflection.maxExtensions` 的宿主看不到缺省变化。不注入 `runChild`（或忽略这个额外键）的宿主无需为
#1221 改动。`docs/host-consumer-contract.md`（+`_cn`）已带更新后的 `max_rounds_cap` 行、
`extensionCount` / `maxExtensions` 结果键与 `runChild` 的 `background` 条目。
