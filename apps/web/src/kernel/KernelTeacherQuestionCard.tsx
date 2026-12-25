/**
 * Single-question manual grading card (`KernelTeacherQuestionCard`).
 * Protected handwriting & annotation ancestor container: zero transform / filter / backdrop-filter / contain.
 */
import type { RunId } from '@ownclass/workspace-shell/core';
import { z } from 'zod';
import {
  belongsToQuestion, hasSubmittedAnswer, latestSubmissions, teacherNodeSchema,
  type GradeIntent, type TeacherPublicItem as PublicItem,
} from '@/features/teacher-grading/teacher-verdict';
import type { KernelWorkspaceFrameContext } from './kernel-view-schema.js';
import type { KernelInkViewerProps } from './KernelInkViewer.js';
import {
  dispatchBehavior, emptyPublicStructure, formatQuestionAnswers, type PublicOption,
  studentAnswerFromScalar, studentPickedOptionIndexes, structuredStudentAnswerFromScalar,
  type TeacherAttemptDetailData,
} from '@tutor/contract';
import { mathifyAiReferenceAnswer, stripDuplicateChoiceOptionsFromStem } from '@tutor/md-dsl';
import { Clock, HelpCircle, Lightbulb, PencilLine, Sparkles } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Button } from '@/components/ui/button';
import { DirectiveSessionProvider } from '@/features/markdown/directives/session-context';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { OptionComparisonList, optionCorrectOf } from '@/features/question-display/views/choice-comparison';
import { KERNEL_QUESTION_TYPE_LABELS } from './kernel-attempt-formatters.js';
import { KernelAnnotationPanel, optionInkAnchor, questionInkAnchor } from './KernelAnnotationPanel.js';
import { KernelInkViewer, submittedInkLocator } from './KernelInkViewer.js';
import { KernelSealedScratchpad } from './KernelScratchpadPanel.js';
import { KernelTeacherAiHelpDrawer } from './KernelTeacherAiHelpDrawer.js';
import {
  isTeacherJudgeQuestion,
  normalizeTeacherQuestionType,
  resolveTeacherInlineFillState,
  resolveTeacherSlotAnswer,
  TeacherJudgeComparisonFace,
  TeacherMatchingComparisonFace,
  TeacherOrderingComparisonFace,
  TeacherScalarSlotFace,
} from './KernelTeacherQuestionFace.js';
import {
  KernelTeacherSlotGradingPanel, resolveInitialSlotLedger,
} from './KernelTeacherSlotGradingPanel.js';
import { readOrderingInput } from './OrderingSlotInput.js';
import { createReactBlockRegistry } from './react-registries.js';
import { readMatchingInput } from './slot-input-renderers.js';

const SHARED_BLOCK_REGISTRY = createReactBlockRegistry();

const CHOICE_TYPES = new Set(['choice', 'single-choice', 'multi', 'multi-choice', 'multiple-choice']);
const OUTCOME_LABELS: Readonly<Record<string, string>> = {
  correct: '已判对', incorrect: '已判错', partial: '部分得分',
};

type QuestionMetaRow = TeacherAttemptDetailData['questions'][number];
const questionFields = z.object({
  id: z.string().optional(), type: z.string().optional(), questionType: z.string().optional(),
  options: z.array(z.string()).catch([]),
  wordMin: z.number().int().nonnegative().optional().catch(undefined),
  wordMax: z.number().int().positive().optional().catch(undefined),
});

function readQuestionFields(item: PublicItem | undefined) {
  const result = questionFields.safeParse(item?.publicPayload);
  const payload = result.success ? result.data : undefined;
  return {
    id: payload?.id,
    questionType: payload?.questionType ?? payload?.type ?? item?.kind.replace(/^ownclass\.question\./, '') ?? 'scalar',
    options: payload?.options ?? [], wordMin: payload?.wordMin, wordMax: payload?.wordMax,
  };
}


function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readRawStemMd(item: PublicItem | undefined, fallbackStemMd?: string | null): string {
  if (item && isPlainRecord(item.publicPayload) && typeof item.publicPayload['stemMd'] === 'string') {
    return item.publicPayload['stemMd'];
  }
  return fallbackStemMd ?? '';
}

