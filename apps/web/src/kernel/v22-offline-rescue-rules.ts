/**
 * Pure Domain Classification, Tombstone Anti-Resurrection & Key Parsing Rules
 * for `v2.2` Offline Ink Rescue (`P1-1` / `G5` Protocol ⑧).
 *
 * Pure module: zero IndexedDB, DOM, or Web Storage side effects.
 */
import { z } from 'zod';
import {
  appliesOfflineTombstone,
  type DraftScopeMeta,
  extractVaultKeyScopeInfo,
} from './indexeddb-offline-adapter';

export const PREFIX_FORMAL = 'ownclass:formal-answer:v1:';
export const PREFIX_FORMAL_HEIGHT = 'ownclass:formal-ink-height:v1:';
export const PREFIX_CORRECTION = 'ownclass:correction-pad:v1:';
export const PREFIX_SCRATCH = 'ownclass:scratchpad:v1:';
export const PREFIX_QUESTION_INK = 'ownclass:question-ink:v1:';

export type RescueVaultCategory =
  | 'draft_store'
  | 'formal_answer'
  | 'formal_ink_height'
  | 'scratchpad'
  | 'question_ink'
  | 'correction_pad';

export type RescueDisposition =
  | 'syncable'
  | 'local_only_export'
  | 'companion_height'
  | 'quarantined_tombstoned'
  | 'skipped_foreign_owner'
  | 'skipped_invalidated';

export interface ActiveV22PrincipalContext {
  readonly principalId: string;
  readonly spaceId: string;
  readonly legacyAccountIds: readonly string[];
  readonly legacyOpaqueIds: readonly string[];
  readonly allowedNamespaceIds?: readonly string[] | undefined;
}

export interface ServerAuthorityTombstoneHint {
  readonly erasedRunIds?: readonly string[] | undefined;
  readonly erasedSubjects?: ReadonlyArray<{
    readonly learnerOpaqueId: string;
    readonly erasedThroughSeq: number;
  }> | undefined;
}

export interface RescuedOfflineItem {
  readonly itemId: string;
  readonly sourceStore: 'drafts' | 'ink_vault_kv';
  readonly sourceKey: string;
  readonly category: RescueVaultCategory;
  readonly disposition: RescueDisposition;
  readonly syncAllowed: boolean;
  readonly runId: string | null;
  readonly nodeOrSlotKey: string | null;
  readonly namespaceId: string | null;
  readonly legacyOwnerId: string | null;
  readonly payload: unknown;
  readonly payloadSha256: string;
  readonly sharedBaseImageId?: string | undefined;
  readonly baseImageData?: unknown;
  readonly baseImageSha256?: string | undefined;
  readonly missingBaseImage?: boolean | undefined;
  readonly formalLogicalHeight?: number | undefined;
  readonly quarantineReason?: string | undefined;
}

export interface V22OfflineRescueReport {
  readonly legacyDbFound: boolean;
  readonly principalId: string;
  readonly hydratedRunTombstones: readonly string[];
  readonly hydratedSubjectTombstones: ReadonlyArray<{
    readonly learnerOpaqueId: string;
    readonly erasedThroughSeq: number;
  }>;
  readonly items: readonly RescuedOfflineItem[];
  readonly syncableItems: readonly RescuedOfflineItem[];
  readonly localOnlyItems: readonly RescuedOfflineItem[];
  readonly tombstonedCount: number;
  readonly foreignOwnerCount: number;
}

export interface RescuedDraftUploadPayload {
  readonly idempotencyNonce: string;
  readonly runId: string;
  readonly nodeOrSlotKey: string;
  readonly category: Exclude<RescueVaultCategory, 'correction_pad' | 'formal_ink_height'>;
  readonly payload: unknown;
  readonly baseImageData?: unknown;
  readonly baseImageSha256?: string | undefined;
  readonly formalLogicalHeight?: number | undefined;
}

export const tombstoneRowSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('run_erased'), runId: z.string().min(1) }),
  z.object({
    kind: z.literal('subject_erased'),
    learnerOpaqueId: z.string().min(1),
    erasedThroughSeq: z.number().int().nonnegative(),
  }),
]);

