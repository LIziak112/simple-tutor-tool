import type { ToolActivationController } from '@ownclass/web-sdk';
import { ChevronDown, ChevronLeft, ChevronRight, Grid2X2 } from 'lucide-react';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { AttemptStickyActionBar } from '@/components/patterns/AttemptStickyActionBar';
import { Button } from '@/components/ui/button';
import { useLgViewport } from './KernelAttemptShellParts.js';

export interface PostFlushInspectionResult {
  readonly unansweredQuestionNos: readonly number[];
  readonly flaggedQuestionNos: readonly number[];
}

export interface KernelAttemptBottomBarProps {
  readonly layoutMode: 'single' | 'list';
  readonly readOnly: boolean;
  readonly totalCount: number;
  readonly answeredCount: number;
  readonly submittedCount: number;
  readonly unansweredCount: number;
  readonly flaggedCount: number;
  readonly showSubmittedProgress: boolean;
  readonly activeIndex: number;
  readonly answerCardOpen: boolean;
  readonly wideRailExpanded?: boolean | undefined;
  readonly onToggleAnswerCard: () => void;
  readonly onPrevQuestion: () => void;
  readonly onNextQuestion: () => void;
  readonly onJumpNextUnanswered: () => void;
  readonly showPerQuestionSubmit: boolean;
  readonly canSubmitCurrentNode: boolean;
  readonly isCurrentNodeSubmitting: boolean;
  readonly onSubmitCurrentNode: () => void;
  readonly onFlushDirtyNodes: () => Promise<boolean>;
  readonly onInspectPostFlushState: () => PostFlushInspectionResult;
  readonly onSealBlankNodesAndSubmit?: (() => Promise<boolean>) | undefined;
  readonly onRedoAttempt?: (() => void) | undefined;
  readonly extraBottomActions?: ReactNode | undefined;
  readonly noticesSlot?: ReactNode | undefined;
  readonly externalSubmitRequestSeq?: number | undefined;
  readonly toolController?: ToolActivationController | undefined;
  readonly nodeIds?: readonly string[] | undefined;
}

function useIsAnyAnnotationActive(
  controller: ToolActivationController | undefined,
  nodeIds: readonly string[] | undefined,
): boolean {
  const subscribe = useCallback(
    (cb: () => void) => {
      if (!controller || !nodeIds || nodeIds.length === 0) return () => {};
      const unsubs = nodeIds.map((id) => controller.subscribeScope(id, cb));
      return () => {
        for (const unsub of unsubs) unsub();
      };
    },
    [controller, nodeIds],
  );
  const getSnapshot = useCallback(
    () =>
      Boolean(
        controller &&
          nodeIds?.some((id) => controller.isActive(id, 'ownclass.annotation')),
      ),
    [controller, nodeIds],
  );
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}

function formatSubmitConfirmMessage(
  unansweredQuestionNos: readonly number[],
  flaggedQuestionNos: readonly number[],
): string {
  const parts: string[] = [];
  if (unansweredQuestionNos.length > 0) {
    parts.push(`第 ${unansweredQuestionNos.join('、')} 题尚未作答`);
  }
  if (flaggedQuestionNos.length > 0) {
    parts.push(`第 ${flaggedQuestionNos.join('、')} 题标为待检查`);
  }
  return `${parts.join('，')}，确认现在交卷吗？`;
}

/**
 * 工作台唯一内建吸底操作栏与整卷交卷确认状态机（复用 AttemptStickyActionBar，零 transform / backdrop-filter / contain）。
 * - 当任意题目的可写题面圈画激活时自动让位给底部圈画工具栏；
 * - 当宽屏（lg:）左侧 196px 常驻答题卡窄轨展开时，同步隐藏重复的 [答题卡] 与 [下一未答] 按钮，仅保留进度条与 [交卷]。
 */
