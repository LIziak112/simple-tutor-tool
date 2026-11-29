import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { z } from 'zod';
import { kernelAssignmentAttemptSchema, studentRecordRowSchema, type KernelAssignmentAttempt, type StudentRecordRow } from '@tutor/contract';
import { KernelRunPage } from './KernelRunPage.js';

async function data<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  const body: unknown = await response.json();
  if (!response.ok) {
    const error = z.object({ message: z.string().optional() }).safeParse(body);
    throw new Error(error.success ? error.data.message ?? '作答请求失败。' : '作答请求失败。');
  }
  return z.object({ ok: z.literal(true), data: schema }).parse(body).data;
}
type State = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ready'; record: StudentRecordRow; runId: string; attempt: KernelAssignmentAttempt | null };

export function KernelStudentAttemptPage() {
  const { attemptId } = useParams<{ attemptId: string }>();
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [generation, setGeneration] = useState(0);
  const controller = useRef<AbortController | null>(null);
  const inFlight = useRef(false);
  useEffect(() => {
    const ac = new AbortController(); controller.current = ac;
    setState({ kind: 'loading' }); setError(null);
    void (async () => {
      try {
        if (!attemptId) throw new Error('缺少作答标识。');
        const record = await data(await fetch(`/api/student/attempts/${encodeURIComponent(attemptId)}/context`, {
          credentials: 'include', headers: { 'x-portal': 'student' }, signal: ac.signal,
        }), studentRecordRowSchema);
        if (!record.runId) throw new Error('作答缺少内核运行标识。');
        const attempt = record.sourceType === 'wrong' ? await data(await fetch(`/api/student/wrong-practice/${encodeURIComponent(record.runId)}`, {
          credentials: 'include', headers: { 'x-portal': 'student' }, signal: ac.signal,
        }), kernelAssignmentAttemptSchema) : null;
        if (!ac.signal.aborted) setState({ kind: 'ready', record, runId: record.runId, attempt });
      } catch (error) { if (!ac.signal.aborted) setState({ kind: 'error', message: error instanceof Error ? error.message : '作答加载失败。' }); }
    })();
    return () => ac.abort();
  }, [attemptId]);

  async function update(submit: boolean) {
    if (state.kind !== 'ready' || !state.attempt || inFlight.current) return;
    const ac = controller.current; if (!ac || ac.signal.aborted) return;
    inFlight.current = true; setBusy(true); setError(null);
    try {
      const attempt = await data(await fetch(`/api/student/wrong-practice/${encodeURIComponent(state.runId)}${submit ? '/submit' : ''}`, {
        credentials: 'include', headers: { 'x-portal': 'student', ...(submit ? { 'content-type': 'application/json' } : {}) }, signal: ac.signal,
        ...(submit ? { method: 'POST', body: '{}' } : {}),
      }), kernelAssignmentAttemptSchema);
      if (ac.signal.aborted) return;
      setState({ ...state, attempt, record: { ...state.record, submittedAt: attempt.submittedAt } });
      if (submit) setGeneration(value => value + 1);
    } catch (error) { if (!ac.signal.aborted) setError(error instanceof Error ? error.message : '状态更新失败。'); }
    finally { inFlight.current = false; if (!ac.signal.aborted) setBusy(false); }
  }

  switch (state.kind) {
    case 'loading': return <p role="status" className="p-6">正在加载作答…</p>;
    case 'error': return <div className="space-y-3 p-6"><p role="alert">{state.message}</p><Link to="/s/records">返回作答记录</Link></div>;
    case 'ready': return <div>
      {state.attempt && <section aria-label="错题练习交卷状态" className="m-4 space-y-3 rounded-xl border p-4">
        <h1 className="text-lg font-semibold">错题重练 · 第 {state.attempt.attemptNo} 次</h1>
        {error && <p role="alert" className="text-destructive">{error}</p>}
        {state.attempt.submittedAt ? <p role="status">已交卷</p> : <>
          <p>提交各题后，再确认整卷交卷。</p>
          <button className="min-h-11 rounded-lg bg-primary px-4 text-primary-foreground disabled:opacity-50" disabled={busy || !state.attempt.allowedActions.submit} onClick={() => { void update(true); }}>确认交卷</button>
        </>}
        <Link className="inline-flex min-h-11 items-center px-3 text-primary underline" to="/s/wrong">返回错题本</Link>
      </section>}
      {!state.attempt && state.record.submittedAt === null && state.record.sourceType === 'assignment' && state.record.assignmentId && <p className="p-4"><Link className="text-primary underline" to={`/s/assignments/${encodeURIComponent(state.record.assignmentId)}`}>返回作业入口确认交卷</Link></p>}
      <KernelRunPage key={`${state.runId}:${generation}`} portal="student" runIdOverride={state.runId}
        readOnly={state.record.submittedAt !== null} reviewAttemptId={state.record.attemptId} onCommandComplete={() => { void update(false); }} />
    </div>;
    default: { const exhaustive: never = state; return exhaustive; }
  }
}
