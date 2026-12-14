import type {
  ActorOpaqueId,
  ItemId,
  ItemVersion,
  NamespaceId,
  NodeId,
  PrincipalId,
  ProjectedNodeView,
  ProjectedView,
  RunId,
  SlotId,
} from '@learning-kernel/core';
import {
  OwnClassKernelClient,
  type PublicRunSpec,
  type RunBootstrapData,
} from '@ownclass/web-sdk';
import { type NoteDoc, noteDocSchema } from '@tutor/contract';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getFormalInkBackgroundPreference,
  setFormalInkBackgroundPreference,
} from '@/features/practice-prefs/scratchpad-layout-store';
import {
  resetAnnotationSyncRegistryForTest,
  useAnnotationImmediateFlushListeners,
} from '../annotation-sync-registry.js';
import { captureAiQuestionMaterialItems } from '../capture-ai-question-materials.js';
import {
  getBrowserOfflineStore,
  purgeBrowserOfflineTombstone,
  resetBrowserOfflineStoreForTest,
  STORE_BASE_IMAGES,
  STORE_DRAFTS,
  STORE_TOMBSTONES,
  STORE_VAULT_KV,
} from '../indexeddb-offline-adapter.js';
import { inkDraftVault, resetInkDraftVaultForTest } from '../ink-vault/ink-draft-vault.js';
import { correctionPadStorageKey } from '../KernelCorrectionWorkspace.js';
import { formalInkHeightStorageKey } from '../KernelFormalInkWorkspace.js';
import { scratchDraftKey } from '../KernelScratchpadPanel.js';
import { buildQuestionStatusItems } from '../kernel-answer-card-status.js';
import { draftStorageKey } from '../kernel-draft-journal.js';
import * as evidenceFlushersModule from '../kernel-evidence-flushers.js';
import { questionAnnotationDraftKey } from '../kernel-evidence-flushers.js';
import {
  kernelEvidenceSyncLedger,
  scanRunEvidenceRows,
} from '../kernel-evidence-sync-ledger.js';
import { MaterialInkController, type MaterialInkStore } from '../material-ink-controller.js';
import { nodeEvidenceDigestStore } from '../node-evidence-digest-store.js';
import * as scratchpadDocRepairModule from '../scratchpad-doc-repair.js';
import {
  resetScratchpadInflightForTest,
  writeScratchpadVaultAndNotify,
} from '../scratchpad-inflight-coordinator.js';
import { resolveValidatedLocalScope } from '../use-attempt-draft-flush-bridge.js';

interface MultiStoreFakeIdb {
  readonly factory: IDBFactory;
  readonly stores: Readonly<Record<string, Map<string, unknown>>>;
  readonly txLog: Array<{ readonly storeNames: readonly string[]; readonly mode: IDBTransactionMode }>;
}

const STORE_KEY_PATHS: Readonly<Record<string, string>> = {
  [STORE_DRAFTS]: 'scopeKey',
  [STORE_VAULT_KV]: 'key',
  [STORE_TOMBSTONES]: 'key',
  [STORE_BASE_IMAGES]: 'imageId',
};

