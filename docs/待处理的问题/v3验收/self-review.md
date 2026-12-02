# 学生已自评和待自评被混成教师待批

历史迁移 · 重要 · **已复现，未修复**（2026-12-02）

详情只计 1 道正确、2 道待批、0 道待自评，无法还原前两题各自的状态。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 旧卷三道开放题分别设为：学生已自评正确、按同一策略待自评、教师已判正确。迁移后由教师看详情及计数，同时核对已公布给学生的结果。
2. 仅在隔离数据目录复测：使用上述合成 v2 数据，执行 `node scripts/migrate-v2-to-v3.mjs --source <合成源目录> --target <新建目标目录>`。以目标目录为 `OWNCLASS_DATA_DIR` 重新打开 v3，勿对既有学习库重迁。
3. 由学生在 `GET /api/student/records` 中按该作业找到本次作答，再由该学生的教师读取 `GET /api/teacher/attempts/:attemptId`。 逐题查有效判定；卷级比较 `correctCount`、`pendingCount`（教师待批）与 `selfReviewPendingCount`（学生待自评）。

**对照：** 第三题的教师判对在 v3 仍计正确；前两题同为 reference_self，只有第一题有已生效的 correct 自评。

## 通过标准

- [ ] 三道题分别保持原评判来源、状态和版本；本例正确数为 2，待自评为 1，不能以教师待批替代学生待自评。
- [ ] 教师后来覆盖自评、以及从未自评的对照，遵从各旧卷自己的生效规则；不全局调整新卷的判定优先级。
- [ ] 学生结果、教师详情和汇总对同一题给出一致口径，未到公布条件的资料不提前下发。

## 架构验收（与功能标准同时满足）

**适用范围：** 迁入数据和 v3 原生数据共用读侧；两个入口分别验收。

- [ ] **责任与接口：** 判定的来源、修订和冻结策略属于服务端评阅事实；宿主只映射旧记录，教师待批数、学生待自评数和成绩从同一授权投影派生。
- [ ] **拒绝的补丁：** 不得把自评写成教师判定、在 DTO 或前端用计数差凑待办，或改所有新卷的全局判定优先级。
- [ ] **验收证据：** 以已自评、待自评、教师改判为对照，对照事实来源与师生详情、汇总及允许操作；另验证 v3 原生作答的策略没有改变。

修复 PR 须指出事实由谁写、经哪个接口读、在哪一层验证。优先复用现有接口；保持单向依赖，不跨层直写或复制另一套实现。若改变外部契约，先更新对应共享 schema，在 HTTP 或存储边界校验。 宿主专属映射留在 OwnClass；若缺跨宿主通用保证，用宿主无关失败用例在 learning-kernel 解决，宿主锁定验证过的不可变产物，不在本仓复制内核。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`apps/server/src/contract-dto-builders.ts:551`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/contract-dto-builders.ts#L551)、[`AGENTS.md:24`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L24)。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`scripts/migrate-v2-to-v3.mjs:1140`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1140)
- [`apps/server/src/contract-dto-builders.ts:570`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/contract-dto-builders.ts#L570)
- 旧版行为依据：[attempt-score-summary.ts](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/apps/server/src/services/attempt-score-summary.ts)
