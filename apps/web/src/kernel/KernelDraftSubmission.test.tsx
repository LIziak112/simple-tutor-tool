import type {
  ActorOpaqueId, ArtifactRef, AttemptId, DeliveryFact, DeliveryId, ItemId, ItemVersion,
  NamespaceId, NodeId, OperationId, PrincipalId, ProjectedNodeView, ProjectedView, RunId, SlotId, TelemetryEventInput,
} from '@learning-kernel/core';
import { OwnClassKernelClient, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { preparePwaUpdate } from '@/lib/pwa-update-safety';
import {
  collectNodesNeedingSubmissionFlush,
  KernelAttemptWorkspace,
  type KernelWorkspaceDraftBridge,
} from './KernelAttemptWorkspace.js';
import { inkDraftVault, resetInkDraftVaultForTest } from './ink-vault/ink-draft-vault.js';
import { draftStorageKey, submissionJournal } from './kernel-draft-journal.js';

const runId = 'restored_run' as RunId;
const nodeId = 'written_question' as NodeId;
const response = 'response' as SlotId;
const complete = 'completed_slot' as SlotId;
const attemptId = 'incomplete_attempt' as AttemptId;
const digest = ('sha256:jcs-v1:' + 'a'.repeat(64)) as ArtifactRef['contentHash'];
const frozen: ArtifactRef = {
  schemaVersion: 1, artifactId: 'prior_frozen_ink' as ArtifactRef['artifactId'], revision: 3,
  driverId: 'ownclass.ink', driverVersion: '1.0.0', contentHash: digest,
  mimeType: 'application/vnd.ownclass.ink+json+gzip',
};
const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>();

const openNode: ProjectedNodeView = {
  nodeId, active: true, unlocked: true, completed: false, hasPendingEval: false,
  attemptCount: 0, canStartNewAttempt: true, allowedCommands: ['submit_delivery'], attempts: [],
};
const delivery = (factId: DeliveryId, slotId: SlotId, runSeq: number): DeliveryFact => ({
  envelopeVersion: 1, payloadVersion: 1, kind: 'delivery', factId, runSeq, runId,
  operationId: ('op_' + factId) as OperationId, payloadHash: digest,
  actorOpaqueId: 'learner' as ActorOpaqueId, actorKind: 'human', recordedAt: '2026-12-01T00:00:00.000Z',
  nodeId, attemptId, isPostReveal: false, entries: [{ slotId, payload: { kind: 'scalar', value: 'old' } }],
});

function workspace(
  node: ProjectedNodeView,
  send: (body: unknown) => Response,
  putDraft?: (url: URL, body: unknown) => Promise<Response>,
  options?: { readonly cloudFrozenInk?: boolean; readonly onFreeze?: (body: unknown) => Response; readonly onTelemetry?: (events: readonly TelemetryEventInput[]) => Response },
) {
  const cloudFrozenInk = options?.cloudFrozenInk ?? true;
  const view: ProjectedView = {
    runId, runCompleted: false, deadlinePassed: false, policyRevision: 1, deadlineRevision: 1,
    nodes: { [nodeId]: node },
  };
  const slots: PublicRunSpec['nodes'][number]['slots'] = [
    { slotId: response, acceptKinds: ['scalar', 'artifact_ref'], artifactDriverId: 'ownclass.ink' },
    ...(node.currentOpenAttemptId ? [{ slotId: complete, acceptKinds: ['scalar'] as const }] : []),
  ];
  const spec: PublicRunSpec = { specId: 'v2_frozen_spec', version: '1.0.0', nodes: [{ nodeId, slots, materialRefs: [] }] };
  const requests = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), 'http://kernel.test');
    if (url.pathname.endsWith('/commands')) return send(JSON.parse(String(init?.body)));
    if (url.pathname === '/api/kernel/telemetry') {
      const parsed = JSON.parse(String(init?.body)) as { events: readonly TelemetryEventInput[] };
      return options?.onTelemetry ? options.onTelemetry(parsed.events) : Response.json({ ok: true, value: { acceptedCount: parsed.events.length } });
    }
    if (url.pathname === '/api/kernel/artifacts/freeze' && options?.onFreeze) {
      return options.onFreeze(JSON.parse(String(init?.body)));
    }
    if (url.pathname.includes('/answer-drafts/')) {
      if (init?.method === 'PUT' && putDraft) {
        return putDraft(url, JSON.parse(String(init.body)));
      }
      if (init?.method === 'PUT') {
        const parsed = JSON.parse(String(init.body)) as { expectedRevision: number; value: unknown };
        return Response.json({ ok: true, data: { revision: parsed.expectedRevision + 1, value: parsed.value } });
      }
      expect(init?.method).toBe('GET');
      const data = cloudFrozenInk && url.pathname.endsWith('/response__ink')
        ? { revision: 3, value: JSON.stringify({ kind: 'frozen_ink_draft_v1', ref: frozen }) }
        : { revision: 0, value: null };
      return Response.json({ ok: true, data });
    }
    if (url.pathname === '/api/kernel/artifacts/ownclass.ink/prior_frozen_ink/3') {
      expect(url.searchParams.get('runId')).toBe(runId);
      expect(url.searchParams.get('nodeId')).toBe(nodeId);
      return Response.json({ ok: true, value: { representation: {
        engine: 'atrament', strokes: [{ points: [{ x: 10, y: 20 }, { x: 25, y: 40 }] }],
      } } });
    }
    throw new Error('Unexpected request ' + url.pathname);
  });
  const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl: requests });
  const mount = () => render(<MemoryRouter>
    <KernelAttemptWorkspace
      runId={runId} namespaceId={'migration_namespace' as NamespaceId}
      principalId={'migration_learner' as PrincipalId} feedbackMode="per_question"
      {...{ spec, client, publicItems, initialView: view }}
    />
  </MemoryRouter>);
  return { mount, requests, view };
}

