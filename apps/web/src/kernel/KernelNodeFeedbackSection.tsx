/**
 * 单题去套娃复盘反馈区（1:1 对齐 V2 ResultQuestionCard）：
 * - 多空填空题按「第 1 空、第 2 空…」逐空对齐展示（完整保留单空内的中文逗号/分号与裸 LaTeX 数学渲染）；
 * - 未公布/无参考答案三态非剧透提示（截止后公布 / 受限暂不展示 / 暂无参考答案）与参考答案免责声明；
 * - 开放题复盘字数统计、`variantsMd` 多参考表达、公开量表、`原题重做订正`、「题目笔记本」直达链接与多页 PNG 导出/剪贴板复制。
 */
import type { ProjectedNodeView, ProjectedView, SlotId } from '@learning-kernel/core';
import {
  type OwnClassKernelClient, type PublicRunSpec, parseQuestionSlotMeta, type RunBootstrapData,
} from '@ownclass/web-sdk';
import {
  countResponseWords, type NoteDoc, type QuestionAnswers, questionAnswersSchema,
  type releasedKernelReviewSchema, rubricSchema, selectEffectiveNodeDelivery,
} from '@tutor/contract';
import { Copy, Download, NotebookPen, PenLine, RotateCcw } from 'lucide-react';
import { useContext, useEffect, useState } from 'react';
import { Link, UNSAFE_LocationContext, useInRouterContext } from 'react-router';
import type { z } from 'zod';
import { Button } from '@/components/ui/button';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { QuestionDslContext, resolveQuestionDslVersion } from '@/features/question-display/question-render-context';
import { SolutionFold } from '@/features/question-display/SolutionFold';
import { optionCorrectOf } from '@/features/question-display/views/choice-comparison';
import { useOptionalPortalRuntime } from '@/features/runtime/portal-runtime';
import { OPEN_NODE_CORRECTION_EVENT } from '@/features/student/AttemptReviewFacts';
import {
  buildNotebookReturnToPath, sanitizeResultReviewScope, useOptionalResultReviewLocation,
} from '@/features/student/result-review-location-store';
import { stripDuplicateTrailingChoiceOptions } from './choice-stem-dedup.js';
import {
  buildStructuredReviewCardOptions, copyQuestionReviewCardPngToClipboard,
  downloadQuestionReviewCardPages, formatCopyReviewCardStatus, type QuestionReviewCardInput,
} from './export-question-review-card.js';
import { hasNonBlankNodeDelivery } from './KernelAttemptAnswerCard.js';
import { KernelCorrectionWorkspace, useKernelReviewWorkspaceContext } from './KernelCorrectionWorkspace.js';
import {
  formatOrderingItemText, formatOrderingReferenceMarkdown, KernelCloudDraftBanners,
  type KernelOrderingSelfReviewProps, KernelOrderingSelfReviewSection,
} from './KernelOrderingSelfReview.js';
import { KernelRubricReviewSection } from './KernelRubricReviewSection.js';
import {
  buildStructuredFillComparison, type FeedbackAnswerLabels, formatFeedbackAssetLabel,
  formatFeedbackAssetMarkdown, KERNEL_QUESTION_TYPE_LABELS, OPTION_CARD_TYPES,
  type OutcomeBadge, REFERENCE_ANSWER_DISCLAIMER, resolveFeedbackReleaseNotice, unwrapLegacyAnswerValue,
} from './kernel-attempt-formatters.js';
import { readOrderingInput } from './OrderingSlotInput.js';
import { type ChoiceReviewComparisonMeta, readMatchingInput } from './slot-input-renderers.js';

export {
  formatOrderingReferenceMarkdown,
  KernelCloudDraftBanners,
  type KernelOrderingSelfReviewProps,
  KernelOrderingSelfReviewSection,
};

type SpecNode = PublicRunSpec['nodes'][number];
type SpecNodeSlot = SpecNode['slots'][number];
type PublicItem = RunBootstrapData['publicItems'][number];
type PublicItemMap = ReadonlyMap<string, PublicItem>;
type ReleasedReviewMap = z.infer<typeof releasedKernelReviewSchema>;
type NodeReviewEntry = ReleasedReviewMap[string];

const REFERENCE_ASSET_KEYS = new Set(['answer', 'answers', 'correctAnswer', 'referenceAnswer']);

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isHintAssetKey(key: string): boolean {
  return key === 'hint' || /^hint_\d+$/.test(key);
}

