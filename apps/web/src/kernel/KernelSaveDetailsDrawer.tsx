/**
 * 整卷四层作答证据「保存详情」抽屉（`D-M4`）：
 * - 按题逐行展示「作答 / 正式手写 / 演草纸 / 圈画」四类证据的同步状态；
 * - 支持一键定位跳转到任意题目（`[data-question-id]` / `#node-<id>` `scrollIntoView` + 单题视图激活）；
 * - 支持一键全局重试同步所有待确认或失败的草稿与圈画；
 * - 通过 `createPortal(..., document.body)` 挂载，严格与手写祖先容器解耦。
 */
import type { NodeId } from '@learning-kernel/core';
import { ArrowUpRight, CheckCircle2, CloudAlert, RefreshCw, WifiOff, X } from 'lucide-react';
import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/button';
import type {
  EvidenceLayerStatus,
  EvidenceSyncState,
  QuestionEvidenceRow,
} from './kernel-evidence-sync-ledger.js';

export interface KernelSaveDetailsDrawerProps {
  readonly open: boolean;
  readonly rows: readonly QuestionEvidenceRow[];
  readonly retrying: boolean;
  readonly isOffline: boolean;
  readonly onClose: () => void;
  readonly onRetryAll: () => void;
  readonly onJumpToQuestion: (nodeId: NodeId, questionNo: number) => void;
}

function statusBadgeTone(state: EvidenceSyncState): string {
  switch (state) {
    case 'synced':
      return 'border-emerald-300/70 bg-emerald-50 text-emerald-800 dark:border-emerald-500/40 dark:bg-emerald-500/15 dark:text-emerald-300';
    case 'local_only':
      return 'border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-foreground';
    case 'pending':
      return 'border-amber-300/80 bg-amber-50 text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-300';
    case 'failed':
    case 'conflict':
    case 'denied':
      return 'border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] text-[var(--status-danger-fg)]';
    case 'empty':
      return 'border-transparent bg-transparent text-muted-foreground';
  }
}

function LayerStatusCell({
  title,
  status,
}: {
  readonly title: string;
  readonly status: EvidenceLayerStatus;
}) {
  return (
    <div className="flex items-center justify-between gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-card px-2.5 py-1.5 text-xs">
      <span className="text-muted-foreground">{title}</span>
      <span
        className={`rounded-md border px-1.5 py-0.5 text-[11px] font-medium ${statusBadgeTone(
          status.state,
        )}`}
      >
        {status.label}
      </span>
    </div>
  );
}

export function KernelSaveDetailsDrawer({
  open,
  rows,
  retrying,
  isOffline,
  onClose,
  onRetryAll,
  onJumpToQuestion,
}: KernelSaveDetailsDrawerProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, open]);

  if (!open) return null;

  const totalIssues = rows.reduce((sum, row) => sum + row.issues.length, 0);

  const drawerNode = (
    <div
      data-slot="save-details-drawer-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex justify-end bg-black/45"
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-labelledby="kernel-save-details-title"
        className="flex h-full w-full max-w-lg flex-col border-l border-[var(--border-subtle)] bg-card text-card-foreground shadow-[var(--overlay-shadow)]"
      >
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-5 py-4">
          <div className="space-y-0.5">
            <h2 id="kernel-save-details-title" className="text-base font-semibold text-foreground">
              保存详情
            </h2>
            <p className="text-xs text-muted-foreground">
              {totalIssues > 0
                ? `当前有 ${totalIssues} 项草稿或圈画待同步或需处理`
                : '全部已填写的作答、手写、演草纸与题干圈画均已保存'}
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="关闭保存详情"
            onClick={onClose}
            className="size-11 shrink-0 p-0"
          >
            <X aria-hidden className="size-4" />
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-subtle)]/40 px-5 py-3 text-xs">
          <div className="flex items-center gap-2 font-medium text-foreground">
            {isOffline ? (
              <>
                <WifiOff aria-hidden className="size-4 text-destructive" />
                <span className="text-destructive">当前离线：改动已暂存本机，联网后可同步云端</span>
              </>
            ) : totalIssues > 0 ? (
              <>
                <CloudAlert aria-hidden className="size-4 text-amber-600" />
                <span>部分题目尚未完成云端同步</span>
              </>
            ) : (
              <>
                <CheckCircle2 aria-hidden className="size-4 text-emerald-600" />
                <span>云端与本机保存状态正常</span>
              </>
            )}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={retrying || isOffline}
            onClick={onRetryAll}
            className="min-h-11 gap-1.5 px-3 text-xs font-medium"
          >
            <RefreshCw aria-hidden className={`size-3.5 ${retrying ? 'animate-spin' : ''}`} />
            <span>{retrying ? '正在同步…' : '一键重试同步'}</span>
          </Button>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4">
          {rows.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">暂无题目保存记录</p>
          ) : (
            rows.map((row) => (
              <section
                key={row.nodeId}
                data-save-detail-node={row.nodeId}
                aria-label={`第 ${row.questionNo} 题保存状态`}
                className={`space-y-2.5 rounded-xl border p-3.5 ${
                  row.issues.length > 0
                    ? 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)]/45'
                    : 'border-[var(--border-hairline)] bg-[var(--surface-subtle)]/30'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-foreground tabular-nums">
                    第 {row.questionNo} 题
                  </span>
                  <button
                    type="button"
                    onClick={() => onJumpToQuestion(row.nodeId as NodeId, row.questionNo)}
                    className="inline-flex min-h-11 items-center gap-1 rounded-lg border border-[var(--border-control)] bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)]"
                  >
                    <span>跳转到第 {row.questionNo} 题</span>
                    <ArrowUpRight aria-hidden className="size-3.5 shrink-0" />
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <LayerStatusCell title="作答" status={row.answer} />
                  <LayerStatusCell title="正式手写" status={row.formalInk} />
                  <LayerStatusCell title="演草纸" status={row.scratchpad} />
                  <LayerStatusCell title="圈画" status={row.annotation} />
                </div>

                {row.issues.length > 0 ? (
                  <ul className="space-y-1 pt-0.5 text-xs font-medium text-[var(--status-warning-fg)]">
                    {row.issues.map((issue, idx) => (
                      <li key={`${issue.layer}-${idx}`}>{issue.reason}</li>
                    ))}
                  </ul>
                ) : null}
              </section>
            ))
          )}
        </div>
      </aside>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(drawerNode, document.body) : drawerNode;
}
