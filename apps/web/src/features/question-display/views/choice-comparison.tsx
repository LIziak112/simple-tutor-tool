import type {
  PublicOption,
  QuestionAnswers,
  StudentAnswer,
} from "@tutor/contract";
import { cn } from "cn";
import { letterOf } from "@/features/question-display/answer-format";
import { RichMarkdown } from "@/features/markdown/RichMarkdown";

/** 选项对照的呈现变体 */
export type OptionComparisonVariant =
  | "student"
  | "teacher"
  | "wrong";

/**
 * 选项对照行（choice/multi）：语义单源（字母、正确项集合、本人选择集合、公布门控与标签文案）。
 */
export function OptionComparisonList({
  options,
  picked,
  correct,
  variant,
  released = true,
}: {
  options: readonly PublicOption[];
  picked: readonly number[];
  correct: readonly number[];
  variant: OptionComparisonVariant;
  released?: boolean;
}) {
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
            className={cn(
              "flex min-h-11 items-start gap-2 rounded-lg border px-3 py-2 text-sm",
              variant === "student" && "flex-wrap",
              optionRowClass(variant, { isCorrect, isPicked, released }),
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
            {isCorrect && variant !== "teacher" && (
              <span className="shrink-0 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                {variant === "student" && isPicked
                  ? "正确项 · 你的选择"
                  : "正确项"}
              </span>
            )}
            {isCorrect && variant === "teacher" && (
              <span className="shrink-0 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                正确项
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
            {variant === "teacher" && isPicked && (
              <span className="shrink-0 text-xs font-medium text-sky-700 dark:text-sky-300">
                学生选择
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** 选项行配色（三变体各自的现网配色逐字保持；student 未公布=本人选中中性） */
export function optionRowClass(
  variant: OptionComparisonVariant,
  state: { isCorrect: boolean; isPicked: boolean; released: boolean },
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
    return state.isPicked
      ? "border-sky-300 bg-sky-50 dark:border-sky-500/40 dark:bg-sky-500/10"
      : "border-border";
  }
  return state.isCorrect
    ? "border-emerald-300 bg-emerald-50 dark:border-emerald-500/40 dark:bg-emerald-500/10"
    : "border-transparent";
}

/** 本人答案 → 选中项集合（choice 取单选、multi 取多选；其余 kind 空集） */
export function optionPickedOf(
  answer: StudentAnswer | null | undefined,
): readonly number[] {
  if (answer === null || answer === undefined) return [];
  return answer.kind === "choice"
    ? [answer.index]
    : answer.kind === "multi"
      ? answer.indexes
      : [];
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
