/**
 * Cohesive question-card feedback, self-review state coordination, dock isolation,
 * sealed evidence, settled outcome badge resolution, lesson auto-expanded explanation &
 * one-click「显示答案」action bar mount (`D-D2`, `B-D4`).
 */
import type {
  NodeId,
  ProjectedNodeView,
  ProjectedView,
  VerdictTarget,
} from '@learning-kernel/core';
import type { OwnClassKernelClient, PublicRunSpec, RunBootstrapData } from '@ownclass/web-sdk';
import type {
  orderingAnswersSchema,
  releasedKernelReviewSchema,
} from '@tutor/contract';
import { Lightbulb, LoaderCircle } from 'lucide-react';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { z } from 'zod';
import { Button } from '@/components/ui/button';
import {
  KernelAiCompanionDock,
  useAiCompanionDisplayMode,
} from './KernelAiCompanionDock.js';
import { hasNonBlankNodeDelivery } from './KernelAttemptAnswerCard.js';
import {
  KernelCloudDraftBanners,
  KernelNodeFeedbackSection,
  KernelOrderingSelfReviewSection,
} from './KernelNodeFeedbackSection.js';
import {
  KernelSealedScratchpad,
  type useStudentSubmittedEvidence,
} from './KernelScratchpadPanel.js';
import { KernelSubmitConfirmDialog } from './KernelSubmitConfirmDialog.js';
import {
  formatOutcomeBadge,
  type OutcomeBadge,
  resolveCardClassNames,
  resolveSettledOutcomeBadge,
} from './kernel-attempt-formatters.js';
import type { KernelDraftJournalController } from './kernel-draft-journal.js';
import {
  kernelEvidenceSyncLedger,
  usePendingNodeConfirmRequest,
} from './kernel-evidence-sync-ledger.js';

type SpecNode = PublicRunSpec['nodes'][number];
type SpecNodeSlot = SpecNode['slots'][number];
type PublicItem = RunBootstrapData['publicItems'][number];
type PublicItemMap = ReadonlyMap<string, PublicItem>;
type SubmittedEvidenceEntry = NonNullable<
  ReturnType<typeof useStudentSubmittedEvidence>['evidence']
> extends ReadonlyMap<string, infer V>
  ? V
  : never;
type OrderingReference = z.infer<typeof orderingAnswersSchema>;
type ReviewMap = z.infer<typeof releasedKernelReviewSchema>;
type NodeReviewEntry = ReviewMap[string];
type SlotVerdictTarget = Extract<VerdictTarget, { scope: 'slot' }>;

export function QuestionAiDockContainer({
  open,
  inMaterialSplit,
  sideBySideScratch,
  reviewStripeClass,
  companion,
  children,
}: {
  readonly open: boolean;
  readonly inMaterialSplit: boolean;
  readonly sideBySideScratch: boolean;
  readonly reviewStripeClass: string;
  readonly companion: ReactNode;
  readonly children: ReactNode;
}) {
  const [companionDisplayMode] = useAiCompanionDisplayMode();
  const isDockedOpen = open && companionDisplayMode === 'docked';
  const dockClassName = resolveCardClassNames(
    inMaterialSplit,
    sideBySideScratch,
    isDockedOpen,
    reviewStripeClass,
  ).dock;
  return (
    <KernelAiCompanionDock
      open={open}
      mode={companionDisplayMode}
      className={dockClassName}
      companion={companion}
    >
      {children}
    </KernelAiCompanionDock>
  );
}

export interface ResolveNodeOutcomeBadgeInput {
  readonly nodeView: ProjectedNodeView;
  readonly readOnly: boolean;
  readonly answersReleased: boolean;
  readonly isBlindNode: boolean;
  readonly gradingPolicy: string | undefined;
  readonly reviewEntry?: NodeReviewEntry | undefined;
}

export function resolveNodeOutcomeBadge(
  input: ResolveNodeOutcomeBadgeInput,
): OutcomeBadge | null {
  const hasExplicitReviewOverride =
    Boolean(input.reviewEntry?.teacherMark) ||
    Boolean(input.reviewEntry?.selfReview) ||
    Boolean(input.reviewEntry?.selfReviewAllowed);
  if (input.readOnly || hasExplicitReviewOverride) {
    return resolveSettledOutcomeBadge({
      nodeView: input.nodeView,
      readOnly: true,
      answersReleased: input.readOnly ? input.answersReleased : true,
      isBlindNode: input.isBlindNode,
      gradingPolicy: input.gradingPolicy,
      reviewEntry: input.reviewEntry,
    });
  }
  const rawOutcome = input.nodeView.feedback?.verdictFields?.outcome;
  if (rawOutcome === undefined) return null;
  if (rawOutcome !== 'correct' && !hasNonBlankNodeDelivery(input.nodeView)) {
    return formatOutcomeBadge('unanswered');
  }
  return formatOutcomeBadge(rawOutcome);
}

