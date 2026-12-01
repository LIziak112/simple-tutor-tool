import {
  type KernelAssignmentAttempt,
  kernelAssignmentAttemptSchema,
  type StudentRecordRow,
  studentRecordRowSchema,
} from '@tutor/contract';
import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { z } from 'zod';
import { AttemptStickyActionBar } from '@/components/patterns/AttemptStickyActionBar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { useStudentWorkspace } from '@/features/student/student-workspace-layout';
import { KernelRunPage } from './KernelRunPage.js';

async function data<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  const body: unknown = await response.json();
  if (!response.ok) {
    const error = z.object({ message: z.string().optional() }).safeParse(body);
    throw new Error(
      error.success ? (error.data.message ?? '作答请求失败。') : '作答请求失败。'
    );
  }
  return z.object({ ok: z.literal(true), data: schema }).parse(body).data;
}

type State =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | {
      kind: 'ready';
      record: StudentRecordRow;
      runId: string;
      attempt: KernelAssignmentAttempt | null;
    };

function resolveAttemptTitle(
  record: StudentRecordRow,
  attempt: KernelAssignmentAttempt | null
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
  const [busy, setBusy] = useState(false);
  const [generation, setGeneration] = useState(0);
  const controller = useRef<AbortController | null>(null);
  const inFlight = useRef(false);

  useEffect(() => {
    const ac = new AbortController();
    controller.current = ac;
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
            }
          ),
          studentRecordRowSchema
        );
        if (!record.runId) throw new Error('当前练习记录缺少运行标识，请刷新后重试。');
        const attempt =
          record.sourceType === 'wrong'
            ? await data(
                await fetch(
                  `/api/student/wrong-practice/${encodeURIComponent(record.runId)}`,
                  {
                    credentials: 'include',
                    headers: { 'x-portal': 'student' },
                    signal: ac.signal,
                  }
                ),
                kernelAssignmentAttemptSchema
              )
            : null;
        if (!ac.signal.aborted) {
          setState({ kind: 'ready', record, runId: record.runId, attempt });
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
    return () => ac.abort();
  }, [attemptId]);

  async function update(submit: boolean) {
    if (state.kind !== 'ready' || !state.attempt || inFlight.current) return;
    const ac = controller.current;
    if (!ac || ac.signal.aborted) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const attempt = await data(
        await fetch(
          `/api/student/wrong-practice/${encodeURIComponent(state.runId)}${
            submit ? '/submit' : ''
          }`,
          {
            credentials: 'include',
            headers: {
              'x-portal': 'student',
              ...(submit ? { 'content-type': 'application/json' } : {}),
            },
            signal: ac.signal,
            ...(submit ? { method: 'POST', body: '{}' } : {}),
          }
        ),
        kernelAssignmentAttemptSchema
      );
      if (ac.signal.aborted) return;
      setState({
        ...state,
        attempt,
        record: { ...state.record, submittedAt: attempt.submittedAt },
      });
      if (submit) setGeneration((value) => value + 1);
    } catch (err) {
      if (!ac.signal.aborted) {
        setError(err instanceof Error ? err.message : '状态更新失败。');
      }
    } finally {
      inFlight.current = false;
      if (!ac.signal.aborted) setBusy(false);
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
      const hasAssignmentBanner =
        !state.attempt &&
        state.record.submittedAt === null &&
        state.record.sourceType === 'assignment' &&
        Boolean(state.record.assignmentId);

      return (
        <div>
          {hasAssignmentBanner && state.record.assignmentId ? (
            <div className="mx-auto mt-3 max-w-[880px] flex items-center justify-between gap-3 rounded-xl border border-[var(--status-info-border)] bg-[var(--status-info-bg)] px-4 py-2.5 text-xs text-[var(--status-info-fg)]">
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
            key={`${state.runId}:${generation}`}
            portal="student"
            runIdOverride={state.runId}
            readOnly={state.record.submittedAt !== null}
            reviewAttemptId={state.record.attemptId}
            headerTitle={title}
            backHref={backHref}
            backLabel={backLabel}
            hasFixedBottomBar={Boolean(state.attempt)}
            onCommandComplete={() => {
              void update(false);
            }}
          />

          {state.attempt ? (
            <section aria-label="错题练习交卷状态">
              <AttemptStickyActionBar
                variant="fixed-bottom"
                progressText={
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">
                      错题重练 · 第 {state.attempt.attemptNo} 次
                    </span>
                    {state.attempt.submittedAt ? (
                      <Badge variant="success" role="status">
                        已交卷
                      </Badge>
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        提交各题后，再确认整卷交卷。
                      </span>
                    )}
                  </span>
                }
                noticesSlot={
                  error ? (
                    <p role="alert" className="text-destructive">
                      {error}
                    </p>
                  ) : undefined
                }
                actionsSlot={
                  <>
                    <Button asChild variant="outline" size="sm">
                      <Link to="/s/wrong">返回错题本</Link>
                    </Button>
                    {!state.attempt.submittedAt ? (
                      <Button
                        type="button"
                        disabled={busy || !state.attempt.allowedActions.submit}
                        onClick={() => {
                          void update(true);
                        }}
                      >
                        {busy ? '正在交卷…' : '确认交卷'}
                      </Button>
                    ) : null}
                  </>
                }
              />
            </section>
          ) : null}
        </div>
      );
    }
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}
