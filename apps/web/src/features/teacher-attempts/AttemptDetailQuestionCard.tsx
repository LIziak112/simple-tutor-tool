import type { TeacherAttemptDetailQuestion } from "@tutor/contract";
import { optionsPublicStructureOf, teacherReviewFact } from "@tutor/contract";
import { displayStemMd } from "@tutor/md-dsl";
import { cn } from "cn";
import { ChevronDown, Clock3, Lightbulb, PenLine } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { AnnotationView } from "@/features/annotation/AnnotationView";
import {
  formatReferenceAnswers,
  formatStudentAnswer,
  HANDWRITTEN_TYPES,
  QUESTION_TYPE_BADGE_CLASS,
  QUESTION_TYPE_LABELS,
} from "@/features/answering/answer-format";
import {
  OptionComparisonList,
  optionCorrectOf,
  optionPickedOf,
} from "@/features/answering/views/choice";
import { responseTimeLabel } from "@/features/attempt/attempt-time-label";
import { ReviewFactDetails } from "@/features/attempt/ReviewFactDetails";
import { ReviewPackPanel } from "@/features/export/review-pack-panel";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import { NoteOriginalView } from "@/features/notes/NoteOriginalView";
import { AiHelpQuestionSection } from "./AiHelpRecords";
import { AttemptQuestionMarkEditor } from "./AttemptQuestionMarkEditor";
import { InkLightbox, type InkViewTab, InkViewTabs } from "./InkLightbox";
import { InkReplayPane } from "./InkReplayPane";

/** 有效用时（秒）→ 展示文本（"2 分 30 秒"；null → "—"） */
export function formatActiveSec(sec: number | null): string {
  if (sec === null) return "—";
  const minutes = Math.floor(sec / 60);
  const seconds = sec % 60;
  if (minutes === 0) return `${seconds} 秒`;
  return seconds === 0 ? `${minutes} 分` : `${minutes} 分 ${seconds} 秒`;
}

function verdictOf(
  value: boolean | null,
  answered = true,
): { text: string; className: string } {
  if (value === true) return { text: "答对", className: "text-emerald-600" };
  if (value === false) {
    return answered
      ? { text: "答错", className: "text-red-600" }
      : { text: "未做", className: "text-muted-foreground" };
  }
  return { text: "—", className: "text-muted-foreground" };
}

function DetailOptions({
  question,
}: {
  question: TeacherAttemptDetailQuestion;
}) {
  const options = question.options;
  if (options === undefined) return null;
  return (
    <OptionComparisonList
      options={optionsPublicStructureOf(options).options}
      picked={optionPickedOf(question.answer)}
      correct={optionCorrectOf(question.answers)}
      variant="teacher"
    />
  );
}

/**
 * 手写笔迹区（懒加载快照 + 点击放大 + 快照/回放切换；#F1EFE9 护眼去眩光纸面）
 */
function InkThumbnail({
  question,
}: {
  question: TeacherAttemptDetailQuestion;
}) {
  const ink = question.ink;
  const zoomTriggerRef = useRef<HTMLButtonElement>(null);
  const [zoomed, setZoomed] = useState(false);
  const [available, setAvailable] = useState(true);
  const [tab, setTab] = useState<InkViewTab>("snapshot");
  if (ink === null || !available) return null;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <PenLine aria-hidden className="size-3.5 shrink-0" />
        <span>手写笔迹</span>
        {!ink.hasStrokes && (
          <span className="rounded bg-muted px-1.5 py-0.5 text-xs">
            有笔迹记录但无笔画
          </span>
        )}
        <span className="ml-auto">
          <InkViewTabs value={tab} onChange={setTab} />
        </span>
      </div>
      {tab === "snapshot" ? (
        <button
          ref={zoomTriggerRef}
          type="button"
          className="min-h-11 w-full rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={`放大查看第 ${question.no} 题的手写笔迹`}
          onClick={() => setZoomed(true)}
        >
          <img
            src={ink.pngUrl}
            alt={`第 ${question.no} 题的手写笔迹`}
            loading="lazy"
            className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--paper-surface,#F1EFE9)]"
            onError={() => setAvailable(false)}
          />
        </button>
      ) : (
        <InkReplayPane
          inkId={ink.inkId}
          pngUrl={ink.pngUrl}
          alt={`第 ${question.no} 题的手写笔迹`}
          hasStrokes={ink.hasStrokes}
        />
      )}
      {zoomed && (
        <InkLightbox
          pngUrl={ink.pngUrl}
          alt={`第 ${question.no} 题的手写笔迹`}
          inkId={ink.inkId}
          hasStrokes={ink.hasStrokes}
          initialTab={tab}
          triggerRef={zoomTriggerRef}
          onClose={() => setZoomed(false)}
        />
      )}
    </div>
  );
}

