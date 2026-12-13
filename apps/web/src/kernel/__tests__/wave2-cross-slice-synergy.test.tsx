// @vitest-environment jsdom
import type {
  AttemptId,
  DeliveryId,
  ItemId,
  ItemVersion,
  NamespaceId,
  NodeId,
  OperationId,
  PrincipalId,
  ProjectedNodeView,
  ProjectedView,
  RunId,
  SlotId,
} from '@learning-kernel/core';
import { OwnClassKernelClient, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetSharedAnnotationBrushPreset } from '@/features/ink/annotation-brush-preset-store';
import {
  getAnnotationSyncStatus,
  resetAnnotationSyncRegistryForTest,
} from '../annotation-sync-registry.js';
import { resetInkDraftVaultForTest } from '../ink-vault/ink-draft-vault.js';
import { KernelAttemptWorkspace } from '../KernelAttemptWorkspace.js';
import { kernelEvidenceSyncLedger } from '../kernel-evidence-sync-ledger.js';

const NS_ID = 'ns_w2_synergy' as NamespaceId;
const STU_ID = 'stu_w2_synergy' as PrincipalId;
const RUN_ID = 'run_w2_synergy' as RunId;
const SLOT_ID = 'response' as SlotId;
const ITEM_VER = '1.0.0' as ItemVersion;

function mockBox(el: Element, width: number, height: number) {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
    toJSON: () => ({}),
  });
}

function drawPenStroke(canvas: HTMLElement, pointerId: number, from: [number, number], to: [number, number]) {
  const init = {
    pointerId,
    pointerType: 'pen',
    button: 0,
    buttons: 1,
    pressure: 0.6,
    isPrimary: true,
  };
  fireEvent.pointerDown(canvas, { ...init, clientX: from[0], clientY: from[1] });
  fireEvent.pointerMove(canvas, {
    ...init,
    clientX: (from[0] + to[0]) / 2,
    clientY: (from[1] + to[1]) / 2,
  });
  fireEvent.pointerMove(canvas, { ...init, clientX: to[0], clientY: to[1] });
  fireEvent.pointerUp(canvas, {
    ...init,
    buttons: 0,
    pressure: 0,
    clientX: to[0],
    clientY: to[1],
  });
}

function makeDeliveredNode(nodeId: string, val: string): ProjectedNodeView {
  return {
    nodeId: nodeId as NodeId,
    active: true,
    unlocked: true,
    completed: true,
    hasPendingEval: false,
    attemptCount: 1,
    canStartNewAttempt: true,
    allowedCommands: ['submit_delivery', 'amend_delivery'],
    attempts: [
      {
        attemptId: `att_${nodeId}` as AttemptId,
        sequence: 1,
        deliveries: [
          {
            envelopeVersion: 1,
            payloadVersion: 1,
            kind: 'delivery',
            factId: `dlv_${nodeId}` as DeliveryId,
            runSeq: 1,
            runId: RUN_ID,
            operationId: `op_${nodeId}` as OperationId,
            payloadHash: ('sha256:jcs-v1:' + 'a'.repeat(64)) as never,
            actorOpaqueId: 'actor_stu' as never,
            actorKind: 'human',
            recordedAt: '2026-12-13T01:00:00.000Z',
            nodeId: nodeId as NodeId,
            attemptId: `att_${nodeId}` as AttemptId,
            isPostReveal: false,
            entries: [{ slotId: SLOT_ID, payload: { kind: 'scalar', value: val } }],
          },
        ],
      },
    ],
  };
}

