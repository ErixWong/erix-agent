// #1274（阶段 3-a-2）金样重捕自述（第五次机械重放）：本次重捕只动 settle-cancel-resume 一个场景——正文行换到 messages 侧车后，t1 的真结果行抢在 abort 前落盘（rawRows 多出 <run>:msg:2:1），宿主结清行随之只覆盖 t2（:settle:2:t2）并拿得到 partOf 锚点（指向那条侧车首片），恢复通道的 tool-result-unledgered 兜底行归零。
// 两条基线场景（261021 single-run / crash-resume）与 BASELINE_FIXTURE_SHA256 逐字未动，重放守卫通过（同一夹具两次装配输出全等）。
// 被同步的结构钉那三格（结清行键 / partOf / 兜底行清单）在断言旁都写明了「换道前钉什么、现在钉什么、为什么」——不是把断言删掉换来绿。
// 工单 261021 第一刀：金样对撞——「改造前后宿主 `store.load()` 读到的形状逐字一致」。
