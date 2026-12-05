import type {
  ActorOpaqueId, ArtifactRef, AttemptId, DeliveryFact, DeliveryId,
  NamespaceId, NodeId, OperationId, PrincipalId, ProjectedNodeView, ProjectedView, RunId, SlotId, TelemetryEventInput,
} from '@learning-kernel/core';
import { OwnClassKernelClient, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { preparePwaUpdate } from '@/lib/pwa-update-safety';
import { KernelAttemptWorkspace } from './KernelAttemptWorkspace.js';
import { draftStorageKey } from './kernel-draft-journal.js';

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
      principalId={'migration_learner' as PrincipalId} {...{ spec, client, publicItems, initialView: view }}
    />
  </MemoryRouter>);
  return { mount, requests, view };
}

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 })));
});

afterEach(() => {
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  localStorage.clear();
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
  expect(localStorage.getItem(scalarKey)).toBe(JSON.stringify('x = 12'));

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
        spec={twoNodeSpec}
        publicItems={publicItems}
        client={client}
        initialView={twoNodeView}
      />
    </MemoryRouter>,
  );

  const cardA = await screen.findByRole('link', { name: /第 1 题/ });
  expect(cardA).toBeVisible();
  // Mounting must NEVER send an immediate telemetry HTTP request
  expect(telemetryBatches).toHaveLength(0);

  // Spend 4000ms visible on nodeA (going offline at +1000ms), then hide page for 6000ms (hidden time must NOT be counted!)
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

  // 6000ms hidden gap -> ignored in elapsed time
  fakeNow += 6000;
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
  });
  await waitFor(() => expect(telemetryBatches).toHaveLength(2));

  // Spend 2000ms visible on nodeA, switch focus to nodeB for 3000ms, then back to nodeA for 1000ms => nodeA active = 4000 + 2000 + 1000 = 7000ms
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
  // Unmounting must NOT fire any unawaited telemetry request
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
  await screen.findByRole('link', { name: /第 1 题/ });
  act(() => {
    window.dispatchEvent(new Event('offline'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  roHandle.unmount();
  expect(telemetrySpy).not.toHaveBeenCalled();

  // Client instance whose recordTelemetry method is missing at runtime (like partial vi.mock classes)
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
