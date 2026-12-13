/**
 * Pure formatting, tool-placement derivation, 7-state settled outcome classification,
 * and answer unwrapping helpers for KernelAttemptWorkspace.
 */
import type { DeliveryFact, OperationId, ProjectedNodeView, ProjectedView } from '@learning-kernel/core';
import type { PublicRunSpec, ToolPlacementConfig, ToolPlacementOverride } from '@ownclass/web-sdk';
import {
  formatQuestionAnswers,
  isGradeableDelivery,
  selectEffectiveNodeDelivery,
} from '@tutor/contract';
import type { QuestionPillStatus } from '@/components/patterns/QuestionPillStrip';
import {
  buildStructuredFillComparison,
  extractStructuredFillBlanks,
  mathifyAnswerText,
  parseBraceJsonRecord,
  parseFillDraftValues,
  parseQuestionAnswersCandidate,
  type StructuredFillBlankComparisonItem,
  serializeFillDraftValues,
} from './kernel-answer-math-formatters.js';

export {
  buildStructuredFillComparison,
  extractStructuredFillBlanks,
  mathifyAnswerText,
  parseFillDraftValues,
  type StructuredFillBlankComparisonItem,
  serializeFillDraftValues,
};

export interface OutcomeBadge { readonly label: string; readonly tone: string }
export interface IndexedNode { readonly nodeSpec: PublicRunSpec['nodes'][number]; readonly idx: number }
export interface NodeSegment {
  readonly materialKey: string;
  readonly materialRefs: PublicRunSpec['nodes'][number]['materialRefs'];
  readonly items: IndexedNode[];
}
export type MaterialRefItemLookup = ReadonlyMap<
  string,
  { readonly kind: string; readonly publicPayload?: unknown }
>;
export interface PartitionedNodeMaterialRefs {
  readonly beforeLectures: PublicRunSpec['nodes'][number]['materialRefs'];
  readonly passageMaterials: PublicRunSpec['nodes'][number]['materialRefs'];
  readonly afterLectures: PublicRunSpec['nodes'][number]['materialRefs'];
}
export type WorkspaceSaveIndicator =
  | { readonly tone: 'readonly'; readonly label: '已交卷 · 只读' }
  | { readonly tone: 'saving'; readonly label: '正在保存…' }
  | { readonly tone: 'error'; readonly label: '本机草稿保存失败' }
  | { readonly tone: 'saved'; readonly label: '草稿已存到本机' | '全部已保存' };
export type FeedbackAnswerLabels = NonNullable<Parameters<typeof formatQuestionAnswers>[1]>['labels'];

export type SettledNodeOutcomeKind =
  | 'unreleased'
  | 'blind_hidden'
  | 'unanswered'
  | 'correct'
  | 'wrong'
  | 'pending_self_review'
  | 'pending_teacher';

export interface SettledReviewOverrideInput {
  readonly teacherMark?: 'correct' | 'wrong' | 'incorrect' | 'partial' | null | undefined;
  readonly selfReviewAllowed?: boolean | undefined;
  readonly selfReview?:
    | { readonly verdict: 'correct' | 'wrong' | 'incorrect' }
    | 'correct'
    | 'wrong'
    | 'incorrect'
    | null
    | undefined;
}

export interface ClassifySettledNodeOutcomeInput {
  readonly nodeView: ProjectedNodeView | undefined;
  readonly readOnly: boolean;
  readonly answersReleased: boolean;
  readonly isBlindNode?: boolean | undefined;
  readonly gradingPolicy?: string | undefined;
  readonly teacherMark?: SettledReviewOverrideInput['teacherMark'];
  readonly selfReview?: SettledReviewOverrideInput['selfReview'];
  readonly reviewEntry?: SettledReviewOverrideInput | null | undefined;
}

export type FeedbackReleaseNoticeKind =
  | 'after_due'
  | 'restricted'
  | 'manual_only_pending'
  | 'no_reference';

