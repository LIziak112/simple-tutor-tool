// @vitest-environment jsdom
import type {
  ActorOpaqueId, AttemptId, DeliveryFact, DeliveryId, NamespaceId,
  NodeId, OperationId, PrincipalId, ProjectedNodeView, ProjectedView, RunId, SlotId,
} from '@learning-kernel/core';
import {
  OwnClassKernelClient, type PublicRunSpec, parseQuestionSlotMeta, type RunBootstrapData,
} from '@ownclass/web-sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { NoteDoc, StudentCorrectionNote, StudentQuestionReviewFact } from '@tutor/contract';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inkDraftVault, resetInkDraftVaultForTest } from '../ink-vault/ink-draft-vault.js';
import { useAttemptReviewSupplementalData } from '../KernelAttemptResultSummary.js';
import { KernelAttemptWorkspace, resolveValidatedLocalScope } from '../KernelAttemptWorkspace.js';
import { KernelCorrectionWorkspace, KernelReviewWorkspaceContext } from '../KernelCorrectionWorkspace.js';
import { KernelNodeFeedbackSection } from '../KernelNodeFeedbackSection.js';
import { kernelEvidenceSyncLedger } from '../kernel-evidence-sync-ledger.js';
import { parseStoredScratchpadVersion, scratchDraftKey } from '../scratchpad-doc-repair.js';
import { resetScratchpadInflightForTest } from '../scratchpad-inflight-coordinator.js';

const RUN_ID = '01950000-0000-7000-8000-000000000505' as RunId;
const NS_ID = 'ns_wave4_r5' as NamespaceId;
const STU_ID = 'stu_wave4_r5' as PrincipalId;
const SLOT_RESP = 'response' as SlotId;

function makeOpenNode(nodeId: NodeId): ProjectedNodeView {
  return {
    nodeId, active: true, unlocked: true, completed: false, hasPendingEval: false,
    attemptCount: 0, canStartNewAttempt: true, allowedCommands: ['submit_delivery'], attempts: [],
  };
}

function makeDeliveredNode(nodeId: NodeId, scalarVal: string, runSeq = 1, opId?: string): ProjectedNodeView {
  const attId = `att_${nodeId}` as AttemptId;
  const delivery: DeliveryFact = {
    envelopeVersion: 1, payloadVersion: 1, kind: 'delivery', factId: `dlv_${nodeId}_${runSeq}` as DeliveryId,
    runSeq, runId: RUN_ID, operationId: (opId ?? `op_${nodeId}`) as OperationId,
    payloadHash: ('sha256:jcs-v1:' + 'a'.repeat(64)) as DeliveryFact['payloadHash'],
    actorOpaqueId: 'opq_r5' as ActorOpaqueId, actorKind: 'human', recordedAt: '2026-12-13T09:00:00.000Z',
    nodeId, attemptId: attId, isPostReveal: false,
    entries: [{ slotId: SLOT_RESP, payload: { kind: 'scalar', value: scalarVal } }],
  };
  return {
    ...makeOpenNode(nodeId), completed: true, attemptCount: 1,
    allowedCommands: ['submit_delivery'],
    attempts: [{ attemptId: attId, sequence: 1, deliveries: [delivery] }],
  };
}

function makeView(nodeIds: readonly NodeId[], runSeq = 1): ProjectedView {
  return {
    runId: RUN_ID, policyRevision: 1, deadlineRevision: 1, runCompleted: false, deadlinePassed: false,
    projectionVersion: { restoreIncarnation: 1, runSeq, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 },
    nodes: Object.fromEntries(nodeIds.map((id) => [id, makeOpenNode(id)])),
  };
}

