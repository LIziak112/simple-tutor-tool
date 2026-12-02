# 未提交的旧答案被迁移为正式交付

历史迁移 · 阻断 · **已复现，未修复**（2026-12-02）

源逐题提交数是 0、1、0；学生投影却有 1、1、0 次交付，第一题被标为已完成。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 在同一份逐题反馈的在途卷放三道题：第一题只保存选项 A；第二题主动提交 A；第三题不填。迁移后用原学生重新打开该卷，逐题比较正式交付数、完成状态和可编辑的草稿。
2. 仅在隔离数据目录复测：使用上述合成 v2 数据，执行 `node scripts/migrate-v2-to-v3.mjs --source <合成源目录> --target <新建目标目录>`。以目标目录为 `OWNCLASS_DATA_DIR` 重新打开 v3，勿对既有学习库重迁。
3. 用学生本人会话读 `GET /api/kernel/runs/:runId/bootstrap`，从冻结题标识唯一定位节点，再读 `GET /api/kernel/runs/:runId/view`。 在同一在途错题练习卷的三题分别核对 `attempts[].deliveries.length` 之和与 `completed`；草稿能否读回须另外验证。

**对照：** 本例未交、真交、未填在 v2 的逐题提交时间分别为空、非空、空。真交题与空白题的交付数在 v3 没变。

## 通过标准

- [ ] 只保存题仍可读回原选项 A 和对应草稿版本；未完成，不产生正式交付或判分记录（不是判 0 分）。不能靠删掉草稿让计数归零。
- [ ] 真提交题恰好保留 1 次交付和原判定，空白题不新增答案。恢复后刷新、重试仍如此。
- [ ] 另测旧版整卷已交但没有逐题提交时间的卷：应保留历史交付，不能把所有空时间一律当作草稿。

## 架构验收（与功能标准同时满足）

**适用范围：** 历史迁入。旧库只作导入输入；读回不依赖旧库在线。

- [ ] **责任与接口：** 迁移适配器按旧工作流和卷、题的提交凭据分类。未交内容归受控宿主草稿端口，真实交付才进入内核支持的命令或历史恢复协议；学生的完成状态只读服务端投影。
- [ ] **拒绝的补丁：** 不得用 submit_delivery 保存编辑稿，也不得保留错误交付、只在页面隐藏“已完成”，或靠删除草稿对平数量。
- [ ] **验收证据：** 在旧库不可访问时用学生身份重开；同时检查草稿原值、编辑版本与服务端交付数 0/1/0。再测已交整卷无逐题时间、重迁及已有 v3 新稿三种边界。

修复 PR 须指出事实由谁写、经哪个接口读、在哪一层验证。优先复用现有接口；保持单向依赖，不跨层直写或复制另一套实现。若改变外部契约，先更新对应共享 schema，在 HTTP 或存储边界校验。 宿主专属映射留在 OwnClass；若缺跨宿主通用保证，用宿主无关失败用例在 learning-kernel 解决，宿主锁定验证过的不可变产物，不在本仓复制内核。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`scripts/migrate-v2-to-v3.mjs:1113`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1113)、[`AGENTS.md:24`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L24)。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`scripts/migrate-v2-to-v3.mjs:1107`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1107)
- [`scripts/migrate-v2-to-v3.mjs:1129`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1129)
- 旧版行为依据：[学生作答与讲练.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E5%AD%A6%E7%94%9F%E4%BD%9C%E7%AD%94%E4%B8%8E%E8%AE%B2%E7%BB%83.md)