function useSafeCurrentPathAndSearch(): string {
  const locCtx = useContext(UNSAFE_LocationContext);
  if (locCtx) return `${locCtx.location.pathname}${locCtx.location.search}` || '/';
  return typeof window !== 'undefined' ? (`${window.location.pathname}${window.location.search}` || '/') : '/';
}

function parseQuestionAnswersValue(raw: unknown): QuestionAnswers | null {
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{')) return null;
    try { candidate = JSON.parse(trimmed); } catch { return null; }
  }
  const parsed = questionAnswersSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function buildFeedbackAnswerLabels(
  primaryItem: PublicItem | undefined,
  materialRefs: SpecNode['materialRefs'],
  publicItems: PublicItemMap,
  annotateFixedOrdering = false,
): NonNullable<FeedbackAnswerLabels> {
  const matching = readMatchingInput(primaryItem, materialRefs, publicItems);
  const orderingItems = readOrderingInput(primaryItem)?.orderingItems;
  return {
    slot: (id: string) => {
      const matched = matching?.slots.find((c) => c.id === id);
      return matched ? `第 ${matched.ordinal} 空` : id;
    },
    option: (id: string) => matching?.pool.options.find((c) => c.id === id)?.text ?? id,
    item: (id: string) => formatOrderingItemText(id, orderingItems, annotateFixedOrdering),
  };
}

function resolvePrimaryDeliveredPayload(nodeView: ProjectedNodeView, primarySlotId: SlotId) {
  const effective = selectEffectiveNodeDelivery(nodeView);
  const entry =
    effective?.entries.find((c) => c.slotId === primarySlotId) ??
    nodeView.attempts?.at(-1)?.deliveries.slice().reverse().flatMap((d) => d.entries).find((c) => c.slotId === primarySlotId);
  return entry?.payload.kind === 'reuse_delivery' ? entry.payload.frozenPayload : entry?.payload;
}

function formatStudentDisplay(
  payload: ReturnType<typeof resolvePrimaryDeliveredPayload>,
  labels: NonNullable<FeedbackAnswerLabels>,
): string {
  if (payload?.kind === 'scalar') return formatFeedbackAssetMarkdown(payload.value, labels).trim() || '未作答';
  return payload?.kind === 'artifact_ref' ? '手写作答' : '未作答';
}

function parseOptionIndexesFromValue(raw: unknown, optionCount: number): number[] {
  if (typeof raw === 'number') return Number.isInteger(raw) && raw >= 0 && raw < optionCount ? [raw] : [];
  if (Array.isArray(raw)) {
    const out = new Set<number>();
    for (const item of raw) for (const idx of parseOptionIndexesFromValue(item, optionCount)) out.add(idx);
    return [...out].sort((a, b) => a - b);
  }
  if (typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parseOptionIndexesFromValue(parsed, optionCount);
    } catch { /* 非 JSON 数组时继续按字母解析 */ }
  }
  const indexes = new Set<number>();
  for (const ch of trimmed.toUpperCase().match(/[A-Z]/g) ?? []) {
    const idx = ch.charCodeAt(0) - 65;
    if (idx >= 0 && idx < optionCount) indexes.add(idx);
  }
  return [...indexes].sort((a, b) => a - b);
}

/** 计算单选/多选题原位选项绿/红高亮状态（仅在交卷只读态或单题判分已公布时启用）。 */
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
    deliveredPayload?.kind === 'scalar' ? parseOptionIndexesFromValue(deliveredPayload.value, optionCount) : [];

  const entries = nodeView.feedback ? Object.entries(nodeView.feedback.assets ?? {}) : [];
  const refEntry = entries.find(([key]) => REFERENCE_ASSET_KEYS.has(key));
  if (!hasVerdict && refEntry === undefined) return { released: false, pickedIndexes, correctIndexes: [] };

  const parsedAnswers = refEntry ? parseQuestionAnswersValue(refEntry[1]) : null;
  const schemaCorrect = optionCorrectOf(parsedAnswers);
  const rawRefMd = refEntry ? formatFeedbackAssetMarkdown(refEntry[1]) : null;
  const parsedCorrect =
    schemaCorrect.length > 0 ? schemaCorrect : (rawRefMd ? parseOptionIndexesFromValue(rawRefMd, optionCount) : []);
  const correctIndexes =
    parsedCorrect.length > 0
      ? parsedCorrect
      : (nodeView.feedback?.verdictFields?.outcome === 'correct' ? pickedIndexes : []);
  return { released: true, pickedIndexes, correctIndexes };
}

