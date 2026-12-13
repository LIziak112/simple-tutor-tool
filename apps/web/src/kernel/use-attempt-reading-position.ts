import type { NodeId, RunId } from '@learning-kernel/core';
import type { PublicRunSpec, ToolActivationController } from '@ownclass/web-sdk';
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  type AttemptReadingPositionSnapshot,
  buildAttemptReadingStorageKey,
  loadAttemptReadingPosition,
  writeAttemptReadingPosition,
} from '@/features/practice-prefs/attempt-reading-position-store';
import { blockHostViewportScheduler } from './block-host-scheduler.js';
import { subscribeAnnotationSyncRegistry } from './annotation-sync-registry.js';
import { inkDraftVault } from './ink-vault/ink-draft-vault.js';
import { kernelEvidenceSyncLedger } from './kernel-evidence-sync-ledger.js';

/**
 * 练习与作业进行中阅读/聚焦位置恢复与活动工具保活辅助 Hook：
 * - 按账号 + 命名空间 + `runId` 隔离恢复上次聚焦题号与相对滚动偏移（`D-M5`）；
 * - 显式跳转意图（`?aiQuestion=`、`?question=`、`?nodeId=`、`#node-...`）优先于历史保存位置；
 * - 恢复窗口期内一旦检测到用户主动滚轮、触控、点击或方向/翻页键输入，立即取消程序化滚动，绝不抢夺滚动控制权；
 * - 通过 `blockHostViewportScheduler` 统一单帧采样滚动位置，零直接 `window.addEventListener('scroll')`；
 * - 订阅 `ToolActivationController` 提取当前打开手写/演草/圈画/伴学面板的节点集合供懒挂载防卸载守卫消费（`D-D4`）。
 */

const READING_ANCHOR_LINE_PX = 120;
const RESTORE_SETTLE_WINDOW_MS = 320;
const SCROLL_CANCEL_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
  'Spacebar',
]);

const PROTECTED_EDITOR_TOOL_IDS = [
  'ownclass.ink',
  'ownclass.scratchpad',
  'ownclass.annotation',
  'ownclass.ai_companion',
] as const;

const INK_EDITOR_TOOL_IDS = [
  'ownclass.ink',
  'ownclass.scratchpad',
  'ownclass.annotation',
] as const;

export function resolveExplicitJumpNodeId(
  nodes: PublicRunSpec['nodes'],
  locationSearch: string,
  locationHash?: string | undefined,
): NodeId | undefined {
  if (nodes.length === 0) return undefined;
  const byId = new Set<string>(nodes.map((n) => n.nodeId));

  if (locationSearch) {
    const params = new URLSearchParams(locationSearch);
    for (const paramName of ['aiQuestion', 'nodeId', 'question']) {
      const raw = params.get(paramName)?.trim();
      if (!raw) continue;
      if (byId.has(raw)) return raw as NodeId;
      const numeric = Number(raw);
      if (Number.isInteger(numeric) && numeric >= 1 && numeric <= nodes.length) {
        return nodes[numeric - 1]?.nodeId;
      }
    }
  }

  const hash =
    locationHash !== undefined
      ? locationHash
      : typeof window !== 'undefined'
        ? window.location.hash
        : '';
  if (hash.startsWith('#node-')) {
    const candidate = decodeURIComponent(hash.slice('#node-'.length)).trim();
    if (byId.has(candidate)) return candidate as NodeId;
  }
  return undefined;
}

export interface InitialAttemptNodeLookup {
  readonly runId: RunId;
  readonly accountId: string | null | undefined;
  readonly namespaceId: string | undefined;
  readonly sessionAborted: boolean | undefined;
  readonly enabled: boolean;
  readonly nodes: PublicRunSpec['nodes'];
  readonly locationSearch: string;
}

