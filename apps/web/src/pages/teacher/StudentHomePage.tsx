import type {
  AnalyticsAnomalyQuestion,
  QuestionReviewKind,
  TeacherAttemptCard,
} from "@tutor/contract";
import {
  ArrowLeft,
  ChevronDown,
  Clock3,
  FileDown,
  Lightbulb,
  List,
  TriangleAlert,
} from "lucide-react";
import { type MouseEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { QUESTION_TYPE_LABELS } from "@/features/question-display/answer-format";
import { responseTimeLabel } from "@/features/question-display/attempt-time-label";
import { formatResultCounts } from "@/features/question-display/result-counts";
import { useTeacherCourses } from "@/features/courses/course-queries";
import {
  AnalyticsFilterBar,
  type AnalyticsUrlState,
  analyticsApiParams,
  analyticsUrlQuery,
  parseAnalyticsUrl,
} from "@/features/insights/analytics-filters";
import {
  useAnalyticsStudent,
  useQuestionReview,
} from "@/features/insights/analytics-queries";
import { formatPercent } from "@/features/insights/insights-format";
import { LectureReadingMapView } from "@/features/insights/LectureReadingMapView";
import { QuestionReviewRowCard } from "@/features/insights/QuestionReviewRowCard";
import { ReportsDisclosure } from "@/features/insights/ReportsDisclosure";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import { SharedMemosSection } from "@/features/memos/SharedMemosSection";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { formatActiveSec } from "@/features/teacher-grading/format-active-sec";
import {
  AttemptStatusBadge,
  sourceContextOf,
} from "@/features/teacher-grading/attempt-views";
import { useTeacherAttempts } from "@/features/teacher-grading/teacher-attempt-queries";
import { ApiError } from "@/lib/api-response";
import { formatDueTime, formatRelativeTime } from "@/lib/time";

const WEAK_KNOWLEDGE_LIMIT = 5;

const REVIEW_KINDS = ["wrong", "unsure", "corrected"] as const;
const REVIEW_KIND_LABELS: Record<QuestionReviewKind, string> = {
  wrong: "判错",
  unsure: "自标不会",
  corrected: "已订正",
};

const REVIEW_PAGE_LIMIT = 50;

const ANOMALY_REASON_LABELS: Record<"slow" | "hints", string> = {
  slow: "用时偏慢",
  hints: "提示过多",
};

function AnomalyCard({ item }: { item: AnalyticsAnomalyQuestion }) {
  const routes = usePortalRoutes();

  const median =
    item.timeMedianSec !== undefined
      ? item.timeMedianSec
      : item.time?.metric === "question_activity_sealed"
        ? null
        : item.medianSec;
  return (
    <li className="rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
      <p className="flex flex-wrap items-center gap-2">
        <span className="rounded-full bg-muted px-2 py-0.5 text-xs">
          {QUESTION_TYPE_LABELS[item.type]} · 难度 {item.difficulty}
        </span>
        {item.reasons.map((reason) => (
          <span
            key={reason}
            className={`flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${
              reason === "slow"
                ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                : "bg-violet-500/15 text-violet-700 dark:text-violet-300"
            }`}
          >
            {reason === "slow" ? (
              <Clock3 aria-hidden className="size-3" />
            ) : (
              <Lightbulb aria-hidden className="size-3" />
            )}
            {ANOMALY_REASON_LABELS[reason]}
          </span>
        ))}
        <span className="ml-auto text-xs text-muted-foreground tabular-nums">
          {formatRelativeTime(item.submittedAt)}
        </span>
      </p>
      <RichMarkdown source={item.stemMd} className="mt-2 text-sm" />
      <p className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
        <span>{responseTimeLabel(item.time)}</span>
        {median !== null && (
          <span>
            全域中位数 {formatActiveSec(median)}
            {item.multipleOfMedian !== null &&
              `（约 ${item.multipleOfMedian} 倍）`}
          </span>
        )}
        <span>提示 {item.hintsUsed} 次</span>
      </p>
      <Link
        to={routes.management(`data/attempts/${item.attemptId}`)}
        className="mt-2.5 inline-flex min-h-9 items-center rounded-lg border border-[var(--border-hairline)] bg-background px-3.5 text-xs font-medium outline-none transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
      >
        查看作答详情
      </Link>
    </li>
  );
}

const SECTION_LINKS = [
  ["student-attempts", "作答记录"],
  ["student-knowledge", "薄弱考点"],
  ["student-review", "错题与存疑"],
  ["student-anomalies", "用时异常题"],
  ["student-redo", "课程练习重做"],
  ["student-offline", "离线作答"],
  ["student-reading", "讲义阅读地图"],
  ["student-reports", "AI 报告"],
] as const;

const SECTION_TARGET_CLASS =
  "scroll-mt-17 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

function SectionNavigation() {
  const menu = useRef<HTMLDetailsElement>(null);

  function jump(event: MouseEvent<HTMLAnchorElement>, id: string) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    const target = document.getElementById(id);
    if (target === null) return;
    event.preventDefault();
    if (menu.current !== null) menu.current.open = false;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "start" });
  }

  const links = SECTION_LINKS.map(([id, label]) => (
    <li key={id}>
      <a
        href={`#${id}`}
        onClick={(event) => jump(event, id)}
        className="flex min-h-9 items-center rounded-lg px-2.5 text-xs font-medium whitespace-nowrap text-muted-foreground transition-colors hover:bg-muted hover:text-foreground pointer-coarse:min-h-11"
      >
        {label}
      </a>
    </li>
  ));

  return (
    <nav
      aria-label="学生详情页内导航"
      className="sticky top-0 z-10 rounded-xl border border-[var(--border-hairline)] bg-card px-2 py-1.5 shadow-2xs @min-[47rem]:flex @min-[47rem]:items-center @min-[47rem]:gap-1.5"
    >
      <span
        aria-hidden
        className="hidden shrink-0 items-center gap-1.5 px-2 text-xs font-semibold text-muted-foreground @min-[47rem]:flex"
      >
        <List className="size-3.5" /> 跳至
      </span>
      <ul className="hidden flex-wrap gap-0.5 @min-[47rem]:flex">{links}</ul>
      <details
        ref={menu}
        className="group/menu relative w-fit @min-[47rem]:hidden"
        onBlur={(event) => {
          if (
            event.relatedTarget &&
            !event.currentTarget.contains(event.relatedTarget)
          ) {
            event.currentTarget.open = false;
          }
        }}
        onKeyDown={(event) => {
          const details = event.currentTarget;
          if (event.key === "Escape" && details.open) {
            details.open = false;
            details.querySelector("summary")?.focus();
          }
        }}
      >
        <summary className="flex min-h-10 cursor-pointer list-none items-center gap-2 rounded-lg border border-[var(--border-hairline)] bg-background px-3 text-xs font-medium hover:bg-muted pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
          <List aria-hidden className="size-4" />
          跳至区块
          <ChevronDown
            aria-hidden
            className="size-4 text-muted-foreground group-open/menu:rotate-180"
          />
        </summary>
        <ul className="absolute start-0 top-full z-10 mt-1.5 max-h-[min(26rem,60dvh)] min-w-44 overflow-y-auto rounded-xl border border-[var(--border-hairline)] bg-card p-1 shadow-lg">
          {links}
        </ul>
      </details>
    </nav>
  );
}