/** 详解折叠（默认收起；仅已交卷渲染） */
function SolutionFold({ solutionMd }: { solutionMd: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col gap-2">
      <Button
        variant="outline"
        className="h-8 max-md:min-h-11 pointer-coarse:min-h-11 w-fit text-xs"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        查看详解
        <ChevronDown
          aria-hidden
          className={cn("size-3.5 transition-transform", open && "rotate-180")}
        />
      </Button>
      {open && (
        <div className="rounded-lg border border-[var(--border-hairline)] bg-card p-3.5">
          <RichMarkdown source={solutionMd} className="text-sm" />
        </div>
      )}
    </div>
  );
}

/** 判定区：draft 一律「未交卷」（D5）；已交卷展示五项判定/评语（QM-12 增自评行） */
function VerdictSection({
  question,
  isDraft,
}: {
  question: TeacherAttemptDetailQuestion;
  isDraft: boolean;
}) {
  if (isDraft) {
    return (
      <p className="inline-flex w-fit items-center gap-1.5 rounded-lg border border-[var(--status-info-border)] bg-[var(--status-info-bg)] px-3 py-2 text-xs font-medium text-[var(--status-info-fg)]">
        <Clock3 aria-hidden className="size-3.5" />
        未提交——学生提交该题前不产生判定
      </p>
    );
  }
  const auto = verdictOf(question.autoCorrect, question.answered);
  const fact = teacherReviewFact(question, true);
  const effective = { value: fact.verdict, source: fact.judgmentSource };
  const explicit =
    effective.source === "teacher" || effective.source === "self";
  const final = verdictOf(effective.value, explicit ? true : question.answered);
  const teacher =
    question.teacherMark === null ? null : question.teacherMark === "correct";
  const byTeacher = verdictOf(teacher);
  const isSelfReviewPending =
    effective.value === null &&
    (question.gradingPolicy ?? null) === "reference_self" &&
    question.teacherMark === null;
  return (
    <dl className="grid grid-cols-1 gap-x-5 gap-y-1.5 rounded-lg border border-[var(--border-hairline)] bg-card px-3.5 py-2.5 text-xs sm:grid-cols-2">
      {question.studentFlag === "unsure" && (
        <div className="flex gap-2 sm:col-span-2">
          <dt className="shrink-0 text-muted-foreground">学生标注：</dt>
          <dd className="font-medium text-muted-foreground">
            做题时标了「不会」（该题保留在学生错题本）
          </dd>
        </div>
      )}
      <div className="flex gap-2">
        <dt className="shrink-0 text-muted-foreground">自动判定：</dt>
        <dd className={cn("font-medium", auto.className)}>{auto.text}</dd>
      </div>
      <div className="flex gap-2">
        <dt className="shrink-0 text-muted-foreground">最终判定：</dt>
        <dd className={cn("font-medium", final.className)}>
          {effective.value === null
            ? isSelfReviewPending
              ? "待自评"
              : "待批"
            : final.text}
        </dd>
      </div>
      <div className="flex gap-2">
        <dt className="shrink-0 text-muted-foreground">学生自评：</dt>
        <dd
          className={cn(
            "font-medium",
            question.selfReview?.verdict === "correct" && "text-emerald-600",
            question.selfReview?.verdict === "wrong" && "text-red-600",
          )}
        >
          {question.selfReview?.verdict === "correct"
            ? "自评正确"
            : question.selfReview?.verdict === "wrong"
              ? "自评错误"
              : isSelfReviewPending
                ? "待自评"
                : "—"}
        </dd>
      </div>
      <div className="flex gap-2">
        <dt className="shrink-0 text-muted-foreground">教师判定：</dt>
        <dd className={cn("font-medium", byTeacher.className)}>
          {question.teacherMark === null
            ? "未批改"
            : question.teacherMark === "correct"
              ? "判对"
              : "判错"}
        </dd>
      </div>
      <div className="flex min-w-0 gap-2 sm:col-span-2">
        <dt className="shrink-0 text-muted-foreground">教师评语：</dt>
        <dd className="min-w-0 break-words">
          {question.teacherComment === null || question.teacherComment === ""
            ? "—"
            : question.teacherComment}
        </dd>
      </div>
      {effective.source === "self" && (
        <p className="text-xs text-muted-foreground sm:col-span-2">
          最终判定按学生自评（自评是本人对照答案的判断，教师可随时改判）。
        </p>
      )}
    </dl>
  );
}

