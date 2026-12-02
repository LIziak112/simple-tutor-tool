import type { AttemptSource } from "@tutor/contract";

export const SOURCE_LABELS: Record<AttemptSource, string> = {
  assignment: "作业",
  course: "课程练习",
  wrong: "错题重练",
  lesson: "讲练",
};

/** 来源徽章配色：统一对齐 v11 三主题语义状态与微表面色阶（>= 4.5:1 对比度，消除高饱和色块干扰） */
export const SOURCE_BADGE_CLASS: Record<AttemptSource, string> = {
  assignment: "bg-[var(--status-info-bg)] text-[var(--status-info-fg)]",
  course:
    "border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-foreground",
  wrong: "bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)]",
  lesson: "bg-[var(--status-success-bg)] text-[var(--status-success-fg)]",
};

export function SourceBadge({ sourceType }: { sourceType: AttemptSource }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center rounded-md px-2 py-0.5 text-xs font-medium ${SOURCE_BADGE_CLASS[sourceType]}`}
    >
      {SOURCE_LABELS[sourceType]}
    </span>
  );
}

export function LessonBadge() {
  return <SourceBadge sourceType="lesson" />;
}
