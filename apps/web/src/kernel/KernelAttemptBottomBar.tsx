import type { NodeId } from '@learning-kernel/core';
import type { ToolActivationController } from '@ownclass/web-sdk';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CloudCheck,
  Grid2X2,
  WifiOff,
} from 'lucide-react';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { AttemptStickyActionBar } from '@/components/patterns/AttemptStickyActionBar';
import { Button } from '@/components/ui/button';
import { UI_COPY } from '@/lib/copy';
import type {
  AttemptPostFlushInspection,
  AttemptSubmitTrigger,
} from './attempt-session-adapter.js';
import { useLgViewport } from './KernelAttemptShellParts.js';
import { KernelSaveDetailsDrawer } from './KernelSaveDetailsDrawer.js';
import { KernelSubmitConfirmDialog } from './KernelSubmitConfirmDialog.js';
import {
  checkSubmissionOfflineBeforeAction,
  flushAndRetryRunEvidence,
  getSubmissionOfflineSyncVerdict,
  kernelEvidenceSyncLedger,
  OFFLINE_SUBMIT_GUARD_MSG,
  scanRunEvidenceRows,
  type UnsyncedEvidenceIssue,
  useClaimBottomBarConfirmPortal,
  useEvidenceLedgerVersion,
  usePendingNodeConfirmRequest,
  useSubmissionOffline,
} from './kernel-evidence-sync-ledger.js';

export type PostFlushInspectionResult = AttemptPostFlushInspection;

export interface AttemptSubmitConfirmDialogProps {
  readonly inspection: AttemptPostFlushInspection | null;
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void | Promise<unknown>;
  readonly unsyncedIssues?: readonly UnsyncedEvidenceIssue[] | undefined;
  readonly retrying?: boolean | undefined;
  readonly offlineNotice?: string | null | undefined;
  readonly onRetrySync?: (() => void) | undefined;
  readonly runId?: string | undefined;
}

