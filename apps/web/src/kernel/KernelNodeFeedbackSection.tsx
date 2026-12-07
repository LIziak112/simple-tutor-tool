/**
 * 单题云端草稿冲突与异常横幅、排序/对照自评区与内核投影反馈对照卡。
 */
import type {
  DeliveryId, NodeId, ProjectedNodeView, SlotId, VerdictTarget,
} from '@learning-kernel/core';
import type { PublicRunSpec, RunBootstrapData } from '@ownclass/web-sdk';
import {
  formatQuestionAnswers, type orderingAnswersSchema, type releasedKernelReviewSchema,
} from '@tutor/contract';
import type { z } from 'zod';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import {
  type FeedbackAnswerLabels, formatFeedbackAssetLabel, formatFeedbackAssetMarkdown, type OutcomeBadge,
} from './kernel-attempt-formatters.js';
import { readOrderingInput } from './OrderingSlotInput.js';
import { readMatchingInput } from './slot-input-renderers.js';
import type { useAnswerDrafts } from './use-answer-drafts.js';

type SpecNode = PublicRunSpec['nodes'][number];
type SpecNodeSlot = SpecNode['slots'][number];
type PublicItem = RunBootstrapData['publicItems'][number];
type PublicItemMap = ReadonlyMap<string, PublicItem>;
type CloudDraftController = ReturnType<typeof useAnswerDrafts>;
type CloudDraftRow = CloudDraftController['rows'][number];
type OrderingReference = z.infer<typeof orderingAnswersSchema>;
type ReleasedReviewMap = z.infer<typeof releasedKernelReviewSchema>;
type NodeReviewEntry = ReleasedReviewMap[string];

const REFERENCE_ASSET_KEYS = new Set(['answer', 'answers', 'correctAnswer', 'referenceAnswer']);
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

function CloudDraftRowCard({ row, cloudDrafts }: { readonly row: CloudDraftRow; readonly cloudDrafts: CloudDraftController }) {
  const canOverwriteCloud = row.slot.canSave && row.status !== 'locked';
  return (
    <div className="space-y-2 rounded-lg border border-[var(--border-hairline)] p-3 text-xs">
      <p role="status">{formatCloudRowStatusMessage(row)}</p>
      <div className="flex flex-wrap gap-2">
        {row.conflict ? (
          <>
            <button type="button" className={CLOUD_DRAFT_ACTION_BUTTON_CLASS} onClick={() => cloudDrafts.resolve(row, 'cloud')}>
              采用云端稿
            </button>
            {canOverwriteCloud ? (
              <button type="button" className={CLOUD_DRAFT_ACTION_BUTTON_CLASS} onClick={() => cloudDrafts.resolve(row, 'local')}>
                用本机稿覆盖云端
              </button>
            ) : null}
          </>
        ) : (
          <button type="button" className={CLOUD_DRAFT_ACTION_BUTTON_CLASS} onClick={() => void cloudDrafts.process(row)}>
            重试同步草稿
          </button>
        )}
      </div>
    </div>
  );
}

export function KernelCloudDraftBanners({
  nodeId, readOnly, cloudDrafts,
}: {
  readonly nodeId: NodeId; readonly readOnly: boolean; readonly cloudDrafts: CloudDraftController;
}) {
  if (readOnly) return null;
  const rows = cloudDrafts.rows.filter((row) => isActionableCloudRow(row, nodeId));
  if (rows.length === 0) return null;
  return <>{rows.map((row) => <CloudDraftRowCard key={row.slot.key} row={row} cloudDrafts={cloudDrafts} />)}</>;
}

export interface KernelOrderingSelfReviewProps {
  readonly nodeId: NodeId;
  readonly primarySlotId: SlotId;
  readonly primaryItem: PublicItem | undefined;
  readonly nodeView: ProjectedNodeView;
  readonly reference: OrderingReference | undefined;
  readonly selfReview: NodeReviewEntry | undefined;
  readonly pendingKeys: ReadonlySet<string>;
  readonly onSaveOrderingReview: (
    nodeId: NodeId, target: Extract<VerdictTarget, { scope: 'slot' }>, revision: number, outcome: 'correct' | 'incorrect'
  ) => Promise<void>;
}

