# 正式手写已收笔，未提交刷新后笔迹丢失

学生工作台 · 阻断 · **已复现，未修复**（2026-12-02）

抬笔后像素可见，刷新后墨迹为空。探针只观察到别题的文字批注和显式提交写请求，没有这笔未提交稿的远端保存。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 在手写解答题展开正式手写板，写完一笔并抬笔，确认已经有墨；不提交，刷新并重开同一题。
2. 用解答题的“手写作答”而非题面标记或演算纸；抬笔后确认有像素，整页刷新后再次打开同一题的手写板。

**对照：** 同一题抬笔后的非空画布是阳性对照；全程不点“提交本题”，不期待正式答案里已经有这笔。

## 通过标准

- [ ] 收笔后等本机事务成功，销毁页面重开，点序列、压感、颜色和线宽仍一致；没有新增交付或改变成绩。
- [ ] 断网重开能读已落盘稿，联网后按版本续传；读失败、配额不足或冲突不能把已有手写替换为空。
- [ ] 主动交付才冻结指定版本；回执丢失后用同一操作号、命令和冻结引用重试，只产生一份原证据。

## 证据边界与代码定位

本项基于隔离应用中真实学生页面的 Chromium 操作；没有测真实生产数据、iPad Safari 或 Apple Pencil。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/web/src/kernel/KernelAttemptWorkspace.tsx:288`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/KernelAttemptWorkspace.tsx#L288)
- [`apps/web/src/kernel/KernelAttemptWorkspace.tsx:415`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/KernelAttemptWorkspace.tsx#L415)
- [`packages/workspace-shell/src/core/frozen-replay-model.ts:8`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/workspace-shell/src/core/frozen-replay-model.ts#L8)
- 旧版行为依据：[手写与同步.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E6%89%8B%E5%86%99%E4%B8%8E%E5%90%8C%E6%AD%A5.md)
