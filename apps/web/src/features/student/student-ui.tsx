import type {
  AssignmentStatus,
  StudentAssignment,
  StudentCourseSummary,
} from "@tutor/contract";
import { cn } from "cn";
import { ArrowRight, CalendarClock, ChevronRight, School } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import {
  learningStatusAccent,
  learningStatusClass,
} from "@/components/learning-status";
import { EmptyState } from "@/components/patterns/EmptyState";
import { ErrorState } from "@/components/patterns/ErrorState";
import { PageHeader } from "@/components/patterns/PageHeader";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { formatCnTime, formatDueTime } from "@/lib/time";
import { isAssignmentTodo } from "./assignment-list-filters";

export { isAssignmentTodo } from "./assignment-list-filters";

/**
 * 学生端共享展示组件（v9 组件化收口：底层统一委托给 L1/L2 跨门户原语与模式组件，
 * 保留面向学习者的语义化 Props、>=44px 触控热区与全部现有单测无障碍契约）。
 */

const STATUS_META: Record<
  AssignmentStatus,
  { label: string; className: string }
> = {
  not_started: { label: "未开始", className: learningStatusClass.not_started },
  in_progress: { label: "进行中", className: learningStatusClass.in_progress },
  submitted: { label: "已交卷", className: learningStatusClass.submitted },
  graded: { label: "已批改", className: learningStatusClass.graded },
};

/** 完成状态徽章（复用 L1 Badge 基础结构与学习状态语义令牌） */
export function AssignmentStatusBadge({
  status,
}: {
  status: AssignmentStatus;
}) {
  const meta = STATUS_META[status];
  return (
    <Badge
      variant="neutral"
      className={cn("shrink-0 px-2.5 py-1 text-xs font-medium", meta.className)}
    >
      {meta.label}
    </Badge>
  );
}

/** 截止紧迫度：overdue=已过截止、soon=48 小时内截止、normal=其他 */
function dueUrgencyOf(dueAt: string, now: Date): "overdue" | "soon" | "normal" {
  const left = Date.parse(dueAt) - now.getTime();
  if (left < 0) return "overdue";
  if (left < 48 * 3_600_000) return "soon";
  return "normal";
}

/**
 * 截止时间展示：北京时间「10月1日 20:00 截止」/ 未设置时「不限截止」。
 */
export function AssignmentDueLabel({
  dueAt,
  highlight = false,
  now = new Date(),
}: {
  dueAt: string | null;
  highlight?: boolean | undefined;
  now?: Date | undefined;
}) {
  if (dueAt === null) {
    return <span className="text-xs text-muted-foreground">不限截止</span>;
  }
  const urgency = highlight ? dueUrgencyOf(dueAt, now) : "normal";
  return (
    <span
      className={cn(
        "flex items-center gap-1 text-xs",
        urgency === "overdue" && "font-medium text-[var(--status-danger-fg)]",
        urgency === "soon" && "font-medium text-[var(--status-warning-fg)]",
        urgency === "normal" && "text-muted-foreground",
      )}
    >
      <CalendarClock aria-hidden className="size-3.5 shrink-0" />
      <span>{formatDueTime(dueAt)} 截止</span>
      {urgency === "soon" ? <span>· 快到了</span> : null}
      {urgency === "overdue" ? <span>· 已过截止</span> : null}
    </span>
  );
}

const ENTRY_LABEL: Record<AssignmentStatus, string> = {
  not_started: "开始练习",
  in_progress: "继续作答",
  submitted: "查看结果",
  graded: "查看结果",
};

/**
 * 「我的作业」卡片（统一 v9 细线描边、阴影令牌与左侧状态色条）。
 */
