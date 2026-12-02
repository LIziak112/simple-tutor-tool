# 题面“圈画”打开的是文字批注，不接受自由笔迹

学生工作台 · 重要 · **已复现，未修复**（2026-12-02）

按钮变为“完成圈画”，题卡里却只有批注文本框，没有书写画布。文字批注可以刷新重读。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 学生打开一份可写单选题，点“圈画题干”，试着在选项旁圈一笔，再退出圈画并作答。另存一条文字批注并刷新，作为独立对照。
2. 在正常学生题卡检查真正的工作区，而非组件预览：点击前后保留原选项，再检查输入面板并尝试自由画线。

**对照：** 同一按钮内保存文字标记并刷新，原文字仍能回来；这证明文字批注可用，不能证明题面能画。

## 通过标准

- [ ] 能在原生题面上圈一笔，退出后笔迹仍对齐，同一组选项可直接操作；不在截图上仿造输入控件。
- [ ] 题面笔迹本机持久化，云端确认后第二设备可读；同题冲突保全两版，整个流程不增加正式提交数。
- [ ] 文字批注与自由笔迹能分别保存、刷新和回读，包括旧客户端写入时也不互相覆盖；iPad 与 Pencil 真机核对落点和笔写手指滚。

## 证据边界与代码定位

本项基于隔离应用中真实学生页面的 Chromium 操作；没有测真实生产数据、iPad Safari 或 Apple Pencil。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/web/src/kernel/react-registries.tsx:212`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/react-registries.tsx#L212)
- [`apps/web/src/kernel/KernelAnnotationPanel.tsx:98`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/KernelAnnotationPanel.tsx#L98)
- 旧版行为依据：[手写与同步.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E6%89%8B%E5%86%99%E4%B8%8E%E5%90%8C%E6%AD%A5.md)