function resolveLatestDeliveryId(nodeView: ProjectedNodeView): DeliveryId | undefined {
  return nodeView.attempts?.flatMap((attempt) => attempt.deliveries).at(-1)?.factId;
}

function formatOrderingReferenceMarkdown(
  reference: OrderingReference,
  items: NonNullable<ReturnType<typeof readOrderingInput>>['orderingItems']
): string {
  return formatQuestionAnswers(reference, {
    labels: { item: (id) => items?.find((c) => c.id === id)?.text ?? id },
  });
}

function resolveOrderingReviewModel(
  primaryItem: PublicItem | undefined,
  nodeView: ProjectedNodeView,
  reference: OrderingReference | undefined,
  selfReview: NodeReviewEntry | undefined
) {
  if (!selfReview) return null;
  const deliveredFactId = resolveLatestDeliveryId(nodeView);
  if (!deliveredFactId) return null;
  const ordering = readOrderingInput(primaryItem);
  const canRecord = Boolean(selfReview.selfReviewAllowed && nodeView.allowedCommands.includes('record_verdict'));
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
  const model = resolveOrderingReviewModel(props.primaryItem, props.nodeView, props.reference, props.selfReview);
  if (!model || !props.selfReview) return null;
  const isPending = props.pendingKeys.has(`ordering-self:${props.nodeId}`);
  const verdictStatus = props.selfReview.selfReview;

  return (
    <section
      aria-label={model.sectionLabel}
      className="space-y-2 rounded-xl border border-[var(--border-hairline)] p-4"
    >
      {model.referenceSequenceMarkdown !== null ? (
        <>
          <p className="font-medium">参考顺序</p>
          <RichMarkdown source={model.referenceSequenceMarkdown} />
        </>
      ) : !verdictStatus && model.canRecord ? (
        <p className="text-xs text-muted-foreground">请对照参考答案完成自评</p>
      ) : null}
      {verdictStatus ? <p role="status">已自评 {verdictStatus.verdict === 'correct' ? '正确' : '错误'}</p> : null}
      {model.canRecord ? (
        <div className="flex flex-wrap gap-2">
          {(['correct', 'incorrect'] as const).map((outcome) => (
            <button
              key={outcome}
              type="button"
              disabled={isPending}
              className="min-h-11 rounded-lg border border-[var(--border-control)] px-3 text-sm focus-visible:outline-2"
              onClick={() =>
                void props.onSaveOrderingReview(
                  props.nodeId,
                  { scope: 'slot', deliveryId: model.deliveredFactId, slotId: props.primarySlotId, unitId: `auto_${props.primarySlotId}` },
                  model.revision,
                  outcome
                )
              }
            >
              {outcome === 'correct' ? '自评正确' : '自评错误'}
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}

function buildFeedbackAnswerLabels(
  primaryItem: PublicItem | undefined, materialRefs: SpecNode['materialRefs'], publicItems: PublicItemMap
): NonNullable<FeedbackAnswerLabels> {
  const matching = readMatchingInput(primaryItem, materialRefs, publicItems);
  const orderingItems = readOrderingInput(primaryItem)?.orderingItems;
  return {
    slot: (id: string) => {
      const matched = matching?.slots.find((c) => c.id === id);
      return matched ? `第 ${matched.ordinal} 空` : id;
    },
    option: (id: string) => matching?.pool.options.find((c) => c.id === id)?.text ?? id,
    item: (id: string) => orderingItems?.find((c) => c.id === id)?.text ?? id,
  };
}

function resolvePrimaryDeliveredPayload(nodeView: ProjectedNodeView, primarySlotId: SlotId) {
  const entry = nodeView.attempts?.at(-1)?.deliveries.slice().reverse().flatMap((d) => d.entries).find((c) => c.slotId === primarySlotId);
  return entry?.payload.kind === 'reuse_delivery' ? entry.payload.frozenPayload : entry?.payload;
}

function formatStudentDisplay(payload: ReturnType<typeof resolvePrimaryDeliveredPayload>, labels: NonNullable<FeedbackAnswerLabels>): string {
  if (payload?.kind === 'scalar') return formatFeedbackAssetMarkdown(payload.value, labels).trim() || '未作答';
  return payload?.kind === 'artifact_ref' ? '手写作答' : '未作答';
}

export interface KernelNodeFeedbackSectionProps {
  readonly nodeSpec: SpecNode; readonly nodeView: ProjectedNodeView; readonly primarySlot: SpecNodeSlot;
  readonly primaryItem: PublicItem | undefined; readonly publicItems: PublicItemMap; readonly outcomeBadge: OutcomeBadge | null;
  readonly reviewEntry?: NodeReviewEntry | undefined;
}

export function KernelNodeFeedbackSection(p: KernelNodeFeedbackSectionProps) {
  const teacherComment = p.reviewEntry?.teacherComment?.trim() || null;
  if (!p.nodeView.feedback && !teacherComment) return null;
  const entries = Object.entries(p.nodeView.feedback?.assets ?? {});
  const refEntry = entries.find(([key]) => REFERENCE_ASSET_KEYS.has(key));
  const otherEntries = entries.filter(([key]) => key !== refEntry?.[0] && !(teacherComment && key === 'teacherComment'));
  const hintEntryCount = otherEntries.filter(([key]) => /^hint_\d+$/.test(key)).length;
  const labels = buildFeedbackAnswerLabels(p.primaryItem, p.nodeSpec.materialRefs, p.publicItems);
  const studentDisplay = formatStudentDisplay(resolvePrimaryDeliveredPayload(p.nodeView, p.primarySlot.slotId), labels);

  return (
    <div className="space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/65 p-4 text-xs leading-relaxed">
      {p.outcomeBadge ? (
        <div className="flex items-center gap-2 font-semibold text-foreground">
          <span>判分结果：</span>
          <span className={`rounded-md border px-2 py-0.5 text-[11px] font-semibold ${p.outcomeBadge.tone}`}>{p.outcomeBadge.label}</span>
        </div>
      ) : null}
      {teacherComment ? (
        <div className="space-y-1 rounded-lg border border-[var(--border-hairline)] bg-card px-3 py-2.5 text-foreground">
          <div className="text-[11px] font-semibold text-muted-foreground">教师评语</div>
          <div className="text-sm leading-relaxed"><RichMarkdown source={teacherComment} /></div>
        </div>
      ) : null}
      {refEntry ? (
        <div className="grid gap-2.5 sm:grid-cols-2">
          <div className="space-y-1 rounded-lg border border-[var(--border-hairline)] bg-card px-3 py-2.5 text-foreground">
            <div className="text-[11px] font-semibold text-muted-foreground">我的作答</div>
            <div className="text-sm font-medium leading-relaxed"><RichMarkdown source={studentDisplay} /></div>
          </div>
          <div className="space-y-1 rounded-lg border border-[var(--status-success-border)] bg-[var(--status-success-bg)]/55 px-3 py-2.5 text-foreground">
            <div className="text-[11px] font-semibold text-[var(--status-success-fg)]">{formatFeedbackAssetLabel(refEntry[0])}</div>
            <div className="text-sm font-medium leading-relaxed"><RichMarkdown source={formatFeedbackAssetMarkdown(refEntry[1], labels)} /></div>
          </div>
        </div>
      ) : null}
      {otherEntries.map(([key, val]) => (
        <div key={key} className="space-y-1 rounded-lg border border-[var(--border-hairline)] bg-card px-3 py-2.5 text-foreground">
          <div className="text-[11px] font-semibold text-muted-foreground">{formatFeedbackAssetLabel(key, hintEntryCount)}</div>
          <div className="text-sm leading-relaxed"><RichMarkdown source={formatFeedbackAssetMarkdown(val)} /></div>
        </div>
      ))}
    </div>
  );
}
