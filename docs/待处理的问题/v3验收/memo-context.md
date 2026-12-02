# 同一条随笔的锚点和学习上下文指向两个卷号

历史迁移 · 重要 · **已复现，未修复**（2026-12-02）

有锚随笔的 anchor 已映射到新作答，context 内仍是旧作答号；两条随笔的正文都存在。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 保存一条有题目来源的随笔，使 anchor.attemptId 与 context.session.attemptId 在源库相同；另存无锚随笔。迁移后用同一学生读随笔列表，与该学生的作答记录比对。
2. 仅在隔离数据目录复测：使用上述合成 v2 数据，执行 `node scripts/migrate-v2-to-v3.mjs --source <合成源目录> --target <新建目标目录>`。以目标目录为 `OWNCLASS_DATA_DIR` 重新打开 v3，勿对既有学习库重迁。
3. 用随笔作者的会话读 `GET /api/student/memos`，按随笔标识选择记录，不按列表次序。 再在 `GET /api/student/records` 中确认当前可读的作答标识，分别与 anchor、context 比较。

**对照：** 两条随笔正文都在；有锚记录只有 anchor 与新作答一致，无锚记录应保持无锚。

## 通过标准

- [ ] 已唯一映射的随笔，其锚点及上下文指向同一份实际可读的历史作答，并逐项核对题修订及题号。
- [ ] 无来源随笔仍无来源；无法映射的不猜目标，保留正文并说明不可定位。
- [ ] 重复迁移不改写已经正确的引用，不增加随笔；无需依靠“查看来源”按钮也能独立验证两处身份一致。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`scripts/migrate-v2-to-v3.mjs:1252`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1252)
- [`scripts/migrate-v2-to-v3.mjs:1257`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1257)
- 旧版行为依据：[随笔查找与分享.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E9%9A%8F%E7%AC%94%E6%9F%A5%E6%89%BE%E4%B8%8E%E5%88%86%E4%BA%AB.md)
