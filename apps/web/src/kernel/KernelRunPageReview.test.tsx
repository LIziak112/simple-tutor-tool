import type { ProjectedView, RunId } from '@learning-kernel/core';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { KernelRunPage } from './KernelRunPage';

const fixture = vi.hoisted(() => ({
  summary: true,
  bootstrapCalls: 0,
  failNextBootstrap: false,
  onActiveViewChange: null as ((view: ProjectedView) => void) | null,
}));

vi.mock('@ownclass/web-sdk', () => ({
  OwnClassKernelClient: class {
    async getBootstrap() {
      fixture.bootstrapCalls += 1;
      if (fixture.failNextBootstrap) {
        throw new Error('静默补拉复盘断网');
      }
      return {
        ok: true,
        value: {
          runId: 'run_test',
          namespaceId: 'namespace',
          principalId: 'student',
          publicItems: [],
          spec: { nodes: [] },
          initialView: {
            ...(fixture.summary ? { summary: { numerator: 1, denominator: 1 } } : {}),
          },
        },
      };
    }
  },
}));

vi.mock('./KernelAttemptWorkspace.js', () => ({
  KernelAttemptWorkspace: (props: { onActiveViewChange?: (view: ProjectedView) => void }) => {
    fixture.onActiveViewChange = props.onActiveViewChange ?? null;
    return <p>Workspace</p>;
  },
}));

vi.mock('./KernelTeacherGradingWorkspace.js', () => ({
  KernelTeacherGradingWorkspace: () => <p>Teacher workspace</p>,
}));

vi.mock('./KernelAttemptReviewPanel.js', () => ({
  KernelAttemptReviewPanel: (props: { attemptId: string; ownerKey: string; released: boolean }) => (
    <p>{`Review:${props.attemptId}:${props.ownerKey}:${props.released}`}</p>
  ),
}));

afterEach(() => {
  cleanup();
  fixture.summary = true;
  fixture.bootstrapCalls = 0;
  fixture.failNextBootstrap = false;
  fixture.onActiveViewChange = null;
});

it('mounts the formal review on a submitted attempt with authenticated identity and projected release', async () => {
  fixture.summary = true;
  render(
    <MemoryRouter>
      <KernelRunPage portal="student" runIdOverride="run_test" readOnly reviewAttemptId="11111111-1111-4111-8111-111111111111" />
    </MemoryRouter>,
  );
  expect(await screen.findByText('Review:11111111-1111-4111-8111-111111111111:namespace:student:true')).toBeInTheDocument();
});

it('does not offer a released review while the server projection is still withheld', async () => {
  fixture.summary = false;
  render(
    <MemoryRouter>
      <KernelRunPage portal="student" runIdOverride="run_test" readOnly reviewAttemptId="11111111-1111-4111-8111-111111111111" />
    </MemoryRouter>,
  );
  expect(await screen.findByText('Review:11111111-1111-4111-8111-111111111111:namespace:student:false')).toBeInTheDocument();
});

it('F-02: dynamically unlocks released review from runtime onActiveViewChange projection and keeps ready workspace when silent readOnly bootstrap refresh fails', async () => {
  fixture.summary = false;
  const attemptId = '11111111-1111-4111-8111-111111111111';
  const { rerender } = render(
    <MemoryRouter>
      <KernelRunPage portal="student" runIdOverride="run_test" readOnly={false} reviewAttemptId={attemptId} />
    </MemoryRouter>,
  );

  expect(await screen.findByText('Workspace')).toBeInTheDocument();
  expect(fixture.bootstrapCalls).toBe(1);

  // Runtime push of new view containing summary + transition readOnly false -> true while network drops
  fixture.failNextBootstrap = true;
  act(() => {
    fixture.onActiveViewChange?.({
      runId: 'run_test' as RunId,
      runCompleted: true,
      deadlinePassed: false,
      policyRevision: 2,
      deadlineRevision: 1,
      summary: { summaryBasis: 'objective_only', numerator: 1, denominator: 1, breakdown: { objectiveCorrect: 1, selfAuthoredPassed: 0, pendingEval: 0, postRevealOnly: 0, explicitBlank: 0, unanswered: 0 } },
    });
  });

  rerender(
    <MemoryRouter>
      <KernelRunPage portal="student" runIdOverride="run_test" readOnly reviewAttemptId={attemptId} />
    </MemoryRouter>,
  );

  await waitFor(() => expect(fixture.bootstrapCalls).toBe(2));
  expect(screen.getByText('Workspace')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText(`Review:${attemptId}:namespace:student:true`)).toBeInTheDocument();
});
