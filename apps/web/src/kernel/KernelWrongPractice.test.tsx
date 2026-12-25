import type { ProjectedNodeView, ProjectedView, RunId } from '@learning-kernel/core';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetInkDraftVaultForTest } from './ink-vault/ink-draft-vault.js';
import { KernelStudentAssignmentAttemptPage } from './KernelAssignmentPage.js';
import { KernelStudentCourseUnitRunPage } from './KernelMigratedPages.js';
import { KernelStudentAttemptPage } from './KernelStudentAttemptPage.js';

const attemptId = '11111111-1111-4111-8111-111111111111';
const assignmentId = '22222222-2222-4222-8222-222222222222';
const courseId = '33333333-3333-4333-8333-333333333333';
const runId = 'run_retry';
const now = '2026-11-27T12:00:00Z';
const source = {
  sourceType: 'wrong',
  courseId: null,
  courseName: null,
  assignmentId: null,
  assignmentTitle: null,
  unitId: null,
  unitTitle: null,
  attemptNo: 1,
};

interface FakeRunOptions {
  readonly targetRunId: string;
  readonly nodeIds?: readonly string[];
  readonly answeredNodeIds?: readonly string[];
  readonly completed?: boolean;
  readonly effectiveDeadline?: string;
}

function createFakeRunServer(opts: FakeRunOptions) {
  const nodeIds = opts.nodeIds ?? ['q_1'];
  const valuesByNode = new Map<string, { readonly kind: 'scalar'; readonly value: string } | { readonly kind: 'explicit_blank' }>();
  for (const nid of opts.answeredNodeIds ?? []) {
    valuesByNode.set(nid, { kind: 'scalar', value: '42' });
  }
  let runSeq = 1;
  let completed = Boolean(opts.completed);

  const makeView = (): ProjectedView => {
    const nodes: Record<string, ProjectedNodeView> = {};
    let submittedNodes = 0;
    let explicitBlankNodes = 0;
    for (const nid of nodeIds) {
      const recorded = valuesByNode.get(nid);
      const done = recorded !== undefined;
      if (recorded?.kind === 'scalar') submittedNodes += 1;
      if (recorded?.kind === 'explicit_blank') explicitBlankNodes += 1;
      nodes[nid] = {
        nodeId: nid as ProjectedNodeView['nodeId'],
        active: true,
        unlocked: true,
        completed: done || completed,
        hasPendingEval: false,
        attemptCount: done ? 1 : 0,
        canStartNewAttempt: !completed,
        allowedCommands: completed ? [] : ['submit_delivery'],
        attempts: recorded
          ? [
              {
                attemptId: `att_${nid}` as NonNullable<ProjectedNodeView['attempts']>[number]['attemptId'],
                sequence: 1,
                deliveries: [
                  {
                    envelopeVersion: 1,
                    payloadVersion: 1,
                    kind: 'delivery',
                    factId: `fact_${nid}` as never,
                    runSeq,
                    runId: opts.targetRunId as RunId,
                    operationId: `op_${nid}` as never,
                    payloadHash: ('sha256:jcs-v1:' + 'b'.repeat(64)) as never,
                    actorOpaqueId: 'student_actor' as never,
                    actorKind: 'human',
                    recordedAt: now,
                    nodeId: nid as never,
                    attemptId: `att_${nid}` as never,
                    isPostReveal: false,
                    entries: [{ slotId: 'response' as never, payload: recorded }],
                  },
                ],
              },
            ]
          : [],
      };
    }
    const unansweredNodes = Math.max(0, nodeIds.length - submittedNodes - explicitBlankNodes);
    return {
      runId: opts.targetRunId as RunId,
      runCompleted: completed,
      deadlinePassed: false,
      policyRevision: completed ? 2 : 1,
      deadlineRevision: 1,
      ...(opts.effectiveDeadline ? { effectiveDeadline: opts.effectiveDeadline } : {}),
      projectionVersion: {
        restoreIncarnation: 1,
        runSeq,
        policyRevision: completed ? 2 : 1,
        deadlineRevision: 1,
        authContextEpoch: 1,
      },
      progress: {
        totalRequiredNodes: nodeIds.length,
        submittedNodes,
        explicitBlankNodes,
        unansweredNodes,
      },
      ...(completed
        ? {
            summary: {
              summaryBasis: 'objective_only',
              numerator: submittedNodes,
              denominator: nodeIds.length,
              breakdown: {
                objectiveCorrect: submittedNodes,
                selfAuthoredPassed: 0,
                pendingEval: 0,
                postRevealOnly: 0,
                explicitBlank: 0,
                unanswered: unansweredNodes,
              },
            },
          }
        : {}),
      nodes,
    };
  };

  const makeBootstrap = () => ({
    runId: opts.targetRunId,
    namespaceId: 'ns_student',
    principalId: 'stu_1',
    publicItems: nodeIds.map((nid, idx) => ({
      itemId: `item_${nid}`,
      version: '1.0.0',
      kind: 'ownclass.question.fill',
      publicPayload: {
        questionType: 'fill',
        stemMd: `学生端第 ${idx + 1} 题`,
      },
    })),
    spec: {
      specId: `spec_${opts.targetRunId}`,
      version: '1.0.0',
      nodes: nodeIds.map((nid) => ({
        nodeId: nid,
        materialRefs: [],
        slots: [
          {
            slotId: 'response',
            itemRef: { itemId: `item_${nid}`, version: '1.0.0' },
            acceptKinds: ['scalar'],
          },
        ],
      })),
    },
    initialView: makeView(),
  });

  return {
    recordDelivery(nodeId: string, rawEntries?: readonly { readonly payload?: { readonly kind?: string; readonly value?: unknown } }[]) {
      const first = rawEntries?.[0]?.payload;
      if (first?.kind === 'explicit_blank') {
        valuesByNode.set(nodeId, { kind: 'explicit_blank' });
      } else {
        valuesByNode.set(nodeId, { kind: 'scalar', value: typeof first?.value === 'string' ? first.value : '42' });
      }
      runSeq += 1;
      return makeView();
    },
    sealCompleted() {
      completed = true;
      runSeq += 1;
      return makeView();
    },
    makeBootstrap,
    makeView,
  };
}

