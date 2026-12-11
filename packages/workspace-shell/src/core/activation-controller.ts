import type { NamespaceId, PrincipalId, RunId, ServerProjectionVersion } from '@learning-kernel/core';
import { nextLeaseEpoch, type LeaseEpoch, type ScopeKey } from './brands.js';

export interface ProjectionContextKey {
  readonly namespaceId: NamespaceId;
  readonly runId: RunId;
  readonly principalId: PrincipalId;
}

export function formatProjectionContextKey(key: ProjectionContextKey): string {
  return `${key.namespaceId}|${key.runId}|${key.principalId}`;
}

/**
 * Total ordering helper for deterministic sorting/tie-breaking across projection versions.
 * Note: acceptance gating within the same `(restoreIncarnation, authContextEpoch)` MUST use
 * `isComponentWiseMonotonicRevision` (`evaluateProjectionAcceptance`) so independent advances
 * in `runSeq`, `policyRevision`, or `deadlineRevision` never roll back another dimension.
 */
export function compareServerProjectionVersion(a: ServerProjectionVersion, b: ServerProjectionVersion): number {
  if (a.restoreIncarnation !== b.restoreIncarnation) return a.restoreIncarnation - b.restoreIncarnation;
  if (a.authContextEpoch !== b.authContextEpoch) return a.authContextEpoch - b.authContextEpoch;
  if (a.runSeq !== b.runSeq) return a.runSeq - b.runSeq;
  if (a.policyRevision !== b.policyRevision) return a.policyRevision - b.policyRevision;
  return a.deadlineRevision - b.deadlineRevision;
}

export function isComponentWiseMonotonicRevision(
  current: Pick<ServerProjectionVersion, 'runSeq' | 'policyRevision' | 'deadlineRevision'>,
  incoming: Pick<ServerProjectionVersion, 'runSeq' | 'policyRevision' | 'deadlineRevision'>,
): boolean {
  return (
    incoming.runSeq >= current.runSeq &&
    incoming.policyRevision >= current.policyRevision &&
    incoming.deadlineRevision >= current.deadlineRevision
  );
}

export type ProjectionAcceptanceDecision =
  | { readonly accept: true; readonly reason: 'initial' | 'newer_incarnation' | 'newer_auth_context' | 'newer_revision' }
  | { readonly accept: false; readonly reason: 'stale_incarnation' | 'stale_auth_context' | 'stale_revision' };

export function evaluateProjectionAcceptance(
  current: ServerProjectionVersion | undefined,
  incoming: ServerProjectionVersion
): ProjectionAcceptanceDecision {
  if (!current) return { accept: true, reason: 'initial' };
  if (incoming.restoreIncarnation > current.restoreIncarnation) {
    return { accept: true, reason: 'newer_incarnation' };
  }
  if (incoming.restoreIncarnation < current.restoreIncarnation) {
    return { accept: false, reason: 'stale_incarnation' };
  }
  if (incoming.authContextEpoch > current.authContextEpoch) {
    return { accept: true, reason: 'newer_auth_context' };
  }
  if (incoming.authContextEpoch < current.authContextEpoch) {
    return { accept: false, reason: 'stale_auth_context' };
  }
  if (isComponentWiseMonotonicRevision(current, incoming)) {
    return { accept: true, reason: 'newer_revision' };
  }
  return { accept: false, reason: 'stale_revision' };
}

export interface GroupOwner {
  readonly scopeKey: ScopeKey;
  readonly toolId: string;
}

export interface ActivationState {
  readonly activeScope: ScopeKey;
  readonly ownerByGroup: Readonly<Record<string, GroupOwner | undefined>>;
  readonly leaseEpochByScope: Readonly<Record<string, LeaseEpoch>>;
  readonly freezingTokenByScope: Readonly<Record<string, LeaseEpoch | undefined>>;
  readonly deliveryLockedByScope: Readonly<Record<string, boolean>>;
  readonly activeContextByScope?: Readonly<Record<string, string | undefined>>;
  readonly projectionVersionByContext: Readonly<Record<string, ServerProjectionVersion>>;
}

export type ActivationAction =
  | { readonly kind: 'switch_scope'; readonly nextScope: ScopeKey }
  | { readonly kind: 'claim_group'; readonly group: string; readonly scopeKey: ScopeKey; readonly toolId: string }
  | { readonly kind: 'release_group'; readonly group: string; readonly scopeKey: ScopeKey; readonly toolId: string }
  | { readonly kind: 'begin_commit_freeze'; readonly scopeKey: ScopeKey }
  | { readonly kind: 'finish_commit_freeze'; readonly scopeKey: ScopeKey; readonly tokenEpoch: LeaseEpoch }
  | {
      readonly kind: 'sync_server_projection';
      readonly scopeKey: ScopeKey;
      readonly contextKey: ProjectionContextKey;
      readonly projectionVersion: ServerProjectionVersion;
      readonly deliveryAllowed: boolean;
    };

