import type { ActorOpaqueId, NamespaceId, NodeId, PrincipalId, RunId, SlotId } from '@learning-kernel/core';
import type { OwnClassKernelClient, PublicRunSpec } from '@ownclass/web-sdk';
import type { StoredDraftRecord } from '@ownclass/workspace-shell';
import {
  type AnswerDraftConflict,
  type AnswerDraftHydrationState,
  type LeaseEpoch,
  type LocalAnswerDraftEnvelope,
  LocalAnswerDraftEnvelopeSchema,
  makeAnswerDraftRunPrefix,
  makeAnswerDraftScopeKey,
  resolveFrozenSlotItemKey,
  type ScopeKey,
  type SlotAnswerDraftEntry,
  validateDraftWithApprovedCodec,
} from '@ownclass/workspace-shell/core';
import type { AnswerDraftOfflineStoragePort } from './indexeddb-offline-adapter.js';

export const INK_DRAFT_SLOT_SUFFIX = '__ink' as const;

const INK_DRAFT_CODEC_BUDGET = {
  maxBytes: 512 * 1024,
  maxNodes: 80_000,
} as const;

export function toInkDraftSlotId(slotId: SlotId): SlotId {
  return `${slotId}${INK_DRAFT_SLOT_SUFFIX}` as SlotId;
}

export function makeInkDraftUiKey(nodeId: NodeId, slotId: SlotId): string {
  return `${nodeId}:${slotId}${INK_DRAFT_SLOT_SUFFIX}`;
}

export interface HostAnswerDraftSnapshot {
  readonly hydration: AnswerDraftHydrationState;
  readonly entries: Readonly<Record<string, SlotAnswerDraftEntry>>;
  readonly storageAlert: string | null;
}

interface SlotSpecBinding {
  readonly uiKey: string;
  readonly channel: 'scalar' | 'ink';
  readonly nodeId: NodeId;
  readonly frozenItemKey: string;
  readonly slotId: SlotId;
  readonly scopeKey: ScopeKey;
}

function makeMutationId(): string {
  const rand =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().replace(/-/g, '')
      : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return `dm_${rand}`;
}

function formatStorageFailureMessage(err: unknown): string {
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err);
  if (
    name === 'QuotaExceededError' ||
    msg.includes('QuotaExceededError') ||
    msg.toLowerCase().includes('quota')
  ) {
    return '本机存储空间不足（QuotaExceededError），当前作答仅保留在内存中，请勿刷新页面并尽快提交。';
  }
  return `本机草稿落盘异常（${msg}），当前作答仅保留在内存中，请勿刷新页面。`;
}

export class HostAnswerDraftPort {
  public readonly leaseEpoch: LeaseEpoch;
  private readonly namespaceId: NamespaceId;
  private readonly principalId: PrincipalId;
  private readonly runId: RunId;
  private readonly client: OwnClassKernelClient;
  private readonly offlineStore: AnswerDraftOfflineStoragePort;
  private readonly onStateChange: (snapshot: HostAnswerDraftSnapshot) => void;
  private readonly isOnline: () => boolean;
  private readonly syncDebounceMs: number;
  private readonly slotBindings = new Map<string, SlotSpecBinding>();
  private readonly abortController = new AbortController();

  private disposed = false;
  private hydration: AnswerDraftHydrationState = 'loading';
  private storageAlert: string | null = null;
  private localStorageUnreadable = false;
  private entries: Record<string, SlotAnswerDraftEntry> = {};
  private localSaveChains = new Map<string, Promise<void>>();
  private slotEditSeq = new Map<string, number>();
  private syncTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private syncInFlight = new Set<string>();

