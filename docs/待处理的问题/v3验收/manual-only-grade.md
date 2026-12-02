# 待教师批改的解答题在迁移时被自动判成一对一错

历史迁移 · 阻断 · **已复现，未修复**（2026-12-02）

学生记录显示 50 分；教师详情显示 graded、待批 0，一题自动正确、一题自动错误。两题都没有手写稿或人工判定，不依赖手写迁移。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 教师关闭学生自评后发布两道只交文字结果的解答题，参考答案均为 4。学生分别提交 4 和 5；教师尚未批改，不改题、不换题号。冻结行均为 manual_only，auto_correct、final_correct、teacher_mark 均为空。
2. 仅在隔离数据目录复测：使用上述合成 v2 数据，执行 `node scripts/migrate-v2-to-v3.mjs --source <合成源目录> --target <新建目标目录>`。以目标目录为 `OWNCLASS_DATA_DIR` 重新打开 v3，勿对既有学习库重迁。
3. 由学生在 `GET /api/student/records` 中按该作业找到本次作答，再由该学生的教师读取 `GET /api/teacher/attempts/:attemptId`。 核对两道题的 `autoCorrect`、`finalCorrect`、`teacherMark` 和教师待批数；学生历史记录独立检查卷分。

**对照：** 两个提交只有文字“4”与“5”，同为 manual_only，都没有教师标记。多题对照能区分“遗漏旧评语”和“凭空生成新判定”。

## 通过标准

- [ ] 原卷仍是已交待批；两题的文字 4 和 5 均保留，自动和最终判定仍为空、教师待批共 2 题，不产生最终 50 分。
- [ ] 迁移后仅当授权教师实际批改，才产生该题的人工判定；另一题仍待批。不把教师判断标成系统自动判定。
- [ ] 冻结为自动评价且已有结果的客观题仍保留原有判分。不全局关闭新卷评价，也不按当前答案键补造旧卷从未有过的结果。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`scripts/migrate-v2-to-v3.mjs:1129`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1129)
- [`scripts/migrate-v2-to-v3.mjs:1140`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1140)
- [`apps/server/src/contract-dto-builders.ts:561`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/contract-dto-builders.ts#L561)
- 旧版行为依据：[grade-row.ts](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/packages/grading/src/grade-row.ts)
