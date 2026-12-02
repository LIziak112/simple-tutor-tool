# 已提交的正式手写只剩结论文字，教师看不到推导

历史读回 · 阻断 · **已复现，未修复**（2026-12-02）

正式笔迹正文和 PNG 均复制成功；已提交的文字“4”能读，教师详情 ink 却为 null。没有证据表明所有底层文件被删除。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 在旧解答题保存一笔两点的正式手写和 PNG，令 responses.ink_id 指向同卷同题的 ink 行，同时提交最终文字“4”。迁移后由教师读该作答。
2. 仅在隔离数据目录复测：使用上述合成 v2 数据，执行 `node scripts/migrate-v2-to-v3.mjs --source <合成源目录> --target <新建目标目录>`。以目标目录为 `OWNCLASS_DATA_DIR` 重新打开 v3，勿对既有学习库重迁。
3. 由学生在 `GET /api/student/records` 中按该作业找到本次作答，再由该学生的教师读取 `GET /api/teacher/attempts/:attemptId`。 同题同时检查 `answer` 与 `ink`；源 `responses.ink_id` 与 `ink` 的题号、作答均须匹配。

**对照：** 最终文字“4”可读且两个资产已复制，仍读不到手写。另留纯文字作答验证不会补造手写。

## 通过标准

- [ ] 授权教师和学生本人在各自允许的回看入口均可看见该次交付的原始推导；至少核对两点、尺寸和对应图片，不以文字结论代替笔迹。
- [ ] 只有文字的题仍没有手写；同题另一作答或另一学生的手写不串入，后写草稿不覆盖已交版本。
- [ ] 重启后仍可按题读取；源矢量或图片缺失时明确标为待核对，不伪造空白手写图。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/server/src/contract-dto-builders.ts:562`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/contract-dto-builders.ts#L562)
- [`scripts/migrate-v2-to-v3.mjs:1129`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1129)
- 旧版行为依据：[手写与同步.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E6%89%8B%E5%86%99%E4%B8%8E%E5%90%8C%E6%AD%A5.md)
