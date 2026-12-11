import {
  type AttemptStatus,
  type StudentRecordRow,
  type StudentRecordsSort,
  type TeacherAttemptSource,
  wrongAttemptTitleOf,
} from "@tutor/contract";
import { cn } from "cn";
import { ChevronRight, Clock3 } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import { learningStatusClass } from "@/components/learning-status";
import { PaginationBar } from "@/components/patterns/PaginationBar";
import { SourceBadge } from "@/components/source-badge";
import { attemptTimeLabel, formatResultCounts } from "@/features/question-display/attempt-time-label";
import { usePortalRuntime } from "@/features/runtime/portal-runtime";
import { formatCnTime } from "@/lib/time";
import { recordReviewHref } from "./record-review-navigation";

export const RECORD_STATUS_LABELS: Record<AttemptStatus, string> = {
  draft: "进行中",
  submitted: "已交卷",
  graded: "已批改",
};

const STATUS_BADGE_CLASS: Record<AttemptStatus, string> = {
  draft: learningStatusClass.in_progress,
  submitted: learningStatusClass.submitted,
  graded: learningStatusClass.graded,
};

function RecordStatusBadge({ status }: { status: AttemptStatus }) {
  return (
    <span
      className={`inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium ${STATUS_BADGE_CLASS[status]}`}
    >
      {RECORD_STATUS_LABELS[status]}
    </span>
  );
}

export function recordTitleOf(row: TeacherAttemptSource): string {
  if (row.sourceType === "assignment") {
    return row.assignmentTitle ?? "（作业已删除）";
  }
  if (row.sourceType === "wrong") {
    return wrongAttemptTitleOf({
      attemptNo: row.attemptNo,
      wrongScope: row.wrongScope ?? null,
    });
  }
  return `${row.unitTitle ?? ""} · 第 ${row.attemptNo} 次`;
}

function RecordResult({ row }: { row: StudentRecordRow }) {
  if (row.status === "draft") return null;
  if (!row.answersReleased)
    return <span className="text-xs text-muted-foreground">待公布</span>;
  return (
    <span className="text-xs font-medium tabular-nums text-foreground">
      {formatResultCounts(row.resultCounts, false)}
    </span>
  );
}

export function RecordCard({
  row,
  sort = "activity_desc",
}: {
  row: StudentRecordRow;
  sort?: StudentRecordsSort;
}) {
  const { routes, portal } = usePortalRuntime();
  const reference = portal === "personal" ? row.attemptId : row.runId ?? row.attemptId;
  const [search] = useSearchParams();
  const activityAt =
    sort === "activity_desc"
      ? (row.lastActivityAt ?? row.submittedAt ?? row.startedAt)
      : row.startedAt;
  const isDraft = row.status === "draft";

  return (
    <li>
      <Link
        to={recordReviewHref(routes, reference, search)}
        data-record-attempt={row.attemptId}
        aria-label={`${isDraft ? "继续作答" : "查看结果"}：${recordTitleOf(row)}（${RECORD_STATUS_LABELS[row.status]}）`}
        className={cn(
          "group relative grid min-h-12 min-w-0 gap-2 rounded-xl border bg-card px-4 py-3 text-card-foreground shadow-[var(--card-shadow)] outline-none transition-[border-color,background-color,box-shadow] hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)] hover:shadow-[var(--card-hover-shadow)] focus-visible:ring-2 focus-visible:ring-ring sm:grid-cols-[minmax(0,1fr)_auto]",
          isDraft
            ? "border-[var(--border-strong)] ps-5 before:absolute before:top-3 before:bottom-3 before:start-0 before:w-[3px] before:rounded-e-full before:bg-foreground"
            : "border-[var(--border-hairline)]",
        )}
      >
        <p className="flex flex-wrap items-center gap-2 sm:col-span-2">
          <SourceBadge sourceType={row.sourceType} />
          <RecordStatusBadge status={row.status} />
          {(!isDraft || row.time !== undefined) && (
            <span className="text-xs tabular-nums text-muted-foreground">
              {attemptTimeLabel(row.time)}
            </span>
          )}
          <span className="ml-auto text-xs tabular-nums text-muted-foreground">
            {sort === "activity_desc" ? "最近作答 " : "开始于 "}
            {formatCnTime(activityAt)}
          </span>
        </p>

        <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
          <span className="min-w-0 break-words font-semibold text-foreground [overflow-wrap:anywhere]">
            {recordTitleOf(row)}
          </span>
          {row.courseName !== null && (
            <span className="min-w-0 break-words text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {row.sourceType === "course"
                ? `课程：${row.courseName}`
                : `（${row.courseName}）`}
            </span>
          )}
        </p>

        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <RecordResult row={row} />
          {isDraft && row.answerProgress && (
            <span className="tabular-nums text-muted-foreground">
              已做 {row.answerProgress.answeredCount} /{" "}
              {row.answerProgress.totalCount} 题
            </span>
          )}
          {isDraft &&
            row.practiceSubmittedCount !== undefined &&
            row.practiceQuestionCount !== undefined && (
              <span className="font-medium tabular-nums text-[var(--status-info-fg)]">
                {`已提交 ${row.practiceSubmittedCount}/${row.practiceQuestionCount} 题`}
              </span>
            )}
          {(row.settlementCount ?? 0) > 0 && (
            <span className="text-muted-foreground">
              {row.settlementCount} 批
            </span>
          )}
          {row.answersReleased &&
            row.pendingCount !== null &&
            row.pendingCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded-md bg-[var(--status-warning-bg)] px-2 py-0.5 font-medium text-[var(--status-warning-fg)]">
                <Clock3 aria-hidden className="size-3" />
                待批 {row.pendingCount}
              </span>
            )}
          {row.answersReleased && (row.pendingSelfReviewCount ?? 0) > 0 && (
            <span className="font-medium text-[var(--status-warning-fg)]">
              待自评 {row.pendingSelfReviewCount}
            </span>
          )}
          <span className="ml-auto inline-flex items-center gap-0.5 text-xs font-medium text-foreground">
            {isDraft ? "继续作答" : "查看结果"}
            <ChevronRight
              aria-hidden
              className="size-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
            />
          </span>
        </p>
      </Link>
    </li>
  );
}

export function RecordsPagination({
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
      <p aria-live="polite" className="text-xs tabular-nums text-muted-foreground">
        共 {total} 条记录
      </p>
    );
  }
  return (
    <PaginationBar
      ariaLabel="我的记录分页"
      page={page}
      totalPages={pageCount}
      summaryText={`共 ${total} 条 · 第 ${page} / ${pageCount} 页`}
      onPageChange={(nextPage) =>
        onOffsetChange(Math.max(0, (nextPage - 1) * limit))
      }
    />
  );
}
