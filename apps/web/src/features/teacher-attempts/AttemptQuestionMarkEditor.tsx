import type { TeacherAttemptDetailQuestion } from "@tutor/contract";
import { TEACHER_COMMENT_MAX } from "@tutor/contract";
import { cn } from "cn";
import { Check, PenLine, RotateCcw, TriangleAlert, X } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useMarkResponse } from "./mark-queries";

/**
 * 详情页逐题「改判 / 评语」内联编辑（T3.2b，D3）：对任何**已交卷**的题可用
 * （含自动判过的题——队列外改判的唯一入口）；draft 不渲染（判定区「未交卷」）。
 */
export function AttemptQuestionMarkEditor({
  question,
}: {
  question: TeacherAttemptDetailQuestion;
}) {
  const markMutation = useMarkResponse();
  const [markDraft, setMarkDraft] = useState<"correct" | "wrong" | null>(
    question.teacherMark,
  );
  const [commentDraft, setCommentDraft] = useState(
    question.teacherComment ?? "",
  );

  // 保存成功后详情重取带来新 question 对象 → 草稿同步回服务端值
  const [syncedQuestion, setSyncedQuestion] = useState(question);
  if (question !== syncedQuestion) {
    setSyncedQuestion(question);
    setMarkDraft(question.teacherMark);
    setCommentDraft(question.teacherComment ?? "");
  }

  /** 当前草稿是否与服务端一致（一致时禁用保存与重置） */
  const unchanged =
    markDraft === question.teacherMark &&
    commentDraft.trim() === (question.teacherComment ?? "").trim();

  function save(): void {
    if (question.responseId === null) return;
    markMutation.mutate({
      responseId: question.responseId,
      mark: markDraft,
      comment: commentDraft,
    });
  }

  const buttonBase =
    "h-9 max-md:min-h-11 pointer-coarse:min-h-11 flex-1 sm:flex-none";
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-[var(--border-hairline)] bg-card p-3.5">
      <p className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
        <PenLine aria-hidden className="size-3.5 text-muted-foreground" />
        改判 / 评语
      </p>

      <div className="flex flex-col gap-1.5">
        <label
          htmlFor={`mark-comment-${question.questionId}`}
          className="text-xs text-muted-foreground"
        >
          评语（与判定一并保存）
        </label>
        <textarea
          id={`mark-comment-${question.questionId}`}
          className="min-h-20 rounded-lg border border-[var(--border-control)] bg-background px-3 py-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
          maxLength={TEACHER_COMMENT_MAX}
          rows={3}
          value={commentDraft}
          placeholder="写给学生的批改评语（可不填）"
          onChange={(e) => setCommentDraft(e.target.value)}
        />
      </div>

      <fieldset className="flex flex-wrap items-center gap-2">
        <legend className="sr-only">教师判定</legend>
        <Button
          type="button"
          variant={markDraft === "correct" ? "default" : "outline"}
          className={cn(
            buttonBase,
            markDraft === "correct"
              ? "bg-emerald-700 text-white hover:bg-emerald-800 aria-pressed:bg-emerald-700"
              : "text-emerald-700 dark:text-emerald-400",
          )}
          aria-pressed={markDraft === "correct"}
          onClick={() => setMarkDraft("correct")}
        >
          <Check aria-hidden />
          判对
        </Button>
        <Button
          type="button"
          variant={markDraft === "wrong" ? "destructive" : "outline"}
          className={cn(
            buttonBase,
            markDraft !== "wrong" && "text-destructive",
          )}
          aria-pressed={markDraft === "wrong"}
          onClick={() => setMarkDraft("wrong")}
        >
          <X aria-hidden />
          判错
        </Button>
        <Button
          type="button"
          variant="outline"
          className={buttonBase}
          aria-pressed={markDraft === null}
          onClick={() => setMarkDraft(null)}
        >
          清除判定
          {markDraft === null && (
            <span className="text-xs font-normal text-muted-foreground">
              （回落自动判定）
            </span>
          )}
        </Button>
      </fieldset>

      <div className="flex flex-wrap items-center gap-2.5 pt-0.5">
        <Button
          className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
          disabled={markMutation.isPending || unchanged}
          onClick={save}
        >
          保存判定与评语
        </Button>
        <Button
          variant="outline"
          className="h-9 max-md:min-h-11 pointer-coarse:min-h-11"
          disabled={markMutation.isPending || unchanged}
          onClick={() => {
            setMarkDraft(question.teacherMark);
            setCommentDraft(question.teacherComment ?? "");
          }}
        >
          <RotateCcw aria-hidden />
          重置
        </Button>
        {markMutation.isPending && (
          <span className="text-xs text-muted-foreground">提交中…</span>
        )}
        {markMutation.isSuccess && unchanged && (
          <span className="text-xs font-medium text-emerald-600">已保存</span>
        )}
      </div>

      {markMutation.isError && (
        <p
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive"
        >
          <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
          {markMutation.error instanceof Error
            ? markMutation.error.message
            : "批改未保存，请重试"}
        </p>
      )}
    </div>
  );
}
