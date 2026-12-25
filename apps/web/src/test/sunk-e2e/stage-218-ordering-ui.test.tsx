import type {
  ActorOpaqueId, AttemptId, DeliveryFact, DeliveryId, ItemId, ItemVersion,
  NamespaceId, NodeId, OperationId, PrincipalId, ProjectedNodeView, ProjectedView, RunId, SlotId,
} from '@learning-kernel/core';
import { OwnClassKernelClient, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KernelAttemptWorkspace } from '@/kernel/KernelAttemptWorkspace';
import { KernelTeacherGradingWorkspace } from '@/kernel/KernelTeacherGradingWorkspace';

/** 下沉自 tests/e2e/stage-218-ordering.py 的真实排序题工作台与批改/自评集成测试。 */
const runId = 'run_stage_218' as RunId;
const namespaceId = 'ns_stage_218' as NamespaceId;
const principalId = 'stu_stage_218' as PrincipalId;
const nodeQ1 = 'node_px_1' as NodeId;
const nodeQ2 = 'node_px_2' as NodeId;
const slotId = 'response' as SlotId;
const attemptId = 'att_stage_218' as AttemptId;
const deliveryId = 'del_stage_218' as DeliveryId;
const digest = `sha256:jcs-v1:${'b'.repeat(64)}` as DeliveryFact['payloadHash'];
const v1 = '1.0.0' as ItemVersion;
const itemPx1 = 'item_px_1' as ItemId;
const itemPx2 = 'item_px_2' as ItemId;
const nowIso = '2026-12-04T00:00:00.000Z';

const PX1_ITEMS = [
  { id: 'it-1', text: '也就是说，批评的锋芒最终要指向作品本身。', fixedPosition: null },
  { id: 'it-2', text: '如何对一部作品作出恰如其分的评价？', fixedPosition: 1 },
  { id: 'it-3', text: '因此，批评家首先需要的不是立场，而是耐心。', fixedPosition: null },
  { id: 'it-4', text: '古人说「不以人废言」，评价作品同样不能先存成见。', fixedPosition: null },
  { id: 'it-5', text: '然而现实中，不少批评在作品开卷之前就已写好。', fixedPosition: null },
  { id: 'it-6', text: '另外，豆浆与油条的搭配起源于南宋临安的早市。', fixedPosition: null },
] as const;

const PX2_ITEMS = [
  { id: 'it-1', text: 'Record the initial reading of the burette.', fixedPosition: null },
  { id: 'it-2', text: 'Add the indicator to the flask.', fixedPosition: null },
  { id: 'it-3', text: 'Rinse the burette with the standard solution.', fixedPosition: 1 },
  { id: 'it-4', text: 'Titrate until the endpoint colour persists.', fixedPosition: null },
  { id: 'it-5', text: 'Heat the flask to boiling for ten minutes.', fixedPosition: null },
] as const;

const findById = (id: string): Promise<HTMLElement> =>
  waitFor(() => { const el = document.getElementById(id); expect(el).not.toBeNull(); return el as HTMLElement; });

function makePublicItems(fixedOnly = false): Map<string, RunBootstrapData['publicItems'][number]> {
  const fixedMap: Readonly<Record<string, number | null>> = { 'it-1': 4, 'it-2': 1, 'it-3': 5, 'it-4': 2, 'it-5': 3, 'it-6': null };
  const px1Items = fixedOnly ? PX1_ITEMS.map((it) => ({ ...it, fixedPosition: fixedMap[it.id] ?? null })) : [...PX1_ITEMS];
  const entries: RunBootstrapData['publicItems'][number][] = [
    { schemaVersion: 1, namespaceId, visibility: 'public', createdAt: nowIso, itemId: itemPx1, version: v1, kind: 'ownclass.question.ordering', publicPayload: { id: 'px-1', type: 'ordering', stemMd: '将下列段落排成一段语意连贯的文字。', knowledge: ['语句排序'], difficulty: 3, hintCount: 0, sortableCount: fixedOnly ? 0 : 4, orderingItems: px1Items, gradingPolicy: 'reference_self' } },
    { schemaVersion: 1, namespaceId, visibility: 'public', createdAt: nowIso, itemId: itemPx2, version: v1, kind: 'ownclass.question.ordering', publicPayload: { id: 'px-2', type: 'ordering', stemMd: 'Arrange the steps of a titration in the correct order.', knowledge: ['实验步骤排序'], difficulty: 4, hintCount: 0, sortableCount: 3, orderingItems: [...PX2_ITEMS], gradingPolicy: 'reference_self' } },
  ];
  return new Map(entries.map((entry) => [`${entry.itemId}@${entry.version}`, entry]));
}

