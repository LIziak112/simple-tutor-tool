import {
  WRONG_DAYS_LABELS,
  WRONG_DAYS_OPTIONS,
  WRONG_MIN_LABELS,
  WRONG_MIN_OPTIONS,
  wrongDaysLabel,
  wrongMinLabel,
} from "@/features/student/wrong-filter-labels";

export {
  wrongDaysLabel,
  wrongMinLabel,
} from "@/features/student/wrong-filter-labels";

import type { WrongQuestionCard } from "@tutor/contract";
import { optionsPublicStructureOf } from "@tutor/contract";
import { displayStemMd } from "@tutor/md-dsl";
import { cn } from "cn";
import dayjs from "dayjs";
import timezone from "dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  NotebookPen,
  RotateCcw,
  X,
  XCircle,
} from "lucide-react";
import { useState } from "react";
import { Link } from "react-router";
import { SourceBadge } from "@/components/source-badge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  formatReferenceAnswers,
  QUESTION_TYPE_LABELS,
} from "@/features/question-display/answer-format";
import {
  OptionComparisonList,
  optionCorrectOf,
} from "@/features/question-display/views/choice-comparison";
import { SolutionFold } from "@/features/question-display/SolutionFold";
import { InlineMarkdown } from "@/features/markdown/InlineMarkdown";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";
import { usePortalRoutes } from "@/features/runtime/portal-runtime";
import { DISPLAY_TZ, formatCnTime } from "@/lib/time";
import { recordTitleOf } from "./records-views";

dayjs.extend(utc);
dayjs.extend(timezone);

export type WrongTab = "pending" | "conquered";
export type WrongGroupMode = "unit" | "time" | "knowledge";
export type WrongDaysFilter = number;
export type WrongMinFilter = number;

function parseBoundedInt(
  value: string,
  min: number,
  max: number,
): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max
    ? parsed
    : null;
}

export function parseWrongDaysFilter(value: string): WrongDaysFilter | null {
  return parseBoundedInt(value, 1, 3650);
}

export function parseWrongMinFilter(value: string): WrongMinFilter | null {
  return parseBoundedInt(value, 1, 99);
}

export function parseWrongKnowledgeFilter(raw: string | null): string[] {
  if (raw === null) return [];
  return [
    ...new Set(
      raw
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name !== ""),
    ),
  ];
}

export interface WrongQuestionsUrlState {
  tab: WrongTab;
  group: WrongGroupMode;
  courseId: string | null;
  knowledge: string[];
  days: WrongDaysFilter | null;
  wrongMin: WrongMinFilter | null;
}

export const DEFAULT_WRONG_QUESTIONS_URL_STATE: WrongQuestionsUrlState = {
  tab: "pending",
  group: "unit",
  courseId: null,
  knowledge: [],
  days: null,
  wrongMin: null,
};

export function parseWrongQuestionsUrl(
  search: URLSearchParams,
): WrongQuestionsUrlState {
  const group = search.get("group");
  const courseId = search.get("courseId");
  return {
    tab:
      search.get("tab") === "conquered" ||
      search.get("includeResolved") === "true"
        ? "conquered"
        : "pending",
    group: group === "time" || group === "knowledge" ? group : "unit",
    courseId: courseId !== null && courseId !== "" ? courseId : null,
    knowledge: parseWrongKnowledgeFilter(search.get("knowledge")),
    days: parseWrongDaysFilter(search.get("days") ?? ""),
    wrongMin: parseWrongMinFilter(search.get("wrongMin") ?? ""),
  };
}

export function wrongQuestionsUrlQuery(
  state: WrongQuestionsUrlState,
): URLSearchParams {
  const params = new URLSearchParams();
  if (state.tab !== DEFAULT_WRONG_QUESTIONS_URL_STATE.tab) {
    params.set("tab", state.tab);
  }
  if (state.group !== DEFAULT_WRONG_QUESTIONS_URL_STATE.group) {
    params.set("group", state.group);
  }
  if (state.courseId !== null) {
    params.set("courseId", state.courseId);
  }
  if (state.knowledge.length > 0) {
    params.set("knowledge", state.knowledge.join(","));
  }
  if (state.days !== null) {
    params.set("days", String(state.days));
  }
  if (state.wrongMin !== null) {
    params.set("wrongMin", String(state.wrongMin));
  }
  return params;
}

