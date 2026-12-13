/**
 * 待公布成绩与解析横幅（after_due 截止公布倒计时 + 手动公布等待态）：
 * - 当存在未来 dueAt 时渲染实时 [天][时][分][秒] 倒计时胶囊，并在到期瞬间自动触发一次刷新（带防死循环单次锁）；
 * - 当无 dueAt（老师手动公布）或已过截止时刻时展示准确状态与「立即刷新」按钮，绝不产出 NaN 计时器；
 * - 展示交卷时间戳与提交回执摘要，触控热区均满足 >= 44x44px。
 */
import dayjs from 'dayjs';
import { Clock3, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';

export interface KernelPendingReleaseBannerProps {
  readonly dueAt?: string | null | undefined;
  readonly submittedAt?: string | null | undefined;
  readonly attemptNo?: number | null | undefined;
  readonly attemptId?: string | null | undefined;
  readonly refreshing?: boolean | undefined;
  readonly onRefresh: () => void | Promise<void>;
}

export interface CountdownParts {
  readonly days: string;
  readonly hours: string;
  readonly minutes: string;
  readonly seconds: string;
  readonly totalSeconds: number;
}

export function parseFiniteTimestampMs(iso: string | null | undefined): number | null {
  if (typeof iso !== 'string') return null;
  const trimmed = iso.trim();
  if (trimmed.length === 0) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function padTwoDigits(n: number): string {
  const safe = Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
  return safe < 10 ? `0${safe}` : String(safe);
}

export function splitReleaseCountdownParts(remainingMs: number): CountdownParts {
  const safeMs = Number.isFinite(remainingMs) ? Math.max(0, remainingMs) : 0;
  const totalSeconds = Math.ceil(safeMs / 1000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  return {
    days: padTwoDigits(days),
    hours: padTwoDigits(hours),
    minutes: padTwoDigits(minutes),
    seconds: padTwoDigits(seconds),
    totalSeconds,
  };
}

function formatReadableTimestamp(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms)) return null;
  const d = dayjs(ms);
  return d.isValid() ? d.format('YYYY-MM-DD HH:mm:ss') : null;
}

export function KernelPendingReleaseBanner({
  dueAt,
  submittedAt,
  attemptNo,
  attemptId,
  refreshing = false,
  onRefresh,
}: KernelPendingReleaseBannerProps) {
  const dueMs = useMemo(() => parseFiniteTimestampMs(dueAt), [dueAt]);
  const submittedMs = useMemo(() => parseFiniteTimestampMs(submittedAt), [submittedAt]);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  // 记录每个 dueMs 首次挂载时是否尚未到期，以及是否已触发过唯一一次到期自动刷新，杜绝无限刷新死循环
  const mountWatchRef = useRef<{ dueMs: number; armed: boolean } | null>(null);
  const autoTriggeredDueMsRef = useRef<number | null>(null);

  if (dueMs === null) {
    mountWatchRef.current = null;
  } else if (mountWatchRef.current?.dueMs !== dueMs) {
    mountWatchRef.current = { dueMs, armed: Date.now() < dueMs };
  }

  useEffect(() => {
    if (dueMs === null) return;
    const currentNow = Date.now();
    setNowMs(currentNow);
    if (currentNow >= dueMs) return;

    const timer = window.setInterval(() => {
      const tick = Date.now();
      setNowMs(tick);
      if (tick >= dueMs) {
        window.clearInterval(timer);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [dueMs]);

  useEffect(() => {
    if (dueMs === null) return;
    if (!mountWatchRef.current?.armed || mountWatchRef.current.dueMs !== dueMs) return;
    if (nowMs < dueMs) return;
    if (autoTriggeredDueMsRef.current === dueMs) return;

    autoTriggeredDueMsRef.current = dueMs;
    void onRefreshRef.current();
  }, [dueMs, nowMs]);

  const handleManualRefresh = useCallback(() => {
    if (refreshing) return;
    void onRefreshRef.current();
  }, [refreshing]);

  const remainingMs = dueMs !== null ? dueMs - nowMs : null;
  const isCountingDown = dueMs !== null && remainingMs !== null && remainingMs > 0;
  const isPastDeadline = dueMs !== null && remainingMs !== null && remainingMs <= 0;
  const countdown = isCountingDown && remainingMs !== null
    ? splitReleaseCountdownParts(remainingMs)
    : null;

  const formattedSubmittedAt = formatReadableTimestamp(submittedMs);
  const formattedDueAt = formatReadableTimestamp(dueMs);
  const shortReceipt =
    typeof attemptId === 'string' && attemptId.trim().length > 0
      ? attemptId.trim().slice(0, 8)
      : null;

  const countdownUnits: readonly { readonly unit: string; readonly value: string; readonly label: string }[] =
    countdown
      ? [
          { unit: 'days', value: countdown.days, label: '天' },
          { unit: 'hours', value: countdown.hours, label: '时' },
          { unit: 'minutes', value: countdown.minutes, label: '分' },
          { unit: 'seconds', value: countdown.seconds, label: '秒' },
        ]
      : [];

  return (
    <div
      role="status"
      aria-live="polite"
      data-slot="pending-release-banner"
      className="space-y-3 rounded-xl border border-[var(--status-info-border)] bg-[var(--status-info-bg)]/45 p-4 text-card-foreground"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Clock3 aria-hidden className="size-4 shrink-0 text-[var(--status-info-fg)]" />
            <span>
              {isCountingDown
                ? '已交卷，成绩与解析将在截止后自动公布'
                : isPastDeadline
                  ? '已到公布截止时间，成绩与解析即将同步'
                  : '已交卷，等待老师公布成绩与解析'}
            </span>
          </div>
          <p className="text-xs text-muted-foreground tabular-nums">
            {isCountingDown && formattedDueAt
              ? `公布截止时间：${formattedDueAt}`
              : isPastDeadline
                ? '若页面尚未更新，请点击右侧「立即刷新」拉取最新成绩与解析。'
                : '本次作业设为公布后可见，老师开放或到达公布条件后可刷新查看。'}
          </p>
          {formattedSubmittedAt || attemptNo || shortReceipt ? (
            <p data-slot="submission-receipt" className="text-xs text-muted-foreground tabular-nums">
              {formattedSubmittedAt ? `交卷时间：${formattedSubmittedAt}` : '交卷回执已确认'}
              {typeof attemptNo === 'number' && Number.isFinite(attemptNo)
                ? ` · 第 ${attemptNo} 次提交`
                : ''}
              {shortReceipt ? ` · 回执 #${shortReceipt}` : ''}
            </p>
          ) : null}
        </div>

        <Button
          type="button"
          variant="outline"
          disabled={refreshing}
          onClick={handleManualRefresh}
          className="min-h-11 min-w-11 shrink-0 gap-1.5 bg-card px-3.5 text-xs font-semibold pointer-coarse:min-h-11 pointer-coarse:min-w-11"
        >
          <RefreshCw aria-hidden className={`size-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          <span>{refreshing ? '正在刷新…' : '立即刷新'}</span>
        </Button>
      </div>

      {countdown ? (
        <div
          role="timer"
          aria-label={`距离公布剩余 ${countdown.days} 天 ${countdown.hours} 时 ${countdown.minutes} 分 ${countdown.seconds} 秒`}
          data-slot="release-countdown"
          className="flex flex-wrap items-center gap-2 pt-0.5 tabular-nums"
        >
          <span className="text-xs font-medium text-muted-foreground">距离公布还剩</span>
          {countdownUnits.map((item) => (
            <span
              key={item.unit}
              data-slot="release-countdown-pill"
              data-unit={item.unit}
              className="inline-flex min-h-9 items-baseline gap-1 rounded-lg border border-[var(--border-hairline)] bg-card px-2.5 py-1 text-xs shadow-2xs"
            >
              <span className="text-sm font-bold text-foreground">{item.value}</span>
              <span className="text-[11px] font-medium text-muted-foreground">{item.label}</span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
