import { createAdministrationClient } from "./administration-client";
import { createAiConnectionsClient } from "./ai-connections-client";
import { createAiConversationsClient } from "./ai-conversations-client";
import { createAiPolicyClient } from "./ai-policy-client";
import { createReviewQueueClient } from "./ai-review-clients";
import { createAiTasksClient } from "./ai-tasks-client";
import { createAnalyticsClient } from "./analytics-client";
import { createAttachmentsClient } from "./attachments-client";
import { createBackupClient } from "./backup-client";
import { createContentClient } from "./content-client";
import {
  createAssignmentsClient,
  createMediaClient,
} from "./content-course-clients";
import { createCoursesClient } from "./courses-client";
import { createDevicesClient } from "./devices-client";
import { createExportClient } from "./export-client";
import { createGeneralClient } from "./general-client";
import type { HttpRuntime } from "./http-runtime";
import { createInkClient } from "./ink-client";
import { createInkProfilesClient } from "./ink-profiles-client";
import { createLearnerRecordsClient } from "./learner-records-client";
import { createLessonClient } from "./lesson-client";
import { createLibraryClient } from "./library-client";
import { createMemoSharingClient } from "./memo-sharing-client";
import { createMemosClient } from "./memos-client";
import { createNoteWriteClient } from "./note-write-client";
import { createPersonalSessionClient } from "./personal-session-client";
import { createPlatformClient } from "./platform-client";
import { createPracticeClient } from "./practice-client";
import { createPracticeMaterialsClient } from "./practice-materials-client";
import {
  createLearnerReportsClient,
  createLearningSourceClient,
  createReportsClient,
} from "./practice-record-clients";
import type { ClientServices } from "./service-types";
import {
  createAccountSettingsClient,
  createLearnerSessionClient,
  createStudentLinkClient,
} from "./session-auth-clients";
import { createSharedClient } from "./shared-client";
import { createStudentsClient } from "./students-client";
import { createTeacherRecordsClient } from "./teacher-records-client";
import { createTelemetryClient } from "./telemetry-client";

export function createClientServices(http: HttpRuntime): ClientServices {
  const deps = (): ClientServices => services;
  const services: ClientServices = {
    ...createPlatformClient(http),
    ...createTelemetryClient(http),
    ...createStudentLinkClient(http),
    ...createMemosClient(http),
    ...createMemoSharingClient(http),
    ...createAttachmentsClient(http),
    ...createDevicesClient(http),
    ...createReviewQueueClient(http),
    ...createLearningSourceClient(http),
    ...createPersonalSessionClient(http),
    ...createInkProfilesClient(http),
    ...createGeneralClient(http, deps),
    ...createContentClient(http, deps),
    ...createCoursesClient(http, deps),
    ...createStudentsClient(http, deps),
    ...createLearnerSessionClient(http, deps),
    ...createAssignmentsClient(http, deps),
    ...createPracticeClient(http, deps),
    ...createPracticeMaterialsClient(http, deps),
    ...createLessonClient(http, deps),
    ...createInkClient(http, deps),
    ...createNoteWriteClient(http, deps),
    ...createMediaClient(http, deps),
    ...createLibraryClient(http, deps),
    ...createAdministrationClient(http, deps),
    ...createSharedClient(http, deps),
    ...createTeacherRecordsClient(http, deps),
    ...createLearnerRecordsClient(http, deps),
    ...createAnalyticsClient(http, deps),
    ...createExportClient(http, deps),
    ...createAccountSettingsClient(http, deps),
    ...createAiPolicyClient(http, deps),
    ...createAiConnectionsClient(http, deps),
    ...createAiTasksClient(http, deps),
    ...createAiConversationsClient(http, deps),
    ...createReportsClient(http, deps),
    ...createLearnerReportsClient(http),
    ...createBackupClient(http, deps),
  };
  return Object.freeze(services);
}
export type { ClientServices } from "./service-types";
