import { BarChart3, ClipboardCheck, FileDown } from "lucide-react";
import { useMemo } from "react";
import { Link, useSearchParams } from "react-router";
import { EmptyState } from "@/components/patterns/EmptyState";
import { ErrorState } from "@/components/patterns/ErrorState";
import { LoadingSkeleton } from "@/components/patterns/LoadingSkeleton";
import { PageHeader } from "@/components/patterns/PageHeader";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { useTeacherCourses } from "@/features/courses/course-queries";
import {
  AnalyticsFilterBar,
  type AnalyticsUrlState,
  analyticsApiParams,
  analyticsUrlQuery,
  InsightsViewSwitcher,
  parseAnalyticsUrl,
} from "@/features/insights/analytics-filters";
import { useAnalyticsOverview } from "@/features/insights/analytics-queries";
import { FocusCard } from "@/features/insights/FocusCard";
import { InsightsMatrix } from "@/features/insights/InsightsMatrix";
import { formatPercent } from "@/features/insights/insights-format";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { formatDueTime } from "@/lib/time";
import { StatsViewSwitcher } from "./StatsViewSwitcher";

function OverviewSkeleton() {
  return <LoadingSkeleton label="正在加载学情总览" count={3} />;
}

function OverviewError({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    <ErrorState title="学情总览加载失败" message={message} onRetry={onRetry} />
  );
}

export function InsightsOverviewPage() {
  const routes = usePortalRoutes();

  const [searchParams, setSearchParams] = useSearchParams();
  const state = useMemo(() => parseAnalyticsUrl(searchParams), [searchParams]);

  const coursesQuery = useTeacherCourses(false);
  const overviewQuery = useAnalyticsOverview(analyticsApiParams(state, true));

  function applyPatch(patch: Partial<AnalyticsUrlState>): void {
    void setSearchParams(analyticsUrlQuery({ ...state, ...patch }));
  }

  function resetFilters(): void {
    void setSearchParams(new URLSearchParams());
  }

  const query = analyticsUrlQuery(state).toString();
  const data = overviewQuery.data;

  return (
    <PageShellContainer as="section" width="wide" className="gap-5">
      <PageHeader
        icon={BarChart3}
        title="学情总览"
        description="全班完成度矩阵、高频薄弱点与高速批改入口一览。"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <StatsViewSwitcher active="stats" />
            <InsightsViewSwitcher view="overview" query={query} />
            <Button
              variant="outline"
              className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
              asChild
            >
              <Link to={routes.management("export")}>
                <FileDown aria-hidden />
                导出给 AI
              </Link>
            </Button>
          </div>
        }
      />

      <AnalyticsFilterBar
        state={state}
        courses={coursesQuery.data?.courses ?? []}
        showFocusDays
        onPatch={applyPatch}
        onReset={resetFilters}
      />

      {data && (
        <p className="text-xs text-muted-foreground tabular-nums">
          统计窗口：
          {data.range.from === null
            ? "全部时间"
            : `${formatDueTime(data.range.from)} 起`}{" "}
          至今（按提交时间）；完成矩阵为当下状态，不受时间范围影响。
        </p>
      )}

      {overviewQuery.isPending && <OverviewSkeleton />}

      {overviewQuery.isError && (
        <OverviewError
          message={
            overviewQuery.error instanceof Error
              ? overviewQuery.error.message
              : "网络异常，请稍后重试"
          }
          onRetry={() => void overviewQuery.refetch()}
        />
      )}

      {data !== undefined &&
        (data.studentCount === 0 &&
        data.matrix.assignmentColumns.length === 0 &&
        data.matrix.unitColumns.length === 0 ? (
          <EmptyState
            icon={BarChart3}
            title="还没有可统计的学情数据"
            description="布置作业或开放课程练习后，这里会出现完成矩阵、下节课重点与关键计数。"
          />
        ) : (
          <>
            {/* v11 四宫格细线分割核心指标带（对齐 12_teacher_insights_matrix.png） */}
            <div className="grid grid-cols-2 divide-x divide-y divide-[var(--border-hairline)] overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-card shadow-[var(--card-shadow)] md:grid-cols-4 md:divide-y-0">
              <Link
                to={{
                  pathname: routes.management("data/pending"),
                  search:
                    state.courseId !== null
                      ? `?courseId=${encodeURIComponent(state.courseId)}`
                      : "",
                }}
                className="flex min-h-24 flex-col justify-between gap-1 p-4 outline-none transition-colors hover:bg-muted/45 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <ClipboardCheck aria-hidden className="size-3.5" />
                  待批题
                </p>
                <p
                  className={`text-2xl font-semibold tracking-tight tabular-nums ${
                    data.pendingMarkCount > 0
                      ? "text-amber-700 dark:text-amber-400"
                      : "text-foreground"
                  }`}
                >
                  {data.pendingMarkCount}
                </p>
                <p className="text-xs font-medium text-primary">
                  去待批队列 →
                </p>
              </Link>
              <div className="flex min-h-24 flex-col justify-between gap-1 p-4">
                <p className="text-xs text-muted-foreground">总正确率</p>
                <p className="text-2xl font-semibold tracking-tight text-foreground tabular-nums">
                  {formatPercent(data.overall.correctRate)}
                </p>
                <p className="text-xs text-muted-foreground tabular-nums">
                  对 {data.overall.correctCount} / 已判定{" "}
                  {data.overall.judgedCount} 题
                  {(data.overall.selfJudgedCount ?? 0) > 0 &&
                    ` · 含自评 ${data.overall.selfJudgedCount ?? 0} 题（学生本人判定）`}
                </p>
              </div>
              <div className="flex min-h-24 flex-col justify-between gap-1 p-4">
                <p className="text-xs text-muted-foreground">课程练习重做</p>
                <p className="text-2xl font-semibold tracking-tight text-foreground tabular-nums">
                  {data.redoCount} 次
                </p>
                <p className="text-xs text-muted-foreground">统计窗口内</p>
              </div>
              <div className="flex min-h-24 flex-col justify-between gap-1 p-4">
                <p className="text-xs text-muted-foreground">
                  历史焦点离线占比
                </p>
                <p className="text-2xl font-semibold tracking-tight text-foreground tabular-nums">
                  {formatPercent(data.offline.offlineShare)}
                </p>
                <p className="text-xs text-muted-foreground tabular-nums">
                  离线 {Math.round(data.offline.offlineSecTotal / 60)} 分钟 /
                  有效 {Math.round(data.offline.activeSecTotal / 60)} 分钟
                </p>
              </div>
            </div>

            <FocusCard focus={data.focus} />

            <section aria-label="完成矩阵" className="flex flex-col gap-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-foreground">
                  完成矩阵
                </h2>
                <Link
                  to={{
                    pathname: routes.management("insights/questions"),
                    search: query,
                  }}
                  className="text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  切换题目视角查看高频错项 →
                </Link>
              </div>
              <InsightsMatrix matrix={data.matrix} studentQuery={query} />
            </section>
          </>
        ))}
    </PageShellContainer>
  );
}

export default InsightsOverviewPage;
