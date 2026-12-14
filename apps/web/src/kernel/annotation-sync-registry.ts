/**
 * 题干圈画与阅读材料圈画状态注册表及后台刷盘调度原语（`A-D1` & PR-3）：
 * 供题卡、答题卡徽章、AI 伴学截图、保存详情抽屉与交卷前未同步检查统一读取每道题圈画及所属材料圈画的实时结构化状态
 * （`synced` / `pending` / `failed` / `denied` + 材料本机状态 `pending | failed | local_only`）并按需触发单路刷盘。
 */
import { computeExponentialBackoffMs } from '@ownclass/workspace-shell';
import { useEffect } from 'react';
import { registerAiMaterialCaptureFlushHook } from './capture-ai-question-materials.js';
import type { AnnotationSyncStatus } from './kernel-annotation-model.js';

export const ANNOTATION_SYNC_DEBOUNCE_MS = 1_500;
export const ANNOTATION_SYNC_MAX_WAIT_MS = 10_000;
export const ANNOTATION_RETRY_BASE_MS = 1_000;
export const ANNOTATION_RETRY_MAX_MS = 30_000;

const TERMINAL_DENIED_CODES = new Set([
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'STATE_NOT_ALLOWED',
  'VALIDATION_FAILED',
]);

export function isTerminalAnnotationDeniedError(error: {
  readonly code: string;
  readonly retryable: boolean;
}): boolean {
  if (TERMINAL_DENIED_CODES.has(error.code)) return true;
  return !error.retryable && error.code !== 'NETWORK_ERROR' && error.code !== 'CAPABILITY_UNAVAILABLE';
}

export function computeAnnotationRetryDelayMs(attemptIndex: number): number {
  return computeExponentialBackoffMs(attemptIndex, {
    baseMs: ANNOTATION_RETRY_BASE_MS,
    maxMs: ANNOTATION_RETRY_MAX_MS,
  });
}

export interface AnnotationSyncEntry {
  readonly runId: string;
  readonly nodeId: string;
  readonly localScope?: string | undefined;
  readonly status: AnnotationSyncStatus;
  readonly updatedAtMs: number;
  readonly flush?: (() => Promise<void>) | undefined;
  readonly localSaveFailed?: boolean | undefined;
}

export interface MaterialInkLiveIssue {
  readonly state: 'pending' | 'failed' | 'local_only' | null;
  readonly reason?: string | undefined;
}

interface MaterialInkGroupEntry {
  readonly runId: string;
  readonly materialKey: string;
  readonly nodeIds: ReadonlySet<string>;
  readonly issue: MaterialInkLiveIssue;
}

interface ActiveStrokeFlagEntry {
  readonly runId: string;
  readonly nodeId: string;
  readonly localScope?: string | undefined;
  readonly hasStrokes: boolean;
  readonly updatedAtMs: number;
}

const registry = new Map<string, AnnotationSyncEntry>();
const activeStrokeFlags = new Map<string, ActiveStrokeFlagEntry>();
const materialInkByGroup = new Map<string, MaterialInkGroupEntry>();
const listeners = new Set<() => void>();
let updateSeq = 0;

function normalizeScope(localScope?: string | null): string {
  return typeof localScope === 'string' && localScope.trim().length > 0 ? localScope.trim() : '';
}

function entryKey(runId: string, nodeId: string, localScope?: string | null): string {
  return `${normalizeScope(localScope)}::${runId}::${nodeId}`;
}

function materialGroupKey(runId: string, materialKey: string): string {
  return `${runId}::${materialKey}`;
}

function nextUpdateTimestamp(): number {
  updateSeq += 1;
  return Date.now() * 1_000 + (updateSeq % 1_000);
}

function emit(): void {
  for (const fn of [...listeners]) {
    fn();
  }
}

