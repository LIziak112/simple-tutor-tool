/**
 * 结构化交卷前置核对弹窗（`B-D4` / `A-M4` / `D-D5`）：
 * - 清晰分区展示三组交卷核对信息：
 *   1. 未作答题号
 *   2. 已标记待查题号
 *   3. 未同步 / 同步失败 / 同步受拒的草稿或圈画逐题明细（具体题号 + 中文原因）
 * - 支持「先重试同步」跨四层证据立即重刷，以及「忽略未同步项仍要交卷」显式二次确认；
 * - 离线断网（`navigator.onLine === false`）时阻断交卷并展示清晰中文断网提示；
 * - 通过 `createPortal(..., document.body)` 挂载，绝不污染手写画布祖先链坐标。
 */
import { AlertTriangle, CheckCircle2, RefreshCw, WifiOff } from 'lucide-react';
import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/button';
import {
  formatAttemptSubmitConfirmDetail,
  formatAttemptSubmitConfirmSummary,
  UI_COPY,
} from '@/lib/copy';
import type { AttemptPostFlushInspection } from './attempt-session-adapter.js';
import type { UnsyncedEvidenceIssue } from './kernel-evidence-sync-ledger.js';

export interface KernelSubmitConfirmDialogProps {
  readonly open: boolean;
  readonly unansweredQuestionNos: readonly number[];
  readonly flaggedQuestionNos: readonly number[];
  readonly unsyncedIssues?: readonly UnsyncedEvidenceIssue[] | undefined;
  readonly busy: boolean;
  readonly retrying?: boolean | undefined;
  readonly offlineNotice?: string | null | undefined;
  readonly onCancel: () => void;
  readonly onRetrySync?: (() => void) | undefined;
  readonly onConfirm: () => void;
}

export function buildExtendedInspectionFromBase(
  inspection: AttemptPostFlushInspection | null,
  unsyncedIssues: readonly UnsyncedEvidenceIssue[] = [],
): {
  readonly unansweredQuestionNos: readonly number[];
  readonly flaggedQuestionNos: readonly number[];
  readonly unsyncedIssues: readonly UnsyncedEvidenceIssue[];
} | null {
  if (!inspection && unsyncedIssues.length === 0) return null;
  return {
    unansweredQuestionNos: inspection?.unansweredQuestionNos ?? [],
    flaggedQuestionNos: inspection?.flaggedQuestionNos ?? [],
    unsyncedIssues,
  };
}

