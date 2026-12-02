import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { KernelRunPage } from './KernelRunPage';

const fixture = vi.hoisted(() => ({ summary: true }));
vi.mock('@ownclass/web-sdk', () => ({ OwnClassKernelClient: class {
  async getBootstrap() { return { ok: true, value: { runId: 'run_test', namespaceId: 'namespace', principalId: 'student', publicItems: [], spec: { nodes: [] }, initialView: { ...(fixture.summary ? { summary: { numerator: 1, denominator: 1 } } : {}) } } }; }
} }));
vi.mock('./KernelAttemptWorkspace.js', () => ({ KernelAttemptWorkspace: () => <p>Workspace</p> }));
vi.mock('./KernelTeacherGradingWorkspace.js', () => ({ KernelTeacherGradingWorkspace: () => <p>Teacher workspace</p> }));
vi.mock('./KernelAttemptReviewPanel.js', () => ({ KernelAttemptReviewPanel: (props: { attemptId: string; ownerKey: string; released: boolean }) => <p>{`Review:${props.attemptId}:${props.ownerKey}:${props.released}`}</p> }));
afterEach(cleanup);
it('mounts the formal review on a submitted attempt with authenticated identity and projected release', async () => {
  fixture.summary = true;
  render(<MemoryRouter><KernelRunPage portal="student" runIdOverride="run_test" readOnly reviewAttemptId="11111111-1111-4111-8111-111111111111" /></MemoryRouter>);
  expect(await screen.findByText('Review:11111111-1111-4111-8111-111111111111:namespace:student:true')).toBeInTheDocument();
});
it('does not offer a released review while the server projection is still withheld', async () => {
  fixture.summary = false;
  render(<MemoryRouter><KernelRunPage portal="student" runIdOverride="run_test" readOnly reviewAttemptId="11111111-1111-4111-8111-111111111111" /></MemoryRouter>);
  expect(await screen.findByText('Review:11111111-1111-4111-8111-111111111111:namespace:student:false')).toBeInTheDocument();
});
