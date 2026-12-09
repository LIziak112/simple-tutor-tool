import { Clock } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

export interface HistoricalDeadlineInfo {
  readonly at: string;
  readonly graceSeconds?: number | undefined;
}

export interface KernelAttemptTimerPillProps {
  readonly effectiveDeadline?: string | undefined;
  readonly historicalDeadline?: HistoricalDeadlineInfo | undefined;
  readonly startedAt?: string | undefined;
  readonly readOnly?: boolean | undefined;
  readonly compactHidden?: boolean | undefined;
  readonly onExpireAutoSubmit?: (() => void | Promise<void>) | undefined;
}

const WARNING_THRESHOLD_SEC = 300;

function formatMinutesSeconds(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function parseValidTimestamp(iso: string | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 作答顶栏计时胶囊：
 * - 限时卷显示 `剩余 MM:SS`，不足 5 分钟切琥珀色提醒，到期且过宽限期自动触发一次整卷刷盘交卷；
 * - 非限时卷在非简洁模式下显示安静的 `已用 MM:SS` 用时胶囊。
 */
export function KernelAttemptTimerPill({
  effectiveDeadline,
  historicalDeadline,
  startedAt,
  readOnly = false,
  compactHidden = false,
  onExpireAutoSubmit,
}: KernelAttemptTimerPillProps) {
  const mountedAtMsRef = useRef<number>(Date.now());
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const expireFiredForKeyRef = useRef<string | null>(null);
  const onExpireRef = useRef(onExpireAutoSubmit);
  onExpireRef.current = onExpireAutoSubmit;

  const deadlineMs = useMemo(
    () => parseValidTimestamp(effectiveDeadline ?? historicalDeadline?.at),
    [effectiveDeadline, historicalDeadline?.at],
  );
  const graceMs = Math.max(0, (historicalDeadline?.graceSeconds ?? 0) * 1000);
  const startedAtMs = useMemo(
    () => parseValidTimestamp(startedAt) ?? mountedAtMsRef.current,
    [startedAt],
  );

  useEffect(() => {
    if (readOnly) return;
    if (deadlineMs === null && compactHidden) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [compactHidden, deadlineMs, readOnly]);

  useEffect(() => {
    if (readOnly || deadlineMs === null || !onExpireRef.current) return;
    const hardStopMs = deadlineMs + graceMs;
    const fireKey = `${deadlineMs}:${graceMs}`;
    if (nowMs >= hardStopMs && expireFiredForKeyRef.current !== fireKey) {
      expireFiredForKeyRef.current = fireKey;
      void onExpireRef.current();
    }
  }, [deadlineMs, graceMs, nowMs, readOnly]);

  if (readOnly) return null;

  if (deadlineMs !== null) {
    const remainingSec = Math.max(0, Math.ceil((deadlineMs - nowMs) / 1000));
    const isUrgent = remainingSec <= WARNING_THRESHOLD_SEC;
    return (
      <span
        role="timer"
        aria-label={`限时剩余 ${formatMinutesSeconds(remainingSec)}`}
        className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs tabular-nums ${
          isUrgent
            ? 'border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] font-semibold text-[var(--status-warning-fg)]'
            : 'border-[var(--border-control)] bg-[var(--surface-subtle)] font-medium text-foreground'
        }`}
      >
        <Clock aria-hidden className="size-3.5 shrink-0" />
        <span>剩余 {formatMinutesSeconds(remainingSec)}</span>
      </span>
    );
  }

  if (compactHidden) return null;

  const elapsedSec = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  return (
    <span
      role="timer"
      aria-label={`本次作答已用时 ${formatMinutesSeconds(elapsedSec)}`}
      className="hidden items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/70 px-2.5 py-1 text-xs text-muted-foreground tabular-nums sm:inline-flex"
    >
      <Clock aria-hidden className="size-3.5 shrink-0" />
      <span>已用 {formatMinutesSeconds(elapsedSec)}</span>
    </span>
  );
}