function createMultiStoreFakeIdb(): MultiStoreFakeIdb {
  const stores: Record<string, Map<string, unknown>> = {
    [STORE_DRAFTS]: new Map(),
    [STORE_VAULT_KV]: new Map(),
    [STORE_TOMBSTONES]: new Map(),
    [STORE_BASE_IMAGES]: new Map(),
  };
  const txLog: Array<{ readonly storeNames: readonly string[]; readonly mode: IDBTransactionMode }> = [];

  const makeReq = <T,>(run: () => T, onDone: () => void): IDBRequest<T> => {
    const req = {
      result: undefined as unknown as T,
      error: null,
      onsuccess: null as ((this: IDBRequest<T>, ev: Event) => unknown) | null,
      onerror: null as ((this: IDBRequest<T>, ev: Event) => unknown) | null,
    } as unknown as IDBRequest<T>;
    queueMicrotask(() => {
      try {
        (req as { result: T }).result = run();
        req.onsuccess?.call(req, new Event('success'));
      } finally {
        onDone();
      }
    });
    return req;
  };

  const db = {
    objectStoreNames: {
      contains: (name: string) => Object.prototype.hasOwnProperty.call(stores, name),
    },
    close: () => undefined,
    transaction: (rawNames: string | string[], mode: IDBTransactionMode = 'readonly') => {
      const storeNames = Array.isArray(rawNames) ? [...rawNames] : [rawNames];
      txLog.push({ storeNames, mode });
      let pendingOps = 0;
      let aborted = false;
      let completed = false;
      let commitTimer: ReturnType<typeof setTimeout> | undefined;

      const scheduleAutoCommit = () => {
        if (aborted || completed) return;
        if (commitTimer !== undefined) clearTimeout(commitTimer);
        commitTimer = setTimeout(() => {
          commitTimer = undefined;
          if (!aborted && !completed && pendingOps === 0) {
            completed = true;
            tx.oncomplete?.call(tx as unknown as IDBTransaction, new Event('complete'));
          }
        }, 0);
      };

      const tx = {
        error: null,
        oncomplete: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
        onerror: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
        onabort: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
        abort: () => {
          if (completed || aborted) return;
          aborted = true;
          if (commitTimer !== undefined) clearTimeout(commitTimer);
          queueMicrotask(() => {
            tx.onabort?.call(tx as unknown as IDBTransaction, new Event('abort'));
          });
        },
        objectStore: (storeName: string) => {
          const map = stores[storeName];
          if (!map) throw new Error(`Missing object store: ${storeName}`);
          const keyPath = STORE_KEY_PATHS[storeName] ?? 'key';
          const wrapOp = <T,>(fn: () => T): IDBRequest<T> => {
            pendingOps += 1;
            if (commitTimer !== undefined) {
              clearTimeout(commitTimer);
              commitTimer = undefined;
            }
            return makeReq(fn, () => {
              pendingOps -= 1;
              if (pendingOps === 0) {
                scheduleAutoCommit();
              }
            });
          };
          return {
            get: (key: IDBValidKey) => wrapOp(() => map.get(String(key))),
            getAll: () => wrapOp(() => [...map.values()]),
            put: (val: Record<string, unknown>) =>
              wrapOp(() => {
                const k = String(val[keyPath]);
                map.set(k, structuredClone(val));
                return k;
              }),
            delete: (key: IDBValidKey) =>
              wrapOp(() => {
                map.delete(String(key));
                return undefined;
              }),
            clear: () =>
              wrapOp(() => {
                map.clear();
                return undefined;
              }),
          };
        },
      };
      scheduleAutoCommit();
      return tx as unknown as IDBTransaction;
    },
  } as unknown as IDBDatabase;

  const factory = {
    open: () => {
      const req = {
        result: db,
        error: null,
        onupgradeneeded: null,
        onsuccess: null as ((this: IDBOpenDBRequest, ev: Event) => unknown) | null,
        onerror: null,
        onblocked: null,
      } as unknown as IDBOpenDBRequest;
      queueMicrotask(() => {
        req.onsuccess?.call(req, new Event('success'));
      });
      return req;
    },
  } as unknown as IDBFactory;

  return { factory, stores, txLog };
}

function makeSampleNoteDoc(seed: number): NoteDoc {
  return {
    version: 1,
    ink: {
      width: 1000,
      strokes: [
        {
          id: `00000000-0000-4000-8000-${String(seed).padStart(12, '0')}`,
          tool: 'pen',
          color: '#1f2328',
          weight: 2.5,
          points: [
            { x: 10 + seed, y: 20 + seed, p: 0.5, t: 0 },
            { x: 40 + seed, y: 75 + seed, p: 0.6, t: 12 },
          ],
        },
      ],
    },
    paperHeightLogical: 420,
    background: 'grid',
  };
}

