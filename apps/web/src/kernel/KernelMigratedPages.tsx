import type { ProjectedView } from "@learning-kernel/core";
import {
  type KernelAssignmentAttempt,
  kernelAssignmentAttemptSchema,
} from "@tutor/contract";
import { useEffect, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { z } from "zod";
import { AttemptStickyActionBar } from "../components/patterns/AttemptStickyActionBar.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Skeleton } from "../components/ui/skeleton.js";
import { workflowStartOptions } from "../features/practice-prefs/practice-preference-store.js";
import { useStudentWorkspace } from "../features/student/student-workspace-layout.js";
import type { KernelWorkspaceDraftBridge } from "./KernelAttemptWorkspace.js";
import { KernelRunPage, projectedViewPayloadSchema } from "./KernelRunPage.js";

const courseAttemptErrorSchema = z.object({ message: z.string().optional() });
const courseAttemptResponseSchema = kernelAssignmentAttemptSchema.extend({
  view: projectedViewPayloadSchema.optional(),
});

type ParsedCourseAttempt = z.infer<typeof courseAttemptResponseSchema>;

async function readCourseAttempt(
  response: Response,
): Promise<ParsedCourseAttempt> {
  const body: unknown = await response.json();
  if (!response.ok) {
    const error = courseAttemptErrorSchema.safeParse(body);
    throw new Error(
      error.success
        ? (error.data.message ?? `请求失败（${response.status}）`)
        : `请求失败（${response.status}）`,
    );
  }
  return z
    .object({ ok: z.literal(true), data: courseAttemptResponseSchema })
    .parse(body).data;
}

type CourseAttemptState =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "ready";
      readonly attempt: KernelAssignmentAttempt;
      readonly latestView?: ProjectedView | undefined;
    };

type KernelCourseRunPageProps = {
  readonly endpoint: string;
  readonly querySuffix?: string | undefined;
  readonly usePracticeWorkflow?: boolean | undefined;
  readonly validIdentity: boolean;
  readonly missingIdentityMessage: string;
  readonly initializationFailureMessage: string;
  readonly loadingMessage: string;
  readonly heading: string;
  readonly sectionLabel: string;
  readonly returnUrl: string;
  readonly returnLabel: string;
};

