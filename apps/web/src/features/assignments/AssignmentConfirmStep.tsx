/**
 * 布置作业向导第③步：确认组合方式、重做策略、标题/截止时间、答案公布时机与已做过记录提示。
 */
import type { AssignmentCheckHint } from "@tutor/contract";
import { defaultAssignmentTitle } from "@tutor/contract";
import { Loader2, Plus, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatDueTime, localInputToUtcIso } from "@/lib/time";
import type {
  WizardFeedbackChoice,
  WizardUnit,
} from "./use-assignment-compose-wizard";

function checkHintLine(hint: AssignmentCheckHint): string {
  return `${hint.studentName}：已在〈${hint.courseName ?? "课程"}〉中做过〈${hint.unitTitle}〉${hint.submittedCount} 次（已看过答案）`;
}

function dueRelativeHint(localValue: string): string | null {
  if (localValue.length === 0) return null;
  const utc = localInputToUtcIso(localValue);
  const days = Math.ceil(
    (Date.parse(utc) - Date.now()) / (24 * 60 * 60 * 1000),
  );
  if (Number.isNaN(days)) return null;
  if (days < 0) return `该时间已过（北京时间 ${formatDueTime(utc)}）`;
  if (days === 0) return "今天截止（北京时间）";
  return `${days} 天后截止（北京时间 ${formatDueTime(utc)}）`;
}

