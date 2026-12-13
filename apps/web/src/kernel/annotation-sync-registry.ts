/**
 * 题干圈画云端同步状态注册表与后台刷盘调度原语（`A-D1`）：
 * 供题卡、答题卡徽章、AI 伴学截图、保存详情抽屉与交卷前未同步检查统一读取每道题圈画的实时状态
 * （`synced` / `pending` / `failed` / `denied` + 活动笔迹标记）并按需触发立即刷盘。
 */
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
  return Math.min(ANNOTATION_RETRY_MAX_MS, ANNOTATION_RETRY_BASE_MS * 2 ** Math.max(0, attemptIndex));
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

interface ActiveStrokeFlagEntry {
  readonly runId: string;
  readonly nodeId: string;
  readonly localScope?: string | undefined;
  readonly hasStrokes: boolean;
  readonly updatedAtMs: number;
}

const registry = new Map<string, AnnotationSyncEntry>();
const activeStrokeFlags = new Map<string, ActiveStrokeFlagEntry>();
const listeners = new Set<() => void>();
let updateSeq = 0;

function normalizeScope(localScope?: string | null): string {
  return typeof localScope === 'string' && localScope.trim().length > 0 ? localScope.trim() : '';
}

function entryKey(runId: string, nodeId: string, localScope?: string | null): string {
  return `${normalizeScope(localScope)}::${runId}::${nodeId}`;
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
  const hadData = registry.size > 0 || activeStrokeFlags.size > 0;
  registry.clear();
  activeStrokeFlags.clear();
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
    const onCaptureFlushEvent = (event: Event) => {
      const detail: unknown = Reflect.get(event, 'detail');
      if (typeof detail === 'object' && detail !== null) {
        const targetRunId: unknown = Reflect.get(detail, 'runId');
        const targetQuestionId: unknown = Reflect.get(detail, 'questionId');
        if (typeof targetRunId === 'string' && targetRunId !== runId) return;
        if (typeof targetQuestionId === 'string' && targetQuestionId !== nodeId) return;
      }
      void onFlush();
    };
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        void onFlush();
      }
    };
    const onPageHide = () => {
      void onFlush();
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('ownclass:ai-capture-flush', onCaptureFlushEvent);
      window.addEventListener('pagehide', onPageHide);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    return () => {
      unregisterHook();
      if (typeof window !== 'undefined') {
        window.removeEventListener('ownclass:ai-capture-flush', onCaptureFlushEvent);
        window.removeEventListener('pagehide', onPageHide);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [nodeId, onFlush, readOnly, runId]);
}
