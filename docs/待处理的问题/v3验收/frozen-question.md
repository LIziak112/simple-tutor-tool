# 题库改题后，历史题面和成绩被重新计算

历史迁移 · 阻断 · **已复现，未修复**（2026-12-02）

改题卷显示新题并变为 0 分；未改题卷仍为 100 分。这里没有换题号，不依赖按序回退。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 旧作业的同一题号、同一位置原为“一加一”，选 A 得 100 分。交卷后保持题号改为“一加二”，正确项改为 B；另留一份未改题的 100 分卷作对照。迁移后看学生记录和教师作答详情。
2. 仅在隔离数据目录复测：使用上述合成 v2 数据，执行 `node scripts/migrate-v2-to-v3.mjs --source <合成源目录> --target <新建目标目录>`。以目标目录为 `OWNCLASS_DATA_DIR` 重新打开 v3，勿对既有学习库重迁。
3. 由学生在 `GET /api/student/records` 中按该作业找到本次作答，再由该学生的教师读取 `GET /api/teacher/attempts/:attemptId`。 比对源 `responses.question_snapshot_json`、原判定与回读的 `publicQuestion.stemMd`、`answer`、`score`。

**对照：** 同题号、未修订的客观题应保留原选项及 100 分。

## 通过标准

- [ ] 已交旧卷两端均显示原题干、选项、学生答案与原判定；改题卷和未改题卷都应为 100 分。
- [ ] 改题之后新开的卷仍用新版本和服务端判分；不能通过回滚题库来还原历史卷。
- [ ] 快照缺失或无效时明确列为待核对，不使用当前答案键重判并标为迁移成功。

## 架构验收（与功能标准同时满足）

**适用范围：** 历史迁入。旧库只作导入输入；读回不依赖旧库在线。

- [ ] **责任与接口：** 宿主导入冻结题快照和明确的历史判定，绑定到不可变题版本；内核通过受支持的接口表达该作答的事实，师生读侧均据同一版本投影。
- [ ] **拒绝的补丁：** 不得拿当前题库和评估器重判历史；不得在教师详情覆盖分数，或在宿主另造一份与内核竞争的成绩单。
- [ ] **验收证据：** 同号改题后同时打开旧卷和新卷，核对版本、答案、历史判定及两端结果；快照不足应显式待核，而非用现题判分。

修复 PR 须指出事实由谁写、经哪个接口读、在哪一层验证。优先复用现有接口；保持单向依赖，不跨层直写或复制另一套实现。若改变外部契约，先更新对应共享 schema，在 HTTP 或存储边界校验。 宿主专属映射留在 OwnClass；若缺跨宿主通用保证，用宿主无关失败用例在 learning-kernel 解决，宿主锁定验证过的不可变产物，不在本仓复制内核。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`packages/ownclass-plugins/src/compilers/md-dsl-compiler.ts:219`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/ownclass-plugins/src/compilers/md-dsl-compiler.ts#L219)、[`AGENTS.md:24`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L24)。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`scripts/migrate-v2-to-v3.mjs:915`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L915)
- [`scripts/migrate-v2-to-v3.mjs:1129`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1129)
- 旧版行为依据：[学生作答与讲练.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E5%AD%A6%E7%94%9F%E4%BD%9C%E7%AD%94%E4%B8%8E%E8%AE%B2%E7%BB%83.md)
