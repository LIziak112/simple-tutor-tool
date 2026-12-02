# 学生有权打开原作答，随笔的“查看来源”仍不可用

历史读回 · 重要 · **已复现，未修复**（2026-12-02）

原作答上下文可读；随笔来源接口却返回 kind=unavailable。该接口当前固定给出不可用，不只是旧上下文 ID 的问题。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 以随笔作者本人读取一条带题目锚点的随笔。单独确认该学生能打开对应作答，再打开随笔的查看来源；无来源随笔作对照。
2. 仅在隔离数据目录复测：使用上述合成 v2 数据，执行 `node scripts/migrate-v2-to-v3.mjs --source <合成源目录> --target <新建目标目录>`。以目标目录为 `OWNCLASS_DATA_DIR` 重新打开 v3，勿对既有学习库重迁。
3. 用随笔作者的会话读 `GET /api/student/memos`，按随笔标识选择记录，不按列表次序。 读 `GET /api/student/memos/:id/source-target`；另由同一学生读 `GET /api/student/attempts/:attemptId/context` 确认其可打开。

**对照：** 直接打开该作答成功，来源跳转却不可用；不要把无锚随笔变成可跳转作为修复。

## 通过标准

- [ ] 在已映射且仍可读的作答中，按钮能定位到原卷原题，而非首页或第一题。
- [ ] 无锚、已删除或不再有权查看的来源保持不可用，不返回无权访问的题目和内部标识；随笔正文不受影响。
- [ ] 同时覆盖 v3 新建与迁入的有锚随笔；只改随笔列表里的 ID 不算通过。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/server/src/student-portal-routes.ts:1135`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/student-portal-routes.ts#L1135)
- [`apps/web/src/features/memos/MemoMetadata.tsx:48`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/web/src/features/memos/MemoMetadata.tsx#L48)
- 旧版行为依据：[随笔查找与分享.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E9%9A%8F%E7%AC%94%E6%9F%A5%E6%89%BE%E4%B8%8E%E5%88%86%E4%BA%AB.md)