export function filterWrongQuestionsByCourse(
  questions: WrongQuestionCard[],
  courseId: string | null,
): WrongQuestionCard[] {
  if (courseId === null) return questions;
  return questions.filter((question) =>
    question.rounds.some((round) => round.courseId === courseId),
  );
}

export function filterWrongQuestions(
  questions: WrongQuestionCard[],
  state: Pick<
    WrongQuestionsUrlState,
    "courseId" | "knowledge" | "days" | "wrongMin"
  >,
  now: Date = new Date(),
): WrongQuestionCard[] {
  const { knowledge, days, wrongMin } = state;
  let result = filterWrongQuestionsByCourse(questions, state.courseId);
  if (knowledge.length > 0) {
    result = result.filter((question) =>
      question.knowledge.some((name) => knowledge.includes(name)),
    );
  }
  if (days !== null) {
    const cutoff = dayjs(now)
      .tz(DISPLAY_TZ)
      .startOf("day")
      .subtract(days - 1, "day")
      .utc()
      .toISOString();
    result = result.filter((question) => question.lastAt >= cutoff);
  }
  if (wrongMin !== null) {
    result = result.filter((question) => question.wrongCount >= wrongMin);
  }
  return result;
}

export function wrongKnowledgeOptions(
  questions: WrongQuestionCard[],
): Array<{ name: string; count: number }> {
  const countByName = new Map<string, number>();
  for (const question of questions) {
    for (const name of question.knowledge) {
      countByName.set(name, (countByName.get(name) ?? 0) + 1);
    }
  }
  return [...countByName.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name, "zh-Hans-CN"),
    );
}

export interface WrongQuestionGroup {
  key: string;
  title: string;
  questions: WrongQuestionCard[];
}

interface TimeBucket {
  key: string;
  title: string;
  rank: number;
}

function timeBucketOf(lastAt: string, now: Date): TimeBucket {
  const time = dayjs.utc(lastAt).tz(DISPLAY_TZ);
  const today = dayjs(now).tz(DISPLAY_TZ).startOf("day");
  const thisMonday = today.subtract((today.day() + 6) % 7, "day");
  if (!time.isBefore(thisMonday))
    return { key: "this-week", title: "本周", rank: 0 };
  const lastMonday = thisMonday.subtract(7, "day");
  if (!time.isBefore(lastMonday))
    return { key: "last-week", title: "上周", rank: 1 };
  if (!time.isBefore(today.startOf("month"))) {
    return { key: "this-month", title: "本月", rank: 2 };
  }
  return { key: "earlier", title: "更早", rank: 3 };
}

function latestAtOf(group: WrongQuestionGroup): string {
  return group.questions[0]?.lastAt ?? "";
}

export function groupWrongQuestions(
  questions: WrongQuestionCard[],
  mode: WrongGroupMode,
  now: Date = new Date(),
): WrongQuestionGroup[] {
  if (mode === "time") {
    const byBucket = new Map<
      string,
      WrongQuestionGroup & { bucket: TimeBucket }
    >();
    for (const question of questions) {
      const bucket = timeBucketOf(question.lastAt, now);
      const group = byBucket.get(bucket.key) ?? {
        key: bucket.key,
        title: bucket.title,
        questions: [],
        bucket,
      };
      group.questions.push(question);
      byBucket.set(bucket.key, group);
    }
    return [...byBucket.values()]
      .sort((a, b) => a.bucket.rank - b.bucket.rank)
      .map(({ bucket: _bucket, ...group }) => group);
  }
  const byKey = new Map<string, WrongQuestionGroup>();
  for (const question of questions) {
    const key =
      mode === "unit"
        ? (question.originUnitId ?? "")
        : (question.knowledge[0] ?? "");
    const title =
      mode === "unit"
        ? (question.originUnitTitle ?? "未归类")
        : (question.knowledge[0] ?? "未标注考点");
    const group = byKey.get(key) ?? { key, title, questions: [] };
    group.questions.push(question);
    byKey.set(key, group);
  }
  return [...byKey.values()].sort(
    (a, b) =>
      latestAtOf(b).localeCompare(latestAtOf(a)) ||
      a.title.localeCompare(b.title, "zh"),
  );
}

export function groupCountLabel(tab: WrongTab, count: number): string {
  return tab === "pending" ? `待复习 ${count} 题` : `已攻克 ${count} 题`;
}

