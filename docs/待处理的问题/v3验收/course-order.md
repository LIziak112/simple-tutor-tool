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

## 架构验收（与功能标准同时满足）

**适用范围：** 迁入数据和 v3 原生数据共用读侧；两个入口分别验收。

- [ ] **责任与接口：** 排序、成员、归档都由宿主课程目录拥有；宿主写入和导入保存显式顺序，授权目录读服务提供确定的次序，门户只呈现返回结果。
- [ ] **拒绝的补丁：** 不得往通用内核加入课程排序规则、靠迁移时篡改 created_at 达到看似正确的顺序，或在学生页面单独硬排。
- [ ] **验收证据：** 旧库关闭后比较原生与迁入课程的目录 API；创建先后颠倒、同序、归档和非成员情形均核验，课程内部条目顺序不变。

修复 PR 须指出事实由谁写、经哪个接口读、在哪一层验证。优先复用现有接口；保持单向依赖，不跨层直写或复制另一套实现。若改变外部契约，先更新对应共享 schema，在 HTTP 或存储边界校验。 宿主专属映射留在 OwnClass；若缺跨宿主通用保证，用宿主无关失败用例在 learning-kernel 解决，宿主锁定验证过的不可变产物，不在本仓复制内核。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`apps/server/src/course-learning-service.ts:382`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/course-learning-service.ts#L382)、[`scripts/migrate-v2-to-v3.mjs:423`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L423)。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`scripts/migrate-v2-to-v3.mjs:423`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L423)
- [`apps/server/src/course-learning-service.ts:382`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/course-learning-service.ts#L382)
- 旧版行为依据：[student-course-service.ts](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/apps/server/src/services/student-course-service.ts)