export function resolveInitialAttemptNodeId(
  input: InitialAttemptNodeLookup,
): {
  readonly initialNodeId: NodeId | undefined;
  readonly restoredSnapshot: AttemptReadingPositionSnapshot | null;
} {
  const explicitJumpNodeId = resolveExplicitJumpNodeId(input.nodes, input.locationSearch);
  if (explicitJumpNodeId) {
    return { initialNodeId: explicitJumpNodeId, restoredSnapshot: null };
  }
  if (!input.enabled) {
    return { initialNodeId: input.nodes[0]?.nodeId, restoredSnapshot: null };
  }
  const storageKey = buildAttemptReadingStorageKey({
    runId: input.runId,
    accountId: input.accountId,
    namespaceId: input.namespaceId,
    sessionAborted: input.sessionAborted,
  });
  const saved = loadAttemptReadingPosition(storageKey);
  if (saved) {
    const exact = input.nodes.find((n) => n.nodeId === saved.nodeId);
    if (exact) return { initialNodeId: exact.nodeId, restoredSnapshot: saved };
    const byIdx = input.nodes[saved.questionIndex];
    if (byIdx) return { initialNodeId: byIdx.nodeId, restoredSnapshot: saved };
  }
  return { initialNodeId: input.nodes[0]?.nodeId, restoredSnapshot: null };
}

function computeTargetScrollTop(snapshot: AttemptReadingPositionSnapshot): number {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return snapshot.scrollTop;
  }
  const el = document.getElementById(`node-${snapshot.nodeId}`);
  if (el) {
    const rect = el.getBoundingClientRect();
    const hasMetrics = rect.top !== 0 || rect.height !== 0 || snapshot.offsetPx !== 0;
    if (hasMetrics) {
      const curY = Number.isFinite(window.scrollY) ? window.scrollY : 0;
      return Math.max(0, Math.round(curY + rect.top - snapshot.offsetPx));
    }
  }
  return Math.max(0, Math.round(snapshot.scrollTop));
}

function captureViewportQuestionSnapshot(
  nodes: PublicRunSpec['nodes'],
  fallbackNodeId: NodeId | undefined,
): AttemptReadingPositionSnapshot | null {
  if (nodes.length === 0) return null;
  const scrollTop =
    typeof window !== 'undefined' && Number.isFinite(window.scrollY)
      ? Math.max(0, Math.round(window.scrollY))
      : 0;
  if (typeof document === 'undefined') {
    const fallbackIdx = Math.max(
      0,
      nodes.findIndex((n) => n.nodeId === fallbackNodeId),
    );
    const nid = nodes[fallbackIdx]?.nodeId;
    return nid
      ? { nodeId: nid, questionIndex: fallbackIdx, offsetPx: 0, scrollTop, updatedAt: Date.now() }
      : null;
  }

  let chosenIdx = -1;
  let chosenRectTop = 0;
  for (let i = 0; i < nodes.length; i += 1) {
    const nid = nodes[i]!.nodeId;
    const el = document.getElementById(`node-${nid}`);
    if (!el) continue;
    const rect = el.getBoundingClientRect();
    if (rect.height === 0 && rect.top === 0 && scrollTop === 0) continue;
    if (rect.top <= READING_ANCHOR_LINE_PX) {
      chosenIdx = i;
      chosenRectTop = rect.top;
    } else {
      if (chosenIdx < 0) {
        chosenIdx = i;
        chosenRectTop = rect.top;
      }
      break;
    }
  }

  if (chosenIdx < 0) {
    const fallbackIdx = Math.max(
      0,
      nodes.findIndex((n) => n.nodeId === fallbackNodeId),
    );
    const nid = nodes[fallbackIdx]?.nodeId;
    if (!nid) return null;
    const el = document.getElementById(`node-${nid}`);
    const offsetPx = el ? Math.round(el.getBoundingClientRect().top) : 0;
    return {
      nodeId: nid,
      questionIndex: fallbackIdx,
      offsetPx,
      scrollTop,
      updatedAt: Date.now(),
    };
  }

  return {
    nodeId: nodes[chosenIdx]!.nodeId,
    questionIndex: chosenIdx,
    offsetPx: Math.round(chosenRectTop),
    scrollTop,
    updatedAt: Date.now(),
  };
}

export interface UseAttemptReadingPositionParams extends InitialAttemptNodeLookup {
  readonly ready: boolean;
  readonly layoutMode: 'single' | 'list';
  readonly activeNodeId: NodeId | undefined;
  readonly setActiveNodeId: Dispatch<SetStateAction<NodeId | undefined>>;
  readonly initialRestoredSnapshot: AttemptReadingPositionSnapshot | null;
}

