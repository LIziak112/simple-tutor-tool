# 历史改答次数被替换为交付次数

历史读回 · 重要 · **已复现，未修复**（2026-12-02）

两题都返回 1。当前读侧统计 delivery 条数，无法区分改了四次和从未改过。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 准备两份各只有一次正式交付的旧作答，一题 change_count=4，另一题从未改答、计数为 0。迁移后读教师详情的 changeCount。
2. 仅在隔离数据目录复测：使用上述合成 v2 数据，执行 `node scripts/migrate-v2-to-v3.mjs --source <合成源目录> --target <新建目标目录>`。以目标目录为 `OWNCLASS_DATA_DIR` 重新打开 v3，勿对既有学习库重迁。
3. 由学生在 `GET /api/student/records` 中按该作业找到本次作答，再由该学生的教师读取 `GET /api/teacher/attempts/:attemptId`。 按同一次作答、同题取 `changeCount`。两份答卷的正式提交数故意相同，源改答次数不同。

**对照：** 一个样本中有四次改答，另一个明确为零；交付数在两种情况下恰好都为一。

## 通过标准

- [ ] 两条历史样本分别回读 4 和 0，不把首次提交本身算作一次改答。
- [ ] 重复同步、丢回执重试和刷新不增加计数；计数按同一作答内的题隔离。
- [ ] 缺少历史来源时说明不明，不以交付数猜测；统计与教师详情对改答次数采用同一含义。

## 架构验收（与功能标准同时满足）

**适用范围：** 迁入数据和 v3 原生数据共用读侧；两个入口分别验收。

- [ ] **责任与接口：** 改答次数属于题级编辑历史；服务端从同口径的可信数据投影，宿主保留旧计数的出处。正式交付和重放幂等有各自语义。
- [ ] **拒绝的补丁：** 不得用 deliveries.length 或结论文字变化反推旧改答数，也不能给内核新增教学专用计数分支、由前端显示时累加。
- [ ] **验收证据：** 同为一次交付的 4 次改答与 0 次改答分别读回；再验证同步重试、同操作号重放、同题另卷不会增加或串用计数。

修复 PR 须指出事实由谁写、经哪个接口读、在哪一层验证。优先复用现有接口；保持单向依赖，不跨层直写或复制另一套实现。若改变外部契约，先更新对应共享 schema，在 HTTP 或存储边界校验。 宿主专属映射留在 OwnClass；若缺跨宿主通用保证，用宿主无关失败用例在 learning-kernel 解决，宿主锁定验证过的不可变产物，不在本仓复制内核。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`apps/server/src/contract-dto-builders.ts:551`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/contract-dto-builders.ts#L551)、[`packages/workspace-shell/src/core/frozen-replay-model.ts:8`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/workspace-shell/src/core/frozen-replay-model.ts#L8)。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/server/src/contract-dto-builders.ts:564`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/contract-dto-builders.ts#L564)
- [`apps/server/src/contract-dto-builders.ts:586`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/contract-dto-builders.ts#L586)
- 旧版行为依据：[学生作答与讲练.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E5%AD%A6%E7%94%9F%E4%BD%9C%E7%AD%94%E4%B8%8E%E8%AE%B2%E7%BB%83.md)
