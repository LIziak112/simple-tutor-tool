# 排序题退化为文本框，固定项和候选段落不可操作

内容与题型 · 重要 · **已复现，未修复**（2026-12-02）

题面显示“排序”，实际只有普通文本输入框，样例候选段落未展示。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 直接发布 samples/qm/valid-05-固定项排序.md。学生打开第一题，查找段落、固定项与干扰项，尝试调整顺序。
2. 以学生打开样例第一题 px-1。查六段正文、含“如何对一部作品作出恰如其分的评价”的固定项，以及题目给出的取舍规则。

**对照：** 原文有固定项及不进入答案的条目。不要公开标出哪个是干扰项或下发参考顺序；正式结果应依本题冻结评判策略。

## 通过标准

- [ ] 样例的候选段落、固定位置和可移动项清楚可见；触屏和键盘均能完成排序，固定项不能被移动。
- [ ] 部分序列可保存并刷新恢复；干扰项不能被默认为已选，作答按条目 ID 的顺序而不是展示文字交付。
- [ ] 用正确、错误和未完成的对照验证服务端判分；不以把参考顺序下发客户端来实现互动。

## 架构验收（与功能标准同时满足）

**适用范围：** v3 原生路径。用新建的内容或作答验收，不以恢复旧库为前提。

- [ ] **责任与接口：** 由题型编译与公开投影提供可呈现的条目、固定位置；排序输入注册到 SlotInputRegistry，控件提交有序 itemId 而非评分结果，服务端按冻结策略评判。
- [ ] **拒绝的补丁：** 不得把参考序列或干扰项答案标识送到客户端再隐藏，不能按样例特判、导入旧整页，或在拖拽组件中另实现判分。
- [ ] **验收证据：** 从触屏/键盘经同一编码端口提交并重读原序列；乱序展示、固定项及部分作答均作对照，检查公开载荷与当前公布策略相符。

修复 PR 须指出事实由谁写、经哪个接口读、在哪一层验证。优先复用现有接口；保持单向依赖，不跨层直写或复制另一套实现。若改变外部契约，先更新对应共享 schema，在 HTTP 或存储边界校验。 宿主专属映射留在 OwnClass；若缺跨宿主通用保证，用宿主无关失败用例在 learning-kernel 解决，宿主锁定验证过的不可变产物，不在本仓复制内核。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`packages/ownclass-web-sdk/src/registries/slot-input-registry.ts:1`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/ownclass-web-sdk/src/registries/slot-input-registry.ts#L1)、[`packages/ownclass-plugins/src/compilers/md-dsl-compiler.ts:219`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/ownclass-plugins/src/compilers/md-dsl-compiler.ts#L219)、[`AGENTS.md:24`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L24)。

## 证据边界与代码定位

本项基于隔离应用中真实学生页面的 Chromium 操作；没有测真实生产数据、iPad Safari 或 Apple Pencil。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/web/src/kernel/slot-input-renderers.tsx:271`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/slot-input-renderers.tsx#L271)
- [`samples/qm/valid-05-固定项排序.md:1`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/samples/qm/valid-05-%E5%9B%BA%E5%AE%9A%E9%A1%B9%E6%8E%92%E5%BA%8F.md#L1)
- 旧版行为依据：[题型与练习适配设计方案.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E9%A2%98%E7%9B%AE%E6%A8%A1%E5%9E%8B%E4%B8%8E%E7%BB%83%E4%B9%A0%E9%80%82%E9%85%8D/%E9%A2%98%E5%9E%8B%E4%B8%8E%E7%BB%83%E4%B9%A0%E9%80%82%E9%85%8D%E8%AE%BE%E8%AE%A1%E6%96%B9%E6%A1%88.md)
