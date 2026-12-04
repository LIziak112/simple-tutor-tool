import type { AttemptEvent, LectureEvent } from "@tutor/contract";
import { currentDevice } from "@/lib/device-identity";
import {
  createEventQueueCore,
  type EventBeacon,
  type EventQueueApi,
  type EventQueueOptions,
  type EventScope,
  type EventSender,
} from "@/lib/event-queue-core";
import type { HttpRuntime } from "./http-runtime";
import { createScopedEventOutboxClient } from "./scoped-event-outbox-client";
import type { ClientServices } from "./service-types";

function scopeUrl(scope: EventScope): string {
  return scope.kind === "attempt"
    ? `/api/student/attempts/${encodeURIComponent(scope.attemptId)}/events`
    : "/api/student/events";
}

function createEventTransport(
  http: HttpRuntime,
  deps: () => ClientServices,
) {
  function defaultSend(scope: EventScope): EventSender {
    const { postAttemptEventsApi, postLectureEventsApi } = deps();
    return async (events, viewId) => {
      if (scope.kind === "attempt") {
        await postAttemptEventsApi(
          scope.attemptId,
          events as AttemptEvent[],
          viewId ?? undefined,
        );
        return;
      }
      await postLectureEventsApi(events as LectureEvent[]);
    };
  }

  function defaultBeacon(scope: EventScope): EventBeacon {
    return (events, viewId) => {
      if (http.signal.aborted) return false;
      if (
        typeof navigator === "undefined" ||
        navigator.sendBeacon === undefined
      )
        return false;
      const body =
        scope.kind === "attempt"
          ? { events: [...events], ...(viewId !== null ? { viewId } : {}) }
          : { events: [...events] };
      const blob = new Blob(
        [JSON.stringify({ ...body, deviceId: currentDevice().deviceId })],
        { type: "application/json" },
      );
      return navigator.sendBeacon(scopeUrl(scope), blob);
    };
  }

  return { defaultSend, defaultBeacon };
}

export function createTelemetryClient(
  http: HttpRuntime,
  deps: () => ClientServices,
) {
  const transport = {
    ...createEventTransport(http, deps),
    createScopedEventOutbox: createScopedEventOutboxClient(http),
  };
  return {
    createEventQueue: (options: EventQueueOptions): EventQueueApi =>
      createEventQueueCore(options, transport),
  };
}
