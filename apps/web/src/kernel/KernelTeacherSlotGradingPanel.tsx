import { TEACHER_QUICK_COMMENT_TAGS, UI_COPY } from '@/lib/copy';
import { OperationIdSchema, type RunId } from '@ownclass/workspace-shell/core';
import {
  gradingTarget, verdictReceipt, type GradeIntent, type TeacherNode, type VerdictReceipt,
} from '@/features/teacher-grading/teacher-verdict';
import type { TeacherAttemptDetailData } from '@tutor/contract';
import { Check, RotateCcw, X } from 'lucide-react';
import { useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { SolutionFold } from '@/features/question-display/SolutionFold';
import {
  createScopedWebStorageKV,
  formatScopedStorageKey,
  normalizeStorageScopePart,
} from '@/lib/scoped-web-storage';

interface TeacherManualTargetGroupState {
  readonly unitId: string;
  readonly objectiveId?: string;
  readonly latestCasRevision: number;
  readonly activeManualFactIds: readonly string[];
}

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

const TEACHER_GRADING_OPS_PREFIX = 'ownclass:teacher-grading-ops:v1:';

const teacherGradingOpsKV = createScopedWebStorageKV<Record<string, string>>({
  area: 'session',
  validate: (raw) => {
    if (!isPlainObj(raw)) return null;
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'string' && v.length > 0 && v.length <= 128 && OperationIdSchema.safeParse(v).success) {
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
): Map<string, string> {
  const out = new Map<string, string>();
  const stored = teacherGradingOpsKV.get(teacherGradingOpStorageKey(runId, scope));
  if (!stored) return out;
  for (const [k, v] of Object.entries(stored)) {
    out.set(k, v);
  }
  return out;
}

export function writePersistedTeacherOpIds(
  runId: RunId,
  map: ReadonlyMap<string, string>,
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

export function extractVerdictReceipt(rawFact: unknown): VerdictReceipt | null {
  const receipt = verdictReceipt.safeParse(rawFact);
  return receipt.success ? receipt.data : null;
}

// 作废依据只能取当前提交的胜出事实。历史回执只用于核对顺序，不能作为下一笔的版本。
export function resolveInitialSlotLedger(node: TeacherNode, slotId: string, deliveryId: string | undefined) {
  const units = node.feedback?.unitVerdicts?.filter(({ target }) =>
    target.scope === 'slot' && target.deliveryId === deliveryId && target.slotId === slotId);
  const unit = units?.length === 1 ? units[0] : undefined;
  const target = gradingTarget.safeParse(unit?.target);
  if (!unit || unit.latestCasRevision === undefined || !target.success || target.data.nodeId !== node.nodeId) return null;
  const manual = unit.winningLane === 'manual';
  return {
    target: target.data, expectedRevision: unit.latestCasRevision,
    winningFactId: manual ? unit.winningFactId : undefined,
    rationale: manual ? unit.rationale : null, score: unit.score, outcome: unit.outcome,
  };
}

export function applyManualAssertReceipt(
  prev: SlotReceiptMeta | undefined,
  currentLedger: Pick<SlotReceiptMeta, 'manualTargets' | 'rationale'>,
  target: { readonly unitId: string; readonly objectiveId?: string },
  trimmedComment: string,
  receipt: VerdictReceipt | null,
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

interface KernelTeacherSlotGradingPanelProps {
  readonly deliveryId: string | undefined;
  readonly canRecordVerdict: boolean;
  readonly isPending: boolean;
  readonly disabled: boolean;
  readonly refAnswerSummary: string | null;
  readonly questionMetaRow: TeacherAttemptDetailData['questions'][number] | undefined;
  readonly ledger: ReturnType<typeof resolveInitialSlotLedger>;
  readonly onGrade: (intent: GradeIntent) => void;
  readonly onRevoke: (intent: GradeIntent) => void;
}

export function KernelTeacherSlotGradingPanel({
  deliveryId, canRecordVerdict, isPending, disabled, refAnswerSummary, questionMetaRow, ledger, onGrade, onRevoke,
}: KernelTeacherSlotGradingPanelProps) {
  const commentInputId = useId();
  const percentId = useId();
  const savedComment = ledger?.rationale ?? '';
  const [draftComment, setDraftComment] = useState(savedComment);
  const [percent, setPercent] = useState('');
  const percentage = Number(percent);
  const validPercent = /^\d+(?:\.\d{1,2})?$/.test(percent) && percentage > 0 && percentage < 100;
  const locked = isPending || disabled;
  const commentDirty = draftComment.trim() !== savedComment.trim();
  const outcome = ledger?.outcome;
  const score = ledger?.score;
  const winningFactId = ledger?.winningFactId;

  function grade(outcome: 'correct' | 'incorrect' | 'partial', score: number) {
    if (!ledger || locked || !canRecordVerdict) return;
    const rationale = draftComment.trim();
    onGrade({
      action: 'assert', target: ledger.target, expectedRevision: ledger.expectedRevision,
      score, outcome, ...(rationale ? { rationale } : {}),
    });
  }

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
      ) : canRecordVerdict && ledger ? (
        <div className="space-y-3 pt-1">
          <div data-slot="grading-rubric-pane" className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <label htmlFor={commentInputId} className="block text-xs font-medium text-foreground">教师评语（选填）</label>
              <div className="flex flex-wrap gap-1" role="group" aria-label={UI_COPY.teacherWorkbench.quickCommentGroupLabel}>
                {TEACHER_QUICK_COMMENT_TAGS.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    disabled={locked}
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
              disabled={locked}
              onChange={(e) => setDraftComment(e.target.value)}
              placeholder="输入本题批改评语，公布答案后学生可见…"
              className="w-full rounded-lg border border-[var(--border-control)] bg-card px-3 py-2 text-xs leading-relaxed text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 focus-visible:outline-none disabled:opacity-60"
            />
          </div>

          <div className="flex flex-wrap gap-2">
            <Button type="button" disabled={locked} onClick={() => grade('correct', 1)} className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 flex-1 bg-emerald-700 text-xs font-semibold text-white hover:bg-emerald-800">
              <Check aria-hidden className="size-4" />
              判对（人工 · 1 分）
            </Button>
            <Button type="button" variant="destructive" disabled={locked} onClick={() => grade('incorrect', 0)} className="h-9 max-md:min-h-11 pointer-coarse:min-h-11 flex-1 text-xs font-semibold">
              <X aria-hidden className="size-4" />
              判错（人工 · 0 分）
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={percentId} className="text-xs font-medium">部分得分（%）</label>
            <input
              id={percentId} type="number" inputMode="decimal" min="0.01" max="99.99" step="0.01"
              value={percent} onChange={event => setPercent(event.target.value)}
              disabled={locked} aria-invalid={percent !== '' && !validPercent}
              className="min-h-9 w-24 rounded-md border border-[var(--border-control)] bg-card px-2 text-sm pointer-coarse:min-h-11"
            />
            <Button type="button" variant="outline" disabled={locked || !validPercent}
              onClick={() => grade('partial', Math.round(percentage * 100) / 10000)}
              className="h-9 text-xs pointer-coarse:min-h-11">
              保存部分分
            </Button>
          </div>
          {percent !== '' && !validPercent && (
            <p role="alert" className="text-xs text-destructive">请输入大于 0、小于 100 的百分数，最多两位小数。</p>
          )}
          {winningFactId && (
            <div className="flex flex-wrap items-center gap-2">
              {commentDirty && score !== undefined && (outcome === 'correct' || outcome === 'incorrect' || outcome === 'partial') ? (
                <Button type="button" variant="outline" size="sm" disabled={locked} onClick={() => grade(outcome, score)} className="h-8 max-md:min-h-11 pointer-coarse:min-h-11 text-xs font-medium">
                  保存评语
                </Button>
              ) : null}
              <Button type="button" variant="outline" size="sm" disabled={locked} onClick={() => onRevoke({
                action: 'revoke', target: ledger.target, expectedRevision: ledger.expectedRevision, revokedFactId: winningFactId,
              })} className="h-8 max-md:min-h-11 pointer-coarse:min-h-11 text-xs font-medium text-muted-foreground hover:text-foreground">
                <RotateCcw aria-hidden className="size-3.5" />
                撤回人工批改
              </Button>
            </div>
          )}
          {isPending && <p role="status" className="text-xs text-muted-foreground">正在保存批改结果…</p>}
          <p className="text-[11px] leading-relaxed text-muted-foreground">判分结果会实时记录并同步更新错题本与学情统计。</p>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{canRecordVerdict ? '缺少完整的批改目标或版本，请刷新批改结果。' : '当前只能查看这道题的批改结果。'}</p>
      )}
    </>
  );
}
