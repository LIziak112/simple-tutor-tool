// @vitest-environment jsdom
import type {
  ActorOpaqueId, AttemptId, DeliveryFact, DeliveryId, ItemId, ItemVersion,
  NamespaceId, NodeId, OperationId, PrincipalId, ProjectedNodeView, ProjectedView, RunId, SlotId,
} from '@learning-kernel/core';
import type { PublicRunSpec, RunBootstrapData } from '@ownclass/web-sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { aiTaskCreateRequestSchema, aiTaskPublicSchema, type Rubric } from '@tutor/contract';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindPracticePreferenceAccount, savePracticePreference } from '@/features/practice-prefs/practice-preference-store';
import { PortalRuntimeProvider } from '@/features/runtime/portal-runtime';
import {
  PersonalAttemptReviewPage, PersonalCourseUnitPage, PersonalLessonRunPage,
} from '@/portals/personal/PersonalLearningWorkspace';
import { createPortalRoutes } from '@/portals/routes';
import { createTestRuntime } from '@/test/portal-fixture';
import { renderQuestionReviewCardBlob, stripMarkdownForReviewCard } from '../export-question-review-card.js';
import { readLessonScrollPosition, rememberLessonScrollPosition } from '../KernelLessonOutlineFrame.js';
import { KernelStudentCourseUnitRunPage, KernelStudentLessonRunPage } from '../KernelMigratedPages.js';
import { KernelRubricReviewSection } from '../KernelRubricReviewSection.js';
import { KernelRunPage } from '../KernelRunPage.js';

const COURSE_ID = '11111111-1111-4111-8111-111111111111';
const LECTURE_ID = '22222222-2222-4222-8222-222222222222';
const ATTEMPT_ID = '33333333-3333-4333-8333-333333333333';
const WRONG_NEW_ATTEMPT_ID = '77777777-7777-4777-8777-777777777777';
const AI_TASK_ID = '88888888-8888-4888-8888-888888888888';
const RUN_ID = 'run_track4_review' as RunId;
const LESSON_RUN_ID = 'run_track4_lesson' as RunId;
const NS_ID = 'ns_t4' as NamespaceId;
const STU_ID = 'stu_t4' as PrincipalId;
const SLOT_ID = 'response' as SlotId;
const V1 = '1.0.0' as ItemVersion;
const DIGEST = `sha256:jcs-v1:${'a'.repeat(64)}` as DeliveryFact['payloadHash'];
const asItemId = (id: string) => id as ItemId;

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="loc-probe">{`${loc.pathname}${loc.search}`}</div>;
}

function renderWithPortalEnv(portal: 'student' | 'personal', initialEntry: string, routesNode: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const runtime = createTestRuntime({
    portal, view: 'learning', accountKind: portal === 'personal' ? 'personal' : 'class',
    subject: { type: 'student', id: 'stu-t4' }, routes: createPortalRoutes(portal),
  });
  return render(
    <QueryClientProvider client={qc}>
      <PortalRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={[initialEntry]}><LocationProbe />{routesNode}</MemoryRouter>
      </PortalRuntimeProvider>
    </QueryClientProvider>,
  );
}

function mkDelivery(nodeId: NodeId, scalarVal: string, seq: number): NonNullable<ProjectedNodeView['attempts']> {
  const attId = `att_${nodeId}` as AttemptId;
  const fact: DeliveryFact = {
    envelopeVersion: 1, payloadVersion: 1, kind: 'delivery', factId: `del_${nodeId}_${seq}` as DeliveryId,
    runSeq: seq, runId: RUN_ID, operationId: `op_${nodeId}_${seq}` as OperationId, payloadHash: DIGEST,
    actorOpaqueId: 'opq_t4' as ActorOpaqueId, actorKind: 'human', recordedAt: '2026-12-09T01:00:00.000Z',
    nodeId, attemptId: attId, isPostReveal: false, entries: [{ slotId: SLOT_ID, payload: { kind: 'scalar', value: scalarVal } }],
  };
  return [{ attemptId: attId, sequence: 1, deliveries: [fact] }];
}

