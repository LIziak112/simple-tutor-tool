import { DEFAULT_INK_PROFILE_CONFIG } from '@tutor/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createScopedWebStorageKV,
  formatScopedStorageKey,
  resetAllScopedWebStorageForTest,
} from '@/lib/scoped-web-storage';
import {
  OFFLINE_IDB_NAME,
  STORE_BASE_IMAGES,
  STORE_DRAFTS,
  STORE_TOMBSTONES,
  STORE_VAULT_KV,
} from '../indexeddb-offline-adapter';
import { correctionPadStorageKey } from '../KernelCorrectionWorkspace';
import { formalInkHeightStorageKey } from '../KernelFormalInkWorkspace';
import { scratchDraftKey } from '../KernelScratchpadPanel';
import { draftStorageKey, invalidatedJournalStorageKey } from '../kernel-draft-journal';
import { questionAnnotationDraftKey } from '../kernel-evidence-flushers';
import {
  computeWebSha256Hex,
  createV22ScopedInkPreferences,
  exportLocalOnlyRescuedItem,
  probeLegacyOfflineInkStoresReadOnly,
  type RescuedDraftUploadPayload,
  replayRescuedDraftsToV22,
  V22_OFFLINE_IDB_NAME,
  V22_STORE_SYNC_RECEIPTS,
} from '../v22-offline-rescue-probe';

interface InMemoryIdbHarness {
  readonly factory: IDBFactory;
  readonly dbs: Map<string, Map<string, Map<string, unknown>>>;
  readonly txModes: Array<{
    readonly dbName: string;
    readonly storeNames: readonly string[];
    readonly mode: IDBTransactionMode;
  }>;
}

