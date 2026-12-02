# v3 后端审核：服务收到了请求，页面能完成工作吗？

**结论：不能把 v3 的已注册接口或通过的既有测试当作师生工作流已经恢复。** 在全新临时库，老师正常导入的两题讲练只作为讲义加入课程，学生看到 0 题；同一份资源额外挂入隐藏单元后能交卷并留下首次 100 分。个人账号用现行工作台能交卷，已上线的个人课程落地和历史详情消费者却读不到同一份练习。这两例都不需要任何 v2 数据。

产品基线：[v3 `c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8`](https://github.com/LIziak112/simple-tutor-tool/commit/c0b7528bdc8b9b18f9443236d6db8a2dae67a8c8)。历史行为参照：[v2 `49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908`](https://github.com/LIziak112/simple-tutor-tool/commit/49a3fb0721c16cf9a2ba4f3d1f4fe89c471e3908)。本包是**验收材料，不是修复**。原生链与[历史迁入验收](https://github.com/LIziak112/simple-tutor-tool/pull/199)分开判定。

## 三份证据分别回答什么

| 证据 | 实际得到的结果 | 不能推出 |
| --- | --- | --- |
| [服务端逐入口观察](注册入口对照.md) | 242 个注册方法＋模板均进入过处理器；241 个有过 2xx。基础设施的 `replica-grant` 没有正向交付证据。 | 不代表 242 项业务通过。一次 2xx 可能只是夹具前置；4xx 不算成功。 |
| [页面调用反查](页面调用对照.md) | 从 `main.tsx` 的静态及懒加载依赖找到 51 个页面候选模块、261 个端口成员（含本地助手）、46 处客户端目录之外的路径字面量。 | 同名调用和模板片段仅供定位；不是这些页面均已在浏览器点击，也不是还有 261 个 HTTP 路由。 |
| [十组业务场景的冻结实测](observed-c0b7528b.json) | 44 条定向比较，43 失败、1 通过；夹具前置和正对照另算。每条保留 `id / expected / actual / pass`。 | 围绕可疑点选样，不是整站故障率，也不是 43 个独立根因。缺少前置的后续步骤不算实测。 |

## 按修复责任领取

表中数字为失败/比较总数。每条断言只有一个计数归属；跨组用同一数据对照，不重复立案。

直接打开各组验收 PR：

- 教与学：[逐题回顾与作答列表](https://github.com/LIziak112/simple-tutor-tool/pull/230)、[课程目录与进度](https://github.com/LIziak112/simple-tutor-tool/pull/231)、[讲练开练与再做](https://github.com/LIziak112/simple-tutor-tool/pull/232)、[个人工作台](https://github.com/LIziak112/simple-tutor-tool/pull/233)、[随笔来源原单](https://github.com/LIziak112/simple-tutor-tool/pull/209)。
- 内容：[资源库编目](https://github.com/LIziak112/simple-tutor-tool/pull/234)、[资源编辑与导出](https://github.com/LIziak112/simple-tutor-tool/pull/235)、[出题规范交付](https://github.com/LIziak112/simple-tutor-tool/pull/236)、[讲义事件回执](https://github.com/LIziak112/simple-tutor-tool/pull/237)。
- 管理与设置：[教师账号管理](https://github.com/LIziak112/simple-tutor-tool/pull/238)、[账号偏好冲突](https://github.com/LIziak112/simple-tutor-tool/pull/239)、[AI 策略](https://github.com/LIziak112/simple-tutor-tool/pull/240)、[连接诊断](https://github.com/LIziak112/simple-tutor-tool/pull/241)。

| 责任组（探针选择器 `group:` 后的名字） | 失败/总数 | 问题与交付边界 |
| --- | ---: | --- |
| `teacher-queries` | 6/6 | 教师学生主页的错题/存疑/订正以及作答列表；包含正常写入口中断的正例，不与[总览、画像及题目统计](https://github.com/LIziak112/simple-tutor-tool/pull/228)合计。原生存疑另与[旧题级标记](https://github.com/LIziak112/simple-tutor-tool/pull/222)对照。 |
| `memo-source` | 1/1 | 本人第三题来源错指第一题；[原生证据与复验](来源坐标.md)直接补[已有随笔来源验收](https://github.com/LIziak112/simple-tutor-tool/pull/209)。 |
| `course-projections` | 4/5 | 课程详情、成员进度、成员预览与条目可见性；**同一门课内**重新排序通过，不是[课程之间的历史顺序](https://github.com/LIziak112/simple-tutor-tool/pull/224)。 |
| `lesson-lifecycle` | 2/2 | 单挂讲练不能开练，交卷后不能再做；同一讲练两轮不覆盖。 |
| `personal-workspace` | 1/1 | 个人课程落地与历史作答的两个消费者没有接到可用的本人工作台。 |
| `library-catalog` | 9/9 | 资源库筛选、归类、引用计数、移动、回收站与文件夹回执。 |
| `resource-authoring` | 6/6 | 教师编辑原题与讲义、排序、删题、单元元数据、用量明细及资源导出。 |
| `spec-delivery` | 1/1 | 导入页出题助手读不到三份规范；另一独立夹具的合成教师经 MCP 能取到三份非空文本，不是规范生成失败。 |
| `lecture-events` | 1/1 | 合法讲义阅读事件首次及同 ID 重试，队列均拿不到确认。 |
| `admin-accounts` | 3/3 | 创建、启停、改名与重设密码；分别验证实际效果与当前管理端的回执。 |
| `preference-revisions` | 5/5 | 师生笔迹预设、师生提示词、学生快捷按钮的旧窗口覆盖新值；不是笔画丢失。 |
| `ai-policy` | 2/2 | 教师 AI 默认策略、部分更新及学生覆盖的回执，而非已发生不当外发。 |
| `connection-diagnostics` | 2/2 | 本人已存连接诊断与未保存草稿的模型列表、测试；全程离线替身。 |

## 复跑（从仓库根目录）

记录环境为 Windows、Node 24.19.0，复用该基线已有的 npm workspace 依赖；不等于[干净检出可以安装](https://github.com/LIziak112/simple-tutor-tool/pull/226)。不要提供线上地址、真实数据目录、账号或密钥。`fixture.mjs` 在系统临时目录通过正式首次设置、建学生和获发的登录链接初始化；进程内发请求，同库重开后复读，结束清理自己的目录。不同场景不共用数据。

```powershell
npm run build
```

```powershell
npm run gate:all
```

```powershell
node "docs/待处理的问题/v3验收/backend-surface/probe.mjs" --baseline
```

```powershell
node "docs/待处理的问题/v3验收/backend-surface/probe.mjs" --strict group:course-projections
```

`--baseline` 逐值复现坏的基线也会退出 0。`--strict` 才判预期：基线全组退出 1，课程组是 1/5（课内排序通过）。`--observe` 给脱敏 JSON。三个模式均可省略选择器、按场景名选择，或用表中任一 `group:名字`。同一场景的前置仍会执行；分组严格模式只对所选断言给分。修复如果将原页面迁到另一条正式接口，应提交**新消费者的等价行为测试**，并证明旧入口不再挂载；不要求为让历史探针变绿而复活旧接口或改写该基线。

### 已有回归、观察方法与未测项

- 固定基线的 `npm run build` 与 `npm run gate:all` 成功（锁定文件 32/32、纯度、依赖方向、类型检查）。根构建不产出 Web 的 `dist/index.html`；生产启动用例需要另外运行 `npm run build --workspace web`。
- 36 个 `tests/e2e/*.test.mjs` 用 Node runner：192 项，190 通过，1 失败，1 跳过，0 取消。`stage-c-complete-1234-e2e.test.mjs:252` 仍断言旧 `mode === 'after_submit'`，实际为 `undefined`；同一测试后半段未执行。正式 `practiceFeedbackPolicy: 'after_attempt'` 与 `studentSelfReviewEnabled: true` 能保存并重启读回。跳过的是此 Windows 环境不具备创建文件符号链接的权限。7 个 `*.test.ts` 用 Vitest，79/79 通过。本段不是仓库全量或远端 CI 的结果。
- 第二遍用 [Node 加载钩子](trace-hook.mjs)和 [Vitest 临时配置](vitest-trace.config.mjs)观测上述回归与定向探针。对每批设置独立、已创建的 `OWNCLASS_AUDIT_TRACE_DIR`；Node 在 `--test --test-concurrency=1 tests/e2e/*.test.mjs` 或 `probe.mjs --observe` 前指定 `--import ./docs/待处理的问题/v3验收/backend-surface/trace-hook.mjs`，Vitest 用 `run --config docs/待处理的问题/v3验收/backend-surface/vitest-trace.config.mjs`。在 Git Bash 中运行通配符命令。用 `route-inventory.mjs <Node目录> <Vitest目录> <探针目录>` 生成注册表，`page-inventory.mjs --markdown` 生成静态表。只记录模板、状态大类和套件名；排除测试自行注册的路由，不收集请求头、正文或真实 URL。
- 健康及名册、本人随笔改稿、正常设备登记/改名/合并、本人管理回执、作业开卷前后读取、新签学生链接、个人双身份会话和保存/读回/删除本人 AI 连接都有正对照。个人学习的成功对照包括真实交卷与同库重开。不把整数回执解释成旧会话确实失效。
- 合成师生与个人身份分别读取 MCP `tools/list` 并调用 `describe_capabilities`，分别发现 25、12、26 项，按名字去重 33 项；教师另实际取回三份出题规范。能力发现不代表所有工具的业务行为均验证过。
- 本轮没有逐按钮浏览器验收、真机 Pencil 验收、生产迁入、逐个调用 MCP 工具、实际会话撤销验证、特权基础设施正向验收或真实供应商联调。仅公开汇总与复跑输入，不附原库、原始跟踪、个人凭证、构建产物或依赖。

修复必须保持 [v3 架构边界](../../../../AGENTS.md)：宿主负责账号、资源、课程来源和页面读模型；工作台消费服务端 `ProjectedView`，不推断成绩或发布权限。外部结构变更走共享契约，通用内核保证不在宿主复制。验收除了该组的正常/反例，还须保留已工作的对照、服务重开后的事实和普通学生出口边界。
