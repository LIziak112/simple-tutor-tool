/**
 * Incremental O(1) per-key `NodeEvidenceDigestStore` (`F-05` Guard):
 *
 * Subscribes via `inkDraftVault.subscribePermanentInternal` (surviving `inkDraftVault.resetForTest()`
 * while clearing cached digests cleanly on `{ type: 'reset' }`) across all 5 vault lifecycle events:
 * `write`, `idb_ack`, `idb_fault`, `external_tab_update`, and `tombstone_purge`.
 *
 * Keyed by `(storageKey, rawEnvelopeString)` with direct object pass-through (`parsedHint`) for active
 * in-memory writes, eliminating O(M * P) cross-question `JSON.parse`, `repairNoteDoc`, and Zod `safeParse`
 * scans on every pen-up and scalar keystroke.
 */
import { inkDraftVault, type VaultInternalLifecycleEvent } from './ink-vault/ink-draft-vault.js';
import {
  type AnnotationSyncStatus,
  type NativeDraft,
  type PendingInk,
  storedInkSchema,
} from './kernel-annotation-model.js';
import {
  parseStoredScratchpadVersion,
  type ScratchpadDeniedKind,
  type StoredScratchVersion,
} from './scratchpad-doc-repair.js';

const UNSYNCED_SCRATCH_STATUS_FLAGS = new Set([
  'pending',
  'syncing',
  'offline',
  'failed',
  'conflict',
  'denied',
  'denied_access',
  'denied_content',
]);

export interface ScratchpadEvidenceDigest {
  readonly valid: boolean;
  readonly revision: number;
  readonly strokeCount: number;
  readonly mutationId?: string | undefined;
  readonly deniedReason?: ScratchpadDeniedKind | undefined;
  readonly hasUnsyncedStatusFlag: boolean;
  readonly hasContent: boolean;
}

export interface AnnotationEvidenceDigest {
  readonly valid: boolean;
  readonly hasPending: boolean;
  readonly syncStatus?: AnnotationSyncStatus | undefined;
  readonly localSaveFailed: boolean;
  readonly hasConfirmedContent: boolean;
  readonly hasAnyActiveContent: boolean;
}

export type VaultDigestHint =
  | { readonly kind: 'scratchpad_digest'; readonly digest: ScratchpadEvidenceDigest }
  | { readonly kind: 'annotation_digest'; readonly digest: AnnotationEvidenceDigest };

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isVaultDigestHint(val: unknown): val is VaultDigestHint {
  if (!isPlainRecord(val)) return false;
  return (val['kind'] === 'scratchpad_digest' || val['kind'] === 'annotation_digest') && isPlainRecord(val['digest']);
}

function hasLooseActiveStrokes(rawStrokes: unknown): boolean {
  if (!Array.isArray(rawStrokes)) return false;
  return rawStrokes.some(
    (s) =>
      isPlainRecord(s) &&
      s['deleted'] !== true &&
      Array.isArray(s['points']) &&
      s['points'].length > 0,
  );
}

function hasNativeDraftActiveContent(draft: NativeDraft): boolean {
  return draft.strokes.some((s) => !s.deleted) || Boolean(draft.marks && draft.marks.length > 0);
}

export function buildScratchpadDigestFromVersion(version: StoredScratchVersion): ScratchpadEvidenceDigest {
  const strokeCount = version.document.ink.strokes.length;
  const mutationId =
    typeof version.mutationId === 'string' && version.mutationId.trim().length > 0
      ? version.mutationId
      : undefined;
  return {
    valid: true,
    revision: version.revision,
    strokeCount,
    ...(mutationId !== undefined ? { mutationId } : {}),
    ...(version.deniedReason !== undefined ? { deniedReason: version.deniedReason } : {}),
    hasUnsyncedStatusFlag: Boolean(mutationId || version.deniedReason),
    hasContent: strokeCount > 0 || version.revision > 0,
  };
}

export function buildScratchpadVaultHint(version: StoredScratchVersion): VaultDigestHint {
  return {
    kind: 'scratchpad_digest',
    digest: buildScratchpadDigestFromVersion(version),
  };
}

export function buildAnnotationDigestFromState(input: {
  readonly confirmed: NativeDraft;
  readonly pending?: PendingInk | undefined;
  readonly syncStatus?: AnnotationSyncStatus | undefined;
  readonly localSaveFailed?: boolean | undefined;
}): AnnotationEvidenceDigest {
  const hasConfirmedContent = hasNativeDraftActiveContent(input.confirmed);
  const hasPending = input.pending !== undefined;
  const hasPendingContent = input.pending ? hasNativeDraftActiveContent(input.pending.draft) : false;
  return {
    valid: true,
    hasPending,
    ...(input.syncStatus !== undefined ? { syncStatus: input.syncStatus } : {}),
    localSaveFailed: Boolean(input.localSaveFailed),
    hasConfirmedContent,
    hasAnyActiveContent: hasPending ? hasPendingContent : hasConfirmedContent,
  };
}

