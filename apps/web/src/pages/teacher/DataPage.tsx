import { cn } from "cn";
import { ClipboardCheck, Database } from "lucide-react";
import { useMemo } from "react";
import { Link, useSearchParams } from "react-router";
import { EmptyState } from "@/components/patterns/EmptyState";
import { ErrorState } from "@/components/patterns/ErrorState";
import { LoadingSkeleton } from "@/components/patterns/LoadingSkeleton";
import { PageHeader } from "@/components/patterns/PageHeader";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { usePortalRuntime } from "@/features/runtime/portal-runtime";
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
} from "@/features/teacher-grading/attempt-filters";
import {
  AttemptGroupedList,
  AttemptListPagination,
} from "@/features/teacher-grading/attempt-views";
import { ExportCsvButton } from "@/features/teacher-grading/ExportCsvButton";
import {
  ATTEMPT_PAGE_SIZE,
  useTeacherAttempts,
} from "@/features/teacher-grading/teacher-attempt-queries";
import { StatsViewSwitcher } from "./StatsViewSwitcher";

function ViewSwitcher({
  modes,
  view,
  onViewChange,
}: {
  modes: readonly AttemptViewMode[];
  view: AttemptViewMode;
  onViewChange: (view: AttemptViewMode) => void;
}) {
  return (
    <fieldset className="inline-flex w-fit flex-wrap items-center gap-0.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-sunken)] p-0.5">
      <legend className="sr-only">分组视图</legend>
      {modes.map((mode) => {
        const active = mode === view;
        return (
          <Button
            key={mode}
            variant={active ? "secondary" : "ghost"}
            className={cn(
              "h-8 max-md:min-h-11 pointer-coarse:min-h-11 rounded-md px-3 text-xs font-medium",
              active
                ? "bg-card text-foreground shadow-2xs"
                : "text-muted-foreground hover:text-foreground",
            )}
            aria-pressed={active}
            onClick={() => onViewChange(mode)}
          >
            {VIEW_MODE_LABELS[mode]}
          </Button>
        );
      })}
    </fieldset>
  );
}

export function DataPage() {
  const { portal, accountKind, capabilitiesFor, routes } = usePortalRuntime();
  const effectiveKind =
    accountKind ?? (portal === "personal" ? "personal" : "class");
  const caps = capabilitiesFor("teacher", effectiveKind);
  const [searchParams, setSearchParams] = useSearchParams();
  const state = useMemo(
    () => parseAttemptListUrl(searchParams),
    [searchParams],
  );
  const allowedModes = useMemo<readonly AttemptViewMode[]>(
    () => [
      "course",
      ...(caps.assignments ? (["assignment"] as const) : []),
      ...(caps.members ? (["student"] as const) : []),
    ],
    [caps.assignments, caps.members],
  );
  const effectiveView: AttemptViewMode = allowedModes.includes(state.view)
    ? state.view
    : "course";

  const studentsQuery = useStudents(true, { enabled: caps.members });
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
    <PageShellContainer as="section" width="wide" className="gap-5">
      <PageHeader
        icon={Database}
        title="作答数据"
        description="按课程、作业或学生浏览每一次作答；进行中的草稿也会列出，点击行查看逐题批改与笔迹回放。"
        secondaryActions={<StatsViewSwitcher active="attempts" />}
        primaryAction={
          <div className="flex flex-wrap items-center gap-2">
            <ExportCsvButton params={exportCsvParamsOf(state)} />
            <Button
              variant="outline"
              className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
              asChild
            >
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
        showAssignments={caps.assignments}
        showStudents={caps.members}
        onPatch={applyPatch}
        onReset={resetFilters}
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        {allowedModes.length > 1 ? (
          <ViewSwitcher
            modes={allowedModes}
            view={effectiveView}
            onViewChange={(view) => applyPatch({ view })}
          />
        ) : (
          <span />
        )}
        {attemptsQuery.data !== undefined && attemptsQuery.data.total > 0 && (
          <p className="text-xs text-muted-foreground tabular-nums">
            当前匹配 {attemptsQuery.data.total} 条作答记录
          </p>
        )}
      </div>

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
            view={effectiveView}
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
