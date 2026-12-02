import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { z } from 'zod';
import { KernelStudentAttemptPage, KernelStudentWrongQuestionsPage } from './KernelMigratedPages';

vi.mock('./KernelAiCompanionPanel.js', () => ({ KernelAiCompanionPanel: () => null }));
vi.mock('./KernelRunPage.js', () => ({ KernelRunPage: (props: { runIdOverride?: string; onCommandComplete?: () => void; readOnly?: boolean; reviewAttemptId?: string }) => <div>
  <p>{`run:${props.runIdOverride}:readonly:${props.readOnly}:review:${props.reviewAttemptId}`}</p>
  <button onClick={props.onCommandComplete}>完成一道题</button>
</div> }));
const attemptId = '11111111-1111-4111-8111-111111111111';
const runId = 'run_retry';
const now = '2026-11-27T12:00:00Z';
const source = { sourceType: 'wrong', courseId: null, courseName: null, assignmentId: null, assignmentTitle: null, unitId: null, unitTitle: null, attemptNo: 1 };
const question = { ...source, questionId: 'source_frozen', type: 'choice', difficulty: 1, knowledge: [], stemMd: 'Frozen retry question', options: ['2','3'], answers: null, solutionMd: null,
  answerText: 'B', firstCorrect: false, resolved: false, firstAt: now, lastAt: now, rounds: [], wrongCount: 1, correctCount: 0, pendingCount: 0, originUnitId: 'unit', originUnitTitle: 'Original unit' };
const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), { status: 200 });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('selects frozen source ids and reuses the operation id after a lost creation response', async () => {
  const requests: { questionIds: string[]; operationId: string }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/student/wrong-questions') return ok({ questions: [question] });
    if (url === '/api/student/wrong-practice') {
      requests.push(z.object({ questionIds: z.array(z.string()), operationId: z.uuid() }).parse(JSON.parse(String(init?.body))));
      if (requests.length === 1) throw new Error('Synthetic lost response');
      return ok({ attemptId, runId, attemptNo: 1, submittedAt: null, feedbackMode: 'after_attempt', allowPerQuestionFeedback: true, allowedActions: { submit: false, redo: false } });
    }
    throw new Error(`Unexpected request: ${url}`);
  }));
  render(<MemoryRouter initialEntries={['/s/wrong']}><Routes><Route path="/s/wrong" element={<KernelStudentWrongQuestionsPage />} /><Route path="/s/attempts/:attemptId" element={<p>Retry workspace opened</p>} /></Routes></MemoryRouter>);
  fireEvent.click(await screen.findByRole('checkbox', { name: '选择第 1 题' }));
  fireEvent.click(screen.getByRole('button', { name: '重练所选题目' }));
  await screen.findByText('Synthetic lost response');
  fireEvent.click(screen.getByRole('button', { name: '重练所选题目' }));
  await screen.findByText('Retry workspace opened');
  expect(requests).toHaveLength(2);
  expect(requests[0]).toEqual(requests[1]);
  expect(requests[0]?.questionIds).toEqual(['source_frozen']);
});

it('resolves a public attempt id and uses the server submit permission before switching read-only', async () => {
  let ready = false;
  let submitted = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/context')) return ok({ ...source, attemptId, runId, status: 'draft', score: null, pendingCount: 0, answersReleased: false, startedAt: now, submittedAt: null });
    if (url.endsWith('/submit')) submitted = true;
    if (url.includes('/wrong-practice/')) return ok({ attemptId, runId, attemptNo: 1, submittedAt: submitted ? now : null, feedbackMode: 'after_attempt', allowPerQuestionFeedback: true, allowedActions: { submit: ready && !submitted, redo: false } });
    throw new Error(`Unexpected request: ${url}`);
  }));
  render(<MemoryRouter initialEntries={[`/s/attempts/${attemptId}`]}><Routes><Route path="/s/attempts/:attemptId" element={<KernelStudentAttemptPage />} /></Routes></MemoryRouter>);
  expect(await screen.findByRole('button', { name: '确认交卷' })).toBeDisabled();
  ready = true;
  fireEvent.click(screen.getByRole('button', { name: '完成一道题' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '确认交卷' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: '确认交卷' }));
  await screen.findByText('已交卷');
  expect(screen.getByText(`run:${runId}:readonly:true:review:${attemptId}`)).toBeInTheDocument();
});