function buildTwoQuestionFixture() {
  const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>();
  const q1Item = 'item_syn_1' as ItemId;
  const q2Item = 'item_syn_2' as ItemId;
  publicItems.set(`${q1Item}@${ITEM_VER}`, {
    schemaVersion: 1,
    namespaceId: NS_ID,
    itemId: q1Item,
    version: ITEM_VER,
    kind: 'ownclass.question.choice',
    visibility: 'public',
    createdAt: '2026-12-13T00:00:00.000Z',
    publicPayload: {
      type: 'single-choice',
      questionType: 'single-choice',
      stemMd: '第一题：求 $2 + 3$ 的值。',
      options: ['4', '5', '6', '7'],
    },
  });
  publicItems.set(`${q2Item}@${ITEM_VER}`, {
    schemaVersion: 1,
    namespaceId: NS_ID,
    itemId: q2Item,
    version: ITEM_VER,
    kind: 'ownclass.question.fill',
    visibility: 'public',
    createdAt: '2026-12-13T00:00:00.000Z',
    publicPayload: {
      type: 'fill',
      questionType: 'fill',
      stemMd: '第二题：求 $10 - 3$ 的值。',
    },
  });
  const spec: PublicRunSpec = {
    specId: 'spec_w2_synergy',
    version: '1.0.0',
    nodes: [
      {
        nodeId: 'q_1' as NodeId,
        slots: [{ slotId: SLOT_ID, itemRef: { itemId: q1Item, version: ITEM_VER }, acceptKinds: ['scalar'] }],
        materialRefs: [],
      },
      {
        nodeId: 'q_2' as NodeId,
        slots: [{ slotId: SLOT_ID, itemRef: { itemId: q2Item, version: ITEM_VER }, acceptKinds: ['scalar'] }],
        materialRefs: [],
      },
    ],
  };
  const nodesMap: Record<string, ProjectedNodeView> = {
    q_1: makeDeliveredNode('q_1', 'B'),
    q_2: makeDeliveredNode('q_2', '7'),
  };
  const view: ProjectedView = {
    runId: RUN_ID,
    runCompleted: false,
    deadlinePassed: false,
    policyRevision: 1,
    deadlineRevision: 1,
    projectionVersion: {
      restoreIncarnation: 1,
      runSeq: 2,
      policyRevision: 1,
      deadlineRevision: 1,
      authContextEpoch: 1,
    },
    nodes: nodesMap,
  };
  return { spec, publicItems, view };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetSharedAnnotationBrushPreset();
  resetAnnotationSyncRegistryForTest();
  resetInkDraftVaultForTest();
  kernelEvidenceSyncLedger.resetForTest();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  resetSharedAnnotationBrushPreset();
  resetAnnotationSyncRegistryForTest();
  resetInkDraftVaultForTest();
  kernelEvidenceSyncLedger.resetForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Wave 2 Cross-Slice Synergy (2A AnswerCard + 2B SaveDetails/SubmitGate + 2C Live AnnotationSyncRegistry)', () => {
  it('propagates live 2C annotation status (failed -> retry -> synced & 403 denied) to 2A AnswerCard badges and 2B SaveDetailsDrawer / SubmitConfirmDialog', async () => {
    const fixture = buildTwoQuestionFixture();
    let q1Mode: 'fail_503' | 'ok' = 'fail_503';
    let q1PutCalls = 0;
    let q2PutCalls = 0;
    const onSubmitAttempt = vi.fn(async () => undefined);

    const fetchSpy = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      if (url.pathname === '/api/kernel/telemetry') {
        return Response.json({ ok: true, value: { acceptedCount: 0 } });
      }
      if (url.pathname.includes('/submitted-evidence')) {
        return Response.json({ ok: true, data: { items: [] } });
      }
      if (url.pathname.includes('/answer-drafts/')) {
        return Response.json({ ok: true, value: { revision: 0, value: null } });
      }
      if (url.pathname.includes('/annotations/')) {
        if (init?.method === 'POST' || init?.method === 'PUT') {
          if (url.pathname.endsWith('/q_1')) {
            q1PutCalls += 1;
            if (q1Mode === 'fail_503') {
              return Response.json(
                {
                  ok: false,
                  error: { code: 'CAPABILITY_UNAVAILABLE', message: '圈画暂不可用', retryable: true },
                },
                { status: 503 },
              );
            }
            return Response.json({
              ok: true,
              value: { status: 'saved', newRevision: q1PutCalls, replayed: false },
            });
          }
          if (url.pathname.endsWith('/q_2')) {
            q2PutCalls += 1;
            return Response.json(
              {
                ok: false,
                error: { code: 'FORBIDDEN', message: '答卷已封存', retryable: false },
              },
              { status: 403 },
            );
          }
        }
        return Response.json({ ok: true, value: { revision: 0, draft: null } });
      }
      throw new Error(`Unexpected fetch in cross-slice synergy test: ${url.pathname}`);
    });
    vi.stubGlobal('fetch', fetchSpy);

    const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl: fetchSpy });
    render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID}
          namespaceId={NS_ID}
          principalId={STU_ID}
          spec={fixture.spec}
          publicItems={fixture.publicItems}
          client={client}
          initialView={fixture.view}
          onSubmitAttempt={onSubmitAttempt}
        />
      </MemoryRouter>,
    );

    const q1Card = await waitFor(() => document.getElementById('node-q_1') as HTMLElement);
    const q1StemTarget = document.getElementById('question-annotation-target-q_1') as HTMLElement;
    mockBox(q1StemTarget, 1000, 360);

    // 1. Activate 2C annotation on Q1, draw stroke -> flush on deactivate -> server 503 -> 'failed'
    fireEvent.click(within(q1Card).getByRole('button', { name: /圈画/ }));
    const q1Canvas = await within(q1Card).findByRole('img', { name: '题干圈画画布' });
    mockBox(q1Canvas, 1000, 360);
    drawPenStroke(q1Canvas, 51, [80, 90], [240, 150]);
    expect(getAnnotationSyncStatus(RUN_ID, 'q_1')).toBe('pending');

    // Exit annotation mode so bottom bar re-appears and immediate flush runs -> 503 -> 'failed'
    fireEvent.click(within(q1Card).getByRole('button', { name: /退出圈画|圈画/ }));
    await waitFor(() => expect(q1PutCalls).toBe(1));
    await waitFor(() => expect(getAnnotationSyncStatus(RUN_ID, 'q_1')).toBe('failed'));

    // 2. Verify 2A Answer Card cell immediately displays the question annotation badge
    fireEvent.click(screen.getByRole('button', { name: '打开答题卡' }));
    const answerCardDialog = await screen.findByRole('dialog', { name: '答题卡' });
    const q1Cell = within(answerCardDialog).getByRole('button', { name: /第 1 题.*含题干圈画/ });
    expect(q1Cell.querySelector('[data-has-annotation="true"]')).not.toBeNull();
    fireEvent.click(within(answerCardDialog).getByRole('button', { name: '关闭答题卡' }));

    // 3. Verify 2B SaveDetailsDrawer displays live '同步失败' from 2C annotationSyncRegistry
    fireEvent.click(screen.getByRole('button', { name: /保存详情/ }));
    const drawer = await screen.findByRole('dialog', { name: '保存详情' });
    const q1Region = within(drawer).getByRole('region', { name: '第 1 题保存状态' });
    expect(q1Region).toHaveTextContent('同步失败');
    expect(q1Region).toHaveTextContent('题干圈画尚未同步到云端');
    fireEvent.click(within(drawer).getByRole('button', { name: '关闭保存详情' }));

    // 4. Activate 2C annotation on Q2, draw stroke -> server 403 -> 'denied'
    const q2Card = document.getElementById('node-q_2') as HTMLElement;
    const q2StemTarget = document.getElementById('question-annotation-target-q_2') as HTMLElement;
    mockBox(q2StemTarget, 1000, 300);
    fireEvent.click(within(q2Card).getByRole('button', { name: /圈画/ }));
    const q2Canvas = await within(q2Card).findByRole('img', { name: '题干圈画画布' });
    mockBox(q2Canvas, 1000, 300);
    drawPenStroke(q2Canvas, 52, [90, 100], [210, 140]);
    fireEvent.click(within(q2Card).getByRole('button', { name: /退出圈画|圈画/ }));
    await waitFor(() => expect(q2PutCalls).toBe(1));
    await waitFor(() => expect(getAnnotationSyncStatus(RUN_ID, 'q_2')).toBe('denied'));

    // 5. Click '交卷': pre-submit auto-retry retries Q1 (still 503) while skipping terminal denied Q2 (still 1 call)
    fireEvent.click(screen.getByRole('button', { name: '交卷' }));
    const confirmDialog = await screen.findByRole('dialog', { name: '交卷前请确认' });
    expect(q2PutCalls).toBe(1);
    const unsyncedRegion = within(confirmDialog).getByRole('region', {
      name: '未同步或同步失败的草稿与圈画',
    });
    expect(unsyncedRegion).toHaveTextContent('第 1 题：题干圈画尚未同步到云端');
    expect(unsyncedRegion).toHaveTextContent('第 2 题：题干圈画同步受拒，无法保存到云端');

    // 6. Recover Q1 server and click「先重试同步」-> triggers 2C mounted annotation flusher -> Q1 becomes 'synced'!
    q1Mode = 'ok';
    const prevQ1Calls = q1PutCalls;
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '先重试同步' }));
    await waitFor(() => expect(q1PutCalls).toBeGreaterThan(prevQ1Calls));
    await waitFor(() => expect(getAnnotationSyncStatus(RUN_ID, 'q_1')).toBe('synced'));
    await waitFor(() => {
      expect(within(confirmDialog).queryByText('第 1 题：题干圈画尚未同步到云端')).toBeNull();
    });
    // Q2 terminal denied remains latched without extra PUT spam
    expect(q2PutCalls).toBe(1);
    expect(
      within(confirmDialog).getByText('第 2 题：题干圈画同步受拒，无法保存到云端'),
    ).toBeInTheDocument();

    // 7. Confirm ignore remaining denied Q2 -> whole-attempt submit completes
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '忽略未同步项仍要交卷' }));
    await waitFor(() => expect(onSubmitAttempt).toHaveBeenCalledTimes(1));
  });
});
