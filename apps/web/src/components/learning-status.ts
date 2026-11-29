import type { AssignmentStatus } from "@tutor/contract";

/** 学习完成态共用颜色语义（对齐 v9 三主题语义状态 Token，满足 WCAG AA >= 4.5:1）。 */
export const learningStatusClass: Record<AssignmentStatus, string> = {
  not_started: "bg-muted text-muted-foreground",
  in_progress:
    "bg-[var(--status-info-bg)] text-[var(--status-info-fg)]",
  submitted:
    "bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)]",
  graded:
    "bg-[var(--status-success-bg)] text-[var(--status-success-fg)]",
};

export const learningStatusAccent: Record<AssignmentStatus, string> = {
  not_started: "before:bg-primary",
  in_progress: "before:bg-sky-600 dark:before:bg-sky-400",
  submitted: "before:bg-amber-600 dark:before:bg-amber-400",
  graded: "before:bg-emerald-600 dark:before:bg-emerald-400",
};