function KernelCourseRunPage({
  endpoint,
  querySuffix = "",
  usePracticeWorkflow = false,
  validIdentity,
  missingIdentityMessage,
  initializationFailureMessage,
  loadingMessage,
  heading,
  sectionLabel,
  returnUrl,
  returnLabel,
}: KernelCourseRunPageProps) {
  useStudentWorkspace();
  const [state, setState] = useState<CourseAttemptState>({ kind: "loading" });
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [draftBridge, setDraftBridge] =
    useState<KernelWorkspaceDraftBridge | null>(null);
  const pageAbortRef = useRef<AbortController | null>(null);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const actionBusyRef = useRef(false);
  const actionUrl = (action: "attempt" | "submit" | "redo") =>
    `${endpoint}/${action}${querySuffix}`;

  useEffect(() => {
    const ac = new AbortController();
    pageAbortRef.current = ac;
    refreshAbortRef.current?.abort();
    refreshAbortRef.current = null;
    actionBusyRef.current = false;
    setBusy(false);
    setDraftBridge(null);
    setState({ kind: "loading" });
    setActionError(null);
    if (!validIdentity) {
      setState({ kind: "error", message: missingIdentityMessage });
      return () => ac.abort();
    }
    void fetch(`${endpoint}/attempt${querySuffix}`, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json", "x-portal": "student" },
      body: JSON.stringify(usePracticeWorkflow ? workflowStartOptions() : {}),
      signal: ac.signal,
    })
      .then(readCourseAttempt)
      .then((parsed) => {
        if (!ac.signal.aborted) {
          const { view, ...attempt } = parsed;
          setState({
            kind: "ready",
            attempt,
            ...(view ? { latestView: view } : {}),
          });
        }
      })
      .catch((error: unknown) => {
        if (!ac.signal.aborted) {
          setState({
            kind: "error",
            message:
              error instanceof Error
                ? error.message
                : initializationFailureMessage,
          });
        }
      });
    return () => {
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
      ac.abort();
    };
  }, [
    endpoint,
    initializationFailureMessage,
    missingIdentityMessage,
    querySuffix,
    usePracticeWorkflow,
    validIdentity,
  ]);

  async function refreshAttempt(): Promise<void> {
    if (actionBusyRef.current) return;
    const pageAc = pageAbortRef.current;
    if (!pageAc || pageAc.signal.aborted) return;

    refreshAbortRef.current?.abort();
    const refreshAc = new AbortController();
    refreshAbortRef.current = refreshAc;
    try {
      const response = await fetch(actionUrl("attempt"), {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json", "x-portal": "student" },
        body: JSON.stringify({}),
        signal: refreshAc.signal,
      });
      const parsed = await readCourseAttempt(response);
      if (refreshAc.signal.aborted || pageAc.signal.aborted || actionBusyRef.current) {
        return;
      }
      const { view, ...attempt } = parsed;
      setState((prev) => {
        const nextView =
          view ??
          (prev.kind === "ready" && prev.attempt.runId === attempt.runId
            ? prev.latestView
            : undefined);
        return {
          kind: "ready",
          attempt,
          ...(nextView ? { latestView: nextView } : {}),
        };
      });
    } catch (error) {
      if (!refreshAc.signal.aborted && !pageAc.signal.aborted && !actionBusyRef.current) {
        setActionError(
          error instanceof Error
            ? error.message
            : "状态更新失败，请刷新后重试。",
        );
      }
    } finally {
      if (refreshAbortRef.current === refreshAc) {
        refreshAbortRef.current = null;
      }
    }
  }

  async function submitAttempt(
    attempt: KernelAssignmentAttempt,
  ): Promise<void> {
    if (actionBusyRef.current) return;
    const pageAc = pageAbortRef.current;
    if (!pageAc || pageAc.signal.aborted) return;

    refreshAbortRef.current?.abort();
    refreshAbortRef.current = null;
    actionBusyRef.current = true;
    setBusy(true);
    setActionError(null);
    try {
      if (draftBridge && !(await draftBridge.flushUnsubmittedDrafts())) {
        return;
      }
      if (pageAc.signal.aborted) return;
      const response = await fetch(actionUrl("submit"), {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json", "x-portal": "student" },
        body: JSON.stringify({ runId: attempt.runId }),
        signal: pageAc.signal,
      });
      const parsed = await readCourseAttempt(response);
      if (!pageAc.signal.aborted) {
        const { view, ...submitted } = parsed;
        setState((prev) => {
          const nextView =
            view ?? (prev.kind === "ready" ? prev.latestView : undefined);
          return {
            kind: "ready",
            attempt: submitted,
            ...(nextView ? { latestView: nextView } : {}),
          };
        });
      }
    } catch (error) {
      if (!pageAc.signal.aborted) {
        setActionError(
          error instanceof Error ? error.message : "交卷失败，请重试。",
        );
      }
    } finally {
      actionBusyRef.current = false;
      if (!pageAc.signal.aborted) setBusy(false);
    }
  }

  async function redoAttempt(attempt: KernelAssignmentAttempt): Promise<void> {
    if (actionBusyRef.current) return;
    const pageAc = pageAbortRef.current;
    if (!pageAc || pageAc.signal.aborted) return;

    refreshAbortRef.current?.abort();
    refreshAbortRef.current = null;
    actionBusyRef.current = true;
    setBusy(true);
    setActionError(null);
    try {
      const response = await fetch(actionUrl("redo"), {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json", "x-portal": "student" },
        body: JSON.stringify(
          usePracticeWorkflow
            ? { runId: attempt.runId, ...workflowStartOptions() }
            : { runId: attempt.runId },
        ),
        signal: pageAc.signal,
      });
      const parsed = await readCourseAttempt(response);
      if (!pageAc.signal.aborted) {
        const { view, ...nextAttempt } = parsed;
        setDraftBridge(null);
        setState({
          kind: "ready",
          attempt: nextAttempt,
          ...(view ? { latestView: view } : {}),
        });
      }
    } catch (error) {
      if (!pageAc.signal.aborted) {
        setActionError(
          error instanceof Error ? error.message : "开始新一次失败，请重试。",
        );
      }
    } finally {
      actionBusyRef.current = false;
      if (!pageAc.signal.aborted) setBusy(false);
    }
  }

  switch (state.kind) {
    case "loading":
      return (
        <div className="mx-auto max-w-[880px] space-y-4 py-8" role="status">
          <p className="text-sm text-muted-foreground">{loadingMessage}</p>
          <Skeleton className="h-32 w-full rounded-xl" />
          <Skeleton className="h-44 w-full rounded-xl" />
        </div>
      );
    case "error":
      return (
        <div className="mx-auto my-8 max-w-[680px] space-y-3 rounded-xl border border-[var(--status-danger-border)] bg-card p-6 text-sm shadow-[var(--card-shadow)]">
          <div className="font-medium text-destructive" role="alert">
            加载失败：{state.message}
          </div>
          <Button asChild variant="outline" size="sm">
            <Link to={returnUrl}>{returnLabel}</Link>
          </Button>
        </div>
      );
    case "ready": {
      const { attempt } = state;
      const canSubmit =
        attempt.allowedActions.submit ||
        Boolean(draftBridge?.canSatisfyAllRequiredOnFlush);

      return (
        <div aria-label={sectionLabel}>
          <KernelRunPage
            key={attempt.runId}
            portal="student"
            runIdOverride={attempt.runId}
            reviewAttemptId={attempt.attemptId}
            readOnly={attempt.submittedAt !== null}
            latestServerView={state.latestView}
            onDraftBridgeChange={setDraftBridge}
            headerTitle={heading}
            headerSubtitle={`第 ${attempt.attemptNo} 次作答`}
            backHref={returnUrl}
            backLabel={returnLabel}
            hasFixedBottomBar
            onCommandComplete={() => {
              void refreshAttempt();
            }}
          />

          <AttemptStickyActionBar
            variant="fixed-bottom"
            progressText={
              <span className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-foreground">
                  第 {attempt.attemptNo} 次作答
                </span>
                {attempt.submittedAt ? (
                  <Badge variant="success" role="status">
                    已交卷，当前为只读结果
                  </Badge>
                ) : (
                  <span className="text-xs text-muted-foreground">
                    各题保存提交后，点击右侧按钮确认整卷交卷
                  </span>
                )}
              </span>
            }
            noticesSlot={
              actionError ? (
                <p className="text-destructive" role="alert">
                  {actionError}
                </p>
              ) : undefined
            }
            actionsSlot={
              <>
                {!attempt.submittedAt ? (
                  <Button
                    type="button"
                    disabled={busy || !canSubmit}
                    onClick={() => {
                      void submitAttempt(attempt);
                    }}
                  >
                    {busy ? "正在交卷…" : "确认交卷"}
                  </Button>
                ) : null}
                {attempt.submittedAt && attempt.allowedActions.redo ? (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      void redoAttempt(attempt);
                    }}
                  >
                    {busy ? "正在开始…" : "再做一次"}
                  </Button>
                ) : null}
              </>
            }
          />
        </div>
      );
    }
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

