import type { AnalyticsQuestionRow } from "@tutor/contract";
import { BarChart3, ChevronDown, Clock3, TriangleAlert } from "lucide-react";
import { useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import { EmptyState } from "@/components/patterns/EmptyState";
import { PageHeader } from "@/components/patterns/PageHeader";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { QUESTION_TYPE_LABELS } from "@/features/question-display/answer-format";
import { useTeacherCourses } from "@/features/courses/course-queries";
import {
  AnalyticsFilterBar,
  type AnalyticsUrlState,
  analyticsApiParams,
  analyticsUrlQuery,
  InsightsViewSwitcher,
  parseAnalyticsUrl,
} from "@/features/insights/analytics-filters";
import { useAnalyticsQuestions } from "@/features/insights/analytics-queries";
import { formatPercent } from "@/features/insights/insights-format";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import { formatActiveSec } from "@/features/question-display/attempt-time-label";
import { formatDueTime } from "@/lib/time";
import { StatsViewSwitcher } from "./StatsViewSwitcher";

const STEM_EXCERPT_LEN = 28;

function stemExcerpt(stemMd: string): string {
  const flat = stemMd
    .replace(/\[\[[^\]]*\]\]/g, "____")
    .replace(/[#>*_`$|-]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > STEM_EXCERPT_LEN
    ? `${flat.slice(0, STEM_EXCERPT_LEN)}…`
    : flat;
}

function QuestionRow({
  row,
  expanded,
  onToggle,
}: {
  row: AnalyticsQuestionRow;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <>
      <tr className="transition-colors hover:bg-muted/35">
        <td className="px-3.5 py-2 text-xs text-muted-foreground">
          {row.unitTitle ?? "（已移出单元）"}
        </td>
        <th
          scope="row"
          className="min-w-[200px] px-3.5 py-1.5 text-left font-normal"
        >
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={expanded}
            className="flex min-h-10 max-md:min-h-11 pointer-coarse:min-h-11 w-full items-center gap-1.5 rounded-md px-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronDown
              aria-hidden
              className={`size-4 shrink-0 text-muted-foreground transition-transform ${
                expanded ? "rotate-180" : ""
              }`}
            />
            <span className="min-w-0 truncate text-sm font-medium text-foreground">
              {stemExcerpt(row.stemMd)}
            </span>
          </button>
        </th>
        <td className="px-3.5 py-2 text-xs text-muted-foreground whitespace-nowrap">
          {QUESTION_TYPE_LABELS[row.type]} · 难度 {row.difficulty}
        </td>
        <td className="px-3.5 py-2 tabular-nums whitespace-nowrap">
          {row.submittedCount}
        </td>
        <td className="px-3.5 py-2 font-semibold tabular-nums whitespace-nowrap">
          {formatPercent(row.correctRate)}
        </td>
        <td className="px-3.5 py-2 tabular-nums whitespace-nowrap">
          {row.pendingCount > 0 ? (
            <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-700 whitespace-nowrap dark:text-amber-300">
              未判断 {row.pendingCount}
            </span>
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </td>
        <td className="px-3.5 py-2 text-xs tabular-nums whitespace-nowrap">
          {row.timeCohorts
            ? row.timeCohorts.map((t) => (
                <div key={t.metric} className="whitespace-nowrap">
                  {t.metric === "legacy_focus" ? "历史焦点" : "活动"}{" "}
                  {formatActiveSec(t.avgSec)}（{t.knownCount}/
                  {t.knownCount + t.unknownCount}）
                </div>
              ))
            : formatActiveSec(row.avgSec)}
        </td>
        <td className="px-3.5 py-2 text-xs tabular-nums whitespace-nowrap">
          {row.timeCohorts
            ? row.timeCohorts.map((t) => (
                <div key={t.metric} className="whitespace-nowrap">
                  {t.metric === "legacy_focus" ? "历史焦点" : "活动"}{" "}
                  {formatActiveSec(t.medianSec)}
                </div>
              ))
            : formatActiveSec(row.medianSec)}
        </td>
        <td className="px-3.5 py-2 tabular-nums whitespace-nowrap">
          {row.anomalyCount > 0 ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-red-500/10 px-2 py-0.5 text-xs font-medium text-red-700 whitespace-nowrap dark:text-red-300">
              <TriangleAlert aria-hidden className="size-3 shrink-0" />
              {row.anomalyCount}
            </span>
          ) : (
            <span className="text-xs text-muted-foreground">—</span>
          )}
        </td>
      </tr>
      {expanded && (
        <tr className="bg-[var(--surface-sunken)]/45">
          <td colSpan={9} className="px-5 py-4">
            <div className="flex flex-col gap-2.5 rounded-xl border border-[var(--border-hairline)] bg-card p-4">
              <p className="text-xs text-muted-foreground">
                考点：{row.knowledge.length > 0 ? row.knowledge.join("、") : "—"}
              </p>
              <RichMarkdown source={row.stemMd} className="text-sm" />
              <div className="border-t border-[var(--border-hairline)] pt-2.5">
                <p className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <Clock3
                    aria-hidden
                    className="size-3.5 text-muted-foreground"
                  />
                  高频错误答案
                </p>
                {row.wrongAnswers.length === 0 ? (
                  <p className="mt-1 text-xs text-muted-foreground">
                    无错误答案分布（题型不聚合或窗口内没有判错）。
                  </p>
                ) : (
                  <ul className="mt-1.5 flex flex-wrap gap-2">
                    {row.wrongAnswers.map((wrong) => (
                      <li
                        key={`${wrong.answerText ?? "未作答"}`}
                        className="rounded-full bg-red-500/10 px-2.5 py-1 text-xs font-medium text-red-700 tabular-nums dark:text-red-300"
                      >
                        {wrong.answerText ?? "（未作答）"} × {wrong.count}
                      </li>
                    ))}
                  </ul>
                )}
                <p className="mt-2 text-xs text-muted-foreground tabular-nums">
                  最近提交{" "}
                  {row.lastSubmittedAt === null
                    ? "—"
                    : formatDueTime(row.lastSubmittedAt)}
                </p>
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

export function InsightsQuestionsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const state = useMemo(() => parseAnalyticsUrl(searchParams), [searchParams]);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const coursesQuery = useTeacherCourses(false);
  const questionsQuery = useAnalyticsQuestions(
    analyticsApiParams(state, false),
  );

  function applyPatch(patch: Partial<AnalyticsUrlState>): void {
    void setSearchParams(analyticsUrlQuery({ ...state, ...patch }));
  }

  const data = questionsQuery.data;

  return (
    <PageShellContainer as="section" width="wide" className="gap-5">
      <PageHeader
        icon={BarChart3}
        title="题目视角"
        description="逐题看正确率、用时与高频错误答案——哪道题全班都错，一眼定位；点击行可展开题干全文。"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <StatsViewSwitcher active="stats" />
            <InsightsViewSwitcher
              view="questions"
              query={analyticsUrlQuery(state).toString()}
            />
          </div>
        }
      />

      <AnalyticsFilterBar
        state={state}
        courses={coursesQuery.data?.courses ?? []}
        showFocusDays={false}
        onPatch={applyPatch}
        onReset={() => void setSearchParams(new URLSearchParams())}
      />

      {data && (
        <p className="text-xs text-muted-foreground tabular-nums">
          统计窗口：
          {data.range.from === null
            ? "全部时间"
            : `${formatDueTime(data.range.from)} 起`}{" "}
          至今（按提交时间）；行序按单元内题序。
        </p>
      )}

      {questionsQuery.isPending && (
        <div
          role="status"
          aria-label="正在加载题目统计"
          className="flex flex-col gap-3"
        >
          {[0, 1, 2].map((i) => (
            <div
              key={i}
              className="h-14 animate-pulse rounded-xl border border-[var(--border-hairline)] bg-muted/50"
            />
          ))}
          <p className="text-xs text-muted-foreground">正在加载题目统计…</p>
        </div>
      )}

      {questionsQuery.isError && (
        <div
          role="alert"
          className="flex flex-col items-start gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-5 shadow-[var(--card-shadow)]"
        >
          <p className="flex items-center gap-2 text-sm font-medium text-destructive">
            <TriangleAlert aria-hidden className="size-4 shrink-0" />
            题目统计加载失败
          </p>
          <p className="text-sm text-muted-foreground">
            {questionsQuery.error instanceof Error
              ? questionsQuery.error.message
              : "网络异常，请稍后重试"}
          </p>
          <Button
            variant="outline"
            className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
            onClick={() => void questionsQuery.refetch()}
          >
            重试
          </Button>
        </div>
      )}

      {data !== undefined &&
        (data.questions.length === 0 ? (
          <EmptyState
            icon={BarChart3}
            title="当前范围内没有题目统计"
            description="换一个时间范围或课程再看看；学生交卷后题目统计会出现在这里。"
          />
        ) : (
          <div className="overflow-x-auto rounded-xl border border-[var(--border-hairline)] bg-card shadow-[var(--card-shadow)]">
            <table className="w-full border-collapse text-sm">
              <caption className="sr-only">
                题目统计：正确率、用时与高频错误答案
              </caption>
              <thead>
                <tr className="border-b border-[var(--border-hairline)] bg-[var(--surface-sunken)]/60 text-left text-xs font-semibold text-muted-foreground">
                  <th
                    scope="col"
                    className="min-w-28 px-3.5 py-2.5 font-medium whitespace-nowrap"
                  >
                    单元
                  </th>
                  <th
                    scope="col"
                    className="min-w-[200px] px-3.5 py-2.5 font-medium whitespace-nowrap"
                  >
                    题干
                  </th>
                  <th
                    scope="col"
                    className="px-3.5 py-2.5 font-medium whitespace-nowrap"
                  >
                    题型
                  </th>
                  <th
                    scope="col"
                    className="px-3.5 py-2.5 font-medium whitespace-nowrap"
                  >
                    提交
                  </th>
                  <th
                    scope="col"
                    className="px-3.5 py-2.5 font-medium whitespace-nowrap"
                  >
                    对率
                  </th>
                  <th
                    scope="col"
                    className="px-3.5 py-2.5 font-medium whitespace-nowrap"
                  >
                    未判断
                  </th>
                  <th
                    scope="col"
                    className="px-3.5 py-2.5 font-medium whitespace-nowrap"
                  >
                    均时
                  </th>
                  <th
                    scope="col"
                    className="px-3.5 py-2.5 font-medium whitespace-nowrap"
                  >
                    中位
                  </th>
                  <th
                    scope="col"
                    className="px-3.5 py-2.5 font-medium whitespace-nowrap"
                  >
                    异常
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-hairline)]">
                {data.questions.map((row) => (
                  <QuestionRow
                    key={row.questionId}
                    row={row}
                    expanded={expandedId === row.questionId}
                    onToggle={() =>
                      setExpandedId((prev) =>
                        prev === row.questionId ? null : row.questionId,
                      )
                    }
                  />
                ))}
              </tbody>
            </table>
          </div>
        ))}
    </PageShellContainer>
  );
}

export default InsightsQuestionsPage;
