/**
 * 单题云端草稿冲突与异常横幅、排序/对照自评区与内核投影反馈对照卡：
 * - 单选/多选在已释放反馈时通过只读 OptionComparisonList (variant="student") 高亮正确项与本人错选；
 * - 挂载开放题公开量表 KernelRubricReviewSection、「原题重做订正」防剧透工作台与本地复盘卡片 PNG 导出。
 */
import type {
  DeliveryId, NodeId, ProjectedNodeView, SlotId, VerdictTarget,
} from '@learning-kernel/core';
import {
  optionIndexToLetter,
  type PublicRunSpec,
  parseQuestionSlotMeta,
  type RunBootstrapData,
} from '@ownclass/web-sdk';
import {
  formatQuestionAnswers,
  type orderingAnswersSchema,
  type PublicOption,
  type QuestionAnswers,
  questionAnswersSchema,
  type releasedKernelReviewSchema,
  rubricSchema,
} from '@tutor/contract';
import { Download, RotateCcw } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { z } from 'zod';
import { Button } from '@/components/ui/button';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import {
  OptionComparisonList,
  optionCorrectOf,
} from '@/features/question-display/views/choice-comparison';
import { OPEN_NODE_CORRECTION_EVENT } from '@/features/student/AttemptReviewFacts';
import { downloadQuestionReviewCardPng } from './export-question-review-card.js';
import {
  KernelCorrectionWorkspace,
  useKernelReviewWorkspaceContext,
} from './KernelCorrectionWorkspace.js';
import { KernelRubricReviewSection } from './KernelRubricReviewSection.js';
import {
  type FeedbackAnswerLabels,
  formatFeedbackAssetLabel,
  formatFeedbackAssetMarkdown,
  KERNEL_QUESTION_TYPE_LABELS,
  OPTION_CARD_TYPES,
  type OutcomeBadge,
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

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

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

function parseOptionIndexesFromValue(raw: unknown, optionCount: number): number[] {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 0 && raw < optionCount ? [raw] : [];
  }
  if (Array.isArray(raw)) {
    const out = new Set<number>();
    for (const item of raw) {
      for (const idx of parseOptionIndexesFromValue(item, optionCount)) out.add(idx);
    }
    return [...out].sort((a, b) => a - b);
  }
  if (typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parseOptionIndexesFromValue(parsed, optionCount);
    } catch {
      // 非 JSON 数组时继续按字母解析
    }
  }
  const letters = trimmed.toUpperCase().match(/[A-Z]/g) ?? [];
  const indexes = new Set<number>();
  for (const ch of letters) {
    const idx = ch.charCodeAt(0) - 65;
    if (idx >= 0 && idx < optionCount) indexes.add(idx);
  }
  return [...indexes].sort((a, b) => a - b);
}

export interface KernelNodeFeedbackSectionProps {
  readonly nodeSpec: SpecNode;
  readonly nodeView: ProjectedNodeView;
  readonly primarySlot: SpecNodeSlot;
  readonly primaryItem: PublicItem | undefined;
  readonly publicItems: PublicItemMap;
  readonly outcomeBadge: OutcomeBadge | null;
  readonly reviewEntry?: NodeReviewEntry | undefined;
}

