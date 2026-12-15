import type { PublicOption, QuestionAnswers } from "@tutor/contract";
import { cn } from "cn";
import { letterOf } from "@/features/question-display/answer-format";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";

/** 选项对照的呈现变体 */
export type OptionComparisonVariant =
  | "student"
  | "teacher"
  | "wrong";

export interface TeacherComparisonState {
  readonly isCorrect: boolean;
  readonly isPicked: boolean;
  readonly hasCorrectRef: boolean;
}

export interface TeacherComparisonLabels {
  readonly correctAndPicked?: string;
  readonly correctOnly?: string;
  readonly wrongPick?: string;
  readonly neutralPick?: string;
}

/** 教师批改对照行单源配色（正确项绿底、已交错选红底、未下发答案蓝底、其余中性边框） */
export function teacherComparisonSurfaceClass(
  state: TeacherComparisonState,
  idleClass = "border-border",
): string {
  if (state.isCorrect) {
    return "border-emerald-300 bg-emerald-50 dark:border-emerald-500/40 dark:bg-emerald-500/10";
  }
  if (state.isPicked && state.hasCorrectRef) {
    return "border-red-300 bg-red-50 dark:border-red-500/40 dark:bg-red-500/10";
  }
  return state.isPicked
    ? "border-sky-300 bg-sky-50 dark:border-sky-500/40 dark:bg-sky-500/10"
    : idleClass;
}

/** 教师批改对照行单源右侧判定标签 */
export function TeacherComparisonVerdictTag({
  state,
  labels,
}: {
  readonly state: TeacherComparisonState;
  readonly labels?: TeacherComparisonLabels | undefined;
}) {
  if (state.isCorrect) {
    const text = state.isPicked
      ? (labels?.correctAndPicked ?? "正确项 · 学生选择")
      : (labels?.correctOnly ?? "正确项");
    return (
      <span className="shrink-0 text-xs font-medium text-emerald-700 dark:text-emerald-300">
        {text}
      </span>
    );
  }
  if (state.isPicked) {
    const text = state.hasCorrectRef
      ? (labels?.wrongPick ?? "学生错选")
      : (labels?.neutralPick ?? "学生选择");
    return (
      <span
        className={cn(
          "shrink-0 text-xs font-medium",
          state.hasCorrectRef
            ? "text-red-700 dark:text-red-300"
            : "text-sky-700 dark:text-sky-300",
        )}
      >
        {text}
      </span>
    );
  }
  return null;
}

/**
 * 选项对照行（choice/multi）：语义单源（字母、正确项集合、本人选择集合、公布门控与标签文案）。
 */
export function OptionComparisonList({
  options,
  picked,
  correct,
  variant,
  released = true,
  optionAnchorOf,
}: {
  options: readonly PublicOption[];
  picked: readonly number[];
  correct: readonly number[];
  variant: OptionComparisonVariant;
  released?: boolean;
  optionAnchorOf?: ((index: number) => string | undefined) | undefined;
}) {
  const hasCorrectRef = released && correct.length > 0;
  return (
    <ol className="flex flex-col gap-1.5" aria-label="选项">
      {options.map((option) => {
        const isPicked = picked.includes(option.index);
        const isCorrect =
          variant === "student"
            ? released && correct.includes(option.index)
            : correct.includes(option.index);
        return (
          <li
            key={option.key}
            data-question-ink-anchor={optionAnchorOf?.(option.index)}
            className={cn(
              "flex min-h-11 items-start gap-2 rounded-lg border px-3 py-2 text-sm",
              variant === "student" && "flex-wrap",
              optionRowClass(variant, {
                isCorrect,
                isPicked,
                released,
                hasCorrectRef,
              }),
            )}
          >
            <span className="mt-0.5 w-5 shrink-0 font-semibold">
              {letterOf(option.index)}
            </span>
            <RichMarkdown
              source={option.text}
              className={cn(
                "min-w-0 flex-1",
                variant === "student" ? "text-base [&_p]:my-0" : "text-sm",
              )}
            />
            {variant === "teacher" ? (
              <TeacherComparisonVerdictTag
                state={{ isCorrect, isPicked, hasCorrectRef }}
              />
            ) : (
              <>
                {isCorrect && (
                  <span className="shrink-0 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                    {variant === "student" && isPicked
                      ? "正确项 · 你的选择"
                      : "正确项"}
                  </span>
                )}
                {variant === "student" && isPicked && !isCorrect && (
                  <span
                    className={cn(
                      "shrink-0 text-xs font-medium",
                      released
                        ? "text-red-700 dark:text-red-300"
                        : "text-foreground",
                    )}
                  >
                    你的选择
                  </span>
                )}
              </>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** 选项行配色（student 未公布=本人选中中性；teacher 复用 teacherComparisonSurfaceClass） */
function optionRowClass(
  variant: OptionComparisonVariant,
  state: {
    isCorrect: boolean;
    isPicked: boolean;
    released: boolean;
    hasCorrectRef: boolean;
  },
): string {
  if (variant === "student") {
    if (state.isCorrect)
      return "border-emerald-300 bg-emerald-50 dark:border-emerald-500/40 dark:bg-emerald-500/10";
    if (state.isPicked && state.released)
      return "border-red-300 bg-red-50 dark:border-red-500/40 dark:bg-red-500/10";
    if (state.isPicked) return "border-primary bg-primary/5";
    return "border-transparent";
  }
  if (variant === "teacher") {
    return teacherComparisonSurfaceClass(state);
  }
  return state.isCorrect
    ? "border-emerald-300 bg-emerald-50 dark:border-emerald-500/40 dark:bg-emerald-500/10"
    : "border-transparent";
}

/** 参考答案 → 正确项集合（choice/multi；其余 kind 空集；缺省/无参考为空集） */
export function optionCorrectOf(
  answers: QuestionAnswers | null | undefined,
): readonly number[] {
  if (answers === null || answers === undefined) return [];
  return answers.kind === "choice"
    ? [answers.index]
    : answers.kind === "multi"
      ? answers.indexes
      : [];
}