function makeValidPublicAiTask(req: ReturnType<typeof aiTaskCreateRequestSchema.parse>) {
  return aiTaskPublicSchema.parse({
    id: AI_TASK_ID,
    attemptId: req.attemptId,
    questionId: req.questionId,
    questionRevisionId: `${RUN_ID}:${req.questionId}:${req.questionId}@1.0.0`,
    channel: req.channel,
    status: 'created',
    modeAtSend: 'open_study',
    question: req.question,
    beforeSubmit: false,
    contextVersion: 'sha256:ctx-rubric-opinion',
    snapshotAt: '2026-12-09T01:11:00.000Z',
    hasReply: false,
    replyDeliveredAt: null,
    errorText: null,
    retryCount: 0,
    archivedAt: null,
    allowedActions: ['dispatch', 'share', 'cancel'],
    materials: [],
    createdAt: '2026-12-09T01:11:00.000Z',
    updatedAt: '2026-12-09T01:11:00.000Z',
  });
}

function buildReviewBootstrap(options?: { readonly releaseQ1?: boolean; readonly releaseQ2?: boolean }) {
  const releaseQ1 = options?.releaseQ1 ?? true;
  const releaseQ2 = options?.releaseQ2 ?? true;
  const q1 = 'q_wrong_node' as NodeId;
  const q2 = 'q_rubric_node' as NodeId;

  const spec: PublicRunSpec = {
    specId: 'spec_track4', version: '1.0.0',
    nodes: [
      { nodeId: q1, materialRefs: [], slots: [{ slotId: SLOT_ID, itemRef: { itemId: asItemId(q1), version: V1 }, acceptKinds: ['scalar'] }] },
      { nodeId: q2, materialRefs: [], slots: [{ slotId: SLOT_ID, itemRef: { itemId: asItemId(q2), version: V1 }, acceptKinds: ['scalar'] }] },
    ],
  };

  const publicItems: RunBootstrapData['publicItems'] = [
    {
      schemaVersion: 1, namespaceId: NS_ID, itemId: asItemId(q1), version: V1,
      kind: 'ownclass.question.choice', visibility: 'public', createdAt: '2026-12-09T00:00:00.000Z',
      publicPayload: {
        id: 'q-wrong-1', type: 'choice', difficulty: 2, knowledge: ['二次函数'],
        stemMd: '抛物线 $y = x^2 - 2x + 3$ 的顶点横坐标是？', options: ['x = -1', 'x = 1', 'x = 2'], hintCount: 0,
      },
    },
    {
      schemaVersion: 1, namespaceId: NS_ID, itemId: asItemId(q2), version: V1,
      kind: 'ownclass.question.response', visibility: 'public', createdAt: '2026-12-09T00:00:00.000Z',
      publicPayload: {
        id: 'q-open-rubric', type: 'response', difficulty: 3, knowledge: ['论证表达'],
        stemMd: '请结合函数图像说明单调区间的推导步骤。', hintCount: 0,
        rubric: {
          levels: 4,
          items: [
            { id: 'r1', title: '推导完整性', desc: '关键求导或配方步骤齐全' },
            { id: 'r2', title: '结论准确性', desc: '单调区间开闭端点无误' },
          ],
        },
      },
    },
  ];

  const nodes: Record<NodeId, ProjectedNodeView> = {
    [q1]: {
      nodeId: q1, active: true, unlocked: true, completed: true, hasPendingEval: false,
      attemptCount: 1, canStartNewAttempt: false, allowedCommands: [], attempts: mkDelivery(q1, 'A', 1),
      ...(releaseQ1 ? { feedback: { verdictFields: { outcome: 'incorrect' }, assets: { answer: { kind: 'choice', index: 1 }, solution: '配方得 $y=(x-1)^2+2$，对称轴为 $x=1$。' } } } : {}),
    },
    [q2]: {
      nodeId: q2, active: true, unlocked: true, completed: true, hasPendingEval: false,
      attemptCount: 1, canStartNewAttempt: false, allowedCommands: [], attempts: mkDelivery(q2, '先配方再看开口向上。', 2),
      ...(releaseQ2 ? { feedback: { verdictFields: { outcome: 'correct' }, assets: { answer: { kind: 'response', referenceMd: '标准推导包含配方与区间分段结论。' } } } } : {}),
    },
  };

  const initialView: ProjectedView = {
    runId: RUN_ID, policyRevision: 1, deadlineRevision: 1, runCompleted: true, deadlinePassed: false,
    ...(releaseQ1 || releaseQ2 ? { summary: { summaryBasis: 'objective_only', numerator: 1, denominator: 2, breakdown: { objectiveCorrect: 1, selfAuthoredPassed: 0, pendingEval: 0, postRevealOnly: 0, explicitBlank: 0, unanswered: 0 } } } : {}),
    nodes,
  };

  return { ok: true, value: { runId: RUN_ID, namespaceId: NS_ID, principalId: STU_ID, learnerOpaqueId: 'opq_t4', originErasureSeq: 0, spec, publicItems, initialView } };
}

