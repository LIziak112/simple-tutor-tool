# 合并验收：配对和排序使用结构化输入

主 PR：[#217](https://github.com/LIziak112/simple-tutor-tool/pull/217)。这是待修问题的分工，不是已修复记录。每份原单的复现、反例、全部通过标准、架构验收及基线证据均原样保留；组内各项都须分别通过。

**为什么一起修：** 两个题型都漏过 SlotInputRegistry 而落入通用文本框。各自注册输入控件，复用公开条目、按 ID 编解码、保稿、服务端评判与读回这条路径。

**共用的复验场景：** 用仓内七选五与固定项排序样例各发布一卷。检查部分作答刷新恢复，完成后按 ID 核对师生读回；排序同时走键盘和触控，配对验证槽位和候选，检查公布前的实际载荷。

**不能合并的职责：** 配对提交 slotId 到 optionId 的映射，排序提交有序 itemId；不强行统一这两种值，不下发参考映射、参考顺序或干扰项标识来实现界面。

| 原 PR | 完整验收原文 | 首要可观察结果 |
| --- | --- | --- |
| [#217](https://github.com/LIziak112/simple-tutor-tool/pull/217) | [配对题退化为一个文本框，学生看不到候选项](./matching-input.md) | 样例中每个空都可用原生或等价可访问控件选取，七个候选的正文能阅读；只填部分可保稿。 |
| [#218](https://github.com/LIziak112/simple-tutor-tool/pull/218) | [排序题退化为文本框，固定项和候选段落不可操作](./ordering-input.md) | 样例的候选段落、固定位置和可移动项清楚可见；触屏和键盘均能完成排序，固定项不能被移动。 |

复现基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧行为对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。只使用合成数据和隔离目录；没有以此批准线上回填、内核 CCR 或对普通学生放宽公布规则。
