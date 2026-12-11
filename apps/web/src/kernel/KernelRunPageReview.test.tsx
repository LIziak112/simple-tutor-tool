import type { NodeId, ProjectedNodeView, ProjectedView, RunId } from '@learning-kernel/core';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetInkDraftVaultForTest } from './ink-vault/ink-draft-vault.js';
import { KernelRunPage } from './KernelRunPage.js';

vi.mock('./KernelAttemptReviewPanel.js', () => ({
  KernelAttemptReviewPanel: (props: { attemptId: string; ownerKey: string; released: boolean }) => (
    <p>{`Review:${props.attemptId}:${props.ownerKey}:${props.released}`}</p>
  ),
}));

const RUN_ID = 'run_test' as RunId;
const ATTEMPT_ID = '11111111-1111-4111-8111-111111111111';

function buildRealBootstrap(withSummary: boolean): unknown {
  const openNode: ProjectedNodeView = {
    nodeId: 'q_1' as ProjectedNodeView['nodeId'],
    active: true,
    unlocked: true,
    completed: withSummary,
    hasPendingEval: false,
    attemptCount: withSummary ? 1 : 0,
    canStartNewAttempt: !withSummary,
    allowedCommands: withSummary ? [] : ['submit_delivery'],
    attempts: [],
  };

  const initialView: ProjectedView = {
    runId: RUN_ID,
    runCompleted: withSummary,
    deadlinePassed: false,
    policyRevision: withSummary ? 2 : 1,
    deadlineRevision: 1,
    projectionVersion: {
      restoreIncarnation: 1,
      runSeq: 1,
      policyRevision: withSummary ? 2 : 1,
      deadlineRevision: 1,
      authContextEpoch: 1,
    },
    ...(withSummary
      ? {
          summary: {
            summaryBasis: 'objective_only',
            numerator: 1,
            denominator: 1,
            breakdown: {
              objectiveCorrect: 1,
              selfAuthoredPassed: 0,
              pendingEval: 0,
              postRevealOnly: 0,
              explicitBlank: 0,
              unanswered: 0,
            },
          },
        }
      : {}),
    nodes: { ['q_1' as NodeId]: openNode },
  };

  return {
    runId: RUN_ID,
    namespaceId: 'namespace',
    principalId: 'student',
    publicItems: [
      {
        itemId: 'item_q_1',
        version: '1.0.0',
        kind: 'ownclass.question.fill',
        publicPayload: { questionType: 'fill', stemMd: '求 $1+1$' },
      },
    ],
    spec: {
      specId: 'review_spec',
      version: '1.0.0',
      nodes: [
        {
          nodeId: 'q_1',
          materialRefs: [],
          slots: [
            {
              slotId: 'response',
              itemRef: { itemId: 'item_q_1', version: '1.0.0' },
              acceptKinds: ['scalar'],
            },
          ],
        },
      ],
    },
    initialView,
  };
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

function stubReviewFetch(opts: {
  readonly summary: boolean;
  readonly shouldFailBootstrap?: () => boolean;
  readonly onBootstrap?: () => void;
}) {
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes(`/api/kernel/runs/${RUN_ID}/bootstrap`)) {
        opts.onBootstrap?.();
        if (opts.shouldFailBootstrap?.()) {
          throw new Error('静默补拉复盘断网');
        }
        return Response.json({ ok: true, value: buildRealBootstrap(opts.summary) });
      }
      if (url.endsWith(`/api/kernel/runs/${RUN_ID}/commands`) && init?.method === 'POST') {
        const releasedView: ProjectedView = {
          runId: RUN_ID,
          runCompleted: true,
          deadlinePassed: false,
          policyRevision: 2,
          deadlineRevision: 1,
          projectionVersion: {
            restoreIncarnation: 1,
            runSeq: 2,
            policyRevision: 2,
            deadlineRevision: 1,
            authContextEpoch: 1,
          },
          summary: {
            summaryBasis: 'objective_only',
            numerator: 1,
            denominator: 1,
            breakdown: {
              objectiveCorrect: 1,
              selfAuthoredPassed: 0,
              pendingEval: 0,
              postRevealOnly: 0,
              explicitBlank: 0,
              unanswered: 0,
            },
          },
          nodes: {},
        };
        return Response.json({ ok: true, value: { fact: null, view: releasedView } });
      }
      if (url.includes('/answer-drafts/')) {
        if (init?.method === 'PUT') {
          const parsed = JSON.parse(String(init.body ?? '{}')) as {
            expectedRevision?: number;
            value?: unknown;
          };
          return Response.json({
            ok: true,
            data: { revision: (parsed.expectedRevision ?? 0) + 1, value: parsed.value ?? null },
          });
        }
        return Response.json({ ok: true, data: { revision: 0, value: null } });
      }
      if (url.includes('/api/kernel/telemetry')) {
        return Response.json({ ok: true, value: { acceptedCount: 1 } });
      }
      if (url.includes('/context')) {
        return Response.json({
          ok: true,
          data: {
            sourceType: 'wrong',
            courseId: null,
            courseName: null,
            assignmentId: null,
            assignmentTitle: null,
            unitId: null,
            unitTitle: null,
            attemptNo: 1,
            attemptId: ATTEMPT_ID,
            runId: RUN_ID,
            status: 'graded',
            score: 100,
            pendingCount: 0,
            answersReleased: opts.summary,
            startedAt: '2026-12-01T00:00:00.000Z',
            submittedAt: '2026-12-01T00:05:00.000Z',
            questionFacts: [],
          },
        });
      }
      if (url.includes('/review-facts')) {
        return Response.json({ ok: true, data: { questions: [] } });
      }
      if (url.includes('/api/v3/annotations/')) {
        return Response.json({ ok: true, value: { revision: 0, draft: null } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }),
  );
}

