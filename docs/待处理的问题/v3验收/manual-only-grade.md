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

## 架构验收（与功能标准同时满足）

**适用范围：** 历史迁入。旧库只作导入输入；读回不依赖旧库在线。

- [ ] **责任与接口：** 课程平台的评判策略在宿主编译/适配处映射到冻结 spec 的 evaluator 及人工评阅能力；仅服务器产生获准的判定。迁入不得把 manual_only 解释成普通客观提交。
- [ ] **拒绝的补丁：** 不得只在界面隐藏已产生的自动结论、改分数显示，或为一份旧卷关闭所有新卷的自动评判；不在内核核心写 OwnClass 题型特例。
- [ ] **验收证据：** 按冻结策略查该卷的服务端事实、允许操作、待批数及两端投影；两道纯文字结果都应无自动判定。另用已判客观题证明自动评价仍按原策略运行。

修复 PR 须指出事实由谁写、经哪个接口读、在哪一层验证。优先复用现有接口；保持单向依赖，不跨层直写或复制另一套实现。若改变外部契约，先更新对应共享 schema，在 HTTP 或存储边界校验。 宿主专属映射留在 OwnClass；若缺跨宿主通用保证，用宿主无关失败用例在 learning-kernel 解决，宿主锁定验证过的不可变产物，不在本仓复制内核。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`packages/ownclass-plugins/src/compilers/md-dsl-compiler.ts:219`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/ownclass-plugins/src/compilers/md-dsl-compiler.ts#L219)、[`packages/ownclass-plugins/src/drivers/objective-grading-driver.ts:1`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/ownclass-plugins/src/drivers/objective-grading-driver.ts#L1)、[`AGENTS.md:24`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L24)。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`scripts/migrate-v2-to-v3.mjs:1129`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1129)
- [`scripts/migrate-v2-to-v3.mjs:1140`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1140)
- [`apps/server/src/contract-dto-builders.ts:561`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/contract-dto-builders.ts#L561)
- 旧版行为依据：[grade-row.ts](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/packages/grading/src/grade-row.ts)
