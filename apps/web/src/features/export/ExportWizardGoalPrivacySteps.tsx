import {
  LEARNING_PACK_CUSTOM_PROMPT_MAX,
  LEARNING_PACK_GOAL_LABELS,
  type LearningPackGoal,
} from "@tutor/contract";
import { TriangleAlert } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { GOAL_OPTIONS } from "@/features/export/export-wizard-options";

export interface ExportWizardGoalStepProps {
  goal: LearningPackGoal;
  customPrompt: string;
  goalAutoMessage: string | null;
  onGoalChange: (goal: LearningPackGoal) => void;
  onCustomPromptChange: (prompt: string) => void;
}

export function ExportWizardGoalStep({
  goal,
  customPrompt,
  goalAutoMessage,
  onGoalChange,
  onCustomPromptChange,
}: ExportWizardGoalStepProps) {
  return (
    <section aria-label="第③步 选择任务目标" className="flex flex-col gap-4">
      <fieldset className="flex flex-col gap-2.5 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
        <legend className="px-1 text-xs font-semibold text-foreground">
          任务目标（决定数据包内 prompt.md 的分析模板）
        </legend>
        <div className="grid gap-2.5 sm:grid-cols-2">
          {GOAL_OPTIONS.map((option) => (
            <label
              key={option.value}
              className={`flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 text-sm outline-none select-none transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring ${
                goal === option.value
                  ? "border-primary bg-accent/60"
                  : "border-[var(--border-control)] bg-background hover:bg-muted/50"
              }`}
            >
              <input
                type="radio"
                name="export-goal"
                className="mt-0.5 size-4 shrink-0 accent-[var(--color-primary)]"
                checked={goal === option.value}
                onChange={() => onGoalChange(option.value)}
              />
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="font-medium">
                  {LEARNING_PACK_GOAL_LABELS[option.value]}
                </span>
                <span className="text-xs text-muted-foreground">
                  {option.description}
                </span>
              </span>
            </label>
          ))}
        </div>
        {goalAutoMessage && (
          <p
            aria-live="polite"
            className="rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-xs text-primary"
          >
            {goalAutoMessage}
          </p>
        )}
        <p className="text-xs text-muted-foreground">
          模板会按第②步勾选的模块自动拼装（如未勾手写过程，提示词中不会提
          笔迹）；全文见「学情分析提示词」文档。
        </p>
      </fieldset>

      <div className="flex flex-col gap-1.5 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
        <label
          htmlFor="export-custom-prompt"
          className="text-xs font-semibold text-foreground"
        >
          教师附加要求（可选，追加在 prompt.md 的「教师附加要求」段）
        </label>
        <textarea
          id="export-custom-prompt"
          className="min-h-24 w-full rounded-lg border border-[var(--border-control)] bg-background px-3 py-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
          value={customPrompt}
          onChange={(e) => onCustomPromptChange(e.target.value)}
          maxLength={LEARNING_PACK_CUSTOM_PROMPT_MAX}
          placeholder="例如：侧重有理数运算的薄弱点；输出按知识点分组；额外给一份家长版简述。"
        />
        <p
          aria-live="polite"
          className="text-xs text-muted-foreground tabular-nums"
        >
          {customPrompt.length} / {LEARNING_PACK_CUSTOM_PROMPT_MAX} 字
        </p>
      </div>
    </section>
  );
}

export interface ExportWizardPrivacyStepProps {
  anonymize: boolean;
  onAnonymizeChange: (anonymize: boolean) => void;
}

export function ExportWizardPrivacyStep({
  anonymize,
  onAnonymizeChange,
}: ExportWizardPrivacyStepProps) {
  const [confirmRealName, setConfirmRealName] = useState(false);

  function handleRealNameToggle(checked: boolean): void {
    if (checked) {
      setConfirmRealName(true);
      return;
    }
    onAnonymizeChange(true);
  }

  return (
    <section aria-label="第④步 隐私选项" className="flex flex-col gap-4">
      <div className="flex flex-col gap-2 rounded-xl border border-[var(--border-hairline)] bg-card p-4 shadow-[var(--card-shadow)]">
        <p className="text-sm font-semibold text-foreground">
          化名导出（默认开启）
        </p>
        <p className="text-xs leading-relaxed text-muted-foreground">
          学生在数据包中以「学生A、学生B…」称呼（按第①步勾选顺序编号），
          化名与真实姓名的对照只写进 zip 里的 映射.txt，仅保存在老师本地、
          不交给 AI。化名不等于图像脱敏——手写笔迹中可能出现真实姓名，请导出前在第⑤步预览图片确认。
        </p>
      </div>

      <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border border-[var(--border-hairline)] bg-card px-4 py-3 text-sm shadow-[var(--card-shadow)] outline-none select-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring">
        <input
          type="checkbox"
          className="mt-0.5 size-4 shrink-0 accent-primary"
          checked={!anonymize}
          onChange={(e) => handleRealNameToggle(e.target.checked)}
        />
        <span className="flex flex-col gap-0.5">
          <span className="font-medium">包含真实姓名</span>
          <span className="text-xs text-muted-foreground">
            关闭化名：pack.json、summary.md 与手写文件名将包含学生真实姓名
          </span>
        </span>
      </label>

      <p className="flex items-start gap-1.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/50 px-3.5 py-2.5 text-xs text-muted-foreground">
        <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
        无论是否化名，你的批注评语一律按原文收录（可能包含学生姓名），数据包
        内已注明这一口径；请确认将要上传数据包的 AI 服务可被信任。
      </p>

      {confirmRealName && (
        <RealNameConfirmDialog
          onCancel={() => setConfirmRealName(false)}
          onConfirm={() => {
            setConfirmRealName(false);
            onAnonymizeChange(false);
          }}
        />
      )}
    </section>
  );
}

function RealNameConfirmDialog({
  onCancel,
  onConfirm,
}: {
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onCancel())}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-destructive">
            <TriangleAlert aria-hidden className="size-4" />
            确认在数据包中包含真实姓名？
          </DialogTitle>
          <DialogDescription>
            开启后，导出的 pack.json、summary.md 与手写图片文件名都会包含
            学生的真实姓名，并随整个 zip 交给 AI 服务。此操作无法在导出后
            撤回，建议仅在学生本人或家长知情同意时使用。
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 px-5"
            onClick={onCancel}
          >
            仍使用化名
          </Button>
          <Button
            type="button"
            variant="destructive"
            className="min-h-11 px-5"
            onClick={onConfirm}
          >
            确认包含真实姓名
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
