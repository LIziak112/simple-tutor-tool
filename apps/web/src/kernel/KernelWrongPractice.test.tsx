import type { ProjectedView, RunId } from '@learning-kernel/core';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import type { KernelWorkspaceDraftBridge } from './KernelAttemptWorkspace.js';
import { KernelStudentAssignmentAttemptPage } from './KernelAssignmentPage.js';
import { KernelStudentCourseUnitRunPage } from './KernelMigratedPages.js';
import { KernelStudentAttemptPage } from './KernelStudentAttemptPage.js';

const harness = vi.hoisted(() => ({
  mounts: 0,
  unmounts: 0,
  latestBridgeSetter: null as ((bridge: KernelWorkspaceDraftBridge | null) => void) | null,
}));

vi.mock('./KernelRunPage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./KernelRunPage.js')>();
  return {
    ...actual,
    KernelRunPage: (props: {
      runIdOverride?: string;
      onCommandComplete?: () => void;
      readOnly?: boolean;
      reviewAttemptId?: string;
      latestServerView?: ProjectedView;
      onDraftBridgeChange?: (bridge: KernelWorkspaceDraftBridge | null) => void;
      onSubmitAttempt?: () => Promise<void>;
      onRedoAttempt?: () => void;
    }) => {
      useLayoutEffect(() => {
        harness.mounts += 1;
        return () => {
          harness.unmounts += 1;
        };
      }, []);
      useLayoutEffect(() => {
        harness.latestBridgeSetter = props.onDraftBridgeChange ?? null;
      }, [props.onDraftBridgeChange]);
      return (
        <div>
          <p>{`run:${props.runIdOverride}:readonly:${props.readOnly}:review:${props.reviewAttemptId}:hasView:${Boolean(props.latestServerView)}`}</p>
          <button type="button" onClick={props.onCommandComplete}>
            完成一道题
          </button>
          {props.readOnly ? <span>已交卷</span> : null}
          {!props.readOnly && props.onSubmitAttempt ? (
            <button
              type="button"
              onClick={() => {
                void props.onSubmitAttempt?.();
              }}
            >
              交卷
            </button>
          ) : null}
          {props.readOnly && props.onRedoAttempt ? (
            <button type="button" onClick={props.onRedoAttempt}>
              再做一次
            </button>
          ) : null}
        </div>
      );
    },
  };
});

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

function makeProjectedView(targetRunId: string, completed = true): ProjectedView {
  return {
    runId: targetRunId as RunId,
    runCompleted: completed,
    deadlinePassed: false,
    policyRevision: 2,
    deadlineRevision: 1,
    summary: { summaryBasis: 'objective_only', numerator: 1, denominator: 1, breakdown: { objectiveCorrect: 1, selfAuthoredPassed: 0, pendingEval: 0, postRevealOnly: 0, explicitBlank: 0, unanswered: 0 } },
    nodes: {},
  };
}

const ok = (data: unknown) =>
  new Response(JSON.stringify({ ok: true, data }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

afterEach(() => {
  cleanup();
  harness.mounts = 0;
  harness.unmounts = 0;
  harness.latestBridgeSetter = null;
  vi.unstubAllGlobals();
});

it('resolves a public attempt id and delegates unified whole-attempt submit before switching read-only in place', async () => {
  let ready = false;
  let submitted = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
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
      if (url.endsWith('/submit')) submitted = true;
      if (url.includes('/wrong-practice/')) {
        return ok({
          attemptId,
          runId,
          attemptNo: 1,
          submittedAt: submitted ? now : null,
          feedbackMode: 'after_attempt',
          allowPerQuestionFeedback: true,
          allowedActions: { submit: ready && !submitted, redo: false },
          ...(submitted ? { view: makeProjectedView(runId) } : {}),
        });
      }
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
  expect(await screen.findByRole('button', { name: '交卷' })).toBeEnabled();
  expect(harness.mounts).toBe(1);
  ready = true;
  fireEvent.click(screen.getByRole('button', { name: '完成一道题' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '交卷' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: '交卷' }));
  await screen.findByText('已交卷');
  expect(screen.getByText(`run:${runId}:readonly:true:review:${attemptId}:hasView:true`)).toBeInTheDocument();
  expect(harness.mounts).toBe(1);
  expect(harness.unmounts).toBe(0);
});

it('F-01 & F-02: keeps submit button enabled without fake submitting text during slow background refresh, aborts stale GET on submit, and preserves in-place read-only view if network drops afterwards', async () => {
  let refreshCalls = 0;
  let slowRefreshSignal: AbortSignal | undefined;
  let networkDownAfterSubmit = false;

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
      if (url.endsWith(`/wrong-practice/${runId}`) && (!init?.method || init.method === 'GET')) {
        refreshCalls += 1;
        if (refreshCalls === 1) {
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
          feedbackMode: 'after_attempt',
          allowPerQuestionFeedback: true,
          allowedActions: { submit: false, redo: false },
          view: makeProjectedView(runId),
        });
      }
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

  const submitBtn = await screen.findByRole('button', { name: '交卷' });
  expect(submitBtn).toBeEnabled();

  // Trigger a slow background GET refresh
  fireEvent.click(screen.getByRole('button', { name: '完成一道题' }));
  await waitFor(() => expect(refreshCalls).toBe(2));

  // Button must stay enabled and keep text '交卷' while background refresh is in flight
  expect(screen.queryByRole('button', { name: '正在交卷…' })).toBeNull();
  expect(screen.getByRole('button', { name: '交卷' })).toBeEnabled();

  // Clicking submit immediately aborts the stale refresh GET without aborting the submit POST
  fireEvent.click(screen.getByRole('button', { name: '交卷' }));
  expect(slowRefreshSignal?.aborted).toBe(true);

  await screen.findByText('已交卷');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText(`run:${runId}:readonly:true:review:${attemptId}:hasView:true`)).toBeInTheDocument();
  expect(harness.mounts).toBe(1);
});

