import {
  type TeacherAttemptDetailData,
  teacherAttemptDetailDataSchema,
  teacherAttemptListDataSchema,
} from "@tutor/contract";
import { ArrowLeft } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useParams } from "react-router";
import { z } from "zod";
import { ErrorState } from "@/components/patterns/ErrorState";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useOptionalPortalRuntime } from "@/features/runtime/portal-runtime";
import { KernelRunPage } from "@/kernel/KernelRunPage";

type TeacherAttemptRouteState =
  | { readonly kind: "loading" }
  | { readonly kind: "not_found"; readonly message: string }
  | {
      readonly kind: "ready";
      readonly resolvedRunId: string;
      readonly meta: TeacherAttemptDetailData | null;
    };

/**
 * 解析教师端单卷批改路由标识（同时支持 `run_...` 与 `attemptId` UUID），
 * 注入学生/课程归属元数据与参考答案并挂载 `KernelRunPage`。
 */
function TeacherAttemptDetailContent({
  attemptOrRunId,
}: {
  readonly attemptOrRunId: string | undefined;
}) {
  const runtime = useOptionalPortalRuntime();
  const dataHref = runtime ? runtime.routes.management("data") : "/t/data";
  const pendingQueueHref = runtime
    ? runtime.routes.management("data/pending")
    : "/t/data/pending";
  const [state, setState] = useState<TeacherAttemptRouteState>({
    kind: "loading",
  });

  useEffect(() => {
    if (!attemptOrRunId) {
      setState({ kind: "not_found", message: "缺少作答记录标识。" });
      return;
    }
    const ac = new AbortController();
    setState({ kind: "loading" });

    void (async () => {
      try {
        const detailPromise = fetch(
          `/api/teacher/attempts/${encodeURIComponent(attemptOrRunId)}`,
          {
            credentials: "include",
            headers: { "x-portal": "teacher" },
            signal: ac.signal,
          },
        );
        const listPromise = attemptOrRunId.startsWith("run_")
          ? Promise.resolve(null)
          : fetch("/api/teacher/attempts", {
              credentials: "include",
              headers: { "x-portal": "teacher" },
              signal: ac.signal,
            });

        const [detailRes, listRes] = await Promise.all([
          detailPromise,
          listPromise,
        ]);
        if (ac.signal.aborted) return;

        let meta: TeacherAttemptDetailData | null = null;
        if (detailRes.ok) {
          const parsed = z
            .object({ ok: z.literal(true), data: teacherAttemptDetailDataSchema })
            .safeParse(await detailRes.json());
          if (parsed.success) meta = parsed.data.data;
        } else if (detailRes.status === 404 && !attemptOrRunId.startsWith("run_")) {
          setState({
            kind: "not_found",
            message: "这份作答记录不存在，或不属于当前教师名下的学生。",
          });
          return;
        }

        let resolvedRunId = attemptOrRunId;
        if (listRes && listRes.ok) {
          const listParsed = z
            .object({ ok: z.literal(true), data: teacherAttemptListDataSchema })
            .safeParse(await listRes.json());
          if (listParsed.success) {
            const matched = listParsed.data.data.attempts.find(
              (row) =>
                row.attemptId === attemptOrRunId || row.runId === attemptOrRunId,
            );
            if (matched?.runId) resolvedRunId = matched.runId;
          }
        }

        if (!ac.signal.aborted) {
          setState({ kind: "ready", resolvedRunId, meta });
        }
      } catch {
        if (!ac.signal.aborted) {
          setState({
            kind: "ready",
            resolvedRunId: attemptOrRunId,
            meta: null,
          });
        }
      }
    })();

    return () => ac.abort();
  }, [attemptOrRunId]);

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

  return (
    <KernelRunPage
      portal="teacher"
      runIdOverride={state.resolvedRunId}
      attemptMeta={state.meta}
      backHref={dataHref}
      backLabel="返回数据页"
      pendingQueueHref={pendingQueueHref}
    />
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