export function KernelAttemptBottomBar({
  layoutMode,
  readOnly,
  totalCount,
  answeredCount,
  submittedCount,
  unansweredCount,
  flaggedCount,
  showSubmittedProgress,
  activeIndex,
  answerCardOpen,
  wideRailExpanded = false,
  onToggleAnswerCard,
  onPrevQuestion,
  onNextQuestion,
  onJumpNextUnanswered,
  showPerQuestionSubmit,
  canSubmitCurrentNode,
  isCurrentNodeSubmitting,
  onSubmitCurrentNode,
  onFlushDirtyNodes,
  onInspectPostFlushState,
  onSealBlankNodesAndSubmit,
  onRedoAttempt,
  extraBottomActions,
  noticesSlot,
  externalSubmitRequestSeq = 0,
  toolController,
  nodeIds,
}: KernelAttemptBottomBarProps) {
  const annotationActive = useIsAnyAnnotationActive(toolController, nodeIds);
  const isLgViewport = useLgViewport();
  const hideRailDuplicates = wideRailExpanded && isLgViewport;

  const [submitBusy, setSubmitBusy] = useState(false);
  const [confirmState, setConfirmState] = useState<PostFlushInspectionResult | null>(null);
  const busyLockRef = useRef(false);
  const handledExternalSeqRef = useRef(externalSubmitRequestSeq);

  const executeFinalSealAndSubmit = useCallback(async () => {
    if (!onSealBlankNodesAndSubmit || busyLockRef.current) return;
    busyLockRef.current = true;
    setSubmitBusy(true);
    try {
      const ok = await onSealBlankNodesAndSubmit();
      if (ok) {
        setConfirmState(null);
      }
    } finally {
      busyLockRef.current = false;
      setSubmitBusy(false);
    }
  }, [onSealBlankNodesAndSubmit]);

  const startSubmitInspectionFlow = useCallback(async () => {
    if (readOnly || !onSealBlankNodesAndSubmit || busyLockRef.current) return;
    busyLockRef.current = true;
    setSubmitBusy(true);
    try {
      const flushed = await onFlushDirtyNodes();
      if (!flushed) return;
      const inspection = onInspectPostFlushState();
      if (
        inspection.unansweredQuestionNos.length > 0 ||
        inspection.flaggedQuestionNos.length > 0
      ) {
        setConfirmState(inspection);
        return;
      }
      const ok = await onSealBlankNodesAndSubmit();
      if (ok) {
        setConfirmState(null);
      }
    } finally {
      busyLockRef.current = false;
      setSubmitBusy(false);
    }
  }, [onFlushDirtyNodes, onInspectPostFlushState, onSealBlankNodesAndSubmit, readOnly]);

  useEffect(() => {
    if (externalSubmitRequestSeq !== handledExternalSeqRef.current) {
      handledExternalSeqRef.current = externalSubmitRequestSeq;
      void startSubmitInspectionFlow();
    }
  }, [externalSubmitRequestSeq, startSubmitInspectionFlow]);

  useEffect(() => {
    if (!confirmState) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busyLockRef.current) {
        event.stopPropagation();
        setConfirmState(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [confirmState]);

  if (!readOnly && annotationActive) {
    return null;
  }
  if (
    readOnly &&
    layoutMode === 'list' &&
    !onRedoAttempt &&
    !extraBottomActions &&
    !noticesSlot
  ) {
    return null;
  }

  const badgeParts: string[] = [];
  if (!readOnly && unansweredCount > 0) badgeParts.push(`未答 ${unansweredCount}`);
  if (flaggedCount > 0) badgeParts.push(`待检查 ${flaggedCount}`);

  const progressRatio = totalCount > 0 ? answeredCount / totalCount : 0;

  return (
    <>
      <AttemptStickyActionBar
        variant="fixed-bottom"
        leadingSlot={
          hideRailDuplicates ? undefined : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-expanded={answerCardOpen}
              onClick={onToggleAnswerCard}
              className={`min-h-11 shrink-0 gap-1.5 px-2.5 text-sm font-medium text-foreground ${
                wideRailExpanded ? 'lg:hidden' : ''
              }`}
            >
              <Grid2X2 aria-hidden className="size-4 shrink-0" />
              <span>答题卡</span>
              <span className="text-foreground/85 tabular-nums sm:hidden">
                · 已填 {answeredCount}/{totalCount}
              </span>
              {badgeParts.length > 0 ? (
                <span className="hidden rounded-md bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums sm:inline">
                  {badgeParts.join(' · ')}
                </span>
              ) : null}
              <ChevronDown aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            </Button>
          )
        }
        progressText={
          readOnly ? (
            <span className="font-medium text-foreground tabular-nums">
              已交卷 · 已填写 {answeredCount} / {totalCount} 题
            </span>
          ) : (
            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
              <span className="text-foreground">
                已填写 <b className="font-semibold text-primary">{answeredCount}</b> / {totalCount} 题
              </span>
              {showSubmittedProgress ? (
                <span className="text-muted-foreground">
                  · 已提交 {submittedCount} / {totalCount} 题
                </span>
              ) : null}
            </span>
          )
        }
        progressRatio={progressRatio}
        noticesSlot={noticesSlot}
        actionsSlot={
          <div className="flex flex-wrap items-center gap-2">
            {extraBottomActions}

            {layoutMode === 'single' ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={activeIndex <= 0 || submitBusy}
                  onClick={onPrevQuestion}
                  className="min-h-10 max-md:min-h-11 pointer-coarse:min-h-11 gap-1 px-2.5"
                >
                  <ChevronLeft aria-hidden className="size-3.5" />
                  <span>上一题</span>
                </Button>
                {!readOnly && showPerQuestionSubmit && canSubmitCurrentNode ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={isCurrentNodeSubmitting || submitBusy}
                    onClick={onSubmitCurrentNode}
                    className="min-h-10 max-md:min-h-11 pointer-coarse:min-h-11 px-3"
                  >
                    {isCurrentNodeSubmitting ? '正在保存…' : '提交本题'}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={activeIndex >= totalCount - 1 || submitBusy}
                  onClick={onNextQuestion}
                  className="min-h-10 max-md:min-h-11 pointer-coarse:min-h-11 gap-1 px-2.5"
                >
                  <span>下一题</span>
                  <ChevronRight aria-hidden className="size-3.5" />
                </Button>
              </>
            ) : !readOnly && !hideRailDuplicates ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={unansweredCount === 0 || submitBusy}
                onClick={onJumpNextUnanswered}
                className={`hidden min-h-10 px-3 sm:inline-flex ${
                  wideRailExpanded ? 'lg:hidden' : ''
                }`}
              >
                下一未答
              </Button>
            ) : null}

            {!readOnly && onSealBlankNodesAndSubmit ? (
              <Button
                type="button"
                disabled={submitBusy}
                onClick={() => {
                  void startSubmitInspectionFlow();
                }}
                className="h-11 min-w-[88px] px-4 text-base font-semibold"
              >
                {submitBusy ? '正在交卷…' : '交卷'}
              </Button>
            ) : null}

            {readOnly && onRedoAttempt ? (
              <Button
                type="button"
                variant="outline"
                onClick={onRedoAttempt}
                className="h-11 px-4 font-medium"
              >
                再做一次
              </Button>
            ) : null}
          </div>
        }
      />

      {confirmState ? (
        <div
          data-slot="attempt-submit-confirm-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget && !submitBusy) {
              setConfirmState(null);
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="attempt-submit-confirm-title"
            className="w-full max-w-md space-y-4 rounded-2xl border border-[var(--border-subtle)] bg-card p-6 text-card-foreground shadow-[var(--overlay-shadow)]"
          >
            <div className="space-y-1.5">
              <h2
                id="attempt-submit-confirm-title"
                className="text-base font-semibold text-foreground"
              >
                交卷前请确认
              </h2>
              <p className="text-sm leading-relaxed text-muted-foreground">
                {formatSubmitConfirmMessage(
                  confirmState.unansweredQuestionNos,
                  confirmState.flaggedQuestionNos,
                )}
              </p>
            </div>

            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button
                type="button"
                variant="outline"
                disabled={submitBusy}
                onClick={() => setConfirmState(null)}
                className="min-h-11"
              >
                返回检查
              </Button>
              <Button
                type="button"
                disabled={submitBusy}
                onClick={() => {
                  void executeFinalSealAndSubmit();
                }}
                className="min-h-11 font-semibold"
              >
                {submitBusy ? '正在交卷…' : '确认交卷'}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
