/**
 * 会话级标注同步调度器：
 * 维护 2s 停笔防抖、10s 最大等待、指数退避重试与在线/前台切回补传，
 * 单趟网络上传协议见 `./annotation-sync-protocol`。
 */
import type { ApiServices } from "@/features/runtime/ports/api-services";
import {
  bindServiceLease,
  serviceLease,
} from "@/features/runtime/service-leases";
import { SerialTaskQueue } from "@/lib/serial-task-queue";
import {
  type AnnotationScope,
  type AnnotationSessionRef,
  annotationKeyOf,
  clearAnnotationDeniedAccess,
  clearAnnotationRetained,
  listPendingAnnotations,
  notifyAnnotationStoreAll,
  parseAnnotationKey,
  peekAnnotationRecord,
  resolveAnnotationConflictKeepLocal,
  settleAnnotationPersistence,
  setUploading,
  subscribeAnnotationStore,
} from "./annotation-store";
import {
  ANNOTATION_SYNC_PUT_TIMEOUT_MS,
  bridgePutSignal,
  executeAnnotationUploadPass,
  executeKeepCloudResolution,
  uploadable,
} from "./annotation-sync-protocol";

export { ANNOTATION_SYNC_PUT_TIMEOUT_MS };
export const ANNOTATION_SYNC_DEBOUNCE_MS = 2000;
export const ANNOTATION_SYNC_MAX_WAIT_MS = 10_000;
export const ANNOTATION_SYNC_BACKOFF_BASE_MS = 1000;
export const ANNOTATION_SYNC_BACKOFF_MAX_MS = 60_000;

let currentSession: AnnotationSessionRef | null = null;
let sessionEpoch = 0;
let unsubscribeStore: (() => void) | null = null;

const uploadQueue = new SerialTaskQueue();
const controllers = new Map<string, AbortController>();
const gzipMemo = new WeakMap<object, Uint8Array<ArrayBuffer>>();

interface DocScheduler {
  debounce: ReturnType<typeof setTimeout> | null;
  maxWait: ReturnType<typeof setTimeout> | null;
  backoff: ReturnType<typeof setTimeout> | null;
  failures: number;
  dirtyPeriod: boolean;
  lastMutationId: string | null;
  queued: boolean;
  refetched: boolean;
}

const schedulers = new Map<string, DocScheduler>();

function schedulerOf(key: string): DocScheduler {
  let s = schedulers.get(key);
  if (s === undefined) {
    s = {
      debounce: null,
      maxWait: null,
      backoff: null,
      failures: 0,
      dirtyPeriod: false,
      lastMutationId: null,
      queued: false,
      refetched: false,
    };
    schedulers.set(key, s);
  }
  return s;
}

function clearTimer(timer: ReturnType<typeof setTimeout> | null): void {
  if (timer !== null) clearTimeout(timer);
}

function clearTimers(key: string): void {
  const s = schedulers.get(key);
  if (s === undefined) return;
  clearTimer(s.debounce);
  clearTimer(s.maxWait);
  clearTimer(s.backoff);
  s.debounce = null;
  s.maxWait = null;
  s.backoff = null;
  s.dirtyPeriod = false;
  if (!s.queued && !controllers.has(key)) schedulers.delete(key);
}

function sameSession(
  a: AnnotationSessionRef,
  b: AnnotationSessionRef,
): boolean {
  return a.origin === b.origin && a.studentId === b.studentId;
}

function sameSessionSafe(session: AnnotationSessionRef): boolean {
  return currentSession !== null && sameSession(currentSession, session);
}

function keyInSession(
  key: string,
): { session: AnnotationSessionRef; scope: AnnotationScope } | null {
  if (currentSession === null) return null;
  const parsed = parseAnnotationKey(key);
  if (parsed === null || !sameSession(currentSession, parsed.session)) {
    return null;
  }
  return { ...parsed, session: currentSession };
}

async function runUpload(
  key: string,
  session: AnnotationSessionRef,
  scope: AnnotationScope,
  epoch: number,
): Promise<void> {
  const resetVersion = peekAnnotationRecord(session, scope)?.resetVersion ?? 0;
  const isStale = () =>
    epoch !== sessionEpoch ||
    !sameSessionSafe(session) ||
    (peekAnnotationRecord(session, scope)?.resetVersion ?? 0) !== resetVersion;
  if (isStale()) return;
  if (!uploadable(peekAnnotationRecord(session, scope))) return;

  const controller = new AbortController();
  controllers.set(key, controller);
  setUploading(session, scope, true);
  const put = bridgePutSignal(controller.signal);
  try {
    const action = await executeAnnotationUploadPass({
      session,
      scope,
      resetVersion,
      signal: put.signal,
      gzipMemo,
      isStale,
      canRefetchView: () => !schedulerOf(key).refetched,
      markRefetched: () => {
        schedulerOf(key).refetched = true;
      },
    });
    if (action === "due-immediately") due(key);
    else if (action === "backoff") scheduleBackoff(key);
  } finally {
    put.finish();
    controllers.delete(key);
    const s = schedulers.get(key);
    if (s !== undefined) {
      clearTimer(s.maxWait);
      s.maxWait = null;
      s.dirtyPeriod = false;
    }
    setUploading(session, scope, false);
  }
}

function scheduleBackoff(key: string): void {
  const s = schedulerOf(key);
  s.failures += 1;
  const delay = Math.min(
    ANNOTATION_SYNC_BACKOFF_BASE_MS * 2 ** (s.failures - 1),
    ANNOTATION_SYNC_BACKOFF_MAX_MS,
  );
  clearTimer(s.backoff);
  s.backoff = setTimeout(() => {
    s.backoff = null;
    due(key);
  }, delay);
}

