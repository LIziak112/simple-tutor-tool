import type {
  AssignmentStatus,
  StudentAssignment,
  StudentCourseSummary,
} from "@tutor/contract";
import { cn } from "cn";
import { ArrowRight, CalendarClock, ChevronRight } from "lucide-react";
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
import { resolveCourseSubjectPalette } from "@/features/theme/subject-palette";
import { formatCnTime, formatDueTime } from "@/lib/time";
import { isAssignmentTodo } from "./assignment-list-filters";

export { isAssignmentTodo } from "./assignment-list-filters";

const STATUS_META: Record<
  AssignmentStatus,
  { label: string; className: string }
> = {
  not_started: { label: "未开始", className: learningStatusClass.not_started },
  in_progress: { label: "进行中", className: learningStatusClass.in_progress },
  submitted: { label: "已交卷", className: learningStatusClass.submitted },
  graded: { label: "已批改", className: learningStatusClass.graded },
};

function AssignmentStatusBadge({
  status,
}: {
  status: AssignmentStatus;
}) {
  const meta = STATUS_META[status];
  return (
    <Badge
      variant="neutral"
      className={cn("shrink-0 px-2 py-0.5 text-xs font-medium", meta.className)}
    >
      {meta.label}
    </Badge>
  );
}

function dueUrgencyOf(dueAt: string, now: Date): "overdue" | "soon" | "normal" {
  const left = Date.parse(dueAt) - now.getTime();
  if (left < 0) return "overdue";
  if (left < 48 * 3_600_000) return "soon";
  return "normal";
}

function AssignmentDueLabel({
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
        "inline-flex items-center gap-1 text-xs",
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
 * 「我的作业」卡片（v11 纸墨排版：内缩胶囊状态色条消除圆角月牙穿帮，桌面端主次水平分布、窄屏全宽按钮）。
 */
export function StudentAssignmentCard({
  assignment,
  returnTo,
  showCreatedAt = false,
  ctaVariant,
}: {
  assignment: StudentAssignment;
  returnTo?: string | undefined;
  showCreatedAt?: boolean | undefined;
  ctaVariant?: "default" | "outline" | undefined;
}) {
  const routes = usePortalRoutes();
  const unitNames = assignment.units.map((unit) => unit.title);
  const todo = isAssignmentTodo(assignment.status);
  const hasProgress =
    assignment.status === "in_progress" &&
    assignment.practiceSubmittedCount !== undefined &&
    assignment.questionCount > 0;
  const progressPercent = hasProgress
    ? Math.min(
        100,
        Math.round(
          ((assignment.practiceSubmittedCount ?? 0) / assignment.questionCount) *
            100,
        ),
      )
    : 0;
  const effectiveVariant = ctaVariant ?? (todo ? "default" : "outline");

  return (
    <li
      data-slot="student-assignment-card"
      className={cn(
        "relative flex flex-col gap-3.5 rounded-xl border bg-card p-4 ps-5 text-card-foreground shadow-[var(--card-shadow)] transition-[border-color,box-shadow] hover:border-[var(--border-strong)] hover:shadow-[var(--card-hover-shadow)] sm:flex-row sm:items-center sm:justify-between sm:gap-5",
        assignment.status === "in_progress"
          ? "border-[var(--border-strong)]"
          : "border-[var(--border-hairline)]",
        "before:absolute before:top-3 before:bottom-3 before:start-0 before:w-[3px] before:rounded-e-full",
        learningStatusAccent[assignment.status],
      )}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <AssignmentStatusBadge status={assignment.status} />
          <AssignmentDueLabel dueAt={assignment.dueAt} highlight={todo} />
        </div>
        <p className="min-w-0 text-[15px] font-semibold leading-snug tracking-[-0.01em] text-foreground break-words">
          {assignment.title}
        </p>
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs leading-relaxed text-muted-foreground">
          {unitNames.length > 1 ? (
            <span>
              {assignment.unitCount} 个单元（{unitNames.join("、")}）
            </span>
          ) : (
            <span>单元：{unitNames[0] ?? "（内容整理中）"}</span>
          )}
          <span className="tabular-nums">共 {assignment.questionCount} 题</span>
          {showCreatedAt ? (
            <span className="tabular-nums">
              {formatCnTime(assignment.createdAt)} 布置
            </span>
          ) : null}
        </p>
        {hasProgress ? (
          <div className="mt-1 flex max-w-sm items-center gap-2.5">
            <div
              aria-hidden
              className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--surface-subtle)]"
            >
              <div
                className="h-full rounded-full bg-foreground transition-[width]"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
            <span className="shrink-0 text-xs font-medium tabular-nums text-[var(--status-info-fg)]">
              {`已提交 ${assignment.practiceSubmittedCount}/${assignment.questionCount} 题`}
            </span>
          </div>
        ) : null}
      </div>

      <Button
        asChild
        variant={effectiveVariant}
        className="min-h-11 w-full shrink-0 px-4 text-sm sm:min-h-9 sm:w-auto"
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
          className="h-24 w-full rounded-xl border border-[var(--border-hairline)]"
        />
      ))}
      <p className="text-sm text-muted-foreground">{label}…</p>
    </div>
  );
}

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

