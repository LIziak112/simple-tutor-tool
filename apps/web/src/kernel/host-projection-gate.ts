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
 * 真实响应使用单调递增的 `view.projectionVersion`；精简测试视图回退分支仅对缺失修订号做零值归一，
 * 且严格只统计不可撤回的交付序号 `del.runSeq`（绝不混入可撤回清空的 `unitVerdicts`）。
 */
export class HostProjectionGate {
  private readonly acceptedByContext = new Map<string, ServerProjectionVersion>();

  private deriveVersion(view: ProjectedView, fallbackAuthEpoch = 1): ServerProjectionVersion {
    if (view.projectionVersion) return view.projectionVersion;
    let maxRunSeq = 0;
    if (view.nodes) {
      for (const node of Object.values(view.nodes)) {
        for (const att of node.attempts ?? []) {
          for (const del of att.deliveries) {
            if (typeof del.runSeq === 'number' && del.runSeq > maxRunSeq) {
              maxRunSeq = del.runSeq;
            }
          }
        }
      }
    }
    return {
      restoreIncarnation: 1,
      runSeq: maxRunSeq,
      policyRevision: view.policyRevision ?? 0,
      deadlineRevision: view.deadlineRevision ?? 0,
      authContextEpoch: fallbackAuthEpoch,
    };
  }

  acceptServerProjection(input: {
    readonly contextKey: ProjectionContextKey;
    readonly view: ProjectedView;
    readonly fallbackAuthEpoch?: number;
  }): { readonly accepted: boolean; readonly version: ServerProjectionVersion; readonly reason: string } {
    const ctxStr = formatProjectionContextKey(input.contextKey);
    const incoming = this.deriveVersion(input.view, input.fallbackAuthEpoch ?? 1);
    const current = this.acceptedByContext.get(ctxStr);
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
