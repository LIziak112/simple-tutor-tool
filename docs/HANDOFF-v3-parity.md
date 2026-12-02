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

未测：原生 Windows、浏览器、生产部署与真实学习库。两轮复审共覆盖五个补充反例，证据在 `.audit/logs/w2-judge{,-r2,-r3}.log` 和 `.audit/w2-checklist.md`。

## Wave 3 · VERIFIED

最终独立审核候选：`cfe9b4db1c5977f5d622cefe97309764bda7abeb`。以下根因定位用于定位代码路径，详证见本地审计。

| PR | 本地提交 | 根因定位 | 独立核销 |
| --- | --- | --- | --- |
| #201 | `7338c54`、`e54d3df` | `scripts/migrate-v2-ink-evidence.mjs:65` | VERIFIED：原圈画坐标、样式、底图和冻结绑定可读；损坏图拒绝 |
| #219 | `7338c54`、`7904ab0`、`cfe9b4d` | `scripts/migrate-v2-ink-evidence.mjs:107` | VERIFIED：封存稿锁在原版本；明确无稿、缺稿、未核实各自保留；缺辅助表不抹掉声明 |
| #220 | `7338c54`、`e54d3df` | `apps/server/src/host-submitted-evidence.ts:82` | VERIFIED：原笔迹、PNG 与文字分别读回，纯文字不串入手写、坏图不算可读 |
| #221 | `75f234f`、`619e0cd` | `apps/server/src/host-question-learning.ts:22` | VERIFIED：卷与题的 37 秒、0 秒、未知一致，不从重启或回看补造 |
| #222 | `75f234f` | `apps/server/src/contract-dto-builders.ts:552` | VERIFIED：存疑按卷按题隔离，原生撤标生效，原判定不变 |
| #223 | `75f234f`、`619e0cd` | `apps/server/src/learning-pack-export.ts:403` | VERIFIED：同为一次交付，改答可为 4、0 或未知；重试不多计 |
| #207 | `b58cccd` | `scripts/migrate-v2-content.mjs:3` | VERIFIED：教师源文共享材料、题组顺序、题内引用可重解析再发布；不含 #208 |
| #209 | `b58cccd`、`17d0d22`、`774c509` | `scripts/migrate-v2-memo-source.mjs:5` | VERIFIED：原课程、冻结修订与题坐标准确；有过但失效的来源有提示，真正无锚无提示 |
| #210 | `b58cccd`、`17d0d22`、`452c5b8`、`c47d11c` | `apps/server/src/host-memo-service.ts:122` | VERIFIED：Chromium 从随笔跳原生 3/3 和迁入 2/4，刷新同题；目标失权不返回坐标，正文保留 |
| #199 | `14e8a75`、`e54d3df`、`b0e8d27`、`cfe9b4d` | `scripts/migrate-v2-to-v3.mjs:241` | VERIFIED：正式迁移与复核以真实读侧对账；误交、错绑、资产不可读和明确封存丢失均阻断 |

最终 Astra 实跑根构建、`gate:all`、Web 构建依次退出 0。限定回归 52 项、扩展定向 34/34、原生计时 2/2、固定坐标探针 1/1、定向 Chromium 2/2。独立新建 15 组 SQLite 旧库；正式迁入和正式复核对 8 组应保留的状态均退出 0，对 7 组确有封存证据损失的状态均退出 1，精确报告响应、版本及原因；师生正式会话经独立进程重启后读回一致。另外把目标的明确无稿改为明确缺稿，门禁能定位题目，复原后通过。最终 32/32 个锁定文件和锁清单不变。

独立审计：`.audit/logs/w3-judge-r4.log`，早期修复一并留在本地审计。未测边界：基于 Linux 合成库及两项 Chromium 导航；不将其当作原生 Windows、其他浏览器、真实学习库、生产迁移/回填或无关全量 Playwright 的验证。#208 和其他并行前端未纳入；#228、#229 独立后续，不属于此 20 项交付。