export function buildAnnotationVaultHint(input: {
  readonly confirmed: NativeDraft;
  readonly pending?: PendingInk | undefined;
  readonly syncStatus?: AnnotationSyncStatus | undefined;
  readonly localSaveFailed?: boolean | undefined;
}): VaultDigestHint {
  return {
    kind: 'annotation_digest',
    digest: buildAnnotationDigestFromState(input),
  };
}

function computeColdScratchpadDigest(raw: string): ScratchpadEvidenceDigest {
  let hasRawUnsyncedFlag = false;
  try {
    const rawObj: unknown = JSON.parse(raw);
    if (!isPlainRecord(rawObj)) {
      return {
        valid: false,
        revision: 0,
        strokeCount: 0,
        hasUnsyncedStatusFlag: true,
        hasContent: false,
      };
    }
    if (
      (typeof rawObj['mutationId'] === 'string' && rawObj['mutationId'].trim().length > 0) ||
      (typeof rawObj['deniedReason'] === 'string' && rawObj['deniedReason'].trim().length > 0) ||
      (typeof rawObj['syncStatus'] === 'string' && UNSYNCED_SCRATCH_STATUS_FLAGS.has(rawObj['syncStatus']))
    ) {
      hasRawUnsyncedFlag = true;
    }
  } catch {
    return {
      valid: false,
      revision: 0,
      strokeCount: 0,
      hasUnsyncedStatusFlag: true,
      hasContent: false,
    };
  }
  const parsed = parseStoredScratchpadVersion(raw);
  if (!parsed) {
    return {
      valid: false,
      revision: 0,
      strokeCount: 0,
      hasUnsyncedStatusFlag: true,
      hasContent: false,
    };
  }
  const base = buildScratchpadDigestFromVersion(parsed.version);
  return hasRawUnsyncedFlag && !base.hasUnsyncedStatusFlag
    ? { ...base, hasUnsyncedStatusFlag: true }
    : base;
}

function computeColdAnnotationDigest(raw: string): AnnotationEvidenceDigest {
  let rawObj: unknown;
  try {
    rawObj = JSON.parse(raw);
  } catch {
    return {
      valid: false,
      hasPending: false,
      localSaveFailed: false,
      hasConfirmedContent: false,
      hasAnyActiveContent: false,
    };
  }
  if (!isPlainRecord(rawObj)) {
    return {
      valid: false,
      hasPending: false,
      localSaveFailed: false,
      hasConfirmedContent: false,
      hasAnyActiveContent: false,
    };
  }
  const localSaveFailed = rawObj['localSaveFailed'] === true;
  const parsed = storedInkSchema.safeParse(rawObj);
  if (parsed.success) {
    return buildAnnotationDigestFromState({
      confirmed: parsed.data.confirmed,
      pending: parsed.data.pending,
      syncStatus: parsed.data.syncStatus,
      localSaveFailed,
    });
  }

  const rawPending = rawObj['pending'];
  const hasPending = rawPending !== undefined && rawPending !== null && rawPending !== false;
  const pendingDraft = isPlainRecord(rawPending) && isPlainRecord(rawPending['draft']) ? rawPending['draft'] : null;
  const confirmedObj = isPlainRecord(rawObj['confirmed']) ? rawObj['confirmed'] : null;
  let hasAnyActiveContent = false;
  if (pendingDraft) {
    hasAnyActiveContent =
      hasLooseActiveStrokes(pendingDraft['strokes']) ||
      (Array.isArray(pendingDraft['marks']) && pendingDraft['marks'].length > 0);
  } else if (confirmedObj) {
    hasAnyActiveContent =
      hasLooseActiveStrokes(confirmedObj['strokes']) ||
      (Array.isArray(confirmedObj['marks']) && confirmedObj['marks'].length > 0);
  } else {
    hasAnyActiveContent =
      hasLooseActiveStrokes(rawObj['strokes']) ||
      (Array.isArray(rawObj['marks']) && rawObj['marks'].length > 0);
  }
  const rawStatus = rawObj['syncStatus'];
  const syncStatus: AnnotationSyncStatus | undefined =
    rawStatus === 'synced' || rawStatus === 'pending' || rawStatus === 'failed' || rawStatus === 'denied'
      ? rawStatus
      : undefined;
  return {
    valid: false,
    hasPending,
    ...(syncStatus !== undefined ? { syncStatus } : {}),
    localSaveFailed,
    hasConfirmedContent: false,
    hasAnyActiveContent,
  };
}

