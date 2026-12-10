import type {
  ActorOpaqueId, AttemptId, DeliveryFact, DeliveryId, ItemId, ItemVersion,
  NamespaceId, NodeId, OperationId, PrincipalId, ProjectedNodeView, ProjectedView, RunId, SlotId,
} from '@learning-kernel/core';
import { OwnClassKernelClient, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';
import type { AnnotationDoc, HistoricalAnnotation, TeacherAttemptDetailData } from '@tutor/contract';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KernelStudentAssignmentAttemptPage } from '@/kernel/KernelAssignmentPage';
import { KernelTeacherGradingWorkspace } from '@/kernel/KernelTeacherGradingWorkspace';
import { createTestRuntime, TestPortalProvider } from '@/test/portal-fixture';

/**
 * 下沉自 tests/e2e/stage-217-matching.py：
 * 挂载真实 KernelStudentAssignmentAttemptPage 与 KernelTeacherGradingWorkspace，
 * 覆盖 7 候选项池、5 个下拉框互斥禁用已选项、草稿恢复与保存、提交 JSON 载荷、
 * 交卷只读态（零请求 /api/v3/drafts），以及教师端配对对照与 data-stroke-count="1" 手写证据只读展示。
 */

const assignmentId = '0199bbbb-1111-4222-8333-444455556666';
const teacherAttemptId = '0199cccc-1111-4222-8333-444455556666';
const runId = 'run_stage_217' as RunId;
const namespaceId = 'ns_stage_217' as NamespaceId;
const principalId = 'stu_stage_217' as PrincipalId;
const nodeId = 'node_qx_1' as NodeId;
const slotId = 'response' as SlotId;
const attemptId = 'att_stage_217' as AttemptId;
const deliveryId = 'del_stage_217' as DeliveryId;
const digest = `sha256:jcs-v1:${'c'.repeat(64)}` as DeliveryFact['payloadHash'];
const v1 = '1.0.0' as ItemVersion;
const matItemId = 'mat_sleep' as ItemId;
const qItemId = 'item_qx_1' as ItemId;
const nowIso = '2026-12-04T00:00:00.000Z';

const SUBMITTED_PAIRS = {
  'slot-1': 'opt-2', 'slot-2': 'opt-1', 'slot-3': 'opt-3', 'slot-4': 'opt-4', 'slot-5': 'opt-6',
} as const;

const MATCHING_OPTIONS = [
  { id: 'opt-1', text: "During deep sleep, the brain's glymphatic system flushes waste proteins." },
  { id: 'opt-2', text: 'A ten-minute nap after lunch improves afternoon alertness.' },
  { id: 'opt-3', text: 'Pride in sleeplessness is pride in degraded performance.' },
  { id: 'opt-4', text: 'Waking at the same time daily rebuilds the rhythm faster.' },
  { id: 'opt-5', text: 'Historians note that the eight-hour norm is an industrial artefact.' },
  { id: 'opt-6', text: 'Respecting that tool means giving it a job description: sleep.' },
  { id: 'opt-7', text: 'A morning espresso has largely left the bloodstream.' },
] as const;

const PUBLIC_ITEMS: RunBootstrapData['publicItems'] = [
  {
    schemaVersion: 1, namespaceId, visibility: 'public', createdAt: nowIso,
    itemId: matItemId, version: v1, kind: 'ownclass.material',
    publicPayload: {
      id: 'mat-1', title: 'Why We Sleep — Excerpt',
      bodyMd: 'Sleep stages {{slot-1}} economics {{slot-2}} culture {{slot-3}} rhythm {{slot-4}} bed {{slot-5}}.',
      slots: [0, 1, 2, 3, 4].map((index) => ({ id: `slot-${index + 1}`, index })),
    },
  },
  {
    schemaVersion: 1, namespaceId, visibility: 'public', createdAt: nowIso,
    itemId: qItemId, version: v1, kind: 'ownclass.question.matching',
    publicPayload: {
      id: 'qx-1', type: 'matching', stemMd: '从下方 7 个选项中为文中 5 个空白处选择最合适的内容。',
      knowledge: ['七选五'], difficulty: 4, hintCount: 0,
      materialRefs: [{ material: 'mat-1', slots: 'slot-1..slot-5' }],
      matchingOptions: { allowRepeat: false, options: [...MATCHING_OPTIONS] },
      matchingSlots: [1, 2, 3, 4, 5].map((ordinal) => ({ id: `slot-${ordinal}`, ordinal })),
    },
  },
];

