import type { ProjectedView } from "@learning-kernel/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type KernelAssignmentAttempt,
  kernelAssignmentAttemptSchema,
  type StudentAttemptContext,
  studentAttemptContextSchema,
  type StudentCourseDetailData,
  type StudentCourseItem,
  type StudentUnitLandingData,
} from "@tutor/contract";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { workflowStartOptions } from "@/features/practice-prefs/practice-preference-store";
import { type PortalRoutes, usePortalRuntime } from "@/features/runtime/portal-runtime";
import { recordsReturnTarget } from "@/features/student/record-review-navigation";
import { studentCoursesKey } from "@/features/student/student-queries";
import { useStudentWorkspace } from "@/features/student/student-workspace-layout";
import { KernelAttemptHost } from "@/kernel/KernelAttemptHost";
import {
  CourseUnitLandingHttpErrorCard,
  type CourseUnitStartOptionsPayload,
  fetchCourseUnitLanding,
  KernelCourseUnitLandingView,
} from "@/kernel/KernelCourseUnitLandingView";
import { KernelLessonOutlineFrame } from "@/kernel/KernelLessonOutlineFrame";
import { projectedViewPayloadSchema } from "@/kernel/KernelRunPage";
import { ApiError, callApiData, isAbortReason } from "@/lib/api-response";

const studentHeaders = { "x-portal": "student" };
const attemptWithViewSchema = kernelAssignmentAttemptSchema.extend({
  view: projectedViewPayloadSchema.optional(),
});
type AttemptWithOptionalView = KernelAssignmentAttempt & {
  readonly view?: ProjectedView | undefined;
};

const unitEndpoint = (courseId: string, unitId: string) =>
  `/api/student/courses/${encodeURIComponent(courseId)}/units/${encodeURIComponent(unitId)}`;

