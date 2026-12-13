import { QueryClientContext } from "@tanstack/react-query";
import {
  type TeacherAttemptDetailData,
  teacherAttemptDetailDataSchema,
} from "@tutor/contract";
import { ArrowLeft, Download } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { Link, useLocation, useParams } from "react-router";
import { ErrorState } from "@/components/patterns/ErrorState";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useOptionalPortalRuntime } from "@/features/runtime/portal-runtime";
import { downloadSingleAttemptDetailCsv } from "@/features/teacher-grading/export-single-attempt-csv";
import { invalidateMarkCaches } from "@/features/teacher-grading/mark-queries";
import { KernelRunPage } from "@/kernel/KernelRunPage";
import { ApiError, callApiData, isAbortReason } from "@/lib/api-response";

type TeacherAttemptRouteState =
  | { readonly kind: "loading" }
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "ready";
      readonly resolvedRunId: string;
      readonly meta: TeacherAttemptDetailData | null;
    };

function isNotFoundAttemptError(error: unknown): boolean {
  if (error instanceof ApiError) return error.status === 404;
  return (
    error instanceof Error &&
    error.name === "InvalidApiResponseError" &&
    error.message.includes("HTTP 404")
  );
}

/**
 * 解析教师端单卷批改路由标识（同时支持 `run_...` 与 `attemptId` UUID），
 * 直接通过单卷详情下发的 `runId` 挂载 `KernelRunPage`，避免列表 50 条分页截断。
 */
