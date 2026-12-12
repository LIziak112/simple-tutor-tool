/**
 * 学生端课程单元练习与边学边练运行器（受保护手写祖先容器：零位移缩放滤镜或布局隔离类）：
 * - `/s/courses/:id/units/:unitId` 先展示 KernelCourseUnitLandingView 开卷选配，无宿主或未桩化 `/landing` 自动平滑回退；
 * - 统一收敛至 `KernelAttemptHost` 编排草稿桥接、未答题数确认与交卷后原地切复盘；
 * - `/s/lectures/:id/lesson/run` 开启 `isLesson` 并接入 KernelLessonOutlineFrame 大纲目录。
 */
import type { ProjectedView } from "@learning-kernel/core";
import { QueryClientContext } from "@tanstack/react-query";
import {
  type KernelAssignmentAttempt,
  kernelAssignmentAttemptSchema,
  type StudentUnitLandingData,
} from "@tutor/contract";
import { lazy, Suspense, useContext, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { z } from "zod";
import { Button } from "../components/ui/button.js";
import { Skeleton } from "../components/ui/skeleton.js";
import { workflowStartOptions } from "../features/practice-prefs/practice-preference-store.js";
import { useOptionalPortalRuntime } from "../features/runtime/portal-runtime.js";
import { useStudentWorkspace } from "../features/student/student-workspace-layout.js";
import {
  CourseUnitLandingHttpErrorCard,
  type CourseUnitStartOptionsPayload,
  fetchCourseUnitLanding,
  KernelCourseUnitLandingView,
} from "./KernelCourseUnitLandingView.js";
import {
  type KernelWorkspaceFrameContext,
  projectedViewPayloadSchema,
} from "./kernel-view-schema.js";

const LazyKernelAttemptHost = lazy(() =>
  import("./KernelAttemptHost.js").then((m) => ({
    default: m.KernelAttemptHost,
  })),
);

const LazyKernelLessonOutlineFrame = lazy(() =>
  import("./KernelLessonOutlineFrame.js").then((m) => ({
    default: m.KernelLessonOutlineFrame,
  })),
);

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
  | {
      readonly kind: "landing";
      readonly landing: StudentUnitLandingData;
    }
  | {
      readonly kind: "landing_error";
      readonly status: number;
      readonly code: string;
      readonly message: string;
    }
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "ready";
      readonly attempt: KernelAssignmentAttempt;
      readonly latestView?: ProjectedView | undefined;
    };

