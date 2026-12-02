# 旧卷已封存演算纸，迁移后教师详情显示无草稿

历史读回 · 阻断 · **已复现，未修复**（2026-12-02）

源库能连到 1 份 frozen 证据，版本正文文件也到了目标；教师详情仍返回 hasScratch=false，与无稿题相同。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 用普通题建立有效 notes、note_versions 和 submission_evidence：明确引用第 1 版，内含一笔两点与内容哈希。迁移并以教师身份读该学生的作答详情，与无稿题对照。
2. 仅在隔离数据目录复测：使用上述合成 v2 数据，执行 `node scripts/migrate-v2-to-v3.mjs --source <合成源目录> --target <新建目标目录>`。以目标目录为 `OWNCLASS_DATA_DIR` 重新打开 v3，勿对既有学习库重迁。
3. 由学生在 `GET /api/student/records` 中按该作业找到本次作答，再由该学生的教师读取 `GET /api/teacher/attempts/:attemptId`。 源 `submission_evidence.version_id` 精确指向已封存的第 1 版；记录该版本笔迹而非仅记文件数，检查教师详情的 `hasScratch` 与打开证据的结果。

**对照：** 同批没有笔记的题正确返回 false；有封存稿的题也返回 false，两者无法区分。

## 通过标准

- [ ] 本人结果页及授权教师读到的证据均能追溯到本次提交所绑定的版本；笔画与原稿一致，已封存版本不可编辑。
- [ ] 有较新演算稿或订正稿时，不用“最新版本”替换当时封存的版本。
- [ ] 确无稿、明确缺稿、历史未核实和已封存四类不能坍缩为同一个“无草稿”；重迁不新增或改写历史证据。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/server/src/contract-dto-builders.ts:562`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/contract-dto-builders.ts#L562)
- [`scripts/migrate-v2-to-v3.mjs:1113`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1113)
- 旧版行为依据：[手写与同步.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E6%89%8B%E5%86%99%E4%B8%8E%E5%90%8C%E6%AD%A5.md)
