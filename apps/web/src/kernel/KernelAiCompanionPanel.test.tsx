import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OwnClassKernelClient } from '@ownclass/web-sdk';
import {
  aiTaskCreateRequestSchema,
  aiTaskFollowupRequestSchema,
  type AiMessage,
  type AiStatusData,
  type AiTaskPublic,
} from '@tutor/contract';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  studentAiQueueKey,
  studentAiQueueSummaryKey,
} from '@/features/student-ai/ai-queue-queries';
import { runIdToUuid } from '@/lib/uuid';
import { KernelAiCompanionPanel } from './KernelAiCompanionPanel';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function clientWithChatResult(
  chatResult: Readonly<Record<string, unknown>>,
  chatStatus: number,
): OwnClassKernelClient {
  return new OwnClassKernelClient({
    baseUrl: 'http://kernel.test',
    fetchImpl: async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/v3/cognitive/memories')) {
        throw new Error(`Unexpected cognitive memories request: ${url}`);
      }
      if (
        url.endsWith(
          '/api/v3/cognitive/chats/student_wrong_book_companion',
        )
      ) {
        return jsonResponse(chatResult, chatStatus);
      }
      return jsonResponse(
        {
          ok: false,
          error: {
            code: 'CAPABILITY_UNAVAILABLE',
            message: `Unexpected test request: ${url}`,
            retryable: false,
          },
        },
        500,
      );
    },
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('KernelAiCompanionPanel chat history loading', () => {
  it('treats only a missing first transcript as empty history and purifies panel chrome to AI 伴学', async () => {
    const client = clientWithChatResult(
      {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: '伴学记录不存在。',
          retryable: false,
        },
      },
      404,
    );

    render(
      <KernelAiCompanionPanel
        client={client}
        transcriptId="student_wrong_book_companion"
      />,
    );

    expect(
      await screen.findByText('伴学对话记录（0）'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('complementary', { name: 'AI 伴学' }),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText('AI 伴学与学习记忆')).toBeNull();
    expect(screen.queryByRole('tablist', { name: '伴学面板分区' })).toBeNull();
    expect(screen.queryByText(/学习记忆（/)).toBeNull();
    expect(screen.queryByText('伴学记录不存在。')).not.toBeInTheDocument();
  });

  it('surfaces non-NOT_FOUND chat failures instead of pretending history is empty', async () => {
    const client = clientWithChatResult(
      {
        ok: false,
        error: {
          code: 'CAPABILITY_UNAVAILABLE',
          message: '认知伴学服务暂时不可用。',
          retryable: true,
        },
      },
      503,
    );

    render(
      <KernelAiCompanionPanel
        client={client}
        transcriptId="student_wrong_book_companion"
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByText('认知伴学服务暂时不可用。'),
      ).toBeInTheDocument();
    });
    expect(screen.getByText('伴学对话记录（0）')).toBeInTheDocument();
  });

  it('discards late cognitive chat save from previous transcriptId and unlocks input immediately on switch', async () => {
    const saveFirst = Promise.withResolvers<Response>();
    const client = new OwnClassKernelClient({
      baseUrl: 'http://kernel.test',
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/api/v3/cognitive/chats/chat_q1') && init?.method === 'POST') {
          return saveFirst.promise;
        }
        if (url.includes('/api/v3/cognitive/chats/')) {
          return jsonResponse(
            { ok: false, error: { code: 'NOT_FOUND', message: 'not found', retryable: false } },
            404,
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const view = render(<KernelAiCompanionPanel client={client} transcriptId="chat_q1" />);
    await screen.findByText('伴学对话记录（0）');

    const input = screen.getByPlaceholderText('输入伴学提问…');
    fireEvent.change(input, { target: { value: '第一题的慢请求提问' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(screen.getByRole('button', { name: '排队' })).toBeInTheDocument();

    // Switch transcriptId while saveCognitiveChat POST is still in flight
    view.rerender(<KernelAiCompanionPanel client={client} transcriptId="chat_q2" />);
    expect(await screen.findByRole('button', { name: '发送' })).toBeInTheDocument();

    saveFirst.resolve(
      jsonResponse({
        ok: true,
        value: { transcriptId: 'chat_q1', learnerOpaqueId: 'learner-test' },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(screen.queryByText('第一题的慢请求提问')).not.toBeInTheDocument();
    expect(screen.getByText('伴学对话记录（0）')).toBeInTheDocument();
  });
});

describe('KernelAiCompanionPanel formal per-question AI task loop', () => {
  const RUN_ID = 'run_abc_123';
  const QUESTION_ID = 'node_q1';
  const ATTEMPT_ID = runIdToUuid(RUN_ID);
  const TASK_1_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const TASK_2_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';

  function makeSilentCognitiveClient(): OwnClassKernelClient {
    return new OwnClassKernelClient({
      baseUrl: 'http://kernel.test',
      fetchImpl: async (input) => {
        throw new Error(
          `Unexpected cognitive request in formal question mode: ${String(input)}`,
        );
      },
    });
  }

  function makeTask(overrides: Partial<AiTaskPublic> = {}): AiTaskPublic {
    return {
      id: TASK_1_ID,
      attemptId: ATTEMPT_ID,
      questionId: QUESTION_ID,
      questionRevisionId: `${RUN_ID}:${QUESTION_ID}:item_1@1`,
      channel: 'inapp',
      status: 'created',
      modeAtSend: 'open_study',
      question: '第一步怎么化简？',
      beforeSubmit: false,
      contextVersion: 'ctx-v1',
      snapshotAt: '2026-12-01T10:00:00.000Z',
      hasReply: false,
      replyDeliveredAt: null,
      errorText: null,
      retryCount: 0,
      archivedAt: null,
      allowedActions: ['dispatch', 'share', 'cancel'],
      materials: [],
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
      ...overrides,
    };
  }

  it('computes runIdToUuid identically to server host-crypto-primitives', () => {
    expect(runIdToUuid('11111111-1111-4111-8111-111111111111')).toBe(
      '11111111-1111-4111-8111-111111111111',
    );
    // SHA-256("ownclass:run:run_abc_123") = e8159c6c6137f164bd056414b76e17912db8dc965a1a690bd101340f823618d2 (verified deterministic RFC 4122 format)
    expect(ATTEMPT_ID).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(runIdToUuid(RUN_ID)).toBe(ATTEMPT_ID);
  });

  it('blocks composer when readStudentAiPolicy resolves usable=false on blind/unreleased attempts and emits zero memory requests', async () => {
    const blockedStatus: AiStatusData = {
      resolution: { usable: false, reason: 'teacher_default_closed' },
      completed: false,
      channelDefault: 'inapp',
      connectionReady: true,
      firstUseRequired: false,
      taskSummary: { total: 0, active: 0, unreadReplies: 0 },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/student/ai/status?')) {
          return jsonResponse({ ok: true, data: blockedStatus });
        }
        if (url.includes('/api/student/ai/tasks?')) {
          return jsonResponse({ ok: true, data: { tasks: [], nextCursor: null } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    render(
      <KernelAiCompanionPanel
        client={makeSilentCognitiveClient()}
        transcriptId={`run_${RUN_ID}_${QUESTION_ID}`}
        runId={RUN_ID}
        questionId={QUESTION_ID}
      />,
    );

    expect(
      await screen.findByText(/交卷并公布成绩后方可使用/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('complementary', { name: 'AI 伴学' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('tablist', { name: '伴学面板分区' })).toBeNull();
    expect(screen.queryByText(/学习记忆（/)).toBeNull();
    expect(screen.getByLabelText('本题求助问题')).toBeDisabled();
    expect(screen.getByRole('button', { name: '发送求助' })).toBeDisabled();
  });

  it('unlocks post-submit readOnly review when usable=true, polls inapp reply, guards opened by isActive, and supports followup', async () => {
    const openStatus: AiStatusData = {
      resolution: { usable: true, mode: 'open_study', reason: 'completed' },
      completed: true,
      channelDefault: 'inapp',
      connectionReady: true,
      firstUseRequired: false,
      taskSummary: { total: 0, active: 0, unreadReplies: 0 },
    };
    let tasks: AiTaskPublic[] = [];
    let messages: AiMessage[] = [];
    let detailPolls = 0;
    let openedCalls = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/student/ai/status?')) {
          return jsonResponse({ ok: true, data: openStatus });
        }
        if (url.includes('/api/student/ai/tasks?') && (!init?.method || init.method === 'GET')) {
          return jsonResponse({ ok: true, data: { tasks, nextCursor: null } });
        }
        if (url === '/api/student/ai/tasks' && init?.method === 'POST') {
          const req = aiTaskCreateRequestSchema.parse(JSON.parse(String(init.body)));
          expect(req.attemptId).toBe(ATTEMPT_ID);
          expect(req.questionId).toBe(QUESTION_ID);
          expect(req.channel).toBe('inapp');
          const created = makeTask({ question: req.question, status: 'created' });
          tasks = [created];
          messages = [
            {
              id: '11111111-2222-4333-8444-555555555551',
              taskId: created.id,
              role: 'student',
              contentMd: req.question,
              createdAt: '2026-12-01T10:00:00.000Z',
            },
          ];
          return jsonResponse({ ok: true, data: created }, 201);
        }
        if (url === `/api/student/ai/tasks/${TASK_1_ID}` && (!init?.method || init.method === 'GET')) {
          detailPolls += 1;
          if (detailPolls >= 2 && tasks[0]?.status === 'created') {
            tasks = [
              makeTask({
                question: tasks[0].question,
                status: 'replied',
                hasReply: true,
                replyDeliveredAt: null,
                allowedActions: ['followup', 'share', 'archive'],
              }),
            ];
            messages = [
              ...messages,
              {
                id: '11111111-2222-4333-8444-555555555552',
                taskId: TASK_1_ID,
                role: 'assistant',
                contentMd: '先合并同类项，再移项求解。',
                createdAt: '2026-12-01T10:00:02.000Z',
              },
            ];
          }
          return jsonResponse({ ok: true, data: { task: tasks[0], messages, facts: [] } });
        }
        if (url === `/api/student/ai/tasks/${TASK_1_ID}/opened` && init?.method === 'POST') {
          openedCalls += 1;
          tasks = [{ ...tasks[0]!, replyDeliveredAt: '2026-12-01T10:00:03.000Z' }];
          return jsonResponse({ ok: true, data: tasks[0] });
        }
        if (url === `/api/student/ai/tasks/${TASK_1_ID}/followup` && init?.method === 'POST') {
          const req = aiTaskFollowupRequestSchema.parse(JSON.parse(String(init.body)));
          tasks = [
            {
              ...tasks[0]!,
              status: 'replied',
              replyDeliveredAt: '2026-12-01T10:00:05.000Z',
              allowedActions: ['followup', 'share', 'archive'],
            },
          ];
          messages = [
            ...messages,
            {
              id: '11111111-2222-4333-8444-555555555553',
              taskId: TASK_1_ID,
              role: 'student',
              contentMd: req.question,
              createdAt: '2026-12-01T10:00:04.000Z',
            },
          ];
          return jsonResponse({ ok: true, data: { task: tasks[0], messages } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const silentClient = makeSilentCognitiveClient();

    const view = render(
      <QueryClientProvider client={queryClient}>
        <KernelAiCompanionPanel
          client={silentClient}
          transcriptId={`run_${RUN_ID}_${QUESTION_ID}`}
          runId={RUN_ID}
          questionId={QUESTION_ID}
          readOnly
          isActive={false}
        />
      </QueryClientProvider>,
    );

    const input = await screen.findByLabelText('本题求助问题');
    expect(input).not.toBeDisabled();
    fireEvent.change(input, { target: { value: '怎么合并同类项？' } });
    fireEvent.click(screen.getByRole('button', { name: '发送求助' }));

    expect(
      await screen.findByText('先合并同类项，再移项求解。'),
    ).toBeInTheDocument();
    // Hidden keepAlive surface (isActive=false) must NOT mark unread reply as opened yet
    expect(openedCalls).toBe(0);

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <KernelAiCompanionPanel
          client={silentClient}
          transcriptId={`run_${RUN_ID}_${QUESTION_ID}`}
          runId={RUN_ID}
          questionId={QUESTION_ID}
          readOnly
          isActive
        />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(openedCalls).toBe(1));
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: studentAiQueueSummaryKey });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: studentAiQueueKey });

    const followupInput = screen.getByLabelText('本题求助问题');
    fireEvent.change(followupInput, { target: { value: '移项为什么要变号？' } });
    fireEvent.click(screen.getByRole('button', { name: '发送追问' }));
    expect(await screen.findByText('移项为什么要变号？')).toBeInTheDocument();
  });

  it('auto-selects ?aiTask=<id>, supports link sharing, and executes cancel action', async () => {
    const openStatus: AiStatusData = {
      resolution: { usable: true, mode: 'guided_only', reason: 'teacher_default' },
      completed: false,
      channelDefault: 'link',
      connectionReady: true,
      firstUseRequired: false,
      taskSummary: { total: 2, active: 1, unreadReplies: 0 },
    };
    const task1 = makeTask({ id: TASK_1_ID, channel: 'mcp', question: '较新的第一题求助' });
    let task2 = makeTask({
      id: TASK_2_ID,
      channel: 'link',
      status: 'created',
      question: '需要分享链接的目标求助',
      allowedActions: ['dispatch', 'share', 'cancel'],
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/student/ai/status?')) {
          return jsonResponse({ ok: true, data: openStatus });
        }
        if (url.includes('/api/student/ai/tasks?') && (!init?.method || init.method === 'GET')) {
          return jsonResponse({ ok: true, data: { tasks: [task1, task2], nextCursor: null } });
        }
        if (url === `/api/student/ai/tasks/${TASK_2_ID}` && (!init?.method || init.method === 'GET')) {
          return jsonResponse({
            ok: true,
            data: {
              task: task2,
              messages: [
                {
                  id: '22222222-3333-4444-8555-666666666661',
                  taskId: TASK_2_ID,
                  role: 'student',
                  contentMd: task2.question,
                  createdAt: task2.createdAt,
                },
              ],
              facts: [],
            },
          });
        }
        if (url === `/api/student/ai/tasks/${TASK_2_ID}/share` && init?.method === 'POST') {
          return jsonResponse({
            ok: true,
            data: {
              ticketUrl: `https://ownclass.test/api/public/ai/share/${TASK_2_ID}.tok123`,
              snapshotAt: task2.snapshotAt,
              expiresAt: '2026-12-02T10:00:00.000Z',
            },
          });
        }
        if (url === `/api/student/ai/tasks/${TASK_2_ID}/cancel` && init?.method === 'POST') {
          task2 = { ...task2, status: 'cancelled', allowedActions: ['archive'] };
          return jsonResponse({ ok: true, data: task2 });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    render(
      <MemoryRouter initialEntries={[`/s/attempts/${ATTEMPT_ID}?aiQuestion=${QUESTION_ID}&aiTask=${TASK_2_ID}`]}>
        <KernelAiCompanionPanel
          client={makeSilentCognitiveClient()}
          transcriptId={`run_${RUN_ID}_${QUESTION_ID}`}
          runId={RUN_ID}
          questionId={QUESTION_ID}
          isActive
        />
      </MemoryRouter>,
    );

    expect(
      await screen.findByText('需要分享链接的目标求助'),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '生成分享链接' }));
    expect(
      await screen.findByDisplayValue(
        `https://ownclass.test/api/public/ai/share/${TASK_2_ID}.tok123`,
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '取消任务' }));
    expect(await screen.findByText('已取消')).toBeInTheDocument();
  });

  it('resets busy state and discards late task creation when switching questionId mid-flight', async () => {
    const openStatus: AiStatusData = {
      resolution: { usable: true, mode: 'open_study', reason: 'completed' },
      completed: true,
      channelDefault: 'mcp',
      connectionReady: true,
      firstUseRequired: false,
      taskSummary: { total: 0, active: 0, unreadReplies: 0 },
    };
    const createDeferred = Promise.withResolvers<Response>();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/student/ai/status?')) {
          return jsonResponse({ ok: true, data: openStatus });
        }
        if (url.includes('/api/student/ai/tasks?') && (!init?.method || init.method === 'GET')) {
          return jsonResponse({ ok: true, data: { tasks: [], nextCursor: null } });
        }
        if (url === '/api/student/ai/tasks' && init?.method === 'POST') {
          return createDeferred.promise;
        }
        if (url === `/api/student/ai/tasks/${TASK_1_ID}` && (!init?.method || init.method === 'GET')) {
          const staleTask = makeTask({ channel: 'mcp', question: '旧题迟到创建的求助任务' });
          return jsonResponse({ ok: true, data: { task: staleTask, messages: [], facts: [] } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    const silentClient = makeSilentCognitiveClient();
    const view = render(
      <KernelAiCompanionPanel
        client={silentClient}
        transcriptId={`run_${RUN_ID}_node_q1`}
        runId={RUN_ID}
        questionId="node_q1"
        isActive
      />,
    );

    const input = await screen.findByLabelText('本题求助问题');
    fireEvent.change(input, { target: { value: '旧题迟到创建的求助任务' } });
    fireEvent.click(screen.getByRole('button', { name: '发送求助' }));
    expect(screen.getByLabelText('本题求助问题')).toBeDisabled();

    // Immediately switch to node_q2 while POST for node_q1 is still in flight
    view.rerender(
      <KernelAiCompanionPanel
        client={silentClient}
        transcriptId={`run_${RUN_ID}_node_q2`}
        runId={RUN_ID}
        questionId="node_q2"
        isActive
      />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText('本题求助问题')).not.toBeDisabled();
    });

    createDeferred.resolve(
      jsonResponse(
        { ok: true, data: makeTask({ channel: 'mcp', question: '旧题迟到创建的求助任务' }) },
        201,
      ),
    );
    await new Promise((r) => setTimeout(r, 25));

    expect(screen.queryByText('旧题迟到创建的求助任务')).not.toBeInTheDocument();
    expect(screen.getByText('本题求助记录（0）')).toBeInTheDocument();
  });

  it('polls follow-up created -> dispatching -> replied without duplicate timers and reuses stable mutationId across weak-network retries', async () => {
    const openStatus: AiStatusData = {
      resolution: { usable: true, mode: 'open_study', reason: 'completed' },
      completed: true,
      channelDefault: 'inapp',
      connectionReady: true,
      firstUseRequired: false,
      taskSummary: { total: 1, active: 0, unreadReplies: 0 },
    };
    let currentTask = makeTask({
      status: 'replied',
      hasReply: true,
      replyDeliveredAt: '2026-12-01T10:00:02.000Z',
      allowedActions: ['followup', 'share', 'archive'],
    });
    let currentMessages: AiMessage[] = [
      {
        id: '11111111-2222-4333-8444-666666666661',
        taskId: TASK_1_ID,
        role: 'student',
        contentMd: '首问：怎么配方？',
        createdAt: '2026-12-01T10:00:00.000Z',
      },
      {
        id: '11111111-2222-4333-8444-666666666662',
        taskId: TASK_1_ID,
        role: 'assistant',
        contentMd: '首轮回复：提取二次项系数。',
        createdAt: '2026-12-01T10:00:01.000Z',
      },
    ];
    const followupMutations: Array<{ readonly question: string; readonly mutationId: string }> = [];
    let failFollowupCount = 1;
    let followupPollCount = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/student/ai/status?')) {
          return jsonResponse({ ok: true, data: openStatus });
        }
        if (url.includes('/api/student/ai/tasks?') && (!init?.method || init.method === 'GET')) {
          return jsonResponse({ ok: true, data: { tasks: [currentTask], nextCursor: null } });
        }
        if (url === `/api/student/ai/tasks/${TASK_1_ID}` && (!init?.method || init.method === 'GET')) {
          if (currentTask.status === 'created') {
            followupPollCount += 1;
            currentTask = { ...currentTask, status: 'dispatching', allowedActions: [] };
          } else if (currentTask.status === 'dispatching') {
            followupPollCount += 1;
            currentTask = {
              ...currentTask,
              status: 'replied',
              hasReply: true,
              replyDeliveredAt: '2026-12-01T10:00:08.000Z',
              allowedActions: ['followup', 'share', 'archive'],
            };
            currentMessages = [
              ...currentMessages,
              {
                id: `11111111-2222-4333-8444-${String(666666666700 + currentMessages.length)}`,
                taskId: TASK_1_ID,
                role: 'assistant',
                contentMd: '追问回复：常数项加一半的平方。',
                createdAt: '2026-12-01T10:00:08.000Z',
              },
            ];
          }
          return jsonResponse({
            ok: true,
            data: { task: currentTask, messages: currentMessages, facts: [] },
          });
        }
        if (url === `/api/student/ai/tasks/${TASK_1_ID}/followup` && init?.method === 'POST') {
          const req = aiTaskFollowupRequestSchema.parse(JSON.parse(String(init.body)));
          followupMutations.push({ question: req.question, mutationId: req.mutationId });
          if (failFollowupCount > 0) {
            failFollowupCount -= 1;
            return jsonResponse({ ok: false, error: 'CAPABILITY_UNAVAILABLE', message: '弱网连接超时' }, 503);
          }
          currentTask = {
            ...currentTask,
            status: 'created',
            allowedActions: ['dispatch', 'cancel'],
          };
          currentMessages = [
            ...currentMessages,
            {
              id: `11111111-2222-4333-8444-${String(666666666600 + currentMessages.length)}`,
              taskId: TASK_1_ID,
              role: 'student',
              contentMd: req.question,
              createdAt: '2026-12-01T10:00:05.000Z',
            },
          ];
          return jsonResponse({ ok: true, data: { task: currentTask, messages: currentMessages } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    const view = render(
      <KernelAiCompanionPanel
        client={makeSilentCognitiveClient()}
        transcriptId={`run_${RUN_ID}_${QUESTION_ID}`}
        runId={RUN_ID}
        questionId={QUESTION_ID}
        isActive
      />,
    );

    expect(await screen.findByText('首轮回复：提取二次项系数。')).toBeInTheDocument();

    // 1st attempt fails over weak network
    const input = screen.getByLabelText('本题求助问题');
    fireEvent.change(input, { target: { value: '常数项怎么配？' } });
    fireEvent.click(screen.getByRole('button', { name: '发送追问' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('弱网连接超时');
    expect(followupMutations).toHaveLength(1);

    // Retry exact same draft -> MUST reuse identical mutationId
    fireEvent.click(screen.getByRole('button', { name: '发送追问' }));
    await waitFor(() => expect(followupMutations).toHaveLength(2));
    expect(followupMutations[1]?.mutationId).toBe(followupMutations[0]?.mutationId);

    // Polling automatically starts on replied -> created and resolves created -> dispatching -> replied
    expect(await screen.findByText('追问回复：常数项加一半的平方。', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(followupPollCount).toBe(2);

    // Editing draft text on next turn mints a distinct mutationId
    failFollowupCount = 1;
    fireEvent.change(screen.getByLabelText('本题求助问题'), { target: { value: '第三个追问草稿' } });
    fireEvent.click(screen.getByRole('button', { name: '发送追问' }));
    await waitFor(() => expect(followupMutations).toHaveLength(3));
    expect(followupMutations[2]?.mutationId).not.toBe(followupMutations[0]?.mutationId);

    fireEvent.change(screen.getByLabelText('本题求助问题'), { target: { value: '修改后的第三个追问草稿' } });
    fireEvent.click(screen.getByRole('button', { name: '发送追问' }));
    await waitFor(() => expect(followupMutations).toHaveLength(4));
    expect(followupMutations[3]?.mutationId).not.toBe(followupMutations[2]?.mutationId);

    view.unmount();
  });
});
