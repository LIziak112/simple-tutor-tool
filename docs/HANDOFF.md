# OwnClass v3 UI v11 分波次落地工程交接单（HANDOFF）

本文档供跨对话接力（`session-pickup`）与独立代码审查（`interrogate`）冷启动直接定位当前工程进度、本地分支原子提交链、下一波次（Wave 2）精确边界与不可逾越的硬性工程红线。

## 一、已完成波次与分支基线

- **Wave 0 基线提交**：`55bc186`（`feat(ui): land v11 Wave 0 semantic tokens, viewport-locked shell & shared primitives`）
  - 完成日光 / 暖纸 / 深夜三套主题语义令牌升级（`themes.css`、`theme-registry.ts`、`index.html`、`index.css`）；
  - 完成 `UnifiedAppShell` 的 `workspaceMode` 双模滚动隔离、`48px` 紧凑顶栏、`236px / 64px` 瞬时切换侧栏与全站统一 `16px / 24px / 32px` 左对齐轴线；
  - 完成 `components/ui/*` 与 `components/patterns/*` 基础原语向 `v11` 规范收口。
- **Wave 1 当前活跃分支**：`feat/ui-v11-wave1`（基于 `55bc186` 本地切出；严格遵守免弹窗规范，**未执行任何联网 `git push`**）。

## 二、`feat/ui-v11-wave1` 原子提交序列（Slices 1A – 1F）

1. **Slice 1A — 前置行为不变无头解耦（`58fcfd8`）**
   - 抽离学生首页聚焦选择器 `selectStudentTodayFocus`（`features/student/select-student-today-focus.ts`）；
   - 抽离错题本筛选/掌握度/选题状态机 `useWrongBookFilterState`（`features/student/use-wrong-book-filter-state.ts`）；
   - 抽离错题重练启动器 `useWrongPracticeLauncher`（`features/student/use-wrong-practice-launcher.ts`），同时兼容 `{ runId }` → `/s/runs/:runId` 与 `{ attemptId | id }` → `attempts/:id` 双分支路由解析。
2. **Slice 1B — 5 处非运行态劫持路由归位与讲练着陆补齐（`a360d8d`）**
   - 更新 `apps/web/src/App.tsx`：
     - `/s/settings/ink-feel`、`/t/ink-feel`、`/dev/ink-feel` → `pages/InkFeelPage.tsx`；
     - `/s/settings/ai` → `pages/student/StudentAiConnectionPage.tsx`（完整恢复 `inapp / mcp / link` 三通道向导，并以底部按需展开折叠 `SectionCard` 无损并入 Plane 2 `cognitive.db` 伴学提问记录摘要）；
     - `/s/wrong` → `pages/student/StudentWrongQuestionsPage.tsx`；
     - `/s/lectures/:id/lesson` → `pages/student/StudentLessonLandingPage.tsx`（保持 `/s/lectures/:id/lesson/run` 继续挂载 `KernelStudentLessonRunPage` 留待 Wave 2 专注舱改造）；
   - 保留 `KernelMigratedPages.tsx` 导出供 `KernelWrongPractice.test.tsx` 等单测使用；
   - 在 `apps/server/src/course-learning-service.ts` 与 `student-portal-routes.ts` 补齐 `GET /api/student/lectures/:id/lesson/landing` 真实数据库投影（严格校验 `lessonLandingDataSchema`，零答案泄露）。
3. **Slice 1C — 学生首页 `v11` 纸墨重构（`4fc820a`）**
   - 重构 `StudentHomePage.tsx`、`student-ui.tsx` 与 `learning-status.ts`；
   - 彻底移除硬编码的 `from-primary to-sky-700` 渐变横幅与荧光 `bg-orange-50 / bg-emerald-50` 统计块，对齐 `v11` 纸墨问候区、主次双栏布局、内缩胶囊状态色条（消除圆角月牙穿帮）与柔和语义错题统计卡（三套主题对比度均 `>= 4.5:1`）。
4. **Slice 1D — 课程 / 讲义 / 作业 / 讲练着陆 / 错题本精修（`cdeabe3`）**
   - 原位升级 `StudentCoursesPage`（双列课程栅格）、`StudentCourseDetailPage`、`StudentCourseCatalog`、`StudentCourseAttachments`、`StudentLecturesPage`、`StudentAssignmentsPage`、`StudentLessonLandingPage`、`StudentWrongQuestionsPage`、`wrong-questions-ui.tsx` 与 `source-badge.tsx`；
   - 100% 保留综合筛选（课程 × 多选考点 × 自然日 × 错次）、本机掌握度阈值切换、单行 KaTeX 题干真渲染、左右双栏原答与参考答案对比、历次轮次时间线、跨分区选题栏及单题直练入口。
