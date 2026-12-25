/**
 * 单条错题紧凑行与展开详情卡（双栏对比最近作答与正确答案、选项对比、解析折叠及作答轮次史）。
 */
import type { WrongQuestionCard } from "@tutor/contract";
import { optionsPublicStructureOf } from "@tutor/contract";
import { displayStemMd } from "@tutor/md-dsl";
import { cn } from "cn";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  NotebookPen,
  RotateCcw,
  XCircle,
} from "lucide-react";
import { Link } from "react-router";
import { SourceBadge } from "@/components/source-badge";
import { Button } from "@/components/ui/button";
import { InlineMarkdown } from "@/features/markdown/InlineMarkdown";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import {
  formatReferenceAnswers,
  QUESTION_TYPE_LABELS,
} from "@/features/question-display/answer-format";
import { SolutionFold } from "@/features/question-display/SolutionFold";
import {
  OptionComparisonList,
  optionCorrectOf,
} from "@/features/question-display/views/choice-comparison";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { formatCnTime } from "@/lib/time";
import { recordTitleOf } from "./records-views";

export function WrongQuestionRow({
  question,
  expanded,
  onToggle,
  selection,
}: {
  question: WrongQuestionCard;
  expanded: boolean;
  onToggle: () => void;
  selection?: { checked: boolean } | undefined;
}) {
  const lastRound = question.rounds[question.rounds.length - 1];
  const selecting = selection !== undefined;
  return (
    <button
      type="button"
      {...(selecting
        ? {
            role: "checkbox",
            "aria-checked": selection.checked,
            "aria-label": `选择题目 ${question.questionId} ${question.originUnitTitle ?? ""}`.trim(),
          }
        : { "aria-expanded": expanded })}
      onClick={onToggle}
      className={cn(
        "flex min-h-12 w-full items-center gap-x-3 gap-y-1 rounded-xl border bg-card px-4 py-2.5 text-left text-card-foreground shadow-[var(--card-shadow)] outline-none transition-[border-color,background-color,box-shadow] hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-ring",
        selecting && selection.checked
          ? "border-[var(--border-strong)] bg-[var(--surface-selected)]"
          : expanded
            ? "border-[var(--border-strong)] bg-[var(--surface-subtle)]/55"
            : "border-[var(--border-hairline)]",
      )}
    >
      {selecting && (
        <span
          aria-hidden
          className={cn(
            "flex size-5 shrink-0 items-center justify-center rounded-md border transition-colors",
            selection.checked
              ? "border-primary bg-primary text-primary-foreground"
              : "border-[var(--border-control)] bg-card text-transparent",
          )}
        >
          <Check className="size-3.5" />
        </span>
      )}
      <span className="shrink-0 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-2 py-0.5 text-xs font-medium text-muted-foreground">
        {QUESTION_TYPE_LABELS[question.type]}
      </span>
      <span className="min-w-0 flex-1 truncate text-sm text-foreground">
        <InlineMarkdown source={displayStemMd(question)} />
      </span>
      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
        错 {question.wrongCount} · 对 {question.correctCount}
      </span>
      {lastRound !== undefined &&
        (lastRound.correct ? (
          <CheckCircle2
            aria-label="最近一轮做对"
            className="size-4 shrink-0 text-[var(--status-success-fg)]"
          />
        ) : lastRound.answered ? (
          <XCircle
            aria-label="最近一轮做错"
            className="size-4 shrink-0 text-[var(--status-danger-fg)]"
          />
        ) : (
          <XCircle
            aria-label="最近一轮未做"
            className="size-4 shrink-0 text-muted-foreground"
          />
        ))}
      <span className="shrink-0 whitespace-nowrap text-right text-xs tabular-nums text-muted-foreground">
        {formatCnTime(question.lastAt)}
      </span>
      {!selecting && (
        <ChevronDown
          aria-hidden
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform",
            expanded && "rotate-180",
          )}
        />
      )}
    </button>
  );
}

function FirstCorrectMark({ firstCorrect }: { firstCorrect: boolean }) {
  return firstCorrect ? (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--status-success-bg)] px-2 py-0.5 text-xs font-medium text-[var(--status-success-fg)]">
      <CheckCircle2 aria-hidden className="size-3" />
      首次做对
    </span>
  ) : (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--status-danger-bg)] px-2 py-0.5 text-xs font-medium text-[var(--status-danger-fg)]">
      <XCircle aria-hidden className="size-3" />
      首次做错
    </span>
  );
}

