import { ClipboardList, Search } from "lucide-react";
import { useEffect, useMemo } from "react";
import { useSearchParams } from "react-router";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { PaginationBar } from "@/components/patterns/PaginationBar";
import {
  type FilterChipItem,
  MobileFilterBar,
} from "@/components/shell/MobileFilterBar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import {
  type AssignmentListState,
  assignmentDateError,
  assignmentListPage,
  assignmentListQuery,
  filterAssignmentList,
  parseAssignmentListUrl,
} from "@/features/student/assignment-list-filters";
import { useStudentAssignments } from "@/features/student/student-queries";
import {
  StudentAssignmentCard,
  StudentEmptyState,
  StudentErrorPanel,
  StudentListSkeleton,
  StudentPageHeader,
} from "@/features/student/student-ui";
import { useAdaptiveDeferredValue } from "@/lib/use-adaptive-deferred-value";

export default function StudentAssignmentsPage() {
  const routes = usePortalRoutes();
  const query = useStudentAssignments();
  const [params, setParams] = useSearchParams();
  const state = useMemo(() => parseAssignmentListUrl(params), [params]);
  const effectiveSearch = useAdaptiveDeferredValue(
    state.search,
    query.data?.assignments.length ?? 0,
  );
  const filterState = useMemo(
    () =>
      effectiveSearch === state.search
        ? state
        : { ...state, search: effectiveSearch },
    [effectiveSearch, state],
  );
  const filtered = useMemo(
    () => filterAssignmentList(query.data?.assignments ?? [], filterState),
    [query.data, filterState],
  );
  const page = assignmentListPage(filtered, state.page);
  const dateError = assignmentDateError(state);
  const hasFilters =
    state.status !== "todo" || state.time !== "all" || state.search !== "";
  const reset = () => setParams(new URLSearchParams());
  const patch = (values: Partial<AssignmentListState>) =>
    setParams(assignmentListQuery({ ...state, ...values, page: 1 }), {
      replace: values.search !== undefined,
    });

  useEffect(() => {
    if (query.data && page.page !== state.page)
      setParams(assignmentListQuery({ ...state, page: page.page }), {
        replace: true,
      });
  }, [query.data, page.page, state, setParams]);

  const sourceQuery = assignmentListQuery({
    ...state,
    page: page.page,
  }).toString();
  const returnTo = routes.learning(
    `assignments${sourceQuery ? `?${sourceQuery}` : ""}`,
  );

  const activeChips = useMemo<readonly FilterChipItem[]>(() => {
    const list: FilterChipItem[] = [];
    if (state.status !== "todo") {
      list.push({
        key: "status",
        label: state.status === "done" ? "已完成" : "全部作业",
      });
    }
    if (state.time !== "all") {
      list.push({
        key: "time",
        label:
          state.time === "week"
            ? "最近 7 天"
            : state.time === "month"
              ? "最近 30 天"
              : "自定义日期",
      });
    }
    return list;
  }, [state.status, state.time]);

  return (
    <PageShellContainer
      width="standard"
      className="mx-auto flex min-w-0 max-w-[840px] flex-col gap-5 pb-8"
    >
      <StudentPageHeader
        compact
        icon={<ClipboardList aria-hidden className="size-4" />}
        title="我的作业"
        description="查看待完成和已完成的作业，按完成状态与布置时间查找。"
      />

      <MobileFilterBar
        ariaLabel="作业筛选"
        activeCount={activeChips.length}
        chips={activeChips}
        onReset={hasFilters ? reset : undefined}
        primaryControl={
          <label
            htmlFor="assignment-search"
            className="flex min-w-0 flex-col gap-1.5 text-xs font-medium text-muted-foreground"
          >
            <span className="flex items-center gap-1">
              <Search aria-hidden className="size-3.5 shrink-0" />
              <span>搜索作业标题</span>
            </span>
            <Input
              id="assignment-search"
              type="search"
              maxLength={200}
              value={state.search}
              placeholder="输入标题关键词"
              onChange={(event) => patch({ search: event.target.value })}
            />
          </label>
        }
      >
        <div className="flex min-w-0 flex-col gap-1.5 text-xs font-medium text-muted-foreground">
          <label htmlFor="assignment-status-select">完成状态</label>
          <Select
            value={state.status}
            onValueChange={(val) =>
              patch({
                status: parseAssignmentListUrl(
                  new URLSearchParams({ status: val }),
                ).status,
              })
            }
          >
            <SelectTrigger id="assignment-status-select" aria-label="完成状态">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="todo">待完成</SelectItem>
              <SelectItem value="done">已完成</SelectItem>
              <SelectItem value="all">全部作业</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="flex min-w-0 flex-col gap-1.5 text-xs font-medium text-muted-foreground">
          <label htmlFor="assignment-time-select">布置时间</label>
          <Select
            value={state.time}
            onValueChange={(val) =>
              patch({
                time: parseAssignmentListUrl(
                  new URLSearchParams({ time: val }),
                ).time,
              })
            }
          >
            <SelectTrigger id="assignment-time-select" aria-label="布置时间">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部时间</SelectItem>
              <SelectItem value="week">最近 7 天</SelectItem>
              <SelectItem value="month">最近 30 天</SelectItem>
              <SelectItem value="custom">自定义日期</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </MobileFilterBar>

      {state.time === "custom" && (
        <fieldset
          aria-label="自定义布置日期"
          className="grid min-w-0 grid-cols-1 gap-3 rounded-xl border border-border/70 bg-card p-3.5 sm:grid-cols-2"
        >
          <label
            htmlFor="assignment-from"
            className="flex min-w-0 flex-col gap-1.5 text-xs font-medium text-muted-foreground"
          >
            起始日期
            <Input
              id="assignment-from"
              type="date"
              value={state.from}
              aria-invalid={dateError !== null}
              aria-describedby="assignment-date-help"
              onChange={(event) => patch({ from: event.target.value })}
            />
          </label>
          <label
            htmlFor="assignment-to"
            className="flex min-w-0 flex-col gap-1.5 text-xs font-medium text-muted-foreground"
          >
            结束日期
            <Input
              id="assignment-to"
              type="date"
              value={state.to}
              aria-invalid={dateError !== null}
              aria-describedby="assignment-date-help"
              onChange={(event) => patch({ to: event.target.value })}
            />
          </label>
          <p
            id="assignment-date-help"
            role={dateError ? "alert" : undefined}
            className={`text-xs sm:col-span-2 ${dateError ? "text-destructive" : "text-muted-foreground"}`}
          >
            {dateError ?? "按北京时间筛选，包含起止当天；日期可只填写一端。"}
          </p>
        </fieldset>
      )}

      {query.isPending ? (
        <StudentListSkeleton label="正在加载作业" rows={2} />
      ) : query.isError ? (
        <StudentErrorPanel
          title="作业加载失败"
          message={
            query.error instanceof Error
              ? query.error.message
              : "网络异常，请稍后重试"
          }
          onRetry={() => void query.refetch()}
        />
      ) : (
        <>
          <p
            role="status"
            className="text-xs font-medium tabular-nums text-muted-foreground"
          >
            共 {page.total} 份作业
            {page.total > 0 && ` · 第 ${page.page} / ${page.pages} 页`}
          </p>
          {dateError ? null : page.total === 0 ? (
            <StudentEmptyState
              compact
              icon={<ClipboardList />}
              title={
                query.data?.assignments.length === 0
                  ? "还没有作业"
                  : "没有符合筛选条件的作业"
              }
              description={
                query.data?.assignments.length === 0
                  ? "老师布置作业后会出现在这里。"
                  : "可以切换完成状态、扩大时间范围，或清除筛选。"
              }
              action={
                hasFilters ? (
                  <Button
                    variant="outline"
                    className="min-h-10"
                    onClick={reset}
                  >
                    清除筛选
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <>
              <ul
                aria-label="作业列表"
                className="min-w-0 divide-y divide-border/60 overflow-hidden rounded-xl border border-border/70 bg-card"
              >
                {page.items.map((assignment) => (
                  <StudentAssignmentCard
                    key={assignment.id}
                    assignment={assignment}
                    returnTo={returnTo}
                    variant="row"
                    showCreatedAt
                  />
                ))}
              </ul>
              <PaginationBar
                ariaLabel="作业分页"
                page={page.page}
                totalPages={page.pages}
                summaryText={`第 ${page.page} / ${page.pages} 页`}
                onPageChange={(nextPage) =>
                  setParams(assignmentListQuery({ ...state, page: nextPage }))
                }
              />
            </>
          )}
        </>
      )}
    </PageShellContainer>
  );
}
