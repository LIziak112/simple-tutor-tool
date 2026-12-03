# v3 #211/#215 联合候选

本地分支 `fix/v3-stage-211-215-port` 的直接父提交为独立验过的阶段 `70a94c49667033070ed19747caade6b6bf5de356`，包含 #207、#212、#214、#216。正式阶段仍指向父提交。主控在新独立 Judge 验同一 SHA 后决定是否快进。

授权来自 ChatGPT `Sentinel_49a26d36756081919d3f624ee4480066`。工作目录 `external-229-followup/stage-211-215-port` 指向专用 `/tmp/ownclass-stage-211-215-port.KQkh22er`。因持久卷空间不足，源码、Git 元数据、依赖和构建均在独立副本。母仓 Git 对象仅用于本地只读引用。

## 来源和移植范围

| 范围 | Git 来源 | 既有验收证据 |
| --- | --- | --- |
| #211 兼容 | `4318a2e1a0a6ba00b9056c20f797960d2eb724f3` → `ce4c1847d893ee782c5495b5ace3606af386887f` → `e5d246a8a8868a2ac25e99f2be5c1d7b7ba19bf8` | 相邻 `native-durability/.audit/external-native-durability-judge-input.md` 及 `native-durability/.audit/logs/211-{cross-format-green,opaque-formats-exact-head}.log` |
| #215 页面与 #211 原候选 | `e0f03824b27f0779c9eb0b13da6a52f2c8e69585` | `/tmp/judge-211215-ui.CgI5r0ml/browser.log` 的两角色四态、原稿和本机回执；同目录 `independent-final.log` 单列 #211 教师 A 笔迹落 B 的失败 |
| #211 定位窄修 | `1681596f4e129fafa126824201f54d2afa006a49` | `/tmp/remaining-211-reflow-verify.log` 及 `remaining-211-215-ui/.audit/remaining-211-215-judge-input.md` |

仅移植两处后端文件的 #211 兼容、定位元数据，以及 #211/#215 页面、已有组件合同和一条联合回归。保留 #207 的材料渲染与编号、#216 的独立材料入口、#212 正式草稿和 #214 手写板。导入区的两个冲突按行合并。合流测试只在现有 Wave 3 文件末尾追加一例。#217/#218、依赖清单和锁文件无差异。

## 此合流实测

- 同一合成卷的 #207 共用材料显示「（1）」。刷新后保留 #216 材料一笔、#211 题干及 A 两笔、#215 演算一笔和 #212 正式选择。交卷前没有交付命令。四次正式交付各含一个标量，材料操作未发出服务器写请求或产生 ArtifactRef。
- 教师历史页的选项为纵排，非透明像素为题干 956、A 1009、B 0。教师可见只读封存 v1 演算，画布有原笔迹。
- 原清单离线安装、根和 Web 构建、32 锁与定向类型检查均通过。`gate:all` 的锁、纯度、依赖及服务端类型检查完成，Web 全量 TypeScript 进程被系统终止（137），完整门禁待复跑。

证据位于 `.audit/stage-211-215-port/`，包括 `provenance.log`、`final.patch`、`final-git.log`、`results.log`、`cross.FSM3ftwx.log` 和 `gate.log`。复跑使用本地 Chromium、临时合成迁移库和动态回环端口。通过共享重型锁执行：

```bash
flock /workspace/shared/ownclass-v3-parity-yUdrJyZq/parallel-229/heavy.lock \
  env W3_MEMO_BROWSER=1 W3_CHROMIUM=/tmp/legacy-seven-d17hp4wv/chromium-pkg/chromium \
  node --test --test-concurrency=1 --test-name-pattern='stage #211/#215 cross-flow' tests/e2e/wave3-migration.test.mjs
```

## #211 待同步笔迹修复

独立 Judge 对 `f3b23a0385f9603a902fede2b3f79b0f8b3757a2` 的 [原复现](/workspace/library-files/ownclass-211215-judge.V4d2xL1X/pending.log) 在候选原构建上重现。离线第二笔在刷新后消失，A 区像素为 0。修复在普通学生工作台沿用命名空间、主体、认证/恢复代次与卷的本机作用域，另按题键隔离。已确认稿和原修订号、原操作号对应的待同步笔迹分别缓存。重读服务端时继续显示待同步稿，现有标注接口和 CAS 确认后清理待同步标记。教师及历史只读入口不消费本机稿。

基于同一合成卷的原夹具现读回题干 344、A 343 像素和两笔，交付命令为零。新增定向用例覆盖标注接口离线时刷新、恢复网络后直接刷新、旧修订读回、空白清除、跨题与跨账号隔离。保持本机待同步快照，再次联网使用同一操作号确认。重启后的独立服务器读回两题修订 3 和 2（分别为空稿和两笔），交付数为零。

联合夹具用新服务实例读回持久结果。Judge 复验保持教师纵排题干／A／B 为 330／367／0，师生历史回看均零写请求，保有一份封存演算。根构建、Web 构建、32 锁和受影响模块定向类型检查通过；完整 `gate:all` 的 Web 全量 `tsc` 仍被系统终止（137）。执行器未挂载 cgroup 文件系统，重型步骤使用同一共享锁，未改变原门禁。

本轮证据在 `.audit/stage-211-215-port/pending-211/`。含 `red.log`、`judge-green.log`、`offline-focused-final.log`、`cross-restart.log`、`judge-cross-final.log`、`gate.log` 和 `memory.log`。在 Web 构建后，使用上述共享锁和 Chromium 环境运行 `node --test --test-concurrency=1 --test-name-pattern='stage #211 offline question ink|stage #211/#215 cross-flow' tests/e2e/wave3-migration.test.mjs`。
