/**
 * 双门户（`/s` 学生端 + `/p` 个人端）5 条做题路径统一宿主 `KernelAttemptHost`。
 * - 受保护手写祖先容器（第 19 个坐标洁净容器）：全文件严禁使用任何位移、缩放、滤镜或布局隔离类。
 * - 统一收口：`draftBridge` 同步生命周期注册、交卷前置 `drainVaultWrites()` + `flushAllDrafts()` 编排、
 *   手动交卷未答必答题核对确认弹窗、以及交卷后原地切只读复盘。v2.2 计时归零仅核对服务端状态。
 */
import type { ProjectedView } from '@learning-kernel/core';
import type { ToolPlacementConfig } from '@ownclass/web-sdk';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { UI_COPY } from '@/lib/copy';
import { isV22Runtime } from '@/portals/runtime-mode';
import {
  type AttemptPostFlushInspection,
  type AttemptSessionAdapter,
  type AttemptSubmitTrigger,
  type KernelWorkspaceDraftBridge,
  orchestrateFinalDraftSeal,
  orchestratePreSubmitDraftFlush,
} from './attempt-session-adapter.js';
import { inkDraftVault } from './ink-vault/ink-draft-vault.js';
import { AttemptSubmitConfirmDialog } from './KernelAttemptBottomBar.js';
import {
  KernelRunPage,
  type KernelWorkspaceFrameContext,
} from './KernelRunPage.js';

export interface KernelAttemptHostProps {
  readonly runId: string;
  readonly reviewAttemptId?: string | undefined;
  readonly readOnly: boolean;
  readonly latestServerView?: ProjectedView | undefined;
  readonly baseUrl?: string | undefined;
  readonly toolPlacement?: ToolPlacementConfig | undefined;
  readonly sectionAriaLabel?: string | undefined;
  readonly headerTitle?: string | undefined;
  readonly headerSubtitle?: ReactNode | undefined;
  readonly backHref?: string | undefined;
  readonly backLabel?: string | undefined;
  readonly feedbackMode?: 'per_question' | 'after_attempt' | undefined;
  readonly startedAt?: string | undefined;
  readonly isLesson?: boolean | undefined;
  readonly wrapWorkspace?: ((ctx: KernelWorkspaceFrameContext) => ReactNode) | undefined;
  readonly resultSummarySlot?: ReactNode | undefined;
  readonly hasFixedBottomBar?: boolean | undefined;
  readonly extraBottomActions?: ReactNode | undefined;
  readonly bottomNoticesSlot?: ReactNode | undefined;
  readonly adapter: AttemptSessionAdapter;
  readonly onDraftBridgeChange?: ((bridge: KernelWorkspaceDraftBridge | null) => void) | undefined;
  readonly children?: ReactNode | undefined;
}

interface InPlaceCommittedSnapshot {
  readonly runId: string;
  readonly readOnly: boolean;
  readonly latestView?: ProjectedView | undefined;
}

