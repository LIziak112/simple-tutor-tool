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

## 架构验收（与功能标准同时满足）

**适用范围：** 历史迁入。旧库只作导入输入；读回不依赖旧库在线。

- [ ] **责任与接口：** 迁移适配器把旧卷、冻结题修订、阶段和原底图绑定到当前授权节点；标注文档经独立标注存储的版本化接口恢复，原图和矢量是受控资产，不是评分交付。
- [ ] **拒绝的补丁：** 不得以文件哈希或数组下标替代题身份，不改写内核事实表，不通过公开静态目录、当前页面截图或一次空标注覆盖来“恢复”。
- [ ] **验收证据：** 关闭旧库后经本人授权接口按题读回原点列、样式及修订；另验无布局、不同卷同题、已有新版冲突。标注读写不增加交付，也不能读到其他学生的笔迹。

修复 PR 须指出事实由谁写、经哪个接口读、在哪一层验证。优先复用现有接口；保持单向依赖，不跨层直写或复制另一套实现。若改变外部契约，先更新对应共享 schema，在 HTTP 或存储边界校验。 宿主专属映射留在 OwnClass；若缺跨宿主通用保证，用宿主无关失败用例在 learning-kernel 解决，宿主锁定验证过的不可变产物，不在本仓复制内核。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`apps/server/src/multikernel-routes.ts:254`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/multikernel-routes.ts#L254)、[`packages/annotation-store/src/index.ts:1`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/annotation-store/src/index.ts#L1)、[`packages/workspace-shell/src/core/host-surface.ts:119`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/workspace-shell/src/core/host-surface.ts#L119)。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`scripts/migrate-v2-to-v3.mjs:1088`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1088)
- [`apps/server/src/multikernel-routes.ts:270`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/multikernel-routes.ts#L270)
- 旧版行为依据：[手写与同步.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E6%89%8B%E5%86%99%E4%B8%8E%E5%90%8C%E6%AD%A5.md)
