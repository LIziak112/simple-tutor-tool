import type { EventQueueApi, EventQueueOptions } from "@/lib/event-queue-core";

export interface PlatformPorts {
  sharedMemoMediaUrl(studentId: string, memoId: string): string;
  isEvidenceDownloadUrl(url: string | undefined): boolean;
  createEventQueue(options: EventQueueOptions): EventQueueApi;
}
