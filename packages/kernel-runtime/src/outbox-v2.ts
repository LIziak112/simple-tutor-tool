import type {
  ActorOpaqueId,
  Fact,
  NamespaceId,
  OutboxEntry,
  OutboxEnvelopeV2,
  RunId,
} from '@learning-kernel/core';

export interface OutboxV1UpgradeResult {
  readonly upgraded: readonly OutboxEnvelopeV2[];
  readonly quarantined: readonly { readonly cursor: string; readonly reason: string; readonly raw: OutboxEntry }[];
}

export interface RunContextLookup {
  (runId: RunId):
    | {
        readonly learnerOpaqueId: ActorOpaqueId;
        readonly authorityErasureSeq: number;
        readonly specId: string;
        readonly specVersion: string;
      }
    | undefined;
}

/**
 * CCR-004: Strictly validates the 4 exact branches of OutboxEnvelopeV2.
 * Ensures authorityErasureSeq (run_erased) and erasedThroughSeq (learner_erased) are never conflated.
 */
export function isValidOutboxEnvelopeV2(raw: unknown): raw is OutboxEnvelopeV2 {
  if (typeof raw !== 'object' || raw === null) return false;
  const r = raw as Record<string, unknown>;
  if (
    r['outboxVersion'] !== 2 ||
    typeof r['cursor'] !== 'string' ||
    typeof r['namespaceId'] !== 'string' ||
    typeof r['recordedAt'] !== 'string'
  ) {
    return false;
  }
  switch (r['kind']) {
    case 'fact': {
      const ctx = r['runContext'] as Record<string, unknown> | undefined;
      const fact = r['fact'] as Record<string, unknown> | undefined;
      return Boolean(
        ctx &&
          typeof ctx['runId'] === 'string' &&
          typeof ctx['learnerOpaqueId'] === 'string' &&
          typeof ctx['authorityErasureSeq'] === 'number' && Number.isInteger(ctx['authorityErasureSeq']) && (ctx['authorityErasureSeq'] as number) >= 0 &&
          typeof ctx['specId'] === 'string' &&
          typeof ctx['specVersion'] === 'string' &&
          fact &&
          typeof fact['factId'] === 'string' &&
          typeof fact['kind'] === 'string'
      );
    }
    case 'run_erased':
      return (
        typeof r['runId'] === 'string' &&
        typeof r['learnerOpaqueId'] === 'string' &&
        typeof r['authorityErasureSeq'] === 'number' && Number.isInteger(r['authorityErasureSeq']) && (r['authorityErasureSeq'] as number) >= 0 &&
        r['erasedThroughSeq'] === undefined &&
        r['affectedRunIds'] === undefined
      );
    case 'learner_erased':
      return (
        typeof r['learnerOpaqueId'] === 'string' &&
        typeof r['erasedThroughSeq'] === 'number' && Number.isInteger(r['erasedThroughSeq']) && (r['erasedThroughSeq'] as number) >= 0 &&
        Array.isArray(r['affectedRunIds']) && (r['affectedRunIds'] as unknown[]).every((id) => typeof id === 'string' && id.length > 0) &&
        r['authorityErasureSeq'] === undefined
      );
    case 'actor_tombstoned':
      return typeof r['actorOpaqueId'] === 'string';
    default:
      return false;
  }
}

/**
 * Upgrades legacy v1 OutboxEntry items ONLY when provenance is provable;
 * unprovable entries are quarantined for reconciliation (NEVER stamped with current incarnation).
 */
export function upgradeOutboxV1ToV2(
  entries: readonly OutboxEntry[],
  lookupRunContext: RunContextLookup
): OutboxV1UpgradeResult {
  const upgraded: OutboxEnvelopeV2[] = [];
  const quarantined: { readonly cursor: string; readonly reason: string; readonly raw: OutboxEntry }[] = [];

  for (const entry of entries) {
    if (entry.kind === 'fact') {
      const ctx = lookupRunContext(entry.fact.runId);
      if (!ctx) {
        quarantined.push({
          cursor: entry.cursor,
          reason: 'UNPROVABLE_RUN_CONTEXT',
          raw: entry,
        });
        continue;
      }
      upgraded.push({
        outboxVersion: 2,
        cursor: entry.cursor,
        namespaceId: entry.namespaceId,
        recordedAt: entry.recordedAt,
        kind: 'fact',
        runContext: {
          runId: entry.fact.runId,
          learnerOpaqueId: ctx.learnerOpaqueId,
          authorityErasureSeq: ctx.authorityErasureSeq,
          specId: ctx.specId,
          specVersion: ctx.specVersion,
        },
        fact: entry.fact,
      });
    } else if (entry.event.eventType === 'actor_tombstoned') {
      upgraded.push({
        outboxVersion: 2,
        cursor: entry.cursor,
        namespaceId: entry.namespaceId,
        recordedAt: entry.recordedAt,
        kind: 'actor_tombstoned',
        actorOpaqueId: entry.event.actorOpaqueId,
      });
    } else {
      // Legacy run_erased / learner_erased lack authorityErasureSeq / erasedThroughSeq — quarantine!
      quarantined.push({
        cursor: entry.cursor,
        reason: 'LEGACY_LIFECYCLE_LACKS_AUTHORITY_SEQ',
        raw: entry,
      });
    }
  }

  return { upgraded, quarantined };
}

export function buildFactOutboxEnvelopeV2(input: {
  readonly cursor: string;
  readonly namespaceId: NamespaceId;
  readonly recordedAt: string;
  readonly runId: RunId;
  readonly learnerOpaqueId: ActorOpaqueId;
  readonly authorityErasureSeq: number;
  readonly specId: string;
  readonly specVersion: string;
  readonly fact: Fact;
}): OutboxEnvelopeV2 {
  return {
    outboxVersion: 2,
    cursor: input.cursor,
    namespaceId: input.namespaceId,
    recordedAt: input.recordedAt,
    kind: 'fact',
    runContext: {
      runId: input.runId,
      learnerOpaqueId: input.learnerOpaqueId,
      authorityErasureSeq: input.authorityErasureSeq,
      specId: input.specId,
      specVersion: input.specVersion,
    },
    fact: input.fact,
  };
}
