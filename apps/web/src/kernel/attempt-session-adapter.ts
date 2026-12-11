import type { ProjectedView } from '@learning-kernel/core';

export type AttemptSubmitTrigger = 'manual' | 'auto_deadline';

export interface AttemptPostFlushInspection {
  readonly unansweredQuestionNos: readonly number[];
  readonly flaggedQuestionNos: readonly number[];
}

export interface KernelWorkspaceDraftBridge {
  readonly runId?: string | undefined;
  readonly hasUnsubmittedDraftChanges: boolean;
  readonly canSatisfyAllRequiredOnFlush: boolean;
  readonly drainVaultWrites?: (() => Promise<void>) | undefined;
  readonly flushAllDrafts?: (() => Promise<boolean>) | undefined;
  readonly flushUnsubmittedDrafts: () => Promise<boolean>;
  readonly inspectPostFlushState?: (() => AttemptPostFlushInspection) | undefined;
  readonly sealBlankNodes?: (() => Promise<boolean>) | undefined;
}

export interface AttemptSubmitCommitOutcome {
  readonly submittedAt?: string | null | undefined;
  readonly latestView?: ProjectedView | undefined;
}

/**
 * 双门户（`/s` 学生端 + `/p` 个人端）5 条做题路径统一交卷会话适配器契约：
 * - 调用方仅声明宿主级的 `commitSubmit`（请求业务 `/submit` 端点）与可选的后台刷新/重做回调；
 * - `draftBridge` 生命周期注册、交卷前置 `drainVaultWrites()` + `flushAllDrafts()` 编排、
 *   未答必答题确认弹窗（手动触发 vs 倒计时归零直通）、空白题封存及交卷后原地切只读复盘均由 `KernelAttemptHost` 统一收口。
 */
export interface AttemptSessionAdapter {
  readonly commitSubmit?:
    | ((ctx: {
        readonly runId: string;
        readonly signal: AbortSignal;
        readonly trigger: AttemptSubmitTrigger;
      }) => Promise<AttemptSubmitCommitOutcome | void>)
    | undefined;
  readonly onBeforeSubmit?: (() => void) | undefined;
  readonly onCommandComplete?: (() => void) | undefined;
  readonly onRedoAttempt?: (() => void) | undefined;
}

const EMPTY_INSPECTION: AttemptPostFlushInspection = {
  unansweredQuestionNos: [],
  flaggedQuestionNos: [],
};

/**
 * 交卷第一阶段编排：排空本机离线仓在途写入 -> 刷齐所有脏草稿到内核交付日志 -> 返回未答与待检查题号清单。
 */
export async function orchestratePreSubmitDraftFlush(
  bridge: KernelWorkspaceDraftBridge | null,
): Promise<{
  readonly flushed: boolean;
  readonly inspection: AttemptPostFlushInspection;
}> {
  if (!bridge) {
    return { flushed: true, inspection: EMPTY_INSPECTION };
  }
  await bridge.drainVaultWrites?.();
  const flushFn = bridge.flushAllDrafts ?? bridge.flushUnsubmittedDrafts;
  const flushed = await flushFn();
  if (!flushed) {
    return { flushed: false, inspection: EMPTY_INSPECTION };
  }
  const inspection = bridge.inspectPostFlushState
    ? bridge.inspectPostFlushState()
    : EMPTY_INSPECTION;
  return { flushed: true, inspection };
}

/**
 * 交卷第二阶段编排：二次确认（或倒计时归零直通）后，确保在途草稿全部刷齐并封存剩余未答题节点（`explicit_blank`）。
 */
export async function orchestrateFinalDraftSeal(
  bridge: KernelWorkspaceDraftBridge | null,
): Promise<boolean> {
  if (!bridge) return true;
  await bridge.drainVaultWrites?.();
  const flushFn = bridge.flushAllDrafts ?? bridge.flushUnsubmittedDrafts;
  const flushed = await flushFn();
  if (!flushed) return false;
  if (bridge.sealBlankNodes) {
    return bridge.sealBlankNodes();
  }
  return true;
}
