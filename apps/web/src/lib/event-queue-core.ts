import type { LearningEvent } from "@tutor/contract";
import { createStore, del, get, keys, set } from "idb-keyval";
import { ApiError } from "./api-response";
import type {
  EventOwner,
  ScopedEventOutboxFactory,
} from "./event-outbox-types";
import {
  currentLearnerSession,
  getLearnerSessionEpoch,
} from "./learner-session-epoch";

/** 队列归属：讲义阅读上下文 */
export type EventScope = { kind: "lecture"; lectureId: string };

/** 底层键值存取的最小面（注入内存版便于单测） */
export interface EventStoreBackend {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
  keys(prefix: string): Promise<string[]>;
}

/** 访问权终态判定（契约 D7：403/404 视为课程撤权或讲义不存在，停止重发） */
export function isDeniedError(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 403 || err.status === 404);
}

/** 批量发送周期（毫秒，§5.5：每 5 秒）；同一周期也承担 idle 检查 */
const EVENT_FLUSH_INTERVAL_MS = 5000;

/** 单次上报上限 */
const BATCH_MAX = 200;

/** 单批字节上限（sendBeacon 队列上限 64KiB，按 32KiB 切留余量） */
export const EVENT_BATCH_BYTES_MAX = 32 * 1024;

/** lecture 域空闲阈值（分钟级阅读空闲判定） */
const IDLE_THRESHOLD_LECTURE_MS = 300_000;

const POINTER_MOVE_THRESHOLD_PX = 10;
const POINTER_MOVE_THRESHOLD_SQ = POINTER_MOVE_THRESHOLD_PX ** 2;
const SCROLL_ACTIVITY_THROTTLE_MS = 200;

const EVENT_DB = "tutor-events";
const EVENT_STORE = "pending";

function keyPrefixOf(_scope: EventScope): string {
  return "events:lecture:";
}

function legacyKeyOf(_scope: EventScope): string {
  return "events:lecture";
}

/** 内存后端（jsdom 自动回退与单测隔离用；不持久） */
export function memoryEventStore(): EventStoreBackend {
  const map = new Map<string, unknown>();
  return {
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value);
    },
    del: async (key) => {
      map.delete(key);
    },
    keys: async (prefix) =>
      Array.from(map.keys()).filter((key) => key.startsWith(prefix)),
  };
}

function idbEventStore(): EventStoreBackend {
  const store = createStore(EVENT_DB, EVENT_STORE);
  return {
    get: (key) => get(key, store),
    set: (key, value) => set(key, value, store),
    del: (key) => del(key, store),
    keys: async (prefix) => {
      const all = await keys(store);
      return all.filter(
        (key): key is string =>
          typeof key === "string" && key.startsWith(prefix),
      );
    },
  };
}

let activeStore: EventStoreBackend | null = null;

export function installEventStore(backend: EventStoreBackend): void {
  activeStore = backend;
}

function store(): EventStoreBackend {
  if (activeStore === null) {
    activeStore =
      typeof indexedDB === "undefined" ? memoryEventStore() : idbEventStore();
  }
  return activeStore;
}

function randomId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID().slice(0, 8);
  }
  return Math.random().toString(36).slice(2, 10);
}

function eventBytes(event: LearningEvent): number {
  const text = JSON.stringify(event);
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  return new Blob([text]).size;
}

