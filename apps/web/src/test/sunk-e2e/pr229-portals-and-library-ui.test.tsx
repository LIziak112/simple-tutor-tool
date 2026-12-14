import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PersonalLoginPage } from '@/pages/personal/PersonalLoginPage';
import StudentAttemptReviewPage from '@/pages/student/StudentAttemptReviewPage';
import StudentLessonLandingPage from '@/pages/student/StudentLessonLandingPage';
import CourseEditPage from '@/pages/teacher/CourseEditPage';
import LibraryPage from '@/pages/teacher/LibraryPage';
import StudentHomePage from '@/pages/teacher/StudentHomePage';
import { PersonalAttemptReviewPage, PersonalCourseUnitPage } from '@/portals/personal/PersonalLearningWorkspace';
import { createPortalRoutes } from '@/portals/routes';
import { createTestRuntime, TestPortalProvider } from '@/test/portal-fixture';

let handler: typeof fetch = async () => new Response(null, { status: 404 });
const fetchDelegate = {
  set: (fn: typeof fetch) => {
    handler = fn;
  },
  reset: () => {
    handler = async () => new Response(null, { status: 404 });
  },
};

/** 下沉自 pr229_a_consumers.py 与 pr229_b_consumers.py 的真实门户与资源库页面集成测试。 */
const courseId = '01991111-1111-4111-8111-111111111111';
const lectureId = '01992222-2222-4222-8222-222222222222';
const studentId = '01993333-3333-4333-8333-333333333333';
const attemptId = '01994444-4444-4444-8444-444444444444';
const runId = 'run_pr229_portal';
const nowIso = '2026-12-04T10:00:00.000Z';
const okJson = (data: unknown, status = 200) => Response.json({ ok: true, data }, { status });

function LocationProbe() {
  const loc = useLocation();
  return <output data-testid="loc-probe">{loc.pathname}{loc.search}</output>;
}

