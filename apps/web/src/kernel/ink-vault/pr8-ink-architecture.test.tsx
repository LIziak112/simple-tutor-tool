// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import type {
  ArtifactRef,
  NamespaceId,
  NodeId,
  PrincipalId,
  ProjectedNodeView,
  ProjectedView,
  RunId,
  SlotId,
} from '@learning-kernel/core';
import { OwnClassKernelClient, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';
import { InkCanvasEngine, MAX_DELETED_POINTS } from '@ownclass/ink-kit';
import type { ItemId, ItemVersion } from '@ownclass/workspace-shell';
import { serializeKernelInkDoc } from '@tutor/contract';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KernelEvidenceCanvas, type EvidenceStroke } from '@/features/ink/components/ink-evidence-canvas';
import {
  computeClampedCanvasBackingSize,
  INK_MAX_BACKING_AREA_PIXELS,
  INK_MAX_BACKING_SIDE_PIXELS,
} from '@/features/ink/engine/use-ink-canvas-surface';
import { TimestampRingBuffer } from '@/features/ink/lab/feel-surface';
import { BlockHost } from '../BlockHost.js';
import { blockHostViewportScheduler } from '../block-host-scheduler.js';
import { STORE_VAULT_KV } from '../indexeddb-offline-adapter.js';
import { KernelAnnotationPanel } from '../KernelAnnotationPanel.js';
import { KernelAttemptWorkspace } from '../KernelAttemptWorkspace.js';
import { draftStorageKey } from '../kernel-draft-journal.js';
import {
  clearInkDraftVaultOnLogout,
  inkDraftVault,
  resetInkDraftVaultForTest,
} from './ink-draft-vault.js';

interface FakeIdbHarness {
  readonly factory: IDBFactory;
  readonly kvRows: Map<string, { key: string; value: string; updatedAt: number }>;
  readonly getPutTxCount: () => number;
  setDelayPutCompletion(manual: boolean): void;
  flushDelayedPuts(): void;
  setDelayGetAllCompletion(manual: boolean): void;
  flushDelayedGetAll(): void;
}

