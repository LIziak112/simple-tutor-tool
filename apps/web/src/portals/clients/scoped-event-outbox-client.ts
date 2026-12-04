import { z } from "zod";
import {
  learningEventSchema,
  type AttemptEvent,
  type LearningEvent,
  type LectureEvent,
  learningEventBatchDataSchema,
} from "@tutor/contract";
import { ApiError } from "@/lib/api-response";
import { currentDevice } from "@/lib/device-identity";
import type { EventOwner } from "@/lib/event-outbox-types";
import type { EventScope, EventStoreBackend } from "@/lib/event-queue-core";
import { randomUuid } from "@/lib/uuid";
import type { HttpRuntime } from "./http-runtime";

interface OutboxEntry {
  events: LearningEvent[];
  viewId: string;
  eventIds: string[];
}

const storedEntry = z.object({
  events: z.array(learningEventSchema),
  viewId: z.string(),
  eventIds: z.array(z.string()),
}).refine(entry => entry.events.length === entry.eventIds.length);

export function createScopedEventOutboxClient(http: HttpRuntime) {
  const { api } = http;
  return function createScopedEventOutbox({
    scope,
    owner,
    store,
    isCurrent,
    send,
    beacon,
    onFailure,
  }: {
    onFailure?: (operation: "read" | "send" | "acknowledge" | "write") => void;
    scope: EventScope;
    owner: EventOwner;
    store: () => EventStoreBackend;
    isCurrent: () => boolean;
    send?:
      | ((events: readonly LearningEvent[], viewId: string) => Promise<void>)
      | undefined;
    beacon?:
      | ((events: readonly LearningEvent[], viewId: string) => boolean)
      | null
      | undefined;
  }) {
    const previousIsCurrent = isCurrent;
    isCurrent = () => previousIsCurrent() && !http.signal.aborted;
    const scopeId =
      scope.kind === "attempt" ? scope.attemptId : scope.lectureId;
    const prefix = `events:v2:${JSON.stringify([owner.origin, owner.studentId, scope.kind, scopeId])}:`;
    const path =
      scope.kind === "attempt"
        ? `/api/student/attempts/${encodeURIComponent(scopeId)}/events/deliver`
        : "/api/student/events/deliver";
    // 每次落盘建新键；其他标签页删已确认的旧键时不会擦掉本页新增的事件。
    const inMemory = new Map<string, OutboxEntry>();
    let staging = Promise.resolve();
    /** 在途的一轮发送；等它的人拿到的是「自己落盘的事件已经送过一轮」。 */
    let draining: Promise<void> | null = null;
    /** 在途这一轮取快照之后又有人落盘：结束后紧接着再跑一轮。 */
    let rerun = false;
    let denied = false;

    const envelope = (entry: OutboxEntry) => {
      const delivery = { ownerId: owner.studentId, eventIds: entry.eventIds };
      return scope.kind === "attempt"
        ? {
            events: entry.events as AttemptEvent[],
            viewId: entry.viewId,
            deviceId: currentDevice().deviceId,
            delivery,
          }
        : {
            events: entry.events as LectureEvent[],
            deviceId: currentDevice().deviceId,
            delivery: { ...delivery, lectureId: scopeId },
          };
    };

    async function acknowledge(entry: OutboxEntry): Promise<boolean> {
      if (send) {
        await send(entry.events, entry.viewId);
        return true;
      }
      const body = envelope(entry);
      const result = await api.request(
        learningEventBatchDataSchema,
        path,
        { method: "POST", json: body, signal: AbortSignal.timeout(30_000) },
      );
      const acknowledged = new Set(result.acknowledgedIds);
      return entry.eventIds.every((id) => acknowledged.has(id));
    }

    /**
     * 同一时刻只跑一轮。在途的一轮在开头取过快照，之后才落盘的事件不在其中；
     * 这时不另起并发的一轮，而是记一笔、让在途的那轮结束后接着再跑，并把同一个
     * promise 交给调用方——提交前等 flush 的人据此确信自己的事件已经送过一轮。
     */
    function drain(): Promise<void> {
      if (draining !== null) {
        rerun = true;
        return draining;
      }
      draining = (async () => {
        try {
          do {
            rerun = false;
            await drainOnce();
          } while (rerun);
        } finally {
          draining = null;
        }
      })();
      return draining;
    }

    async function drainOnce(): Promise<void> {
      if (denied || !isCurrent() || !navigator.onLine) return;
      const backend = store();
      const entries = new Map(inMemory);
      try {
        for (const key of await backend.keys(prefix)) {
          const parsed = storedEntry.safeParse(await backend.get(key));
          if (parsed.success) entries.set(key, parsed.data);
        }
      } catch {
        onFailure?.("read");
      }
      for (const [key, entry] of entries) {
        if (!isCurrent()) break;
        try {
          if (document.visibilityState === "hidden" && !inMemory.has(key)) {
            if (beacon) beacon(entry.events, entry.viewId);
            else if (beacon === undefined)
              navigator.sendBeacon?.(
                path,
                new Blob([JSON.stringify(envelope(entry))], {
                  type: "application/json",
                }),
              );
            continue;
          }
          if (!(await acknowledge(entry))) continue;
        } catch (error) {
          if (
            scope.kind === "attempt" &&
            error instanceof ApiError &&
            ((error.status === 403 && error.code !== "EVENT_ACCOUNT_CHANGED") ||
              error.code === "EVENT_TARGET_UNAVAILABLE" ||
              error.code === "ATTEMPT_ABANDONED")
          ) {
            // 键只属于当前账号和当前练习，其他范围仍可补发。
            denied = true;
            for (const pendingKey of entries.keys()) {
              inMemory.delete(pendingKey);
              await backend.del(pendingKey).catch(() => undefined);
            }
            break;
          }
          onFailure?.("send");
          continue;
        }
        inMemory.delete(key);
        await backend
          .del(key)
          .catch(() => onFailure?.("acknowledge"));
      }
    }

    function flush(batches: LearningEvent[][], viewId: string): Promise<void> {
      staging = staging.then(async () => {
        if (denied) return;
        for (const events of batches) {
          const key = `${prefix}${randomUuid()}`;
          inMemory.set(key, {
            events,
            viewId,
            eventIds: events.map(() => randomUuid()),
          });
        }
        for (const [key, entry] of inMemory) {
          try {
            await store().set(key, entry);
            inMemory.delete(key);
          } catch {
            onFailure?.("write");
          }
        }
      });
      return staging.then(drain);
    }
    return { flush, isDenied: () => denied };
  };
}