export function setMaterialInkLiveStatus(
  runId: string,
  materialKey: string,
  nodeIds: readonly string[],
  issue: MaterialInkLiveIssue | null,
): void {
  const key = materialGroupKey(runId, materialKey);
  if (!issue || issue.state === null) {
    if (materialInkByGroup.delete(key)) {
      emit();
    }
    return;
  }
  const prev = materialInkByGroup.get(key);
  if (
    prev &&
    prev.issue.state === issue.state &&
    prev.issue.reason === issue.reason &&
    prev.nodeIds.size === nodeIds.length &&
    nodeIds.every((id) => prev.nodeIds.has(id))
  ) {
    return;
  }
  materialInkByGroup.set(key, {
    runId,
    materialKey,
    nodeIds: new Set(nodeIds),
    issue,
  });
  emit();
}

export function getNodeMaterialInkIssue(
  runId: string,
  nodeId: string,
): MaterialInkLiveIssue {
  if (!runId || !nodeId || materialInkByGroup.size === 0) {
    return { state: null };
  }
  let best: MaterialInkLiveIssue = { state: null };
  for (const entry of materialInkByGroup.values()) {
    if (entry.runId !== runId || !entry.nodeIds.has(nodeId)) continue;
    if (entry.issue.state === 'failed') {
      return entry.issue;
    }
    if (entry.issue.state === 'pending' && best.state !== 'pending') {
      best = entry.issue;
    } else if (entry.issue.state === 'local_only' && best.state === null) {
      best = entry.issue;
    }
  }
  return best;
}

export function setAnnotationSyncStatus(
  runId: string,
  nodeId: string,
  status: AnnotationSyncStatus,
  flush?: (() => Promise<void>) | undefined,
  options?: {
    readonly localSaveFailed?: boolean | undefined;
    readonly localScope?: string | undefined;
  },
): void {
  const scopePart = normalizeScope(options?.localScope);
  const key = entryKey(runId, nodeId, scopePart);
  const prev = registry.get(key);
  const localSaveFailed = options?.localSaveFailed ?? prev?.localSaveFailed;
  if (
    prev &&
    prev.status === status &&
    prev.flush === flush &&
    prev.localSaveFailed === localSaveFailed
  ) {
    return;
  }
  registry.set(key, {
    runId,
    nodeId,
    ...(scopePart.length > 0 ? { localScope: scopePart } : {}),
    status,
    updatedAtMs: nextUpdateTimestamp(),
    flush,
    ...(localSaveFailed !== undefined ? { localSaveFailed } : {}),
  });
  emit();
}

export function clearAnnotationSyncEntry(
  runId: string,
  nodeId: string,
  localScope?: string | undefined,
): void {
  const scopePart = normalizeScope(localScope);
  if (scopePart.length > 0) {
    if (registry.delete(entryKey(runId, nodeId, scopePart))) {
      emit();
    }
    return;
  }
  let deleted = false;
  for (const [k, entry] of registry.entries()) {
    if (entry.runId === runId && entry.nodeId === nodeId) {
      registry.delete(k);
      deleted = true;
    }
  }
  if (deleted) emit();
}

export function getUnscopedAnnotationSyncEntry(
  runId: string,
  nodeId: string,
): AnnotationSyncEntry | undefined {
  return registry.get(entryKey(runId, nodeId, ''));
}

export function getAnnotationSyncEntry(
  runId: string,
  nodeId: string,
  localScope?: string | undefined,
): AnnotationSyncEntry | undefined {
  const scopePart = normalizeScope(localScope);
  if (scopePart.length > 0) {
    return registry.get(entryKey(runId, nodeId, scopePart));
  }
  const exactUnscoped = registry.get(entryKey(runId, nodeId, ''));
  let latest: AnnotationSyncEntry | undefined = exactUnscoped;
  for (const entry of registry.values()) {
    if (entry.runId === runId && entry.nodeId === nodeId) {
      if (!latest || entry.updatedAtMs >= latest.updatedAtMs) {
        latest = entry;
      }
    }
  }
  return latest;
}

