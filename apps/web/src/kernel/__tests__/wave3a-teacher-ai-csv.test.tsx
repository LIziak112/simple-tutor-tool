import type {
  ActorOpaqueId,
  AttemptId,
  DeliveryFact,
  DeliveryId,
  OperationId,
  ProjectedNodeView,
  RunId,
  VersionedDigest,
} from '@learning-kernel/core';
import {
  OwnClassKernelClient,
  type PublicRunSpec,
  type RunBootstrapData,
} from '@ownclass/web-sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  aiHelpCategoryLabelSchema,
  teacherAttemptAiHelpDataSchema,
  type AiStatusData,
  type TeacherAttemptAiHelpData,
  type TeacherAttemptDetailData,
} from '@tutor/contract';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useRedoCourseLesson } from '@/features/lesson/lesson-queries';
import { CHANNEL_LABEL } from '@/features/student-ai/AiConnectionCard';
import { studentWrongQuestionsKey } from '@/features/student/student-records-queries';
import {
  buildSingleAttemptDetailCsv,
  escapeSingleAttemptCsvCell,
} from '@/features/teacher-grading/export-single-attempt-csv';
import StudentSettingsPage, {
  resolveSafeStudentReturnFrom,
} from '@/pages/student/StudentSettingsPage';
import TeacherGradingPage from '@/pages/teacher/TeacherGradingPage';
import { createPortalRoutes } from '@/portals/routes';
import {
  createTestRuntime,
  TestPortalProvider,
  testPortalRoutes,
} from '@/test/portal-fixture';
import { aiLearningFixture, aiPortalRequest } from '@/test/kernel-ai-learning-fixture';
import { KernelFormalQuestionAiSection } from '../KernelFormalQuestionAiSection';
import { KernelTeacherQuestionCard } from '../KernelTeacherQuestionCard';