/**
 * 单条错题紧凑行（v11 纸墨排版：只使用短语级内联节点以满足按钮无障碍规范，保留 KaTeX 单行真渲染）。
 */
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
            "aria-label": `选择题目 ${question.questionId}`,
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

/**
 * 单条错题完整展开卡（v11 排版：左右双栏对比「我的最近答案」与「正确答案」，保留全部单测契约）。
 */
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

export function WrongPracticeButton({
  label,
  count,
  loading = false,
  compact = false,
  onPractice,
}: {
  label: string;
  count: number;
  loading?: boolean;
  compact?: boolean;
  onPractice: () => void;
}) {
  return (
    <Button
      variant={compact ? "ghost" : "default"}
      size={compact ? "sm" : "default"}
      className={
        compact
          ? "min-h-9 px-2.5 text-xs font-medium text-muted-foreground hover:text-foreground"
          : "min-h-10 px-4 text-sm"
      }
      disabled={count === 0 || loading}
      aria-label={
        count === 0
          ? `${label}（当前没有可重练的题）`
          : `${label}（${count} 题）`
      }
      onClick={onPractice}
    >
      <RotateCcw
        aria-hidden
        className={loading ? "size-3.5 animate-spin" : "size-3.5"}
      />
      {loading ? "正在组卷…" : `${label}（${count} 题）`}
    </Button>
  );
}

function segmentClass(active: boolean): string {
  return cn(
    "flex min-h-9 items-center justify-center gap-1.5 rounded-md px-3 text-xs font-medium whitespace-nowrap outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring sm:text-sm",
    active
      ? "bg-card text-foreground shadow-2xs"
      : "text-muted-foreground hover:text-foreground",
  );
}

export function WrongTabSwitch({
  tab,
  pendingCount,
  conqueredCount,
  onSelect,
}: {
  tab: WrongTab;
  pendingCount: number;
  conqueredCount: number;
  onSelect: (tab: WrongTab) => void;
}) {
  return (
    <fieldset
      aria-label="错题分区"
      className="flex items-center gap-0.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)] p-0.5"
    >
      <button
        type="button"
        className={segmentClass(tab === "pending")}
        aria-pressed={tab === "pending"}
        onClick={() => onSelect("pending")}
      >
        待复习 {pendingCount} 题
      </button>
      <button
        type="button"
        className={segmentClass(tab === "conquered")}
        aria-pressed={tab === "conquered"}
        onClick={() => onSelect("conquered")}
      >
        已攻克 {conqueredCount} 题
      </button>
    </fieldset>
  );
}

export function WrongGroupSwitch({
  group,
  onSelect,
}: {
  group: WrongGroupMode;
  onSelect: (group: WrongGroupMode) => void;
}) {
  const options: Array<{ value: WrongGroupMode; label: string }> = [
    { value: "unit", label: "按练习" },
    { value: "time", label: "按时间" },
    { value: "knowledge", label: "按考点" },
  ];
  return (
    <fieldset
      aria-label="分组维度"
      className="flex items-center gap-0.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)] p-0.5"
    >
      {options.map((option) => (
        <button
          type="button"
          key={option.value}
          className={segmentClass(group === option.value)}
          aria-pressed={group === option.value}
          onClick={() => onSelect(option.value)}
        >
          {option.label}
        </button>
      ))}
    </fieldset>
  );
}

const FILTER_INPUT_CLASS =
  "min-h-10 min-w-28 max-w-52 rounded-lg border border-[var(--border-control)] bg-card px-3 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring";

function KnowledgeFilterInput({
  selected,
  options,
  onChange,
}: {
  selected: string[];
  options: Array<{ name: string; count: number }>;
  onChange: (next: string[]) => void;
}) {
  const [draft, setDraft] = useState("");
  const addSelected = (raw: string): void => {
    const name = raw.trim();
    setDraft("");
    if (name === "" || selected.includes(name)) return;
    onChange([...selected, name]);
  };
  return (
    <div className="flex min-w-0 items-center gap-2">
      <label
        htmlFor="wrong-knowledge-filter"
        className="shrink-0 text-xs font-medium text-muted-foreground"
      >
        考点
      </label>
      <input
        id="wrong-knowledge-filter"
        list="wrong-knowledge-options"
        type="text"
        className={FILTER_INPUT_CLASS}
        placeholder="输入考点，回车添加"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            addSelected(draft);
          }
        }}
      />
      <datalist id="wrong-knowledge-options">
        {options
          .filter((option) => !selected.includes(option.name))
          .map((option) => (
            <option key={option.name} value={option.name}>
              {option.name}（{option.count}）
            </option>
          ))}
      </datalist>
    </div>
  );
}

