# 合并验收：随笔来源从身份映射到授权跳转

主 PR：[#209](https://github.com/LIziak112/simple-tutor-tool/pull/209)。这是待修问题的分工，不是已修复记录。每份原单的复现、反例、全部通过标准、架构验收及基线证据均原样保留；组内各项都须分别通过。

**为什么一起修：** 随笔的 anchor 与 context 描述同一来源。导入时转换同一组作答和冻结题标识；来源解析服务再用当前身份判定可否跳回该题。

**共用的复验场景：** 对同一学生的迁入和原生随笔，分别核对两处标识、目标卷本身的可读性、点击后打开的卷题。覆盖无锚、缺映射、目标删除或权限已撤，拒绝时保留随笔正文。

**不能合并的职责：** 映射正确不等于有权访问。不能让页面修旧 ID、直接拼 URL，或用无权目标的信息解释失败。

| 原 PR | 完整验收原文 | 首要可观察结果 |
| --- | --- | --- |
| [#209](https://github.com/LIziak112/simple-tutor-tool/pull/209) | [同一条随笔的锚点和学习上下文指向两个卷号](./memo-context.md) | 已唯一映射的随笔，其锚点及上下文指向同一份实际可读的历史作答，并逐项核对题修订及题号。 |
| [#210](https://github.com/LIziak112/simple-tutor-tool/pull/210) | [学生有权打开原作答，随笔的“查看来源”仍不可用](./memo-navigation.md) | 在已映射且仍可读的作答中，按钮能定位到原卷原题，而非首页或第一题。 |

复现基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧行为对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。只使用合成数据和隔离目录；没有以此批准线上回填、内核 CCR 或对普通学生放宽公布规则。