function buildLessonBootstrap() {
  const lecId = 'lec_slice_1' as ItemId;
  const qNode = 'lesson_q_1' as NodeId;
  const spec: PublicRunSpec = {
    specId: 'spec_lesson_t4', version: '1.0.0',
    nodes: [{ nodeId: qNode, materialRefs: [{ itemId: lecId, version: V1 }], slots: [{ slotId: SLOT_ID, itemRef: { itemId: asItemId(qNode), version: V1 }, acceptKinds: ['scalar'] }] }],
  };
  const publicItems: RunBootstrapData['publicItems'] = [
    {
      schemaVersion: 1, namespaceId: NS_ID, itemId: lecId, version: V1, kind: 'ownclass.lecture', visibility: 'public', createdAt: '2026-12-09T00:00:00.000Z',
      publicPayload: { title: '第一讲 函数单调性导读', markdown: '## 概念引入\n\n观察图像上升趋势。\n\n### 判定步骤\n\n任取两点比较函数值。', position: 'before' },
    },
    {
      schemaVersion: 1, namespaceId: NS_ID, itemId: asItemId(qNode), version: V1, kind: 'ownclass.question.choice', visibility: 'public', createdAt: '2026-12-09T00:00:00.000Z',
      publicPayload: { id: 'lesson-q-1', type: 'choice', difficulty: 1, knowledge: ['单调性'], stemMd: '函数 $y = 3x$ 在 R 上的单调性是？', options: ['单调递增', '单调递减'], hintCount: 0 },
    },
  ];
  const nodes: Record<NodeId, ProjectedNodeView> = {
    [qNode]: { nodeId: qNode, active: true, unlocked: true, completed: false, hasPendingEval: false, attemptCount: 0, canStartNewAttempt: true, allowedCommands: ['submit_delivery'], attempts: [] },
  };
  const initialView: ProjectedView = { runId: LESSON_RUN_ID, policyRevision: 1, deadlineRevision: 1, runCompleted: false, deadlinePassed: false, nodes };
  return { ok: true, value: { runId: LESSON_RUN_ID, namespaceId: NS_ID, principalId: STU_ID, learnerOpaqueId: 'opq_t4', originErasureSeq: 0, spec, publicItems, initialView } };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  bindPracticePreferenceAccount(null);
  bindPracticePreferenceAccount('stu-t4');
  savePracticePreference({ feedback: 'per_question', layout: 'list' });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  bindPracticePreferenceAccount(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('子轨道 4：双端单元开卷落地页、讲练大纲、结果汇总、防剧透订正与量表闭环契约测试', () => {
  it('① 课程单元落地页渲染首次/最近/最佳成绩与倒序记录，校验 1–600 分钟限时并携带 timeLimitMinutes 发起双端开卷', async () => {
    const attemptBodies: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === `/api/student/courses/${COURSE_ID}/units/unit_alg/landing`) {
        return Response.json({
          ok: true,
          data: {
            courseId: COURSE_ID, courseName: '初三代数专题', unitId: 'unit_alg', title: '二次函数顶点与最值', topic: '配方法',
            questionCount: 2, typeDistribution: { choice: 1, response: 1 },
            practiceRecommendation: { layout: 'single', feedback: 'after_attempt', timeLimitMinutes: 30 },
            attempts: [
              { attemptId: '44444444-4444-4444-8444-444444444441', attemptNo: 1, status: 'graded', score: 60, resultCounts: { correctCount: 1, totalCount: 2, pendingCount: 0, pendingSelfReviewCount: 0 }, startedAt: '2026-12-08T01:00:00.000Z', submittedAt: '2026-12-08T01:15:00.000Z' },
              { attemptId: '44444444-4444-4444-8444-444444444442', attemptNo: 2, status: 'draft', score: null, startedAt: '2026-12-09T01:00:00.000Z', submittedAt: null },
            ],
            summary: { count: 2, submittedCount: 1, hasDraft: true, firstScore: 60, latestScore: 60, bestScore: 85, pendingCount: 0 },
          },
        });
      }
      if (url.pathname === `/api/student/courses/${COURSE_ID}/units/unit_alg/attempt` && init?.method === 'POST') {
        attemptBodies.push(JSON.parse(String(init.body ?? '{}')));
        return Response.json({ ok: true, data: { attemptId: ATTEMPT_ID, runId: RUN_ID, attemptNo: 2, submittedAt: null, feedbackMode: 'after_attempt', allowPerQuestionFeedback: true, allowedActions: { submit: true, redo: false } } });
      }
      if (url.pathname === `/api/kernel/runs/${RUN_ID}/bootstrap`) return Response.json(buildReviewBootstrap({ releaseQ1: false, releaseQ2: false }));
      return Response.json({ ok: true, data: { revision: 0, value: null, questions: [], tasks: [], nextCursor: null }, value: { items: {} } });
    }));

    const studentView = renderWithPortalEnv('student', `/s/courses/${COURSE_ID}/units/unit_alg`, (
      <Routes><Route path="/s/courses/:id/units/:unitId" element={<KernelStudentCourseUnitRunPage />} /></Routes>
    ));

    expect(await screen.findByText('二次函数顶点与最值')).toBeInTheDocument();
    const scoreRegion = screen.getByLabelText('历次成绩摘要');
    expect(scoreRegion).toHaveTextContent('60 分');
    expect(scoreRegion).toHaveTextContent('85 分');

    fireEvent.click(screen.getByRole('button', { name: '自定义分钟' }));
    fireEvent.change(screen.getByLabelText('自定义限时分钟数'), { target: { value: '650' } });
    fireEvent.click(screen.getByRole('button', { name: '继续上次作答' }));
    expect(screen.getByRole('alert')).toHaveTextContent('1–600');
    expect(attemptBodies).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: '45 分钟' }));
    fireEvent.click(screen.getByRole('button', { name: /整卷交卷后看解析/ }));
    fireEvent.click(screen.getByRole('button', { name: '继续上次作答' }));

    await waitFor(() => expect(attemptBodies).toHaveLength(1));
    expect(attemptBodies[0]).toEqual({ workflowVersion: 1, feedbackMode: 'after_attempt', timeLimitMinutes: 45 });
    expect(await screen.findByText(/抛物线/)).toBeInTheDocument();
    expect(studentView.container.querySelectorAll('[data-slot="attempt-bottom-bar"]')).toHaveLength(1);
    expect(screen.queryByLabelText('选项')).toBeNull();
    expect(screen.queryByRole('button', { name: '原题重做订正' })).toBeNull();
    studentView.unmount();

    const personalView = renderWithPortalEnv('personal', `/p/learn/courses/${COURSE_ID}/units/unit_alg`, (
      <Routes><Route path="/p/learn/courses/:id/units/:unitId" element={<PersonalCourseUnitPage />} /></Routes>
    ));
    expect(await screen.findByRole('button', { name: '继续上次作答' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '15 分钟' }));
    fireEvent.click(screen.getByRole('button', { name: '继续上次作答' }));
    await waitFor(() => expect(attemptBodies).toHaveLength(2));
    expect((attemptBodies[1] as { timeLimitMinutes?: number }).timeLimitMinutes).toBe(15);
    await screen.findByText(/抛物线/);
    expect(personalView.container.querySelectorAll('[data-slot="attempt-bottom-bar"]')).toHaveLength(1);
  });

  it('② 双端讲练页渲染 KernelLessonOutlineFrame 章节与嵌题混合目录、记忆滚动位置，且无考试答题卡吸底栏', async () => {
    rememberLessonScrollPosition(LESSON_RUN_ID, 240);
    expect(readLessonScrollPosition(LESSON_RUN_ID)).toBe(240);
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname.endsWith('/lesson/attempt')) {
        return Response.json({ ok: true, data: { attemptId: ATTEMPT_ID, runId: LESSON_RUN_ID, attemptNo: 1, submittedAt: null, feedbackMode: 'per_question', allowPerQuestionFeedback: true, allowedActions: { submit: true, redo: false } } });
      }
      if (url.pathname === `/api/kernel/runs/${LESSON_RUN_ID}/bootstrap`) return Response.json(buildLessonBootstrap());
      return Response.json({ ok: true, data: { revision: 0, value: null, questions: [] }, value: { items: {} } });
    }));

    const sLesson = renderWithPortalEnv('student', `/s/lectures/${LECTURE_ID}/lesson/run`, (
      <Routes><Route path="/s/lectures/:id/lesson/run" element={<KernelStudentLessonRunPage />} /></Routes>
    ));
    const outlineNav = await screen.findByRole('navigation', { name: '讲练目录' });
    expect(within(outlineNav).getByText('第一讲 函数单调性导读')).toBeInTheDocument();
    expect(within(outlineNav).getByText('概念引入')).toBeInTheDocument();
    expect(within(outlineNav).getByText('随堂第 1 题 · 单选')).toBeInTheDocument();
    expect(sLesson.container.querySelectorAll('[data-slot="attempt-bottom-bar"]')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /^答题卡/ })).toBeNull();
    expect(await screen.findByRole('button', { name: '确认交卷' })).toBeInTheDocument();
    sLesson.unmount();

    const pLesson = renderWithPortalEnv('personal', `/p/learn/lectures/${LECTURE_ID}/lesson/run`, (
      <Routes><Route path="/p/learn/lectures/:id/lesson/run" element={<PersonalLessonRunPage />} /></Routes>
    ));
    expect(await screen.findByRole('navigation', { name: '讲练目录' })).toBeInTheDocument();
    expect(pLesson.container.querySelectorAll('[data-slot="attempt-bottom-bar"]')).toHaveLength(0);
    expect(scrollToSpy).toBeDefined();
  });

  it('③④⑤ KernelRunPage 只读复盘态自动呈现结果汇总、筛选与一键练错题，订正台防剧透隔离 ?phase=correction，开放题按严格契约请求量表参谋与最终裁定', async () => {
    const wrongPracticePosts: unknown[] = [];
    const scratchPutUrls: string[] = [];
    const reviewFactPuts: unknown[] = [];
    const rubricPuts: Array<{ url: string; body: unknown }> = [];
    const aiTaskPosts: Array<ReturnType<typeof aiTaskCreateRequestSchema.parse>> = [];

    let currentRubricState = {
      rubric: {
        levels: 4 as const,
        items: [
          { id: 'r1', title: '推导完整性', desc: '关键求导或配方步骤齐全' },
          { id: 'r2', title: '结论准确性', desc: '单调区间开闭端点无误' },
        ],
      },
      self: null as null | { source: 'self'; ratings: { id: string; level: number }[]; note: string; at: string },
      agent: {
        source: 'agent' as const,
        ratings: [{ id: 'r1', level: 4, evidence: '完整写出了配方变形' }, { id: 'r2', level: 3 }],
        note: '整体步骤扎实，区间端点需补充说明', at: '2026-12-09T01:05:00.000Z',
      },
      final: null as null | { decision: 'self' | 'agent' | 'custom'; ratings: { id: string; level: number }[]; note: string; at: string },
      pendingAgentTaskId: null as string | null,
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      const method = init?.method ?? 'GET';

      if (url.pathname === `/api/student/attempts/${ATTEMPT_ID}/context`) {
        return Response.json({
          ok: true,
          data: {
            attemptId: ATTEMPT_ID, runId: RUN_ID, sourceType: 'course', courseId: COURSE_ID, courseName: '代数进阶',
            assignmentId: null, assignmentTitle: null, unitId: 'unit_alg', unitTitle: '二次函数综合测', lectureId: null,
            attemptNo: 1, status: 'graded', score: 50, pendingCount: 0, answersReleased: true,
            startedAt: '2026-12-09T01:00:00.000Z', submittedAt: '2026-12-09T01:08:00.000Z', questionFacts: [],
          },
        });
      }
      if (url.pathname === `/api/kernel/runs/${RUN_ID}/bootstrap`) return Response.json(buildReviewBootstrap());
      if (url.pathname === `/api/student/attempts/${ATTEMPT_ID}/review-facts` && method === 'GET') {
        return Response.json({
          ok: true,
          data: {
            questions: [
              { nodeId: 'q_wrong_node', questionNo: 1, stemMd: 'Q1', studentFlag: 'unsure', canFlag: false, canCorrect: true, correction: null },
              { nodeId: 'q_rubric_node', questionNo: 2, stemMd: 'Q2', studentFlag: null, canFlag: false, canCorrect: true, correction: null },
            ],
          },
        });
      }
      if (url.pathname.startsWith(`/api/student/attempts/${ATTEMPT_ID}/review-facts/`) && method === 'PUT') {
        reviewFactPuts.push(JSON.parse(String(init?.body ?? '{}')));
        return Response.json({ ok: true, data: null });
      }
      if (url.pathname === `/api/student/attempts/${ATTEMPT_ID}/rubric` && method === 'GET') {
        return Response.json({ ok: true, data: { q_rubric_node: currentRubricState } });
      }
      if (url.pathname === `/api/student/attempts/${ATTEMPT_ID}/rubric/q_rubric_node` && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          kind: 'self' | 'final'; ratings?: { id: string; level: number }[]; decision?: 'self' | 'agent' | 'custom'; note?: string;
        };
        rubricPuts.push({ url: url.pathname, body });
        if (body.kind === 'self' && body.ratings) {
          currentRubricState = { ...currentRubricState, self: { source: 'self', ratings: body.ratings, note: body.note ?? '', at: '2026-12-09T01:10:00.000Z' } };
        } else if (body.kind === 'final') {
          const chosen = body.decision === 'agent' ? currentRubricState.agent.ratings : (body.ratings ?? currentRubricState.self?.ratings ?? []);
          currentRubricState = { ...currentRubricState, final: { decision: body.decision ?? 'self', ratings: chosen, note: body.note ?? '', at: '2026-12-09T01:12:00.000Z' } };
        }
        return Response.json({ ok: true, data: currentRubricState });
      }
      if (url.pathname === '/api/student/ai/tasks' && method === 'POST') {
        const parsedReq = aiTaskCreateRequestSchema.parse(JSON.parse(String(init?.body ?? '{}')));
        aiTaskPosts.push(parsedReq);
        return Response.json({ ok: true, data: makeValidPublicAiTask(parsedReq) }, { status: 201 });
      }
      if (url.pathname.startsWith('/api/v3/scratch-drafts/')) {
        if (method === 'PUT') { scratchPutUrls.push(`${url.pathname}${url.search}`); return Response.json({ ok: true, value: { status: 'saved', newRevision: 2 } }); }
        return Response.json({ ok: true, value: { revision: 1, document: null } });
      }
      if (url.pathname === '/api/student/notebook/questions/q-wrong-1') {
        return Response.json({
          ok: true,
          data: {
            questionId: 'q-wrong-1',
            rounds: [{
              attemptId: ATTEMPT_ID, sourceType: 'course', sourceLabel: '二次函数综合测 · 第 1 次',
              submittedAt: '2026-12-09T01:08:00.000Z', roundOrdinal: 1, questionVersion: 1, question: null,
              release: null, evidence: null, correctionNote: { text: '首次忽略了负号', revision: 1, updatedAt: '2026-12-09T01:09:00.000Z' },
              corrections: [], supplements: [], context: null,
            }],
          },
        });
      }
      if (url.pathname === '/api/student/wrong-practice' && method === 'POST') {
        wrongPracticePosts.push(JSON.parse(String(init?.body ?? '{}')));
        return Response.json({ ok: true, data: { attemptId: WRONG_NEW_ATTEMPT_ID, runId: 'run_wrong_new' } }, { status: 201 });
      }
      return Response.json({ ok: true, data: { tasks: [], nextCursor: null }, value: { items: {} } });
    }));

    renderWithPortalEnv('personal', `/p/learn/attempts/${ATTEMPT_ID}`, (
      <Routes>
        <Route path="/p/learn/attempts/:attemptId" element={<PersonalAttemptReviewPage />} />
        <Route path="*" element={<div data-testid="jumped-wrong" />} />
      </Routes>
    ));

    const summary = await screen.findByLabelText('交卷结果汇总');
    expect(summary).toHaveTextContent('50%');
    expect(summary).toHaveTextContent('答对 1 / 2 题');
    expect(screen.getByLabelText('各题型模块得分明细')).toHaveTextContent('单选');
    expect(screen.getByText('正确项')).toBeInTheDocument();
    expect(screen.getByText('你的选择')).toBeInTheDocument();

    const filterGroup = within(summary).getByRole('group', { name: '交卷结果筛选' });
    fireEvent.click(within(filterGroup).getByRole('button', { name: /^错题/ }));
    expect(screen.getByText(/抛物线/)).toBeInTheDocument();
    expect(screen.queryByText(/单调区间的推导步骤/)).toBeNull();
    fireEvent.click(within(filterGroup).getByRole('button', { name: /^全部/ }));
    expect(await screen.findByText(/单调区间的推导步骤/)).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: '原题重做订正' })[0]!);
    const correctionSection = await screen.findByLabelText('第 1 题原题重做订正台');
    expect(screen.queryByText(/配方得/)).toBeNull();
    expect(screen.queryByText('选项对照')).toBeNull();

    fireEvent.click(within(correctionSection).getByRole('radio', { name: /x = 1/ }));
    fireEvent.click(within(correctionSection).getByRole('button', { name: '核对重做答案' }));
    expect(within(correctionSection).getByText('订正重做正确！')).toBeInTheDocument();

    fireEvent.click(within(correctionSection).getByRole('button', { name: '查看原答案与解析' }));
    expect(within(correctionSection).getByText(/配方得/)).toBeInTheDocument();

    fireEvent.click(within(correctionSection).getByRole('button', { name: /加一页/ }));
    await waitFor(() => expect(scratchPutUrls).toContain(`/api/v3/scratch-drafts/${RUN_ID}/q_wrong_node?phase=correction`));
    expect(Object.keys(localStorage).some((k) => k.startsWith('ownclass:scratchpad:v1:'))).toBe(false);

    fireEvent.change(within(correctionSection).getByPlaceholderText(/记录这道题卡住的原因/), { target: { value: '对称轴公式 -b/(2a) 符号算反了' } });
    fireEvent.click(within(correctionSection).getByRole('button', { name: '保存订正笔记' }));
    await waitFor(() => expect(reviewFactPuts).toHaveLength(1));
    expect(reviewFactPuts[0]).toEqual({ kind: 'correction', text: '对称轴公式 -b/(2a) 符号算反了', expectedRevision: 0 });
    expect(within(filterGroup).getByRole('button', { name: /已订正/ })).toHaveTextContent('(1)');

    fireEvent.click(within(correctionSection).getByRole('button', { name: '跨卷同题历史' }));
    expect(await within(correctionSection).findByText(/历史订正：首次忽略了负号/)).toBeInTheDocument();

    const rubricSection = screen.getByLabelText('开放题量表评定');
    fireEvent.click(within(rubricSection).getByRole('button', { name: '推导完整性 2 档' }));
    fireEvent.click(within(rubricSection).getByRole('button', { name: '结论准确性 3 档' }));
    fireEvent.click(within(rubricSection).getByRole('button', { name: '提交量表自评' }));

    await waitFor(() => expect(rubricPuts).toHaveLength(1));
    expect(rubricPuts[0]?.body).toMatchObject({ kind: 'self', ratings: [{ id: 'r1', level: 2 }, { id: 'r2', level: 3 }] });
    expect(await within(rubricSection).findByText('分歧：自评 2 档 vs AI 4 档')).toBeInTheDocument();

    fireEvent.click(within(rubricSection).getByRole('button', { name: '请求 AI 量表参谋' }));
    await waitFor(() => expect(aiTaskPosts).toHaveLength(1));
    expect(aiTaskPosts[0]?.purpose).toBe('rubric_opinion');
    expect(aiTaskPosts[0]?.materials).toEqual({ annotation: false, draft: false, formalInk: false });
    expect(aiTaskPosts[0]?.questionId).toBe('q_rubric_node');
    expect(aiTaskPosts[0]?.question).toContain('r1(推导完整性)');
    expect(aiTaskPosts[0]?.question).toContain('r2(结论准确性)');
    expect(aiTaskPosts[0]?.question).toContain('rubric-opinion');

    fireEvent.click(within(rubricSection).getByRole('button', { name: '采纳 AI 意见' }));
    await waitFor(() => expect(rubricPuts).toHaveLength(2));
    expect(rubricPuts[1]?.body).toMatchObject({ kind: 'final', decision: 'agent' });
    expect(await within(rubricSection).findByText(/已裁定（7 \/ 8 档）/)).toBeInTheDocument();

    fireEvent.click(within(summary).getByRole('button', { name: '练习本卷错题（1 题）' }));
    await waitFor(() => expect(wrongPracticePosts).toHaveLength(1));
    expect(wrongPracticePosts[0]).toMatchObject({ questionIds: ['q-wrong-1'], scope: { kind: 'result', sourceTitle: '二次函数综合测' }, workflowVersion: 1 });
    await waitFor(() => expect(screen.getByTestId('loc-probe')).toHaveTextContent(`/p/learn/attempts/${WRONG_NEW_ATTEMPT_ID}`));

    expect(stripMarkdownForReviewCard('求 $x^2+1$ 在 [[3]] 处的值')).toBe('求 x^2+1 在 ____ 处的值');
    expect(await renderQuestionReviewCardBlob({ questionNo: 1, typeLabel: '单选', stemMd: '题干', studentAnswerText: 'A', outcomeLabel: '需要订正' })).toBeNull();
  });

  it('⑥ 破坏性反例与自动轮询：POST /api/student/ai/tasks 返回 HTTP 400 VALIDATION_ERROR 时展示告警且不锁死按钮；发起成功后 2500ms 轮询自动同步意见或释放锁', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const rubric: Rubric = {
      levels: 4,
      items: [
        { id: 'r1', title: '推导完整性', desc: '关键步骤齐全' },
        { id: 'r2', title: '结论准确性', desc: '开闭区间无误' },
      ],
    };

    let shouldFailCreate = true;
    let pollStage: 'pending' | 'synced' = 'pending';

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      const method = init?.method ?? 'GET';
      if (url.pathname === '/api/student/ai/tasks' && method === 'POST') {
        const parsedReq = aiTaskCreateRequestSchema.parse(JSON.parse(String(init?.body ?? '{}')));
        if (shouldFailCreate) {
          return Response.json(
            { ok: false, error: 'VALIDATION_ERROR', message: '量表参谋任务参数校验被服务端拒绝' },
            { status: 400 },
          );
        }
        return Response.json({ ok: true, data: makeValidPublicAiTask(parsedReq) }, { status: 201 });
      }
      if (url.pathname === `/api/student/attempts/${ATTEMPT_ID}/rubric` && method === 'GET') {
        if (pollStage === 'pending') {
          return Response.json({
            ok: true,
            data: {
              q_rubric_node: {
                rubric,
                self: null,
                agent: null,
                final: null,
                pendingAgentTaskId: AI_TASK_ID,
              },
            },
          });
        }
        return Response.json({
          ok: true,
          data: {
            q_rubric_node: {
              rubric,
              self: null,
              agent: {
                source: 'agent',
                ratings: [
                  { id: 'r1', level: 4, evidence: '配方无误' },
                  { id: 'r2', level: 3, evidence: '区间端点准确' },
                ],
                note: '自动轮询同步的参谋意见',
                at: '2026-12-09T01:15:00.000Z',
                taskId: AI_TASK_ID,
              },
              final: null,
              pendingAgentTaskId: null,
            },
          },
        });
      }
      return Response.json({ ok: false, error: 'NOT_FOUND', message: 'not stubbed' }, { status: 404 });
    }));

    render(
      <KernelRubricReviewSection
        attemptId={ATTEMPT_ID}
        nodeId="q_rubric_node"
        questionId="q-open-rubric"
        rubric={rubric}
        initialReview={{ rubric, self: null, agent: null, final: null, pendingAgentTaskId: null }}
      />,
    );

    const requestBtn = screen.getByRole('button', { name: '请求 AI 量表参谋' });
    fireEvent.click(requestBtn);
    expect(await screen.findByRole('alert')).toHaveTextContent('量表参谋任务参数校验被服务端拒绝');
    expect(screen.getByRole('button', { name: '请求 AI 量表参谋' })).not.toBeDisabled();

    shouldFailCreate = false;
    fireEvent.click(screen.getByRole('button', { name: '请求 AI 量表参谋' }));
    expect(await screen.findByRole('button', { name: 'AI 参谋生成中…' })).toBeDisabled();

    pollStage = 'synced';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2600);
    });

    expect(await screen.findByText(/自动轮询同步的参谋意见/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '请求 AI 量表参谋' })).not.toBeDisabled();
  });

  it('Student 门户只读 KernelRunPage 一键练错题跳转到 /s/attempts/:id', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === `/api/kernel/runs/${RUN_ID}/bootstrap`) return Response.json(buildReviewBootstrap());
      if (url.pathname === '/api/student/wrong-practice' && init?.method === 'POST') return Response.json({ ok: true, data: { attemptId: WRONG_NEW_ATTEMPT_ID } }, { status: 201 });
      return Response.json({ ok: false, error: 'NOT_FOUND', message: 'not stubbed' }, { status: 404 });
    }));

    renderWithPortalEnv('student', `/s/attempts/${ATTEMPT_ID}`, (
      <Routes>
        <Route path="/s/attempts/:attemptId" element={<KernelRunPage portal="student" runIdOverride={RUN_ID} reviewAttemptId={ATTEMPT_ID} readOnly />} />
        <Route path="*" element={<div />} />
      </Routes>
    ));

    fireEvent.click(await screen.findByRole('button', { name: '练习本卷错题（1 题）' }));
    await waitFor(() => expect(screen.getByTestId('loc-probe')).toHaveTextContent(`/s/attempts/${WRONG_NEW_ATTEMPT_ID}`));
  });
});
