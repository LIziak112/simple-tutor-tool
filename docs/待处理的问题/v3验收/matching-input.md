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

## 证据边界与代码定位

本项基于隔离应用中真实学生页面的 Chromium 操作；没有测真实生产数据、iPad Safari 或 Apple Pencil。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/web/src/kernel/slot-input-renderers.tsx:271`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/slot-input-renderers.tsx#L271)
- [`samples/qm/valid-04-七选五.md:1`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/samples/qm/valid-04-%E4%B8%83%E9%80%89%E4%BA%94.md#L1)
- 旧版行为依据：[题型与练习适配设计方案.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E9%A2%98%E7%9B%AE%E6%A8%A1%E5%9E%8B%E4%B8%8E%E7%BB%83%E4%B9%A0%E9%80%82%E9%85%8D/%E9%A2%98%E5%9E%8B%E4%B8%8E%E7%BB%83%E4%B9%A0%E9%80%82%E9%85%8D%E8%AE%BE%E8%AE%A1%E6%96%B9%E6%A1%88.md)
