import { TEACHER_QUICK_COMMENT_TAGS, UI_COPY } from '@/lib/copy';
import {
  KERNEL_ID_PATTERN,
  type DeliveryId, type FactId, type NodeId, type ObjectiveId, type OperationId,
  type ProjectedNodeView, type ProjectedView, type RunId, type SlotId, type VerdictOutcome, type VerdictTarget,
} from '@learning-kernel/core';
import type { OwnClassKernelClient } from '@ownclass/web-sdk';
import type { TeacherAttemptDetailData } from '@tutor/contract';
import { Check, RotateCcw, X } from 'lucide-react';
import { useId, useState } from 'react';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { SolutionFold } from '@/features/question-display/SolutionFold';
import {
  createScopedWebStorageKV,
  formatScopedStorageKey,
  normalizeStorageScopePart,
} from '@/lib/scoped-web-storage';

const verdictOutcomeSchema = z.enum(['correct', 'incorrect', 'partial', 'incomplete', 'uncertain', 'unscorable']);

const manualTargetGroupSchema = z.object({
  unitId: z.string().min(1),
  objectiveId: z.string().min(1).optional(),
  latestCasRevision: z.number().int().nonnegative(),
  activeManualFactIds: z.array(z.string().min(1)),
});

const teacherSlotReviewSchema = z.object({
  defaultUnitId: z.string().min(1),
  defaultUnitLatestCasRevision: z.number().int().nonnegative(),
  manualTargets: z.array(manualTargetGroupSchema),
  outcome: verdictOutcomeSchema.nullable(),
  rationale: z.string().nullable(),
  hasAutoVerdict: z.boolean(),
});

export interface TeacherManualTargetGroupState {
  readonly unitId: string;
  readonly objectiveId?: ObjectiveId;
  readonly latestCasRevision: number;
  readonly activeManualFactIds: readonly string[];
}

export interface SlotManualLedgerState {
  readonly defaultUnitId: string;
  readonly manualTargets: readonly TeacherManualTargetGroupState[];
  readonly outcome: VerdictOutcome | null;
  readonly rationale: string | null;
}

/** 本地仅记录命令回执元数据（历史 append_only factId、单槽最新 runSeq 与无 unitVerdicts 门户的评语兜底），绝不缓存覆盖 view 的独立 outcome */
export interface SlotReceiptMeta {
  readonly manualTargets: readonly TeacherManualTargetGroupState[];
  readonly rationale: string | null;
  readonly latestRunSeq?: number;
}

export interface TeacherGradingOpStorageScope {
  readonly accountId?: string | null | undefined;
  readonly namespaceId?: string | null | undefined;
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseVerdictOutcome(raw: unknown): VerdictOutcome | null {
  const parsed = verdictOutcomeSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

const TEACHER_GRADING_OPS_PREFIX = 'ownclass:teacher-grading-ops:v1:';

const teacherGradingOpsKV = createScopedWebStorageKV<Record<string, string>>({
  area: 'session',
  validate: (raw) => {
    if (!isPlainObj(raw)) return null;
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'string' && v.length > 0 && v.length <= 128 && KERNEL_ID_PATTERN.test(v)) {
        clean[k] = v;
      }
    }
    return clean;
  },
});

export function teacherGradingOpStorageKey(
  runId: RunId,
  scope?: TeacherGradingOpStorageScope,
): string {
  const namespacePart = normalizeStorageScopePart(scope?.namespaceId) ?? 'default';
  const accountPart = normalizeStorageScopePart(scope?.accountId) ?? 'anonymous';
  return formatScopedStorageKey(TEACHER_GRADING_OPS_PREFIX, [namespacePart, accountPart, runId]);
}

export function readPersistedTeacherOpIds(
  runId: RunId,
  scope?: TeacherGradingOpStorageScope,
): Map<string, OperationId> {
  const out = new Map<string, OperationId>();
  const stored = teacherGradingOpsKV.get(teacherGradingOpStorageKey(runId, scope));
  if (!stored) return out;
  for (const [k, v] of Object.entries(stored)) {
    out.set(k, v as OperationId);
  }
  return out;
}