/**
 * 「我的课程」卡片（v11 纸墨风格：去除喧宾夺主的蓝色大图标块，突出课程标题、简介与极细墨黑进度条）。
 */
export function StudentCourseCard({
  course,
  pinned = false,
}: {
  course: StudentCourseSummary;
  pinned?: boolean | undefined;
}) {
  const routes = usePortalRoutes();
  const { completedUnitCount, visibleUnitCount } = course;
  const percent =
    visibleUnitCount > 0
      ? Math.round((completedUnitCount / visibleUnitCount) * 100)
      : 0;
  const palette = resolveCourseSubjectPalette({
    name: course.name,
    description: course.description,
  });

  return (
    <li className="h-full">
      <Link
        to={routes.learning(`courses/${course.id}`)}
        aria-label={`打开课程 ${course.name}`}
        className="group relative flex h-full min-h-30 flex-col justify-between gap-3 overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-card p-4 pt-4.5 text-card-foreground shadow-[var(--card-shadow)] outline-none transition-[border-color,background-color,box-shadow] hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)] hover:shadow-[var(--card-hover-shadow)] focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span
          aria-hidden
          className="absolute inset-x-0 top-0 h-[3px]"
          style={{ backgroundColor: palette.dotVar }}
        />
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <span
              className="inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-semibold"
              style={{
                color: palette.fgVar,
                backgroundColor: palette.bgVar,
                borderColor: palette.borderVar,
              }}
            >
              <span
                aria-hidden
                className="size-1.5 rounded-full"
                style={{ backgroundColor: palette.dotVar }}
              />
              {palette.label}
            </span>
            {pinned ? (
              <span className="text-[11px] font-medium text-muted-foreground">
                常学置顶
              </span>
            ) : null}
          </div>
          <div className="flex items-start justify-between gap-2">
            <p className="min-w-0 truncate text-[15px] font-semibold tracking-[-0.01em] text-foreground">
              {course.name}
            </p>
            <ChevronRight
              aria-hidden
              className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
            />
          </div>
          {course.description ? (
            <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
              {course.description}
            </p>
          ) : null}
        </div>

        <div className="flex flex-col gap-1.5 pt-1">
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              {course.visibleLectureCount} 篇讲义 · {course.visibleUnitCount}{" "}
              个练习
            </span>
            {visibleUnitCount > 0 ? (
              <span className="shrink-0 font-medium tabular-nums text-foreground">
                {completedUnitCount}/{visibleUnitCount}
              </span>
            ) : (
              <span>练习即将开放</span>
            )}
          </div>
          {visibleUnitCount > 0 ? (
            <div
              role="progressbar"
              aria-label={`${course.name} 的练习进度`}
              aria-valuenow={percent}
              aria-valuemin={0}
              aria-valuemax={100}
              className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-subtle)]"
            >
              <div
                className="h-full rounded-full transition-[width]"
                style={{ width: `${percent}%`, backgroundColor: palette.dotVar }}
              />
            </div>
          ) : null}
        </div>
      </Link>
    </li>
  );
}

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
      className="inline-flex min-h-9 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      {children}
      <ArrowRight aria-hidden className="size-3.5 shrink-0" />
    </Link>
  );
}

export function StudentSectionTitle({
  id,
  icon,
  title,
  count,
  action,
}: {
  id: string;
  icon?: ReactNode | undefined;
  title: string;
  count?: number | undefined;
  action?: ReactNode | undefined;
}) {
  return (
    <div className="mb-3 flex min-h-9 items-center justify-between gap-2">
      <h2
        id={id}
        className="flex items-center gap-2 text-[15px] font-semibold tracking-[-0.01em] text-foreground [&_svg]:size-4 [&_svg]:text-muted-foreground"
      >
        {icon}
        <span>{title}</span>
        {count !== undefined ? (
          <Badge
            variant="neutral"
            className="px-1.5 py-0 text-[11px] font-medium tabular-nums"
          >
            {count}
          </Badge>
        ) : null}
      </h2>
      {action}
    </div>
  );
}
