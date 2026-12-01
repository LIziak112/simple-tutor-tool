# OwnClass v3 UI v11 分波次落地工程交接单（HANDOFF）

本文档供跨对话接力（`session-pickup`）与独立代码审查（`interrogate`）冷启动直接定位当前工程进度、本地分支原子提交链、下一波次（Wave 3）精确边界与不可逾越的硬性工程红线。

## 一、已完成波次与分支基线

- **Wave 0 基线提交**：`55bc186`（`feat(ui): land v11 Wave 0 semantic tokens, viewport-locked shell & shared primitives`）
  - 完成日光 / 暖纸 / 深夜三套主题语义令牌升级（`themes.css`、`theme-registry.ts`、`index.html`、`index.css`）；
  - 完成 `UnifiedAppShell` 的 `workspaceMode` 双模滚动隔离、`48px` 紧凑顶栏、`236px / 64px` 瞬时切换侧栏与全站统一 `16px / 24px / 32px` 左对齐轴线；
  - 完成 `components/ui/*` 与 `components/patterns/*` 基础原语向 `v11` 规范收口。
- **Wave 1 完成分支基线**：`d5363f1`（`feat/ui-v11-wave1`，共 6 笔本地原子提交 `58fcfd8`..`d5363f1`）
  - 完成 `selectStudentTodayFocus`、`useWrongBookFilterState`、`useWrongPracticeLauncher` 无头解耦；
  - 解除 `/s/settings/ink-feel`、`/t/ink-feel`、`/dev/ink-feel`、`/s/settings/ai`、`/s/wrong`、`/s/lectures/:id/lesson` 共 5 处非运行态劫持路由，补齐讲练着陆页真实投影；
  - 完成学生端与个人学习端全部日常导航页 `v11` 纸墨重构及 41 张真机截图 `view_file` 目视精修。
- **Wave 2 当前活跃分支**：`feat/ui-v11-wave2`（基于 `d5363f1` 本地切出；严格遵守免弹窗规范，**未执行任何联网 `git push`**）。

## 二、`feat/ui-v11-wave2` 原子提交序列（Slices 2A – 2E）

1. **Slice 2A — 共享专注舱纯展示原语抽离（`68decf3`）**
   - 在 `apps/web/src/components/patterns/` 新建 `FocusCabinHeader.tsx`、`QuestionPillStrip.tsx`、`AttemptStickyActionBar.tsx` 及 `FocusCabinPrimitives.test.tsx`；
   - 严守 `check-deps.mjs` Rule 5，供传统门户 `/p/learn/*` 与三平面内核 `/s/runs/:runId` 零耦合共用同一套 `v11` 专注舱外壳。
2. **Slice 2B — 运行态路由全面接入 `useStudentWorkspace()` 与内核作答/复盘工作台升级（`c1d60bd`）**
   - 为 `/s/lectures/:id/lesson/run`、`/s/courses/:id/units/:unitId`、`/s/assignments/:id`、`/s/runs/:runId`、`/s/attempts/:attemptId` 全面激活 `useStudentWorkspace()` 自动隐藏全局侧栏与常规顶栏，消除外层 `SectionCard className="m-4"` 三重套娃；
   - 原位升级 `StudentLayout`（专注舱 `1360px` 阅读宽幅与顶栏贴顶）、`KernelInkPad`（`#F1EFE9` 点阵护眼纸底与墨色切换）、`KernelAttemptWorkspace`（含材料题自动切换 `42%/58%` 左文右题独立滚动分栏，无材料题保持 `880px` 居中阅读卡片）及 `KernelAttemptReviewPanel`。
3. **Slice 2C — 讲义阅读 / 随堂讲练 / 分栏材料拖拽 / 原笔迹手写控件与复盘对比升级（`68303cb`）**
   - 原位升级 `StudentLectureViewPage`、`StudentLessonPage`、`LessonHeaderBar`、`StudentCourseUnitPage`、`StudentAttemptPage` 与 `features/attempt/{AttemptWorkspace,AttemptSession,AttemptHeader,AttemptBottomBar,MaterialPanel,MaterialSplitHandle,HandwrittenControls,ResultWorkspace,AttemptResultView,result-review-model}.ts(x)`；
   - 移除作答顶栏/底栏 `backdrop-blur` 与中缝拖拽手柄/按钮缩放变换，确保 `PaperPresentation` 祖先链 100% 无 `transform / filter / backdrop-filter / contain`；跑通 107 套 Vitest 单测（1,044 项用例）与 `i16-ast-guard` / `i16-host-guard`。
4. **Slice 2D — AI 伴学抽屉与消息流纯视图升级（`6354461`）**
   - 新建 `components/patterns/AiTutorPrimitives.tsx`（`TutorDrawerSurface`、`TutorStatusBanner`、`TutorMessageBubble`），原位升级 `features/student-ai/{AiCompanionDock,AiCompanionRail,AiConversationPanel,AiCompanionSession}.tsx` 与 `kernel/KernelAiCompanionPanel.tsx`；
   - **零字节改动**保护 `use-ai-send-controller.ts` 与 `use-ai-draft-map.ts`（幂等发送、10s 轮询与 3 倍错误退避、按题草稿隔离 100% 不变）。
5. **Slice 2E — 真机多视口 × 三主题实机截图与 `view_file` 目视审查缺陷闭环**
   - 补齐服务端 `POST /api/student/learning-context/resolve`（消除讲义阅读与随笔速记上下文解析 404）；
   - 修复实机目视走查抓出的 5 处细节：解包历史迁移 JSON 标量答案（消除 `{"kind":"final",...}` 原文泄露）、同材料多题共享单一粘性 `42%` 材料栏、桌面端 `360px` 右侧并排 AI 伴学抽屉（已交题仍允许继续伴学提问）与 Outbox 记忆人话化摘要、交卷复盘「我的作答 vs 参考答案」双栏卡片及 `themes.css` 语义状态边框变量（`--status-*-border` / `--surface-subtle` / `--surface-selected`）。

## 三、下一阶段（Wave 3）待办边界

Wave 3 聚焦**「教师端与个人管理视角高密度生产力工作台（资源库 / 导入编辑器 / 布置作业向导 / 主观题批改台 / 学情导出中心）」**：

1. **资源与课程管理**：
   - `apps/web/src/pages/teacher/{LibraryPage,ImportPage,SingleImportPreview,BatchImportPreview,CoursesPage,CourseEditPage,SharedPage}.tsx`
   - `apps/web/src/features/content/{ContentEditSheet,ErrorPanel,ActionsPanel}.tsx`、`apps/web/src/features/library/UnitDetailSheet.tsx`
2. **学生名册与布置作业向导**：
   - `apps/web/src/pages/teacher/{StudentsPage,StudentHomePage,AssignmentsPage}.tsx`
   - `apps/web/src/features/assignments/{AssignmentComposeWizard,AssignmentEditDialog}.tsx`（`>=1280px` 启用 `SplitWorkbench` 右侧 `340px` 实时摘要栏）
3. **主观题批改台、学情洞察与脱敏导出**：
   - `apps/web/src/pages/teacher/{DataPage,PendingMarkQueuePage,AttemptDetailPage,InsightsOverviewPage,InsightsQuestionsPage,ConnectPage,SettingsPage}.tsx`
   - `apps/web/src/features/export/ExportWizard.tsx` 与 `apps/web/src/kernel/KernelMigratedPages.tsx`（升级 `KernelTeacherAttemptDetailPage` 分栏批改与笔迹回放）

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