function due(key: string): void {
  const inSession = keyInSession(key);
  if (inSession === null) return;
  const s = schedulerOf(key);
  if (s.queued) return;
  s.queued = true;
  const record = peekAnnotationRecord(inSession.session, inSession.scope);
  if (s.lastMutationId === null && record?.pending != null) {
    s.lastMutationId = record.pending.mutationId;
  }
  const { session, scope } = inSession;
  const epoch = sessionEpoch;
  uploadQueue
    .run(() => {
      s.queued = false;
      return runUpload(key, session, scope, epoch);
    })
    .catch((err: unknown) => {
      console.warn("标注上传作业异常", err);
    });
}

function handleRecordChanged(key: string): void {
  if (key === "*") return;
  const inSession = keyInSession(key);
  if (inSession === null) return;
  const { session, scope } = inSession;
  const record = peekAnnotationRecord(session, scope);
  const s = schedulerOf(key);
  if (!uploadable(record)) {
    clearTimers(key);
    return;
  }
  if (controllers.has(key)) return;
  const mutationId = record.pending.mutationId;
  if (mutationId === s.lastMutationId) return;
  s.lastMutationId = mutationId;
  s.failures = 0;
  s.refetched = false;
  clearTimer(s.backoff);
  s.backoff = null;
  clearTimer(s.debounce);
  s.debounce = setTimeout(() => {
    s.debounce = null;
    due(key);
  }, ANNOTATION_SYNC_DEBOUNCE_MS);
  if (!s.dirtyPeriod) {
    s.dirtyPeriod = true;
    s.maxWait = setTimeout(() => {
      s.maxWait = null;
      clearTimer(s.backoff);
      s.backoff = null;
      due(key);
    }, ANNOTATION_SYNC_MAX_WAIT_MS);
  }
}

function triggerImmediateAll(): void {
  for (const key of [...schedulers.keys()]) {
    const inSession = keyInSession(key);
    if (inSession === null) continue;
    if (!uploadable(peekAnnotationRecord(inSession.session, inSession.scope))) {
      continue;
    }
    clearTimers(key);
    due(key);
  }
}

async function scanAndSchedule(): Promise<void> {
  if (currentSession === null) return;
  const pending = await listPendingAnnotations(currentSession);
  for (const scope of pending) {
    handleRecordChanged(annotationKeyOf(currentSession, scope));
  }
}

function onOnline(): void {
  triggerImmediateAll();
}

function onVisibility(): void {
  if (typeof document === "undefined") return;
  if (document.visibilityState === "visible") triggerImmediateAll();
}

function teardownSession(): void {
  sessionEpoch += 1;
  for (const controller of controllers.values()) controller.abort();
  controllers.clear();
  for (const key of [...schedulers.keys()]) clearTimers(key);
  schedulers.clear();
  unsubscribeStore?.();
  unsubscribeStore = null;
  if (typeof window !== "undefined") {
    window.removeEventListener("online", onOnline);
  }
  if (typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", onVisibility);
  }
}

export function bindAnnotationSession(
  session: AnnotationSessionRef,
  clients: ApiServices,
): void {
  bindServiceLease(session, clients);
  if (
    currentSession !== null &&
    sameSession(currentSession, session) &&
    serviceLease(currentSession) === clients
  )
    return;
  teardownSession();
  currentSession = session;
  unsubscribeStore = subscribeAnnotationStore(handleRecordChanged);
  if (typeof window !== "undefined") {
    window.addEventListener("online", onOnline);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibility);
  }
  void scanAndSchedule();
  notifyAnnotationStoreAll();
}

export function resetAnnotationSession(): void {
  if (currentSession === null && unsubscribeStore === null) {
    sessionEpoch += 1;
    return;
  }
  teardownSession();
  currentSession = null;
  notifyAnnotationStoreAll();
}

export function currentAnnotationSession(): AnnotationSessionRef | null {
  return currentSession;
}

export async function flushAnnotationSync(attemptId: string): Promise<void> {
  if (currentSession === null) return;
  const pending = await listPendingAnnotations(currentSession, attemptId);
  for (const scope of pending) {
    const key = annotationKeyOf(currentSession, scope);
    clearTimers(key);
    due(key);
  }
  await uploadQueue.run(async () => undefined);
}

export async function catchUpAnnotations(attemptId: string): Promise<void> {
  await settleAnnotationPersistence();
  await flushAnnotationSync(attemptId);
  await settleAnnotationPersistence();
}

export async function retryAnnotationUpload(
  session: AnnotationSessionRef,
  scope: AnnotationScope,
): Promise<void> {
  const clearedDenied = await clearAnnotationDeniedAccess(session, scope);
  const clearedRetained = await clearAnnotationRetained(session, scope);
  if (!clearedDenied && !clearedRetained) return;
  if (sameSessionSafe(session)) {
    const key = annotationKeyOf(session, scope);
    clearTimers(key);
    due(key);
  }
}

export async function resolveAnnotationConflictKeepLocalAndUpload(
  session: AnnotationSessionRef,
  scope: AnnotationScope,
): Promise<void> {
  const outcome = await resolveAnnotationConflictKeepLocal(session, scope);
  if (outcome !== "rearm") return;
  if (sameSessionSafe(session)) {
    const key = annotationKeyOf(session, scope);
    clearTimers(key);
    due(key);
  }
}

export async function resolveAnnotationConflictKeepCloud(
  session: AnnotationSessionRef,
  scope: AnnotationScope,
): Promise<void> {
  await executeKeepCloudResolution(session, scope, () =>
    sameSessionSafe(session),
  );
}

export function annotationSyncQueueStats() {
  return uploadQueue.stats();
}
