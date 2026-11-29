import { ClipboardCheck, Database } from "lucide-react";
import { useMemo } from "react";
import { Link, useSearchParams } from "react-router";
import { EmptyState } from "@/components/patterns/EmptyState";
import { ErrorState } from "@/components/patterns/ErrorState";
import { LoadingSkeleton } from "@/components/patterns/LoadingSkeleton";
import { PageHeader } from "@/components/patterns/PageHeader";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { useStudents } from "@/features/students/student-queries";
import {
  AttemptListFilters,
  type AttemptListUrlState,
  type AttemptViewMode,
  attemptListApiParams,
  attemptListUrlQuery,
  exportCsvParamsOf,
  hasActiveFilters,
  parseAttemptListUrl,
  VIEW_MODE_LABELS,
} from "@/features/teacher-attempts/attempt-filters";
import {
  AttemptGroupedList,
  AttemptListPagination,
} from "@/features/teacher-attempts/attempt-views";
import { ExportCsvButton } from "@/features/teacher-attempts/ExportCsvButton";
import {
  ATTEMPT_PAGE_SIZE,
  useTeacherAttempts,
} from "@/features/teacher-attempts/teacher-attempt-queries";
import { StatsViewSwitcher } from "./StatsViewSwitcher";

function ViewSwitcher({
  view,
  onViewChange,
}: {
  view: AttemptViewMode;
  onViewChange: (view: AttemptViewMode) => void;
}) {
  return (
    <fieldset className="flex flex-wrap gap-2">
      <legend className="sr-only">分组视图</legend>
      {(Object.keys(VIEW_MODE_LABELS) as AttemptViewMode[]).map((mode) => (
        <Button
          key={mode}
          variant={mode === view ? "default" : "outline"}
          className="min-h-11"
          aria-pressed={mode === view}
          onClick={() => onViewChange(mode)}
        >
          {VIEW_MODE_LABELS[mode]}
        </Button>
      ))}
    </fieldset>
  );
}

export function DataPage() {
  const routes = usePortalRoutes();
  const [searchParams, setSearchParams] = useSearchParams();
  const state = useMemo(
    () => parseAttemptListUrl(searchParams),
    [searchParams],
  );

  const studentsQuery = useStudents(true);
  const attemptsQuery = useTeacherAttempts(
    attemptListApiParams(state, ATTEMPT_PAGE_SIZE),
  );

  function applyPatch(patch: Partial<AttemptListUrlState>): void {
    void setSearchParams(
      attemptListUrlQuery({ ...state, ...patch, offset: 0 }),
    );
  }

  function resetFilters(): void {
    void setSearchParams(
      attemptListUrlQuery({
        ...state,
        sourceType: "all",
        status: "all",
        studentId: null,
        from: "",
        to: "",
        offset: 0,
      }),
    );
  }

  const total = attemptsQuery.data?.total ?? 0;
  const filtered = hasActiveFilters(state);

  return (
    <PageShellContainer as="section" width="standard" className="gap-6">
      <PageHeader
        icon={Database}
        title="作答数据"
        description="按课程、作业或学生浏览每一次作答；进行中的草稿也会列出，点击卡片查看逐题详情。"
        secondaryActions={<StatsViewSwitcher active="attempts" />}
        primaryAction={
          <div className="flex flex-wrap gap-2">
            <ExportCsvButton params={exportCsvParamsOf(state)} />
            <Button variant="outline" className="min-h-11" asChild>
              <Link
                to={routes.management("data/pending")}
                aria-label="打开待批队列"
              >
                <ClipboardCheck aria-hidden />
                待批队列
              </Link>
            </Button>
          </div>
        }
      />

      <AttemptListFilters
        state={state}
        students={studentsQuery.data?.students ?? []}
        onPatch={applyPatch}
        onReset={resetFilters}
      />

      <ViewSwitcher
        view={state.view}
        onViewChange={(view) => applyPatch({ view })}
      />

      {attemptsQuery.isPending ? (
        <LoadingSkeleton label="正在加载作答数据" count={3} />
      ) : null}

      {attemptsQuery.isError ? (
        <ErrorState
          title="作答数据加载失败"
          message={
            attemptsQuery.error instanceof Error
              ? attemptsQuery.error.message
              : "网络异常，请稍后重试"
          }
          onRetry={() => void attemptsQuery.refetch()}
        />
      ) : null}

      {attemptsQuery.data ? (
        attemptsQuery.data.attempts.length === 0 ? (
          <EmptyState
            icon={Database}
            title={filtered ? "当前筛选下没有作答" : "还没有作答记录"}
            description={
              filtered
                ? "换一组筛选条件（或点「清除筛选」）再看看。"
                : "布置作业或开放课程练习后，学生的每一次作答（包括进行中的草稿）都会出现在这里。"
            }
          />
        ) : (
          <AttemptGroupedList
            attempts={attemptsQuery.data.attempts}
            view={state.view}
          />
        )
      ) : null}

      {attemptsQuery.data !== undefined &&
      attemptsQuery.data.attempts.length > 0 ? (
        <AttemptListPagination
          offset={state.offset}
          limit={ATTEMPT_PAGE_SIZE}
          total={total}
          onOffsetChange={(offset) =>
            void setSearchParams(attemptListUrlQuery({ ...state, offset }))
          }
        />
      ) : null}
    </PageShellContainer>
  );
}

export default DataPage;