vi.mock('@/features/auth/student-auth', () => ({
  useClearStudentSession: () => vi.fn(),
  useStudentMe: () => ({
    data: {
      displayName: '林晓',
      loginName: 'linxiao',
      id: 'stu_w3a_id',
      accountKind: 'class' as const,
    },
  }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeTeacherAttemptMeta(
  overrides: Partial<TeacherAttemptDetailData> = {},
): TeacherAttemptDetailData {
  return {
    sourceType: 'assignment',
    courseId: '33333333-3333-4333-8333-333333333333',
    courseName: '高二数学',
    assignmentId: '44444444-4444-4444-8444-444444444444',
    assignmentTitle: '导数进阶练习',
    unitId: null,
    unitTitle: null,
    attemptNo: 1,
    runId: 'run_w3a_grading',
    attemptId: '55555555-5555-4555-8555-555555555555',
    studentId: '66666666-6666-4666-8666-666666666666',
    studentName: '林晓',
    status: 'submitted',
    scoreAuto: 0,
    scoreFinal: null,
    correctCount: 0,
    wrongCount: 1,
    notDoneCount: 0,
    pendingCount: 1,
    startedAt: '2026-12-13T08:00:00.000Z',
    submittedAt: '2026-12-13T08:12:00.000Z',
    activeSec: 180,
    questions: [
      {
        no: 1,
        questionId: 'q_deriv_1',
        responseId: '77777777-7777-4777-8777-777777777771',
        unitId: 'u_deriv',
        unitTitle: '导数运算',
        type: 'choice',
        difficulty: 2,
        knowledge: ['求导法则'],
        stemMd: '已知 $f(x)=x^2$，求 $f^\\prime(3)$。',
        options: ['3', '9', '6', '12'],
        answer: { kind: 'choice', index: 1 },
        answers: { kind: 'choice', index: 2 },
        solutionMd: '$f^\\prime(x)=2x$，代入得 $6$。',
        autoCorrect: false,
        finalCorrect: false,
        answered: true,
        studentFlag: 'unsure',
        teacherMark: null,
        teacherComment: '注意幂函数求导指数要减 1，"切勿"直接平方',
        gradingPolicy: 'auto',
        activeSec: 90,
        hintsUsed: 1,
        changeCount: 2,
        hasAiHelp: true,
        authoritativeScore: { earned: 0, max: 1, verdictLabel: '已判错' },
        ink: null,
        scratchEvidence: { state: 'none' },
      },
      {
        no: 2,
        questionId: 'q_deriv_2',
        responseId: '77777777-7777-4777-8777-777777777772',
        unitId: 'u_deriv',
        unitTitle: '导数运算',
        type: 'response',
        difficulty: 3,
        knowledge: ['切线方程'],
        stemMd: '求曲线 $y=x^2$ 在点 $(1,1)$ 处的切线斜率。',
        answer: { kind: 'response', body: '=SUM(1,2), "测试引号"' },
        answers: null,
        solutionMd: null,
        autoCorrect: null,
        finalCorrect: null,
        answered: true,
        studentFlag: null,
        teacherMark: null,
        teacherComment: '-1 分：缺少切点代入说明',
        gradingPolicy: 'manual_only',
        activeSec: 90,
        hintsUsed: 0,
        changeCount: 1,
        hasAiHelp: false,
        authoritativeScore: { earned: null, max: 1, verdictLabel: '待人工批改' },
        ink: null,
        scratchEvidence: { state: 'none' },
      },
    ],
    ...overrides,
  };
}

describe('Wave 3A — E-M4: Interactive teacher AI help button, drawer details, category labels & error/empty states', () => {
  const RUN_ID = 'run_w3a_grading' as RunId;
  const NODE_ID = 'q_deriv_1' as PublicRunSpec['nodes'][number]['nodeId'];
  const SLOT_ID = 'main' as PublicRunSpec['nodes'][number]['slots'][number]['slotId'];
  const ATTEMPT_ID = 'att_w3a_1' as AttemptId;
  const DELIVERY_ID = 'del_w3a_1' as DeliveryId;

  const NODE_SPEC: PublicRunSpec['nodes'][number] = {
    nodeId: NODE_ID,
    materialRefs: [],
    slots: [
      {
        slotId: SLOT_ID,
        itemRef: { itemId: 'item_q1' as never, version: '1' as never },
        acceptKinds: ['scalar'],
      },
    ],
  };

  const PUBLIC_ITEMS = new Map<string, RunBootstrapData['publicItems'][number]>([
    [
      'item_q1@1',
      {
        schemaVersion: 1,
        namespaceId: 'default' as never,
        itemId: 'item_q1' as never,
        version: '1' as never,
        kind: 'ownclass.question.choice',
        visibility: 'public',
        createdAt: '2026-12-13T08:00:00.000Z',
        publicPayload: {
          type: 'choice',
          stemMd: '已知 $f(x)=x^2$，求 $f^\\prime(3)$。',
          options: ['3', '9', '6', '12'],
        },
      },
    ],
  ]);

  const DELIVERY_FACT: DeliveryFact = {
    envelopeVersion: 1,
    payloadVersion: 1,
    kind: 'delivery',
    factId: DELIVERY_ID,
    runSeq: 1,
    runId: RUN_ID,
    operationId: 'op_w3a_1' as OperationId,
    payloadHash: `sha256:jcs-v1:${'0'.repeat(64)}` as VersionedDigest,
    actorOpaqueId: 'learner_w3a' as ActorOpaqueId,
    actorKind: 'human',
    recordedAt: '2026-12-13T08:05:00.000Z',
    nodeId: NODE_ID,
    attemptId: ATTEMPT_ID,
    isPostReveal: false,
    entries: [{ slotId: SLOT_ID, payload: { kind: 'scalar', value: 'B' } }],
  };

  const NODE_VIEW: ProjectedNodeView = {
    nodeId: NODE_ID,
    active: false,
    unlocked: true,
    completed: true,
    hasPendingEval: false,
    attemptCount: 1,
    canStartNewAttempt: false,
    allowedCommands: ['record_verdict'],
    attempts: [{ attemptId: ATTEMPT_ID, sequence: 1, deliveries: [DELIVERY_FACT] }],
    feedback: {
      verdictFields: { outcome: 'incorrect', score: 0 },
      unitVerdicts: [],
    },
  };

  it('validates teacher attempt AI help category labels and wire schema cleanly from @tutor/contract', () => {
    expect(aiHelpCategoryLabelSchema.options).toEqual([
      '思路引导',
      '概念追问',
      '步骤核查',
      '错因复盘',
    ]);
    expect(
      teacherAttemptAiHelpDataSchema.parse({
        attemptId: '55555555-5555-4555-8555-555555555555',
        runId: RUN_ID,
        questionId: NODE_ID,
        tasks: [],
      }).tasks,
    ).toEqual([]);
  });

  it('opens KernelTeacherAiHelpDrawer from coarse-pointer-safe 曾向 AI 求助 button and renders turns, categories, RichMarkdown reply & attachment preview', async () => {
    const attemptUuid = '55555555-5555-4555-8555-555555555555';
    const taskId = '88888888-8888-4888-8888-888888888888';
    const matId = '99999999-9999-4999-8999-999999999999';
    const aiHelpPayload: TeacherAttemptAiHelpData = {
      attemptId: attemptUuid,
      runId: RUN_ID,
      questionId: NODE_ID,
      tasks: [
        {
          taskId,
          attemptId: attemptUuid,
          questionId: NODE_ID,
          channel: 'inapp',
          status: 'replied',
          modeAtSend: 'guided_only',
          beforeSubmit: true,
          categoryLabel: '步骤核查',
          studentPromptMd: '检查我上面的手写推导',
          aiReplyMd: '你的求导公式漏了系数 **2**，应先求导再代值。',
          errorText: null,
          createdAt: '2026-12-13T08:03:00.000Z',
          completedAt: '2026-12-13T08:03:08.000Z',
          replyDeliveredAt: '2026-12-13T08:03:15.000Z',
          materials: [
            {
              id: matId,
              kind: 'draft',
              pageIndex: 0,
              pixelWidth: 640,
              pixelHeight: 480,
              byteSize: 12040,
              state: 'ready',
              missingReason: null,
              imageUrl: `/api/teacher/attempts/${attemptUuid}/ai-help/tasks/${taskId}/materials/${matId}.png`,
            },
          ],
          turns: [
            {
              turnIndex: 1,
              categoryLabel: '步骤核查',
              studentPromptMd: '检查我上面的手写推导',
              aiReplyMd: '你的求导公式漏了系数 **2**，应先求导再代值。',
              createdAt: '2026-12-13T08:03:00.000Z',
              completedAt: '2026-12-13T08:03:08.000Z',
            },
            {
              turnIndex: 2,
              categoryLabel: '概念追问',
              studentPromptMd: '幂函数导数公式的定义是什么？',
              aiReplyMd: '对任意常数 $n$，有 $(x^n)^\\prime = n x^{n-1}$。',
              createdAt: '2026-12-13T08:04:00.000Z',
              completedAt: '2026-12-13T08:04:06.000Z',
            },
          ],
        },
      ],
    };

    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes(`/api/teacher/attempts/${attemptUuid}/ai-help`)) {
          return jsonResponse({ ok: true, data: aiHelpPayload });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    render(
      <KernelTeacherQuestionCard
        runId={RUN_ID}
        idx={0}
        nodeSpec={NODE_SPEC}
        nodeView={NODE_VIEW}
        publicItems={PUBLIC_ITEMS}
        client={new OwnClassKernelClient({ baseUrl: '' })}
        attemptMeta={makeTeacherAttemptMeta()}
        parsedTeacherReview={{}}
        receiptMetaBySlot={{}}
        pendingKeys={new Set()}
        onManualGrade={() => {}}
        onRevokeManualGrade={() => {}}
      />,
    );

    const triggerBtn = screen.getByRole('button', { name: '曾向 AI 求助' });
    expect(triggerBtn).toHaveAttribute('aria-haspopup', 'dialog');
    expect(triggerBtn).toHaveAttribute('aria-expanded', 'false');
    expect(triggerBtn.className).toContain('min-h-11');

    fireEvent.click(triggerBtn);

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('第 1 题 · 学生 AI 求助详情')).toBeInTheDocument();
    expect(await within(dialog).findByText('检查我上面的手写推导')).toBeInTheDocument();
    expect(within(dialog).getByText('步骤核查')).toBeInTheDocument();
    expect(within(dialog).getByText('概念追问')).toBeInTheDocument();
    expect(within(dialog).getByText('页内 AI')).toBeInTheDocument();
    expect(within(dialog).getByText('交卷前求助')).toBeInTheDocument();
    expect(within(dialog).getByText(/你的求导公式漏了系数/)).toBeInTheDocument();

    const previewImg = within(dialog).getByRole('img', { name: '演算草稿快照' });
    expect(previewImg).toHaveAttribute(
      'src',
      `/api/teacher/attempts/${attemptUuid}/ai-help/tasks/${taskId}/materials/${matId}.png`,
    );
    expect(requestedUrls).toEqual([
      `/api/teacher/attempts/${attemptUuid}/ai-help?questionId=${NODE_ID}`,
    ]);
  });

  it('surfaces 403/error state cleanly in KernelTeacherAiHelpDrawer and recovers on retry into empty state', async () => {
    const attemptUuid = '55555555-5555-4555-8555-555555555555';
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          return jsonResponse(
            { ok: false, error: 'FORBIDDEN', message: '无权访问其他教师空间下的作答求助记录。' },
            403,
          );
        }
        return jsonResponse({
          ok: true,
          data: { attemptId: attemptUuid, runId: RUN_ID, questionId: NODE_ID, tasks: [] },
        });
      }),
    );

    render(
      <KernelTeacherQuestionCard
        runId={RUN_ID}
        idx={0}
        nodeSpec={NODE_SPEC}
        nodeView={NODE_VIEW}
        publicItems={PUBLIC_ITEMS}
        client={new OwnClassKernelClient({ baseUrl: '' })}
        attemptMeta={makeTeacherAttemptMeta()}
        parsedTeacherReview={{}}
        receiptMetaBySlot={{}}
        pendingKeys={new Set()}
        onManualGrade={() => {}}
        onRevokeManualGrade={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '曾向 AI 求助' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('无权访问其他教师空间下的作答求助记录。');

    fireEvent.click(screen.getByRole('button', { name: '重试加载' }));
    expect(await screen.findByText('暂无本题 AI 求助明细记录。')).toBeInTheDocument();
  });
});

describe('Wave 3A — E-M3: Single-attempt per-question UTF-8 BOM CSV export with quote escaping & formula-injection defense', () => {
  it('neutralizes leading =, +, -, @, tab, CR cells and escapes embedded quotes/commas/newlines with UTF-8 BOM', () => {
    expect(escapeSingleAttemptCsvCell('=CMD()')).toBe("'=CMD()");
    expect(escapeSingleAttemptCsvCell('  +SUM(A1:A2)')).toBe("'  +SUM(A1:A2)");
    expect(escapeSingleAttemptCsvCell('-x + 3')).toBe("'-x + 3");
    expect(escapeSingleAttemptCsvCell('@HYPERLINK("http://evil")')).toBe(
      '"\'@HYPERLINK(""http://evil"")"',
    );
    expect(escapeSingleAttemptCsvCell('\tinjected')).toBe("'\tinjected");
    expect(escapeSingleAttemptCsvCell('\rinjected')).toBe('"\'\rinjected"');

    const csv = buildSingleAttemptDetailCsv(makeTeacherAttemptMeta());
    expect(csv.startsWith('\uFEFF')).toBe(true);

    const lines = csv.slice(1).split('\n');
    expect(lines[0]).toBe(
      '题号,题目 ID,题型,作答状态,批改结论,得分/满分,学生作答摘要,是否向 AI 求助,教师评语',
    );
    expect(lines[1]).toBe(
      '1,q_deriv_1,单选,已作答（标记不会）,已判错,0/1,B,是,"注意幂函数求导指数要减 1，""切勿""直接平方"',
    );
    expect(lines[2]).toBe(
      '2,q_deriv_2,简答,已作答,待人工批改,待评/1,"\'=SUM(1,2), ""测试引号""",否,\'-1 分：缺少切点代入说明',
    );
  });

  it('exports the viewed attempt CSV via 导出本卷明细 CSV button on TeacherGradingPage', async () => {
    const meta = makeTeacherAttemptMeta();
    const savedDownloads: Array<{ blob: Blob; filename: string }> = [];
    const baseRuntime = createTestRuntime({
      portal: 'teacher',
      view: 'management',
      subject: { type: 'teacher', id: 't_w3a' },
      routes: createPortalRoutes('teacher'),
    });
    const runtime = {
      ...baseRuntime,
      clients: {
        ...baseRuntime.clients,
        fetchTeacherAttemptDetailApi: vi.fn(async () => meta),
        saveBlobAs: vi.fn((blob: Blob, filename: string) => {
          savedDownloads.push({ blob, filename });
        }),
      },
    };

    vi.stubGlobal('fetch', async (input: string) => {
      const { pathname } = new URL(input, 'http://localhost');
      if (pathname === `/api/kernel/runs/${meta.runId}/bootstrap`) {
        return Response.json({
          ok: true,
          value: {
            runId: meta.runId,
            spec: {
              nodes: [
                {
                  nodeId: 'q_deriv_1',
                  materialRefs: [],
                  slots: [{ slotId: 'response', itemRef: { itemId: 'q_deriv_1', version: '1.0.0' } }],
                },
              ],
            },
            publicItems: [
              {
                itemId: 'q_deriv_1',
                version: '1.0.0',
                kind: 'ownclass.question.choice',
                publicPayload: {
                  type: 'choice',
                  id: 'q1',
                  stemMd: '已知 $f(x)=x^2$，求 $f^\\prime(3)$。',
                  options: ['3', '9', '6', '12'],
                  knowledge: ['求导法则'],
                  difficulty: 2,
                  hintCount: 0,
                },
              },
            ],
            initialView: {
              runId: meta.runId,
              nodes: {
                q_deriv_1: {
                  allowedCommands: [],
                  feedback: { verdictFields: { outcome: 'incorrect', score: 0 } },
                },
              },
            },
          },
        });
      }
      throw new Error(`Unexpected fetch: ${pathname}`);
    });

    render(
      <TestPortalProvider runtime={runtime}>
        <MemoryRouter initialEntries={[`/t/data/attempts/${meta.attemptId}`]}>
          <Routes>
            <Route path="/t/data/attempts/:id" element={<TeacherGradingPage />} />
          </Routes>
        </MemoryRouter>
      </TestPortalProvider>,
    );

    const exportBtn = await screen.findByRole('button', { name: '导出本卷明细 CSV' });
    expect(exportBtn.className).toContain('min-h-11');
    fireEvent.click(exportBtn);

    await waitFor(() => expect(savedDownloads).toHaveLength(1));
    const [download] = savedDownloads;
    expect(download!.filename).toMatch(/^ownclass-attempt-林晓-导数进阶练习-55555555\.csv$/);
    const rawBytes = new Uint8Array(await download!.blob.arrayBuffer());
    expect(Array.from(rawBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const text = await download!.blob.text();
    expect(text).toContain('题号,题目 ID,题型,作答状态,批改结论,得分/满分,学生作答摘要,是否向 AI 求助,教师评语');
    expect(text).toContain('"\'=SUM(1,2), ""测试引号"""');
  });
});

describe('Wave 3A — E-D6: useRedoCourseLesson invalidates wrong-questions query cache', () => {
  it('invalidates ["student", "wrong-questions"] alongside lesson-landing and records on redo success', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const wrongKey = studentWrongQuestionsKey({ includeResolved: true });
    queryClient.setQueryData(wrongKey, { questions: [] });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          ok: true,
          data: {
            attemptId: '11111111-1111-4111-8111-111111111111',
            runId: 'run_redo_lesson_2',
            attemptNo: 2,
            submittedAt: null,
            feedbackMode: 'per_question',
            allowPerQuestionFeedback: true,
            allowedActions: { submit: true, redo: false },
          },
        }),
      ),
    );

    const wrapper = ({ children }: { readonly children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useRedoCourseLesson('lec_eq_1'), { wrapper });

    await act(async () => {
      await result.current.mutateAsync({
        courseId: '22222222-2222-4222-8222-222222222222',
        expectedAttemptId: '33333333-3333-4333-8333-333333333333',
      });
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['student', 'lesson-landing'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['student', 'records'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['student', 'wrong-questions'] });
    expect(queryClient.getQueryState(wrongKey)?.isInvalidated).toBe(true);
  });
});

describe('Wave 3A — X-17: Unified AI channel labels & /s/settings?from=... round-trip with open-redirect rejection', () => {
  function LocationProbe() {
    const loc = useLocation();
    return <output data-testid="router-location">{`${loc.pathname}${loc.search}`}</output>;
  }

  it('displays unified channel labels (页内 AI / MCP 工具 / 分享链接) and completes active-attempt -> /s/settings?from=... -> ← 返回本题 round-trip', async () => {
    expect(CHANNEL_LABEL).toEqual({
      inapp: '页内 AI',
      mcp: 'MCP 工具',
      link: '分享链接',
    });

    const unconfiguredStatus: AiStatusData = {
      resolution: { usable: true, mode: 'open_study', reason: 'teacher_default' },
      completed: false,
      channelDefault: null,
      connectionReady: false,
      firstUseRequired: false,
      taskSummary: { total: 0, active: 0, unreadReplies: 0 },
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const action = aiPortalRequest(input, init);
        if (action?.op === 'student.aiStatus') {
          return jsonResponse({ ok: true, data: unconfiguredStatus });
        }
        if (action?.op === 'student.aiTasks') {
          return jsonResponse({ ok: true, data: { tasks: [], nextCursor: null } });
        }
        if (url.includes('/api/student/devices')) {
          return jsonResponse({ ok: true, data: { devices: [], unassignedSessionCount: 0 } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    const activeAttemptUrl = '/s/runs/run_w3a_active?q=node_2';
    const { Host } = aiLearningFixture({
      runId: 'run_w3a_active', attemptId: '3296402a-4959-42ee-9282-52302597e34e',
      accountId: 'stu_w3a_id', questions: { node_2: 'question_from_course' },
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <Host>
          <MemoryRouter initialEntries={[activeAttemptUrl]}>
            <LocationProbe />
            <Routes>
              <Route
                path="/s/runs/:runId"
                element={
                  <KernelFormalQuestionAiSection
                    runId="run_w3a_active"
                    nodeId="node_2"
                    accountId="stu_w3a_id"
                  />
                }
              />
              <Route path="/s/settings" element={<StudentSettingsPage />} />
            </Routes>
          </MemoryRouter>
        </Host>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole('button', { name: '页内 AI' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'MCP 工具' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '分享链接' })).toBeInTheDocument();

    const goSettingsLink = screen.getByRole('link', { name: '前往设置配置 AI 连接' });
    expect(goSettingsLink).toHaveAttribute(
      'href',
      `/s/settings?from=${encodeURIComponent(activeAttemptUrl)}`,
    );

    fireEvent.click(goSettingsLink);

    expect(await screen.findByRole('heading', { name: '学生设置' })).toBeInTheDocument();
    const backLink = screen.getByRole('link', { name: '← 返回本题' });
    expect(backLink).toHaveAttribute('href', activeAttemptUrl);
    expect(backLink.className).toContain('min-h-11');

    fireEvent.click(backLink);
    await waitFor(() =>
      expect(screen.getByTestId('router-location')).toHaveTextContent(activeAttemptUrl),
    );
  });

  it('rejects open redirects (//evil.com, external origin, path traversal, cross-portal, self-loop) in ?from=', () => {
    for (const unsafe of [
      '//evil.com',
      '//evil.com/s/runs/1',
      'https://evil.com/s/runs/1',
      'javascript:alert(1)',
      '/s/../t/data',
      '/s/%2e%2e/t/data',
      '/s/\\evil.com',
      '/t/data/attempts/1',
      '/s/settings',
      '/s/settings/ai',
      '/s/login',
      '/s/logout',
    ]) {
      expect(resolveSafeStudentReturnFrom(testPortalRoutes, unsafe)).toBeNull();
    }

    const runtime = createTestRuntime({
      portal: 'student',
      view: 'learning',
      subject: { type: 'student', id: 'stu_w3a_id' },
      routes: testPortalRoutes,
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({ ok: true, data: { devices: [], unassignedSessionCount: 0 } }),
      ),
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TestPortalProvider runtime={runtime}>
          <MemoryRouter initialEntries={['/s/settings?from=%2F%2Fevil.com']}>
            <StudentSettingsPage />
          </MemoryRouter>
        </TestPortalProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByRole('heading', { name: '学生设置' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '← 返回本题' })).toBeNull();
  });
});
