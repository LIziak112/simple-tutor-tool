import type { ProjectedView } from '@learning-kernel/core';
import {
  type KernelAssignmentAttempt,
  kernelAssignmentAttemptSchema,
  type StudentAttemptContext,
  studentAttemptContextSchema,
} from '@tutor/contract';
import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useStudentWorkspace } from '@/features/student/student-workspace-layout';
import type { KernelWorkspaceDraftBridge } from './KernelAttemptWorkspace.js';
import { KernelRunPage, projectedViewPayloadSchema } from './KernelRunPage.js';

type AttemptSyncPhase = 'idle' | 'refreshing' | 'submitting';

const attemptResponseSchema = kernelAssignmentAttemptSchema.extend({
  view: projectedViewPayloadSchema.optional(),
});

async function data<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  const body: unknown = await response.json();
  if (!response.ok) {
    const error = z.object({ message: z.string().optional() }).safeParse(body);
    throw new Error(
      error.success ? (error.data.message ?? '作答请求失败。') : '作答请求失败。',
    );
  }
  return z.object({ ok: z.literal(true), data: schema }).parse(body).data;
}

type State =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | {
      readonly kind: 'ready';
      readonly record: StudentAttemptContext;
      readonly runId: string;
      readonly attempt: KernelAssignmentAttempt | null;
      readonly latestView?: ProjectedView | undefined;
    };

function resolveAttemptTitle(
  record: StudentAttemptContext,
  attempt: KernelAssignmentAttempt | null,
): string {
  if (attempt) return `错题重练 · 第 ${attempt.attemptNo} 次`;
  if (record.sourceType === 'assignment') {
    return record.assignmentTitle ?? '作业作答详情';
  }
  if (record.unitTitle) {
    return `${record.unitTitle} · 第 ${record.attemptNo} 次`;
  }
  return '作答与复盘详情';
}