const ok = (data: unknown) =>
  new Response(JSON.stringify({ ok: true, data }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

function handleSharedKernelAuxFetch(url: string, init?: RequestInit): Response | null {
  if (url.includes('/api/kernel/telemetry')) {
    return Response.json({ ok: true, value: { acceptedCount: 1 } });
  }
  if (url.includes('/answer-drafts/')) {
    if (init?.method === 'PUT') {
      const body = JSON.parse(String(init.body ?? '{}')) as {
        expectedRevision?: number;
        value?: unknown;
      };
      return Response.json({
        ok: true,
        data: { revision: (body.expectedRevision ?? 0) + 1, value: body.value ?? null },
      });
    }
    return Response.json({ ok: true, data: { revision: 0, value: null } });
  }
  if (url.includes('/api/student/ai/attempt-reviews')) {
    return ok({ tasks: [], nextCursor: null });
  }
  if (url.includes('/review-facts')) {
    return ok({ questions: [] });
  }
  if (url.includes('/api/v3/annotations/')) {
    return Response.json({ ok: true, value: { revision: 0, draft: null } });
  }
  return null;
}

beforeEach(() => {
  localStorage.clear();
  resetInkDraftVaultForTest();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  resetInkDraftVaultForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('resolves a public attempt id on real KernelAttemptHost + KernelRunPage, flushes dirty draft via submit_delivery before /submit, and switches read-only in place without unmounting', async () => {
  let submitted = false;
  const order: string[] = [];
  const fakeRun = createFakeRunServer({ targetRunId: runId, nodeIds: ['q_1'] });

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/context')) {
        return ok({
          ...source,
          attemptId,
          runId,
          status: submitted ? 'graded' : 'draft',
          score: submitted ? 100 : null,
          pendingCount: 0,
          answersReleased: true,
          startedAt: now,
          submittedAt: submitted ? now : null,
        });
      }
      if (url.includes(`/api/kernel/runs/${runId}/bootstrap`)) {
        return Response.json({ ok: true, value: fakeRun.makeBootstrap() });
      }
      if (url.endsWith(`/api/kernel/runs/${runId}/commands`) && init?.method === 'POST') {
        const cmd = JSON.parse(String(init.body ?? '{}')) as { kind?: string; nodeId?: string };
        order.push(`${cmd.kind}:${cmd.nodeId}`);
        return Response.json({
          ok: true,
          value: { fact: null, view: fakeRun.recordDelivery(cmd.nodeId ?? 'q_1') },
        });
      }
      if (url.endsWith(`/wrong-practice/${runId}/submit`)) {
        order.push('portal:submit');
        submitted = true;
        return ok({
          attemptId,
          runId,
          attemptNo: 1,
          submittedAt: now,
          feedbackMode: 'after_attempt',
          allowPerQuestionFeedback: true,
          allowedActions: { submit: false, redo: false },
          view: fakeRun.sealCompleted(),
        });
      }
      if (url.includes('/wrong-practice/')) {
        return ok({
          attemptId,
          runId,
          attemptNo: 1,
          submittedAt: submitted ? now : null,
          feedbackMode: 'after_attempt',
          allowPerQuestionFeedback: true,
          allowedActions: { submit: !submitted, redo: false },
          ...(submitted ? { view: fakeRun.makeView() } : {}),
        });
      }
      const shared = handleSharedKernelAuxFetch(url, init);
      if (shared) return shared;
      throw new Error(`Unexpected request: ${url}`);
    }),
  );

  const { container } = render(
    <MemoryRouter initialEntries={[`/s/attempts/${attemptId}`]}>
      <Routes>
        <Route path="/s/attempts/:attemptId" element={<KernelStudentAttemptPage />} />
      </Routes>
    </MemoryRouter>,
  );

  const input = await screen.findByPlaceholderText(/填写(填空|最终)答案/);
  const workspaceNodeBefore = container.querySelector('[data-slot="kernel-attempt-workspace"]');
  expect(workspaceNodeBefore).not.toBeNull();

  // 学生输入答案（尚未单题提交）后直接点击底栏「交卷」
  fireEvent.change(input, { target: { value: '42' } });
  fireEvent.click(screen.getByRole('button', { name: '交卷' }));

  await waitFor(() => {
    expect(order).toEqual(['submit_delivery:q_1', 'portal:submit']);
  });
  await waitFor(() => {
    expect(screen.queryByRole('button', { name: '交卷' })).toBeNull();
  });
  const workspaceNodeAfter = container.querySelector('[data-slot="kernel-attempt-workspace"]');
  expect(workspaceNodeAfter).toBe(workspaceNodeBefore);
});