class NodeEvidenceDigestStore {
  private readonly scratchByKey = new Map<string, { readonly rawEnvelope: string; readonly digest: ScratchpadEvidenceDigest }>();
  private readonly annotationByKey = new Map<string, { readonly rawEnvelope: string; readonly digest: AnnotationEvidenceDigest }>();
  private readonly failedKeys = new Set<string>();
  private readonly bumpListeners = new Set<() => void>();

  constructor() {
    inkDraftVault.subscribePermanentInternal((event) => {
      this.handleVaultLifecycleEvent(event);
    });
  }

  private notifyBump(): void {
    for (const fn of [...this.bumpListeners]) {
      fn();
    }
  }

  private handleVaultLifecycleEvent(event: VaultInternalLifecycleEvent): void {
    switch (event.type) {
      case 'write': {
        this.failedKeys.delete(event.key);
        if (event.value === null) {
          this.scratchByKey.delete(event.key);
          this.annotationByKey.delete(event.key);
          return;
        }
        if (isVaultDigestHint(event.parsedHint)) {
          if (event.parsedHint.kind === 'scratchpad_digest') {
            this.scratchByKey.set(event.key, {
              rawEnvelope: event.value,
              digest: event.parsedHint.digest,
            });
            return;
          }
          if (event.parsedHint.kind === 'annotation_digest') {
            this.annotationByKey.set(event.key, {
              rawEnvelope: event.value,
              digest: event.parsedHint.digest,
            });
            return;
          }
        }
        const prevScratch = this.scratchByKey.get(event.key);
        if (prevScratch && prevScratch.rawEnvelope !== event.value) {
          this.scratchByKey.delete(event.key);
        }
        const prevAnn = this.annotationByKey.get(event.key);
        if (prevAnn && prevAnn.rawEnvelope !== event.value) {
          this.annotationByKey.delete(event.key);
        }
        return;
      }
      case 'idb_ack': {
        if (this.failedKeys.delete(event.key)) {
          this.notifyBump();
        }
        return;
      }
      case 'idb_fault': {
        const added = !this.failedKeys.has(event.key);
        this.failedKeys.add(event.key);
        if (added) {
          this.notifyBump();
        }
        return;
      }
      case 'external_tab_update': {
        if (event.key === null) {
          this.scratchByKey.clear();
          this.annotationByKey.clear();
          return;
        }
        if (event.newValue === null) {
          this.scratchByKey.delete(event.key);
          this.annotationByKey.delete(event.key);
          return;
        }
        const prevScratch = this.scratchByKey.get(event.key);
        if (prevScratch && prevScratch.rawEnvelope !== event.newValue) {
          this.scratchByKey.delete(event.key);
        }
        const prevAnn = this.annotationByKey.get(event.key);
        if (prevAnn && prevAnn.rawEnvelope !== event.newValue) {
          this.annotationByKey.delete(event.key);
        }
        return;
      }
      case 'tombstone_purge': {
        for (const key of event.purgedKeys) {
          this.scratchByKey.delete(key);
          this.annotationByKey.delete(key);
          this.failedKeys.delete(key);
        }
        this.notifyBump();
        return;
      }
      case 'reset': {
        this.scratchByKey.clear();
        this.annotationByKey.clear();
        this.failedKeys.clear();
        return;
      }
    }
  }

  onLifecycleBump(listener: () => void): () => void {
    this.bumpListeners.add(listener);
    return () => {
      this.bumpListeners.delete(listener);
    };
  }

  hasFailedVaultKey(key: string): boolean {
    return this.failedKeys.has(key);
  }

  getScratchpadDigest(storageKey: string, rawOverride?: string | undefined): ScratchpadEvidenceDigest | undefined {
    const raw = rawOverride ?? inkDraftVault.readSync(storageKey);
    if (raw === undefined) {
      this.scratchByKey.delete(storageKey);
      return undefined;
    }
    const cached = this.scratchByKey.get(storageKey);
    if (cached && cached.rawEnvelope === raw) {
      return cached.digest;
    }
    const digest = computeColdScratchpadDigest(raw);
    this.scratchByKey.set(storageKey, { rawEnvelope: raw, digest });
    return digest;
  }

  getAnnotationDigest(storageKey: string, rawOverride?: string | undefined): AnnotationEvidenceDigest | undefined {
    const raw = rawOverride ?? inkDraftVault.readSync(storageKey);
    if (raw === undefined) {
      this.annotationByKey.delete(storageKey);
      return undefined;
    }
    const cached = this.annotationByKey.get(storageKey);
    if (cached && cached.rawEnvelope === raw) {
      return cached.digest;
    }
    const digest = computeColdAnnotationDigest(raw);
    this.annotationByKey.set(storageKey, { rawEnvelope: raw, digest });
    return digest;
  }

  resetForTest(): void {
    this.scratchByKey.clear();
    this.annotationByKey.clear();
    this.failedKeys.clear();
  }
}

export const nodeEvidenceDigestStore = new NodeEvidenceDigestStore();
