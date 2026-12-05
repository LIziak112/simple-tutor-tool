import type {
  DeliveryId, FactId, NodeId, ObjectiveId, OperationId, ProjectedNodeView, ProjectedView, RunId, SlotId, VerdictOutcome, VerdictTarget,
} from '@learning-kernel/core';
import type { OwnClassKernelClient } from '@ownclass/web-sdk';
import type { TeacherAttemptDetailData } from '@tutor/contract';
import { Check, ChevronDown, RotateCcw, X } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';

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
  outcome: z.enum(['correct', 'incorrect', 'partial', 'incomplete', 'uncertain', 'unscorable']).nullable(),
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

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
export function makeTeacherOpId(prefix: string): OperationId {
  const rand = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}` as OperationId;
}
export function extractVerdictReceipt(rawFact: unknown): { readonly factId: string; readonly casRevision: number } | null {
  return isPlainObj(rawFact) && typeof rawFact['factId'] === 'string' && typeof rawFact['casRevision'] === 'number'
    ? { factId: rawFact['factId'], casRevision: rawFact['casRevision'] }
    : null;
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
): SlotManualLedgerState {
  if (deliveryId) {
    const fromBootstrap = parsedTeacherReview[`${deliveryId}:${slotId}`];
    if (fromBootstrap) return fromBootstrap;
  }
  const slotUnits = (nodeView.feedback?.unitVerdicts ?? []).filter(
    (u) => u.target.scope === 'slot' && u.target.deliveryId === deliveryId && u.target.slotId === slotId,
  );
  const defaultUnitId = slotUnits[0]?.target.unitId ?? `auto_${slotId}`;
  const manualGroups: TeacherManualTargetGroupState[] = [];
  let manualOutcome: VerdictOutcome | null = null;
  let manualRationale: string | null = null;
  for (const u of slotUnits) {
    if (u.winningLane === 'manual') {
      manualOutcome = u.outcome ?? null;
      manualRationale = u.rationale ?? null;
      if (typeof u.winningFactId === 'string' && typeof u.latestCasRevision === 'number') {
        manualGroups.push({
          unitId: u.target.unitId,
          ...(u.target.objectiveId !== undefined ? { objectiveId: u.target.objectiveId } : {}),
          latestCasRevision: u.latestCasRevision,
          activeManualFactIds: [u.winningFactId],
        });
      }
    }
  }
  if (manualOutcome === null && questionMetaRow?.teacherMark) {
    manualOutcome = questionMetaRow.teacherMark === 'correct' ? 'correct' : 'incorrect';
  }
  if (manualRationale === null && questionMetaRow?.teacherComment) {
    manualRationale = questionMetaRow.teacherComment;
  }
  return { defaultUnitId, manualTargets: manualGroups, outcome: manualOutcome, rationale: manualRationale };
}

export function applyManualAssertReceipt(
  prev: SlotManualLedgerState,
  target: Extract<VerdictTarget, { scope: 'slot' }>,
  outcome: 'correct' | 'incorrect',
  trimmedComment: string,
  receipt: { readonly factId: string; readonly casRevision: number } | null,
): SlotManualLedgerState {
  const nextGroups = [...prev.manualTargets];
  if (receipt) {
    const idx = nextGroups.findIndex((g) => g.unitId === target.unitId && (g.objectiveId ?? undefined) === target.objectiveId);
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
  return { defaultUnitId: prev.defaultUnitId, manualTargets: nextGroups, outcome, rationale: trimmedComment.length > 0 ? trimmedComment : null };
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
  readonly onStepView: (view: ProjectedView) => void;
}): Promise<
  | { readonly ok: true; readonly clearedLedger: SlotManualLedgerState }
  | { readonly ok: false; readonly message: string; readonly partialLedger: SlotManualLedgerState }
  | { readonly aborted: true }
> {
  const { client, runId, nodeId, slotId, deliveryId, currentLedger, isCurrentRun, onStepView } = opts;
  let latestView = opts.initialView;
  const seenRevoked = new Set<string>();
  const remaining = currentLedger.manualTargets.map((g) => ({ ...g, activeManualFactIds: [...g.activeManualFactIds] }));

  for (let gi = remaining.length - 1; gi >= 0; gi -= 1) {
    const group = remaining[gi]!;
    let cursorCas = group.latestCasRevision;
    for (let fi = group.activeManualFactIds.length - 1; fi >= 0; fi -= 1) {
      const factId = group.activeManualFactIds[fi]!;
      const res = await client.executeCommand(runId, {
        kind: 'record_verdict', action: 'revoke', operationId: makeTeacherOpId('revoke'),
        runId, revokedFactId: factId as FactId, expectedRevision: cursorCas,
      });
      if (!isCurrentRun()) return { aborted: true };
      if (!res.ok) {
        return { ok: false, message: res.error.message, partialLedger: { ...currentLedger, manualTargets: remaining.filter((g) => g.activeManualFactIds.length > 0) } };
      }
      seenRevoked.add(factId);
      group.activeManualFactIds.splice(fi, 1);
      const receipt = extractVerdictReceipt(res.value.fact);
      cursorCas = receipt ? receipt.casRevision : cursorCas + 1;
      group.latestCasRevision = cursorCas;
      latestView = res.value.view;
      onStepView(latestView);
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
    const res = await client.executeCommand(runId, {
      kind: 'record_verdict', action: 'revoke', operationId: makeTeacherOpId('revoke'),
      runId, revokedFactId: residual.winningFactId as FactId, expectedRevision: residual.latestCasRevision,
    });
    if (!isCurrentRun()) return { aborted: true };
    if (!res.ok) return { ok: false, message: res.error.message, partialLedger: { ...currentLedger, manualTargets: [] } };
    seenRevoked.add(residual.winningFactId);
    latestView = res.value.view;
    onStepView(latestView);
  }

  return { ok: true, clearedLedger: { defaultUnitId: currentLedger.defaultUnitId, manualTargets: [], outcome: null, rationale: null } };
}

function KernelSolutionFold({ solutionMd }: { readonly solutionMd: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-2">
      <Button type="button" variant="outline" className="h-8 max-md:min-h-11 pointer-coarse:min-h-11 text-xs" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        查看标准解析
        <ChevronDown aria-hidden className={`size-3.5 transition-transform ${open ? 'rotate-180' : ''}`} />
      </Button>
      {open ? <div className="rounded-lg border border-[var(--border-hairline)] bg-card p-3.5 text-sm"><RichMarkdown source={solutionMd} className="text-sm" /></div> : null}
    </div>
  );
}

export interface KernelTeacherSlotGradingPanelProps {
  readonly slotId: SlotId;
  readonly deliveryId: DeliveryId | undefined;
  readonly nodeView: ProjectedNodeView;
  readonly canRecordVerdict: boolean;
  readonly isPending: boolean;
  readonly refAnswerSummary: string | null;
  readonly questionMetaRow: TeacherAttemptDetailData['questions'][number] | undefined;
  readonly ledger: SlotManualLedgerState;
  readonly onGrade: (target: Extract<VerdictTarget, { scope: 'slot' }>, outcome: 'correct' | 'incorrect', comment: string) => void;
  readonly onRevoke: () => void;
}

export function KernelTeacherSlotGradingPanel({
  slotId, deliveryId, nodeView, canRecordVerdict, isPending, refAnswerSummary, questionMetaRow, ledger, onGrade, onRevoke,
}: KernelTeacherSlotGradingPanelProps) {
  const commentInputId = useId();
  const savedComment = ledger.rationale ?? '';
  const [draftComment, setDraftComment] = useState(savedComment);

  useEffect(() => {
    setDraftComment(savedComment);
  }, [savedComment, deliveryId, slotId]);

  const targets = (nodeView.feedback?.unitVerdicts ?? [])
    .map((unit) => unit.target)
    .filter((t): t is Extract<VerdictTarget, { scope: 'slot' }> => t.scope === 'slot' && t.deliveryId === deliveryId && t.slotId === slotId);
  if (deliveryId && targets.length === 0 && !nodeView.hasPendingEval) {
    targets.push({ scope: 'slot', deliveryId, slotId, unitId: ledger.defaultUnitId });
  }

  const canRevoke = Boolean(deliveryId) && canRecordVerdict && ledger.manualTargets.some((g) => g.activeManualFactIds.length > 0);
  const activeManualBinary = ledger.outcome === 'correct' || ledger.outcome === 'incorrect' ? ledger.outcome : null;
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

      {questionMetaRow?.solutionMd ? <KernelSolutionFold solutionMd={questionMetaRow.solutionMd} /> : null}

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
          <div className="space-y-1.5">
            <label htmlFor={commentInputId} className="block text-xs font-medium text-foreground">教师评语（选填）</label>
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
        <p className="text-xs text-muted-foreground">本题已按客观规则自动判定完成。</p>
      )}
    </>
  );
}