it('F-01 & F-02: keeps submit button enabled during slow background refresh, aborts stale GET on submit, and preserves in-place read-only workspace if network drops afterwards', async () => {
  let refreshCalls = 0;
  let slowRefreshSignal: AbortSignal | undefined;
  let networkDownAfterSubmit = false;
  const fakeRun = createFakeRunServer({
    targetRunId: runId,
    nodeIds: ['q_1'],
    answeredNodeIds: ['q_1'],
  });

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (networkDownAfterSubmit) {
        throw new Error('模拟交卷落库后的二次断网');
      }
      if (url.includes('/context')) {
        return ok({
          ...source,
          attemptId,
          runId,
          status: 'draft',
          score: null,
          pendingCount: 0,
          answersReleased: false,
          startedAt: now,
          submittedAt: null,
        });
      }
      if (url.includes(`/api/kernel/runs/${runId}/bootstrap`)) {
        return Response.json({ ok: true, value: fakeRun.makeBootstrap() });
      }
      if (url.endsWith(`/api/kernel/runs/${runId}/commands`) && init?.method === 'POST') {
        return Response.json({ ok: true, value: { fact: null, view: fakeRun.recordDelivery('q_1') } });
      }
      if (url.endsWith(`/wrong-practice/${runId}`) && (!init?.method || init.method === 'GET')) {
        refreshCalls += 1;
        if (refreshCalls === 1) {
          return ok({
            attemptId,
            runId,
            attemptNo: 1,
            submittedAt: null,
            feedbackMode: 'per_question',
            allowPerQuestionFeedback: true,
            allowedActions: { submit: true, redo: false },
          });
        }
        slowRefreshSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Stale refresh aborted', 'AbortError'));
          });
        });
      }
      if (url.endsWith(`/wrong-practice/${runId}/submit`)) {
        expect(init?.signal?.aborted).toBe(false);
        networkDownAfterSubmit = true;
        return ok({
          attemptId,
          runId,
          attemptNo: 1,
          submittedAt: now,
          feedbackMode: 'per_question',
          allowPerQuestionFeedback: true,
          allowedActions: { submit: false, redo: false },
          view: fakeRun.sealCompleted(),
        });
      }
      const shared = handleSharedKernelAuxFetch(url, init);
      if (shared) return shared;
      throw new Error(`Unexpected request: ${url}`);
    }),
  );

  const { container } = render(
    <MemoryRouter initialEntries={[`/s/attempts/${attemptId}`]}>
      <Routes>
        <Route path="/s/attempts/:attemptId" element={<KernelStudentAttemptPage />} />
      </Routes>
    </MemoryRouter>,
  );

  const input = await screen.findByPlaceholderText(/填写(填空|最终)答案/);
  const workspaceBefore = container.querySelector('[data-slot="kernel-attempt-workspace"]');

  // 单题提交触发宿主慢速后台 GET 刷新
  fireEvent.change(input, { target: { value: '88' } });
  fireEvent.click(screen.getByRole('button', { name: /^(提交本题|保存修改)$/ }));
  await waitFor(() => expect(refreshCalls).toBe(2));

  expect(screen.queryByRole('button', { name: '正在交卷…' })).toBeNull();
  expect(screen.getByRole('button', { name: '交卷' })).toBeEnabled();

  fireEvent.click(screen.getByRole('button', { name: '交卷' }));
  expect(slowRefreshSignal?.aborted).toBe(true);

  await waitFor(() => {
    expect(screen.queryByRole('button', { name: '交卷' })).toBeNull();
  });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(container.querySelector('[data-slot="kernel-attempt-workspace"]')).toBe(workspaceBefore);
});

