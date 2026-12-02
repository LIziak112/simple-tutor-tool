# OwnClass v3 × Unified UI v9 全站组件化重构架构规范与验收报告

## 1. 架构演进目标与基准参考
本次四批次全站重构将 **Unified UI v9** 的三肤设计令牌体系（明亮编辑 `light`、暖白纸墨 `paper`、静谧暗黑 `dark`）、统一响应式工作台壳层以及苏格拉底伴学交互，以高内聚分层组件体系完整合入 **OwnClass v3** 生产代码库，彻底消除各页面独立手写头部、空态、错误态、分页与原生 `<select>` 带来的视觉漂移与维护碎片。

外部交互与工程性能规范对齐以下权威基准：
- **React 19 性能与渲染最佳实践**：遵循 [Vercel React Best Practices (`SKILL.md`)](https://github.com/vercel-labs/agent-skills/blob/main/skills/react-best-practices/SKILL.md) 与 [Vercel Engineering React Guidelines (`AGENTS.md`)](https://github.com/vercel-labs/agent-skills/blob/main/skills/react-best-practices/AGENTS.md)，严格杜绝桶文件（Barrel Files `index.ts`），并在高密度筛选列表落地 `useAdaptiveDeferredValue` 与 $O(1)$ `Set` 集合查询。
- **双平面伴学与认知记忆体验**：对标 [DeepTutor 伴学架构 (`ARCHITECTURE.md`)](https://github.com/HKUDS/DeepTutor/blob/main/docs-for-dev/ARCHITECTURE.md) 与 [DeepTutor 工作台概览 (`README.md`)](https://github.com/HKUDS/DeepTutor/blob/main/README.md)，打通题面/讲义划词引用、伴学对话与 Plane 2 认知记忆面板联动。
- **键盘优先与命令面板交互**：对标 [Claude Code 交互模式 (`interactive-mode`)](https://code.claude.com/docs/en/interactive-mode) 与 [Claude Code 状态栏规范 (`statusline`)](https://code.claude.com/docs/en/statusline)，支持 `⌘K` 全局命令面板、`G + 字母` 序列跳转、`⌘J` 随手记捕获及批改台无穿透快捷键防护。

## 2. 四层组件架构（严守单向依赖与零桶文件铁律）
1. **L0 设计令牌与表面语义层（`src/features/theme/themes.css`、`src/index.css`）**
   - 补齐 `--paper-surface`（保护深色皮肤下学生手写 PNG 墨迹对比度）、`--border-hairline`、`--border-control`、`--surface-hover`、`--card-shadow`、`--card-hover-shadow` 与状态语义色令牌。
   - **手写层绝对安全**：全祖先链（`UnifiedAppShell`、`PageShellContainer`、`SectionCard`、`SplitWorkbench`）严禁挂载任何 `transform`、`filter`、`backdrop-filter` 或 `contain`，确保 `PaperPresentation.tsx` 的 `fixed inset-0 z-50` 视口坐标零偏移。
2. **L1 基础无状态 UI 原语层（`src/components/ui/*`，共 15 项，零业务导入、零 `index.ts`）**
   - 原语矩阵：`button`、`badge`、`input`、`textarea`、`label`、`select`（内置空串哨兵 `__OC_EMPTY__` 双向无损映射）、`dialog`、`sheet`、`dropdown-menu`、`tabs`（支持 `underline` 与 `segmented`）、`tooltip`、`popover`、`checkbox`、`switch`、`skeleton`。
   - 统一触控热区：移动端与粗指针设备（`max-md:min-h-11 pointer-coarse:min-h-11`）满足 iPad / 手机 `44px` 触控基线。
3. **L2 跨门户共享页面模式层（`src/components/patterns/*`，共 12 项，零 `@/features/*` 逆向依赖）**
   - 模式矩阵：`PageShellContainer`（统一 `standard: 1280px` / `reading: 960px` / `wide: 1440px` / `full` 四档网格）、`PageHeader`（兼容 `lucide-react` `React.forwardRef` 与 `ReactElement`）、`StatMetricCard`、`SectionCard`、`FilterBar`、`EmptyState`、`ErrorState`、`LoadingSkeleton`、`PaginationBar`、`ConfirmActionDialog`、`AuthCardShell`、`SelectionTutorPopover`。
4. **L3 统一门户壳层与业务特征层（`src/components/shell/*`、`src/features/*`、`src/pages/*`、`src/kernel/*`）**
   - 四端壳层统一收口于 `UnifiedAppShell`（`StudentLayout`、`PersonalLayout`、`TeacherLayout`、`AdminLayout`），补齐 `/p/learn/reports` 与 `/p/learn/reports/:id` 路由及 `⌘J` / `⌘K` 随手记作用域。
   - 抽离共享业务壳 `StudentPracticeLandingShell`、`StudentReadingOutlineFrame`（消除嵌套 `<nav>` 地标冲突）与 `SharedFileDeleteDialog`。
   - 全站生产筛选与配置类原生 `<select>` 100% 归一至 Radix `<Select>`（仅保留配对题题干作答槽位 `features/answering/views/matching.tsx`），同步升级全套单测辅助工具 `test/select-test-utils.ts` 与 `test/radix-select-helper.ts`。

## 3. 四批次闭环实施与独立审查记录
| 批次 | 核心重构范围 | 独立审查与闭环核验结果 |
| :--- | :--- | :--- |
| **Batch 1** | L0 令牌、15 项 L1 原语、12 项 L2 模式、四端壳层与 `/p/learn/reports` 路由补齐、12 处手写/缩略图纸底色固化 | 经独立审查官 #1 审计，修复 `:root` 重复块、`exactOptionalPropertyTypes`、单实例搜索框与路由守卫单测后闭环通过 |
| **Batch 2** | 学生端与个人学习空间全页面重构、`student-ui` 委托、练习落地与阅读目录去重、学生端与复盘区全部筛选 `<select>` 迁移及 `KernelMigratedPages` 对齐 | 经独立审查官 #2 审计，修复 `StudentQuestionNotebookPage` JSX 闭合、`PageShellContainer`/`PaginationBar` 契约、`LectureOutline` 唯一 `<nav>` 地标及 `tsconfig.kernel-tsx.json` 后闭环通过 |
| **Batch 3** | 教师端、系统管理端与认证/404 全页面重构、31 处原生 `<select>` 迁移、共享文件删除弹窗归一、`PendingMarkQueuePage`/`AttemptDetailPage` 双栏批改台与 `KernelTeacherGradingWorkspace` 对齐 | 经独立审查官 #3 审计，修复 `PageHeader`/`EmptyState` `forwardRef` 判别、批改热键防穿透及全部受影响 Vitest 单测断言后闭环通过 |
| **Batch 4** | 讲义/讲练/正式作答/交卷复盘/`KernelAttemptWorkspace` 五大场景接入 `SelectionTutorPopover`（含限时盲测 `data.timing != null` 严密封锁与圈画层互斥）、React 19 `useAdaptiveDeferredValue` 与全仓终审 | 经独立终审总检察官 #4 两轮全仓严苛审查，15 项问题 100% 清零并获 **APPROVED（准予放行）** |

## 4. 架构与形式化门禁验收状态
- `node scripts/check-purity.mjs`：**PASSED**（内核层零非纯依赖）
- `node scripts/check-deps.mjs`：**PASSED**（`kernel/*` 与 `components/{ui,patterns}/*` 零越界逆向依赖）
- `node scripts/check-locked-manifest.mjs`：**PASSED**（`LOCKED_MANIFEST.sha256` 锁定的 32 项核心契约/模型/测试哈希 100% 完整）
- `node specs/verify-models.mjs`：**PASSED**（`INV-1` 864 态、`INV-2` 29 态、`INV-3` 68 态、`W-INV-1` 10 态、`INV-4` 6 态及 9 组负向变异自检全绿）