export function AssignmentConfirmStep({
  courseName,
  studentCount,
  selectedUnits,
  totalQuestions,
  title,
  dueLocal,
  unitGrouping,
  feedbackChoice,
  allowRedo,
  onAllowRedoChange,
  checkPending,
  checkError,
  checkHints,
  mutationError,
  pending,
  onTitleChange,
  onDueChange,
  onUnitGroupingChange,
  onFeedbackChoiceChange,
  onSubmit,
}: {
  courseName: string | null;
  studentCount: number;
  selectedUnits: WizardUnit[];
  totalQuestions: number;
  title: string;
  dueLocal: string;
  unitGrouping: "separate" | "merged";
  feedbackChoice: WizardFeedbackChoice;
  allowRedo: boolean;
  onAllowRedoChange: (allowRedo: boolean) => void;
  checkPending: boolean;
  checkError: string | null;
  checkHints: AssignmentCheckHint[];
  mutationError: string | null;
  pending: boolean;
  onTitleChange: (title: string) => void;
  onDueChange: (dueLocal: string) => void;
  onUnitGroupingChange: (grouping: "separate" | "merged") => void;
  onFeedbackChoiceChange: (choice: WizardFeedbackChoice) => void;
  onSubmit: (event: React.FormEvent) => void;
}) {
  const dueHint = dueRelativeHint(dueLocal);
  const defaultTitle = defaultAssignmentTitle(
    selectedUnits.map((unit) => unit.title),
  );
  const releaseBlocked =
    feedbackChoice === "after_due" && dueLocal.length === 0;
  const optionClass = (selected: boolean): string =>
    `flex min-h-11 flex-1 cursor-pointer items-start gap-3 rounded-xl border px-3 py-2.5 text-sm outline-none select-none transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring ${
      selected
        ? "border-primary/50 bg-primary/5"
        : "border-[var(--border-hairline)] bg-card hover:bg-muted/50"
    }`;

  return (
    <section aria-label="第③步 确认布置" className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/45 p-3.5">
        <p className="text-sm tabular-nums">
          对象：
          {courseName !== null
            ? `课程「${courseName}」成员（已选 ${studentCount} 人）`
            : `不按课程（已选 ${studentCount} 人）`}
        </p>
        <p className="text-sm font-medium tabular-nums">
          作业内容（按作答顺序，共 {totalQuestions} 题）
        </p>
        <ol className="flex flex-col gap-0.5 tabular-nums">
          {selectedUnits.map((unit, index) => (
            <li key={unit.unitId} className="text-xs text-muted-foreground">
              {index + 1}. {unit.title}（{unit.questionCount} 题）
            </li>
          ))}
        </ol>
      </div>

      <form className="flex flex-col gap-4" onSubmit={onSubmit}>
        <fieldset className="flex flex-col gap-1.5">
          <legend className="text-sm font-medium">作业组合方式</legend>
          <div className="flex flex-col gap-2 sm:flex-row">
            <label className={optionClass(unitGrouping === "separate")}>
              <input
                type="radio"
                name="wizard-unit-grouping"
                className="mt-0.5 size-4 shrink-0 accent-[var(--color-primary)]"
                checked={unitGrouping === "separate"}
                onChange={() => onUnitGroupingChange("separate")}
              />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium">每个单元一份作业（推荐）</span>
                <span className="text-xs text-muted-foreground">
                  学生端分别看到 {selectedUnits.length} 份作业，各自作答与交卷
                </span>
              </span>
            </label>
            <label className={optionClass(unitGrouping === "merged")}>
              <input
                type="radio"
                name="wizard-unit-grouping"
                className="mt-0.5 size-4 shrink-0 accent-[var(--color-primary)]"
                checked={unitGrouping === "merged"}
                onChange={() => onUnitGroupingChange("merged")}
              />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium">合并为一份作业</span>
                <span className="text-xs text-muted-foreground">
                  所有单元合成一份试卷，一次作答一次交卷
                </span>
              </span>
            </label>
          </div>
        </fieldset>

        <fieldset className="flex flex-col gap-1.5">
          <legend className="text-sm font-medium">学生重做</legend>
          <div className="flex flex-col gap-2 sm:flex-row">
            <label className={optionClass(allowRedo)}>
              <input
                type="radio"
                name="wizard-allow-redo"
                className="mt-0.5 size-4 shrink-0 accent-[var(--color-primary)]"
                checked={allowRedo}
                onChange={() => onAllowRedoChange(true)}
              />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium">允许重做（默认）</span>
                <span className="text-xs text-muted-foreground">
                  学生做完后可以重新开始一次新的作答，历次成绩都保留
                </span>
              </span>
            </label>
            <label className={optionClass(!allowRedo)}>
              <input
                type="radio"
                name="wizard-allow-redo"
                className="mt-0.5 size-4 shrink-0 accent-[var(--color-primary)]"
                checked={!allowRedo}
                onChange={() => onAllowRedoChange(false)}
              />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium">不允许重做</span>
                <span className="text-xs text-muted-foreground">
                  学生只能回看已交的作答，不能重新开始
                </span>
              </span>
            </label>
          </div>
        </fieldset>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            {unitGrouping === "separate" ? (
              <>
                <label htmlFor="wizard-title" className="text-sm font-medium">
                  作业标题（留空时每份使用各自单元的标题）
                </label>
                <Input
                  id="wizard-title"
                  value={title}
                  onChange={(e) => onTitleChange(e.target.value)}
                  placeholder="填写后每份标题为「标题·单元名」，留空则用各单元自己的标题"
                  maxLength={100}
                />
              </>
            ) : (
              <>
                <label htmlFor="wizard-title" className="text-sm font-medium">
                  作业标题（留空使用默认标题）
                </label>
                <Input
                  id="wizard-title"
                  value={title}
                  onChange={(e) => onTitleChange(e.target.value)}
                  placeholder={`默认：${defaultTitle}`}
                  maxLength={100}
                />
              </>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="wizard-due" className="text-sm font-medium">
              截止时间（可选，北京时间）
            </label>
            <Input
              id="wizard-due"
              type="datetime-local"
              value={dueLocal}
              onChange={(e) => onDueChange(e.target.value)}
            />
            {dueHint && (
              <p aria-live="polite" className="text-xs text-muted-foreground">
                {dueHint}
              </p>
            )}
          </div>
        </div>

        <fieldset className="flex flex-col gap-1.5">
          <legend className="text-sm font-medium">答案公布时机</legend>
          <div className="flex flex-col gap-2 sm:flex-row">
            <label className={optionClass(feedbackChoice === "student_choice")}>
              <input
                type="radio"
                name="wizard-answer-release"
                className="mt-0.5 size-4 shrink-0 accent-[var(--color-primary)]"
                checked={feedbackChoice === "student_choice"}
                onChange={() => onFeedbackChoiceChange("student_choice")}
              />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium">由学生选择（默认）</span>
                <span className="text-xs text-muted-foreground">
                  学生可自选「每题提交后查看」或「交卷后统一查看」
                </span>
              </span>
            </label>
            <label className={optionClass(feedbackChoice === "after_submit")}>
              <input
                type="radio"
                name="wizard-answer-release"
                className="mt-0.5 size-4 shrink-0 accent-[var(--color-primary)]"
                checked={feedbackChoice === "after_submit"}
                onChange={() => onFeedbackChoiceChange("after_submit")}
              />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium">交卷后公布</span>
                <span className="text-xs text-muted-foreground">
                  学生交卷后立刻看到对错、参考答案与详解
                </span>
              </span>
            </label>
            <label className={optionClass(feedbackChoice === "after_due")}>
              <input
                type="radio"
                name="wizard-answer-release"
                className="mt-0.5 size-4 shrink-0 accent-[var(--color-primary)]"
                checked={feedbackChoice === "after_due"}
                onChange={() => onFeedbackChoiceChange("after_due")}
              />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium">截止后公布</span>
                <span className="text-xs text-muted-foreground">
                  截止时间前学生只见本人答案，截止后统一公布
                </span>
              </span>
            </label>
          </div>
          {releaseBlocked && (
            <p role="alert" className="text-xs text-destructive">
              选择「截止后公布」时必须先填写截止时间。
            </p>
          )}
        </fieldset>

        {checkPending && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 aria-hidden className="size-4 animate-spin" />
            正在检查名单学生在课程练习中的已做过记录…
          </p>
        )}
        {checkError !== null && (
          <p className="text-sm text-muted-foreground">
            已做过检查失败（{checkError}），不影响布置。
          </p>
        )}
        {checkHints.length > 0 && (
          <div className="flex flex-col gap-1.5 rounded-xl border border-amber-300/60 bg-amber-50 p-3 text-sm dark:border-amber-500/30 dark:bg-amber-500/10">
            <p className="flex items-center gap-1.5 font-medium text-amber-800 dark:text-amber-300">
              <TriangleAlert aria-hidden className="size-4 shrink-0" />
              以下学生已在课程练习中做过所选单元（已看过答案）。仅提示，不影响布置：
            </p>
            <ul className="flex flex-col gap-1 text-amber-800 dark:text-amber-300">
              {checkHints.map((hint) => (
                <li
                  key={`${hint.studentId}:${hint.courseId ?? "-"}:${hint.unitId}`}
                >
                  {checkHintLine(hint)}
                </li>
              ))}
            </ul>
          </div>
        )}

        {mutationError && (
          <p role="alert" className="text-sm text-destructive">
            {mutationError}
          </p>
        )}

        <Button
          type="submit"
          className="min-h-11 px-5"
          disabled={pending || releaseBlocked}
        >
          {pending ? (
            <>
              <Loader2 aria-hidden className="animate-spin" />
              正在布置…
            </>
          ) : unitGrouping === "separate" ? (
            <>
              <Plus aria-hidden />
              布置作业（{selectedUnits.length} 份 · 共 {totalQuestions} 题）
            </>
          ) : (
            <>
              <Plus aria-hidden />
              布置作业（{selectedUnits.length} 个单元 · {totalQuestions} 题）
            </>
          )}
        </Button>
      </form>
    </section>
  );
}