export function KernelNodeFeedbackSection(p: KernelNodeFeedbackSectionProps) {
  const reviewCtx = useKernelReviewWorkspaceContext();
  const [correctionOpen, setCorrectionOpen] = useState(false);
  const [spoilerVisible, setSpoilerVisible] = useState(false);
  const [exportStatus, setExportStatus] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOpenRequest = (ev: Event) => {
      const detail: unknown = ev instanceof CustomEvent ? ev.detail : null;
      if (isPlainRecord(detail) && detail['nodeId'] === p.nodeSpec.nodeId) {
        setCorrectionOpen(true);
      }
    };
    window.addEventListener(OPEN_NODE_CORRECTION_EVENT, onOpenRequest);
    return () => window.removeEventListener(OPEN_NODE_CORRECTION_EVENT, onOpenRequest);
  }, [p.nodeSpec.nodeId]);

  const feedbackReleased = p.nodeView.feedback !== undefined;
  const teacherComment = p.reviewEntry?.teacherComment?.trim() || null;
  if (!feedbackReleased && !teacherComment) return null;

  const meta = parseQuestionSlotMeta(p.primaryItem);
  const payload = isPlainRecord(p.primaryItem?.publicPayload) ? p.primaryItem.publicPayload : null;
  const questionId = typeof payload?.['id'] === 'string' && payload['id'].trim() ? payload['id'] : p.nodeSpec.nodeId;
  const stemMd = typeof payload?.['stemMd'] === 'string' ? payload['stemMd'] : '';
  const parsedRubric = payload ? rubricSchema.safeParse(payload['rubric']) : null;

  const entries = feedbackReleased ? Object.entries(p.nodeView.feedback?.assets ?? {}) : [];
  const refEntry = entries.find(([key]) => REFERENCE_ASSET_KEYS.has(key));
  const otherEntries = entries.filter(([key]) => key !== refEntry?.[0] && !(teacherComment && key === 'teacherComment'));
  const hintEntryCount = otherEntries.filter(([key]) => /^hint_\d+$/.test(key)).length;
  const labels = buildFeedbackAnswerLabels(p.primaryItem, p.nodeSpec.materialRefs, p.publicItems);
  const deliveredPayload = resolvePrimaryDeliveredPayload(p.nodeView, p.primarySlot.slotId);
  const studentDisplay = formatStudentDisplay(deliveredPayload, labels);
  const referenceMarkdown = refEntry ? formatFeedbackAssetMarkdown(refEntry[1], labels) : null;

  const parsedAnswerResult = refEntry ? questionAnswersSchema.safeParse(refEntry[1]) : null;
  const parsedAnswers: QuestionAnswers | null =
    parsedAnswerResult && parsedAnswerResult.success ? parsedAnswerResult.data : null;

  const isChoiceOrMulti = OPTION_CARD_TYPES.has(meta.questionType) && meta.options.length > 0;
  const publicOptions: readonly PublicOption[] = meta.options.map((text, index) => ({
    index,
    key: optionIndexToLetter(index),
    text,
  }));
  const pickedIndexes =
    deliveredPayload?.kind === 'scalar'
      ? parseOptionIndexesFromValue(deliveredPayload.value, meta.options.length)
      : [];
  const schemaCorrectIndexes = optionCorrectOf(parsedAnswers);
  const correctIndexes =
    schemaCorrectIndexes.length > 0
      ? schemaCorrectIndexes
      : referenceMarkdown
        ? parseOptionIndexesFromValue(referenceMarkdown, meta.options.length)
        : [];

  const questionNo = reviewCtx?.questionNoByNodeId.get(p.nodeSpec.nodeId) ?? 1;
  const typeLabel = KERNEL_QUESTION_TYPE_LABELS[meta.questionType] || meta.questionType || '题目';
  const reviewFact = reviewCtx?.reviewFactByNodeId.get(p.nodeSpec.nodeId);
  const notebookQuestionKey = reviewFact?.questionKey ?? questionId;
  const hideOuterSpoilers = correctionOpen && !spoilerVisible;

  const solutionMarkdowns = otherEntries.map(([key, val]) => ({
    label: formatFeedbackAssetLabel(key, hintEntryCount),
    content: formatFeedbackAssetMarkdown(val),
  }));

  async function handleExportCard() {
    setExportStatus(null);
    const ok = await downloadQuestionReviewCardPng({
      questionNo,
      typeLabel,
      stemMd,
      studentAnswerText: studentDisplay,
      outcomeLabel: p.outcomeBadge?.label ?? null,
      referenceAnswerText: referenceMarkdown,
      correctionNoteText: reviewFact?.correction?.text ?? null,
    });
    setExportStatus(ok ? '复盘卡片已导出' : '当前环境暂不支持离线画布导出');
  }

  return (
    <div className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/65 p-4 text-xs leading-relaxed">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {p.outcomeBadge ? (
          <div className="flex items-center gap-2 font-semibold text-foreground">
            <span>判分结果：</span>
            <span className={`rounded-md border px-2 py-0.5 text-[11px] font-semibold ${p.outcomeBadge.tone}`}>{p.outcomeBadge.label}</span>
          </div>
        ) : <span />}

        {feedbackReleased ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {reviewCtx ? (
              <Button
                type="button"
                variant={correctionOpen ? 'secondary' : 'outline'}
                size="sm"
                aria-expanded={correctionOpen}
                onClick={() => {
                  const next = !correctionOpen;
                  setCorrectionOpen(next);
                  if (next) setSpoilerVisible(false);
                }}
                className="min-h-11 gap-1.5 text-xs"
              >
                <RotateCcw aria-hidden className="size-3.5" />
                <span>原题重做订正</span>
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void handleExportCard()}
              className="min-h-11 gap-1.5 text-xs"
            >
              <Download aria-hidden className="size-3.5" />
              <span>导出复盘卡片</span>
            </Button>
          </div>
        ) : null}
      </div>

      {exportStatus ? <p role="status" className="text-[11px] text-muted-foreground">{exportStatus}</p> : null}

      {teacherComment ? (
        <div className="space-y-1 rounded-lg border border-[var(--border-hairline)] bg-card px-3 py-2.5 text-foreground">
          <div className="text-[11px] font-semibold text-muted-foreground">教师评语</div>
          <div className="text-sm leading-relaxed"><RichMarkdown source={teacherComment} /></div>
        </div>
      ) : null}

      {feedbackReleased && isChoiceOrMulti && !hideOuterSpoilers ? (
        <div className="space-y-1.5 rounded-lg border border-[var(--border-hairline)] bg-card p-3 text-foreground">
          <div className="text-[11px] font-semibold text-muted-foreground">选项对照</div>
          <OptionComparisonList
            options={publicOptions}
            picked={pickedIndexes}
            correct={correctIndexes}
            variant="student"
            released
          />
        </div>
      ) : null}

      {feedbackReleased && refEntry && !hideOuterSpoilers ? (
        <div className="grid gap-2.5 sm:grid-cols-2">
          <div className="space-y-1 rounded-lg border border-[var(--border-hairline)] bg-card px-3 py-2.5 text-foreground">
            <div className="text-[11px] font-semibold text-muted-foreground">我的作答</div>
            <div className="text-sm font-medium leading-relaxed"><RichMarkdown source={studentDisplay} /></div>
          </div>
          <div className="space-y-1 rounded-lg border border-[var(--status-success-border)] bg-[var(--status-success-bg)]/55 px-3 py-2.5 text-foreground">
            <div className="text-[11px] font-semibold text-[var(--status-success-fg)]">{formatFeedbackAssetLabel(refEntry[0])}</div>
            <div className="text-sm font-medium leading-relaxed"><RichMarkdown source={referenceMarkdown ?? ''} /></div>
          </div>
        </div>
      ) : null}

      {feedbackReleased && !hideOuterSpoilers ? (
        otherEntries.map(([key, val]) => (
          <div key={key} className="space-y-1 rounded-lg border border-[var(--border-hairline)] bg-card px-3 py-2.5 text-foreground">
            <div className="text-[11px] font-semibold text-muted-foreground">{formatFeedbackAssetLabel(key, hintEntryCount)}</div>
            <div className="text-sm leading-relaxed"><RichMarkdown source={formatFeedbackAssetMarkdown(val)} /></div>
          </div>
        ))
      ) : null}

      {feedbackReleased && parsedRubric?.success && reviewCtx?.reviewAttemptId ? (
        <KernelRubricReviewSection
          attemptId={reviewCtx.reviewAttemptId}
          nodeId={p.nodeSpec.nodeId}
          questionId={p.nodeSpec.nodeId}
          rubric={parsedRubric.data}
          initialReview={reviewCtx.rubricByNodeId.get(p.nodeSpec.nodeId)}
          baseUrl={reviewCtx.baseUrl}
          onReviewUpdated={(rev) => reviewCtx.onRubricUpdated(p.nodeSpec.nodeId, rev)}
        />
      ) : null}

      {feedbackReleased && correctionOpen && reviewCtx ? (
        <KernelCorrectionWorkspace
          runId={reviewCtx.runId}
          nodeId={p.nodeSpec.nodeId}
          attemptId={reviewCtx.reviewAttemptId}
          questionId={notebookQuestionKey}
          questionNo={questionNo}
          stemMd={stemMd}
          meta={meta}
          releasedAnswers={parsedAnswers}
          fallbackAnswerText={referenceMarkdown}
          studentOriginalDisplay={studentDisplay}
          solutionMarkdowns={solutionMarkdowns}
          initialFact={reviewFact}
          spoilerVisible={spoilerVisible}
          onSpoilerVisibleChange={setSpoilerVisible}
          baseUrl={reviewCtx.baseUrl}
          onCorrectionSaved={reviewCtx.onCorrectionSaved}
        />
      ) : null}
    </div>
  );
}
