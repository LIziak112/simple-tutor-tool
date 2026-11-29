/**
 * Layer 1 Mandatory Fail-Closed Guard (v2.7 · 19 Atomic Capabilities + Namespace Isolation)
 */
import type {
  ActorContext,
  CompiledSpec,
  ContentItem,
  Guard,
  HostAuthResolver,
  KernelCapability,
  KernelGrant,
  NamespaceId,
  ObservationType,
  Result,
  RunAnchor,
  CohortId,
  ItemId,
} from '@learning-kernel/core';
import { KERNEL_ID_PATTERN } from '@learning-kernel/core';

function unauth<T>(message: string, details?: Readonly<Record<string, unknown>>): Result<T> {
  return {
    ok: false,
    error: {
      code: 'UNAUTHORIZED',
      message,
      retryable: false,
      ...(details !== undefined ? { details } : {}),
    },
  };
}

export class DefaultGuard implements Guard {
  private readonly resolver: HostAuthResolver | undefined;

  constructor(resolver?: HostAuthResolver) {
    this.resolver = resolver;
  }

  async authorize(input: {
    readonly actor: ActorContext;
    readonly required: readonly KernelCapability[];
    readonly verdictLaneCheck?: { readonly action: 'assert' | 'revoke'; readonly lane: string };
    readonly observationTypeCheck?: ObservationType;
    readonly requireAssetDisclosure?: boolean;
    readonly resource: {
      readonly namespaceId: NamespaceId;
      readonly run?: RunAnchor;
      readonly spec?: CompiledSpec;
      readonly cohortId?: CohortId;
      readonly item?: ContentItem;
      readonly referencedItemIds?: readonly ItemId[];
    };
  }): Promise<Result<KernelGrant>> {
    // Fail-closed: missing resolver denies everything
    if (!this.resolver) {
      return unauth('HostAuthResolver is not configured (fail-closed).');
    }

    // Namespace isolation check
    if (!KERNEL_ID_PATTERN.test(input.actor.namespaceId) || !KERNEL_ID_PATTERN.test(input.resource.namespaceId)) {
      return unauth('Invalid namespaceId format.');
    }
    if (input.actor.namespaceId !== input.resource.namespaceId) {
      return unauth('Cross-namespace access denied.', {
        actorNamespace: input.actor.namespaceId,
        resourceNamespace: input.resource.namespaceId,
      });
    }
    if (input.resource.run && input.resource.run.namespaceId !== input.actor.namespaceId) {
      return unauth('Run belongs to a different namespace.');
    }

    let grant: KernelGrant;
    try {
      grant = await this.resolver.resolveGrant({
        actor: input.actor,
        resource: {
          namespaceId: input.resource.namespaceId,
          ...(input.resource.run ? { runId: input.resource.run.runId, learnerId: input.resource.run.learnerId } : {}),
          ...(input.actor.learnerId && !input.resource.run ? { learnerId: input.actor.learnerId } : {}),
          ...(input.resource.spec ? { specId: input.resource.spec.specId } : {}),
          ...(input.resource.cohortId ? { cohortId: input.resource.cohortId } : {}),
          ...(input.resource.item
            ? {
                itemId: input.resource.item.itemId,
                itemOwnerId: input.resource.item.ownerPrincipalId,
                itemVisibility: input.resource.item.visibility,
              }
            : {}),
          ...(input.resource.referencedItemIds ? { referencedItemIds: input.resource.referencedItemIds } : {}),
        },
      });
    } catch {
      return unauth('HostAuthResolver failed (fail-closed).');
    }

    if (!grant || !(grant.capabilities instanceof Set)) {
      return unauth('HostAuthResolver returned invalid KernelGrant (fail-closed).');
    }

    // Required capabilities check
    for (const cap of input.required) {
      if (!grant.capabilities.has(cap)) {
        return unauth(`Missing required capability: ${cap}`, { missingCapability: cap });
      }
    }

    // Outbox namespace check
    if (input.required.includes('read:outbox')) {
      const allowedNs = grant.readableNamespaces ?? [];
      if (!allowedNs.includes(input.resource.namespaceId)) {
        return unauth(`Namespace "${input.resource.namespaceId}" is not in grant.readableNamespaces.`);
      }
    }

    // Verdict lane whitelist check
    if (input.verdictLaneCheck) {
      const { action, lane } = input.verdictLaneCheck;
      const allowedLanes = action === 'assert' ? grant.assertableVerdictLanes : grant.revocableVerdictLanes;
      if (!allowedLanes || !allowedLanes.includes(lane)) {
        return unauth(`Lane "${lane}" not permitted for verdict:${action}.`, { action, lane });
      }
    }

    // Observation type whitelist check
    if (input.observationTypeCheck && grant.allowedObservationTypes) {
      if (!grant.allowedObservationTypes.includes(input.observationTypeCheck)) {
        return unauth(`ObservationType "${input.observationTypeCheck}" not permitted.`);
      }
    }

    // Asset disclosure authorization check
    if (input.requireAssetDisclosure && !grant.allowAssetDisclosure) {
      return unauth('Asset disclosure not permitted by KernelGrant.');
    }

    return { ok: true, value: grant };
  }
}
