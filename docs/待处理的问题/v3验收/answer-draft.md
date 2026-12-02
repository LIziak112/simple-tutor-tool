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

## 证据边界与代码定位

本项基于隔离应用中真实学生页面的 Chromium 操作；没有测真实生产数据、iPad Safari 或 Apple Pencil。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/web/src/kernel/KernelAttemptWorkspace.tsx:285`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/KernelAttemptWorkspace.tsx#L285)
- [`apps/web/src/kernel/KernelAttemptWorkspace.tsx:642`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/kernel/KernelAttemptWorkspace.tsx#L642)
- 旧版行为依据：[学生作答与讲练.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E5%AD%A6%E7%94%9F%E4%BD%9C%E7%AD%94%E4%B8%8E%E8%AE%B2%E7%BB%83.md)
