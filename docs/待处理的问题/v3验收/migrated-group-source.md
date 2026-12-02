# 旧练习迁移后，教师库只剩子题，没有材料和组

历史迁移 · 重要 · **已复现，未修复**（2026-12-02）

迁移库有子题，却没有这段材料和组声明；直接导入的教师库同时保留二者。此项只验源内容重建。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 在 v2 建一份练习：独立材料含“甲班收到了二十八本书”，题组引用该材料和一道子题。在迁移后的教师单元原文中查材料和组；另将同一份完整 Markdown 直接导入 v3。
2. 仅在隔离数据目录复测：使用上述合成 v2 数据，执行 `node scripts/migrate-v2-to-v3.mjs --source <合成源目录> --target <新建目标目录>`。以目标目录为 `OWNCLASS_DATA_DIR` 重新打开 v3，勿对既有学习库重迁。
3. 新建一个独立 `material` 块、一个同时 `::ref{material=…}` 和 `::ref{question=…}` 的 `group` 块，以及一题不含直接材料引用的 `question`。 迁移后检查该单元在 `host_library_units.markdown` 保存的教师原文，并与教师直接导入这份完整源文的结果比较。

**对照：** 基线实际核过教师库持久化的原文：直接导入可同时找到材料和组；迁移原文只找得到题。学生端是否可读不是本项的判断依据。

## 通过标准

- [ ] 迁移单元能重解析出原材料、组标题、组成员次序、稳定引用和题内直接引用；材料正文逐段可读。
- [ ] 两组共用材料不重复造材料；不含组的普通题仍可编辑和重新发布。
- [ ] 教师重开或重新发布不会把同卷内容丢失。学生组级材料的公开投影另行验证，不以教师原文存在作为其通过证据。

## 架构验收（与功能标准同时满足）

**适用范围：** 历史迁入。旧库只作导入输入；读回不依赖旧库在线。

- [ ] **责任与接口：** 源材料、组、子题及其顺序在宿主内容导入侧恢复为一份可重解析的规范内容；复用现有 DSL 解析和编译入口，从它生成冻结内容。
- [ ] **拒绝的补丁：** 不得在学生页面重新拼 Markdown、把材料复制到每个子题，或另建一套只供迁入旧卷使用的解析器。
- [ ] **验收证据：** 取回迁入与原生导入的教师源文，分别经同一解析/编译链核对材料、组、稳定引用及顺序；编辑后再发布仍保持关系。

修复 PR 须指出事实由谁写、经哪个接口读、在哪一层验证。优先复用现有接口；保持单向依赖，不跨层直写或复制另一套实现。若改变外部契约，先更新对应共享 schema，在 HTTP 或存储边界校验。 宿主专属映射留在 OwnClass；若缺跨宿主通用保证，用宿主无关失败用例在 learning-kernel 解决，宿主锁定验证过的不可变产物，不在本仓复制内核。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`scripts/migrate-v2-to-v3.mjs:97`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L97)、[`packages/ownclass-plugins/src/compilers/md-dsl-compiler.ts:219`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/ownclass-plugins/src/compilers/md-dsl-compiler.ts#L219)。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`scripts/migrate-v2-to-v3.mjs:97`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L97)
- [`scripts/migrate-v2-to-v3.mjs:533`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L533)
- 旧版行为依据：[题型与练习适配设计方案.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E9%A2%98%E7%9B%AE%E6%A8%A1%E5%9E%8B%E4%B8%8E%E7%BB%83%E4%B9%A0%E9%80%82%E9%85%8D/%E9%A2%98%E5%9E%8B%E4%B8%8E%E7%BB%83%E4%B9%A0%E9%80%82%E9%85%8D%E8%AE%BE%E8%AE%A1%E6%96%B9%E6%A1%88.md)
