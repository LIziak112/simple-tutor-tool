# 未提交的选项刷新即丢，页面却显示“实时保存”

学生工作台 · 阻断 · **已复现，未修复**（2026-12-02）

页面显示“实时保存”，已选数却从 1 变 0；主动提交能够判对。普通编辑期间未观察到草稿保存请求。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 在普通单选题选第一项，不点提交，记录已选数和保存文案；销毁页面后重新打开。之后主动提交同一选项，作为交付正常的对照。
2. 在已加载的题卡点击选项，记下选中数与保存状态；整页刷新而非折叠组件，保持原账号、同一作答和题目。

**对照：** 同一题重新选中并主动提交，页面得到“回答正确”；交付链可用不能证明编辑稿已保存。

## 通过标准

- [ ] 不提交也能在重开后恢复原选项和版本；同样覆盖文字及结构化答案。交付数为零，不能靠静默提交来保稿。
- [ ] 本机事务成功前不显示已保存，服务器确认前不显示已同步；读失败不初始化空稿，模拟配额失败时保留编辑并阻止丢稿刷新。
- [ ] 验证离线保存、切题、换号、两个设备修改同题和迟到回执。旧账号不可覆盖新账号，冲突时保留双方版本。

## 架构验收（与功能标准同时满足）

**适用范围：** v3 原生路径。用新建的内容或作答验收，不以恢复旧库为前提。

- [ ] **责任与接口：** 输入控件只上报编辑，宿主草稿端口按账号、run、冻结题和槽位隔离并持久化，云端确认有单独版本；正式提交由服务端允许的命令触发。
- [ ] **拒绝的补丁：** 不得让 React 内存、debounce 结束或发出请求充当已存回执；不靠静默 submit_delivery 保稿，不从退役作答页引进第二套状态机。
- [ ] **验收证据：** 从真实输入控件到宿主端口验证事务成功后重开恢复、失败时不显示已保存；跨账号与迟到回执不串稿，全过程正式交付为零。

修复 PR 须指出事实由谁写、经哪个接口读、在哪一层验证。优先复用现有接口；保持单向依赖，不跨层直写或复制另一套实现。若改变外部契约，先更新对应共享 schema，在 HTTP 或存储边界校验。 宿主专属映射留在 OwnClass；若缺跨宿主通用保证，用宿主无关失败用例在 learning-kernel 解决，宿主锁定验证过的不可变产物，不在本仓复制内核。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`packages/workspace-shell/src/core/tool-plugin.ts:41`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/workspace-shell/src/core/tool-plugin.ts#L41)、[`packages/workspace-shell/src/core/frozen-replay-model.ts:8`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/workspace-shell/src/core/frozen-replay-model.ts#L8)、[`AGENTS.md:24`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L24)。

## 证据边界与代码定位

本项基于隔离应用中真实学生页面的 Chromium 操作；没有测真实生产数据、iPad Safari 或 Apple Pencil。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/web/src/kernel/KernelAttemptWorkspace.tsx:285`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/KernelAttemptWorkspace.tsx#L285)
- [`apps/web/src/kernel/KernelAttemptWorkspace.tsx:642`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/KernelAttemptWorkspace.tsx#L642)
- 旧版行为依据：[学生作答与讲练.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E5%AD%A6%E7%94%9F%E4%BD%9C%E7%AD%94%E4%B8%8E%E8%AE%B2%E7%BB%83.md)