beforeEach(() => {
  localStorage.clear();
  resetInkDraftVaultForTest();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 })));
});

afterEach(() => {
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  localStorage.clear();
  resetInkDraftVaultForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('hydrates the migrated ink preview, then submits the same artifact after reloading', async () => {
  const send = vi.fn((): Response => Response.json({ ok: true, value: { fact: null, view } }));
  const { mount, requests, view } = workspace(openNode, send);
  const first = mount();
  expect(await screen.findByText('手写演算原稿（1 笔）')).toBeVisible();
  expect(screen.getByText('第 3 版')).toBeVisible();
  first.unmount();

  mount();
  expect(await screen.findByText('手写演算原稿（1 笔）')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '提交本题' }));
  await waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith({
    kind: 'submit_delivery', runId, nodeId, operationId: expect.any(String),
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: response, payload: { kind: 'artifact_ref', ref: frozen } }],
    clientElapsedMs: expect.any(Number),
  }));
  expect(requests.mock.calls.filter(([url]) => String(url).includes('/artifacts/'))).toHaveLength(2);
  expect(requests.mock.calls.some(([url]) => String(url).endsWith('/artifacts/freeze'))).toBe(false);
});

it('replays the exact projected amendment after losing the server acknowledgement', async () => {
  const target = 'ink_delivery_to_replace' as DeliveryId;
  const node: ProjectedNodeView = {
    ...openNode, attemptCount: 1, canStartNewAttempt: false,
    allowedCommands: ['submit_delivery', 'amend_delivery'],
    currentOpenAttemptId: attemptId, activeAmendTargetsBySlot: { [response]: target },
    attempts: [{ attemptId, sequence: 1, deliveries: [
      delivery(target, response, 1), delivery('protected_delivery' as DeliveryId, complete, 2),
    ] }],
  };
  const send = vi.fn<(body: unknown) => Response>()
    .mockImplementationOnce(() => { throw new Error('synthetic lost acknowledgement'); })
    .mockImplementation(() => Response.json({ ok: true, value: { fact: null, view } }));
  const { mount, requests, view } = workspace(node, send);
  const first = mount();
  await screen.findByText('手写演算原稿（1 笔）');
  fireEvent.click(screen.getByRole('button', { name: /^(提交本题|保存修改)$/ }));
  expect(await screen.findByText('synthetic lost acknowledgement')).toBeVisible();
  expect(send).toHaveBeenCalledExactlyOnceWith({
    kind: 'submit_delivery', runId, nodeId, operationId: expect.any(String),
    attemptIntent: { mode: 'continue', attemptId },
    entries: [{ slotId: response, amendsDeliveryId: target, payload: { kind: 'scalar', value: 'old' } }],
    companionInk: frozen,
    clientElapsedMs: expect.any(Number),
  });
  first.unmount();

  mount();
  await screen.findByText('手写演算原稿（1 笔）');
  fireEvent.click(screen.getByRole('button', { name: /^(提交本题|保存修改)$/ }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  expect(requests.mock.calls.some(([url]) => String(url).endsWith('/artifacts/freeze'))).toBe(false);
});

it('flushes debounced scalar drafts to kernel-draft-journal local storage and awaits in-flight save during PWA update', async () => {
  let resolvePut: ((res: Response) => void) | undefined;
  const putStarted = vi.fn();
  const send = vi.fn((): Response => Response.json({ ok: true, value: { fact: null, view } }));
  const { mount, view } = workspace(openNode, send, (_url, body) => {
    putStarted(body);
    return new Promise<Response>((resolve) => {
      resolvePut = resolve;
    });
  });

  const viewHandle = mount();
  await screen.findByText('手写演算原稿（1 笔）');

  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: 'x = 12' } });
  expect(putStarted).not.toHaveBeenCalled();

  const localScope = JSON.stringify(['migration_namespace', 'migration_learner', 1, runId, 1]);
  const scalarKey = draftStorageKey(localScope, 'scalar', `${nodeId}:${response}`);
  expect(inkDraftVault.readSync(scalarKey)).toBe(JSON.stringify('x = 12'));
  expect(localStorage.getItem(scalarKey)).toBeNull();

  let settled = false;
  const preparing = preparePwaUpdate().then((prepared) => {
    settled = true;
    return prepared;
  });

  await waitFor(() => expect(putStarted).toHaveBeenCalledWith({ expectedRevision: 0, value: 'x = 12' }));
  expect(settled).toBe(false);

  resolvePut?.(Response.json({ ok: true, data: { revision: 1, value: 'x = 12', updatedAt: '2026-12-04T00:00:00.000Z' } }));
  const prepared = await preparing;
  expect(settled).toBe(true);
  prepared.assertReady();
  prepared.release();
  viewHandle.unmount();
});