export interface AttemptReadingPositionController {
  readonly notifyUserNavigation: (targetNodeId: NodeId) => void;
}

export function useAttemptReadingPosition(
  params: UseAttemptReadingPositionParams,
): AttemptReadingPositionController {
  const storageKey = useMemo(
    () =>
      params.enabled
        ? buildAttemptReadingStorageKey({
            runId: params.runId,
            accountId: params.accountId,
            namespaceId: params.namespaceId,
            sessionAborted: params.sessionAborted,
          })
        : null,
    [params.accountId, params.enabled, params.namespaceId, params.runId, params.sessionAborted],
  );

  const explicitJumpNodeId = useMemo(
    () => resolveExplicitJumpNodeId(params.nodes, params.locationSearch),
    [params.locationSearch, params.nodes],
  );

  const userCancelledRestoreRef = useRef(false);
  const restoringScrollRef = useRef(false);
  const didRestoreScrollRef = useRef(false);
  const latestRef = useRef({
    storageKey,
    enabled: params.enabled,
    ready: params.ready,
    layoutMode: params.layoutMode,
    nodes: params.nodes,
    activeNodeId: params.activeNodeId,
  });
  latestRef.current = {
    storageKey,
    enabled: params.enabled,
    ready: params.ready,
    layoutMode: params.layoutMode,
    nodes: params.nodes,
    activeNodeId: params.activeNodeId,
  };

  useEffect(() => {
    if (!explicitJumpNodeId) return;
    userCancelledRestoreRef.current = true;
    params.setActiveNodeId(explicitJumpNodeId);
  }, [explicitJumpNodeId, params.setActiveNodeId]);

  // 挂载就绪后恢复列表滚动偏移，若期间用户主动滚动/点击/按键则立即中断恢复
  useEffect(() => {
    if (
      !params.enabled ||
      !params.ready ||
      didRestoreScrollRef.current ||
      userCancelledRestoreRef.current ||
      Boolean(explicitJumpNodeId)
    ) {
      return;
    }
    didRestoreScrollRef.current = true;
    const saved = params.initialRestoredSnapshot;
    if (!saved || typeof window === 'undefined') return;
    if (params.layoutMode !== 'list' && saved.scrollTop <= 0) return;

    restoringScrollRef.current = true;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let rafId = 0;

    const cancelRestore = () => {
      userCancelledRestoreRef.current = true;
      restoringScrollRef.current = false;
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      if (rafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const onKeyCancel = (e: KeyboardEvent) => {
      if (SCROLL_CANCEL_KEYS.has(e.key)) cancelRestore();
    };

    window.addEventListener('wheel', cancelRestore, { passive: true });
    window.addEventListener('touchstart', cancelRestore, { passive: true });
    window.addEventListener('pointerdown', cancelRestore, { passive: true });
    window.addEventListener('keydown', onKeyCancel, { capture: true });

    const applyScroll = () => {
      if (userCancelledRestoreRef.current) return;
      const top = computeTargetScrollTop(saved);
      window.scrollTo({ top, behavior: 'auto' });
    };

    applyScroll();
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(() => {
        applyScroll();
      });
    }
    settleTimer = setTimeout(() => {
      restoringScrollRef.current = false;
      window.removeEventListener('wheel', cancelRestore);
      window.removeEventListener('touchstart', cancelRestore);
      window.removeEventListener('pointerdown', cancelRestore);
      window.removeEventListener('keydown', onKeyCancel, { capture: true });
    }, RESTORE_SETTLE_WINDOW_MS);

    return () => {
      restoringScrollRef.current = false;
      if (settleTimer !== null) clearTimeout(settleTimer);
      if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
      window.removeEventListener('wheel', cancelRestore);
      window.removeEventListener('touchstart', cancelRestore);
      window.removeEventListener('pointerdown', cancelRestore);
      window.removeEventListener('keydown', onKeyCancel, { capture: true });
    };
  }, [explicitJumpNodeId, params.enabled, params.initialRestoredSnapshot, params.layoutMode, params.ready]);

  const persistForNode = useCallback((targetNodeId: NodeId) => {
    const cur = latestRef.current;
    if (!cur.enabled || !cur.storageKey) return;
    const idx = cur.nodes.findIndex((n) => n.nodeId === targetNodeId);
    if (idx < 0) return;
    const scrollTop =
      typeof window !== 'undefined' && Number.isFinite(window.scrollY)
        ? Math.max(0, Math.round(window.scrollY))
        : 0;
    const el =
      typeof document !== 'undefined'
        ? document.getElementById(`node-${targetNodeId}`)
        : null;
    const offsetPx = el ? Math.round(el.getBoundingClientRect().top) : 0;
    writeAttemptReadingPosition(cur.storageKey, {
      nodeId: targetNodeId,
      questionIndex: idx,
      offsetPx,
      scrollTop,
      updatedAt: Date.now(),
    });
  }, []);

  const notifyUserNavigation = useCallback(
    (targetNodeId: NodeId) => {
      userCancelledRestoreRef.current = true;
      restoringScrollRef.current = false;
      persistForNode(targetNodeId);
    },
    [persistForNode],
  );

  // 当聚焦题目变化（如点击题卡、单选自动下一题、方向键切题）时同步持久化
  const mountedSyncRef = useRef(false);
  useEffect(() => {
    if (!params.enabled || !params.ready || !params.activeNodeId) return;
    if (!mountedSyncRef.current) {
      mountedSyncRef.current = true;
      return;
    }
    if (restoringScrollRef.current) return;
    persistForNode(params.activeNodeId);
  }, [params.activeNodeId, params.enabled, params.ready, persistForNode]);

  // 整卷列表模式通过共享单 rAF 调度器采样滚动阅读位置
  useEffect(() => {
    if (!params.enabled || !params.ready || params.layoutMode !== 'list' || !storageKey) {
      return;
    }
    const sub = blockHostViewportScheduler.subscribe(() => {
      if (restoringScrollRef.current) return;
      const cur = latestRef.current;
      const snap = captureViewportQuestionSnapshot(cur.nodes, cur.activeNodeId);
      if (snap && cur.storageKey) {
        writeAttemptReadingPosition(cur.storageKey, snap);
      }
    });
    return () => sub.unsubscribe();
  }, [params.enabled, params.layoutMode, params.ready, storageKey]);

  return { notifyUserNavigation };
}

export function useActiveToolNodeState(
  toolController: ToolActivationController,
  nodeIds: readonly string[],
): {
  readonly activeToolNodeIds: ReadonlySet<string>;
  readonly activeInkEditorNodeIds: ReadonlySet<string>;
} {
  const subscribe = useCallback(
    (cb: () => void) => toolController.subscribeAll(cb),
    [toolController],
  );
  const getSignature = useCallback(() => {
    const parts: string[] = [];
    for (const nid of nodeIds) {
      for (const tid of PROTECTED_EDITOR_TOOL_IDS) {
        if (toolController.isActive(nid, tid)) {
          parts.push(`${nid}:${tid}`);
        }
      }
    }
    return parts.join('|');
  }, [nodeIds, toolController]);

  const signature = useSyncExternalStore(subscribe, getSignature, () => '');

  return useMemo(() => {
    const activeToolNodeIds = new Set<string>();
    const activeInkEditorNodeIds = new Set<string>();
    if (!signature) return { activeToolNodeIds, activeInkEditorNodeIds };
    for (const token of signature.split('|')) {
      const sep = token.indexOf(':');
      if (sep <= 0) continue;
      const nid = token.slice(0, sep);
      const tid = token.slice(sep + 1);
      activeToolNodeIds.add(nid);
      if ((INK_EDITOR_TOOL_IDS as readonly string[]).includes(tid)) {
        activeInkEditorNodeIds.add(nid);
      }
    }
    return { activeToolNodeIds, activeInkEditorNodeIds };
  }, [signature]);
}

export function useVaultExternalRevision(active: boolean): number {
  const [rev, setRev] = useState(0);
  useEffect(() => {
    if (!active) return;
    const bump = () => setRev((r) => r + 1);
    const unsubVault = inkDraftVault.subscribeExternalChanges(bump);
    const unsubAnn = subscribeAnnotationSyncRegistry(bump);
    const unsubLedger = kernelEvidenceSyncLedger.subscribe(bump);
    return () => {
      unsubVault();
      unsubAnn();
      unsubLedger();
    };
  }, [active]);
  return rev;
}
