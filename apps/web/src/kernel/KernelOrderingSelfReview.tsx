/**
 * Cohesive cloud draft conflict banners and ordering / reference self-review controls.
 */
import type {
  DeliveryId,
  NodeId,
  ProjectedNodeView,
  SlotId,
  VerdictTarget,
} from '@learning-kernel/core';
import type { RunBootstrapData } from '@ownclass/web-sdk';
import {
  formatQuestionAnswers,
  type orderingAnswersSchema,
  type releasedKernelReviewSchema,
  selectEffectiveNodeDelivery,
} from '@tutor/contract';
import { useState } from 'react';
import type { z } from 'zod';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { REFERENCE_ANSWER_DISCLAIMER } from './kernel-attempt-formatters.js';
import { readOrderingInput } from './OrderingSlotInput.js';
import type { useAnswerDrafts } from './use-answer-drafts.js';

type PublicItem = RunBootstrapData['publicItems'][number];
type CloudDraftController = ReturnType<typeof useAnswerDrafts>;
type CloudDraftRow = CloudDraftController['rows'][number];
type OrderingReference = z.infer<typeof orderingAnswersSchema>;
type ReleasedReviewMap = z.infer<typeof releasedKernelReviewSchema>;
type NodeReviewEntry = ReleasedReviewMap[string];

const CLOUD_DRAFT_ACTION_BUTTON_CLASS =
  'min-h-9 max-md:min-h-11 pointer-coarse:min-h-11 rounded-lg border border-[var(--border-control)] bg-card px-3 font-medium transition-colors hover:bg-[var(--surface-hover)]';

function isActionableCloudRow(row: CloudDraftRow, nodeId: NodeId): boolean {
  if (row.slot.nodeId !== nodeId) return false;
  return Boolean(row.conflict || row.status === 'error' || row.status === 'locked');
}

function formatCloudRowStatusMessage(row: CloudDraftRow): string {
  if (row.status === 'locked') return '云端草稿已锁定，可恢复截止前保存的版本。';
  if (row.conflict) return '其他窗口已更新云端草稿，本机改动仍保留。';
  return '云端草稿同步失败，本机仍保留改动。';
}

function CloudDraftRowCard({
  row,
  cloudDrafts,
}: {
  readonly row: CloudDraftRow;
  readonly cloudDrafts: CloudDraftController;
}) {
  const canOverwriteCloud = row.slot.canSave && row.status !== 'locked';
  return (
    <div className="space-y-2 rounded-lg border border-[var(--border-hairline)] p-3 text-xs">
      <p role="status">{formatCloudRowStatusMessage(row)}</p>
      <div className="flex flex-wrap gap-2">
        {row.conflict ? (
          <>
            <button
              type="button"
              className={CLOUD_DRAFT_ACTION_BUTTON_CLASS}
              onClick={() => cloudDrafts.resolve(row, 'cloud')}
            >
              采用云端稿
            </button>
            {canOverwriteCloud ? (
              <button
                type="button"
                className={CLOUD_DRAFT_ACTION_BUTTON_CLASS}
                onClick={() => cloudDrafts.resolve(row, 'local')}
              >
                用本机稿覆盖云端
              </button>
            ) : null}
          </>
        ) : (
          <button
            type="button"
            className={CLOUD_DRAFT_ACTION_BUTTON_CLASS}
            onClick={() => void cloudDrafts.process(row)}
          >
            重试同步草稿
          </button>
        )}
      </div>
    </div>
  );
}

export function KernelCloudDraftBanners({
  nodeId,
  readOnly,
  cloudDrafts,
}: {
  readonly nodeId: NodeId;
  readonly readOnly: boolean;
  readonly cloudDrafts: CloudDraftController;
}) {
  if (readOnly) return null;
  const rows = cloudDrafts.rows.filter((row) => isActionableCloudRow(row, nodeId));
  if (rows.length === 0) return null;
  return (
    <>
      {rows.map((row) => (
        <CloudDraftRowCard key={row.slot.key} row={row} cloudDrafts={cloudDrafts} />
      ))}
    </>
  );
}

export interface KernelOrderingSelfReviewProps {
  readonly nodeId: NodeId;
  readonly primarySlotId: SlotId;
  readonly primaryItem: PublicItem | undefined;
  readonly nodeView: ProjectedNodeView;
  readonly reference: OrderingReference | undefined;
  readonly selfReview: NodeReviewEntry | undefined;
  readonly pendingKeys: ReadonlySet<string>;
  readonly hideSpoilers?: boolean | undefined;
  readonly errorMessage?: string | null | undefined;
  readonly onSaveOrderingReview: (
    nodeId: NodeId,
    target: Extract<VerdictTarget, { scope: 'slot' }>,
    revision: number,
    outcome: 'correct' | 'incorrect',
  ) => Promise<void>;
  readonly onResetOrderingReview?: (
    (
      nodeId: NodeId,
      target: Extract<VerdictTarget, { scope: 'slot' }>,
      revision: number,
    ) => Promise<void>
  ) | undefined;
}

function resolveLatestDeliveryId(nodeView: ProjectedNodeView): DeliveryId | undefined {
  return selectEffectiveNodeDelivery(nodeView)?.factId;
}

export function formatOrderingItemText(
  id: string,
  items: NonNullable<ReturnType<typeof readOrderingInput>>['orderingItems'],
  annotateFixed: boolean,
): string {
  const matched = items?.find((c) => c.id === id);
  if (!matched) return id;
  return annotateFixed && matched.fixedPosition !== null
    ? `${matched.text}（已固定）`
    : matched.text;
}

export function formatOrderingReferenceMarkdown(
  reference: OrderingReference,
  items: NonNullable<ReturnType<typeof readOrderingInput>>['orderingItems'],
): string {
  return formatQuestionAnswers(reference, {
    labels: { item: (id) => formatOrderingItemText(id, items, true) },
  });
}

