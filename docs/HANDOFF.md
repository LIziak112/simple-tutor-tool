# OwnClass v3 UI v11 五波次全量落地封版交接单（HANDOFF）

本文档记录 OwnClass v3 从初始迁移基线（`199d3b8`）经 **Wave 0 → Wave 4 五个完整波次**原位升级至 `v11` 统一纸墨视觉体系的全量工程交付账本、原子提交拓扑、架构门禁验证与运维导入回滚指南。

## 一、五波次分支演进与基线拓扑

| 波次 | 分支 / 锚点提交 | 核心范围与落地成果 |
| :--- | :--- | :--- |
| **初始基线** | `199d3b8` | Windows 11 原生 `node:sqlite` 无编译底座 + 三平面内核锁死基线（Pre-v11） |
| **Wave 0** | `55bc186` | 日光 / 暖纸 / 深夜三套语义色板令牌（`themes.css`、`theme-registry.ts`）、`workspaceMode` 双模滚动隔离 `UnifiedAppShell`（`16/24/32px` 左对齐轴线）、`SplitWorkbench` 与 `ui/*`、`patterns/*` 共享底座 |
| **Wave 1** | `feat/ui-v11-wave1`（`58fcfd8`..`d5363f1`，6 笔原子提交） | 解除 5 处非运行态劫持路由（`/s/wrong`、`/s/settings/ai`、`/s/settings/ink-feel`、`/t/ink-feel`、`/s/lectures/:id/lesson`），完成学生端与个人学习端全部日常页 `v11` 原位升级与 41 张真机图目视精修 |
| **Wave 2** | `feat/ui-v11-wave2`（`68decf3`..`ceb27a0`，5 笔原子提交） | 抽离 `FocusCabinHeader` / `QuestionPillStrip` / `AttemptStickyActionBar` 专注舱原语，打通全量作答/讲义/讲练 `useStudentWorkspace()`、`42%/58%` 粘性分栏材料阅读、`#F1EFE9` 护眼手写画布与 `360px` 并排 AI 伴学抽屉 |
| **Wave 3** | `feat/ui-v11-wave3`（`0a04687`..`ec2ed4c`，5 笔原子提交） | 教师端双栏资源库、DSL v2 单份/批量导入行级诊断、课程编排、共享资源池、`SplitWorkbench` 分栏布置作业向导、去眩光双栏主观题批改台、内核批改详情、宽幅学情矩阵与 5 步脱敏学情导出向导 |
| **Wave 4（封版）** | `feat/ui-v11-wave4`（Slices 4A–4E，本地收官分支） | 四端角色启动台与全套登录/免密链接/注册/初始化认证门户、系统管理后台 `/a/*`、热备份与多设备管理面板、`Cmd/Ctrl+K` 全局命令面板与 `?` 快捷键速查表、全站 56 项人话化微文案字典收官及跨四端 36 组全量视觉回归终审 |

## 二、Wave 4 收官切片序列（Slices 4A – 4E）

1. **Slice 4A — 四端认证门户与启动台 `v11` 原位升级（`e75cc7c`）**
   - 原位升级 `AuthCardShell`、`AuthScreen`、`LoginShell`、`PersonalViewButton`、`HomePage` 及学生（密码登录 + `/s/:token` 专属免密链接落地态）、教师（登录 / 注册 / 首次部署初始化 `SetupPage`）、个人自学（邀请码注册 / 登录）全套认证视图，保持双会话切换与重定向契约 100% 不变。
2. **Slice 4B — 系统管理后台 `/a/*` 与热备份、设备会话管理升级（`5316949`）**
   - 抽离 `AdminTeacherDialogs.tsx` 使 `AdminTeachersPage.tsx` 由 944 行收敛至轻量视图；
   - 原位升级 `AdminLayout`、`AdminOverviewPage`（4 栏单底面细线指标带 + 教师自助注册与个人邀请码双栏准入卡）、`PersonalInviteCodeCard`、`AdminTeachersPage`、`AdminSharedFilesPage`、`BackupSection` 与 `DeviceSettingsSection`（含改名 / 合并 / 移除登录三弹层）。
3. **Slice 4C — 全局命令面板 / 快捷键速查表与全站 56 项人话化微文案收官（`a1a485c`）**
   - 在 `apps/web/src/lib/copy.ts` 建立 `UI_COPY` 四端人话化微文案字典与 `hasRawEngineeringJargon()` 自动巡检门禁；
   - 升级 `CommandPaletteDialog`、`ShortcutsCheatSheetDialog`、`SelectionTutorPopover`（`旁路追问 (/btw)` → `追问 AI`）、`CopyBlock`、`McpConnectionDetails`、`ConnectPage` 及 `Kernel*` 独立视图，将底层工程词汇统一转化为自然教学语言，仅在 `<details>` 高级排障折叠区内保留技术协议参数。
