/**
 * 订正工作台结构化「卡在哪一步 / 错因分析 / 补充订正笔记」反思输入面板与保存控制器（`B-D6`）：
 * - 提供常见数学错因快捷点选胶囊（支持点选切换追加，亦可自由编辑文本，绝不覆盖自定义描述）；
 * - 经 `@tutor/contract` 幂等编解码合成 `text` 并同步 `stuckAt` / `errorCause`，反复保存零重复前缀，清空三栏自动清除已订正徽标；
 * - 全部交互控件满足粗指针设备 >= 44x44px（`min-h-11`）触控热区红线。
 */
import { QueryClientContext } from '@tanstack/react-query';
import {
  composeCorrectionReflectionText,
  type StudentCorrectionNote,
  splitCorrectionReflectionText,
} from '@tutor/contract';
import { useContext, useEffect, useState } from 'react';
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

export function toggleErrorCauseChip(rawErrorCause: string, chip: string, maxLength = 2000): string {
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

  const [stuckAt, setStuckAt] = useState<string>(initialParts.stuckAt);
  const [errorCause, setErrorCause] = useState<string>(initialParts.errorCause);
  const [noteText, setNoteText] = useState<string>(initialParts.note);
  const [noteRevision, setNoteRevision] = useState<number>(() => initialCorrection?.revision ?? 0);
  const [hadStructuredFields, setHadStructuredFields] = useState<boolean>(
    () => Boolean(initialParts.stuckAt || initialParts.errorCause),
  );
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteStatus, setNoteStatus] = useState<string | null>(null);
  const [noteError, setNoteError] = useState<string | null>(null);

  useEffect(() => {
    if (!initialCorrection) return;
    const parts = splitCorrectionReflectionText(initialCorrection);
    setStuckAt(parts.stuckAt);
    setErrorCause(parts.errorCause);
    setNoteText(parts.note);
    setNoteRevision(initialCorrection.revision);
    setHadStructuredFields(Boolean(parts.stuckAt || parts.errorCause));
  }, [
    initialCorrection?.errorCause,
    initialCorrection?.revision,
    initialCorrection?.stuckAt,
    initialCorrection?.text,
  ]);

  async function saveCorrectionNote(): Promise<void> {
    if (!attemptId || !allowCloudSave) return;
    setNoteBusy(true);
    setNoteError(null);
    setNoteStatus(null);

    const composedText = composeCorrectionReflectionText({
      stuckAt,
      errorCause,
      note: noteText,
    });
    const canonical = splitCorrectionReflectionText({
      text: composedText,
      stuckAt,
      errorCause,
    });
    const includeStructuredKeys =
      canonical.stuckAt.length > 0 || canonical.errorCause.length > 0 || hadStructuredFields;
    const payload = includeStructuredKeys
      ? {
          kind: 'correction' as const,
          text: composedText,
          stuckAt: canonical.stuckAt,
          errorCause: canonical.errorCause,
          expectedRevision: noteRevision,
        }
      : {
          kind: 'correction' as const,
          text: composedText,
          expectedRevision: noteRevision,
        };

    try {
      const res = await fetch(
        `${baseUrl}/api/student/attempts/${encodeURIComponent(attemptId)}/review-facts/${encodeURIComponent(nodeId)}`,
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
      const nextRev = noteRevision + 1;
      setStuckAt(canonical.stuckAt);
      setErrorCause(canonical.errorCause);
      setNoteText(canonical.note);
      setNoteRevision(nextRev);
      setHadStructuredFields(canonical.stuckAt.length > 0 || canonical.errorCause.length > 0);
      setNoteStatus(composedText.length > 0 ? '错因订正笔记已保存' : '订正笔记已清空');
      onCorrectionSaved?.(
        nodeId,
        composedText.length > 0
          ? {
              text: composedText,
              ...(canonical.stuckAt ? { stuckAt: canonical.stuckAt } : {}),
              ...(canonical.errorCause ? { errorCause: canonical.errorCause } : {}),
              revision: nextRev,
              updatedAt: new Date().toISOString(),
            }
          : null,
      );
      if (queryClient) {
        void queryClient.invalidateQueries({ queryKey: ['student', 'attempt-review-facts', attemptId] });
      }
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : '保存订正笔记失败。');
    } finally {
      setNoteBusy(false);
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
          maxLength={2000}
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
          maxLength={2000}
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
          maxLength={4000}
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
