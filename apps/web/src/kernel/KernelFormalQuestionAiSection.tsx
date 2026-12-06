import { QueryClientContext } from '@tanstack/react-query';
import {
  type AiMessage, type AiPolicyResolution, type AiStatusData, type AiTaskCreateRequest,
  type AiTaskDetailData, type AiTaskFollowupData, type AiTaskFollowupRequest,
  type AiTaskListData, type AiTaskPublic, type AiTaskShareData,
  aiStatusDataSchema, aiTaskDetailDataSchema, aiTaskFollowupDataSchema,
  aiTaskListDataSchema, aiTaskPublicSchema, aiTaskShareDataSchema,
} from '@tutor/contract';
import { Link2, MessageSquareText, Plus, Send } from 'lucide-react';
import { useContext, useEffect, useId, useRef, useState } from 'react';
import { UNSAFE_LocationContext } from 'react-router';
import { z } from 'zod';
import { TutorMessageBubble, TutorStatusBanner } from '@/components/patterns/AiTutorPrimitives';
import { useOptionalPortalRuntime } from '@/features/runtime/portal-runtime';
import { aiTaskStatusLabelOf } from '@/features/student-ai/ai-queue-groups';
import {
  type AiQueueAction, studentAiQueueKey, studentAiQueueSummaryKey,
} from '@/features/student-ai/ai-queue-queries';
import { callApiData, isAbortReason, requestErrorMessage } from '@/lib/api-response';
import { randomUuid, runIdToUuid } from '@/lib/uuid';

export function useSafeLocationSearch(): string {
  const ctx = useContext(UNSAFE_LocationContext);
  if (ctx) return ctx.location.search;
  return typeof window !== 'undefined' ? window.location.search : '';
}

export interface KernelFormalQuestionAiSectionProps {
  readonly runId: string;
  readonly questionId: string;
  readonly isActive?: boolean | undefined;
  readonly externalDraft?: { readonly text: string; readonly seq: number } | undefined;
  readonly className?: string | undefined;
}

const CHANNEL_OPTIONS: readonly { readonly value: AiTaskPublic['channel']; readonly label: string }[] = [
  { value: 'inapp', label: '页内助教' },
  { value: 'mcp', label: '外部工具领取' },
  { value: 'link', label: '分享链接' },
];

const QUEUE_ACTION_LABELS: Readonly<Record<AiQueueAction, string>> = {
  cancel: '取消任务',
  resume: '继续任务',
  retry: '重试任务',
  archive: '归档任务',
};

const INAPP_POLL_BACKOFF_MS = [200, 400, 800, 1500] as const;

function policyNoticeText(resolution: AiPolicyResolution, completed: boolean): string {
  if (!resolution.usable) {
    if (resolution.reason === 'assignment_closed') {
      return '当前作业在作答期间关闭了助教求助，交卷并公布成绩后方可使用复盘提问。';
    }
    if (resolution.reason === 'student_closed') {
      return '当前作答期间暂未开放助教求助，交卷并公布成绩后方可使用复盘提问。';
    }
    return '当前练习作答期间未开放助教求助，交卷并公布成绩后方可使用复盘提问。';
  }
  if (completed || resolution.reason === 'completed') {
    return '本题已完成，可自由提问或针对错因开展完整复盘。';
  }
  if (resolution.mode === 'guided_only') {
    return '当前为启发辅导模式：助教会提示思路与排查方向，不会直接给出答案。';
  }
  return '当前为开放伴学模式：可结合当前卡点发起单题求助。';
}

function fetchInit(signal?: AbortSignal): RequestInit {
  return signal ? { credentials: 'include', signal } : { credentials: 'include' };
}

function upsertTaskList(list: readonly AiTaskPublic[], updated: AiTaskPublic): readonly AiTaskPublic[] {
  return list.some((item) => item.id === updated.id)
    ? list.map((item) => (item.id === updated.id ? updated : item))
    : [updated, ...list];
}