export function StudentAssignmentCard({
  assignment,
  returnTo,
  showCreatedAt = false,
}: {
  assignment: StudentAssignment;
  returnTo?: string | undefined;
  showCreatedAt?: boolean | undefined;
}) {
  const routes = usePortalRoutes();
  const unitNames = assignment.units.map((unit) => unit.title);
  const todo = isAssignmentTodo(assignment.status);

  return (
    <li
      data-slot="student-assignment-card"
      className={cn(
        "relative flex flex-col gap-3 overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-card p-4 ps-5 text-card-foreground shadow-[var(--card-shadow)] transition-shadow hover:shadow-[var(--card-hover-shadow)]",
        "before:absolute before:inset-y-0 before:start-0 before:w-1.5",
        learningStatusAccent[assignment.status],
      )}
    >
      <div className="flex flex-col gap-1.5">
        <div className="flex items-start justify-between gap-2">
          <p className="min-w-0 text-base font-semibold break-words">
            {assignment.title}
          </p>
          <AssignmentStatusBadge status={assignment.status} />
        </div>
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
          {unitNames.length > 1 ? (
            <span>
              {assignment.unitCount} 个单元（{unitNames.join("、")}）
            </span>
          ) : (
            <span>单元：{unitNames[0] ?? "（内容整理中）"}</span>
          )}
          <span>共 {assignment.questionCount} 题</span>
          {assignment.status === "in_progress" &&
          assignment.practiceSubmittedCount !== undefined &&
          assignment.questionCount > 0 ? (
            <span className="tabular-nums text-sky-700 dark:text-sky-300">
              {`已提交 ${assignment.practiceSubmittedCount}/${assignment.questionCount} 题`}
            </span>
          ) : null}
        </p>
        {showCreatedAt ? (
          <p className="text-sm text-muted-foreground">
            {formatCnTime(assignment.createdAt)} 布置
          </p>
        ) : null}
        <AssignmentDueLabel dueAt={assignment.dueAt} highlight={todo} />
      </div>
      <Button
        asChild
        variant={todo ? "default" : "outline"}
        className="min-h-11 text-sm"
      >
        <Link
          to={routes.learning(
            `assignments/${assignment.id}${returnTo ? `?${new URLSearchParams({ returnTo })}` : ""}`,
          )}
        >
          {ENTRY_LABEL[assignment.status]}
        </Link>
      </Button>
    </li>
  );
}

/** 页面标题区（委托给 L2 PageHeader） */
export function StudentPageHeader({
  icon,
  title,
  titleId,
  description,
  actions,
  compact = false,
}: {
  icon: ReactNode;
  title: string;
  titleId?: string | undefined;
  description?: ReactNode | undefined;
  actions?: ReactNode | undefined;
  compact?: boolean | undefined;
}) {
  return (
    <PageHeader
      icon={icon}
      title={title}
      titleId={titleId}
      description={description}
      actions={actions}
      compact={compact}
    />
  );
}

/** 空态卡片（委托给 L2 EmptyState） */
export function StudentEmptyState({
  icon,
  title,
  titleAs = "p",
  description,
  action,
  compact = false,
}: {
  icon?: ReactNode | undefined;
  title: string;
  titleAs?: "p" | "h2" | undefined;
  description?: ReactNode | undefined;
  action?: ReactNode | undefined;
  compact?: boolean | undefined;
}) {
  return (
    <EmptyState
      icon={icon}
      title={title}
      titleAs={titleAs}
      description={description}
      action={action}
      compact={compact}
    />
  );
}

const SKELETON_ROWS = [0, 1, 2, 3, 4] as const;

/** 三态兜底：加载骨架（复用 L1 Skeleton，保留 role="status" 与文案契约） */
export function StudentListSkeleton({
  label,
  rows = 3,
}: {
  label: string;
  rows?: number | undefined;
}) {
  return (
    <div role="status" aria-label={label} className="flex flex-col gap-3">
      {SKELETON_ROWS.slice(0, rows).map((row) => (
        <Skeleton
          key={row}
          className="h-28 w-full rounded-xl border border-[var(--border-hairline)]"
        />
      ))}
      <p className="text-sm text-muted-foreground">{label}…</p>
    </div>
  );
}

/** 三态兜底：错误态（委托给 L2 ErrorState，保留 role="alert" 与「重试」按钮契约） */
export function StudentErrorPanel({
  title,
  message,
  onRetry,
  className,
}: {
  title: string;
  message: string;
  onRetry: () => void;
  className?: string | undefined;
}) {
  return (
    <ErrorState
      title={title}
      message={message}
      onRetry={onRetry}
      retryLabel="重试"
      className={className}
    />
  );
}