function formatActiveDuration(sec: number): string {
  if (sec < 60) return `${sec} 秒`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${mins} 分 ${rem} 秒` : `${mins} 分钟`;
}

function formatSubmittedScalarValue(
  raw: unknown,
  questionType: string,
  labels?: NonNullable<Parameters<typeof formatQuestionAnswers>[1]>['labels'],
): string {
  const structuredPairOrOrder = structuredStudentAnswerFromScalar(questionType, raw);
  if (structuredPairOrOrder) {
    return formatQuestionAnswers(structuredPairOrOrder, labels ? { labels } : undefined) || '（未填写）';
  }
  const canonicalType = normalizeTeacherQuestionType(questionType);
  const parsed = canonicalType ? studentAnswerFromScalar(canonicalType, raw) : null;
  if (parsed) {
    return dispatchBehavior(parsed, 'teacher-queue', emptyPublicStructure) ?? '（未填写）';
  }
  if (typeof raw === 'boolean') return raw ? '正确' : '错误';
  const str = String(raw ?? '').trim();
  if (!str) return '（未填写）';
  if (str === 'true') return '正确';
  if (str === 'false') return '错误';
  return str;
}

function toPublicOptions(texts: readonly string[]): readonly PublicOption[] {
  return texts.map((text, index) => ({ index, key: `opt_${index}`, text }));
}

function resolveChoiceOptions(
  questionMetaRow: QuestionMetaRow | undefined,
  slotItem: PublicItem | undefined,
  metaOptions: readonly string[],
): readonly PublicOption[] {
  const pubOpts = questionMetaRow?.publicQuestion?.options;
  if (pubOpts && pubOpts.length > 0) return toPublicOptions(pubOpts);
  if (questionMetaRow?.options && questionMetaRow.options.length > 0) return toPublicOptions(questionMetaRow.options);
  if (metaOptions.length > 0) return toPublicOptions(metaOptions);
  if (slotItem && isPlainRecord(slotItem.publicPayload) && Array.isArray(slotItem.publicPayload['options'])) {
    const out: PublicOption[] = [];
    slotItem.publicPayload['options'].forEach((entry, idx) => {
      if (typeof entry === 'string') out.push({ index: idx, key: `opt_${idx}`, text: entry });
      else if (isPlainRecord(entry) && typeof entry['text'] === 'string') {
        const index = typeof entry['index'] === 'number' ? entry['index'] : idx;
        const key = typeof entry['key'] === 'string' ? entry['key'] : `opt_${index}`;
        out.push({ index, key, text: entry['text'] });
      }
    });
    return out;
  }
  return [];
}

function stripOptionsFromStemItem(
  item: PublicItem | undefined,
  strip: boolean,
  optionTexts: readonly string[],
): PublicItem | undefined {
  if (!item || !strip || !isPlainRecord(item.publicPayload)) return item;
  if (item.publicPayload['options'] === undefined && optionTexts.length < 2) return item;
  return {
    ...item,
    publicPayload: {
      ...item.publicPayload,
      options: undefined,
      ...(optionTexts.length >= 2 ? { slotOptions: [...optionTexts] } : {}),
    },
  };
}

function TeacherQuestionAnnotation({ runId, nodeId, client, targetId }: {
  readonly runId: RunId; readonly nodeId: string; readonly client: KernelInkViewerProps['client']; readonly targetId: string;
}) {
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState(false);
  return (
    <div className="space-y-2">
      <Button type="button" variant="outline" size="sm" aria-expanded={open} onClick={() => { setOpened(true); setOpen(!open); }}>
        {open ? '收起圈画' : '查看题干圈画'}
      </Button>
      {opened ? (
        <KernelAnnotationPanel
          runId={runId}
          nodeId={nodeId}
          client={client}
          targetId={targetId}
          readOnly
          showReadOnlyToggle={false}
          active={open}
          visible={open}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </div>
  );
}

function QuestionTelemetryBadges({
  row,
  aiHelpOpen,
  onOpenAiHelp,
}: {
  readonly row: QuestionMetaRow | undefined;
  readonly aiHelpOpen: boolean;
  readonly onOpenAiHelp: () => void;
}) {
  if (!row) return null;
  const hasActiveSec = typeof row.activeSec === 'number' && row.activeSec > 0;
  const hasChanges = typeof row.changeCount === 'number' && row.changeCount > 0;
  const hasHints = typeof row.hintsUsed === 'number' && row.hintsUsed > 0;
  const isUnsure = row.studentFlag === 'unsure';
  const hasAiHelp = row.hasAiHelp === true;
  if (!hasActiveSec && !hasChanges && !hasHints && !isUnsure && !hasAiHelp) return null;

  const badgeCls = 'inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-2 py-0.5 text-muted-foreground';
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums" aria-label="单题学情记录">
      {hasActiveSec ? (
        <span className={badgeCls}><Clock aria-hidden className="size-3 shrink-0" />有效用时 {formatActiveDuration(row.activeSec!)}</span>
      ) : null}
      {hasChanges ? (
        <span className={badgeCls}><PencilLine aria-hidden className="size-3 shrink-0" />修改 {row.changeCount} 次</span>
      ) : null}
      {hasHints ? (
        <span className={badgeCls}><Lightbulb aria-hidden className="size-3 shrink-0" />查看提示 {row.hintsUsed} 次</span>
      ) : null}
      {isUnsure ? (
        <span className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/12 px-2 py-0.5 font-medium text-amber-800 dark:text-amber-300">
          <HelpCircle aria-hidden className="size-3 shrink-0" />标记「不会」
        </span>
      ) : null}
      {hasAiHelp ? (
        <button
          type="button"
          aria-haspopup="dialog"
          aria-expanded={aiHelpOpen}
          onClick={onOpenAiHelp}
          className="inline-flex min-h-11 min-w-11 cursor-pointer items-center gap-1 rounded-md border border-primary/35 bg-[var(--surface-selected)] px-2.5 py-1 font-medium text-primary transition-colors hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Sparkles aria-hidden className="size-3 shrink-0" />
          <span>曾向 AI 求助</span>
        </button>
      ) : null}
    </div>
  );
}

export interface KernelTeacherQuestionCardProps {
  readonly runId: RunId;
  readonly idx: number;
  readonly nodeSpec: KernelWorkspaceFrameContext['spec']['nodes'][number];
  readonly nodeView: unknown;
  readonly publicItems: ReadonlyMap<string, PublicItem>;
  readonly client: KernelInkViewerProps['client'];
  readonly attemptMeta?: TeacherAttemptDetailData | null | undefined;
  readonly questionMetaRow?: QuestionMetaRow | undefined;
  readonly canRecordVerdict?: boolean | undefined;
  readonly parsedTeacherReview?: unknown;
  readonly receiptMetaBySlot?: unknown;
  readonly pendingKeys: ReadonlySet<string>;
  readonly disabled?: boolean;
  readonly onManualGrade: (intent: GradeIntent) => void;
  readonly onRevokeManualGrade: (intent: GradeIntent) => void;
}

export function KernelTeacherQuestionCard({
  runId, idx, nodeSpec, nodeView: rawNodeView, publicItems, client, attemptMeta,
  questionMetaRow: questionMetaRowProp, canRecordVerdict: canRecordVerdictProp,
  disabled = false, pendingKeys, onManualGrade, onRevokeManualGrade,
}: KernelTeacherQuestionCardProps) {
  const [aiHelpDrawerOpen, setAiHelpDrawerOpen] = useState(false);
  const parsed = teacherNodeSchema.safeParse(rawNodeView);
  if (!parsed.success || !belongsToQuestion(parsed.data, runId, nodeSpec.nodeId)) {
    return <p role="alert">第 {idx + 1} 题的答题记录不完整，请刷新后查看。</p>;
  }
  const nodeView = parsed.data;
  const canRecordVerdict = canRecordVerdictProp !== false && nodeView.allowedCommands.includes('record_verdict');
  const deliveries = nodeView.attempts?.at(-1)?.deliveries ?? [];
  const primaryItem = nodeSpec.slots[0]?.itemRef
    ? publicItems.get(`${nodeSpec.slots[0].itemRef.itemId}@${nodeSpec.slots[0].itemRef.version}`)
    : undefined;
  const meta = readQuestionFields(primaryItem);
  const matching = readMatchingInput(primaryItem, nodeSpec.materialRefs, publicItems);
  const ordering = readOrderingInput(primaryItem);
  const answerLabels = matching ? {
    slot: (id: string) => { const s = matching.slots.find((x) => x.id === id); return s ? `第 ${s.ordinal} 空` : id; },
    option: (id: string) => matching.pool.options.find((o) => o.id === id)?.text ?? id,
  } : ordering ? {
    item: (id: string) => ordering.orderingItems?.find((c) => c.id === id)?.text ?? id,
  } : undefined;

  const currentOutcome = nodeView.feedback?.verdictFields?.outcome;
  const hasSubmission = hasSubmittedAnswer(nodeView);
  const questionMetaRow = questionMetaRowProp ??
    attemptMeta?.questions.find(q => q.questionId === meta.id || q.questionId === nodeSpec.nodeId) ??
    (meta.questionType !== 'matching' && !meta.id ? attemptMeta?.questions.find(q => q.no === idx + 1) : undefined);
  const scratchEvidence = questionMetaRow?.scratchEvidence ?? attemptMeta?.questions.find((q) => q.questionId === nodeSpec.nodeId)?.scratchEvidence;
  const annotationTargetId = `grade-annotation-target-${nodeSpec.nodeId}`;
  const refAnswerSummary = questionMetaRow?.answers !== null && questionMetaRow?.answers !== undefined
    ? formatQuestionAnswers(questionMetaRow.answers, {
        mathify: mathifyAiReferenceAnswer, ...(answerLabels ? { labels: answerLabels } : {}),
      })
    : null;

  const latestBySlot = latestSubmissions(nodeView);

  const effectiveType = questionMetaRow?.type ?? meta.questionType;
  const primaryIsChoice = CHOICE_TYPES.has(meta.questionType) || CHOICE_TYPES.has(effectiveType);
  const primaryChoiceOptions = primaryIsChoice
    ? resolveChoiceOptions(questionMetaRow, primaryItem, meta.options)
    : [];
  const primaryHasChoiceComparison = primaryChoiceOptions.length > 0;
  const primaryAnchorOptionTexts = meta.options.length > 0 ? meta.options : primaryChoiceOptions.map((o) => o.text);
  const stemRenderItem = stripOptionsFromStemItem(primaryItem, primaryHasChoiceComparison, primaryAnchorOptionTexts);
  const rawStemMd = readRawStemMd(primaryItem, questionMetaRow?.stemMd);
  const fallbackRowStemMd = questionMetaRow?.stemMd
    ? (primaryHasChoiceComparison && primaryAnchorOptionTexts.length >= 2
        ? stripDuplicateChoiceOptionsFromStem(questionMetaRow.stemMd, primaryAnchorOptionTexts)
        : questionMetaRow.stemMd)
    : null;

  const slotEntries = nodeSpec.slots.map((slot, slotIndex) => {
    const slotItem = slot.itemRef ? publicItems.get(`${slot.itemRef.itemId}@${slot.itemRef.version}`) : undefined;
    const anchorSourceItem = slotItem ?? (slotIndex === 0 ? primaryItem : undefined);
    const slotMeta = slotItem ? readQuestionFields(slotItem) : (slotIndex === 0 ? meta : readQuestionFields(undefined));
    const slotEffectiveType = slotIndex === 0 ? effectiveType : slotMeta.questionType;
    const sub = latestBySlot.get(slot.slotId);
    const rawPayload = sub
      ? (sub.entry.payload.kind === 'reuse_delivery' ? sub.entry.payload.frozenPayload : sub.entry.payload)
      : undefined;
    const resolvedAnswer = resolveTeacherSlotAnswer({
      hasDelivery: Boolean(sub),
      rawPayload: sub?.entry.payload,
      effectiveType: slotEffectiveType,
    });
    const acceptsScalar = Array.isArray(slot.acceptKinds)
      ? slot.acceptKinds.includes('scalar')
      : slot.artifactDriverId !== 'ownclass.ink';
    const slotIsChoice = CHOICE_TYPES.has(slotMeta.questionType) || CHOICE_TYPES.has(slotEffectiveType);
    const slotChoiceOptions = slotIsChoice
      ? resolveChoiceOptions(slotIndex === 0 ? questionMetaRow : undefined, anchorSourceItem, slotMeta.options)
      : [];
    return {
      slot,
      slotIndex,
      slotItem,
      anchorSourceItem,
      slotMeta,
      slotEffectiveType,
      sub,
      rawPayload,
      resolvedAnswer,
      acceptsScalar,
      slotChoiceOptions,
    };
  });

  const primarySlotEntry = slotEntries[0];
  const primaryResolvedAnswer = primarySlotEntry?.resolvedAnswer ?? {
    status: 'unsubmitted' as const,
    structured: null,
    rawScalar: '',
  };
  const { inlineBlankCount, fillState } = resolveTeacherInlineFillState(
    effectiveType,
    rawStemMd,
    primaryResolvedAnswer,
  );

  const renderedOnFaceSlotIds = new Set<string>();
  if (primarySlotEntry && inlineBlankCount > 0 && (stemRenderItem || fallbackRowStemMd)) {
    renderedOnFaceSlotIds.add(primarySlotEntry.slot.slotId);
  }

  const slotFaceWidgets: Array<{ readonly slotId: string; readonly node: ReactNode }> = [];
  for (const entry of slotEntries) {
    if (renderedOnFaceSlotIds.has(entry.slot.slotId)) continue;

    const slotRefAnswers = entry.slotIndex === 0 ? questionMetaRow?.answers : undefined;
    if (entry.slotChoiceOptions.length > 0) {
      const anchorOptTexts =
        entry.slotMeta.options.length > 0
          ? entry.slotMeta.options
          : entry.slotChoiceOptions.map((o) => o.text);
      const pickedIndexes =
        entry.resolvedAnswer.status === 'answered'
          ? studentPickedOptionIndexes(
              entry.resolvedAnswer.structured,
              entry.slotEffectiveType,
              entry.resolvedAnswer.rawScalar || undefined,
            )
          : [];
      const correctIndexes = optionCorrectOf(slotRefAnswers);
      renderedOnFaceSlotIds.add(entry.slot.slotId);
      slotFaceWidgets.push({
        slotId: entry.slot.slotId,
        node: (
          <OptionComparisonList
            options={entry.slotChoiceOptions}
            picked={pickedIndexes}
            correct={correctIndexes}
            variant="teacher"
            released={slotRefAnswers !== undefined && slotRefAnswers !== null}
            optionAnchorOf={
              entry.anchorSourceItem
                ? (optIdx) => optionInkAnchor(entry.anchorSourceItem!, anchorOptTexts, optIdx)
                : undefined
            }
          />
        ),
      });
      continue;
    }

    if (
      isTeacherJudgeQuestion(entry.slotMeta.questionType) ||
      isTeacherJudgeQuestion(entry.slotEffectiveType)
    ) {
      renderedOnFaceSlotIds.add(entry.slot.slotId);
      slotFaceWidgets.push({
        slotId: entry.slot.slotId,
        node: (
          <TeacherJudgeComparisonFace
            anchorSourceItem={entry.anchorSourceItem}
            resolvedAnswer={entry.resolvedAnswer}
            referenceAnswers={slotRefAnswers}
          />
        ),
      });
      continue;
    }

    const slotMatching = readMatchingInput(entry.anchorSourceItem, nodeSpec.materialRefs, publicItems);
    if (slotMatching) {
      renderedOnFaceSlotIds.add(entry.slot.slotId);
      slotFaceWidgets.push({
        slotId: entry.slot.slotId,
        node: (
          <TeacherMatchingComparisonFace
            matching={slotMatching}
            anchorSourceItem={entry.anchorSourceItem}
            resolvedAnswer={entry.resolvedAnswer}
            referenceAnswers={slotRefAnswers}
          />
        ),
      });
      continue;
    }

    const slotOrdering = readOrderingInput(entry.anchorSourceItem);
    if (slotOrdering) {
      renderedOnFaceSlotIds.add(entry.slot.slotId);
      slotFaceWidgets.push({
        slotId: entry.slot.slotId,
        node: (
          <TeacherOrderingComparisonFace
            ordering={slotOrdering}
            anchorSourceItem={entry.anchorSourceItem}
            resolvedAnswer={entry.resolvedAnswer}
            referenceAnswers={slotRefAnswers}
          />
        ),
      });
      continue;
    }

    if (entry.acceptsScalar && entry.anchorSourceItem) {
      renderedOnFaceSlotIds.add(entry.slot.slotId);
      slotFaceWidgets.push({
        slotId: entry.slot.slotId,
        node: (
          <TeacherScalarSlotFace
            nodeId={nodeSpec.nodeId}
            slotId={entry.slot.slotId}
            effectiveType={entry.slotEffectiveType}
            anchorSourceItem={entry.anchorSourceItem}
            wordMin={entry.slotMeta.wordMin}
            wordMax={entry.slotMeta.wordMax}
            resolvedAnswer={entry.resolvedAnswer}
          />
        ),
      });
    }
  }

  const renderedStem = stemRenderItem ? (
    SHARED_BLOCK_REGISTRY.render({ item: stemRenderItem, mode: 'readonly' })
  ) : fallbackRowStemMd ? (
    <div
      data-question-ink-anchor={
        primaryItem ? questionInkAnchor(primaryItem, 'stem', rawStemMd) : undefined
      }
    >
      <RichMarkdown source={fallbackRowStemMd} />
    </div>
  ) : null;

  const hasQuestionFace = Boolean(renderedStem || slotFaceWidgets.length > 0);

  return (
    <section
      id={`grade-${nodeSpec.nodeId}`}
      className="scroll-mt-20 rounded-xl border border-[var(--border-hairline)] bg-card p-5 shadow-[var(--card-shadow)]"
    >
      <div className="mb-4 flex flex-col gap-2 border-b border-[var(--border-hairline)] pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex h-6 min-w-6 items-center justify-center rounded-md bg-foreground px-1.5 text-xs font-semibold text-background tabular-nums">
              {String(idx + 1).padStart(2, '0')}
            </span>
            <span className="text-sm font-semibold" title={nodeSpec.nodeId}>第 {idx + 1} 题</span>
            <span className="rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
              {KERNEL_QUESTION_TYPE_LABELS[effectiveType] ?? effectiveType}
            </span>
            {questionMetaRow?.knowledge.map((k) => (
              <span key={k} className="rounded-md bg-muted/70 px-2 py-0.5 text-[11px] text-muted-foreground">{k}</span>
            ))}
          </div>
          {currentOutcome === 'correct' ? (
            <span className="rounded-full bg-emerald-500/12 px-2.5 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
              {OUTCOME_LABELS['correct']}
              {typeof nodeView.feedback?.verdictFields?.score === 'number' && (
                <span className="ml-1.5 tabular-nums">· {nodeView.feedback.verdictFields.score} 分</span>
              )}
            </span>
          ) : !hasSubmission ? (
            <span className="rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
              {deliveries.length > 0 ? (
                <>
                  未作答
                  <span className="ml-1.5 tabular-nums">
                    {typeof nodeView.feedback?.verdictFields?.score === 'number' && <>· {nodeView.feedback.verdictFields.score} 分</>}
                  </span>
                </>
              ) : (
                '未提交'
              )}
            </span>
          ) : currentOutcome ? (
            <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
              currentOutcome === 'partial' ? 'bg-sky-500/12 text-sky-700 dark:text-sky-300'
                : 'bg-rose-500/12 text-rose-700 dark:text-rose-300'
            }`}>
              {OUTCOME_LABELS[String(currentOutcome)] ?? String(currentOutcome)}
              {typeof nodeView.feedback?.verdictFields?.score === 'number' && (
                <span className="ml-1.5 tabular-nums">· {nodeView.feedback.verdictFields.score} 分</span>
              )}
            </span>
          ) : (
            <span className="rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-medium text-amber-800 dark:text-amber-300">
              待人工批改
            </span>
          )}
        </div>
        <QuestionTelemetryBadges
          row={questionMetaRow}
          aiHelpOpen={aiHelpDrawerOpen}
          onOpenAiHelp={() => setAiHelpDrawerOpen(true)}
        />
      </div>

      {nodeSpec.materialRefs.length > 0 ? (
        <div className="mb-4 space-y-2 rounded-xl border-l-2 border-primary/50 bg-[var(--surface-sunken)]/50 px-4 py-3 text-sm">
          {nodeSpec.materialRefs.map((mref) => {
            const item = publicItems.get(`${mref.itemId}@${mref.version}`);
            return item ? (
              <div key={`${mref.itemId}@${mref.version}`} className="space-y-1">
                <p className="text-[11px] font-semibold text-muted-foreground">
                  {item.kind === 'ownclass.lecture' ? '讲义正文' : '关联阅读材料'}
                </p>
                {SHARED_BLOCK_REGISTRY.render({ item, mode: 'readonly' })}
              </div>
            ) : null;
          })}
        </div>
      ) : null}

      <div className="space-y-4">
        {scratchEvidence ? <KernelSealedScratchpad evidence={scratchEvidence} /> : null}

        {hasQuestionFace ? (
          <div
            id={annotationTargetId}
            data-question-ink-root={`question-annotation-target-${nodeSpec.nodeId}`}
            className="relative space-y-2.5 text-sm leading-relaxed"
          >
            {renderedStem ? (
              <div data-slot="teacher-question-stem">
                {fillState ? (
                  <DirectiveSessionProvider fill={fillState}>{renderedStem}</DirectiveSessionProvider>
                ) : (
                  renderedStem
                )}
              </div>
            ) : null}

            {slotFaceWidgets.map((widget) => (
              <div key={widget.slotId}>{widget.node}</div>
            ))}
          </div>
        ) : null}

        {nodeSpec.slots.length > 0 ? (
          <TeacherQuestionAnnotation
            runId={runId}
            nodeId={nodeSpec.nodeId}
            client={client}
            targetId={annotationTargetId}
          />
        ) : null}

        {slotEntries.map(({ slot, slotIndex, sub, rawPayload, slotEffectiveType, slotChoiceOptions }) => {
          const slotKey = sub ? `${sub.deliveryId}:${slot.slotId}` : '';
          const lockKey = sub ? `mark:${slotKey}` : '';
          const effectiveLedger = resolveInitialSlotLedger(nodeView, slot.slotId, sub?.deliveryId);
          const companionInk =
            slotIndex === 0
              ? submittedInkLocator(questionMetaRow?.ink?.documentUrl, runId, nodeSpec.nodeId)
              : undefined;
          const hasLegacyInkNotice =
            slotIndex === 0 && questionMetaRow?.inkState === 'legacy_unverified' && !questionMetaRow.ink;
          const isArtifactDelivery = rawPayload?.kind === 'artifact_ref';
          const isUnsubmittedOrBlank = !sub || rawPayload?.kind === 'explicit_blank';
          const hasFormalInkPane = isArtifactDelivery || Boolean(companionInk) || hasLegacyInkNotice;
          const slotRenderedOnFace = renderedOnFaceSlotIds.has(slot.slotId);
          const showLeftPaperPane = isUnsubmittedOrBlank || hasFormalInkPane || !slotRenderedOnFace;

          return (
            <div
              key={slot.slotId}
              className={showLeftPaperPane ? 'grid gap-4 lg:grid-cols-2 lg:items-start' : 'space-y-3'}
            >
              {showLeftPaperPane ? (
                <div
                  data-slot="grading-paper-pane"
                  className="min-w-0 space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/45 p-4"
                >
                  <div className="flex items-center justify-between gap-2 text-xs font-semibold text-foreground">
                    <span>
                      {hasFormalInkPane && slotRenderedOnFace
                        ? '学生正式手写原稿'
                        : isUnsubmittedOrBlank
                          ? '学生作答状态'
                          : '学生正式手写快照与答案'}
                    </span>
                    {nodeSpec.slots.length > 1 ? (
                      <span className="font-mono text-[11px] font-normal text-muted-foreground">{slot.slotId}</span>
                    ) : null}
                  </div>
                  {hasLegacyInkNotice ? (
                    <p role="status" className="text-xs text-muted-foreground">正式手写作答 · 历史原稿待核验</p>
                  ) : null}

                  {!sub ? (
                    <div className="rounded-lg border border-dashed border-[var(--border-hairline)] bg-card px-3 py-3 text-xs text-muted-foreground">
                      {slotChoiceOptions.length > 0 ? '学生尚未选择本题选项' : '学生尚未提交本题作答'}
                    </div>
                  ) : rawPayload?.kind === 'explicit_blank' ? (
                    <div className="rounded-lg border border-dashed border-[var(--border-hairline)] bg-card px-3 py-3 text-xs text-muted-foreground">
                      未作答（交卷时留空）
                    </div>
                  ) : rawPayload?.kind === 'artifact_ref' ? (
                    rawPayload.ref.driverId === 'ownclass.ink' ? (
                      <KernelInkViewer runId={runId} nodeId={nodeSpec.nodeId} artifactRef={rawPayload.ref} client={client} portal="teacher" />
                    ) : (
                      <div className="rounded-lg border border-[var(--border-hairline)] bg-card px-3 py-2 font-mono text-xs">
                        作答附件 {rawPayload.ref.artifactId}（第 {rawPayload.ref.revision} 版）
                      </div>
                    )
                  ) : rawPayload?.kind === 'scalar' ? (
                    <>
                      {!slotRenderedOnFace ? (
                        <div className="rounded-lg border border-[var(--border-hairline)] bg-card px-3.5 py-2.5 text-sm font-medium text-foreground">
                          <RichMarkdown
                            source={formatSubmittedScalarValue(rawPayload.value, slotEffectiveType, answerLabels)}
                            className="min-w-0 [&_p]:my-0"
                          />
                        </div>
                      ) : null}
                      {companionInk ? (
                        <KernelInkViewer runId={runId} nodeId={nodeSpec.nodeId} client={client} artifactRef={companionInk} portal="teacher" />
                      ) : null}
                    </>
                  ) : (
                    <pre className="overflow-x-auto rounded-lg border border-[var(--border-hairline)] bg-card p-3 font-mono text-xs">
                      {JSON.stringify(rawPayload, null, 2)}
                    </pre>
                  )}
                </div>
              ) : null}

              <div className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-sunken)]/45 p-4">
                <KernelTeacherSlotGradingPanel
                  key={JSON.stringify([sub?.deliveryId, slot.slotId, effectiveLedger?.expectedRevision, effectiveLedger?.winningFactId])}
                  deliveryId={sub?.deliveryId} disabled={disabled}
                  canRecordVerdict={canRecordVerdict} isPending={Boolean(lockKey && pendingKeys.has(lockKey))}
                  refAnswerSummary={refAnswerSummary} questionMetaRow={questionMetaRow} ledger={effectiveLedger}
                  onGrade={onManualGrade} onRevoke={onRevokeManualGrade}
                />
              </div>
            </div>
          );
        })}
      </div>
      {questionMetaRow?.hasAiHelp === true ? (
        <KernelTeacherAiHelpDrawer
          open={aiHelpDrawerOpen}
          onOpenChange={setAiHelpDrawerOpen}
          attemptOrRunId={attemptMeta?.attemptId ?? runId}
          questionId={questionMetaRow.questionId}
          questionNo={idx + 1}
        />
      ) : null}
    </section>
  );
}
