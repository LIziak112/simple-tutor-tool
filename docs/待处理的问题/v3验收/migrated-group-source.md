# 旧练习迁移后，教师库只剩子题，没有材料和组

历史迁移 · 重要 · **已复现，未修复**（2026-12-02）

迁移库有子题，却没有这段材料和组声明；直接导入的教师库同时保留二者。此项只验源内容重建。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 在 v2 建一份练习：独立材料含“甲班收到了二十八本书”，题组引用该材料和一道子题。在迁移后的教师单元原文中查材料和组；另将同一份完整 Markdown 直接导入 v3。
2. 仅在隔离数据目录复测：使用上述合成 v2 数据，执行 `node scripts/migrate-v2-to-v3.mjs --source <合成源目录> --target <新建目标目录>`。以目标目录为 `OWNCLASS_DATA_DIR` 重新打开 v3，勿对既有学习库重迁。
3. 新建一个独立 `material` 块、一个同时 `::ref{material=…}` 和 `::ref{question=…}` 的 `group` 块，以及一题不含直接材料引用的 `question`。 迁移后检查该单元在 `host_library_units.markdown` 保存的教师原文，并与教师直接导入这份完整源文的结果比较。

**对照：** 基线实际核过教师库持久化的原文：直接导入可同时找到材料和组；迁移原文只找得到题。学生端是否可读不是本项的判断依据。

## 通过标准

- [ ] 迁移单元能重解析出原材料、组标题、组成员次序、稳定引用和题内直接引用；材料正文逐段可读。
- [ ] 两组共用材料不重复造材料；不含组的普通题仍可编辑和重新发布。
- [ ] 教师重开或重新发布不会把同卷内容丢失。学生组级材料的公开投影另行验证，不以教师原文存在作为其通过证据。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`scripts/migrate-v2-to-v3.mjs:97`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L97)
- [`scripts/migrate-v2-to-v3.mjs:533`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L533)
- 旧版行为依据：[题型与练习适配设计方案.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E9%A2%98%E7%9B%AE%E6%A8%A1%E5%9E%8B%E4%B8%8E%E7%BB%83%E4%B9%A0%E9%80%82%E9%85%8D/%E9%A2%98%E5%9E%8B%E4%B8%8E%E7%BB%83%E4%B9%A0%E9%80%82%E9%85%8D%E8%AE%BE%E8%AE%A1%E6%96%B9%E6%A1%88.md)
