// @vitest-environment jsdom
import type {
  ActorOpaqueId, AttemptId, DeliveryFact, DeliveryId, NamespaceId,
  NodeId, OperationId, PrincipalId, ProjectedNodeView, ProjectedView, RunId, SlotId,
} from '@learning-kernel/core';
import {
  OwnClassKernelClient, type PublicRunSpec, parseQuestionSlotMeta, type RunBootstrapData,
} from '@ownclass/web-sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  CORRECTION_TEXT_MAX_LENGTH,
  composeCorrectionReflectionText,
  type StudentQuestionReviewFact,
} from '@tutor/contract';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { BroadcastChannel as WorkerThreadsBroadcastChannel } from 'node:worker_threads';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AttemptReviewFacts } from '@/features/student/AttemptReviewFacts';
import { inkDraftVault, resetInkDraftVaultForTest } from '../ink-vault/ink-draft-vault.js';
import { useAttemptReviewSupplementalData } from '../KernelAttemptResultSummary.js';
import { KernelAttemptWorkspace, resolveValidatedLocalScope } from '../KernelAttemptWorkspace.js';
import { KernelCorrectionWorkspace, KernelReviewWorkspaceContext } from '../KernelCorrectionWorkspace.js';
import { KernelNodeFeedbackSection } from '../KernelNodeFeedbackSection.js';
import { flushStoredScratchpad, KernelScratchpadPanel } from '../KernelScratchpadPanel.js';
import { kernelEvidenceSyncLedger, scanRunEvidenceRows } from '../kernel-evidence-sync-ledger.js';
import { parseStoredScratchpadVersion, scratchDraftKey } from '../scratchpad-doc-repair.js';

const RUN_ID = '01950000-0000-7000-8000-000000000403' as RunId;
const NS_ID = 'ns_wave4_r3' as NamespaceId;
const STU_ID = 'stu_wave4_r3' as PrincipalId;
const SLOT_RESP = 'response' as SlotId;

function makeOpenNode(nodeId: NodeId): ProjectedNodeView {
  return {
    nodeId,
    active: true,
    unlocked: true,
    completed: false,
    hasPendingEval: false,
    attemptCount: 0,
    canStartNewAttempt: true,
    allowedCommands: ['submit_delivery'],
    attempts: [],
  };
}

function makeView(nodeIds: readonly NodeId[]): ProjectedView {
  return {
    runId: RUN_ID,
    policyRevision: 1,
    deadlineRevision: 1,
    runCompleted: false,
    deadlinePassed: false,
    nodes: Object.fromEntries(nodeIds.map((id) => [id, makeOpenNode(id)])),
  };
}

function makeQuestionItem(
  nodeId: NodeId,
  type: 'solve' | 'choice',
  stemMd: string,
): RunBootstrapData['publicItems'][number] {
  return {
    schemaVersion: 1,
    namespaceId: NS_ID,
    itemId: nodeId as never,
    version: '1.0.0' as never,
    kind: `ownclass.question.${type}`,
    visibility: 'public',
    publicPayload: {
      id: String(nodeId),
      type,
      difficulty: 3,
      knowledge: ['一元二次方程'],
      stemMd,
      ...(type === 'choice' ? { options: ['x = 1', 'x = 2'] } : {}),
      hintCount: 0,
    },
    createdAt: '2026-12-13T00:00:00.000Z',
  };
}

function mockBox(el: Element, width = 800, height = 500) {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, right: width, bottom: height, width, height, toJSON: () => ({}),
  });
}

function drawPenStroke(canvas: Element, pointerId: number, x1: number, y1: number, x2: number, y2: number) {
  const base = { pointerId, pointerType: 'pen', isPrimary: true, button: 0 };
  fireEvent.pointerDown(canvas, { ...base, clientX: x1, clientY: y1, pressure: 0.6 });
  fireEvent.pointerMove(canvas, { ...base, clientX: x2, clientY: y2, pressure: 0.7 });
  fireEvent.pointerUp(canvas, { ...base, clientX: x2, clientY: y2, pressure: 0.7 });
}

