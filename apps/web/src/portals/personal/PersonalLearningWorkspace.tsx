import { KERNEL_ID_PATTERN, type RunId } from "@learning-kernel/core";
import { OwnClassKernelClient } from "@ownclass/web-sdk";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  kernelAssignmentAttemptSchema,
  studentAttemptContextSchema,
  type KernelAssignmentAttempt,
  type StudentRecordRow,
  type StudentCourseItem,
} from "@tutor/contract";
import { useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { AttemptStickyActionBar } from "@/components/patterns/AttemptStickyActionBar";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Button } from "@/components/ui/button";
import { usePortalRuntime } from "@/features/runtime/portal-runtime";
import { recordsReturnTarget } from "@/features/student/record-review-navigation";
import { studentCoursesKey } from "@/features/student/student-queries";
import { useStudentWorkspace } from "@/features/student/student-workspace-layout";
import { KernelRunPage } from "@/kernel/KernelRunPage";
import { callApiData } from "@/lib/api-response";

const studentHeaders = { "x-portal": "student" };
const kernel = new OwnClassKernelClient({ baseUrl: "", headers: studentHeaders });

function validRunId(value: string): value is RunId {
  return value.length <= 128 && KERNEL_ID_PATTERN.test(value);
}
const unitEndpoint = (courseId: string, unitId: string) =>
  `/api/student/courses/${encodeURIComponent(courseId)}/units/${encodeURIComponent(unitId)}`;

function courseAction(endpoint: string, action: "attempt" | "submit", signal: AbortSignal, runId?: string) {
  return callApiData(kernelAssignmentAttemptSchema, () => fetch(`${endpoint}/${action}`, {
    credentials: "include", method: "POST", signal,
    headers: { ...studentHeaders, "content-type": "application/json" },
    body: JSON.stringify(runId === undefined ? {} : { runId }),
  }));
}

function PersonalRun({
  runId, attemptId, title, submitted, backHref, backLabel, endpoint, onSubmitted,
}: {
  runId: string;
  attemptId: string;
  title: string;
  submitted: boolean;
  backHref: string;
  backLabel: string;
  endpoint?: string | undefined;
  onSubmitted: (attempt: KernelAssignmentAttempt) => void;
}) {
  useStudentWorkspace();
  const { signal, subject } = usePortalRuntime();
  const view = useQuery({
    queryKey: ["student", "personal-run-view", subject?.id, runId],
    enabled: Boolean(endpoint) && !submitted,
    retry: false,
    queryFn: async ({ signal: querySignal }) => {
      if (!validRunId(runId)) throw new Error("无效的练习标识。");
      const result = await kernel.getView(runId, querySignal);
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    },
  });
  const submit = useMutation({
    mutationFn: (courseEndpoint: string) => courseAction(courseEndpoint, "submit", signal, runId),
    onSuccess: onSubmitted,
  });
  return (
    <>
      <KernelRunPage key={`${runId}:${submitted}`} portal="student" runIdOverride={runId}
        reviewAttemptId={attemptId} readOnly={submitted} headerTitle={title} backHref={backHref} backLabel={backLabel}
        hasFixedBottomBar={Boolean(endpoint)} onCommandComplete={endpoint && !submitted ? () => { void view.refetch(); } : undefined} />
      {endpoint && <AttemptStickyActionBar variant="fixed-bottom"
        progressText={submitted ? <span role="status">已交卷，当前为只读结果</span> : <span>进行中</span>}
        noticesSlot={submit.error || view.error ? <p role="alert">{(submit.error ?? view.error)?.message}</p> : undefined}
        actionsSlot={!submitted && (
          <Button type="button" disabled={submit.isPending || view.data?.runCompleted !== true} onClick={() => submit.mutate(endpoint)}>确认交卷</Button>
        )} />}
    </>
  );
}

function CourseEntry({ courseId, unitId, backHref }: { courseId: string; unitId: string; backHref: string }) {
  const { clients, signal, subject } = usePortalRuntime();
  const cache = useQueryClient();
  const course = useQuery({
    queryKey: [...studentCoursesKey, "personal-entry", subject?.id, courseId],
    queryFn: () => clients.fetchStudentCourseApi(courseId),
    retry: false,
  });
  const item = course.data?.items.find(entry => entry.kind === "unit" && entry.refId === unitId);
  const endpoint = unitEndpoint(courseId, unitId);
  const status = item && unitStatus(item);
  const [run, setRun] = useState<KernelAssignmentAttempt>();
  function accept(attempt: KernelAssignmentAttempt) {
    if (signal.aborted) return;
    setRun(attempt);
    void cache.invalidateQueries({ queryKey: studentCoursesKey });
    void cache.invalidateQueries({ queryKey: ["student", "records"] });
  }
  const open = useMutation({ mutationFn: () => courseAction(endpoint, "attempt", signal), onSuccess: accept });
  if (run && item) {
    return <PersonalRun runId={run.runId} attemptId={run.attemptId} title={item.title}
      backHref={backHref} backLabel="返回课程目录" submitted={run.submittedAt !== null} endpoint={endpoint} onSubmitted={accept} />;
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

function unitStatus(item: StudentCourseItem) {
  if (item.attempt?.hasDraft) return { status: "进行中", action: "继续作答" };
  if (item.attempt?.submittedCount) return { status: "已交卷", action: "查看已交卷" };
  return { status: "未开始", action: "开始练习" };
}

export function PersonalCourseUnitPage() {
  const { id = "", unitId = "" } = useParams();
  const { routes } = usePortalRuntime();
  return <CourseEntry key={`${id}:${unitId}`} courseId={id} unitId={unitId}
    backHref={routes.learning(id ? `courses/${encodeURIComponent(id)}` : "courses")} />;
}

function attemptTitle(record: StudentRecordRow) {
  return record.unitTitle ?? record.assignmentTitle ?? "作答记录";
}

export function PersonalAttemptReviewPage() {
  const { attemptId = "" } = useParams();
  const { routes, subject } = usePortalRuntime();
  const [search] = useSearchParams();
  const cache = useQueryClient();
  const backHref = recordsReturnTarget(routes, search.get("returnTo")) ?? routes.learning("records");
  const query = useQuery({
    queryKey: ["student", "personal-attempt-context", subject?.id, attemptId],
    enabled: Boolean(attemptId), retry: false, staleTime: 0,
    queryFn: ({ signal }) => callApiData(studentAttemptContextSchema, () => fetch(
      `/api/student/attempts/${encodeURIComponent(attemptId)}/context`, {
        credentials: "include", headers: studentHeaders, signal,
      },
    )),
  });
  if (query.isError || !query.data?.runId) {
    return <PageShellContainer width="reading" className="space-y-4">
      <Link to={backHref}>返回记录</Link>
      {query.isPending ? <p role="status">正在读取本人作答记录…</p> : <p role="alert">{query.error?.message ?? "作答不存在。"}</p>}
    </PageShellContainer>;
  }
  const record = query.data;
  const endpoint = record.sourceType === "course" && record.courseId && record.unitId
    ? unitEndpoint(record.courseId, record.unitId) : undefined;
  return <PersonalRun key={record.attemptId} runId={query.data.runId} attemptId={record.attemptId}
    title={attemptTitle(record)} submitted={record.submittedAt !== null} backHref={backHref} backLabel="返回记录"
    endpoint={endpoint} onSubmitted={() => {
      void query.refetch();
      void cache.invalidateQueries({ queryKey: studentCoursesKey });
      void cache.invalidateQueries({ queryKey: ["student", "records"] });
    }} />;
}