/** 学生端 `/s/lectures/:id/lesson/run` 边学边练运行器。 */
export function KernelStudentLessonRunPage() {
  const { id } = useParams<{ id: string }>();
  const [searchParams] = useSearchParams();
  const courseId = searchParams.get("courseId");
  const querySuffix = courseId
    ? `?courseId=${encodeURIComponent(courseId)}`
    : "";
  const landingUrl = id
    ? `/s/lectures/${encodeURIComponent(id)}/lesson${querySuffix}`
    : courseId
      ? `/s/courses/${encodeURIComponent(courseId)}`
      : "/s/lectures";
  return (
    <KernelCourseRunPage
      endpoint={`/api/student/lectures/${encodeURIComponent(id ?? "")}/lesson`}
      querySuffix={querySuffix}
      validIdentity={Boolean(id)}
      missingIdentityMessage="缺少讲义 ID。"
      initializationFailureMessage="讲练会话初始化失败。"
      loadingMessage="正在打开边学边练工作区…"
      heading="边学边练"
      sectionLabel="讲练交卷状态"
      returnUrl={landingUrl}
      returnLabel="返回讲练概览"
    />
  );
}

/** 学生端 `/s/courses/:id/units/:unitId` 课程练习运行器。 */
export function KernelStudentCourseUnitRunPage() {
  const { id, unitId } = useParams<{ id: string; unitId: string }>();
  const returnUrl = id ? `/s/courses/${encodeURIComponent(id)}` : "/s/courses";
  return (
    <KernelCourseRunPage
      endpoint={`/api/student/courses/${encodeURIComponent(id ?? "")}/units/${encodeURIComponent(unitId ?? "")}`}
      usePracticeWorkflow
      validIdentity={Boolean(id && unitId)}
      missingIdentityMessage="缺少课程或练习 ID。"
      initializationFailureMessage="课程练习会话初始化失败。"
      loadingMessage="正在打开课程练习工作区…"
      heading="课程练习"
      sectionLabel="课程练习交卷状态"
      returnUrl={returnUrl}
      returnLabel="返回课程目录"
    />
  );
}
