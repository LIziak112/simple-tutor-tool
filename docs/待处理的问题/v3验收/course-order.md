# 学生课程列表不保留教师设置的顺序

历史迁移 · 重要 · **已复现，未修复**（2026-12-02）

旧约定按课程 order 升序，本例应为“第一门、第二门”。v3 实际显示“第二门、第一门”；归档对照正确地没有出现。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 给同一学生加入两门未归档课程：先创建“第二门”但设顺序 2，后创建“第一门”设顺序 1；再加一门已归档课程。迁移后读学生课程列表。
2. 仅在隔离数据目录复测：使用上述合成 v2 数据，执行 `node scripts/migrate-v2-to-v3.mjs --source <合成源目录> --target <新建目标目录>`。以目标目录为 `OWNCLASS_DATA_DIR` 重新打开 v3，勿对既有学习库重迁。
3. 用已加入课程的学生读取 `GET /api/student/courses`，比对返回数组中的课程标题，不按客户端重新排序。

**对照：** 第三门课程已归档且没有出现在返回值中。旧版同 order 以课程标题排序；不要用创建先后替代 order。

## 通过标准

- [ ] 原学生迁移后显示“第一门、第二门”，与创建时间、ID 偶然顺序无关；再次开页、重启后不变。
- [ ] 同排序值时有稳定次序，归档课程仍不出现；成员关系和课程内的条目顺序不受影响。
- [ ] 验证迁移的课程与 v3 新建的课程，学生列表和教师配置的显示顺序能互相对照。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`scripts/migrate-v2-to-v3.mjs:423`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L423)
- [`apps/server/src/course-learning-service.ts:382`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/course-learning-service.ts#L382)
- 旧版行为依据：[student-course-service.ts](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/apps/server/src/services/student-course-service.ts)