it('F-05: aborts whole-attempt /submit when pre-submit submit_delivery hits gateway 503 HTML error, then succeeds cleanly once gateway recovers', async () => {
  let submitPostCount = 0;
  let gatewayDown = true;
  const fakeRun = createFakeRunServer({ targetRunId: runId, nodeIds: ['q_1'] });

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/context')) {
        return ok({
          ...source,
          attemptId,
          runId,
          status: 'draft',
          score: null,
          pendingCount: 0,
          answersReleased: false,
          startedAt: now,
          submittedAt: null,
        });
      }
      if (url.includes(`/api/kernel/runs/${runId}/bootstrap`)) {
        return Response.json({ ok: true, value: fakeRun.makeBootstrap() });
      }
      if (url.endsWith(`/api/kernel/runs/${runId}/commands`) && init?.method === 'POST') {
        if (gatewayDown) {
          return new Response('<html><body>503 Service Temporarily Unavailable</body></html>', {
            status: 503,
            headers: { 'content-type': 'text/html' },
          });
        }
        return Response.json({
          ok: true,
          value: { fact: null, view: fakeRun.recordDelivery('q_1') },
        });
      }
      if (url.endsWith(`/wrong-practice/${runId}`)) {
        return ok({
          attemptId,
          runId,
          attemptNo: 1,
          submittedAt: null,
          feedbackMode: 'after_attempt',
          allowPerQuestionFeedback: true,
          allowedActions: { submit: true, redo: false },
        });
      }
      if (url.endsWith(`/wrong-practice/${runId}/submit`)) {
        submitPostCount += 1;
        return ok({
          attemptId,
          runId,
          attemptNo: 1,
          submittedAt: now,
          feedbackMode: 'after_attempt',
          allowPerQuestionFeedback: true,
          allowedActions: { submit: false, redo: false },
          view: fakeRun.sealCompleted(),
        });
      }
      const shared = handleSharedKernelAuxFetch(url, init);
      if (shared) return shared;
      throw new Error(`Unexpected request: ${url}`);
    }),
  );

  render(
    <MemoryRouter initialEntries={[`/s/attempts/${attemptId}`]}>
      <Routes>
        <Route path="/s/attempts/:attemptId" element={<KernelStudentAttemptPage />} />
      </Routes>
    </MemoryRouter>,
  );

  const input = await screen.findByPlaceholderText(/填写(填空|最终)答案/);
  fireEvent.change(input, { target: { value: '99' } });

  // 第一次点击交卷：网关 503 导致草稿刷盘失败 -> 严禁调用 /submit
  fireEvent.click(screen.getByRole('button', { name: '交卷' }));
  await waitFor(() => {
    expect(screen.getByRole('button', { name: '交卷' })).toBeEnabled();
  });
  expect(submitPostCount).toBe(0);

  // 网关恢复后再次点击交卷：先重放草稿 submit_delivery，再调 /submit 收卷
  gatewayDown = false;
  fireEvent.click(screen.getByRole('button', { name: '交卷' }));
  await waitFor(() => expect(submitPostCount).toBe(1));
  await waitFor(() => expect(screen.queryByRole('button', { name: '交卷' })).toBeNull());
});