  constructor(input: {
    readonly namespaceId: NamespaceId;
    readonly principalId: PrincipalId;
    readonly runId: RunId;
    readonly leaseEpoch: LeaseEpoch;
    readonly spec: PublicRunSpec;
    readonly client: OwnClassKernelClient;
    readonly offlineStore: AnswerDraftOfflineStoragePort;
    readonly onStateChange: (snapshot: HostAnswerDraftSnapshot) => void;
    readonly isOnline?: () => boolean;
    readonly syncDebounceMs?: number;
  }) {
    this.namespaceId = input.namespaceId;
    this.principalId = input.principalId;
    this.runId = input.runId;
    this.leaseEpoch = input.leaseEpoch;
    this.client = input.client;
    this.offlineStore = input.offlineStore;
    this.onStateChange = input.onStateChange;
    this.isOnline =
      input.isOnline ??
      (() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false));
    this.syncDebounceMs = input.syncDebounceMs ?? 80;

    for (const node of input.spec.nodes) {
      for (const slot of node.slots) {
        const frozenItemKey = resolveFrozenSlotItemKey(input.spec, slot);
        if (slot.acceptKinds.includes('scalar')) {
          const uiKey = `${node.nodeId}:${slot.slotId}`;
          const scopeKey = makeAnswerDraftScopeKey({
            namespaceId: this.namespaceId,
            principalId: this.principalId,
            runId: this.runId,
            nodeId: node.nodeId,
            frozenItemKey,
            slotId: slot.slotId,
          });
          this.slotBindings.set(uiKey, {
            uiKey,
            channel: 'scalar',
            nodeId: node.nodeId,
            frozenItemKey,
            slotId: slot.slotId,
            scopeKey,
          });
        }

        if (
          slot.acceptKinds.includes('artifact_ref') &&
          slot.artifactDriverId === 'ownclass.ink'
        ) {
          const inkSlotId = toInkDraftSlotId(slot.slotId);
          const inkUiKey = `${node.nodeId}:${inkSlotId}`;
          const inkScopeKey = makeAnswerDraftScopeKey({
            namespaceId: this.namespaceId,
            principalId: this.principalId,
            runId: this.runId,
            nodeId: node.nodeId,
            frozenItemKey,
            slotId: inkSlotId,
          });
          this.slotBindings.set(inkUiKey, {
            uiKey: inkUiKey,
            channel: 'ink',
            nodeId: node.nodeId,
            frozenItemKey,
            slotId: inkSlotId,
            scopeKey: inkScopeKey,
          });
        }
      }
    }
  }

  getSnapshot(): HostAnswerDraftSnapshot {
    return {
      hydration: this.hydration,
      entries: this.entries,
      storageAlert: this.storageAlert,
    };
  }

  private emit(): void {
    if (this.disposed) return;
    this.onStateChange(this.getSnapshot());
  }

  private buildStoredRecord(binding: SlotSpecBinding, envelope: LocalAnswerDraftEnvelope): StoredDraftRecord {
    return {
      scopeKey: binding.scopeKey,
      draft: envelope,
      meta: {
        runId: this.runId,
        learnerOpaqueId: this.principalId as unknown as ActorOpaqueId,
        originErasureSeq: 0,
      },
    };
  }

  async hydrate(deliveryFallbacks: Readonly<Record<string, string>>): Promise<void> {
    if (this.disposed) return;
    this.hydration = 'loading';
    this.emit();

    const prefix = makeAnswerDraftRunPrefix({
      namespaceId: this.namespaceId,
      principalId: this.principalId,
      runId: this.runId,
    });

    let localRecords: readonly StoredDraftRecord[] = [];
    let localReadFailed = false;
    const localPromise = this.offlineStore
      .listDraftsByPrefix(prefix)
      .then((rows) => {
        localRecords = rows;
      })
      .catch(() => {
        localReadFailed = true;
      });

    const onlineAtStart = this.isOnline();
    const serverPromise = onlineAtStart
      ? this.client.listRunSlotDrafts(this.runId, this.abortController.signal)
      : Promise.resolve(null);

    const [, serverRes] = await Promise.all([localPromise, serverPromise]);
    if (this.disposed) return;

    this.localStorageUnreadable = localReadFailed;

    const localByScope = new Map<ScopeKey, LocalAnswerDraftEnvelope>();
    for (const rec of localRecords) {
      const parsed = LocalAnswerDraftEnvelopeSchema.safeParse(rec.draft);
      if (parsed.success) {
        localByScope.set(rec.scopeKey, parsed.data);
      }
    }

    const serverByUiKey = new Map<
      string,
      { readonly revision: number; readonly draft: string; readonly updatedAtMs: number; readonly frozenItemKey?: string }
    >();
    let serverReadNonOfflineError = false;
    if (serverRes !== null) {
      if (serverRes.ok) {
        for (const item of serverRes.value.drafts) {
          const uiKey = `${item.nodeId}:${item.slotId}`;
          const binding = this.slotBindings.get(uiKey);
          if (!binding) continue;
          if (item.frozenItemKey !== undefined && item.frozenItemKey !== binding.frozenItemKey) {
            continue;
          }
          serverByUiKey.set(uiKey, item);
        }
      } else if (!serverRes.error.retryable || this.isOnline()) {
        serverReadNonOfflineError = !serverRes.error.retryable;
        if (localReadFailed || localByScope.size === 0) {
          serverReadNonOfflineError = true;
        }
      }
    }

    const nextEntries: Record<string, SlotAnswerDraftEntry> = { ...this.entries };
    const dirtyKeysToFlush: string[] = [];
    const serverCacheBackfills: Array<{ binding: SlotSpecBinding; env: LocalAnswerDraftEnvelope }> = [];

    for (const [uiKey, binding] of this.slotBindings.entries()) {
      if (uiKey in nextEntries) {
        continue;
      }
      const localEnv = localByScope.get(binding.scopeKey);
      const remote = serverByUiKey.get(uiKey);

      if (localEnv && remote) {
        if (!localEnv.dirty && !localEnv.conflict) {
          nextEntries[uiKey] = {
            nodeId: binding.nodeId,
            frozenItemKey: binding.frozenItemKey,
            slotId: binding.slotId,
            value: remote.draft,
            confirmedRevision: remote.revision,
            localSavedValue: remote.draft,
            localSavePending: false,
            localSaveError: null,
            serverSyncedValue: remote.draft,
            serverSyncPending: false,
            serverSyncOffline: false,
            serverSyncError: null,
            updatedAtMs: remote.updatedAtMs,
            conflict: null,
          };
          if (localEnv.confirmedRevision < remote.revision && !localReadFailed) {
            serverCacheBackfills.push({
              binding,
              env: {
                kind: 'slot_answer_draft_v1',
                nodeId: binding.nodeId,
                frozenItemKey: binding.frozenItemKey,
                slotId: binding.slotId,
                value: remote.draft,
                confirmedRevision: remote.revision,
                dirty: false,
                updatedAtMs: remote.updatedAtMs,
              },
            });
          }
        } else if (remote.revision > localEnv.confirmedRevision && remote.draft !== localEnv.value) {
          const conflict: AnswerDraftConflict = {
            localValue: localEnv.value,
            localUpdatedAtMs: localEnv.updatedAtMs,
            remoteValue: remote.draft,
            remoteRevision: remote.revision,
            remoteUpdatedAtMs: remote.updatedAtMs,
          };
          nextEntries[uiKey] = {
            nodeId: binding.nodeId,
            frozenItemKey: binding.frozenItemKey,
            slotId: binding.slotId,
            value: localEnv.value,
            confirmedRevision: localEnv.confirmedRevision,
            localSavedValue: localEnv.value,
            localSavePending: false,
            localSaveError: null,
            serverSyncedValue: remote.draft,
            serverSyncPending: false,
            serverSyncOffline: false,
            serverSyncError: null,
            updatedAtMs: localEnv.updatedAtMs,
            conflict,
          };
        } else if (remote.draft === localEnv.value && remote.revision >= localEnv.confirmedRevision) {
          nextEntries[uiKey] = {
            nodeId: binding.nodeId,
            frozenItemKey: binding.frozenItemKey,
            slotId: binding.slotId,
            value: remote.draft,
            confirmedRevision: remote.revision,
            localSavedValue: remote.draft,
            localSavePending: false,
            localSaveError: null,
            serverSyncedValue: remote.draft,
            serverSyncPending: false,
            serverSyncOffline: false,
            serverSyncError: null,
            updatedAtMs: remote.updatedAtMs,
            conflict: null,
          };
        } else {
          const online = this.isOnline();
          nextEntries[uiKey] = {
            nodeId: binding.nodeId,
            frozenItemKey: binding.frozenItemKey,
            slotId: binding.slotId,
            value: localEnv.value,
            confirmedRevision: Math.max(localEnv.confirmedRevision, remote.revision),
            localSavedValue: localEnv.value,
            localSavePending: false,
            localSaveError: null,
            serverSyncedValue: remote.draft,
            serverSyncPending: online && !localEnv.conflict,
            serverSyncOffline: !online,
            serverSyncError: null,
            updatedAtMs: localEnv.updatedAtMs,
            conflict: localEnv.conflict ?? null,
          };
          if (online && !localEnv.conflict) {
            dirtyKeysToFlush.push(uiKey);
          }
        }
      } else if (localEnv) {
        const online = this.isOnline();
        const needsSync = localEnv.dirty && !localEnv.conflict;
        nextEntries[uiKey] = {
          nodeId: binding.nodeId,
          frozenItemKey: binding.frozenItemKey,
          slotId: binding.slotId,
          value: localEnv.value,
          confirmedRevision: localEnv.confirmedRevision,
          localSavedValue: localEnv.value,
          localSavePending: false,
          localSaveError: null,
          serverSyncedValue: localEnv.dirty ? null : localEnv.value,
          serverSyncPending: needsSync && online,
          serverSyncOffline: needsSync && !online,
          serverSyncError: null,
          updatedAtMs: localEnv.updatedAtMs,
          conflict: localEnv.conflict ?? null,
        };
        if (needsSync && online) {
          dirtyKeysToFlush.push(uiKey);
        }
      } else if (remote) {
        nextEntries[uiKey] = {
          nodeId: binding.nodeId,
          frozenItemKey: binding.frozenItemKey,
          slotId: binding.slotId,
          value: remote.draft,
          confirmedRevision: remote.revision,
          localSavedValue: localReadFailed ? null : remote.draft,
          localSavePending: false,
          localSaveError: null,
          serverSyncedValue: remote.draft,
          serverSyncPending: false,
          serverSyncOffline: false,
          serverSyncError: null,
          updatedAtMs: remote.updatedAtMs,
          conflict: null,
        };
        if (!localReadFailed) {
          serverCacheBackfills.push({
            binding,
            env: {
              kind: 'slot_answer_draft_v1',
              nodeId: binding.nodeId,
              frozenItemKey: binding.frozenItemKey,
              slotId: binding.slotId,
              value: remote.draft,
              confirmedRevision: remote.revision,
              dirty: false,
              updatedAtMs: remote.updatedAtMs,
            },
          });
        }
      } else if (deliveryFallbacks[uiKey] !== undefined && deliveryFallbacks[uiKey] !== '') {
        const fallback = deliveryFallbacks[uiKey]!;
        nextEntries[uiKey] = {
          nodeId: binding.nodeId,
          frozenItemKey: binding.frozenItemKey,
          slotId: binding.slotId,
          value: fallback,
          confirmedRevision: 0,
          localSavedValue: fallback,
          localSavePending: false,
          localSaveError: null,
          serverSyncedValue: fallback,
          serverSyncPending: false,
          serverSyncOffline: false,
          serverSyncError: null,
          updatedAtMs: 0,
          conflict: null,
        };
      }
    }

    this.entries = nextEntries;
    const activeLocalSaveError =
      Object.values(this.entries).find((e) => e.localSaveError !== null)?.localSaveError ?? null;
    if (localReadFailed) {
      this.hydration = 'read_error';
      this.storageAlert = '本机草稿存储读取失败，系统已阻止初始化空稿，以免覆盖已有作答记录。';
    } else if (serverReadNonOfflineError) {
      this.hydration = 'read_error';
      this.storageAlert = '云端草稿读取失败，系统未用空稿覆盖云端记录；后续保存将自动启用版本冲突保护。';
    } else {
      this.hydration = 'ready';
      this.storageAlert = activeLocalSaveError;
    }
    this.emit();

    for (const item of serverCacheBackfills) {
      void this.offlineStore.saveDraft(this.buildStoredRecord(item.binding, item.env)).catch(() => {});
    }
    for (const uiKey of dirtyKeysToFlush) {
      this.scheduleServerSync(uiKey, 0);
    }
  }

  applyServerDeliveryFallbacks(deliveryFallbacks: Readonly<Record<string, string>>): void {
    if (this.disposed) return;
    let changed = false;
    const next = { ...this.entries };
    for (const [uiKey, val] of Object.entries(deliveryFallbacks)) {
      if (uiKey in next || !val) continue;
      const binding = this.slotBindings.get(uiKey);
      if (!binding) continue;
      next[uiKey] = {
        nodeId: binding.nodeId,
        frozenItemKey: binding.frozenItemKey,
        slotId: binding.slotId,
        value: val,
        confirmedRevision: 0,
        localSavedValue: val,
        localSavePending: false,
        localSaveError: null,
        serverSyncedValue: val,
        serverSyncPending: false,
        serverSyncOffline: false,
        serverSyncError: null,
        updatedAtMs: 0,
        conflict: null,
      };
      changed = true;
    }
    if (changed) {
      this.entries = next;
      this.emit();
    }
  }

  editSlot(nodeId: NodeId, slotId: SlotId, nextValue: string): void {
    if (this.disposed) return;
    const uiKey = `${nodeId}:${slotId}`;
    const binding = this.slotBindings.get(uiKey);
    if (!binding) return;

    const codecCheck = validateDraftWithApprovedCodec('codec.scalar_text.v1', nextValue);
    if (!codecCheck.ok) {
      this.storageAlert = '作答草稿超出宿主单题容量上限，请精简内容后重试。';
      this.emit();
      return;
    }

    this.applyValidatedSlotEdit(binding, nextValue);
  }

  editInkSlot(nodeId: NodeId, slotId: SlotId, nextInkDraftJson: string): void {
    if (this.disposed) return;
    const uiKey = makeInkDraftUiKey(nodeId, slotId);
    const binding = this.slotBindings.get(uiKey);
    if (!binding) return;

    if (nextInkDraftJson !== '') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(nextInkDraftJson);
      } catch {
        this.storageAlert = '手写作答草稿格式校验失败，未能保存该笔变更。';
        this.emit();
        return;
      }
      const codecCheck = validateDraftWithApprovedCodec(
        'codec.ink_strokes.v1',
        parsed,
        INK_DRAFT_CODEC_BUDGET
      );
      if (!codecCheck.ok) {
        this.storageAlert = '手写作答草稿超出宿主单题容量上限，请精简笔迹后重试。';
        this.emit();
        return;
      }
    }

    this.applyValidatedSlotEdit(binding, nextInkDraftJson);
  }

  private applyValidatedSlotEdit(binding: SlotSpecBinding, nextValue: string): void {
    const uiKey = binding.uiKey;
    const now = Date.now();
    const seq = (this.slotEditSeq.get(uiKey) ?? 0) + 1;
    this.slotEditSeq.set(uiKey, seq);

    const prev = this.entries[uiKey];
    const updatedConflict = prev?.conflict
      ? {
          ...prev.conflict,
          localValue: nextValue,
          localUpdatedAtMs: now,
        }
      : null;

    const online = this.isOnline();
    const updatedEntry: SlotAnswerDraftEntry = {
      nodeId: binding.nodeId,
      frozenItemKey: binding.frozenItemKey,
      slotId: binding.slotId,
      value: nextValue,
      confirmedRevision: prev?.confirmedRevision ?? 0,
      localSavedValue: prev?.localSavedValue ?? null,
      localSavePending: true,
      localSaveError: null,
      serverSyncedValue: prev?.serverSyncedValue ?? null,
      serverSyncPending: online && updatedConflict === null,
      serverSyncOffline: !online,
      serverSyncError: null,
      updatedAtMs: now,
      conflict: updatedConflict,
    };

    this.entries = { ...this.entries, [uiKey]: updatedEntry };
    if (!this.localStorageUnreadable) {
      this.storageAlert = null;
    }
    this.emit();

    this.enqueueLocalPersist(binding, seq, nextValue, now);
  }

  private enqueueLocalPersist(
    binding: SlotSpecBinding,
    capturedSeq: number,
    capturedValue: string,
    capturedNow: number
  ): void {
    const uiKey = binding.uiKey;
    const prevChain = this.localSaveChains.get(uiKey) ?? Promise.resolve();
    const nextChain = prevChain.then(async () => {
      if (this.disposed) return;
      const current = this.entries[uiKey];
      if (!current) return;

      const envelope: LocalAnswerDraftEnvelope = {
        kind: 'slot_answer_draft_v1',
        nodeId: binding.nodeId,
        frozenItemKey: binding.frozenItemKey,
        slotId: binding.slotId,
        value: capturedValue,
        confirmedRevision: current.confirmedRevision,
        dirty: current.serverSyncedValue !== capturedValue,
        updatedAtMs: capturedNow,
        ...(current.conflict ? { conflict: current.conflict } : {}),
      };

      try {
        const res = await this.offlineStore.saveDraft(this.buildStoredRecord(binding, envelope));
        if (this.disposed) return;
        const latestSeq = this.slotEditSeq.get(uiKey) ?? 0;
        const latestEntry = this.entries[uiKey];
        if (!latestEntry) return;

        if (res.status === 'rejected_tombstoned') {
          if (latestSeq === capturedSeq) {
            this.entries = {
              ...this.entries,
              [uiKey]: {
                ...latestEntry,
                localSavePending: false,
                localSaveError: '该练习记录已被清理，无法继续写入本机草稿。',
                serverSyncPending: false,
              },
            };
            this.storageAlert = '该练习记录已被清理，无法继续写入本机草稿。';
            this.emit();
          }
          return;
        }

        const isLatest = latestSeq === capturedSeq;
        const online = this.isOnline();
        this.entries = {
          ...this.entries,
          [uiKey]: {
            ...latestEntry,
            localSavedValue: capturedValue,
            localSavePending: !isLatest,
            localSaveError: null,
            serverSyncOffline: !online && latestEntry.serverSyncedValue !== latestEntry.value,
          },
        };
        this.emit();

        if (isLatest && latestEntry.conflict === null) {
          if (online) {
            this.scheduleServerSync(uiKey, this.syncDebounceMs);
          }
        }
      } catch (err) {
        if (this.disposed) return;
        const latestSeq = this.slotEditSeq.get(uiKey) ?? 0;
        const latestEntry = this.entries[uiKey];
        if (!latestEntry || latestSeq !== capturedSeq) return;

        const msg = formatStorageFailureMessage(err);
        this.entries = {
          ...this.entries,
          [uiKey]: {
            ...latestEntry,
            localSavePending: false,
            localSaveError: msg,
            serverSyncPending: false,
          },
        };
        this.storageAlert = msg;
        this.emit();
      }
    });

    this.localSaveChains.set(uiKey, nextChain);
  }

  private scheduleServerSync(uiKey: string, delayMs: number): void {
    if (this.disposed) return;
    const prevTimer = this.syncTimers.get(uiKey);
    if (prevTimer !== undefined) {
      clearTimeout(prevTimer);
    }
    if (delayMs <= 0) {
      this.syncTimers.delete(uiKey);
      void this.flushSlotToServer(uiKey);
      return;
    }
    const timer = setTimeout(() => {
      this.syncTimers.delete(uiKey);
      void this.flushSlotToServer(uiKey);
    }, delayMs);
    this.syncTimers.set(uiKey, timer);
  }

  async flushAllDirtyToServer(): Promise<void> {
    if (this.disposed || !this.isOnline()) return;
    const promises: Promise<void>[] = [];
    for (const [uiKey, entry] of Object.entries(this.entries)) {
      if (
        entry.conflict === null &&
        entry.localSaveError === null &&
        entry.serverSyncedValue !== entry.value
      ) {
        this.entries = {
          ...this.entries,
          [uiKey]: {
            ...entry,
            serverSyncPending: true,
            serverSyncOffline: false,
            serverSyncError: null,
          },
        };
        promises.push(this.flushSlotToServer(uiKey));
      }
    }
    if (promises.length > 0) {
      this.emit();
      await Promise.all(promises);
    }
  }

  private async flushSlotToServer(uiKey: string): Promise<void> {
    if (this.disposed || this.syncInFlight.has(uiKey)) return;
    const binding = this.slotBindings.get(uiKey);
    if (!binding) return;

    this.syncInFlight.add(uiKey);
    try {
      while (!this.disposed) {
        const entry = this.entries[uiKey];
        if (!entry || entry.conflict !== null || entry.localSaveError !== null) {
          break;
        }
        if (entry.serverSyncedValue === entry.value) {
          if (entry.serverSyncPending || entry.serverSyncOffline) {
            this.entries = {
              ...this.entries,
              [uiKey]: {
                ...entry,
                serverSyncPending: false,
                serverSyncOffline: false,
              },
            };
            this.emit();
          }
          break;
        }
        if (!this.isOnline()) {
          this.entries = {
            ...this.entries,
            [uiKey]: {
              ...entry,
              serverSyncPending: false,
              serverSyncOffline: true,
            },
          };
          this.emit();
          break;
        }

        const attemptedValue = entry.value;
        const expectedRevision = entry.confirmedRevision;
        const mutationId = makeMutationId();

        if (!entry.serverSyncPending) {
          this.entries = {
            ...this.entries,
            [uiKey]: {
              ...entry,
              serverSyncPending: true,
              serverSyncOffline: false,
              serverSyncError: null,
            },
          };
          this.emit();
        }

        const res = await this.client.saveSlotDraft(
          {
            runId: this.runId,
            nodeId: binding.nodeId,
            slotId: binding.slotId,
            expectedRevision,
            mutationId,
            payloadSchemaVersion: 1,
            draft: attemptedValue,
          },
          this.abortController.signal
        );
        if (this.disposed) return;

        const latest = this.entries[uiKey];
        if (!latest) break;

        if (!res.ok) {
          const isOfflineOrRetryable = !this.isOnline() || res.error.retryable;
          this.entries = {
            ...this.entries,
            [uiKey]: {
              ...latest,
              serverSyncPending: false,
              serverSyncOffline: isOfflineOrRetryable,
              serverSyncError: isOfflineOrRetryable ? null : res.error.message,
            },
          };
          this.emit();
          break;
        }

        if (res.value.status === 'saved') {
          const nextRev = res.value.newRevision;
          const fullySynced = latest.value === attemptedValue;
          const updated: SlotAnswerDraftEntry = {
            ...latest,
            confirmedRevision: nextRev,
            serverSyncedValue: attemptedValue,
            serverSyncPending: !fullySynced,
            serverSyncOffline: false,
            serverSyncError: null,
          };
          this.entries = { ...this.entries, [uiKey]: updated };
          this.emit();

          if (!this.localStorageUnreadable) {
            const cleanEnvelope: LocalAnswerDraftEnvelope = {
              kind: 'slot_answer_draft_v1',
              nodeId: binding.nodeId,
              frozenItemKey: binding.frozenItemKey,
              slotId: binding.slotId,
              value: latest.value,
              confirmedRevision: nextRev,
              dirty: !fullySynced,
              updatedAtMs: latest.updatedAtMs,
            };
            void this.offlineStore.saveDraft(this.buildStoredRecord(binding, cleanEnvelope)).catch(() => {});
          }

          if (fullySynced) {
            break;
          }
          continue;
        }

        if (res.value.status === 'revision_conflict') {
          if (res.value.latestDraft === latest.value) {
            const updated: SlotAnswerDraftEntry = {
              ...latest,
              confirmedRevision: res.value.latestRevision,
              serverSyncedValue: res.value.latestDraft,
              serverSyncPending: false,
              serverSyncOffline: false,
              serverSyncError: null,
              conflict: null,
            };
            this.entries = { ...this.entries, [uiKey]: updated };
            this.emit();
            break;
          }

          const conflict: AnswerDraftConflict = {
            localValue: latest.value,
            localUpdatedAtMs: latest.updatedAtMs,
            remoteValue: res.value.latestDraft,
            remoteRevision: res.value.latestRevision,
            remoteUpdatedAtMs: res.value.latestUpdatedAtMs ?? Date.now(),
          };
          this.entries = {
            ...this.entries,
            [uiKey]: {
              ...latest,
              serverSyncPending: false,
              serverSyncOffline: false,
              serverSyncError: null,
              conflict,
            },
          };
          this.emit();

          if (!this.localStorageUnreadable) {
            const conflictEnvelope: LocalAnswerDraftEnvelope = {
              kind: 'slot_answer_draft_v1',
              nodeId: binding.nodeId,
              frozenItemKey: binding.frozenItemKey,
              slotId: binding.slotId,
              value: latest.value,
              confirmedRevision: latest.confirmedRevision,
              dirty: true,
              updatedAtMs: latest.updatedAtMs,
              conflict,
            };
            void this.offlineStore.saveDraft(this.buildStoredRecord(binding, conflictEnvelope)).catch(() => {});
          }
          break;
        }

        this.entries = {
          ...this.entries,
          [uiKey]: {
            ...latest,
            serverSyncPending: false,
            serverSyncError: '草稿同步幂等校验冲突，请重试保存。',
          },
        };
        this.emit();
        break;
      }
    } finally {
      this.syncInFlight.delete(uiKey);
    }
  }

  resolveConflictKeepLocal(nodeId: NodeId, slotId: SlotId): void {
    if (this.disposed) return;
    const uiKey = `${nodeId}:${slotId}`;
    const binding = this.slotBindings.get(uiKey);
    const entry = this.entries[uiKey];
    if (!binding || !entry?.conflict) return;

    const keepVal = entry.conflict.localValue;
    const baseRev = entry.conflict.remoteRevision;
    const now = Date.now();
    const online = this.isOnline();

    this.entries = {
      ...this.entries,
      [uiKey]: {
        ...entry,
        value: keepVal,
        confirmedRevision: baseRev,
        localSavePending: true,
        localSaveError: null,
        serverSyncPending: online,
        serverSyncOffline: !online,
        serverSyncError: null,
        updatedAtMs: now,
        conflict: null,
      },
    };
    this.emit();

    const seq = (this.slotEditSeq.get(uiKey) ?? 0) + 1;
    this.slotEditSeq.set(uiKey, seq);
    this.enqueueLocalPersist(binding, seq, keepVal, now);
  }

  resolveConflictAcceptRemote(nodeId: NodeId, slotId: SlotId): void {
    if (this.disposed) return;
    const uiKey = `${nodeId}:${slotId}`;
    const binding = this.slotBindings.get(uiKey);
    const entry = this.entries[uiKey];
    if (!binding || !entry?.conflict) return;

    const remoteVal = entry.conflict.remoteValue;
    const remoteRev = entry.conflict.remoteRevision;
    const remoteTs = entry.conflict.remoteUpdatedAtMs;

    this.entries = {
      ...this.entries,
      [uiKey]: {
        ...entry,
        value: remoteVal,
        confirmedRevision: remoteRev,
        localSavedValue: remoteVal,
        localSavePending: false,
        localSaveError: null,
        serverSyncedValue: remoteVal,
        serverSyncPending: false,
        serverSyncOffline: false,
        serverSyncError: null,
        updatedAtMs: remoteTs,
        conflict: null,
      },
    };
    this.emit();

    if (!this.localStorageUnreadable) {
      const cleanEnv: LocalAnswerDraftEnvelope = {
        kind: 'slot_answer_draft_v1',
        nodeId: binding.nodeId,
        frozenItemKey: binding.frozenItemKey,
        slotId: binding.slotId,
        value: remoteVal,
        confirmedRevision: remoteRev,
        dirty: false,
        updatedAtMs: remoteTs,
      };
      void this.offlineStore.saveDraft(this.buildStoredRecord(binding, cleanEnv)).catch(() => {});
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abortController.abort();
    for (const timer of this.syncTimers.values()) {
      clearTimeout(timer);
    }
    this.syncTimers.clear();
  }
}
