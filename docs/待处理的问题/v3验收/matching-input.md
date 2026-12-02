# 配对题退化为一个文本框，学生看不到候选项

内容与题型 · 重要 · **已复现，未修复**（2026-12-02）

显示“连线配对”和一个“填写答案”文本框；样例中的候选正文没有出现。该问题不依赖旧库导入。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 直接发布仓库的 samples/qm/valid-04-七选五.md，学生打开第一题，逐空查看候选并尝试完成五处配对。
2. 以学生打开样例的第一题 qx-1。查五个空、七个选项及候选正文，例如 “During deep sleep”；检查题卡是否只出现通用文本输入。

**对照：** 同一份已发布样例的教师原文有 slot-1 至 slot-5 和 opt-1 至 opt-7。以题型冻结的评判策略为准；应由人评的作答不得新增自动判定。

## 通过标准

- [ ] 样例中每个空都可用原生或等价可访问控件选取，七个候选的正文能阅读；只填部分可保稿。
- [ ] 可恢复 slotId 到 optionId 的配对；不能靠让学生输入序列化字符串。按本题配置处理不可重复选择。
- [ ] 用实际页面提交合成的正确、错误和未完成答案，服务端结果与题型规则一致；公布前学生载荷不含正确映射。

## 架构验收（与功能标准同时满足）

**适用范围：** v3 原生路径。用新建的内容或作答验收，不以恢复旧库为前提。

- [ ] **责任与接口：** 题型编译器只给学生公开的槽位和候选；通过 SlotInputRegistry 匹配专用输入，按共享作答契约编解码 slotId 与 optionId 的映射，允许操作和最终评判取服务端投影。
- [ ] **拒绝的补丁：** 不得在工作台主组件按题号硬编码、导入退役 features/answering，或把参考映射下发前端评分；不以要求学生手打 JSON 代替控件。
- [ ] **验收证据：** 从原生导入到输入、草稿、提交及师生读回做 ID 往返；检查未公布的真实载荷。更改显示文字不影响配对，需自评或教师批改的题不被自动判分。

修复 PR 须指出事实由谁写、经哪个接口读、在哪一层验证。优先复用现有接口；保持单向依赖，不跨层直写或复制另一套实现。若改变外部契约，先更新对应共享 schema，在 HTTP 或存储边界校验。 宿主专属映射留在 OwnClass；若缺跨宿主通用保证，用宿主无关失败用例在 learning-kernel 解决，宿主锁定验证过的不可变产物，不在本仓复制内核。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`packages/ownclass-web-sdk/src/registries/slot-input-registry.ts:1`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/ownclass-web-sdk/src/registries/slot-input-registry.ts#L1)、[`packages/ownclass-plugins/src/compilers/md-dsl-compiler.ts:219`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/ownclass-plugins/src/compilers/md-dsl-compiler.ts#L219)、[`AGENTS.md:24`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L24)。

## 证据边界与代码定位

本项基于隔离应用中真实学生页面的 Chromium 操作；没有测真实生产数据、iPad Safari 或 Apple Pencil。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/web/src/kernel/slot-input-renderers.tsx:271`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/slot-input-renderers.tsx#L271)
- [`samples/qm/valid-04-七选五.md:1`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/samples/qm/valid-04-%E4%B8%83%E9%80%89%E4%BA%94.md#L1)
- 旧版行为依据：[题型与练习适配设计方案.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E9%A2%98%E7%9B%AE%E6%A8%A1%E5%9E%8B%E4%B8%8E%E7%BB%83%E4%B9%A0%E9%80%82%E9%85%8D/%E9%A2%98%E5%9E%8B%E4%B8%8E%E7%BB%83%E4%B9%A0%E9%80%82%E9%85%8D%E8%AE%BE%E8%AE%A1%E6%96%B9%E6%A1%88.md)
