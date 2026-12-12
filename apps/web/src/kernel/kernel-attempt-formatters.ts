/**
 * Pure formatting, tool-placement derivation, 7-state settled outcome classification,
 * and answer unwrapping helpers for KernelAttemptWorkspace.
 */
import type { DeliveryFact, OperationId, ProjectedNodeView, ProjectedView } from '@learning-kernel/core';
import type { PublicRunSpec, ToolPlacementConfig, ToolPlacementOverride } from '@ownclass/web-sdk';
import {
  formatQuestionAnswers,
  isGradeableDelivery,
  questionAnswersSchema,
  selectEffectiveNodeDelivery,
} from '@tutor/contract';
import type { QuestionPillStatus } from '@/components/patterns/QuestionPillStrip';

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

export interface ClassifySettledNodeOutcomeInput {
  readonly nodeView: ProjectedNodeView | undefined;
  readonly readOnly: boolean;
  readonly answersReleased: boolean;
  readonly isBlindNode?: boolean | undefined;
  readonly gradingPolicy?: string | undefined;
}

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

const WARNING_TONE = 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)]';
const DANGER_TONE = 'border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] text-[var(--status-danger-fg)]';
const INFO_TONE = 'border-[var(--status-info-border)] bg-[var(--status-info-bg)] text-[var(--status-info-fg)]';
const NEUTRAL_TONE = 'border-[var(--border-hairline)] bg-muted/60 text-muted-foreground';

const KNOWN_OUTCOME_BADGES: Readonly<Record<string, OutcomeBadge>> = {
  correct: {
    label: '回答正确',
    tone: 'border-[var(--status-success-border)] bg-[var(--status-success-bg)] text-[var(--status-success-fg)]',
  },
  incorrect: {
    label: '需要订正',
    tone: DANGER_TONE,
  },
  partial: {
    label: '部分正确',
    tone: WARNING_TONE,
  },
  incomplete: {
    label: '作答不完整',
    tone: DANGER_TONE,
  },
  uncertain: {
    label: '待确认',
    tone: WARNING_TONE,
  },
  unscorable: {
    label: '无法自动判分',
    tone: WARNING_TONE,
  },
  unanswered: {
    label: '未作答',
    tone: NEUTRAL_TONE,
  },
  pending: {
    label: '待老师批改',
    tone: WARNING_TONE,
  },
  pending_review: {
    label: '待老师批改',
    tone: WARNING_TONE,
  },
  pending_teacher: {
    label: '待老师批改',
    tone: WARNING_TONE,
  },
  pending_self_review: {
    label: '待自评',
    tone: INFO_TONE,
  },
};

const WRONG_OUTCOME_SET = new Set([
  'incorrect',
  'partial',
  'incomplete',
  'uncertain',
  'unscorable',
]);

export function classifySettledNodeOutcome(
  input: ClassifySettledNodeOutcomeInput,
): SettledNodeOutcomeKind {
  const { nodeView, answersReleased, isBlindNode = false, gradingPolicy } = input;
  if (isBlindNode) return 'blind_hidden';
  const hasNodeFeedback = nodeView?.feedback !== undefined;
  if (!answersReleased && !hasNodeFeedback) return 'unreleased';

  const rawOutcome = nodeView?.feedback?.verdictFields?.outcome;
  if (rawOutcome === 'correct') return 'correct';

  const answered = isGradeableDelivery(selectEffectiveNodeDelivery(nodeView));
  if (!answered) return 'unanswered';

  if (typeof rawOutcome === 'string' && WRONG_OUTCOME_SET.has(rawOutcome)) {
    return 'wrong';
  }
  return gradingPolicy === 'reference_self' ? 'pending_self_review' : 'pending_teacher';
}

export function makeStableOpId(prefix: string): OperationId {
  const rand = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}` as OperationId;
}

export function formatOutcomeBadge(outcome: unknown): OutcomeBadge | null {
  if (typeof outcome !== 'string' || outcome.length === 0) return null;
  return KNOWN_OUTCOME_BADGES[outcome] ?? {
    label: outcome,
    tone: INFO_TONE,
  };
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
  for (const key of ['finalAnswer', 'answer', 'referenceMd', 'content', 'text'] as const) {
    if (typeof obj[key] === 'string') return obj[key];
  }
  const val = obj['value'];
  if (typeof val === 'string' || typeof val === 'boolean' || typeof val === 'number') return String(val);
  return null;
}

function unwrapObjectAnswerValue(obj: Record<string, unknown>, raw: unknown): string {
  const direct = unwrapObjectDirectField(obj);
  if (direct !== null) return direct;
  const arr = Array.isArray(obj['values']) ? obj['values'] : Array.isArray(obj['blanks']) ? obj['blanks'] : null;
  if (arr) return arr.map((item) => String(item ?? '')).join('，');
  return JSON.stringify(raw);
}

function parseBraceJsonObject(str: string): Record<string, unknown> | null {
  const trimmed = str.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function unwrapLegacyAnswerValue(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'boolean' || typeof raw === 'number') return String(raw);
  if (typeof raw === 'object') return unwrapObjectAnswerValue(raw as Record<string, unknown>, raw);
  const str = String(raw);
  const parsed = parseBraceJsonObject(str);
  return parsed ? unwrapLegacyAnswerValue(parsed) : str;
}

function tryFormatQuestionAnswers(candidate: unknown, labels?: FeedbackAnswerLabels): string | null {
  let obj: unknown = candidate;
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  const parsed = questionAnswersSchema.safeParse(obj);
  return parsed.success ? formatQuestionAnswers(parsed.data, labels ? { labels } : undefined) : null;
}

export function formatFeedbackAssetMarkdown(raw: unknown, labels?: FeedbackAnswerLabels): string {
  const directStructured = tryFormatQuestionAnswers(raw, labels);
  if (directStructured !== null) return directStructured;
  const unwrapped = typeof raw === 'boolean' ? String(raw) : unwrapLegacyAnswerValue(raw);
  const structured = tryFormatQuestionAnswers(unwrapped, labels);
  if (structured !== null) return structured;
  const norm = unwrapped.trim().toLowerCase();
  if (norm === 'true') return '对';
  if (norm === 'false') return '错';
  return unwrapped;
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
  draftReceipt: string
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
): string {
  const showSemanticStripe =
    readOnly ||
    nodeView.feedback?.verdictFields !== undefined ||
    nodeView.hasPendingEval;
  if (!showSemanticStripe) return '';
  const released = answersReleased || nodeView.feedback !== undefined;
  if (!released) {
    return answered
      ? 'border-l-[6px] border-l-sky-400'
      : 'border-l-[6px] border-l-muted';
  }
  const outcome = nodeView.feedback?.verdictFields?.outcome;
  if (outcome === 'correct') return 'border-l-[6px] border-l-emerald-500';
  if (!answered) return 'border-l-[6px] border-l-muted';
  if (
    outcome === 'incorrect' ||
    outcome === 'partial' ||
    outcome === 'incomplete' ||
    outcome === 'uncertain' ||
    outcome === 'unscorable'
  ) {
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