export function reduceActivation(state: ActivationState, action: ActivationAction): ActivationState {
  const bumpMap = (
    map: Readonly<Record<string, LeaseEpoch>>,
    scope: ScopeKey
  ): { readonly nextMap: Readonly<Record<string, LeaseEpoch>>; readonly nextEpoch: LeaseEpoch } => {
    const nextEpoch = nextLeaseEpoch(map[scope]);
    return { nextMap: { ...map, [scope]: nextEpoch }, nextEpoch };
  };

  switch (action.kind) {
    case 'switch_scope': {
      if (action.nextScope === state.activeScope) return state;
      const { nextMap } = bumpMap(state.leaseEpochByScope, state.activeScope);
      return { ...state, activeScope: action.nextScope, leaseEpochByScope: nextMap };
    }
    case 'claim_group': {
      const prev = state.ownerByGroup[action.group];
      if (prev && prev.scopeKey === action.scopeKey && prev.toolId === action.toolId) return state;
      let nextMap = state.leaseEpochByScope;
      if (prev) {
        nextMap = bumpMap(nextMap, prev.scopeKey).nextMap;
      }
      if (!prev || prev.scopeKey !== state.activeScope) {
        nextMap = bumpMap(nextMap, state.activeScope).nextMap;
      }
      return {
        ...state,
        ownerByGroup: { ...state.ownerByGroup, [action.group]: { scopeKey: action.scopeKey, toolId: action.toolId } },
        leaseEpochByScope: nextMap,
      };
    }
    case 'release_group': {
      const prev = state.ownerByGroup[action.group];
      if (!prev || prev.scopeKey !== action.scopeKey || prev.toolId !== action.toolId) return state;
      const { nextMap } = bumpMap(state.leaseEpochByScope, action.scopeKey);
      const nextOwners = { ...state.ownerByGroup };
      delete nextOwners[action.group];
      return { ...state, ownerByGroup: nextOwners, leaseEpochByScope: nextMap };
    }
    case 'begin_commit_freeze': {
      if (state.deliveryLockedByScope[action.scopeKey] === true) return state;
      if (state.freezingTokenByScope[action.scopeKey] !== undefined) return state;
      const { nextMap, nextEpoch } = bumpMap(state.leaseEpochByScope, action.scopeKey);
      return {
        ...state,
        leaseEpochByScope: nextMap,
        freezingTokenByScope: { ...state.freezingTokenByScope, [action.scopeKey]: nextEpoch },
      };
    }
    case 'finish_commit_freeze': {
      if (state.freezingTokenByScope[action.scopeKey] !== action.tokenEpoch) return state;
      const nextFreezing = { ...state.freezingTokenByScope };
      delete nextFreezing[action.scopeKey];
      return { ...state, freezingTokenByScope: nextFreezing };
    }
    case 'sync_server_projection': {
      const ctxStr = formatProjectionContextKey(action.contextKey);
      const boundCtx = state.activeContextByScope?.[action.scopeKey];
      if (boundCtx !== undefined && boundCtx !== ctxStr) {
        return state;
      }
      const curVer = state.projectionVersionByContext[ctxStr];
      const decision = evaluateProjectionAcceptance(curVer, action.projectionVersion);
      if (!decision.accept) return state;

      const nextLocked = !action.deliveryAllowed;
      const wasLocked = state.deliveryLockedByScope[action.scopeKey] === true;
      const leaseUpdate = nextLocked && !wasLocked ? bumpMap(state.leaseEpochByScope, action.scopeKey).nextMap : state.leaseEpochByScope;
      return {
        ...state,
        leaseEpochByScope: leaseUpdate,
        deliveryLockedByScope: { ...state.deliveryLockedByScope, [action.scopeKey]: nextLocked },
        activeContextByScope: { ...(state.activeContextByScope ?? {}), [action.scopeKey]: ctxStr },
        projectionVersionByContext: { ...state.projectionVersionByContext, [ctxStr]: action.projectionVersion },
      };
    }
  }
}

export function isFreezeTokenValidForCommit(input: {
  readonly state: ActivationState;
  readonly scopeKey: ScopeKey;
  readonly tokenEpoch: LeaseEpoch;
}): boolean {
  return (
    input.state.freezingTokenByScope[input.scopeKey] === input.tokenEpoch &&
    input.state.leaseEpochByScope[input.scopeKey] === input.tokenEpoch &&
    input.state.deliveryLockedByScope[input.scopeKey] !== true
  );
}
