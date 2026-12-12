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
import { UI_COPY } from "@/lib/copy";
import { formatCnTime, formatDueTime } from "@/lib/time";
import { isAssignmentTodo } from "./assignment-list-filters";

export { isAssignmentTodo } from "./assignment-list-filters";

export type StudentAssignmentItemVariant = "focal" | "row";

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
      className={cn(
        "shrink-0 whitespace-nowrap px-2 py-0.5 text-xs font-medium",
        meta.className,
      )}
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
 * 「我的作业」条目：支持首页唯一柔和焦点卡（focal）与去盒子化极细分割线列表行（row）。
 */
export function StudentAssignmentCard({
  assignment,
  returnTo,
  showCreatedAt = false,
  ctaVariant,
  variant = "row",
  className,
}: {
  assignment: StudentAssignment;
  returnTo?: string | undefined;
  showCreatedAt?: boolean | undefined;
  ctaVariant?: "default" | "outline" | undefined;
  variant?: StudentAssignmentItemVariant | undefined;
  className?: string | undefined;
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
  const isFocal = variant === "focal";

  return (
    <li
      data-slot="student-assignment-card"
      data-variant={variant}
      className={cn(
        "relative flex flex-col gap-3 text-card-foreground sm:flex-row sm:items-center sm:justify-between sm:gap-5",
        isFocal
          ? cn(
              "rounded-xl border border-[var(--focal-border,rgba(59,91,219,0.22))] bg-[var(--focal-surface,#f6f8ff)] p-4 ps-5 transition-colors hover:border-[var(--border-strong)] dark:bg-[var(--focal-surface,#171b26)]",
              "before:absolute before:top-3.5 before:bottom-3.5 before:start-0 before:w-[3px] before:rounded-e-full",
              learningStatusAccent[assignment.status],
            )
          : "border-b border-border/60 bg-transparent px-3.5 py-3 transition-colors last:border-b-0 hover:bg-muted/40",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <AssignmentStatusBadge status={assignment.status} />
          <AssignmentDueLabel dueAt={assignment.dueAt} highlight={todo} />
        </div>
        <p
          className={cn(
            "min-w-0 font-semibold leading-snug tracking-[-0.01em] text-foreground break-words",
            isFocal ? "text-[15.5px]" : "text-sm",
          )}
        >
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
                className="h-full rounded-full bg-[var(--brand,#3b5bdb)] transition-[width]"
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
        size={isFocal ? "default" : "sm"}
        variant={effectiveVariant}
        className={cn(
          "w-full shrink-0 text-sm pointer-coarse:min-h-11 sm:w-auto",
          isFocal ? "min-h-10 px-4 sm:min-h-9" : "min-h-10 px-3.5 sm:min-h-8",
        )}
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

/**
 * 15px SVG 环形进度圈：轨道圆环 + 学科语义色/品牌色/达标色圆角进度弧，完整保留无障碍 progressbar 契约。
 */
export function StudentProgressRing({
  percent,
  ariaLabel,
  size = 15,
  strokeColor,
}: {
  readonly percent: number;
  readonly ariaLabel: string;
  readonly size?: number | undefined;
  readonly strokeColor?: string | undefined;
}) {
  const clamped = Math.min(100, Math.max(0, Math.round(percent)));
  const strokeWidth = 2;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - clamped / 100);
  const progressStroke =
    clamped >= 100
      ? "var(--status-success-fg, #215a37)"
      : (strokeColor ?? "var(--brand, #3b5bdb)");

  return (
    <svg
      role="progressbar"
      aria-label={ariaLabel}
      aria-valuenow={clamped}
      aria-valuemin={0}
      aria-valuemax={100}
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      className="shrink-0 -rotate-90"
    >
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        stroke="var(--border-control)"
        strokeWidth={strokeWidth}
        strokeOpacity={0.35}
      />
      {clamped > 0 ? (
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={progressStroke}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={circumference.toFixed(2)}
          strokeDashoffset={dashOffset.toFixed(2)}
        />
      ) : null}
    </svg>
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
          className="h-20 w-full rounded-xl border border-[var(--border-hairline)]"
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
 * 「我的课程」去盒化卡片：融合 6 学科不折行语义徽标与清爽底栏 15px 环形进度圈。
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
        className="group flex h-full min-h-28 flex-col justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-card p-4 text-card-foreground outline-none transition-[border-color,background-color] hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <span
              className="inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-semibold"
              style={{
                color: palette.fgVar,
                backgroundColor: palette.bgVar,
                borderColor: palette.borderVar,
              }}
            >
              <span
                aria-hidden
                className="size-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: palette.dotVar }}
              />
              {palette.label}
            </span>
            {pinned ? (
              <span className="shrink-0 whitespace-nowrap text-[11px] font-medium text-muted-foreground">
                {UI_COPY.courseWorkbench.studentPinnedBadge}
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

        <div className="flex items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-2.5 text-xs text-muted-foreground">
          <span className="whitespace-nowrap">
            {course.visibleLectureCount} 篇讲义 · {course.visibleUnitCount}{" "}
            个练习
          </span>
          {visibleUnitCount > 0 ? (
            <span className="inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 font-medium tabular-nums text-foreground">
              <StudentProgressRing
                percent={percent}
                ariaLabel={`${course.name} 的练习进度`}
                strokeColor={palette.dotVar}
              />
              <span>
                {completedUnitCount}/{visibleUnitCount}
              </span>
            </span>
          ) : (
            <span className="shrink-0 whitespace-nowrap text-muted-foreground">
              练习即将开放
            </span>
          )}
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
      className="inline-flex min-h-8 pointer-coarse:min-h-11 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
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
    <div className="mb-2.5 flex min-h-8 items-center justify-between gap-2">
      <h2
        id={id}
        className="flex items-center gap-2 text-sm font-semibold tracking-[-0.01em] text-foreground [&_svg]:size-4 [&_svg]:text-muted-foreground"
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