export function writePersistedTeacherOpIds(
  runId: RunId,
  map: ReadonlyMap<string, OperationId>,
  scope?: TeacherGradingOpStorageScope,
): void {
  const storageKey = teacherGradingOpStorageKey(runId, scope);
  if (map.size === 0) {
    teacherGradingOpsKV.remove(storageKey);
    return;
  }
  const serialized: Record<string, string> = {};
  for (const [k, v] of map.entries()) {
    serialized[k] = v;
  }
  teacherGradingOpsKV.set(storageKey, serialized);
}

export function makeTeacherOpId(prefix: string): OperationId {
  const rand = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}` as OperationId;
}

export function extractVerdictReceipt(
  rawFact: unknown,
): { readonly factId: string; readonly casRevision: number; readonly runSeq?: number } | null {
  if (!isPlainObj(rawFact) || typeof rawFact['factId'] !== 'string' || typeof rawFact['casRevision'] !== 'number') {
    return null;
  }
  return {
    factId: rawFact['factId'],
    casRevision: rawFact['casRevision'],
    ...(typeof rawFact['runSeq'] === 'number' ? { runSeq: rawFact['runSeq'] } : {}),
  };
}

export function parseTeacherReviewMap(raw: unknown): Readonly<Record<string, SlotManualLedgerState>> {
  if (!isPlainObj(raw)) return {};
  const out: Record<string, SlotManualLedgerState> = {};
  for (const [key, val] of Object.entries(raw)) {
    const parsed = teacherSlotReviewSchema.safeParse(val);
    if (!parsed.success) continue;
    out[key] = {
      defaultUnitId: parsed.data.defaultUnitId,
      manualTargets: parsed.data.manualTargets.map((g) => ({
        unitId: g.unitId,
        ...(g.objectiveId !== undefined ? { objectiveId: g.objectiveId as ObjectiveId } : {}),
        latestCasRevision: g.latestCasRevision,
        activeManualFactIds: g.activeManualFactIds,
      })),
      outcome: parsed.data.outcome,
      rationale: parsed.data.rationale,
    };
  }
  return out;
}

export function resolveInitialSlotLedger(
  slotId: SlotId,
  deliveryId: DeliveryId | undefined,
  parsedTeacherReview: Readonly<Record<string, SlotManualLedgerState>>,
  nodeView: ProjectedNodeView,
  questionMetaRow?: TeacherAttemptDetailData['questions'][number] | undefined,
  receiptMeta?: SlotReceiptMeta | undefined,
): SlotManualLedgerState {
  const slotKey = deliveryId ? `${deliveryId}:${slotId}` : '';
  const fromBootstrap = slotKey ? parsedTeacherReview[slotKey] : undefined;

  if (nodeView.feedback?.unitVerdicts !== undefined) {
    const slotUnits = nodeView.feedback.unitVerdicts.filter(
      (u) => u.target.scope === 'slot' && u.target.deliveryId === deliveryId && u.target.slotId === slotId,
    );
    const defaultUnitId = slotUnits[0]?.target.unitId ?? fromBootstrap?.defaultUnitId ?? `auto_${slotId}`;
    const manualGroups: TeacherManualTargetGroupState[] = [];
    let manualOutcome: VerdictOutcome | null = null;
    let manualRationale: string | null = null;

    for (const u of slotUnits) {
      if (u.winningLane === 'manual') {
        manualOutcome = u.outcome ?? null;
        manualRationale = u.rationale ?? null;
        if (typeof u.winningFactId === 'string' && typeof u.latestCasRevision === 'number') {
          const matchGroup = (groups: readonly TeacherManualTargetGroupState[] | undefined) =>
            groups?.find((g) => g.unitId === u.target.unitId && (g.objectiveId ?? undefined) === u.target.objectiveId);
          const priorIds =
            matchGroup(receiptMeta?.manualTargets)?.activeManualFactIds ??
            matchGroup(fromBootstrap?.manualTargets)?.activeManualFactIds ??
            [];
          const winIdx = priorIds.indexOf(u.winningFactId);
          const activeManualFactIds = winIdx >= 0 ? priorIds.slice(0, winIdx + 1) : [...priorIds, u.winningFactId];
          manualGroups.push({
            unitId: u.target.unitId,
            ...(u.target.objectiveId !== undefined ? { objectiveId: u.target.objectiveId } : {}),
            latestCasRevision: u.latestCasRevision,
            activeManualFactIds,
          });
        }
      }
    }
    return { defaultUnitId, manualTargets: manualGroups, outcome: manualOutcome, rationale: manualRationale };
  }

  const defaultUnitId = fromBootstrap?.defaultUnitId ?? `auto_${slotId}`;
  const projectedOutcome = parseVerdictOutcome(nodeView.feedback?.verdictFields?.outcome);
  if (projectedOutcome === null) {
    return { defaultUnitId, manualTargets: [], outcome: null, rationale: null };
  }
  const fallbackSource = receiptMeta ?? fromBootstrap;
  return {
    defaultUnitId,
    manualTargets: fallbackSource?.manualTargets ?? [],
    outcome: projectedOutcome,
    rationale: fallbackSource ? fallbackSource.rationale : (questionMetaRow?.teacherComment ?? null),
  };
}

export function applyManualAssertReceipt(
  prev: SlotReceiptMeta | undefined,
  currentLedger: Pick<SlotManualLedgerState, 'manualTargets' | 'rationale'>,
  target: Extract<VerdictTarget, { scope: 'slot' }>,
  trimmedComment: string,
  receipt: { readonly factId: string; readonly casRevision: number; readonly runSeq?: number } | null,
): SlotReceiptMeta {
  const baseGroups = prev?.manualTargets ?? currentLedger.manualTargets;
  const priorRationale = prev !== undefined ? prev.rationale : currentLedger.rationale;
  const staleByRunSeq =
    receipt?.runSeq !== undefined &&
    prev?.latestRunSeq !== undefined &&
    receipt.runSeq < prev.latestRunSeq;
  const existingGroup = baseGroups.find(
    (g) => g.unitId === target.unitId && (g.objectiveId ?? undefined) === target.objectiveId,
  );
  const staleByCas =
    receipt !== null &&
    existingGroup !== undefined &&
    receipt.casRevision < existingGroup.latestCasRevision;
  const isStaleForSlot = staleByRunSeq || staleByCas;

  const nextGroups = [...baseGroups];
  if (receipt) {
    const idx = nextGroups.findIndex(
      (g) => g.unitId === target.unitId && (g.objectiveId ?? undefined) === target.objectiveId,
    );
    if (idx >= 0) {
      const existing = nextGroups[idx]!;
      nextGroups.splice(idx, 1);
      nextGroups.push({
        unitId: existing.unitId,
        ...(existing.objectiveId !== undefined ? { objectiveId: existing.objectiveId } : {}),
        latestCasRevision: Math.max(existing.latestCasRevision, receipt.casRevision),
        activeManualFactIds: existing.activeManualFactIds.includes(receipt.factId)
          ? existing.activeManualFactIds
          : [...existing.activeManualFactIds, receipt.factId],
      });
    } else {
      nextGroups.push({
        unitId: target.unitId,
        ...(target.objectiveId !== undefined ? { objectiveId: target.objectiveId } : {}),
        latestCasRevision: receipt.casRevision,
        activeManualFactIds: [receipt.factId],
      });
    }
  }

  const nextRationale = isStaleForSlot
    ? priorRationale
    : (trimmedComment.length > 0 ? trimmedComment : null);
  const nextLatestRunSeq = isStaleForSlot
    ? prev?.latestRunSeq
    : receipt?.runSeq !== undefined
      ? Math.max(prev?.latestRunSeq ?? 0, receipt.runSeq)
      : prev?.latestRunSeq;

  return {
    manualTargets: nextGroups,
    rationale: nextRationale,
    ...(nextLatestRunSeq !== undefined ? { latestRunSeq: nextLatestRunSeq } : {}),
  };
}

export async function revokeSlotManualLedger(opts: {
  readonly client: OwnClassKernelClient;
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly slotId: SlotId;
  readonly deliveryId: DeliveryId;
  readonly currentLedger: SlotManualLedgerState;
  readonly initialView: ProjectedView | null;
  readonly isCurrentRun: () => boolean;
  readonly onStepView: (view: ProjectedView) => boolean;
  readonly pendingOpIds?: Map<string, OperationId> | undefined;
  readonly onPersistPendingOpIds?: (() => void) | undefined;
}): Promise<
  | { readonly ok: true; readonly clearedMeta: SlotReceiptMeta }
  | { readonly ok: false; readonly message: string; readonly partialMeta: SlotReceiptMeta }
  | { readonly aborted: true }
> {
  const {
    client, runId, nodeId, slotId, deliveryId, currentLedger,
    isCurrentRun, onStepView, pendingOpIds, onPersistPendingOpIds,
  } = opts;
  let latestView = opts.initialView;
  const seenRevoked = new Set<string>();
  const remaining = currentLedger.manualTargets.map((g) => ({ ...g, activeManualFactIds: [...g.activeManualFactIds] }));

  const resolveRevokeOpId = (factId: string): OperationId => {
    const opKey = `revoke:${factId}`;
    const existing = pendingOpIds?.get(opKey);
    if (existing) return existing;
    const created = makeTeacherOpId('revoke');
    pendingOpIds?.set(opKey, created);
    onPersistPendingOpIds?.();
    return created;
  };

  const clearRevokeOpId = (opKey: string) => {
    if (pendingOpIds?.delete(opKey)) {
      onPersistPendingOpIds?.();
    }
  };

  for (let gi = remaining.length - 1; gi >= 0; gi -= 1) {
    const group = remaining[gi]!;
    let cursorCas = group.latestCasRevision;
    for (let fi = group.activeManualFactIds.length - 1; fi >= 0; fi -= 1) {
      const factId = group.activeManualFactIds[fi]!;
      const opKey = `revoke:${factId}`;
      const res = await client.executeCommand(runId, {
        kind: 'record_verdict', action: 'revoke', operationId: resolveRevokeOpId(factId),
        runId, revokedFactId: factId as FactId, expectedRevision: cursorCas,
      });
      if (!isCurrentRun()) return { aborted: true };
      if (!res.ok) {
        if (!res.error.retryable && res.error.code !== 'CAPABILITY_UNAVAILABLE') {
          clearRevokeOpId(opKey);
        }
        return {
          ok: false,
          message: res.error.message,
          partialMeta: { manualTargets: remaining.filter((g) => g.activeManualFactIds.length > 0), rationale: currentLedger.rationale },
        };
      }
      clearRevokeOpId(opKey);
      seenRevoked.add(factId);
      group.activeManualFactIds.splice(fi, 1);
      const receipt = extractVerdictReceipt(res.value.fact);
      cursorCas = receipt ? receipt.casRevision : cursorCas + 1;
      group.latestCasRevision = cursorCas;
      if (onStepView(res.value.view)) {
        latestView = res.value.view;
      }
    }
  }

  for (let guard = 0; guard < 16; guard += 1) {
    const residual = (latestView?.nodes?.[nodeId]?.feedback?.unitVerdicts ?? []).find(
      (u) =>
        u.target.scope === 'slot' && u.target.deliveryId === deliveryId && u.target.slotId === slotId &&
        u.winningLane === 'manual' && typeof u.winningFactId === 'string' &&
        typeof u.latestCasRevision === 'number' && !seenRevoked.has(u.winningFactId),
    );
    if (!residual?.winningFactId || typeof residual.latestCasRevision !== 'number') break;
    const opKey = `revoke:${residual.winningFactId}`;
    const res = await client.executeCommand(runId, {
      kind: 'record_verdict', action: 'revoke', operationId: resolveRevokeOpId(residual.winningFactId),
      runId, revokedFactId: residual.winningFactId as FactId, expectedRevision: residual.latestCasRevision,
    });
    if (!isCurrentRun()) return { aborted: true };
    if (!res.ok) {
      if (!res.error.retryable && res.error.code !== 'CAPABILITY_UNAVAILABLE') {
        clearRevokeOpId(opKey);
      }
      return { ok: false, message: res.error.message, partialMeta: { manualTargets: [], rationale: currentLedger.rationale } };
    }
    clearRevokeOpId(opKey);
    seenRevoked.add(residual.winningFactId);
    if (onStepView(res.value.view)) {
      latestView = res.value.view;
    }
  }

  return { ok: true, clearedMeta: { manualTargets: [], rationale: null } };
}

export interface KernelTeacherSlotGradingPanelProps {
  readonly slotId: SlotId;
  readonly deliveryId: DeliveryId | undefined;
  readonly nodeView: ProjectedNodeView;
  readonly canRecordVerdict: boolean;
  readonly isPending: boolean;
  readonly isBlankDelivery?: boolean | undefined;
  readonly refAnswerSummary: string | null;
  readonly questionMetaRow: TeacherAttemptDetailData['questions'][number] | undefined;
  readonly ledger: SlotManualLedgerState;
  readonly onGrade: (target: Extract<VerdictTarget, { scope: 'slot' }>, outcome: 'correct' | 'incorrect', comment: string) => void;
  readonly onRevoke: () => void;
}

export function KernelTeacherSlotGradingPanel({
  slotId, deliveryId, nodeView, canRecordVerdict, isPending, isBlankDelivery, refAnswerSummary, questionMetaRow, ledger, onGrade, onRevoke,
}: KernelTeacherSlotGradingPanelProps) {
  const commentInputId = useId();
  const savedComment = ledger.rationale ?? '';
  const syncKey = `${deliveryId ?? ''}\u0000${slotId}\u0000${savedComment}`;
  const [lastSyncKey, setLastSyncKey] = useState(syncKey);
  const [draftComment, setDraftComment] = useState(savedComment);
  if (lastSyncKey !== syncKey) {
    setLastSyncKey(syncKey);
    setDraftComment(savedComment);
  }

  const targets = (nodeView.feedback?.unitVerdicts ?? [])
    .map((unit) => unit.target)
    .filter((t): t is Extract<VerdictTarget, { scope: 'slot' }> => t.scope === 'slot' && t.deliveryId === deliveryId && t.slotId === slotId);
  if (deliveryId && targets.length === 0 && !nodeView.hasPendingEval) {
    targets.push({ scope: 'slot', deliveryId, slotId, unitId: ledger.defaultUnitId });
  }

  const hasActiveManual = ledger.manualTargets.some((g) => g.activeManualFactIds.length > 0);
  const canRevoke = Boolean(deliveryId) && canRecordVerdict && hasActiveManual;
  const activeManualBinary = hasActiveManual && (ledger.outcome === 'correct' || ledger.outcome === 'incorrect') ? ledger.outcome : null;
  const commentDirty = draftComment.trim() !== savedComment.trim();
  const winningGroup = ledger.manualTargets.at(-1);
  const primarySaveTarget =
    (winningGroup && deliveryId
      ? { scope: 'slot' as const, deliveryId, slotId, unitId: winningGroup.unitId, ...(winningGroup.objectiveId !== undefined ? { objectiveId: winningGroup.objectiveId } : {}) }
      : undefined) ?? targets[0];

  return (
    <>
      <div className="text-xs font-semibold text-emerald-700 dark:text-emerald-400">标准参考答案与人工批改</div>

      {refAnswerSummary !== null && refAnswerSummary.trim() !== '' ? (
        <div className="flex flex-wrap items-baseline gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-card px-3.5 py-2.5 text-sm font-medium text-foreground">
          <span className="shrink-0 text-xs font-normal text-muted-foreground">参考答案：</span>
          <RichMarkdown source={refAnswerSummary} className="min-w-0 [&_p]:my-0" />
        </div>
      ) : questionMetaRow && questionMetaRow.answers === null ? (
        <p className="rounded-lg border border-[var(--border-hairline)] bg-card px-3 py-2 text-xs text-muted-foreground">无标准答案（由老师人工裁定）</p>
      ) : null}

      {questionMetaRow?.solutionMd ? <SolutionFold solutionMd={questionMetaRow.solutionMd} /> : null}

      {savedComment.trim() !== '' ? (
        <div role="region" aria-label="已存评语" className="space-y-1 rounded-lg border border-[var(--border-hairline)] bg-card px-3.5 py-2.5 text-xs">
          <p className="font-medium text-muted-foreground">已存评语</p>
          <RichMarkdown source={savedComment} className="text-sm text-foreground [&_p]:my-0" />
        </div>
      ) : null}

      {!deliveryId ? (
        <p className="text-xs text-muted-foreground">等待学生提交后即可在此判分。</p>
      ) : canRecordVerdict && targets.length > 0 ? (
        <div className="space-y-3 pt-1">
          <div data-slot="grading-rubric-pane" className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <label htmlFor={commentInputId} className="block text-xs font-medium text-foreground">教师评语（选填）</label>
              <div className="flex flex-wrap gap-1" role="group" aria-label={UI_COPY.teacherWorkbench.quickCommentGroupLabel}>
                {TEACHER_QUICK_COMMENT_TAGS.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    disabled={isPending}
                    onClick={() => setDraftComment((prev) => (prev.trim() ? `${prev.trim()}；${tag}` : tag))}
                    className="min-h-6 pointer-coarse:min-h-11 shrink-0 whitespace-nowrap rounded-md border border-[var(--grade-red-border,var(--border-subtle))] bg-[var(--grade-red-soft,var(--subtle-surface))] px-2 py-0.5 text-[11px] font-medium text-[var(--grade-red,var(--foreground))] transition-opacity hover:opacity-85 disabled:opacity-50"
                  >
                    + {tag}
                  </button>
                ))}
              </div>
            </div>
            <textarea
              id={commentInputId}
              rows={2}
              value={draftComment}
              disabled={isPending}
              onChange={(e) => setDraftComment(e.target.value)}
              placeholder="输入本题批改评语，公布答案后学生可见…"
              className="w-full rounded-lg border border-[var(--border-control)] bg-card px-3 py-2 text-xs leading-relaxed text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus-visible:outline-none disabled:opacity-60"
            />
          </div>

          {targets.map((target) => (
            <div key={JSON.stringify([target.unitId, target.objectiveId])} className="space-y-2">
              {targets.length > 1 && <p className="text-xs text-muted-foreground">评分项：{target.unitId} {target.objectiveId}</p>}
              <div className="flex flex-wrap gap-2">
                <Button type="button" disabled={isPending} onClick={() => onGrade(target, 'correct', draftComment)} className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 flex-1 bg-emerald-700 text-xs font-semibold text-white hover:bg-emerald-800">
                  <Check aria-hidden className="size-4" />
                  判对（人工 · 1 分）
                </Button>
                <Button type="button" variant="destructive" disabled={isPending} onClick={() => onGrade(target, 'incorrect', draftComment)} className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 flex-1 text-xs font-semibold">
                  <X aria-hidden className="size-4" />
                  判错（人工 · 0 分）
                </Button>
              </div>
            </div>
          ))}

          {(activeManualBinary && commentDirty && primarySaveTarget) || canRevoke ? (
            <div className="flex flex-wrap items-center gap-2">
              {activeManualBinary && commentDirty && primarySaveTarget ? (
                <Button type="button" variant="outline" size="sm" disabled={isPending} onClick={() => onGrade(primarySaveTarget, activeManualBinary, draftComment)} className="h-8 max-md:min-h-11 pointer-coarse:min-h-11 text-xs font-medium">
                  保存评语
                </Button>
              ) : null}
              {canRevoke ? (
                <Button type="button" variant="outline" size="sm" disabled={isPending} onClick={onRevoke} className="h-8 max-md:min-h-11 pointer-coarse:min-h-11 text-xs font-medium text-muted-foreground hover:text-foreground">
                  <RotateCcw aria-hidden className="size-3.5" />
                  撤回人工批改
                </Button>
              ) : null}
            </div>
          ) : null}

          <p className="text-[11px] leading-relaxed text-muted-foreground">判分结果会实时记录并同步更新错题本与学情统计。</p>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{isBlankDelivery ? '学生未作答本题（已按未作答 0 分记录，不计入错题）。' : '本题已按客观规则自动判定完成。'}</p>
      )}
    </>
  );
}
