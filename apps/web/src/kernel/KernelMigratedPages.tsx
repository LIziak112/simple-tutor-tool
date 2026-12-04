/**
 * Migrated Legacy Portal Routes -> Decoupled 3-Kernel / 4-DB Pages
 *
 * Replaces execution & grading routes in `App.tsx` with zero imports from
 * `apps/web/src/features/{ink,annotation,student-ai,attempt,teacher-attempts}`.
 */
import { OwnClassKernelClient } from "@ownclass/web-sdk";
import {
  type KernelAssignmentAttempt,
  kernelAssignmentAttemptSchema,
  type TeacherAttemptDetailData,
  teacherAttemptDetailDataSchema,
  teacherAttemptListDataSchema,
  type WrongQuestionsData,
  wrongQuestionsDataSchema,
} from "@tutor/contract";
import { ArrowLeft, BookX, Bot, PenLine } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { z } from "zod";
import { AttemptStickyActionBar } from "../components/patterns/AttemptStickyActionBar.js";
import { EmptyState } from "../components/patterns/EmptyState.js";
import { ErrorState } from "../components/patterns/ErrorState.js";
import { PageHeader } from "../components/patterns/PageHeader.js";
import { PageShellContainer } from "../components/patterns/PageShellContainer.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { Skeleton } from "../components/ui/skeleton.js";
import { RichMarkdown } from "../features/markdown/RichMarkdown.js";
import { useOptionalPortalRuntime } from "../features/runtime/portal-runtime.js";
import { useStudentWorkspace } from "../features/student/student-workspace-layout.js";
import { KernelAiCompanionPanel } from "./KernelAiCompanionPanel.js";
import { type KernelInkDoc, KernelInkPad } from "./KernelInkPad.js";
import { KernelRunPage } from "./KernelRunPage.js";

export { KernelStudentAssignmentAttemptPage } from "./KernelAssignmentPage.js";
export { KernelStudentAttemptPage } from "./KernelStudentAttemptPage.js";

type TeacherAttemptRouteState =
  | { readonly kind: "loading" }
  | { readonly kind: "not_found"; readonly message: string }
  | {
      readonly kind: "ready";
      readonly resolvedRunId: string;
      readonly meta: TeacherAttemptDetailData | null;
    };

/**
 * Replaces legacy `/t/data/attempts/:id` (`AttemptDetailPage`).
 * Seamlessly resolves both `run_...` IDs (from `/t/data`) and `attemptId` UUIDs
 * (from `InsightsMatrix`, `FocusCard`, and `StudentHomePage`), hydrating
 * `KernelTeacherGradingWorkspace` with student/course metadata and reference solutions.
 */
export function KernelTeacherAttemptDetailPage() {
  const { id } = useParams<{ id: string }>();
  const runtime = useOptionalPortalRuntime();
  const dataHref = runtime ? runtime.routes.management("data") : "/t/data";
  const pendingQueueHref = runtime
    ? runtime.routes.management("data/pending")
    : "/t/data/pending";
  const [state, setState] = useState<TeacherAttemptRouteState>({
    kind: "loading",
  });

  useEffect(() => {
    if (!id) {
      setState({ kind: "not_found", message: "缺少作答记录标识。" });
      return;
    }
    const ac = new AbortController();
    setState({ kind: "loading" });

    void (async () => {
      try {
        const detailPromise = fetch(
          `/api/teacher/attempts/${encodeURIComponent(id)}`,
          {
            credentials: "include",
            headers: { "x-portal": "teacher" },
            signal: ac.signal,
          },
        );
        const listPromise = id.startsWith("run_")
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
        } else if (detailRes.status === 404 && !id.startsWith("run_")) {
          setState({
            kind: "not_found",
            message: "这份作答记录不存在，或不属于当前教师名下的学生。",
          });
          return;
        }

        let resolvedRunId = id;
        if (listRes && listRes.ok) {
          const listParsed = z
            .object({ ok: z.literal(true), data: teacherAttemptListDataSchema })
            .safeParse(await listRes.json());
          if (listParsed.success) {
            const matched = listParsed.data.data.attempts.find(
              (row) => row.attemptId === id || row.runId === id,
            );
            if (matched?.runId) resolvedRunId = matched.runId;
          }
        }

        if (!ac.signal.aborted) {
          setState({ kind: "ready", resolvedRunId, meta });
        }
      } catch {
        if (!ac.signal.aborted) {
          setState({ kind: "ready", resolvedRunId: id, meta: null });
        }
      }
    })();

    return () => ac.abort();
  }, [id]);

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