function createInMemoryIdbHarness(): InMemoryIdbHarness {
  const dbs = new Map<string, Map<string, Map<string, unknown>>>();
  const keyPaths = new Map<string, Map<string, string>>();
  const txModes: Array<{
    readonly dbName: string;
    readonly storeNames: readonly string[];
    readonly mode: IDBTransactionMode;
  }> = [];

  function makeReq<T>(resultFn: () => T): IDBRequest<T> {
    const req = {
      result: undefined as unknown as T,
      error: null,
      onsuccess: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
    };
    queueMicrotask(() => {
      try {
        req.result = resultFn();
        req.onsuccess?.(new Event('success'));
      } catch (err) {
        (req as { error: DOMException | null }).error =
          err instanceof DOMException
            ? err
            : new DOMException(String(err), 'InvalidStateError');
        req.onerror?.(new Event('error'));
      }
    });
    return req as unknown as IDBRequest<T>;
  }

  const factory = {
    async databases() {
      return [...dbs.keys()].map((name) => ({ name, version: 2 }));
    },
    open(dbName: string, version?: number) {
      const req = {
        result: null as unknown as IDBDatabase,
        error: null as DOMException | null,
        transaction: null as IDBTransaction | null,
        onupgradeneeded: null as ((ev: IDBVersionChangeEvent) => void) | null,
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
        onblocked: null as ((ev: Event) => void) | null,
      };
      queueMicrotask(() => {
        const existed = dbs.has(dbName);
        if (!existed) {
          dbs.set(dbName, new Map());
          keyPaths.set(dbName, new Map());
        }
        const storeMap = dbs.get(dbName)!;
        const kpMap = keyPaths.get(dbName)!;
        let upgradeAborted = false;

        const dbObj = {
          name: dbName,
          version: version ?? 1,
          objectStoreNames: {
            contains: (s: string) => storeMap.has(s),
          },
          createObjectStore(
            storeName: string,
            opts?: { readonly keyPath?: string },
          ) {
            if (!storeMap.has(storeName)) {
              storeMap.set(storeName, new Map());
              kpMap.set(storeName, opts?.keyPath ?? 'key');
            }
            return {} as IDBObjectStore;
          },
          transaction(
            names: string | readonly string[],
            mode: IDBTransactionMode = 'readonly',
          ) {
            const storeList = Array.isArray(names) ? names : [names];
            txModes.push({ dbName, storeNames: [...storeList], mode });
            let pending = 0;
            let finished = false;
            const scheduleComplete = () => {
              queueMicrotask(() => {
                if (!finished && pending === 0) {
                  finished = true;
                  txObj.oncomplete?.(new Event('complete'));
                }
              });
            };
            const txReq = <T,>(fn: () => T) => {
              pending += 1;
              const r = makeReq(() => {
                try {
                  return fn();
                } finally {
                  pending -= 1;
                  scheduleComplete();
                }
              });
              return r;
            };
            const txObj = {
              mode,
              error: null,
              oncomplete: null as ((ev: Event) => void) | null,
              onerror: null as ((ev: Event) => void) | null,
              onabort: null as ((ev: Event) => void) | null,
              abort() {
                finished = true;
                queueMicrotask(() => txObj.onabort?.(new Event('abort')));
              },
              objectStore(storeName: string) {
                const map = storeMap.get(storeName);
                if (!map) throw new Error(`Missing store ${storeName}`);
                const kp = kpMap?.get(storeName) ?? 'key';
                return {
                  getAll: () => txReq(() => [...map.values()]),
                  get: (k: string) => txReq(() => map.get(k)),
                  put: (val: Record<string, unknown>) => {
                    if (mode === 'readonly') {
                      throw new Error('ReadOnlyError: attempted put on readonly tx');
                    }
                    const k = String(val[kp] ?? '');
                    map.set(k, structuredClone(val));
                    return txReq(() => k);
                  },
                  delete: (k: string) => {
                    if (mode === 'readonly') {
                      throw new Error('ReadOnlyError: attempted delete on readonly tx');
                    }
                    map.delete(k);
                    return txReq(() => undefined);
                  },
                  clear: () => {
                    if (mode === 'readonly') {
                      throw new Error('ReadOnlyError: attempted clear on readonly tx');
                    }
                    map.clear();
                    return txReq(() => undefined);
                  },
                } as unknown as IDBObjectStore;
              },
            };
            scheduleComplete();
            return txObj as unknown as IDBTransaction;
          },
          close() {
            // no-op
          },
        } as unknown as IDBDatabase;

        req.result = dbObj;
        if (!existed && req.onupgradeneeded) {
          req.transaction = {
            abort() {
              upgradeAborted = true;
              dbs.delete(dbName);
              keyPaths.delete(dbName);
            },
          } as unknown as IDBTransaction;
          req.onupgradeneeded({
            oldVersion: 0,
            newVersion: version ?? 1,
          } as IDBVersionChangeEvent);
        }
        if (upgradeAborted) {
          req.error = new DOMException('Aborted fresh DB create', 'AbortError');
          req.onerror?.(new Event('error'));
          return;
        }
        req.onsuccess?.(new Event('success'));
      });
      return req as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;

  return { factory, dbs, txModes };
}

function seedLegacyFourStores(
  harness: InMemoryIdbHarness,
  rows: {
    readonly tombstones?: ReadonlyArray<Record<string, unknown>>;
    readonly baseImages?: ReadonlyArray<Record<string, unknown>>;
    readonly drafts?: ReadonlyArray<Record<string, unknown>>;
    readonly vaultKv?: ReadonlyArray<Record<string, unknown>>;
  },
): void {
  const stores = new Map<string, Map<string, unknown>>([
    [STORE_TOMBSTONES, new Map()],
    [STORE_BASE_IMAGES, new Map()],
    [STORE_DRAFTS, new Map()],
    [STORE_VAULT_KV, new Map()],
  ]);
  for (const t of rows.tombstones ?? []) {
    stores.get(STORE_TOMBSTONES)!.set(String(t['key']), structuredClone(t));
  }
  for (const img of rows.baseImages ?? []) {
    stores.get(STORE_BASE_IMAGES)!.set(String(img['imageId']), structuredClone(img));
  }
  for (const d of rows.drafts ?? []) {
    stores.get(STORE_DRAFTS)!.set(String(d['scopeKey']), structuredClone(d));
  }
  for (const kv of rows.vaultKv ?? []) {
    stores.get(STORE_VAULT_KV)!.set(String(kv['key']), structuredClone(kv));
  }
  harness.dbs.set(OFFLINE_IDB_NAME, stores);
}

describe('v2.2 4-Store Offline Rescue Probe & Scoped Legacy Preferences (G5 / Protocol ⑧)', () => {
  beforeEach(() => {
    resetAllScopedWebStorageForTest();
  });

  afterEach(() => {
    resetAllScopedWebStorageForTest();
  });

  it('does not create an empty legacy IndexedDB when none exists on the device', async () => {
    const harness = createInMemoryIdbHarness();
    const report = await probeLegacyOfflineInkStoresReadOnly({
      idbFactory: harness.factory,
      activePrincipal: {
        principalId: 'p-alice',
        spaceId: 'sp-class-1',
        legacyAccountIds: ['stu-alice'],
        legacyOpaqueIds: ['opq-alice'],
      },
    });
    expect(report.legacyDbFound).toBe(false);
    expect(harness.dbs.has(OFFLINE_IDB_NAME)).toBe(false);
  });

  it('hydrates STORE_TOMBSTONES first (run + subject + fail-closed missing meta), joins STORE_BASE_IMAGES lossless digest, keeps 4-tuple local_only on-device, and prevents resurrection across account switch & restarts', async () => {
    const harness = createInMemoryIdbHarness();
    const baseImageBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const expectedBaseImgSha = await computeWebSha256Hex(baseImageBytes);

    const aliveScope = JSON.stringify(['ns_1', 'stu_alice', 1, 'run_alive', 1]);
    const erasedRunScope = JSON.stringify(['ns_1', 'stu_alice', 1, 'run_erased_1', 1]);
    const erasedSubjScope = JSON.stringify(['ns_1', 'stu_alice', 1, 'run_subj_old', 1]);
    const foreignScope = JSON.stringify(['ns_1', 'stu_bob', 1, 'run_bob_1', 1]);

    const correctionPayload = JSON.stringify({
      envelopeVersion: 1,
      revision: 3,
      dirty: true,
      document: {
        background: 'grid',
        paperHeightLogical: 800,
        ink: {
          width: 1000,
          strokes: [
            {
              id: 'corr-s1',
              tool: 'pen',
              color: '#dc2626',
              weight: 4,
              points: [
                { x: 100, y: 120, p: 0.6, t: 0 },
                { x: 180, y: 160, p: 0.7, t: 16 },
              ],
            },
          ],
        },
      },
    });

    seedLegacyFourStores(harness, {
      tombstones: [
        { key: 'run:run_erased_1', kind: 'run_erased', runId: 'run_erased_1' },
        {
          key: 'subj:opq_alice',
          kind: 'subject_erased',
          learnerOpaqueId: 'opq_alice',
          erasedThroughSeq: 5,
        },
      ],
      baseImages: [
        { imageId: 'img_shared_q1', data: baseImageBytes, refCount: 1 },
      ],
      drafts: [
        // 1) Surviving draft with sharedBaseImageId (originErasureSeq=6 > erasedThroughSeq=5)
        {
          scopeKey: `${aliveScope}:q1`,
          draft: { answerText: '42', strokesCount: 2 },
          sharedBaseImageId: 'img_shared_q1',
          meta: {
            runId: 'run_alive',
            learnerOpaqueId: 'opq_alice',
            originErasureSeq: 6,
          },
        },
        // 2) Draft hitting run_erased tombstone -> MUST NOT resurrect
        {
          scopeKey: `${erasedRunScope}:q1`,
          draft: { answerText: 'secret-erased-run' },
          meta: {
            runId: 'run_erased_1',
            learnerOpaqueId: 'opq_alice',
            originErasureSeq: 9,
          },
        },
        // 3) Draft hitting subject_erased tombstone (originErasureSeq=4 <= 5) -> MUST NOT resurrect
        {
          scopeKey: `${erasedSubjScope}:q1`,
          draft: { answerText: 'secret-erased-subject' },
          meta: {
            runId: 'run_subj_old',
            learnerOpaqueId: 'opq_alice',
            originErasureSeq: 4,
          },
        },
        // 4) Foreign user Bob's draft on shared tablet -> MUST NOT leak to Alice
        {
          scopeKey: `${foreignScope}:q1`,
          draft: { answerText: 'bob-private' },
          meta: {
            runId: 'run_bob_1',
            learnerOpaqueId: 'opq_bob',
            originErasureSeq: 1,
          },
        },
      ],
      vaultKv: [
        // Prefix 1: formal-answer (surviving) + Prefix 2: formal-ink-height companion
        {
          key: draftStorageKey(aliveScope, 'ink', 'slot_solve_1'),
          value: '{"kind":"ink_draft_v1","strokes":[{"strokeId":"s1"}]}',
          meta: {
            runId: 'run_alive',
            learnerOpaqueId: 'opq_alice',
            originErasureSeq: 6,
          },
        },
        {
          key: invalidatedJournalStorageKey(
            draftStorageKey(aliveScope, 'ink', 'slot_solve_old'),
          ),
          value: 'invalidated',
          meta: {
            runId: 'run_alive',
            learnerOpaqueId: 'opq_alice',
            originErasureSeq: 6,
          },
        },
        {
          key: formalInkHeightStorageKey('slot_solve_1', aliveScope, 'run_alive'),
          value: 1400,
          meta: {
            runId: 'run_alive',
            learnerOpaqueId: 'opq_alice',
            originErasureSeq: 6,
          },
        },
        // Prefix 3: scratchpad (surviving)
        {
          key: scratchDraftKey(aliveScope, 'node_q1'),
          value: '{"ink":{"strokes":[{"id":"scr1"}]}}',
          meta: {
            runId: 'run_alive',
            learnerOpaqueId: 'opq_alice',
            originErasureSeq: 6,
          },
        },
        // Prefix 4: question-ink (surviving)
        {
          key: questionAnnotationDraftKey(aliveScope, 'run_alive', 'node_q1'),
          value: '{"strokes":[{"id":"ann1"}]}',
          meta: {
            runId: 'run_alive',
            learnerOpaqueId: 'opq_alice',
            originErasureSeq: 6,
          },
        },
        // Legacy structured real-run tuple WITHOUT meta when subject tombstone exists -> FAIL CLOSED!
        {
          key: scratchDraftKey(
            JSON.stringify(['ns_1', 'stu_alice', 1, 'run_untracked_legacy', 1]),
            'node_q9',
          ),
          value: '{"ink":{"strokes":[{"id":"unattributed_must_fail_closed"}]}}',
        },
        // Prefix 5: 4-tuple local_only correction-pad (surviving) + tombstoned 4-tuple correction-pad
        {
          key: correctionPadStorageKey('run_alive', 'node_q1', { namespaceId: 'ns_1', accountId: 'stu_alice' }),
          value: correctionPayload,
          meta: {
            runId: 'run_alive',
            learnerOpaqueId: 'opq_alice',
            originErasureSeq: 6,
          },
        },
        {
          key: correctionPadStorageKey('run_erased_1', 'node_q1', { namespaceId: 'ns_1', accountId: 'stu_alice' }),
          value: correctionPayload,
        },
      ],
    });

    const aliceContext = {
      principalId: 'principal_alice_v22',
      spaceId: 'space_class_1',
      legacyAccountIds: ['stu_alice'],
      legacyOpaqueIds: ['opq_alice'],
      allowedNamespaceIds: ['ns_1'],
    };

    const report = await probeLegacyOfflineInkStoresReadOnly({
      idbFactory: harness.factory,
      activePrincipal: aliceContext,
    });

    // Legacy DB transactions MUST be 100% readonly
    const legacyTxs = harness.txModes.filter((t) => t.dbName === OFFLINE_IDB_NAME);
    expect(legacyTxs.length).toBeGreaterThan(0);
    expect(legacyTxs.every((t) => t.mode === 'readonly')).toBe(true);

    // Tombstones hydrated & enforced (run_erased draft + subject_erased draft + fail-closed missing-meta scratchpad + run_erased correction pad = 4 tombstoned)
    expect(report.tombstonedCount).toBe(4);
    expect(report.foreignOwnerCount).toBe(1);

    // Surviving draft joined STORE_BASE_IMAGES with exact SHA-256 byte digest
    const draftItem = report.syncableItems.find((x) => x.sourceStore === 'drafts');
    expect(draftItem).toBeDefined();
    expect(draftItem?.sharedBaseImageId).toBe('img_shared_q1');
    expect(draftItem?.baseImageSha256).toBe(expectedBaseImgSha);
    expect(draftItem?.missingBaseImage).toBeUndefined();

    // Formal ink draft carries merged companion logical height 1400
    const formalItem = report.syncableItems.find((x) => x.category === 'formal_answer');
    expect(formalItem?.formalLogicalHeight).toBe(1400);

    // 4-tuple correction-pad is classified strictly as local_only_export, NEVER syncable!
    expect(report.localOnlyItems).toHaveLength(1);
    expect(report.localOnlyItems[0]?.category).toBe('correction_pad');
    expect(report.localOnlyItems[0]?.syncAllowed).toBe(false);
    expect(
      report.syncableItems.some((x) => x.category === 'correction_pad'),
    ).toBe(false);

    // Replay uploads ONLY the 4 untombstoned owned syncable items (draft + formal + scratchpad + question_ink)
    const uploaded: RescuedDraftUploadPayload[] = [];
    const firstReplay = await replayRescuedDraftsToV22({
      report,
      idbFactory: harness.factory,
      uploader: async (payload) => {
        uploaded.push(payload);
      },
    });
    expect(firstReplay.uploadedCount).toBe(4);
    expect(uploaded.every((u) => u.runId === 'run_alive')).toBe(true);
    expect(
      uploaded.some(
        (u) =>
          JSON.stringify(u.payload).includes('secret-erased') ||
          JSON.stringify(u.payload).includes('unattributed_must_fail_closed') ||
          JSON.stringify(u.payload).includes('bob-private') ||
          JSON.stringify(u.payload).includes('corr-s1'),
      ),
    ).toBe(false);

    // Repeat restart: 0 duplicate uploads!
    const secondReplay = await replayRescuedDraftsToV22({
      report,
      idbFactory: harness.factory,
      uploader: async (payload) => {
        uploaded.push(payload);
      },
    });
    expect(secondReplay.uploadedCount).toBe(0);
    expect(secondReplay.skippedAlreadySyncedCount).toBe(4);
    expect(harness.dbs.get(V22_OFFLINE_IDB_NAME)?.get(V22_STORE_SYNC_RECEIPTS)?.size).toBe(4);

    // Account switch to Bob: sees ONLY Bob's 1 draft, 0 of Alice's syncable or local_only items!
    const bobReport = await probeLegacyOfflineInkStoresReadOnly({
      idbFactory: harness.factory,
      activePrincipal: {
        principalId: 'principal_bob_v22',
        spaceId: 'space_class_1',
        legacyAccountIds: ['stu_bob'],
        legacyOpaqueIds: ['opq_bob'],
        allowedNamespaceIds: ['ns_1'],
      },
    });
    expect(bobReport.syncableItems).toHaveLength(1);
    expect(bobReport.syncableItems[0]?.runId).toBe('run_bob_1');
    expect(bobReport.localOnlyItems).toHaveLength(0);

    // Local-only export rejects unconfirmed or wrong-principal calls, and exports JSON only after explicit owner confirmation
    const localItemId = report.localOnlyItems[0]!.itemId;
    await expect(
      exportLocalOnlyRescuedItem({
        report,
        itemId: localItemId,
        confirmedByPrincipalId: 'principal_bob_v22',
        userConfirmedExport: true,
        format: 'json',
      }),
    ).rejects.toThrow(/本人显式确认/);

    await expect(
      exportLocalOnlyRescuedItem({
        report,
        itemId: localItemId,
        confirmedByPrincipalId: 'principal_alice_v22',
        userConfirmedExport: false,
        format: 'json',
      }),
    ).rejects.toThrow(/本人显式确认/);

    // Tombstoned correction pad cannot be exported either
    const tombCorrId = report.items.find(
      (i) =>
        i.category === 'correction_pad' &&
        i.disposition === 'quarantined_tombstoned',
    )!.itemId;
    await expect(
      exportLocalOnlyRescuedItem({
        report,
        itemId: tombCorrId,
        confirmedByPrincipalId: 'principal_alice_v22',
        userConfirmedExport: true,
        format: 'json',
      }),
    ).rejects.toThrow(/擦除隔离/);

    const jsonBlob = await exportLocalOnlyRescuedItem({
      report,
      itemId: localItemId,
      confirmedByPrincipalId: 'principal_alice_v22',
      userConfirmedExport: true,
      format: 'json',
    });
    const exportedJson = JSON.parse(await jsonBlob.text()) as {
      principalId: string;
      runId: string;
      category: string;
    };
    expect(exportedJson.principalId).toBe('principal_alice_v22');
    expect(exportedJson.runId).toBe('run_alive');
    expect(exportedJson.category).toBe('correction_pad');
  });

  it('seamlessly inherits legacy ink-profile, formal-ink-bg, and scratchpad-layout via scoped-web-storage legacyFallbackKeys across /p merged accounts', () => {
    const rawKv = createScopedWebStorageKV<unknown>({ area: 'local' });
    rawKv.set(
      formatScopedStorageKey('ownclass:ink-profile:', ['student', 'legacy_p_stu']),
      {
        profileId: 'prof_ipad_pencil',
        name: 'iPad 类纸膜手感',
        config: {
          ...DEFAULT_INK_PROFILE_CONFIG,
          color: 'blue',
          size: 'thin',
        },
      },
    );
    rawKv.set(
      formatScopedStorageKey('ownclass:formal-ink-bg:v2:', ['ns_p:legacy_p_stu']),
      'line',
    );
    rawKv.set(
      formatScopedStorageKey('ownclass:scratchpad-layout:v1:', ['ns_p:legacy_p_tch']),
      'side',
    );

    const prefs = createV22ScopedInkPreferences({
      principalId: 'legacy_p_tch',
      legacyAccountIds: ['legacy_p_tch', 'legacy_p_stu'],
      legacyNamespaceIds: ['ns_p'],
    });

    expect(prefs.getInkProfile().profileId).toBe('prof_ipad_pencil');
    expect(prefs.getInkProfile().config.color).toBe('blue');
    expect(prefs.getFormalInkBackground()).toBe('line');
    expect(prefs.getScratchpadLayout()).toBe('side');

    // Updating writes under v2.2 key and cleans up legacy fallback keys cleanly
    prefs.setFormalInkBackground('white');
    expect(prefs.getFormalInkBackground()).toBe('white');
    expect(
      rawKv.get(
        formatScopedStorageKey('ownclass:formal-ink-bg:v2:', ['ns_p:legacy_p_stu']),
      ),
    ).toBeNull();
  });
});