describe('PR-3: Atomic 4-Store Tombstone Erasure, Anti-Resurrection TombstoneMirror, Single-Flight Sync & O(1) Evidence Index', () => {
  const originalIndexedDb = globalThis.indexedDB;

  beforeEach(() => {
    window.localStorage.clear();
    resetAnnotationSyncRegistryForTest();
    resetScratchpadInflightForTest();
    kernelEvidenceSyncLedger.resetForTest();
    resetInkDraftVaultForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, 'indexedDB', {
      value: originalIndexedDb,
      configurable: true,
      writable: true,
    });
    resetAnnotationSyncRegistryForTest();
    resetScratchpadInflightForTest();
    kernelEvidenceSyncLedger.resetForTest();
    resetInkDraftVaultForTest();
    resetBrowserOfflineStoreForTest();
  });

  it('F-01/F-02/F-03: purges STORE_DRAFTS + STORE_VAULT_KV in 1 atomic 4-store transaction for run_erased & subject_erased and blocks pagehide / late-write / legacy-migration resurrection via TombstoneMirror', async () => {
    const fakeIdb = createMultiStoreFakeIdb();
    Object.defineProperty(globalThis, 'indexedDB', {
      value: fakeIdb.factory,
      configurable: true,
      writable: true,
    });
    resetBrowserOfflineStoreForTest();
    await inkDraftVault.ensureHydrated();

    const store = getBrowserOfflineStore()!;
    expect(store).toBeDefined();

    const ns = 'ns_school' as NamespaceId;
    const learnerA = 'opq_learner_a' as ActorOpaqueId;
    const learnerB = 'opq_learner_b' as ActorOpaqueId;
    const runA1 = 'run_a_seq2' as RunId;
    const runA2 = 'run_a_seq7' as RunId;
    const runB1 = 'run_b_seq2' as RunId;

    const scopeA1 = resolveValidatedLocalScope({
      namespaceId: ns,
      principalId: 'stu_a' as PrincipalId,
      runId: runA1,
      learnerOpaqueId: learnerA,
      originErasureSeq: 2,
    })!;
    const scopeA2 = resolveValidatedLocalScope({
      namespaceId: ns,
      principalId: 'stu_a' as PrincipalId,
      runId: runA2,
      learnerOpaqueId: learnerA,
      originErasureSeq: 7,
    })!;
    const scopeB1 = resolveValidatedLocalScope({
      namespaceId: ns,
      principalId: 'stu_b' as PrincipalId,
      runId: runB1,
      learnerOpaqueId: learnerB,
      originErasureSeq: 2,
    })!;

    // Persist OfflineStore formal drafts across all 3 scopes
    await store.saveDraft({
      scopeKey: `${scopeA1}:q1` as never,
      draft: { ans: 'A1' },
      meta: { runId: runA1, learnerOpaqueId: learnerA, originErasureSeq: 2 },
    });
    await store.saveDraft({
      scopeKey: `${scopeA2}:q1` as never,
      draft: { ans: 'A2' },
      meta: { runId: runA2, learnerOpaqueId: learnerA, originErasureSeq: 7 },
    });
    await store.saveDraft({
      scopeKey: `${scopeB1}:q1` as never,
      draft: { ans: 'B1' },
      meta: { runId: runB1, learnerOpaqueId: learnerB, originErasureSeq: 2 },
    });

    // Persist Vault KV entries (scalar, scratchpad, annotation, correction-pad, formal-ink-height)
    const kScalarA1 = draftStorageKey(scopeA1, 'scalar', 'q1:response');
    const kScratchA1 = scratchDraftKey(scopeA1, 'q1' as NodeId);
    const kAnnA1 = questionAnnotationDraftKey(scopeA1, runA1, 'q1');
    const kCorrA1 = correctionPadStorageKey(runA1, 'q1', { localScope: scopeA1, namespaceId: ns });
    const kHeightA1 = formalInkHeightStorageKey('q1:response', scopeA1, runA1);
    const kScalarA2 = draftStorageKey(scopeA2, 'scalar', 'q1:response');
    const kScalarB1 = draftStorageKey(scopeB1, 'scalar', 'q1:response');

    await inkDraftVault.write(kScalarA1, '"choice-A"');
    await inkDraftVault.write(
      kScratchA1,
      JSON.stringify({ revision: 1, document: makeSampleNoteDoc(1) }),
    );
    await inkDraftVault.write(
      kAnnA1,
      JSON.stringify({
        confirmed: { kind: 'native', revision: 1, anchor: 'question:q1', strokes: [] },
      }),
    );
    await inkDraftVault.write(
      kCorrA1,
      JSON.stringify({ revision: 1, dirty: true, document: makeSampleNoteDoc(2) }),
      { meta: { runId: runA1, learnerOpaqueId: learnerA, originErasureSeq: 2 } },
    );
    await inkDraftVault.write(kHeightA1, '640');
    await inkDraftVault.write(kScalarA2, '"post-erasure-seq7"');
    await inkDraftVault.write(kScalarB1, '"other-student"');
    await inkDraftVault.drainVaultWrites();

    // Global UI preference lives outside InkDraftVault and must survive subject erasure
    setFormalInkBackgroundPreference('line', scopeA1);
    expect(getFormalInkBackgroundPreference(scopeA1)).toBe('line');

    // Queue an in-memory coalesced scalar keystroke (150ms pending timer) on learnerA seq=2 right before erasure
    const lateCoalescedPromise = inkDraftVault.write(kScalarA1, '"typed-just-before-erasure"', {
      coalesceMs: 150,
    });
    expect(inkDraftVault.readSync(kScalarA1)).toBe('"typed-just-before-erasure"');

    const txCountBeforePurge = fakeIdb.txLog.length;

    // Execute subject_erased for learnerA through seq=5 (erases seq=2 runA1, preserves seq=7 runA2 & learnerB)
    await store.applyTombstonePurge({
      kind: 'subject_erased',
      learnerOpaqueId: learnerA,
      erasedThroughSeq: 5,
    });

    // Verify 1 single atomic 4-store readwrite transaction executed the purge
    const purgeTxs = fakeIdb.txLog.slice(txCountBeforePurge);
    expect(purgeTxs).toHaveLength(1);
    expect(purgeTxs[0]!.mode).toBe('readwrite');
    expect([...purgeTxs[0]!.storeNames].sort()).toEqual(
      [STORE_BASE_IMAGES, STORE_DRAFTS, STORE_TOMBSTONES, STORE_VAULT_KV].sort(),
    );
    expect(await lateCoalescedPromise).toBe(false);

    // Every learnerA (seq <= 5) entry is purged from memoryMirror, STORE_VAULT_KV, and STORE_DRAFTS
    for (const erasedKey of [kScalarA1, kScratchA1, kAnnA1, kCorrA1, kHeightA1]) {
      expect(inkDraftVault.readSync(erasedKey)).toBeUndefined();
      expect(fakeIdb.stores[STORE_VAULT_KV]!.has(erasedKey)).toBe(false);
    }
    expect(fakeIdb.stores[STORE_DRAFTS]!.has(`${scopeA1}:q1`)).toBe(false);

    // Post-erasure seq=7 (runA2), other learner (runB1), and non-vault UI preference remain intact
    expect(inkDraftVault.readSync(kScalarA2)).toBe('"post-erasure-seq7"');
    expect(fakeIdb.stores[STORE_VAULT_KV]!.has(kScalarA2)).toBe(true);
    expect(fakeIdb.stores[STORE_DRAFTS]!.has(`${scopeA2}:q1`)).toBe(true);
    expect(inkDraftVault.readSync(kScalarB1)).toBe('"other-student"');
    expect(fakeIdb.stores[STORE_VAULT_KV]!.has(kScalarB1)).toBe(true);
    expect(getFormalInkBackgroundPreference(scopeA1)).toBe('line');

    // Anti-resurrection guard: late write(), writeStrict(), flushSyncOnTeardown() (pagehide), and legacy localStorage migration
    expect(await inkDraftVault.write(kScalarA1, '"zombie-write"')).toBe(false);
    await expect(inkDraftVault.writeStrict(kScalarA1, '"zombie-strict"')).rejects.toThrow(/tombstoned/);
    window.localStorage.setItem(kScalarA1, '"zombie-legacy-ls"');
    inkDraftVault.migrateLegacyLocalStorage();
    window.dispatchEvent(new Event('pagehide'));
    await inkDraftVault.drainVaultWrites();

    expect(inkDraftVault.readSync(kScalarA1)).toBeUndefined();
    expect(fakeIdb.stores[STORE_VAULT_KV]!.has(kScalarA1)).toBe(false);
    expect(window.localStorage.getItem(kScalarA1)).toBeNull();

    // Now test run_erased on runB1 via OwnClassKernelClient 404 onTombstone callback
    const sdkClient = new OwnClassKernelClient({
      baseUrl: '',
      onTombstone: purgeBrowserOfflineTombstone,
      fetchImpl: async () =>
        Response.json(
          {
            ok: false,
            error: { code: 'STATE_NOT_ALLOWED', message: 'erased', retryable: false },
            tombstone: { kind: 'run_erased', runId: runB1 },
          },
          { status: 404 },
        ),
    });

    const scratchRes = await sdkClient.getScratchDraft(runB1, 'q1' as NodeId);
    expect(scratchRes.ok).toBe(false);
    // memoryMirror is cleared synchronously at 0ms while 4-store IDB purge completes
    expect(inkDraftVault.readSync(kScalarB1)).toBeUndefined();
    await new Promise((r) => setTimeout(r, 20));
    expect(fakeIdb.stores[STORE_VAULT_KV]!.has(kScalarB1)).toBe(false);
    expect(fakeIdb.stores[STORE_DRAFTS]!.has(`${scopeB1}:q1`)).toBe(false);

    // Cold-start hydration test: reset in-memory vault (preserving fakeIdb STORE_TOMBSTONES), write a ghost row into STORE_VAULT_KV, and re-hydrate
    fakeIdb.stores[STORE_VAULT_KV]!.set(kScalarA1, {
      key: kScalarA1,
      value: '"ghost-idb-row"',
      updatedAt: Date.now(),
      meta: { runId: runA1, learnerOpaqueId: learnerA, originErasureSeq: 2 },
    });
    resetInkDraftVaultForTest();
    Object.defineProperty(globalThis, 'indexedDB', {
      value: fakeIdb.factory,
      configurable: true,
      writable: true,
    });
    await inkDraftVault.ensureHydrated();
    expect(inkDraftVault.readSync(kScalarA1)).toBeUndefined();
    expect(inkDraftVault.readSync(kScalarA2)).toBe('"post-erasure-seq7"');
  });

  it('publishes structured MaterialInkController status directly into scanRunEvidenceRows with zero DOM scraping and removes detectDomMaterialInkIssue', async () => {
    expect('detectDomMaterialInkIssue' in evidenceFlushersModule).toBe(false);
    expect(document.querySelector('[data-testid^="material-ink-local-notice-"]')).toBeNull();

    const runId = 'run_mat_structured' as RunId;
    const nodeIds = ['q_m1' as NodeId, 'q_m2' as NodeId];

    let releaseSave!: () => void;
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    const fakeStore: MaterialInkStore = {
      loadDraft: async () => undefined,
      saveDraft: async () => {
        await saveGate;
        return { status: 'saved' };
      },
      onTombstone: () => () => undefined,
    };

    const controller = new MaterialInkController({
      namespaceId: 'ns_mat' as NamespaceId,
      principalId: 'stu_mat' as PrincipalId,
      origin: {
        runId,
        learnerOpaqueId: 'opq_mat' as ActorOpaqueId,
        originErasureSeq: 1,
      },
      frozenMaterialKey: 'mat_group_1',
      offlineStore: fakeStore,
      readOnly: false,
      nodeIds,
    });

    // Mutate strokes directly on headless controller with ZERO DOM mounted
    controller.engine.replaceStrokes([
      {
        strokeId: '11111111-1111-4111-8111-111111111111' as never,
        tool: 'pen',
        color: '#C83E37',
        width: 2.5,
        points: [
          { x: 12, y: 18, pressure: 0.5, timestampMs: 0 },
          { x: 48, y: 64, pressure: 0.5, timestampMs: 16 },
        ],
      },
    ]);
    controller.commitStrokesMutation(800);

    // While local save is pending, scanRunEvidenceRows surfaces structured 'pending' state across both nodes
    const pendingRows = scanRunEvidenceRows({ runId, nodeIds });
    expect(pendingRows.map((r) => ({ nodeId: r.nodeId, state: r.annotation.state }))).toEqual([
      { nodeId: 'q_m1', state: 'pending' },
      { nodeId: 'q_m2', state: 'pending' },
    ]);

    // Once local save completes, material ink becomes 'local_only' (device-local notice)
    releaseSave();
    await new Promise((r) => setTimeout(r, 10));
    const savedRows = scanRunEvidenceRows({ runId, nodeIds });
    expect(savedRows.map((r) => ({ nodeId: r.nodeId, state: r.annotation.state }))).toEqual([
      { nodeId: 'q_m1', state: 'local_only' },
      { nodeId: 'q_m2', state: 'local_only' },
    ]);

    controller.dispose();
    const afterDispose = scanRunEvidenceRows({ runId, nodeIds });
    expect(afterDispose.map((r) => r.annotation.state)).toEqual(['empty', 'empty']);
  });

  it('F-06: invokes annotation pre-capture flush hook strictly once (awaited) during captureAiQuestionMaterialItems', async () => {
    const runId = 'run_capture_once' as RunId;
    const nodeId = 'q_capture_1' as NodeId;
    const order: string[] = [];
    const onFlush = vi.fn(async () => {
      order.push('flush:start');
      await new Promise((r) => setTimeout(r, 15));
      order.push('flush:done');
    });

    const hookMount = renderHook(() => {
      useAnnotationImmediateFlushListeners({
        runId,
        nodeId,
        readOnly: false,
        onFlush,
      });
    });

    await captureAiQuestionMaterialItems({
      runId,
      questionId: nodeId,
      selection: {
        annotation: true,
        draft: false,
        formalInk: false,
      },
      fetchImpl: async () => {
        order.push('fetch:after-flush');
        return Response.json({ ok: true, value: { revision: 0, document: null, draft: null } });
      },
    });

    expect(onFlush).toHaveBeenCalledTimes(1);
    expect(order.slice(0, 3)).toEqual(['flush:start', 'flush:done', 'fetch:after-flush']);
    hookMount.unmount();
  });

  it('F-04: updates memoryMirror synchronously at 0ms while coalescing rapid 150ms scalar keystrokes into 1 IDB transaction, and cancels/flushes at 0ms on drainVaultWrites & flushSyncOnTeardown', async () => {
    const fakeIdb = createMultiStoreFakeIdb();
    Object.defineProperty(globalThis, 'indexedDB', {
      value: fakeIdb.factory,
      configurable: true,
      writable: true,
    });
    resetBrowserOfflineStoreForTest();
    await inkDraftVault.ensureHydrated();
    const baselineKvTxs = fakeIdb.txLog.filter(
      (t) => t.storeNames.includes(STORE_VAULT_KV) && t.mode === 'readwrite',
    ).length;

    const key = 'ownclass:formal-answer:v1:coalesce_test:q1:response';
    let lastPromise: Promise<boolean> | undefined;
    for (let i = 1; i <= 10; i += 1) {
      const nextVal = JSON.stringify(`step-${i}`);
      lastPromise = inkDraftVault.write(key, nextVal, { coalesceMs: 150 });
      // 0ms synchronous write-through invariant
      expect(inkDraftVault.readSync(key)).toBe(nextVal);
    }

    // Still 0 IDB readwrite transactions before 150ms timer elapses, while deferred promise is tracked in flight
    const midKvTxs = fakeIdb.txLog.filter(
      (t) => t.storeNames.includes(STORE_VAULT_KV) && t.mode === 'readwrite',
    ).length;
    expect(midKvTxs - baselineKvTxs).toBe(0);
    expect(inkDraftVault.getInFlightWriteCount()).toBeGreaterThan(0);

    // drainVaultWrites() immediately cancels the 150ms timer and commits 1 single IDB transaction without waiting 150ms
    const t0 = performance.now();
    await inkDraftVault.drainVaultWrites();
    const drainElapsedMs = performance.now() - t0;
    expect(drainElapsedMs).toBeLessThan(80);
    expect(await lastPromise).toBe(true);

    const afterDrainKvTxs = fakeIdb.txLog.filter(
      (t) => t.storeNames.includes(STORE_VAULT_KV) && t.mode === 'readwrite',
    ).length;
    expect(afterDrainKvTxs - baselineKvTxs).toBe(1);
    expect((fakeIdb.stores[STORE_VAULT_KV]!.get(key) as { value: string }).value).toBe('"step-10"');

    // flushSyncOnTeardown() also cancels pending 150ms timer synchronously at 0ms
    const pTeardown = inkDraftVault.write(key, '"teardown-final"', { coalesceMs: 150 });
    expect(inkDraftVault.flushSyncOnTeardown()).toBe(1);
    await inkDraftVault.drainVaultWrites();
    expect(await pTeardown).toBe(true);
    expect((fakeIdb.stores[STORE_VAULT_KV]!.get(key) as { value: string }).value).toBe('"teardown-final"');
  });

  it('F-05: preserves permanentInternalSubscribers across resetForTest(), surfaces idb_fault -> idb_ack transitions, and skips repairNoteDoc on valid scratch envelopes', async () => {
    resetInkDraftVaultForTest();

    const runId = 'run_perm_sub' as RunId;
    const scope = '["ns","stu",1,"run_perm_sub",1]';
    const nodeId = 'q_fault' as NodeId;

    const repairSpy = vi.spyOn(scratchpadDocRepairModule, 'repairNoteDoc');
    const scratchKey = scratchDraftKey(scope, nodeId);
    const validEnvelope = JSON.stringify({
      revision: 2,
      document: makeSampleNoteDoc(5),
    });

    inkDraftVault.setFaultInjectorForTest(() => new Error('QuotaExceededError'));
    await inkDraftVault.write(scratchKey, validEnvelope);

    // idb_fault was captured by permanentInternalSubscribers even after resetInkDraftVaultForTest()
    expect(nodeEvidenceDigestStore.hasFailedVaultKey(scratchKey)).toBe(true);
    const faultRows = scanRunEvidenceRows({ runId, localScope: scope, nodeIds: [nodeId] });
    expect(repairSpy).toHaveBeenCalledTimes(0);
    expect(faultRows[0]!.scratchpad.state).toBe('failed');
    expect(faultRows[0]!.issues).toMatchObject([
      {
        nodeId,
        state: 'failed',
      },
    ]);

    // Clearing fault injector + retryFailedWrites emits idb_ack and clears failed row
    inkDraftVault.setFaultInjectorForTest(null);
    expect(await inkDraftVault.retryFailedWrites()).toBe(true);
    expect(nodeEvidenceDigestStore.hasFailedVaultKey(scratchKey)).toBe(false);
    const recoveredRows = scanRunEvidenceRows({ runId, localScope: scope, nodeIds: [nodeId] });
    expect(recoveredRows[0]!.scratchpad.state).toBe('synced');
    expect(recoveredRows[0]!.issues).toEqual([]);
  });

  it('Perf Benchmark (20-question run): single-question pen-up & scalar keystroke executes 0 JSON.parse / repairNoteDoc / noteDocSchema.safeParse across all 20 questions and completes in < 1 ms', async () => {
    const runId = 'run_perf_20' as RunId;
    const scope = resolveValidatedLocalScope({
      namespaceId: 'ns_perf' as NamespaceId,
      principalId: 'stu_perf' as PrincipalId,
      runId,
      learnerOpaqueId: 'opq_perf' as ActorOpaqueId,
      originErasureSeq: 1,
    })!;

    const nodeCount = 20;
    const nodes: PublicRunSpec['nodes'][number][] = [];
    const nodeIds: string[] = [];
    const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>();
    const viewNodes: Record<string, ProjectedNodeView> = {};
    const scalarDrafts: Record<string, string> = {};

    for (let i = 1; i <= nodeCount; i += 1) {
      const nodeId = `q_${i}` as NodeId;
      const itemId = `item_${i}` as ItemId;
      nodeIds.push(nodeId);
      publicItems.set(`${itemId}@1.0.0`, {
        namespaceId: 'ns_perf' as NamespaceId,
        itemId,
        version: '1.0.0' as ItemVersion,
        schemaVersion: 1,
        kind: 'ownclass.question.solve',
        visibility: 'public',
        createdAt: '2026-12-14T00:00:00.000Z',
        publicPayload: { id: nodeId, type: 'solve', stemMd: `第 ${i} 题求解` },
      });
      nodes.push({
        nodeId,
        materialRefs: [],
        slots: [
          {
            slotId: 'response' as SlotId,
            acceptKinds: ['scalar'],
            itemRef: { itemId, version: '1.0.0' as ItemVersion },
          },
        ],
      });
      viewNodes[nodeId] = {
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
      scalarDrafts[`${nodeId}:response`] = `x=${i}`;

      // Populate scalar, scratchpad, and stem annotation for all 20 questions
      await inkDraftVault.write(
        draftStorageKey(scope, 'scalar', `${nodeId}:response`),
        JSON.stringify(`x=${i}`),
      );
      await writeScratchpadVaultAndNotify(scratchDraftKey(scope, nodeId), {
        revision: 1,
        document: makeSampleNoteDoc(i),
      });
      await inkDraftVault.write(
        questionAnnotationDraftKey(scope, runId, nodeId),
        JSON.stringify({
          confirmed: {
            kind: 'native',
            revision: 1,
            anchor: `question:${nodeId}`,
            strokes: [
              {
                id: `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
                tool: 'highlighter',
                color: '#facc15',
                weight: 10,
                points: [
                  { x: 0.1, y: 0.2, p: 0.5, t: 0 },
                  { x: 0.8, y: 0.2, p: 0.5, t: 10 },
                ],
              },
            ],
          },
        }),
      );
    }

    const spec: PublicRunSpec = { specId: 'spec_perf_20', version: '1.0.0', nodes };
    const view: ProjectedView = {
      runId,
      runCompleted: false,
      deadlinePassed: false,
      policyRevision: 1,
      deadlineRevision: 1,
      nodes: viewNodes,
    };
    const draftsStub = {
      scalarDrafts,
      inkDrafts: {},
      frozenInk: {},
      dirtyInkKeys: new Set<string>(),
    };
    const emptySet = new Set<string>();

    // Warm up O(1) digest cache once across all 20 questions
    const initialStatus = buildQuestionStatusItems(
      spec,
      view,
      publicItems,
      draftsStub,
      'q_1' as NodeId,
      false,
      emptySet,
      emptySet,
      'list',
      undefined,
      undefined,
      undefined,
      { localScope: scope, runId },
    );
    expect(initialStatus.cards).toHaveLength(20);
    expect(initialStatus.cards.every((c) => c.hasScratch && c.hasAnnotation)).toBe(true);
    const initialRows = scanRunEvidenceRows({ runId, localScope: scope, nodeIds, view });
    expect(initialRows).toHaveLength(20);

    // Attach spies AFTER initial cache warm-up to measure hot-path pen-up + scalar keystroke on Question 1
    const origJsonParse = JSON.parse;
    const parsedPayloads: string[] = [];
    const jsonParseSpy = vi.spyOn(JSON, 'parse').mockImplementation(((text: string, reviver?: unknown) => {
      parsedPayloads.push(String(text));
      return origJsonParse(text, reviver as never);
    }) as typeof JSON.parse);
    const repairSpy = vi.spyOn(scratchpadDocRepairModule, 'repairNoteDoc');
    const noteSafeParseSpy = vi.spyOn(noteDocSchema, 'safeParse');

    const q1BaseScratchDoc = makeSampleNoteDoc(101);
    const q1ScalarKey = draftStorageKey(scope, 'scalar', 'q_1:response');

    const samplesMs: number[] = [];
    for (let iter = 0; iter < 9; iter += 1) {
      const start = performance.now();
      // 1. Pen-up on Question 1 scratchpad (passes parsedHint -> zero JSON.parse)
      void writeScratchpadVaultAndNotify(scratchDraftKey(scope, 'q_1' as NodeId), {
        revision: 1,
        mutationId: `99999999-9999-4999-8999-${String(iter + 1).padStart(12, '0')}`,
        document: q1BaseScratchDoc,
      });
      // 2. Scalar keystroke on Question 1 (150ms coalesced IDB write, 0ms memoryMirror)
      void inkDraftVault.write(q1ScalarKey, `"x=${100 + iter}"`, { coalesceMs: 150 });
      draftsStub.scalarDrafts['q_1:response'] = `x=${100 + iter}`;
      // 3. Recompute 20-question status items + full 20-question 4-layer evidence scan
      const statusResult = buildQuestionStatusItems(
        spec,
        view,
        publicItems,
        draftsStub,
        'q_1' as NodeId,
        false,
        emptySet,
        emptySet,
        'list',
        undefined,
        undefined,
        undefined,
        { localScope: scope, runId },
      );
      const evidenceRows = scanRunEvidenceRows({ runId, localScope: scope, nodeIds, view });
      samplesMs.push(performance.now() - start);
      expect(statusResult.cards).toHaveLength(20);
      expect(evidenceRows).toHaveLength(20);
      expect(evidenceRows[0]!.scratchpad.state).toBe('pending');
      expect(evidenceRows[19]!.scratchpad.state).toBe('synced');
    }

    // Zero JSON.parse on any of Questions 1..20, zero repairNoteDoc, zero noteDocSchema.safeParse!
    expect(jsonParseSpy).toHaveBeenCalledTimes(0);
    expect(parsedPayloads).toHaveLength(0);
    expect(repairSpy).toHaveBeenCalledTimes(0);
    expect(noteSafeParseSpy).toHaveBeenCalledTimes(0);

    const sortedMs = [...samplesMs].sort((a, b) => a - b);
    const medianMs = sortedMs[Math.floor(sortedMs.length / 2)]!;
    process.stdout.write(
      `[PR-3 20-Question Benchmark] median=${medianMs.toFixed(3)}ms min=${sortedMs[0]!.toFixed(3)}ms max=${sortedMs[sortedMs.length - 1]!.toFixed(3)}ms jsonParseCalls=${jsonParseSpy.mock.calls.length}\n`,
    );
    expect(medianMs).toBeLessThan(1);

    await act(async () => {
      await inkDraftVault.drainVaultWrites();
    });
  });
});