5. **Slice 1E — 记录 / 随笔 / 学情报告 / 设置 / 笔感实验室精修与工程交接单（`2326cbe`）**
   - 原位升级 `StudentRecordsPage`、`records-views.tsx`、`records-filters.tsx`、`StudentMemosPage`（零改动保护 `memo-outbox.ts` 与 `use-records-reading-position.ts`）、`StudentReportsPage`（新增打印报告入口与分栏归档切换）、`StudentSettingsPage` 与 `pages/InkFeelPage.tsx`。
6. **Slice 1F — 实机多视口截图目视走查（`view_file`）缺陷闭环精修**
   - 补齐 `PRACTICE_QUESTION_TYPE_LABELS` 中 `find-error` / `response` / `matching` / `ordering` 题型中文映射，消除讲练着陆页原始英文题型标识泄露；
   - 新增 `resolvePortalBreadcrumb` 精确解析 `/s/reports`（复盘 / AI 报告）、`/s/lectures`（学习 / 讲义）、`/s/lectures/:id/lesson`（学习 / 讲练详情）与 `*/settings/*`（设置 / 偏好设置、连接 AI、手写手感）顶栏面包屑；
   - 修复嵌入式 `InkFeelPage` 的 `32px` 左对齐轴线、移动端 `records-filters` `44px` 按钮触控等高基线、桌面端随笔分段胶囊宽度收束及空态人话化文案。

## 三、下一阶段（Wave 2）待办边界

Wave 2 聚焦**「零干扰专注作答舱（Focus Cabin）+ 分栏材料阅读 + 原笔迹手写演算 + AI 伴学抽屉」**：

1. **新建共享专注舱纯展示原语**：
   - `apps/web/src/components/patterns/{FocusCabinHeader,QuestionPillStrip,AttemptStickyActionBar}.tsx`（无业务逻辑，同时服务三平面内核运行页与个人门户作答页）。
2. **三平面内核运行与复盘视图接入专注舱（严守 `gate:deps` Rule 5）**：
   - `apps/web/src/kernel/{KernelAssignmentPage,KernelRunPage,KernelStudentAttemptPage,KernelAttemptWorkspace,KernelAttemptReviewPanel,KernelAiCompanionPanel}.tsx` 及 `KernelMigratedPages.tsx` 中的 `KernelStudentLessonRunPage`（`/s/lectures/:id/lesson/run`）、`KernelStudentCourseUnitRunPage`（`/s/courses/:id/units/:unitId`）；
   - 进入作答运行态自动激活 `useStudentWorkspace()` 收起左侧全局边栏与常规顶栏，消除外层多余 `SectionCard className="m-4"` 套娃。
3. **讲义阅读、传统门户作答与 AI 伴学抽屉精修**：
   - `apps/web/src/pages/student/{StudentLectureViewPage,StudentLessonPage,StudentAttemptPage,StudentCourseUnitPage}.tsx`；
   - `apps/web/src/features/attempt/{AttemptWorkspace,AttemptHeader,AttemptBottomBar,MaterialPanel,MaterialSplitHandle,HandwrittenControls,AttemptResultView}.tsx`；
   - `apps/web/src/features/student-ai/{AiCompanionDock,AiCompanionRail,AiConversationPanel}.tsx`（抽离纯视图层，零改动保护 `use-ai-send-controller` 与 `use-ai-draft-map`）。

## 四、全程不可违反的硬红线

1. **视觉标尺隔离**：`ownclass-unified-ui-v11.html` 仅作只读设计图，严禁复制扁平 HTML DOM、内联事件或假状态脚本。
2. **四道形式化门禁全绿**：
   - `node scripts/check-locked-manifest.mjs`（`LOCKED_MANIFEST.sha256` 32 个文件零字节改动）；
   - `node scripts/check-purity.mjs`；
   - `node scripts/check-deps.mjs`（尤其 Rule 5：`apps/web/src/kernel/*` 严禁导入 `features/{attempt,answering,teacher-attempts,ink,annotation,student-ai}`）；
   - `node specs/verify-models.mjs` 及 `features/answering/i16-{ast,host}-guard.test.ts`。
3. **手写层零偏移与护眼纸色**：
   - `PaperPresentation` 及其整条祖先链严禁出现非默认 `transform`、`filter`、`backdrop-filter` 或 `contain`（实机计算样式断言 `fixedDrift === 0px`）；
   - 深夜模式下 `--paper-surface` 恒保持 `#F1EFE9` 护眼浅纸底。
4. **本地原子提交与实机截图肉眼走查**：
   - 每个波次切独立本地分支并按可验证小步执行 `git commit`，严禁在无人值守任务中执行 `git push`；
   - 实机多视口 × 三主题截图生成后，必须通过 `view_file` 亲自目视审查接触表与重点大图，发现任何排版、留白、对比度或截断瑕疵须当场原位修复并重拍确认。