function FilterNumberInput({
  id,
  label,
  placeholder,
  value,
  min,
  max,
  listId,
  presets,
  onChange,
}: {
  id: string;
  label: string;
  placeholder: string;
  value: number | null;
  min: number;
  max: number;
  listId: string;
  presets: Array<{ value: string; label: string }>;
  onChange: (value: number | null) => void;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <label
        htmlFor={id}
        className="shrink-0 text-xs font-medium text-muted-foreground"
      >
        {label}
      </label>
      <input
        id={id}
        type="number"
        min={min}
        max={max}
        list={listId}
        className={FILTER_INPUT_CLASS}
        placeholder={placeholder}
        value={value === null ? "" : String(value)}
        onChange={(e) => onChange(parseBoundedInt(e.target.value, min, max))}
      />
      <datalist id={listId}>
        {presets.map((preset) => (
          <option key={preset.value} value={preset.value}>
            {preset.label}
          </option>
        ))}
      </datalist>
    </div>
  );
}

export function WrongFilterBar({
  knowledge,
  days,
  wrongMin,
  knowledgeOptions,
  onChange,
  onClearAll,
}: {
  knowledge: string[];
  days: WrongDaysFilter | null;
  wrongMin: WrongMinFilter | null;
  knowledgeOptions: Array<{ name: string; count: number }>;
  onChange: (patch: {
    knowledge?: string[];
    days?: WrongDaysFilter | null;
    wrongMin?: WrongMinFilter | null;
  }) => void;
  onClearAll: () => void;
}) {
  const hasActive = knowledge.length > 0 || days !== null || wrongMin !== null;
  return (
    <div className="flex flex-col gap-2.5 border-t border-[var(--border-hairline)] pt-3">
      <div className="flex flex-wrap items-center gap-2.5">
        <KnowledgeFilterInput
          selected={knowledge}
          options={knowledgeOptions}
          onChange={(next) => onChange({ knowledge: next })}
        />
        <FilterNumberInput
          id="wrong-days-filter"
          label="时间"
          placeholder="全部时间"
          value={days}
          min={1}
          max={3650}
          listId="wrong-days-presets"
          presets={WRONG_DAYS_OPTIONS.map((d) => ({
            value: String(d),
            label: WRONG_DAYS_LABELS[d],
          }))}
          onChange={(next) => onChange({ days: next })}
        />
        <FilterNumberInput
          id="wrong-wrong-min-filter"
          label="错次"
          placeholder="错次不限"
          value={wrongMin}
          min={1}
          max={99}
          listId="wrong-wrong-min-presets"
          presets={WRONG_MIN_OPTIONS.map((m) => ({
            value: String(m),
            label: WRONG_MIN_LABELS[m],
          }))}
          onChange={(next) => onChange({ wrongMin: next })}
        />
      </div>
      {hasActive && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted-foreground">已筛选：</span>
          {knowledge.map((name) => (
            <Chip
              key={name}
              label={name}
              onClearLabel={`清除考点「${name}」`}
              onClear={() =>
                onChange({
                  knowledge: knowledge.filter((item) => item !== name),
                })
              }
            />
          ))}
          {days !== null && (
            <Chip
              label={wrongDaysLabel(days)}
              onClearLabel="清除时间筛选"
              onClear={() => onChange({ days: null })}
            />
          )}
          {wrongMin !== null && (
            <Chip
              label={wrongMinLabel(wrongMin)}
              onClearLabel="清除错次筛选"
              onClear={() => onChange({ wrongMin: null })}
            />
          )}
          <Button
            variant="ghost"
            size="sm"
            className="min-h-8 px-2 text-xs text-muted-foreground"
            onClick={onClearAll}
          >
            清除全部筛选
          </Button>
        </div>
      )}
    </div>
  );
}