export function KernelAttemptHost({
  runId,
  reviewAttemptId,
  readOnly,
  latestServerView,
  baseUrl,
  toolPlacement,
  sectionAriaLabel,
  headerTitle,
  headerSubtitle,
  backHref,
  backLabel,
  feedbackMode,
  startedAt,
  isLesson = false,
  wrapWorkspace,
  resultSummarySlot,
  hasFixedBottomBar,
  extraBottomActions,
  bottomNoticesSlot,
  adapter,
  onDraftBridgeChange,
  children,
}: KernelAttemptHostProps) {
  const draftBridgeRef = useRef<KernelWorkspaceDraftBridge | null>(null);
  const adapterRef = useRef<AttemptSessionAdapter>(adapter);
  adapterRef.current = adapter;
  const onDraftBridgeChangeRef = useRef(onDraftBridgeChange);
  onDraftBridgeChangeRef.current = onDraftBridgeChange;

  const hostAbortRef = useRef<AbortController | null>(null);
  const submittingLockRef = useRef(false);
  const deadlineBlockedRef = useRef(false);
  const activeRunIdRef = useRef(runId);
  activeRunIdRef.current = runId;

  const [submitting, setSubmitting] = useState(false);
  const [hostError, setHostError] = useState<string | null>(null);
  const [confirmInspection, setConfirmInspection] =
    useState<AttemptPostFlushInspection | null>(null);
  const [inPlaceCommitted, setInPlaceCommitted] =
    useState<InPlaceCommittedSnapshot | null>(null);

  const handleDeadlineBlock = useCallback((blocked: boolean) => {
    deadlineBlockedRef.current = blocked;
    if (blocked) setConfirmInspection(null);
  }, []);

  useLayoutEffect(() => {
    hostAbortRef.current?.abort();
    const ac = new AbortController();
    hostAbortRef.current = ac;
    submittingLockRef.current = false;
    setSubmitting(false);
    setHostError(null);
    setConfirmInspection(null);
    setInPlaceCommitted((prev) => (prev?.runId === runId ? prev : null));
    return () => {
      inkDraftVault.flushSyncOnTeardown();
      ac.abort();
      if (hostAbortRef.current === ac) {
        hostAbortRef.current = null;
      }
      draftBridgeRef.current = null;
    };
  }, [runId]);

  const effectiveReadOnly =
    readOnly || (inPlaceCommitted?.runId === runId && inPlaceCommitted.readOnly);

  useEffect(() => {
    if (effectiveReadOnly) {
      setConfirmInspection(null);
      return;
    }
    const handlePageHide = () => {
      inkDraftVault.flushSyncOnTeardown();
    };
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, [effectiveReadOnly]);

  const handleDraftBridgeChange = useCallback(
    (bridge: KernelWorkspaceDraftBridge | null) => {
      draftBridgeRef.current = bridge;
      onDraftBridgeChangeRef.current?.(bridge);
    },
    [],
  );

  const executeSealAndCommit = useCallback(
    async (trigger: AttemptSubmitTrigger): Promise<boolean> => {
      const currentAdapter = adapterRef.current;
      if (!currentAdapter.commitSubmit || submittingLockRef.current || deadlineBlockedRef.current) return false;
      const capturedRunId = activeRunIdRef.current;
      const signal = hostAbortRef.current?.signal;
      if (!signal || signal.aborted) return false;

      submittingLockRef.current = true;
      setSubmitting(true);
      setHostError(null);

      try {
        const activeBridge = draftBridgeRef.current;
        adapterRef.current.onBeforeSubmit?.();
        const sealed = await orchestrateFinalDraftSeal(activeBridge);
        if (!sealed || signal.aborted || activeRunIdRef.current !== capturedRunId || deadlineBlockedRef.current) {
          return false;
        }
        const outcome = await currentAdapter.commitSubmit({
          runId: capturedRunId,
          signal,
          trigger,
        });
        if (signal.aborted || activeRunIdRef.current !== capturedRunId) {
          return false;
        }
        setConfirmInspection(null);
        setInPlaceCommitted({
          runId: capturedRunId,
          readOnly:
            outcome && outcome.submittedAt !== undefined
              ? outcome.submittedAt !== null
              : true,
          ...(outcome?.latestView ? { latestView: outcome.latestView } : {}),
        });
        return true;
      } catch (err) {
        if (!signal.aborted && activeRunIdRef.current === capturedRunId) {
          setHostError(
            err instanceof Error && err.message.length > 0
              ? err.message
              : UI_COPY.attemptGuards.submitFailureFallback,
          );
        }
        return false;
      } finally {
        submittingLockRef.current = false;
        if (!signal.aborted && activeRunIdRef.current === capturedRunId) {
          setSubmitting(false);
        }
      }
    },
    [],
  );

  const handleHostRequestSubmit = useCallback(
    async (trigger: AttemptSubmitTrigger): Promise<boolean> => {
      const currentAdapter = adapterRef.current;
      if (effectiveReadOnly || !currentAdapter.commitSubmit || submittingLockRef.current || deadlineBlockedRef.current) {
        return false;
      }
      if (trigger === 'auto_deadline') {
        setConfirmInspection(null);
        if (isV22Runtime()) return false;
        return executeSealAndCommit('auto_deadline');
      }

      const capturedRunId = activeRunIdRef.current;
      const signal = hostAbortRef.current?.signal;
      if (!signal || signal.aborted) return false;

      submittingLockRef.current = true;
      setSubmitting(true);
      setHostError(null);
      currentAdapter.onBeforeSubmit?.();

      let needsConfirm: AttemptPostFlushInspection | null = null;
      try {
        const pre = await orchestratePreSubmitDraftFlush(draftBridgeRef.current);
        if (!pre.flushed || signal.aborted || activeRunIdRef.current !== capturedRunId || deadlineBlockedRef.current) {
          return false;
        }
        if (
          !isLesson &&
          (pre.inspection.unansweredQuestionNos.length > 0 ||
            pre.inspection.flaggedQuestionNos.length > 0)
        ) {
          needsConfirm = pre.inspection;
        }
      } catch (err) {
        if (!signal.aborted && activeRunIdRef.current === capturedRunId) {
          setHostError(
            err instanceof Error && err.message.length > 0
              ? err.message
              : UI_COPY.attemptGuards.submitFailureFallback,
          );
        }
        return false;
      } finally {
        submittingLockRef.current = false;
        if (!signal.aborted && activeRunIdRef.current === capturedRunId) {
          setSubmitting(false);
        }
      }

      if (needsConfirm) {
        setConfirmInspection(needsConfirm);
        return false;
      }
      return executeSealAndCommit('manual');
    },
    [effectiveReadOnly, executeSealAndCommit, isLesson],
  );

  const effectiveLatestView =
    latestServerView ??
    (inPlaceCommitted?.runId === runId ? inPlaceCommitted.latestView : undefined);

  const canSubmit = !effectiveReadOnly && Boolean(adapter.commitSubmit);
  const mergedBottomNotices =
    bottomNoticesSlot || hostError ? (
      <>
        {bottomNoticesSlot}
        {hostError ? (
          <p role="alert" className="text-destructive">
            {hostError}
          </p>
        ) : null}
      </>
    ) : undefined;

  return (
    <div
      data-slot="kernel-attempt-host"
      aria-label={sectionAriaLabel}
    >
      {children}

      <KernelRunPage
        key={runId}
        portal="student"
        baseUrl={baseUrl}
        toolPlacement={toolPlacement}
        runIdOverride={runId}
        reviewAttemptId={reviewAttemptId}
        readOnly={effectiveReadOnly}
        latestServerView={effectiveLatestView}
        onDraftBridgeChange={handleDraftBridgeChange}
        headerTitle={headerTitle}
        headerSubtitle={headerSubtitle}
        backHref={backHref}
        backLabel={backLabel}
        feedbackMode={feedbackMode}
        startedAt={startedAt}
        isLesson={isLesson}
        wrapWorkspace={wrapWorkspace}
        resultSummarySlot={resultSummarySlot}
        hasFixedBottomBar={hasFixedBottomBar ?? !isLesson}
        onSubmitAttempt={
          canSubmit
            ? async () => {
                await handleHostRequestSubmit('manual');
              }
            : undefined
        }
        onHostRequestSubmit={canSubmit ? handleHostRequestSubmit : undefined}
        onDeadlineBlock={handleDeadlineBlock}
        hostSubmitting={submitting}
        onRedoAttempt={adapter.onRedoAttempt}
        extraBottomActions={extraBottomActions}
        bottomNoticesSlot={mergedBottomNotices}
        onCommandComplete={adapter.onCommandComplete}
      />

      <AttemptSubmitConfirmDialog
        inspection={confirmInspection}
        busy={submitting}
        onCancel={() => setConfirmInspection(null)}
        onConfirm={() => {
          void executeSealAndCommit('manual');
        }}
      />
    </div>
  );
}
