import { X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useHardwareKeyboardAvailable } from './KernelAttemptShellParts.js';
import type { AnswerCardFilterKey, AnswerCardQuestionItem } from './kernel-answer-card-status.js';

export {
  type AnswerCardDraftSnapshot,
  type AnswerCardFilterKey,
  type AnswerCardQuestionItem,
  type BuildQuestionStatusExtraOptions,
  buildQuestionStatusItems,
  hasNonBlankNodeDelivery,
  nodeHasEffectiveAnswer,
  readStoredAnnotationIndicator,
  resolveNodeCompletion,
  resolveNodeSettledReviewEntry,
} from './kernel-answer-card-status.js';

export interface KernelAttemptAnswerCardProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly items: readonly AnswerCardQuestionItem[];
  readonly readOnly: boolean;
  readonly expired?: boolean | undefined;
  readonly onSelectQuestion: (nodeId: string) => void;
  readonly onJumpNextUnanswered: () => void;
  readonly onRequestSubmit?: (() => void) | undefined;
  readonly autoNextOnChoice?: boolean | undefined;
  readonly onToggleAutoNextOnChoice?: ((next: boolean) => void) | undefined;
  readonly keyboardShortcuts?: boolean | undefined;
  readonly onToggleKeyboardShortcuts?: ((next: boolean) => void) | undefined;
}

const FILTER_TABS: readonly { readonly key: AnswerCardFilterKey; readonly label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'unanswered', label: '未答' },
  { key: 'partial', label: '部分作答' },
  { key: 'answered', label: '已答' },
  { key: 'flagged', label: '待检查' },
  { key: 'unsure', label: '不会' },
  { key: 'wrong_or_pending', label: '错题或待批' },
];

function matchesFilter(item: AnswerCardQuestionItem, filter: AnswerCardFilterKey): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'unanswered':
      return !item.answered;
    case 'partial':
      return item.completionState === 'partial';
    case 'answered':
      return item.answered;
    case 'flagged':
      return item.flagged;
    case 'unsure':
      return item.unsure;
    case 'wrong_or_pending':
      return item.outcome === 'incorrect' || item.outcome === 'pending';
  }
}

function resolveGridCellTone(item: AnswerCardQuestionItem): string {
  if (item.current) return 'border-primary bg-primary font-semibold text-primary-foreground ring-2 ring-primary/30';
  switch (item.status) {
    case 'correct':
      return 'border-[var(--status-success-border)] bg-[var(--status-success-bg)] font-semibold text-[var(--status-success-fg)] hover:opacity-90';
    case 'incorrect':
      return 'border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] font-semibold text-[var(--status-danger-fg)] hover:opacity-90';
    case 'pending':
      return 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] font-semibold text-[var(--status-warning-fg)]';
    case 'submitted':
    case 'answered':
      return 'border-primary bg-primary font-semibold text-primary-foreground hover:opacity-95';
    case 'partial':
      return 'border-primary bg-primary/10 font-medium text-primary hover:bg-primary/15';
    case 'empty':
    default:
      return 'border-[var(--border-hairline)] bg-card font-medium text-foreground hover:border-[var(--border-control)]';
  }
}

function buildItemAriaLabel(item: AnswerCardQuestionItem): string {
  const tags = [item.statusLabel];
  if (item.flagged) tags.push('待检查');
  if (item.unsure) tags.push('不会');
  if (item.hasScratch) tags.push('含演算草稿');
  if (item.hasAnnotation) tags.push('含题干圈画');
  return `第 ${item.index + 1} 题（${tags.join('，')}）`;
}

