import {
  type AttemptStatus,
  type TeacherAttemptCard,
  type TeacherAttemptDetailData,
  type TeacherAttemptSource,
  wrongAttemptTitleOf,
} from "@tutor/contract";
import { ChevronRight, Clock3 } from "lucide-react";
import { Link } from "react-router";
import { learningStatusClass } from "@/components/learning-status";
import { PaginationBar } from "@/components/patterns/PaginationBar";
import { SourceBadge } from "@/components/source-badge";
import { formatResultCounts } from "@/features/question-display/attempt-time-label";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { formatRelativeTime } from "@/lib/time";
import type { AttemptViewMode } from "./attempt-filters";

export const ATTEMPT_STATUS_LABELS: Record<AttemptStatus, string> = {
  draft: "进行中",
  submitted: "已交卷",
  graded: "已批改",
};

const STATUS_BADGE_CLASS: Record<AttemptStatus, string> = {
  draft: learningStatusClass.in_progress,
  submitted: learningStatusClass.submitted,
  graded: learningStatusClass.graded,
};

export function AttemptStatusBadge({ status }: { status: AttemptStatus }) {
  return (
    <span
      className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_BADGE_CLASS[status]}`}
    >
      {ATTEMPT_STATUS_LABELS[status]}
    </span>
  );
}

export function sourceContextOf(card: TeacherAttemptSource): string {
  if (card.sourceType === "assignment") {
    return card.courseName !== null
      ? `${card.assignmentTitle ?? ""}（${card.courseName}）`
      : (card.assignmentTitle ?? "");
  }
  if (card.sourceType === "wrong") {
    return wrongAttemptTitleOf({
      attemptNo: card.attemptNo,
      wrongScope: card.wrongScope ?? null,
    });
  }
  if (card.sourceType === "lesson") {
    return card.courseName !== null
      ? `${card.courseName} · ${card.unitTitle ?? ""} · 第 ${card.attemptNo} 次`
      : `${card.unitTitle ?? ""} · 第 ${card.attemptNo} 次`;
  }
  return `${card.courseName ?? ""} · ${card.unitTitle ?? ""} · 第 ${card.attemptNo} 次`;
}

export function sourceLineOf(data: TeacherAttemptDetailData): string {
  if (data.sourceType === "course") {
    return `课程：${data.courseName ?? ""} · 第 ${data.attemptNo} 次`;
  }
  if (data.sourceType === "wrong") {
    return wrongAttemptTitleOf({
      attemptNo: data.attemptNo,
      wrongScope: data.wrongScope ?? null,
    });
  }
  if (data.sourceType === "lesson") {
    return `讲练：${data.unitTitle ?? ""} · 第 ${data.attemptNo} 次`;
  }
  return data.courseName !== null
    ? `作业 · ${data.courseName}`
    : `作业 · ${data.assignmentTitle ?? ""}`;
}

function groupOf(
  card: TeacherAttemptCard,
  view: AttemptViewMode,
): { key: string; title: string } {
  if (view === "student") {
    return { key: card.studentId, title: card.studentName };
  }
  if (view === "assignment") {
    if (card.sourceType === "assignment") {
      return {
        key: `a:${card.assignmentId ?? ""}`,
        title: card.assignmentTitle ?? "（作业已删除）",
      };
    }
    if (card.sourceType === "wrong") {
      return { key: "w:wrong", title: "错题重练" };
    }
    if (card.sourceType === "lesson") {
      return {
        key: `l:${card.unitId ?? card.attemptId}`,
        title: `讲练 · ${card.unitTitle ?? ""}`,
      };
    }
    return {
      key: `c:${card.courseId ?? ""}:${card.unitId ?? ""}`,
      title: `课程练习 · ${card.unitTitle ?? ""}`,
    };
  }
  return {
    key: card.courseId ?? "none",
    title: card.courseName ?? "未挂课程的作业",
  };
}

/** 单条作答记录行（收拢于分组细线容器内，高密度易扫读） */
function AttemptCard({ card }: { card: TeacherAttemptCard }) {
  const routes = usePortalRoutes();
  const activityAt = card.submittedAt ?? card.startedAt;
  return (
    <li className="oc-cv-row">
      <Link
        to={routes.management(`data/attempts/${card.runId ?? card.attemptId}`)}
        aria-label={`查看 ${card.studentName} 的作答详情（${ATTEMPT_STATUS_LABELS[card.status]}）`}
        className="group flex min-h-11 flex-col justify-between gap-2 px-4 py-3 text-card-foreground outline-none transition-colors hover:bg-muted/45 focus-visible:bg-muted/45 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:flex-row sm:items-center sm:gap-4"
      >
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <p className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-foreground">
              {card.studentName}
            </span>
            <AttemptStatusBadge status={card.status} />
            <SourceBadge sourceType={card.sourceType} />
            <span className="min-w-0 truncate text-xs text-muted-foreground">
              {sourceContextOf(card)}
            </span>
          </p>
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
            <span>{card.questionCount} 题</span>
            <span>
              <b className="font-semibold text-foreground">
                {formatResultCounts(card.resultCounts, false)}
              </b>
            </span>
            {card.pendingCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300">
                <Clock3 aria-hidden className="size-3" />
                待批 {card.pendingCount}
              </span>
            )}
            {(card.resultCounts?.pendingSelfReviewCount ?? 0) > 0 && (
              <span>待自评 {card.resultCounts?.pendingSelfReviewCount} 题</span>
            )}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground tabular-nums">
          <span>{formatRelativeTime(activityAt)}</span>
          <ChevronRight
            aria-hidden
            className="size-4 text-muted-foreground/60 transition-colors group-hover:text-foreground"
          />
        </div>
      </Link>
    </li>
  );
}

/** 三视图分组渲染（v11 单容器细线分隔列表，杜绝满屏碎卡片） */
export function AttemptGroupedList({
  attempts,
  view,
}: {
  attempts: TeacherAttemptCard[];
  view: AttemptViewMode;
}) {
  const groups: { key: string; title: string; cards: TeacherAttemptCard[] }[] =
    [];
  const byKey = new Map<
    string,
    { key: string; title: string; cards: TeacherAttemptCard[] }
  >();
  for (const card of attempts) {
    const group = groupOf(card, view);
    let bucket = byKey.get(group.key);
    if (bucket === undefined) {
      bucket = { ...group, cards: [] };
      byKey.set(group.key, bucket);
      groups.push(bucket);
    }
    bucket.cards.push(card);
  }
  return (
    <div className="flex flex-col gap-5">
      {groups.map((group) => (
        <section
          key={group.key}
          aria-label={group.title}
          className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-card shadow-[var(--card-shadow)]"
        >
          <h2 className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-sunken)]/55 px-4 py-2 text-xs font-semibold text-foreground">
            <span className="truncate">{group.title}</span>
            <span className="shrink-0 rounded-full bg-card px-2 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums">
              {group.cards.length} 条
            </span>
          </h2>
          <ul className="divide-y divide-[var(--border-hairline)]">
            {group.cards.map((card) => (
              <AttemptCard key={card.attemptId} card={card} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

export function AttemptListPagination({
  offset,
  limit,
  total,
  onOffsetChange,
}: {
  offset: number;
  limit: number;
  total: number;
  onOffsetChange: (offset: number) => void;
}) {
  const page = Math.floor(offset / limit) + 1;
  const pageCount = Math.max(1, Math.ceil(total / limit));
  if (total <= limit && offset === 0) {
    return (
      <p aria-live="polite" className="text-xs text-muted-foreground tabular-nums">
        共 {total} 条
      </p>
    );
  }
  return (
    <PaginationBar
      ariaLabel="作答列表分页"
      page={page}
      totalPages={pageCount}
      summaryText={`共 ${total} 条 · 第 ${page} / ${pageCount} 页`}
      onPageChange={(nextPage) =>
        onOffsetChange(Math.max(0, (nextPage - 1) * limit))
      }
    />
  );
}