type KernelCourseRunPageProps = {
  readonly endpoint: string;
  readonly courseId?: string | undefined;
  readonly unitId?: string | undefined;
  readonly enableUnitLanding?: boolean | undefined;
  readonly querySuffix?: string | undefined;
  readonly usePracticeWorkflow?: boolean | undefined;
  readonly isLesson?: boolean | undefined;
  readonly wrapWorkspace?: ((ctx: KernelWorkspaceFrameContext) => React.ReactNode) | undefined;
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
  courseId,
  unitId,
  enableUnitLanding = false,
  querySuffix = "",
  usePracticeWorkflow = false,
  isLesson = false,
  wrapWorkspace,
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
  const navigate = useNavigate();
  const [state, setState] = useState<CourseAttemptState>({ kind: "loading" });
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [landingHeading, setLandingHeading] = useState<string | null>(null);
  const lastOptionsRef = useRef<CourseUnitStartOptionsPayload | null>(null);
  const pageAbortRef = useRef<AbortController | null>(null);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const actionBusyRef = useRef(false);
  const actionUrl = (action: "attempt" | "submit" | "redo") =>
    `${endpoint}/${action}${querySuffix}`;

  async function openDirectAttempt(
    ac: AbortController,
    customBody?: Record<string, unknown>,
  ): Promise<void> {
    const bodyPayload =
      customBody ?? (usePracticeWorkflow ? workflowStartOptions() : {});
    try {
      const response = await fetch(actionUrl("attempt"), {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json", "x-portal": "student" },
        body: JSON.stringify(bodyPayload),
        signal: ac.signal,
      });
      const parsed = await readCourseAttempt(response);
      if (!ac.signal.aborted) {
        const { view, ...attempt } = parsed;
        setState({
          kind: "ready",
          attempt,
          ...(view ? { latestView: view } : {}),
        });
      }
    } catch (error: unknown) {
      if (!ac.signal.aborted) {
        setState({
          kind: "error",
          message:
            error instanceof Error
              ? error.message
              : initializationFailureMessage,
        });
      }
    }
  }

  useEffect(() => {
    const ac = new AbortController();
    pageAbortRef.current = ac;
    refreshAbortRef.current?.abort();
    refreshAbortRef.current = null;
    actionBusyRef.current = false;
    lastOptionsRef.current = null;
    setBusy(false);
    setLandingHeading(null);
    setState({ kind: "loading" });
    setActionError(null);
    if (!validIdentity) {
      setState({ kind: "error", message: missingIdentityMessage });
      return () => ac.abort();
    }

    if (enableUnitLanding && courseId && unitId) {
      void (async () => {
        try {
          const outcome = await fetchCourseUnitLanding(courseId, unitId, ac.signal);
          if (ac.signal.aborted) return;
          if (outcome.kind === "ok") {
            setLandingHeading(outcome.data.title);
            setState({ kind: "landing", landing: outcome.data });
            return;
          }
          if (outcome.kind === "http_error") {
            setState({
              kind: "landing_error",
              status: outcome.status,
              code: outcome.code,
              message: outcome.message,
            });
            return;
          }
          await openDirectAttempt(ac);
        } catch {
          if (!ac.signal.aborted) {
            await openDirectAttempt(ac);
          }
        }
      })();
    } else {
      void openDirectAttempt(ac);
    }

    return () => {
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
      ac.abort();
    };
  }, [
    courseId,
    enableUnitLanding,
    endpoint,
    initializationFailureMessage,
    missingIdentityMessage,
    querySuffix,
    reloadSeq,
    unitId,
    usePracticeWorkflow,
    validIdentity,
  ]);

  async function startFromLanding(
    action: "attempt" | "redo",
    options?: CourseUnitStartOptionsPayload,
    latestRunId?: string,
  ): Promise<void> {
    if (actionBusyRef.current) return;
    const pageAc = pageAbortRef.current;
    if (!pageAc || pageAc.signal.aborted) return;
    actionBusyRef.current = true;
    setBusy(true);
    setActionError(null);
    if (options) lastOptionsRef.current = options;
    try {
      const baseOpts = options ?? workflowStartOptions();
      const payload =
        action === "redo" && latestRunId
          ? { runId: latestRunId, ...baseOpts }
          : baseOpts;
      const response = await fetch(actionUrl(action), {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json", "x-portal": "student" },
        body: JSON.stringify(payload),
        signal: pageAc.signal,
      });
      const parsed = await readCourseAttempt(response);
      if (!pageAc.signal.aborted) {
        const { view, ...attempt } = parsed;
        setState({
          kind: "ready",
          attempt,
          ...(view ? { latestView: view } : {}),
        });
      }
    } catch (error) {
      if (!pageAc.signal.aborted) {
        setActionError(
          error instanceof Error ? error.message : initializationFailureMessage,
        );
      }
    } finally {
      actionBusyRef.current = false;
      if (!pageAc.signal.aborted) setBusy(false);
    }
  }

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

  async function commitSubmit({
    runId,
    signal,
  }: {
    readonly runId: string;
    readonly signal: AbortSignal;
  }): Promise<{
    readonly submittedAt: string | null;
    readonly latestView?: ProjectedView | undefined;
  }> {
    const pageAc = pageAbortRef.current;
    if (!pageAc || pageAc.signal.aborted) {
      return { submittedAt: null };
    }
    const combinedSignal = AbortSignal.any([pageAc.signal, signal]);
    refreshAbortRef.current?.abort();
    refreshAbortRef.current = null;
    actionBusyRef.current = true;
    setBusy(true);
    setActionError(null);
    try {
      const response = await fetch(actionUrl("submit"), {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json", "x-portal": "student" },
        body: JSON.stringify({ runId }),
        signal: combinedSignal,
      });
      const parsed = await readCourseAttempt(response);
      if (!combinedSignal.aborted) {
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
      return {
        submittedAt: parsed.submittedAt,
        ...(parsed.view ? { latestView: parsed.view } : {}),
      };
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
      const workflowOpts = usePracticeWorkflow
        ? (lastOptionsRef.current ?? workflowStartOptions())
        : {};
      const response = await fetch(actionUrl("redo"), {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json", "x-portal": "student" },
        body: JSON.stringify(
          usePracticeWorkflow
            ? { runId: attempt.runId, ...workflowOpts }
            : { runId: attempt.runId },
        ),
        signal: pageAc.signal,
      });
      const parsed = await readCourseAttempt(response);
      if (!pageAc.signal.aborted) {
        const { view, ...nextAttempt } = parsed;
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
        <div className="w-full space-y-4 py-8" role="status">
          <p className="text-sm text-muted-foreground">{loadingMessage}</p>
          <Skeleton className="h-32 w-full rounded-xl" />
          <Skeleton className="h-44 w-full rounded-xl" />
        </div>
      );
    case "landing_error":
      return (
        <CourseUnitLandingHttpErrorCard
          status={state.status}
          code={state.code}
          message={state.message}
          backTo={returnUrl}
          backLabel={returnLabel}
          onRetry={() => setReloadSeq((s) => s + 1)}
        />
      );
    case "landing":
      return (
        <KernelCourseUnitLandingView
          landing={state.landing}
          backTo={returnUrl}
          backLabel={returnLabel}
          busy={busy}
          error={actionError}
          onStartOrContinue={(options) => {
            void startFromLanding("attempt", options);
          }}
          onRedo={(options) => {
            void (async () => {
              const pageAc = pageAbortRef.current;
              if (!pageAc || pageAc.signal.aborted) return;
              lastOptionsRef.current = options;
              try {
                const curRes = await fetch(actionUrl("attempt"), {
                  method: "POST",
                  credentials: "include",
                  headers: { "content-type": "application/json", "x-portal": "student" },
                  body: JSON.stringify(options),
                  signal: pageAc.signal,
                });
                const curAttempt = await readCourseAttempt(curRes);
                if (pageAc.signal.aborted) return;
                if (curAttempt.submittedAt === null) {
                  const { view, ...attempt } = curAttempt;
                  setState({ kind: "ready", attempt, ...(view ? { latestView: view } : {}) });
                  return;
                }
                await startFromLanding("redo", options, curAttempt.runId);
              } catch (err) {
                if (!pageAc.signal.aborted) {
                  setActionError(err instanceof Error ? err.message : "开始新一次失败，请重试。");
                }
              }
            })();
          }}
          onOpenLatestSubmitted={() => {
            void startFromLanding("attempt");
          }}
          onViewSubmittedAttempt={(targetAttemptId) => {
            void navigate(`/s/attempts/${encodeURIComponent(targetAttemptId)}`);
          }}
        />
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
      const isSubmitted = attempt.submittedAt !== null;

      return (
        <Suspense
          fallback={
            <div className="w-full space-y-4 py-8" role="status">
              <p className="text-sm text-muted-foreground">{loadingMessage}</p>
              <Skeleton className="h-32 w-full rounded-xl" />
              <Skeleton className="h-44 w-full rounded-xl" />
            </div>
          }
        >
        <LazyKernelAttemptHost
          sectionAriaLabel={sectionLabel}
          runId={attempt.runId}
          reviewAttemptId={attempt.attemptId}
          readOnly={isSubmitted}
          latestServerView={state.latestView}
          headerTitle={landingHeading ?? heading}
          headerSubtitle={isLesson ? `讲练 · 第 ${attempt.attemptNo} 次` : `第 ${attempt.attemptNo} 次作答`}
          backHref={returnUrl}
          backLabel={returnLabel}
          feedbackMode={attempt.feedbackMode}
          isLesson={isLesson}
          wrapWorkspace={wrapWorkspace}
          hasFixedBottomBar={!isLesson}
          bottomNoticesSlot={
            actionError ? (
              <p className="text-destructive" role="alert">
                {actionError}
              </p>
            ) : undefined
          }
          adapter={{
            onBeforeSubmit: () => {
              refreshAbortRef.current?.abort();
              refreshAbortRef.current = null;
              setActionError(null);
            },
            commitSubmit: !isSubmitted ? commitSubmit : undefined,
            onCommandComplete: () => {
              void refreshAttempt();
            },
            onRedoAttempt:
              isSubmitted && attempt.allowedActions.redo && !busy
                ? () => {
                    void redoAttempt(attempt);
                  }
                : undefined,
          }}
        />
        </Suspense>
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
      isLesson
      wrapWorkspace={({ runId, spec, publicItems, children }) => (
        <Suspense fallback={children}>
          <LazyKernelLessonOutlineFrame runId={runId} spec={spec} publicItems={publicItems}>
            {children}
          </LazyKernelLessonOutlineFrame>
        </Suspense>
      )}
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
  const runtime = useOptionalPortalRuntime();
  const queryClient = useContext(QueryClientContext);
  const hasHostEnvironment = runtime !== null || queryClient !== undefined;
  const returnUrl = id ? `/s/courses/${encodeURIComponent(id)}` : "/s/courses";
  return (
    <KernelCourseRunPage
      endpoint={`/api/student/courses/${encodeURIComponent(id ?? "")}/units/${encodeURIComponent(unitId ?? "")}`}
      courseId={id}
      unitId={unitId}
      enableUnitLanding={hasHostEnvironment}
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