export function KernelStudentAttemptPage() {
  useStudentWorkspace();
  const { attemptId } = useParams<{ attemptId: string }>();
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [error, setError] = useState<string | null>(null);
  const [draftBridge, setDraftBridge] = useState<KernelWorkspaceDraftBridge | null>(null);
  const syncPhaseRef = useRef<AttemptSyncPhase>('idle');
  const readSyncPhase = (): AttemptSyncPhase => syncPhaseRef.current;
  const pageAbortRef = useRef<AbortController | null>(null);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const stateRef = useRef<State>(state);
  stateRef.current = state;

  useEffect(() => {
    const ac = new AbortController();
    pageAbortRef.current = ac;
    refreshAbortRef.current?.abort();
    refreshAbortRef.current = null;
    syncPhaseRef.current = 'idle';
    setDraftBridge(null);
    setState({ kind: 'loading' });
    setError(null);
    void (async () => {
      try {
        if (!attemptId) throw new Error('缺少作答标识。');
        const record = await data(
          await fetch(
            `/api/student/attempts/${encodeURIComponent(attemptId)}/context`,
            {
              credentials: 'include',
              headers: { 'x-portal': 'student' },
              signal: ac.signal,
            },
          ),
          studentAttemptContextSchema,
        );
        if (!record.runId) throw new Error('当前练习记录缺少运行标识，请刷新后重试。');
        const attemptResponse =
          record.sourceType === 'wrong'
            ? await data(
                await fetch(
                  `/api/student/wrong-practice/${encodeURIComponent(record.runId)}`,
                  {
                    credentials: 'include',
                    headers: { 'x-portal': 'student' },
                    signal: ac.signal,
                  },
                ),
                attemptResponseSchema,
              )
            : null;
        if (!ac.signal.aborted) {
          if (attemptResponse) {
            const { view, ...attempt } = attemptResponse;
            setState({
              kind: 'ready',
              record,
              runId: record.runId,
              attempt,
              ...(view ? { latestView: view } : {}),
            });
          } else {
            setState({ kind: 'ready', record, runId: record.runId, attempt: null });
          }
        }
      } catch (err) {
        if (!ac.signal.aborted) {
          setState({
            kind: 'error',
            message: err instanceof Error ? err.message : '作答加载失败。',
          });
        }
      }
    })();
    return () => {
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
      ac.abort();
    };
  }, [attemptId]);

  async function refreshWrongPractice(): Promise<void> {
    const current = stateRef.current;
    if (current.kind !== 'ready' || !current.attempt || syncPhaseRef.current === 'submitting') {
      return;
    }
    const pageAc = pageAbortRef.current;
    if (!pageAc || pageAc.signal.aborted) return;

    refreshAbortRef.current?.abort();
    const refreshAc = new AbortController();
    refreshAbortRef.current = refreshAc;
    syncPhaseRef.current = 'refreshing';

    try {
      const response = await data(
        await fetch(
          `/api/student/wrong-practice/${encodeURIComponent(current.runId)}`,
          {
            credentials: 'include',
            headers: { 'x-portal': 'student' },
            signal: refreshAc.signal,
          },
        ),
        attemptResponseSchema,
      );
      if (refreshAc.signal.aborted || pageAc.signal.aborted || readSyncPhase() === 'submitting') {
        return;
      }
      const { view, ...attempt } = response;
      setState((prev) =>
        prev.kind === 'ready' && prev.runId === attempt.runId
          ? {
              ...prev,
              attempt,
              record: { ...prev.record, submittedAt: attempt.submittedAt },
              ...(view ? { latestView: view } : {}),
            }
          : prev,
      );
    } catch (err) {
      if (!refreshAc.signal.aborted && !pageAc.signal.aborted && readSyncPhase() !== 'submitting') {
        setError(err instanceof Error ? err.message : '状态更新失败。');
      }
    } finally {
      if (refreshAbortRef.current === refreshAc) {
        refreshAbortRef.current = null;
      }
      if (readSyncPhase() === 'refreshing' && !pageAc.signal.aborted) {
        syncPhaseRef.current = 'idle';
      }
    }
  }

  async function submitWrongPractice(): Promise<void> {
    const current = stateRef.current;
    if (current.kind !== 'ready' || !current.attempt || syncPhaseRef.current === 'submitting') {
      return;
    }
    const pageAc = pageAbortRef.current;
    if (!pageAc || pageAc.signal.aborted) return;

    refreshAbortRef.current?.abort();
    refreshAbortRef.current = null;
    syncPhaseRef.current = 'submitting';
    setError(null);

    try {
      if (draftBridge && !(await draftBridge.flushUnsubmittedDrafts())) {
        return;
      }
      if (pageAc.signal.aborted) return;
      const response = await data(
        await fetch(
          `/api/student/wrong-practice/${encodeURIComponent(current.runId)}/submit`,
          {
            method: 'POST',
            credentials: 'include',
            headers: {
              'x-portal': 'student',
              'content-type': 'application/json',
            },
            signal: pageAc.signal,
            body: '{}',
          },
        ),
        attemptResponseSchema,
      );
      if (pageAc.signal.aborted) return;
      const { view, ...attempt } = response;
      setState((prev) =>
        prev.kind === 'ready' && prev.runId === attempt.runId
          ? {
              ...prev,
              attempt,
              record: { ...prev.record, submittedAt: attempt.submittedAt },
              ...(view ? { latestView: view } : {}),
            }
          : prev,
      );
    } catch (err) {
      if (!pageAc.signal.aborted) {
        setError(err instanceof Error ? err.message : '状态更新失败。');
      }
    } finally {
      syncPhaseRef.current = 'idle';
    }
  }

  switch (state.kind) {
    case 'loading':
      return (
        <div role="status" className="mx-auto max-w-[880px] space-y-4 py-8">
          <p className="text-sm text-muted-foreground">正在加载作答…</p>
          <Skeleton className="h-32 w-full rounded-xl" />
          <Skeleton className="h-44 w-full rounded-xl" />
        </div>
      );
    case 'error':
      return (
        <div className="mx-auto my-8 max-w-[680px] space-y-3 rounded-xl border border-[var(--status-danger-border)] bg-card p-6 text-sm shadow-[var(--card-shadow)]">
          <p role="alert" className="font-medium text-destructive">
            {state.message}
          </p>
          <Button asChild variant="outline" size="sm">
            <Link to="/s/records">返回作答记录</Link>
          </Button>
        </div>
      );
    case 'ready': {
      const title = resolveAttemptTitle(state.record, state.attempt);
      const backHref = state.attempt ? '/s/wrong' : '/s/records';
      const backLabel = state.attempt ? '返回错题本' : '返回记录';
      const isLessonRecord = Boolean(state.record.lectureId);
      const effectiveFeedbackMode =
        state.attempt?.feedbackMode ?? (isLessonRecord ? 'per_question' : 'after_attempt');
      const hasAssignmentBanner =
        !state.attempt &&
        state.record.submittedAt === null &&
        state.record.sourceType === 'assignment' &&
        Boolean(state.record.assignmentId);

      return (
        <div>
          {hasAssignmentBanner && state.record.assignmentId ? (
            <div className="mx-auto mt-3 flex max-w-[880px] items-center justify-between gap-3 rounded-xl border border-[var(--status-info-border)] bg-[var(--status-info-bg)] px-4 py-2.5 text-xs text-[var(--status-info-fg)]">
              <span>当前为未交卷作业草稿，如需整卷交卷请前往作业作答页操作。</span>
              <Link
                className="shrink-0 font-semibold underline underline-offset-2"
                to={`/s/assignments/${encodeURIComponent(state.record.assignmentId)}`}
              >
                返回作业入口确认交卷
              </Link>
            </div>
          ) : null}

          <KernelRunPage
            key={state.runId}
            portal="student"
            runIdOverride={state.runId}
            readOnly={state.record.submittedAt !== null}
            reviewAttemptId={state.record.attemptId}
            latestServerView={state.latestView}
            onDraftBridgeChange={setDraftBridge}
            headerTitle={title}
            backHref={backHref}
            backLabel={backLabel}
            startedAt={state.record.startedAt}
            isLesson={isLessonRecord}
            feedbackMode={effectiveFeedbackMode}
            hasFixedBottomBar={!isLessonRecord}
            onSubmitAttempt={
              state.attempt && !state.attempt.submittedAt
                ? submitWrongPractice
                : undefined
            }
            extraBottomActions={
              state.attempt ? (
                <Button
                  asChild
                  variant="outline"
                  size="sm"
                  className="min-h-10 max-md:min-h-11 pointer-coarse:min-h-11"
                >
                  <Link to="/s/wrong">返回错题本</Link>
                </Button>
              ) : undefined
            }
            bottomNoticesSlot={
              error ? (
                <p role="alert" className="text-destructive">
                  {error}
                </p>
              ) : undefined
            }
            onCommandComplete={() => {
              void refreshWrongPractice();
            }}
          />
        </div>
      );
    }
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}