it('F-02 & F-05 across Assignment and Course shells on /s: guards unanswered required questions on manual submit, submits in place without remounting, and remounts on new redo runId', async () => {
  let asgnSubmitted = false;
  const courseStarts: string[] = [];
  const order: string[] = [];
  const asgnRunA = createFakeRunServer({
    targetRunId: 'run_asgn_a',
    nodeIds: ['q_1', 'q_2'],
  });
  const asgnRunB = createFakeRunServer({
    targetRunId: 'run_asgn_b',
    nodeIds: ['q_1'],
  });
  const courseRunA = createFakeRunServer({
    targetRunId: 'run_course_a',
    nodeIds: ['q_1'],
    answeredNodeIds: ['q_1'],
  });

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/api/student/assignments/${assignmentId}/session`)) {
        return ok({
          title: '函数作业',
          allowedFeedbackModes: ['after_attempt', 'per_question'],
          attempt: {
            attemptId,
            runId: 'run_asgn_a',
            attemptNo: 1,
            submittedAt: asgnSubmitted ? now : null,
            feedbackMode: 'after_attempt',
            allowPerQuestionFeedback: true,
            allowedActions: { submit: !asgnSubmitted, redo: asgnSubmitted },
          },
        });
      }
      if (url.includes('/api/kernel/runs/run_asgn_a/bootstrap')) {
        return Response.json({ ok: true, value: asgnRunA.makeBootstrap() });
      }
      if (url.endsWith('/api/kernel/runs/run_asgn_a/commands') && init?.method === 'POST') {
        const cmd = JSON.parse(String(init.body ?? '{}')) as {
          kind?: string;
          nodeId?: string;
          entries?: readonly { readonly payload?: { readonly kind?: string; readonly value?: unknown } }[];
        };
        const payloadKind = cmd.entries?.[0]?.payload?.kind ?? 'scalar';
        order.push(`${cmd.kind}:${cmd.nodeId}:${payloadKind}`);
        return Response.json({
          ok: true,
          value: { fact: null, view: asgnRunA.recordDelivery(cmd.nodeId ?? 'q_1', cmd.entries) },
        });
      }
      if (url.endsWith(`/api/student/assignments/${assignmentId}/submit`)) {
        order.push('asgn:submit');
        asgnSubmitted = true;
        return ok({
          attemptId,
          runId: 'run_asgn_a',
          attemptNo: 1,
          submittedAt: now,
          feedbackMode: 'after_attempt',
          allowPerQuestionFeedback: true,
          allowedActions: { submit: false, redo: true },
          view: asgnRunA.sealCompleted(),
        });
      }
      if (url.endsWith(`/api/student/assignments/${assignmentId}/attempt`)) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { redo?: boolean };
        expect(body.redo).toBe(true);
        return ok({
          attemptId: '44444444-4444-4444-8444-444444444444',
          runId: 'run_asgn_b',
          attemptNo: 2,
          submittedAt: null,
          feedbackMode: 'per_question',
          allowPerQuestionFeedback: true,
          allowedActions: { submit: true, redo: false },
        });
      }
      if (url.includes('/api/kernel/runs/run_asgn_b/bootstrap')) {
        return Response.json({ ok: true, value: asgnRunB.makeBootstrap() });
      }
      if (url.endsWith(`/api/student/courses/${courseId}/units/unit_1/attempt`)) {
        courseStarts.push(init?.method ?? 'GET');
        return ok({
          attemptId,
          runId: 'run_course_a',
          attemptNo: 1,
          submittedAt: null,
          feedbackMode: 'per_question',
          allowPerQuestionFeedback: true,
          allowedActions: { submit: true, redo: false },
        });
      }
      if (url.includes('/api/kernel/runs/run_course_a/bootstrap')) {
        return Response.json({ ok: true, value: courseRunA.makeBootstrap() });
      }
      if (url.endsWith(`/api/student/courses/${courseId}/units/unit_1/submit`)) {
        return ok({
          attemptId,
          runId: 'run_course_a',
          attemptNo: 1,
          submittedAt: now,
          feedbackMode: 'per_question',
          allowPerQuestionFeedback: true,
          allowedActions: { submit: false, redo: true },
          view: courseRunA.sealCompleted(),
        });
      }
      const shared = handleSharedKernelAuxFetch(url, init);
      if (shared) return shared;
      throw new Error(`Unexpected request: ${url}`);
    }),
  );

  const asgnRender = render(
    <MemoryRouter initialEntries={[`/s/assignments/${assignmentId}`]}>
      <Routes>
        <Route path="/s/assignments/:id" element={<KernelStudentAssignmentAttemptPage />} />
      </Routes>
    </MemoryRouter>,
  );

  const inputs = await screen.findAllByPlaceholderText(/填写(填空|最终)答案/);
  const workspaceBefore = asgnRender.container.querySelector('[data-slot="kernel-attempt-workspace"]');
  expect(workspaceBefore).not.toBeNull();

  // 仅填写第 1 题草稿，保留第 2 题未答 -> 点击交卷：先刷第 1 题 submit_delivery，再弹出「还有 1 道题未作答。」确认弹窗
  fireEvent.change(inputs[0]!, { target: { value: '12' } });
  fireEvent.click(screen.getByRole('button', { name: '交卷' }));

  const confirmDialog = await screen.findByRole('dialog', { name: '交卷前请确认' });
  expect(confirmDialog).toHaveTextContent('还有 1 道题未作答。');
  expect(order).toEqual(['submit_delivery:q_1:scalar']);

  fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认交卷' }));
  await waitFor(() => expect(order).toEqual(['submit_delivery:q_1:scalar', 'submit_delivery:q_2:explicit_blank', 'asgn:submit']));
  await waitFor(() => expect(screen.queryByRole('button', { name: '交卷' })).toBeNull());
  expect(asgnRender.container.querySelector('[data-slot="kernel-attempt-workspace"]')).toBe(workspaceBefore);

  // 进入重做选择 -> 取消回到原卷 -> 确认重做切换至新 run_asgn_b（此时才挂载新工作区实例）
  fireEvent.click((await screen.findAllByRole('button', { name: '再做一次' }))[0]!);
  fireEvent.click(await screen.findByRole('button', { name: '取消' }));
  await waitFor(() => {
    expect(asgnRender.container.querySelector('[data-slot="kernel-attempt-workspace"]')).not.toBeNull();
    expect(screen.getAllByRole('button', { name: '再做一次' }).length).toBeGreaterThan(0);
  });

  fireEvent.click(screen.getAllByRole('button', { name: '再做一次' })[0]!);
  fireEvent.click(await screen.findByRole('button', { name: '开始作答' }));

  await waitFor(() => {
    expect(screen.getByRole('button', { name: '交卷' })).toBeEnabled();
  });
  const workspaceRedo = asgnRender.container.querySelector('[data-slot="kernel-attempt-workspace"]');
  expect(workspaceRedo).not.toBeNull();
  expect(workspaceRedo).not.toBe(workspaceBefore);
  asgnRender.unmount();

  // Course shell 原地交卷不卸载验证
  const courseRender = render(
    <MemoryRouter initialEntries={[`/s/courses/${courseId}/units/unit_1`]}>
      <Routes>
        <Route path="/s/courses/:id/units/:unitId" element={<KernelStudentCourseUnitRunPage />} />
      </Routes>
    </MemoryRouter>,
  );
  const courseStart = await screen.findByRole('button', { name: '开始作答' });
  expect(courseStarts).toEqual([]);
  fireEvent.click(courseStart);
  const courseSubmit = await screen.findByRole('button', { name: '交卷' });
  expect(courseStarts).toEqual(['POST']);
  const courseWorkspaceBefore = courseRender.container.querySelector('[data-slot="kernel-attempt-workspace"]');
  fireEvent.click(courseSubmit);
  await waitFor(() => expect(screen.queryByRole('button', { name: '交卷' })).toBeNull());
  expect(courseRender.container.querySelector('[data-slot="kernel-attempt-workspace"]')).toBe(
    courseWorkspaceBefore,
  );
});