/** 单题卡片本体（v11 分栏批改台：题面在上，下分左「学生作答与笔迹」右「标准答案与批改」） */
export function AttemptDetailQuestionCard({
  question,
  isDraft,
  attemptId,
  roundLabel,
}: {
  question: TeacherAttemptDetailQuestion;
  isDraft: boolean;
  attemptId: string;
  roundLabel: string;
}) {
  return (
    <article
      className="flex flex-col gap-4 rounded-xl border border-[var(--border-hairline)] bg-card p-4 text-card-foreground shadow-[var(--card-shadow)] sm:p-5"
      aria-label={`第 ${question.no} 题`}
    >
      {/* 题号与元信息头 */}
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b border-[var(--border-hairline)] pb-3">
        <p className="text-sm font-semibold tabular-nums">
          第 {question.no} 题
          {question.settlementSeq
            ? ` · 第 ${question.settlementSeq} 批已提交`
            : ""}
        </p>
        <span
          className={`rounded-md px-2 py-0.5 text-xs font-medium ${QUESTION_TYPE_BADGE_CLASS[question.type]}`}
        >
          {QUESTION_TYPE_LABELS[question.type]}
        </span>
        <span
          role="img"
          className="text-xs text-amber-500"
          aria-label={`难度 ${question.difficulty} 星`}
        >
          {"★".repeat(question.difficulty)}
          <span className="text-muted-foreground/50">
            {"★".repeat(5 - question.difficulty)}
          </span>
        </span>
        {question.knowledge.map((name) => (
          <span
            key={name}
            className="rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground"
          >
            {name}
          </span>
        ))}
      </div>

      {/* 题干与选项 */}
      <AnnotationView
        question={question.publicQuestion}
        answer={question.answer ?? undefined}
        viewer="teacher"
        attemptId={attemptId}
        questionId={question.questionId}
        questionNo={question.no}
        ariaPrefix={`第 ${question.no} 题`}
      >
        <RichMarkdown source={displayStemMd(question)} className="text-base" />
        <DetailOptions question={question} />
      </AnnotationView>

      {question.publicQuestion && <DetailOptions question={question} />}

      {/* v11 双栏对照区：左「学生作答与笔迹」 vs 右「参考答案与人工批改」 */}
      <div className="grid gap-4 lg:grid-cols-2 lg:items-start">
        {/* 左栏：学生作答、笔迹快照/回放、原稿与标注证据、用时统计 */}
        <div className="flex min-w-0 flex-col gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/45 p-3.5">
          <p className="text-xs font-semibold text-foreground">
            学生正式手写快照与答案
          </p>

          <InkThumbnail question={question} />

          {!isDraft && !HANDWRITTEN_TYPES.has(question.type) && (
            <NoteOriginalView
              viewer="teacher"
              attemptId={attemptId}
              questionId={question.questionId}
              ariaPrefix={`第 ${question.no} 题`}
              roundLabel={roundLabel}
            />
          )}

          <TeacherAnnotationSection
            question={question}
            attemptId={attemptId}
            questionId={question.questionId}
            questionNo={question.no}
            ariaPrefix={`第 ${question.no} 题`}
          />

          <p className="flex flex-wrap gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-card px-3 py-2.5 text-sm">
            <span className="shrink-0 text-muted-foreground">学生答案：</span>
            <span
              className={cn(
                "font-medium",
                question.answer === null && "text-muted-foreground",
              )}
            >
              {formatStudentAnswer(question.answer)}
            </span>
          </p>

          <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
            <span>{responseTimeLabel(question.time)}</span>
            <span className="flex items-center gap-1">
              <Lightbulb aria-hidden className="size-3.5" />
              提示 {question.hintsUsed} 次
            </span>
            <span>改答 {question.changeCount} 次</span>
          </p>

          <AiHelpQuestionSection
            attemptId={attemptId}
            questionId={question.questionId}
            questionNo={question.no}
          />
        </div>

        {/* 右栏：标准参考答案、详解折叠、判定明细与教师改判评语 */}
        <div className="flex min-w-0 flex-col gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/45 p-3.5">
          <p className="text-xs font-semibold text-emerald-700 dark:text-emerald-400">
            标准参考答案与人工批改
          </p>

          {!isDraft && (
            <div className="flex min-w-0 flex-wrap gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-card px-3 py-2.5 text-sm">
              <span className="shrink-0 text-muted-foreground">参考答案：</span>
              {question.answers === null || question.answers === undefined ? (
                <span className="font-medium">无标准答案（由老师批改）</span>
              ) : (
                <RichMarkdown
                  source={formatReferenceAnswers(question.answers)}
                  className="min-w-0 font-medium [&_p]:my-0"
                />
              )}
            </div>
          )}

          {question.solutionMd !== undefined &&
            question.solutionMd !== null &&
            !isDraft && <SolutionFold solutionMd={question.solutionMd} />}

          {question.teacherMark === null && question.selfReview?.verdict ? (
            <p className="text-xs text-muted-foreground">
              学生自评：
              {question.selfReview.verdict === "correct" ? "正确" : "错误"}
              （无需再次确认，可由教师改判）
            </p>
          ) : null}
          {question.teacherMark === null &&
            (question.gradingPolicy ?? null) === "reference_self" &&
            question.selfReview === null && (
              <p className="text-xs text-muted-foreground">
                待学生对照参考答案自评
              </p>
            )}

          <VerdictSection question={question} isDraft={isDraft} />
          <ReviewFactDetails fact={teacherReviewFact(question, !isDraft)} />

          {!isDraft && question.responseId !== null && (
            <AttemptQuestionMarkEditor question={question} />
          )}
        </div>
      </div>

      {/* 单题完整导出入口 */}
      <ReviewPackPanel
        viewer="teacher"
        attemptId={attemptId}
        questionId={question.questionId}
        questionNo={question.no}
      />
    </article>
  );
}

