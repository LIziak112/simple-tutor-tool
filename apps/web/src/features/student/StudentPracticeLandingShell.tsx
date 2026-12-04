import type { AttemptResultCounts } from "@tutor/contract";
import { ArrowLeft, ClipboardList, ListChecks } from "lucide-react";
import { type ReactNode, useRef } from "react";
import { Link } from "react-router";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "@/components/ui/dialog";
import { formatResultCounts } from "@/features/question-display/attempt-time-label";
import { formatRelativeTime } from "@/lib/time";

export const PRACTICE_QUESTION_TYPE_LABELS: Record<string, string> = {
  judge: "判断",
  choice: "单选",
  multi: "多选",
  fill: "填空",
  solve: "手写解答",
  apply: "应用题",
  findError: "找错题",
  "find-error": "找错题",
  response: "简答",
  matching: "连线配对",
  ordering: "排序",
};

export function practiceAttemptStatusLabel(status: string): string {
  if (status === "draft") return "进行中";
  if (status === "graded") return "已批改";
  return "已交卷";
}

/** 越权/不可见访问提示卡片（课程目录、单元落地、讲练落地、答题页共用） */
export function PracticeAccessDeniedCard({
  title,
  description,
  backTo,
  backLabel,
}: {
  readonly title: string;
  readonly description: string;
  readonly backTo: string;
  readonly backLabel: string;
}) {
  return (
    <div
      role="alert"
      className="flex flex-col items-start gap-3 rounded-xl border border-[var(--border-hairline)] bg-card p-5 shadow-[var(--card-shadow)]"
    >
      <p className="text-sm font-medium text-foreground">{title}</p>
      <p className="text-sm text-muted-foreground">{description}</p>
      <Button asChild variant="outline" className="min-h-11">
        <Link to={backTo}>{backLabel}</Link>
      </Button>
    </div>
  );
}

/** 单元/讲练落地页统一顶部返回导航头 */
export function PracticeLandingHeader({
  backTo,
  backLabel,
  courseName,
  icon,
  iconClassName,
  title,
}: {
  readonly backTo: string;
  readonly backLabel: string;
  readonly courseName: string | null;
  readonly icon: ReactNode;
  readonly iconClassName?: string | undefined;
  readonly title: string;
}) {
  return (
    <header className="flex items-center gap-2">
      <Link
        to={backTo}
        aria-label={backLabel}
        className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <ArrowLeft aria-hidden className="size-5" />
      </Link>
      <div className="min-w-0">
        {courseName !== null ? (
          <p className="text-xs text-muted-foreground">课程：{courseName}</p>
        ) : null}
        <h1 className="flex items-center gap-2 truncate text-xl font-semibold">
          <span
            aria-hidden
            className={
              iconClassName ??
              "flex size-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--subtle-surface)] text-muted-foreground"
            }
          >
            {icon}
          </span>
          <span className="truncate">{title}</span>
        </h1>
      </div>
    </header>
  );
}

export interface PracticeAttemptRowItem {
  readonly attemptId: string;
  readonly attemptNo: number;
  readonly status: string;
  readonly submittedAt: string | null;
  readonly resultCounts?: AttemptResultCounts | null | undefined;
}

