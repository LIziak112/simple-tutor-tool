import {
  type KernelAssignmentSession,
  kernelAssignmentAttemptSchema,
  kernelAssignmentSessionSchema,
} from '@tutor/contract';
import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { z } from 'zod';
import { AttemptStickyActionBar } from '@/components/patterns/AttemptStickyActionBar';
import { FocusCabinHeader } from '@/components/patterns/FocusCabinHeader';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { usePracticePreference } from '@/features/practice-prefs/practice-preference-store';
import { useStudentWorkspace } from '@/features/student/student-workspace-layout';
import { KernelRunPage } from './KernelRunPage.js';

const errorSchema = z.object({ message: z.string().optional() });

async function readData<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  const body: unknown = await response.json();
  if (!response.ok) {
    const error = errorSchema.safeParse(body);
    throw new Error(
      error.success
        ? (error.data.message ?? `请求失败（${response.status}）`)
        : `请求失败（${response.status}）`
    );
  }
  return z.object({ ok: z.literal(true), data: schema }).parse(body).data;
}

type SessionState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; session: KernelAssignmentSession };

export function KernelStudentAssignmentAttemptPage() {
  useStudentWorkspace();
  const { id } = useParams<{ id: string }>();
  const practicePref = usePracticePreference();
  const [state, setState] = useState<SessionState>({ kind: 'loading' });
  const [userMode, setMode] = useState<'per_question' | 'after_attempt' | null>(null);
  const [choosingRedo, setChoosingRedo] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);
  const inFlight = useRef(false);
  const controller = useRef<AbortController | null>(null);
  const endpoint = `/api/student/assignments/${encodeURIComponent(id ?? '')}`;

  const allowedModes: readonly ('per_question' | 'after_attempt')[] =
    state.kind === 'ready' ? state.session.allowedFeedbackModes : ['after_attempt'];
  const candidateMode = userMode ?? practicePref.feedback ?? 'after_attempt';
  const mode: 'per_question' | 'after_attempt' = allowedModes.includes(candidateMode)
    ? candidateMode
    : (allowedModes[0] ?? 'after_attempt');

  useEffect(() => {
    const ac = new AbortController();
    controller.current = ac;
    setState({ kind: 'loading' });
    setMode(null);
    setChoosingRedo(false);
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
      .then((response) => readData(response, kernelAssignmentSessionSchema))
      .then((session) => {
        if (!ac.signal.aborted) setState({ kind: 'ready', session });
      })
      .catch((err: unknown) => {
        if (!ac.signal.aborted) {
          setState({
            kind: 'error',
            message: err instanceof Error ? err.message : '作业加载失败。',
          });
        }
      });
    return () => ac.abort();
  }, [id, endpoint]);

  async function refresh() {
    const ac = controller.current;
    if (!ac || ac.signal.aborted) return;
    try {
      const response = await fetch(`${endpoint}/session`, {
        credentials: 'include',
        headers: { 'x-portal': 'student' },
        signal: ac.signal,
      });
      const session = await readData(response, kernelAssignmentSessionSchema);
      if (!ac.signal.aborted) setState({ kind: 'ready', session });
    } catch (err) {
      if (!ac.signal.aborted) {
        setError(err instanceof Error ? err.message : '状态更新失败，请刷新后重试。');
      }
    }
  }

  async function act(action: 'start' | 'submit') {
    if (state.kind !== 'ready' || inFlight.current) return;
    const ac = controller.current;
    if (!ac || ac.signal.aborted) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(
        `${endpoint}/${action === 'start' ? 'attempt' : 'submit'}`,
        {
          method: 'POST',
          credentials: 'include',
          headers: {
            'content-type': 'application/json',
            'x-portal': 'student',
          },
          signal: ac.signal,
          body: JSON.stringify(
            action === 'start'
              ? { workflowVersion: 1, feedbackMode: mode, redo: choosingRedo }
              : { runId: state.session.attempt?.runId }
          ),
        }
      );
      const attempt = await readData(response, kernelAssignmentAttemptSchema);
      if (ac.signal.aborted) return;
      setState({ kind: 'ready', session: { ...state.session, attempt } });
      setChoosingRedo(false);
      setGeneration((n) => n + 1);
    } catch (err) {
      if (!ac.signal.aborted) {
        setError(err instanceof Error ? err.message : '操作失败，请重试。');
      }
    } finally {
      inFlight.current = false;
      if (!ac.signal.aborted) setBusy(false);
    }
  }

  switch (state.kind) {
    case 'loading':
      return (
        <div className="mx-auto max-w-[880px] space-y-4 py-8" role="status">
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
    case 'ready': {
      const { session } = state;
      const attempt = session.attempt;

      if (!attempt || choosingRedo) {
        return (
          <div className="space-y-6 pb-12">
            <FocusCabinHeader
              title={session.title}
              backHref="/s/assignments"
              backLabel="返回作业"
              className="-mx-3 sm:-mx-6"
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
                    void act('start');
                  }}
                >
                  {busy ? '正在准备…' : '开始作答'}
                </Button>
                {choosingRedo ? (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => setChoosingRedo(false)}
                  >
                    取消
                  </Button>
                ) : null}
              </div>
            </section>
          </div>
        );
      }

      return (
        <div aria-label="作业交卷状态">
          <KernelRunPage
            key={`${attempt.runId}:${generation}`}
            portal="student"
            runIdOverride={attempt.runId}
            reviewAttemptId={attempt.attemptId}
            readOnly={attempt.submittedAt !== null}
            headerTitle={session.title}
            headerSubtitle={`第 ${attempt.attemptNo} 次作答`}
            backHref="/s/assignments"
            backLabel="返回作业"
            hasFixedBottomBar
            onCommandComplete={() => {
              void refresh();
            }}
          />

          <AttemptStickyActionBar
            variant="fixed-bottom"
            progressText={
              <span className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-foreground">
                  第 {attempt.attemptNo} 次作答
                </span>
                {attempt.submittedAt ? (
                  <Badge variant="success" role="status">
                    已交卷
                  </Badge>
                ) : (
                  <span className="text-xs text-muted-foreground">
                    各题保存提交后，点击右侧按钮完成整卷交卷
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
                {!attempt.submittedAt ? (
                  <Button
                    type="button"
                    disabled={busy || !attempt.allowedActions.submit}
                    onClick={() => {
                      void act('submit');
                    }}
                  >
                    {busy ? '正在交卷…' : '确认交卷'}
                  </Button>
                ) : null}
                {attempt.allowedActions.redo ? (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      setMode(null);
                      setChoosingRedo(true);
                    }}
                  >
                    再做一次
                  </Button>
                ) : null}
              </>
            }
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
