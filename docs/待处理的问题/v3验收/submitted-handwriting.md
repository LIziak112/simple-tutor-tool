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

## 架构验收（与功能标准同时满足）

**适用范围：** 迁入数据和 v3 原生数据共用读侧；两个入口分别验收。

- [ ] **责任与接口：** 手写资产经正式 artifact driver 冻结；授权读侧从该次交付的 ArtifactRef 取证据，宿主教师/学生 DTO 投影，UI 只读展示。迁入同样要建立可核实的版本绑定。
- [ ] **拒绝的补丁：** 不得从草稿、最新图片或公开文件路径补一张看似相同的图；不要把答题文字当成手写，或让页面直读存储。
- [ ] **验收证据：** 对同题两次作答、纯文字题和已有新草稿分别读回；验证所读来源就是目标交付的冻结引用、点列与图片，且访问范围正确。

修复 PR 须指出事实由谁写、经哪个接口读、在哪一层验证。优先复用现有接口；保持单向依赖，不跨层直写或复制另一套实现。若改变外部契约，先更新对应共享 schema，在 HTTP 或存储边界校验。 宿主专属映射留在 OwnClass；若缺跨宿主通用保证，用宿主无关失败用例在 learning-kernel 解决，宿主锁定验证过的不可变产物，不在本仓复制内核。

实现提交须附 `npm run build && npm run gate:all` 的实际结果（锁、纯度、依赖方向和类型），以及本项正反例。触及 32 个锁定文件须事先获人工 CCR；本验收单不是批准。功能表现正确但越层，或仅门禁绿而行为未证实，均不通过。

架构依据：[`AGENTS.md:5`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/AGENTS.md#L5)、[`packages/ownclass-plugins/src/drivers/ink-artifact-driver.ts:1`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/ownclass-plugins/src/drivers/ink-artifact-driver.ts#L1)、[`packages/workspace-shell/src/core/frozen-replay-model.ts:8`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/packages/workspace-shell/src/core/frozen-replay-model.ts#L8)、[`apps/server/src/contract-dto-builders.ts:551`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/contract-dto-builders.ts#L551)。

## 证据边界与代码定位

本项基于合成旧库与隔离目标库；没有检查真实师生数据，没有完成生产迁移或回填验收。 此文档定义如何验收，不代表以下问题已经修复。

- [`apps/server/src/contract-dto-builders.ts:562`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/apps/server/src/contract-dto-builders.ts#L562)
- [`scripts/migrate-v2-to-v3.mjs:1129`](https://github.com/LIziak112/simple-tutor-tool/blob/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8/scripts/migrate-v2-to-v3.mjs#L1129)
- 旧版行为依据：[手写与同步.md](https://github.com/LIziak112/simple-tutor-tool/blob/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908/docs/%E7%BA%A6%E5%AE%9A/%E6%89%8B%E5%86%99%E4%B8%8E%E5%90%8C%E6%AD%A5.md)