describe('Wave 4 R3 Regressions — R3-F1 / R3-F2 / R3-F3', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    kernelEvidenceSyncLedger.resetForTest();
    resetInkDraftVaultForTest();
  });

  afterEach(() => {
    cleanup();
    kernelEvidenceSyncLedger.resetForTest();
    resetInkDraftVaultForTest();
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('[R3-F1] AttemptReviewFacts 文本框 maxLength 对齐 CORRECTION_TEXT_MAX_LENGTH (15000)，完整承载并提交 >8000 字结构化订正反思', async () => {
    const attemptId = '01950000-0000-7000-8000-000000000701';
    const nodeId = 'q_r3_f1';
    const composedLong = composeCorrectionReflectionText({
      stuckAt: `${'卡'.repeat(1500)}\n【笔记】卡点内附注`,
      errorCause: '错'.repeat(1500),
      note: '笔'.repeat(6000),
    });
    expect(composedLong.length).toBeGreaterThan(9000);

    const putBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === `/api/student/attempts/${attemptId}/review-facts` && method === 'GET') {
        return Response.json({
          ok: true,
          data: {
            questions: [{
              nodeId,
              questionNo: 1,
              stemMd: '解方程 $x^2 - 1 = 0$',
              studentFlag: null,
              canFlag: true,
              canCorrect: true,
              correction: {
                text: composedLong,
                stuckAt: `${'卡'.repeat(1500)}\n【笔记】卡点内附注`,
                errorCause: '错'.repeat(1500),
                note: '笔'.repeat(6000),
                revision: 2,
                updatedAt: '2026-12-13T10:00:00.000Z',
              },
            }],
          },
        });
      }
      if (url.pathname === `/api/student/attempts/${attemptId}/review-facts/${nodeId}` && method === 'PUT') {
        putBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return Response.json({ ok: true, data: null });
      }
      return Response.json({ ok: true, data: null });
    }));

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <AttemptReviewFacts attemptId={attemptId} />
      </QueryClientProvider>,
    );

    const detailsEl = screen.getByText('题目复盘').closest('details')!;
    detailsEl.open = true;
    fireEvent(detailsEl, new Event('toggle'));

    const textarea = (await screen.findByRole('textbox', { name: /第 1 题订正笔记/ })) as HTMLTextAreaElement;
    expect(textarea.maxLength).toBe(CORRECTION_TEXT_MAX_LENGTH);
    expect(textarea.value).toBe(composedLong);

    const updatedText = composedLong.replace('卡点内附注', '顶部复盘已修改');
    fireEvent.change(textarea, { target: { value: updatedText } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '保存订正' }));
    });
    await waitFor(() => expect(putBodies).toHaveLength(1));
    expect(putBodies[0]).toEqual({
      kind: 'correction',
      text: updatedText,
      expectedRevision: 2,
    });
  });

  it('[R3-F2] 异步 GET /review-facts 未返回前打开订正台输入，随后 undefined -> null 落定绝不清空未保存输入；切题与清空重开仍精确同步 revision', async () => {
    const attemptId = '01950000-0000-7000-8000-000000000702';
    const nodeId = 'q_r3_f2_1';
    const choiceItem = makeQuestionItem(nodeId as NodeId, 'choice', '解方程 $2x - 4 = 0$');
    const meta = parseQuestionSlotMeta(choiceItem);

    let resolveReviewFacts!: (resp: Response) => void;
    const deferredFactsPromise = new Promise<Response>((resolve) => {
      resolveReviewFacts = resolve;
    });
    const putBodies: Array<Record<string, unknown>> = [];

    vi.stubGlobal('fetch', vi.fn<typeof fetch>((input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === `/api/student/attempts/${attemptId}/review-facts` && method === 'GET') {
        return deferredFactsPromise;
      }
      if (url.pathname === `/api/student/attempts/${attemptId}/review-facts/${nodeId}` && method === 'PUT') {
        putBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return Promise.resolve(Response.json({ ok: true, data: null }));
      }
      if (url.pathname.startsWith('/api/v3/scratch-drafts/')) {
        return Promise.resolve(Response.json({ ok: true, value: { revision: 0, document: null } }));
      }
      return Promise.resolve(Response.json({ ok: true, data: { questionFacts: [], rounds: [] } }));
    }));

    const attId = 'att_r3_f2' as AttemptId;
    const deliveryFact: DeliveryFact = {
      envelopeVersion: 1, payloadVersion: 1, kind: 'delivery', factId: 'del_r3_f2' as DeliveryId,
      runSeq: 1, runId: RUN_ID, operationId: 'op_r3_f2' as OperationId,
      payloadHash: ('sha256:jcs-v1:' + 'e'.repeat(64)) as DeliveryFact['payloadHash'],
      actorOpaqueId: 'opq_r3' as ActorOpaqueId, actorKind: 'human', recordedAt: '2026-12-13T08:00:00.000Z',
      nodeId: nodeId as NodeId, attemptId: attId, isPostReveal: false,
      entries: [{ slotId: SLOT_RESP, payload: { kind: 'scalar', value: JSON.stringify({ kind: 'choice', index: 0 }) } }],
    };
    const settledNode: ProjectedNodeView = {
      ...makeOpenNode(nodeId as NodeId), completed: true, attemptCount: 1, canStartNewAttempt: false, allowedCommands: [],
      feedback: { verdictFields: { outcome: 'incorrect' }, assets: { answer: { kind: 'choice', index: 1 }, solution: 'x = 2' } },
      attempts: [{ attemptId: attId, sequence: 1, deliveries: [deliveryFact] }],
    };

    function R3F2Harness() {
      const supp = useAttemptReviewSupplementalData({
        enabled: true, attemptId, baseUrl: '', runId: RUN_ID, publicItems: new Map(),
      });
      const loaded = supp.reviewFactByNodeId.has(nodeId);
      return (
        <KernelReviewWorkspaceContext.Provider value={{
          runId: RUN_ID, reviewAttemptId: attemptId, baseUrl: '', readOnly: true, answersReleased: true,
          questionNoByNodeId: new Map([[nodeId, 1]]), reviewFactByNodeId: supp.reviewFactByNodeId,
          rubricByNodeId: supp.rubricByNodeId, onCorrectionSaved: supp.updateCorrectionNote,
          onRubricUpdated: supp.updateRubricReview,
        }}>
          <div data-testid="facts-loaded">{loaded ? 'loaded' : 'loading'}</div>
          <KernelNodeFeedbackSection
            nodeSpec={{ nodeId: nodeId as NodeId, materialRefs: [], slots: [{ slotId: SLOT_RESP, acceptKinds: ['scalar'] }] }}
            nodeView={settledNode}
            primarySlot={{ slotId: SLOT_RESP, acceptKinds: ['scalar'] }}
            primaryItem={choiceItem}
            publicItems={new Map()}
          />
        </KernelReviewWorkspaceContext.Provider>
      );
    }

    const { unmount } = render(<MemoryRouter><R3F2Harness /></MemoryRouter>);
    expect(screen.getByTestId('facts-loaded')).toHaveTextContent('loading');

    // 在 GET /review-facts 仍处于 loading（initialCorrection === undefined）时立即展开订正台并填写三栏
    fireEvent.click(screen.getByRole('button', { name: '原题重做订正' }));
    const stuckInput = screen.getByLabelText('卡在哪一步') as HTMLTextAreaElement;
    const causeInput = screen.getByLabelText('错因分析') as HTMLTextAreaElement;
    const noteInput = screen.getByLabelText('补充订正笔记') as HTMLTextAreaElement;

    fireEvent.change(stuckInput, { target: { value: '移项忘变号' } });
    fireEvent.click(screen.getByRole('button', { name: '计算跳步出错' }));
    fireEvent.change(noteInput, { target: { value: '异步返回前正在输入的笔记' } });

    // 异步 GET /review-facts 返回未订正态 correction: null（initialCorrection: undefined -> null）
    await act(async () => {
      resolveReviewFacts(Response.json({
        ok: true,
        data: {
          questions: [{
            nodeId, questionNo: 1, stemMd: '解方程 $2x - 4 = 0$',
            studentFlag: null, canFlag: false, canCorrect: true, correction: null,
          }],
        },
      }));
    });
    await waitFor(() => expect(screen.getByTestId('facts-loaded')).toHaveTextContent('loaded'));

    // 未保存输入 100% 保留，且点击保存以 expectedRevision: 0 成功写入
    expect(stuckInput.value).toBe('移项忘变号');
    expect(causeInput.value).toBe('计算跳步出错');
    expect(noteInput.value).toBe('异步返回前正在输入的笔记');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '保存订正笔记' }));
    });
    await waitFor(() => expect(putBodies).toHaveLength(1));
    expect(putBodies[0]).toEqual({
      kind: 'correction',
      text: '【卡点】移项忘变号\n【错因】计算跳步出错\n【笔记】异步返回前正在输入的笔记',
      stuckAt: '移项忘变号',
      errorCause: '计算跳步出错',
      note: '异步返回前正在输入的笔记',
      expectedRevision: 0,
    });
    unmount();

    // 验证切题（q1 -> q2 null）重置为空且清空 tombstone（revision: 3）重挂载仍保持 expectedRevision: 3
    const q2Fact: StudentQuestionReviewFact = {
      nodeId: 'q_r3_f2_2', questionNo: 2, stemMd: '第 2 题',
      studentFlag: null, canFlag: false, canCorrect: true, correction: null,
    };
    const tombstoneFact: StudentQuestionReviewFact = {
      nodeId: 'q_r3_f2_3', questionNo: 3, stemMd: '第 3 题',
      studentFlag: null, canFlag: false, canCorrect: true,
      correction: { text: '', revision: 3, updatedAt: '2026-12-13T11:00:00.000Z' },
    };
    const { rerender, unmount: unmountSwitch } = render(
      <KernelCorrectionWorkspace
        runId={RUN_ID} nodeId={nodeId} attemptId={attemptId} questionNo={1} stemMd="第 1 题"
        meta={meta} releasedAnswers={{ kind: 'choice', index: 1 }} fallbackAnswerText="B"
        studentOriginalDisplay="A" solutionMarkdowns={[]} canSaveCorrectionNote spoilerVisible={false}
        onSpoilerVisibleChange={() => {}}
        initialFact={{
          nodeId, questionNo: 1, stemMd: '第 1 题', studentFlag: null, canFlag: false, canCorrect: true,
          correction: { text: '已有笔记', revision: 2, updatedAt: '2026-12-13T10:00:00.000Z' },
        }}
      />,
    );
    expect((screen.getByLabelText('补充订正笔记') as HTMLTextAreaElement).value).toBe('已有笔记');
    rerender(
      <KernelCorrectionWorkspace
        runId={RUN_ID} nodeId="q_r3_f2_2" attemptId={attemptId} questionNo={2} stemMd="第 2 题"
        meta={meta} releasedAnswers={{ kind: 'choice', index: 1 }} fallbackAnswerText="B"
        studentOriginalDisplay="A" solutionMarkdowns={[]} canSaveCorrectionNote spoilerVisible={false}
        onSpoilerVisibleChange={() => {}} initialFact={q2Fact}
      />,
    );
    expect((screen.getByLabelText('补充订正笔记') as HTMLTextAreaElement).value).toBe('');
    rerender(
      <KernelCorrectionWorkspace
        runId={RUN_ID} nodeId="q_r3_f2_3" attemptId={attemptId} questionNo={3} stemMd="第 3 题"
        meta={meta} releasedAnswers={{ kind: 'choice', index: 1 }} fallbackAnswerText="B"
        studentOriginalDisplay="A" solutionMarkdowns={[]} canSaveCorrectionNote spoilerVisible={false}
        onSpoilerVisibleChange={() => {}} initialFact={tombstoneFact}
      />,
    );
    expect((screen.getByLabelText('补充订正笔记') as HTMLTextAreaElement).value).toBe('');
    unmountSwitch();
  });

  it('[R3-F3] 独立草稿纸 PUT 已在途时单题结算或面板卸载：绝不 abort 在途 PUT，完成后自动清除本机 mutationId 并落定 synced', async () => {
    const qSolve = 'q_r3_f3_solve' as NodeId;
    const solveItem = makeQuestionItem(qSolve, 'solve', '求函数极值并写出推理步骤。');
    const localScope = resolveValidatedLocalScope({ namespaceId: NS_ID, principalId: STU_ID, runId: RUN_ID })!;
    const spec: PublicRunSpec = {
      specId: 'spec_r3_f3',
      version: '1.0.0',
      nodes: [{
        nodeId: qSolve,
        materialRefs: [],
        slots: [{
          slotId: SLOT_RESP,
          itemRef: { itemId: qSolve as never, version: '1.0.0' as never },
          acceptKinds: ['scalar', 'artifact_ref'],
          artifactDriverId: 'ownclass.ink',
        }],
      }],
    };

    let inFlightPutSignal: AbortSignal | null | undefined;
    let resolveInFlightPut!: (resp: Response) => void;
    const putStarted = new Promise<void>((notifyStarted) => {
      vi.stubGlobal('fetch', vi.fn<typeof fetch>((input, init) => {
        const url = new URL(String(input), 'http://kernel.test');
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.pathname.includes(`/api/v3/scratch-drafts/${RUN_ID}/${qSolve}`) && method === 'PUT') {
          inFlightPutSignal = init?.signal;
          notifyStarted();
          return new Promise<Response>((resolve) => {
            resolveInFlightPut = resolve;
          });
        }
        if (url.pathname.includes('/api/v3/scratch-drafts/')) {
          return Promise.resolve(Response.json({ ok: true, value: { revision: 0, document: null } }));
        }
        if (url.pathname.includes('/api/v3/annotations/')) {
          return Promise.resolve(Response.json({ ok: true, value: { revision: 0, draft: null } }));
        }
        return Promise.resolve(Response.json({ ok: true, data: { revision: 0, value: null, questionFacts: [] } }));
      }));
    });

    const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl: globalThis.fetch });
    const initialView = makeView([qSolve]);
    const publicItems = new Map([[`${qSolve}@1.0.0`, solveItem]]);

    const { rerender, unmount } = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID} spec={spec}
          publicItems={publicItems} client={client} initialView={initialView}
        />
      </MemoryRouter>,
    );

    const solveCard = await waitFor(() => document.getElementById(`node-${qSolve}`)!);
    fireEvent.click(within(solveCard).getByRole('button', { name: '草稿' }));
    const scratchRegion = await within(solveCard).findByRole('region', { name: '本题独立演算纸' });
    const scratchCanvas = within(scratchRegion).getByRole('img', { name: '独立演算纸画布' });
    mockBox(scratchCanvas, 800, 500);
    drawPenStroke(scratchCanvas, 31, 45, 55, 165, 135);
    await waitFor(() => expect(scratchCanvas.getAttribute('data-stroke-count')).toBe('1'));

    // 等待 300ms 防抖触发，使 PUT /api/v3/scratch-drafts/:runId/:nodeId 真正进入网络在途态
    await act(async () => {
      await putStarted;
    });
    expect(inFlightPutSignal?.aborted).toBe(false);

    // 在 PUT 仍在途尚未返回时单题结算 qSolve（canWriteNode -> false）
    const settledView: ProjectedView = {
      ...initialView,
      projectionVersion: { restoreIncarnation: 1, authContextEpoch: 1, runSeq: 2, policyRevision: 1, deadlineRevision: 1 },
      nodes: {
        [qSolve]: { ...makeOpenNode(qSolve), completed: true, attemptCount: 1, canStartNewAttempt: false, allowedCommands: [] },
      },
    };
    rerender(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID} spec={spec}
          publicItems={publicItems} client={client} initialView={initialView} latestServerView={settledView}
        />
      </MemoryRouter>,
    );

    // 题头「草稿」按钮立即隐藏，隐藏保活挂载仍持有 KernelScratchpadPanel，且在途 PUT 绝不被 abort！
    expect(within(solveCard).queryByRole('button', { name: '草稿' })).toBeNull();
    const keepAliveHost = solveCard.querySelector('[data-scratchpad-keepalive="true"]');
    expect(keepAliveHost).not.toBeNull();
    expect(keepAliveHost).toHaveAttribute('hidden');
    expect(keepAliveHost?.querySelector('[data-tool-surface="ownclass.scratchpad"]')).not.toBeNull();
    expect(inFlightPutSignal?.aborted).toBe(false);

    // 模拟并行 Vitest worker 线程执行登出清空（Node worker_threads.BroadcastChannel 跨线程广播）
    const foreignWorkerChannel = new WorkerThreadsBroadcastChannel('ownclass_ink_draft_vault_v1');
    foreignWorkerChannel.postMessage({ type: 'clear', tabId: 'foreign_vitest_worker' });
    await new Promise((r) => setTimeout(r, 15));
    foreignWorkerChannel.close();

    // 完成在途 PUT：本机 vault 自动清除 mutationId、推进 revision=1，台账落定 synced，保活容器自动卸载
    await act(async () => {
      resolveInFlightPut(Response.json({ ok: true, value: { status: 'saved', newRevision: 1 } }));
    });
    await waitFor(() => {
      const stored = parseStoredScratchpadVersion(inkDraftVault.readSync(scratchDraftKey(localScope, qSolve)) ?? '');
      expect(stored?.version.revision).toBe(1);
      expect(stored?.version.mutationId).toBeUndefined();
    });
    const rows = scanRunEvidenceRows({ runId: RUN_ID, localScope, nodeIds: [qSolve], view: settledView });
    expect(rows[0]?.scratchpad.state).toBe('synced');
    expect(rows[0]?.issues).toEqual([]);
    await waitFor(() => expect(solveCard.querySelector('[data-scratchpad-keepalive="true"]')).toBeNull());
    unmount();

    // 第二层保护：即使直接硬卸载 KernelScratchpadPanel，已在途的 PUT 也绝不被 abort 且能写回确认后的 revision
    const directNode = 'q_r3_f3_direct';
    let directPutSignal: AbortSignal | null | undefined;
    let resolveDirectPut!: (resp: Response) => void;
    const directPutStarted = new Promise<void>((notify) => {
      vi.stubGlobal('fetch', vi.fn<typeof fetch>((input, init) => {
        const url = new URL(String(input), 'http://kernel.test');
        if (url.pathname.includes(`/api/v3/scratch-drafts/${RUN_ID}/${directNode}`) && (init?.method ?? 'GET').toUpperCase() === 'PUT') {
          directPutSignal = init?.signal;
          notify();
          return new Promise<Response>((resolve) => {
            resolveDirectPut = resolve;
          });
        }
        return Promise.resolve(Response.json({ ok: true, value: { revision: 0, document: null } }));
      }));
    });

    const { unmount: unmountDirect } = render(
      <KernelScratchpadPanel runId={RUN_ID} nodeId={directNode} scope={localScope} inputEnabled />,
    );
    const directCanvas = await screen.findByRole('img', { name: '独立演算纸画布' });
    mockBox(directCanvas, 800, 500);
    drawPenStroke(directCanvas, 41, 30, 40, 140, 110);
    await act(async () => {
      await directPutStarted;
    });
    unmountDirect();
    expect(directPutSignal?.aborted).toBe(false);

    await act(async () => {
      resolveDirectPut(Response.json({ ok: true, value: { status: 'saved', newRevision: 1 } }));
    });
    await waitFor(() => {
      const stored = parseStoredScratchpadVersion(inkDraftVault.readSync(scratchDraftKey(localScope, directNode)) ?? '');
      expect(stored?.version.revision).toBe(1);
      expect(stored?.version.mutationId).toBeUndefined();
    });
  });

  it('[R4-F1] 第 1 笔 PUT 在途时补画第 2 笔并卸载面板：PUT #1 返回 newRevision=1 后自动推进本机 revision 并链式上传第 2 笔至 revision=2（零 409 冲突、2 笔完整落云）', async () => {
    const localScope = resolveValidatedLocalScope({ namespaceId: NS_ID, principalId: STU_ID, runId: RUN_ID })!;

    for (const waitSecondDebounceBeforeUnmount of [false, true]) {
      const nodeId = waitSecondDebounceBeforeUnmount ? 'q_r4_f1_after_timer' : 'q_r4_f1_before_timer';
      let cloudRev = 0;
      let cloudStrokeCount = 0;
      let conflict409Count = 0;
      const putPayloads: Array<{ expectedRevision: number; mutationId: string; strokeCount: number }> = [];
      let resolvePut1!: (resp: Response) => void;
      let notifyPut1InFlight!: () => void;
      const put1InFlight = new Promise<void>((resolve) => {
        notifyPut1InFlight = resolve;
      });

      vi.stubGlobal('fetch', vi.fn<typeof fetch>((input, init) => {
        const url = new URL(String(input), 'http://kernel.test');
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.pathname === `/api/v3/scratch-drafts/${RUN_ID}/${nodeId}` && method === 'PUT') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            expectedRevision: number;
            mutationId: string;
            document: { ink: { strokes: unknown[] } };
          };
          putPayloads.push({
            expectedRevision: body.expectedRevision,
            mutationId: body.mutationId,
            strokeCount: body.document.ink.strokes.length,
          });
          if (putPayloads.length === 1) {
            notifyPut1InFlight();
            return new Promise<Response>((resolve) => {
              resolvePut1 = resolve;
            });
          }
          if (body.expectedRevision !== cloudRev) {
            conflict409Count += 1;
            return Promise.resolve(
              Response.json({ ok: false, error: 'REVISION_CONFLICT', message: '409' }, { status: 409 }),
            );
          }
          cloudRev += 1;
          cloudStrokeCount = body.document.ink.strokes.length;
          return Promise.resolve(
            Response.json({ ok: true, value: { status: 'saved', newRevision: cloudRev } }),
          );
        }
        return Promise.resolve(Response.json({ ok: true, value: { revision: cloudRev, document: null } }));
      }));

      const { unmount } = render(
        <KernelScratchpadPanel runId={RUN_ID} nodeId={nodeId} scope={localScope} inputEnabled />,
      );
      const canvas = await screen.findByRole('img', { name: '独立演算纸画布' });
      mockBox(canvas, 800, 500);

      // 第 1 笔进入网络在途态 (expectedRevision: 0, M1)
      drawPenStroke(canvas, 51, 20, 30, 120, 90);
      await act(async () => {
        await put1InFlight;
      });
      expect(putPayloads).toHaveLength(1);
      expect(putPayloads[0]?.expectedRevision).toBe(0);
      expect(putPayloads[0]?.strokeCount).toBe(1);

      // PUT #1 仍在途时画第 2 笔 (M2, 2 strokes, local revision=0)
      drawPenStroke(canvas, 52, 130, 95, 240, 175);
      await waitFor(() => expect(canvas.getAttribute('data-stroke-count')).toBe('2'));
      if (waitSecondDebounceBeforeUnmount) {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 340));
        });
      }

      // 卸载面板：绝不并发抢发 expectedRevision=0 的冲突 PUT
      unmount();
      expect(putPayloads).toHaveLength(1);

      // 放行 PUT #1 (cloudRev: 0 -> 1)：自动推进 M2 的 revision=1 并链式上传 PUT #2 (expectedRevision=1 -> newRevision=2)
      await act(async () => {
        cloudRev = 1;
        cloudStrokeCount = 1;
        resolvePut1(Response.json({ ok: true, value: { status: 'saved', newRevision: 1 } }));
      });

      await waitFor(() => {
        expect(putPayloads).toHaveLength(2);
        const stored = parseStoredScratchpadVersion(inkDraftVault.readSync(scratchDraftKey(localScope, nodeId)) ?? '');
        expect(stored?.version.revision).toBe(2);
        expect(stored?.version.mutationId).toBeUndefined();
        expect(stored?.version.document.ink.strokes).toHaveLength(2);
      });
      expect(conflict409Count).toBe(0);
      expect(putPayloads[1]?.expectedRevision).toBe(1);
      expect(putPayloads[1]?.strokeCount).toBe(2);
      expect(putPayloads[1]?.mutationId).not.toBe(putPayloads[0]?.mutationId);
      expect(cloudRev).toBe(2);
      expect(cloudStrokeCount).toBe(2);

      const rows = scanRunEvidenceRows({
        runId: RUN_ID,
        localScope,
        nodeIds: [nodeId as NodeId],
        view: makeView([nodeId as NodeId]),
      });
      expect(rows[0]?.scratchpad.state).toBe('synced');
      expect(rows[0]?.issues).toEqual([]);

      // 再次调用 flushStoredScratchpad 幂等直通 true，零额外请求、零自残 409
      const flushedOk = await flushStoredScratchpad(RUN_ID, nodeId, localScope);
      expect(flushedOk).toBe(true);
      expect(putPayloads).toHaveLength(2);
      expect(conflict409Count).toBe(0);
    }
  });

  it('[R4-F2] GET /review-facts 未返回前已开始盲编时：若服务端返回非空已有笔记 (revision=2) 绝不静默推进 noteRevision 绕过 CAS 409；若返回空 tombstone (revision=3) 则安全推进', async () => {
    const attemptId = '01950000-0000-7000-8000-000000000742';
    const nodeId = 'q_r4_f2_nonempty';
    const choiceItem = makeQuestionItem(nodeId as NodeId, 'choice', '解方程 $4x - 8 = 0$');

    let serverNote = {
      text: '【卡点】去分母漏乘常数项\n【笔记】原已保存的200字详细复盘步骤',
      stuckAt: '去分母漏乘常数项',
      errorCause: '',
      note: '原已保存的200字详细复盘步骤',
      revision: 2,
      updatedAt: '2026-12-13T10:00:00.000Z',
    };
    let resolveFacts!: (resp: Response) => void;
    const deferredFacts = new Promise<Response>((resolve) => {
      resolveFacts = resolve;
    });
    const putBodies: Array<Record<string, unknown>> = [];

    vi.stubGlobal('fetch', vi.fn<typeof fetch>((input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === `/api/student/attempts/${attemptId}/review-facts` && method === 'GET') {
        return deferredFacts;
      }
      if (url.pathname === `/api/student/attempts/${attemptId}/review-facts/${nodeId}` && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        putBodies.push(body);
        if (body.expectedRevision !== serverNote.revision) {
          return Promise.resolve(
            Response.json(
              { ok: false, error: 'REVISION_CONFLICT', message: '笔记已在另一处更新，请刷新后再保存。' },
              { status: 409 },
            ),
          );
        }
        serverNote = {
          text: String(body.text ?? ''),
          stuckAt: String(body.stuckAt ?? ''),
          errorCause: String(body.errorCause ?? ''),
          note: String(body.note ?? ''),
          revision: serverNote.revision + 1,
          updatedAt: '2026-12-13T10:05:00.000Z',
        };
        return Promise.resolve(Response.json({ ok: true, data: null }));
      }
      if (url.pathname.startsWith('/api/v3/scratch-drafts/')) {
        return Promise.resolve(Response.json({ ok: true, value: { revision: 0, document: null } }));
      }
      return Promise.resolve(Response.json({ ok: true, data: { questionFacts: [], rounds: [] } }));
    }));

    const attId = 'att_r4_f2' as AttemptId;
    const deliveryFact: DeliveryFact = {
      envelopeVersion: 1, payloadVersion: 1, kind: 'delivery', factId: 'del_r4_f2' as DeliveryId,
      runSeq: 1, runId: RUN_ID, operationId: 'op_r4_f2' as OperationId,
      payloadHash: ('sha256:jcs-v1:' + 'c'.repeat(64)) as DeliveryFact['payloadHash'],
      actorOpaqueId: 'opq_r4' as ActorOpaqueId, actorKind: 'human', recordedAt: '2026-12-13T08:00:00.000Z',
      nodeId: nodeId as NodeId, attemptId: attId, isPostReveal: false,
      entries: [{ slotId: SLOT_RESP, payload: { kind: 'scalar', value: JSON.stringify({ kind: 'choice', index: 0 }) } }],
    };
    const settledNode: ProjectedNodeView = {
      ...makeOpenNode(nodeId as NodeId), completed: true, attemptCount: 1, canStartNewAttempt: false, allowedCommands: [],
      feedback: { verdictFields: { outcome: 'incorrect' }, assets: { answer: { kind: 'choice', index: 1 }, solution: 'x = 2' } },
      attempts: [{ attemptId: attId, sequence: 1, deliveries: [deliveryFact] }],
    };

    function R4F2Harness() {
      const supp = useAttemptReviewSupplementalData({
        enabled: true, attemptId, baseUrl: '', runId: RUN_ID, publicItems: new Map(),
      });
      return (
        <KernelReviewWorkspaceContext.Provider value={{
          runId: RUN_ID, reviewAttemptId: attemptId, baseUrl: '', readOnly: true, answersReleased: true,
          questionNoByNodeId: new Map([[nodeId, 1]]), reviewFactByNodeId: supp.reviewFactByNodeId,
          rubricByNodeId: supp.rubricByNodeId, onCorrectionSaved: supp.updateCorrectionNote,
          onRubricUpdated: supp.updateRubricReview,
        }}>
          <div data-testid="r4-facts-loaded">{supp.reviewFactByNodeId.has(nodeId) ? 'loaded' : 'loading'}</div>
          <KernelNodeFeedbackSection
            nodeSpec={{ nodeId: nodeId as NodeId, materialRefs: [], slots: [{ slotId: SLOT_RESP, acceptKinds: ['scalar'] }] }}
            nodeView={settledNode}
            primarySlot={{ slotId: SLOT_RESP, acceptKinds: ['scalar'] }}
            primaryItem={choiceItem}
            publicItems={new Map()}
          />
        </KernelReviewWorkspaceContext.Provider>
      );
    }

    const { unmount } = render(<MemoryRouter><R4F2Harness /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: '原题重做订正' }));
    fireEvent.change(screen.getByLabelText('卡在哪一步'), { target: { value: '未见旧笔记时的盲写卡点' } });
    fireEvent.change(screen.getByLabelText('补充订正笔记'), { target: { value: '短笔记草稿' } });

    // GET /review-facts 返回非空已有笔记 (revision: 2)
    await act(async () => {
      resolveFacts(Response.json({
        ok: true,
        data: {
          questions: [{
            nodeId, questionNo: 1, stemMd: '解方程 $4x - 8 = 0$',
            studentFlag: null, canFlag: false, canCorrect: true, correction: serverNote,
          }],
        },
      }));
    });
    await waitFor(() => expect(screen.getByTestId('r4-facts-loaded')).toHaveTextContent('loaded'));

    // 点击保存：必须以编辑基线 expectedRevision: 0 提交并触发 CAS 409 告警，绝不伪造 expectedRevision: 2 静默覆盖服务端 200 字复盘
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '保存订正笔记' }));
    });
    await waitFor(() => expect(putBodies).toHaveLength(1));
    expect(putBodies[0]?.expectedRevision).toBe(0);
    expect(await screen.findByRole('alert')).toHaveTextContent('笔记已在另一处更新，请刷新后再保存。');
    expect(serverNote.note).toBe('原已保存的200字详细复盘步骤');
    expect(serverNote.revision).toBe(2);
    unmount();

    // 对称分支：若服务端返回已清空的空 tombstone (revision: 3, text: '')，则安全推进 expectedRevision=3 无冲突保存
    const meta = parseQuestionSlotMeta(choiceItem);
    const tombstonePuts: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      if (url.pathname === `/api/student/attempts/${attemptId}/review-facts/${nodeId}` && (init?.method ?? 'GET').toUpperCase() === 'PUT') {
        tombstonePuts.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      }
      return Response.json({ ok: true, data: null });
    }));
    const { rerender } = render(
      <KernelCorrectionWorkspace
        runId={RUN_ID} nodeId={nodeId} attemptId={attemptId} questionNo={1} stemMd="第 1 题"
        meta={meta} releasedAnswers={{ kind: 'choice', index: 1 }} fallbackAnswerText="B"
        studentOriginalDisplay="A" solutionMarkdowns={[]} canSaveCorrectionNote spoilerVisible={false}
        onSpoilerVisibleChange={() => {}} initialFact={undefined}
      />,
    );
    fireEvent.change(screen.getByLabelText('补充订正笔记'), { target: { value: '基于空墓碑继续写的新笔记' } });
    rerender(
      <KernelCorrectionWorkspace
        runId={RUN_ID} nodeId={nodeId} attemptId={attemptId} questionNo={1} stemMd="第 1 题"
        meta={meta} releasedAnswers={{ kind: 'choice', index: 1 }} fallbackAnswerText="B"
        studentOriginalDisplay="A" solutionMarkdowns={[]} canSaveCorrectionNote spoilerVisible={false}
        onSpoilerVisibleChange={() => {}}
        initialFact={{
          nodeId, questionNo: 1, stemMd: '第 1 题', studentFlag: null, canFlag: false, canCorrect: true,
          correction: { text: '', stuckAt: '', errorCause: '', note: '', revision: 3, updatedAt: '2026-12-13T11:00:00.000Z' },
        }}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '保存订正笔记' }));
    });
    await waitFor(() => expect(tombstonePuts).toHaveLength(1));
    expect(tombstonePuts[0]?.expectedRevision).toBe(3);
  });
});