export function StudentHomePage() {
  const routes = usePortalRoutes();
  const { id } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const state = useMemo(() => parseAnalyticsUrl(searchParams), [searchParams]);
  const latestQuery = useRef(searchParams);
  useLayoutEffect(() => {
    latestQuery.current = searchParams;
  }, [searchParams]);

  const coursesQuery = useTeacherCourses(false);
  const studentQuery = useAnalyticsStudent(
    id,
    analyticsApiParams(state, false),
  );

  const rawKind = searchParams.get("kind");
  const kind: QuestionReviewKind =
    rawKind === "unsure" || rawKind === "corrected" ? rawKind : "wrong";
  const reviewFrom = useMemo(
    () =>
      state.days === "all"
        ? undefined
        : new Date(Date.now() - state.days * 86_400_000).toISOString(),
    [state.days],
  );
  const reviewScope = JSON.stringify([id, kind, state.courseId, reviewFrom]);
  const [reviewPages, setReviewPages] = useState<{ scope: string; cursors: string[] }>({ scope: reviewScope, cursors: [] });
  const reviewCursors = reviewPages.scope === reviewScope ? reviewPages.cursors : [];
  const reviewCursor = reviewCursors.at(-1);
  const reviewParams = useMemo(
    () => ({
      kind,
      ...(state.courseId !== null ? { courseId: state.courseId } : {}),
      ...(reviewFrom !== undefined ? { from: reviewFrom } : {}),
      limit: REVIEW_PAGE_LIMIT,
      ...(reviewCursor !== undefined ? { cursor: reviewCursor } : {}),
    }),
    [kind, state.courseId, reviewFrom, reviewCursor],
  );
  const reviewQuery = useQuestionReview(id, reviewParams);

  const attemptsQuery = useTeacherAttempts({
    ...(id !== undefined && id !== "" ? { studentId: id } : {}),
    limit: 10,
    offset: 0,
  });

  function updateQuery(query: URLSearchParams): void {
    latestQuery.current = query;
    void setSearchParams(query);
  }

  function applyPatch(patch: Partial<AnalyticsUrlState>): void {
    const current = latestQuery.current;
    const query = analyticsUrlQuery({
      ...parseAnalyticsUrl(current),
      ...patch,
    });
    const reviewKind = current.get("kind");
    if (reviewKind === "unsure" || reviewKind === "corrected")
      query.set("kind", reviewKind);
    updateQuery(query);
  }

  function applyKind(next: QuestionReviewKind): void {
    const query = new URLSearchParams(latestQuery.current);
    if (next !== "wrong") query.set("kind", next);
    else query.delete("kind");
    updateQuery(query);
  }

  const data = studentQuery.data;

  if (
    studentQuery.isError &&
    studentQuery.error instanceof ApiError &&
    studentQuery.error.code === "STUDENT_NOT_FOUND"
  ) {
    return (
      <PageShellContainer as="section" width="reading" className="items-center gap-3 py-24 text-center">
        <TriangleAlert aria-hidden className="size-10 text-muted-foreground" />
        <h1 className="text-lg font-semibold">找不到这名学生</h1>
        <p className="max-w-sm text-sm text-muted-foreground">
          学生不存在或已不属于你，无法查看主页。
        </p>
        <Button variant="outline" className="min-h-11" asChild>
          <Link to={routes.management("students")}>返回学生列表</Link>
        </Button>
      </PageShellContainer>
    );
  }

  return (
    <PageShellContainer as="section" width="wide" className="gap-4 @container">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--border-hairline)] pb-4">
        <div>
          <h1 className="flex flex-wrap items-center gap-2 text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
            {data?.studentName ?? "学生主页"}
            {data?.archived && (
              <span className="rounded-full bg-muted px-2.5 py-0.5 text-xs font-normal text-muted-foreground">
                已归档
              </span>
            )}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground tabular-nums">
            {data !== undefined && (
              <>
                正确率 {formatPercent(data.totals.correctRate)}（对{" "}
                {data.totals.correctCount} / 已判定 {data.totals.judgedCount}{" "}
                题）· 未判断 {data.totals.pendingCount} 题
                {(data.totals.selfJudgedCount ?? 0) > 0 && (
                  <span>
                    {" "}
                    · 含自评 {data.totals.selfJudgedCount ?? 0}{" "}
                    题（学生本人判定）
                  </span>
                )}
              </>
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            className="min-h-10 px-3.5 text-xs pointer-coarse:min-h-11"
            asChild
          >
            <Link
              to={{
                pathname: routes.management("export"),
                search:
                  id !== undefined
                    ? `?studentId=${encodeURIComponent(id)}`
                    : "",
              }}
            >
              <FileDown aria-hidden className="size-3.5" />
              导出给 AI
            </Link>
          </Button>
          <Button
            variant="outline"
            className="min-h-10 px-3.5 text-xs pointer-coarse:min-h-11"
            asChild
          >
            <Link
              to={{
                pathname: routes.management("data"),
                search:
                  id !== undefined
                    ? `?studentId=${encodeURIComponent(id)}`
                    : "",
              }}
            >
              <ArrowLeft aria-hidden className="size-3.5" />
              查看该生全部作答
            </Link>
          </Button>
        </div>
      </header>

      <AnalyticsFilterBar
        state={state}
        courses={coursesQuery.data?.courses ?? []}
        showFocusDays={false}
        onPatch={applyPatch}
        onReset={() => updateQuery(new URLSearchParams())}
      />

      {data !== undefined && <SectionNavigation />}

      <section
        id="student-attempts"
        tabIndex={-1}
        aria-label="作答记录"
        className={`${SECTION_TARGET_CLASS} flex flex-col gap-2`}
      >
        <h2 className="text-sm font-semibold text-foreground">
          作答记录
          <span className="ml-2 text-xs font-normal text-muted-foreground">
            最近 10 卷；点击查看作答详情
          </span>
        </h2>
        {attemptsQuery.isPending && (
          <p className="text-sm text-muted-foreground">正在加载作答记录…</p>
        )}
        {attemptsQuery.isError && (
          <p
            role="alert"
            className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground"
          >
            作答记录加载失败
            <Button
              variant="outline"
              className="min-h-10 pointer-coarse:min-h-11"
              onClick={() => void attemptsQuery.refetch()}
            >
              重试
            </Button>
          </p>
        )}
        {attemptsQuery.data !== undefined &&
          (attemptsQuery.data.attempts.length === 0 ? (
            <p className="rounded-xl border border-dashed border-[var(--border-hairline)] bg-card px-4 py-6 text-center text-sm text-muted-foreground">
              该生还没有作答记录。
            </p>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {attemptsQuery.data.attempts.map((card) => (
                <AttemptRow key={card.attemptId} card={card} />
              ))}
            </ul>
          ))}
      </section>

      {studentQuery.isPending && (
        <div
          role="status"
          aria-label="正在加载学生主页"
          className="flex flex-col gap-3"
        >
          {[0, 1, 2].map((i) => (
            <div
              key={i}
              className="h-32 animate-pulse rounded-xl border border-[var(--border-hairline)] bg-muted/50"
            />
          ))}
          <p className="text-sm text-muted-foreground">正在加载学生主页…</p>
        </div>
      )}

      {studentQuery.isError && (
        <div
          role="alert"
          className="flex flex-col items-start gap-3 rounded-xl border border-destructive/30 bg-destructive/5 p-5"
        >
          <p className="flex items-center gap-2 text-sm font-medium text-destructive">
            <TriangleAlert aria-hidden className="size-4 shrink-0" />
            学生主页加载失败
          </p>
          <p className="text-sm text-muted-foreground">
            {studentQuery.error instanceof Error
              ? studentQuery.error.message
              : "网络异常，请稍后重试"}
          </p>
          <Button
            variant="outline"
            className="min-h-10 pointer-coarse:min-h-11"
            onClick={() => void studentQuery.refetch()}
          >
            重试
          </Button>
        </div>
      )}

      {data !== undefined && (
        <>
          <section
            id="student-knowledge"
            tabIndex={-1}
            aria-label="薄弱考点"
            className={`${SECTION_TARGET_CLASS} flex flex-col gap-2`}
          >
            <h2 className="text-sm font-semibold text-foreground">
              薄弱考点前 5
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                按错误数降序，薄弱在前
              </span>
            </h2>
            {data.knowledge.length === 0 ? (
              <p className="rounded-xl border border-dashed border-[var(--border-hairline)] bg-card px-4 py-6 text-center text-sm text-muted-foreground">
                时间范围内还没有已判定的作答，暂无考点统计。
              </p>
            ) : (
              <div className="overflow-x-auto rounded-xl border border-[var(--border-hairline)] bg-card shadow-[var(--card-shadow)]">
                <table className="w-full border-collapse text-sm tabular-nums">
                  <caption className="sr-only">
                    薄弱考点前 5（按错误数降序，薄弱在前）
                  </caption>
                  <thead>
                    <tr className="border-b border-[var(--border-hairline)] bg-muted/35 text-left text-xs text-muted-foreground">
                      <th scope="col" className="px-3.5 py-2.5 font-medium">
                        考点
                      </th>
                      <th scope="col" className="px-3.5 py-2.5 font-medium">
                        答对
                      </th>
                      <th scope="col" className="px-3.5 py-2.5 font-medium">
                        答错
                      </th>
                      <th scope="col" className="px-3.5 py-2.5 font-medium">
                        未判断
                      </th>
                      <th scope="col" className="px-3.5 py-2.5 font-medium">
                        正确率
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.knowledge
                      .slice(0, WEAK_KNOWLEDGE_LIMIT)
                      .map((row) => (
                        <tr
                          key={row.knowledge}
                          className="border-b border-[var(--border-hairline)] last:border-b-0 hover:bg-muted/35"
                        >
                          <th
                            scope="row"
                            className="px-3.5 py-2 text-left font-medium text-foreground"
                          >
                            {row.knowledge}
                          </th>
                          <td className="px-3.5 py-2">{row.correctCount}</td>
                          <td className="px-3.5 py-2 text-destructive font-medium">
                            {row.wrongCount}
                          </td>
                          <td className="px-3.5 py-2">{row.pendingCount}</td>
                          <td className="px-3.5 py-2 font-semibold">
                            {formatPercent(row.correctRate)}
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section
            id="student-review"
            tabIndex={-1}
            aria-label="错题与存疑"
            className={`${SECTION_TARGET_CLASS} flex flex-col gap-2`}
          >
            <h2 className="text-sm font-semibold text-foreground">
              错题与存疑
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                按当前时间范围与课程筛选；同题多次取最近一次，点击行查看该次作答详情
              </span>
            </h2>
            <div className="flex flex-wrap gap-2">
              {REVIEW_KINDS.map((item) => (
                <Button
                  key={item}
                  variant={item === kind ? "secondary" : "outline"}
                  className="min-h-9 px-3.5 text-xs pointer-coarse:min-h-11"
                  aria-pressed={item === kind}
                  onClick={() => applyKind(item)}
                >
                  {REVIEW_KIND_LABELS[item]}
                </Button>
              ))}
            </div>
            {reviewQuery.isPending && (
              <p className="text-sm text-muted-foreground">正在加载…</p>
            )}
            {reviewQuery.isError && (
              <p
                role="alert"
                className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground"
              >
                错题与存疑加载失败
                <Button
                  variant="outline"
                  className="min-h-10 pointer-coarse:min-h-11"
                  onClick={() => void reviewQuery.refetch()}
                >
                  重试
                </Button>
              </p>
            )}
            {reviewQuery.data !== undefined &&
              (reviewQuery.data.questions.length === 0 ? (
                <p className="rounded-xl border border-dashed border-[var(--border-hairline)] bg-card px-4 py-6 text-center text-sm text-muted-foreground">
                  当前筛选下没有这一类题目。
                </p>
              ) : (
                <>
                  <ul className="flex flex-col gap-2">
                    {reviewQuery.data.questions.map((row) => (
                      <QuestionReviewRowCard key={`${row.attemptId}:${row.questionId}`} row={row} />
                    ))}
                  </ul>
                  {(reviewCursors.length > 0 || reviewQuery.data.nextCursor !== null) && (
                    <nav aria-label="逐题回顾分页" className="flex items-center gap-2">
                      <Button variant="outline" disabled={reviewCursors.length === 0}
                        onClick={() => setReviewPages({ scope: reviewScope, cursors: reviewCursors.slice(0, -1) })}>上一页</Button>
                      <p className="text-xs text-muted-foreground">第 {reviewCursors.length + 1} 页 · 共 {reviewQuery.data.total} 题</p>
                      <Button variant="outline" disabled={reviewQuery.data.nextCursor === null}
                        onClick={() => {
                          const next = reviewQuery.data?.nextCursor;
                          if (next) setReviewPages({ scope: reviewScope, cursors: [...reviewCursors, next] });
                        }}>下一页</Button>
                    </nav>
                  )}
                </>
              ))}
          </section>

          <section
            id="student-anomalies"
            tabIndex={-1}
            aria-label="用时异常题"
            className={`${SECTION_TARGET_CLASS} flex flex-col gap-2`}
          >
            <h2 className="text-sm font-semibold text-foreground">
              用时异常题
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                有效用时超全域中位数 2 倍或提示 ≥2 次
              </span>
            </h2>
            {data.anomalies.length === 0 ? (
              <p className="rounded-xl border border-dashed border-[var(--border-hairline)] bg-card px-4 py-6 text-center text-sm text-muted-foreground">
                没有命中异常的题目。
              </p>
            ) : (
              <ul className="flex flex-col gap-2.5">
                {data.anomalies.map((item) => (
                  <AnomalyCard
                    key={`${item.attemptId}:${item.questionId}`}
                    item={item}
                  />
                ))}
              </ul>
            )}
          </section>

          <section
            id="student-redo"
            tabIndex={-1}
            aria-label="重做概览"
            className={`${SECTION_TARGET_CLASS} flex flex-col gap-2`}
          >
            <h2 className="text-sm font-semibold text-foreground">
              课程练习重做
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                独立指标，不受时间范围限制
              </span>
            </h2>
            {data.redo.length === 0 ? (
              <p className="rounded-xl border border-dashed border-[var(--border-hairline)] bg-card px-4 py-6 text-center text-sm text-muted-foreground">
                该生还没有课程练习作答。
              </p>
            ) : (
              <div className="overflow-x-auto rounded-xl border border-[var(--border-hairline)] bg-card shadow-[var(--card-shadow)]">
                <table className="w-full border-collapse text-sm tabular-nums">
                  <caption className="sr-only">
                    课程练习重做概览（全部课程练习单元）
                  </caption>
                  <thead>
                    <tr className="border-b border-[var(--border-hairline)] bg-muted/35 text-left text-xs text-muted-foreground">
                      <th scope="col" className="px-3.5 py-2.5 font-medium">
                        课程
                      </th>
                      <th scope="col" className="px-3.5 py-2.5 font-medium">
                        单元
                      </th>
                      <th scope="col" className="px-3.5 py-2.5 font-medium">
                        做过
                      </th>
                      <th scope="col" className="px-3.5 py-2.5 font-medium">
                        重做
                      </th>
                      <th scope="col" className="px-3.5 py-2.5 font-medium">
                        首次表现
                      </th>
                      <th scope="col" className="px-3.5 py-2.5 font-medium">
                        最近交卷
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.redo.map((row) => (
                      <tr
                        key={`${row.courseId ?? "none"}:${row.unitId}`}
                        className="border-b border-[var(--border-hairline)] last:border-b-0 hover:bg-muted/35"
                      >
                        <th
                          scope="row"
                          className="px-3.5 py-2 text-left font-normal"
                        >
                          {row.courseName ?? "—"}
                        </th>
                        <td className="px-3.5 py-2 font-medium">{row.unitTitle}</td>
                        <td className="px-3.5 py-2">{row.attemptCount} 次</td>
                        <td className="px-3.5 py-2">{row.redoCount} 次</td>
                        <td className="px-3.5 py-2">
                          {formatResultCounts(row.firstResultCounts)}
                        </td>
                        <td className="px-3.5 py-2 text-muted-foreground">
                          {row.latestSubmittedAt === null
                            ? "—"
                            : formatDueTime(row.latestSubmittedAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section
            id="student-offline"
            tabIndex={-1}
            aria-label="离线作答"
            className={`${SECTION_TARGET_CLASS} flex flex-col gap-1 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]`}
          >
            <h2 className="text-sm font-semibold text-foreground">
              历史焦点离线占比
            </h2>
            <p className="text-2xl font-semibold tabular-nums">
              {formatPercent(data.offline.offlineShare)}
            </p>
            <p className="text-xs text-muted-foreground tabular-nums">
              离线 {Math.round(data.offline.offlineSecTotal / 60)} 分钟 / 历史焦点{" "}
              {Math.round(data.offline.activeSecTotal / 60)}{" "}
              分钟（按设备联网状态标记，统计窗口内的已交卷作答）
            </p>
          </section>

          <section
            id="student-reading"
            tabIndex={-1}
            aria-label="讲义阅读地图"
            className={SECTION_TARGET_CLASS}
          >
            <details
              open
              className="group/map rounded-xl border border-[var(--border-hairline)] bg-card shadow-[var(--card-shadow)]"
            >
              <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-xl px-4 py-3 hover:bg-muted/40 [&::-webkit-details-marker]:hidden">
                <h2 className="text-sm font-semibold text-foreground">
                  讲义阅读地图
                </h2>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {data.lectures.length} 篇讲义
                </span>
                <ChevronDown
                  aria-hidden
                  className="ms-auto size-4 shrink-0 text-muted-foreground group-open/map:rotate-180"
                />
              </summary>
              <div className="px-4 pb-4">
                <LectureReadingMapView entries={data.lectures} />
              </div>
            </details>
          </section>

          {id !== undefined && (
            <>
              <ReportsDisclosure studentId={id} />
              <SharedMemosSection studentId={id} />
            </>
          )}
        </>
      )}
    </PageShellContainer>
  );
}

function AttemptRow({ card }: { card: TeacherAttemptCard }) {
  const routes = usePortalRoutes();

  return (
    <li>
      <Link
        to={routes.management(`data/attempts/${card.attemptId}`)}
        className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-[var(--border-hairline)] bg-card px-4 py-2.5 text-sm shadow-2xs outline-none transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">
          {sourceContextOf(card)}
        </span>
        <AttemptStatusBadge status={card.status} />
        {card.status === "draft" && (
          <span className="text-xs text-muted-foreground tabular-nums">
            已提交 {card.submittedCount ?? 0} / 共 {card.questionCount}
          </span>
        )}
        <span className="text-xs text-muted-foreground tabular-nums">
          {formatRelativeTime(card.submittedAt ?? card.startedAt)}
        </span>
      </Link>
    </li>
  );
}

export default StudentHomePage;