it('submits scalar answer and freezes companionInk together when both textbox and handwriting have content', async () => {
  const localScope = JSON.stringify(['migration_namespace', 'migration_learner', 1, runId, 1]);
  localStorage.setItem(
    draftStorageKey(localScope, 'ink', `${nodeId}:${response}`),
    JSON.stringify({
      engine: 'ink-kit',
      logicalWidth: 1000,
      strokes: [{
        strokeId: 'stk_active_42',
        tool: 'pen',
        color: '#1c1b1a',
        width: 3,
        points: [{ x: 20, y: 30, pressure: 0.5, timestampMs: 0 }, { x: 80, y: 90, pressure: 0.6, timestampMs: 16 }],
      }],
    }),
  );
  const onFreeze = vi.fn(() => Response.json({ ok: true, value: frozen }));
  const send = vi.fn((): Response => Response.json({ ok: true, value: { fact: null, view } }));
  const { mount, view } = workspace(openNode, send, undefined, { cloudFrozenInk: false, onFreeze });

  mount();
  const input = await screen.findByRole('textbox');
  fireEvent.change(input, { target: { value: '42' } });
  fireEvent.click(screen.getByRole('button', { name: '提交本题' }));

  await waitFor(() => expect(onFreeze).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith({
    kind: 'submit_delivery', runId, nodeId, operationId: expect.any(String),
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: response, payload: { kind: 'scalar', value: '42' } }],
    companionInk: frozen,
    clientElapsedMs: expect.any(Number),
  }));
});

it('submits scalar only without freezing or flashing old ink when all local strokes are erased', async () => {
  const localScope = JSON.stringify(['migration_namespace', 'migration_learner', 1, runId, 1]);
  localStorage.setItem(
    draftStorageKey(localScope, 'ink', `${nodeId}:${response}`),
    JSON.stringify({
      engine: 'ink-kit',
      logicalWidth: 1000,
      strokes: [{
        strokeId: 'stk_erased_only',
        tool: 'pen',
        color: '#1c1b1a',
        width: 3,
        deleted: true,
        points: [{ x: 20, y: 30, pressure: 0.5, timestampMs: 0 }, { x: 80, y: 90, pressure: 0.6, timestampMs: 16 }],
      }],
    }),
  );
  const onFreeze = vi.fn(() => Response.json({ ok: true, value: frozen }));
  const send = vi.fn((): Response => Response.json({ ok: true, value: { fact: null, view } }));
  const priorInkNode: ProjectedNodeView = {
    ...openNode,
    attemptCount: 1,
    attempts: [{
      attemptId,
      sequence: 1,
      deliveries: [{
        envelopeVersion: 1, payloadVersion: 1, kind: 'delivery', factId: 'dlv_prev_ink' as DeliveryId, runSeq: 1, runId,
        operationId: 'op_prev_ink' as OperationId, payloadHash: digest,
        actorOpaqueId: 'learner' as ActorOpaqueId, actorKind: 'human', recordedAt: '2026-12-01T00:00:00.000Z',
        nodeId, attemptId, isPostReveal: false,
        entries: [{ slotId: response, payload: { kind: 'artifact_ref', ref: frozen } }],
      }],
    }],
  };
  const { mount, view } = workspace(priorInkNode, send, undefined, { cloudFrozenInk: false, onFreeze });

  mount();
  const input = await screen.findByRole('textbox');
  expect(screen.queryByText('手写演算原稿（1 笔）')).toBeNull();
  fireEvent.change(input, { target: { value: '42' } });
  fireEvent.click(screen.getByRole('button', { name: '提交本题' }));

  await waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith({
    kind: 'submit_delivery', runId, nodeId, operationId: expect.any(String),
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 1 },
    entries: [{ slotId: response, payload: { kind: 'scalar', value: '42' } }],
    clientElapsedMs: expect.any(Number),
  }));
  expect(onFreeze).not.toHaveBeenCalled();
});

