# 合并验收：按本次作答保留存疑标记与改答次数

主 PR：[#222](https://github.com/LIziak112/simple-tutor-tool/pull/222)。这是待修问题的分工，不是已修复记录。每份原单的复现、反例、全部通过标准、架构验收及基线证据均原样保留；组内各项都须分别通过。

**为什么一起修：** 从旧 responses 的同一行找回本次作答、冻结题的非评分学习记录，经授权题级读侧交付两项独立数据。两项均不可由最终判分或正式提交反推。

**共用的复验场景：** 给同一题的两次作答都保留一次交付，却分别设置存疑/未标及改答 4/0 次。重迁、重开、重放后核实原值、题与账号隔离，再与无来源的对照比较。

**不能合并的职责：** 标记是可撤销的选择，次数是编辑历史，仍分别保留来源和缺失语义；不是同一个事件，不新增泛用内核字段，也不把旧焦点秒数混进这项修复。

| 原 PR | 完整验收原文 | 首要可观察结果 |
| --- | --- | --- |
| [#222](https://github.com/LIziak112/simple-tutor-tool/pull/222) | [旧题上的“存疑”标记在教师作答详情中消失](./student-flag.md) | 原来标记存疑的题按该次作答回读为 unsure；本来未标或提交前取消的仍为 null。 |
| [#223](https://github.com/LIziak112/simple-tutor-tool/pull/223) | [历史改答次数被替换为交付次数](./answer-change-count.md) | 两条历史样本分别回读 4 和 0，不把首次提交本身算作一次改答。 |

复现基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧行为对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。只使用合成数据和隔离目录；没有以此批准线上回填、内核 CCR 或对普通学生放宽公布规则。