function needsInappPolling(task: AiTaskPublic): boolean {
  return task.channel === 'inapp' && (task.status === 'created' || task.status === 'dispatching');
}

export function KernelFormalQuestionAiSection({
  runId, questionId, isActive = true, externalDraft, className,
}: KernelFormalQuestionAiSectionProps) {
  const runtime = useOptionalPortalRuntime();
  const queryClient = useContext(QueryClientContext);
  const locationSearch = useSafeLocationSearch();
  const inputId = useId();
  const attemptId = runIdToUuid(runId);

  const [statusData, setStatusData] = useState<AiStatusData | null>(null);
  const [tasks, setTasks] = useState<readonly AiTaskPublic[]>([]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [messages, setMessages] = useState<readonly AiMessage[]>([]);
  const [channel, setChannel] = useState<AiTaskPublic['channel']>('inapp');
  const [questionInput, setQuestionInput] = useState(() => externalDraft?.text ?? '');
  const [composeNew, setComposeNew] = useState(false);
  const [shareInfo, setShareInfo] = useState<AiTaskShareData | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const appliedDraftSeqRef = useRef<number | null>(externalDraft?.seq ?? null);
  const openedIdsRef = useRef<Set<string>>(new Set());
  const preloadedDetailRef = useRef<{ readonly taskId: string; readonly detail: AiTaskDetailData } | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const activeScopeRef = useRef(`${attemptId}:${questionId}`);

  const clearPollTimer = () => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearPollTimer();
    };
  }, []);

  useEffect(() => {
    if (externalDraft !== undefined && externalDraft.seq !== appliedDraftSeqRef.current) {
      appliedDraftSeqRef.current = externalDraft.seq;
      setQuestionInput(externalDraft.text);
    }
  }, [externalDraft]);

  function invalidateAiCaches() {
    if (!queryClient) return;
    for (const queryKey of [
      studentAiQueueSummaryKey, studentAiQueueKey, ['student', 'ai-tasks'], ['student', 'ai-status'],
    ] as const) {
      void queryClient.invalidateQueries({ queryKey });
    }
  }

  function fetchStatusApi(signal?: AbortSignal): Promise<AiStatusData> {
    if (runtime) return runtime.clients.fetchStudentAiStatusApi(attemptId, questionId);
    const params = new URLSearchParams({ attemptId, questionId });
    return callApiData(aiStatusDataSchema, () => fetch(`/api/student/ai/status?${params}`, fetchInit(signal)));
  }

  function listTasksApi(signal?: AbortSignal): Promise<AiTaskListData> {
    if (runtime) return runtime.clients.listStudentAiTasksApi({ attemptId, questionId });
    const params = new URLSearchParams({ attemptId, questionId });
    return callApiData(aiTaskListDataSchema, () => fetch(`/api/student/ai/tasks?${params}`, fetchInit(signal)));
  }

  function fetchDetailApi(taskId: string, signal?: AbortSignal): Promise<AiTaskDetailData> {
    if (runtime) return runtime.clients.fetchStudentAiTaskApi(taskId);
    return callApiData(aiTaskDetailDataSchema, () =>
      fetch(`/api/student/ai/tasks/${encodeURIComponent(taskId)}`, fetchInit(signal)),
    );
  }

  function createTaskApi(req: AiTaskCreateRequest): Promise<AiTaskPublic> {
    if (runtime) return runtime.clients.createStudentAiTaskApi(req);
    return callApiData(aiTaskPublicSchema, () =>
      fetch('/api/student/ai/tasks', {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req),
      }),
    );
  }

  function openReplyApi(taskId: string): Promise<AiTaskPublic> {
    if (runtime) return runtime.clients.openStudentAiReplyApi(taskId);
    return callApiData(aiTaskPublicSchema, () =>
      fetch(`/api/student/ai/tasks/${encodeURIComponent(taskId)}/opened`, { method: 'POST', credentials: 'include' }),
    );
  }

  function followupApi(taskId: string, req: AiTaskFollowupRequest): Promise<AiTaskFollowupData> {
    if (runtime) return runtime.clients.followupStudentAiTaskApi(taskId, req);
    return callApiData(aiTaskFollowupDataSchema, () =>
      fetch(`/api/student/ai/tasks/${encodeURIComponent(taskId)}/followup`, {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req),
      }),
    );
  }

  function taskActionApi(taskId: string, action: AiQueueAction): Promise<AiTaskPublic> {
    if (runtime) return runtime.clients.studentAiTaskActionApi(taskId, action);
    return callApiData(aiTaskPublicSchema, () =>
      fetch(`/api/student/ai/tasks/${encodeURIComponent(taskId)}/${action}`, { method: 'POST', credentials: 'include' }),
    );
  }

  function shareTaskApi(taskId: string): Promise<AiTaskShareData> {
    return callApiData(aiTaskShareDataSchema, () =>
      fetch(`/api/student/ai/tasks/${encodeURIComponent(taskId)}/share`, {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}',
      }),
    );
  }

  const mergeTaskIntoList = (updated: AiTaskPublic) => setTasks((prev) => upsertTaskList(prev, updated));
  const urlAiTask = new URLSearchParams(locationSearch).get('aiTask');

  useEffect(() => {
    const scope = `${attemptId}:${questionId}`;
    activeScopeRef.current = scope;
    const ac = new AbortController();
    preloadedDetailRef.current = null;
    setBusy(false);
    setStatusData(null);
    setTasks([]);
    setSelectedTaskId(null);
    setComposeNew(false);
    setLoading(true);
    setErrorMsg(null);
    setShareInfo(null);
    setMessages([]);
    void (async () => {
      try {
        const [st, list] = await Promise.all([fetchStatusApi(ac.signal), listTasksApi(ac.signal)]);
        if (ac.signal.aborted || !mountedRef.current || activeScopeRef.current !== scope) return;
        const validUrlTask = urlAiTask && z.uuid().safeParse(urlAiTask).success ? urlAiTask : null;
        const nextTaskId = validUrlTask ?? list.tasks[0]?.id ?? null;
        let initialDetail: AiTaskDetailData | null = null;
        let detailLoadErr: unknown = null;
        if (nextTaskId) {
          try {
            initialDetail = await fetchDetailApi(nextTaskId, ac.signal);
          } catch (err) {
            if (isAbortReason(err) || ac.signal.aborted || !mountedRef.current || activeScopeRef.current !== scope) return;
            detailLoadErr = err;
          }
        }
        if (ac.signal.aborted || !mountedRef.current || activeScopeRef.current !== scope) return;
        setStatusData(st);
        if (st.channelDefault) setChannel(st.channelDefault);
        setTasks(initialDetail ? upsertTaskList(list.tasks, initialDetail.task) : list.tasks);
        if (initialDetail && nextTaskId) {
          preloadedDetailRef.current = { taskId: nextTaskId, detail: initialDetail };
          setMessages(initialDetail.messages);
        } else if (detailLoadErr !== null) {
          setErrorMsg(requestErrorMessage(detailLoadErr, '读取助教回复失败'));
        }
        setSelectedTaskId(nextTaskId);
      } catch (err) {
        if (isAbortReason(err) || ac.signal.aborted || !mountedRef.current || activeScopeRef.current !== scope) return;
        setErrorMsg(requestErrorMessage(err, '加载本题助教状态失败'));
      } finally {
        if (!ac.signal.aborted && mountedRef.current && activeScopeRef.current === scope) setLoading(false);
      }
    })();
    return () => ac.abort();
  }, [attemptId, questionId, urlAiTask]);

  useEffect(() => {
    clearPollTimer();
    if (!selectedTaskId) {
      setMessages([]);
      return;
    }
    const capturedScope = activeScopeRef.current;
    const ac = new AbortController();
    let cancelled = false;
    let pollAttempt = 0;
    const scheduleNextPoll = () => {
      const delayMs =
        INAPP_POLL_BACKOFF_MS[Math.min(pollAttempt, INAPP_POLL_BACKOFF_MS.length - 1)] ?? 1500;
      pollAttempt += 1;
      pollTimerRef.current = window.setTimeout(() => void loadDetail(), delayMs);
    };
    const loadDetail = async () => {
      try {
        const detail = await fetchDetailApi(selectedTaskId, ac.signal);
        if (cancelled || ac.signal.aborted || !mountedRef.current || activeScopeRef.current !== capturedScope) return;
        mergeTaskIntoList(detail.task);
        setMessages(detail.messages);
        if (needsInappPolling(detail.task)) {
          scheduleNextPoll();
        }
      } catch (err) {
        if (isAbortReason(err) || cancelled || ac.signal.aborted || !mountedRef.current || activeScopeRef.current !== capturedScope) return;
        setErrorMsg(requestErrorMessage(err, '读取助教回复失败'));
      }
    };
    const preloaded = preloadedDetailRef.current;
    if (preloaded && preloaded.taskId === selectedTaskId) {
      preloadedDetailRef.current = null;
      if (needsInappPolling(preloaded.detail.task)) {
        scheduleNextPoll();
      }
    } else {
      void loadDetail();
    }
    return () => {
      cancelled = true;
      ac.abort();
      clearPollTimer();
    };
  }, [selectedTaskId]);

  const activeTask = tasks.find((t) => t.id === selectedTaskId) ?? null;

  useEffect(() => {
    if (
      isActive === false || !activeTask || activeTask.status !== 'replied' ||
      activeTask.replyDeliveredAt !== null || openedIdsRef.current.has(activeTask.id)
    ) {
      return;
    }
    const capturedScope = activeScopeRef.current;
    openedIdsRef.current.add(activeTask.id);
    void openReplyApi(activeTask.id)
      .then((updated) => {
        if (!mountedRef.current || activeScopeRef.current !== capturedScope) return;
        mergeTaskIntoList(updated);
        invalidateAiCaches();
      })
      .catch(() => {
        openedIdsRef.current.delete(activeTask.id);
      });
  }, [isActive, activeTask?.id, activeTask?.status, activeTask?.replyDeliveredAt]);

  const usable = statusData?.resolution.usable === true;
  const canFollowup = usable && !composeNew && activeTask !== null && activeTask.allowedActions.includes('followup');

  const handleSend = async () => {
    const trimmed = questionInput.trim();
    if (!trimmed || !usable || busy) return;
    const capturedScope = activeScopeRef.current;
    const capturedAttemptId = attemptId;
    const capturedQuestionId = questionId;
    setBusy(true);
    setErrorMsg(null);
    try {
      if (canFollowup && activeTask) {
        const res = await followupApi(activeTask.id, { question: trimmed, mutationId: randomUuid() });
        invalidateAiCaches();
        if (!mountedRef.current || activeScopeRef.current !== capturedScope) return;
        setQuestionInput('');
        mergeTaskIntoList(res.task);
        setMessages(res.messages);
      } else {
        const created = await createTaskApi({
          attemptId: capturedAttemptId, questionId: capturedQuestionId, question: trimmed, channel,
          materials: { annotation: false, draft: false, formalInk: false }, mutationId: randomUuid(),
        });
        invalidateAiCaches();
        if (!mountedRef.current || activeScopeRef.current !== capturedScope) return;
        setQuestionInput('');
        setComposeNew(false);
        setShareInfo(null);
        setMessages([]);
        mergeTaskIntoList(created);
        setSelectedTaskId(created.id);
      }
    } catch (err) {
      if (mountedRef.current && activeScopeRef.current === capturedScope) {
        setErrorMsg(requestErrorMessage(err, '发送求助失败'));
      }
    } finally {
      if (mountedRef.current && activeScopeRef.current === capturedScope) {
        setBusy(false);
      }
    }
  };

  const handleTaskAction = async (action: AiQueueAction) => {
    if (!activeTask || busy) return;
    const capturedScope = activeScopeRef.current;
    setBusy(true);
    setErrorMsg(null);
    try {
      const updated = await taskActionApi(activeTask.id, action);
      invalidateAiCaches();
      if (!mountedRef.current || activeScopeRef.current !== capturedScope) return;
      mergeTaskIntoList(updated);
    } catch (err) {
      if (mountedRef.current && activeScopeRef.current === capturedScope) {
        setErrorMsg(requestErrorMessage(err, '操作执行失败'));
      }
    } finally {
      if (mountedRef.current && activeScopeRef.current === capturedScope) {
        setBusy(false);
      }
    }
  };

  const handleShare = async () => {
    if (!activeTask || busy) return;
    const capturedScope = activeScopeRef.current;
    setBusy(true);
    setErrorMsg(null);
    try {
      const shared = await shareTaskApi(activeTask.id);
      if (mountedRef.current && activeScopeRef.current === capturedScope) {
        setShareInfo(shared);
      }
    } catch (err) {
      if (mountedRef.current && activeScopeRef.current === capturedScope) {
        setErrorMsg(requestErrorMessage(err, '生成分享链接失败'));
      }
    } finally {
      if (mountedRef.current && activeScopeRef.current === capturedScope) {
        setBusy(false);
      }
    }
  };

  if (loading && statusData === null) {
    return (
      <div className={className}>
        <p role="status" className="py-2 text-muted-foreground">正在加载本题助教状态…</p>
      </div>
    );
  }

  return (
    <div className={`space-y-3 ${className ?? ''}`}>
      {statusData ? (
        <TutorStatusBanner tone={usable ? 'neutral' : 'warning'} role="status">
          {policyNoticeText(statusData.resolution, statusData.completed)}
        </TutorStatusBanner>
      ) : null}
      {errorMsg ? <TutorStatusBanner tone="warning" role="alert">{errorMsg}</TutorStatusBanner> : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-muted-foreground">
          <MessageSquareText aria-hidden className="size-3.5 shrink-0" />
          <span>本题求助记录（{tasks.length}）</span>
        </div>
        {activeTask && usable && !composeNew ? (
          <button type="button" onClick={() => { setComposeNew(true); setShareInfo(null); }}
            className="inline-flex min-h-7 items-center gap-1 rounded-md border border-[var(--border-control)] bg-card px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-[var(--surface-hover)]">
            <Plus aria-hidden className="size-3" /><span>新建求助</span>
          </button>
        ) : null}
      </div>

      {tasks.length > 1 ? (
        <div className="flex flex-wrap gap-1.5">
          {tasks.map((t, index) => (
            <button key={t.id} type="button" onClick={() => { setComposeNew(false); setShareInfo(null); setMessages([]); setSelectedTaskId(t.id); }}
              className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                selectedTaskId === t.id && !composeNew
                  ? 'border-primary bg-[var(--surface-selected)] text-primary'
                  : 'border-[var(--border-hairline)] bg-[var(--surface-subtle)]/50 text-muted-foreground hover:text-foreground'
              }`}>
              求助 #{tasks.length - index} · {aiTaskStatusLabelOf(t.status)}
            </button>
          ))}
        </div>
      ) : null}

      {activeTask && !composeNew ? (
        <div className="space-y-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/35 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
              <span>{aiTaskStatusLabelOf(activeTask.status)}</span>
              {activeTask.status === 'replied' && activeTask.replyDeliveredAt === null ? (
                <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] text-primary">未读</span>
              ) : null}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {activeTask.allowedActions.includes('share') ? (
                <button type="button" disabled={busy} onClick={() => void handleShare()}
                  className="inline-flex min-h-7 items-center gap-1 rounded-md border border-[var(--border-control)] bg-card px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-[var(--surface-hover)] disabled:opacity-50">
                  <Link2 aria-hidden className="size-3" /><span>生成分享链接</span>
                </button>
              ) : null}
              {(['cancel', 'resume', 'retry', 'archive'] as const)
                .filter((act) => activeTask.allowedActions.includes(act))
                .map((act) => (
                  <button key={act} type="button" disabled={busy} onClick={() => void handleTaskAction(act)}
                    className="inline-flex min-h-7 items-center rounded-md border border-[var(--border-control)] bg-card px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-[var(--surface-hover)] disabled:opacity-50">
                    {QUEUE_ACTION_LABELS[act]}
                  </button>
                ))}
            </div>
          </div>
          {activeTask.errorText ? <p className="text-[11px] text-destructive">{activeTask.errorText}</p> : null}
          {shareInfo ? (
            <div className="space-y-1 pt-1">
              <label className="block text-[11px] text-muted-foreground">只读分享链接</label>
              <input type="text" readOnly aria-label="分享链接" value={shareInfo.ticketUrl}
                className="w-full rounded-lg border border-[var(--border-control)] bg-card px-2.5 py-1 text-[11px] text-foreground" />
            </div>
          ) : null}
          <div className="max-h-56 space-y-2 overflow-y-auto pt-1 pr-0.5">
            {(messages.length > 0
              ? messages
              : [{ id: `fallback:${activeTask.id}`, role: 'student' as const, contentMd: activeTask.question }]
            ).map((msg) => (
              <TutorMessageBubble key={msg.id} speaker={msg.role === 'student' ? 'student' : 'assistant'} label={msg.role === 'student' ? '我：' : '助教：'}>
                <span className="whitespace-pre-wrap break-words">{msg.contentMd}</span>
              </TutorMessageBubble>
            ))}
          </div>
        </div>
      ) : (
        <div className="rounded-lg bg-[var(--surface-subtle)]/45 px-3 py-2.5 leading-relaxed text-muted-foreground">
          写下当前卡住的步骤或划选题干句子提问，系统会自动附上本题题目与当前作答内容。
        </div>
      )}

      <div className="space-y-2 pt-0.5">
        {!canFollowup ? (
          <div className="flex items-center gap-2">
            <label className="text-[11px] text-muted-foreground">发送方式</label>
            <div className="flex flex-wrap gap-1">
              {CHANNEL_OPTIONS.map((opt) => (
                <button key={opt.value} type="button" disabled={!usable || busy} aria-pressed={channel === opt.value} onClick={() => setChannel(opt.value)}
                  className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-50 ${
                    channel === opt.value ? 'border-primary bg-[var(--surface-selected)] text-primary' : 'border-[var(--border-hairline)] bg-card text-muted-foreground hover:text-foreground'
                  }`}>
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        <div className="space-y-1.5">
          <label htmlFor={inputId} className="font-medium text-muted-foreground">本题求助问题</label>
          <div className="flex gap-2">
            <input id={inputId} type="text" disabled={!usable || busy} value={questionInput}
              onChange={(e) => setQuestionInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void handleSend(); } }}
              placeholder={canFollowup ? '围绕本题回复继续追问…' : '输入本题卡住的步骤或疑问…'}
              className="min-h-10 flex-1 rounded-xl border border-[var(--border-control)] bg-card px-3 py-1.5 text-foreground shadow-2xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25 disabled:opacity-50" />
            <button type="button" disabled={!usable || busy || !questionInput.trim()} onClick={() => void handleSend()}
              className="inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-xl bg-primary px-3.5 py-1.5 font-medium text-primary-foreground shadow-2xs transition-colors hover:bg-primary/90 disabled:opacity-50">
              <Send aria-hidden className="size-3.5" />
              <span>{canFollowup ? '发送追问' : '发送求助'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
