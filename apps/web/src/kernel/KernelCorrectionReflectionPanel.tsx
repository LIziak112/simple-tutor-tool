/**
 * 订正工作台结构化「卡在哪一步 / 错因分析 / 补充订正笔记」反思输入面板与保存控制器（`B-D6` / `R5-F2`）：
 * - 提供常见数学错因快捷点选胶囊（支持点选切换追加，亦可自由编辑文本，绝不覆盖自定义描述）；
 * - 经 `@tutor/contract` 结构化字段（`stuckAt` / `errorCause` / `note`）无损持久化并合成 `text`，
 *   清空后保留递增后的 tombstone `revision` 防止折叠重开触发 409 冲突；
 * - 追踪 `prevNodeIdRef` / `nodeEpochRef` / `hydratedRevisionRef` / `userEditedRef`，切题时立即解除 `noteBusy`，
 *   并对在途 `saveCorrectionNote()` 施加 `nodeId` 代际隔离栅栏，绝不把上一题返回写入当前题状态。
 */
import { QueryClientContext } from '@tanstack/react-query';
import {
  CORRECTION_REFLECTION_FIELD_MAX_LENGTH,
  CORRECTION_REFLECTION_NOTE_MAX_LENGTH,
  composeCorrectionReflectionText,
  type StudentCorrectionNote,
  splitCorrectionReflectionText,
} from '@tutor/contract';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';

export const CORRECTION_ERROR_CAUSE_CHIPS = [
  '审题漏条件',
  '概念公式记混',
  '计算跳步出错',
  '思路卡壳',
] as const;

const CAUSE_TOKEN_SPLIT_RE = /[、，,;；\n]+/;