4. **Slice 4D — 跨四端多视口 × 三主题真机截图与 `view_file` 肉眼走查闭环精修**
   - 补齐宿主路由 `POST /api/public/personal/register`（邀请码常量时间校验 + 双会话创建）、`/api/public/personal/session/logout`、多设备自动登记与改名/合并/清理接口闭环，以及管理端教师列表 `accountKind: "personal"` 投影；
   - 挂载真实迁移库隔离副本，在桌面（`1440×900`）、平板（`820×1180`）、手机（`390×844`）× 日光 / 暖纸 / 深夜三套主题下采集 **36 张 2x Retina 跨四端实机截图与 4 张总览接触表**；
   - 经逐张肉眼走查原位精修两处细节：① `AdminTeachersPage` 为邀请码注册的个人账号补齐「个人学习」徽章与「个人自学空间」副标题并禁用管理员授权按钮；② `CommandPaletteDialog` 将顶栏 `ESC` 胶囊升级为直达关闭键并隐藏冗余右上角叉号；复检 36 张截图全部达到 `fixedDrift === 0px`、零横向溢出、零工程黑话外泄、深夜模式 `--paper-surface === #F1EFE9`。
5. **Slice 4E — 全仓门禁、全量 Vitest 单测总回归与四件套封版产物双向验证**
   - 跑通 `gate:lock`、`gate:purity`、`gate:deps`、`gate:models`、15 工作区 `npm run typecheck` 与全部 452 套前端 Vitest 测试套件（4,139 条用例），导出并实测双向无损回滚四项封版交付物。

## 三、全程守住的四道硬性工程门禁

1. **内核锁定零改动（`gate:lock`）**：`LOCKED_MANIFEST.sha256` 锁定的 32 个核心文件字节级 SHA-256 零变动。
2. **三平面纯度与单向依赖（`gate:purity` + `gate:deps` + `gate:models`）**：`authority.db` / `annotation.db` / `cognitive.db` 严格隔离；`apps/web/src/kernel/*` 零反向引用 `features/{attempt,answering,teacher-attempts}`；`i16-ast-guard` 与 `i16-host-guard` 纯受控作答边界全绿。
3. **手写层零坐标漂移与护眼纸底**：`PaperPresentation` 及其整条祖先容器链 `transform`、`filter`、`backdrop-filter`、`contain` 恒为 `none`（实机计算样式断言 `fixedDrift === 0px`）；深夜模式下手写画布 `--paper-surface` 恒保 `#F1EFE9`。
4. **原型代码物理隔离**：`ownclass-unified-ui-v11.html` 仅作只读视觉标尺，零扁平 DOM 或假状态脚本进入生产 React 代码。

## 四、封版交付物导入与一键回滚指南

1. **可视化运维控制台零命令行一键导入（推荐 Windows 11 桌面环境）**：
   - 打开本地运维控制台 `http://127.0.0.1:8799` →「版本更新」标签页；
   - 直接拖入 **`ownclass-wave4-ui-v11-final-update.zip`**（兼容在 `199d3b8` 初始基线或 Wave 0–3 任意波次基线上直接预览、自动备份、一键应用并重新构建前后端）；
   - 如需回退，点击面板「回滚上一版本」即可字节级无损还原全部变更文件。
2. **标准 Git 补丁方式**：
   - 在 Wave 3（`ec2ed4c`）工作树增量升级：`git apply --3way 0006-feat-ui-v11-wave4-auth-admin-and-copy-polish.patch`
   - 在初始基线（`199d3b8`）一次性升级全部五波次：`git apply --3way ownclass-ui-v11-all-waves-cumulative.patch`
3. **完整 Git 源码归档包**：
   - 解压 **`ownclass-v3-ui-v11-git-source-bundle.zip`**，运行 `npm install && npm run build && npm run build --workspace web` 即可直接启动或查阅完整五波次原子提交历史（`git log --oneline --graph`）。

## 五、封版总终审实测账本（Slice 4E）

- **本地分支与 5 笔原子提交链（`feat/ui-v11-wave4`，基于 `ec2ed4c`）**：
  - `e75cc7c` — Slice 4A：四端入口 `HomePage` 与学生/教师/个人学习全套认证门户 `v11` 原位升级
  - `5316949` — Slice 4B：系统管理后台 `/a/*`、热备份 `BackupSection` 与多设备会话面板 `v11` 原位升级
  - `a1a485c` — Slice 4C：`Cmd/Ctrl+K` 全局命令面板、`?` 快捷键速查表与 56 项 `UI_COPY` 人话化微文案字典收官
  - `4c26dc8` — Slice 4D：个人邀请码注册/多设备宿主接口闭环 + 36 张跨四端多视口×三主题真机截图 `view_file` 目视精修
  - Slice 4E（本提交）— 全仓总回归门禁与四项封版交付物双向回滚验证封账