/** 历次作答记录区（单元落地页与讲练落地页共用，保留各自精确无障碍标签契约） */
export function PracticeAttemptHistorySection({
  attempts,
  emptyText,
  itemAriaLabel,
  onSelectAttempt,
}: {
  readonly attempts: readonly PracticeAttemptRowItem[];
  readonly emptyText: string;
  readonly itemAriaLabel: (attempt: PracticeAttemptRowItem) => string;
  readonly onSelectAttempt: (attempt: PracticeAttemptRowItem) => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <h2 className="flex items-center gap-2 pt-2 text-sm font-semibold text-muted-foreground">
        <ListChecks aria-hidden className="size-4" />
        历次记录（{attempts.length}）
      </h2>
      {attempts.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-card px-6 py-8 text-center text-sm text-muted-foreground">
          <ClipboardList aria-hidden className="mx-auto mb-2 size-6" />
          {emptyText}
        </div>
      ) : (
        <ol className="flex flex-col gap-2">
          {attempts.map((attempt) => {
            const isDraft = attempt.status === "draft";
            return (
              <li key={attempt.attemptId}>
                <button
                  type="button"
                  aria-label={itemAriaLabel(attempt)}
                  onClick={() => onSelectAttempt(attempt)}
                  className="flex min-h-14 w-full flex-wrap items-center gap-3 rounded-xl border border-[var(--border-hairline)] bg-card px-4 py-2.5 text-left shadow-[var(--card-shadow)] outline-none transition-all hover:border-[var(--border-subtle)] hover:bg-[var(--surface-hover)] hover:shadow-[var(--card-hover-shadow)] focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <span className="w-14 shrink-0 text-sm font-medium">
                    第 {attempt.attemptNo} 次
                  </span>
                  <Badge
                    variant={
                      isDraft
                        ? "info"
                        : attempt.status === "graded"
                          ? "success"
                          : "neutral"
                    }
                    className="shrink-0"
                  >
                    {practiceAttemptStatusLabel(attempt.status)}
                  </Badge>
                  {!isDraft ? (
                    <span className="min-w-0 max-w-full text-sm break-words">
                      {formatResultCounts(attempt.resultCounts ?? null)}
                    </span>
                  ) : null}
                  <span className="ml-auto truncate text-xs text-muted-foreground">
                    {attempt.submittedAt !== null
                      ? formatRelativeTime(attempt.submittedAt)
                      : "未交卷"}
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

export type PracticeRestartMode = "redo" | "abandon" | "clear_restart";

/**
 * 统一的「再做一次 / 重新开始 / 清空并重新作答」确认弹窗。
 * 保留焦点默认落点在「先不做」按钮及关闭后回焦触发按钮的无障碍保护。
 */
export function PracticeRestartConfirmDialog({
  open,
  mode,
  nextAttemptNo,
  busy,
  confirmDisabled = false,
  error,
  onConfirm,
  onCancel,
  onClosed,
}: {
  readonly open: boolean;
  readonly mode: PracticeRestartMode;
  readonly nextAttemptNo: number;
  readonly busy: boolean;
  readonly confirmDisabled?: boolean | undefined;
  readonly error: string | null;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
  readonly onClosed: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);

  const ariaLabel =
    mode === "clear_restart"
      ? "清空并重新作答确认"
      : mode === "abandon"
        ? "重新开始确认"
        : "再做一次确认";

  const title =
    mode === "clear_restart"
      ? "清空并重新作答"
      : mode === "abandon"
        ? "重新开始"
        : "再做一次";

  const description =
    mode === "clear_restart"
      ? "当前作答及其答案、手写、草稿和标画将从记录中移除，已提交的批次也会一起作废，然后从空白开始。其他已交卷的记录仍可回看。"
      : mode === "abandon"
        ? `进行中的这一次将被作废（不再计入历次与统计），并开始第 ${nextAttemptNo} 次，从空白开始。`
        : `将开始第 ${nextAttemptNo} 次，从空白开始。之前的记录会保留，可随时回看。`;

  const confirmText = busy
    ? "正在开始…"
    : mode === "clear_restart"
      ? "确认清空并重开"
      : "开始新一次";

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) onCancel();
      }}
    >
      <DialogContent
        aria-labelledby={undefined}
        aria-label={ariaLabel}
        className="top-auto bottom-4 w-[calc(100%-2rem)] max-w-sm translate-y-0 rounded-2xl sm:top-1/2 sm:bottom-auto sm:-translate-y-1/2"
        closeDisabled={busy}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancelRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onClosed();
        }}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="mt-2">{description}</DialogDescription>
        {error !== null ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <DialogFooter className="mt-4">
          <Button
            ref={cancelRef}
            variant="outline"
            className="min-h-11"
            disabled={busy}
            onClick={onCancel}
          >
            先不做
          </Button>
          <Button
            className="min-h-11"
            variant={mode === "clear_restart" ? "destructive" : "default"}
            disabled={busy || confirmDisabled}
            onClick={onConfirm}
          >
            {confirmText}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