it('tracks focus/visibility/offline telemetry without advancing clientAt past Date.now(), flushes closed span before submit, and sends zero requests on mount/unmount', async () => {
  const nodeA = 'telemetry_q1' as NodeId;
  const nodeB = 'telemetry_q2' as NodeId;
  let fakeNow = Date.parse('2026-12-05T10:00:00.000Z');
  vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

  const twoNodeSpec: PublicRunSpec = {
    specId: 'telemetry_spec',
    version: '1.0.0',
    nodes: [
      { nodeId: nodeA, slots: [{ slotId: response, acceptKinds: ['scalar'] }], materialRefs: [] },
      { nodeId: nodeB, slots: [{ slotId: response, acceptKinds: ['scalar'] }], materialRefs: [] },
    ],
  };
  const twoNodeView: ProjectedView = {
    runId,
    runCompleted: false,
    deadlinePassed: false,
    policyRevision: 1,
    deadlineRevision: 1,
    nodes: {
      [nodeA]: { ...openNode, nodeId: nodeA },
      [nodeB]: { ...openNode, nodeId: nodeB },
    },
  };

  const telemetryBatches: TelemetryEventInput[][] = [];
  const submittedCommands: Record<string, unknown>[] = [];
  const callOrder: string[] = [];

  const fetchSpy = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), 'http://kernel.test');
    if (url.pathname.includes('/answer-drafts/')) {
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { expectedRevision: number; value: unknown };
        return Response.json({ ok: true, data: { revision: body.expectedRevision + 1, value: body.value } });
      }
      return Response.json({ ok: true, data: { revision: 0, value: null } });
    }
    if (url.pathname === '/api/kernel/telemetry') {
      callOrder.push('telemetry');
      const parsed = JSON.parse(String(init?.body)) as { events: TelemetryEventInput[] };
      for (const ev of parsed.events) {
        expect(Date.parse(ev.clientAt)).toBeLessThanOrEqual(fakeNow);
      }
      telemetryBatches.push(parsed.events);
      return Response.json({ ok: true, value: { acceptedCount: parsed.events.length } });
    }
    if (url.pathname.endsWith('/commands')) {
      callOrder.push('commands');
      const cmd = JSON.parse(String(init?.body)) as Record<string, unknown>;
      submittedCommands.push(cmd);
      return Response.json({ ok: true, value: { fact: null, view: twoNodeView } });
    }
    throw new Error('Unexpected request ' + url.pathname);
  });

  const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl: fetchSpy });
  const viewHandle = render(
    <MemoryRouter>
      <KernelAttemptWorkspace
        runId={runId}
        namespaceId={'migration_namespace' as NamespaceId}
        principalId={'migration_learner' as PrincipalId}
        feedbackMode="per_question"
        spec={twoNodeSpec}
        publicItems={publicItems}
        client={client}
        initialView={twoNodeView}
      />
    </MemoryRouter>,
  );

  const cardA = await screen.findByRole('button', { name: /^第 1 题，/ });
  expect(cardA).toBeVisible();
  expect(telemetryBatches).toHaveLength(0);

  fakeNow += 1000;
  act(() => {
    window.dispatchEvent(new Event('offline'));
  });
  fakeNow += 3000;
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await waitFor(() => expect(telemetryBatches).toHaveLength(1));
  expect(telemetryBatches[0]?.map((e) => [e.eventType, e.nodeId])).toEqual([
    ['question_focus', nodeA],
    ['net_offline', nodeA],
    ['page_hidden', nodeA],
  ]);

  fakeNow += 6000;
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
  });
  await waitFor(() => expect(telemetryBatches).toHaveLength(2));

  fakeNow += 2000;
  const nodeBEl = document.getElementById(`node-${nodeB}`) as HTMLElement;
  fireEvent.click(nodeBEl);
  fakeNow += 3000;
  const nodeAEl = document.getElementById(`node-${nodeA}`) as HTMLElement;
  fireEvent.click(nodeAEl);
  fakeNow += 1000;

  const inputA = within(nodeAEl).getByRole('textbox');
  fireEvent.change(inputA, { target: { value: 'ans-A' } });
  callOrder.length = 0;
  fireEvent.click(within(nodeAEl).getByRole('button', { name: '提交本题' }));

  await waitFor(() => expect(submittedCommands).toHaveLength(1));
  expect(callOrder).toEqual(['telemetry', 'commands']);
  expect(submittedCommands[0]).toMatchObject({
    kind: 'submit_delivery',
    nodeId: nodeA,
    clientElapsedMs: 7000,
  });

  const telemetryCountBeforeUnmount = telemetryBatches.length;
  viewHandle.unmount();
  expect(telemetryBatches).toHaveLength(telemetryCountBeforeUnmount);
});