function renderWithPortal(portal: 'student' | 'teacher' | 'personal', view: 'learning' | 'management', initialEntry: string, routesElement: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const runtime = createTestRuntime({
    portal, view, subject: { type: view === 'management' ? 'teacher' : 'student', id: `${portal}_${view}` },
    accountKind: portal === 'personal' ? 'personal' : 'class', routes: createPortalRoutes(portal),
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TestPortalProvider runtime={runtime}>
        <MemoryRouter initialEntries={[initialEntry]}>{routesElement}<LocationProbe /></MemoryRouter>
      </TestPortalProvider>
    </QueryClientProvider>,
  );
}

function makeChoiceBootstrap(id: string, stemMd: string, outcome?: 'correct' | 'incorrect') {
  return {
    ok: true,
    value: {
      runId: id, namespaceId: 'ns_229', principalId: 'stu_229', learnerOpaqueId: 'opaque_229', originErasureSeq: 0,
      spec: { specId: 'spec_229', version: '1.0.0', nodes: [{ nodeId: 'node_1', materialRefs: [], slots: [{ slotId: 'response', acceptKinds: ['scalar'], itemRef: { itemId: 'item_1', version: '1.0.0' } }] }] },
      publicItems: [{ itemId: 'item_1', version: '1.0.0', kind: 'ownclass.question.choice', publicPayload: { id: 'q1', type: 'choice', stemMd, options: ['甲', '乙'], knowledge: ['代数'], difficulty: 1, hintCount: 0 } }],
      initialView: {
        runId: id, runCompleted: outcome !== undefined, deadlinePassed: false, policyRevision: 1, deadlineRevision: 1,
        ...(outcome ? { summary: { numerator: outcome === 'correct' ? 1 : 0, denominator: 1 } } : {}),
        nodes: { node_1: { nodeId: 'node_1', active: outcome === undefined, unlocked: true, completed: outcome !== undefined, hasPendingEval: false, attemptCount: outcome ? 1 : 0, canStartNewAttempt: outcome === undefined, allowedCommands: outcome ? [] : ['submit_delivery'], attempts: [], ...(outcome ? { feedback: { verdictFields: { outcome } } } : {}) } },
      },
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  fetchDelegate.reset();
  vi.stubGlobal(
    'fetch',
    ((input: RequestInfo | URL, init?: RequestInit) => handler(input, init)) as typeof fetch,
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});
afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  fetchDelegate.reset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('PR229 门户与资源库前端接线集成测试', () => {
  it('学生讲练落地页执行「再做一次 → 开始新一次」并导航到课程讲练运行页', async () => {
    let redoBody: Record<string, unknown> | null = null;
    fetchDelegate.set(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === `/api/student/lectures/${lectureId}/lesson/landing`) {
        return okJson({
          lectureId, title: '同名讲练', courseId, courseName: '讲练甲课程', topic: null, questionCount: 2, typeDistribution: { choice: 2 },
          summary: { count: 1, submittedCount: 1, hasDraft: false, firstScore: 100, latestScore: 100, bestScore: 100, pendingCount: 0 },
          attempts: [{ attemptId, attemptNo: 1, status: 'graded', score: 100, startedAt: nowIso, submittedAt: nowIso }],
        });
      }
      if (url.pathname === `/api/student/lectures/${lectureId}/lesson/redo` && init?.method === 'POST') {
        expect(url.searchParams.get('courseId')).toBe(courseId);
        redoBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return okJson({ attemptId: '01995555-5555-4555-8555-555555555555', runId: 'run_redo_2', attemptNo: 2, status: 'draft', submittedAt: null, feedbackMode: 'after_attempt', allowPerQuestionFeedback: true, scoreAuto: null, allowedActions: { submit: false, redo: false } });
      }
      throw new Error(`Unexpected fetch: ${url.pathname}${url.search}`);
    });

    renderWithPortal('student', 'learning', `/s/lectures/${lectureId}/lesson?courseId=${courseId}`, (
      <Routes>
        <Route path="/s/lectures/:id/lesson" element={<StudentLessonLandingPage />} />
        <Route path="/s/lectures/:id/lesson/run" element={<p>已进入讲练运行页</p>} />
      </Routes>
    ));

    const redoBtn = await screen.findByRole('button', { name: '再做一次' });
    expect(redoBtn).toBeEnabled();
    fireEvent.click(redoBtn);
    fireEvent.click(await screen.findByRole('button', { name: '开始新一次' }));
    expect(await screen.findByText('已进入讲练运行页')).toBeVisible();
    expect(screen.getByTestId('loc-probe')).toHaveTextContent(`/s/lectures/${lectureId}/lesson/run?courseId=${courseId}`);
    expect(redoBody).toMatchObject({ expectedAttemptId: attemptId, operationId: expect.any(String) });
  });

  it('覆盖学生题目复盘存疑/订正保存与教师端错题存疑筛选、课程进度与学生可见预览', async () => {
    let flaggedState: 'unsure' | null = null;
    let correctionState: { text: string; revision: number; updatedAt: string } | null = null;
    const courseItems = [
      { id: '01998888-8888-4888-8888-888888888881', kind: 'lecture', refId: lectureId, title: '目录讲义', order: 0, visible: true, publishAt: null, status: 'visible', questionCount: null, resourceUpdatedAt: nowIso, createdAt: nowIso },
      { id: '01998888-8888-4888-8888-888888888882', kind: 'unit', refId: 'stage_catalog', title: '三题目录', order: 1, visible: true, publishAt: null, status: 'visible', questionCount: 3, resourceUpdatedAt: nowIso, createdAt: nowIso },
    ];

    fetchDelegate.set(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const factsBase = `/api/student/attempts/${attemptId}/review-facts`;
      if (url.pathname === factsBase && (!init?.method || init.method === 'GET')) {
        return okJson({ questions: [
          { nodeId: 'n_flag', questionNo: 1, stemMd: '答对但存疑', canFlag: true, studentFlag: flaggedState, canCorrect: false, correction: null },
          { nodeId: 'n_wrong', questionNo: 2, stemMd: '答错后订正', canFlag: false, studentFlag: null, canCorrect: true, correction: correctionState },
        ] });
      }
      if (url.pathname === `${factsBase}/n_flag` && init?.method === 'PUT') { flaggedState = (JSON.parse(String(init.body)) as { flag: 'unsure' | null }).flag; return okJson(null); }
      if (url.pathname === `${factsBase}/n_wrong` && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { text: string; expectedRevision: number };
        correctionState = { text: body.text, revision: body.expectedRevision + 1, updatedAt: nowIso };
        return okJson(null);
      }
      if (url.pathname === `/api/student/attempts/${attemptId}/context`) {
        return okJson({ attemptId, runId, sourceType: 'assignment', courseId: null, courseName: null, assignmentId: '01996666-6666-4666-8666-666666666666', assignmentTitle: '独立逐题', unitId: 'u_review', unitTitle: '逐题来源', attemptNo: 1, status: 'graded', score: 50, pendingCount: 0, startedAt: nowIso, submittedAt: nowIso, answersReleased: true, resultCounts: { correctCount: 1, totalCount: 2, pendingCount: 0, pendingSelfReviewCount: 0 } });
      }
      if (url.pathname === `/api/kernel/runs/${runId}/bootstrap`) return Response.json({
        ok: true,
        value: {
          runId, namespaceId: 'ns_229', principalId: 'stu_229', learnerOpaqueId: 'opaque_229', originErasureSeq: 0,
          spec: {
            specId: 'spec_229_review', version: '1.0.0',
            nodes: [
              { nodeId: 'n_flag', materialRefs: [], slots: [{ slotId: 'response', acceptKinds: ['scalar'], itemRef: { itemId: 'item_flag', version: '1.0.0' } }] },
              { nodeId: 'n_wrong', materialRefs: [], slots: [{ slotId: 'response', acceptKinds: ['scalar'], itemRef: { itemId: 'item_wrong', version: '1.0.0' } }] },
            ],
          },
          publicItems: [
            { itemId: 'item_flag', version: '1.0.0', kind: 'ownclass.question.choice', publicPayload: { id: 'n_flag', type: 'choice', stemMd: '答对但存疑', options: ['甲', '乙'], knowledge: ['代数'], difficulty: 1, hintCount: 0 } },
            { itemId: 'item_wrong', version: '1.0.0', kind: 'ownclass.question.choice', publicPayload: { id: 'n_wrong', type: 'choice', stemMd: '答错后订正', options: ['甲', '乙'], knowledge: ['代数'], difficulty: 1, hintCount: 0 } },
          ],
          initialView: {
            runId, runCompleted: true, deadlinePassed: false, policyRevision: 1, deadlineRevision: 1,
            summary: { numerator: 1, denominator: 2 },
            nodes: {
              n_flag: { nodeId: 'n_flag', active: false, unlocked: true, completed: true, hasPendingEval: false, attemptCount: 1, canStartNewAttempt: false, allowedCommands: [], attempts: [{ attemptId: 'att_flag', sequence: 1, deliveries: [{ factId: 'del_flag', runSeq: 1, entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '0' } }] }] }], feedback: { verdictFields: { outcome: 'correct' } } },
              n_wrong: { nodeId: 'n_wrong', active: false, unlocked: true, completed: true, hasPendingEval: false, attemptCount: 1, canStartNewAttempt: false, allowedCommands: [], attempts: [{ attemptId: 'att_wrong', sequence: 1, deliveries: [{ factId: 'del_wrong', runSeq: 2, entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '1' } }] }] }], feedback: { verdictFields: { outcome: 'incorrect' } } },
            },
          },
        },
      });
      if (url.pathname === `/api/teacher/analytics/student/${studentId}` || url.pathname === `/api/teacher/analytics/students/${studentId}`) {
        return okJson({ studentId, studentName: '目录成员', archived: false, range: { days: 30, from: nowIso, to: nowIso }, trend: [], knowledge: [], totals: { judgedCount: 2, correctCount: 1, pendingCount: 0, correctRate: 0.5 }, anomalies: [], redo: [], wrongQuestions: [], offline: { offlineShare: 0, activeSecTotal: 60, offlineSecTotal: 0 }, lectures: [] });
      }
      if (url.pathname === `/api/teacher/students/${studentId}/question-review`) {
        const kind = url.searchParams.get('kind') ?? 'wrong';
        const questions = kind === 'unsure'
          ? [{ questionId: 'n_flag', attemptId, type: 'choice', difficulty: 1, knowledge: [], stemMd: '答对但存疑', finalCorrect: true, studentFlag: 'unsure', hasCorrection: false, hasAiHelp: false, redoCount: 0, lastAt: nowIso }]
          : kind === 'corrected' ? [{ questionId: 'n_wrong', attemptId, type: 'choice', difficulty: 1, knowledge: [], stemMd: '答错后订正', finalCorrect: false, studentFlag: null, hasCorrection: true, hasAiHelp: false, redoCount: 0, lastAt: nowIso }] : [];
        return okJson({ total: questions.length, nextCursor: null, questions });
      }
      if (url.pathname === '/api/teacher/me') return okJson({ id: '01997777-7777-4777-8777-777777777777', loginName: 't1', accountKind: 'class', isAdmin: false, createdAt: nowIso });
      if (url.pathname === `/api/teacher/courses/${courseId}`) return okJson({ id: courseId, name: '目录课', description: null, archived: false, archivedAt: null, order: 0, hasAttempts: true, createdAt: nowIso, members: [{ studentId, displayName: '目录成员', joinedAt: nowIso, archived: false }], items: courseItems });
      if (url.pathname === `/api/teacher/courses/${courseId}/progress`) {
        const counts = { correctCount: 1, totalCount: 3, pendingCount: 0, pendingSelfReviewCount: 0 };
        return okJson({ courseId, members: [{ studentId, displayName: '目录成员', archived: false }], units: [{ unitId: 'stage_catalog', title: '三题目录', order: 1 }], cells: [{ studentId, unitId: 'stage_catalog', count: 1, submittedCount: 1, firstScore: 33, firstResultCounts: counts, latestScore: 33, latestResultCounts: counts, bestScore: 33, bestResultCounts: counts, pendingCount: 0, latestSubmittedAt: nowIso, history: [{ attemptId, attemptNo: 1, status: 'graded', score: 33, resultCounts: counts, submittedAt: nowIso }] }] });
      }
      if (url.pathname === `/api/teacher/courses/${courseId}/student-view`) {
        return okJson({ studentId, studentName: '目录成员', courseArchived: false, studentArchived: false, isMember: true, items: courseItems.map(({ id, kind, refId, title, order }) => ({ id, kind, refId, title, order })) });
      }
      return Response.json({ ok: true, data: { courses: [], attempts: [], total: 0, reports: [], memos: [], tasks: [], nextCursor: null }, value: { items: {} } });
    });

    const studentView = renderWithPortal('student', 'learning', `/s/attempts/${attemptId}`, <Routes><Route path="/s/attempts/:attemptId" element={<StudentAttemptReviewPage />} /></Routes>);
    expect(await screen.findByText('答对但存疑')).toBeVisible();
    expect(screen.queryByText('题目复盘')).toBeNull();

    const flagCard = document.getElementById('node-n_flag')!;
    fireEvent.pointerDown(within(flagCard).getByRole('button', { name: '第 1 题更多' }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: '标记不会（进错题本）' }));
    await waitFor(() => expect(within(flagCard).getByLabelText('标过不会')).toBeInTheDocument());

    const wrongCard = document.getElementById('node-n_wrong')!;
    fireEvent.pointerDown(within(wrongCard).getByRole('button', { name: '第 2 题更多' }), { button: 0, ctrlKey: false });
    expect(screen.queryByRole('menuitem', { name: /不会/ })).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });

    fireEvent.click(within(wrongCard).getByRole('button', { name: /原题重做订正/ }));
    const noteInput = await within(wrongCard).findByLabelText('补充订正笔记');
    fireEvent.change(noteInput, { target: { value: '重新核对后选择甲。' } });
    fireEvent.click(within(wrongCard).getByRole('button', { name: '保存订正笔记' }));
    expect(await within(wrongCard).findByText('错因订正笔记已保存')).toBeVisible();
    studentView.unmount();

    const studentReload = renderWithPortal('student', 'learning', `/s/attempts/${attemptId}`, <Routes><Route path="/s/attempts/:attemptId" element={<StudentAttemptReviewPage />} /></Routes>);
    expect(await screen.findByText('答错后订正')).toBeVisible();
    const reloadedWrongCard = document.getElementById('node-n_wrong')!;
    fireEvent.click(within(reloadedWrongCard).getByRole('button', { name: /查看已订正记录|原题重做订正/ }));
    expect(await within(reloadedWrongCard).findByLabelText('补充订正笔记')).toHaveValue('重新核对后选择甲。');
    studentReload.unmount();

    const teacherStudentView = renderWithPortal('teacher', 'management', `/t/students/${studentId}?days=all`, <Routes><Route path="/t/students/:id" element={<StudentHomePage />} /></Routes>);
    const reviewSection = await screen.findByRole('region', { name: '错题与存疑' });
    fireEvent.click(within(reviewSection).getByRole('button', { name: '自标不会' }));
    expect(await within(reviewSection).findByText('答对但存疑')).toBeVisible();
    expect(within(reviewSection).queryByText('答错后订正')).toBeNull();
    fireEvent.click(within(reviewSection).getByRole('button', { name: '已订正' }));
    expect(await within(reviewSection).findByText('答错后订正')).toBeVisible();
    expect(reviewSection.querySelector(`a[href="/t/data/attempts/${attemptId}"]`)).not.toBeNull();
    teacherStudentView.unmount();

    renderWithPortal('teacher', 'management', `/t/courses/${courseId}`, <Routes><Route path="/t/courses/:id" element={<CourseEditPage />} /></Routes>);
    fireEvent.click(await screen.findByRole('tab', { name: '进度' }));
    const progressTable = await screen.findByRole('table');
    expect(within(progressTable).getByText('目录成员')).toBeVisible();
    expect(within(progressTable).getByText('三题目录')).toBeVisible();
    expect(within(progressTable).getByText(/做对 1 \/ 3 题/)).toBeVisible();

    fireEvent.click(screen.getByRole('tab', { name: '目录' }));
    fireEvent.click(await screen.findByRole('button', { name: /学生可见预览/ }));
    const previewPanel = await screen.findByRole('complementary', { name: '学生可见预览' });
    expect(await within(previewPanel).findByText('目录讲义')).toBeVisible();
    expect(within(previewPanel).getByText('三题目录')).toBeVisible();
  });

  it('个人端支持 /p/login -> /p/learn 登录、冻结练习开卷/提交（零请求旧接口）与跨账号隔离提示', async () => {
    const legacyGetReads: string[] = [];
    let attemptStarts = 0;
    let runCompleted = false;
    let allowContext = true;

    fetchDelegate.set(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const method = init?.method ?? 'GET';
      if (method === 'GET' && (url.pathname === `/api/student/courses/${courseId}/units/personal_workspace` || /^\/api\/student\/attempts\/[^/]+$/.test(url.pathname))) legacyGetReads.push(url.pathname);
      if (url.pathname === '/api/public/teacher/status') return okJson({ hasTeacher: true, registrationOpen: false, personalRegistrationOpen: true });
      if (url.pathname === '/api/public/personal/login' && method === 'POST') {
        return okJson({
          teacher: { id: '01999999-9999-4999-8999-999999999991', loginName: 'b_personal_owner', accountKind: 'personal', isAdmin: false, createdAt: nowIso },
          student: { id: studentId, displayName: 'b_personal_owner', loginName: 'b_personal_owner', linkEnabled: false, passwordEnabled: true, accountKind: 'personal' },
        });
      }
      if (url.pathname === `/api/student/courses/${courseId}`) return okJson({ id: courseId, name: '个人工作台课程', description: null, items: [{ id: '0199aaaa-9999-4999-8999-999999999999', kind: 'unit', docKind: null, refId: 'personal_workspace', title: 'personal_workspace', order: 0, questionCount: 1, attempt: null }] });
      if (url.pathname === `/api/student/courses/${courseId}/units/personal_workspace/attempt` && method === 'POST') {
        attemptStarts += 1;
        return okJson({ attemptId, runId, attemptNo: 1, status: 'draft', submittedAt: null, feedbackMode: 'after_attempt', allowPerQuestionFeedback: true, scoreAuto: null, allowedActions: { submit: runCompleted, redo: false } });
      }
      if (url.pathname === `/api/kernel/runs/${runId}/bootstrap`) return Response.json(makeChoiceBootstrap(runId, '本人工作台合成题', runCompleted ? 'correct' : undefined));
      if (url.pathname === `/api/kernel/runs/${runId}/view`) return Response.json({ ok: true, value: makeChoiceBootstrap(runId, '本人工作台合成题', runCompleted ? 'correct' : undefined).value.initialView });
      if (url.pathname.includes('/answer-drafts/')) return okJson({ revision: 0, value: null });
      if (url.pathname === `/api/kernel/runs/${runId}/commands` && method === 'POST') {
        runCompleted = true;
        return Response.json({ ok: true, value: { fact: null, view: makeChoiceBootstrap(runId, '本人工作台合成题', 'correct').value.initialView } });
      }
      if (url.pathname === `/api/student/courses/${courseId}/units/personal_workspace/submit` && method === 'POST') {
        return okJson({ attemptId, runId, attemptNo: 1, status: 'graded', submittedAt: nowIso, feedbackMode: 'after_attempt', allowPerQuestionFeedback: true, scoreAuto: 100, allowedActions: { submit: false, redo: true } });
      }
      if (url.pathname === `/api/student/attempts/${attemptId}/context`) {
        if (!allowContext) return Response.json({ ok: false, error: 'NOT_FOUND', message: '作答记录不存在或无权访问' }, { status: 404 });
        return okJson({ attemptId, runId, sourceType: 'course', courseId, courseName: '个人工作台课程', assignmentId: null, assignmentTitle: null, unitId: 'personal_workspace', unitTitle: 'personal_workspace', attemptNo: 1, status: 'graded', score: 100, startedAt: nowIso, submittedAt: nowIso, answersReleased: true, resultCounts: { correctCount: 1, totalCount: 1, pendingCount: 0, pendingSelfReviewCount: 0 } });
      }
      return Response.json({ ok: true, data: { courses: [], assignments: [], lectures: [], records: [], tasks: [], nextCursor: null }, value: { items: {} } });
    });

    const loginView = renderWithPortal('personal', 'learning', '/p/login', (
      <Routes>
        <Route path="/p/login" element={<PersonalLoginPage />} />
        <Route path="/p/learn/*" element={<p>已进入个人学习端</p>} />
      </Routes>
    ));
    fireEvent.change(await screen.findByLabelText('登录名'), { target: { value: 'b_personal_owner' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'Pass-123456' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByText('已进入个人学习端')).toBeVisible();
    expect(screen.getByTestId('loc-probe')).toHaveTextContent('/p/learn');
    loginView.unmount();

    const unitView = renderWithPortal('personal', 'learning', `/p/learn/courses/${courseId}/units/personal_workspace`, <Routes><Route path="/p/learn/courses/:id/units/:unitId" element={<PersonalCourseUnitPage />} /></Routes>);
    expect(await screen.findByText('未开始')).toBeVisible();
    expect(attemptStarts).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: '开始练习' }));
    expect(await screen.findByText('本人工作台合成题')).toBeVisible();
    expect(screen.getByRole('button', { name: '交卷' })).toBeEnabled();

    expect(screen.queryByRole('button', { name: '提交本题' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: /甲/ }));
    const confirmBtn = screen.getByRole('button', { name: '交卷' });
    await waitFor(() => expect(confirmBtn).toBeEnabled());
    fireEvent.click(confirmBtn);
    expect(await screen.findByText('已交卷 · 只读')).toBeVisible();
    expect(legacyGetReads).toEqual([]);
    unitView.unmount();

    allowContext = false;
    renderWithPortal('personal', 'learning', `/p/learn/attempts/${attemptId}`, <Routes><Route path="/p/learn/attempts/:attemptId" element={<PersonalAttemptReviewPage />} /></Routes>);
    expect(await screen.findByRole('alert')).toHaveTextContent(/不存在或无权访问/);
    expect(screen.queryByText('本人工作台合成题')).toBeNull();
  });

  it('教师讲义库与题库支持搜索过滤、复选框加入课程、同题号按单元上下移重排、删题与导出入口', async () => {
    const reorderCalls: unknown[] = [];
    const deletedUrls: string[] = [];
    let exportPackPath: string | null = null;
    let alphaQuestions = [{ id: 'alpha_first', type: 'choice', difficulty: 1, knowledge: [], version: 1 }, { id: 'shared_q', type: 'choice', difficulty: 1, knowledge: [], version: 1 }];
    const betaQuestions = [{ id: 'beta_first', type: 'choice', difficulty: 1, knowledge: [], version: 1 }, { id: 'shared_q', type: 'choice', difficulty: 1, knowledge: [], version: 1 }];

    fetchDelegate.set(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const method = init?.method ?? 'GET';
      if (url.pathname === '/api/teacher/library/folders') return okJson({ folders: [] });
      if (url.pathname === '/api/teacher/library/lectures') {
        const q = url.searchParams.get('q');
        const all = [
          { id: '0199aaaa-0000-4000-8000-000000000001', kind: 'lecture', title: '编目甲讲义', folderId: null, updatedAt: nowIso, deletedAt: null, courseCount: 1 },
          { id: '0199aaaa-0000-4000-8000-000000000002', kind: 'lecture', title: '编目乙讲义', folderId: null, updatedAt: nowIso, deletedAt: null, courseCount: 0 },
        ];
        return okJson({ lectures: q ? all.filter((row) => row.title.includes(q)) : all });
      }
      if (url.pathname === '/api/teacher/library/units') {
        return okJson({ units: [
          { id: 'u_alpha', title: 'duplicate_alpha', topic: null, folderId: null, lectureId: null, lectureTitle: null, updatedAt: nowIso, deletedAt: null, questionCount: alphaQuestions.length, typeDistribution: { choice: alphaQuestions.length }, knowledge: [], courseCount: 0, assignmentCount: 0, questions: alphaQuestions },
          { id: 'u_beta', title: 'duplicate_beta', topic: null, folderId: null, lectureId: null, lectureTitle: null, updatedAt: nowIso, deletedAt: null, questionCount: betaQuestions.length, typeDistribution: { choice: betaQuestions.length }, knowledge: [], courseCount: 0, assignmentCount: 0, questions: betaQuestions },
        ] });
      }
      if (url.pathname === '/api/teacher/content') return okJson({ courses: [{ id: courseId, title: '编目引用课程', lectures: [], units: [] }] });
      if (url.pathname === `/api/teacher/courses/${courseId}`) return okJson({ id: courseId, name: '编目引用课程', description: null, archived: false, archivedAt: null, order: 0, hasAttempts: false, createdAt: nowIso, members: [], items: [] });
      if (url.pathname === '/api/teacher/reorder' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { kind: string; unitId: string; ids: string[] };
        reorderCalls.push(body);
        if (body.unitId === 'u_alpha') alphaQuestions = body.ids.map((id) => alphaQuestions.find((q) => q.id === id)).filter((q): q is (typeof alphaQuestions)[number] => q !== undefined);
        return okJson(null);
      }
      if (url.pathname === '/api/teacher/questions/shared_q' && method === 'DELETE') {
        deletedUrls.push(`${url.pathname}${url.search}`);
        if (url.searchParams.get('unitId') === 'u_alpha') alphaQuestions = alphaQuestions.filter((q) => q.id !== 'shared_q');
        return okJson(null);
      }
      if (url.pathname.endsWith('/export-pack.zip')) {
        exportPackPath = url.pathname;
        return new Response(new Uint8Array([80, 75, 5, 6]), { status: 200, headers: { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="duplicate_alpha.zip"' } });
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}${url.search}`);
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-pack');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    renderWithPortal('teacher', 'management', '/t/library', <LibraryPage />);
    fireEvent.click(await screen.findByRole('tab', { name: '讲义库' }));
    expect(await screen.findByText('编目甲讲义')).toBeVisible();
    expect(screen.getByText(/被 1 个课程引用/)).toBeVisible();

    fireEvent.change(screen.getByLabelText('搜索资源库'), { target: { value: '乙讲义' } });
    expect(await screen.findByText('编目乙讲义')).toBeVisible();
    await waitFor(() => expect(screen.queryByText('编目甲讲义')).toBeNull());

    fireEvent.click(screen.getByRole('checkbox', { name: '选择讲义 编目乙讲义' }));
    fireEvent.click(screen.getByRole('button', { name: '加入课程…' }));
    expect(await screen.findByText('编目引用课程')).toBeVisible();
    fireEvent.keyDown(document.body, { key: 'Escape' });

    fireEvent.change(screen.getByLabelText('搜索资源库'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('tab', { name: '题库' }));
    const alphaDetails = (await screen.findByText('duplicate_alpha')).closest('details') as HTMLDetailsElement;
    const betaDetails = screen.getByText('duplicate_beta').closest('details') as HTMLDetailsElement;
    alphaDetails.open = true; betaDetails.open = true;

    fireEvent.click(within(alphaDetails).getByRole('button', { name: '上移题目 shared_q' }));
    await waitFor(() => expect(reorderCalls).toEqual([{ kind: 'question', unitId: 'u_alpha', ids: ['shared_q', 'alpha_first'] }]));
    await waitFor(() => expect(within(alphaDetails).getByRole('button', { name: '上移题目 shared_q' })).toBeDisabled());
    expect(within(betaDetails).getByRole('button', { name: '上移题目 shared_q' })).toBeEnabled();

    fireEvent.click(within(alphaDetails).getByRole('button', { name: '删除题目 shared_q' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(deletedUrls).toEqual(['/api/teacher/questions/shared_q?unitId=u_alpha']));
    await waitFor(() => expect(within(alphaDetails).queryByRole('button', { name: '上移题目 shared_q' })).toBeNull());
    expect(within(betaDetails).getByRole('button', { name: '上移题目 shared_q' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: '导出教学包 duplicate_alpha' }));
    await waitFor(() => expect(exportPackPath).toBe('/api/teacher/units/u_alpha/export-pack.zip'));
  });
});
