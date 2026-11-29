import type { TeacherAttemptDetailData } from "@tutor/contract";
import { ArrowLeft, Clock3 } from "lucide-react";
import { useLocation, useNavigate, useParams } from "react-router";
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

/**
 * /t/data/attempts/:id 作答详情页（T3.1，D5/D7）：
 * - 来源头（「作业 · 课程名」或「课程：xx · 第 n 次」）+ 学生名 + 状态徽章 +
 *   时间信息；顶部得分汇总（对/错/待批计数、scoreAuto、scoreFinal、activeSec）；
 * - 逐题列表：连续题号 + 单元节标题、题型/难度/考点、题干快照（RichMarkdown）、
 *   学生答案、判定区（教师字段本阶段多为 null，正常显示空位）、学习行为统计、
 *   手写缩略图懒加载 + 点击放大（回放 T3.3 接入）；
 * - draft（D5）：未放行行判定区「未提交」（Web-3 已逐题提交的行按已交卷
 *   渲染）、无参考答案对比（未放行行）、不做自动刷新（刷新页面才更新）；
 * - T3.2b（D3）：已交卷逐题判定区下有「改判 / 评语」内联编辑（含自动判过的
 *   题），保存后本题判定区与顶部得分汇总经缓存失效重取即时刷新；
 * - 数据全部来自服务端（快照 + responses），前端不拼判分；三态齐全；
 *   返回保留数据页筛选（筛选在 URL query，navigate(-1) 原样回到列表）。
 */

/** 返回数据页：站内到达时回退一步（保留筛选 URL）；直接打开（刷新/书签）则去 /t/data */
function BackToDataButton() {
  const routes = usePortalRoutes();

  const navigate = useNavigate();
  const location = useLocation();
  const canGoBack = location.key !== "default";
  return (
    <Button
      variant="outline"
      className="min-h-11"
      onClick={() =>
        canGoBack ? navigate(-1) : void navigate(routes.management("data"))
      }
    >
      <ArrowLeft aria-hidden />
      返回数据页
    </Button>
  );
}

/**
 * 本 attempt 的 CSV 导出参数（T3.4，D13 六参数约束下取「能唯一定位」的组合）：
 * - assignment 来源：studentId + assignmentId——一个作业一人恰一份作答
 *   （开卷幂等），两参数即唯一确定本 attempt；
 * - course 来源：接口无 attemptId 参数，取 studentId + courseId + sourceType
 *   = 该学生在该课程的**全部练习历次**（CSV「作业或单元」列含「第 n 次」，
 *   教师可按次定位本 attempt；这是 D13 参数集下最贴近的口径）；
 * - wrong 来源（2026-10）：无课程/作业可定位，取 studentId + sourceType=wrong
 *   = 该生的全部错题重练卷（同按「第 n 次」列定位）；
 * - lesson 来源（2026-10 讲练一体）：studentId + sourceType=lesson（courseId
 *   仅是「打开时来自哪门课」，不作定位键）= 该生的全部讲练卷，按「第 n 次」列定位。
 */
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

/** 得分汇总卡（draft 替换为「进行中」说明横幅，D5） */
function DetailSummary({
  data,
  answeredCount,
}: {
  data: TeacherAttemptDetailData;
  answeredCount: number;
}) {
  if (data.status === "draft") {
    // 评审 #11960 顺手①：放行说明半句只在确有已逐题提交（行级放行）的行时渲染
    //——responseId 是行级放行的代理（契约恒在），全部行未提交时不出现该半句
    const hasReleasedRows = data.questions.some(
      (question) => question.responseId !== null,
    );
    return (
      <div className="flex flex-col gap-2 rounded-xl border border-sky-300/60 bg-sky-50 p-4 text-sm dark:border-sky-500/30 dark:bg-sky-500/10">
        <p className="flex items-center gap-2 font-medium text-sky-800 dark:text-sky-300">
          <Clock3 aria-hidden className="size-4 shrink-0" />
          进行中：学生尚未交卷
        </p>
        <p className="text-sky-800 dark:text-sky-300">
          以下展示当前已答内容与笔迹（已答 {answeredCount} / 共{" "}
          {data.questions.length} 题）
          {hasReleasedRows ? "；逐题已提交的题目已显示判定与参考答案" : ""}，
          页面不自动更新，刷新后可看到最新草稿。
        </p>
      </div>
    );
  }
  // QM 口径的待自评兜底（旧载荷无 resultCounts 时从行级字段现算）：
  // reference_self 行且教师未判且学生未自评——与 pending-mark 批量谓词同语义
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
    <div className="flex flex-wrap items-end gap-x-8 gap-y-3">
      <p className="flex flex-wrap gap-x-5 gap-y-1 text-sm text-muted-foreground">
        <span>
          答对 <b className="text-emerald-600">{counts.correctCount}</b> 题
        </span>
        <span>
          答错 <b className="text-red-600">{data.wrongCount}</b> 题
        </span>
        <span>
          待批 <b className="text-amber-600">{counts.pendingCount}</b> 题
        </span>
        {/* #6980-3（审查修复 P1-4）：补「未做」计数——判错但无实际作答且无
        人工判定的行此前不进任何计数，四数合计对不上总题数 */}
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
      <p className="text-lg font-semibold text-primary">
        {formatResultCounts(counts, false)}
      </p>
    </div>
  );
}

/** 详情主体（查询成功后的渲染） */
function DetailBody({ data }: { data: TeacherAttemptDetailData }) {
  const isDraft = data.status === "draft";
  const answeredCount = data.questions.filter(
    (question) => question.answer !== null && isAnswered(question.answer),
  ).length;
  const roundLabel = attemptRoundLabel(data.sourceType, data.attemptNo);
  const unitCount = new Set(data.questions.map((q) => q.unitId)).size;

  return (
    <PageShellContainer as="section" width="wide" className="gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <BackToDataButton />
        <ExportCsvButton params={exportCsvParamsOfAttempt(data)} />
      </div>

      <SplitWorkbench
        asideAriaLabel="试卷概览与判定统计"
        aside={
          <div className="flex flex-col gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-5 shadow-[var(--card-shadow)]">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="text-xl font-semibold">{data.studentName}</h1>
              <AttemptStatusBadge status={data.status} />
            </div>
            <p className="text-sm text-muted-foreground">{sourceLineOf(data)}</p>
            <div className="flex flex-col gap-1 border-y border-[var(--border-hairline)] py-3 text-xs text-muted-foreground">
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
                    <h2 className="border-b border-[var(--border-hairline)] pb-1.5 text-sm font-semibold text-muted-foreground">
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

          <AttemptReplay attemptId={data.attemptId} detail={data} />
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
