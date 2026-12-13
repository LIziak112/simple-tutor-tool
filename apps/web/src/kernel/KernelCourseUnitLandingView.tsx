/**
 * 课程单元开卷选配落地页（双门户 `/s/courses/:id/units/:unitId` 与 `/p/learn/courses/:id/units/:unitId` 共用）：
 * - 基于 StudentPracticeLandingShell 展示单元标题、题量与题型分布、首次/最近/最佳成绩摘要与倒序历次作答记录；
 * - 提供做题方式（一次性开卷会话意图，绑定 `courseId`/`unitId` 或返回的 `runId`，不篡改全局默认设置）、反馈节奏、单选自动下一题开关与 1–600 分钟可选限时选择器，透传 `timeLimitMinutes`。
 */
import {
  type PracticeFeedbackMode,
  type PracticeLayout,
  type StudentUnitLandingData,
  studentUnitLandingDataSchema,
} from '@tutor/contract';
import { BookOpen, Clock, Play, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { PageShellContainer } from '@/components/patterns/PageShellContainer';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  bindOneTimeLaunchLayoutIntentToRun,
  savePracticePreference,
  stageOneTimeLaunchLayoutIntent,
  updateWorkspacePracticePreference,
  useExtendedPracticePreference,
} from '@/features/practice-prefs/practice-preference-store';
import { formatResultCounts } from '@/features/question-display/attempt-time-label';
import {
  PRACTICE_QUESTION_TYPE_LABELS,
  PracticeAccessDeniedCard,
  PracticeAttemptHistorySection,
  PracticeLandingHeader,
} from '@/features/student/StudentPracticeLandingShell';
import { ApiError, isAbortReason, parseApiResponse } from '@/lib/api-response';

const TIME_LIMIT_PRESETS = [
  { label: '不限时', minutes: null },
  { label: '15 分钟', minutes: 15 },
  { label: '30 分钟', minutes: 30 },
  { label: '45 分钟', minutes: 45 },
  { label: '60 分钟', minutes: 60 },
] as const;

export interface CourseUnitStartOptionsPayload {
  readonly workflowVersion: 1;
  readonly feedbackMode?: PracticeFeedbackMode | undefined;
  readonly timeLimitMinutes?: number | undefined;
}

export type CourseUnitLaunchResult =
  | void
  | string
  | { readonly runId?: string | null | undefined }
  | null
  | undefined;

export type FetchUnitLandingOutcome =
  | { readonly kind: 'ok'; readonly data: StudentUnitLandingData }
  | { readonly kind: 'http_error'; readonly status: number; readonly code: string; readonly message: string }
  | { readonly kind: 'fallback_needed' };