function makeQuestionItem(nodeId: NodeId, type: 'solve' | 'choice', stemMd: string): RunBootstrapData['publicItems'][number] {
  return {
    schemaVersion: 1, namespaceId: NS_ID, itemId: nodeId as never, version: '1.0.0' as never,
    kind: `ownclass.question.${type}`, visibility: 'public',
    publicPayload: {
      id: String(nodeId), type, difficulty: 3, knowledge: ['一元二次方程'], stemMd,
      ...(type === 'choice' ? { options: ['x = 1', 'x = 2'] } : {}), hintCount: 0,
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

function makeTwoNodeSpec(q1: NodeId, q2: NodeId): PublicRunSpec {
  return {
    specId: 'spec_wave4_r5', version: '1.0.0',
    nodes: [
      { nodeId: q1, materialRefs: [], slots: [{ slotId: SLOT_RESP, itemRef: { itemId: q1 as never, version: '1.0.0' as never }, acceptKinds: ['scalar', 'artifact_ref'], artifactDriverId: 'ownclass.ink' }] },
      { nodeId: q2, materialRefs: [], slots: [{ slotId: SLOT_RESP, itemRef: { itemId: q2 as never, version: '1.0.0' as never }, acceptKinds: ['scalar'] }] },
    ],
  };
}

describe('Wave 4 R5/R6 Concurrency & Epoch Regressions — R5-F1 / R5-F2 / R5-F3 / R6-F1', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    resetScratchpadInflightForTest();
    kernelEvidenceSyncLedger.resetForTest();
    resetInkDraftVaultForTest();
  });

  afterEach(() => {
    cleanup();
    resetScratchpadInflightForTest();
    kernelEvidenceSyncLedger.resetForTest();
    resetInkDraftVaultForTest();
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('[R5-F1A] ?layout=single 下 Q1 -> Q2 -> Q1 重挂载时，Instance A 在途 PUT #1 确认后同步刷新同页 localSnapshot 与 revision：补画第 2 笔本机已存且零 409', async () => {
    const q1 = 'q_r5_1a_1' as NodeId;
    const q2 = 'q_r5_1a_2' as NodeId;
    const localScope = resolveValidatedLocalScope({ namespaceId: NS_ID, principalId: STU_ID, runId: RUN_ID })!;
    const spec = makeTwoNodeSpec(q1, q2);
    const publicItems = new Map([
      [`${q1}@1.0.0`, makeQuestionItem(q1, 'solve', '第 1 题：解方程 $x^2 - 4 = 0$')],
      [`${q2}@1.0.0`, makeQuestionItem(q2, 'choice', '第 2 题：选择正确解')],
    ]);

    let cloudRev = 0;
    let cloudDoc: NoteDoc | null = null;
    let conflict409Count = 0;
    const putHistory: Array<{ expectedRevision: number; strokeCount: number; status: number }> = [];
    let releasePut1Response: (() => void) | undefined;
    let notifyPut1Started!: () => void;
    const put1Started = new Promise<void>((resolve) => { notifyPut1Started = resolve; });

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === `/api/v3/scratch-drafts/${RUN_ID}/${q1}`) {
        if (method === 'GET') return Response.json({ ok: true, value: { revision: cloudRev, document: cloudDoc } });
        if (method === 'PUT') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { expectedRevision: number; document: NoteDoc };
          const idx = putHistory.length;
          putHistory.push({ expectedRevision: body.expectedRevision, strokeCount: body.document.ink.strokes.length, status: 0 });
          if (idx === 0) {
            notifyPut1Started();
            await new Promise<void>((resolve) => { releasePut1Response = resolve; });
          }
          if (body.expectedRevision !== cloudRev) {
            conflict409Count += 1;
            putHistory[idx]!.status = 409;
            return Response.json({ ok: false, error: 'REVISION_CONFLICT' }, { status: 409 });
          }
          cloudRev += 1;
          cloudDoc = body.document;
          putHistory[idx]!.status = 200;
          return Response.json({ ok: true, value: { status: 'saved', newRevision: cloudRev } });
        }
      }
      if (url.pathname.includes('/answer-drafts/')) {
        const body = method === 'PUT' ? (JSON.parse(String(init?.body ?? '{}')) as { expectedRevision?: number; value?: unknown }) : {};
        return Response.json({ ok: true, data: { revision: method === 'PUT' ? (body.expectedRevision ?? 0) + 1 : 0, value: body.value ?? null } });
      }
      if (url.pathname.includes('/api/v3/scratch-drafts/')) return Response.json({ ok: true, value: { revision: 0, document: null } });
      if (url.pathname.includes('/api/v3/annotations/')) return Response.json({ ok: true, value: { revision: 0, draft: null } });
      return Response.json({ ok: true, value: { acceptedCount: 0 } });
    }));

    const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl: globalThis.fetch });
    render(
      <MemoryRouter initialEntries={['/?layout=single']}>
        <KernelAttemptWorkspace runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID} spec={spec} publicItems={publicItems} client={client} initialView={makeView([q1, q2])} />
      </MemoryRouter>,
    );

    const q1CardA = await waitFor(() => document.getElementById(`node-${q1}`)!);
    fireEvent.click(within(q1CardA).getByRole('button', { name: '草稿' }));
    const regionA = await within(q1CardA).findByRole('region', { name: '本题独立演算纸' });
    const canvasA = within(regionA).getByRole('img', { name: '独立演算纸画布' });
    mockBox(canvasA, 800, 500);
    drawPenStroke(canvasA, 61, 30, 40, 150, 120);

    await act(async () => { await put1Started; });
    expect(putHistory).toHaveLength(1);
    expect(putHistory[0]?.expectedRevision).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: '下一题' }));
    await screen.findByText(/第 2 题：选择正确解/);
    fireEvent.click(screen.getByRole('button', { name: '上一题' }));

    const q1CardB = await waitFor(() => document.getElementById(`node-${q1}`)!);
    const regionB = await within(q1CardB).findByRole('region', { name: '本题独立演算纸' });
    const canvasB = await within(regionB).findByRole('img', { name: '独立演算纸画布' });
    mockBox(canvasB, 800, 500);

    await act(async () => { releasePut1Response?.(); });
    await waitFor(() => {
      expect(within(regionB).getByRole('status')).toHaveTextContent('本机已存 · 云端已确认 v1');
    });

    drawPenStroke(canvasB, 62, 160, 130, 290, 210);
    await waitFor(() => expect(canvasB.getAttribute('data-stroke-count')).toBe('2'));
    await waitFor(() => {
      expect(within(regionB).getByRole('status')).toHaveTextContent('本机已存 · 云端已确认 v2');
    });

    expect(conflict409Count).toBe(0);
    expect(putHistory).toHaveLength(2);
    expect(putHistory[1]).toEqual({ expectedRevision: 1, strokeCount: 2, status: 200 });
    const stored = parseStoredScratchpadVersion(inkDraftVault.readSync(scratchDraftKey(localScope, q1)) ?? '');
    expect(stored?.version.revision).toBe(2);
    expect(stored?.version.mutationId).toBeUndefined();
    expect(stored?.version.document.ink.strokes).toHaveLength(2);
  });

  it('[R5-F1B] ?layout=single 下 Q1 在途 PUT #1 + 待传第 2 笔切到 Q2 点「交卷」：单飞队列串行等待 PUT #1 后以 expectedRevision=1 上传第 2 笔，零 409 误拦弹窗并完成交卷', async () => {
    const q1 = 'q_r5_1b_1' as NodeId;
    const q2 = 'q_r5_1b_2' as NodeId;
    const localScope = resolveValidatedLocalScope({ namespaceId: NS_ID, principalId: STU_ID, runId: RUN_ID })!;
    const spec = makeTwoNodeSpec(q1, q2);
    const publicItems = new Map([
      [`${q1}@1.0.0`, makeQuestionItem(q1, 'solve', '第 1 题：求解 $x$')],
      [`${q2}@1.0.0`, makeQuestionItem(q2, 'choice', '第 2 题：选出 $x=1$')],
    ]);

    let cloudRev = 0;
    let cloudDoc: NoteDoc | null = null;
    let conflict409Count = 0;
    const putHistory: Array<{ expectedRevision: number; strokeCount: number; status: number }> = [];
    let releasePut1Response: (() => void) | undefined;
    let notifyPut1Started!: () => void;
    const put1Started = new Promise<void>((resolve) => { notifyPut1Started = resolve; });
    let runSeq = 1;
    let viewState = makeView([q1, q2], runSeq);
    const onHostSubmit = vi.fn(async () => undefined);

    const fetchStub = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === `/api/v3/scratch-drafts/${RUN_ID}/${q1}`) {
        if (method === 'GET') return Response.json({ ok: true, value: { revision: cloudRev, document: cloudDoc } });
        if (method === 'PUT') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { expectedRevision: number; document: NoteDoc };
          const idx = putHistory.length;
          putHistory.push({ expectedRevision: body.expectedRevision, strokeCount: body.document.ink.strokes.length, status: 0 });
          if (idx === 0) {
            cloudRev = 1;
            cloudDoc = body.document;
            putHistory[0]!.status = 200;
            notifyPut1Started();
            await new Promise<void>((resolve) => { releasePut1Response = resolve; });
            return Response.json({ ok: true, value: { status: 'saved', newRevision: 1 } });
          }
          if (body.expectedRevision !== cloudRev) {
            conflict409Count += 1;
            putHistory[idx]!.status = 409;
            return Response.json({ ok: false, error: 'REVISION_CONFLICT' }, { status: 409 });
          }
          cloudRev += 1;
          cloudDoc = body.document;
          putHistory[idx]!.status = 200;
          return Response.json({ ok: true, value: { status: 'saved', newRevision: cloudRev } });
        }
      }
      if (url.pathname.endsWith('/commands') && method === 'POST') {
        const cmd = JSON.parse(String(init?.body ?? '{}')) as {
          nodeId: NodeId; operationId?: string; entries?: Array<{ payload?: { value?: string } }>;
        };
        runSeq += 1;
        const val = cmd.entries?.[0]?.payload?.value ?? 'ok';
        viewState = {
          ...viewState,
          projectionVersion: { restoreIncarnation: 1, runSeq, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 },
          nodes: { ...viewState.nodes, [cmd.nodeId]: makeDeliveredNode(cmd.nodeId, val, runSeq, cmd.operationId) },
        };
        return Response.json({ ok: true, value: { fact: null, view: viewState } });
      }
      if (url.pathname.includes('/answer-drafts/')) {
        const body = method === 'PUT' ? (JSON.parse(String(init?.body ?? '{}')) as { expectedRevision?: number; value?: unknown }) : {};
        return Response.json({
          ok: true,
          data: { revision: method === 'PUT' ? (body.expectedRevision ?? 0) + 1 : 0, value: body.value ?? null },
        });
      }
      if (url.pathname.includes('/scratch-drafts/')) return Response.json({ ok: true, value: { revision: 0, document: null } });
      if (url.pathname.includes('/annotations/')) return Response.json({ ok: true, value: { revision: 0, draft: null } });
      return Response.json({ ok: true, value: { acceptedCount: 0 } });
    });
    vi.stubGlobal('fetch', fetchStub);

    const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl: fetchStub });
    render(
      <MemoryRouter initialEntries={['/?layout=single']}>
        <KernelAttemptWorkspace runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID} spec={spec} publicItems={publicItems} client={client} initialView={viewState} onSubmitAttempt={onHostSubmit} />
      </MemoryRouter>,
    );

    const q1Card = await waitFor(() => document.getElementById(`node-${q1}`)!);
    fireEvent.change(within(q1Card).getByRole('textbox'), { target: { value: 'x=2' } });

    fireEvent.click(within(q1Card).getByRole('button', { name: '草稿' }));
    const region = await within(q1Card).findByRole('region', { name: '本题独立演算纸' });
    const canvas = within(region).getByRole('img', { name: '独立演算纸画布' });
    mockBox(canvas, 800, 500);
    drawPenStroke(canvas, 71, 20, 30, 140, 95);
    await act(async () => { await put1Started; });

    drawPenStroke(canvas, 72, 150, 105, 260, 180);
    await waitFor(() => expect(canvas.getAttribute('data-stroke-count')).toBe('2'));

    fireEvent.click(screen.getByRole('button', { name: '下一题' }));
    fireEvent.click(await screen.findByRole('radio', { name: /x = 1/ }));

    fireEvent.click(screen.getByRole('button', { name: '交卷' }));
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });

    expect(putHistory).toHaveLength(1);
    expect(conflict409Count).toBe(0);
    expect(screen.queryByRole('dialog')).toBeNull();

    await act(async () => { releasePut1Response?.(); });

    await waitFor(() => expect(onHostSubmit).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(conflict409Count).toBe(0);
    expect(putHistory).toHaveLength(2);
    expect(putHistory[1]).toEqual({ expectedRevision: 1, strokeCount: 2, status: 200 });
    const stored = parseStoredScratchpadVersion(inkDraftVault.readSync(scratchDraftKey(localScope, q1)) ?? '');
    expect(stored?.version.revision).toBe(2);
    expect(stored?.version.mutationId).toBeUndefined();
  });

  it('[R6-F1] Q1 (PUT #1 committed on server, response in flight + stroke 2 pending) -> Q2 -> Q1 -> Submit must wait for single-flight PUT without false conflict', async () => {
    const q1 = 'q_r6_f1_1' as NodeId;
    const q2 = 'q_r6_f1_2' as NodeId;
    const localScope = resolveValidatedLocalScope({ namespaceId: NS_ID, principalId: STU_ID, runId: RUN_ID })!;
    const spec = makeTwoNodeSpec(q1, q2);
    const publicItems = new Map([
      [`${q1}@1.0.0`, makeQuestionItem(q1, 'solve', '第 1 题：解方程 $x - 2 = 0$')],
      [`${q2}@1.0.0`, makeQuestionItem(q2, 'choice', '第 2 题：选择 $x=1$')],
    ]);

    let cloudRev = 0;
    let cloudDoc: NoteDoc | null = null;
    let conflict409Count = 0;
    const putHistory: Array<{ expectedRevision: number; strokeCount: number; status: number }> = [];
    let releasePut1Response: (() => void) | undefined;
    let notifyPut1Started!: () => void;
    const put1Started = new Promise<void>((resolve) => { notifyPut1Started = resolve; });
    let runSeq = 1;
    let viewState = makeView([q1, q2], runSeq);
    const onHostSubmit = vi.fn(async () => undefined);

    const fetchStub = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === `/api/v3/scratch-drafts/${RUN_ID}/${q1}`) {
        if (method === 'GET') return Response.json({ ok: true, value: { revision: cloudRev, document: cloudDoc } });
        if (method === 'PUT') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { expectedRevision: number; document: NoteDoc };
          const idx = putHistory.length;
          putHistory.push({ expectedRevision: body.expectedRevision, strokeCount: body.document.ink.strokes.length, status: 0 });
          if (idx === 0) {
            cloudRev = 1;
            cloudDoc = body.document;
            putHistory[0]!.status = 200;
            notifyPut1Started();
            await new Promise<void>((resolve) => { releasePut1Response = resolve; });
            return Response.json({ ok: true, value: { status: 'saved', newRevision: 1 } });
          }
          if (body.expectedRevision !== cloudRev) {
            conflict409Count += 1;
            putHistory[idx]!.status = 409;
            return Response.json({ ok: false, error: 'REVISION_CONFLICT' }, { status: 409 });
          }
          cloudRev += 1;
          cloudDoc = body.document;
          putHistory[idx]!.status = 200;
          return Response.json({ ok: true, value: { status: 'saved', newRevision: cloudRev } });
        }
      }
      if (url.pathname.endsWith('/commands') && method === 'POST') {
        const cmd = JSON.parse(String(init?.body ?? '{}')) as {
          nodeId: NodeId; operationId?: string; entries?: Array<{ payload?: { value?: string } }>;
        };
        runSeq += 1;
        const val = cmd.entries?.[0]?.payload?.value ?? 'ok';
        viewState = {
          ...viewState,
          projectionVersion: { restoreIncarnation: 1, runSeq, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 },
          nodes: { ...viewState.nodes, [cmd.nodeId]: makeDeliveredNode(cmd.nodeId, val, runSeq, cmd.operationId) },
        };
        return Response.json({ ok: true, value: { fact: null, view: viewState } });
      }
      if (url.pathname.includes('/answer-drafts/')) {
        const body = method === 'PUT' ? (JSON.parse(String(init?.body ?? '{}')) as { expectedRevision?: number; value?: unknown }) : {};
        return Response.json({
          ok: true,
          data: { revision: method === 'PUT' ? (body.expectedRevision ?? 0) + 1 : 0, value: body.value ?? null },
        });
      }
      if (url.pathname.includes('/scratch-drafts/')) return Response.json({ ok: true, value: { revision: 0, document: null } });
      if (url.pathname.includes('/annotations/')) return Response.json({ ok: true, value: { revision: 0, draft: null } });
      return Response.json({ ok: true, value: { acceptedCount: 0 } });
    });
    vi.stubGlobal('fetch', fetchStub);

    const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl: fetchStub });
    render(
      <MemoryRouter initialEntries={['/?layout=single']}>
        <KernelAttemptWorkspace runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID} spec={spec} publicItems={publicItems} client={client} initialView={viewState} onSubmitAttempt={onHostSubmit} />
      </MemoryRouter>,
    );

    const q1CardA = await waitFor(() => document.getElementById(`node-${q1}`)!);
    fireEvent.change(within(q1CardA).getByRole('textbox'), { target: { value: 'x=2' } });
    fireEvent.click(within(q1CardA).getByRole('button', { name: '草稿' }));
    const regionA = await within(q1CardA).findByRole('region', { name: '本题独立演算纸' });
    const canvasA = within(regionA).getByRole('img', { name: '独立演算纸画布' });
    mockBox(canvasA, 800, 500);

    drawPenStroke(canvasA, 81, 20, 30, 140, 95);
    await act(async () => { await put1Started; });

    drawPenStroke(canvasA, 82, 150, 105, 260, 180);
    await waitFor(() => expect(canvasA.getAttribute('data-stroke-count')).toBe('2'));

    fireEvent.click(screen.getByRole('button', { name: '下一题' }));
    fireEvent.click(await screen.findByRole('radio', { name: /x = 1/ }));
    fireEvent.click(screen.getByRole('button', { name: '上一题' }));

    const q1CardB = await waitFor(() => document.getElementById(`node-${q1}`)!);
    const regionB = await within(q1CardB).findByRole('region', { name: '本题独立演算纸' });
    const canvasB = await within(regionB).findByRole('img', { name: '独立演算纸画布' });
    expect(canvasB.getAttribute('data-stroke-count')).toBe('2');

    await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
    expect(screen.queryByRole('button', { name: '采用云端演算纸' })).toBeNull();
    expect(screen.queryByRole('button', { name: '用本机演算纸覆盖云端' })).toBeNull();
    expect(conflict409Count).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: '交卷' }));
    await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText(/演草纸存在云端版本冲突/)).toBeNull();
    expect(onHostSubmit).not.toHaveBeenCalled();

    await act(async () => { releasePut1Response?.(); });

    await waitFor(() => expect(onHostSubmit).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: '采用云端演算纸' })).toBeNull();
    expect(screen.queryByRole('button', { name: '用本机演算纸覆盖云端' })).toBeNull();
    expect(conflict409Count).toBe(0);
    expect(putHistory).toEqual([
      { expectedRevision: 0, strokeCount: 1, status: 200 },
      { expectedRevision: 1, strokeCount: 2, status: 200 },
    ]);
    const stored = parseStoredScratchpadVersion(inkDraftVault.readSync(scratchDraftKey(localScope, q1)) ?? '');
    expect(stored?.version.revision).toBe(2);
    expect(stored?.version.mutationId).toBeUndefined();
    expect(stored?.version.document.ink.strokes).toHaveLength(2);
  });

  it('[R5-F2] 订正工作台保存 q1 (revision: 4) 在途时切到 q2 (correction: null)：q2 立即解除 busy，且 q1 返回后仅更新父级 q1 台账而不污染 q2 输入或 expectedRevision', async () => {
    const attemptId = '01950000-0000-7000-8000-000000000852';
    const q1 = 'q_r5_f2_1';
    const q2 = 'q_r5_f2_2';
    const meta = parseQuestionSlotMeta(makeQuestionItem(q1 as NodeId, 'choice', '第 1 题'));

    let resolveQ1Put!: (resp: Response) => void;
    const putCalls: Array<{ nodeId: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', vi.fn<typeof fetch>((input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname.startsWith(`/api/student/attempts/${attemptId}/review-facts/`) && method === 'PUT') {
        const targetId = url.pathname.split('/').at(-1)!;
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        putCalls.push({ nodeId: targetId, body });
        if (targetId === q1) return new Promise<Response>((resolve) => { resolveQ1Put = resolve; });
        return Promise.resolve(Response.json({ ok: true, data: null }));
      }
      if (url.pathname.startsWith('/api/v3/scratch-drafts/')) {
        return Promise.resolve(Response.json({ ok: true, value: { revision: 0, document: null } }));
      }
      return Promise.resolve(Response.json({ ok: true, data: null }));
    }));

    const savedByNode = new Map<string, StudentCorrectionNote | null>();
    const onCorrectionSaved = vi.fn((nid: string, corr: StudentCorrectionNote | null) => { savedByNode.set(nid, corr); });
    const q1Fact: StudentQuestionReviewFact = {
      nodeId: q1, questionNo: 1, stemMd: '第 1 题', studentFlag: null, canFlag: false, canCorrect: true,
      correction: { text: '【笔记】q1 旧反思', stuckAt: '', errorCause: '', note: 'q1 旧反思', revision: 4, updatedAt: '2026-12-13T10:00:00.000Z' },
    };
    const q2Fact: StudentQuestionReviewFact = {
      nodeId: q2, questionNo: 2, stemMd: '第 2 题', studentFlag: null, canFlag: false, canCorrect: true, correction: null,
    };

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <KernelCorrectionWorkspace
          runId={RUN_ID} nodeId={q1} attemptId={attemptId} questionNo={1} stemMd="第 1 题"
          meta={meta} releasedAnswers={{ kind: 'choice', index: 1 }} fallbackAnswerText="B" studentOriginalDisplay="A"
          solutionMarkdowns={[]} canSaveCorrectionNote spoilerVisible={false} onSpoilerVisibleChange={() => {}}
          initialFact={q1Fact} onCorrectionSaved={onCorrectionSaved}
        />
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByLabelText('补充订正笔记'), { target: { value: 'q1 新保存的第5版反思' } });
    fireEvent.click(screen.getByRole('button', { name: '保存订正笔记' }));
    await waitFor(() => expect(putCalls).toHaveLength(1));
    expect(putCalls[0]).toMatchObject({ nodeId: q1, body: { expectedRevision: 4 } });
    expect(screen.getByRole('button', { name: '正在保存…' })).toBeDisabled();

    rerender(
      <QueryClientProvider client={qc}>
        <KernelCorrectionWorkspace
          runId={RUN_ID} nodeId={q2} attemptId={attemptId} questionNo={2} stemMd="第 2 题"
          meta={meta} releasedAnswers={{ kind: 'choice', index: 1 }} fallbackAnswerText="B" studentOriginalDisplay="A"
          solutionMarkdowns={[]} canSaveCorrectionNote spoilerVisible={false} onSpoilerVisibleChange={() => {}}
          initialFact={q2Fact} onCorrectionSaved={onCorrectionSaved}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByRole('button', { name: '保存订正笔记' })).toBeEnabled();
    expect((screen.getByLabelText('补充订正笔记') as HTMLTextAreaElement).disabled).toBe(false);
    expect((screen.getByLabelText('补充订正笔记') as HTMLTextAreaElement).value).toBe('');

    await act(async () => { resolveQ1Put(Response.json({ ok: true, data: null })); });
    expect(savedByNode.get(q1)?.revision).toBe(5);
    expect(savedByNode.get(q1)?.note).toBe('q1 新保存的第5版反思');
    expect((screen.getByLabelText('补充订正笔记') as HTMLTextAreaElement).value).toBe('');
    expect(screen.queryByText('错因订正笔记已保存')).toBeNull();

    fireEvent.change(screen.getByLabelText('补充订正笔记'), { target: { value: 'q2 独立首次订正' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存订正笔记' })); });
    await waitFor(() => expect(putCalls).toHaveLength(2));
    expect(putCalls[1]).toMatchObject({ nodeId: q2, body: { expectedRevision: 0, note: 'q2 独立首次订正' } });
  });

  it('[R5-F3] 初始 GET /review-facts 返回前已完成订正保存 (revision: 1)：迟到的 pre-PUT GET (correction: null) 绝不回退 correctedNodeIds 或引发重开 409', async () => {
    const attemptId = '01950000-0000-7000-8000-000000000853';
    const nodeId = 'q_r5_f3_1';
    const choiceItem = makeQuestionItem(nodeId as NodeId, 'choice', '解方程 $3x - 6 = 0$');

    let serverRevision = 0;
    let resolveInitialGet!: (resp: Response) => void;
    const deferredInitialGet = new Promise<Response>((resolve) => { resolveInitialGet = resolve; });
    const putHistory: Array<{ expectedRevision: number; text: string; status: number }> = [];

    vi.stubGlobal('fetch', vi.fn<typeof fetch>((input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === `/api/student/attempts/${attemptId}/review-facts` && method === 'GET') return deferredInitialGet;
      if (url.pathname === `/api/student/attempts/${attemptId}/review-facts/${nodeId}` && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { expectedRevision: number; text: string };
        if (body.expectedRevision !== serverRevision) {
          putHistory.push({ expectedRevision: body.expectedRevision, text: body.text, status: 409 });
          return Promise.resolve(Response.json({ ok: false, error: 'REVISION_CONFLICT', message: '版本冲突 409' }, { status: 409 }));
        }
        serverRevision += 1;
        putHistory.push({ expectedRevision: body.expectedRevision, text: body.text, status: 200 });
        return Promise.resolve(Response.json({ ok: true, data: null }));
      }
      if (url.pathname.startsWith('/api/v3/scratch-drafts/')) {
        return Promise.resolve(Response.json({ ok: true, value: { revision: 0, document: null } }));
      }
      return Promise.resolve(Response.json({ ok: true, data: { questionFacts: [], rounds: [] } }));
    }));

    const settledNode: ProjectedNodeView = {
      ...makeDeliveredNode(nodeId as NodeId, JSON.stringify({ kind: 'choice', index: 0 })),
      canStartNewAttempt: false, allowedCommands: [],
      feedback: { verdictFields: { outcome: 'incorrect' }, assets: { answer: { kind: 'choice', index: 1 }, solution: 'x = 2' } },
    };

    function R5F3Harness() {
      const supp = useAttemptReviewSupplementalData({ enabled: true, attemptId, baseUrl: '', runId: RUN_ID, publicItems: new Map() });
      const fact = supp.reviewFactByNodeId.get(nodeId);
      return (
        <KernelReviewWorkspaceContext.Provider value={{
          runId: RUN_ID, reviewAttemptId: attemptId, baseUrl: '', readOnly: true, answersReleased: true,
          questionNoByNodeId: new Map([[nodeId, 1]]), reviewFactByNodeId: supp.reviewFactByNodeId,
          rubricByNodeId: supp.rubricByNodeId, onCorrectionSaved: supp.updateCorrectionNote, onRubricUpdated: supp.updateRubricReview,
        }}>
          <div data-testid="r5-corrected">{supp.correctedNodeIds.has(nodeId) ? 'yes' : 'no'}</div>
          <div data-testid="r5-rev">{String(fact?.correction?.revision ?? 'null')}</div>
          <div data-testid="r5-text">{fact?.correction?.text ?? ''}</div>
          <KernelNodeFeedbackSection
            nodeSpec={{ nodeId: nodeId as NodeId, materialRefs: [], slots: [{ slotId: SLOT_RESP, acceptKinds: ['scalar'] }] }}
            nodeView={settledNode} primarySlot={{ slotId: SLOT_RESP, acceptKinds: ['scalar'] }}
            primaryItem={choiceItem} publicItems={new Map()}
          />
        </KernelReviewWorkspaceContext.Provider>
      );
    }

    render(<MemoryRouter><R5F3Harness /></MemoryRouter>);

    fireEvent.click(screen.getByRole('button', { name: '原题重做订正' }));
    fireEvent.change(screen.getByLabelText('补充订正笔记'), { target: { value: '先于慢请求保存的首次反思' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存订正笔记' })); });
    await waitFor(() => expect(putHistory).toHaveLength(1));
    expect(putHistory[0]?.status).toBe(200);
    expect(screen.getByTestId('r5-corrected')).toHaveTextContent('yes');
    expect(screen.getByTestId('r5-rev')).toHaveTextContent('1');

    await act(async () => {
      resolveInitialGet(Response.json({
        ok: true,
        data: { questions: [{ nodeId, questionKey: 'qk_r5_f3', questionNo: 1, stemMd: '解方程 $3x - 6 = 0$', studentFlag: null, canFlag: false, canCorrect: true, correction: null }] },
      }));
    });

    expect(screen.getByTestId('r5-corrected')).toHaveTextContent('yes');
    expect(screen.getByTestId('r5-rev')).toHaveTextContent('1');
    expect(screen.getByTestId('r5-text')).toHaveTextContent('先于慢请求保存的首次反思');

    fireEvent.click(screen.getByRole('button', { name: '原题重做订正' }));
    expect(screen.queryByLabelText('补充订正笔记')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '原题重做订正' }));
    expect((screen.getByLabelText('补充订正笔记') as HTMLTextAreaElement).value).toBe('先于慢请求保存的首次反思');

    fireEvent.change(screen.getByLabelText('补充订正笔记'), { target: { value: '重开后第2次补充反思' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存订正笔记' })); });
    await waitFor(() => expect(putHistory).toHaveLength(2));
    expect(putHistory[1]).toMatchObject({ expectedRevision: 1, status: 200 });
    expect(screen.getByTestId('r5-rev')).toHaveTextContent('2');
  });
});