it('stays completely silent in readOnly mode and degrades safely when client lacks recordTelemetry', async () => {
  const telemetrySpy = vi.fn();
  const roView: ProjectedView = { runId, runCompleted: true, deadlinePassed: false, policyRevision: 1, deadlineRevision: 1, nodes: { [nodeId]: openNode } };
  const send = vi.fn<(_body: unknown) => Response>(() => Response.json({ ok: true, value: { fact: null, view: roView } }));
  const spec: PublicRunSpec = { specId: 'ro_spec', version: '1.0.0', nodes: [{ nodeId, slots: [{ slotId: response, acceptKinds: ['scalar'] }], materialRefs: [] }] };

  const roClient = new OwnClassKernelClient({
    baseUrl: '',
    fetchImpl: async (input) => {
      const url = new URL(String(input), 'http://kernel.test');
      if (url.pathname === '/api/kernel/telemetry') telemetrySpy();
      return Response.json({ ok: true, data: { revision: 0, value: null } });
    },
  });

  const roHandle = render(
    <MemoryRouter>
      <KernelAttemptWorkspace runId={runId} spec={spec} publicItems={publicItems} client={roClient} initialView={roView} readOnly />
    </MemoryRouter>,
  );
  await screen.findByRole('button', { name: /^第 1 题，/ });
  act(() => {
    window.dispatchEvent(new Event('offline'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  roHandle.unmount();
  expect(telemetrySpy).not.toHaveBeenCalled();

  const partialClient = new OwnClassKernelClient({
    baseUrl: '',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      if (url.pathname.endsWith('/commands')) return send(JSON.parse(String(init?.body)));
      if (url.pathname.includes('/answer-drafts/')) {
        if (init?.method === 'PUT') return Response.json({ ok: true, data: { revision: 1, value: 'safe-submit' } });
        return Response.json({ ok: true, data: { revision: 0, value: null } });
      }
      throw new Error('Unexpected request ' + url.pathname);
    },
  });
  Reflect.set(partialClient, 'recordTelemetry', undefined);

  const partialHandle = render(
    <MemoryRouter>
      <KernelAttemptWorkspace
        runId={runId}
        namespaceId={'migration_namespace' as NamespaceId}
        principalId={'migration_learner' as PrincipalId}
        feedbackMode="per_question"
        spec={spec}
        publicItems={publicItems}
        client={partialClient}
        initialView={{ ...roView, runCompleted: false }}
      />
    </MemoryRouter>,
  );
  const input = await screen.findByRole('textbox');
  fireEvent.change(input, { target: { value: 'safe-submit' } });
  fireEvent.click(screen.getByRole('button', { name: '提交本题' }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send.mock.calls[0]?.[0]).toMatchObject({
    kind: 'submit_delivery',
    clientElapsedMs: expect.any(Number),
  });
  partialHandle.unmount();
});

it('F-06: batch-registers all 4 offline-hydrated questions on reload and syncs questions 2..4 to cloud on reconnect even when only question 1 is focused', async () => {
  const q1 = 'offline_q1' as NodeId;
  const q2 = 'offline_q2' as NodeId;
  const q3 = 'offline_q3' as NodeId;
  const q4 = 'offline_q4' as NodeId;
  const localScope = JSON.stringify(['migration_namespace', 'migration_learner', 1, runId, 1]);

  localStorage.setItem(draftStorageKey(localScope, 'scalar', `${q1}:${response}`), JSON.stringify('ans_1'));
  localStorage.setItem(draftStorageKey(localScope, 'scalar', `${q2}:${response}`), JSON.stringify('ans_2'));
  localStorage.setItem(draftStorageKey(localScope, 'scalar', `${q3}:${response}`), JSON.stringify('ans_3'));
  localStorage.setItem(
    draftStorageKey(localScope, 'ink', `${q4}:${response}`),
    JSON.stringify({
      engine: 'ink-kit',
      logicalWidth: 1000,
      strokes: [{
        strokeId: 'stk_q4',
        tool: 'pen',
        color: '#1c1b1a',
        width: 3,
        points: [{ x: 12, y: 18, pressure: 0.5, timestampMs: 0 }, { x: 40, y: 60, pressure: 0.6, timestampMs: 12 }],
      }],
    }),
  );

  const fourNodeSpec: PublicRunSpec = {
    specId: 'offline_4q_spec',
    version: '1.0.0',
    nodes: [
      { nodeId: q1, slots: [{ slotId: response, acceptKinds: ['scalar'] }], materialRefs: [] },
      { nodeId: q2, slots: [{ slotId: response, acceptKinds: ['scalar'] }], materialRefs: [] },
      { nodeId: q3, slots: [{ slotId: response, acceptKinds: ['scalar'] }], materialRefs: [] },
      { nodeId: q4, slots: [{ slotId: response, acceptKinds: ['artifact_ref'], artifactDriverId: 'ownclass.ink' }], materialRefs: [] },
    ],
  };
  const fourNodeView: ProjectedView = {
    runId,
    runCompleted: false,
    deadlinePassed: false,
    policyRevision: 1,
    deadlineRevision: 1,
    nodes: {
      [q1]: { ...openNode, nodeId: q1 },
      [q2]: { ...openNode, nodeId: q2 },
      [q3]: { ...openNode, nodeId: q3 },
      [q4]: { ...openNode, nodeId: q4 },
    },
  };

  let isOnline = false;
  const savedByNode = new Map<string, unknown>();

  const fetchSpy = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), 'http://kernel.test');
    if (url.pathname === '/api/kernel/telemetry') {
      return Response.json({ ok: true, value: { acceptedCount: 0 } });
    }
    if (url.pathname.includes('/answer-drafts/')) {
      if (!isOnline) {
        throw new Error('Offline network down');
      }
      if (init?.method === 'GET') {
        return Response.json({ ok: true, data: { revision: 0, value: null } });
      }
      if (init?.method === 'PUT') {
        const parts = url.pathname.split('/');
        const targetNode = parts[parts.length - 2] ?? '';
        const body = JSON.parse(String(init.body)) as { expectedRevision: number; value: unknown };
        savedByNode.set(targetNode, body.value);
        return Response.json({ ok: true, data: { revision: body.expectedRevision + 1, value: body.value } });
      }
    }
    throw new Error('Unexpected request ' + url.pathname);
  });

  const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl: fetchSpy });
  const handle = render(
    <MemoryRouter>
      <KernelAttemptWorkspace
        runId={runId}
        namespaceId={'migration_namespace' as NamespaceId}
        principalId={'migration_learner' as PrincipalId}
        spec={fourNodeSpec}
        publicItems={publicItems}
        client={client}
        initialView={fourNodeView}
      />
    </MemoryRouter>,
  );

  // Page reloads while offline; student stays focused on question 1 only
  expect(await screen.findByRole('button', { name: /^第 1 题，/ })).toHaveAttribute('aria-current', 'location');
  expect(savedByNode.size).toBe(0);

  // Reconnect network and emit 'online' without touching questions 2, 3, or 4
  isOnline = true;
  act(() => {
    window.dispatchEvent(new Event('online'));
  });

  await waitFor(() => {
    expect(savedByNode.get(q1)).toBe('ans_1');
    expect(savedByNode.get(q2)).toBe('ans_2');
    expect(savedByNode.get(q3)).toBe('ans_3');
    expect(typeof savedByNode.get(q4)).toBe('string');
  });
  handle.unmount();
});