function chunkBatches(pending: readonly LearningEvent[]): LearningEvent[][] {
  const batches: LearningEvent[][] = [];
  let current: LearningEvent[] = [];
  const batchOverhead = JSON.stringify({ events: [] }).length - 1;
  let bytes = batchOverhead;
  for (const event of pending) {
    const size = eventBytes(event) + 1;
    if (
      current.length >= BATCH_MAX ||
      (current.length > 0 && bytes + size > EVENT_BATCH_BYTES_MAX)
    ) {
      batches.push(current);
      current = [];
      bytes = batchOverhead;
    }
    current.push(event);
    bytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export interface EventQueueApi {
  track(event: LearningEvent): void;
  flush(): Promise<void>;
  dispose(): void;
  isDenied(): boolean;
}

export type EventSender = (
  events: readonly LearningEvent[],
  viewId: string | null,
) => Promise<void>;

export type EventBeacon = (
  events: readonly LearningEvent[],
  viewId: string | null,
) => boolean;

export interface EventQueueOptions {
  scope: EventScope;
  owner?: EventOwner;
  onEvent?: (event: LearningEvent) => void;
  send?: EventSender;
  beacon?: EventBeacon | null;
  intervalMs?: number;
}

export function createEventQueueCore(
  options: EventQueueOptions,
  transport: {
    defaultSend(scope: EventScope): EventSender;
    defaultBeacon(scope: EventScope): EventBeacon;
    createScopedEventOutbox: ScopedEventOutboxFactory;
  },
): EventQueueApi {
  const { defaultSend, defaultBeacon, createScopedEventOutbox } = transport;
  const { scope } = options;
  const owner = options.owner ?? currentLearnerSession();
  const epoch = getLearnerSessionEpoch();
  const scoped =
    owner &&
    createScopedEventOutbox({
      scope,
      owner,
      store,
      isCurrent: () => epoch === getLearnerSessionEpoch(),
      send: options.send,
      beacon: options.beacon,
    });
  const intervalMs = options.intervalMs ?? EVENT_FLUSH_INTERVAL_MS;
  const viewId = randomId();
  const send: EventSender = options.send ?? defaultSend(scope);
  const beacon: EventBeacon | null =
    options.beacon === undefined ? defaultBeacon(scope) : options.beacon;

  const keyPrefix = keyPrefixOf(scope);
  const key = `${keyPrefix}${randomId()}`;
  const legacyKey = legacyKeyOf(scope);

  let queue: LearningEvent[] = [];
  let flushingPromise: Promise<void> | null = null;
  let pendingRerun = false;
  let denied = false;

  function inject(event: LearningEvent): void {
    if (denied || epoch !== getLearnerSessionEpoch()) return;
    queue.push(event);
    options.onEvent?.(event);
  }

  let netOnline = typeof navigator !== "undefined" ? navigator.onLine : true;

  function noteNet(online: boolean): void {
    if (online === netOnline) return;
    netOnline = online;
    inject({
      type: online ? "net_online" : "net_offline",
      clientTs: Date.now(),
    });
  }

  if (!netOnline) {
    inject({ type: "net_offline", clientTs: Date.now() });
  }

  const idleThresholdMs = IDLE_THRESHOLD_LECTURE_MS;
  let lastActiveAt = Date.now();
  let idleActive = false;

  function noteActivity(): void {
    const now = Date.now();
    lastActiveAt = now;
    if (idleActive) {
      idleActive = false;
      inject({ type: "idle_end", clientTs: now });
    }
  }

  function checkIdle(): void {
    if (idleActive) return;
    const now = Date.now();
    if (now - lastActiveAt >= idleThresholdMs) {
      idleActive = true;
      inject({ type: "idle_start", clientTs: now });
    }
  }

  let lastPointerX: number | null = null;
  let lastPointerY: number | null = null;
  function onPointerMove(event: Event): void {
    const { clientX, clientY } = event as MouseEvent;
    if (lastPointerX !== null && lastPointerY !== null) {
      const dx = clientX - lastPointerX;
      const dy = clientY - lastPointerY;
      lastPointerX = clientX;
      lastPointerY = clientY;
      if (dx * dx + dy * dy >= POINTER_MOVE_THRESHOLD_SQ) noteActivity();
      return;
    }
    lastPointerX = clientX;
    lastPointerY = clientY;
  }

  let lastScrollMark = 0;
  function onScrollActivity(): void {
    const now = Date.now();
    if (now - lastScrollMark < SCROLL_ACTIVITY_THROTTLE_MS) return;
    lastScrollMark = now;
    noteActivity();
  }

  function onActivity(): void {
    noteActivity();
  }

  interface PersistedEntry {
    key: string;
    events: LearningEvent[];
    viewId: string | null;
  }

  async function loadPersistedEntries(): Promise<PersistedEntry[]> {
    try {
      const backend = store();
      const scanned = new Set(await backend.keys(keyPrefix));
      scanned.add(legacyKey);
      const entries: PersistedEntry[] = [];
      for (const scanKey of scanned) {
        const value = (await backend.get(scanKey)) as
          | { events?: unknown; viewId?: unknown }
          | null
          | undefined;
        if (Array.isArray(value?.events)) {
          entries.push({
            key: scanKey,
            events: value.events as LearningEvent[],
            viewId: typeof value.viewId === "string" ? value.viewId : null,
          });
        }
      }
      return entries;
    } catch (err) {
      console.warn("事件离线仓读取失败（继续用内存队列）", err);
      return [];
    }
  }

  async function persist(
    targetKey: string,
    events: readonly LearningEvent[],
    sourceViewId: string | null,
  ): Promise<boolean> {
    try {
      await store().set(targetKey, {
        events: [...events],
        ...(sourceViewId !== null ? { viewId: sourceViewId } : {}),
      });
      return true;
    } catch (err) {
      console.warn("事件离线仓写入失败（事件留在内存队列）", err);
      return false;
    }
  }

  interface SendGroup {
    viewId: string | null;
    events: LearningEvent[];
    keys: string[];
  }

  function groupBySession(
    entries: readonly PersistedEntry[],
    own: readonly LearningEvent[],
  ): SendGroup[] {
    const groups = new Map<string | null, SendGroup>();
    const groupOf = (sessionId: string | null): SendGroup => {
      let group = groups.get(sessionId);
      if (group === undefined) {
        group = { viewId: sessionId, events: [], keys: [] };
        groups.set(sessionId, group);
      }
      return group;
    };
    for (const entry of entries) {
      const group = groupOf(entry.viewId);
      group.events.push(...entry.events);
      group.keys.push(entry.key);
    }
    if (own.length > 0) groupOf(viewId).events.push(...own);
    return [...groups.values()].filter((group) => group.events.length > 0);
  }

  async function deleteKeys(keysToDelete: readonly string[]): Promise<void> {
    for (const delKey of keysToDelete) {
      try {
        await store().del(delKey);
      } catch (err) {
        console.warn("事件离线仓清除失败（不影响发送）", err);
      }
    }
  }

  async function stopDenied(): Promise<void> {
    denied = true;
    pendingRerun = false;
    queue = [];
    let scanned: string[] = [];
    try {
      scanned = await store().keys(keyPrefix);
    } catch {
      scanned = [];
    }
    await deleteKeys([...scanned, key, legacyKey]);
  }

  async function sendGroup(
    group: SendGroup,
    useBeacon: boolean,
  ): Promise<{ failed: LearningEvent[]; denied: boolean }> {
    const failed: LearningEvent[] = [];
    for (const chunk of chunkBatches(group.events)) {
      try {
        if (useBeacon) {
          if (beacon === null || !beacon(chunk, group.viewId)) {
            failed.push(...chunk);
          }
        } else {
          await send(chunk, group.viewId);
        }
      } catch (err) {
        if (isDeniedError(err)) {
          console.warn("事件上报被拒（403/404），已停止讲义事件上报", err);
          return { failed, denied: true };
        }
        console.warn("事件批量上报失败（已留待重发）", err);
        failed.push(...chunk);
      }
    }
    return { failed, denied: false };
  }

  async function flushUnscopedOnce(): Promise<void> {
    if (denied || epoch !== getLearnerSessionEpoch()) return;
    const entries = await loadPersistedEntries();
    const own = queue;
    queue = [];
    const groups = groupBySession(entries, own);
    if (groups.length === 0) return;
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      const mine = groups.find((group) => group.viewId === viewId);
      if (mine !== undefined && !(await persist(key, mine.events, viewId))) {
        queue = [...own, ...queue];
      }
      return;
    }
    const useBeacon =
      typeof document !== "undefined" &&
      document.visibilityState === "hidden";
    for (const group of groups) {
      const result = await sendGroup(group, useBeacon);
      if (result.denied) {
        await stopDenied();
        return;
      }
      if (result.failed.length === 0) {
        await deleteKeys(group.keys);
        continue;
      }
      const isOwn = group.viewId === viewId;
      const firstKey = group.keys[0];
      const targetKey = isOwn ? key : (firstKey ?? key);
      const persistedOk = await persist(
        targetKey,
        result.failed,
        group.viewId,
      );
      if (!persistedOk) {
        if (isOwn) queue = [...result.failed, ...queue];
        continue;
      }
      await deleteKeys(group.keys.filter((k) => k !== targetKey));
    }
  }

  async function flushNow(): Promise<void> {
    if (scoped) {
      const own = queue;
      queue = [];
      await scoped.flush(chunkBatches(own), viewId);
      denied = scoped.isDenied();
      return;
    }
    if (denied || epoch !== getLearnerSessionEpoch()) return;
    if (flushingPromise !== null) {
      pendingRerun = true;
      return flushingPromise;
    }
    flushingPromise = (async () => {
      try {
        do {
          pendingRerun = false;
          await flushUnscopedOnce();
        } while (pendingRerun && !denied && epoch === getLearnerSessionEpoch());
      } finally {
        flushingPromise = null;
      }
    })();
    return flushingPromise;
  }

  const timer =
    typeof setInterval === "function"
      ? setInterval(() => {
          checkIdle();
          void flushNow();
        }, intervalMs)
      : null;

  function onVisibility(): void {
    if (typeof document === "undefined") return;
    if (document.visibilityState === "hidden") {
      inject({
        type: "lecture_hidden",
        clientTs: Date.now(),
        lectureId: scope.lectureId,
        viewId,
      });
      void flushNow();
    } else if (document.visibilityState === "visible") {
      checkIdle();
      inject({
        type: "lecture_visible",
        clientTs: Date.now(),
        lectureId: scope.lectureId,
        viewId,
      });
    }
  }

  function onOnline(): void {
    noteNet(true);
    void flushNow();
  }

  function onOffline(): void {
    noteNet(false);
    void flushNow();
  }

  function onPageHide(): void {
    inject({
      type: "lecture_hidden",
      clientTs: Date.now(),
      lectureId: scope.lectureId,
      viewId,
    });
    void flushNow();
  }

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibility);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    window.addEventListener("pointerdown", onActivity);
    window.addEventListener("keydown", onActivity);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("scroll", onScrollActivity, {
      capture: true,
      passive: true,
    });
  }

  if (
    typeof document !== "undefined" &&
    document.visibilityState === "visible"
  ) {
    inject({
      type: "lecture_visible",
      clientTs: Date.now(),
      lectureId: scope.lectureId,
      viewId,
    });
  }

  return {
    track(event: LearningEvent): void {
      if (denied) return;
      inject(event);
      if (queue.length >= BATCH_MAX) void flushNow();
    },
    flush: flushNow,
    dispose(): void {
      if (timer !== null) clearInterval(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("pagehide", onPageHide);
        window.removeEventListener("online", onOnline);
        window.removeEventListener("offline", onOffline);
        window.removeEventListener("pointerdown", onActivity);
        window.removeEventListener("keydown", onActivity);
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("scroll", onScrollActivity, {
          capture: true,
        } as EventListenerOptions);
      }
      inject({
        type: "lecture_hidden",
        clientTs: Date.now(),
        lectureId: scope.lectureId,
        viewId,
      });
      void flushNow();
    },
    isDenied(): boolean {
      return denied;
    },
  };
}