export interface FeedbackReleaseNotice {
  readonly kind: FeedbackReleaseNoticeKind;
  readonly text: string;
}

export const REFERENCE_ANSWER_DISCLAIMER = '参考答案仅供参考，最终以老师批改为准';

export const KERNEL_QUESTION_TYPE_LABELS: Readonly<Record<string, string>> = {
  choice: '单选', 'single-choice': '单选', multi: '多选', 'multi-choice': '多选', 'multiple-choice': '多选',
  judge: '判断', 'true-false': '判断', fill: '填空', solve: '手写解答', apply: '应用题',
  'find-error': '找错题', findError: '找错题', response: '简答', matching: '连线配对', ordering: '排序',
};

export const SINGLE_CHOICE_TYPES = new Set(['choice', 'single-choice']);

export const OPTION_CARD_TYPES = new Set([
  'choice', 'single-choice', 'multi', 'multi-choice', 'multiple-choice',
]);

const FEEDBACK_ASSET_LABELS: Readonly<Record<string, string>> = {
  answer: '参考答案', answers: '参考答案', correctAnswer: '参考答案', referenceAnswer: '参考答案',
  solution: '参考解析', explanation: '思路解析', hint: '思路提示', teacherComment: '老师评语',
};

const HINT_ASSET_KEY_RE = /^hint_(\d+)$/;

export function formatFeedbackAssetLabel(key: string, totalHintCount = 1): string {
  const direct = FEEDBACK_ASSET_LABELS[key];
  if (direct) return direct;
  const hintMatch = HINT_ASSET_KEY_RE.exec(key);
  if (hintMatch) {
    return totalHintCount > 1 ? `思路提示 ${hintMatch[1]}` : '思路提示';
  }
  return '反馈详情';
}

const SUCCESS_TONE = 'border-[var(--status-success-border)] bg-[var(--status-success-bg)] text-[var(--status-success-fg)]';
const WARNING_TONE = 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)]';
const DANGER_TONE = 'border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] text-[var(--status-danger-fg)]';
const INFO_TONE = 'border-[var(--status-info-border)] bg-[var(--status-info-bg)] text-[var(--status-info-fg)]';
const NEUTRAL_TONE = 'border-[var(--border-hairline)] bg-muted/60 text-muted-foreground';

const KNOWN_OUTCOME_BADGES: Readonly<Record<string, OutcomeBadge>> = {
  correct: { label: '回答正确', tone: SUCCESS_TONE },
  self_correct: { label: '自评正确', tone: SUCCESS_TONE },
  incorrect: { label: '需要订正', tone: DANGER_TONE },
  self_incorrect: { label: '自评需订正', tone: WARNING_TONE },
  self_wrong: { label: '自评需订正', tone: WARNING_TONE },
  partial: { label: '部分正确', tone: WARNING_TONE },
  incomplete: { label: '作答不完整', tone: DANGER_TONE },
  uncertain: { label: '待确认', tone: WARNING_TONE },
  unscorable: { label: '无法自动判分', tone: WARNING_TONE },
  unanswered: { label: '未作答', tone: NEUTRAL_TONE },
  pending: { label: '待老师批改', tone: WARNING_TONE },
  pending_review: { label: '待老师批改', tone: WARNING_TONE },
  pending_teacher: { label: '待老师批改', tone: WARNING_TONE },
  pending_self_review: { label: '待自评', tone: INFO_TONE },
};

const WRONG_OUTCOME_SET = new Set([
  'incorrect',
  'wrong',
  'partial',
  'incomplete',
  'uncertain',
  'unscorable',
]);

