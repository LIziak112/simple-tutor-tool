# 同一条随笔的锚点和学习上下文指向两个卷号

历史迁移 · 重要 · **已复现，未修复**（2026-12-02）

有锚随笔的 anchor 已映射到新作答，context 内仍是旧作答号；两条随笔的正文都存在。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 保存一条有题目来源的随笔，使 anchor.attemptId 与 context.session.attemptId 在源库相同；另存无锚随笔。迁移后用同一学生读随笔列表，与该学生的作答记录比对。
2. 仅在隔离数据目录复测：使用上述合成 v2 数据，执行 `node scripts/migrate-v2-to-v3.mjs --source <合成源目录> --target <新建目标目录>`。以目标目录为 `OWNCLASS_DATA_DIR` 重新打开 v3，勿对既有学习库重迁。
3. 用随笔作者的会话读 `GET /api/student/memos`，按随笔标识选择记录，不按列表次序。 再在 `GET /api/student/records` 中确认当前可读的作答标识，分别与 anchor、context 比较。

**对照：** 两条随笔正文都在；有锚记录只有 anchor 与新作答一致，无锚记录应保持无锚。

## 通过标准

- [ ] 已唯一映射的随笔，其锚点及上下文指向同一份实际可读的历史作答，并逐项核对题修订及题号。
- [ ] 无来源随笔仍无来源；无法映射的不猜目标，保留正文并说明不可定位。
- [ ] 重复迁移不改写已经正确的引用，不增加随笔；无需依靠“查看来源”按钮也能独立验证两处身份一致。

## 架构验收（与功能标准同时满足）

**适用范围：** 历史迁入。旧库只作导入输入；读回不依赖旧库在线。

- [ ] **责任与接口：** 宿主随笔迁移适配器使用同一份已核实的作答/冻结题映射，同时转换 anchor 和 context；二者是经共享契约校验的来源引用，并不授予访问权。
- [ ] **拒绝的补丁：** 不得在阅读组件中碰到旧 ID 才临时翻译，或让每个消费方各维护映射；不能把无锚随笔附到“最近一次”学习。
- [ ] **验收证据：** 断开旧库，使用本人随笔读接口对比两处身份与实际历史卷；同测空锚、映射不足、重复导入和另一条作答不串用。

修复 PR 须指出事实由谁写、经哪个接口读、在哪一层验证。优先复用现有接口；保持单向依赖，不跨层直写或复制另一套实现。若改变外部契约，先更新对应共享 schema，在 HTTP 或存储边界校验。 宿主专属映射留在 OwnClass；若缺跨宿主通用保证，用宿主无关失败用例在 learning-kernel 解决，宿主锁定验证过的不可变产物，不在本仓复制内核。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`scripts/migrate-v2-to-v3.mjs:1252`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1252)、[`apps/server/src/student-portal-routes.ts:1135`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/student-portal-routes.ts#L1135)。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`scripts/migrate-v2-to-v3.mjs:1252`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1252)
- [`scripts/migrate-v2-to-v3.mjs:1257`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1257)
- 旧版行为依据：[随笔查找与分享.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E9%9A%8F%E7%AC%94%E6%9F%A5%E6%89%BE%E4%B8%8E%E5%88%86%E4%BA%AB.md)
