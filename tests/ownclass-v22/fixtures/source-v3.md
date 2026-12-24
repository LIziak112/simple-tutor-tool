# 复现 P01 的 v3 读数

## 从空目录取样

在已安装依赖的隔离副本根目录使用 Node.js 24。旧端基准为 `d8655f2eff4b322d7e663d9f9f852a7f3472c551`，整改起点为 `6f0ccd0ddaa17cf8d3a337ab58d087722f150e34`。在两个固定提交的独立副本中，将本目录三个 `source-v3*.mjs` 采样文件放在相同相对路径，分别构建并运行。两个提交的权威存储实现有差异，各副本应使用自己的构建产物。

```sh
npm run build
node --input-type=module -e "import {captureV3Baseline} from './tests/ownclass-v22/fixtures/source-v3.mjs'; import {createHash} from 'node:crypto'; console.log(createHash('sha256').update(JSON.stringify(await captureV3Baseline())).digest('hex'))"
```

在含 P01 验收文件的副本上运行定向测试。它核对源码与语料，重新采样两次，逐字段比对并逐项验证反例。

```sh
node --test tests/ownclass-v22/p01-v3-golden-source.test.mjs
```

[采样入口](./source-v3.mjs) 先后创建课程和试卷两个独立的 [v3 进程内服务](../../harness/in-process-v3-server.mjs)。每个服务使用新临时目录和合成账号，关闭空库缓存，不监听端口。经过 HTTP 写入、重启、按角色读取后，服务在 `finally` 中清理目录。临时文件系统须支持创建硬链接，供旧版 SQLite 启动锁使用。P01 不调用迁移器。

## 快照与归一规则

`P01-v3.json` 保存 `JSON.stringify(await captureV3Baseline())` 的 UTF-8 字节，无 BOM、缩进或末尾换行。外部 `P01-v3-batch.json` 记录两个提交各三轮独立进程的结果。用同一版生成器复现时，分别比较整份文件的 SHA-256 和 `snapshot` 的逐字段差异。

- `provenance` 记录双提交、旧入口、生成器和四份 Markdown 输入。读文本时统一将 CRLF 转成 LF，导入和计算文件摘要使用相同字节。
- `snapshot.classes` 保存两个班同名学生的独立名册、题库、课程、进度与作答。`snapshot.personal` 同时保存个人会话和学管两侧的本人信息。`snapshot.ink` 保留题干圈画、师生各自读出的正式笔迹和下载 PNG 的摘要。
- `snapshot.exam` 包含未开卷、仅存疑、首答、改答、已交未放、到期已放、自评、人工批改及混合卷。试卷和课程用不同库，标识只在各自库内关联。
- 课程按教师和资源原键分配别名，试卷按首次出现的原键分配别名。引用、复合修订号、笔迹 URL 和含随机标识的交付摘要沿用对应别名。文件摘要保留原值。保留空值、缺项、数组顺序、笔画坐标和压力。讲义按导入顺序逐篇读取，试卷节点字典按原卷题序排列。
- 名册只提取合成身份、备注、归档和学习进度。会话、登录链接、口令、邀请码和测试密钥都不写入快照。教师原题和学生可见内容分开核对，不能把教师读数交给学生端。

## 跨工作包对照

| 对象 | 在旧读快照中核对 | 后续验收 |
| --- | --- | --- |
| 主体 | `teacher.id`、`student.id`、`roster[].id`、`bootstrap.namespaceId` 和 `principalId`。个人另核 `pair` | P13、P17、P23 保留两个同名学生的独立归属。将个人两侧旧键映射到同一自然人，分别校验权限。 |
| 锁单 | `exam.*.student.spec.nodes[].slots[].itemRef`、`publicItems`、`questionFacts` 与教师原卷 | P06、P19、P25 按发布时的父卷、题序、子题修订和配分逐项核对，不能从新题库回填。 |
| 交付 | `student.view.nodes` 中逐次交付的 `entries`、`student.draft`、`teacher.paper.questions` 及笔迹引用 | P07、P20、P26 保留草稿、正式交付和留空的区别。该批旧题每节点只有一个 `response`，配对键、填空数组和排序序列承载多个业务位置，逐项核验。 |
| 版本 | 题库 `questions[].version`、`spec.version`、`itemRef.version`、`questionRevisionId` 和草稿 `revision` | P05、P06、P11、P19 分别核题目修订、作答尝试与勘误纪元。旧端没有明示的纪元不能从草稿版本推算。 |
| 权威水位 | `bootstrap.originErasureSeq`、试卷 `student.originErasureSeq`、原空间及场次 | P12 至 P15、P38 另核最新权威账本、原主体和删除范围。这批读数只证明场次来源水位。 |
| 发布代 | `exam.sealed` 和 `exam.released` 分别保留截止时间、放榜状态和可见答案 | P09、P32 另验撤榜、重放与再次发布。P15、P38 独立核对恢复代、实例与清单摘要，不能用放榜状态代替。 |
| 外部客户端 | P01 只取原 HTTP 读数。原 MCP 格式见[媒体交互测试](../../e2e/host-media-and-mcp-import.test.mjs)与[角色测试](../../e2e/mcp-import-media-contract.test.mjs) | P30、P32 用原客户端分别访问 `/mcp`、`/mcp/student`、`/mcp/personal`，核握手、工具列表、`{name, arguments}` 和响应的 `structuredContent`、`isError`。 |

## P34 重新生成临时源

通过 P04 目录隔离验证后，为两个场景分别提供独立的新空目录。使用 `createV3TestServer({ initialDataDir, initialTime, useBlankTemplate: false })`，先调用 `await srv.restart()`。课程与试卷顺序执行，避免并发修改进程内的测试配置。

| 临时源 | 初始时间（UTC） | 生成入口 |
| --- | --- | --- |
| 课程 | `2026-12-10T09:00:00.000Z` | [`await seedCourseScenes(srv)`](./source-v3.mjs) |
| 试卷 | `2026-11-27T12:00:00.000Z` | [`const classroom = await createClassroom(srv)`](./source-v3-http.mjs)，再调用 [`await seedExamScenes(srv, classroom)`](./source-v3-exam.mjs) |

每个临时源写完后调用 `await srv.stop()`，再对该目录做只读清点。显式传入的目录由调用方在验证后清理。每次重建会产生新的物理键，原键关系须在同一批源内核验。完整迁移、恢复和九项 G6 对账留给 P34。