function extractExplicitTeacherMark(
  input: ClassifySettledNodeOutcomeInput,
): 'correct' | 'wrong' | null {
  const raw = input.teacherMark ?? input.reviewEntry?.teacherMark ?? null;
  if (raw === 'correct') return 'correct';
  if (raw === 'wrong' || raw === 'incorrect' || raw === 'partial') return 'wrong';
  const unitVerdicts = input.nodeView?.feedback?.unitVerdicts ?? [];
  const manualUnit = unitVerdicts.find((u) => u.winningLane === 'manual' && u.outcome !== undefined);
  if (manualUnit) {
    if (manualUnit.outcome === 'correct') return 'correct';
    if (manualUnit.outcome && WRONG_OUTCOME_SET.has(manualUnit.outcome)) return 'wrong';
  }
  const vf = input.nodeView?.feedback?.verdictFields;
  if (vf && Reflect.get(vf, 'winningLane') === 'manual') {
    const out = vf.outcome;
    if (out === 'correct') return 'correct';
    if (typeof out === 'string' && WRONG_OUTCOME_SET.has(out)) return 'wrong';
  }
  return null;
}

function hasExplicitNullSelfReview(input: ClassifySettledNodeOutcomeInput): boolean {
  if (input.selfReview === null) return true;
  if (input.selfReview !== undefined) return false;
  return input.reviewEntry !== undefined && input.reviewEntry !== null && input.reviewEntry.selfReview === null;
}

function extractExplicitSelfVerdict(
  input: ClassifySettledNodeOutcomeInput,
): 'correct' | 'wrong' | null {
  if (hasExplicitNullSelfReview(input)) return null;
  const raw = input.selfReview ?? input.reviewEntry?.selfReview ?? null;
  const verdict = typeof raw === 'string' ? raw : raw?.verdict ?? null;
  if (verdict === 'correct') return 'correct';
  if (verdict === 'wrong' || verdict === 'incorrect') return 'wrong';
  const unitVerdicts = input.nodeView?.feedback?.unitVerdicts ?? [];
  const selfUnit = unitVerdicts.find(
    (u) => (u.winningLane === 'self' || u.winningIsSelfAuthored === true) && u.outcome !== undefined,
  );
  if (selfUnit) {
    if (selfUnit.outcome === 'correct') return 'correct';
    if (selfUnit.outcome && WRONG_OUTCOME_SET.has(selfUnit.outcome)) return 'wrong';
  }
  const vf = input.nodeView?.feedback?.verdictFields;
  if (vf && (Reflect.get(vf, 'winningLane') === 'self' || Reflect.get(vf, 'winningIsSelfAuthored') === true)) {
    const out = vf.outcome;
    if (out === 'correct') return 'correct';
    if (typeof out === 'string' && WRONG_OUTCOME_SET.has(out)) return 'wrong';
  }
  return null;
}

export function classifySettledNodeOutcome(
  input: ClassifySettledNodeOutcomeInput,
): SettledNodeOutcomeKind {
  const { nodeView, answersReleased, isBlindNode = false, gradingPolicy } = input;
  if (isBlindNode) return 'blind_hidden';

  const teacherMark = extractExplicitTeacherMark(input);
  const selfVerdict = extractExplicitSelfVerdict(input);
  const hasNodeFeedback =
    nodeView?.feedback !== undefined || teacherMark !== null || selfVerdict !== null;
  if (!answersReleased && !hasNodeFeedback) return 'unreleased';

  if (teacherMark === 'correct') return 'correct';
  if (teacherMark === 'wrong') return 'wrong';
  if (selfVerdict === 'correct') return 'correct';
  if (selfVerdict === 'wrong') return 'wrong';

  const answered = isGradeableDelivery(selectEffectiveNodeDelivery(nodeView));
  if (gradingPolicy === 'reference_self' && hasExplicitNullSelfReview(input)) {
    return answered ? 'pending_self_review' : 'unanswered';
  }

  const rawOutcome = nodeView?.feedback?.verdictFields?.outcome;
  if (rawOutcome === 'correct') return 'correct';
  if (rawOutcome === 'partial') return 'wrong';
  if (!answered) return 'unanswered';

  if (typeof rawOutcome === 'string' && WRONG_OUTCOME_SET.has(rawOutcome)) {
    return 'wrong';
  }
  return gradingPolicy === 'reference_self' ? 'pending_self_review' : 'pending_teacher';
}