export function KernelAttemptAnswerCard({
  open,
  onClose,
  items,
  readOnly,
  expired,
  onSelectQuestion,
  onJumpNextUnanswered,
  onRequestSubmit,
  autoNextOnChoice,
  onToggleAutoNextOnChoice,
  keyboardShortcuts,
  onToggleKeyboardShortcuts,
}: KernelAttemptAnswerCardProps) {
  const [activeFilter, setActiveFilter] = useState<AnswerCardFilterKey>('all');
  const dialogRef = useRef<HTMLElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const restoreFocusTargetRef = useRef<HTMLElement | null>(null);
  const skipFocusRestoreRef = useRef(false);
  const hardwareKeyboardAvailable = useHardwareKeyboardAvailable();

  useEffect(() => {
    if (!open) return;
    skipFocusRestoreRef.current = false;
    restoreFocusTargetRef.current =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    const focusInitial = () => {
      const dialog = dialogRef.current;
      const currentCell = dialog?.querySelector<HTMLButtonElement>('[aria-current="location"]');
      (currentCell ?? closeButtonRef.current ?? dialog)?.focus();
    };
    const rafId = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(focusInitial) : 0;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
      window.removeEventListener('keydown', onKeyDown);
      if (!skipFocusRestoreRef.current && restoreFocusTargetRef.current?.isConnected) {
        restoreFocusTargetRef.current.focus();
      }
    };
  }, [onClose, open]);

  const counts = useMemo(() => {
    const map: Record<AnswerCardFilterKey, number> & {
      submitted: number;
      pendingSubmit: number;
    } = {
      all: items.length,
      unanswered: 0,
      partial: 0,
      answered: 0,
      flagged: 0,
      unsure: 0,
      wrong_or_pending: 0,
      submitted: 0,
      pendingSubmit: 0,
    };
    for (const item of items) {
      if (item.answered) map.answered += 1;
      else map.unanswered += 1;
      if (item.completionState === 'partial') map.partial += 1;
      if (item.submitted) map.submitted += 1;
      else if (item.answered) map.pendingSubmit += 1;
      if (item.flagged) map.flagged += 1;
      if (item.unsure) map.unsure += 1;
      if (item.outcome === 'incorrect' || item.outcome === 'pending') map.wrong_or_pending += 1;
    }
    return map;
  }, [items]);

  const filteredItems = useMemo(
    () => items.filter((item) => matchesFilter(item, activeFilter)),
    [activeFilter, items],
  );

  if (!open) return null;

  const showKeyboardCheckbox = Boolean(onToggleKeyboardShortcuts && hardwareKeyboardAvailable);

  return (
    <div
      data-slot="kernel-answer-card-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      className="fixed inset-0 z-40 flex items-end justify-center bg-black/45 sm:items-center sm:p-4"
    >
      <section
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="答题卡"
        tabIndex={-1}
        className="flex max-h-[86dvh] w-full flex-col rounded-t-2xl border-t border-[var(--border-subtle)] bg-card text-card-foreground shadow-[var(--overlay-shadow)] outline-none sm:max-h-[min(84dvh,700px)] sm:max-w-[680px] sm:rounded-2xl sm:border md:max-w-[740px]"
      >
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-hairline)] px-5 py-3.5">
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-foreground">答题卡</h2>
            <p
              data-slot="answer-card-dual-progress"
              className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground tabular-nums"
            >
              <span className="font-medium text-foreground">
                已作答 {counts.answered}/{items.length}
              </span>
              <span>· 未答 {counts.unanswered}</span>
              {counts.partial > 0 ? <span>· 部分作答 {counts.partial}</span> : null}
              {readOnly && expired ? (
                <span>· 作答已截止 · 已提交 {counts.submitted}/{items.length} 题</span>
              ) : readOnly ? (
                <span>· 已交卷 {counts.submitted}/{items.length}</span>
              ) : (
                <span>
                  · 已提交 {counts.submitted}/{items.length} · 待交 {counts.pendingSubmit}
                </span>
              )}
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            aria-label="关闭答题卡"
            onClick={onClose}
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
          >
            <X aria-hidden className="size-4" />
          </button>
        </div>

        <div className="space-y-2.5 border-b border-[var(--border-hairline)] px-5 py-3">
          <div role="group" aria-label="答题卡状态筛选" className="flex flex-wrap items-center gap-1.5">
            {FILTER_TABS.map(({ key, label }) => {
              const selected = activeFilter === key;
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setActiveFilter(key)}
                  className={`inline-flex min-h-11 items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium tabular-nums transition-colors ${
                    selected
                      ? 'border-primary bg-[var(--surface-selected)] font-semibold text-foreground'
                      : 'border-[var(--border-hairline)] bg-[var(--surface-subtle)]/65 text-muted-foreground hover:bg-card hover:text-foreground'
                  }`}
                >
                  <span>{label}</span>
                  <span className="text-[11px] opacity-80">({counts[key]})</span>
                </button>
              );
            })}
          </div>

          <div aria-label="答题卡图例" className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px] text-muted-foreground">
            <span>○ 未填写</span>
            <span>◐ 部分填写</span>
            <span>● 已填写</span>
            <span className="inline-flex items-center gap-1">
              <i aria-hidden="true" className="size-1.5 rounded-full bg-sky-500" />
              <span>含演算草稿 / 题干圈画</span>
            </span>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {filteredItems.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">当前筛选条件下没有对应题目</p>
          ) : (
            <div
              role="group"
              aria-label="答题卡题号网格"
              className="grid grid-cols-5 gap-2.5 sm:grid-cols-8 md:grid-cols-10"
            >
              {filteredItems.map((item) => {
                const inkTitle =
                  item.hasScratch && item.hasAnnotation
                    ? '含演算草稿与题干圈画'
                    : item.hasScratch
                      ? '含演算草稿'
                      : item.hasAnnotation
                        ? '含题干圈画'
                        : undefined;
                return (
                  <button
                    key={item.nodeId}
                    type="button"
                    aria-label={buildItemAriaLabel(item)}
                    aria-current={item.current ? 'location' : undefined}
                    onClick={() => {
                      skipFocusRestoreRef.current = true;
                      onSelectQuestion(item.nodeId);
                      onClose();
                    }}
                    className={`relative inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl border text-sm tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-ring/45 focus-visible:outline-none ${resolveGridCellTone(item)}`}
                  >
                    <span>{item.index + 1}</span>
                    {item.flagged ? (
                      <span
                        aria-hidden="true"
                        title="待检查"
                        className="absolute -top-1 -right-1 size-2.5 rounded-full border border-card bg-[var(--status-warning-fg)]"
                      />
                    ) : null}
                    {item.unsure ? (
                      <span
                        aria-hidden="true"
                        title="不会"
                        className="absolute -bottom-1 -right-1 inline-flex size-4 items-center justify-center rounded-full border border-card bg-[var(--status-info-bg)] text-[10px] font-bold text-[var(--status-info-fg)]"
                      >
                        ?
                      </span>
                    ) : null}
                    {inkTitle ? (
                      <span
                        aria-hidden="true"
                        title={inkTitle}
                        data-slot="answer-card-ink-badge"
                        data-has-scratch={item.hasScratch ? 'true' : undefined}
                        data-has-annotation={item.hasAnnotation ? 'true' : undefined}
                        className="absolute bottom-1 left-1 inline-flex items-center gap-0.5"
                      >
                        {item.hasScratch ? (
                          <span className="size-1.5 rounded-full bg-sky-500 ring-1 ring-card" />
                        ) : null}
                        {item.hasAnnotation ? (
                          <span className="size-1.5 rounded-full bg-violet-500 ring-1 ring-card" />
                        ) : null}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {!readOnly && (onToggleAutoNextOnChoice || showKeyboardCheckbox) ? (
          <div className="flex flex-wrap items-center gap-3 border-t border-[var(--border-hairline)] bg-[var(--surface-subtle)]/40 px-5 py-2 text-xs">
            {onToggleAutoNextOnChoice ? (
              <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-foreground">
                <input
                  type="checkbox"
                  checked={Boolean(autoNextOnChoice)}
                  onChange={(e) => onToggleAutoNextOnChoice(e.target.checked)}
                  className="size-4 accent-primary"
                />
                <span>单选点选后自动切下一题</span>
              </label>
            ) : null}
            {showKeyboardCheckbox && onToggleKeyboardShortcuts ? (
              <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-foreground">
                <input
                  type="checkbox"
                  checked={keyboardShortcuts !== false}
                  onChange={(e) => onToggleKeyboardShortcuts(e.target.checked)}
                  className="size-4 accent-primary"
                />
                <span>键盘快捷键</span>
              </label>
            ) : null}
          </div>
        ) : null}

        <div className="flex items-center justify-between gap-2.5 border-t border-[var(--border-hairline)] px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <Button
            type="button"
            variant="outline"
            disabled={counts.unanswered === 0 && counts.partial === 0}
            onClick={() => {
              skipFocusRestoreRef.current = true;
              onJumpNextUnanswered();
              onClose();
            }}
            className="min-h-11 flex-1"
          >
            跳至下一未答
          </Button>
          {!readOnly && onRequestSubmit ? (
            <Button
              type="button"
              onClick={() => {
                skipFocusRestoreRef.current = true;
                onClose();
                onRequestSubmit();
              }}
              className="min-h-11 flex-1"
            >
              交卷
            </Button>
          ) : null}
        </div>
      </section>
    </div>
  );
}
