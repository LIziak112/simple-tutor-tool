import { BookOpenCheck, Play, RotateCcw } from "lucide-react";
import { useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  isStaleLessonRestart,
  useLessonLanding,
  useRestartLesson,
} from "@/features/lesson/lesson-queries";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { lessonRunHref } from "@/features/student/lesson-navigation";
import { aiQueueReturnTarget } from "@/features/student/record-review-navigation";
import {
  PRACTICE_QUESTION_TYPE_LABELS,
  PracticeAccessDeniedCard,
  PracticeAttemptHistorySection,
  PracticeLandingHeader,
  PracticeRestartConfirmDialog,
} from "@/features/student/StudentPracticeLandingShell";
import {
  StudentErrorPanel,
  StudentListSkeleton,
} from "@/features/student/student-ui";
import { ApiError } from "@/lib/api-response";

export default function StudentLessonLandingPage() {
  const routes = usePortalRoutes();
  const { id = "" } = useParams<{ id: string }>();
  const [searchParams] = useSearchParams();
  const courseId = searchParams.get("courseId") ?? undefined;
  const queueTarget = aiQueueReturnTarget(routes, searchParams.get("aiFrom"));
  const navigate = useNavigate();
  const landingQuery = useLessonLanding(
    id.length > 0 ? id : undefined,
    courseId,
  );
  const restart = useRestartLesson(id);
  const redoTriggerRef = useRef<HTMLButtonElement>(null);
  const [restartTarget, setRestartTarget] = useState<string | null>(null);

  const accessDenied =
    landingQuery.error instanceof ApiError &&
    landingQuery.error.code === "COURSE_ACCESS_DENIED";
  const notVisible =
    landingQuery.error instanceof ApiError && landingQuery.error.status === 404;

  if (landingQuery.isPending) {
    return (
      <PageShellContainer width="reading">
        <StudentListSkeleton label="正在打开讲练" />
      </PageShellContainer>
    );
  }
  if (landingQuery.isError) {
    if (accessDenied) {
      return (
        <PageShellContainer width="reading">
          <PracticeAccessDeniedCard
            title="暂时看不到这份讲练"
            description="你可能已被移出这门课，或课程已结束归档。有疑问请联系老师。"
            backTo={routes.learning("courses")}
            backLabel="返回我的课程"
          />
        </PageShellContainer>
      );
    }
    return (
      <PageShellContainer width="reading">
        <StudentErrorPanel
          title={notVisible ? "讲练还没有开放" : "讲练打开失败"}
          message={
            notVisible
              ? "这份讲练可能还未发布或已被移除，可以先看看其他内容。"
              : landingQuery.error instanceof Error
                ? landingQuery.error.message
                : "网络异常，请稍后重试"
          }
          onRetry={
            notVisible
              ? () => void navigate(routes.learning("lectures"))
              : () => void landingQuery.refetch()
          }
        />
      </PageShellContainer>
    );
  }

  const landing = landingQuery.data;
  const summary = landing.summary;
  const hasDraft = summary?.hasDraft === true;
  const nextAttemptNo = (summary?.count ?? 0) + 1;
  const busy = restart.isPending;
  const runTo = lessonRunHref(routes, landing.lectureId, courseId);

  const enterRun = () => {
    void navigate(runTo);
  };
  const openRestart = () => {
    const latest = landing.attempts.reduce<
      (typeof landing.attempts)[number] | undefined
    >(
      (head, attempt) =>
        !head || attempt.attemptNo > head.attemptNo ? attempt : head,
      undefined,
    );
    setRestartTarget(latest?.attemptId ?? null);
  };
  const onRestart = () => {
    if (restartTarget === null) return;
    restart.mutate(restartTarget, {
      onSuccess: enterRun,
      onError: (error) => {
        if (isStaleLessonRestart(error)) {
          setRestartTarget(null);
          void landingQuery.refetch();
        }
      },
    });
  };

  const typeBadges = Object.entries(landing.typeDistribution)
    .map(
      ([type, count]) => `${PRACTICE_QUESTION_TYPE_LABELS[type] ?? type} ${count}`,
    )
    .join(" · ");

  return (
    <PageShellContainer
      as="section"
      width="reading"
      aria-label="讲练落地"
      className="flex flex-col gap-5 pb-6"
    >
      <PracticeLandingHeader
        backTo={
          queueTarget ??
          (courseId !== undefined
            ? routes.learning(`courses/${courseId}`)
            : routes.learning("lectures"))
        }
        backLabel={
          queueTarget !== null
            ? "返回原页面"
            : courseId !== undefined
              ? "返回课程目录"
              : "返回讲义列表"
        }
        courseName={landing.courseName}
        icon={<BookOpenCheck className="size-4" />}
        iconClassName="flex size-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-muted-foreground"
        title={landing.title}
      />

      <div className="flex flex-col gap-4 rounded-xl border border-[var(--border-hairline)] bg-card p-5 shadow-[var(--card-shadow)]">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
          <span>
            共 <b className="font-semibold text-foreground">{landing.questionCount}</b>{" "}
            题
          </span>
          {typeBadges !== "" ? (
            <span className="text-xs text-muted-foreground">{typeBadges}</span>
          ) : null}
          {landing.topic ? (
            <span className="text-xs text-muted-foreground">
              主题：{landing.topic}
            </span>
          ) : null}
        </div>
        {summary !== null && summary.submittedCount > 0 ? (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span>已做 {summary.submittedCount} 次</span>
            {summary.pendingCount > 0 ? (
              <Badge variant="warning">有 {summary.pendingCount} 题待批</Badge>
            ) : null}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2.5">
          {summary === null ? (
            <Button
              className="min-h-11 px-6 text-sm"
              onClick={enterRun}
              aria-label={`开始练习 ${landing.title}`}
            >
              <Play aria-hidden className="size-4" />
              开始练习
            </Button>
          ) : hasDraft ? (
            <>
              <Button
                className="min-h-11 px-6 text-sm"
                disabled={busy}
                onClick={enterRun}
                aria-label="继续作答"
              >
                <Play aria-hidden className="size-4" />
                {busy ? "正在打开…" : "继续作答"}
              </Button>
              <Button
                variant="outline"
                className="min-h-11 px-5 text-sm"
                disabled={busy}
                ref={redoTriggerRef}
                onClick={openRestart}
                aria-label="重新开始"
              >
                <RotateCcw aria-hidden className="size-4" />
                重新开始
              </Button>
            </>
          ) : (
            <Button
              className="min-h-11 px-6 text-sm"
              disabled={busy}
              ref={redoTriggerRef}
              onClick={openRestart}
              aria-label="再做一次"
            >
              <RotateCcw aria-hidden className="size-4" />
              再做一次
            </Button>
          )}
          {restart.isError ? (
            <p role="alert" className="text-xs text-destructive">
              {restart.error instanceof Error
                ? restart.error.message
                : "重开失败，请稍后重试"}
            </p>
          ) : null}
        </div>
      </div>

      <PracticeAttemptHistorySection
        attempts={landing.attempts}
        emptyText="还没有做过——从上面的按钮开始第一次讲练。"
        itemAriaLabel={(attempt) =>
          `${attempt.status === "draft" ? "继续作答" : "查看"}第 ${attempt.attemptNo} 次`
        }
        onSelectAttempt={(attempt) => {
          void navigate(
            attempt.status === "draft"
              ? runTo
              : routes.learning(`attempts/${attempt.attemptId}`),
          );
        }}
      />

      <PracticeRestartConfirmDialog
        open={restartTarget !== null}
        mode={hasDraft ? "abandon" : "redo"}
        nextAttemptNo={nextAttemptNo}
        busy={busy}
        onClosed={() => redoTriggerRef.current?.focus()}
        error={
          restart.isError
            ? restart.error instanceof Error
              ? restart.error.message
              : "开始失败，请稍后重试"
            : null
        }
        onConfirm={onRestart}
        onCancel={() => setRestartTarget(null)}
      />
    </PageShellContainer>
  );
}