/** 拉取单元落地页数据；非 HTTP 桩异常或未匹配占位壳返回 `fallback_needed` 平滑降级。 */
export async function fetchCourseUnitLanding(
  courseId: string, unitId: string, signal: AbortSignal, baseUrl = '',
): Promise<FetchUnitLandingOutcome> {
  let response: Response;
  try {
    response = await fetch(
      `${baseUrl}/api/student/courses/${encodeURIComponent(courseId)}/units/${encodeURIComponent(unitId)}/landing`,
      { credentials: 'include', headers: { 'x-portal': 'student' }, signal },
    );
  } catch (err) {
    if (isAbortReason(err)) throw err;
    return { kind: 'fallback_needed' };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (err) {
    if (isAbortReason(err)) throw err;
    return response.ok
      ? { kind: 'fallback_needed' }
      : { kind: 'http_error', status: response.status, code: 'HTTP_ERROR', message: `请求失败（${response.status}）` };
  }
  try {
    const shell = parseApiResponse(body, response.status);
    if (!shell.ok) return { kind: 'http_error', status: response.status, code: shell.error, message: shell.message };
    const parsed = studentUnitLandingDataSchema.safeParse(shell.data);
    return parsed.success ? { kind: 'ok', data: parsed.data } : { kind: 'fallback_needed' };
  } catch (err) {
    if (err instanceof ApiError) return { kind: 'http_error', status: err.status, code: err.code, message: err.message };
    return response.ok
      ? { kind: 'fallback_needed' }
      : { kind: 'http_error', status: response.status, code: 'HTTP_ERROR', message: `请求失败（${response.status}）` };
  }
}

export function CourseUnitLandingHttpErrorCard({
  status, code, message, backTo, backLabel, onRetry,
}: {
  readonly status: number; readonly code: string; readonly message: string;
  readonly backTo: string; readonly backLabel: string; readonly onRetry?: (() => void) | undefined;
}) {
  if (code === 'COURSE_ACCESS_DENIED' || status === 403 || status === 404) {
    return (
      <PageShellContainer width="reading" className="py-6">
        <PracticeAccessDeniedCard
          title={status === 404 ? '练习单元暂未开放' : '暂时无法访问这份课程练习'}
          description={status === 404 ? '该单元可能尚未发布或已被移除，可返回课程目录查看其他内容。' : message || '你可能已被移出这门课或课程已归档，有疑问请联系老师。'}
          backTo={backTo} backLabel={backLabel}
        />
      </PageShellContainer>
    );
  }
  return (
    <PageShellContainer width="reading" className="py-6">
      <div role="alert" className="space-y-3 rounded-xl border border-[var(--status-danger-border)] bg-card p-5 text-sm shadow-[var(--card-shadow)]">
        <p className="font-medium text-destructive">加载失败：{message}</p>
        <div className="flex flex-wrap gap-2">
          {onRetry ? <Button type="button" variant="outline" className="min-h-11" onClick={onRetry}>重试</Button> : null}
          <PracticeAccessDeniedCard title="返回上级目录" description="可先回到课程目录稍后再试。" backTo={backTo} backLabel={backLabel} />
        </div>
      </div>
    </PageShellContainer>
  );
}

export interface KernelCourseUnitLandingViewProps {
  readonly landing: StudentUnitLandingData;
  readonly backTo: string;
  readonly backLabel: string;
  readonly busy?: boolean | undefined;
  readonly error?: string | null | undefined;
  readonly onStartOrContinue: (
    options: CourseUnitStartOptionsPayload,
  ) => CourseUnitLaunchResult | Promise<CourseUnitLaunchResult>;
  readonly onRedo: (
    options: CourseUnitStartOptionsPayload,
  ) => CourseUnitLaunchResult | Promise<CourseUnitLaunchResult>;
  readonly onViewSubmittedAttempt: (attemptId: string) => void;
  readonly onOpenLatestSubmitted?: (() => void) | undefined;
}

function extractLaunchedRunId(outcome: CourseUnitLaunchResult): string | null {
  if (typeof outcome === 'string' && outcome.trim().length > 0) {
    return outcome.trim();
  }
  if (typeof outcome === 'object' && outcome !== null && typeof outcome.runId === 'string') {
    const trimmed = outcome.runId.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function formatScoreCell(score: number | null, counts: NonNullable<StudentUnitLandingData['summary']>['firstResultCounts']): string {
  const countsText = formatResultCounts(counts ?? null, false);
  if (score !== null && countsText !== '—') return `${score} 分（${countsText}）`;
  if (score !== null) return `${score} 分`;
  return countsText !== '—' ? countsText : '待判分';
}

export function KernelCourseUnitLandingView({
  landing, backTo, backLabel, busy = false, error = null,
  onStartOrContinue, onRedo, onViewSubmittedAttempt, onOpenLatestSubmitted,
}: KernelCourseUnitLandingViewProps) {
  const extendedPref = useExtendedPracticePreference();
  const rec = landing.practiceRecommendation;

  const [selectedLayout, setSelectedLayout] = useState<PracticeLayout>(() => extendedPref.layout ?? rec?.layout ?? 'list');
  const [selectedFeedback, setSelectedFeedback] = useState<PracticeFeedbackMode>(() => extendedPref.feedback ?? rec?.feedback ?? 'after_attempt');
  const [autoNext, setAutoNext] = useState<boolean>(() => extendedPref.autoNextOnChoice);
  const [customMode, setCustomMode] = useState<boolean>(() => {
    const recMin = rec?.timeLimitMinutes ?? null;
    return recMin !== null && !TIME_LIMIT_PRESETS.some((p) => p.minutes === recMin);
  });
  const [selectedMinutes, setSelectedMinutes] = useState<number | null>(() => rec?.timeLimitMinutes ?? null);
  const [customInput, setCustomInput] = useState<string>(() => (rec?.timeLimitMinutes !== undefined ? String(rec.timeLimitMinutes) : '25'));
  const [timeLimitError, setTimeLimitError] = useState<string | null>(null);

  const summary = landing.summary;
  const hasDraft = summary?.hasDraft === true || landing.attempts.some((a) => a.status === 'draft');
  const submittedCount = summary?.submittedCount ?? landing.attempts.filter((a) => a.status !== 'draft').length;
  const statusLabel = hasDraft ? '进行中' : submittedCount > 0 ? '已交卷' : '未开始';
  const sortedAttempts = [...landing.attempts].sort((a, b) => b.attemptNo - a.attemptNo);
  const typeBadges = Object.entries(landing.typeDistribution).map(([type, count]) => `${PRACTICE_QUESTION_TYPE_LABELS[type] ?? type} ${count}`).join(' · ');

  function handleLayoutPick(next: PracticeLayout) {
    setSelectedLayout(next);
  }

  function handleFeedbackPick(next: PracticeFeedbackMode) {
    setSelectedFeedback(next);
    if (extendedPref.accountId !== null) {
      try { savePracticePreference({ feedback: next }, extendedPref.accountId); } catch { /* ignore storage limits */ }
    }
  }

  function resolveValidatedOptions(): CourseUnitStartOptionsPayload | null {
    setTimeLimitError(null);
    let effectiveMinutes: number | undefined;
    if (customMode) {
      const parsed = Number(customInput.trim());
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 600) {
        setTimeLimitError('限时分钟数须为 1–600 之间的整数。');
        return null;
      }
      effectiveMinutes = parsed;
    } else if (selectedMinutes !== null) {
      effectiveMinutes = selectedMinutes;
    }
    return {
      workflowVersion: 1,
      feedbackMode: selectedFeedback,
      ...(effectiveMinutes !== undefined ? { timeLimitMinutes: effectiveMinutes } : {}),
    };
  }

  function launchAttemptWithIntent(
    trigger: (opts: CourseUnitStartOptionsPayload) => CourseUnitLaunchResult | Promise<CourseUnitLaunchResult>,
  ) {
    const opts = resolveValidatedOptions();
    if (!opts) return;
    const intentAccountId = extendedPref.accountId;
    const intentLayout = selectedLayout;
    const bindRun = (outcome: CourseUnitLaunchResult) => {
      const launchedRunId = extractLaunchedRunId(outcome);
      if (launchedRunId) {
        bindOneTimeLaunchLayoutIntentToRun({
          runId: launchedRunId,
          accountId: intentAccountId,
          layout: intentLayout,
          courseId: landing.courseId,
          unitId: landing.unitId,
        });
      }
    };
    stageOneTimeLaunchLayoutIntent({
      layout: intentLayout,
      accountId: intentAccountId,
      courseId: landing.courseId,
      unitId: landing.unitId,
    });
    const maybePromise = trigger(opts);
    if (maybePromise && typeof maybePromise === 'object' && 'then' in maybePromise && typeof maybePromise.then === 'function') {
      void maybePromise.then(bindRun, () => undefined);
    } else {
      bindRun(maybePromise as CourseUnitLaunchResult);
    }
  }

  return (
    <PageShellContainer as="section" width="reading" aria-label="课程单元练习落地页" className="flex flex-col gap-5 pb-8">
      <PracticeLandingHeader backTo={backTo} backLabel={backLabel} courseName={landing.courseName} icon={<BookOpen className="size-4" />} title={landing.title} />

      <div className="flex flex-col gap-4 rounded-xl border border-[var(--border-hairline)] bg-card p-5 shadow-[var(--card-shadow)]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
            <span>共 <b className="font-semibold text-foreground">{landing.questionCount}</b> 题</span>
            {typeBadges !== '' ? <span className="text-xs text-muted-foreground">{typeBadges}</span> : null}
            {landing.topic ? <span className="text-xs text-muted-foreground">主题：{landing.topic}</span> : null}
          </div>
          <Badge variant={hasDraft ? 'info' : submittedCount > 0 ? 'success' : 'neutral'} role="status">{statusLabel}</Badge>
        </div>

        {summary !== null && summary.submittedCount > 0 ? (
          <div aria-label="历次成绩摘要" className="grid gap-2.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/45 p-3 text-xs sm:grid-cols-3">
            <div><div className="text-muted-foreground">首次成绩</div><div className="mt-0.5 font-semibold text-foreground tabular-nums">{formatScoreCell(summary.firstScore, summary.firstResultCounts)}</div></div>
            <div><div className="text-muted-foreground">最近成绩</div><div className="mt-0.5 font-semibold text-foreground tabular-nums">{formatScoreCell(summary.latestScore, summary.latestResultCounts)}</div></div>
            <div><div className="text-muted-foreground">最佳成绩</div><div className="mt-0.5 font-semibold text-foreground tabular-nums">{formatScoreCell(summary.bestScore, summary.bestResultCounts)}</div></div>
            {summary.pendingCount > 0 ? <div className="sm:col-span-3"><Badge variant="warning">有 {summary.pendingCount} 题待老师批改</Badge></div> : null}
          </div>
        ) : null}

        <div className="space-y-3.5 rounded-lg border border-[var(--border-hairline)] p-4 text-xs">
          <fieldset className="space-y-2">
            <legend className="font-semibold text-foreground">做题方式</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {([['list', '整卷列表', '连续下滑浏览全卷题目'], ['single', '单题专注', '一次聚焦一题，支持方向键切题']] as const).map(([mode, label, desc]) => {
                const active = selectedLayout === mode;
                return (
                  <button key={mode} type="button" aria-pressed={active} onClick={() => handleLayoutPick(mode)}
                    className={`flex min-h-11 flex-col items-start justify-center rounded-lg border px-3 py-2 text-left transition-colors ${active ? 'border-primary bg-[var(--surface-selected)] text-foreground' : 'border-[var(--border-control)] bg-card text-muted-foreground hover:text-foreground'}`}>
                    <span className="font-semibold text-foreground">{label}</span>
                    <span className="text-[11px] text-muted-foreground">{desc}</span>
                  </button>
                );
              })}
            </div>
          </fieldset>

          <fieldset className="space-y-2">
            <legend className="font-semibold text-foreground">反馈节奏</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {([['after_attempt', '整卷交卷后看解析', '模拟整套练习，交卷后统一公布对错与解析'], ['per_question', '每题提交即看反馈', '单题保存提交后立即核对本题反馈']] as const).map(([mode, label, desc]) => {
                const active = selectedFeedback === mode;
                return (
                  <button key={mode} type="button" aria-pressed={active} onClick={() => handleFeedbackPick(mode)}
                    className={`flex min-h-11 flex-col items-start justify-center rounded-lg border px-3 py-2 text-left transition-colors ${active ? 'border-primary bg-[var(--surface-selected)] text-foreground' : 'border-[var(--border-control)] bg-card text-muted-foreground hover:text-foreground'}`}>
                    <span className="font-semibold text-foreground">{label}</span>
                    <span className="text-[11px] text-muted-foreground">{desc}</span>
                  </button>
                );
              })}
            </div>
          </fieldset>

          <fieldset className="space-y-2">
            <legend className="flex items-center gap-1.5 font-semibold text-foreground"><Clock aria-hidden className="size-3.5 text-muted-foreground" /><span>限时训练（可选 1–600 分钟）</span></legend>
            <div className="flex flex-wrap items-center gap-1.5">
              {TIME_LIMIT_PRESETS.map((preset) => {
                const active = !customMode && selectedMinutes === preset.minutes;
                return (
                  <button key={preset.label} type="button" aria-pressed={active} onClick={() => { setCustomMode(false); setSelectedMinutes(preset.minutes); setTimeLimitError(null); }}
                    className={`inline-flex min-h-11 items-center rounded-lg border px-3 text-xs font-medium transition-colors ${active ? 'border-primary bg-[var(--surface-selected)] font-semibold text-primary' : 'border-[var(--border-control)] bg-card text-foreground hover:bg-[var(--surface-hover)]'}`}>
                    {preset.label}
                  </button>
                );
              })}
              <button type="button" aria-pressed={customMode} onClick={() => { setCustomMode(true); setTimeLimitError(null); }}
                className={`inline-flex min-h-11 items-center rounded-lg border px-3 text-xs font-medium transition-colors ${customMode ? 'border-primary bg-[var(--surface-selected)] font-semibold text-primary' : 'border-[var(--border-control)] bg-card text-foreground hover:bg-[var(--surface-hover)]'}`}>
                自定义分钟
              </button>
              {customMode ? (
                <label className="inline-flex items-center gap-1.5">
                  <input type="number" min={1} max={600} step={1} aria-label="自定义限时分钟数" value={customInput} onChange={(e) => { setCustomInput(e.target.value); setTimeLimitError(null); }}
                    className="min-h-11 w-24 rounded-lg border border-[var(--border-control)] bg-card px-3 text-xs font-medium text-foreground tabular-nums" />
                  <span className="text-muted-foreground">分钟</span>
                </label>
              ) : null}
            </div>
            {timeLimitError ? <p role="alert" className="text-xs text-destructive">{timeLimitError}</p> : null}
          </fieldset>

          <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-foreground">
            <input type="checkbox" checked={autoNext} onChange={(e) => { setAutoNext(e.target.checked); updateWorkspacePracticePreference({ autoNextOnChoice: e.target.checked }); }} className="size-4 accent-primary" />
            <span>单选点选后自动切下一题</span>
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {hasDraft ? (
            <Button type="button" disabled={busy} className="min-h-11 gap-1.5 px-6 text-sm font-semibold" onClick={() => launchAttemptWithIntent(onStartOrContinue)}>
              <Play aria-hidden className="size-4" /><span>{busy ? '正在打开…' : '继续上次作答'}</span>
            </Button>
          ) : submittedCount > 0 ? (
            <>
              <Button type="button" disabled={busy} className="min-h-11 gap-1.5 px-6 text-sm font-semibold" onClick={() => launchAttemptWithIntent(onRedo)}>
                <RotateCcw aria-hidden className="size-4" /><span>{busy ? '正在开始…' : '再做一次'}</span>
              </Button>
              {onOpenLatestSubmitted || sortedAttempts[0] ? (
                <Button type="button" variant="outline" disabled={busy} className="min-h-11 px-4 text-sm"
                  onClick={() => { if (onOpenLatestSubmitted) onOpenLatestSubmitted(); else if (sortedAttempts[0]) onViewSubmittedAttempt(sortedAttempts[0].attemptId); }}>
                  查看已交卷
                </Button>
              ) : null}
            </>
          ) : (
            <Button type="button" disabled={busy} className="min-h-11 gap-1.5 px-6 text-sm font-semibold" onClick={() => launchAttemptWithIntent(onStartOrContinue)}>
              <Play aria-hidden className="size-4" /><span>{busy ? '正在准备…' : '开始练习'}</span>
            </Button>
          )}
          {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
        </div>
      </div>

      <PracticeAttemptHistorySection
        attempts={sortedAttempts}
        emptyText="还没有作答记录——选好上方偏好后点击「开始练习」开启第一轮。"
        itemAriaLabel={(attempt) => `${attempt.status === 'draft' ? '继续作答' : '查看复盘'}第 ${attempt.attemptNo} 次`}
        onSelectAttempt={(attempt) => {
          if (attempt.status === 'draft') {
            launchAttemptWithIntent(onStartOrContinue);
          } else {
            onViewSubmittedAttempt(attempt.attemptId);
          }
        }}
      />
    </PageShellContainer>
  );
}
