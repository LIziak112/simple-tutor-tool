# 教师看不到旧题和旧卷原先记录的聚焦秒数

历史读回 · 重要 · **已复现，未修复**（2026-12-02）

原来的 37 在两层都返回 null；显式记录的 0 也返回 null。本例验证了旧值不可读，没有测量真人的注意力。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 在题面未修订的旧卷，令 attempts.active_sec 与对应 responses.active_sec 均为 37，另一份合成卷两列明确写入 0。迁移后核对教师详情的卷级、题级 activeSec。这两列是历史焦点口径，不是新封存活动账。
2. 仅在隔离数据目录复测：使用上述合成 v2 数据，执行 `node scripts/migrate-v2-to-v3.mjs --source <合成源目录> --target <新建目标目录>`。以目标目录为 `OWNCLASS_DATA_DIR` 重新打开 v3，勿对既有学习库重迁。
3. 由学生在 `GET /api/student/records` 中按该作业找到本次作答，再由该学生的教师读取 `GET /api/teacher/attempts/:attemptId`。 比较源卷和题的旧焦点列与授权历史读侧；另行验证新版时间账的 metric/version 与未知标记。

**对照：** 样本特意显式写入 0，不把“时长未知”定义成 0。新活动账缺证据时返回未知本身不是错误。

## 通过标准

- [ ] 通过授权历史读侧能分别取回原口径的 37 和 0；没有依据的时长仍为未知，不给未知值补零。
- [ ] 给出计量口径和版本；不要把旧聚焦秒数直接填进新活动秒数字段，也不用交卷时间减开始时间补造。
- [ ] 重开或回看旧卷不增加时长；教师详情和历史摘要使用同一口径。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/server/src/kernel-read-projections.ts:143`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/kernel-read-projections.ts#L143)
- [`apps/server/src/learning-time-projection.ts:63`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/learning-time-projection.ts#L63)
- 旧版行为依据：[封存题内活动用时.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E5%B0%81%E5%AD%98%E9%A2%98%E5%86%85%E6%B4%BB%E5%8A%A8%E7%94%A8%E6%97%B6.md)