export function getAnnotationSyncStatus(
  runId: string,
  nodeId: string,
  localScope?: string | undefined,
): AnnotationSyncStatus {
  return getAnnotationSyncEntry(runId, nodeId, localScope)?.status ?? 'synced';
}

export function setNodeActiveAnnotationFlag(
  runId: string,
  nodeId: string,
  hasStrokes: boolean,
  localScope?: string | undefined,
): void {
  const scopePart = normalizeScope(localScope);
  const key = entryKey(runId, nodeId, scopePart);
  const prev = activeStrokeFlags.get(key);
  if (prev?.hasStrokes === hasStrokes) return;
  activeStrokeFlags.set(key, {
    runId,
    nodeId,
    ...(scopePart.length > 0 ? { localScope: scopePart } : {}),
    hasStrokes,
    updatedAtMs: nextUpdateTimestamp(),
  });
  emit();
}

export function getNodeActiveAnnotationFlag(
  runId: string,
  nodeId: string,
  localScope?: string | undefined,
): boolean | undefined {
  const scopePart = normalizeScope(localScope);
  if (scopePart.length > 0) {
    return activeStrokeFlags.get(entryKey(runId, nodeId, scopePart))?.hasStrokes;
  }
  let latest: ActiveStrokeFlagEntry | undefined = activeStrokeFlags.get(entryKey(runId, nodeId, ''));
  for (const entry of activeStrokeFlags.values()) {
    if (entry.runId === runId && entry.nodeId === nodeId) {
      if (!latest || entry.updatedAtMs >= latest.updatedAtMs) {
        latest = entry;
      }
    }
  }
  return latest?.hasStrokes;
}

export function listRunAnnotationSyncEntries(
  runId: string,
  localScope?: string | undefined,
): ReadonlyArray<AnnotationSyncEntry> {
  const scopePart = normalizeScope(localScope);
  const out: AnnotationSyncEntry[] = [];
  for (const entry of registry.values()) {
    if (entry.runId !== runId) continue;
    if (scopePart.length > 0 && entry.localScope !== scopePart) continue;
    out.push(entry);
  }
  return out;
}

export function hasUnsyncedRunAnnotations(
  runId: string,
  localScope?: string | undefined,
): boolean {
  const scopePart = normalizeScope(localScope);
  for (const entry of registry.values()) {
    if (entry.runId !== runId) continue;
    if (scopePart.length > 0 && entry.localScope !== scopePart) continue;
    if (entry.status !== 'synced') return true;
  }
  return false;
}

export async function flushRunAnnotations(
  runId: string,
  localScope?: string | undefined,
): Promise<void> {
  const scopePart = normalizeScope(localScope);
  const flushes: Promise<void>[] = [];
  for (const entry of registry.values()) {
    if (entry.runId !== runId || !entry.flush) continue;
    if (scopePart.length > 0 && entry.localScope !== scopePart) continue;
    flushes.push(entry.flush());
  }
  if (flushes.length > 0) {
    await Promise.allSettled(flushes);
  }
}

export function subscribeAnnotationSyncRegistry(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetAnnotationSyncRegistryForTest(): void {
  const hadData = registry.size > 0 || activeStrokeFlags.size > 0 || materialInkByGroup.size > 0;
  registry.clear();
  activeStrokeFlags.clear();
  materialInkByGroup.clear();
  updateSeq = 0;
  if (hadData) emit();
}

export function useAnnotationImmediateFlushListeners(params: {
  readonly runId: string;
  readonly nodeId: string;
  readonly readOnly: boolean;
  readonly onFlush: () => Promise<void>;
}): void {
  const { runId, nodeId, readOnly, onFlush } = params;
  useEffect(() => {
    if (readOnly) return;
    const unregisterHook = registerAiMaterialCaptureFlushHook(
      { runId, questionId: nodeId },
      async () => {
        await onFlush();
      },
    );
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        void onFlush();
      }
    };
    const onPageHide = () => {
      void onFlush();
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', onPageHide);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    return () => {
      unregisterHook();
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', onPageHide);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [nodeId, onFlush, readOnly, runId]);
}
