# 正式手写运笔期间没有墨，直到抬笔才显示

学生工作台 · 重要 · **已复现，未修复**（2026-12-02）

按下移动时画布透明，抬笔后同一区域才出现墨迹。仅是渲染时机问题，不等于笔画已经持久化。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 在可写手写板按住指针并移动，经过两个动画帧后读取画布像素；继续保持按下，然后抬笔再测一次。
2. 在 Chromium 的空白正式手写板按下指针，分八次移动，从同一画布在抬笔前后各等两帧并比较非透明像素。

**对照：** 同一笔、同一画布：移动时无墨、抬笔后有墨；排除了整张画布始终无法渲染。

## 通过标准

- [ ] 不抬笔时已接受的样点逐帧可见；抬笔后只有一份完整笔画，无重影和跳点。
- [ ] 撤销、擦除、旋转/分栏变化、取消指针后预览与最终矢量一致；临时预测点不进入存档。
- [ ] Chromium 像素测试和真实 iPad/Pencil 分别验收；手指滚动不画线，笔写时能立即看见笔尖后的笔迹。

## 架构验收（与功能标准同时满足）

**适用范围：** v3 原生路径。用新建的内容或作答验收，不以恢复旧库为前提。

- [ ] **责任与接口：** ink-kit 提供与业务无关的活动笔画和完成笔画，显示层负责逐帧绘制；工作台仍由同一指针租约协调。只有确认后的样点交给宿主保存。
- [ ] **拒绝的补丁：** 不得在工作台复制一套采样引擎，给共享 ink-kit 引入作答、服务端或存储依赖，或把预测像素作为提交证据。
- [ ] **验收证据：** 同一笔从按下、移动、抬笔到撤销，比较移动时像素与最终持久化点列；覆盖取消手势，另用真实 iPad/Pencil 核对笔写手指滚。

修复 PR 须指出事实由谁写、经哪个接口读、在哪一层验证。优先复用现有接口；保持单向依赖，不跨层直写或复制另一套实现。若改变外部契约，先更新对应共享 schema，在 HTTP 或存储边界校验。 宿主专属映射留在 OwnClass；若缺跨宿主通用保证，用宿主无关失败用例在 learning-kernel 解决，宿主锁定验证过的不可变产物，不在本仓复制内核。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`packages/kits/ink-kit/src/index.ts:180`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/kits/ink-kit/src/index.ts#L180)、[`packages/workspace-shell/src/core/activation-controller.ts:1`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/workspace-shell/src/core/activation-controller.ts#L1)、[`scripts/check-deps.mjs:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/check-deps.mjs#L5)。

## 证据边界与代码定位

本项基于隔离应用中真实学生页面的 Chromium 操作；没有测真实生产数据、iPad Safari 或 Apple Pencil。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/web/src/kernel/KernelInkPad.tsx:105`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/KernelInkPad.tsx#L105)
- [`packages/kits/ink-kit/src/index.ts:180`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/kits/ink-kit/src/index.ts#L180)
- 旧版行为依据：[手写与同步.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E6%89%8B%E5%86%99%E4%B8%8E%E5%90%8C%E6%AD%A5.md)
