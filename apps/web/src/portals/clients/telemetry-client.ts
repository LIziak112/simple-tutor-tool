import type { LectureEvent } from "@tutor/contract";
import { currentDevice } from "@/lib/device-identity";
import {
  createEventQueueCore,
  type EventBeacon,
  type EventQueueApi,
  type EventQueueOptions,
  type EventScope,
  type EventSender,
} from "@/lib/event-queue-core";
import { currentLearnerSession } from "@/lib/learner-session-epoch";
import { randomUuid } from "@/lib/uuid";
import type { HttpRuntime } from "./http-runtime";
import { createScopedEventOutboxClient } from "./scoped-event-outbox-client";

const LECTURE_DELIVERY_PATH = "/api/student/events/deliver";

function createEventTransport(http: HttpRuntime) {
  function buildPayload(scope: EventScope, events: readonly unknown[]) {
    const ownerId = currentLearnerSession()?.studentId ?? "anonymous";
    return {
      events: [...(events as LectureEvent[])],
      deviceId: currentDevice().deviceId,
      delivery: {
        ownerId,
        lectureId: scope.lectureId,
        eventIds: events.map(() => randomUuid()),
      },
    };
  }

  function defaultSend(scope: EventScope): EventSender {
    return async (events) => {
      const { learningEventBatchDataSchema } = await import("@tutor/contract");
      await http.api.request(
        learningEventBatchDataSchema,
        LECTURE_DELIVERY_PATH,
        {
          method: "POST",
          json: buildPayload(scope, events),
          signal: AbortSignal.timeout(30_000),
        },
      );
    };
  }

  function defaultBeacon(scope: EventScope): EventBeacon {
    return (events) => {
      if (http.signal.aborted) return false;
      if (
        typeof navigator === "undefined" ||
        navigator.sendBeacon === undefined
      )
        return false;
      const blob = new Blob([JSON.stringify(buildPayload(scope, events))], {
        type: "application/json",
      });
      return navigator.sendBeacon(LECTURE_DELIVERY_PATH, blob);
    };
  }

  return { defaultSend, defaultBeacon };
}

export function createTelemetryClient(http: HttpRuntime) {
  const transport = {
    ...createEventTransport(http),
    createScopedEventOutbox: createScopedEventOutboxClient(http),
  };
  return {
    createEventQueue: (options: EventQueueOptions): EventQueueApi =>
      createEventQueueCore(options, transport),
  };
}
