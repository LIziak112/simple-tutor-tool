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

## 架构验收（与功能标准同时满足）

**适用范围：** v3 原生路径。用新建的内容或作答验收，不以恢复旧库为前提。

- [ ] **责任与接口：** 工作台通过工具注册表挂载题面标注；墨层使用 BlockHostSurface 的题面坐标，宿主以 ToolActivationController 统一管理 pointer-capture。自由笔迹走 node_annotation，文字批注保有独立可识别的数据形态与版本。
- [ ] **拒绝的补丁：** 不得把笔迹塞进正式答案槽、用第二张题面截图替代真实控件、导入退役作答页，或让两个工具直接修改对方的 React 状态。
- [ ] **验收证据：** 在真实学生页写一笔，关工具后操作原选项；重启后分别读回旧文字及新矢量。记录指针所有权与标注版本，并核对交付数未增加。

修复 PR 须指出事实由谁写、经哪个接口读、在哪一层验证。优先复用现有接口；保持单向依赖，不跨层直写或复制另一套实现。若改变外部契约，先更新对应共享 schema，在 HTTP 或存储边界校验。 宿主专属映射留在 OwnClass；若缺跨宿主通用保证，用宿主无关失败用例在 learning-kernel 解决，宿主锁定验证过的不可变产物，不在本仓复制内核。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`packages/workspace-shell/src/core/tool-plugin.ts:41`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/workspace-shell/src/core/tool-plugin.ts#L41)、[`packages/workspace-shell/src/core/host-surface.ts:119`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/workspace-shell/src/core/host-surface.ts#L119)、[`packages/workspace-shell/src/core/activation-controller.ts:1`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/workspace-shell/src/core/activation-controller.ts#L1)。

## 证据边界与代码定位

本项基于隔离应用中真实学生页面的 Chromium 操作；没有测真实生产数据、iPad Safari 或 Apple Pencil。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/web/src/kernel/react-registries.tsx:212`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/react-registries.tsx#L212)
- [`apps/web/src/kernel/KernelAnnotationPanel.tsx:98`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/KernelAnnotationPanel.tsx#L98)
- 旧版行为依据：[手写与同步.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E6%89%8B%E5%86%99%E4%B8%8E%E5%90%8C%E6%AD%A5.md)
