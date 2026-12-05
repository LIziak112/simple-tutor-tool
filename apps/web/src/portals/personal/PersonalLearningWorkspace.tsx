import { KERNEL_ID_PATTERN, type ProjectedView, type RunId } from "@learning-kernel/core";
import { OwnClassKernelClient } from "@ownclass/web-sdk";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  kernelAssignmentAttemptSchema,
  studentAttemptContextSchema,
  type KernelAssignmentAttempt,
  type StudentAttemptContext,
  type StudentCourseItem,
} from "@tutor/contract";
import { useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { AttemptStickyActionBar } from "@/components/patterns/AttemptStickyActionBar";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { workflowStartOptions } from "@/features/practice-prefs/practice-preference-store";
import { type PortalRoutes, usePortalRuntime } from "@/features/runtime/portal-runtime";
import { AttemptReviewFacts } from "@/features/student/AttemptReviewFacts";
import { recordsReturnTarget } from "@/features/student/record-review-navigation";
import { studentCoursesKey } from "@/features/student/student-queries";
import { useStudentWorkspace } from "@/features/student/student-workspace-layout";
import { KernelRunPage } from "@/kernel/KernelRunPage";
import { callApiData } from "@/lib/api-response";

const studentHeaders = { "x-portal": "student" };
const kernel = new OwnClassKernelClient({
  baseUrl: "",
  headers: studentHeaders,
  fetchImpl: (input, init) => fetch(input, init),
});

function validRunId(value: string): value is RunId {
  return value.length <= 128 && KERNEL_ID_PATTERN.test(value);
}

function canSubmitView(view: ProjectedView | undefined): boolean {
  if (!view) return false;
  return (
    view.runCompleted ||
    (view.progress !== undefined &&
      view.progress.totalRequiredNodes > 0 &&
      view.progress.unansweredNodes === 0)
  );
}

const unitEndpoint = (courseId: string, unitId: string) =>
  `/api/student/courses/${encodeURIComponent(courseId)}/units/${encodeURIComponent(unitId)}`;

function courseAction(
  endpoint: string,
  action: "attempt" | "submit" | "redo",
  signal: AbortSignal,
  runId?: string,
  querySuffix = "",
  usePracticeWorkflow = false,
) {
  const workflowBody =
    usePracticeWorkflow && (action === "attempt" || action === "redo")
      ? workflowStartOptions()
      : {};
  const payload =
    runId === undefined ? workflowBody : { runId, ...workflowBody };
  return callApiData(kernelAssignmentAttemptSchema, () =>
    fetch(`${endpoint}/${action}${querySuffix}`, {
      credentials: "include",
      method: "POST",
      signal,
      headers: { ...studentHeaders, "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
  );
}

function wrongPracticeAction(runId: string, submit: boolean, signal: AbortSignal) {
  return callApiData(kernelAssignmentAttemptSchema, () =>
    fetch(`/api/student/wrong-practice/${encodeURIComponent(runId)}${submit ? "/submit" : ""}`, {
      credentials: "include", method: submit ? "POST" : "GET", signal,
      headers: submit ? { ...studentHeaders, "content-type": "application/json" } : studentHeaders,
      ...(submit ? { body: "{}" } : {}),
    }),
  );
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
  onSubmitted: (attempt: KernelAssignmentAttempt) => void;
  onRedo?: ((attempt: KernelAssignmentAttempt) => void) | undefined;
}) {
  useStudentWorkspace();
  const { signal, subject } = usePortalRuntime();
  const view = useQuery({
    queryKey: ["student", "personal-run-view", subject?.id, runId],
    enabled: Boolean(endpoint) && !submitted, retry: false,
    queryFn: async ({ signal: querySignal }) => {
      if (!validRunId(runId)) throw new Error("无效的练习标识。");
      const result = await kernel.getView(runId, querySignal);
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    },
  });
  const submit = useMutation({
    mutationFn: (courseEndpoint: string) =>
      courseAction(courseEndpoint, "submit", signal, runId, querySuffix, false),
    onSuccess: onSubmitted,
  });
  const redo = useMutation({
    mutationFn: (courseEndpoint: string) =>
      courseAction(
        courseEndpoint,
        "redo",
        signal,
        runId,
        querySuffix,
        usePracticeWorkflow,
      ),
    onSuccess: (next) => onRedo?.(next),
  });
  const actionError = submit.error ?? redo.error ?? view.error;
  return (
    <>
      <KernelRunPage key={`${runId}:${submitted}`} portal="student" runIdOverride={runId}
        reviewAttemptId={attemptId} readOnly={submitted} headerTitle={title} backHref={backHref} backLabel={backLabel}
        hasFixedBottomBar={Boolean(endpoint)} onCommandComplete={endpoint && !submitted ? () => { void view.refetch(); } : undefined} />
      {endpoint && (
        <AttemptStickyActionBar
          variant="fixed-bottom"
          progressText={submitted ? <span role="status">已交卷，当前为只读结果</span> : <span>进行中</span>}
          noticesSlot={actionError ? <p role="alert">{actionError.message}</p> : undefined}
          actionsSlot={
            !submitted ? (
              <Button type="button" disabled={submit.isPending || !canSubmitView(view.data)} onClick={() => submit.mutate(endpoint)}>
                {submit.isPending ? "正在交卷…" : "确认交卷"}
              </Button>
            ) : onRedo ? (
              <Button type="button" variant="outline" disabled={redo.isPending} onClick={() => redo.mutate(endpoint)}>
                {redo.isPending ? "正在开始…" : "再做一次"}
              </Button>
            ) : null
          }
        />
      )}
    </>
  );
}

function PersonalWrongRun({
  runId, attemptId, backHref, backLabel, wrongBookHref, onSubmitted,
}: {
  runId: string; attemptId: string; backHref: string; backLabel: string; wrongBookHref: string; onSubmitted: () => void;
}) {
  useStudentWorkspace();
  const { signal, subject } = usePortalRuntime();
  const cache = useQueryClient();
  const [generation, setGeneration] = useState(0);
  const wrongKey = ["student", "personal-wrong-practice", subject?.id, runId] as const;
  const wrong = useQuery({
    queryKey: wrongKey, staleTime: 0, retry: false,
    queryFn: ({ signal: querySignal }) => wrongPracticeAction(runId, false, querySignal),
  });
  const submit = useMutation({
    mutationFn: () => wrongPracticeAction(runId, true, signal),
    onSuccess: (updated) => {
      cache.setQueryData(wrongKey, updated);
      setGeneration((value) => value + 1);
      onSubmitted();
    },
  });
  if (wrong.isPending) {
    return (
      <div className="mx-auto max-w-[880px] space-y-4 py-8" role="status">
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
  const notice = submit.error?.message;
  return (
    <div>
      <KernelRunPage key={`${runId}:${generation}`} portal="student" runIdOverride={runId}
        reviewAttemptId={attemptId} readOnly={submitted} headerTitle={`错题重练 · 第 ${attempt.attemptNo} 次`}
        backHref={backHref} backLabel={backLabel} hasFixedBottomBar
        onCommandComplete={!submitted ? () => { void wrong.refetch(); } : undefined} />
      <section aria-label="错题练习交卷状态">
        <AttemptStickyActionBar
          variant="fixed-bottom"
          progressText={
            <span className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-foreground">错题重练 · 第 {attempt.attemptNo} 次</span>
              {submitted ? <Badge variant="success" role="status">已交卷</Badge> : <span className="text-xs text-muted-foreground">提交各题后，再确认整卷交卷。</span>}
            </span>
          }
          noticesSlot={notice ? <p role="alert" className="text-destructive">{notice}</p> : undefined}
          actionsSlot={
            <>
              <Button asChild variant="outline" size="sm"><Link to={wrongBookHref}>返回错题本</Link></Button>
              {!submitted && (
                <Button type="button" disabled={submit.isPending || !attempt.allowedActions.submit} onClick={() => submit.mutate()}>
                  {submit.isPending ? "正在交卷…" : "确认交卷"}
                </Button>
              )}
            </>
          }
        />
      </section>
    </div>
  );
}

function unitStatus(item: StudentCourseItem) {
  if (item.attempt?.hasDraft) return { status: "进行中", action: "继续作答" };
  if (item.attempt?.submittedCount) return { status: "已交卷", action: "查看已交卷" };
  return { status: "未开始", action: "开始练习" };
}

function CourseEntry({ courseId, unitId, backHref }: { courseId: string; unitId: string; backHref: string }) {
  const { clients, signal, subject } = usePortalRuntime();
  const cache = useQueryClient();
  const course = useQuery({
    queryKey: [...studentCoursesKey, "personal-entry", subject?.id, courseId],
    queryFn: () => clients.fetchStudentCourseApi(courseId), retry: false,
  });
  const item = course.data?.items.find((entry) => entry.kind === "unit" && entry.refId === unitId);
  const endpoint = unitEndpoint(courseId, unitId);
  const status = item && unitStatus(item);
  const [run, setRun] = useState<KernelAssignmentAttempt>();
  function accept(attempt: KernelAssignmentAttempt) {
    if (signal.aborted) return;
    setRun(attempt);
    void cache.invalidateQueries({ queryKey: studentCoursesKey });
    void cache.invalidateQueries({ queryKey: ["student", "records"] });
  }
  const open = useMutation({
    mutationFn: () => courseAction(endpoint, "attempt", signal, undefined, "", true),
    onSuccess: accept,
  });
  if (run && item) {
    return (
      <PersonalRun runId={run.runId} attemptId={run.attemptId} title={item.title}
        backHref={backHref} backLabel="返回课程目录" submitted={run.submittedAt !== null}
        endpoint={endpoint} usePracticeWorkflow onSubmitted={accept} onRedo={accept} />
    );
  }
  return (
    <PageShellContainer width="reading" className="space-y-4">
      <Link to={backHref}>返回课程目录</Link>
      {course.isPending ? <p role="status">正在读取课程练习…</p> : item ? (
        <>
          <h1 className="text-lg font-semibold">{item.title}</h1>
          <p role="status">{status?.status}</p>
          <Button type="button" disabled={open.isPending} onClick={() => open.mutate()}>{status?.action}</Button>
          {open.isError && <p role="alert">{open.error.message}</p>}
        </>
      ) : <p role="alert">{course.error?.message ?? "没有可打开的课程练习。"}</p>}
    </PageShellContainer>
  );
}

export function PersonalCourseUnitPage() {
  const { id = "", unitId = "" } = useParams();
  const { routes } = usePortalRuntime();
  return <CourseEntry key={`${id}:${unitId}`} courseId={id} unitId={unitId}
    backHref={routes.learning(id ? `courses/${encodeURIComponent(id)}` : "courses")} />;
}

function lessonBackHref(routes: PortalRoutes, id: string, courseId: string | null) {
  const suffix = courseId ? `?courseId=${encodeURIComponent(courseId)}` : "";
  if (id) return routes.learning(`lectures/${encodeURIComponent(id)}/lesson${suffix}`);
  return routes.learning(courseId ? `courses/${encodeURIComponent(courseId)}` : "lectures");
}

function LessonErrorCard({ message, backHref }: { message: backHref_type; backHref: string }) {
  return (
    <PageShellContainer width="reading" className="my-8 space-y-3 rounded-xl border border-[var(--status-danger-border)] bg-card p-6 text-sm shadow-[var(--card-shadow)]">
      <div className="font-medium text-destructive" role="alert">加载失败：{message}</div>
      <Button asChild variant="outline" size="sm"><Link to={backHref}>返回讲练概览</Link></Button>
    </PageShellContainer>
  );
}
type backHref_type = string;

function LessonRunFooter({
  attempt, busy, errorMessage, onAct,
}: {
  attempt: KernelAssignmentAttempt; busy: boolean; errorMessage?: string | undefined; onAct: (action: "submit" | "redo") => void;
}) {
  const submitted = attempt.submittedAt !== null;
  return (
    <AttemptStickyActionBar
      variant="fixed-bottom"
      progressText={
        <span className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-foreground">第 {attempt.attemptNo} 次作答</span>
          {submitted ? <Badge variant="success" role="status">已交卷，当前为只读结果</Badge> : <span className="text-xs text-muted-foreground">各题保存提交后，点击右侧按钮确认整卷交卷</span>}
        </span>
      }
      noticesSlot={errorMessage ? <p className="text-destructive" role="alert">{errorMessage}</p> : undefined}
      actionsSlot={
        !submitted ? (
          <Button type="button" disabled={busy || !attempt.allowedActions.submit} onClick={() => onAct("submit")}>
            {busy ? "正在交卷…" : "确认交卷"}
          </Button>
        ) : attempt.allowedActions.redo ? (
          <Button type="button" variant="outline" disabled={busy} onClick={() => onAct("redo")}>
            {busy ? "正在开始…" : "再做一次"}
          </Button>
        ) : null
      }
    />
  );
}

function LessonRunSession({ id, querySuffix, backHref }: { id: string; querySuffix: string; backHref: string }) {
  const { signal, subject } = usePortalRuntime();
  const cache = useQueryClient();
  const [generation, setGeneration] = useState(0);
  const endpoint = `/api/student/lectures/${encodeURIComponent(id)}/lesson`;
  const lessonKey = ["student", "personal-lesson-attempt", subject?.id, id, querySuffix] as const;
  const lesson = useQuery({
    queryKey: lessonKey, staleTime: 0, retry: false,
    queryFn: ({ signal: querySignal }) => courseAction(endpoint, "attempt", querySignal, undefined, querySuffix),
  });
  const act = useMutation({
    mutationFn: (vars: { action: "submit" | "redo"; runId: string }) =>
      courseAction(endpoint, vars.action, signal, vars.runId, querySuffix),
    onSuccess: (updated) => {
      cache.setQueryData(lessonKey, updated);
      setGeneration((value) => value + 1);
      void cache.invalidateQueries({ queryKey: studentCoursesKey });
      void cache.invalidateQueries({ queryKey: ["student", "records"] });
      void cache.invalidateQueries({ queryKey: ["student", "lesson"] });
    },
  });
  if (lesson.isPending) {
    return (
      <div className="mx-auto max-w-[880px] space-y-4 py-8" role="status">
        <p className="text-sm text-muted-foreground">正在打开边学边练工作区…</p>
        <Skeleton className="h-32 w-full rounded-xl" />
        <Skeleton className="h-44 w-full rounded-xl" />
      </div>
    );
  }
  if (lesson.isError) return <LessonErrorCard message={lesson.error.message} backHref={backHref} />;
  const attempt = lesson.data;
  return (
    <div aria-label="讲练交卷状态">
      <KernelRunPage key={`${attempt.runId}:${generation}`} portal="student" runIdOverride={attempt.runId}
        reviewAttemptId={attempt.attemptId} readOnly={attempt.submittedAt !== null}
        headerTitle="边学边练" headerSubtitle={`第 ${attempt.attemptNo} 次作答`}
        backHref={backHref} backLabel="返回讲练概览" hasFixedBottomBar
        onCommandComplete={() => { void lesson.refetch(); }} />
      <LessonRunFooter attempt={attempt} busy={act.isPending} errorMessage={act.error?.message}
        onAct={(action) => act.mutate({ action, runId: attempt.runId })} />
    </div>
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
  if (record.courseId && record.unitId) return { endpoint: unitEndpoint(record.courseId, record.unitId), querySuffix: "" };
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
    enabled: Boolean(attemptId), retry: false, staleTime: 0,
    queryFn: ({ signal }) => callApiData(studentAttemptContextSchema, () => fetch(
      `/api/student/attempts/${encodeURIComponent(attemptId)}/context`,
      { credentials: "include", headers: studentHeaders, signal },
    )),
  });
  if (query.isError || !query.data?.runId) {
    return (
      <PageShellContainer width="reading" className="space-y-4">
        <Link to={fallbackBackHref}>返回记录</Link>
        {query.isPending ? <p role="status">正在读取本人作答记录…</p> : <p role="alert">{query.error?.message ?? "作答不存在。"}</p>}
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
      <>
        <AttemptReviewFacts key={`facts:${record.attemptId}`} attemptId={record.attemptId} />
        <PersonalWrongRun key={`wrong:${record.attemptId}`} runId={runId} attemptId={record.attemptId}
          backHref={explicitReturn ?? routes.learning("wrong")} backLabel={explicitReturn ? "返回记录" : "返回错题本"}
          wrongBookHref={routes.learning("wrong")} onSubmitted={refreshAfterSubmit} />
      </>
    );
  }
  const { endpoint, querySuffix } = resolveCourseRecordEndpoint(record);
  const title = record.unitTitle ?? record.assignmentTitle ?? "作答记录";
  return (
    <>
      <AttemptReviewFacts key={`facts:${record.attemptId}`} attemptId={record.attemptId} />
      <PersonalRun key={`course:${record.attemptId}`} runId={runId} attemptId={record.attemptId}
        title={title} submitted={record.submittedAt !== null} backHref={fallbackBackHref} backLabel="返回记录"
        endpoint={endpoint} querySuffix={querySuffix} usePracticeWorkflow={Boolean(!record.lectureId)}
        onSubmitted={refreshAfterSubmit}
        onRedo={endpoint ? (next) => {
          void cache.invalidateQueries({ queryKey: studentCoursesKey });
          void cache.invalidateQueries({ queryKey: ["student", "records"] });
          void navigate(routes.learning(`attempts/${encodeURIComponent(next.attemptId)}`));
        } : undefined} />
    </>
  );
}
