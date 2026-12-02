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

## 证据边界与代码定位

本项基于隔离应用中真实学生页面的 Chromium 操作；没有测真实生产数据、iPad Safari 或 Apple Pencil。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/web/src/kernel/KernelInkPad.tsx:105`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/KernelInkPad.tsx#L105)
- [`packages/kits/ink-kit/src/index.ts:180`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/kits/ink-kit/src/index.ts#L180)
- 旧版行为依据：[手写与同步.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E6%89%8B%E5%86%99%E4%B8%8E%E5%90%8C%E6%AD%A5.md)
