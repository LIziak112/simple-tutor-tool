# 迁移报告全绿，仍放过误提交与圈画不可读

迁移验证 · 阻断 · **已复现，未修复**（2026-12-02）

14/14、零警告、2 个文件校验成功，报告给出 VERIFIED_PASS；但未交题被交付，圈画读回为空。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 在同一合成在途卷放入仅保存题、真提交题、空白题，再给第一题绑定一笔可校验的圈画。执行正式迁移，比较报告状态和重启后本人读回。
2. 仅在隔离数据目录复测：使用上述合成 v2 数据，执行 `node scripts/migrate-v2-to-v3.mjs --source <合成源目录> --target <新建目标目录>`。以目标目录为 `OWNCLASS_DATA_DIR` 重新打开 v3，勿对既有学习库重迁。
3. 用学生本人会话读 `GET /api/kernel/runs/:runId/bootstrap`，从冻结题标识唯一定位节点，再读 `GET /api/kernel/runs/:runId/view`。 将正式迁移报告的结论与三题的正式交付数和第一题标注接口 `GET /api/v3/annotations/:runId/:nodeId` 的原笔回读逐项比较。

**对照：** 真提交题和未填题的数量都能对上；两份资产也可逐字节核验。只有把语义错配作为失败，才能与这些通过项区分。

## 通过标准

- [ ] 这组已知反例必须让正式放行结果非通过；报告应指出哪项语义不符，不能只给表数、文件哈希或退出码 0。
- [ ] 按冻结版本、真实提交、原判定、可读资产、时限逐项对账。至少区分已验证、明确不适用、缺依据和失败。
- [ ] 修复后的阳性对照须经重开服务的正常师生读侧通过；阴性对照能真的把门禁打红。未经取样或缺映射的高影响数据不计为验证通过。

## 架构验收（与功能标准同时满足）

**适用范围：** 历史迁入。旧库只作导入输入；读回不依赖旧库在线。

- [ ] **责任与接口：** 迁移器负责转换，放行检查独立从旧源证据建期望值，再用重启后的正常师生接口读取 v3 事实；报告分别标明传输完整、语义一致、未验证和不适用。
- [ ] **拒绝的补丁：** 不得让检查调用同一段有缺陷的重放/投影逻辑来生成期望，不得为验收打通绕过授权的查询，或把用户明确排除的兼容项记为已通过。
- [ ] **验收证据：** 让误交、错题绑定、圈画断链三种反例分别变红；相同夹具修正后才转绿。空库 v3 原生用例单列，不由旧库对账代替；构建绿也不能代替语义检查。

修复 PR 须指出事实由谁写、经哪个接口读、在哪一层验证。优先复用现有接口；保持单向依赖，不跨层直写或复制另一套实现。若改变外部契约，先更新对应共享 schema，在 HTTP 或存储边界校验。 宿主专属映射留在 OwnClass；若缺跨宿主通用保证，用宿主无关失败用例在 learning-kernel 解决，宿主锁定验证过的不可变产物，不在本仓复制内核。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`scripts/migrate-v2-to-v3.mjs:1330`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1330)、[`AGENTS.md:24`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L24)。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`scripts/migrate-v2-to-v3.mjs:1330`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1330)
- [`scripts/migrate-v2-to-v3.mjs:1355`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1355)
- 旧版行为依据：[学生作答与讲练.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E5%AD%A6%E7%94%9F%E4%BD%9C%E7%AD%94%E4%B8%8E%E8%AE%B2%E7%BB%83.md)
