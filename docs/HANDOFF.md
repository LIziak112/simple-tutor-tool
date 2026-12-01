# OwnClass v3 UI v11 分波次落地工程交接单（HANDOFF）

本文档供跨对话接力（`session-pickup`）与独立代码审查（`interrogate`）冷启动直接定位当前工程进度、本地分支原子提交链、下一波次（Wave 4）精确边界与不可逾越的硬性工程红线。

## 一、已完成波次与分支基线

- **Wave 0 基线提交**：`55bc186`（`feat(ui): land v11 Wave 0 semantic tokens, viewport-locked shell & shared primitives`）
  - 完成日光 / 暖纸 / 深夜三套主题语义令牌升级（`themes.css`、`theme-registry.ts`、`index.html`、`index.css`）；
  - 完成 `UnifiedAppShell` 的 `workspaceMode` 双模滚动隔离、`48px` 紧凑顶栏、`236px / 64px` 瞬时切换侧栏与全站统一 `16px / 24px / 32px` 左对齐轴线；
  - 完成 `components/ui/*` 与 `components/patterns/*` 基础原语向 `v11` 规范收口。
- **Wave 1 完成分支基线**：`d5363f1`（`feat/ui-v11-wave1`，共 6 笔本地原子提交 `58fcfd8`..`d5363f1`）
  - 完成 `selectStudentTodayFocus`、`useWrongBookFilterState`、`useWrongPracticeLauncher` 无头解耦；
  - 解除 `/s/settings/ink-feel`、`/t/ink-feel`、`/dev/ink-feel`、`/s/settings/ai`、`/s/wrong`、`/s/lectures/:id/lesson` 共 5 处非运行态劫持路由，补齐讲练着陆页真实投影；
  - 完成学生端与个人学习端全部日常导航页 `v11` 纸墨重构及 41 张真机截图 `view_file` 目视精修。
- **Wave 2 完成分支基线**：`ceb27a0`（`feat/ui-v11-wave2`，共 5 笔本地原子提交 `68decf3`..`ceb27a0`）
  - 抽离 `FocusCabinHeader`、`QuestionPillStrip`、`AttemptStickyActionBar` 与 `AiTutorPrimitives` 共享原语；
  - 全量运行态路由接入 `useStudentWorkspace()`，完成 `42%/58%` 粘性分栏材料阅读、`#F1EFE9` 原笔迹手写画布、桌面 `360px` 并排 AI 伴学抽屉及 `POST /api/student/learning-context/resolve` 实机目视精修。
- **Wave 3 当前活跃分支**：`feat/ui-v11-wave3`（基于 `ceb27a0` 本地切出；严格遵守免弹窗规范，**未执行任何联网 `git push`**）。

## 二、`feat/ui-v11-wave3` 原子提交序列（Slices 3A – 3E）

1. **Slice 3A — 复杂教师模块前置行为不变解耦（`0a04687`）**
   - 从 `LibraryPage.tsx`、`ImportPage.tsx`、`AssignmentComposeWizard.tsx`、`ExportWizard.tsx` 无损抽离 `useLibraryViewState`、`LibraryBatchDialogs`、`ImportTargetOptionsSection`、`useAssignmentComposeWizard`、`AssignmentComposeSummaryCard`、`useLearningPackBuilder` 与 `ExportLiveSummaryCard`；
   - 修复 `select-test-utils.ts` 异步选项等待，跑通既有 144 项单测与 4 道门禁。
2. **Slice 3B — 教师资源库 / DSL v2 单份与批量导入预览 / 课程编排与共享库升级（`41c6f2e`）**
   - 原位升级 `LibraryPage`、`FolderSidebar`、`UnitQuestionTable`、`UnitDetailSheet`、`ImportPage`、`SingleImportPreview`（支持点击 Lint 诊断直跳源码对应行）、`BatchImportPreview`、`ContentEditSheet`（扩宽至 `sm:max-w-4xl`）、`ErrorPanel`、`ActionsPanel`、`CoursesPage`、`CourseEditPage` 与 `SharedPage`；
   - 消除碎卡片堆叠，对齐 `10_teacher_library_expanded.png` 双栏文件夹与细线高密度列表。
3. **Slice 3C — 学生管理与 `SplitWorkbench` 分栏布置作业向导升级（`c455260`）**
   - 原位升级 `StudentsPage`、`StudentHomePage`、`AssignmentsPage`、`AssignmentEditDialog` 与 `AssignmentComposeWizard`；
   - 在 `>=1280px` 启用 `SplitWorkbench` 右侧 `340px` 常驻布置实时摘要卡，窄屏自动折叠为底部紧凑摘要条。