function splitErrorCauseTokens(raw: string): string[] {
  return raw
    .split(CAUSE_TOKEN_SPLIT_RE)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function isErrorCauseChipSelected(rawErrorCause: string, chip: string): boolean {
  return splitErrorCauseTokens(rawErrorCause).includes(chip);
}

export function toggleErrorCauseChip(
  rawErrorCause: string,
  chip: string,
  maxLength = CORRECTION_REFLECTION_FIELD_MAX_LENGTH,
): string {
  const tokens = splitErrorCauseTokens(rawErrorCause);
  if (tokens.includes(chip)) {
    return tokens.filter((item) => item !== chip).join('、');
  }
  const trimmed = rawErrorCause.trim().replace(/[、，,;；]+$/, '');
  const next = trimmed.length > 0 ? `${trimmed}、${chip}` : chip;
  return next.length <= maxLength ? next : rawErrorCause;
}

export interface UseCorrectionReflectionControllerOptions {
  readonly nodeId: string;
  readonly attemptId: string | undefined;
  readonly allowCloudSave: boolean;
  readonly baseUrl: string;
  readonly initialCorrection: StudentCorrectionNote | null | undefined;
  readonly onCorrectionSaved?: ((nodeId: string, correction: StudentCorrectionNote | null) => void) | undefined;
}

export function useCorrectionReflectionController({
  nodeId,
  attemptId,
  allowCloudSave,
  baseUrl,
  initialCorrection,
  onCorrectionSaved,
}: UseCorrectionReflectionControllerOptions) {
  const queryClient = useContext(QueryClientContext);
  const initialParts = splitCorrectionReflectionText(initialCorrection ?? { text: '' });

  const currentScopeKey = `${attemptId ?? ''}::${nodeId}`;
  const activeScopeKeyRef = useRef<string>(currentScopeKey);
  activeScopeKeyRef.current = currentScopeKey;
  const prevNodeIdRef = useRef<string>(nodeId);
  const prevAttemptIdRef = useRef<string | undefined>(attemptId);
  const nodeEpochRef = useRef<number>(0);
  const hydratedRevisionRef = useRef<number>(initialCorrection?.revision ?? 0);
  const userEditedRef = useRef<boolean>(false);

  const [stuckAt, setStuckAtState] = useState<string>(initialParts.stuckAt);
  const [errorCause, setErrorCauseState] = useState<string>(initialParts.errorCause);
  const [noteText, setNoteTextState] = useState<string>(initialParts.note);
  const [noteRevision, setNoteRevision] = useState<number>(() => initialCorrection?.revision ?? 0);
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteStatus, setNoteStatus] = useState<string | null>(null);
  const [noteError, setNoteError] = useState<string | null>(null);

  const setStuckAt = useCallback((next: string) => {
    userEditedRef.current = true;
    setStuckAtState(next);
  }, []);

  const setErrorCause = useCallback((next: string) => {
    userEditedRef.current = true;
    setErrorCauseState(next);
  }, []);

  const setNoteText = useCallback((next: string) => {
    userEditedRef.current = true;
    setNoteTextState(next);
  }, []);

  useEffect(() => {
    if (prevNodeIdRef.current !== nodeId || prevAttemptIdRef.current !== attemptId) {
      prevNodeIdRef.current = nodeId;
      prevAttemptIdRef.current = attemptId;
      nodeEpochRef.current += 1;
      userEditedRef.current = false;
      hydratedRevisionRef.current = initialCorrection?.revision ?? 0;
      setNoteBusy(false);
      setNoteStatus(null);
      setNoteError(null);
      if (!initialCorrection) {
        setStuckAtState('');
        setErrorCauseState('');
        setNoteTextState('');
        setNoteRevision(0);
        return;
      }
      const parts = splitCorrectionReflectionText(initialCorrection);
      setStuckAtState(parts.stuckAt);
      setErrorCauseState(parts.errorCause);
      setNoteTextState(parts.note);
      setNoteRevision(initialCorrection.revision);
      return;
    }

    if (!initialCorrection) {
      return;
    }

    const incomingRev = initialCorrection.revision;
    if (incomingRev > hydratedRevisionRef.current) {
      if (!userEditedRef.current) {
        hydratedRevisionRef.current = incomingRev;
        setNoteRevision(incomingRev);
        const parts = splitCorrectionReflectionText(initialCorrection);
        setStuckAtState(parts.stuckAt);
        setErrorCauseState(parts.errorCause);
        setNoteTextState(parts.note);
        return;
      }
      const hasUnseenServerContent =
        initialCorrection.text.trim().length > 0 ||
        Boolean(initialCorrection.stuckAt?.trim()) ||
        Boolean(initialCorrection.errorCause?.trim()) ||
        Boolean(initialCorrection.note?.trim());
      if (!hasUnseenServerContent) {
        hydratedRevisionRef.current = incomingRev;
        setNoteRevision(incomingRev);
      }
    }
  }, [attemptId, nodeId, initialCorrection]);

  async function saveCorrectionNote(): Promise<void> {
    const targetAttemptId = attemptId;
    const targetNodeId = nodeId;
    if (!targetAttemptId || !allowCloudSave) return;
    const targetScopeKey = `${targetAttemptId}::${targetNodeId}`;
    const saveEpoch = nodeEpochRef.current;
    const baseRevision = noteRevision;
    const isCurrentEpoch = () =>
      activeScopeKeyRef.current === targetScopeKey &&
      prevNodeIdRef.current === targetNodeId &&
      nodeEpochRef.current === saveEpoch;

    setNoteBusy(true);
    setNoteError(null);
    setNoteStatus(null);

    const canonical = splitCorrectionReflectionText({
      text: '',
      stuckAt,
      errorCause,
      note: noteText,
    });
    const composedText = composeCorrectionReflectionText(canonical);
    const payload = {
      kind: 'correction' as const,
      text: composedText,
      stuckAt: canonical.stuckAt,
      errorCause: canonical.errorCause,
      note: canonical.note,
      expectedRevision: baseRevision,
    };

    try {
      const res = await fetch(
        `${baseUrl}/api/student/attempts/${encodeURIComponent(targetAttemptId)}/review-facts/${encodeURIComponent(targetNodeId)}`,
        {
          method: 'PUT',
          credentials: 'include',
          headers: { 'x-portal': 'student', 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      if (!res.ok) {
        const errBody: unknown = await res.json().catch(() => null);
        const msg =
          typeof errBody === 'object' &&
          errBody !== null &&
          'message' in errBody &&
          typeof errBody.message === 'string'
            ? errBody.message
            : '保存订正笔记失败，请重试。';
        throw new Error(msg);
      }
      const nextRev = baseRevision + 1;
      const savedCorrection: StudentCorrectionNote = {
        text: composedText,
        stuckAt: canonical.stuckAt,
        errorCause: canonical.errorCause,
        note: canonical.note,
        revision: nextRev,
        updatedAt: new Date().toISOString(),
      };
      onCorrectionSaved?.(targetNodeId, savedCorrection);
      if (queryClient) {
        void queryClient.invalidateQueries({ queryKey: ['student', 'attempt-review-facts', targetAttemptId] });
      }
      if (!isCurrentEpoch()) return;
      hydratedRevisionRef.current = nextRev;
      userEditedRef.current = false;
      setStuckAtState(canonical.stuckAt);
      setErrorCauseState(canonical.errorCause);
      setNoteTextState(canonical.note);
      setNoteRevision(nextRev);
      setNoteStatus(composedText.length > 0 ? '错因订正笔记已保存' : '订正笔记已清空');
    } catch (err) {
      if (!isCurrentEpoch()) return;
      setNoteError(err instanceof Error ? err.message : '保存订正笔记失败。');
    } finally {
      if (isCurrentEpoch()) {
        setNoteBusy(false);
      }
    }
  }

  return {
    stuckAt,
    errorCause,
    noteText,
    noteBusy,
    noteStatus,
    noteError,
    setStuckAt,
    setErrorCause,
    setNoteText,
    saveCorrectionNote,
  };
}

export interface KernelCorrectionReflectionPanelProps {
  readonly stuckAt: string;
  readonly errorCause: string;
  readonly noteText: string;
  readonly busy: boolean;
  readonly statusText: string | null;
  readonly errorText: string | null;
  readonly onStuckAtChange: (next: string) => void;
  readonly onErrorCauseChange: (next: string) => void;
  readonly onNoteTextChange: (next: string) => void;
  readonly onSave: () => void;
}

export function KernelCorrectionReflectionPanel({
  stuckAt,
  errorCause,
  noteText,
  busy,
  statusText,
  errorText,
  onStuckAtChange,
  onErrorCauseChange,
  onNoteTextChange,
  onSave,
}: KernelCorrectionReflectionPanelProps) {
  return (
    <div
      data-slot="correction-reflection-panel"
      className="space-y-3 rounded-lg border border-[var(--border-hairline)] p-3"
    >
      <div className="font-semibold text-foreground">错因反思与订正笔记</div>

      <label className="block space-y-1.5">
        <span className="text-xs font-medium text-foreground">卡在哪一步</span>
        <textarea
          rows={2}
          aria-label="卡在哪一步"
          value={stuckAt}
          maxLength={CORRECTION_REFLECTION_FIELD_MAX_LENGTH}
          disabled={busy}
          placeholder="例如：去分母漏乘常数项、辅助线不知道往哪作…"
          onChange={(e) => onStuckAtChange(e.target.value)}
          className="block min-h-11 w-full rounded-lg border border-[var(--border-control)] bg-card px-3 py-2 text-sm text-foreground"
        />
      </label>

      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <span className="text-xs font-medium text-foreground">错因分析</span>
          <span className="text-[11px] text-muted-foreground">可点选常见错因或自由填写</span>
        </div>
        <div role="group" aria-label="常见错因快捷点选" className="flex flex-wrap gap-1.5">
          {CORRECTION_ERROR_CAUSE_CHIPS.map((chip) => {
            const selected = isErrorCauseChipSelected(errorCause, chip);
            return (
              <button
                key={chip}
                type="button"
                disabled={busy}
                aria-pressed={selected}
                onClick={() => onErrorCauseChange(toggleErrorCauseChip(errorCause, chip))}
                className={`min-h-11 rounded-lg border px-3 text-xs font-medium transition-colors disabled:opacity-50 ${
                  selected
                    ? 'border-primary bg-[var(--surface-selected)] text-primary'
                    : 'border-[var(--border-control)] bg-card text-foreground hover:bg-[var(--surface-hover)]'
                }`}
              >
                {chip}
              </button>
            );
          })}
        </div>
        <textarea
          rows={2}
          aria-label="错因分析"
          value={errorCause}
          maxLength={CORRECTION_REFLECTION_FIELD_MAX_LENGTH}
          disabled={busy}
          placeholder="可点选上方常见错因，也可直接输入具体错因…"
          onChange={(e) => onErrorCauseChange(e.target.value)}
          className="block min-h-11 w-full rounded-lg border border-[var(--border-control)] bg-card px-3 py-2 text-sm text-foreground"
        />
      </div>

      <label className="block space-y-1.5">
        <span className="text-xs font-medium text-foreground">补充订正笔记</span>
        <textarea
          aria-label="补充订正笔记"
          value={noteText}
          maxLength={CORRECTION_REFLECTION_NOTE_MAX_LENGTH}
          disabled={busy}
          placeholder="记录这道题卡住的原因、关键步骤或易错点…"
          onChange={(e) => onNoteTextChange(e.target.value)}
          className="block min-h-20 w-full rounded-lg border border-[var(--border-control)] bg-card p-2.5 text-sm text-foreground"
        />
      </label>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs">
          {errorText ? (
            <span role="alert" className="text-destructive">
              {errorText}
            </span>
          ) : null}
          {statusText ? (
            <span role="status" className="text-[var(--status-success-fg)]">
              {statusText}
            </span>
          ) : null}
        </div>
        <Button
          type="button"
          size="sm"
          disabled={busy}
          onClick={onSave}
          className="min-h-11 px-4 text-xs font-semibold"
        >
          {busy ? '正在保存…' : '保存订正笔记'}
        </Button>
      </div>
    </div>
  );
}