function RoundsHistory({ question }: { question: WrongQuestionCard }) {
  const routes = usePortalRoutes();

  return (
    <section
      aria-label="轮次史"
      className="flex flex-col gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/45 px-4 py-3"
    >
      <p className="text-xs font-semibold text-foreground">
        已做错 {question.wrongCount} 次 · 做对 {question.correctCount} 次
      </p>
      <ol className="divide-y divide-[var(--border-hairline)]">
        {question.rounds.map((round, index) => (
          <li key={round.attemptId}>
            <Link
              to={routes.learning(`attempts/${round.attemptId}`)}
              aria-label={`查看第 ${index + 1} 轮作答：${round.sourceTitle}`}
              title="查看这一次的作答"
              className="-mx-2 flex min-h-10 flex-wrap items-center gap-x-2.5 gap-y-0.5 rounded-lg px-2 py-1.5 text-xs text-muted-foreground outline-none transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="font-semibold text-foreground">
                第 {index + 1} 轮
              </span>
              {round.correct ? (
                <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--status-success-bg)] px-1.5 py-0.5 font-medium text-[var(--status-success-fg)]">
                  <CheckCircle2 aria-hidden className="size-3" />
                  做对
                </span>
              ) : round.answered ? (
                <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--status-danger-bg)] px-1.5 py-0.5 font-medium text-[var(--status-danger-fg)]">
                  <XCircle aria-hidden className="size-3" />
                  做错
                </span>
              ) : (
                <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-medium text-muted-foreground">
                  <XCircle aria-hidden className="size-3" />
                  未做
                </span>
              )}
              {round.studentFlag === "unsure" && (
                <span className="shrink-0 rounded bg-[var(--status-warning-bg)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--status-warning-fg)]">
                  标过不会
                </span>
              )}
              <span className="min-w-0 truncate">
                {round.sourceTitle}
                {round.courseName !== null && `（${round.courseName}）`}
              </span>
              <span className="ml-auto shrink-0 whitespace-nowrap tabular-nums">
                {formatCnTime(round.submittedAt)}
              </span>
              <ChevronRight
                aria-hidden
                className="size-3.5 shrink-0 text-muted-foreground/60"
              />
            </Link>
          </li>
        ))}
      </ol>
      {question.pendingCount > 0 && (
        <p className="text-xs text-muted-foreground">
          另有 {question.pendingCount} 轮待老师批改
        </p>
      )}
    </section>
  );
}

function WrongOptions({ question }: { question: WrongQuestionCard }) {
  const options = question.options;
  if (options === undefined) return null;
  return (
    <OptionComparisonList
      options={optionsPublicStructureOf(options).options}
      picked={[]}
      correct={optionCorrectOf(question.answers)}
      variant="wrong"
    />
  );
}

export function WrongQuestionItem({
  question,
  onPracticeSingle,
  practicingSingle = false,
}: {
  question: WrongQuestionCard;
  onPracticeSingle?: (() => void) | undefined;
  practicingSingle?: boolean | undefined;
}) {
  const routes = usePortalRoutes();
  return (
    <article className="flex flex-col gap-4 rounded-xl border border-[var(--border-strong)] bg-card p-4 text-card-foreground shadow-[var(--card-shadow)] sm:p-5">
      {question.rounds.at(-1)?.reviewSource === "self" && (
        <p className="text-xs text-muted-foreground">最近判定来自学生自评</p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <FirstCorrectMark firstCorrect={question.firstCorrect} />
          <span className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-2 py-0.5 text-xs font-medium text-muted-foreground">
            {QUESTION_TYPE_LABELS[question.type]}
          </span>
          <span
            role="img"
            className="text-xs text-[var(--status-warning-fg)]"
            aria-label={`难度 ${question.difficulty} 星`}
          >
            {"★".repeat(question.difficulty)}
            <span className="text-muted-foreground/40">
              {"★".repeat(5 - question.difficulty)}
            </span>
          </span>
          {question.knowledge.map((name) => (
            <span
              key={name}
              className="rounded-md bg-[var(--surface-subtle)] px-2 py-0.5 text-xs text-muted-foreground"
            >
              #{name}
            </span>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button asChild variant="outline" size="sm" className="min-h-8 text-xs">
            <Link to={routes.learning(`notebook/${encodeURIComponent(question.questionId)}`)}>
              <NotebookPen aria-hidden className="size-3.5" />
              查看题目笔记
            </Link>
          </Button>
          {onPracticeSingle ? (
            <Button
              size="sm"
              className="min-h-8 text-xs"
              disabled={practicingSingle}
              onClick={onPracticeSingle}
            >
              <RotateCcw
                aria-hidden
                className={practicingSingle ? "size-3.5 animate-spin" : "size-3.5"}
              />
              {practicingSingle ? "正在组卷…" : "重练此题"}
            </Button>
          ) : null}
        </div>
      </div>

      <RichMarkdown source={displayStemMd(question)} className="text-[15px]" />
      <WrongOptions question={question} />

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--status-danger-bg)]/45 px-4 py-3 text-sm">
          <span className="text-xs font-semibold text-[var(--status-danger-fg)]">
            我的最近答案：
          </span>
          <span
            className={cn(
              "font-medium text-foreground break-words",
              question.answerText === null && "text-muted-foreground",
            )}
          >
            {question.answerText ?? "未作答"}
          </span>
        </div>

        <div className="flex flex-col gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--status-success-bg)]/45 px-4 py-3 text-sm">
          <span className="text-xs font-semibold text-[var(--status-success-fg)]">
            正确答案：
          </span>
          {question.answers === null ? (
            <span className="font-medium text-foreground">
              由老师批改后公布
            </span>
          ) : (
            <RichMarkdown
              source={formatReferenceAnswers(question.answers)}
              className="min-w-0 font-medium text-foreground [&_p]:my-0"
            />
          )}
        </div>
      </div>

      <SolutionFold solutionMd={question.solutionMd} />

      <RoundsHistory question={question} />

      <p className="flex flex-wrap items-center gap-2 border-t border-[var(--border-hairline)] pt-3 text-xs text-muted-foreground">
        <SourceBadge sourceType={question.sourceType} />
        <span className="min-w-0 truncate">
          最近来源：{recordTitleOf(question)}
          {question.courseName !== null && `（${question.courseName}）`}
        </span>
        <span className="ml-auto shrink-0 whitespace-nowrap tabular-nums">
          {formatCnTime(question.lastAt)}
        </span>
      </p>
    </article>
  );
}
