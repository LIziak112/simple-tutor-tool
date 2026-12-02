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

## 证据边界与代码定位

本项基于隔离应用中真实学生页面的 Chromium 操作；没有测真实生产数据、iPad Safari 或 Apple Pencil。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/web/src/kernel/slot-input-renderers.tsx:271`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/slot-input-renderers.tsx#L271)
- [`samples/qm/valid-05-固定项排序.md:1`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/samples/qm/valid-05-%E5%9B%BA%E5%AE%9A%E9%A1%B9%E6%8E%92%E5%BA%8F.md#L1)
- 旧版行为依据：[题型与练习适配设计方案.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E9%A2%98%E7%9B%AE%E6%A8%A1%E5%9E%8B%E4%B8%8E%E7%BB%83%E4%B9%A0%E9%80%82%E9%85%8D/%E9%A2%98%E5%9E%8B%E4%B8%8E%E7%BB%83%E4%B9%A0%E9%80%82%E9%85%8D%E8%AE%BE%E8%AE%A1%E6%96%B9%E6%A1%88.md)
