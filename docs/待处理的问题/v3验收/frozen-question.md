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

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`scripts/migrate-v2-to-v3.mjs:915`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L915)
- [`scripts/migrate-v2-to-v3.mjs:1129`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1129)
- 旧版行为依据：[学生作答与讲练.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E5%AD%A6%E7%94%9F%E4%BD%9C%E7%AD%94%E4%B8%8E%E8%AE%B2%E7%BB%83.md)