function resolveOrderingReviewModel(
  primaryItem: PublicItem | undefined,
  nodeView: ProjectedNodeView,
  reference: OrderingReference | undefined,
  selfReview: NodeReviewEntry | undefined,
) {
  if (!selfReview) return null;
  const deliveredFactId = resolveLatestDeliveryId(nodeView);
  if (!deliveredFactId) return null;
  const ordering = readOrderingInput(primaryItem);
  const canRecord = Boolean(
    selfReview.selfReviewAllowed && nodeView.allowedCommands.includes('record_verdict'),
  );
  const revision = selfReview.selfReview ? selfReview.selfReview.revision : 0;
  if (ordering) {
    if (!reference) return null;
    return {
      sectionLabel: '排序自评',
      referenceSequenceMarkdown: formatOrderingReferenceMarkdown(reference, ordering.orderingItems),
      deliveredFactId,
      canRecord,
      revision,
    };
  }
  if (!canRecord && selfReview.selfReview === null) return null;
  return {
    sectionLabel: '对照自评',
    referenceSequenceMarkdown: null,
    deliveredFactId,
    canRecord,
    revision,
  };
}

export function KernelOrderingSelfReviewSection(props: KernelOrderingSelfReviewProps) {
  const [inlineError, setInlineError] = useState<string | null>(null);
  if (props.hideSpoilers) return null;

  const model = resolveOrderingReviewModel(
    props.primaryItem,
    props.nodeView,
    props.reference,
    props.selfReview,
  );
  if (!model || !props.selfReview) return null;
  const isPending = props.pendingKeys.has(`ordering-self:${props.nodeId}`);
  const verdictStatus = props.selfReview.selfReview;
  const effectiveError = props.errorMessage?.trim() || inlineError;
  const target: Extract<VerdictTarget, { scope: 'slot' }> = {
    scope: 'slot',
    deliveryId: model.deliveredFactId,
    slotId: props.primarySlotId,
    unitId: `auto_${props.primarySlotId}`,
  };

  async function handleSelectOutcome(outcome: 'correct' | 'incorrect') {
    setInlineError(null);
    try {
      await props.onSaveOrderingReview(props.nodeId, target, model!.revision, outcome);
    } catch (err) {
      setInlineError(
        err instanceof Error && err.message.trim()
          ? err.message
          : '自评保存失败，请稍后重试。',
      );
    }
  }

  async function handleResetOutcome() {
    if (!props.onResetOrderingReview) return;
    setInlineError(null);
    try {
      await props.onResetOrderingReview(props.nodeId, target, model!.revision);
    } catch (err) {
      setInlineError(
        err instanceof Error && err.message.trim()
          ? err.message
          : '撤回自评失败，请稍后重试。',
      );
    }
  }

  return (
    <section
      aria-label={model.sectionLabel}
      data-slot="node-feedback-spoiler"
      data-ai-capture-exclude="true"
      className="space-y-2 border-t border-border pt-3 text-sm"
    >
      {model.referenceSequenceMarkdown !== null ? (
        <>
          <p className="font-medium">参考顺序</p>
          <RichMarkdown source={model.referenceSequenceMarkdown} />
          <p className="text-xs text-muted-foreground">{REFERENCE_ANSWER_DISCLAIMER}</p>
        </>
      ) : !verdictStatus && model.canRecord ? (
        <p className="text-xs text-muted-foreground">请对照参考答案完成自评</p>
      ) : null}
      {verdictStatus ? (
        <p role="status">已自评 {verdictStatus.verdict === 'correct' ? '正确' : '错误'}</p>
      ) : null}
      {model.canRecord ? (
        <div className="flex flex-wrap gap-2">
          {(['correct', 'incorrect'] as const).map((outcome) => {
            const isActive =
              verdictStatus !== null &&
              (outcome === 'correct'
                ? verdictStatus.verdict === 'correct'
                : verdictStatus.verdict === 'wrong');
            const activeTone =
              outcome === 'correct'
                ? 'border-emerald-500 bg-emerald-500/12 font-semibold text-emerald-800 dark:text-emerald-300'
                : 'border-rose-500 bg-rose-500/12 font-semibold text-rose-800 dark:text-rose-300';
            return (
              <button
                key={outcome}
                type="button"
                aria-pressed={isActive}
                disabled={isPending}
                className={`min-h-11 pointer-coarse:min-h-11 rounded-lg border px-3 text-sm transition-colors focus-visible:outline-2 disabled:opacity-50 ${
                  isActive
                    ? activeTone
                    : 'border-[var(--border-control)] bg-card text-foreground hover:bg-[var(--surface-hover)]'
                }`}
                onClick={() => void handleSelectOutcome(outcome)}
              >
                {outcome === 'correct' ? '自评正确' : '自评错误'}
              </button>
            );
          })}
          {props.onResetOrderingReview ? (
            <button
              type="button"
              aria-pressed={verdictStatus === null}
              disabled={isPending || verdictStatus === null}
              className={`min-h-11 pointer-coarse:min-h-11 rounded-lg border px-3 text-sm transition-colors focus-visible:outline-2 disabled:opacity-50 ${
                verdictStatus === null
                  ? 'border-primary bg-[var(--surface-selected)] font-medium text-primary'
                  : 'border-[var(--border-control)] bg-card text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
              }`}
              onClick={() => void handleResetOutcome()}
            >
              暂不判断
            </button>
          ) : null}
        </div>
      ) : null}
      {effectiveError ? (
        <p role="alert" className="text-xs font-medium text-destructive">
          {effectiveError}
        </p>
      ) : null}
    </section>
  );
}