export interface UseNodeSelfReviewStateOptions {
  readonly nodeId: NodeId;
  readonly rawReviewEntry: NodeReviewEntry | undefined;
  readonly externalError?: string | null | undefined;
  readonly onSaveOrderingReview: (
    nodeId: NodeId,
    target: SlotVerdictTarget,
    revision: number,
    outcome: 'correct' | 'incorrect',
  ) => Promise<void>;
  readonly onResetOrderingReview?: (
    (
      nodeId: NodeId,
      target: SlotVerdictTarget,
      revision: number,
    ) => Promise<void>
  ) | undefined;
}

export function useEffectiveNodeSelfReviewState({
  nodeId,
  rawReviewEntry,
  externalError,
  onSaveOrderingReview,
  onResetOrderingReview,
}: UseNodeSelfReviewStateOptions) {
  const [deferredRevision, setDeferredRevision] = useState<number | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const serverRevision = rawReviewEntry?.selfReview?.revision ?? null;

  useEffect(() => {
    setDeferredRevision(null);
    setLocalError(null);
  }, [nodeId]);

  useEffect(() => {
    if (deferredRevision !== null && serverRevision !== deferredRevision) {
      setDeferredRevision(null);
    }
  }, [deferredRevision, serverRevision]);

  const effectiveReviewEntry = useMemo<NodeReviewEntry | undefined>(() => {
    if (!rawReviewEntry) return undefined;
    if (
      deferredRevision !== null &&
      (rawReviewEntry.selfReview?.revision ?? 0) === deferredRevision
    ) {
      return {
        ...rawReviewEntry,
        selfReview: null,
      };
    }
    return rawReviewEntry;
  }, [deferredRevision, rawReviewEntry]);

  const handleSaveOrderingReview = useCallback(
    async (
      targetNodeId: NodeId,
      target: SlotVerdictTarget,
      displayRevision: number,
      outcome: 'correct' | 'incorrect',
    ) => {
      setLocalError(null);
      const expectedServerRevision =
        rawReviewEntry?.selfReview?.revision ?? displayRevision;
      try {
        await onSaveOrderingReview(
          targetNodeId,
          target,
          expectedServerRevision,
          outcome,
        );
        setDeferredRevision(null);
      } catch (err) {
        const message =
          err instanceof Error && err.message.trim()
            ? err.message
            : '自评保存失败，请稍后重试。';
        setLocalError(message);
        throw err;
      }
    },
    [onSaveOrderingReview, rawReviewEntry?.selfReview?.revision],
  );

  const handleResetOrderingReview = useCallback(
    async (
      targetNodeId: NodeId,
      target: SlotVerdictTarget,
      displayRevision: number,
    ) => {
      setLocalError(null);
      const currentRevision =
        rawReviewEntry?.selfReview?.revision ?? displayRevision;
      if (onResetOrderingReview) {
        try {
          await onResetOrderingReview(targetNodeId, target, currentRevision);
          setDeferredRevision(null);
        } catch (err) {
          const message =
            err instanceof Error && err.message.trim()
              ? err.message
              : '撤回自评失败，请稍后重试。';
          setLocalError(message);
          throw err;
        }
        return;
      }
      setDeferredRevision(currentRevision);
    },
    [onResetOrderingReview, rawReviewEntry?.selfReview?.revision],
  );

  return {
    effectiveReviewEntry,
    orderingErrorMessage: externalError?.trim() || localError,
    handleSaveOrderingReview,
    handleResetOrderingReview,
  };
}

function HintTriggerButton({
  remainingHints,
  isHintPending,
  onRequestHint,
}: {
  readonly remainingHints: number;
  readonly isHintPending: boolean;
  readonly onRequestHint: () => void;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      disabled={isHintPending}
      onClick={onRequestHint}
      className="min-h-11 pointer-coarse:min-h-11 w-fit gap-2 rounded-lg text-sm font-medium"
    >
      {isHintPending ? (
        <LoaderCircle aria-hidden className="size-4 animate-spin" />
      ) : (
        <Lightbulb aria-hidden className="size-4" />
      )}
      <span>
        {isHintPending ? '正在获取提示…' : `给我一点提示（剩余 ${remainingHints} 条）`}
      </span>
    </Button>
  );
}