/** 详情后台读取失败时保留已打开的作答会话，提供显式重取入口。 */
export function StudentRefreshWarning({
  title,
  onRetry,
}: {
  title: string;
  onRetry: () => void;
}) {
  return (
    <div
      role="status"
      className="fixed top-20 right-4 left-4 z-50 mx-auto flex max-w-lg flex-wrap items-center gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950 shadow-lg dark:border-amber-500/40 dark:bg-amber-950/30 dark:text-amber-100"
    >
      <p>{title}</p>
      <Button variant="outline" className="min-h-11" onClick={onRetry}>
        重试读取
      </Button>
    </div>
  );
}

/**
 * 「我的课程」卡片（首页与 /s/courses 共用）：统一 v9 细线描边与悬停微阴影。
 */
export function StudentCourseCard({
  course,
}: {
  course: StudentCourseSummary;
}) {
  const routes = usePortalRoutes();
  const { completedUnitCount, visibleUnitCount } = course;
  const percent =
    visibleUnitCount > 0
      ? Math.round((completedUnitCount / visibleUnitCount) * 100)
      : 0;

  return (
    <li>
      <Link
        to={routes.learning(`courses/${course.id}`)}
        aria-label={`打开课程 ${course.name}`}
        className="group flex min-h-14 items-start gap-3 rounded-xl border border-[var(--border-hairline)] bg-card px-3.5 py-3 text-card-foreground shadow-[var(--card-shadow)] outline-none transition-all hover:border-primary/40 hover:bg-[var(--surface-hover)] hover:shadow-[var(--card-hover-shadow)] focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <span
          aria-hidden
          className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary"
        >
          <School className="size-5" />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex items-center justify-between gap-2">
            <p className="min-w-0 truncate text-base font-semibold">
              {course.name}
            </p>
            <ChevronRight
              aria-hidden
              className="size-5 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5"
            />
          </div>
          {course.description ? (
            <p className="line-clamp-2 text-sm text-muted-foreground">
              {course.description}
            </p>
          ) : null}
          <p className="text-xs text-muted-foreground">
            {course.visibleLectureCount} 篇讲义 · {course.visibleUnitCount}{" "}
            个练习
          </p>
          {visibleUnitCount > 0 ? (
            <div className="flex items-center gap-2">
              <div
                role="progressbar"
                aria-label={`${course.name} 的练习进度`}
                aria-valuenow={percent}
                aria-valuemin={0}
                aria-valuemax={100}
                className="h-2 flex-1 overflow-hidden rounded-full bg-muted"
              >
                <div
                  className="h-full rounded-full bg-primary transition-[width]"
                  style={{ width: `${percent}%` }}
                />
              </div>
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                {completedUnitCount}/{visibleUnitCount}
              </span>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">练习即将开放</p>
          )}
        </div>
      </Link>
    </li>
  );
}

/** 首页「去看看」类次级入口链接（文字 + 箭头，触控 ≥44px） */
export function StudentSectionLink({
  to,
  children,
}: {
  to: string;
  children: ReactNode;
}) {
  return (
    <Link
      to={to}
      className="flex min-h-11 items-center gap-1 rounded-lg px-2 text-sm font-medium text-primary outline-none transition-colors hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      {children}
      <ArrowRight aria-hidden className="size-4 shrink-0" />
    </Link>
  );
}

/** 首页分区标题（图标 + 标题 + 可选计数 + 右侧入口） */
export function StudentSectionTitle({
  id,
  icon,
  title,
  count,
  action,
}: {
  id: string;
  icon: ReactNode;
  title: string;
  count?: number | undefined;
  action?: ReactNode | undefined;
}) {
  return (
    <div className="mb-3 flex min-h-11 items-center justify-between gap-2">
      <h2
        id={id}
        className="flex items-center gap-2 text-base font-semibold [&_svg]:size-5 [&_svg]:text-primary"
      >
        {icon}
        {title}
        {count !== undefined ? (
          <Badge variant="neutral" className="px-2 py-0.5 text-xs font-medium">
            {count}
          </Badge>
        ) : null}
      </h2>
      {action}
    </div>
  );
}