function QuestionNotebookLink({
  questionId, currentPathAndSearch, answersReleased,
}: {
  readonly questionId: string; readonly currentPathAndSearch: string; readonly answersReleased: boolean;
}) {
  const portalRuntime = useOptionalPortalRuntime();
  const reviewLocation = useOptionalResultReviewLocation();
  const inRouter = useInRouterContext();
  const trimmedId = questionId.trim();
  if (!trimmedId) return null;

  const basePath = portalRuntime
    ? portalRuntime.routes.learning(`notebook/${encodeURIComponent(trimmedId)}`)
    : `/s/notebook/${encodeURIComponent(trimmedId)}`;
  const hasReviewQueryInUrl = /[?&](?:reviewScope|reviewQuestion)=/.test(currentPathAndSearch);
  let returnToPath = currentPathAndSearch || '/';
  if (reviewLocation !== null || hasReviewQueryInUrl) {
    const qIdx = currentPathAndSearch.indexOf('?');
    const rawUrlScope = qIdx >= 0 ? new URLSearchParams(currentPathAndSearch.slice(qIdx + 1)).get('reviewScope') : null;
    const activeScope = reviewLocation ? reviewLocation.reviewScope : sanitizeResultReviewScope(rawUrlScope, answersReleased);
    returnToPath = buildNotebookReturnToPath(returnToPath, { reviewScope: activeScope, reviewQuestion: trimmedId });
  }
  const href = `${basePath}?returnTo=${encodeURIComponent(returnToPath)}`;
  const onSelect = () => reviewLocation?.setReviewQuestion(trimmedId);

  return (
    <Button asChild variant="outline" className="min-h-11 pointer-coarse:min-h-11 gap-1.5">
      {inRouter ? (
        <Link to={href} onClick={onSelect}><NotebookPen aria-hidden className="size-4" /><span>题目笔记本</span></Link>
      ) : (
        <a href={href} onClick={onSelect}><NotebookPen aria-hidden className="size-4" /><span>题目笔记本</span></a>
      )}
    </Button>
  );
}

export interface KernelNodeFeedbackSectionProps {
  readonly nodeSpec: SpecNode;
  readonly nodeView: ProjectedNodeView;
  readonly primarySlot: SpecNodeSlot;
  readonly primaryItem: PublicItem | undefined;
  readonly publicItems: PublicItemMap;
  readonly outcomeBadge?: OutcomeBadge | null | undefined;
  readonly reviewEntry?: NodeReviewEntry | undefined;
  readonly view?: Pick<ProjectedView, 'effectiveDeadline' | 'deadlinePassed'> | undefined;
  readonly effectiveDeadline?: string | undefined;
  readonly deadlinePassed?: boolean | undefined;
  readonly answerRelease?: string | undefined;
  readonly localScope?: string | undefined;
  readonly client?: OwnClassKernelClient | undefined;
  readonly sealedScratchDoc?: NoteDoc | null | undefined;
  readonly submittedInk?: { readonly driverId: string; readonly artifactId: string; readonly revision: number } | undefined;
  readonly autoExpandSolution?: boolean | undefined;
  readonly onHideSpoilersChange?: ((hide: boolean) => void) | undefined;
}