it('mounts real KernelAttemptWorkspace and formal review on a submitted attempt with authenticated identity and projected release', async () => {
  stubReviewFetch({ summary: true });
  const { container } = render(
    <MemoryRouter>
      <KernelRunPage portal="student" runIdOverride={RUN_ID} readOnly reviewAttemptId={ATTEMPT_ID} />
    </MemoryRouter>,
  );
  expect(
    await screen.findByText(`Review:${ATTEMPT_ID}:namespace:student:true`),
  ).toBeInTheDocument();
  expect(container.querySelector('[data-slot="kernel-attempt-workspace"]')).not.toBeNull();
});

it('does not offer a released review while the server projection is still withheld', async () => {
  stubReviewFetch({ summary: false });
  render(
    <MemoryRouter>
      <KernelRunPage portal="student" runIdOverride={RUN_ID} readOnly reviewAttemptId={ATTEMPT_ID} />
    </MemoryRouter>,
  );
  expect(
    await screen.findByText(`Review:${ATTEMPT_ID}:namespace:student:false`),
  ).toBeInTheDocument();
});

it('F-02: dynamically unlocks released review from real KernelAttemptWorkspace command projection and keeps ready workspace when silent readOnly bootstrap refresh fails', async () => {
  let bootstrapCalls = 0;
  let failNextBootstrap = false;
  stubReviewFetch({
    summary: false,
    onBootstrap: () => {
      bootstrapCalls += 1;
    },
    shouldFailBootstrap: () => failNextBootstrap,
  });

  const { container, rerender } = render(
    <MemoryRouter>
      <KernelRunPage
        portal="student"
        runIdOverride={RUN_ID}
        readOnly={false}
        feedbackMode="per_question"
        reviewAttemptId={ATTEMPT_ID}
      />
    </MemoryRouter>,
  );

  const input = await screen.findByPlaceholderText(/填写(填空|最终)答案/);
  const workspaceBefore = container.querySelector('[data-slot="kernel-attempt-workspace"]');
  expect(workspaceBefore).not.toBeNull();
  expect(bootstrapCalls).toBe(1);

  // 真实组件树中提交本题 -> 触发 onActiveViewChange 携带含 summary 的新投影
  fireEvent.change(input, { target: { value: '2' } });
  fireEvent.click(screen.getByRole('button', { name: /^(提交本题|保存修改)$/ }));

  failNextBootstrap = true;
  rerender(
    <MemoryRouter>
      <KernelRunPage
        portal="student"
        runIdOverride={RUN_ID}
        readOnly
        feedbackMode="per_question"
        reviewAttemptId={ATTEMPT_ID}
      />
    </MemoryRouter>,
  );

  await waitFor(() => expect(bootstrapCalls).toBe(2));
  expect(container.querySelector('[data-slot="kernel-attempt-workspace"]')).toBe(workspaceBefore);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(await screen.findByText(`Review:${ATTEMPT_ID}:namespace:student:true`)).toBeInTheDocument();
});