function courseAction(
  endpoint: string,
  action: "attempt" | "submit" | "redo",
  signal: AbortSignal,
  runId?: string,
  querySuffix = "",
  usePracticeWorkflow = false,
  customOptions?: CourseUnitStartOptionsPayload,
): Promise<AttemptWithOptionalView> {
  const workflowBody =
    usePracticeWorkflow && (action === "attempt" || action === "redo")
      ? (customOptions ?? workflowStartOptions())
      : {};
  const payload =
    runId === undefined ? workflowBody : { runId, ...workflowBody };
  return callApiData(attemptWithViewSchema, () =>
    fetch(`${endpoint}/${action}${querySuffix}`, {
      credentials: "include",
      method: "POST",
      signal,
      headers: { ...studentHeaders, "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
  );
}

function wrongPracticeAction(
  runId: string,
  submit: boolean,
  signal: AbortSignal,
): Promise<AttemptWithOptionalView> {
  return callApiData(attemptWithViewSchema, () =>
    fetch(`/api/student/wrong-practice/${encodeURIComponent(runId)}${submit ? "/submit" : ""}`, {
      credentials: "include",
      method: submit ? "POST" : "GET",
      signal,
      headers: submit
        ? { ...studentHeaders, "content-type": "application/json" }
        : studentHeaders,
      ...(submit ? { body: "{}" } : {}),
    }),
  );
}

function synthesizeFallbackUnitLanding(
  course: StudentCourseDetailData,
  item: StudentCourseItem,
  fallbackUnitId: string,
): StudentUnitLandingData {
  const att = item.attempt;
  return {
    courseId: course.id,
    courseName: course.name,
    unitId: item.refId ?? fallbackUnitId,
    title: item.title,
    topic: null,
    questionCount: item.questionCount ?? 0,
    typeDistribution: {},
    practiceRecommendation: null,
    attempts: [],
    summary: att
      ? {
          count: att.count,
          submittedCount: att.submittedCount,
          hasDraft: att.hasDraft,
          firstScore: att.firstScore ?? null,
          latestScore: att.latestScore ?? null,
          bestScore: att.bestScore ?? null,
          pendingCount: att.pendingCount ?? 0,
          ...(att.firstResultCounts ? { firstResultCounts: att.firstResultCounts } : {}),
          ...(att.latestResultCounts ? { latestResultCounts: att.latestResultCounts } : {}),
          ...(att.bestResultCounts ? { bestResultCounts: att.bestResultCounts } : {}),
        }
      : null,
  };
}

function PersonalRun({
  runId,
  attemptId,
  title,
  submitted,
  backHref,
  backLabel,
  endpoint,
  querySuffix = "",
  usePracticeWorkflow = false,
  isLesson = false,
  feedbackMode,
  startedAt,
  latestView,
  lastStartOptions,
  onSubmitted,
  onRedo,
}: {
  runId: string;
  attemptId: string;
  title: string;
  submitted: boolean;
  backHref: string;
  backLabel: string;
  endpoint?: string | undefined;
  querySuffix?: string | undefined;
  usePracticeWorkflow?: boolean | undefined;
  isLesson?: boolean | undefined;
  feedbackMode?: "per_question" | "after_attempt" | undefined;
  startedAt?: string | undefined;
  latestView?: ProjectedView | undefined;
  lastStartOptions?: CourseUnitStartOptionsPayload | undefined;
  onSubmitted: (attempt: AttemptWithOptionalView) => void;
  onRedo?: ((attempt: AttemptWithOptionalView) => void) | undefined;
}) {
  useStudentWorkspace();
  const { signal: portalSignal } = usePortalRuntime();

  const submit = useMutation({
    mutationFn: async (vars: { readonly courseEndpoint: string; readonly hostSignal: AbortSignal; readonly targetRunId: string }) =>
      courseAction(
        vars.courseEndpoint,
        "submit",
        AbortSignal.any([portalSignal, vars.hostSignal]),
        vars.targetRunId,
        querySuffix,
        false,
      ),
    onSuccess: onSubmitted,
  });

  const redo = useMutation({
    mutationFn: (courseEndpoint: string) =>
      courseAction(
        courseEndpoint,
        "redo",
        portalSignal,
        runId,
        querySuffix,
        usePracticeWorkflow,
        lastStartOptions,
      ),
    onSuccess: (next) => onRedo?.(next),
  });

  return (
    <KernelAttemptHost
      runId={runId}
      reviewAttemptId={attemptId}
      readOnly={submitted}
      latestServerView={latestView}
      headerTitle={title}
      backHref={backHref}
      backLabel={backLabel}
      feedbackMode={feedbackMode}
      startedAt={startedAt}
      isLesson={isLesson}
      wrapWorkspace={
        isLesson
          ? ({ runId: rId, spec, publicItems, children }) => (
              <KernelLessonOutlineFrame runId={rId} spec={spec} publicItems={publicItems}>
                {children}
              </KernelLessonOutlineFrame>
            )
          : undefined
      }
      hasFixedBottomBar={!isLesson && Boolean(endpoint)}
      bottomNoticesSlot={
        redo.error ? (
          <p role="alert" className="text-destructive">
            {redo.error.message}
          </p>
        ) : undefined
      }
      adapter={{
        commitSubmit:
          endpoint && !submitted
            ? async ({ runId: targetRunId, signal: hostSignal }) => {
                const updated = await submit.mutateAsync({
                  courseEndpoint: endpoint,
                  hostSignal,
                  targetRunId,
                });
                return {
                  submittedAt: updated.submittedAt,
                  ...(updated.view ? { latestView: updated.view } : {}),
                };
              }
            : undefined,
        onRedoAttempt:
          endpoint && submitted && onRedo && !redo.isPending
            ? () => {
                redo.mutate(endpoint);
              }
            : undefined,
      }}
    />
  );
}

function PersonalWrongRun({
  runId,
  attemptId,
  backHref,
  backLabel,
  wrongBookHref,
  onSubmitted,
}: {
  runId: string;
  attemptId: string;
  backHref: string;
  backLabel: string;
  wrongBookHref: string;
  onSubmitted: () => void;
}) {
  useStudentWorkspace();
  const { signal: portalSignal, subject } = usePortalRuntime();
  const cache = useQueryClient();
  const wrongKey = ["student", "personal-wrong-practice", subject?.id, runId] as const;
  const wrong = useQuery({
    queryKey: wrongKey,
    staleTime: 0,
    retry: false,
    queryFn: ({ signal: querySignal }) => wrongPracticeAction(runId, false, querySignal),
  });
  const submit = useMutation({
    mutationFn: async (vars: { readonly targetRunId: string; readonly hostSignal: AbortSignal }) =>
      wrongPracticeAction(
        vars.targetRunId,
        true,
        AbortSignal.any([portalSignal, vars.hostSignal]),
      ),
    onSuccess: (updated) => {
      cache.setQueryData(wrongKey, updated);
      onSubmitted();
    },
  });

  if (wrong.isPending) {
    return (
      <div className="w-full space-y-4 py-8" role="status">
        <p className="text-sm text-muted-foreground">正在加载错题重练…</p>
        <Skeleton className="h-32 w-full rounded-xl" />
      </div>
    );
  }
  if (wrong.isError) {
    return (
      <PageShellContainer width="reading" className="space-y-4">
        <Link to={backHref}>{backLabel}</Link>
        <p role="alert">{wrong.error.message}</p>
      </PageShellContainer>
    );
  }
  const attempt = wrong.data;
  const submitted = attempt.submittedAt !== null;

  return (
    <KernelAttemptHost
      sectionAriaLabel="错题练习交卷状态"
      runId={runId}
      reviewAttemptId={attemptId}
      readOnly={submitted}
      latestServerView={attempt.view}
      headerTitle={`错题重练 · 第 ${attempt.attemptNo} 次`}
      backHref={backHref}
      backLabel={backLabel}
      feedbackMode={attempt.feedbackMode}
      hasFixedBottomBar
      extraBottomActions={
        <Button
          asChild
          variant="outline"
          size="sm"
          className="min-h-10 max-md:min-h-11 pointer-coarse:min-h-11"
        >
          <Link to={wrongBookHref}>返回错题本</Link>
        </Button>
      }
      adapter={{
        onBeforeSubmit: () => {
          void cache.cancelQueries({ queryKey: wrongKey });
        },
        commitSubmit: !submitted
          ? async ({ runId: targetRunId, signal: hostSignal }) => {
              const updated = await submit.mutateAsync({ targetRunId, hostSignal });
              return {
                submittedAt: updated.submittedAt,
                ...(updated.view ? { latestView: updated.view } : {}),
              };
            }
          : undefined,
        onCommandComplete: !submitted
          ? () => {
              void wrong.refetch();
            }
          : undefined,
      }}
    />
  );
}

type ResolvedUnitEntryData =
  | { readonly kind: "landing"; readonly data: StudentUnitLandingData }
  | {
      readonly kind: "http_error";
      readonly status: number;
      readonly code: string;
      readonly message: string;
    }
  | { readonly kind: "auto_start" }
  | { readonly kind: "missing"; readonly message: string };

function CourseEntry({
  courseId,
  unitId,
  backHref,
}: {
  courseId: string;
  unitId: string;
  backHref: string;
}) {
  const { clients, routes, signal, subject } = usePortalRuntime();
  const navigate = useNavigate();
  const cache = useQueryClient();
  const endpoint = unitEndpoint(courseId, unitId);
  const [run, setRun] = useState<AttemptWithOptionalView>();
  const [lastOptions, setLastOptions] = useState<CourseUnitStartOptionsPayload>();
  const autoStartTriggeredRef = useRef(false);

  const entryQuery = useQuery({
    queryKey: [...studentCoursesKey, "personal-unit-landing", subject?.id, courseId, unitId],
    retry: false,
    queryFn: async ({ signal: querySignal }): Promise<ResolvedUnitEntryData> => {
      const outcome = await fetchCourseUnitLanding(courseId, unitId, querySignal);
      if (outcome.kind === "ok") {
        return { kind: "landing", data: outcome.data };
      }
      if (outcome.kind === "http_error") {
        return outcome;
      }
      try {
        const course = await clients.fetchStudentCourseApi(courseId);
        const item = course.items.find(
          (entry) => entry.kind === "unit" && entry.refId === unitId,
        );
        if (item) {
          return {
            kind: "landing",
            data: synthesizeFallbackUnitLanding(course, item, unitId),
          };
        }
        return { kind: "missing", message: "没有可打开的课程练习。" };
      } catch (err) {
        if (isAbortReason(err)) throw err;
        if (err instanceof ApiError) {
          return {
            kind: "http_error",
            status: err.status,
            code: err.code,
            message: err.message,
          };
        }
        return { kind: "auto_start" };
      }
    },
  });

  function accept(attempt: AttemptWithOptionalView) {
    if (signal.aborted) return;
    setRun(attempt);
    void cache.invalidateQueries({ queryKey: studentCoursesKey });
    void cache.invalidateQueries({ queryKey: ["student", "records"] });
  }

  const open = useMutation({
    mutationFn: async (vars: {
      readonly action: "attempt" | "redo";
      readonly options?: CourseUnitStartOptionsPayload | undefined;
    }) => {
      if (vars.options) setLastOptions(vars.options);
      if (vars.action === "attempt") {
        return courseAction(endpoint, "attempt", signal, undefined, "", true, vars.options);
      }
      const cur = await courseAction(endpoint, "attempt", signal, undefined, "", true, vars.options);
      if (cur.submittedAt === null) return cur;
      return courseAction(endpoint, "redo", signal, cur.runId, "", true, vars.options);
    },
    onSuccess: accept,
  });

  useEffect(() => {
    if (entryQuery.data?.kind !== "auto_start" || autoStartTriggeredRef.current || run) {
      return;
    }
    autoStartTriggeredRef.current = true;
    open.mutate({ action: "attempt" });
  }, [entryQuery.data, open, run]);

  const resolvedTitle =
    entryQuery.data?.kind === "landing" ? entryQuery.data.data.title : "课程练习";

  if (run) {
    return (
      <PersonalRun
        runId={run.runId}
        attemptId={run.attemptId}
        title={resolvedTitle}
        backHref={backHref}
        backLabel="返回课程目录"
        submitted={run.submittedAt !== null}
        endpoint={endpoint}
        usePracticeWorkflow
        feedbackMode={run.feedbackMode}
        latestView={run.view}
        lastStartOptions={lastOptions}
        onSubmitted={accept}
        onRedo={accept}
      />
    );
  }

  if (entryQuery.isPending || entryQuery.data?.kind === "auto_start") {
    return (
      <PageShellContainer width="reading" className="space-y-4 py-6">
        <Link to={backHref}>返回课程目录</Link>
        {open.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {open.error.message}
          </p>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            正在读取课程练习…
          </p>
        )}
      </PageShellContainer>
    );
  }

  if (entryQuery.isError) {
    return (
      <PageShellContainer width="reading" className="space-y-4 py-6">
        <Link to={backHref}>返回课程目录</Link>
        <p role="alert" className="text-sm text-destructive">
          {entryQuery.error.message}
        </p>
      </PageShellContainer>
    );
  }

  if (entryQuery.data.kind === "http_error") {
    return (
      <CourseUnitLandingHttpErrorCard
        status={entryQuery.data.status}
        code={entryQuery.data.code}
        message={entryQuery.data.message}
        backTo={backHref}
        backLabel="返回课程目录"
        onRetry={() => {
          void entryQuery.refetch();
        }}
      />
    );
  }

  if (entryQuery.data.kind === "missing") {
    return (
      <PageShellContainer width="reading" className="space-y-4 py-6">
        <Link to={backHref}>返回课程目录</Link>
        <p role="alert">{entryQuery.data.message}</p>
      </PageShellContainer>
    );
  }

  return (
    <KernelCourseUnitLandingView
      landing={entryQuery.data.data}
      backTo={backHref}
      backLabel="返回课程目录"
      busy={open.isPending}
      error={open.error?.message ?? null}
      onStartOrContinue={(options) => open.mutate({ action: "attempt", options })}
      onRedo={(options) => open.mutate({ action: "redo", options })}
      onOpenLatestSubmitted={() => open.mutate({ action: "attempt" })}
      onViewSubmittedAttempt={(targetAttemptId) => {
        void navigate(routes.learning(`attempts/${encodeURIComponent(targetAttemptId)}`));
      }}
    />
  );
}

export function PersonalCourseUnitPage() {
  const { id = "", unitId = "" } = useParams();
  const { routes } = usePortalRuntime();
  return (
    <CourseEntry
      key={`${id}:${unitId}`}
      courseId={id}
      unitId={unitId}
      backHref={routes.learning(id ? `courses/${encodeURIComponent(id)}` : "courses")}
    />
  );
}

function lessonBackHref(routes: PortalRoutes, id: string, courseId: string | null) {
  const suffix = courseId ? `?courseId=${encodeURIComponent(courseId)}` : "";
  if (id) return routes.learning(`lectures/${encodeURIComponent(id)}/lesson${suffix}`);
  return routes.learning(courseId ? `courses/${encodeURIComponent(courseId)}` : "lectures");
}

function LessonErrorCard({ message, backHref }: { message: string; backHref: string }) {
  return (
    <PageShellContainer
      width="reading"
      className="my-8 space-y-3 rounded-xl border border-[var(--status-danger-border)] bg-card p-6 text-sm shadow-[var(--card-shadow)]"
    >
      <div className="font-medium text-destructive" role="alert">
        加载失败：{message}
      </div>
      <Button asChild variant="outline" size="sm">
        <Link to={backHref}>返回讲练概览</Link>
      </Button>
    </PageShellContainer>
  );
}

function LessonRunSession({
  id,
  querySuffix,
  backHref,
}: {
  id: string;
  querySuffix: string;
  backHref: string;
}) {
  const { signal: portalSignal, subject } = usePortalRuntime();
  const cache = useQueryClient();
  const endpoint = `/api/student/lectures/${encodeURIComponent(id)}/lesson`;
  const lessonKey = ["student", "personal-lesson-attempt", subject?.id, id, querySuffix] as const;
  const lesson = useQuery({
    queryKey: lessonKey,
    staleTime: 0,
    retry: false,
    queryFn: ({ signal: querySignal }) =>
      courseAction(endpoint, "attempt", querySignal, undefined, querySuffix),
  });
  const submit = useMutation({
    mutationFn: (vars: { readonly runId: string; readonly hostSignal: AbortSignal }) =>
      courseAction(
        endpoint,
        "submit",
        AbortSignal.any([portalSignal, vars.hostSignal]),
        vars.runId,
        querySuffix,
      ),
    onSuccess: (updated) => {
      cache.setQueryData(lessonKey, updated);
      void cache.invalidateQueries({ queryKey: studentCoursesKey });
      void cache.invalidateQueries({ queryKey: ["student", "records"] });
      void cache.invalidateQueries({ queryKey: ["student", "lesson"] });
    },
  });
  const redo = useMutation({
    mutationFn: (targetRunId: string) =>
      courseAction(endpoint, "redo", portalSignal, targetRunId, querySuffix),
    onSuccess: (updated) => {
      cache.setQueryData(lessonKey, updated);
      void cache.invalidateQueries({ queryKey: studentCoursesKey });
      void cache.invalidateQueries({ queryKey: ["student", "records"] });
      void cache.invalidateQueries({ queryKey: ["student", "lesson"] });
    },
  });

  if (lesson.isPending) {
    return (
      <div className="w-full space-y-4 py-8" role="status">
        <p className="text-sm text-muted-foreground">正在打开边学边练工作区…</p>
        <Skeleton className="h-32 w-full rounded-xl" />
        <Skeleton className="h-44 w-full rounded-xl" />
      </div>
    );
  }
  if (lesson.isError) return <LessonErrorCard message={lesson.error.message} backHref={backHref} />;
  const attempt = lesson.data;
  const submitted = attempt.submittedAt !== null;

  return (
    <KernelAttemptHost
      sectionAriaLabel="讲练交卷状态"
      runId={attempt.runId}
      reviewAttemptId={attempt.attemptId}
      readOnly={submitted}
      latestServerView={attempt.view}
      headerTitle="边学边练"
      headerSubtitle={`第 ${attempt.attemptNo} 次作答`}
      backHref={backHref}
      backLabel="返回讲练概览"
      feedbackMode={attempt.feedbackMode}
      isLesson
      wrapWorkspace={({ runId, spec, publicItems, children }) => (
        <KernelLessonOutlineFrame runId={runId} spec={spec} publicItems={publicItems}>
          {children}
        </KernelLessonOutlineFrame>
      )}
      hasFixedBottomBar={false}
      bottomNoticesSlot={
        redo.error ? (
          <p className="text-destructive" role="alert">
            {redo.error.message}
          </p>
        ) : undefined
      }
      adapter={{
        onBeforeSubmit: () => {
          void cache.cancelQueries({ queryKey: lessonKey });
        },
        commitSubmit: !submitted
          ? async ({ runId: targetRunId, signal: hostSignal }) => {
              const updated = await submit.mutateAsync({ runId: targetRunId, hostSignal });
              return {
                submittedAt: updated.submittedAt,
                ...(updated.view ? { latestView: updated.view } : {}),
              };
            }
          : undefined,
        onRedoAttempt:
          submitted && attempt.allowedActions.redo && !redo.isPending
            ? () => {
                redo.mutate(attempt.runId);
              }
            : undefined,
        onCommandComplete: () => {
          void lesson.refetch();
        },
      }}
    />
  );
}

export function PersonalLessonRunPage() {
  useStudentWorkspace();
  const { id = "" } = useParams<{ id: string }>();
  const [search] = useSearchParams();
  const { routes } = usePortalRuntime();
  const courseId = search.get("courseId");
  const querySuffix = courseId ? `?courseId=${encodeURIComponent(courseId)}` : "";
  const backHref = lessonBackHref(routes, id, courseId);
  if (!id) return <LessonErrorCard message="缺少讲义 ID。" backHref={backHref} />;
  return <LessonRunSession key={`${id}:${querySuffix}`} id={id} querySuffix={querySuffix} backHref={backHref} />;
}

function resolveCourseRecordEndpoint(record: StudentAttemptContext) {
  if (record.sourceType !== "course") return { endpoint: undefined, querySuffix: "" };
  if (record.lectureId) {
    return {
      endpoint: `/api/student/lectures/${encodeURIComponent(record.lectureId)}/lesson`,
      querySuffix: record.courseId ? `?courseId=${encodeURIComponent(record.courseId)}` : "",
    };
  }
  if (record.courseId && record.unitId) {
    return { endpoint: unitEndpoint(record.courseId, record.unitId), querySuffix: "" };
  }
  return { endpoint: undefined, querySuffix: "" };
}

export function PersonalAttemptReviewPage() {
  const { attemptId = "" } = useParams();
  const { routes, subject } = usePortalRuntime();
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const cache = useQueryClient();
  const explicitReturn = recordsReturnTarget(routes, search.get("returnTo"));
  const fallbackBackHref = explicitReturn ?? routes.learning("records");
  const query = useQuery({
    queryKey: ["student", "personal-attempt-context", subject?.id, attemptId],
    enabled: Boolean(attemptId),
    retry: false,
    staleTime: 0,
    queryFn: ({ signal }) =>
      callApiData(studentAttemptContextSchema, () =>
        fetch(`/api/student/attempts/${encodeURIComponent(attemptId)}/context`, {
          credentials: "include",
          headers: studentHeaders,
          signal,
        }),
      ),
  });
  if (query.isError || !query.data?.runId) {
    return (
      <PageShellContainer width="reading" className="space-y-4">
        <Link to={fallbackBackHref}>返回记录</Link>
        {query.isPending ? (
          <p role="status">正在读取本人作答记录…</p>
        ) : (
          <p role="alert">{query.error?.message ?? "作答不存在。"}</p>
        )}
      </PageShellContainer>
    );
  }
  const record = query.data;
  const runId = query.data.runId;
  const refreshAfterSubmit = () => {
    void query.refetch();
    void cache.invalidateQueries({ queryKey: studentCoursesKey });
    void cache.invalidateQueries({ queryKey: ["student", "records"] });
    void cache.invalidateQueries({ queryKey: ["student", "wrong-questions"] });
  };
  if (record.sourceType === "wrong") {
    return (
      <PersonalWrongRun
        key={`wrong:${record.attemptId}`}
        runId={runId}
        attemptId={record.attemptId}
        backHref={explicitReturn ?? routes.learning("wrong")}
        backLabel={explicitReturn ? "返回记录" : "返回错题本"}
        wrongBookHref={routes.learning("wrong")}
        onSubmitted={refreshAfterSubmit}
      />
    );
  }
  const { endpoint, querySuffix } = resolveCourseRecordEndpoint(record);
  const title = record.unitTitle ?? record.assignmentTitle ?? "作答记录";
  const isLessonRecord = Boolean(record.lectureId);
  return (
    <PersonalRun
      key={`course:${record.attemptId}`}
      runId={runId}
      attemptId={record.attemptId}
      title={title}
      submitted={record.submittedAt !== null}
      backHref={fallbackBackHref}
      backLabel="返回记录"
      endpoint={endpoint}
      querySuffix={querySuffix}
      usePracticeWorkflow={!isLessonRecord}
      isLesson={isLessonRecord}
      startedAt={record.startedAt}
      onSubmitted={refreshAfterSubmit}
      onRedo={
        endpoint
          ? (next) => {
              void cache.invalidateQueries({ queryKey: studentCoursesKey });
              void cache.invalidateQueries({ queryKey: ["student", "records"] });
              void navigate(routes.learning(`attempts/${encodeURIComponent(next.attemptId)}`));
            }
          : undefined
      }
    />
  );
}