function Chip({
  label,
  onClearLabel,
  onClear,
}: {
  label: string;
  onClearLabel: string;
  onClear: () => void;
}) {
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-card py-0.5 pl-2.5 pr-1 text-xs text-foreground">
      {label}
      <button
        type="button"
        aria-label={onClearLabel}
        className="relative flex size-6 items-center justify-center rounded outline-none transition-colors after:absolute after:-inset-2 after:content-[''] hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onClear}
      >
        <X aria-hidden className="size-3.5" />
      </button>
    </span>
  );
}

export function WrongGroupSelectAll({
  count,
  allSelected,
  onToggle,
}: {
  count: number;
  allSelected: boolean;
  onToggle: () => void;
}) {
  return (
    <Button
      variant="outline"
      size="sm"
      className="min-h-9 px-3 text-xs"
      aria-pressed={allSelected}
      onClick={onToggle}
    >
      {allSelected ? (
        <CheckCircle2 aria-hidden className="size-3.5" />
      ) : (
        <Circle aria-hidden className="size-3.5" />
      )}
      {allSelected ? `取消全选（${count} 题）` : `全选本组（${count} 题）`}
    </Button>
  );
}

export function WrongSelectionBar({
  selectedCount,
  otherTabCount,
  allVisibleSelected,
  visibleCount,
  loading = false,
  onToggleSelectAllVisible,
  onPractice,
  onCancel,
}: {
  selectedCount: number;
  otherTabCount: number;
  allVisibleSelected: boolean;
  visibleCount: number;
  loading?: boolean;
  onToggleSelectAllVisible: () => void;
  onPractice: () => void;
  onCancel: () => void;
}) {
  return (
    <section
      aria-label="选题重练操作栏"
      className="sticky bottom-4 z-20 mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-[var(--border-strong)] bg-popover p-3 text-popover-foreground shadow-[var(--popover-shadow)]"
    >
      <p className="min-w-0 text-sm font-medium" role="status">
        已选 {selectedCount} 题
        {otherTabCount > 0 && (
          <span className="ml-1 text-xs font-normal text-muted-foreground">
            （另有 {otherTabCount} 题不在当前列表）
          </span>
        )}
      </p>
      <Button
        variant="ghost"
        size="sm"
        className="min-h-9 px-3 text-xs text-muted-foreground"
        aria-pressed={allVisibleSelected}
        disabled={visibleCount === 0}
        onClick={onToggleSelectAllVisible}
      >
        {allVisibleSelected ? "取消全选" : `全选当前列表（${visibleCount} 题）`}
      </Button>
      <div className="ml-auto flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          className="min-h-10 px-4 text-sm"
          disabled={loading}
          onClick={onCancel}
        >
          取消选题
        </Button>
        <Button
          className="min-h-10 px-5 text-sm"
          disabled={selectedCount === 0 || loading}
          onClick={onPractice}
        >
          <RotateCcw
            aria-hidden
            className={loading ? "size-4 animate-spin" : "size-4"}
          />
          {loading
            ? "正在组卷…"
            : selectedCount === 0
              ? "重练已选（0 题）"
              : `重练已选（${selectedCount} 题）`}
        </Button>
      </div>
    </section>
  );
}

export function WrongCourseSelect({
  courseId,
  courses,
  coursesPending,
  onChange,
}: {
  courseId: string | null;
  courses: { id: string; name: string }[];
  coursesPending: boolean;
  onChange: (courseId: string | null) => void;
}) {
  const unknownSelected =
    courseId !== null && !courses.some((course) => course.id === courseId);
  return (
    <div className="flex min-w-0 items-center gap-2">
      <label
        htmlFor="wrong-course-filter"
        className="shrink-0 text-xs font-medium text-muted-foreground"
      >
        课程
      </label>
      <Select
        value={courseId ?? ""}
        onValueChange={(val) => onChange(val === "" ? null : val)}
      >
        <SelectTrigger
          id="wrong-course-filter"
          aria-label="课程"
          className="min-h-10 min-w-36 max-w-52 bg-card"
        >
          <SelectValue placeholder="全部课程" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="">全部课程</SelectItem>
          {courses.map((course) => (
            <SelectItem key={course.id} value={course.id}>
              {course.name}
            </SelectItem>
          ))}
          {unknownSelected ? (
            <SelectItem value={courseId}>
              {coursesPending ? "课程加载中…" : "已不在我的课程"}
            </SelectItem>
          ) : null}
        </SelectContent>
      </Select>
    </div>
  );
}