it('F-06: aborts hung executeCommand after timeout, releases in-flight lock, retains FrozenSubmissionJournal, and replays idempotently with the same operationId', async () => {
  const localScope = JSON.stringify(['migration_namespace', 'migration_learner', 1, runId, 1]);
  const journalKey = draftStorageKey(localScope, 'submission', nodeId);
  const spec: PublicRunSpec = {
    specId: 'timeout_spec',
    version: '1.0.0',
    nodes: [{ nodeId, slots: [{ slotId: response, acceptKinds: ['scalar'] }], materialRefs: [] }],
  };
  const view: ProjectedView = {
    runId,
    runCompleted: false,
    deadlinePassed: false,
    policyRevision: 1,
    deadlineRevision: 1,
    nodes: { [nodeId]: openNode },
  };

  let shouldHangCommand = true;
  const commandCalls: Array<{ operationId: string }> = [];

  const fetchSpy = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), 'http://kernel.test');
    if (url.pathname === '/api/kernel/telemetry') {
      return Response.json({ ok: true, value: { acceptedCount: 0 } });
    }
    if (url.pathname.includes('/answer-drafts/')) {
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { expectedRevision: number; value: unknown };
        return Response.json({ ok: true, data: { revision: body.expectedRevision + 1, value: body.value } });
      }
      return Response.json({ ok: true, data: { revision: 0, value: null } });
    }
    if (url.pathname.endsWith('/commands')) {
      const cmd = JSON.parse(String(init?.body)) as { operationId: string };
      commandCalls.push({ operationId: cmd.operationId });
      if (shouldHangCommand) {
        return new Promise<Response>(() => {});
      }
      return Response.json({ ok: true, value: { fact: null, view } });
    }
    throw new Error('Unexpected request ' + url.pathname);
  });

  const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl: fetchSpy, commandTimeoutMs: 40 });
  const handle = render(
    <MemoryRouter>
      <KernelAttemptWorkspace
        runId={runId}
        namespaceId={'migration_namespace' as NamespaceId}
        principalId={'migration_learner' as PrincipalId}
        feedbackMode="per_question"
        spec={spec}
        publicItems={publicItems}
        client={client}
        initialView={view}
      />
    </MemoryRouter>,
  );

  const input = await screen.findByRole('textbox');
  fireEvent.change(input, { target: { value: 'x = 99' } });
  fireEvent.click(screen.getByRole('button', { name: '提交本题' }));

  // Hung request hits the timeout, surfaces alert, unlocks button, and preserves FrozenSubmissionJournal
  await waitFor(() => expect(screen.getByRole('alert')).toBeVisible());
  const submitBtn = screen.getByRole('button', { name: '提交本题' });
  expect(submitBtn).toBeEnabled();

  const rawJournal = inkDraftVault.readSync(journalKey);
  expect(rawJournal).toBeDefined();
  const parsedJournal = submissionJournal.parse(JSON.parse(String(rawJournal)));
  expect(parsedJournal.state).toBe('frozen');
  expect(commandCalls).toHaveLength(1);
  expect(parsedJournal.operationId).toBe(commandCalls[0]?.operationId);

  // Retry after network recovers: reuses the exact same operationId and clears journal on success
  shouldHangCommand = false;
  fireEvent.click(submitBtn);
  await waitFor(() => expect(commandCalls).toHaveLength(2));
  expect(commandCalls[1]?.operationId).toBe(commandCalls[0]?.operationId);
  await waitFor(() => expect(inkDraftVault.readSync(journalKey)).toBeUndefined());
  handle.unmount();
});

