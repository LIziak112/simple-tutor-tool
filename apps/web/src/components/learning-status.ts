import type { AssignmentStatus } from "@tutor/contract";

/** 学习完成态共用颜色语义（对齐 v11 日光/暖纸/深夜三主题语义状态 Token，满足 WCAG AA >= 4.5:1）。 */
export const learningStatusClass: Record<AssignmentStatus, string> = {
  not_started:
    "border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-muted-foreground",
  in_progress:
    "bg-[var(--status-info-bg)] text-[var(--status-info-fg)]",
  submitted:
    "bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)]",
  graded:
    "bg-[var(--status-success-bg)] text-[var(--status-success-fg)]",
};

export const learningStatusAccent: Record<AssignmentStatus, string> = {
  not_started: "before:bg-muted-foreground/35",
  in_progress: "before:bg-foreground",
  submitted: "before:bg-[var(--status-warning-fg)]",
  graded: "before:bg-[var(--status-success-fg)]",
};
