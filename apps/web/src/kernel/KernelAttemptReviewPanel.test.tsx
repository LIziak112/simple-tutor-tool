import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { aiAttemptReviewCreateRequestSchema, type AiAttemptReviewTaskPublic } from '@tutor/contract';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { studentAiQueueSummaryKey } from '@/features/student-ai/ai-queue-queries';
import { attemptReviewQueueKey } from '@/features/student-ai/attempt-review-entry';
import { KernelAttemptReviewPanel } from './KernelAttemptReviewPanel';

const attemptId = '11111111-1111-4111-8111-111111111111';
const taskId = '22222222-2222-4222-8222-222222222222';
const counts = { total: 2, correctCount: 1, incorrectCount: 1, unansweredCount: 0, pendingCount: 0, unknownAnswerCount: 0, hasAnswerCount: 2, missingAnswerCount: 0, gradedCount: 2, accuracyAmongGraded: 0.5 };
const preview = { attemptId, questionCount: 2, counts, fieldNotes: ['发送已公布解析和本人作答。'], notes: ['不含笔迹图像。'], opaquePreviewVersion: 'preview-v1', readyAt: '2026-11-27T12:00:00Z' };
const freshTask = (): AiAttemptReviewTaskPublic => ({ id: taskId, attemptId, status: 'created', purpose: '分析本次练习中的问题与改进方法', questionCount: 2, counts, snapshotVersion: 'preview-v1', generation: 0, retryCount: 0, errorText: null, hasResult: false, openedAt: null, archivedAt: null, allowedActions: ['cancel'], createdAt: '2026-11-27T12:00:00Z', updatedAt: '2026-11-27T12:00:00Z' });
let tasks: AiAttemptReviewTaskPublic[] = [];
let failCreateOnce = false;
let savedMutation: string | null = null;
const result = { schemaVersion: 1, overview: '<script>bad()</script> Useful review.', knowledgeFindings: [{ statement: 'Recheck the first answer.', evidenceQuestionNos: [1], basis: 'ai_hypothesis', confidence: 'low' }], errorPatterns: [], performanceNotes: [], trainingPlan: [], limitations: ['No timing evidence.'] };
const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  tasks = []; failCreateOnce = false; savedMutation = null;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/preview?')) return ok(preview);
    if (init?.method === 'POST' && url.endsWith('/attempt-reviews')) {
      const request = aiAttemptReviewCreateRequestSchema.parse(JSON.parse(String(init.body)));
      if (savedMutation !== null && savedMutation !== request.mutationId) throw new Error('Lost idempotency key');
      savedMutation = request.mutationId;
      tasks = [{ ...freshTask(), purpose: request.purpose }];
      if (failCreateOnce) { failCreateOnce = false; throw new Error('Synthetic lost response'); }
      return ok({ task: tasks[0], created: true });
    }
    if (url.endsWith('/actions')) {
      const { action } = z.object({ action: z.enum(['cancel', 'open', 'archive', 'retry']) }).parse(JSON.parse(String(init?.body)));
      const current = tasks[0]; if (!current) throw new Error('Task missing');
      tasks = [{ ...current, ...(action === 'cancel' ? { status: 'cancelled', allowedActions: ['archive'] } : action === 'open' ? { openedAt: '2026-11-27T12:01:00Z' } : action === 'archive' ? { archivedAt: '2026-11-27T12:02:00Z' } : { status: 'created', allowedActions: ['cancel'] }) }];
      return ok(tasks[0]);
    }
    if (url.endsWith(`/${taskId}`)) return ok({ task: tasks[0], result, questionIds: ['q1', 'q2'] });
    if (url.includes('/attempt-reviews?')) {
      const onlyArchived = url.includes('archived=only');
      return ok({
        tasks: tasks.filter(task => onlyArchived ? Boolean(task.archivedAt) : !task.archivedAt),
        nextCursor: null,
      });
    }
    throw new Error(`Unexpected request ${url}`);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('requires explicit preview confirmation before creating and exposes server-authorized cancellation', async () => {
  render(<KernelAttemptReviewPanel attemptId={attemptId} ownerKey="student-a" released />);
  fireEvent.click(screen.getByRole('button', { name: '预览整卷复盘' }));
  expect(await screen.findByText('发送已公布解析和本人作答。')).toBeInTheDocument();
  expect(tasks).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: '确认发送给 MCP' }));
  expect(await screen.findByText('等待领取')).toBeInTheDocument();
  expect(screen.getByDisplayValue(taskId)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '取消任务' }));
  expect(await screen.findByText('已取消')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '查看报告' })).not.toBeInTheDocument();
});

it('retries a lost creation response with the same confirmed mutation', async () => {
  failCreateOnce = true;
  render(<KernelAttemptReviewPanel attemptId={attemptId} ownerKey="student-a" released />);
  fireEvent.click(screen.getByRole('button', { name: '预览整卷复盘' }));
  fireEvent.click(await screen.findByRole('button', { name: '确认发送给 MCP' }));
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: '确认发送给 MCP' }));
  expect(await screen.findByText('等待领取')).toBeInTheDocument();
});

