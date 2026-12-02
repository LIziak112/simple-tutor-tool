# 共享材料栏可阅读，却没有材料圈画入口

学生工作台 · 重要 · **已复现，未修复**（2026-12-02）

浏览器显示材料标题和正文，材料栏工具按钮数却为 0；题头的“圈画题干”不能作为材料工具。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 用题内直接引用准备一份肯定可见的材料，学生开卷后在独立材料栏查找圈画入口。这里不使用缺材料的组级示例。
2. 在子题直接 `::ref` 一段共享材料。只检查实际显示材料标题和正文的分栏，不把题头工具算进材料工具。

**对照：** 正文可见排除了材料未导入或没编译进卷；同页题头有独立的“圈画题干”按钮。

## 通过标准

- [ ] 材料可独立圈画；同卷两题引用同一冻结材料时可见同一笔，另一卷或另一版本不共享。
- [ ] 重开页面和结果页能在原设备看到原笔迹，结果页只读；缩放和分栏拖动后仍按原逻辑基准对齐。
- [ ] 沿用 v2 的仅本机语义，明确标示，不冒充云端同步；作答提交或清理已同步缓存不得删掉唯一的本机材料稿。

## 证据边界与代码定位

本项基于隔离应用中真实学生页面的 Chromium 操作；没有测真实生产数据、iPad Safari 或 Apple Pencil。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/web/src/kernel/KernelAttemptWorkspace.tsx:1084`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/KernelAttemptWorkspace.tsx#L1084)
- [`apps/web/src/kernel/KernelAttemptWorkspace.tsx:1104`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/KernelAttemptWorkspace.tsx#L1104)
- 旧版行为依据：[圈画架构与维护指南.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E5%9C%88%E7%94%BB%E6%9E%B6%E6%9E%84%E4%B8%8E%E7%BB%B4%E6%8A%A4%E6%8C%87%E5%8D%97.md)
