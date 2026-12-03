# v3 修复阶段交接

本地分支 `fix/v3-verified-repairs-stage` 从 #229 已交付后端 `118ea46cfa5e55c848f24f5e1a560684b14040a2` 切出。#212 和 #214 的源码复验头为 `b0c8dc502894c0c710e3394a77c1014088b315b2`，原交接 `560aa492d3ee4e220320726ef9a2a3d0c732d47c` 是本次 #216 的直接父提交。新合流的独立复验待执行。

## 纳入

| 范围 | 本地提交 | Git 来源与移植边界 |
| --- | --- | --- |
| #212 工作台草稿恢复和交付重放 | `f772a686c9360e0dfb5b0d2d3b1a920281878c16` | 原修复 `67bb7d5481c8f1b4a5cce38e4ea666471c5b3f2e`，父 `e5d246a8a8868a2ac25e99f2be5c1d7b7ba19bf8`，原验收 `dda3101aab2a745d2090c1332ed66f82a25035a1`。逐字应用工作台补丁，摘取两个合成浏览器用例和 Python 探针。 |
| #214 运笔实时绘制、擦除取消与完成 | `b0c8dc502894c0c710e3394a77c1014088b315b2` | 原修复 `4de6cc3176569ac4b0230af288b7cad270c86083`，旧 PR `51834076ea7ef3f457bcf8bd0fcbc21d2ac0c3f6`。底座中手写板和 ink-kit 生产文件与旧起点 `c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8` 的 blob 一致。精确导入手写板、共享引擎及其两个测试文件。 |
| #216 材料圈画保存、分栏和换肤 | 本次提交 | 原实现 `fe86d2ed87da567bede4086f5fe1b746cb4ca982`，旧 PR `f03fc069e99a5e788a0d30553903d3d29f998870`，依次为 `8b7e06a9082fe93365f004463271cf2165319a83` 和 `b47d5d6b00bbe9ed5bc1ceb9a946f50e05f2bdc5`。复用已验面板和 CSS，通过现有 `BlockHost.renderOverlay` 挂载。沿用现有 IndexedDB 写入和候选的单稿读取，读写均遵守现有删除标记。 |

#212 的父提交和 #229 底座的工作台文件同为 blob `12dac69c1eec60900c1e4908fa9885d5ea71f7a0`。原 #211 后端祖先依次为 `4318a2e1a0a6ba00b9056c20f797960d2eb724f3`、`ce4c1847d893ee782c5495b5ace3606af386887f`、`e5d246a8a8868a2ac25e99f2be5c1d7b7ba19bf8`。这三个提交用于核对依赖。两个 #212 正式页用例直接使用 #229 的草稿、冻结和交付接口并通过，因此祖先差异无需移植。后端、annotation-store、依赖清单和全部 32 个锁定文件与 #229 底座一致。

## 阻塞及排除

- #207、#211、#215、#217、#218 由各自工作树处理。材料编号、题型控件、评卷、旧 PR 草稿适配、题干圈画、演算纸和 #218 均未导入。旧 #216、#217 的 annotation-store blob（`778d7c598c14d3f6596635eda02d4885dae4b140`、`de5b7eb3d20d60ea241b27fce4aca7e1a120b0cb`）与底座 `53c0b4159f695c2bc4128604bab74929666a9ef2` 不同。旧 #216 的差异会替换现有历史标注表定义，整枝合入风险已留差异证据。
- #214 的实际 iPad/Pencil 验收仍待进行。仅将本文件所列已执行项目标记通过，待验条目与白皮书状态保持待复核。

## 实测和复跑

所有浏览器、API 和数据库场景均使用新建合成库、动态本机端口。Chromium 133.0.6943.0 屏蔽非本机请求。重型步骤共用 `/workspace/shared/ownclass-v3-parity-yUdrJyZq/parallel-229/heavy.lock`。

