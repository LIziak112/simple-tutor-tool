# 普通选择题没有独立的演算草稿纸

学生工作台 · 重要 · **已复现，未修复**（2026-12-02）

可写选择题只提供题面圈画和 AI 工具，没有可打开的独立演算纸；仓库存在 scratchpad 扩展并不等于挂到了学生页面。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 在学生工作台打开普通选择题，逐一查看题头及工具入口；同卷手写解答题的正式手写入口作对照。
2. 打开带普通单选题与解答题的同一份可写练习，比较两张题卡的工具和所写内容的用途。

**对照：** 解答题的“手写作答”能打开正式手写板；这不是普通选择题的演算纸。

## 通过标准

- [ ] 普通可写题可打开属于该题的演算纸，在选项未选时照样演算；合上再打开、换题再回来仍能认回原稿。
- [ ] 演算不会填写正式答案，不制造交付或成绩；不同题的草稿互不串用。
- [ ] 已存本机和已同步分别有真实回执；按原作业规则，交卷时绑定当时的草稿版本，结果页可只读查看，不能拿正式手写代替。

## 证据边界与代码定位

本项基于隔离应用中真实学生页面的 Chromium 操作；没有测真实生产数据、iPad Safari 或 Apple Pencil。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/web/src/kernel/react-registries.tsx:174`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/react-registries.tsx#L174)
- [`extensions/scratchpad/src/index.ts:22`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/extensions/scratchpad/src/index.ts#L22)
- 旧版行为依据：[手写与同步.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E6%89%8B%E5%86%99%E4%B8%8E%E5%90%8C%E6%AD%A5.md)
