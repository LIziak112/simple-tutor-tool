import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ArtifactId, NamespaceId, NodeId, PrincipalId, ProjectedView, RunId, SlotId } from '@learning-kernel/core';
import { OwnClassKernelClient, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import {
  type AnswerDraftOfflineStoragePort,
  InMemoryAnswerDraftOfflineStore,
} from './indexeddb-offline-adapter';
import { KernelAttemptWorkspace } from './KernelAttemptWorkspace';
import {
  decodeKernelInkDraftString,
  encodeKernelInkDraftString,
  KernelInkPad,
  type KernelInkDoc,
} from './KernelInkPad';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const RUN_ID = 'run_w5_ink_1' as RunId;
const NS_ID = 'ns_w5' as NamespaceId;
const STU_ID = 'stu_w5' as PrincipalId;
const NODE_SOLVE = 'q_solve_1' as NodeId;
const SLOT_RESP = 'response' as SlotId;

const SOLVE_SPEC: PublicRunSpec = {
  specId: 'spec_w5_solve',
  version: '1.0.0',
  nodes: [
    {
      nodeId: NODE_SOLVE,
      materialRefs: [],
      slots: [
        {
          slotId: SLOT_RESP,
          itemRef: { itemId: NODE_SOLVE as never, version: '1.0.0' as never },
          acceptKinds: ['scalar', 'artifact_ref'],
          artifactDriverId: 'ownclass.ink',
        },
      ],
    },
  ],
};

const SOLVE_ITEMS = new Map<string, RunBootstrapData['publicItems'][number]>([
  [
    `${NODE_SOLVE}@1.0.0`,
    {
      schemaVersion: 1,
      namespaceId: NS_ID,
      itemId: NODE_SOLVE as never,
      version: '1.0.0' as never,
      kind: 'ownclass.question.solve',
      visibility: 'public',
      publicPayload: {
        id: 'q_solve_1',
        type: 'solve',
        difficulty: 3,
        knowledge: ['导数综合'],
        stemMd: '求函数 $f(x)=x^2-2x$ 的最小值并写出推导过程。',
        hintCount: 0,
      },
      createdAt: '2026-12-02T00:00:00.000Z',
    },
  ],
]);

function emptySolveView(): ProjectedView {
  return {
    runId: RUN_ID,
    policyRevision: 1,
    deadlineRevision: 1,
    runCompleted: false,
    deadlinePassed: false,
    nodes: {
      [NODE_SOLVE]: {
        nodeId: NODE_SOLVE,
        active: true,
        unlocked: true,
        completed: false,
        hasPendingEval: false,
        attemptCount: 0,
        canStartNewAttempt: true,
        allowedCommands: ['submit_delivery'],
        attempts: [],
      },
    } as NonNullable<ProjectedView['nodes']>,
  };
}

describe('Wave 5 PR #214 & PR #213 — Live Stroke Rendering & Formal Handwriting Draft Persistence', () => {
  it('PR #214: paints accepted stroke points onto canvas DURING pointermove before pointerup, ignores finger touch scroll, and fires confirmed onDocChange only on pointerup', () => {
    const mockCtx = {
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
      lineCap: 'round',
      lineJoin: 'round',
      globalAlpha: 1,
    };
    const getCtxSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(mockCtx as unknown as CanvasRenderingContext2D);

    const docChanges: KernelInkDoc[] = [];
    const { container } = render(
      <KernelInkPad inputEnabled={true} onDocChange={(doc) => docChanges.push(doc)} />
    );
    const canvas = container.querySelector('canvas')!;
    expect(canvas).toBeTruthy();
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 500,
      bottom: 200,
      width: 500,
      height: 200,
      toJSON: () => ({}),
    });
    canvas.setPointerCapture = vi.fn();

    mockCtx.stroke.mockClear();
    fireEvent.pointerDown(canvas, { pointerId: 99, pointerType: 'touch', clientX: 50, clientY: 40, pressure: 0.5, buttons: 1 });
    fireEvent.pointerMove(canvas, { pointerId: 99, pointerType: 'touch', clientX: 150, clientY: 90, pressure: 0.5, buttons: 1 });
    expect(mockCtx.stroke).not.toHaveBeenCalled();

    fireEvent.pointerDown(canvas, { pointerId: 7, pointerType: 'pen', clientX: 50, clientY: 40, pressure: 0.6, buttons: 1 });
    fireEvent.pointerMove(canvas, { pointerId: 7, pointerType: 'pen', clientX: 150, clientY: 90, pressure: 0.8, buttons: 1 });

    expect(mockCtx.stroke).toHaveBeenCalled();
    expect(canvas.getAttribute('data-active-stroke')).toBe('true');
    expect(docChanges.length).toBe(0);

    fireEvent.pointerUp(canvas, { pointerId: 7, pointerType: 'pen', clientX: 150, clientY: 90, pressure: 0.8 });
    expect(canvas.getAttribute('data-active-stroke')).toBe('false');
    expect(canvas.getAttribute('data-stroke-count')).toBe('1');
    expect(docChanges.length).toBe(1);
    expect(docChanges[0]!.strokes.length).toBe(1);

    getCtxSpy.mockRestore();
  });

  it('PR #213: persists unsubmitted formal handwriting across full page reload (preserving points, pressure, color, width & text conclusion orthogonally) with zero deliveries, and replays exact frozen ArtifactRef on lost ACK even across remount', async () => {
    const offlineStore = new InMemoryAnswerDraftOfflineStore();
    const serverDrafts = new Map<string, { revision: number; draft: string; updatedAtMs: number }>();
    let freezeCount = 0;
    let submitCalls = 0;
    let failNextSubmitAck = false;
    const submittedOpIds: string[] = [];
    const submittedArtifactIds: (string | null)[] = [];

    const createClient = () =>
      new OwnClassKernelClient({
        baseUrl: 'http://kernel.test',
        fetchImpl: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input.toString());
          const method = init?.method ?? 'GET';
          if (method === 'GET' && url.pathname === `/api/v3/drafts/${RUN_ID}`) {
            const drafts = Array.from(serverDrafts.entries()).map(([k, v]) => {
              const [nodeId, slotId] = k.split(':');
              return { nodeId, slotId, revision: v.revision, draft: v.draft, updatedAtMs: v.updatedAtMs };
            });
            return jsonResponse({ ok: true, value: { drafts } });
          }
          const draftMatch = /^\/api\/v3\/drafts\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(url.pathname);
          if (method === 'POST' && draftMatch) {
            const body = JSON.parse(String(init?.body ?? '{}')) as { expectedRevision: number; draft: string };
            const key = `${draftMatch[2]}:${draftMatch[3]}`;
            const cur = serverDrafts.get(key)?.revision ?? 0;
            const nextRev = cur + 1;
            serverDrafts.set(key, { revision: nextRev, draft: body.draft, updatedAtMs: 1700000000000 + nextRev });
            return jsonResponse({ ok: true, value: { status: 'saved', newRevision: nextRev, replayed: false } });
          }
          if (method === 'POST' && url.pathname === '/api/kernel/artifacts/freeze') {
            freezeCount += 1;
            const artId = `ink_frozen_${freezeCount}` as ArtifactId;
            return jsonResponse({
              ok: true,
              value: {
                schemaVersion: 1,
                driverId: 'ownclass.ink',
                driverVersion: '1.0.0',
                artifactId: artId,
                revision: 1,
                contentHash: `sha256:test_${freezeCount}`,
                mimeType: 'application/vnd.ownclass.ink+json+gzip',
              },
            });
          }
          if (method === 'POST' && url.pathname === `/api/kernel/runs/${RUN_ID}/commands`) {
            submitCalls += 1;
            const cmd = JSON.parse(String(init?.body ?? '{}')) as {
              operationId: string;
              entries: Array<{ payload: { kind: string; ref?: { artifactId: string } } }>;
            };
            submittedOpIds.push(cmd.operationId);
            submittedArtifactIds.push(cmd.entries[0]?.payload?.ref?.artifactId ?? null);
            if (failNextSubmitAck) {
              failNextSubmitAck = false;
              return jsonResponse(
                { ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Network timeout', retryable: true } },
                503
              );
            }
            return jsonResponse({
              ok: true,
              value: {
                accepted: true,
                replayed: false,
                view: {
                  ...emptySolveView(),
                  nodes: {
                    [NODE_SOLVE]: {
                      nodeId: NODE_SOLVE,
                      active: true,
                      unlocked: true,
                      completed: true,
                      hasPendingEval: true,
                      attemptCount: 1,
                      canStartNewAttempt: false,
                      allowedCommands: [],
                      attempts: [],
                    },
                  } as NonNullable<ProjectedView['nodes']>,
                },
              },
            });
          }
          return jsonResponse({ ok: true, value: { revision: 0, draft: null } });
        },
      });

    const firstMount = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID}
          namespaceId={NS_ID}
          principalId={STU_ID}
          spec={SOLVE_SPEC}
          publicItems={SOLVE_ITEMS}
          client={createClient()}
          offlineDraftStore={offlineStore}
          draftSyncDebounceMs={10}
          initialView={emptySolveView()}
        />
      </MemoryRouter>
    );

    fireEvent.click(screen.getByRole('button', { name: /手写作答/ }));
    fireEvent.click(screen.getByRole('button', { name: '靛蓝' }));

    const canvas = firstMount.container.querySelector('canvas')!;
    canvas.setPointerCapture = vi.fn();
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 1000,
      bottom: 400,
      width: 1000,
      height: 400,
      toJSON: () => ({}),
    });

    fireEvent.pointerDown(canvas, { pointerId: 1, pointerType: 'pen', clientX: 120, clientY: 80, pressure: 0.45, buttons: 1 });
    fireEvent.pointerMove(canvas, { pointerId: 1, pointerType: 'pen', clientX: 360, clientY: 220, pressure: 0.85, buttons: 1 });
    fireEvent.pointerUp(canvas, { pointerId: 1, pointerType: 'pen', clientX: 360, clientY: 220, pressure: 0.85 });

    fireEvent.change(screen.getByLabelText(/最终答案/), { target: { value: '最小值为 -1' } });

    await waitFor(() => {
      expect(serverDrafts.has(`${NODE_SOLVE}:${SLOT_RESP}__ink`)).toBe(true);
      expect(serverDrafts.has(`${NODE_SOLVE}:${SLOT_RESP}`)).toBe(true);
    });
    expect(submitCalls).toBe(0);
    expect(freezeCount).toBe(0);

    const savedInkDoc = decodeKernelInkDraftString(serverDrafts.get(`${NODE_SOLVE}:${SLOT_RESP}__ink`)?.draft);
    expect(savedInkDoc?.strokes.length).toBe(1);
    expect(savedInkDoc?.strokes[0]?.color.toLowerCase()).toBe('#1d4ed8');
    expect(savedInkDoc?.strokes[0]?.width).toBe(2.5);
    const pts = savedInkDoc?.strokes[0]?.points ?? [];
    expect(pts.length).toBe(2);
    expect(pts[0]!.x).toBeCloseTo(120, 5);
    expect(pts[0]!.y).toBeCloseTo(80, 5);
    expect(pts[0]!.pressure).toBeCloseTo(0.45, 5);
    expect(pts[1]!.x).toBeCloseTo(360, 5);
    expect(pts[1]!.y).toBeCloseTo(220, 5);
    expect(pts[1]!.pressure).toBeCloseTo(0.85, 5);

    firstMount.unmount();

    const secondMount = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID}
          namespaceId={NS_ID}
          principalId={STU_ID}
          spec={SOLVE_SPEC}
          publicItems={SOLVE_ITEMS}
          client={createClient()}
          offlineDraftStore={offlineStore}
          draftSyncDebounceMs={10}
          initialView={emptySolveView()}
        />
      </MemoryRouter>
    );

    fireEvent.click(screen.getByRole('button', { name: /手写作答/ }));
    await waitFor(() => {
      const restoredCanvas = secondMount.container.querySelector('canvas')!;
      expect(restoredCanvas.getAttribute('data-stroke-count')).toBe('1');
    });
    expect((screen.getByLabelText(/最终答案/) as HTMLTextAreaElement).value).toBe('最小值为 -1');
    expect(submitCalls).toBe(0);

    failNextSubmitAck = true;
    fireEvent.click(screen.getByRole('button', { name: '提交本题' }));
    await waitFor(() => {
      expect(submitCalls).toBe(1);
    });
    expect(freezeCount).toBe(1);
    expect(submittedArtifactIds[0]).toBe('ink_frozen_1');

    const canvas2 = secondMount.container.querySelector('canvas')!;
    canvas2.setPointerCapture = vi.fn();
    vi.spyOn(canvas2, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 1000,
      bottom: 400,
      width: 1000,
      height: 400,
      toJSON: () => ({}),
    });
    fireEvent.pointerDown(canvas2, { pointerId: 2, pointerType: 'pen', clientX: 500, clientY: 100, pressure: 0.5, buttons: 1 });
    fireEvent.pointerMove(canvas2, { pointerId: 2, pointerType: 'pen', clientX: 600, clientY: 180, pressure: 0.7, buttons: 1 });
    fireEvent.pointerUp(canvas2, { pointerId: 2, pointerType: 'pen', clientX: 600, clientY: 180, pressure: 0.7 });

    secondMount.unmount();

    render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID}
          namespaceId={NS_ID}
          principalId={STU_ID}
          spec={SOLVE_SPEC}
          publicItems={SOLVE_ITEMS}
          client={createClient()}
          offlineDraftStore={offlineStore}
          draftSyncDebounceMs={10}
          initialView={emptySolveView()}
        />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect((screen.getByLabelText(/最终答案/) as HTMLTextAreaElement).value).toBe('最小值为 -1');
    });
    fireEvent.click(screen.getByRole('button', { name: '提交本题' }));
    await waitFor(() => {
      expect(submitCalls).toBe(2);
    });
    expect(freezeCount).toBe(1);
    expect(submittedOpIds[1]).toBe(submittedOpIds[0]);
    expect(submittedArtifactIds[1]).toBe('ink_frozen_1');
  });

  it('PR #213: handles offline reload + online catch-up, QuotaExceededError alert without losing in-memory strokes, and dual-device ink conflict preservation', async () => {
    const offlineStore = new InMemoryAnswerDraftOfflineStore();
    let online = false;
    const serverDrafts = new Map<string, { revision: number; draft: string; updatedAtMs: number }>();

    const remoteDoc: KernelInkDoc = {
      engine: 'ink-kit',
      logicalWidth: 1000,
      strokes: [
        {
          strokeId: 'remote_stk_1',
          tool: 'pen',
          color: '#B91C1C',
          width: 2.5,
          points: [
            { x: 10, y: 20, pressure: 0.5, timestampMs: 1 },
            { x: 90, y: 120, pressure: 0.6, timestampMs: 2 },
          ],
        },
        {
          strokeId: 'remote_stk_2',
          tool: 'pen',
          color: '#B91C1C',
          width: 2.5,
          points: [
            { x: 200, y: 50, pressure: 0.5, timestampMs: 3 },
            { x: 300, y: 150, pressure: 0.6, timestampMs: 4 },
          ],
        },
      ],
    };

    const client = new OwnClassKernelClient({
      baseUrl: 'http://kernel.test',
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.pathname === `/api/v3/drafts/${RUN_ID}`) {
          const drafts = Array.from(serverDrafts.entries()).map(([k, v]) => {
            const [nodeId, slotId] = k.split(':');
            return { nodeId, slotId, revision: v.revision, draft: v.draft, updatedAtMs: v.updatedAtMs };
          });
          return jsonResponse({ ok: true, value: { drafts } });
        }
        const draftMatch = /^\/api\/v3\/drafts\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(url.pathname);
        if (method === 'POST' && draftMatch) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { expectedRevision: number; draft: string };
          const key = `${draftMatch[2]}:${draftMatch[3]}`;
          const cur = serverDrafts.get(key);
          if (cur && body.expectedRevision !== cur.revision) {
            return jsonResponse(
              {
                ok: false,
                value: {
                  status: 'revision_conflict',
                  latestRevision: cur.revision,
                  latestDraft: cur.draft,
                  latestUpdatedAtMs: cur.updatedAtMs,
                },
              },
              409
            );
          }
          const nextRev = (cur?.revision ?? 0) + 1;
          serverDrafts.set(key, { revision: nextRev, draft: body.draft, updatedAtMs: 1700000100000 + nextRev });
          return jsonResponse({ ok: true, value: { status: 'saved', newRevision: nextRev, replayed: false } });
        }
        return jsonResponse({ ok: true, value: { revision: 0, draft: null } });
      },
    });

    const m1 = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID}
          namespaceId={NS_ID}
          principalId={STU_ID}
          spec={SOLVE_SPEC}
          publicItems={SOLVE_ITEMS}
          client={client}
          offlineDraftStore={offlineStore}
          isOnline={() => online}
          draftSyncDebounceMs={10}
          initialView={emptySolveView()}
        />
      </MemoryRouter>
    );

    fireEvent.click(screen.getByRole('button', { name: /手写作答/ }));
    const c1 = m1.container.querySelector('canvas')!;
    c1.setPointerCapture = vi.fn();
    vi.spyOn(c1, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 400, width: 1000, height: 400, toJSON: () => ({}),
    });
    fireEvent.pointerDown(c1, { pointerId: 1, pointerType: 'pen', clientX: 40, clientY: 50, pressure: 0.5, buttons: 1 });
    fireEvent.pointerMove(c1, { pointerId: 1, pointerType: 'pen', clientX: 140, clientY: 150, pressure: 0.7, buttons: 1 });
    fireEvent.pointerUp(c1, { pointerId: 1, pointerType: 'pen', clientX: 140, clientY: 150, pressure: 0.7 });

    await waitFor(() => {
      expect(screen.getByText(/已保存至本机（离线待同步）/)).toBeTruthy();
    });
    expect(serverDrafts.size).toBe(0);
    m1.unmount();

    serverDrafts.set(`${NODE_SOLVE}:${SLOT_RESP}__ink`, {
      revision: 2,
      draft: encodeKernelInkDraftString(remoteDoc),
      updatedAtMs: 1700000099999,
    });
    online = true;

    const m2 = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID}
          namespaceId={NS_ID}
          principalId={STU_ID}
          spec={SOLVE_SPEC}
          publicItems={SOLVE_ITEMS}
          client={client}
          offlineDraftStore={offlineStore}
          isOnline={() => online}
          draftSyncDebounceMs={10}
          initialView={emptySolveView()}
        />
      </MemoryRouter>
    );

    const conflictCard = await screen.findByTestId(`ink-draft-conflict-${NODE_SOLVE}-${SLOT_RESP}`);
    expect(conflictCard.textContent).toContain('共 1 笔手写演算');
    expect(conflictCard.textContent).toContain('共 2 笔手写演算');

    fireEvent.click(screen.getByRole('button', { name: /手写作答/ }));
    expect(m2.container.querySelector('canvas')!.getAttribute('data-stroke-count')).toBe('1');

    fireEvent.click(screen.getByRole('button', { name: '采用云端手写版本' }));
    await waitFor(() => {
      expect(m2.container.querySelector('canvas')!.getAttribute('data-stroke-count')).toBe('2');
    });
    m2.unmount();

    const quotaStore: AnswerDraftOfflineStoragePort = {
      loadDraft: async () => undefined,
      listDraftsByPrefix: async () => [],
      saveDraft: async () => {
        const err = new Error('QuotaExceededError: disk full');
        err.name = 'QuotaExceededError';
        throw err;
      },
    };
    const m3 = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID}
          namespaceId={NS_ID}
          principalId={STU_ID}
          spec={SOLVE_SPEC}
          publicItems={SOLVE_ITEMS}
          client={client}
          offlineDraftStore={quotaStore}
          isOnline={() => true}
          draftSyncDebounceMs={10}
          initialView={emptySolveView()}
        />
      </MemoryRouter>
    );
    fireEvent.click(screen.getByRole('button', { name: /手写作答/ }));
    const c3 = m3.container.querySelector('canvas')!;
    c3.setPointerCapture = vi.fn();
    vi.spyOn(c3, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 400, width: 1000, height: 400, toJSON: () => ({}),
    });
    fireEvent.pointerDown(c3, { pointerId: 3, pointerType: 'pen', clientX: 80, clientY: 80, pressure: 0.5, buttons: 1 });
    fireEvent.pointerMove(c3, { pointerId: 3, pointerType: 'pen', clientX: 180, clientY: 180, pressure: 0.7, buttons: 1 });
    fireEvent.pointerUp(c3, { pointerId: 3, pointerType: 'pen', clientX: 180, clientY: 180, pressure: 0.7 });

    const alert = await screen.findByTestId('draft-storage-alert');
    expect(alert.textContent).toContain('QuotaExceededError');
    expect(c3.getAttribute('data-stroke-count')).toBe('1');
    m3.unmount();
  });
});
