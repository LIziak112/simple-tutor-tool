import { QueryClientContext } from '@tanstack/react-query';
import {
  type AiMessage, type AiStatusData, type AiTaskCreateRequest, type AiTaskDetailData,
  type AiTaskFollowupData, type AiTaskFollowupRequest, type AiTaskListData,
  type AiTaskPublic, type AiTaskShareData,
  aiStatusDataSchema, aiTaskDetailDataSchema, aiTaskFollowupDataSchema,
  aiTaskListDataSchema, aiTaskPublicSchema, aiTaskShareDataSchema, aiTaskShareRevokeDataSchema,
} from '@tutor/contract';
import { useContext, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { useOptionalPortalRuntime } from '@/features/runtime/portal-runtime';
import {
  type AiQueueAction, studentAiQueueKey, studentAiQueueSummaryKey,
} from '@/features/student-ai/ai-queue-queries';
import { callApiData, isAbortReason, requestErrorMessage } from '@/lib/api-response';
import { randomUuid } from '@/lib/uuid';
import {
  AiCaptureError,
  type AiMaterialSelection,
  captureAndUploadAiQuestionMaterials,
  finalizeEmptyAiQuestionMaterials,
} from './capture-ai-question-materials';
import type { ShareViewStatusInfo } from './KernelAiLinkShareBox';

const INAPP_POLL_BACKOFF_MS = [200, 400, 800, 1500] as const;

const shareViewStatusDataSchema = z
  .object({
    viewCount: z.number().int().min(0),
    lastViewedAt: z.string().nullable(),
  })
  .strict();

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

export interface UseFormalQuestionAiControllerOptions {
  readonly runId: string;
  readonly attemptId: string;
  readonly questionId: string;
  readonly isActive: boolean;
  readonly locationSearch: string;
  readonly draftKey: string;
  readonly questionInput: string;
  readonly materialSelection: AiMaterialSelection;
  readonly clearDraftForKey: (targetKey: string) => void;
  readonly onBeforeCaptureFlush?: (() => Promise<void> | void) | undefined;
}

export function useFormalQuestionAiController({
  runId,
  attemptId,
  questionId,
  isActive,
  locationSearch,
  draftKey,
  questionInput,
  materialSelection,
  clearDraftForKey,
  onBeforeCaptureFlush,
}: UseFormalQuestionAiControllerOptions) {
  const runtime = useOptionalPortalRuntime();
  const queryClient = useContext(QueryClientContext);

  const [statusData, setStatusData] = useState<AiStatusData | null>(null);
  const [tasks, setTasks] = useState<readonly AiTaskPublic[]>([]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [messages, setMessages] = useState<readonly AiMessage[]>([]);
  const [channel, setChannel] = useState<AiTaskPublic['channel']>('inapp');
  const [composeNew, setComposeNew] = useState(false);
  const [shareInfo, setShareInfo] = useState<AiTaskShareData | null>(null);
  const [shareStatus, setShareStatus] = useState<ShareViewStatusInfo | null>(null);
  const [failedMaterialCapture, setFailedMaterialCapture] = useState<{
    readonly taskId: string;
    readonly selection: AiMaterialSelection;
  } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const openedIdsRef = useRef<Set<string>>(new Set());
  const preloadedDetailRef = useRef<{ readonly taskId: string; readonly detail: AiTaskDetailData } | null>(null);
  const pendingDraftMutationRef = useRef<{ readonly key: string; readonly mutationId: string } | null>(null);
  const detailFetchInFlightRef = useRef<string | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const activeScopeRef = useRef(`${attemptId}:${questionId}`);

  const clearPollTimer = () => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  const resolveDraftMutationId = (mutationKey: string): string => {
    const existing = pendingDraftMutationRef.current;
    if (existing !== null && existing.key === mutationKey) return existing.mutationId;
    const mutationId = randomUuid();
    pendingDraftMutationRef.current = { key: mutationKey, mutationId };
    return mutationId;
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearPollTimer();
    };
  }, []);

  function invalidateAiCaches() {
    if (!queryClient) return;
    for (const queryKey of [
      studentAiQueueSummaryKey, studentAiQueueKey, ['student', 'ai-tasks'], ['student', 'ai-status'],
    ] as const) {
      void queryClient.invalidateQueries({ queryKey });
    }
  }

  function fetchStatusApi(signal?: AbortSignal): Promise<AiStatusData> {
    if (runtime) return runtime.clients.fetchStudentAiStatusApi(attemptId, questionId, signal);
    const params = new URLSearchParams({ attemptId, questionId });
    return callApiData(aiStatusDataSchema, () => fetch(`/api/student/ai/status?${params}`, fetchInit(signal)));
  }

  function listTasksApi(signal?: AbortSignal): Promise<AiTaskListData> {
    if (runtime) return runtime.clients.listStudentAiTasksApi({ attemptId, questionId }, signal);
    const params = new URLSearchParams({ attemptId, questionId });
    return callApiData(aiTaskListDataSchema, () => fetch(`/api/student/ai/tasks?${params}`, fetchInit(signal)));
  }

  function fetchDetailApi(taskId: string, signal?: AbortSignal): Promise<AiTaskDetailData> {
    if (runtime) return runtime.clients.fetchStudentAiTaskApi(taskId, signal);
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

  function revokeShareApi(taskId: string): Promise<{ readonly revokedCount: number }> {
    return callApiData(aiTaskShareRevokeDataSchema, () =>
      fetch(`/api/student/ai/tasks/${encodeURIComponent(taskId)}/share`, {
        method: 'DELETE', credentials: 'include',
      }),
    );
  }

  function fetchShareStatusApi(taskId: string): Promise<ShareViewStatusInfo> {
    return callApiData(shareViewStatusDataSchema, () =>
      fetch(`/api/student/ai/tasks/${encodeURIComponent(taskId)}/share/status`, {
        method: 'GET', credentials: 'include',
      }),
    );
  }

  function updatePendingTaskApi(taskId: string, nextQuestion: string): Promise<AiTaskPublic> {
    return callApiData(aiTaskPublicSchema, () =>
      fetch(`/api/student/ai/tasks/${encodeURIComponent(taskId)}/update-pending`, {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: nextQuestion }),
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
    pendingDraftMutationRef.current = null;
    detailFetchInFlightRef.current = null;
    clearPollTimer();
    setBusy(false);
    setStatusData(null);
    setTasks([]);
    setSelectedTaskId(null);
    setComposeNew(false);
    setLoading(true);
    setErrorMsg(null);
    setShareInfo(null);
    setShareStatus(null);
    setFailedMaterialCapture(null);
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
    if (!selectedTaskId) {
      setMessages([]);
      return;
    }
    const preloaded = preloadedDetailRef.current;
    if (preloaded && preloaded.taskId === selectedTaskId) {
      preloadedDetailRef.current = null;
      return;
    }
    const capturedScope = `${attemptId}:${questionId}`;
    const ac = new AbortController();
    let cancelled = false;
    detailFetchInFlightRef.current = selectedTaskId;
    void fetchDetailApi(selectedTaskId, ac.signal)
      .then((detail) => {
        if (cancelled || ac.signal.aborted || !mountedRef.current || activeScopeRef.current !== capturedScope) return;
        mergeTaskIntoList(detail.task);
        setMessages(detail.messages);
      })
      .catch((err) => {
        if (isAbortReason(err) || cancelled || ac.signal.aborted || !mountedRef.current || activeScopeRef.current !== capturedScope) return;
        setErrorMsg(requestErrorMessage(err, '读取助教回复失败'));
      })
      .finally(() => {
        if (detailFetchInFlightRef.current === selectedTaskId) detailFetchInFlightRef.current = null;
      });
    return () => {
      cancelled = true;
      ac.abort();
      if (detailFetchInFlightRef.current === selectedTaskId) detailFetchInFlightRef.current = null;
    };
  }, [attemptId, questionId, selectedTaskId]);

  const activeTask = tasks.find((t) => t.id === selectedTaskId) ?? null;
  const shouldPollInapp = activeTask !== null && needsInappPolling(activeTask);

  useEffect(() => {
    clearPollTimer();
    if (!selectedTaskId || !shouldPollInapp) return;
    const capturedScope = `${attemptId}:${questionId}`;
    const ac = new AbortController();
    let cancelled = false;
    let pollAttempt = 0;

    const scheduleNextPoll = () => {
      if (cancelled || ac.signal.aborted || !mountedRef.current) return;
      clearPollTimer();
      const delayMs = INAPP_POLL_BACKOFF_MS[Math.min(pollAttempt, INAPP_POLL_BACKOFF_MS.length - 1)] ?? 1500;
      pollAttempt += 1;
      pollTimerRef.current = window.setTimeout(() => void pollOnce(), delayMs);
    };

    const pollOnce = async () => {
      pollTimerRef.current = null;
      if (cancelled || ac.signal.aborted || !mountedRef.current || activeScopeRef.current !== capturedScope) return;
      if (detailFetchInFlightRef.current === selectedTaskId) {
        scheduleNextPoll();
        return;
      }
      detailFetchInFlightRef.current = selectedTaskId;
      try {
        const detail = await fetchDetailApi(selectedTaskId, ac.signal);
        if (cancelled || ac.signal.aborted || !mountedRef.current || activeScopeRef.current !== capturedScope) return;
        mergeTaskIntoList(detail.task);
        setMessages(detail.messages);
        if (needsInappPolling(detail.task)) scheduleNextPoll();
      } catch (err) {
        if (isAbortReason(err) || cancelled || ac.signal.aborted || !mountedRef.current || activeScopeRef.current !== capturedScope) return;
        setErrorMsg(requestErrorMessage(err, '读取助教回复失败'));
      } finally {
        if (detailFetchInFlightRef.current === selectedTaskId) detailFetchInFlightRef.current = null;
      }
    };

    const onVisibilityChange = () => {
      if (cancelled || ac.signal.aborted || !mountedRef.current) return;
      if (typeof document !== 'undefined' && document.hidden) clearPollTimer();
      else if (pollTimerRef.current === null && detailFetchInFlightRef.current !== selectedTaskId) void pollOnce();
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibilityChange);
    if (typeof document === 'undefined' || !document.hidden) scheduleNextPoll();
    return () => {
      cancelled = true;
      ac.abort();
      clearPollTimer();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [attemptId, questionId, selectedTaskId, shouldPollInapp]);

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
  const connectionConfigured = statusData === null || statusData.connectionReady;
  const showUnconnectedGuidance = usable && statusData !== null && !statusData.connectionReady;
  const canComposeOnline = usable && connectionConfigured;
  const canFollowup = canComposeOnline && !composeNew && activeTask !== null && activeTask.allowedActions.includes('followup');

  const handleSend = async () => {
    const trimmed = questionInput.trim();
    if (!trimmed || !canComposeOnline || busy) return;
    const capturedScope = activeScopeRef.current;
    const capturedDraftKey = draftKey;
    const capturedAttemptId = attemptId;
    const capturedQuestionId = questionId;
    const capturedSelection = materialSelection;
    setBusy(true);
    setErrorMsg(null);
    try {
      if (canFollowup && activeTask) {
        const assistantTurns = messages.filter((m) => m.role === 'assistant').length;
        const mutationId = resolveDraftMutationId(`followup:${capturedScope}:${activeTask.id}:${assistantTurns}:${trimmed}`);
        const res = await followupApi(activeTask.id, { question: trimmed, mutationId });
        pendingDraftMutationRef.current = null;
        clearDraftForKey(capturedDraftKey);
        invalidateAiCaches();
        if (!mountedRef.current || activeScopeRef.current !== capturedScope) return;
        mergeTaskIntoList(res.task);
        setMessages(res.messages);
      } else {
        const matKey = `${Number(capturedSelection.annotation)}${Number(capturedSelection.draft)}${Number(capturedSelection.formalInk)}`;
        const mutationId = resolveDraftMutationId(`create:${capturedScope}:${channel}:${matKey}:${trimmed}`);
        const created = await createTaskApi({
          attemptId: capturedAttemptId,
          questionId: capturedQuestionId,
          question: trimmed,
          channel,
          materials: capturedSelection,
          mutationId,
        });
        pendingDraftMutationRef.current = null;
        clearDraftForKey(capturedDraftKey);

        let taskWithMaterials = created;
        let materialUploadFailed = false;
        const anyMaterialChecked =
          capturedSelection.annotation || capturedSelection.draft || capturedSelection.formalInk;

        if (anyMaterialChecked) {
          try {
            const receipt = await captureAndUploadAiQuestionMaterials({
              runId,
              questionId: capturedQuestionId,
              taskId: created.id,
              selection: capturedSelection,
              onBeforeCaptureFlush,
            });
            taskWithMaterials = { ...created, materials: [...receipt.materials] };
          } catch (uploadErr) {
            materialUploadFailed = true;
            if (mountedRef.current && activeScopeRef.current === capturedScope) {
              setFailedMaterialCapture({ taskId: created.id, selection: capturedSelection });
              setErrorMsg(
                uploadErr instanceof AiCaptureError
                  ? uploadErr.message
                  : requestErrorMessage(uploadErr, '笔迹截图上传失败，可点击重试上传或改按纯文字继续'),
              );
            }
          }
        }

        let autoShareInfo: AiTaskShareData | null = null;
        if (created.channel === 'link' && !materialUploadFailed) {
          try {
            autoShareInfo = await shareTaskApi(created.id);
            taskWithMaterials = {
              ...taskWithMaterials,
              status: 'paused',
              allowedActions: taskWithMaterials.allowedActions.filter((act) => act === 'share' || act === 'cancel'),
            };
          } catch (shareErr) {
            if (mountedRef.current && activeScopeRef.current === capturedScope) {
              setErrorMsg(requestErrorMessage(shareErr, '自动生成分享链接失败，可手动点击生成分享链接'));
            }
          }
        }

        invalidateAiCaches();
        if (!mountedRef.current || activeScopeRef.current !== capturedScope) return;
        if (!materialUploadFailed) setFailedMaterialCapture(null);
        setComposeNew(false);
        setShareInfo(autoShareInfo);
        setShareStatus(null);
        setMessages([]);
        mergeTaskIntoList(taskWithMaterials);
        setSelectedTaskId(taskWithMaterials.id);
      }
    } catch (err) {
      if (mountedRef.current && activeScopeRef.current === capturedScope) {
        setErrorMsg(requestErrorMessage(err, '发送求助失败'));
      }
    } finally {
      if (mountedRef.current && activeScopeRef.current === capturedScope) setBusy(false);
    }
  };

  const handleRetryMaterialUpload = async () => {
    if (!activeTask || !failedMaterialCapture || failedMaterialCapture.taskId !== activeTask.id || busy) return;
    const capturedScope = activeScopeRef.current;
    setBusy(true);
    setErrorMsg(null);
    try {
      const receipt = await captureAndUploadAiQuestionMaterials({
        runId,
        questionId,
        taskId: activeTask.id,
        selection: failedMaterialCapture.selection,
        onBeforeCaptureFlush,
      });
      let nextTask: AiTaskPublic = { ...activeTask, materials: [...receipt.materials] };
      let nextShare: AiTaskShareData | null = shareInfo;
      if (activeTask.channel === 'link' && !nextShare) {
        nextShare = await shareTaskApi(activeTask.id);
        nextTask = {
          ...nextTask,
          status: 'paused',
          allowedActions: nextTask.allowedActions.filter((act) => act === 'share' || act === 'cancel'),
        };
      }
      invalidateAiCaches();
      if (!mountedRef.current || activeScopeRef.current !== capturedScope) return;
      setFailedMaterialCapture(null);
      setShareInfo(nextShare);
      mergeTaskIntoList(nextTask);
    } catch (err) {
      if (mountedRef.current && activeScopeRef.current === capturedScope) {
        setErrorMsg(err instanceof AiCaptureError ? err.message : requestErrorMessage(err, '重试上传笔迹截图失败'));
      }
    } finally {
      if (mountedRef.current && activeScopeRef.current === capturedScope) setBusy(false);
    }
  };

  const handleFallbackTextOnly = async () => {
    if (!activeTask || !failedMaterialCapture || failedMaterialCapture.taskId !== activeTask.id || busy) return;
    const capturedScope = activeScopeRef.current;
    setBusy(true);
    setErrorMsg(null);
    try {
      await finalizeEmptyAiQuestionMaterials(activeTask.id);
      let nextTask = activeTask;
      let nextShare: AiTaskShareData | null = shareInfo;
      if (activeTask.channel === 'link' && !nextShare) {
        nextShare = await shareTaskApi(activeTask.id);
        nextTask = {
          ...nextTask,
          status: 'paused',
          allowedActions: nextTask.allowedActions.filter((act) => act === 'share' || act === 'cancel'),
        };
      }
      invalidateAiCaches();
      if (!mountedRef.current || activeScopeRef.current !== capturedScope) return;
      setFailedMaterialCapture(null);
      setShareInfo(nextShare);
      mergeTaskIntoList(nextTask);
    } catch (err) {
      if (mountedRef.current && activeScopeRef.current === capturedScope) {
        setErrorMsg(requestErrorMessage(err, '释放纯文字求助状态失败'));
      }
    } finally {
      if (mountedRef.current && activeScopeRef.current === capturedScope) setBusy(false);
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
      if (mountedRef.current && activeScopeRef.current === capturedScope) setErrorMsg(requestErrorMessage(err, '操作执行失败'));
    } finally {
      if (mountedRef.current && activeScopeRef.current === capturedScope) setBusy(false);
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
        setShareStatus(null);
        if (activeTask.channel === 'link' && activeTask.status === 'created') {
          mergeTaskIntoList({
            ...activeTask,
            status: 'paused',
            allowedActions: activeTask.allowedActions.filter((act) => act === 'share' || act === 'cancel'),
          });
        }
      }
    } catch (err) {
      if (mountedRef.current && activeScopeRef.current === capturedScope) setErrorMsg(requestErrorMessage(err, '生成分享链接失败'));
    } finally {
      if (mountedRef.current && activeScopeRef.current === capturedScope) setBusy(false);
    }
  };

  const handleRevokeShare = async () => {
    if (!activeTask || busy) return;
    const capturedScope = activeScopeRef.current;
    setBusy(true);
    setErrorMsg(null);
    try {
      await revokeShareApi(activeTask.id);
      if (mountedRef.current && activeScopeRef.current === capturedScope) {
        setShareInfo(null);
        setShareStatus(null);
      }
    } catch (err) {
      if (mountedRef.current && activeScopeRef.current === capturedScope) setErrorMsg(requestErrorMessage(err, '撤销分享链接失败'));
    } finally {
      if (mountedRef.current && activeScopeRef.current === capturedScope) setBusy(false);
    }
  };

  const handleRefreshShareStatus = async () => {
    if (!activeTask || busy) return;
    const capturedScope = activeScopeRef.current;
    setBusy(true);
    setErrorMsg(null);
    try {
      const st = await fetchShareStatusApi(activeTask.id);
      if (mountedRef.current && activeScopeRef.current === capturedScope) setShareStatus(st);
    } catch (err) {
      if (mountedRef.current && activeScopeRef.current === capturedScope) setErrorMsg(requestErrorMessage(err, '读取链接查看记录失败'));
    } finally {
      if (mountedRef.current && activeScopeRef.current === capturedScope) setBusy(false);
    }
  };

  const handleUpdatePendingQuestion = async (nextQuestion: string) => {
    if (!activeTask || busy) return;
    const capturedScope = activeScopeRef.current;
    setBusy(true);
    setErrorMsg(null);
    try {
      const updated = await updatePendingTaskApi(activeTask.id, nextQuestion);
      invalidateAiCaches();
      if (!mountedRef.current || activeScopeRef.current !== capturedScope) return;
      mergeTaskIntoList(updated);
      setMessages((prev) => {
        if (prev.length === 0) return prev;
        const lastIdx = prev.length - 1;
        const targetIdx = prev[lastIdx]?.role === 'student' ? lastIdx : 0;
        return prev.map((m, idx) => (idx === targetIdx && m.role === 'student' ? { ...m, contentMd: nextQuestion } : m));
      });
    } catch (err) {
      if (mountedRef.current && activeScopeRef.current === capturedScope) setErrorMsg(requestErrorMessage(err, '更新待处理问题失败'));
    } finally {
      if (mountedRef.current && activeScopeRef.current === capturedScope) setBusy(false);
    }
  };

  const startComposeNew = () => {
    pendingDraftMutationRef.current = null;
    setComposeNew(true);
    setShareInfo(null);
    setShareStatus(null);
  };

  const selectTaskById = (taskId: string) => {
    pendingDraftMutationRef.current = null;
    setComposeNew(false);
    setShareInfo(null);
    setShareStatus(null);
    setMessages([]);
    setSelectedTaskId(taskId);
  };

  return {
    statusData,
    tasks,
    selectedTaskId,
    activeTask,
    messages,
    channel,
    setChannel,
    composeNew,
    shareInfo,
    shareStatus,
    failedMaterialCapture,
    errorMsg,
    loading,
    busy,
    usable,
    showUnconnectedGuidance,
    canComposeOnline,
    canFollowup,
    handleSend,
    handleRetryMaterialUpload,
    handleFallbackTextOnly,
    handleTaskAction,
    handleShare,
    handleRevokeShare,
    handleRefreshShareStatus,
    handleUpdatePendingQuestion,
    startComposeNew,
    selectTaskById,
  };
}