function TeacherAttemptDetailContent({
  attemptOrRunId,
}: {
  readonly attemptOrRunId: string | undefined;
}) {
  const queryClient = useContext(QueryClientContext);
  const runtime = useOptionalPortalRuntime();
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;
  const dataHref = runtime ? runtime.routes.management("data") : "/t/data";
  const pendingQueueHref = runtime
    ? runtime.routes.management("data/pending")
    : "/t/data/pending";
  const [reloadTick, setReloadTick] = useState(0);
  const [exportingCsv, setExportingCsv] = useState(false);
  const dirtySinceLoadRef = useRef(false);
  const [state, setState] = useState<TeacherAttemptRouteState>({
    kind: "loading",
  });

  useEffect(() => {
    if (!attemptOrRunId) {
      setState({ kind: "not_found", message: "缺少作答记录标识。" });
      return;
    }
    void reloadTick;
    let active = true;
    const ac = new AbortController();
    dirtySinceLoadRef.current = false;
    setState({ kind: "loading" });

    void (async () => {
      try {
        const currentRuntime = runtimeRef.current;
        const meta =
          currentRuntime !== null
            ? await currentRuntime.clients.fetchTeacherAttemptDetailApi(
                attemptOrRunId,
              )
            : await callApiData(teacherAttemptDetailDataSchema, () =>
                fetch(
                  `/api/teacher/attempts/${encodeURIComponent(attemptOrRunId)}`,
                  {
                    credentials: "include",
                    headers: { "x-portal": "teacher" },
                    signal: ac.signal,
                  },
                ),
              );
        if (!active || ac.signal.aborted) return;
        dirtySinceLoadRef.current = false;
        setState({
          kind: "ready",
          resolvedRunId: meta.runId ?? attemptOrRunId,
          meta,
        });
      } catch (error) {
        if (!active || ac.signal.aborted || isAbortReason(error)) return;
        if (isNotFoundAttemptError(error)) {
          if (attemptOrRunId.startsWith("run_")) {
            setState({
              kind: "ready",
              resolvedRunId: attemptOrRunId,
              meta: null,
            });
          } else {
            setState({
              kind: "not_found",
              message: "这份作答记录不存在，或不属于当前教师名下的学生。",
            });
          }
          return;
        }
        setState({
          kind: "error",
          message:
            error instanceof Error ? error.message : "网络异常，请稍后重试",
        });
      }
    })();

    return () => {
      active = false;
      ac.abort();
    };
  }, [attemptOrRunId, reloadTick]);

  async function handleExportSingleAttemptCsv(): Promise<void> {
    if (state.kind !== "ready" || state.meta === null) return;
    setExportingCsv(true);
    try {
      let targetMeta = state.meta;
      if (dirtySinceLoadRef.current && attemptOrRunId) {
        try {
          const currentRuntime = runtimeRef.current;
          const refreshed =
            currentRuntime !== null
              ? await currentRuntime.clients.fetchTeacherAttemptDetailApi(
                  attemptOrRunId,
                )
              : await callApiData(teacherAttemptDetailDataSchema, () =>
                  fetch(
                    `/api/teacher/attempts/${encodeURIComponent(attemptOrRunId)}`,
                    {
                      credentials: "include",
                      headers: { "x-portal": "teacher" },
                    },
                  ),
                );
          targetMeta = refreshed;
          dirtySinceLoadRef.current = false;
          setState((prev) =>
            prev.kind === "ready" ? { ...prev, meta: refreshed } : prev,
          );
        } catch {
          // 刷新单卷元数据失败时回退使用当前已加载快照继续导出
        }
      }
      downloadSingleAttemptDetailCsv(
        targetMeta,
        runtimeRef.current?.clients.saveBlobAs,
      );
    } catch (err) {
      window.alert(err instanceof Error ? err.message : "导出失败，请稍后重试");
    } finally {
      setExportingCsv(false);
    }
  }

  if (state.kind === "loading") {
    return (
      <PageShellContainer width="wide" className="gap-4">
        <div role="status" className="space-y-4">
          <p className="text-sm text-muted-foreground">正在加载单卷批改详情…</p>
          <Skeleton className="h-24 w-full rounded-xl" />
          <Skeleton className="h-52 w-full rounded-xl" />
        </div>
      </PageShellContainer>
    );
  }

  if (state.kind === "not_found") {
    return (
      <PageShellContainer width="wide" className="gap-4">
        <div>
          <Button
            variant="outline"
            className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
            asChild
          >
            <Link to={dataHref}>
              <ArrowLeft aria-hidden className="size-4" />
              返回数据页
            </Link>
          </Button>
        </div>
        <ErrorState
          title="作答不存在或不属于你"
          message={state.message}
        />
      </PageShellContainer>
    );
  }

  if (state.kind === "error") {
    return (
      <PageShellContainer width="wide" className="gap-4">
        <div>
          <Button
            variant="outline"
            className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
            asChild
          >
            <Link to={dataHref}>
              <ArrowLeft aria-hidden className="size-4" />
              返回数据页
            </Link>
          </Button>
        </div>
        <ErrorState
          title="单卷详情加载失败"
          message={state.message}
          onRetry={() => setReloadTick((n) => n + 1)}
        />
      </PageShellContainer>
    );
  }

  return (
    <>
      {state.meta !== null ? (
        <PageShellContainer width="wide" className="pb-0">
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={exportingCsv}
              onClick={() => void handleExportSingleAttemptCsv()}
            >
              <Download aria-hidden className="size-4" />
              {exportingCsv ? "正在导出…" : "导出本卷明细 CSV"}
            </Button>
          </div>
        </PageShellContainer>
      ) : null}
      <KernelRunPage
        portal="teacher"
        runIdOverride={state.resolvedRunId}
        attemptMeta={state.meta}
        onCommandComplete={() => {
          dirtySinceLoadRef.current = true;
          if (queryClient) invalidateMarkCaches(queryClient);
        }}
        backHref={dataHref}
        backLabel="返回数据页"
        pendingQueueHref={pendingQueueHref}
      />
    </>
  );
}

export default function TeacherGradingPage() {
  const { id } = useParams<{ id: string }>();
  const { hash, key } = useLocation();
  const paperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const paper = paperRef.current;
    if (!paper || !hash.startsWith("#grade-")) return;

    let anchor: string;
    try {
      anchor = decodeURIComponent(hash.slice(1));
    } catch {
      return;
    }

    function focusQuestion(scope: HTMLDivElement) {
      const directory = scope.querySelector('nav[aria-label="批改目录"]');
      if (!directory) return false;

      const linked = [...directory.querySelectorAll("a[href]")].some(
        (link) => link.getAttribute("href") === `#${anchor}`,
      );
      const matches = [...scope.querySelectorAll<HTMLElement>("section[id]")]
        .filter((section) => section.id === anchor);
      const [target] = matches;
      if (linked && matches.length === 1 && target) {
        target.tabIndex = -1;
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: "start" });
      }
      return true;
    }

    if (focusQuestion(paper)) return;
    const observer = new MutationObserver(() => {
      if (focusQuestion(paper)) observer.disconnect();
    });
    observer.observe(paper, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [hash, id, key]);

  return (
    <div ref={paperRef} className="contents">
      <TeacherAttemptDetailContent key={id} attemptOrRunId={id} />
    </div>
  );
}
