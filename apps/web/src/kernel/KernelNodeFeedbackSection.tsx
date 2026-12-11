/**
 * 单题云端草稿冲突与异常横幅、排序/对照自评区与去套娃复盘反馈区（1:1 对齐 V2 ResultQuestionCard）：
 * - 选择题正确项/错选项原位标绿/标红（不再重复渲染下方「选项对照」白框）；
 * - 去除厚重灰底套娃外框，采用 V2 平铺两栏「你的答案 / 参考答案」、左竖线老师评语与默认折叠 `SolutionFold`（`[查看详解]`）；
 * - 挂载开放题公开量表 `KernelRubricReviewSection`、「原题重做订正」防剧透工作台与本地复盘卡片 PNG 导出。
 */
import type {
  DeliveryId, NodeId, ProjectedNodeView, SlotId, VerdictTarget,
} from '@learning-kernel/core';
import {
  type PublicRunSpec,
  parseQuestionSlotMeta,
  type RunBootstrapData,
} from '@ownclass/web-sdk';
import {
  formatQuestionAnswers,
  type orderingAnswersSchema,
  type QuestionAnswers,
  questionAnswersSchema,
  type releasedKernelReviewSchema,
  rubricSchema,
  selectEffectiveNodeDelivery,
} from '@tutor/contract';
import { Download, PenLine, RotateCcw } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { z } from 'zod';
import { Button } from '@/components/ui/button';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { SolutionFold } from '@/features/question-display/SolutionFold';
import { optionCorrectOf } from '@/features/question-display/views/choice-comparison';
import { OPEN_NODE_CORRECTION_EVENT } from '@/features/student/AttemptReviewFacts';
import { downloadQuestionReviewCardPng } from './export-question-review-card.js';
import { hasNonBlankNodeDelivery } from './KernelAttemptAnswerCard.js';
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
  type OutcomeBadge,
} from './kernel-attempt-formatters.js';
import { readOrderingInput } from './OrderingSlotInput.js';
import {
  type ChoiceReviewComparisonMeta,
  readMatchingInput,
} from './slot-input-renderers.js';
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

