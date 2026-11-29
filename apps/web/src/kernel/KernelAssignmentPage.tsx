import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { z } from 'zod';
import { kernelAssignmentAttemptSchema, kernelAssignmentSessionSchema, type KernelAssignmentSession } from '@tutor/contract';
import { KernelRunPage } from './KernelRunPage.js';

const errorSchema = z.object({ message: z.string().optional() });
async function readData<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  const body: unknown = await response.json();
  if (!response.ok) {
    const error = errorSchema.safeParse(body);
    throw new Error(error.success ? error.data.message ?? `请求失败（${response.status}）` : `请求失败（${response.status}）`);
  }
  return z.object({ ok: z.literal(true), data: schema }).parse(body).data;
}

type SessionState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; session: KernelAssignmentSession };

export function KernelStudentAssignmentAttemptPage() {
  const { id } = useParams<{ id: string }>();
  const [state, setState] = useState<SessionState>({ kind: 'loading' });
  const [mode, setMode] = useState<'per_question' | 'after_attempt'>('after_attempt');
  const [choosingRedo, setChoosingRedo] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);
  const inFlight = useRef(false);
  const controller = useRef<AbortController | null>(null);
  const endpoint = `/api/student/assignments/${encodeURIComponent(id ?? '')}`;

  useEffect(() => {
    const ac = new AbortController(); controller.current = ac;
    setState({ kind: 'loading' }); setChoosingRedo(false); setError(null);
    if (!id) { setState({ kind: 'error', message: '缺少作业 ID。' }); return () => ac.abort(); }
    void fetch(`${endpoint}/session`, { credentials: 'include', headers: { 'x-portal': 'student' }, signal: ac.signal })
      .then(response => readData(response, kernelAssignmentSessionSchema))
      .then(session => { if (!ac.signal.aborted) setState({ kind: 'ready', session }); })
      .catch((error: unknown) => { if (!ac.signal.aborted) setState({ kind: 'error', message: error instanceof Error ? error.message : '作业加载失败。' }); });
    return () => ac.abort();
  }, [id, endpoint]);

  async function refresh() {
    const ac = controller.current; if (!ac || ac.signal.aborted) return;
    try {
      const response = await fetch(`${endpoint}/session`, { credentials: 'include', headers: { 'x-portal': 'student' }, signal: ac.signal });
      const session = await readData(response, kernelAssignmentSessionSchema);
      if (!ac.signal.aborted) setState({ kind: 'ready', session });
    } catch (error) { if (!ac.signal.aborted) setError(error instanceof Error ? error.message : '状态更新失败，请刷新后重试。'); }
  }

  async function act(action: 'start' | 'submit') {
    if (state.kind !== 'ready' || inFlight.current) return;
    const ac = controller.current; if (!ac || ac.signal.aborted) return;
    inFlight.current = true; setBusy(true); setError(null);
    try {
      const response = await fetch(`${endpoint}/${action === 'start' ? 'attempt' : 'submit'}`, {
        method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json', 'x-portal': 'student' }, signal: ac.signal,
        body: JSON.stringify(action === 'start' ? { workflowVersion: 1, feedbackMode: mode, redo: choosingRedo } : { runId: state.session.attempt?.runId }),
      });
      const attempt = await readData(response, kernelAssignmentAttemptSchema);
      if (ac.signal.aborted) return;
      setState({ kind: 'ready', session: { ...state.session, attempt } }); setChoosingRedo(false); setGeneration(n => n + 1);
    } catch (error) { if (!ac.signal.aborted) setError(error instanceof Error ? error.message : '操作失败，请重试。'); }
    finally { inFlight.current = false; if (!ac.signal.aborted) setBusy(false); }
  }

  switch (state.kind) {
    case 'loading': return <p className="p-6" role="status">正在加载作业…</p>;
    case 'error': return <div className="space-y-3 p-6"><p role="alert">{state.message}</p><Link to="/s/assignments">返回作业列表</Link></div>;
    case 'ready': {
      const { session } = state; const attempt = session.attempt;
      return <div>
        <section className="m-4 space-y-3 rounded-xl border p-4" aria-label="作业交卷状态">
          <h1 className="break-words text-lg font-semibold">{session.title}</h1>
          {error && <p role="alert" className="text-destructive">{error}</p>}
          {!attempt || choosingRedo ? <>
            <fieldset className="space-y-2"><legend>反馈节奏</legend>
              {session.allowedFeedbackModes.map(value => <label key={value} className="flex min-h-11 items-center gap-2">
                <input type="radio" name="feedback-mode" value={value} checked={mode === value} onChange={() => setMode(value)} />
                {value === 'per_question' ? '每题提交后查看反馈' : '确认交卷后查看反馈（以教师公布时间为准）'}
              </label>)}
            </fieldset>
            <button className="min-h-11 rounded-lg bg-primary px-4 text-primary-foreground" disabled={busy} onClick={() => { void act('start'); }}>开始作答</button>
            {choosingRedo && <button className="ml-3 min-h-11 px-3" disabled={busy} onClick={() => setChoosingRedo(false)}>取消</button>}
          </> : <>
            <p>第 {attempt.attemptNo} 次作答</p>
            {attempt.submittedAt ? <p role="status">已交卷</p> : <p>题目提交与整卷交卷分开保存。请提交各题后确认交卷。</p>}
            {!attempt.submittedAt && <button className="min-h-11 rounded-lg bg-primary px-4 text-primary-foreground disabled:opacity-50" disabled={busy || !attempt.allowedActions.submit} onClick={() => { void act('submit'); }}>确认交卷</button>}
            {attempt.allowedActions.redo && <button className="min-h-11 rounded-lg border px-4" disabled={busy} onClick={() => { setMode('after_attempt'); setChoosingRedo(true); }}>再做一次</button>}
          </>}
        </section>
        {attempt && !choosingRedo && <KernelRunPage key={`${attempt.runId}:${generation}`} portal="student" runIdOverride={attempt.runId} reviewAttemptId={attempt.attemptId} readOnly={attempt.submittedAt !== null} onCommandComplete={() => { void refresh(); }} />}
      </div>;
    }
    default: { const exhaustive: never = state; return exhaustive; }
  }
}