4. **Slice 3D — 主观题批改台 / 内核批改分栏详情 / 学情矩阵 / 脱敏学情包导出 / 教师设置升级**
   - 原位升级 `DataPage`、`StatsViewSwitcher`、`PendingMarkQueuePage`、`AttemptDetailPage`、`AttemptDetailQuestionCard`、`AttemptQuestionMarkEditor`、`InkLightbox`、`InkReplayPane`、`InkReplay`、`InsightsOverviewPage`、`InsightsQuestionsPage`、`InsightsMatrix`、`FocusCard`、`ExportPage`、`ExportWizard`、`ExportLiveSummaryCard`、`ConnectPage`、`SettingsPage`；
   - 同步升级三平面内核 `KernelTeacherAttemptDetailPage`（兼容 `runId` 与学情矩阵 `attemptId` 双标识自动解析，注入学生/课程信息与标准参考答案解析）与 `KernelTeacherGradingWorkspace` / `KernelInkViewer`（`#F1EFE9` 去眩光点阵纸底 + 左右双栏批改对照，严守 `check-deps` Rule 5 与 `i16-ast-guard`）。
5. **Slice 3E — 挂载 `teacher` 真实迁移库多视口 × 三主题实机截图与 `view_file` 目视走查闭环**
   - 挂载真实迁移数据（12 门课程、108 篇讲义/讲练、115 个单元、9 份作业、106 次历史作答、20 份共享文件），采集 12 类教师核心工作台在桌面/平板/手机 × 日光/暖纸/深夜下的 Retina 高清截图与接触表，经 `view_file` 逐张审查闭环后导出 `0005` 补丁与更新包。

## 三、下一阶段（Wave 4）收官待办边界

Wave 4 聚焦**「四端认证门户 + 系统管理后台（`/a/*`）升级 + 全站 52+ 处人话化微文案校准与全量终审回归」**：

1. **门户入口与鉴权页**：
   - `apps/web/src/pages/HomePage.tsx`
   - `apps/web/src/pages/student/{StudentLoginPage,StudentLinkLoginPage}.tsx`
   - `apps/web/src/pages/teacher/{LoginPage,RegisterPage,SetupPage}.tsx`
   - `apps/web/src/pages/personal/{PersonalLoginPage,PersonalRegisterPage}.tsx`
2. **系统管理后台（`/a/*`）**：
   - `apps/web/src/pages/admin/{AdminLayout,AdminOverviewPage,AdminTeachersPage,AdminSharedFilesPage}.tsx`
   - `apps/web/src/features/teacher-backup/BackupSection.tsx`
3. **全站人话化微文案收官与全量回归**：
   - 清理残留内部工程术语（如“Plane 2”、“幂等”、“投影”、“旁路追问”等）并同步更新关联单测断言；
   - 执行全仓 `npm run gate:all`、全量 240+ 前端单测套件与 16 张 `v11` 基准截图逐屏视觉终审。

## 四、全程不可违反的硬红线

1. **视觉标尺隔离**：`ownclass-unified-ui-v11.html` 仅作只读设计图，严禁复制扁平 HTML DOM、内联事件或假状态脚本。
2. **四道形式化门禁全绿**：
   - `node scripts/check-locked-manifest.mjs`（`LOCKED_MANIFEST.sha256` 32 个文件零字节改动）；
   - `node scripts/check-purity.mjs`；
   - `node scripts/check-deps.mjs`（尤其 Rule 5：`apps/web/src/kernel/*` 严禁导入 `features/{attempt,answering,teacher-attempts}`）；
   - `node specs/verify-models.mjs` 及 `features/answering/i16-{ast,host}-guard.test.ts`。
3. **手写层零偏移与护眼纸色**：
   - `PaperPresentation` 及其整条祖先链严禁出现非默认 `transform`、`filter`、`backdrop-filter` 或 `contain`（实机计算样式断言 `fixedDrift === 0px`）；
   - 深夜模式下 `--paper-surface` 恒保持 `#F1EFE9` 护眼浅纸底。
4. **本地原子提交与实机截图肉眼走查**：
   - 每个波次切独立本地分支并按可验证小步执行 `git commit`，严禁在无人值守任务中执行 `git push`；
   - 实机多视口 × 三主题截图生成后，必须通过 `view_file` 亲自目视审查接触表与重点大图，发现任何排版、留白、对比度或截断瑕疵须当场原位修复并重拍确认。
