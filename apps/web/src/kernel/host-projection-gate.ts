import type {
  NamespaceId,
  PrincipalId,
  ProjectedView,
  RunId,
  ServerProjectionVersion,
} from '@learning-kernel/core';
import {
  evaluateProjectionAcceptance,
  formatProjectionContextKey,
  type ProjectionContextKey,
} from '@ownclass/workspace-shell/core';

/**
 * 前端接收服务端 ProjectedView 更新的统一单调投影门卫（覆盖学生做题台与教师批改台）。
 * - 真实响应使用单调递增的 `view.projectionVersion`（按 `runSeq` / `policyRevision` / `deadlineRevision` 分量单调比较）；
 * - 精简/摘要视图（如缺失 `projectionVersion` 且省略 `nodes` 的放榜摘要快照）在不降低已确认分量的前提下沿用当前未携带维度的基线，
 *   确保单纯 `policyRevision` 增长（如放榜）或单纯 `runSeq` 增长均不会被误拒，且绝不混入可撤回清空的 `unitVerdicts`。
 */
export class HostProjectionGate {
  private readonly acceptedByContext = new Map<string, ServerProjectionVersion>();

  private deriveVersion(
    view: ProjectedView,
    current: ServerProjectionVersion | undefined,
    fallbackAuthEpoch = 1,
  ): ServerProjectionVersion {
    if (view.projectionVersion) return view.projectionVersion;
    const sameEpoch =
      current !== undefined &&
      current.restoreIncarnation === 1 &&
      current.authContextEpoch === fallbackAuthEpoch;

    let derivedRunSeq = sameEpoch ? current.runSeq : 0;
    if (view.nodes !== undefined) {
      const nodeEntries = Object.values(view.nodes);
      let maxRunSeq = 0;
      for (const node of nodeEntries) {
        for (const att of node.attempts ?? []) {
          for (const del of att.deliveries) {
            if (typeof del.runSeq === 'number' && del.runSeq > maxRunSeq) {
              maxRunSeq = del.runSeq;
            }
          }
        }
      }
      // Empty `nodes: {}` on a completed summary-only payload preserves prior runSeq instead of regressing to 0.
      derivedRunSeq =
        nodeEntries.length === 0 && view.runCompleted === true && sameEpoch
          ? Math.max(current.runSeq, maxRunSeq)
          : maxRunSeq;
    }

    return {
      restoreIncarnation: 1,
      runSeq: derivedRunSeq,
      policyRevision: view.policyRevision ?? (sameEpoch ? current.policyRevision : 0),
      deadlineRevision: view.deadlineRevision ?? (sameEpoch ? current.deadlineRevision : 0),
      authContextEpoch: fallbackAuthEpoch,
    };
  }

  acceptServerProjection(input: {
    readonly contextKey: ProjectionContextKey;
    readonly view: ProjectedView;
    readonly fallbackAuthEpoch?: number;
  }): { readonly accepted: boolean; readonly version: ServerProjectionVersion; readonly reason: string } {
    const ctxStr = formatProjectionContextKey(input.contextKey);
    const current = this.acceptedByContext.get(ctxStr);
    const incoming = this.deriveVersion(input.view, current, input.fallbackAuthEpoch ?? 1);
    const decision = evaluateProjectionAcceptance(current, incoming);
    if (!decision.accept) {
      return { accepted: false, version: incoming, reason: decision.reason };
    }
    this.acceptedByContext.set(ctxStr, incoming);
    return { accepted: true, version: incoming, reason: decision.reason };
  }

  resetForContext(contextKey: ProjectionContextKey): void {
    this.acceptedByContext.delete(formatProjectionContextKey(contextKey));
  }

  resetAll(): void {
    this.acceptedByContext.clear();
  }
}

export function makeHostProjectionContext(input: {
  readonly runId: RunId;
  readonly namespaceId?: NamespaceId;
  readonly principalId?: PrincipalId;
}): ProjectionContextKey {
  return {
    namespaceId: input.namespaceId ?? ('default' as NamespaceId),
    runId: input.runId,
    principalId: input.principalId ?? ('current_actor' as PrincipalId),
  };
}

export function deriveComparableVersion(view: ProjectedView): ServerProjectionVersion {
  if (view.projectionVersion) return view.projectionVersion;
  let maxRunSeq = 0;
  for (const node of Object.values(view.nodes ?? {})) {
    for (const att of node.attempts ?? []) {
      for (const del of att.deliveries) {
        if (typeof del.runSeq === 'number' && del.runSeq > maxRunSeq) maxRunSeq = del.runSeq;
      }
    }
  }
  return {
    restoreIncarnation: 1,
    authContextEpoch: 1,
    runSeq: maxRunSeq,
    policyRevision: view.policyRevision ?? 0,
    deadlineRevision: view.deadlineRevision ?? 0,
  };
}

export function isSameProjectionVersion(a: ProjectedView, b: ProjectedView): boolean {
  const va = deriveComparableVersion(a);
  const vb = deriveComparableVersion(b);
  return (
    va.restoreIncarnation === vb.restoreIncarnation &&
    va.authContextEpoch === vb.authContextEpoch &&
    va.runSeq === vb.runSeq &&
    va.policyRevision === vb.policyRevision &&
    va.deadlineRevision === vb.deadlineRevision
  );
}