export function resolveSettledOutcomeBadge(
  input: ClassifySettledNodeOutcomeInput,
): OutcomeBadge | null {
  const kind = classifySettledNodeOutcome(input);
  if (kind === 'unreleased' || kind === 'blind_hidden') return null;
  if (kind === 'unanswered') return formatOutcomeBadge('unanswered');
  if (kind === 'pending_self_review') return formatOutcomeBadge('pending_self_review');
  if (kind === 'pending_teacher') return formatOutcomeBadge('pending_teacher');

  const teacherMark = extractExplicitTeacherMark(input);
  const selfVerdict = extractExplicitSelfVerdict(input);
  if (teacherMark === null && selfVerdict !== null) {
    return formatOutcomeBadge(selfVerdict === 'correct' ? 'self_correct' : 'self_incorrect');
  }
  if (kind === 'correct') return formatOutcomeBadge('correct');
  const rawOutcome = input.nodeView?.feedback?.verdictFields?.outcome;
  return formatOutcomeBadge(
    typeof rawOutcome === 'string' && WRONG_OUTCOME_SET.has(rawOutcome) ? rawOutcome : 'incorrect',
  );
}

export function resolveFeedbackReleaseNotice(input: {
  readonly feedbackReleased: boolean;
  readonly hasReferenceAnswer: boolean;
  readonly gradingPolicy?: string | undefined;
  readonly hasTeacherVerdict?: boolean | undefined;
  readonly effectiveDeadline?: string | undefined;
  readonly deadlinePassed?: boolean | undefined;
  readonly answerRelease?: string | undefined;
}): FeedbackReleaseNotice | null {
  if (!input.feedbackReleased) {
    const waitingForDeadline =
      input.answerRelease === 'after_due' ||
      (typeof input.effectiveDeadline === 'string' &&
        input.effectiveDeadline.length > 0 &&
        input.deadlinePassed === false);
    return waitingForDeadline
      ? { kind: 'after_due', text: '参考答案与解析将于截止后公布' }
      : { kind: 'restricted', text: '参考答案与解析当前受限暂不展示' };
  }
  if (input.hasReferenceAnswer) return null;
  if (input.gradingPolicy === 'manual_only' && !input.hasTeacherVerdict) {
    return { kind: 'manual_only_pending', text: '本题暂无参考答案，等待老师批改' };
  }
  return { kind: 'no_reference', text: '本题暂无参考答案' };
}