export function KernelNodeFeedbackSection(p: KernelNodeFeedbackSectionProps) {
  const reviewCtx = useKernelReviewWorkspaceContext();
  const reviewLocation = useOptionalResultReviewLocation();
  const currentPathAndSearch = useSafeCurrentPathAndSearch();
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
  const effectiveAnswersReleased = feedbackReleased && reviewCtx?.answersReleased !== false;
  const rawTeacherComment = p.reviewEntry?.teacherComment?.trim() || null;
  const teacherComment = effectiveAnswersReleased ? rawTeacherComment : null;

  const hasDeliveries = (p.nodeView.attempts?.at(-1)?.deliveries.length ?? 0) > 0;
  const isActivelyUnsubmitted =
    !reviewCtx?.readOnly && p.nodeView.allowedCommands.includes('submit_delivery') && !p.nodeView.completed && !hasDeliveries;
  if (!feedbackReleased && !teacherComment && isActivelyUnsubmitted) return null;

  const meta = parseQuestionSlotMeta(p.primaryItem);
  const payload = isPlainRecord(p.primaryItem?.publicPayload) ? p.primaryItem.publicPayload : null;
  const explicitPayloadQuestionId = typeof payload?.['id'] === 'string' && payload['id'].trim() ? payload['id'].trim() : undefined;
  const questionId = explicitPayloadQuestionId ?? p.nodeSpec.nodeId;
  const stemMd = typeof payload?.['stemMd'] === 'string' ? payload['stemMd'] : '';
  const cleanStemMd =
    OPTION_CARD_TYPES.has(meta.questionType) && meta.options.length >= 2
      ? stripDuplicateTrailingChoiceOptions(stemMd, meta.options)
      : stemMd;
  const gradingPolicy = typeof payload?.['gradingPolicy'] === 'string' ? payload['gradingPolicy'] : undefined;
  const payloadAnswerRelease = typeof payload?.['answerRelease'] === 'string' ? payload['answerRelease'] : undefined;
  const parsedRubric = payload ? rubricSchema.safeParse(payload['rubric']) : null;

  const entries = feedbackReleased ? Object.entries(p.nodeView.feedback?.assets ?? {}) : [];
  const refEntry = entries.find(([key]) => REFERENCE_ASSET_KEYS.has(key));
  const otherEntries = entries.filter(([key]) => key !== refEntry?.[0] && !(teacherComment && key === 'teacherComment'));
  const hintEntries = otherEntries.filter(([key]) => isHintAssetKey(key));
  const explanationEntries = otherEntries.filter(([key]) => !isHintAssetKey(key));
  const hintEntryCount = hintEntries.length;

  const studentLabels = buildFeedbackAnswerLabels(p.primaryItem, p.nodeSpec.materialRefs, p.publicItems, false);
  const referenceLabels = buildFeedbackAnswerLabels(p.primaryItem, p.nodeSpec.materialRefs, p.publicItems, true);
  const deliveredPayload = resolvePrimaryDeliveredPayload(p.nodeView, p.primarySlot.slotId);
  const studentDisplay = formatStudentDisplay(deliveredPayload, studentLabels);
  const referenceMarkdown = refEntry ? formatFeedbackAssetMarkdown(refEntry[1], referenceLabels) : null;

  const parsedAnswers = refEntry ? parseQuestionAnswersValue(refEntry[1]) : null;
  const responseVariants =
    parsedAnswers?.kind === 'response' && parsedAnswers.variantsMd?.length ? parsedAnswers.variantsMd : null;
  const fillComparison =
    meta.questionType === 'fill' || parsedAnswers?.kind === 'fill'
      ? buildStructuredFillComparison(deliveredPayload?.kind === 'scalar' ? deliveredPayload.value : undefined, refEntry?.[1])
      : null;
  const responseWordCount =
    meta.questionType === 'response' && deliveredPayload?.kind === 'scalar'
      ? countResponseWords(unwrapLegacyAnswerValue(deliveredPayload.value))
      : null;

  const questionNo = reviewCtx?.questionNoByNodeId.get(p.nodeSpec.nodeId) ?? 1;
  const typeLabel = KERNEL_QUESTION_TYPE_LABELS[meta.questionType] || meta.questionType || '题目';
  const reviewFact = reviewCtx?.reviewFactByNodeId.get(p.nodeSpec.nodeId);
  const notebookQuestionKey = reviewFact?.questionKey?.trim() || questionId;
  const hasEffectiveAnswer = hasNonBlankNodeDelivery(p.nodeView);
  const canSaveCorrectionNote =
    hasEffectiveAnswer &&
    (reviewFact
      ? reviewFact.canCorrect || (reviewFact.stemMd === '' && (reviewCtx?.answersReleased ?? feedbackReleased))
      : (reviewCtx?.answersReleased ?? feedbackReleased));

  const solutionMarkdowns = otherEntries.map(([key, val]) => ({
    label: formatFeedbackAssetLabel(key, hintEntryCount),
    content: formatFeedbackAssetMarkdown(val),
  }));
  const combinedSolutionMd =
    explanationEntries.map(([, val]) => formatFeedbackAssetMarkdown(val).trim()).filter(Boolean).join('\n\n') || null;

  const hasVerdictOrReadOnly =
    Boolean(reviewCtx?.readOnly) || p.nodeView.feedback?.verdictFields !== undefined ||
    refEntry !== undefined || explanationEntries.length > 0;
  const isSettledReview =
    hasVerdictOrReadOnly || (!p.nodeView.allowedCommands.includes('submit_delivery') && (p.nodeView.completed || hasDeliveries));
  const hasTeacherVerdict =
    p.reviewEntry?.teacherMark !== null && p.reviewEntry?.teacherMark !== undefined
      ? true
      : p.nodeView.feedback?.verdictFields?.outcome !== undefined;

  const releaseNotice = isSettledReview
    ? resolveFeedbackReleaseNotice({
        feedbackReleased, hasReferenceAnswer: refEntry !== undefined, gradingPolicy, hasTeacherVerdict,
        effectiveDeadline: p.effectiveDeadline ?? p.view?.effectiveDeadline,
        deadlinePassed: p.deadlinePassed ?? p.view?.deadlinePassed,
        answerRelease: p.answerRelease ?? payloadAnswerRelease,
      })
    : null;

  if (!feedbackReleased && !teacherComment && !releaseNotice) return null;

  const feedbackDslVersion = resolveQuestionDslVersion(payload, {
    surface: 'feedback', settled: isSettledReview, answersReleased: effectiveAnswersReleased,
  });

  function buildCardExportInput(): QuestionReviewCardInput {
    const fullRefText =
      effectiveAnswersReleased && referenceMarkdown
        ? [referenceMarkdown, ...(responseVariants ? responseVariants.map((v, i) => `参考表达 ${i + 1}：${v}`) : [])].join('\n')
        : null;
    return {
      questionNo, typeLabel, stemMd: cleanStemMd,
      structuredOptions: buildStructuredReviewCardOptions(meta, p.primaryItem, p.nodeSpec.materialRefs, p.publicItems),
      studentAnswerText: studentDisplay, answersReleased: effectiveAnswersReleased,
      outcomeLabel: effectiveAnswersReleased ? (p.outcomeBadge?.label ?? null) : null,
      referenceAnswerText: fullRefText,
      solutionText: effectiveAnswersReleased ? combinedSolutionMd : null,
      teacherCommentText: effectiveAnswersReleased ? teacherComment : null,
      correctionNoteText: reviewFact?.correction?.text.trim() ? reviewFact.correction.text : null,
      localScope: p.localScope ?? reviewCtx?.localScope, runId: reviewCtx?.runId,
      nodeId: p.nodeSpec.nodeId, slotIds: p.nodeSpec.slots.map((s) => s.slotId),
      sealedScratchDoc: p.sealedScratchDoc, submittedInkRef: p.submittedInk, client: p.client,
    };
  }

  async function handleExportCard() {
    setExportStatus(null);
    const res = await downloadQuestionReviewCardPages(buildCardExportInput());
    setExportStatus(
      res.ok ? (res.pageCount > 1 ? `复盘卡片已导出（共 ${res.pageCount} 页）` : '复盘卡片已导出') : '当前环境暂不支持离线画布导出',
    );
  }

  async function handleCopyCard() {
    setExportStatus(null);
    setExportStatus(formatCopyReviewCardStatus(await copyQuestionReviewCardPngToClipboard(buildCardExportInput())));
  }

  const notebookLinkNode = isSettledReview ? (
    <QuestionNotebookLink questionId={notebookQuestionKey} currentPathAndSearch={currentPathAndSearch} answersReleased={effectiveAnswersReleased} />
  ) : null;

  const exportAndCopyButtons = isSettledReview ? (
    <>
      <Button type="button" variant="outline" onClick={() => void handleExportCard()} className="min-h-11 pointer-coarse:min-h-11 gap-1.5">
        <Download aria-hidden className="size-4" /><span>导出复盘卡片</span>
      </Button>
      <Button type="button" variant="outline" onClick={() => void handleCopyCard()} className="min-h-11 pointer-coarse:min-h-11 gap-1.5">
        <Copy aria-hidden className="size-4" /><span>复制复盘图</span>
      </Button>
    </>
  ) : null;

  const reviewActionButtons =
    feedbackReleased && hasVerdictOrReadOnly ? (
      <>
        {reviewCtx ? (
          <Button
            type="button" variant={correctionOpen ? 'secondary' : 'outline'} aria-expanded={correctionOpen}
            onClick={() => {
              const next = !correctionOpen;
              setCorrectionOpen(next);
              if (next) { setSpoilerVisible(false); reviewLocation?.setReviewQuestion(notebookQuestionKey); }
            }}
            className="min-h-11 pointer-coarse:min-h-11 gap-1.5"
          >
            <RotateCcw aria-hidden className="size-4" /><span>原题重做订正</span>
          </Button>
        ) : null}
        {exportAndCopyButtons}
        {notebookLinkNode}
      </>
    ) : null;

  return (
    <QuestionDslContext.Provider value={feedbackDslVersion}>
      <div data-slot="node-feedback-spoiler" data-ai-capture-exclude="true" className="space-y-3 pt-1 text-sm leading-relaxed">
        {feedbackReleased && refEntry && !hideOuterSpoilers ? (
          fillComparison ? (
            <div className="space-y-2.5 border-t border-border pt-3 text-sm" data-slot="fill-blanks-comparison">
              <div className="space-y-2">
                {fillComparison.map((blankItem) => (
                  <div
                    key={blankItem.blankNo} data-blank-no={blankItem.blankNo}
                    className="grid min-w-0 gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/35 px-3 py-2 sm:grid-cols-[5.5rem_1fr_1fr] sm:items-baseline sm:gap-4"
                  >
                    <span className="text-xs font-semibold text-foreground tabular-nums">{blankItem.label}</span>
                    <div className="min-w-0">
                      <span className="mr-1.5 text-xs text-muted-foreground">你的答案：</span>
                      <span className="inline-block break-words font-medium text-foreground [overflow-wrap:anywhere]">
                        <RichMarkdown source={blankItem.studentMarkdown} className="inline [&_p]:my-0 [&_p]:inline" />
                      </span>
                    </div>
                    <div className="min-w-0">
                      <span className="mr-1.5 text-xs text-muted-foreground">{formatFeedbackAssetLabel(refEntry[0])}：</span>
                      <span className="inline-block break-words font-medium text-foreground [overflow-wrap:anywhere]">
                        <RichMarkdown source={blankItem.referenceMarkdown ?? '暂无参考答案'} className="inline [&_p]:my-0 [&_p]:inline" />
                      </span>
                    </div>
                  </div>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">{REFERENCE_ANSWER_DISCLAIMER}</p>
            </div>
          ) : (
            <div className="space-y-2 border-t border-border pt-3 text-sm">
              <div className="grid min-w-0 gap-3 sm:grid-cols-2 sm:gap-6">
                <div className="min-w-0">
                  <p className="mb-1 flex flex-wrap items-baseline gap-2 text-muted-foreground">
                    <span>你的答案：</span>
                    {responseWordCount !== null && hasEffectiveAnswer ? <span className="text-xs tabular-nums">共 {responseWordCount} 字</span> : null}
                  </p>
                  <div className="break-words font-medium text-foreground [overflow-wrap:anywhere]">
                    <RichMarkdown source={studentDisplay} className="[&_p]:my-0" />
                  </div>
                </div>
                <div className="min-w-0">
                  <p className="mb-1 text-muted-foreground">{formatFeedbackAssetLabel(refEntry[0])}：</p>
                  <div className="break-words font-medium text-foreground [overflow-wrap:anywhere]">
                    <RichMarkdown source={referenceMarkdown ?? ''} className="[&_p]:my-0" />
                  </div>
                  {responseVariants ? (
                    <div data-slot="response-variants" className="mt-2.5 space-y-1.5 border-t border-dashed border-[var(--border-hairline)] pt-2">
                      <p className="text-xs font-medium text-muted-foreground">其他参考表达（共 {responseVariants.length} 种）：</p>
                      <ol className="list-decimal space-y-1.5 pl-5 text-sm font-normal text-foreground">
                        {responseVariants.map((variantMd, vIdx) => (
                          <li key={`variant-${vIdx}`}><RichMarkdown source={variantMd} className="[&_p]:my-0" /></li>
                        ))}
                      </ol>
                    </div>
                  ) : null}
                </div>
              </div>
              <p className="text-xs text-muted-foreground">{REFERENCE_ANSWER_DISCLAIMER}</p>
            </div>
          )
        ) : null}

        {releaseNotice && !hideOuterSpoilers ? (
          <div data-slot="feedback-release-notice" data-notice-kind={releaseNotice.kind} className="space-y-2 border-t border-border pt-3 text-sm">
            {feedbackReleased && !refEntry && responseWordCount !== null && hasEffectiveAnswer ? (
              <div className="min-w-0">
                <p className="mb-1 flex flex-wrap items-baseline gap-2 text-muted-foreground">
                  <span>你的答案：</span><span className="text-xs tabular-nums">共 {responseWordCount} 字</span>
                </p>
                <div className="break-words font-medium text-foreground [overflow-wrap:anywhere]">
                  <RichMarkdown source={studentDisplay} className="[&_p]:my-0" />
                </div>
              </div>
            ) : null}
            <p role="status" className="text-xs text-muted-foreground">{releaseNotice.text}</p>
            {!(feedbackReleased && hasVerdictOrReadOnly) && (exportAndCopyButtons || notebookLinkNode) ? (
              <div className="flex flex-wrap items-center gap-2 pt-1">{exportAndCopyButtons}{notebookLinkNode}</div>
            ) : null}
          </div>
        ) : null}

        {teacherComment && !hideOuterSpoilers ? (
          <div className="flex flex-col gap-1 border-l-2 border-sky-500 pl-3">
            <p className="flex items-center gap-1.5 text-sm font-medium text-sky-800 dark:text-sky-300">
              <PenLine aria-hidden className="size-4 shrink-0" /><span>教师评语</span>
            </p>
            <div className="break-words text-sm text-foreground [overflow-wrap:anywhere]">
              <RichMarkdown source={teacherComment} className="[&_p]:my-0" />
            </div>
          </div>
        ) : null}

        {feedbackReleased && !hideOuterSpoilers && hintEntries.length > 0 ? (
          <div data-slot="node-hint-spoiler" data-ai-capture-exclude="true" className="space-y-2 border-t border-border pt-3">
            {hintEntries.map(([key, val]) => (
              <div key={key} className="space-y-1 border-l-2 border-amber-400/80 pl-3">
                <div className="text-xs font-medium text-muted-foreground">{formatFeedbackAssetLabel(key, hintEntryCount)}</div>
                <div className="text-sm text-foreground"><RichMarkdown source={formatFeedbackAssetMarkdown(val)} /></div>
              </div>
            ))}
          </div>
        ) : null}

        {feedbackReleased && hasVerdictOrReadOnly ? (
          !hideOuterSpoilers ? (
            <SolutionFold
              key={p.nodeSpec.nodeId}
              enabled={feedbackReleased}
              defaultOpen={Boolean(p.autoExpandSolution)}
              autoExpand={Boolean(p.autoExpandSolution)}
              solutionMd={combinedSolutionMd}
              renderLayout={(solutionTrigger, solutionContent) => (
                <div className="space-y-2.5 border-t border-border pt-3">
                  <div className="flex flex-wrap items-center gap-2">{solutionTrigger}{reviewActionButtons}</div>
                  {solutionContent}
                </div>
              )}
            />
          ) : (
            <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">{reviewActionButtons}</div>
          )
        ) : null}

        {exportStatus ? <p role="status" className="text-xs text-muted-foreground">{exportStatus}</p> : null}

        {feedbackReleased && parsedRubric?.success && reviewCtx?.reviewAttemptId ? (
          <KernelRubricReviewSection
            attemptId={reviewCtx.reviewAttemptId} nodeId={p.nodeSpec.nodeId} questionId={p.nodeSpec.nodeId}
            rubric={parsedRubric.data} initialReview={reviewCtx.rubricByNodeId.get(p.nodeSpec.nodeId)}
            baseUrl={reviewCtx.baseUrl} onReviewUpdated={(rev) => reviewCtx.onRubricUpdated(p.nodeSpec.nodeId, rev)}
          />
        ) : null}

        {feedbackReleased && correctionOpen && reviewCtx ? (
          <KernelCorrectionWorkspace
            runId={reviewCtx.runId} nodeId={p.nodeSpec.nodeId} attemptId={reviewCtx.reviewAttemptId}
            questionId={notebookQuestionKey} questionNo={questionNo} stemMd={cleanStemMd} meta={meta}
            releasedAnswers={parsedAnswers} fallbackAnswerText={referenceMarkdown} studentOriginalDisplay={studentDisplay}
            solutionMarkdowns={solutionMarkdowns} initialFact={reviewFact} canSaveCorrectionNote={canSaveCorrectionNote}
            spoilerVisible={spoilerVisible} onSpoilerVisibleChange={setSpoilerVisible}
            baseUrl={reviewCtx.baseUrl} onCorrectionSaved={reviewCtx.onCorrectionSaved}
          />
        ) : null}
      </div>
    </QuestionDslContext.Provider>
  );
}
