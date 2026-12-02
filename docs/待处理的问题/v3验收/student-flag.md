# 旧题上的“存疑”标记在教师作答详情中消失

历史读回 · 重要 · **已复现，未修复**（2026-12-02）

源题为 unsure、答案及 100 分仍在，迁移后的该题和未标对照却都是 null。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 给旧卷一题标记 unsure 后提交；另一题不标。迁移后分别在教师作答详情中核对 studentFlag。
2. 仅在隔离数据目录复测：使用上述合成 v2 数据，执行 `node scripts/migrate-v2-to-v3.mjs --source <合成源目录> --target <新建目标目录>`。以目标目录为 `OWNCLASS_DATA_DIR` 重新打开 v3，勿对既有学习库重迁。
3. 由学生在 `GET /api/student/records` 中按该作业找到本次作答，再由该学生的教师读取 `GET /api/teacher/attempts/:attemptId`。 对比该次作答的 `responses.student_flag` 与教师详情同一题的 `studentFlag`。

**对照：** 源为 unsure 的未改题仍有原答案且得 100 分；同批未标题返回 null。基线只实测教师详情中的标记。

## 通过标准

- [ ] 原来标记存疑的题按该次作答回读为 unsure；本来未标或提交前取消的仍为 null。
- [ ] 同一题另一次作答的标记不串用，教师详情与学生已授权的回看视图一致。
- [ ] 仅恢复学习标记，不改变原答案、判分或提交状态；重复迁移不重复添加标记。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/server/src/contract-dto-builders.ts:561`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/contract-dto-builders.ts#L561)
- [`apps/server/src/student-learning-reads.ts:120`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/student-learning-reads.ts#L120)
- 旧版行为依据：[学生作答与讲练.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E5%AD%A6%E7%94%9F%E4%BD%9C%E7%AD%94%E4%B8%8E%E8%AE%B2%E7%BB%83.md)