it('F-05: flushes dirty drafts via draftBridge before sealing, and aborts sealing if any node flush fails', async () => {
  let submitPostCount = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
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
      if (url.endsWith(`/wrong-practice/${runId}`)) {
        return ok({
          attemptId,
          runId,
          attemptNo: 1,
          submittedAt: null,
          feedbackMode: 'after_attempt',
          allowPerQuestionFeedback: true,
          allowedActions: { submit: false, redo: false },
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
          view: makeProjectedView(runId),
        });
      }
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

  const submitBtn = await screen.findByRole('button', { name: '交卷' });
  expect(submitBtn).toBeEnabled();

  // First attempt: flushUnsubmittedDrafts fails -> must abort whole-run submit POST
  const failingFlush = vi.fn(async () => false);
  act(() => {
    harness.latestBridgeSetter?.({
      hasUnsubmittedDraftChanges: true,
      canSatisfyAllRequiredOnFlush: true,
      flushUnsubmittedDrafts: failingFlush,
    });
  });

  fireEvent.click(submitBtn);
  await waitFor(() => expect(failingFlush).toHaveBeenCalledTimes(1));
  expect(submitPostCount).toBe(0);
  expect(screen.queryByText('已交卷')).toBeNull();
  expect(screen.getByRole('button', { name: '交卷' })).toBeEnabled();

  // Second attempt: flushUnsubmittedDrafts succeeds -> proceeds to POST /submit and switches read-only in place
  const succeedingFlush = vi.fn(async () => true);
  act(() => {
    harness.latestBridgeSetter?.({
      hasUnsubmittedDraftChanges: true,
      canSatisfyAllRequiredOnFlush: true,
      flushUnsubmittedDrafts: succeedingFlush,
    });
  });

  fireEvent.click(screen.getByRole('button', { name: '交卷' }));
  await screen.findByText('已交卷');
  expect(succeedingFlush).toHaveBeenCalledTimes(1);
  expect(submitPostCount).toBe(1);
  expect(harness.mounts).toBe(1);
});

it('F-02 & F-05 across Assignment (5-state union) and Course shells: flushes dirty drafts, submits in place without remounting, and only remounts on new redo runId', async () => {
  let asgnSubmitted = false;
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
            allowedActions: { submit: false, redo: asgnSubmitted },
          },
        });
      }
      if (url.endsWith(`/api/student/assignments/${assignmentId}/submit`)) {
        asgnSubmitted = true;
        return ok({
          attemptId,
          runId: 'run_asgn_a',
          attemptNo: 1,
          submittedAt: now,
          feedbackMode: 'after_attempt',
          allowPerQuestionFeedback: true,
          allowedActions: { submit: false, redo: true },
          view: makeProjectedView('run_asgn_a'),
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
          allowedActions: { submit: false, redo: false },
        });
      }
      if (url.endsWith(`/api/student/courses/${courseId}/units/unit_1/attempt`)) {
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
      if (url.endsWith(`/api/student/courses/${courseId}/units/unit_1/submit`)) {
        return ok({
          attemptId,
          runId: 'run_course_a',
          attemptNo: 1,
          submittedAt: now,
          feedbackMode: 'per_question',
          allowPerQuestionFeedback: true,
          allowedActions: { submit: false, redo: true },
          view: makeProjectedView('run_course_a'),
        });
      }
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

  expect(await screen.findByRole('button', { name: '交卷' })).toBeEnabled();
  expect(harness.mounts).toBe(1);

  const asgnFlush = vi.fn(async () => true);
  act(() => {
    harness.latestBridgeSetter?.({
      hasUnsubmittedDraftChanges: true,
      canSatisfyAllRequiredOnFlush: true,
      flushUnsubmittedDrafts: asgnFlush,
    });
  });
  fireEvent.click(await screen.findByRole('button', { name: '交卷' }));
  await screen.findByText('已交卷');
  expect(asgnFlush).toHaveBeenCalledTimes(1);
  // In-place submit: zero remount!
  expect(harness.mounts).toBe(1);
  expect(screen.getByText(`run:run_asgn_a:readonly:true:review:${attemptId}:hasView:true`)).toBeInTheDocument();

  // Enter choosing_redo, cancel back to active_run, then confirm redo -> new runId mounts cleanly
  fireEvent.click(screen.getByRole('button', { name: '再做一次' }));
  fireEvent.click(await screen.findByRole('button', { name: '取消' }));
  expect(await screen.findByText('已交卷')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '再做一次' }));
  fireEvent.click(await screen.findByRole('button', { name: '开始作答' }));
  expect(await screen.findByText(/run:run_asgn_b:readonly:false/)).toBeInTheDocument();
  asgnRender.unmount();

  // Course shell in-place submit check
  harness.mounts = 0;
  render(
    <MemoryRouter initialEntries={[`/s/courses/${courseId}/units/unit_1`]}>
      <Routes>
        <Route path="/s/courses/:id/units/:unitId" element={<KernelStudentCourseUnitRunPage />} />
      </Routes>
    </MemoryRouter>,
  );
  const courseSubmit = await screen.findByRole('button', { name: '交卷' });
  expect(harness.mounts).toBe(1);
  fireEvent.click(courseSubmit);
  await screen.findByText('已交卷');
  expect(harness.mounts).toBe(1);
  expect(screen.getByText(`run:run_course_a:readonly:true:review:${attemptId}:hasView:true`)).toBeInTheDocument();
});