| 检查 | 实测结果 | `.audit/verified-stage/` 下的证据 |
| --- | --- | --- |
| 原样依赖及门禁（#212/#214 阶段） | Node 24.22.3、npm 11.19.1。原清单上的 `npm ci --offline --no-audit --no-fund`、根构建、`gate:all`、Web 构建均通过。32 个锁定文件逐项通过 SHA-256 核验。 | `environment.txt`、`npm-ci.log`、`build.log`、`gate.log`、`web-build.log`、`results.txt` |
| #212 Chromium 正式答题页 | 两个用例通过。未交刷新前后均为 489 个非透明像素，无冻结或交卷请求。覆盖稿件写失败、账号和题目切换、丢回执和重启后的精确重放。操作号及冻结引用一致，最终只有一次交付，师生读回相同点列。 | `chromium-212.log` |
| #212 合成旧卷迁移 | 通过 #200 定向测试。只保存、已交、空白的交付数为 0/1/0，与整卷已交对照一致；核对草稿版本和重启回读。 | `migration-212.log` |
| #214 Chromium 正式答题页与独立 SQLite 夹具 | 正式页运笔有墨，擦除预览归零，取消后恢复原 796 个像素与原草稿，完成擦除后刷新为零。夹具核对九个落点、取消前后仍只写一次、成功擦除新增一次写入并存有删除标记；触控滚动和取消画笔通过。 | `chromium-214.log`、`browser-214/last-run.txt`（截图和原始日志目录） |
| 本地 Git | 核对旧 PR refs、父链、blob、路径级补丁和 `git apply --check`，再提交核准路径。 | `git-preflight.txt`、`212-workspace.patch`、`214-ink.patch`、`211-backend-dependency-candidate.patch`、`216-excluded-{workspace,annotation}.patch` |

在工作树根目录，使用上述共享锁运行各条命令。Web 构建须先完成：

```bash
npm ci --offline --no-audit --no-fund
npm run build
npm run gate:all
npm run build --workspace web
sha256sum --quiet -c LOCKED_MANIFEST.sha256
env W3_MEMO_BROWSER=1 W3_CHROMIUM=/tmp/legacy-seven-d17hp4wv/chromium-pkg/chromium NATIVE_INK_EXPECTATION=recovered \
  node --test --test-concurrency=1 --test-name-pattern='native #212 browser' tests/e2e/wave3-migration.test.mjs
node --test --test-concurrency=1 --test-name-pattern='saved/turned in/blank' tests/e2e/wave2-migration.test.mjs
bash .audit/verified-stage/browser-214/run.sh
```

## #216 合流复验

- 同一正式学生答题页的合成卷先存一笔材料墨迹，再切到深夜皮肤、将分栏收至 235 px。原笔距字心约 0.02 CSS px。第二笔写入 v3 IndexedDB 草稿，刷新读回两笔。
- 同卷正式手写另存一笔，取消擦除后恢复原 796 个非透明像素和原草稿；刷新后正式草稿和材料两笔均保持。整段双草稿用例的答题页没有发出 HTTP 写请求。
- #212 丢回执定向复跑通过。重启后用同一冻结引用与命令重放，读回唯一交付。
- #216 单项的旧稿、拒存、浏览器缩放和三种皮肤证据沿用 Astra 独立复验，见 `/workspace/scratch/f4676baf9742/judge216-independent.t3ob4epE/verdict.md`。本次只重跑合流用例。
- 本次 Git 精确差异与测试结果在 `.audit/verified-stage/cross-216/`，见 `preflight.log`、`scope.patch`、`browser-cross-final.log`、`replay-212.log`、`results.log`。在 Web 构建完成后，可持共享锁执行 `bash .audit/verified-stage/cross-216/run.sh` 复验同卷交叉场景。
- 本次根构建、Web 构建、材料改动及传递依赖的定向类型检查、32 锁 SHA-256 和 #229 后端／清单比对均通过。完整 `gate:all` 的锁、纯度和依赖检查通过。Web 全量类型检查在此环境被终止（137），限制堆后报内存不足（134），本次完整门禁未通过。见 `cross-216/gate.log`、`cross-216/gate-1408.log` 和 `cross-216/typecheck-material.log`。
