# 迁移报告全绿，仍放过误提交与圈画不可读

迁移验证 · 阻断 · **已复现，未修复**（2026-12-02）

14/14、零警告、2 个文件校验成功，报告给出 VERIFIED_PASS；但未交题被交付，圈画读回为空。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 在同一合成在途卷放入仅保存题、真提交题、空白题，再给第一题绑定一笔可校验的圈画。执行正式迁移，比较报告状态和重启后本人读回。
2. 仅在隔离数据目录复测：使用上述合成 v2 数据，执行 `node scripts/migrate-v2-to-v3.mjs --source <合成源目录> --target <新建目标目录>`。以目标目录为 `OWNCLASS_DATA_DIR` 重新打开 v3，勿对既有学习库重迁。
3. 用学生本人会话读 `GET /api/kernel/runs/:runId/bootstrap`，从冻结题标识唯一定位节点，再读 `GET /api/kernel/runs/:runId/view`。 将正式迁移报告的结论与三题的正式交付数和第一题标注接口 `GET /api/v3/annotations/:runId/:nodeId` 的原笔回读逐项比较。

**对照：** 真提交题和未填题的数量都能对上；两份资产也可逐字节核验。只有把语义错配作为失败，才能与这些通过项区分。

## 通过标准

- [ ] 这组已知反例必须让正式放行结果非通过；报告应指出哪项语义不符，不能只给表数、文件哈希或退出码 0。
- [ ] 按冻结版本、真实提交、原判定、可读资产、时限逐项对账。至少区分已验证、明确不适用、缺依据和失败。
- [ ] 修复后的阳性对照须经重开服务的正常师生读侧通过；阴性对照能真的把门禁打红。未经取样或缺映射的高影响数据不计为验证通过。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`scripts/migrate-v2-to-v3.mjs:1330`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1330)
- [`scripts/migrate-v2-to-v3.mjs:1355`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1355)
- 旧版行为依据：[学生作答与讲练.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E5%AD%A6%E7%94%9F%E4%BD%9C%E7%AD%94%E4%B8%8E%E8%AE%B2%E7%BB%83.md)
