# 教师判定仍计分，但原批改标记和评语读为空

历史读回 · 重要 · **已复现，未修复**（2026-12-02）

判对仍影响统计；详情字段 teacherMark、teacherComment 均为 null。这是读侧缺失，不表明底层所有存储都删除了原评语。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 教师在已交卷开放题判“正确”，写入“论据充分”。另保留未批题作对照。迁移后在教师作答详情打开该题。
2. 仅在隔离数据目录复测：使用上述合成 v2 数据，执行 `node scripts/migrate-v2-to-v3.mjs --source <合成源目录> --target <新建目标目录>`。以目标目录为 `OWNCLASS_DATA_DIR` 重新打开 v3，勿对既有学习库重迁。
3. 由学生在 `GET /api/student/records` 中按该作业找到本次作答，再由该学生的教师读取 `GET /api/teacher/attempts/:attemptId`。 同时检查该题的 `finalCorrect`、`teacherMark`、`teacherComment`，不要只查卷分。

**对照：** 选另一道同卷、从未被教师标记的题比较。已批题的判定仍能计分，能排除整道作答不存在。

## 通过标准

- [ ] 已批题在教师详情还原“正确”和“论据充分”；未批题保持空，不用空字符串或推测文本补齐。
- [ ] 保留自动判定与教师最终判定的区别；按原规则仅在允许公布时把相应内容给学生。
- [ ] 迁移后重开、重复读取仍返回相同批改结果和评语，统计与详情一致。

## 架构验收（与功能标准同时满足）

**适用范围：** 迁入数据和 v3 原生数据共用读侧；两个入口分别验收。

- [ ] **责任与接口：** 批改标记、原文与生效修订由服务端受权评阅记录提供；宿主教师详情显式映射到契约字段，是否能给学生看由当前公布规则决定。
- [ ] **拒绝的补丁：** 不得在教师端读取学生接口来猜批注、从最终对错反推教师动作，或把带教师私有字段的整条记录复用为学生 DTO。
- [ ] **验收证据：** 用原始批改记录核对教师详情中的原文、判定来源和有效修订；未评题保持空，未公布的学生载荷不含私有内容。以原生批改作对照。

修复 PR 须指出事实由谁写、经哪个接口读、在哪一层验证。优先复用现有接口；保持单向依赖，不跨层直写或复制另一套实现。若改变外部契约，先更新对应共享 schema，在 HTTP 或存储边界校验。 宿主专属映射留在 OwnClass；若缺跨宿主通用保证，用宿主无关失败用例在 learning-kernel 解决，宿主锁定验证过的不可变产物，不在本仓复制内核。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`apps/server/src/contract-dto-builders.ts:551`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/contract-dto-builders.ts#L551)、[`scripts/migrate-v2-to-v3.mjs:1142`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1142)、[`AGENTS.md:24`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L24)。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`scripts/migrate-v2-to-v3.mjs:1142`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1142)
- [`apps/server/src/contract-dto-builders.ts:558`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/contract-dto-builders.ts#L558)
- 旧版行为依据：[学生作答与讲练.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E5%AD%A6%E7%94%9F%E4%BD%9C%E7%AD%94%E4%B8%8E%E8%AE%B2%E7%BB%83.md)