function canonicalizeToBytes(value: unknown): Uint8Array {
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (
    value instanceof ArrayBuffer ||
    Object.prototype.toString.call(value) === '[object ArrayBuffer]'
  ) {
    return new Uint8Array(value as ArrayBuffer);
  }
  return new TextEncoder().encode(JSON.stringify(value ?? null));
}

export async function computeWebSha256Hex(value: unknown): Promise<string> {
  const bytes = canonicalizeToBytes(value);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
  let out = '';
  for (const byte of new Uint8Array(digest)) {
    out += byte.toString(16).padStart(2, '0');
  }
  return out;
}

export interface ParsedVaultDetails {
  readonly category: Exclude<RescueVaultCategory, 'draft_store'> | null;
  readonly isInvalidated: boolean;
  readonly namespaceId: string | null;
  readonly accountId: string | null;
  readonly runId: string | null;
  readonly nodeOrSlotKey: string | null;
  readonly hasStructuredRealRunTuple: boolean;
}

function tryJsonTupleStringAt(rawJson: string, idx: number, expectedLen?: number): string | null {
  try {
    const tuple: unknown = JSON.parse(rawJson);
    if (!Array.isArray(tuple)) return null;
    if (expectedLen !== undefined && tuple.length !== expectedLen) return null;
    return typeof tuple[idx] === 'string' ? tuple[idx]! : null;
  } catch {
    return null;
  }
}

export function parseVaultEntryDetails(key: string): ParsedVaultDetails {
  const info = extractVaultKeyScopeInfo(key);
  const base = {
    namespaceId: info.namespaceId ?? null,
    accountId: info.accountId ?? null,
    runId: info.runId ?? null,
    hasStructuredRealRunTuple: info.hasStructuredRealRunTuple,
  };
  if (key.startsWith(PREFIX_FORMAL)) {
    const isInvalidated = key.endsWith(':invalidated');
    const suffix = isInvalidated
      ? key.slice(PREFIX_FORMAL.length, -':invalidated'.length)
      : key.slice(PREFIX_FORMAL.length);
    return {
      ...base,
      category: 'formal_answer',
      isInvalidated,
      nodeOrSlotKey: tryJsonTupleStringAt(suffix, 2),
    };
  }
  if (key.startsWith(PREFIX_FORMAL_HEIGHT)) {
    const suffix = key.slice(PREFIX_FORMAL_HEIGHT.length);
    const nodeOrSlotKey = suffix.startsWith('[')
      ? tryJsonTupleStringAt(suffix, 1)
      : suffix.length > 0
        ? suffix
        : null;
    return { ...base, category: 'formal_ink_height', isInvalidated: false, nodeOrSlotKey };
  }
  if (key.startsWith(PREFIX_SCRATCH)) {
    return {
      ...base,
      category: 'scratchpad',
      isInvalidated: false,
      nodeOrSlotKey: tryJsonTupleStringAt(key.slice(PREFIX_SCRATCH.length), 1),
    };
  }
  if (key.startsWith(PREFIX_QUESTION_INK)) {
    return {
      ...base,
      category: 'question_ink',
      isInvalidated: false,
      nodeOrSlotKey: tryJsonTupleStringAt(key.slice(PREFIX_QUESTION_INK.length), 2),
    };
  }
  if (key.startsWith(PREFIX_CORRECTION)) {
    return {
      ...base,
      category: 'correction_pad',
      isInvalidated: false,
      nodeOrSlotKey: tryJsonTupleStringAt(key.slice(PREFIX_CORRECTION.length), 3, 4),
    };
  }
  return {
    category: null,
    isInvalidated: false,
    namespaceId: null,
    accountId: null,
    runId: null,
    nodeOrSlotKey: null,
    hasStructuredRealRunTuple: false,
  };
}

