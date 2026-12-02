import type { TeacherAttemptDetailData } from "@tutor/contract";
import { ArrowLeft, ClipboardCheck, Clock3 } from "lucide-react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { ErrorState } from "@/components/patterns/ErrorState";
import { LoadingSkeleton } from "@/components/patterns/LoadingSkeleton";
import { PageShellContainer } from "@/components/patterns/PageShellContainer";
import { SplitWorkbench } from "@/components/shell/SplitWorkbench";
import { Button } from "@/components/ui/button";
import {
  attemptRoundLabel,
  isAnswered,
} from "@/features/answering/answer-format";
import { attemptTimeLabel } from "@/features/attempt/attempt-time-label";
import { formatResultCounts } from "@/features/attempt/result-counts";
import { QuestionProcessPlayer } from "@/features/question-process/QuestionProcessPlayer";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { AttemptDetailQuestionCard } from "@/features/teacher-attempts/AttemptDetailQuestionCard";
import { AttemptReplay } from "@/features/teacher-attempts/AttemptReplay";
import {
  AttemptStatusBadge,
  sourceLineOf,
} from "@/features/teacher-attempts/attempt-views";
import { ExportCsvButton } from "@/features/teacher-attempts/ExportCsvButton";
import { useTeacherAttemptDetail } from "@/features/teacher-attempts/teacher-attempt-queries";
import { ApiError } from "@/lib/api-response";
import { formatCnTime } from "@/lib/time";

function BackToDataButton() {
  const routes = usePortalRoutes();
  const navigate = useNavigate();
  const location = useLocation();
  const canGoBack = location.key !== "default";
  return (
    <Button
      variant="outline"
      className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
      onClick={() =>
        canGoBack ? navigate(-1) : void navigate(routes.management("data"))
      }
    >
      <ArrowLeft aria-hidden />
      返回数据页
    </Button>
  );
}

function exportCsvParamsOfAttempt(data: TeacherAttemptDetailData): {
  studentId: string;
  assignmentId?: string | undefined;
  courseId?: string | undefined;
  sourceType?: "course" | "assignment" | "wrong" | "lesson" | undefined;
} {
  if (data.sourceType === "assignment") {
    return {
      studentId: data.studentId,
      assignmentId: data.assignmentId ?? undefined,
    };
  }
  if (data.sourceType === "wrong") {
    return {
      studentId: data.studentId,
      sourceType: "wrong",
    };
  }
  if (data.sourceType === "lesson") {
    return {
      studentId: data.studentId,
      sourceType: "lesson",
    };
  }
  return {
    studentId: data.studentId,
    courseId: data.courseId ?? undefined,
    sourceType: "course",
  };
}

function DetailSummary({
  data,
  answeredCount,
}: {
  data: TeacherAttemptDetailData;
  answeredCount: number;
}) {
  if (data.status === "draft") {
    const hasReleasedRows = data.questions.some(
      (question) => question.responseId !== null,
    );
    return (
      <div className="flex flex-col gap-1.5 rounded-xl border border-[var(--status-info-border)] bg-[var(--status-info-bg)] p-3.5 text-xs">
        <p className="flex items-center gap-1.5 font-semibold text-[var(--status-info-fg)]">
          <Clock3 aria-hidden className="size-3.5 shrink-0" />
          进行中：学生尚未交卷
        </p>
        <p className="leading-relaxed text-[var(--status-info-fg)]">
          以下展示当前已答内容与笔迹（已答 {answeredCount} / 共{" "}
          {data.questions.length} 题）
          {hasReleasedRows ? "；逐题已提交的题目已显示判定与参考答案" : ""}，
          页面不自动更新，刷新后可看到最新草稿。
        </p>
      </div>
    );
  }
  const pendingSelfReviewCount = data.questions.filter(
    (question) =>
      (question.gradingPolicy ?? null) === "reference_self" &&
      question.teacherMark === null &&
      question.selfReview === null,
  ).length;
  const counts = data.resultCounts ?? {
    correctCount: data.correctCount,
    totalCount: data.questions.length,
    pendingCount: data.pendingCount,
    pendingSelfReviewCount,
  };
  return (
    <div className="flex flex-col gap-2">
      <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
        <span>
          答对 <b className="text-emerald-600">{counts.correctCount}</b> 题
        </span>
        <span>
          答错 <b className="text-red-600">{data.wrongCount}</b> 题
        </span>
        <span>
          待批 <b className="text-amber-600">{counts.pendingCount}</b> 题
        </span>
        {data.notDoneCount > 0 && (
          <span>
            未做 <b className="text-muted-foreground">{data.notDoneCount}</b> 题
          </span>
        )}
        {counts.pendingSelfReviewCount > 0 && (
          <span>
            待自评{" "}
            <b className="text-sky-600">{counts.pendingSelfReviewCount}</b> 题
          </span>
        )}
      </p>
      <p className="text-base font-semibold text-primary tabular-nums">
        {formatResultCounts(counts, false)}
      </p>
    </div>
  );
}

