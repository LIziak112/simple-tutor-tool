import type { LearningEvent, LectureEvent } from "@tutor/contract";
import { currentDevice } from "@/lib/device-identity";
import type { EventOwner } from "@/lib/event-outbox-types";
import {
  isDeniedError,
  type EventScope,
  type EventStoreBackend,
} from "@/lib/event-queue-core";
import { randomUuid } from "@/lib/uuid";
import type { HttpRuntime } from "./http-runtime";

interface OutboxEntry {
  events: LearningEvent[];
  viewId: string;
  eventIds: string[];
}

let outboxSchemasLoader: Promise<typeof import("./scoped-event-outbox-schemas")> | null = null;
function loadOutboxSchemas() {
  return (outboxSchemasLoader ??= import("./scoped-event-outbox-schemas").catch((err) => {
    outboxSchemasLoader = null;
    throw err;
  }));
}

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
    const scopeId = scope.lectureId;
    const prefix = `events:v2:${JSON.stringify([owner.origin, owner.studentId, scope.kind, scopeId])}:`;
    const path = "/api/student/events/deliver";
    const inMemory = new Map<string, OutboxEntry>();
    let staging = Promise.resolve();
    let draining: Promise<void> | null = null;
    let rerun = false;
    let denied = false;

    const envelope = (entry: OutboxEntry) => ({
      events: entry.events as LectureEvent[],
      deviceId: currentDevice().deviceId,
      delivery: {
        ownerId: owner.studentId,
        lectureId: scopeId,
        eventIds: entry.eventIds,
      },
    });

    async function clearDeniedPrefix(backend: EventStoreBackend): Promise<void> {
      denied = true;
      rerun = false;
      inMemory.clear();
      let keysToDelete: string[] = [];
      try {
        keysToDelete = await backend.keys(prefix);
      } catch {
        keysToDelete = [];
      }
      for (const delKey of keysToDelete) {
        await backend.del(delKey).catch(() => onFailure?.("acknowledge"));
      }
    }

    async function acknowledge(entry: OutboxEntry): Promise<boolean> {
      if (send) {
        await send(entry.events, entry.viewId);
        return true;
      }
      const body = envelope(entry);
      const { learningEventBatchDataSchema } = await loadOutboxSchemas();
      const result = await api.request(learningEventBatchDataSchema, path, {
        method: "POST",
        json: body,
        signal: AbortSignal.timeout(30_000),
      });
      const acknowledged = new Set(result.acknowledgedIds);
      return entry.eventIds.every((id) => acknowledged.has(id));
    }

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
          } while (rerun && !denied);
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
        const keys = await backend.keys(prefix);
        const { storedOutboxEntrySchema } =
          keys.length > 0
            ? await loadOutboxSchemas()
            : { storedOutboxEntrySchema: null };
        for (const key of keys) {
          const parsed = storedOutboxEntrySchema!.safeParse(await backend.get(key));
          if (parsed.success) entries.set(key, parsed.data);
        }
      } catch {
        onFailure?.("read");
      }
      for (const [key, entry] of entries) {
        if (denied || !isCurrent()) break;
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
        } catch (err) {
          if (isDeniedError(err)) {
            await clearDeniedPrefix(backend);
            return;
          }
          onFailure?.("send");
          continue;
        }
        inMemory.delete(key);
        await backend.del(key).catch(() => onFailure?.("acknowledge"));
      }
    }

    function flush(batches: LearningEvent[][], viewId: string): Promise<void> {
      if (denied) return Promise.resolve();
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
      return staging.then(() => (denied ? undefined : drain()));
    }
    return { flush, isDenied: () => denied };
  };
}
