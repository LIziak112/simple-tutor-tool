/**
 * Pure formatting, tool-placement derivation, and answer unwrapping helpers
 * for KernelAttemptWorkspace.
 */
import type { DeliveryFact, OperationId, ProjectedView } from '@learning-kernel/core';
import type { PublicRunSpec, ToolPlacementConfig, ToolPlacementOverride } from '@ownclass/web-sdk';
import { formatQuestionAnswers, matchingAnswersSchema, orderingAnswersSchema } from '@tutor/contract';
import { z } from 'zod';
import type { QuestionPillStatus } from '@/components/patterns/QuestionPillStrip';

export type ToolPresetMode = 'block-header' | 'page-header' | 'hidden';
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
  | { readonly tone: 'saved'; readonly label: '草稿已存到本机' };
export type FeedbackAnswerLabels = NonNullable<Parameters<typeof formatQuestionAnswers>[1]>['labels'];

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

const KNOWN_OUTCOME_BADGES: Readonly<Record<string, OutcomeBadge>> = {
  correct: {
    label: '回答正确',
    tone: 'border-[var(--status-success-border)] bg-[var(--status-success-bg)] text-[var(--status-success-fg)]',
  },
  incorrect: {
    label: '需要订正',
    tone: 'border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] text-[var(--status-danger-fg)]',
  },
  pending: {
    label: '待老师批改',
    tone: 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)]',
  },
  pending_review: {
    label: '待老师批改',
    tone: 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)]',
  },
};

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
    tone: 'border-[var(--status-info-border)] bg-[var(--status-info-bg)] text-[var(--status-info-fg)]',
  };
}

export function inferInitialToolMode(base: ToolPlacementConfig | undefined): ToolPresetMode {
  if (!base) return 'block-header';
  const vals = Object.values(base);
  if (vals.length > 0 && vals.every((v) => v.enabled === false)) return 'hidden';
  if (vals.some((v) => v.enabled !== false && v.mount === 'page-header')) return 'page-header';
  return 'block-header';
}

function buildSingleToolOverride(prev: ToolPlacementOverride | undefined, mode: ToolPresetMode): ToolPlacementOverride {
  if (mode === 'hidden') return { ...(prev ?? {}), enabled: false };
  return { ...(prev ?? {}), enabled: prev?.enabled ?? true, mount: mode };
}

export function buildToolPlacement(
  base: ToolPlacementConfig | undefined,
  mode: ToolPresetMode,
  registeredIds: readonly string[]
): ToolPlacementConfig {
  const out: Record<string, ToolPlacementOverride> = {};
  for (const id of new Set([...registeredIds, ...Object.keys(base ?? {})])) {
    out[id] = buildSingleToolOverride(base?.[id], mode);
  }
  return out;
}

function unwrapObjectDirectField(obj: Record<string, unknown>): string | null {
  for (const key of ['finalAnswer', 'content', 'text'] as const) {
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

const structuredReferenceSchema = z.union([matchingAnswersSchema, orderingAnswersSchema]);

function tryFormatStructuredReference(unwrapped: string, labels?: FeedbackAnswerLabels): string | null {
  if (!unwrapped.startsWith('{')) return null;
  try {
    const parsed = structuredReferenceSchema.safeParse(JSON.parse(unwrapped));
    return parsed.success ? formatQuestionAnswers(parsed.data, labels ? { labels } : undefined) : null;
  } catch {
    return null;
  }
}

export function formatFeedbackAssetMarkdown(raw: unknown, labels?: FeedbackAnswerLabels): string {
  const unwrapped = typeof raw === 'boolean' ? String(raw) : unwrapLegacyAnswerValue(raw);
  const structured = tryFormatStructuredReference(unwrapped, labels);
  if (structured !== null) return structured;
  const norm = unwrapped.trim().toLowerCase();
  if (norm === 'true') return '正确';
  if (norm === 'false') return '错误';
  return unwrapped;
}

function seedEntryScalarDraft(nodeId: string, entry: DeliveryFact['entries'][number], seeded: Record<string, string>): void {
  const key = `${nodeId}:${entry.slotId}`;
  if (key in seeded) return;
  const payload = entry.payload.kind === 'reuse_delivery' ? entry.payload.frozenPayload : entry.payload;
  if (payload?.kind === 'scalar' && payload.value !== undefined && payload.value !== null) {
    seeded[key] = unwrapLegacyAnswerValue(payload.value);
  }
}

function seedNodeScalarDrafts(nodeId: string, deliveries: readonly DeliveryFact[], seeded: Record<string, string>): void {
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
    seedNodeScalarDrafts(nodeId, nodeView.attempts?.at(-1)?.deliveries ?? [], seeded);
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
  hasLocalDraft: boolean
): { readonly status: QuestionPillStatus; readonly statusText: string } {
  if (outcome === 'correct') return { status: 'correct', statusText: '回答正确' };
  if (outcome === 'incorrect') return { status: 'incorrect', statusText: '待订正' };
  if (hasSubmission) return { status: 'submitted', statusText: '已提交' };
  if (hasLocalDraft) return { status: 'partial', statusText: '草稿已填' };
  return { status: 'empty', statusText: '未作答' };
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
  return undefined;
}