export function KernelSubmitConfirmDialog({
  open,
  unansweredQuestionNos,
  flaggedQuestionNos,
  unsyncedIssues = [],
  busy,
  retrying = false,
  offlineNotice = null,
  onCancel,
  onRetrySync,
  onConfirm,
}: KernelSubmitConfirmDialogProps) {
  const actionDisabled = busy || retrying;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !actionDisabled) {
        event.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [actionDisabled, onCancel, open]);

  if (!open) return null;

  const hasUnanswered = unansweredQuestionNos.length > 0;
  const hasFlagged = flaggedQuestionNos.length > 0;
  const hasUnsynced = unsyncedIssues.length > 0;
  const isOfflineBlocked = Boolean(offlineNotice);

  const summaryLine = formatAttemptSubmitConfirmSummary(unansweredQuestionNos.length);
  const classicDetailLine =
    hasUnanswered || hasFlagged
      ? formatAttemptSubmitConfirmDetail(unansweredQuestionNos, flaggedQuestionNos)
      : null;

  const confirmLabel = busy
    ? UI_COPY.attemptGuards.submittingAction
    : hasUnsynced
      ? '忽略未同步项仍要交卷'
      : UI_COPY.attemptGuards.confirmSubmitAction;

  const modalNode = (
    <div
      data-slot="attempt-submit-confirm-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget && !actionDisabled) {
          onCancel();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="attempt-submit-confirm-title"
        className="max-h-[88dvh] w-full max-w-lg overflow-y-auto rounded-2xl border border-[var(--border-subtle)] bg-card p-6 text-card-foreground shadow-[var(--overlay-shadow)]"
      >
        <div className="space-y-4">
          <div className="space-y-1.5">
            <h2
              id="attempt-submit-confirm-title"
              className="text-base font-semibold text-foreground"
            >
              {UI_COPY.attemptGuards.submitConfirmTitle}
            </h2>
            {summaryLine ? (
              <p className="text-sm font-medium text-foreground">{summaryLine}</p>
            ) : null}
            {classicDetailLine ? (
              <p className="text-sm leading-relaxed text-muted-foreground">
                {classicDetailLine}
              </p>
            ) : hasUnsynced ? (
              <p className="text-sm leading-relaxed text-muted-foreground">
                检测到部分本机草稿或圈画尚未同步到云端，请先核对下方状态再决定是否交卷。
              </p>
            ) : null}
          </div>

          {offlineNotice ? (
            <div
              role="alert"
              data-slot="submit-offline-guard"
              className="flex items-start gap-2.5 rounded-xl border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] px-3.5 py-3 text-xs font-medium text-[var(--status-danger-fg)]"
            >
              <WifiOff aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>{offlineNotice}</span>
            </div>
          ) : null}

          <div className="space-y-2.5 text-xs">
            <section
              aria-label="未作答题号"
              className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/45 px-3.5 py-2.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-foreground">未作答题号</span>
                <span className="text-muted-foreground tabular-nums">
                  {hasUnanswered ? `共 ${unansweredQuestionNos.length} 题` : '全部已作答'}
                </span>
              </div>
              {hasUnanswered ? (
                <p className="mt-1 leading-relaxed text-foreground tabular-nums">
                  第 {unansweredQuestionNos.join('、')} 题
                </p>
              ) : null}
            </section>

            <section
              aria-label="已标记待查题号"
              className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/45 px-3.5 py-2.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-foreground">已标记待查题号</span>
                <span className="text-muted-foreground tabular-nums">
                  {hasFlagged ? `共 ${flaggedQuestionNos.length} 题` : '无待查标记'}
                </span>
              </div>
              {hasFlagged ? (
                <p className="mt-1 leading-relaxed text-foreground tabular-nums">
                  第 {flaggedQuestionNos.join('、')} 题
                </p>
              ) : null}
            </section>

            <section
              aria-label="未同步或同步失败的草稿与圈画"
              className={`rounded-xl border px-3.5 py-2.5 ${
                hasUnsynced
                  ? 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)]'
                  : 'border-[var(--border-hairline)] bg-[var(--surface-subtle)]/45 text-foreground'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 font-semibold">
                  {hasUnsynced ? (
                    <AlertTriangle aria-hidden className="size-3.5 shrink-0" />
                  ) : (
                    <CheckCircle2 aria-hidden className="size-3.5 shrink-0 text-emerald-600" />
                  )}
                  <span>未同步/同步失败的草稿或圈画</span>
                </span>
                <span className="tabular-nums opacity-85">
                  {hasUnsynced ? `共 ${unsyncedIssues.length} 项` : '全部已同步'}
                </span>
              </div>
              {hasUnsynced ? (
                <ul className="mt-2 space-y-1.5 leading-relaxed">
                  {unsyncedIssues.map((issue, idx) => (
                    <li key={`${issue.nodeId}-${issue.layer}-${idx}`} className="font-medium">
                      {issue.summaryText}
                    </li>
                  ))}
                </ul>
              ) : null}
            </section>
          </div>

          <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:flex-wrap sm:justify-end">
            <Button
              type="button"
              variant="outline"
              disabled={actionDisabled}
              onClick={onCancel}
              className="min-h-11"
            >
              {UI_COPY.attemptGuards.returnToCheckAction}
            </Button>
            {hasUnsynced && onRetrySync ? (
              <Button
                type="button"
                variant="secondary"
                disabled={actionDisabled || isOfflineBlocked}
                onClick={onRetrySync}
                className="min-h-11 gap-1.5 font-medium"
              >
                <RefreshCw aria-hidden className={`size-4 ${retrying ? 'animate-spin' : ''}`} />
                <span>{retrying ? '正在重试同步…' : '先重试同步'}</span>
              </Button>
            ) : null}
            <Button
              type="button"
              variant={hasUnsynced ? 'destructive' : 'default'}
              disabled={actionDisabled || isOfflineBlocked}
              onClick={onConfirm}
              className="min-h-11 font-semibold"
            >
              {confirmLabel}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalNode, document.body) : modalNode;
}
