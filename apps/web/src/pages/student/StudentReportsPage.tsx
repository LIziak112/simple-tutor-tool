import { useQuery } from "@tanstack/react-query";
import {
  ArrowLeft,
  CalendarClock,
  FileBarChart2,
  FileText,
  Sparkles,
} from "lucide-react";
import { Link, useLocation, useParams } from "react-router";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { SplitWorkbench } from "@/components/shell/SplitWorkbench";
import {
  StudentEmptyState,
  StudentErrorPanel,
  StudentPageHeader,
} from "@/features/student/student-ui";
import { Button } from "@/components/ui/button";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import { usePortalClients } from "@/features/runtime/portal-runtime";
import { ApiError } from "@/lib/api-response";
import { formatCnTime } from "@/lib/time";

function resolveReportsBasePath(pathname: string): string {
  return pathname.startsWith("/p/learn") ? "/p/learn/reports" : "/s/reports";
}

function ReportList({ basePath }: { readonly basePath: string }) {
  const { fetchMyReports } = usePortalClients();
  const query = useQuery({
    queryKey: ["student", "my-reports"],
    queryFn: fetchMyReports,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });

  return (
    <SplitWorkbench
      asideAriaLabel="报告阅读说明"
      aside={
        <div className="rounded-xl border border-border bg-card p-4 text-xs leading-relaxed text-muted-foreground">
          <p className="flex items-center gap-1.5 font-semibold text-foreground">
            <Sparkles aria-hidden className="size-4 shrink-0 text-primary" />
            <span>关于 AI 学习报告</span>
          </p>
          <p className="mt-2">
            报告由任课老师结合近期练习记录、错题订正与随笔复盘生成并审阅保存，供阶段查漏补缺参考。
          </p>
        </div>
      }
    >
      <section aria-label="我的 AI 报告" className="flex min-w-0 flex-col gap-4">
        <StudentPageHeader
          icon={<FileBarChart2 className="size-5" />}
          title="AI 报告"
          description="老师通过 AI 保存的学习报告。建议供学习参考，以老师与课程中的正式反馈为准。"
        />

        {(query.isPending || query.isFetching) && (
          <p role="status" className="text-sm text-muted-foreground">
            正在加载报告…
          </p>
        )}

        {query.isError ? (
          <StudentErrorPanel
            title="报告加载失败，请重试。"
            message={
              query.error instanceof Error
                ? query.error.message
                : "请检查网络连接后重试。"
            }
            onRetry={() => void query.refetch()}
          />
        ) : null}

        {!query.isError &&
          !query.isFetching &&
          query.data &&
          (query.data.reports.length === 0 ? (
            <StudentEmptyState
              icon={<FileBarChart2 />}
              title="还没有 AI 报告"
              titleAs="h2"
              description="老师保存报告后，你可以在这里查看。"
            />
          ) : (
            <ul className="flex min-w-0 flex-col gap-3">
              {query.data.reports.map((report) => (
                <li key={report.id}>
                  <Link
                    to={`${basePath}/${encodeURIComponent(report.id)}`}
                    className="flex min-h-12 min-w-0 items-start gap-3 rounded-xl border border-border bg-card p-4 transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <FileText
                      aria-hidden
                      className="mt-0.5 size-5 shrink-0 text-primary"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block font-medium [overflow-wrap:anywhere]">
                        {report.title}
                      </span>
                      <span className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                        <CalendarClock aria-hidden className="size-3.5 shrink-0" />
                        <span>
                          {formatCnTime(report.createdAt)} ·{" "}
                          {report.source === "mcp" ? "MCP" : "手动"}
                        </span>
                      </span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          ))}
      </section>
    </SplitWorkbench>
  );
}

function ReportDetail({
  reportId,
  basePath,
}: {
  readonly reportId: string;
  readonly basePath: string;
}) {
  const { fetchMyReport, fetchMyReports } = usePortalClients();
  const query = useQuery({
    queryKey: ["student", "my-reports", reportId],
    queryFn: () => fetchMyReport(reportId),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });

  // 宽屏下提供左侧报告快速切换栏（不影响主报告权威 404/错误状态判定）
  const listQuery = useQuery({
    queryKey: ["student", "my-reports", "sidebar"],
    queryFn: fetchMyReports,
    staleTime: 30_000,
    retry: false,
    enabled: Boolean(query.data) && !query.isError && !query.isFetching,
  });

  const missing = query.error instanceof ApiError && query.error.status === 404;

  return (
    <section aria-label="报告详情" className="flex min-w-0 flex-col gap-4">
      <Link
        to={basePath}
        className="inline-flex min-h-11 w-fit items-center gap-1.5 rounded-lg px-2 text-sm font-medium text-primary transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
      >
        <ArrowLeft aria-hidden className="size-4 shrink-0" />
        <span>返回报告列表</span>
      </Link>

      {(query.isPending || query.isFetching) && (
        <p role="status" className="text-sm text-muted-foreground">
          正在加载报告正文…
        </p>
      )}

      {query.isError && (
        <div
          role="alert"
          className="flex flex-col items-start gap-3 rounded-xl border border-border bg-card p-5"
        >
          <h1 className="text-lg font-semibold">
            {missing ? "报告不存在或已删除" : "报告加载失败"}
          </h1>
          <p className="text-sm text-muted-foreground">
            {missing
              ? "这份报告可能已被删除，或不属于当前账号。"
              : "请检查网络连接后重试。"}
          </p>
          {!missing && (
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => void query.refetch()}
            >
              重试
            </Button>
          )}
        </div>
      )}

      {!query.isError && !query.isFetching && query.data && (
        <SplitWorkbench
          asideAriaLabel="其他历史报告"
          aside={
            listQuery.data && listQuery.data.reports.length > 1 ? (
              <div className="rounded-xl border border-border bg-card p-3.5">
                <p className="px-1.5 pb-2 text-xs font-semibold text-muted-foreground">
                  历史报告切换
                </p>
                <ul className="space-y-1">
                  {listQuery.data.reports.map((item) => {
                    const active = item.id === reportId;
                    return (
                      <li key={item.id}>
                        <Link
                          to={`${basePath}/${encodeURIComponent(item.id)}`}
                          aria-current={active ? "page" : undefined}
                          className={`flex min-h-10 items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs transition-colors ${
                            active
                              ? "bg-accent font-semibold text-accent-foreground"
                              : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                          }`}
                        >
                          <FileText aria-hidden className="size-3.5 shrink-0" />
                          <span className="truncate">{item.title}</span>
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : undefined
          }
        >
          <article className="min-w-0 rounded-xl border border-border bg-card p-5 shadow-2xs sm:p-7">
            <h1 className="text-xl font-semibold tracking-tight [overflow-wrap:anywhere]">
              {query.data.title}
            </h1>
            <p className="my-3 flex items-center gap-1.5 text-xs text-muted-foreground">
              <CalendarClock aria-hidden className="size-3.5 shrink-0" />
              <span>{formatCnTime(query.data.createdAt)}</span>
            </p>
            <RichMarkdown
              source={query.data.markdown}
              className="min-w-0 overflow-x-auto [overflow-wrap:anywhere]"
            />
          </article>
        </SplitWorkbench>
      )}
    </section>
  );
}

export default function StudentReportsPage() {
  const { id } = useParams();
  const { pathname } = useLocation();
  const basePath = resolveReportsBasePath(pathname);
  return (
    <PageShellContainer width="standard">
      {id ? (
        <ReportDetail reportId={id} basePath={basePath} />
      ) : (
        <ReportList basePath={basePath} />
      )}
    </PageShellContainer>
  );
}
