import type { ProjectedView } from '@learning-kernel/core';
import {
  type KernelAssignmentAttempt,
  type KernelAssignmentSession,
  kernelAssignmentAttemptSchema,
  kernelAssignmentSessionSchema,
} from '@tutor/contract';
import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { z } from 'zod';
import { FocusCabinHeader } from '@/components/patterns/FocusCabinHeader';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { usePracticePreference } from '@/features/practice-prefs/practice-preference-store';
import { useStudentWorkspace } from '@/features/student/student-workspace-layout';
import { KernelAttemptHost } from './KernelAttemptHost.js';
import { projectedViewPayloadSchema } from './KernelRunPage.js';

const errorSchema = z.object({ message: z.string().optional() });
const attemptResponseSchema = kernelAssignmentAttemptSchema.extend({
  view: projectedViewPayloadSchema.optional(),
});
const sessionResponseSchema = kernelAssignmentSessionSchema.extend({
  attempt: attemptResponseSchema.nullable(),
});

async function readData<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  const body: unknown = await response.json();
  if (!response.ok) {
    const error = errorSchema.safeParse(body);
    throw new Error(
      error.success
        ? (error.data.message ?? `请求失败（${response.status}）`)
        : `请求失败（${response.status}）`,
    );
  }
  return z.object({ ok: z.literal(true), data: schema }).parse(body).data;
}

type AssignmentSessionState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'pre_start'; readonly session: KernelAssignmentSession }
  | {
      readonly kind: 'active_run';
      readonly session: KernelAssignmentSession;
      readonly attempt: KernelAssignmentAttempt;
      readonly latestView?: ProjectedView | undefined;
    }
  | {
      readonly kind: 'choosing_redo';
      readonly session: KernelAssignmentSession;
      readonly previousAttempt: KernelAssignmentAttempt;
      readonly previousLatestView?: ProjectedView | undefined;
    };

function toInitialSessionState(
  parsed: z.infer<typeof sessionResponseSchema>,
): AssignmentSessionState {
  if (!parsed.attempt) {
    return { kind: 'pre_start', session: { ...parsed, attempt: null } };
  }
  const { view, ...attempt } = parsed.attempt;
  const session: KernelAssignmentSession = { ...parsed, attempt };
  return {
    kind: 'active_run',
    session,
    attempt,
    ...(view ? { latestView: view } : {}),
  };
}