function QuestionActionBar(p: {
  readonly readOnly: boolean;
  readonly showSubmitBar: boolean;
  readonly isLesson: boolean;
  readonly isBlankAnswer: boolean;
  readonly canWrite: boolean;
  readonly canAmendWithOpenAttempt: boolean;
  readonly canHint: boolean;
  readonly remainingHints: number;
  readonly isHintPending: boolean;
  readonly isSubmitPending: boolean;
  readonly onRequestHint: () => void;
  readonly onSubmit: () => void;
}) {
  if (p.readOnly) return null;
  if (!p.showSubmitBar) {
    if (!p.canHint) return null;
    return (
      <div className="flex items-center justify-start">
        <HintTriggerButton
          remainingHints={p.remainingHints}
          isHintPending={p.isHintPending}
          onRequestHint={p.onRequestHint}
        />
      </div>
    );
  }
  const showLessonRevealLabel = p.isLesson && p.isBlankAnswer && !p.canAmendWithOpenAttempt;
  const submitLabel = p.isSubmitPending
    ? showLessonRevealLabel
      ? '正在显示…'
      : '正在保存…'
    : p.canAmendWithOpenAttempt
      ? '保存修改'
      : showLessonRevealLabel
        ? '显示答案'
        : '提交本题';
  const caption = !p.canWrite
    ? '本题已锁定提交'
    : showLessonRevealLabel
      ? '可直接查看参考答案与详解，也可先作答再提交'
      : '支持随时修改重交，保存后自动同步本轮结果';
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-3">
      <span className="text-xs text-muted-foreground">{caption}</span>
      <div className="flex flex-wrap items-center gap-2">
        {p.canHint ? (
          <HintTriggerButton
            remainingHints={p.remainingHints}
            isHintPending={p.isHintPending}
            onRequestHint={p.onRequestHint}
          />
        ) : null}
        <button
          type="button"
          disabled={!p.canWrite || p.isSubmitPending}
          onClick={p.onSubmit}
          className="min-h-11 pointer-coarse:min-h-11 rounded-lg bg-primary px-4 text-xs font-semibold text-primary-foreground shadow-2xs transition-colors hover:bg-primary/90 disabled:opacity-50"
        >
          {submitLabel}
        </button>
      </div>
    </div>
  );
}

export interface KernelQuestionFeedbackMountProps {
  readonly idx: number;
  readonly nodeSpec: SpecNode;
  readonly nodeView: ProjectedNodeView;
  readonly view: ProjectedView;
  readonly primarySlot: SpecNodeSlot;
  readonly primaryItem: PublicItem | undefined;
  readonly publicItems: PublicItemMap;
  readonly readOnly: boolean;
  readonly isLesson?: boolean | undefined;
  readonly isBlankAnswer?: boolean | undefined;
  readonly answerRelease?: string | undefined;
  readonly localScope?: string | undefined;
  readonly client?: OwnClassKernelClient | undefined;
  readonly submittedInk?: { readonly driverId: string; readonly artifactId: string; readonly revision: number } | undefined;
  readonly showSubmitBar: boolean;
  readonly canWrite: boolean;
  readonly canAmendOpen: boolean;
  readonly canHint: boolean;
  readonly remainingHints: number;
  readonly showSealedScratch: boolean;
  readonly isHintPending: boolean;
  readonly isSubmitPending: boolean;
  readonly evidence: SubmittedEvidenceEntry | undefined;
  readonly hasSubmittedEvidenceError: boolean;
  readonly cloudDrafts: KernelDraftJournalController['cloudDrafts'];
  readonly orderingReference: OrderingReference | undefined;
  readonly effectiveReviewEntry: NodeReviewEntry | undefined;
  readonly outcomeBadge: OutcomeBadge | null;
  readonly pendingKeys: ReadonlySet<string>;
  readonly hideReviewSpoilers: boolean;
  readonly orderingErrorMessage: string | null | undefined;
  readonly onHideSpoilersChange: (hide: boolean) => void;
  readonly onSaveOrderingReview: (
    nodeId: NodeId,
    target: SlotVerdictTarget,
    revision: number,
    outcome: 'correct' | 'incorrect',
  ) => Promise<void>;
  readonly onResetOrderingReview: (
    nodeId: NodeId,
    target: SlotVerdictTarget,
    revision: number,
  ) => Promise<void>;
  readonly onRequestHint: () => void;
  readonly onSubmit: () => void;
}