it('opens and marks a report read without interpreting untrusted HTML, then archives it', async () => {
  tasks = [{ ...freshTask(), status: 'replied', hasResult: true, allowedActions: ['open', 'archive'] }];
  const view = render(<KernelAttemptReviewPanel attemptId={attemptId} ownerKey="student-a" released />);
  fireEvent.click(await screen.findByRole('button', { name: '查看报告' }));
  expect(await screen.findByText(result.overview)).toBeInTheDocument();
  expect(view.container.querySelector('script')).toBeNull();
  await waitFor(() => expect(tasks[0]?.openedAt).not.toBeNull());
  expect(screen.getByText(/证据题号：1/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '归档任务' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: '查看报告' })).not.toBeInTheDocument());
});

it('locks unpublished attempts and clears report state when the authenticated owner changes', async () => {
  const view = render(<KernelAttemptReviewPanel attemptId={attemptId} ownerKey="student-a" released={false} />);
  expect(screen.getByRole('button', { name: '预览整卷复盘' })).toBeDisabled();
  tasks = [{ ...freshTask(), status: 'replied', hasResult: true, allowedActions: ['open', 'archive'] }];
  view.rerender(<KernelAttemptReviewPanel attemptId={attemptId} ownerKey="student-a" released />);
  fireEvent.click(await screen.findByRole('button', { name: '查看报告' }));
  await screen.findByText(result.overview);
  tasks = [];
  view.rerender(<KernelAttemptReviewPanel attemptId={attemptId} ownerKey="student-b" released />);
  await waitFor(() => expect(screen.queryByText(result.overview)).not.toBeInTheDocument());
});

it('does not overwrite a newly created task with an older in-flight list response', async () => {
  const fetcher = globalThis.fetch;
  let finishList: ((response: Response) => void) | undefined;
  const olderList = new Promise<Response>(resolve => { finishList = resolve; });
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => String(input).includes('/attempt-reviews?') ? olderList : fetcher(input, init));
  render(<KernelAttemptReviewPanel attemptId={attemptId} ownerKey="student-a" released />);
  fireEvent.click(screen.getByRole('button', { name: '预览整卷复盘' }));
  fireEvent.click(await screen.findByRole('button', { name: '确认发送给 MCP' }));
  await screen.findByText('等待领取');
  await act(async () => { finishList?.(ok({ tasks: [], nextCursor: null })); await olderList; });
  expect(screen.getByText('等待领取')).toBeInTheDocument();
});

it('auto-opens a replied report from ?aiReview=<taskId>, marks it read, and invalidates queue caches', async () => {
  tasks = [{ ...freshTask(), status: 'replied', hasResult: true, allowedActions: ['open', 'archive'] }];
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[`/s/attempts/${attemptId}?aiReview=${taskId}`]}>
        <KernelAttemptReviewPanel attemptId={attemptId} ownerKey="student-a" released />
      </MemoryRouter>
    </QueryClientProvider>
  );

  expect(await screen.findByText(result.overview)).toBeInTheDocument();
  await waitFor(() => expect(tasks[0]?.openedAt).not.toBeNull());
  expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: studentAiQueueSummaryKey });
  expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: attemptReviewQueueKey });
});

it('preserves an archived report opened via ?aiReview=<taskId> even when initial unarchived list resolves later', async () => {
  tasks = [{
    ...freshTask(),
    status: 'replied',
    hasResult: true,
    openedAt: '2026-11-27T12:01:00Z',
    archivedAt: '2026-11-27T12:02:00Z',
    allowedActions: ['open'],
  }];
  const fetcher = globalThis.fetch;
  let releaseUnarchivedList: ((response: Response) => void) | undefined;
  const delayedUnarchivedList = new Promise<Response>(resolve => { releaseUnarchivedList = resolve; });
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/attempt-reviews?') && url.includes('archived=exclude')) {
      return delayedUnarchivedList;
    }
    return fetcher(input, init);
  });

  render(
    <MemoryRouter initialEntries={[`/s/attempts/${attemptId}?aiReview=${taskId}`]}>
      <KernelAttemptReviewPanel attemptId={attemptId} ownerKey="student-a" released />
    </MemoryRouter>
  );

  expect(await screen.findByText(result.overview)).toBeInTheDocument();
  await act(async () => {
    releaseUnarchivedList?.(ok({ tasks: [], nextCursor: null }));
    await delayedUnarchivedList;
  });
  expect(screen.getByText(result.overview)).toBeInTheDocument();
  expect((screen.getByRole('checkbox', { name: '已归档' }) as HTMLInputElement).checked).toBe(true);
});

it('focuses the review panel without fetching invalid detail when ?aiReview=panel', async () => {
  tasks = [freshTask()];
  const scrollSpy = vi.fn();
  const originalScroll = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = scrollSpy;
  try {
    render(
      <MemoryRouter initialEntries={[`/s/attempts/${attemptId}?aiReview=panel`]}>
        <KernelAttemptReviewPanel attemptId={attemptId} ownerKey="student-a" released />
      </MemoryRouter>
    );
    expect(await screen.findByText('等待领取')).toBeInTheDocument();
    expect(scrollSpy).toHaveBeenCalled();
  } finally {
    HTMLElement.prototype.scrollIntoView = originalScroll;
  }
});
