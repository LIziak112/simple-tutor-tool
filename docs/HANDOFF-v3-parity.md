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

- Wave 3：#201、#219、#220、#221、#222、#223、#207、#209、#210；最后做 #199 正式语义对账门禁。
- 后两波在合成临时旧库和全新目标库上做迁移，独立服务重启后用正常师生 HTTP 会话查证，并验证阴性反例与 `gate:all`。

## Wave 2 · VERIFIED

最终复验头 `633299237f76b78196778d91d1aad64494f79c56`，Astra 在全新临时检出独立复跑。基线八项红，最终定向迁移验收 12/12、根构建、`gate:all`、32/32 受锁文件通过。真实 CLI 运行在隔离合成旧库与空目标，服务进程重启后以正常师生会话经 localhost HTTP 读回。

| PR | 本地提交 | 根因（对应审核定位） | 独立核销 |
| --- | --- | --- | --- |
| #200 | `0dbb210` | `scripts/migrate-v2-to-v3.mjs:1025` 草稿误归正式交付 | 0/1/0 交付；草稿版本、整卷交付、重启读回和新 v3 草稿保留 |
| #202 | `0dbb210`、`3324c08`、`c97ca91` | `scripts/migrate-v2-history.mjs:118`、`scripts/migrate-v2-to-v3.mjs:906` 冻结题证据冲突或缺失时使用了现行事实 | 同号改题保留旧内容与原分；冲突、无冻结响应的旧交卷进入待核 |
| #203 | `0dbb210`、`3324c08`、`c97ca91` | `scripts/migrate-v2-history.mjs:41` 身份冲突组未全部保留 | 退役、插题、调序正确；两个冲突组的四条响应均待核 |
| #204 | `a8c170a`、`0dbb210`、`c97ca91`、`6332992` | `apps/server/src/host-answer-drafts.ts:56` 原宽限资格依赖冻结 spec 前缀；无响应卷漏判 | 三个学生读入口均不误给提交动作；实际空稿返回 409，零交付、未提交在重启后不变；正常前置草稿、到期和原生卷对照通过 |
| #225 | `3324c08` | `scripts/migrate-v2-history.mjs:135` 待教师批改错误进入自动判分 | 两交付零判定；教师只批一题时另一题仍待批 |
| #205 | `3324c08` | `apps/server/src/learning-review-projection.ts:27`、`apps/server/src/kernel-read-projections.ts:172` 未保留自评及有效判定来源 | 正确、教师待批、待自评分别为 2/0/1；自评修订及教师覆盖可读 |
| #206 | `3324c08` | `apps/server/src/learning-review-projection.ts:43` 教师反馈投影未跟随生效判定 | 评语与教师判定在重启后保持；未公布的学生载荷无评语 |
| #224 | `a8c170a` | `apps/server/src/course-learning-service.ts:113` 课程排序字段未贯通目录 | 师生目录均按设定排序；归档、成员、课程内条目和同序重启稳定 |

未测：原生 Windows、浏览器、生产部署与真实学习库。两轮复审共覆盖五个补充反例，证据在 `.audit/logs/w2-judge{,-r2,-r3}.log` 和 `.audit/w2-checklist.md`。下一步执行 Wave 3，#199 正式语义门禁最后；#228 不纳入本表，待本轮 20 项交付后串行启动。