export function KernelQuestionFeedbackMount(p: KernelQuestionFeedbackMountProps) {
  const feedbackContainerRef = useRef<HTMLDivElement>(null);
  const autoExpandedKeyRef = useRef<string | null>(null);
  const pendingNodeConfirm = usePendingNodeConfirmRequest();

  useLayoutEffect(() => {
    if (!p.isLesson || p.hideReviewSpoilers) return;
    const assets = p.nodeView.feedback?.assets;
    const hasSettledFeedback =
      p.nodeView.feedback?.verdictFields !== undefined ||
      Boolean(
        assets &&
          Object.keys(assets).some((k) => k !== 'hint' && !/^hint_\d+$/.test(k)),
      );
    if (!hasSettledFeedback) {
      autoExpandedKeyRef.current = null;
      return;
    }
    if (autoExpandedKeyRef.current === p.nodeSpec.nodeId) return;
    const root = feedbackContainerRef.current;
    if (!root) return;
    const foldButton = Array.from(
      root.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]'),
    ).find((btn) => btn.textContent?.includes('查看详解'));
    if (foldButton) {
      autoExpandedKeyRef.current = p.nodeSpec.nodeId;
      foldButton.click();
    }
  }, [p.hideReviewSpoilers, p.isLesson, p.nodeSpec.nodeId, p.nodeView.feedback]);

  const shouldRenderFallbackConfirmPortal =
    !kernelEvidenceSyncLedger.hasBottomBarClaim() &&
    pendingNodeConfirm?.triggerNodeId === p.nodeSpec.nodeId;

  const sealedScratchDoc =
    p.evidence?.scratchEvidence?.state === 'frozen'
      ? p.evidence.scratchEvidence.document
      : null;

  return (
    <>
      {p.evidence?.scratchEvidence &&
      p.evidence.scratchEvidence.state !== 'none' &&
      p.showSealedScratch ? (
        <KernelSealedScratchpad evidence={p.evidence.scratchEvidence} />
      ) : null}
      {p.evidence?.inkState === 'legacy_unverified' && !p.evidence.ink ? (
        <p role="status" className="text-xs text-muted-foreground">
          正式手写作答 · 历史原稿待核验
        </p>
      ) : null}
      {p.idx === 0 && p.hasSubmittedEvidenceError ? (
        <p role="status" className="text-xs text-muted-foreground">
          随交记录暂时无法读取。
        </p>
      ) : null}
      <KernelCloudDraftBanners
        nodeId={p.nodeSpec.nodeId}
        readOnly={p.readOnly}
        cloudDrafts={p.cloudDrafts}
      />
      {!p.hideReviewSpoilers ? (
        <KernelOrderingSelfReviewSection
          nodeId={p.nodeSpec.nodeId}
          primarySlotId={p.primarySlot.slotId}
          primaryItem={p.primaryItem}
          nodeView={p.nodeView}
          reference={p.orderingReference}
          selfReview={p.effectiveReviewEntry}
          pendingKeys={p.pendingKeys}
          hideSpoilers={p.hideReviewSpoilers}
          errorMessage={p.orderingErrorMessage}
          onSaveOrderingReview={p.onSaveOrderingReview}
          onResetOrderingReview={p.onResetOrderingReview}
        />
      ) : null}
      <div ref={feedbackContainerRef} className="contents">
        <KernelNodeFeedbackSection
          nodeSpec={p.nodeSpec}
          nodeView={p.nodeView}
          primarySlot={p.primarySlot}
          primaryItem={p.primaryItem}
          publicItems={p.publicItems}
          outcomeBadge={p.outcomeBadge}
          reviewEntry={p.effectiveReviewEntry}
          view={p.view}
          effectiveDeadline={p.view.effectiveDeadline}
          deadlinePassed={p.view.deadlinePassed}
          answerRelease={p.answerRelease}
          localScope={p.localScope}
          client={p.client}
          sealedScratchDoc={sealedScratchDoc}
          submittedInk={p.submittedInk}
          onHideSpoilersChange={p.onHideSpoilersChange}
        />
      </div>
      <QuestionActionBar
        readOnly={p.readOnly}
        showSubmitBar={p.showSubmitBar}
        isLesson={Boolean(p.isLesson)}
        isBlankAnswer={Boolean(p.isBlankAnswer)}
        canWrite={p.canWrite}
        canAmendWithOpenAttempt={p.canAmendOpen}
        canHint={p.canHint}
        remainingHints={p.remainingHints}
        isHintPending={p.isHintPending}
        isSubmitPending={p.isSubmitPending}
        onRequestHint={p.onRequestHint}
        onSubmit={p.onSubmit}
      />
      {shouldRenderFallbackConfirmPortal && pendingNodeConfirm ? (
        <KernelSubmitConfirmDialog
          open
          unansweredQuestionNos={pendingNodeConfirm.unansweredQuestionNos}
          flaggedQuestionNos={pendingNodeConfirm.flaggedQuestionNos}
          unsyncedIssues={pendingNodeConfirm.unsyncedIssues}
          busy={pendingNodeConfirm.busy}
          retrying={pendingNodeConfirm.busy}
          offlineNotice={pendingNodeConfirm.offlineError}
          onCancel={pendingNodeConfirm.onCancel}
          onRetrySync={() => {
            void pendingNodeConfirm.onRetrySync();
          }}
          onConfirm={pendingNodeConfirm.onConfirmIgnore}
        />
      ) : null}
    </>
  );
}
