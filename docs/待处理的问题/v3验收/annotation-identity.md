# 旧题面圈画文件复制成功，学生却读不到原稿

历史迁移 · 阻断 · **已复现，未修复**（2026-12-02）

正式报告校验通过 2 个文件；同一学生读该题得到 revision=0、draft=null，两点均不可见。

## 如何复现

基线：[v3 c0b7528b](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)；旧版对照：[v2 49a3fb07](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。

1. 在未提交的冻结题上准备一笔两点圈画、ready PNG 和布局。校验底图修订号等于该题的 responses.id；迁移后重开服务，从学生自己的题面标注入口读取。
2. 仅在隔离数据目录复测：使用上述合成 v2 数据，执行 `node scripts/migrate-v2-to-v3.mjs --source <合成源目录> --target <新建目标目录>`。以目标目录为 `OWNCLASS_DATA_DIR` 重新打开 v3，勿对既有学习库重迁。
3. 用学生本人会话读 `GET /api/kernel/runs/:runId/bootstrap`，从冻结题标识唯一定位节点，再读 `GET /api/kernel/runs/:runId/view`。 以所得节点读 `GET /api/v3/annotations/:runId/:nodeId`。源 `phase=scratch`、`revision=1`、`whole-question-v1`，PNG 600×400；原笔两点 (12,34)、(56,78)，压感 0.5、0.8，相对时间 0、25，笔宽 6。

**对照：** 检查底图引用、题修订和本人均一致；源 PNG 与目标 PNG 相同，目标压缩正文解压后与源正文相同。文件传输成功是对照，不是笔迹恢复的证据。

## 通过标准

- [ ] 唯一匹配的冻结题返回原稿：点坐标、压感、时间、颜色和笔宽与源文档一致；传输字节与解压后的正文哈希分别按原口径校验。
- [ ] 相同题号出现在不同卷时不串稿；已封存版本只读。没有足够几何证据的旧稿保留原件并说明可回看或导出的范围，不伪造可续写。
- [ ] 重复回填不产生另一份稿，不覆盖已在 v3 写入的新版本；仅复制文件或返回空数组都不算通过。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`scripts/migrate-v2-to-v3.mjs:1088`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1088)
- [`apps/server/src/multikernel-routes.ts:270`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/multikernel-routes.ts#L270)
- 旧版行为依据：[手写与同步.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E6%89%8B%E5%86%99%E4%B8%8E%E5%90%8C%E6%AD%A5.md)
