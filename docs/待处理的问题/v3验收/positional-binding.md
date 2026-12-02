# 旧题退役后，答案按序号落到了另一题

历史迁移 · 阻断 · **已复现，未修复**（2026-12-02）

替换后的新题“一加二”显示了旧答案 A，并计为 0 分。旧题号无法匹配时迁移器还有数组下标回退。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 旧卷于 10:08 提交，题号 retired_only，选 A 答对。10:15 把旧题软删除（保留题库行及原快照），同一位置换成题意不同、学生未做过的 new_only。用未换题卷作对照，迁移后看教师作答详情及本人记录。
2. 仅在隔离数据目录复测：使用上述合成 v2 数据，执行 `node scripts/migrate-v2-to-v3.mjs --source <合成源目录> --target <新建目标目录>`。以目标目录为 `OWNCLASS_DATA_DIR` 重新打开 v3，勿对既有学习库重迁。
3. 由学生在 `GET /api/student/records` 中按该作业找到本次作答，再由该学生的教师读取 `GET /api/teacher/attempts/:attemptId`。 对照题卡题意和选项，不把数组的第一个节点当作冻结题身份。

**对照：** 软删除的旧题仍可由旧题号和冻结快照定位。对照：同题号、未修订的客观题应保留原选项及 100 分。

## 通过标准

- [ ] 新题从未被学生作答，读取它不能出现旧答案或判定；有冻结快照时由原版本恢复旧题的答案与归属。
- [ ] 在题首插题、调序、删除再补题，以及规范化 ID 冲突时，均不按位置猜测。无法建立唯一映射就列出待处理条目而非静默跳过。
- [ ] 同一原卷重跑不重复交付；题号与版本均可唯一匹配的对照卷保持不变。

## 架构验收（与功能标准同时满足）

**适用范围：** 历史迁入。旧库只作导入输入；读回不依赖旧库在线。

- [ ] **责任与接口：** 源库身份到 run、冻结 node、item/version 的对应由迁移适配器建立并可追溯；运行态沿已验证的绑定读取，不再认识旧表。
- [ ] **拒绝的补丁：** 不得按题序、标题、显示文本或相撞的规范化 ID 猜测归属，也不在工作台补一张纠错映射表。
- [ ] **验收证据：** 软删除换题、插入调序和映射冲突均在导入层断言；随后从授权读侧确认新题没有继承旧答案。无法判定的源记录须出现在待核清单。

修复 PR 须指出事实由谁写、经哪个接口读、在哪一层验证。优先复用现有接口；保持单向依赖，不跨层直写或复制另一套实现。若改变外部契约，先更新对应共享 schema，在 HTTP 或存储边界校验。 宿主专属映射留在 OwnClass；若缺跨宿主通用保证，用宿主无关失败用例在 learning-kernel 解决，宿主锁定验证过的不可变产物，不在本仓复制内核。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`scripts/migrate-v2-to-v3.mjs:1113`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1113)、[`packages/ownclass-plugins/src/compilers/md-dsl-compiler.ts:219`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/ownclass-plugins/src/compilers/md-dsl-compiler.ts#L219)。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`scripts/migrate-v2-to-v3.mjs:1092`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1092)
- [`scripts/migrate-v2-to-v3.mjs:1117`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1117)
- 旧版行为依据：[学生作答与讲练.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E5%AD%A6%E7%94%9F%E4%BD%9C%E7%AD%94%E4%B8%8E%E8%AE%B2%E7%BB%83.md)
