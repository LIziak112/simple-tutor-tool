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

## 架构验收（与功能标准同时满足）

**适用范围：** v3 原生路径。用新建的内容或作答验收，不以恢复旧库为前提。

- [ ] **责任与接口：** 材料是独立的冻结内容对象；宿主以账号、run、材料 ID/version 隔离本机标注，在真实材料表面按稳定布局渲染，不跟随某一道题的生命周期。
- [ ] **拒绝的补丁：** 不得把笔迹寄存在第一个子题的 node_annotation、复制到各题或把仅本机材料稿标为已云同步；不把材料作为题卡 PNG。
- [ ] **验收证据：** 两道题共享同一冻结材料时能看到同一笔；换卷或换材料版本隔离。核对同机结果页、分栏缩放及无服务器写入，不占正式交付槽。

修复 PR 须指出事实由谁写、经哪个接口读、在哪一层验证。优先复用现有接口；保持单向依赖，不跨层直写或复制另一套实现。若改变外部契约，先更新对应共享 schema，在 HTTP 或存储边界校验。 宿主专属映射留在 OwnClass；若缺跨宿主通用保证，用宿主无关失败用例在 learning-kernel 解决，宿主锁定验证过的不可变产物，不在本仓复制内核。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`packages/workspace-shell/src/core/host-surface.ts:119`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/workspace-shell/src/core/host-surface.ts#L119)、[`packages/workspace-shell/src/core/tool-plugin.ts:41`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/workspace-shell/src/core/tool-plugin.ts#L41)、[`packages/ownclass-web-sdk/src/registries/block-renderer-registry.ts:1`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/ownclass-web-sdk/src/registries/block-renderer-registry.ts#L1)。

## 证据边界与代码定位

本项基于隔离应用中真实学生页面的 Chromium 操作；没有测真实生产数据、iPad Safari 或 Apple Pencil。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/web/src/kernel/KernelAttemptWorkspace.tsx:1084`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/KernelAttemptWorkspace.tsx#L1084)
- [`apps/web/src/kernel/KernelAttemptWorkspace.tsx:1104`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/KernelAttemptWorkspace.tsx#L1104)
- 旧版行为依据：[圈画架构与维护指南.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E5%9C%88%E7%94%BB%E6%9E%B6%E6%9E%84%E4%B8%8E%E7%BB%B4%E6%8A%A4%E6%8C%87%E5%8D%97.md)