function isHintAssetKey(key: string): boolean {
  return key === 'hint' || /^hint_\d+$/.test(key);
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
  return selectEffectiveNodeDelivery(nodeView)?.factId;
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
      className="space-y-2 border-t border-border pt-3 text-sm"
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
  const effective = selectEffectiveNodeDelivery(nodeView);
  const entry =
    effective?.entries.find((c) => c.slotId === primarySlotId) ??
    nodeView.attempts?.at(-1)?.deliveries.slice().reverse().flatMap((d) => d.entries).find((c) => c.slotId === primarySlotId);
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

/**
 * 计算单选/多选题原位选项绿/红高亮状态（仅在交卷只读态或单题判分已公布时启用）。
 */
export function resolveChoiceReviewComparison(
  nodeView: ProjectedNodeView,
  primarySlotId: SlotId,
  optionCount: number,
  readOnly: boolean,
): ChoiceReviewComparisonMeta | undefined {
  if (optionCount <= 0) return undefined;
  const hasVerdict = nodeView.feedback?.verdictFields !== undefined;
  if (!readOnly && !hasVerdict) return undefined;

  const deliveredPayload = resolvePrimaryDeliveredPayload(nodeView, primarySlotId);
  const pickedIndexes =
    deliveredPayload?.kind === 'scalar'
      ? parseOptionIndexesFromValue(deliveredPayload.value, optionCount)
      : [];

  const entries = nodeView.feedback ? Object.entries(nodeView.feedback.assets ?? {}) : [];
  const refEntry = entries.find(([key]) => REFERENCE_ASSET_KEYS.has(key));
  const released = hasVerdict || refEntry !== undefined;
  if (!released) {
    return { released: false, pickedIndexes, correctIndexes: [] };
  }

  const parsedAnswerResult = refEntry ? questionAnswersSchema.safeParse(refEntry[1]) : null;
  const parsedAnswers: QuestionAnswers | null =
    parsedAnswerResult && parsedAnswerResult.success ? parsedAnswerResult.data : null;
  const schemaCorrect = optionCorrectOf(parsedAnswers);
  const rawRefMd = refEntry ? formatFeedbackAssetMarkdown(refEntry[1]) : null;
  const parsedCorrect =
    schemaCorrect.length > 0
      ? schemaCorrect
      : rawRefMd
        ? parseOptionIndexesFromValue(rawRefMd, optionCount)
        : [];
  const correctIndexes =
    parsedCorrect.length > 0
      ? parsedCorrect
      : nodeView.feedback?.verdictFields?.outcome === 'correct'
        ? pickedIndexes
        : [];

  return { released: true, pickedIndexes, correctIndexes };
}

export interface KernelNodeFeedbackSectionProps {
  readonly nodeSpec: SpecNode;
  readonly nodeView: ProjectedNodeView;
  readonly primarySlot: SpecNodeSlot;
  readonly primaryItem: PublicItem | undefined;
  readonly publicItems: PublicItemMap;
  readonly outcomeBadge: OutcomeBadge | null;
  readonly reviewEntry?: NodeReviewEntry | undefined;
  readonly onHideSpoilersChange?: ((hide: boolean) => void) | undefined;
}

export function KernelNodeFeedbackSection(p: KernelNodeFeedbackSectionProps) {
  const reviewCtx = useKernelReviewWorkspaceContext();
  const [correctionOpen, setCorrectionOpen] = useState(false);
  const [spoilerVisible, setSpoilerVisible] = useState(false);
  const [exportStatus, setExportStatus] = useState<string | null>(null);

  const hideOuterSpoilers = correctionOpen && !spoilerVisible;

  useEffect(() => {
    p.onHideSpoilersChange?.(hideOuterSpoilers);
  }, [hideOuterSpoilers, p.onHideSpoilersChange]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOpenRequest = (ev: Event) => {
      const detail: unknown = ev instanceof CustomEvent ? ev.detail : null;
      if (isPlainRecord(detail) && detail['nodeId'] === p.nodeSpec.nodeId) {
        setCorrectionOpen(true);
        setSpoilerVisible(false);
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
  const hintEntries = otherEntries.filter(([key]) => isHintAssetKey(key));
  const explanationEntries = otherEntries.filter(([key]) => !isHintAssetKey(key));
  const hintEntryCount = hintEntries.length;

  const labels = buildFeedbackAnswerLabels(p.primaryItem, p.nodeSpec.materialRefs, p.publicItems);
  const deliveredPayload = resolvePrimaryDeliveredPayload(p.nodeView, p.primarySlot.slotId);
  const studentDisplay = formatStudentDisplay(deliveredPayload, labels);
  const referenceMarkdown = refEntry ? formatFeedbackAssetMarkdown(refEntry[1], labels) : null;

  const parsedAnswerResult = refEntry ? questionAnswersSchema.safeParse(refEntry[1]) : null;
  const parsedAnswers: QuestionAnswers | null =
    parsedAnswerResult && parsedAnswerResult.success ? parsedAnswerResult.data : null;

  const questionNo = reviewCtx?.questionNoByNodeId.get(p.nodeSpec.nodeId) ?? 1;
  const typeLabel = KERNEL_QUESTION_TYPE_LABELS[meta.questionType] || meta.questionType || '题目';
  const reviewFact = reviewCtx?.reviewFactByNodeId.get(p.nodeSpec.nodeId);
  const notebookQuestionKey = reviewFact?.questionKey ?? questionId;
  const hasEffectiveAnswer = hasNonBlankNodeDelivery(p.nodeView);
  const canSaveCorrectionNote =
    hasEffectiveAnswer &&
    (reviewFact
      ? (reviewFact.canCorrect || (reviewFact.stemMd === '' && (reviewCtx?.answersReleased ?? feedbackReleased)))
      : (reviewCtx?.answersReleased ?? feedbackReleased));

  const solutionMarkdowns = otherEntries.map(([key, val]) => ({
    label: formatFeedbackAssetLabel(key, hintEntryCount),
    content: formatFeedbackAssetMarkdown(val),
  }));
  const combinedSolutionMd =
    explanationEntries
      .map(([, val]) => formatFeedbackAssetMarkdown(val).trim())
      .filter(Boolean)
      .join('\n\n') || null;

  const hasVerdictOrReadOnly =
    Boolean(reviewCtx?.readOnly) ||
    p.nodeView.feedback?.verdictFields !== undefined ||
    refEntry !== undefined ||
    explanationEntries.length > 0;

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

  const reviewActionButtons = feedbackReleased && hasVerdictOrReadOnly ? (
    <>
      {reviewCtx ? (
        <Button
          type="button"
          variant={correctionOpen ? 'secondary' : 'outline'}
          aria-expanded={correctionOpen}
          onClick={() => {
            const next = !correctionOpen;
            setCorrectionOpen(next);
            if (next) setSpoilerVisible(false);
          }}
          className="min-h-11 gap-1.5"
        >
          <RotateCcw aria-hidden className="size-4" />
          <span>原题重做订正</span>
        </Button>
      ) : null}
      <Button
        type="button"
        variant="outline"
        onClick={() => void handleExportCard()}
        className="min-h-11 gap-1.5"
      >
        <Download aria-hidden className="size-4" />
        <span>导出复盘卡片</span>
      </Button>
    </>
  ) : null;

  return (
    <div className="space-y-3 pt-1 text-sm leading-relaxed">
      {feedbackReleased && refEntry && !hideOuterSpoilers ? (
        <div className="grid min-w-0 gap-3 border-t border-border pt-3 text-sm sm:grid-cols-2 sm:gap-6">
          <div className="min-w-0">
            <p className="mb-1 text-muted-foreground">你的答案：</p>
            <div className="break-words font-medium text-foreground [overflow-wrap:anywhere]">
              <RichMarkdown source={studentDisplay} className="[&_p]:my-0" />
            </div>
          </div>
          <div className="min-w-0">
            <p className="mb-1 text-muted-foreground">{formatFeedbackAssetLabel(refEntry[0])}：</p>
            <div className="break-words font-medium text-foreground [overflow-wrap:anywhere]">
              <RichMarkdown source={referenceMarkdown ?? ''} className="[&_p]:my-0" />
            </div>
          </div>
        </div>
      ) : null}

      {teacherComment ? (
        <div className="flex flex-col gap-1 border-l-2 border-sky-500 pl-3">
          <p className="flex items-center gap-1.5 text-sm font-medium text-sky-800 dark:text-sky-300">
            <PenLine aria-hidden className="size-4 shrink-0" />
            <span>教师评语</span>
          </p>
          <div className="break-words text-sm text-foreground [overflow-wrap:anywhere]">
            <RichMarkdown source={teacherComment} className="[&_p]:my-0" />
          </div>
        </div>
      ) : null}

      {feedbackReleased && !hideOuterSpoilers && hintEntries.length > 0 ? (
        <div className="space-y-2 border-t border-border pt-3">
          {hintEntries.map(([key, val]) => (
            <div key={key} className="space-y-1 border-l-2 border-amber-400/80 pl-3">
              <div className="text-xs font-medium text-muted-foreground">
                {formatFeedbackAssetLabel(key, hintEntryCount)}
              </div>
              <div className="text-sm text-foreground">
                <RichMarkdown source={formatFeedbackAssetMarkdown(val)} />
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {feedbackReleased && hasVerdictOrReadOnly ? (
        !hideOuterSpoilers ? (
          <SolutionFold
            enabled={feedbackReleased}
            solutionMd={combinedSolutionMd}
            renderLayout={(solutionTrigger, solutionContent) => (
              <div className="space-y-2.5 border-t border-border pt-3">
                <div className="flex flex-wrap items-center gap-2">
                  {solutionTrigger}
                  {reviewActionButtons}
                </div>
                {solutionContent}
              </div>
            )}
          />
        ) : (
          <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
            {reviewActionButtons}
          </div>
        )
      ) : null}

      {exportStatus ? (
        <p role="status" className="text-xs text-muted-foreground">
          {exportStatus}
        </p>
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
          canSaveCorrectionNote={canSaveCorrectionNote}
          spoilerVisible={spoilerVisible}
          onSpoilerVisibleChange={setSpoilerVisible}
          baseUrl={reviewCtx.baseUrl}
          onCorrectionSaved={reviewCtx.onCorrectionSaved}
        />
      ) : null}
    </div>
  );
}