export function makeStableOpId(prefix: string): OperationId {
  const rand = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}` as OperationId;
}

export function formatOutcomeBadge(outcome: unknown): OutcomeBadge | null {
  if (typeof outcome !== 'string' || outcome.length === 0) return null;
  return KNOWN_OUTCOME_BADGES[outcome] ?? { label: outcome, tone: INFO_TONE };
}

export function buildToolPlacement(
  base: ToolPlacementConfig | undefined,
  registeredIds: readonly string[],
): ToolPlacementConfig {
  const out: Record<string, ToolPlacementOverride> = {};
  for (const id of new Set([...registeredIds, ...Object.keys(base ?? {})])) {
    const prev = base?.[id];
    out[id] = {
      ...(prev ?? {}),
      enabled: prev?.enabled ?? true,
      mount: prev?.mount ?? 'block-header',
    };
  }
  return out;
}

function unwrapObjectDirectField(obj: Record<string, unknown>): string | null {
  if (typeof obj['body'] === 'string') {
    const title = typeof obj['title'] === 'string' ? obj['title'].trim() : '';
    if (title.length > 0) {
      return obj['body'].length > 0 ? `${title}\n\n${obj['body']}` : title;
    }
    return obj['body'];
  }
  for (const key of ['finalAnswer', 'answer', 'referenceMd', 'content', 'text', 'title'] as const) {
    if (typeof obj[key] === 'string') return obj[key];
  }
  const val = obj['value'];
  if (typeof val === 'string' || typeof val === 'boolean' || typeof val === 'number') return String(val);
  return null;
}

function unwrapObjectAnswerValue(obj: Record<string, unknown>, raw: unknown): string {
  const direct = unwrapObjectDirectField(obj);
  if (direct !== null) return direct;
  const fillBlanks = extractStructuredFillBlanks(obj);
  if (fillBlanks !== null) {
    return JSON.stringify({ kind: 'fill', values: fillBlanks });
  }
  return JSON.stringify(raw);
}

export function unwrapLegacyAnswerValue(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'boolean' || typeof raw === 'number') return String(raw);
  if (Array.isArray(raw)) {
    const fillBlanks = extractStructuredFillBlanks(raw);
    return fillBlanks !== null ? JSON.stringify({ kind: 'fill', values: fillBlanks }) : JSON.stringify(raw);
  }
  if (typeof raw === 'object') return unwrapObjectAnswerValue(raw as Record<string, unknown>, raw);
  const str = String(raw);
  const parsed = parseBraceJsonRecord(str);
  return parsed ? unwrapLegacyAnswerValue(parsed) : str;
}

function tryFormatQuestionAnswers(candidate: unknown, labels?: FeedbackAnswerLabels): string | null {
  const parsed = parseQuestionAnswersCandidate(candidate);
  if (!parsed) return null;
  return formatQuestionAnswers(parsed, {
    mathify: mathifyAnswerText,
    ...(labels ? { labels } : {}),
  });
}

export function formatFeedbackAssetMarkdown(raw: unknown, labels?: FeedbackAnswerLabels): string {
  const directStructured = tryFormatQuestionAnswers(raw, labels);
  if (directStructured !== null) return directStructured;

  const studentFillBlanks = extractStructuredFillBlanks(raw);
  if (studentFillBlanks !== null) {
    if (studentFillBlanks.length === 0) return '';
    if (studentFillBlanks.length === 1) {
      return mathifyAnswerText(studentFillBlanks[0] ?? '');
    }
    return studentFillBlanks
      .map((val, idx) => `第 ${idx + 1} 空：${val.trim() ? mathifyAnswerText(val.trim()) : '未作答'}`)
      .join('；');
  }

  const unwrapped = typeof raw === 'boolean' ? String(raw) : unwrapLegacyAnswerValue(raw);
  const structured = tryFormatQuestionAnswers(unwrapped, labels);
  if (structured !== null) return structured;
  const norm = unwrapped.trim().toLowerCase();
  if (norm === 'true') return '对';
  if (norm === 'false') return '错';
  return mathifyAnswerText(unwrapped);
}

function seedEntryScalarDraft(nodeId: string, entry: DeliveryFact['entries'][number], seeded: Record<string, string>): void {
  const key = `${nodeId}:${entry.slotId}`;
  if (key in seeded) return;
  const payload = entry.payload.kind === 'reuse_delivery' ? entry.payload.frozenPayload : entry.payload;
  if (!payload || payload.kind === 'explicit_blank') {
    seeded[key] = '';
    return;
  }
  if (payload.kind === 'scalar' && payload.value !== undefined && payload.value !== null) {
    seeded[key] = unwrapLegacyAnswerValue(payload.value);
  }
}

function seedNodeScalarDrafts(nodeId: string, nodeView: ProjectedNodeView, seeded: Record<string, string>): void {
  const effective = selectEffectiveNodeDelivery(nodeView);
  if (effective) {
    for (const entry of effective.entries) seedEntryScalarDraft(nodeId, entry, seeded);
  }
  const deliveries = nodeView.attempts?.at(-1)?.deliveries ?? [];
  for (let i = deliveries.length - 1; i >= 0; i--) {
    const delivery = deliveries[i];
    if (!delivery) continue;
    for (const entry of delivery.entries) seedEntryScalarDraft(nodeId, entry, seeded);
  }
}

export function extractScalarDraftsFromView(view: ProjectedView): Record<string, string> {
  const seeded: Record<string, string> = {};
  if (!view.nodes) return seeded;
  for (const [nodeId, nodeView] of Object.entries(view.nodes)) {
    seedNodeScalarDrafts(nodeId, nodeView, seeded);
  }
  return seeded;
}

export function partitionNodeMaterialRefs(
  materialRefs: PublicRunSpec['nodes'][number]['materialRefs'],
  publicItems?: MaterialRefItemLookup,
): PartitionedNodeMaterialRefs {
  if (!publicItems) {
    return { beforeLectures: [], passageMaterials: materialRefs, afterLectures: [] };
  }
  const beforeLectures: PublicRunSpec['nodes'][number]['materialRefs'][number][] = [];
  const passageMaterials: PublicRunSpec['nodes'][number]['materialRefs'][number][] = [];
  const afterLectures: PublicRunSpec['nodes'][number]['materialRefs'][number][] = [];
  for (const ref of materialRefs) {
    const item = publicItems.get(`${ref.itemId}@${ref.version}`);
    if (item?.kind === 'ownclass.lecture') {
      const pos =
        typeof item.publicPayload === 'object' && item.publicPayload !== null && !Array.isArray(item.publicPayload)
          ? (item.publicPayload as Record<string, unknown>)['position']
          : undefined;
      if (pos === 'after') afterLectures.push(ref);
      else beforeLectures.push(ref);
    } else {
      passageMaterials.push(ref);
    }
  }
  return { beforeLectures, passageMaterials, afterLectures };
}

export function groupNodeSegments(
  nodes: PublicRunSpec['nodes'],
  publicItems?: MaterialRefItemLookup,
): NodeSegment[] {
  const segments: NodeSegment[] = [];
  nodes.forEach((nodeSpec, idx) => {
    const { passageMaterials } = partitionNodeMaterialRefs(nodeSpec.materialRefs, publicItems);
    const materialKey = passageMaterials.map((r) => `${r.itemId}@${r.version}`).join('|');
    const prev = segments.at(-1);
    if (materialKey.length > 0 && prev && prev.materialKey === materialKey) prev.items.push({ nodeSpec, idx });
    else segments.push({ materialKey, materialRefs: passageMaterials, items: [{ nodeSpec, idx }] });
  });
  return segments;
}

export function resolveQuestionPillStatus(
  outcome: unknown,
  hasSubmission: boolean,
  completionState: 'empty' | 'partial' | 'filled' | boolean,
  completionText?: string,
): { readonly status: QuestionPillStatus; readonly statusText: string } {
  if (outcome === 'correct') return { status: 'correct', statusText: '回答正确' };
  if (typeof outcome === 'string' && WRONG_OUTCOME_SET.has(outcome)) {
    return { status: 'incorrect', statusText: '待订正' };
  }
  if (hasSubmission) return { status: 'submitted', statusText: '已提交' };
  const state =
    typeof completionState === 'boolean'
      ? completionState
        ? 'filled'
        : 'empty'
      : completionState;
  if (state === 'filled') return { status: 'answered', statusText: completionText ?? '已填写' };
  if (state === 'partial') return { status: 'partial', statusText: completionText ?? '部分填写' };
  return { status: 'empty', statusText: completionText ?? '未填写' };
}

export function resolveWorkspaceSaveIndicator(
  readOnly: boolean,
  hasPending: boolean,
  draftReceipt: string,
): WorkspaceSaveIndicator | undefined {
  if (readOnly) return { tone: 'readonly', label: '已交卷 · 只读' };
  if (hasPending) return { tone: 'saving', label: '正在保存…' };
  if (draftReceipt === 'write_error') return { tone: 'error', label: '本机草稿保存失败' };
  if (draftReceipt === 'saved') return { tone: 'saved', label: '草稿已存到本机' };
  return { tone: 'saved', label: '全部已保存' };
}

export function deriveNodeFlags(nodeView: ProjectedNodeView, readOnly: boolean, hintCount: number) {
  const canSubmit = !readOnly && nodeView.allowedCommands.includes('submit_delivery');
  const canAmend = !readOnly && nodeView.allowedCommands.includes('amend_delivery');
  const hasDeliveries = (nodeView.attempts?.at(-1)?.deliveries.length ?? 0) > 0;
  const unlockedHintCount = Object.keys(nodeView.feedback?.assets ?? {}).filter((k) => /^hint_\d+$/.test(k)).length;
  const remainingHints = Math.max(0, hintCount - unlockedHintCount);
  return {
    canWrite: canSubmit || canAmend,
    canAmendOpen: canAmend && Boolean(nodeView.currentOpenAttemptId),
    canHint: !readOnly && nodeView.allowedCommands.includes('request_hint') && remainingHints > 0,
    remainingHints,
    showSealedScratch: readOnly || hasDeliveries,
  };
}

export function resolveReviewStripeClass(
  nodeView: ProjectedNodeView,
  answersReleased: boolean,
  readOnly: boolean,
  answered: boolean,
  reviewEntry?: SettledReviewOverrideInput | null,
): string {
  const input: ClassifySettledNodeOutcomeInput = {
    nodeView,
    readOnly,
    answersReleased,
    reviewEntry,
  };
  const explicitTeacher = extractExplicitTeacherMark(input);
  const explicitSelf = extractExplicitSelfVerdict(input);
  const showSemanticStripe =
    readOnly ||
    nodeView.feedback?.verdictFields !== undefined ||
    nodeView.hasPendingEval ||
    explicitTeacher !== null ||
    explicitSelf !== null;
  if (!showSemanticStripe) return '';
  const released =
    answersReleased ||
    nodeView.feedback !== undefined ||
    explicitTeacher !== null ||
    explicitSelf !== null;
  if (!released) {
    return answered ? 'border-l-[6px] border-l-sky-400' : 'border-l-[6px] border-l-muted';
  }
  if (explicitTeacher === 'correct' || explicitSelf === 'correct') {
    return 'border-l-[6px] border-l-emerald-500';
  }
  if (explicitTeacher === 'wrong' || explicitSelf === 'wrong') {
    return 'border-l-[6px] border-l-red-500';
  }
  if (reviewEntry?.selfReviewAllowed === true && hasExplicitNullSelfReview(input)) {
    return answered ? 'border-l-[6px] border-l-amber-400' : 'border-l-[6px] border-l-muted';
  }
  const outcome = nodeView.feedback?.verdictFields?.outcome;
  if (outcome === 'correct') return 'border-l-[6px] border-l-emerald-500';
  if (!answered && outcome !== 'partial') return 'border-l-[6px] border-l-muted';
  if (typeof outcome === 'string' && WRONG_OUTCOME_SET.has(outcome)) {
    return 'border-l-[6px] border-l-red-500';
  }
  return 'border-l-[6px] border-l-amber-400';
}

export function resolveCardClassNames(
  inMaterialSplit: boolean,
  sideBySideScratch: boolean,
  isDockedOpen: boolean,
  reviewStripeClass: string,
) {
  const dockWidth = inMaterialSplit
    ? 'w-full'
    : isDockedOpen
      ? sideBySideScratch
        ? 'mx-auto w-full max-w-[1680px]'
        : 'mx-auto w-full max-w-[1280px]'
      : sideBySideScratch
        ? 'mx-auto w-full max-w-[1360px]'
        : 'w-full';
  return {
    wrapper: 'scroll-mt-20 w-full',
    dock: dockWidth,
    card: `min-w-0 w-full space-y-3 rounded-[8px] border border-border bg-card px-4 py-3 text-card-foreground sm:px-5 sm:py-4 ${reviewStripeClass}`.trim(),
  };
}