function createFakeIndexedDbHarness(): FakeIdbHarness {
  const kvRows = new Map<string, { key: string; value: string; updatedAt: number }>();
  const otherStores = new Map<string, Map<string, unknown>>([
    ['drafts', new Map()],
    ['tombstones', new Map()],
    ['base_images', new Map()],
  ]);

  let putTxCount = 0;
  let delayPuts = false;
  const pendingPutTxCompletions: Array<() => void> = [];
  let delayGetAll = false;
  const pendingGetAllCompletions: Array<() => void> = [];

  const objectStoreNames = {
    contains: (name: string) => name === STORE_VAULT_KV || otherStores.has(name),
  } as unknown as DOMStringList;

  const db = {
    objectStoreNames,
    createObjectStore: (name: string) => {
      if (name !== STORE_VAULT_KV && !otherStores.has(name)) {
        otherStores.set(name, new Map());
      }
      return {};
    },
    close: () => {},
    transaction: (_names: string | string[], mode: IDBTransactionMode = 'readonly') => {
      const tx: {
        oncomplete: (() => void) | null;
        onerror: (() => void) | null;
        onabort: (() => void) | null;
        error: DOMException | null;
        abort: () => void;
        objectStore: (storeName: string) => unknown;
      } = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        error: null,
        abort: () => {
          queueMicrotask(() => tx.onabort?.());
        },
        objectStore: (storeName: string) => ({
          getAll: () => {
            const req: { result: unknown[]; error: null; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
              result: [],
              error: null,
              onsuccess: null,
              onerror: null,
            };
            const complete = () => {
              req.result =
                storeName === STORE_VAULT_KV
                  ? [...kvRows.values()]
                  : [...(otherStores.get(storeName)?.values() ?? [])];
              req.onsuccess?.();
              queueMicrotask(() => tx.oncomplete?.());
            };
            if (delayGetAll && storeName === STORE_VAULT_KV) {
              pendingGetAllCompletions.push(complete);
            } else {
              queueMicrotask(complete);
            }
            return req;
          },
          put: (record: { key: string; value: string; updatedAt?: number }) => {
            putTxCount += 1;
            const req: { result: string; error: null; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
              result: record.key,
              error: null,
              onsuccess: null,
              onerror: null,
            };
            const applyPut = () => {
              if (storeName === STORE_VAULT_KV) {
                kvRows.set(record.key, {
                  key: record.key,
                  value: record.value,
                  updatedAt: record.updatedAt ?? Date.now(),
                });
              }
              req.onsuccess?.();
              tx.oncomplete?.();
            };
            if (delayPuts && mode === 'readwrite') {
              pendingPutTxCompletions.push(applyPut);
            } else {
              // Synchronously stage into store on readwrite transaction creation, fire completion on microtask
              if (storeName === STORE_VAULT_KV) {
                kvRows.set(record.key, {
                  key: record.key,
                  value: record.value,
                  updatedAt: record.updatedAt ?? Date.now(),
                });
              }
              queueMicrotask(() => {
                req.onsuccess?.();
                tx.oncomplete?.();
              });
            }
            return req;
          },
          delete: (key: string) => {
            if (storeName === STORE_VAULT_KV) kvRows.delete(key);
            const req = { result: undefined, error: null, onsuccess: null as (() => void) | null, onerror: null };
            queueMicrotask(() => {
              req.onsuccess?.();
              tx.oncomplete?.();
            });
            return req;
          },
          clear: () => {
            if (storeName === STORE_VAULT_KV) kvRows.clear();
            else otherStores.get(storeName)?.clear();
            const req = { result: undefined, error: null, onsuccess: null as (() => void) | null, onerror: null };
            queueMicrotask(() => {
              req.onsuccess?.();
              tx.oncomplete?.();
            });
            return req;
          },
        }),
      };
      return tx as unknown as IDBTransaction;
    },
  } as unknown as IDBDatabase;

  const factory = {
    open: () => {
      const openReq: {
        result: IDBDatabase;
        error: null;
        onupgradeneeded: (() => void) | null;
        onsuccess: (() => void) | null;
        onerror: (() => void) | null;
      } = {
        result: db,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };
      queueMicrotask(() => {
        openReq.onupgradeneeded?.();
        openReq.onsuccess?.();
      });
      return openReq as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;

  return {
    factory,
    kvRows,
    getPutTxCount: () => putTxCount,
    setDelayPutCompletion: (manual: boolean) => {
      delayPuts = manual;
    },
    flushDelayedPuts: () => {
      while (pendingPutTxCompletions.length > 0) {
        pendingPutTxCompletions.shift()?.();
      }
    },
    setDelayGetAllCompletion: (manual: boolean) => {
      delayGetAll = manual;
    },
    flushDelayedGetAll: () => {
      while (pendingGetAllCompletions.length > 0) {
        pendingGetAllCompletions.shift()?.();
      }
    },
  };
}

const runId = 'pr8_run' as RunId;
const nodeId = 'pr8_q1' as NodeId;
const slotId = 'response' as SlotId;
const digest = ('sha256:jcs-v1:' + 'b'.repeat(64)) as ArtifactRef['contentHash'];
const frozenRef: ArtifactRef = {
  schemaVersion: 1,
  artifactId: 'pr8_frozen_ink' as ArtifactRef['artifactId'],
  revision: 1,
  driverId: 'ownclass.ink',
  driverVersion: '1.0.0',
  contentHash: digest,
  mimeType: 'application/vnd.ownclass.ink+json+gzip',
};

const openNode: ProjectedNodeView = {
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

const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>();

describe('PR-8 Architectural Verification (IR-08a / IR-08b / IR-08c & BlockHost Single Scheduler)', () => {
  afterEach(() => {
    cleanup();
    Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true, writable: true });
    resetInkDraftVaultForTest();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('Metric 1 (IR-08a): 0ms lift-pen immediate submit awaits drainVaultWrites() and succeeds 100% without false-positive draft failure', async () => {
    const idb = createFakeIndexedDbHarness();
    vi.stubGlobal('indexedDB', idb.factory);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);

    const spec: PublicRunSpec = {
      specId: 'pr8_spec_m1',
      version: '1.0.0',
      nodes: [
        {
          nodeId,
          slots: [{ slotId, acceptKinds: ['artifact_ref'], artifactDriverId: 'ownclass.ink' }],
          materialRefs: [],
        },
      ],
    };
    const view: ProjectedView = {
      runId,
      runCompleted: false,
      deadlinePassed: false,
      policyRevision: 1,
      deadlineRevision: 1,
      nodes: { [nodeId]: openNode },
    };

    const submittedCommands: unknown[] = [];
    const client = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async (input, init) => {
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
        if (url.pathname === '/api/kernel/artifacts/freeze') {
          return Response.json({ ok: true, value: frozenRef });
        }
        if (url.pathname.endsWith('/commands')) {
          submittedCommands.push(JSON.parse(String(init?.body)));
          return Response.json({ ok: true, value: { fact: null, view } });
        }
        return new Response(null, { status: 404 });
      },
    });

    render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={runId}
          namespaceId={'ns_pr8' as NamespaceId}
          principalId={'stu_pr8' as PrincipalId}
          feedbackMode="per_question"
          spec={spec}
          publicItems={publicItems}
          client={client}
          initialView={view}
        />
      </MemoryRouter>,
    );

    const handwriteBtn = await screen.findByRole('button', { name: '手写' });
    await waitFor(() => expect(inkDraftVault.isHydrated()).toBe(true));
    fireEvent.click(handwriteBtn);

    const canvas = document.querySelector<HTMLCanvasElement>('[data-tool-surface="ownclass.ink"] canvas')!;
    expect(canvas).toBeTruthy();
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 512, width: 800, height: 512, toJSON: () => ({}),
    });

    // Hold async IDB write in-flight while lifting pen and immediately tapping Submit at 0ms
    idb.setDelayPutCompletion(true);

    fireEvent.pointerDown(canvas, { pointerId: 1, pointerType: 'pen', clientX: 80, clientY: 80, pressure: 0.6, buttons: 1 });
    fireEvent.pointerMove(canvas, { pointerId: 1, pointerType: 'pen', clientX: 240, clientY: 160, pressure: 0.7, buttons: 1 });
    fireEvent.pointerUp(canvas, { pointerId: 1, pointerType: 'pen', clientX: 240, clientY: 160, pressure: 0.7 });

    expect(inkDraftVault.getInFlightWriteCount()).toBeGreaterThan(0);
    expect(inkDraftVault.hasFailedWrites()).toBe(false);

    // Click submit at 0ms while IDB write is still in-flight
    fireEvent.click(screen.getByRole('button', { name: '提交本题' }));
    expect(screen.queryByText('请先重试保存本机草稿。')).toBeNull();
    expect(submittedCommands).toHaveLength(0);

    // Release delayed IDB writes -> drainVaultWrites() resolves and submission completes 100%
    idb.setDelayPutCompletion(false);
    await act(async () => {
      idb.flushDelayedPuts();
    });

    await waitFor(() => expect(submittedCommands).toHaveLength(1));
    expect(submittedCommands[0]).toMatchObject({
      kind: 'submit_delivery',
      nodeId,
      entries: [{ slotId, payload: { kind: 'artifact_ref', ref: frozenRef } }],
    });
  });

  it('Metric 2 (IR-08a): flushSyncOnTeardown() commits dirty ink synchronously via cached IDBDatabase on unmount/question-switch despite AbortController.abort()', async () => {
    const idb = createFakeIndexedDbHarness();
    vi.stubGlobal('indexedDB', idb.factory);

    await inkDraftVault.ensureHydrated();

    // Hold async write pending so dirtyPendingSyncFlush still holds the uncommitted stroke
    idb.setDelayPutCompletion(true);
    const key = 'ownclass:formal-answer:v1:["scope_teardown","ink","q1:response"]';
    const strokeJson = JSON.stringify({
      engine: 'ink-kit',
      logicalWidth: 1000,
      strokes: [{ strokeId: 'stk_sync_1', tool: 'pen', color: '#1C1B1A', width: 3, points: [{ x: 40, y: 50, pressure: 0.6, timestampMs: 1 }] }],
    });
    void inkDraftVault.write(key, strokeJson);
    expect(idb.kvRows.has(key)).toBe(false);

    // Simulate view AbortController aborting right as component unmounts
    const viewAbort = new AbortController();
    viewAbort.abort();
    idb.setDelayPutCompletion(false);

    // Synchronous call stack teardown flush must write straight into IDB via cached sync database handle
    const committed = inkDraftVault.flushSyncOnTeardown('ownclass:formal-answer:v1:');
    expect(viewAbort.signal.aborted).toBe(true);
    expect(committed).toBe(1);
    expect(idb.kvRows.get(key)?.value).toBe(strokeJson);

    // Logout wipe clears both memory mirror and IDB store
    clearInkDraftVaultOnLogout();
    expect(inkDraftVault.readSync(key)).toBeUndefined();
    await waitFor(() => expect(idb.kvRows.size).toBe(0));
  });

  it('Metric 3 (IR-08a): hydration gate blocks stale cloud snapshot overwrite until IDB hydration finishes and seamlessly migrates legacy localStorage keys', async () => {
    const idb = createFakeIndexedDbHarness();
    vi.stubGlobal('indexedDB', idb.factory);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);

    const localScope = JSON.stringify(['ns_m3', 'stu_m3', 1, runId, 1]);
    const idbScalarKey = draftStorageKey(localScope, 'scalar', `${nodeId}:${slotId}`);
    const legacyQ2 = 'pr8_q2' as NodeId;
    const legacyKey = draftStorageKey(localScope, 'scalar', `${legacyQ2}:${slotId}`);

    // Seed offline newer answer in IDB + legacy draft in localStorage
    idb.kvRows.set(idbScalarKey, {
      key: idbScalarKey,
      value: JSON.stringify('offline_newest_42'),
      updatedAt: 100,
    });
    localStorage.setItem(legacyKey, JSON.stringify('migrated_from_legacy_ls'));

    // Delay IDB getAll() to verify cloud GET is gated behind hydration completion
    idb.setDelayGetAllCompletion(true);

    let cloudDraftGetCalls = 0;
    const spec: PublicRunSpec = {
      specId: 'pr8_spec_m3',
      version: '1.0.0',
      nodes: [
        { nodeId, slots: [{ slotId, acceptKinds: ['scalar'] }], materialRefs: [] },
        { nodeId: legacyQ2, slots: [{ slotId, acceptKinds: ['scalar'] }], materialRefs: [] },
      ],
    };
    const view: ProjectedView = {
      runId,
      runCompleted: false,
      deadlinePassed: false,
      policyRevision: 1,
      deadlineRevision: 1,
      nodes: {
        [nodeId]: openNode,
        [legacyQ2]: { ...openNode, nodeId: legacyQ2 },
      },
    };

    const client = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async (input) => {
        const url = new URL(String(input), 'http://kernel.test');
        if (url.pathname === '/api/kernel/telemetry') {
          return Response.json({ ok: true, value: { acceptedCount: 0 } });
        }
        if (url.pathname.includes('/answer-drafts/')) {
          cloudDraftGetCalls += 1;
          // Stale cloud snapshot (revision 1 = 'stale_cloud_old') must NOT overwrite offline_newest_42
          return Response.json({
            ok: true,
            data: { revision: 1, value: 'stale_cloud_old' },
          });
        }
        return new Response(null, { status: 404 });
      },
    });

    render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={runId}
          namespaceId={'ns_m3' as NamespaceId}
          principalId={'stu_m3' as PrincipalId}
          feedbackMode="per_question"
          spec={spec}
          publicItems={publicItems}
          client={client}
          initialView={view}
        />
      </MemoryRouter>,
    );

    // Before IDB hydration resolves, cloudDrafts MUST NOT fetch or overwrite local drafts
    await new Promise((r) => setTimeout(r, 20));
    expect(cloudDraftGetCalls).toBe(0);

    // Complete IDB hydration -> offline draft wins, legacy localStorage key is migrated and removed
    idb.setDelayGetAllCompletion(false);
    await act(async () => {
      idb.flushDelayedGetAll();
    });

    await waitFor(() => expect(inkDraftVault.isHydrated()).toBe(true));
    expect(localStorage.getItem(legacyKey)).toBeNull();
    expect(inkDraftVault.readSync(legacyKey)).toBe(JSON.stringify('migrated_from_legacy_ls'));
    expect(inkDraftVault.readSync(idbScalarKey)).toBe(JSON.stringify('offline_newest_42'));

    const inputs = screen.getAllByRole('textbox') as HTMLInputElement[];
    await waitFor(() => expect(inputs[0]?.value).toBe('offline_newest_42'));
    expect(inputs[1]?.value).toBe('migrated_from_legacy_ls');
  });

  it('Metric 4 (IR-08b): dpr=2 right-half pointer sampling stays ~750 in [0, 1000], 4000px tall paper clamps <= 12MP & <= 4096, and unmount zeroes canvas dimensions', () => {
    Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true });

    // Verify 4000px tall paper clamp math at dpr=2 and dpr=3
    const tallClamp = computeClampedCanvasBackingSize({
      cssWidth: 1000,
      cssHeight: 4000,
      logicalWidth: 1000,
      logicalHeight: 4000,
      devicePixelRatio: 2,
    });
    expect(tallClamp.backingWidth).toBeLessThanOrEqual(INK_MAX_BACKING_SIDE_PIXELS);
    expect(tallClamp.backingHeight).toBeLessThanOrEqual(INK_MAX_BACKING_SIDE_PIXELS);
    expect(tallClamp.backingWidth * tallClamp.backingHeight).toBeLessThanOrEqual(
      INK_MAX_BACKING_AREA_PIXELS,
    );

    // Verify wide 2000x2000 area clamp (unclamped 4000x4000 = 16MP > 12MP)
    const areaClamp = computeClampedCanvasBackingSize({
      cssWidth: 2000,
      cssHeight: 2000,
      logicalWidth: 1000,
      logicalHeight: 1000,
      devicePixelRatio: 2,
    });
    expect(areaClamp.backingWidth * areaClamp.backingHeight).toBeLessThanOrEqual(
      INK_MAX_BACKING_AREA_PIXELS,
    );

    const sampledStrokes: EvidenceStroke[] = [];
    const { getByRole, unmount } = render(
      <KernelEvidenceCanvas
        width={1000}
        height={4000}
        strokes={[]}
        label="DPR 测试画布"
        className="block"
        onStroke={(s) => sampledStrokes.push(s)}
      />,
    );

    const canvas = getByRole('img', { name: 'DPR 测试画布' }) as HTMLCanvasElement;
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      x: 100,
      y: 40,
      left: 100,
      top: 40,
      right: 900,
      bottom: 3240,
      width: 800,
      height: 3200,
      toJSON: () => ({}),
    });

    // clientX at 75% across 800px CSS width = 100 + 600 = 700 -> logical x MUST be 750 (not 1500!)
    fireEvent.pointerDown(canvas, {
      pointerId: 11,
      pointerType: 'pen',
      isPrimary: true,
      button: 0,
      clientX: 700,
      clientY: 840,
      pressure: 0.65,
    });
    fireEvent.pointerMove(canvas, {
      pointerId: 11,
      pointerType: 'pen',
      isPrimary: true,
      button: 0,
      clientX: 720,
      clientY: 1640,
      pressure: 0.7,
    });
    fireEvent.pointerUp(canvas, {
      pointerId: 11,
      pointerType: 'pen',
      isPrimary: true,
      button: 0,
      clientX: 720,
      clientY: 1640,
      pressure: 0.7,
    });

    expect(canvas.width).toBeLessThanOrEqual(4096);
    expect(canvas.height).toBeLessThanOrEqual(4096);
    expect(canvas.width * canvas.height).toBeLessThanOrEqual(12_000_000);

    expect(sampledStrokes).toHaveLength(1);
    const firstPt = sampledStrokes[0]!.points[0]!;
    expect(firstPt.x).toBeCloseTo(750, 3);
    expect(firstPt.x).toBeGreaterThanOrEqual(0);
    expect(firstPt.x).toBeLessThanOrEqual(1000);
    expect(firstPt.y).toBeCloseTo(1000, 3);

    // Unmount MUST immediately zero canvas backing dimensions to release WebKit GPU texture VRAM
    unmount();
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
  });

  it('Metric 5 (IR-08c): 240Hz 20-round write/erase (>40,000 raw points) + clear/rewrite stays well under 2MB with 100% active strokes intact', () => {
    const engine = new InkCanvasEngine({
      toolbar: { activeTool: 'pen', color: '#1C1B1A', width: 2.5, eraserRadiusPx: 24 },
    });

    let rawPointCount = 0;
    for (let round = 0; round < 20; round++) {
      for (let s = 0; s < 4; s++) {
        const pid = round * 10 + s + 1;
        const baseY = 50 + s * 45;
        engine.setToolbar({ activeTool: 'pen' });
        engine.onPointerDown({
          pointerId: pid,
          pointerType: 'pen',
          x: 15.13,
          y: baseY,
          pressure: 0.58,
          timestampMs: 1000,
        });
        rawPointCount += 1;
        for (let step = 1; step < 540; step++) {
          const jitterX =
            step % 2 === 1
              ? 15.13 + Math.floor(step / 2) * 1.5 + 0.15
              : 15.13 + (step / 2) * 1.5;
          engine.onPointerMove({
            pointerId: pid,
            pointerType: 'pen',
            x: jitterX,
            y: baseY + Math.sin(step * 0.06) * 6,
            pressure: 0.45 + (step % 35) * 0.01,
            timestampMs: 1000 + step * 4,
          });
          rawPointCount += 1;
        }
        engine.onPointerUp(pid);
      }

      if (round < 18) {
        engine.setToolbar({ activeTool: 'eraser', eraserRadiusPx: 28 });
        const epid = 800 + round;
        engine.onPointerDown({ pointerId: epid, pointerType: 'pen', x: 18, y: 45, pressure: 0.5, timestampMs: 4000 });
        engine.onPointerMove({ pointerId: epid, pointerType: 'pen', x: 18, y: 210, pressure: 0.5, timestampMs: 4020 });
        engine.onPointerUp(epid);
      } else if (round === 18) {
        engine.clear();
      }
    }

    expect(rawPointCount).toBeGreaterThan(40_000);
    expect(engine.getVisibleStrokes()).toHaveLength(4);

    const softDeletedPoints = engine
      .getStrokes()
      .filter((s) => s.deleted)
      .reduce((acc, s) => acc + s.points.length, 0);
    expect(softDeletedPoints).toBeLessThanOrEqual(MAX_DELETED_POINTS);

    const freezePayload = serializeKernelInkDoc({
      engine: 'ink-kit',
      logicalWidth: 1000,
      strokes: engine.getStrokes(),
    });
    expect(freezePayload).not.toBeNull();
    expect(freezePayload!.strokes).toHaveLength(4);
    const bytes = new TextEncoder().encode(JSON.stringify(freezePayload)).byteLength;
    expect(bytes).toBeLessThan(2 * 1024 * 1024);
  });

  it('Metric 6: 15 mounted BlockHost instances share <= 1 global window scroll listener and unbind to 0 on unmount', () => {
    let activeWindowScrollListeners = 0;
    const origAdd = window.addEventListener.bind(window);
    const origRemove = window.removeEventListener.bind(window);

    vi.spyOn(window, 'addEventListener').mockImplementation(
      (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
        if (type === 'scroll') activeWindowScrollListeners += 1;
        return origAdd(type, listener, options);
      },
    );
    vi.spyOn(window, 'removeEventListener').mockImplementation(
      (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
        if (type === 'scroll') activeWindowScrollListeners = Math.max(0, activeWindowScrollListeners - 1);
        return origRemove(type, listener, options);
      },
    );

    const { unmount } = render(
      <div>
        {Array.from({ length: 15 }, (_, idx) => (
          <BlockHost
            key={idx}
            itemId={`item_bh_${idx}` as ItemId}
            itemVersion={'1.0.0' as ItemVersion}
          >
            <div data-anchor-id={`anc_${idx}`}>Question {idx + 1}</div>
          </BlockHost>
        ))}
      </div>,
    );

    expect(blockHostViewportScheduler.getSubscriberCount()).toBe(15);
    expect(activeWindowScrollListeners).toBe(1);

    unmount();
    expect(blockHostViewportScheduler.getSubscriberCount()).toBe(0);
    expect(blockHostViewportScheduler.isGlobalListenerBound()).toBe(false);
    expect(activeWindowScrollListeners).toBe(0);
  });

  it('fixes KernelAnnotationPanel finger toggle, eraser preview suppression, consecutive non-blocking strokes during RTT, ring buffer cap, and resting sheet transform: none', async () => {
    // 1. Fixed-capacity TimestampRingBuffer never leaks beyond capacity
    const ring = new TimestampRingBuffer(128);
    for (let i = 0; i < 10_000; i++) ring.push(i);
    expect(ring.getLength()).toBe(128);
    expect(ring.countSince(9_950)).toBe(50);

    // 2. index.css resting [data-slot="sheet-content"] uses transform: none
    const cssA = path.resolve(process.cwd(), 'src/index.css');
    const cssB = path.resolve(process.cwd(), 'apps/web/src/index.css');
    const cssText = fs.readFileSync(fs.existsSync(cssA) ? cssA : cssB, 'utf8');
    expect(cssText).toMatch(/\[data-slot="sheet-content"\]\s*\{\s*transform:\s*none;/);

    // 3. KernelAnnotationPanel finger toggle + eraser mode + non-blocking consecutive strokes
    const target = document.createElement('div');
    target.id = 'pr8-stem-target';
    const anchor = document.createElement('p');
    anchor.setAttribute('data-question-ink-anchor', 'stem:0');
    target.appendChild(anchor);
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 400, width: 1000, height: 400, toJSON: () => ({}),
    });
    vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 200, width: 1000, height: 200, toJSON: () => ({}),
    });
    document.body.appendChild(target);

    const strokeSpy = vi.fn();
    const fakeCtx = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      stroke: strokeSpy,
      strokeStyle: '#000',
      fillStyle: '#000',
      lineWidth: 1,
      lineCap: 'round',
      lineJoin: 'round',
      globalAlpha: 1,
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(fakeCtx as never);

    let resolveFirstPut: ((res: Response) => void) | undefined;
    const putPayloads: Array<{ expectedRevision: number; strokeCount: number }> = [];

    const client = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async (_input, init) => {
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as {
            expectedRevision: number;
            draft: { strokes: unknown[] };
          };
          putPayloads.push({
            expectedRevision: body.expectedRevision,
            strokeCount: body.draft.strokes.length,
          });
          if (putPayloads.length === 1) {
            return new Promise<Response>((resolve) => {
              resolveFirstPut = resolve;
            });
          }
          return Response.json({
            ok: true,
            value: { status: 'saved', newRevision: body.expectedRevision + 1, replayed: false },
          });
        }
        return Response.json({ ok: true, value: { revision: 0, draft: null } });
      },
    });

    try {
      render(
        <KernelAnnotationPanel
          runId={runId}
          nodeId={nodeId}
          client={client}
          readOnly={false}
          draftScope="stu_pr8_anno"
          targetId="pr8-stem-target"
          onClose={() => {}}
        />,
      );

      const canvas = (await screen.findByRole('img', { name: '题干圈画画布' })) as HTMLCanvasElement;
      vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
        x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 400, width: 1000, height: 400, toJSON: () => ({}),
      });

      // Finger writing toggle button is present in the annotation toolbar
      expect(screen.getByRole('button', { name: /手指书写/ })).toBeTruthy();

      // Draw Stroke 1 -> starts first HTTP save (kept in-flight)
      fireEvent.pointerDown(canvas, { pointerId: 1, pointerType: 'pen', isPrimary: true, button: 0, clientX: 50, clientY: 50, pressure: 0.6 });
      fireEvent.pointerMove(canvas, { pointerId: 1, pointerType: 'pen', isPrimary: true, button: 0, clientX: 140, clientY: 80, pressure: 0.6 });
      fireEvent.pointerUp(canvas, { pointerId: 1, pointerType: 'pen', isPrimary: true, button: 0, clientX: 150, clientY: 90, pressure: 0.6 });

      await waitFor(() => expect(putPayloads).toHaveLength(1), { timeout: 2500 });

      // While Stroke 1 HTTP RTT is still in-flight, draw Stroke 2 -> must NOT be dropped or locked!
      fireEvent.pointerDown(canvas, { pointerId: 2, pointerType: 'pen', isPrimary: true, button: 0, clientX: 250, clientY: 60, pressure: 0.6 });
      fireEvent.pointerMove(canvas, { pointerId: 2, pointerType: 'pen', isPrimary: true, button: 0, clientX: 330, clientY: 95, pressure: 0.6 });
      fireEvent.pointerUp(canvas, { pointerId: 2, pointerType: 'pen', isPrimary: true, button: 0, clientX: 340, clientY: 100, pressure: 0.6 });

      expect(canvas.getAttribute('data-stroke-count')).toBe('2');

      // Complete first PUT -> coalesced second PUT fires automatically with both strokes
      resolveFirstPut?.(
        Response.json({ ok: true, value: { status: 'saved', newRevision: 1, replayed: false } }),
      );
      await waitFor(() => expect(putPayloads).toHaveLength(2), { timeout: 2500 });
      expect(putPayloads[1]).toEqual({ expectedRevision: 1, strokeCount: 2 });
      await screen.findByText('题干圈画已保存');

      // Switch to eraser mode and drag across empty area -> zero colored preview line painted during drag
      fireEvent.click(screen.getByRole('button', { name: '橡皮' }));
      fireEvent.pointerDown(canvas, { pointerId: 3, pointerType: 'pen', isPrimary: true, button: 0, clientX: 800, clientY: 320, pressure: 0.6 });
      strokeSpy.mockClear();
      fakeCtx.lineTo.mockClear();
      fireEvent.pointerMove(canvas, { pointerId: 3, pointerType: 'pen', isPrimary: true, button: 0, clientX: 860, clientY: 350, pressure: 0.6 });
      // Single repaint pass draws only the 2 existing strokes; zero colored eraser preview line at (860, 350)
      expect(strokeSpy).toHaveBeenCalledTimes(2);
      expect(fakeCtx.lineTo.mock.calls.some(([x]) => x === 860)).toBe(false);
      fireEvent.pointerCancel(canvas, { pointerId: 3 });
    } finally {
      target.remove();
    }
  });

  it('PR-11b P1-3, P2-2 & P2-4: retryFailedWrites never clobbers newer strokes, persistToIdbAsync drops stale seq after flushSyncOnTeardown, and window online triggers recovery', async () => {
    const idb = createFakeIndexedDbHarness();
    vi.stubGlobal('indexedDB', idb.factory);
    await inkDraftVault.ensureHydrated();

    // P1-3: k1 & k2 fail initial write; while k1 retry is awaiting IDB, user draws newer stroke on k2
    inkDraftVault.setFaultInjectorForTest(() => new Error('transient-idb-err'));
    await inkDraftVault.write('k1', 'old1');
    await inkDraftVault.write('k2', 'old2');
    expect(inkDraftVault.getFailedWriteKeys()).toEqual(['k1', 'k2']);

    inkDraftVault.setFaultInjectorForTest(null);
    idb.setDelayPutCompletion(true);
    const retryPromise = inkDraftVault.retryFailedWrites();
    await new Promise((r) => setTimeout(r, 5));

    // User writes new2 while k1 retry put is still in-flight
    idb.setDelayPutCompletion(false);
    await inkDraftVault.write('k2', 'new2_user_latest_stroke');
    idb.flushDelayedPuts();
    await retryPromise;
    await inkDraftVault.drainVaultWrites();

    expect(inkDraftVault.readSync('k2')).toBe('new2_user_latest_stroke');
    expect(idb.kvRows.get('k2')?.value).toBe('new2_user_latest_stroke');

    // P2-2: Same-tick write v1 (seq=1), write v2 (seq=2), then flushSyncOnTeardown commits seq=2 synchronously;
    // neither async persistToIdbAsync may overwrite with v1_stale or execute redundant stale puts!
    const putsBefore = idb.getPutTxCount();
    const p1 = inkDraftVault.write('ink:teardown_q1', 'v1_stale');
    const p2 = inkDraftVault.write('ink:teardown_q1', 'v2_latest');
    expect(inkDraftVault.flushSyncOnTeardown('ink:teardown_')).toBe(1);
    await Promise.all([p1, p2]);
    await inkDraftVault.drainVaultWrites();
    expect(idb.kvRows.get('ink:teardown_q1')?.value).toBe('v2_latest');
    expect(idb.getPutTxCount() - putsBefore).toBe(1);

    // P2-4: window 'online' event triggers retryFailedWrites() automatically
    inkDraftVault.setFaultInjectorForTest(() => new Error('offline-idb-err'));
    await inkDraftVault.write('k_online', 'recovered_on_reconnect');
    expect(inkDraftVault.getFailedWriteKeys()).toContain('k_online');
    inkDraftVault.setFaultInjectorForTest(null);
    window.dispatchEvent(new Event('online'));
    await waitFor(() => expect(idb.kvRows.get('k_online')?.value).toBe('recovered_on_reconnect'));
  });
});