- **全量自动化验证通过指标**：
  - `gate:lock`（32 项内核锁定文件零变动）：PASS
  - `gate:purity` / `gate:deps` / `gate:models`：PASS
  - 15 个 Workspace 全仓 `npm run typecheck` + 前后端生产构建：PASS
  - 前端全量 Vitest 单元测试：**452 / 452 套测试文件（4139 / 4139 条测试用例）100% 通过**
  - 跨四端 CDP 真机视觉回归：**36 / 36 张 2x Retina 截图通过（`fixedDrift === 0px`、深夜 `--paper-surface === #F1EFE9`、零横向溢出、零工程黑话外泄）**

## Repowise 架构整洁度第一轮（2026-12-04）

本地分支 `refactor/v3-repowise-wave1`，基线为 `v3` 的 `015e39f8`，代码终点为 `1adbcc1a`。死代码队列的 62 项均为中置信度，高置信度和可直接删除项均为 0。本轮清理 0 项，选取了 3 个未锁定、具有高置信度机械配方的生产文件。

### 原子提交与验证

分数取自各切片的 `repowise health --score <path> --against v3`。每个切片均先在原实现上跑通新增表征测试，再重构并重跑关联测试。

| 本地提交 | 文件 | 重构前 | 重构后 | 验证的行为 |
| --- | --- | ---: | ---: | --- |
| `2de5737e` | `apps/web/src/features/markdown/remark/remark-directive-host.ts` | 8.75 | 10.00 | 提取指令编号逻辑，保留原有属性和分组计数 |
| `2de5737e` | `apps/web/src/features/markdown/remark/remark-directive-host.test.ts` | 新增 | 10.00 | 编号、渲染及消费方共 73 个测试通过 |
| `1a4ba812` | `packages/ownclass-web-sdk/src/registries/slot-input-registry.ts` | 8.06 | 8.75 | 复用字符串列表读取，保留选项顺序、重复值以及知识点的空白过滤规则 |
| `1a4ba812` | `packages/ownclass-web-sdk/tests/slot-input-registry.test.mjs` | 10.00 | 10.00 | 4 个 SDK 测试与 6 个学生端、教师端关联测试通过 |
| `1adbcc1a` | `apps/authoring-studio/src/index.ts` | 9.23 | 10.00 | 提取冻结内容条目组装，保留空字段省略规则及 JCS 摘要 |
| `1adbcc1a` | `tests/e2e/plane3-ui-extraction.test.mjs` | 9.70 | 9.70 | 显式空笔迹覆盖、可选字段及固定摘要得到验证，4 个端到端测试通过 |

### 全仓状态与门禁

下表比较基线与第三个代码提交的索引快照。`get_change_risk(v3..HEAD)` 对本轮改动报告 2 项消除、1 项改善、新增和恶化均为 0。按基线代码行数加权的变更结构分从 9.33 升至 9.75。

| `repowise status` 指标 | `015e39f8` | `1adbcc1a` |
| --- | ---: | ---: |
| 健康分析文件 | 1898 | 1899 |
| 全仓平均健康分 / 热点健康分 | 8.53 / 4.92 | 8.53 / 4.92 |
| 未关闭健康问题 | 1802 | 1800 |
| 未使用导出 / 不可达文件候选 | 49 / 13 | 49 / 13 |
| Wiki 总页数 / 标记待刷新的页数 | 1513 / 0 | 1514 / 9 |

代码、契约与死代码索引已同步。9 个待刷新页为 5 个模块页、3 个入门页和 1 个仓库概览页。

| 门禁 | 三个切片及最终复核 |
| --- | --- |
| `npm run build` | 全部通过 |
| `npm run gate:all` | 全部通过，32 个锁定文件校验通过 |
| `npm run gate:repowise` | 全部通过，每次提交后另以 `v3...HEAD` 复核已提交差异 |

### 下一轮优先目标

按代码终点的高置信度重构队列筛选，下列三个文件均在锁定清单之外。

| 优先级 | 文件与函数 | 配方与需要保留的行为 |
| ---: | --- | --- |
| 1 | `packages/md-dsl/src/v2/parse.ts` · `parseLessonDocument` | `refac4_ed921ab46558eeff7f41`，提取讲练单元关联本篇标题的逻辑 |
| 2 | `packages/contract/src/review-pack.ts` · `renderReviewPackPrompt` | `refac4_ca85a7812599e6a28ea7`，提取使用说明的组装，保留缺失附件提示 |
| 3 | `packages/authority-store/src/recovery-coordinator.ts` · `restoreFromManifest` | `refac4_5fc288cdfca78affdbda`，先验证参与存储恢复失败时的回滚及擦除顺序，再提取恢复步骤 |

### 需人工 CCR 审批项

| 受控文件 | 留待审批事项 |
| --- | --- |
| `packages/kernel-core/src/transition-policy.ts` | `evaluate` 有中置信度提取配方 `refac4_0dd3c9a2a998bcb472f7`。改动状态转移策略需要人工批准 CCR。 |
| `packages/kernel-runtime/src/sqlite-store.ts` | 已核实在锁定清单内，本次查询未给出具体提取配方。存储实现的后续改动同样需要人工批准 CCR。 |