function makeSpec(singleNode = false): PublicRunSpec {
  const nodes: PublicRunSpec['nodes'] = [
    { nodeId: nodeQ1, materialRefs: [], slots: [{ slotId, acceptKinds: ['scalar'], itemRef: { itemId: itemPx1, version: v1 } }] },
    ...(singleNode ? [] : [{ nodeId: nodeQ2, materialRefs: [], slots: [{ slotId, acceptKinds: ['scalar'] as const, itemRef: { itemId: itemPx2, version: v1 } }] }]),
  ];
  return { specId: 'spec_218' as PublicRunSpec['specId'], version: '1.0.0' as PublicRunSpec['version'], nodes };
}

const makeOpenNode = (id: NodeId): ProjectedNodeView => ({
  nodeId: id, active: true, unlocked: true, completed: false, hasPendingEval: false,
  attemptCount: 0, canStartNewAttempt: true, allowedCommands: ['submit_delivery'], attempts: [],
});

function makeSubmittedNode(id: NodeId, scalarValue: string, extra?: Partial<ProjectedNodeView>): ProjectedNodeView {
  const fact: DeliveryFact = {
    envelopeVersion: 1, payloadVersion: 1, kind: 'delivery', factId: deliveryId, runSeq: 1, runId,
    operationId: 'op_del_218' as OperationId, payloadHash: digest, actorOpaqueId: 'learner_218' as ActorOpaqueId,
    actorKind: 'human', recordedAt: nowIso, nodeId: id, attemptId, isPostReveal: false,
    entries: [{ slotId, payload: { kind: 'scalar', value: scalarValue } }],
  };
  return {
    nodeId: id, active: false, unlocked: true, completed: true, hasPendingEval: true,
    attemptCount: 1, canStartNewAttempt: false, allowedCommands: [], attempts: [{ attemptId, sequence: 1, deliveries: [fact] }], ...extra,
  };
}

function pressEnterOnButton(button: HTMLElement): void {
  button.focus();
  fireEvent.keyDown(button, { key: 'Enter', code: 'Enter' });
  if (!(button as HTMLButtonElement).disabled) fireEvent.click(button);
  fireEvent.keyUp(button, { key: 'Enter', code: 'Enter' });
}

const readItemIds = (container: HTMLElement): string[] =>
  Array.from(container.querySelectorAll<HTMLElement>('[data-item-id]')).map((el) => el.dataset['itemId'] ?? '');

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 })));
});