function DetailBody({ data }: { data: TeacherAttemptDetailData }) {
  const routes = usePortalRoutes();
  const isDraft = data.status === "draft";
  const answeredCount = data.questions.filter(
    (question) => question.answer !== null && isAnswered(question.answer),
  ).length;
  const roundLabel = attemptRoundLabel(data.sourceType, data.attemptNo);
  const unitCount = new Set(data.questions.map((q) => q.unitId)).size;

  return (
    <PageShellContainer as="section" width="wide" className="gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-hairline)] pb-3">
        <BackToDataButton />
        <div className="flex flex-wrap items-center gap-2">
          <ExportCsvButton params={exportCsvParamsOfAttempt(data)} />
          <Button
            variant="outline"
            className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
            asChild
          >
            <Link to={routes.management("data/pending")}>
              <ClipboardCheck aria-hidden />
              进入待批队列
            </Link>
          </Button>
        </div>
      </div>

      <AttemptReplay attemptId={data.attemptId} detail={data} />

      <SplitWorkbench
        asideAriaLabel="试卷概览与判定统计"
        aside={
          <div className="flex flex-col gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-semibold tracking-tight">
                {data.studentName}
              </h1>
              <AttemptStatusBadge status={data.status} />
            </div>
            <p className="text-xs text-muted-foreground">{sourceLineOf(data)}</p>
            <div className="flex flex-col gap-1 border-y border-[var(--border-hairline)] py-2.5 text-xs text-muted-foreground tabular-nums">
              <span>共 {data.questions.length} 题</span>
              <span>开始：{formatCnTime(data.startedAt)}</span>
              {data.submittedAt !== null ? (
                <span>交卷：{formatCnTime(data.submittedAt)}</span>
              ) : null}
              <span>{attemptTimeLabel(data.time)}</span>
            </div>
            <DetailSummary data={data} answeredCount={answeredCount} />
          </div>
        }
      >
        <div className="flex min-w-0 flex-col gap-4">
          <ol className="flex flex-col gap-4" aria-label="逐题作答详情">
            {data.questions.map((question, index) => {
              const previous = data.questions[index - 1];
              const showUnitHeader =
                unitCount > 1 &&
                (previous === undefined || previous.unitId !== question.unitId);
              return (
                <li key={question.questionId} className="flex flex-col gap-3">
                  {showUnitHeader ? (
                    <h2 className="border-b border-[var(--border-hairline)] pb-1.5 text-xs font-semibold text-muted-foreground">
                      {question.unitTitle}
                    </h2>
                  ) : null}
                  <AttemptDetailQuestionCard
                    question={question}
                    isDraft={isDraft && question.responseId === null}
                    attemptId={data.attemptId}
                    roundLabel={roundLabel}
                  />
                  {data.sourceType === "course" ? (
                    <QuestionProcessPlayer
                      attemptId={data.attemptId}
                      questionId={question.questionId}
                    />
                  ) : null}
                </li>
              );
            })}
          </ol>
        </div>
      </SplitWorkbench>
    </PageShellContainer>
  );
}

export function AttemptDetailPage() {
  const { id } = useParams();
  const detailQuery = useTeacherAttemptDetail(id);

  if (detailQuery.isPending) {
    return (
      <PageShellContainer as="section" width="wide">
        <LoadingSkeleton label="正在加载作答详情" count={3} />
      </PageShellContainer>
    );
  }

  if (detailQuery.isError) {
    const err = detailQuery.error;
    const notFound =
      err instanceof ApiError && err.code === "ATTEMPT_NOT_FOUND";
    return (
      <PageShellContainer as="section" width="wide" className="gap-4">
        <BackToDataButton />
        <ErrorState
          title={notFound ? "作答不存在或不属于你" : "作答详情加载失败"}
          message={
            notFound
              ? "这份作答可能已被删除，或属于其他老师的学生。"
              : err instanceof Error
                ? err.message
                : "网络异常，请稍后重试"
          }
          onRetry={() => void detailQuery.refetch()}
        />
      </PageShellContainer>
    );
  }

  return <DetailBody data={detailQuery.data} />;
}

export default AttemptDetailPage;