export function parseDraftScopeKeyNode(scopeKey: string): {
  readonly namespaceId: string | null;
  readonly accountId: string | null;
  readonly runId: string | null;
  readonly nodeOrSlotKey: string | null;
} {
  const tryParseFivePrefix = (jsonCandidate: string, fallbackNode: string) => {
    try {
      const parsed: unknown = JSON.parse(jsonCandidate);
      if (Array.isArray(parsed) && parsed.length >= 4) {
        return {
          namespaceId: typeof parsed[0] === 'string' ? parsed[0] : null,
          accountId: typeof parsed[1] === 'string' ? parsed[1] : null,
          runId: typeof parsed[3] === 'string' ? parsed[3] : null,
          nodeOrSlotKey: typeof parsed[4] === 'string' ? parsed[4] : fallbackNode,
        };
      }
    } catch {
      // Fall back below
    }
    return null;
  };

  if (scopeKey.startsWith('[')) {
    const direct = tryParseFivePrefix(scopeKey, scopeKey);
    if (direct) return direct;
    const colonIdx = scopeKey.lastIndexOf(':');
    if (colonIdx > 0) {
      const compound = tryParseFivePrefix(
        scopeKey.slice(0, colonIdx),
        scopeKey.slice(colonIdx + 1) || scopeKey,
      );
      if (compound) return compound;
    }
  }
  const parts = scopeKey.split(':');
  return {
    namespaceId: null,
    accountId: null,
    runId: parts.length >= 2 ? (parts[0] ?? null) : null,
    nodeOrSlotKey: parts.length >= 2 ? parts.slice(1).join(':') : scopeKey,
  };
}

export function evaluateTombstoneHit(params: {
  readonly rawKey: string;
  readonly runId: string | null;
  readonly meta: DraftScopeMeta | undefined;
  readonly hasStructuredRealRunTuple: boolean;
  readonly runTombstones: ReadonlySet<string>;
  readonly subjectTombstones: ReadonlyMap<string, number>;
}): string | null {
  const effectiveRun = params.meta?.runId ?? params.runId;
  if (effectiveRun && params.runTombstones.has(effectiveRun)) {
    return `run_erased:${effectiveRun}`;
  }
  if (!effectiveRun) {
    for (const runId of params.runTombstones) {
      if (
        params.rawKey.includes(JSON.stringify(runId)) ||
        params.rawKey.includes(`:${runId}:`) ||
        params.rawKey.endsWith(`:${runId}`)
      ) {
        return 'run_erased:key_match';
      }
    }
  }
  if (params.subjectTombstones.size > 0) {
    if (params.meta) {
      const erasedSeq = params.subjectTombstones.get(params.meta.learnerOpaqueId);
      if (
        erasedSeq !== undefined &&
        appliesOfflineTombstone(
          {
            kind: 'subject_erased',
            learnerOpaqueId: params.meta.learnerOpaqueId,
            erasedThroughSeq: erasedSeq,
          },
          params.meta,
        )
      ) {
        return `subject_erased:${params.meta.learnerOpaqueId}@${erasedSeq}`;
      }
      return null;
    }
    if (params.hasStructuredRealRunTuple) {
      return 'subject_erased:missing_meta_fail_closed';
    }
  }
  return null;
}

export function belongsToActivePrincipal(params: {
  readonly active: ActiveV22PrincipalContext;
  readonly meta: DraftScopeMeta | undefined;
  readonly accountId: string | null;
  readonly namespaceId: string | null;
}): boolean {
  if (
    params.active.allowedNamespaceIds &&
    params.namespaceId &&
    !params.active.allowedNamespaceIds.includes(params.namespaceId)
  ) {
    return false;
  }
  const ownedAccounts = new Set([
    params.active.principalId,
    ...params.active.legacyAccountIds,
  ]);
  const ownedOpaques = new Set(params.active.legacyOpaqueIds);
  const metaMatches =
    params.meta !== undefined &&
    (ownedOpaques.has(params.meta.learnerOpaqueId) ||
      ownedAccounts.has(params.meta.learnerOpaqueId));
  const accountMatches =
    params.accountId !== null && ownedAccounts.has(params.accountId);

  if (params.meta !== undefined && params.accountId !== null) {
    return metaMatches && accountMatches;
  }
  if (params.meta !== undefined) return metaMatches;
  if (params.accountId !== null) return accountMatches;
  return false;
}