const SPEC: PublicRunSpec = {
  specId: 'spec_217' as PublicRunSpec['specId'], version: '1.0.0' as PublicRunSpec['version'],
  nodes: [{
    nodeId, materialRefs: [{ itemId: matItemId, version: v1 }],
    slots: [{ slotId, acceptKinds: ['scalar'], itemRef: { itemId: qItemId, version: v1 } }],
  }],
};

const findById = (id: string): Promise<HTMLElement> =>
  waitFor(() => { const el = document.getElementById(id); expect(el).not.toBeNull(); return el as HTMLElement; });

function makeSubmittedNode(scalarValue: string): ProjectedNodeView {
  const fact: DeliveryFact = {
    envelopeVersion: 1, payloadVersion: 1, kind: 'delivery', factId: deliveryId, runSeq: 1, runId,
    operationId: 'op_del_217' as OperationId, payloadHash: digest,
    actorOpaqueId: 'learner_217' as ActorOpaqueId, actorKind: 'human',
    recordedAt: nowIso, nodeId, attemptId, isPostReveal: false,
    entries: [{ slotId, payload: { kind: 'scalar', value: scalarValue } }],
  };
  return {
    nodeId, active: false, unlocked: true, completed: true, hasPendingEval: true,
    attemptCount: 1, canStartNewAttempt: false, allowedCommands: [],
    attempts: [{ attemptId, sequence: 1, deliveries: [fact] }],
  };
}

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Stage 217 七选五配对题前端工作台集成测试', () => {
  it('学生端展示 7 候选项池与 5 个互斥下拉框、恢复草稿并在不调旧接口的前提下提交整卷', async () => {
    const requestPaths: string[] = [];
    const submittedCommands: Record<string, unknown>[] = [];
    let draftState = { revision: 1, value: JSON.stringify({ kind: 'matching', pairs: { 'slot-3': 'opt-7' } }) };
    let paperSubmittedAt: string | null = null;
    let nodeDeliveredScalar: string | null = null;

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      requestPaths.push(url.pathname);
      if (url.pathname === `/api/student/assignments/${assignmentId}/session`) {
        return Response.json({
          ok: true,
          data: {
            assignmentId, title: '七选五专项', allowRedo: false, allowedFeedbackModes: ['after_attempt'],
            attempt: {
              attemptId: teacherAttemptId, runId, attemptNo: 1,
              status: paperSubmittedAt ? 'submitted' : 'draft', submittedAt: paperSubmittedAt,
              feedbackMode: 'after_attempt', allowPerQuestionFeedback: false, scoreAuto: null,
              allowedActions: { submit: nodeDeliveredScalar !== null && !paperSubmittedAt, redo: false },
            },
          },
        });
      }
      if (url.pathname === `/api/kernel/runs/${runId}/bootstrap`) {
        const nodeView: ProjectedNodeView = nodeDeliveredScalar !== null
          ? makeSubmittedNode(nodeDeliveredScalar)
          : {
              nodeId, active: true, unlocked: true, completed: false, hasPendingEval: false,
              attemptCount: 0, canStartNewAttempt: true, allowedCommands: ['submit_delivery'], attempts: [],
            };
        return Response.json({
          ok: true,
          value: {
            runId, namespaceId, principalId, learnerOpaqueId: 'opaque_217' as ActorOpaqueId, originErasureSeq: 0,
            spec: SPEC, publicItems: PUBLIC_ITEMS,
            initialView: {
              runId, runCompleted: nodeDeliveredScalar !== null, deadlinePassed: false,
              policyRevision: 1, deadlineRevision: 1, nodes: { [nodeId]: nodeView },
            },
          },
        });
      }
      if (url.pathname === `/api/kernel/runs/${runId}/answer-drafts/${nodeId}/${slotId}`) {
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as { expectedRevision: number; value: string };
          draftState = { revision: body.expectedRevision + 1, value: body.value };
        }
        return Response.json({ ok: true, data: draftState });
      }
      if (url.pathname === `/api/kernel/runs/${runId}/commands`) {
        const body = JSON.parse(String(init?.body)) as {
          entries: readonly { slotId: string; payload: { kind: string; value: string } }[];
        };
        submittedCommands.push(body);
        nodeDeliveredScalar = body.entries[0]?.payload.value ?? '';
        return Response.json({
          ok: true,
          value: {
            fact: null,
            view: {
              runId, runCompleted: true, deadlinePassed: false, policyRevision: 1, deadlineRevision: 1,
              nodes: { [nodeId]: makeSubmittedNode(nodeDeliveredScalar) },
            },
          },
        });
      }
      if (url.pathname === `/api/student/assignments/${assignmentId}/submit`) {
        paperSubmittedAt = '2026-12-04T09:00:00.000Z';
        return Response.json({
          ok: true,
          data: {
            attemptId: teacherAttemptId, runId, attemptNo: 1, status: 'submitted', submittedAt: paperSubmittedAt,
            feedbackMode: 'after_attempt', allowPerQuestionFeedback: false, scoreAuto: null,
            allowedActions: { submit: false, redo: false },
          },
        });
      }
      if (url.pathname.startsWith('/api/v3/submitted-ink/') || url.pathname.startsWith('/api/student/ai/attempt-reviews')) {
        return Response.json({ ok: true, data: { tasks: [], nextCursor: null }, value: { items: {} } });
      }
      throw new Error(`Unexpected fetch: ${init?.method ?? 'GET'} ${url.pathname}`);
    }));

    const mountAssignmentPage = () =>
      render(
        <TestPortalProvider runtime={createTestRuntime()}>
          <MemoryRouter initialEntries={[`/s/assignments/${assignmentId}`]}>
            <Routes><Route path="/s/assignments/:id" element={<KernelStudentAssignmentAttemptPage />} /></Routes>
          </MemoryRouter>
        </TestPortalProvider>,
      );

    const first = mountAssignmentPage();
    const questionCard = await findById(`node-${nodeId}`);

    expect(within(questionCard).queryByRole('button', { name: '提交本题' })).toBeNull();
    const pool = within(questionCard).getByRole('region', { name: '配对候选项池' });
    expect(within(pool).getAllByRole('listitem')).toHaveLength(7);
    expect(within(pool).getByText(/During deep sleep/)).toBeVisible();
    expect(within(questionCard).getAllByRole('combobox')).toHaveLength(5);
    expect(within(questionCard).queryByRole('textbox', { name: '填写答案' })).toBeNull();

    const slot = (card: HTMLElement, n: number) =>
      within(card).getByRole('combobox', { name: `第 ${n} 空配对选择` }) as HTMLSelectElement;

    await waitFor(() => expect(slot(questionCard, 3).value).toBe('opt-7'));
    fireEvent.change(slot(questionCard, 1), { target: { value: SUBMITTED_PAIRS['slot-1'] } });
    fireEvent.blur(slot(questionCard, 1));
    expect(slot(questionCard, 2).querySelector<HTMLOptionElement>('option[value="opt-2"]')?.disabled).toBe(true);
    expect(await screen.findByText('草稿已存到本机')).toBeVisible();
    await waitFor(() => expect(draftState.revision).toBeGreaterThanOrEqual(2));
    expect(requestPaths.some((p) => p.endsWith('/commands'))).toBe(false);

    first.unmount();
    mountAssignmentPage();
    const reloadedCard = await findById(`node-${nodeId}`);
    await waitFor(() => expect(slot(reloadedCard, 1).value).toBe(SUBMITTED_PAIRS['slot-1']));
    expect(slot(reloadedCard, 2).value).toBe('');

    for (const n of [2, 3, 4, 5] as const) {
      fireEvent.change(slot(reloadedCard, n), { target: { value: SUBMITTED_PAIRS[`slot-${n}`] } });
    }
    expect(within(reloadedCard).queryByRole('button', { name: '提交本题' })).toBeNull();

    const confirmBtn = await screen.findByRole('button', { name: '交卷' });
    await waitFor(() => expect(confirmBtn).toBeEnabled());
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(submittedCommands).toHaveLength(1));
    expect(submittedCommands[0]).toMatchObject({
      entries: [{ slotId, payload: { kind: 'scalar', value: JSON.stringify({ kind: 'matching', pairs: SUBMITTED_PAIRS }) } }],
    });
    expect(await screen.findByText('已交卷 · 只读')).toBeVisible();
    expect(requestPaths.some((p) => p === '/api/v3/drafts' || p.startsWith('/api/v3/drafts/'))).toBe(false);
  });

  it('教师批改工作台展示稳定 ID 配对对照，并只读回看旧稿原底图与 data-stroke-count="1" 笔迹', async () => {
    const scalar = JSON.stringify({ kind: 'matching', pairs: SUBMITTED_PAIRS });
    const annotationDraft: AnnotationDoc = {
      version: 1, baseWidth: 40, baseHeight: 30,
      strokes: [{ tool: 'pen', color: '#102030', weight: 2, points: [{ x: 5, y: 5, p: 0.6, t: 0 }, { x: 25, y: 20, p: 0.6, t: 16 }] }],
    };
    const historical: HistoricalAnnotation = {
      sourceRevision: 3, sourceResponseId: 'synthetic-historical-response', phase: 'scratch',
      sealedAt: '2026-11-30T12:00:00Z', access: 'view_only', layout: null, document: annotationDraft, bodySha256: 'a'.repeat(64),
      base: { width: 40, height: 30, sha256: 'b'.repeat(64), pngBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' },
    };

    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input), 'http://kernel.test');
      if (url.pathname === `/api/v3/annotations/${runId}/${nodeId}`) return Response.json({ ok: true, value: { revision: 3, draft: annotationDraft, historical } });
      throw new Error(`Unexpected fetch: ${url.pathname}`);
    });

    const attemptMeta: TeacherAttemptDetailData = {
      attemptId: teacherAttemptId, sourceType: 'assignment', courseId: null, courseName: null,
      assignmentId, assignmentTitle: '七选五专项', unitId: null, unitTitle: null, attemptNo: 1,
      studentId: '0199dddd-1111-4222-8333-444455556666', studentName: 'Synthetic Learner', status: 'submitted',
      scoreAuto: null, scoreFinal: null, correctCount: 0, wrongCount: 0, notDoneCount: 0, pendingCount: 1, selfReviewPendingCount: 0,
      startedAt: '2026-12-04T08:00:00.000Z', submittedAt: '2026-12-04T08:10:00.000Z', activeSec: 120,
      questions: [{
        no: 1, questionId: nodeId, responseId: null, unitId: 'unit_217', unitTitle: '七选五专项',
        type: 'matching', difficulty: 4, knowledge: ['七选五'], stemMd: '从下方 7 个选项中为文中 5 个空白处选择最合适的内容。',
        answers: { kind: 'matching', pairs: { 'slot-1': 'opt-1', 'slot-2': 'opt-5', 'slot-3': 'opt-3', 'slot-4': 'opt-4', 'slot-5': 'opt-6' } },
        solutionMd: null, answer: { kind: 'matching', pairs: { ...SUBMITTED_PAIRS } },
        autoCorrect: null, finalCorrect: null, answered: true, studentFlag: null, teacherMark: null, teacherComment: null,
        gradingPolicy: 'manual_only', activeSec: 120, hintsUsed: 0, changeCount: 1, ink: null, scratchEvidence: { state: 'none' },
      }],
    };

    const initialView: ProjectedView = {
      runId, runCompleted: true, deadlinePassed: false, policyRevision: 1, deadlineRevision: 1,
      nodes: { [nodeId]: { ...makeSubmittedNode(scalar), allowedCommands: ['record_verdict'], hasPendingEval: false, feedback: { unitVerdicts: [] } } },
    };

    render(
      <MemoryRouter>
        <KernelTeacherGradingWorkspace
          runId={runId} spec={SPEC} publicItems={new Map(PUBLIC_ITEMS.map((item) => [`${item.itemId}@${item.version}`, item]))}
          client={new OwnClassKernelClient({ baseUrl: '', fetchImpl })} initialView={initialView} attemptMeta={attemptMeta}
        />
      </MemoryRouter>,
    );

    const section = await findById(`grade-${nodeId}`);
    expect(within(section).getByText('待人工批改')).toBeVisible();
    expect(within(section).getByText(/第 1 空 = A ten-minute nap/)).toBeVisible();
    expect(within(section).getByText(/第 2 空 = During deep sleep/)).toBeVisible();
    expect(within(section).getByText(/第 1 空 = During deep sleep/)).toBeVisible();

    fireEvent.click(within(section).getByRole('button', { name: '查看题干圈画' }));
    expect(await within(section).findByText('旧稿原底图 · 只读回看')).toBeVisible();

    const baseImg = within(section).getByRole('img', { name: '旧稿题干原底图' }) as HTMLImageElement;
    expect(baseImg).toBeVisible();
    Object.defineProperty(baseImg, 'naturalWidth', { value: 40, configurable: true });
    Object.defineProperty(baseImg, 'naturalHeight', { value: 30, configurable: true });
    fireEvent.load(baseImg);

    const inkCanvas = await within(section).findByRole('img', { name: '旧稿圈画笔迹' });
    expect(inkCanvas).toHaveAttribute('data-stroke-count', '1');
    expect(inkCanvas).toHaveStyle({ pointerEvents: 'none' });
  });
});