afterEach(() => { localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('Stage 218 排序题前端工作台集成测试', () => {
  it('覆盖键盘 Enter 选入槽位、固定项锁定、防偷看答案、草稿重挂恢复、结构化提交与交卷只读态', async () => {
    const cloudDrafts = new Map<string, { revision: number; value: string | null }>();
    const submittedCommands: Record<string, unknown>[] = [];
    let currentView: ProjectedView = {
      runId, runCompleted: false, deadlinePassed: false, policyRevision: 1, deadlineRevision: 1,
      nodes: { [nodeQ1]: makeOpenNode(nodeQ1), [nodeQ2]: makeOpenNode(nodeQ2) },
    };

    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      if (url.pathname.includes('/answer-drafts/')) {
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as { expectedRevision: number; value: string };
          const next = { revision: body.expectedRevision + 1, value: body.value };
          cloudDrafts.set(url.pathname, next);
          return Response.json({ ok: true, data: next });
        }
        return Response.json({ ok: true, data: cloudDrafts.get(url.pathname) ?? { revision: 0, value: null } });
      }
      if (url.pathname.endsWith('/commands')) {
        const cmd = JSON.parse(String(init?.body)) as { nodeId: NodeId; entries: readonly { slotId: SlotId; payload: { kind: string; value: string } }[] };
        submittedCommands.push(cmd);
        currentView = { ...currentView, nodes: { ...currentView.nodes, [cmd.nodeId]: makeSubmittedNode(cmd.nodeId, cmd.entries[0]?.payload.value ?? '') } };
        return Response.json({ ok: true, value: { fact: null, view: currentView } });
      }
      throw new Error(`Unexpected fetch: ${url.pathname}`);
    });

    const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl });
    const spec = makeSpec(false);
    const publicItems = makePublicItems(false);
    const mountWorkspace = (readOnly = false) =>
      render(
        <MemoryRouter>
          <KernelAttemptWorkspace runId={runId} namespaceId={namespaceId} principalId={principalId} feedbackMode="per_question" spec={spec} publicItems={publicItems} client={client} initialView={currentView} readOnly={readOnly} />
        </MemoryRouter>,
      );

    const firstMount = mountWorkspace(false);
    const q1Card = await findById(`node-${nodeQ1}`);
    expect(within(q1Card).queryByRole('region', { name: '排序自评' })).toBeNull();
    expect(within(q1Card).queryByRole('textbox', { name: '填写答案' })).toBeNull();
    const board1 = within(q1Card).getByRole('region', { name: '目标排序序列' });
    const firstRow = within(board1).getAllByRole('listitem')[0] as HTMLElement;
    expect(firstRow).toHaveTextContent('固定项');
    expect(within(firstRow).queryAllByRole('button')).toHaveLength(0);
    expect(readItemIds(board1)).toEqual(['it-2']);

    const choices1 = within(q1Card).getByRole('region', { name: '候选段落' });
    expect(within(choices1).getAllByRole('button')).toHaveLength(5);
    pressEnterOnButton(choices1.querySelector('[data-candidate-id="it-5"]') as HTMLElement);
    expect(await screen.findByText('草稿已存到本机')).toBeVisible();
    firstMount.unmount();

    const secondMount = mountWorkspace(false);
    const q1Reloaded = await findById(`node-${nodeQ1}`);
    const boardReloaded = within(q1Reloaded).getByRole('region', { name: '目标排序序列' });
    expect(boardReloaded.querySelector('[data-item-id="it-5"]')).not.toBeNull();

    const choicesReloaded = within(q1Reloaded).getByRole('region', { name: '候选段落' });
    for (const itemId of ['it-4', 'it-1', 'it-3']) {
      pressEnterOnButton(choicesReloaded.querySelector(`[data-candidate-id="${itemId}"]`) as HTMLElement);
    }
    pressEnterOnButton(within(boardReloaded).getByRole('button', { name: '上移第 3 项' }));

    const expectedSequence = ['it-2', 'it-4', 'it-5', 'it-1', 'it-3'];
    expect(readItemIds(boardReloaded)).toEqual(expectedSequence);

    fireEvent.click(within(q1Reloaded).getByRole('button', { name: '提交本题' }));
    await waitFor(() => expect(submittedCommands).toHaveLength(1));
    expect(submittedCommands[0]).toMatchObject({
      kind: 'submit_delivery', nodeId: nodeQ1,
      entries: [{ slotId, payload: { kind: 'scalar', value: JSON.stringify({ kind: 'ordering', sequence: expectedSequence }) } }],
    });

    const q2Card = await findById(`node-${nodeQ2}`);
    const choicesQ2 = within(q2Card).getByRole('region', { name: '候选段落' });
    pressEnterOnButton(choicesQ2.querySelector('[data-candidate-id="it-1"]') as HTMLElement);
    fireEvent.click(within(q2Card).getByRole('button', { name: '提交本题' }));
    await waitFor(() => expect(submittedCommands).toHaveLength(2));
    expect(submittedCommands[1]).toMatchObject({
      nodeId: nodeQ2,
      entries: [{ slotId, payload: { kind: 'scalar', value: JSON.stringify({ kind: 'ordering', sequence: ['it-3', 'it-1'] }) } }],
    });
    secondMount.unmount();

    mountWorkspace(true);
    expect(await screen.findByText('已交卷 · 只读')).toBeVisible();
    const readonlyBoard = within(await findById(`node-${nodeQ1}`)).getByRole('region', { name: '目标排序序列' });
    expect(readItemIds(readonlyBoard)).toEqual(expectedSequence);
    expect(within(readonlyBoard).queryAllByRole('button')).toHaveLength(0);
  });

  it('零可移动槽位（全固定项 fixed=true）禁用多余候选项并提交完整固定序列', async () => {
    const commands: unknown[] = [];
    const initialView: ProjectedView = {
      runId, runCompleted: false, deadlinePassed: false, policyRevision: 1, deadlineRevision: 1, nodes: { [nodeQ1]: makeOpenNode(nodeQ1) },
    };
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      if (url.pathname.includes('/answer-drafts/')) return Response.json({ ok: true, data: { revision: 0, value: null } });
      if (url.pathname.endsWith('/commands')) {
        commands.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true, value: { fact: null, view: initialView } });
      }
      throw new Error(`Unexpected fetch: ${url.pathname}`);
    });

    render(
      <MemoryRouter>
        <KernelAttemptWorkspace runId={runId} namespaceId={namespaceId} principalId={principalId} feedbackMode="per_question" spec={makeSpec(true)} publicItems={makePublicItems(true)} client={new OwnClassKernelClient({ baseUrl: '', fetchImpl })} initialView={initialView} />
      </MemoryRouter>,
    );

    const q1 = await findById(`node-${nodeQ1}`);
    const board = within(q1).getByRole('region', { name: '目标排序序列' });
    expect(within(board).getAllByRole('listitem')).toHaveLength(5);
    expect(within(board).getAllByText('固定项')).toHaveLength(5);
    expect(within(board).queryAllByRole('button')).toHaveLength(0);

    const spare = q1.querySelector<HTMLButtonElement>('[data-candidate-id="it-6"]');
    expect(spare).toBeDisabled();
    pressEnterOnButton(spare as HTMLElement);
    expect(readItemIds(board)).toEqual(['it-2', 'it-4', 'it-5', 'it-1', 'it-3']);

    fireEvent.click(within(q1).getByRole('button', { name: '提交本题' }));
    await waitFor(() => expect(commands).toHaveLength(1));
    expect(commands[0]).toMatchObject({
      entries: [{ slotId, payload: { kind: 'scalar', value: JSON.stringify({ kind: 'ordering', sequence: ['it-2', 'it-4', 'it-5', 'it-1', 'it-3'] }) } }],
    });
  });

  it('公布参考顺序后支持学生自评正确/错误，课程人工判错只显示需要订正且不暴露自评区', async () => {
    const scalar = JSON.stringify({ kind: 'ordering', sequence: ['it-2', 'it-4', 'it-5', 'it-1', 'it-3'] });
    const spec = makeSpec(true);
    const publicItems = makePublicItems(false);
    const initialView: ProjectedView = {
      runId, runCompleted: true, deadlinePassed: false, policyRevision: 1, deadlineRevision: 1,
      nodes: { [nodeQ1]: makeSubmittedNode(nodeQ1, scalar, { allowedCommands: ['record_verdict'] }) },
    };
    const recordedVerdicts: unknown[] = [];
    let latestReview: RunBootstrapData['historicalReview'] = {
      [nodeQ1]: { teacherMark: null, teacherComment: null, selfReviewAllowed: true, selfReview: null },
    };

    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      if (url.pathname.endsWith('/commands')) {
        const cmd = JSON.parse(String(init?.body)) as { outcome: 'correct' | 'incorrect'; expectedRevision: number };
        recordedVerdicts.push(cmd);
        latestReview = {
          [nodeQ1]: { teacherMark: null, teacherComment: null, selfReviewAllowed: true, selfReview: { verdict: cmd.outcome === 'correct' ? 'correct' : 'wrong', at: nowIso, revision: cmd.expectedRevision + 1 } },
        };
        return Response.json({ ok: true, value: { fact: null, view: initialView } });
      }
      if (url.pathname.endsWith('/bootstrap')) {
        return Response.json({
          ok: true,
          value: { runId, namespaceId, principalId, learnerOpaqueId: 'opaque_218' as ActorOpaqueId, originErasureSeq: 0, spec, publicItems: [...publicItems.values()], initialView, historicalReview: latestReview },
        });
      }
      throw new Error(`Unexpected fetch: ${url.pathname}`);
    });

    const selfMount = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={runId} namespaceId={namespaceId} principalId={principalId} spec={spec} publicItems={publicItems}
          client={new OwnClassKernelClient({ baseUrl: '', fetchImpl })} initialView={initialView} readOnly
          releasedOrderingReferences={{ [nodeQ1]: { kind: 'ordering', sequence: ['it-2', 'it-4', 'it-5', 'it-1', 'it-3'] } }}
          releasedReviews={latestReview}
        />
      </MemoryRouter>,
    );

    const reviewRegion = await screen.findByRole('region', { name: '排序自评' });
    expect(within(reviewRegion).getByText('参考顺序')).toBeVisible();
    fireEvent.click(within(reviewRegion).getByRole('button', { name: '自评错误' }));
    await waitFor(() => expect(within(reviewRegion).getByRole('status')).toHaveTextContent('已自评 错误'));
    expect(recordedVerdicts[0]).toMatchObject({
      kind: 'record_verdict', lane: 'self', expectedRevision: 0, outcome: 'incorrect',
      target: { scope: 'slot', deliveryId, slotId, unitId: `auto_${slotId}` },
    });

    fireEvent.click(within(reviewRegion).getByRole('button', { name: '自评正确' }));
    await waitFor(() => expect(within(reviewRegion).getByRole('status')).toHaveTextContent('已自评 正确'));
    selfMount.unmount();

    const markedView: ProjectedView = {
      ...initialView,
      nodes: { [nodeQ1]: makeSubmittedNode(nodeQ1, scalar, { hasPendingEval: false, feedback: { verdictFields: { outcome: 'incorrect' } } }) },
    };
    render(
      <MemoryRouter>
        <KernelAttemptWorkspace runId={runId} spec={spec} publicItems={publicItems} client={new OwnClassKernelClient({ baseUrl: '', fetchImpl })} initialView={markedView} readOnly />
      </MemoryRouter>,
    );
    const markedCard = await findById(`node-${nodeQ1}`);
    expect(within(markedCard).getAllByText('需要订正')[0]).toBeVisible();
    expect(within(markedCard).queryByRole('region', { name: '排序自评' })).toBeNull();
  });

  it('排序题只收到旧的空批改列表时保留只读题面，不能发出人工命令', async () => {
    const scalar = JSON.stringify({ kind: 'ordering', sequence: ['it-2', 'it-4'] });
    const teacherNode = makeSubmittedNode(nodeQ1, scalar, { hasPendingEval: false, allowedCommands: ['record_verdict'], feedback: { unitVerdicts: [] } });
    const initialView: ProjectedView = {
      runId, runCompleted: true, deadlinePassed: false, policyRevision: 1, deadlineRevision: 1, nodes: { [nodeQ1]: teacherNode },
    };
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetchImpl);
    render(
      <MemoryRouter>
        <KernelTeacherGradingWorkspace runId={runId} spec={makeSpec(true)} publicItems={makePublicItems(false)} client={new OwnClassKernelClient({ baseUrl: '', fetchImpl })} initialView={initialView} />
      </MemoryRouter>,
    );
    const card = within(await findById(`grade-${nodeQ1}`));
    expect(card.getByText(/缺少完整的批改目标或版本/)).toBeVisible();
    expect(card.queryByRole('button', { name: /判对|判错|保存部分分|撤回人工批改/ })).toBeNull();
    expect(fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/commands'))).toHaveLength(0);
  });

  it('教师批改工作台支持对已交排序题执行人工判对与判错命令提交', async () => {
    const scalar = JSON.stringify({ kind: 'ordering', sequence: ['it-2', 'it-4'] });
    const teacherNode = makeSubmittedNode(nodeQ1, scalar, { hasPendingEval: false, allowedCommands: ['record_verdict'] });
    const target = { scope: 'slot', nodeId: nodeQ1, deliveryId, slotId, unitId: 'auto_response' };
    const prior = { factId: 'manual_218_prior', casRevision: 3, runSeq: 10 };
    const wrong = { factId: 'manual_218_wrong', casRevision: 4, runSeq: 11 };
    const correct = { factId: 'manual_218_correct', casRevision: 5, runSeq: 12 };
    function gradedView(fact: typeof prior, outcome: 'correct' | 'incorrect', score: number) {
      const verdictFields = { outcome, score };
      return {
        runId, runCompleted: true, deadlinePassed: false, policyRevision: 1, deadlineRevision: 1,
        projectionVersion: { restoreIncarnation: 1, runSeq: fact.runSeq, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 },
        nodes: { [nodeQ1]: { ...teacherNode, feedback: {
          verdictFields, unitVerdicts: [{
            target, status: 'resolved', ...verdictFields, diagnosticTags: [], winningLane: 'manual',
            winningFactId: fact.factId, latestCasRevision: fact.casRevision,
          }],
        } } },
      };
    }
    const commands: unknown[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      if (url.pathname !== `/api/kernel/runs/${runId}/commands`) throw new Error(`Unexpected fetch: ${url.pathname}`);
      expect(init?.method).toBe('POST');
      expect(new Headers(init?.headers).get('x-portal')).toBe('teacher');
      commands.push(JSON.parse(String(init?.body)));
      const value = commands.length === 1
        ? { fact: wrong, view: gradedView(wrong, 'incorrect', 0) }
        : { fact: correct, view: gradedView(correct, 'correct', 1) };
      return Response.json({ ok: true, value });
    });
    vi.stubGlobal('fetch', fetchImpl);
    const initialView = gradedView(prior, 'correct', 1);
    render(
      <MemoryRouter>
        <KernelTeacherGradingWorkspace runId={runId} spec={makeSpec(true)} publicItems={makePublicItems(false)} client={new OwnClassKernelClient({ baseUrl: '', fetchImpl })} initialView={initialView} />
      </MemoryRouter>,
    );

    const section = await findById(`grade-${nodeQ1}`);
    fireEvent.click(within(section).getByRole('button', { name: '判错（人工 · 0 分）' }));
    await waitFor(() => expect(commands).toHaveLength(1));
    expect(commands[0]).toEqual({
      kind: 'record_verdict', runId, target, lane: 'manual', action: 'assert', operationId: expect.any(String),
      expectedRevision: 3, outcome: 'incorrect', score: 0,
    });
    await waitFor(() => expect(within(section).getByText(/^·\s*0\s*分$/)).toBeVisible());

    fireEvent.click(within(section).getByRole('button', { name: '判对（人工 · 1 分）' }));
    await waitFor(() => expect(commands).toHaveLength(2));
    expect(commands[1]).toEqual({
      kind: 'record_verdict', runId, target, lane: 'manual', action: 'assert', operationId: expect.any(String),
      expectedRevision: 4, outcome: 'correct', score: 1,
    });
    await waitFor(() => expect(within(section).getByText(/^·\s*1\s*分$/)).toBeVisible());
  });

  it('学生端已公布答卷回显教师评语，盲测未公布时严禁渲染评语区块', async () => {
    const respItemId = 'item_resp_comment' as ItemId;
    const spec: PublicRunSpec = {
      specId: 'spec_native_comment' as PublicRunSpec['specId'],
      version: v1,
      nodes: [{ nodeId: nodeQ1, materialRefs: [], slots: [{ slotId, acceptKinds: ['scalar'], itemRef: { itemId: respItemId, version: v1 } }] }],
    };
    const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>([[
      `${respItemId}@${v1}`,
      {
        schemaVersion: 1, namespaceId, visibility: 'public', createdAt: nowIso, itemId: respItemId, version: v1,
        kind: 'ownclass.question.response',
        publicPayload: { id: 'q-resp-1', type: 'response', stemMd: '证明区间单调性', knowledge: ['函数'], difficulty: 2, hintCount: 0 },
      },
    ]]);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }));

    const releasedView: ProjectedView = {
      runId, runCompleted: true, deadlinePassed: false, policyRevision: 1, deadlineRevision: 1,
      nodes: { [nodeQ1]: makeSubmittedNode(nodeQ1, '作差法证明', { hasPendingEval: false, feedback: { verdictFields: { outcome: 'correct', score: 1 } } }) },
    };

    const releasedMount = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={runId} namespaceId={namespaceId} principalId={principalId} spec={spec} publicItems={publicItems}
          client={new OwnClassKernelClient({ baseUrl: '', fetchImpl })} initialView={releasedView} readOnly
          releasedReviews={{
            [nodeQ1]: { teacherMark: 'correct', teacherComment: '步骤严谨，注意定义域说明。', selfReview: null, selfReviewAllowed: false },
          }}
        />
      </MemoryRouter>,
    );

    const card = await findById(`node-${nodeQ1}`);
    expect(within(card).getByText('教师评语')).toBeVisible();
    expect(within(card).getByText('步骤严谨，注意定义域说明。')).toBeVisible();
    expect(within(card).queryByRole('region', { name: '对照自评' })).toBeNull();
    expect(within(card).queryByRole('region', { name: '排序自评' })).toBeNull();
    releasedMount.unmount();

    const blindView: ProjectedView = {
      runId, runCompleted: true, deadlinePassed: false, policyRevision: 1, deadlineRevision: 1,
      nodes: { [nodeQ1]: makeSubmittedNode(nodeQ1, '作差法证明', { hasPendingEval: true }) },
    };
    render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={runId} namespaceId={namespaceId} principalId={principalId} spec={spec} publicItems={publicItems}
          client={new OwnClassKernelClient({ baseUrl: '', fetchImpl })} initialView={blindView} readOnly
        />
      </MemoryRouter>,
    );
    const blindCard = await findById(`node-${nodeQ1}`);
    expect(within(blindCard).queryByText('教师评语')).toBeNull();
  });

  it('V2 迁移非排序 reference_self 题恢复「对照自评」交互，普通 V3 非排序题不渲染自评区块', async () => {
    const respItemId = 'item_v2_self' as ItemId;
    const spec: PublicRunSpec = {
      specId: 'v2_frozen_paper_11' as PublicRunSpec['specId'],
      version: v1,
      nodes: [{ nodeId: nodeQ1, materialRefs: [], slots: [{ slotId, acceptKinds: ['scalar'], itemRef: { itemId: respItemId, version: v1 } }] }],
    };
    const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>([[
      `${respItemId}@${v1}`,
      {
        schemaVersion: 1, namespaceId, visibility: 'public', createdAt: nowIso, itemId: respItemId, version: v1,
        kind: 'ownclass.question.response',
        publicPayload: { id: 's2', type: 'response', stemMd: '写出充要条件证明过程', knowledge: ['逻辑'], difficulty: 3, hintCount: 0, gradingPolicy: 'reference_self' },
      },
    ]]);
    const initialView: ProjectedView = {
      runId, runCompleted: true, deadlinePassed: false, policyRevision: 1, deadlineRevision: 1,
      nodes: {
        [nodeQ1]: makeSubmittedNode(nodeQ1, '充分性与必要性证明', {
          allowedCommands: ['record_verdict'],
          feedback: { assets: { answer: '先证充分性再证必要性' } },
        }),
      },
    };
    const recordedVerdicts: unknown[] = [];
    let latestReview: RunBootstrapData['historicalReview'] = {
      [nodeQ1]: { teacherMark: null, teacherComment: null, selfReviewAllowed: true, selfReview: null },
    };

    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      if (url.pathname.endsWith('/commands')) {
        const cmd = JSON.parse(String(init?.body)) as { outcome: 'correct' | 'incorrect'; expectedRevision: number };
        recordedVerdicts.push(cmd);
        latestReview = {
          [nodeQ1]: {
            teacherMark: null, teacherComment: null, selfReviewAllowed: true,
            selfReview: { verdict: cmd.outcome === 'correct' ? 'correct' : 'wrong', at: nowIso, revision: cmd.expectedRevision + 1 },
          },
        };
        return Response.json({ ok: true, value: { fact: null, view: initialView } });
      }
      if (url.pathname.endsWith('/bootstrap')) {
        return Response.json({
          ok: true,
          value: {
            runId, namespaceId, principalId, learnerOpaqueId: 'opaque_218' as ActorOpaqueId, originErasureSeq: 0,
            spec, publicItems: [...publicItems.values()], initialView, historicalReview: latestReview,
          },
        });
      }
      throw new Error(`Unexpected fetch: ${url.pathname}`);
    });

    render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={runId} namespaceId={namespaceId} principalId={principalId} spec={spec} publicItems={publicItems}
          client={new OwnClassKernelClient({ baseUrl: '', fetchImpl })} initialView={initialView} readOnly
          releasedReviews={latestReview}
        />
      </MemoryRouter>,
    );

    const selfRegion = await screen.findByRole('region', { name: '对照自评' });
    expect(screen.queryByRole('region', { name: '排序自评' })).toBeNull();
    expect(within(selfRegion).getByText('请对照参考答案完成自评')).toBeVisible();
    fireEvent.click(within(selfRegion).getByRole('button', { name: '自评正确' }));
    await waitFor(() => expect(within(selfRegion).getByRole('status')).toHaveTextContent('已自评 正确'));
    expect(recordedVerdicts[0]).toMatchObject({
      kind: 'record_verdict', lane: 'self', expectedRevision: 0, outcome: 'correct',
      target: { scope: 'slot', deliveryId, slotId, unitId: `auto_${slotId}` },
    });
  });
});
