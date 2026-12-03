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