/** 教师侧标注回看（scratch/correction 两阶段切换） */
function TeacherAnnotationSection({
  question,
  attemptId,
  questionId,
  questionNo,
  ariaPrefix,
}: {
  question: TeacherAttemptDetailQuestion;
  attemptId: string;
  questionId: string;
  questionNo: number;
  ariaPrefix: string;
}) {
  const [phase, setPhase] = useState<"scratch" | "correction">("scratch");
  return (
    <div className="flex flex-col gap-2">
      <div
        role="tablist"
        aria-label={`${ariaPrefix}题干标注阶段`}
        className="inline-flex w-fit items-center gap-0.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-sunken)] p-0.5"
      >
        <Button
          type="button"
          role="tab"
          aria-selected={phase === "scratch"}
          variant={phase === "scratch" ? "secondary" : "ghost"}
          className={cn(
            "h-8 max-md:min-h-11 pointer-coarse:min-h-11 rounded-md px-3 text-xs",
            phase === "scratch" && "bg-card text-foreground shadow-2xs",
          )}
          onClick={() => setPhase("scratch")}
        >
          作答标注
        </Button>
        <Button
          type="button"
          role="tab"
          aria-selected={phase === "correction"}
          variant={phase === "correction" ? "secondary" : "ghost"}
          className={cn(
            "h-8 max-md:min-h-11 pointer-coarse:min-h-11 rounded-md px-3 text-xs",
            phase === "correction" && "bg-card text-foreground shadow-2xs",
          )}
          onClick={() => setPhase("correction")}
        >
          订正标注
        </Button>
      </div>
      <AnnotationView
        question={question.publicQuestion}
        answer={question.answer ?? undefined}
        viewer="teacher"
        attemptId={attemptId}
        questionId={questionId}
        questionNo={questionNo}
        phase={phase}
        ariaPrefix={ariaPrefix}
      />
    </div>
  );
}
