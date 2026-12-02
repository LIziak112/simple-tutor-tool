# OwnClass v3 后端迁移与读回：验收交接

- 基线：`c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8`
- 分支：`fix/v3-parity-backend`，仅本地提交。
- 本轮只覆盖列出的 20 项；不改 v2、并行前端轨道、32 个受锁文件实质内容或真实学习数据库。

## Wave 1 · VERIFIED

Astra 独立复跑的候选为 `e2cf2d434a37b5a5cbd1da7c497510422073f12d`。原生 Windows 按任务发起人更新后的口径只列为未测；两种换行模式均在隔离的 Linux 检出中实测。

| PR | Commit | 基线根因 | 独立验证 | 未测边界 |
| --- | --- | --- | --- | --- |
| #226 | `e2cf2d4` | `package-lock.json:11750`：registry 条目与同名工作区映射错配 | 基线 `EUSAGE`；候选空依赖安装成功、锁零 diff；Node 24.19.0/npm 11.17.0 下解析工作区 SQLite，跨独立进程回读；根 build 与门禁通过 | 原生 Windows、托管 Actions 与 Docker 构建未跑 |
| #227 | `e2cf2d4` | `scripts/check-locked-manifest.mjs:48`：原有检出策略未固定受锁路径，原始字节哈希因 CRLF 失败 | 基线 CRLF 原字节 0/32；候选 LF/CRLF 都 32/32 对齐 Git blob，直接门禁通过；实质修改拒绝，恢复通过；清单和校验器未变 | 原生 Windows 未跑 |

独立日志：`.audit/logs/w1-judge.log`。红绿及原文映射：`.audit/w1-checklist.md`。原始验收引用：`.audit/acceptance-refs.tsv`。

## 待完成

- Wave 2：#200、#202、#203、#204、#225、#205、#206、#224。历史写入、题目身份与时限、评分与顺序契约。
- Wave 3：#201、#219、#220、#221、#222、#223、#207、#209、#210；最后做 #199 正式语义对账门禁。
- 后两波在合成临时旧库和全新目标库上做迁移，独立服务重启后用正常师生 HTTP 会话查证，并验证阴性反例与 `gate:all`。
