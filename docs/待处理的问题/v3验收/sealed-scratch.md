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

## 架构验收（与功能标准同时满足）

**适用范围：** 迁入数据和 v3 原生数据共用读侧；两个入口分别验收。

- [ ] **责任与接口：** 宿主证据服务按当次提交绑定的版本解析演算稿；经授权的只读投影提供给师生。封存证据、可编辑演算稿和正式答案共享身份线索，但不是同一个写入口。
- [ ] **拒绝的补丁：** 不得让详情去找“最新笔记”或任意 blob、把 hasScratch 改成常量 true，或把演算稿改装成正式手写交付。
- [ ] **验收证据：** 构造封存后又编辑的两个版本；通过师生正常路径取回封存的那一版，另测无稿、缺失与未知，不因回看产生写入。

修复 PR 须指出事实由谁写、经哪个接口读、在哪一层验证。优先复用现有接口；保持单向依赖，不跨层直写或复制另一套实现。若改变外部契约，先更新对应共享 schema，在 HTTP 或存储边界校验。 宿主专属映射留在 OwnClass；若缺跨宿主通用保证，用宿主无关失败用例在 learning-kernel 解决，宿主锁定验证过的不可变产物，不在本仓复制内核。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`apps/server/src/contract-dto-builders.ts:551`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/contract-dto-builders.ts#L551)、[`packages/workspace-shell/src/core/tool-plugin.ts:41`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/workspace-shell/src/core/tool-plugin.ts#L41)。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/server/src/contract-dto-builders.ts:562`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/contract-dto-builders.ts#L562)
- [`scripts/migrate-v2-to-v3.mjs:1113`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1113)
- 旧版行为依据：[手写与同步.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E6%89%8B%E5%86%99%E4%B8%8E%E5%90%8C%E6%AD%A5.md)