export function AttemptSubmitConfirmDialog({
  inspection,
  busy,
  onCancel,
  onConfirm,
  unsyncedIssues,
  retrying = false,
  offlineNotice = null,
  onRetrySync,
  runId,
}: AttemptSubmitConfirmDialogProps) {
  const ledgerVersion = useEvidenceLedgerVersion();
  const [localRetrying, setLocalRetrying] = useState(false);

  const shouldOpen =
    Boolean(inspection) || Boolean(unsyncedIssues && unsyncedIssues.length > 0);

  const liveIssues = useMemo(
    () =>
      !shouldOpen
        ? []
        : (unsyncedIssues ?? scanRunEvidenceRows({ runId }).flatMap((r) => r.issues)),
    [ledgerVersion, runId, shouldOpen, unsyncedIssues],
  );

  const handleDefaultRetry = useCallback(async () => {
    if (localRetrying) return;
    setLocalRetrying(true);
    try {
      await flushAndRetryRunEvidence(runId ? { runId } : undefined);
    } finally {
      setLocalRetrying(false);
    }
  }, [localRetrying, runId]);

  const handleExplicitConfirm = useCallback(() => {
    const bypassRunId = liveIssues.length > 0 ? runId : undefined;
    if (bypassRunId) {
      kernelEvidenceSyncLedger.setWholeSubmitBypass(true, bypassRunId);
    }
    try {
      const maybePromise = onConfirm();
      if (maybePromise && typeof maybePromise === 'object' && 'finally' in maybePromise) {
        void Promise.resolve(maybePromise).finally(() => {
          if (bypassRunId) kernelEvidenceSyncLedger.setWholeSubmitBypass(false, bypassRunId);
        });
        return;
      }
      if (bypassRunId) kernelEvidenceSyncLedger.setWholeSubmitBypass(false, bypassRunId);
    } catch (err) {
      if (bypassRunId) kernelEvidenceSyncLedger.setWholeSubmitBypass(false, bypassRunId);
      throw err;
    }
  }, [liveIssues.length, onConfirm, runId]);

  if (!shouldOpen) return null;

  return (
    <KernelSubmitConfirmDialog
      open
      unansweredQuestionNos={inspection?.unansweredQuestionNos ?? []}
      flaggedQuestionNos={inspection?.flaggedQuestionNos ?? []}
      unsyncedIssues={liveIssues}
      busy={busy}
      retrying={retrying || localRetrying}
      offlineNotice={offlineNotice}
      onCancel={onCancel}
      onRetrySync={
        onRetrySync ??
        (liveIssues.length > 0
          ? () => {
              void handleDefaultRetry();
            }
          : undefined)
      }
      onConfirm={handleExplicitConfirm}
    />
  );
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
  readonly onHostRequestSubmit?: ((trigger: AttemptSubmitTrigger) => Promise<boolean>) | undefined;
  readonly hostSubmitting?: boolean | undefined;
  readonly onRedoAttempt?: (() => void) | undefined;
  readonly extraBottomActions?: ReactNode | undefined;
  readonly noticesSlot?: ReactNode | undefined;
  readonly externalSubmitRequestSeq?: number | undefined;
  readonly toolController?: ToolActivationController | undefined;
  readonly nodeIds?: readonly string[] | undefined;
  readonly runId?: string | undefined;
  readonly localScope?: string | undefined;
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



interface WholeConfirmModalState {
  readonly inspection: PostFlushInspectionResult;
  readonly unsyncedIssues: readonly UnsyncedEvidenceIssue[];
  readonly needsDirtyNodeFlush: boolean;
}

function isNonDraftQueueIssue(issue: UnsyncedEvidenceIssue): boolean {
  if (issue.layer === 'scratchpad' || issue.layer === 'annotation') return true;
  if (issue.reason.includes('本机保存')) return true;
  return issue.state === 'failed' || issue.state === 'conflict' || issue.state === 'denied';
}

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
  onHostRequestSubmit,
  hostSubmitting = false,
  onRedoAttempt,
  extraBottomActions,
  noticesSlot,
  externalSubmitRequestSeq = 0,
  toolController,
  nodeIds,
  runId,
  localScope,
}: KernelAttemptBottomBarProps) {
  const annotationActive = useIsAnyAnnotationActive(toolController, nodeIds);
  const isLgViewport = useLgViewport();
  const isOffline = useSubmissionOffline();
  const ledgerVersion = useEvidenceLedgerVersion();
  const pendingNodeConfirm = usePendingNodeConfirmRequest();
  useClaimBottomBarConfirmPortal(!readOnly);

  const hideRailDuplicates = wideRailExpanded && isLgViewport;

  const [localSubmitBusy, setLocalSubmitBusy] = useState(false);
  const [retryingSync, setRetryingSync] = useState(false);
  const [confirmState, setConfirmState] = useState<WholeConfirmModalState | null>(null);
  const [offlineAlert, setOfflineAlert] = useState<string | null>(null);
  const [saveDrawerOpen, setSaveDrawerOpen] = useState(false);
  const busyLockRef = useRef(false);
  const handledExternalSeqRef = useRef(externalSubmitRequestSeq);

  useEffect(() => {
    if (!isOffline) setOfflineAlert(null);
  }, [isOffline]);

  const evidenceRows = useMemo(
    () => scanRunEvidenceRows({ runId, localScope, nodeIds }),
    [ledgerVersion, localScope, nodeIds, runId],
  );
  const activeIssues = useMemo(
    () => evidenceRows.flatMap((r) => r.issues),
    [evidenceRows],
  );

  const submitBusy = localSubmitBusy || hostSubmitting;
  const canRequestWholeSubmit = Boolean(onHostRequestSubmit || onSealBlankNodesAndSubmit);

  const executeConfirmedWholeSubmit = useCallback(
    async (bypassUnsynced: boolean, needsDirtyNodeFlush: boolean) => {
      if (busyLockRef.current) return;
      const syncVerdict = getSubmissionOfflineSyncVerdict();
      if (syncVerdict === 'offline') {
        setOfflineAlert(OFFLINE_SUBMIT_GUARD_MSG);
        kernelEvidenceSyncLedger.getSession(runId)?.setErrorMsg(OFFLINE_SUBMIT_GUARD_MSG);
        return;
      }
      busyLockRef.current = true;
      if (syncVerdict === 'needs_probe' && (await checkSubmissionOfflineBeforeAction())) {
        busyLockRef.current = false;
        setOfflineAlert(OFFLINE_SUBMIT_GUARD_MSG);
        kernelEvidenceSyncLedger.getSession(runId)?.setErrorMsg(OFFLINE_SUBMIT_GUARD_MSG);
        return;
      }
      setLocalSubmitBusy(true);
      if (bypassUnsynced && runId) {
        kernelEvidenceSyncLedger.setWholeSubmitBypass(true, runId);
      }
      try {
        if (onHostRequestSubmit) {
          setConfirmState(null);
          await onHostRequestSubmit('manual');
          return;
        }
        if (!onSealBlankNodesAndSubmit) return;
        if (needsDirtyNodeFlush) {
          const flushed = await onFlushDirtyNodes();
          if (!flushed) return;
        }
        const ok = await onSealBlankNodesAndSubmit();
        if (ok) setConfirmState(null);
      } finally {
        if (bypassUnsynced && runId) {
          kernelEvidenceSyncLedger.setWholeSubmitBypass(false, runId);
        }
        busyLockRef.current = false;
        setLocalSubmitBusy(false);
      }
    },
    [onFlushDirtyNodes, onHostRequestSubmit, onSealBlankNodesAndSubmit, runId],
  );

  const startSubmitInspectionFlow = useCallback(async () => {
    if (readOnly || busyLockRef.current || hostSubmitting) return;
    const syncVerdict = getSubmissionOfflineSyncVerdict();
    if (syncVerdict === 'offline') {
      setOfflineAlert(OFFLINE_SUBMIT_GUARD_MSG);
      kernelEvidenceSyncLedger.getSession(runId)?.setErrorMsg(OFFLINE_SUBMIT_GUARD_MSG);
      return;
    }
    if (syncVerdict === 'needs_probe') {
      busyLockRef.current = true;
      const offline = await checkSubmissionOfflineBeforeAction();
      busyLockRef.current = false;
      if (offline) {
        setOfflineAlert(OFFLINE_SUBMIT_GUARD_MSG);
        kernelEvidenceSyncLedger.getSession(runId)?.setErrorMsg(OFFLINE_SUBMIT_GUARD_MSG);
        return;
      }
    }
    setOfflineAlert(null);

    const preIssues = scanRunEvidenceRows({ runId, localScope, nodeIds }).flatMap((r) => r.issues);
    const hasPreAuxIssues = preIssues.some(isNonDraftQueueIssue);

    if (onHostRequestSubmit && !hasPreAuxIssues) {
      busyLockRef.current = true;
      setLocalSubmitBusy(true);
      try {
        await onHostRequestSubmit('manual');
      } finally {
        busyLockRef.current = false;
        setLocalSubmitBusy(false);
      }
      return;
    }

    busyLockRef.current = true;
    setLocalSubmitBusy(true);
    try {
      if (hasPreAuxIssues) {
        const needsCloudAnswerRetry = preIssues.some(
          (i) => (i.layer === 'answer' || i.layer === 'formal_ink') && !i.reason.includes('本机保存'),
        );
        await flushAndRetryRunEvidence({
          runId,
          targetNodeIds: nodeIds,
          skipCloudAnswerDrafts: !needsCloudAnswerRetry,
        });
        const postAuxIssues = scanRunEvidenceRows({ runId, localScope, nodeIds })
          .flatMap((r) => r.issues)
          .filter((i) => needsCloudAnswerRetry || isNonDraftQueueIssue(i));
        if (postAuxIssues.length > 0) {
          setConfirmState({
            inspection: onInspectPostFlushState(),
            unsyncedIssues: postAuxIssues,
            needsDirtyNodeFlush: !onHostRequestSubmit,
          });
          return;
        }
      }

      if (onHostRequestSubmit) {
        await onHostRequestSubmit('manual');
        return;
      }
      if (!onSealBlankNodesAndSubmit) return;

      const flushed = await onFlushDirtyNodes();
      if (!flushed) return;

      const postFlushIssues = scanRunEvidenceRows({ runId, localScope, nodeIds }).flatMap((r) => r.issues);
      const inspection = onInspectPostFlushState();
      if (
        inspection.unansweredQuestionNos.length > 0 ||
        inspection.flaggedQuestionNos.length > 0 ||
        postFlushIssues.length > 0
      ) {
        setConfirmState({
          inspection,
          unsyncedIssues: postFlushIssues,
          needsDirtyNodeFlush: false,
        });
        return;
      }
      const ok = await onSealBlankNodesAndSubmit();
      if (ok) setConfirmState(null);
    } finally {
      busyLockRef.current = false;
      setLocalSubmitBusy(false);
    }
  }, [
    hostSubmitting,
    localScope,
    nodeIds,
    onFlushDirtyNodes,
    onHostRequestSubmit,
    onInspectPostFlushState,
    onSealBlankNodesAndSubmit,
    readOnly,
    runId,
  ]);

  const handleRetryAllEvidence = useCallback(async () => {
    if (retryingSync) return;
    const syncVerdict = getSubmissionOfflineSyncVerdict();
    if (
      syncVerdict === 'offline' ||
      (syncVerdict === 'needs_probe' && (await checkSubmissionOfflineBeforeAction()))
    ) {
      setOfflineAlert(OFFLINE_SUBMIT_GUARD_MSG);
      return;
    }
    setRetryingSync(true);
    try {
      await flushAndRetryRunEvidence({ runId, targetNodeIds: nodeIds });
      const remaining = scanRunEvidenceRows({
        runId,
        localScope,
        nodeIds,
      }).flatMap((r) => r.issues);
      setConfirmState((prev) =>
        prev
          ? {
              ...prev,
              inspection: onInspectPostFlushState(),
              unsyncedIssues: remaining,
            }
          : null,
      );
    } finally {
      setRetryingSync(false);
    }
  }, [localScope, nodeIds, onInspectPostFlushState, retryingSync, runId]);

  const handleJumpToQuestion = useCallback(
    (targetNodeId: NodeId) => {
      setSaveDrawerOpen(false);
      kernelEvidenceSyncLedger.getSession(runId)?.selectNode?.(targetNodeId);
      if (typeof document !== 'undefined') {
        const anchor =
          document.querySelector(`[data-question-id="${targetNodeId}"]`) ??
          document.getElementById(`node-${targetNodeId}`);
        anchor?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      }
    },
    [runId],
  );

  useEffect(() => {
    if (externalSubmitRequestSeq !== handledExternalSeqRef.current) {
      handledExternalSeqRef.current = externalSubmitRequestSeq;
      void startSubmitInspectionFlow();
    }
  }, [externalSubmitRequestSeq, startSubmitInspectionFlow]);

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
  const combinedNotices =
    noticesSlot || offlineAlert ? (
      <>
        {noticesSlot}
        {offlineAlert ? (
          <p
            role="alert"
            data-slot="bottom-bar-offline-alert"
            className="flex items-center gap-1.5 text-xs font-medium text-destructive"
          >
            <WifiOff aria-hidden className="size-3.5 shrink-0" />
            <span>{offlineAlert}</span>
          </p>
        ) : null}
      </>
    ) : undefined;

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
        noticesSlot={combinedNotices}
        actionsSlot={
          <div className="flex flex-wrap items-center gap-2">
            {extraBottomActions}

            {!readOnly && (nodeIds?.length ?? totalCount) > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-expanded={saveDrawerOpen}
                onClick={() => setSaveDrawerOpen(true)}
                className="min-h-10 max-md:min-h-11 pointer-coarse:min-h-11 gap-1.5 px-2.5 text-xs font-medium text-foreground"
              >
                <CloudCheck aria-hidden className="size-3.5 shrink-0" />
                <span>保存详情</span>
                {activeIssues.length > 0 ? (
                  <span className="rounded-md bg-[var(--status-warning-bg)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--status-warning-fg)] tabular-nums">
                    {activeIssues.length}
                  </span>
                ) : null}
              </Button>
            ) : null}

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

            {!readOnly && canRequestWholeSubmit ? (
              <Button
                type="button"
                disabled={submitBusy}
                onClick={() => {
                  void startSubmitInspectionFlow();
                }}
                className="h-11 min-w-[88px] px-4 text-base font-semibold"
              >
                {submitBusy
                  ? UI_COPY.attemptGuards.submittingAction
                  : UI_COPY.attemptGuards.submitButtonLabel}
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
        <KernelSubmitConfirmDialog
          open
          unansweredQuestionNos={confirmState.inspection.unansweredQuestionNos}
          flaggedQuestionNos={confirmState.inspection.flaggedQuestionNos}
          unsyncedIssues={confirmState.unsyncedIssues}
          busy={submitBusy}
          retrying={retryingSync}
          offlineNotice={isOffline ? OFFLINE_SUBMIT_GUARD_MSG : offlineAlert}
          onCancel={() => setConfirmState(null)}
          onRetrySync={() => {
            void handleRetryAllEvidence();
          }}
          onConfirm={() => {
            void executeConfirmedWholeSubmit(
              confirmState.unsyncedIssues.length > 0,
              confirmState.needsDirtyNodeFlush,
            );
          }}
        />
      ) : pendingNodeConfirm ? (
        <KernelSubmitConfirmDialog
          open
          unansweredQuestionNos={pendingNodeConfirm.unansweredQuestionNos}
          flaggedQuestionNos={pendingNodeConfirm.flaggedQuestionNos}
          unsyncedIssues={pendingNodeConfirm.unsyncedIssues}
          busy={pendingNodeConfirm.busy}
          retrying={pendingNodeConfirm.busy}
          offlineNotice={
            isOffline ? OFFLINE_SUBMIT_GUARD_MSG : pendingNodeConfirm.offlineError
          }
          onCancel={pendingNodeConfirm.onCancel}
          onRetrySync={() => {
            void pendingNodeConfirm.onRetrySync();
          }}
          onConfirm={pendingNodeConfirm.onConfirmIgnore}
        />
      ) : null}

      <KernelSaveDetailsDrawer
        open={saveDrawerOpen}
        rows={evidenceRows}
        retrying={retryingSync}
        isOffline={isOffline}
        onClose={() => setSaveDrawerOpen(false)}
        onRetryAll={() => {
          void handleRetryAllEvidence();
        }}
        onJumpToQuestion={handleJumpToQuestion}
      />
    </>
  );
}
