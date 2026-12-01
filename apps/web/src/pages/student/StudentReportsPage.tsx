import { useQuery } from "@tanstack/react-query";
import {
  ArrowLeft,
  CalendarClock,
  ChevronRight,
  FileBarChart2,
  FileText,
  Printer,
  Sparkles,
} from "lucide-react";
import { Link, useLocation, useParams } from "react-router";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { SplitWorkbench } from "@/components/shell/SplitWorkbench";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import { usePortalClients } from "@/features/runtime/portal-runtime";
import {
  StudentEmptyState,
  StudentErrorPanel,
  StudentPageHeader,
} from "@/features/student/student-ui";
import { ApiError } from "@/lib/api-response";
import { formatCnTime } from "@/lib/time";

function resolveReportsBasePath(pathname: string): string {
  return pathname.startsWith("/p/learn") ? "/p/learn/reports" : "/s/reports";
}

function ReportSourceBadge({ source }: { readonly source: "mcp" | "manual" }) {
  return (
    <Badge
      variant={source === "mcp" ? "neutral" : "success"}
      className="px-2 py-0.5 text-[11px] font-medium"
    >
      {source === "mcp" ? "老师生成" : "教师手动"}
    </Badge>
  );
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
        <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/55 p-4 text-xs leading-relaxed text-muted-foreground">
          <p className="flex items-center gap-1.5 font-semibold text-foreground">
            <Sparkles aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span>关于 AI 学习报告</span>
          </p>
          <p className="mt-2">
            报告由任课老师结合近期练习作答、手写演算过程与错题复盘整理发布，支持数学公式排版与打印留存。
          </p>
        </div>
      }
    >
      <section aria-label="我的 AI 报告" className="flex min-w-0 flex-col gap-5">
        <StudentPageHeader
          icon={<FileBarChart2 className="size-4" />}
          title="AI 报告"
          description="查看老师为你整理的阶段学情分析与针对性复习建议。"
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
              description="老师保存阶段诊断报告后，你可以在这里随时查阅。"
            />
          ) : (
            <ul className="flex min-w-0 flex-col gap-2.5">
              {query.data.reports.map((report) => (
                <li key={report.id}>
                  <Link
                    to={`${basePath}/${encodeURIComponent(report.id)}`}
                    className="group flex min-h-14 min-w-0 items-center justify-between gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)] outline-none transition-[border-color,background-color,box-shadow] hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)] hover:shadow-[var(--card-hover-shadow)] focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="min-w-0 flex-1 space-y-1.5">
                      <span className="flex flex-wrap items-center gap-2">
                        <ReportSourceBadge source={report.source} />
                        <span className="flex items-center gap-1 text-xs tabular-nums text-muted-foreground">
                          <CalendarClock aria-hidden className="size-3.5 shrink-0" />
                          <span>{formatCnTime(report.createdAt)}</span>
                        </span>
                      </span>
                      <span className="block text-[15px] font-semibold tracking-[-0.01em] text-foreground [overflow-wrap:anywhere]">
                        {report.title}
                      </span>
                    </span>
                    <ChevronRight
                      aria-hidden
                      className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
                    />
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
      <div className="flex flex-wrap items-center justify-between gap-2 print:hidden">
        <Link
          to={basePath}
          className="inline-flex min-h-9 w-fit items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          <ArrowLeft aria-hidden className="size-3.5 shrink-0" />
          <span>返回报告列表</span>
        </Link>

        {query.data && !query.isError && !query.isFetching ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-9"
            onClick={() => window.print()}
          >
            <Printer aria-hidden className="size-3.5" />
            打印报告
          </Button>
        ) : null}
      </div>

      {(query.isPending || query.isFetching) && (
        <p role="status" className="text-sm text-muted-foreground">
          正在加载报告正文…
        </p>
      )}

      {query.isError && (
        <div
          role="alert"
          className="flex flex-col items-start gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-5 shadow-[var(--card-shadow)]"
        >
          <h1 className="text-lg font-semibold text-foreground">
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
              className="min-h-10"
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
            <div className="space-y-3 print:hidden">
              {listQuery.data && listQuery.data.reports.length > 1 ? (
                <div className="rounded-xl border border-[var(--border-hairline)] bg-card p-3.5 shadow-[var(--card-shadow)]">
                  <p className="px-1.5 pb-2 text-xs font-semibold text-muted-foreground">
                    历史报告切换（{listQuery.data.reports.length} 份）
                  </p>
                  <ul className="space-y-1">
                    {listQuery.data.reports.map((item) => {
                      const active = item.id === reportId;
                      return (
                        <li key={item.id}>
                          <Link
                            to={`${basePath}/${encodeURIComponent(item.id)}`}
                            aria-current={active ? "page" : undefined}
                            className={`flex min-h-10 items-center gap-2 rounded-lg border px-2.5 py-2 text-xs transition-colors ${
                              active
                                ? "border-[var(--border-strong)] bg-[var(--surface-selected)] font-semibold text-foreground"
                                : "border-transparent text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground"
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
              ) : null}

              <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/55 p-3.5 text-xs leading-relaxed text-muted-foreground">
                <p className="font-semibold text-foreground">关于 AI 学习报告</p>
                <p className="mt-1.5">
                  报告由任课老师结合近期练习情况整理发布，建议供学习参考，以课程中的正式批改反馈为准。
                </p>
              </div>
            </div>
          }
        >
          <article className="min-w-0 rounded-xl border border-[var(--border-hairline)] bg-card p-5 shadow-[var(--card-shadow)] sm:p-7">
            <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border-hairline)] pb-3 text-xs text-muted-foreground">
              <ReportSourceBadge source={query.data.source} />
              <span className="flex items-center gap-1 tabular-nums">
                <CalendarClock aria-hidden className="size-3.5 shrink-0" />
                <span>创建时间：{formatCnTime(query.data.createdAt)}</span>
              </span>
              <span className="ml-auto">阶段诊断归档</span>
            </div>

            <h1 className="mt-4 text-xl font-semibold tracking-[-0.015em] text-foreground sm:text-[22px] [overflow-wrap:anywhere]">
              {query.data.title}
            </h1>

            <div className="mt-5">
              <RichMarkdown
                source={query.data.markdown}
                className="min-w-0 overflow-x-auto [overflow-wrap:anywhere]"
              />
            </div>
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
    <PageShellContainer width="standard" className="pb-6">
      {id ? (
        <ReportDetail reportId={id} basePath={basePath} />
      ) : (
        <ReportList basePath={basePath} />
      )}
    </PageShellContainer>
  );
}