it('F-05: flushes unsubmitted cloud-hydrated ink, fixed-ordering, and amended scalar drafts without re-submitting clean delivered ink, and aborts when an amended answer fails or is cleared', async () => {
  const qCloudInk = 'q_cloud_ink' as NodeId;
  const qFixedOrder = 'q_fixed_order' as NodeId;
  const qCleanInk = 'q_clean_ink' as NodeId;
  const qAmendedScalar = 'q_amended_scalar' as NodeId;
  const fixedItemId = 'item_fixed_ord' as ItemId;
  const v1 = '1.0.0' as ItemVersion;

  const items = new Map<string, RunBootstrapData['publicItems'][number]>([
    [
      `${fixedItemId}@${v1}`,
      {
        schemaVersion: 1,
        namespaceId: 'migration_namespace' as NamespaceId,
        itemId: fixedItemId,
        version: v1,
        kind: 'ownclass.question.ordering',
        visibility: 'public',
        createdAt: '2026-12-01T00:00:00.000Z',
        publicPayload: {
          type: 'ordering',
          stem: '全部固定项排序题',
          sortableCount: 0,
          orderingItems: [
            { id: 'step_a', text: '第一步', fixedPosition: 1 },
            { id: 'step_b', text: '第二步', fixedPosition: 2 },
          ],
        },
      },
    ],
  ]);

  const spec: PublicRunSpec = {
    specId: 'f05_quadrant_spec',
    version: '1.0.0',
    nodes: [
      { nodeId: qCloudInk, slots: [{ slotId: response, acceptKinds: ['artifact_ref'], artifactDriverId: 'ownclass.ink' }], materialRefs: [] },
      { nodeId: qFixedOrder, slots: [{ slotId: response, itemRef: { itemId: fixedItemId, version: v1 }, acceptKinds: ['scalar'] }], materialRefs: [] },
      { nodeId: qCleanInk, slots: [{ slotId: response, acceptKinds: ['artifact_ref'], artifactDriverId: 'ownclass.ink' }], materialRefs: [] },
      { nodeId: qAmendedScalar, slots: [{ slotId: response, acceptKinds: ['scalar'] }], materialRefs: [] },
    ],
  };

  const view: ProjectedView = {
    runId,
    runCompleted: false,
    deadlinePassed: false,
    policyRevision: 1,
    deadlineRevision: 1,
    nodes: {
      [qCloudInk]: { ...openNode, nodeId: qCloudInk },
      [qFixedOrder]: { ...openNode, nodeId: qFixedOrder },
      [qCleanInk]: {
        ...openNode,
        nodeId: qCleanInk,
        attemptCount: 1,
        allowedCommands: ['submit_delivery', 'amend_delivery'],
        attempts: [{
          attemptId: 'att_clean_ink' as AttemptId,
          sequence: 1,
          deliveries: [{
            envelopeVersion: 1, payloadVersion: 1, kind: 'delivery', factId: 'dlv_clean_ink' as DeliveryId, runSeq: 1, runId,
            operationId: 'op_clean_ink' as OperationId, payloadHash: digest,
            actorOpaqueId: 'learner' as ActorOpaqueId, actorKind: 'human', recordedAt: '2026-12-01T00:00:00.000Z',
            nodeId: qCleanInk, attemptId: 'att_clean_ink' as AttemptId, isPostReveal: false,
            entries: [{ slotId: response, payload: { kind: 'artifact_ref', ref: frozen } }],
          }],
        }],
      },
      [qAmendedScalar]: {
        ...openNode,
        nodeId: qAmendedScalar,
        attemptCount: 1,
        allowedCommands: ['submit_delivery', 'amend_delivery'],
        attempts: [{
          attemptId: 'att_scalar' as AttemptId,
          sequence: 1,
          deliveries: [{
            envelopeVersion: 1, payloadVersion: 1, kind: 'delivery', factId: 'dlv_scalar_v1' as DeliveryId, runSeq: 2, runId,
            operationId: 'op_scalar_v1' as OperationId, payloadHash: digest,
            actorOpaqueId: 'learner' as ActorOpaqueId, actorKind: 'human', recordedAt: '2026-12-01T00:00:00.000Z',
            nodeId: qAmendedScalar, attemptId: 'att_scalar' as AttemptId, isPostReveal: false,
            entries: [{ slotId: response, payload: { kind: 'scalar', value: 'v1_ans' } }],
          }],
        }],
      },
    },
  };

  // Pure function check before mounting
  const pureDirty = collectNodesNeedingSubmissionFlush(spec, view, items, {
    scalarDrafts: { [`${qAmendedScalar}:${response}`]: 'v2_ans' },
    inkDrafts: {},
    frozenInk: { [`${qCloudInk}:${response}`]: frozen, [`${qCleanInk}:${response}`]: frozen },
    dirtyInkKeys: new Set(),
  });
  expect(pureDirty.map((n) => n.nodeId)).toEqual([qCloudInk, qFixedOrder, qAmendedScalar]);

  const submittedNodes: string[] = [];
  let failTargetNode: string | null = qAmendedScalar;
  let seqCounter = 3;
  let currentView: ProjectedView = view;

  const fetchSpy = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), 'http://kernel.test');
    if (url.pathname === '/api/kernel/telemetry') {
      return Response.json({ ok: true, value: { acceptedCount: 0 } });
    }
    if (url.pathname.includes('/artifacts/ownclass.ink/')) {
      return Response.json({ ok: true, value: { representation: { engine: 'atrament', strokes: [{ points: [{ x: 1, y: 2 }, { x: 4, y: 5 }] }] } } });
    }
    if (url.pathname.includes('/answer-drafts/')) {
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { expectedRevision: number; value: unknown };
        return Response.json({ ok: true, data: { revision: body.expectedRevision + 1, value: body.value } });
      }
      if (url.pathname.includes(`/${qCloudInk}/`)) {
        return Response.json({ ok: true, data: { revision: 2, value: JSON.stringify({ kind: 'frozen_ink_draft_v1', ref: frozen }) } });
      }
      return Response.json({ ok: true, data: { revision: 0, value: null } });
    }
    if (url.pathname.endsWith('/commands')) {
      const cmd = JSON.parse(String(init?.body)) as { nodeId: string };
      if (cmd.nodeId === failTargetNode) {
        return Response.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: '单题补交模拟失败', retryable: true } }, { status: 503 });
      }
      const parsedCmd = JSON.parse(String(init?.body)) as {
        nodeId: NodeId;
        operationId: OperationId;
        entries: DeliveryFact['entries'];
      };
      submittedNodes.push(parsedCmd.nodeId);
      const nextSeq = ++seqCounter;
      const prevNode = currentView.nodes?.[parsedCmd.nodeId] ?? { ...openNode, nodeId: parsedCmd.nodeId };
      const prevDeliveries = prevNode.attempts?.at(-1)?.deliveries ?? [];
      const nextDelivery: DeliveryFact = {
        envelopeVersion: 1, payloadVersion: 1, kind: 'delivery',
        factId: (`dlv_${nextSeq}`) as DeliveryId, runSeq: nextSeq, runId,
        operationId: parsedCmd.operationId, payloadHash: digest,
        actorOpaqueId: 'learner' as ActorOpaqueId, actorKind: 'human', recordedAt: '2026-12-01T00:01:00.000Z',
        nodeId: parsedCmd.nodeId, attemptId: (`att_${parsedCmd.nodeId}`) as AttemptId, isPostReveal: false,
        entries: parsedCmd.entries,
      };
      currentView = {
        ...currentView,
        nodes: {
          ...currentView.nodes,
          [parsedCmd.nodeId]: {
            ...prevNode,
            attemptCount: Math.max(1, prevNode.attemptCount),
            allowedCommands: ['submit_delivery', 'amend_delivery'],
            attempts: [{ attemptId: (`att_${parsedCmd.nodeId}`) as AttemptId, sequence: 1, deliveries: [...prevDeliveries, nextDelivery] }],
          },
        },
      };
      return Response.json({ ok: true, value: { fact: nextDelivery, view: currentView } });
    }
    throw new Error('Unexpected request ' + url.pathname);
  });

  const bridgeBox: { current: KernelWorkspaceDraftBridge | null } = { current: null };
  const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl: fetchSpy });
  const handle = render(
    <MemoryRouter>
      <KernelAttemptWorkspace
        runId={runId}
        namespaceId={'migration_namespace' as NamespaceId}
        principalId={'migration_learner' as PrincipalId}
        spec={spec}
        publicItems={items}
        client={client}
        initialView={view}
        onDraftBridgeChange={(bridge) => {
          bridgeBox.current = bridge;
        }}
      />
    </MemoryRouter>,
  );

  // Wait for qCloudInk cloud draft to hydrate on default focus (node 0)
  expect(await screen.findByText('已填入 2 个固定项')).toBeVisible();
  await waitFor(() => expect(bridgeBox.current?.canSatisfyAllRequiredOnFlush).toBe(true));

  // Modify already-submitted scalar question without clicking per-question save
  const amendedCard = document.getElementById(`node-${qAmendedScalar}`) as HTMLElement;
  const amendedInput = within(amendedCard).getByRole('textbox');
  fireEvent.change(amendedInput, { target: { value: 'v2_ans' } });
  await waitFor(() => expect(bridgeBox.current?.hasUnsubmittedDraftChanges).toBe(true));
  expect(bridgeBox.current?.canSatisfyAllRequiredOnFlush).toBe(true);

  // Flush when qAmendedScalar fails -> returns false immediately and never re-submits qCleanInk
  let flushOk = true;
  await act(async () => {
    flushOk = Boolean(await bridgeBox.current?.flushUnsubmittedDrafts());
  });
  expect(flushOk).toBe(false);
  expect(submittedNodes).toEqual([qCloudInk, qFixedOrder]);
  expect(submittedNodes).not.toContain(qCleanInk);

  // Retry after failure clears -> completes remaining dirty node and returns true
  failTargetNode = null;
  submittedNodes.length = 0;
  await act(async () => {
    flushOk = Boolean(await bridgeBox.current?.flushUnsubmittedDrafts());
  });
  expect(flushOk).toBe(true);
  expect(submittedNodes).toEqual([qAmendedScalar]);

  // Clearing an already-submitted answer to empty string marks it dirty, disables canSatisfyAllRequiredOnFlush, and blocks flush
  submittedNodes.length = 0;
  fireEvent.change(amendedInput, { target: { value: '   ' } });
  await waitFor(() => expect(bridgeBox.current?.hasUnsubmittedDraftChanges).toBe(true));
  expect(bridgeBox.current?.canSatisfyAllRequiredOnFlush).toBe(false);
  await act(async () => {
    flushOk = Boolean(await bridgeBox.current?.flushUnsubmittedDrafts());
  });
  expect(flushOk).toBe(false);
  expect(submittedNodes).toHaveLength(0);
  handle.unmount();
});