const courseAttemptErrorSchema = z.object({ message: z.string().optional() });

async function readCourseAttempt(
  response: Response,
): Promise<KernelAssignmentAttempt> {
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
    .object({ ok: z.literal(true), data: kernelAssignmentAttemptSchema })
    .parse(body).data;
}

type CourseAttemptState =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly attempt: KernelAssignmentAttempt };

type KernelCourseRunPageProps = {
  readonly endpoint: string;
  readonly querySuffix?: string | undefined;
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
  const [generation, setGeneration] = useState(0);
  const controller = useRef<AbortController | null>(null);
  const inFlight = useRef(false);
  const actionUrl = (action: "attempt" | "submit" | "redo") =>
    `${endpoint}/${action}${querySuffix}`;

  useEffect(() => {
    const ac = new AbortController();
    controller.current = ac;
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
      body: JSON.stringify({}),
      signal: ac.signal,
    })
      .then(readCourseAttempt)
      .then((attempt) => {
        if (!ac.signal.aborted) setState({ kind: "ready", attempt });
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
    return () => ac.abort();
  }, [
    endpoint,
    initializationFailureMessage,
    missingIdentityMessage,
    querySuffix,
    validIdentity,
  ]);

  async function refreshAttempt(): Promise<void> {
    const ac = controller.current;
    if (!ac || ac.signal.aborted) return;
    try {
      const response = await fetch(actionUrl("attempt"), {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json", "x-portal": "student" },
        body: JSON.stringify({}),
        signal: ac.signal,
      });
      const attempt = await readCourseAttempt(response);
      if (!ac.signal.aborted) setState({ kind: "ready", attempt });
    } catch (error) {
      if (!ac.signal.aborted) {
        setActionError(
          error instanceof Error
            ? error.message
            : "状态更新失败，请刷新后重试。",
        );
      }
    }
  }

  async function submitAttempt(
    attempt: KernelAssignmentAttempt,
  ): Promise<void> {
    if (inFlight.current) return;
    const ac = controller.current;
    if (!ac || ac.signal.aborted) return;
    inFlight.current = true;
    setBusy(true);
    setActionError(null);
    try {
      const response = await fetch(actionUrl("submit"), {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json", "x-portal": "student" },
        body: JSON.stringify({ runId: attempt.runId }),
        signal: ac.signal,
      });
      const submitted = await readCourseAttempt(response);
      if (!ac.signal.aborted) {
        setState({ kind: "ready", attempt: submitted });
        setGeneration((value) => value + 1);
      }
    } catch (error) {
      if (!ac.signal.aborted) {
        setActionError(
          error instanceof Error ? error.message : "交卷失败，请重试。",
        );
      }
    } finally {
      inFlight.current = false;
      if (!ac.signal.aborted) setBusy(false);
    }
  }

  async function redoAttempt(attempt: KernelAssignmentAttempt): Promise<void> {
    if (inFlight.current) return;
    const ac = controller.current;
    if (!ac || ac.signal.aborted) return;
    inFlight.current = true;
    setBusy(true);
    setActionError(null);
    try {
      const response = await fetch(actionUrl("redo"), {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json", "x-portal": "student" },
        body: JSON.stringify({ runId: attempt.runId }),
        signal: ac.signal,
      });
      const nextAttempt = await readCourseAttempt(response);
      if (!ac.signal.aborted) {
        setState({ kind: "ready", attempt: nextAttempt });
        setGeneration((value) => value + 1);
      }
    } catch (error) {
      if (!ac.signal.aborted) {
        setActionError(
          error instanceof Error ? error.message : "开始新一次失败，请重试。",
        );
      }
    } finally {
      inFlight.current = false;
      if (!ac.signal.aborted) setBusy(false);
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
      return (
        <div aria-label={sectionLabel}>
          <KernelRunPage
            key={`${attempt.runId}:${generation}`}
            portal="student"
            runIdOverride={attempt.runId}
            reviewAttemptId={attempt.attemptId}
            readOnly={attempt.submittedAt !== null}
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
                    disabled={busy || !attempt.allowedActions.submit}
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

/** Replaces legacy `/s/lectures/:id/lesson/run` (`StudentLessonPage`). */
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

/** Replaces legacy `/s/courses/:id/units/:unitId` (`StudentCourseUnitPage`). */
export function KernelStudentCourseUnitRunPage() {
  const { id, unitId } = useParams<{ id: string; unitId: string }>();
  const returnUrl = id ? `/s/courses/${encodeURIComponent(id)}` : "/s/courses";
  return (
    <KernelCourseRunPage
      endpoint={`/api/student/courses/${encodeURIComponent(id ?? "")}/units/${encodeURIComponent(unitId ?? "")}`}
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

/** Retained export for standalone kernel ink pad tests (`@ownclass/ink-kit`). */
export function KernelInkFeelPage({
  embedded = false,
}: {
  readonly embedded?: boolean | undefined;
}) {
  const [doc, setDoc] = useState<KernelInkDoc | undefined>(undefined);
  const strokeCount = doc?.strokes.filter((s) => !s.deleted).length ?? 0;

  return (
    <PageShellContainer
      width="reading"
      padded={!embedded}
      className={embedded ? "space-y-4 p-4" : "space-y-5"}
    >
      <PageHeader
        compact={embedded}
        icon={<PenLine className="size-5" />}
        title="手写笔触与防误触调校"
        description="支持手写笔压感采样、手掌防误触、整笔擦除与多步撤销重做。"
        actions={<Badge variant="neutral">有效笔画：{strokeCount}</Badge>}
      />
      <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--paper-surface,#F1EFE9)] p-4 shadow-[var(--card-shadow)]">
        <KernelInkPad
          inputEnabled
          initial={doc}
          label="笔触测试画布"
          onDocChange={setDoc}
        />
      </div>
    </PageShellContainer>
  );
}

/** Retained export for `KernelWrongPractice.test.tsx`. */
export function KernelStudentWrongQuestionsPage() {
  const navigate = useNavigate();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [starting, setStarting] = useState(false);
  const operation = useRef<{ signature: string; id: string } | null>(null);
  const startInFlight = useRef(false);
  const startController = useRef<AbortController | null>(null);
  useEffect(() => () => startController.current?.abort(), []);
  const [questions, setQuestions] = useState<WrongQuestionsData["questions"]>(
    [],
  );
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const client = useMemo(
    () =>
      new OwnClassKernelClient({
        baseUrl: "",
        headers: { "x-portal": "student" },
      }),
    [],
  );

  useEffect(() => {
    const ac = new AbortController();
    setLoading(true);
    void (async () => {
      try {
        const res = await fetch("/api/student/wrong-questions", {
          credentials: "include",
          headers: { "x-portal": "student" },
          signal: ac.signal,
        });
        const body: unknown = await res.json();
        if (ac.signal.aborted) return;
        if (!res.ok) {
          const failure = courseAttemptErrorSchema.safeParse(body);
          throw new Error(
            failure.success
              ? (failure.data.message ?? "加载错题本失败。")
              : "加载错题本失败。",
          );
        }
        setQuestions(
          z
            .object({ ok: z.literal(true), data: wrongQuestionsDataSchema })
            .parse(body).data.questions,
        );
      } catch (err) {
        if (ac.signal.aborted) return;
        setErrorMsg(err instanceof Error ? err.message : "加载错题本异常。");
      } finally {
        if (!ac.signal.aborted) setLoading(false);
      }
    })();
    return () => ac.abort();
  }, []);

  async function startSelected() {
    if (startInFlight.current || selected.size === 0) return;
    const questionIds = questions
      .filter((question) => selected.has(question.questionId))
      .map((question) => question.questionId);
    const signature = JSON.stringify(questionIds);
    if (operation.current?.signature !== signature) {
      operation.current = { signature, id: crypto.randomUUID() };
    }
    const ac = new AbortController();
    startController.current = ac;
    startInFlight.current = true;
    setStarting(true);
    setErrorMsg(null);
    try {
      const attempt = await readCourseAttempt(
        await fetch("/api/student/wrong-practice", {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/json",
            "x-portal": "student",
          },
          body: JSON.stringify({
            questionIds,
            operationId: operation.current.id,
            scope: { kind: "selection", questionCount: questionIds.length },
          }),
          signal: ac.signal,
        }),
      );
      if (!ac.signal.aborted) {
        navigate(`/s/attempts/${encodeURIComponent(attempt.runId)}`);
      }
    } catch (error) {
      if (!ac.signal.aborted) {
        setErrorMsg(
          error instanceof Error ? error.message : "创建错题练习失败。",
        );
      }
    } finally {
      startInFlight.current = false;
      if (!ac.signal.aborted) setStarting(false);
    }
  }

  return (
    <PageShellContainer
      width="standard"
      className="grid gap-6 lg:grid-cols-[1fr_340px]"
    >
      <div className="min-w-0 space-y-4">
        <PageHeader
          icon={<BookX className="size-5" />}
          title="错题本"
          actions={<Badge variant="neutral">共 {questions.length} 题</Badge>}
        />
        {loading ? (
          <div className="space-y-2" role="status">
            <div className="text-xs text-muted-foreground">正在加载错题…</div>
            <Skeleton className="h-24 w-full rounded-xl" />
          </div>
        ) : null}
        {errorMsg ? (
          <div role="alert" className="text-xs text-destructive">
            {errorMsg}
          </div>
        ) : null}
        {!loading && !errorMsg && questions.length === 0 ? (
          <EmptyState compact icon={<BookX />} title="暂无错题记录。" />
        ) : null}
        {!loading && questions.length > 0 ? (
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={starting}
              onClick={() =>
                setSelected(
                  selected.size === questions.length
                    ? new Set()
                    : new Set(
                        questions.map((question) => question.questionId),
                      ),
                )
              }
            >
              {selected.size === questions.length ? "取消全选" : "全选"}
            </Button>
            <Button
              type="button"
              className="min-h-11"
              disabled={starting || selected.size === 0}
              onClick={() => {
                void startSelected();
              }}
            >
              重练所选题目
            </Button>
            <span className="text-xs text-muted-foreground">
              已选 {selected.size} 题
            </span>
          </div>
        ) : null}
        <ul className="space-y-3">
          {questions.map((q, index) => (
            <li
              key={q.questionId}
              className="min-w-0 space-y-3 rounded-xl border border-[var(--border-hairline)] bg-card p-4 text-sm shadow-[var(--card-shadow)]"
            >
              <label className="flex min-h-11 cursor-pointer items-center gap-2 font-medium">
                <input
                  type="checkbox"
                  className="size-4 accent-primary"
                  checked={selected.has(q.questionId)}
                  disabled={starting}
                  onChange={(event) =>
                    setSelected((previous) => {
                      const next = new Set(previous);
                      if (event.target.checked) next.add(q.questionId);
                      else next.delete(q.questionId);
                      return next;
                    })
                  }
                />
                选择第 {index + 1} 题
              </label>
              <RichMarkdown source={q.stemMd} className="break-words" />
              <p className="text-xs text-muted-foreground">
                最近作答：{q.answerText ?? "未作答"} · 做错 {q.wrongCount} 次
              </p>
              <div className="flex flex-wrap gap-4">
                <Link
                  to={`/s/notebook/${encodeURIComponent(q.questionId)}`}
                  className="text-xs font-medium text-primary underline-offset-4 hover:underline"
                >
                  查看题目笔记
                </Link>
                {q.sourceType === "assignment" && q.assignmentId ? (
                  <Link
                    to={`/s/assignments/${encodeURIComponent(q.assignmentId)}`}
                    className="text-xs font-medium text-primary underline-offset-4 hover:underline"
                  >
                    查看原作业
                  </Link>
                ) : q.courseId ? (
                  <Link
                    to={`/s/courses/${encodeURIComponent(q.courseId)}`}
                    className="text-xs font-medium text-primary underline-offset-4 hover:underline"
                  >
                    返回来源课程
                  </Link>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      </div>
      <KernelAiCompanionPanel
        client={client}
        transcriptId="student_wrong_book_companion"
      />
    </PageShellContainer>
  );
}

const companionTaskListSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    tasks: z.array(
      z.object({
        id: z.string().min(1),
        prompt: z.string(),
        status: z.enum(["queued", "running", "completed", "failed"]),
        createdAt: z.string(),
      }),
    ),
  }),
});

/** Retained export for standalone kernel Plane 2 companion queue tests. */
export function KernelStudentAiPage() {
  const client = useMemo(
    () =>
      new OwnClassKernelClient({
        baseUrl: "",
        headers: { "x-portal": "student" },
      }),
    [],
  );
  const [tasks, setTasks] = useState<
    z.infer<typeof companionTaskListSchema>["data"]["tasks"]
  >([]);
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadTasks = async (signal?: AbortSignal) => {
    const res = await fetch("/api/student/ai/companion-tasks", {
      credentials: "include",
      headers: { "x-portal": "student" },
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) throw new Error(`任务列表加载失败（HTTP ${res.status}）`);
    const body = companionTaskListSchema.parse(await res.json());
    if (!signal?.aborted) setTasks(body.data.tasks);
  };

  useEffect(() => {
    const ac = new AbortController();
    void loadTasks(ac.signal).catch((err: unknown) => {
      if (!ac.signal.aborted) {
        setError(err instanceof Error ? err.message : "任务列表加载失败。");
      }
    });
    return () => ac.abort();
  }, []);

  const handleCreateTask = async () => {
    const trimmed = prompt.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const res = await fetch("/api/student/ai/companion-tasks", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-portal": "student",
        },
        body: JSON.stringify({ prompt: trimmed }),
      });
      if (!res.ok) throw new Error(`提交任务失败（HTTP ${res.status}）`);
      setPrompt("");
      setError(null);
      await loadTasks();
    } catch (err) {
      setError(err instanceof Error ? err.message : "提交任务失败。");
    } finally {
      setBusy(false);
    }
  };

  return (
    <PageShellContainer
      width="standard"
      className="grid gap-6 lg:grid-cols-[1fr_360px]"
    >
      <div className="min-w-0 space-y-4">
        <PageHeader
          icon={<Bot className="size-5" />}
          title="AI 伴学提问记录"
        />
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex gap-2">
          <Input
            type="text"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="提交新的 AI 伴学提问…"
            className="min-h-11 flex-1"
          />
          <Button
            type="button"
            disabled={busy || !prompt.trim()}
            onClick={() => void handleCreateTask()}
            className="min-h-11 shrink-0"
          >
            提交任务
          </Button>
        </div>
        <ul className="space-y-2">
          {tasks.map((t) => (
            <li
              key={t.id}
              className="rounded-xl border border-[var(--border-hairline)] bg-card p-3.5 text-xs shadow-[var(--card-shadow)]"
            >
              <div className="font-medium text-foreground">{t.prompt}</div>
              <div className="mt-1 text-muted-foreground">
                状态：{t.status} · {t.createdAt}
              </div>
            </li>
          ))}
        </ul>
      </div>
      <KernelAiCompanionPanel
        client={client}
        transcriptId="student_ai_settings_companion"
      />
    </PageShellContainer>
  );
}