export function KernelStudentAssignmentAttemptPage() {
  useStudentWorkspace();
  const { id } = useParams<{ id: string }>();
  const practicePref = usePracticePreference();
  const [state, setState] = useState<AssignmentSessionState>({ kind: 'loading' });
  const [userMode, setMode] = useState<'per_question' | 'after_attempt' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const actionBusyRef = useRef(false);
  const pageAbortRef = useRef<AbortController | null>(null);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const stateRef = useRef<AssignmentSessionState>(state);
  stateRef.current = state;
  const endpoint = `/api/student/assignments/${encodeURIComponent(id ?? '')}`;

  const allowedModes: readonly ('per_question' | 'after_attempt')[] =
    state.kind === 'pre_start' || state.kind === 'active_run' || state.kind === 'choosing_redo'
      ? state.session.allowedFeedbackModes
      : ['after_attempt'];
  const candidateMode = userMode ?? practicePref.feedback ?? 'after_attempt';
  const mode: 'per_question' | 'after_attempt' = allowedModes.includes(candidateMode)
    ? candidateMode
    : (allowedModes[0] ?? 'after_attempt');

  useEffect(() => {
    const ac = new AbortController();
    pageAbortRef.current = ac;
    refreshAbortRef.current?.abort();
    refreshAbortRef.current = null;
    actionBusyRef.current = false;
    setBusy(false);
    setState({ kind: 'loading' });
    setMode(null);
    setError(null);
    if (!id) {
      setState({ kind: 'error', message: '缺少作业 ID。' });
      return () => ac.abort();
    }
    void fetch(`${endpoint}/session`, {
      credentials: 'include',
      headers: { 'x-portal': 'student' },
      signal: ac.signal,
    })
      .then((response) => readData(response, sessionResponseSchema))
      .then((session) => {
        if (!ac.signal.aborted) setState(toInitialSessionState(session));
      })
      .catch((err: unknown) => {
        if (!ac.signal.aborted) {
          setState({
            kind: 'error',
            message: err instanceof Error ? err.message : '作业加载失败。',
          });
        }
      });
    return () => {
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
      ac.abort();
    };
  }, [id, endpoint]);

  async function refresh(): Promise<void> {
    if (stateRef.current.kind !== 'active_run' || actionBusyRef.current) return;
    const pageAc = pageAbortRef.current;
    if (!pageAc || pageAc.signal.aborted) return;

    refreshAbortRef.current?.abort();
    const refreshAc = new AbortController();
    refreshAbortRef.current = refreshAc;
    try {
      const response = await fetch(`${endpoint}/session`, {
        credentials: 'include',
        headers: { 'x-portal': 'student' },
        signal: refreshAc.signal,
      });
      const parsed = await readData(response, sessionResponseSchema);
      if (refreshAc.signal.aborted || pageAc.signal.aborted || actionBusyRef.current) return;
      setState((prev) => {
        if (prev.kind !== 'active_run') return prev;
        if (!parsed.attempt) return { kind: 'pre_start', session: { ...parsed, attempt: null } };
        const { view, ...attempt } = parsed.attempt;
        const nextView = view ?? (prev.attempt.runId === attempt.runId ? prev.latestView : undefined);
        return {
          kind: 'active_run',
          session: { ...parsed, attempt },
          attempt,
          ...(nextView ? { latestView: nextView } : {}),
        };
      });
    } catch (err) {
      if (!refreshAc.signal.aborted && !pageAc.signal.aborted && !actionBusyRef.current) {
        setError(err instanceof Error ? err.message : '状态更新失败，请刷新后重试。');
      }
    } finally {
      if (refreshAbortRef.current === refreshAc) {
        refreshAbortRef.current = null;
      }
    }
  }

  async function startAttempt(): Promise<void> {
    const current = stateRef.current;
    if ((current.kind !== 'pre_start' && current.kind !== 'choosing_redo') || actionBusyRef.current) {
      return;
    }
    const pageAc = pageAbortRef.current;
    if (!pageAc || pageAc.signal.aborted) return;
    refreshAbortRef.current?.abort();
    refreshAbortRef.current = null;
    actionBusyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`${endpoint}/attempt`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'content-type': 'application/json',
          'x-portal': 'student',
        },
        signal: pageAc.signal,
        body: JSON.stringify({
          workflowVersion: 1,
          feedbackMode: mode,
          redo: current.kind === 'choosing_redo',
        }),
      });
      const parsed = await readData(response, attemptResponseSchema);
      if (pageAc.signal.aborted) return;
      const { view, ...attempt } = parsed;
      setState({
        kind: 'active_run',
        session: { ...current.session, attempt },
        attempt,
        ...(view ? { latestView: view } : {}),
      });
    } catch (err) {
      if (!pageAc.signal.aborted) {
        setError(err instanceof Error ? err.message : '操作失败，请重试。');
      }
    } finally {
      actionBusyRef.current = false;
      if (!pageAc.signal.aborted) setBusy(false);
    }
  }

  async function commitSubmit({
    runId,
    signal,
  }: {
    readonly runId: string;
    readonly signal: AbortSignal;
  }): Promise<{
    readonly submittedAt: string | null;
    readonly latestView?: ProjectedView | undefined;
  }> {
    const pageAc = pageAbortRef.current;
    if (!pageAc || pageAc.signal.aborted) {
      return { submittedAt: null };
    }
    const combinedSignal = AbortSignal.any([pageAc.signal, signal]);
    refreshAbortRef.current?.abort();
    refreshAbortRef.current = null;
    actionBusyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`${endpoint}/submit`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'content-type': 'application/json',
          'x-portal': 'student',
        },
        signal: combinedSignal,
        body: JSON.stringify({ runId }),
      });
      const parsed = await readData(response, attemptResponseSchema);
      if (combinedSignal.aborted) {
        return { submittedAt: parsed.submittedAt, ...(parsed.view ? { latestView: parsed.view } : {}) };
      }
      const { view, ...attempt } = parsed;
      setState((prev) =>
        prev.kind === 'active_run'
          ? {
              kind: 'active_run',
              session: { ...prev.session, attempt },
              attempt,
              ...(view ? { latestView: view } : prev.latestView ? { latestView: prev.latestView } : {}),
            }
          : prev,
      );
      return { submittedAt: attempt.submittedAt, ...(view ? { latestView: view } : {}) };
    } finally {
      actionBusyRef.current = false;
      if (!pageAc.signal.aborted) setBusy(false);
    }
  }

  switch (state.kind) {
    case 'loading':
      return (
        <div className="w-full space-y-4 py-8" role="status">
          <p className="text-sm text-muted-foreground">正在加载作业…</p>
          <Skeleton className="h-32 w-full rounded-xl" />
          <Skeleton className="h-48 w-full rounded-xl" />
        </div>
      );
    case 'error':
      return (
        <div className="mx-auto my-8 max-w-[680px] space-y-3 rounded-xl border border-[var(--status-danger-border)] bg-card p-6 text-sm shadow-[var(--card-shadow)]">
          <p role="alert" className="font-medium text-destructive">
            {state.message}
          </p>
          <Button asChild variant="outline" size="sm">
            <Link to="/s/assignments">返回作业列表</Link>
          </Button>
        </div>
      );
    case 'pre_start':
    case 'choosing_redo': {
      const { session } = state;
      const isRedo = state.kind === 'choosing_redo';
      return (
        <div className="space-y-6 pb-12">
          <FocusCabinHeader
            title={session.title}
            backHref="/s/assignments"
            backLabel="返回作业"
            className="-mx-3 -mt-4 sm:-mx-6"
          />
          <section
            aria-label="作业交卷状态"
            className="mx-auto max-w-[680px] space-y-5 rounded-xl border border-[var(--border-hairline)] bg-card p-6 shadow-[var(--card-shadow)]"
          >
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-foreground">
                准备开始作答
              </h2>
              <p className="text-sm text-muted-foreground">
                选择本次作答的反馈查看方式，作答期间草稿与手写笔迹将自动保存。
              </p>
            </div>

            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}

            <fieldset className="space-y-2.5">
              <legend className="mb-1 text-xs font-semibold text-muted-foreground">
                反馈节奏
              </legend>
              {session.allowedFeedbackModes.map((value) => {
                const checked = mode === value;
                return (
                  <label
                    key={value}
                    className={`flex min-h-12 cursor-pointer items-center gap-3 rounded-xl border px-4 py-3 text-sm transition-colors ${
                      checked
                        ? 'border-primary bg-[var(--surface-selected)] font-medium text-foreground'
                        : 'border-[var(--border-hairline)] bg-card text-foreground hover:bg-[var(--surface-hover)]'
                    }`}
                  >
                    <input
                      type="radio"
                      name="feedback-mode"
                      value={value}
                      checked={checked}
                      onChange={() => setMode(value)}
                      className="accent-primary"
                    />
                    <span>
                      {value === 'per_question'
                        ? '每题提交后查看反馈'
                        : '确认交卷后查看反馈（以教师公布时间为准）'}
                    </span>
                  </label>
                );
              })}
            </fieldset>

            <div className="flex flex-wrap items-center gap-2.5 pt-1">
              <Button
                type="button"
                disabled={busy}
                onClick={() => {
                  void startAttempt();
                }}
              >
                {busy ? '正在准备…' : '开始作答'}
              </Button>
              {isRedo ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    setError(null);
                    setState({
                      kind: 'active_run',
                      session: state.session,
                      attempt: state.previousAttempt,
                      ...(state.previousLatestView ? { latestView: state.previousLatestView } : {}),
                    });
                  }}
                >
                  取消
                </Button>
              ) : null}
            </div>
          </section>
        </div>
      );
    }
    case 'active_run': {
      const { session, attempt } = state;
      const isSubmitted = attempt.submittedAt !== null;

      return (
        <KernelAttemptHost
          sectionAriaLabel="作业交卷状态"
          runId={attempt.runId}
          reviewAttemptId={attempt.attemptId}
          readOnly={isSubmitted}
          latestServerView={state.latestView}
          headerTitle={session.title}
          headerSubtitle={`第 ${attempt.attemptNo} 次作答`}
          backHref="/s/assignments"
          backLabel="返回作业"
          feedbackMode={attempt.feedbackMode}
          hasFixedBottomBar
          bottomNoticesSlot={
            error ? (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            ) : undefined
          }
          adapter={{
            onBeforeSubmit: () => {
              refreshAbortRef.current?.abort();
              refreshAbortRef.current = null;
              setError(null);
            },
            commitSubmit: !isSubmitted ? commitSubmit : undefined,
            onCommandComplete: () => {
              void refresh();
            },
            onRedoAttempt: attempt.allowedActions.redo
              ? () => {
                  setMode(null);
                  setError(null);
                  setState({
                    kind: 'choosing_redo',
                    session,
                    previousAttempt: attempt,
                    ...(state.latestView ? { previousLatestView: state.latestView } : {}),
                  });
                }
              : undefined,
          }}
        />
      );
    }
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}
