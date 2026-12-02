# 迁移中的限时作业失去原截止时间

历史迁移 · 阻断 · **已复现，未修复**（2026-12-02）

旧限时卷返回 deadline=null、deadlinePassed=false，与不限时卷相同；v3 新开限时卷正确返回 10:25。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 旧限时卷 10:00 UTC 开始、限时 300 秒、10:05 到期；另建不限时对照。迁移后在 10:20 以本人登录读作业会话，再于 10:20 新开一份五分钟卷。
2. 仅在隔离数据目录复测：使用上述合成 v2 数据，执行 `node scripts/migrate-v2-to-v3.mjs --source <合成源目录> --target <新建目标目录>`。以目标目录为 `OWNCLASS_DATA_DIR` 重新打开 v3，勿对既有学习库重迁。
3. 按作业读取 `GET /api/student/assignments/:id/session` 的 `attempt.view.effectiveDeadline` 和 `deadlinePassed`。本例把测试服务时钟固定为 10:20 UTC。

**对照：** 用同一服务时钟读取旧不限时卷；再原生新开五分钟卷。前者无期限，后者的期限为 10:25。

## 通过标准

- [ ] 迁移卷保持 10:05 UTC 的绝对截止，10:20 被判为已到期而不是重新起表。不限时卷仍没有截止时间。
- [ ] 分别测试截止前、截止瞬间、宽限内和宽限后；投影和服务端允许操作一致，只在原策略允许的条件下补传已写稿。
- [ ] 服务重启、换设备或重复迁移不延长时限，已提交卷不能因此变回可写。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`scripts/migrate-v2-to-v3.mjs:1074`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1074)
- [`apps/server/src/assignment-service.ts:307`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/assignment-service.ts#L307)
- 旧版行为依据：[学生作答与讲练.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E5%AD%A6%E7%94%9F%E4%BD%9C%E7%AD%94%E4%B8%8E%E8%AE%B2%E7%BB%83.md)
