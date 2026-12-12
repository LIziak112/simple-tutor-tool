import { saveBlobAs } from "@/lib/save-blob";
import type { HttpRuntime } from "./http-runtime";
import { createPlatformClient } from "./platform-client";
import type { ClientServices } from "./service-types";
import { createTelemetryClient } from "./telemetry-client";
import { createUploadSyncClient } from "./upload-sync-client";

type AsyncFn = (...args: never[]) => Promise<unknown>;

function lazyMethods<
  T extends object,
  const K extends keyof T & string,
>(keys: readonly K[], load: () => Promise<T>): Pick<T, K> {
  let pending: Promise<T> | null = null;
  const get = (): Promise<T> =>
    (pending ??= load().catch((err) => {
      pending = null;
      throw err;
    }));
  const out = {} as Pick<T, K>;
  for (const key of keys) {
    out[key] = ((...args: never[]) =>
      get().then((mod) => (mod[key] as AsyncFn)(...args))) as T[K];
  }
  return out;
}

function filenameFromDisposition(res: Response, fallback: string): string {
  const disposition = res.headers.get("content-disposition") ?? "";
  const star = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
  if (star !== undefined) {
    try {
      return decodeURIComponent(star);
    } catch {
      // 落到下方 filename= 解析
    }
  }
  const matched = /filename(?!\*)="?([^";]+)"?/i.exec(disposition)?.[1];
  return matched !== undefined && matched.length > 0 ? matched : fallback;
}

export function createClientServices(http: HttpRuntime): ClientServices {
  const deps = (): ClientServices => services;

  const loadContentCourse = () => import("./content-course-clients");
  const loadPracticeRecords = () => import("./practice-record-clients");
  const loadSessionAuth = () => import("./session-auth-clients");

  const services: ClientServices = {
    ...createPlatformClient(http),
    ...createTelemetryClient(http),
    ...createUploadSyncClient(http),
    saveBlobAs,
    filenameFromDisposition,
    fetchPublicSession: (signal?: AbortSignal) =>
      http.api.requestLazy(
        () =>
          import("@tutor/contract").then((m) => m.publicSessionSnapshotSchema),
        "/api/public/session",
        signal === undefined ? {} : { signal },
      ),
    ...lazyMethods(
      ["loginStudentByLinkApi"],
      () => loadSessionAuth().then((m) => m.createStudentLinkClient(http)),
    ),
    ...lazyMethods(
      ["listMemosApi", "createTextMemoApi", "deleteMemoApi"],
      () => import("./memos-client").then((m) => m.createMemosClient(http)),
    ),
    ...lazyMethods(
      [
        "memoTagSuggestionsApi",
        "memoSourceTargetApi",
        "memoSourceQuestionApi",
        "memoShareStateApi",
        "shareMemoApi",
        "revokeMemoShareApi",
        "sharedMemosApi",
      ],
      () =>
        import("./memo-sharing-client").then((m) =>
          m.createMemoSharingClient(http),
        ),
    ),
    ...lazyMethods(
      [
        "listAttachmentsApi",
        "updateAttachmentApi",
        "deleteAttachmentApi",
        "listStudentCourseAttachmentsApi",
      ],
      () =>
        import("./attachments-client").then((m) =>
          m.createAttachmentsClient(http),
        ),
    ),
    ...lazyMethods(
      [
        "listDevicesApi",
        "renameDeviceApi",
        "mergeDevicesApi",
        "revokeDeviceSessionsApi",
        "revokeUnassignedSessionsApi",
        "readDeviceSessionOwner",
      ],
      () => import("./devices-client").then((m) => m.createDevicesClient(http)),
    ),
    ...lazyMethods(
      [
        "listStudentAiAttemptReviewQueueApi",
        "fetchStudentAiAttemptReviewDetailApi",
      ],
      () =>
        import("./ai-review-clients").then((m) =>
          m.createReviewQueueClient(http),
        ),
    ),
    ...lazyMethods(
      ["resolveLearningContext"],
      () =>
        loadPracticeRecords().then((m) => m.createLearningSourceClient(http)),
    ),
    ...lazyMethods(
      [
        "registerPersonalApi",
        "loginPersonalApi",
        "checkPersonalSessionApi",
        "logoutPersonalApi",
      ],
      () =>
        import("./personal-session-client").then((m) =>
          m.createPersonalSessionClient(http),
        ),
    ),
    ...lazyMethods(
      ["fetchInkProfiles", "saveInkProfileApi", "deleteInkProfileApi"],
      () =>
        import("./ink-profiles-client").then((m) =>
          m.createInkProfilesClient(http),
        ),
    ),
    ...lazyMethods(
      [
        "fetchHealth",
        "fetchTeacherStatus",
        "fetchPublicConfig",
        "fetchSpecFile",
        "setupTeacher",
        "loginTeacher",
        "registerTeacher",
        "logoutTeacher",
        "fetchTeacherMe",
        "fetchContentTree",
        "previewImport",
        "commitImport",
        "previewImportBatch",
        "fetchImportBatch",
      ],
      () =>
        import("./general-client").then((m) => m.createGeneralClient(http, deps)),
    ),
    ...lazyMethods(
      [
        "fetchQuestionDetail",
        "updateQuestion",
        "deleteQuestionApi",
        "fetchLectureDetail",
        "updateLecture",
        "deleteLectureApi",
        "reorderContentApi",
        "createCourseApi",
        "updateCourseApi",
        "deleteCourseApi",
      ],
      () =>
        import("./content-client").then((m) => m.createContentClient(http, deps)),
    ),
    ...lazyMethods(
      [
        "fetchTeacherCourses",
        "fetchCourseDetail",
        "fetchCourseStudentView",
        "addCourseItemsApi",
        "reorderCourseItemsApi",
        "updateCourseItemApi",
        "deleteCourseItemApi",
        "addCourseMembersApi",
        "removeCourseMembersApi",
      ],
      () =>
        import("./courses-client").then((m) => m.createCoursesClient(http, deps)),
    ),
    fetchStudentsApi: (includeArchived: boolean) =>
      http.api.requestLazy(
        () => import("@tutor/contract").then((m) => m.studentListDataSchema),
        "/api/teacher/students",
        { query: { includeArchived: includeArchived ? "true" : undefined } },
      ),
    ...lazyMethods(
      [
        "createStudentApi",
        "updateStudentApi",
        "resetStudentPasswordApi",
        "resetStudentLinkApi",
      ],
      () =>
        import("./students-client").then((m) =>
          m.createStudentsClient(http, deps),
        ),
    ),
    ...lazyMethods(
      [
        "loginStudentApi",
        "fetchStudentMe",
        "logoutStudentApi",
        "fetchStudentAssignmentsApi",
        "fetchStudentLecturesApi",
        "fetchStudentCoursesApi",
        "fetchStudentCourseApi",
        "fetchStudentLectureApi",
      ],
      () =>
        loadSessionAuth().then((m) => m.createLearnerSessionClient(http, deps)),
    ),
    ...lazyMethods(
      [
        "fetchAssignmentsApi",
        "fetchAssignmentDetailApi",
        "checkAssignmentApi",
        "createAssignmentApi",
        "updateAssignmentApi",
        "deleteAssignmentApi",
      ],
      () =>
        loadContentCourse().then((m) => m.createAssignmentsClient(http, deps)),
    ),
    ...lazyMethods(
      ["startWrongPracticeApi"],
      () =>
        import("./practice-client").then((m) =>
          m.createPracticeClient(http, deps),
        ),
    ),
    ...lazyMethods(
      ["fetchAttemptContextApi"],
      () =>
        import("./practice-materials-client").then((m) =>
          m.createPracticeMaterialsClient(http, deps),
        ),
    ),
    ...lazyMethods(
      ["fetchLessonLandingApi"],
      () =>
        import("./lesson-client").then((m) => m.createLessonClient(http, deps)),
    ),
    ...lazyMethods(
      ["fetchStudentNotebookApi"],
      () =>
        import("./note-write-client").then((m) =>
          m.createNoteWriteClient(http, deps),
        ),
    ),
    ...lazyMethods(
      ["postTeacherMediaApi"],
      () => loadContentCourse().then((m) => m.createMediaClient(http, deps)),
    ),
    ...lazyMethods(
      [
        "fetchCourseProgressApi",
        "fetchLibraryFolders",
        "createLibraryFolderApi",
        "renameLibraryFolderApi",
        "deleteLibraryFolderApi",
        "reorderLibraryFoldersApi",
        "fetchLibraryLectures",
        "fetchLibraryUnits",
        "updateUnitMetaApi",
        "deleteUnitApi",
        "restoreUnitApi",
        "purgeUnitApi",
        "updateLectureFolderApi",
        "restoreLectureApi",
        "purgeLectureApi",
        "fetchUnitUsageApi",
        "fetchLectureUsageApi",
        "batchLibraryApi",
        "downloadExportMd",
        "downloadTeachingPack",
      ],
      () =>
        import("./library-client").then((m) => m.createLibraryClient(http, deps)),
    ),
    ...lazyMethods(
      [
        "fetchAdminTeachers",
        "createAdminTeacherApi",
        "updateAdminTeacherApi",
        "disableAdminTeacherApi",
        "enableAdminTeacherApi",
        "resetAdminTeacherPasswordApi",
        "fetchAdminSettings",
        "updateAdminSettingsApi",
        "fetchAdminOverview",
      ],
      () =>
        import("./administration-client").then((m) =>
          m.createAdministrationClient(http, deps),
        ),
    ),
    ...lazyMethods(
      [
        "fetchSharedFiles",
        "publishUnitToSharedApi",
        "publishLectureToSharedApi",
        "previewSharedFile",
        "importSharedFile",
        "deleteSharedFileApi",
        "fetchAdminSharedFiles",
        "deleteAdminSharedFileApi",
      ],
      () =>
        import("./shared-client").then((m) => m.createSharedClient(http, deps)),
    ),
    ...lazyMethods(
      [
        "fetchTeacherAttemptsApi",
        "fetchTeacherAttemptDetailApi",
        "fetchPendingMarksApi",
        "downloadTeacherExportCsv",
      ],
      () =>
        import("./teacher-records-client").then((m) =>
          m.createTeacherRecordsClient(http, deps),
        ),
    ),
    ...lazyMethods(
      ["fetchStudentRecordsApi", "fetchStudentWrongQuestionsApi"],
      () =>
        import("./learner-records-client").then((m) =>
          m.createLearnerRecordsClient(http, deps),
        ),
    ),
    ...lazyMethods(
      [
        "fetchQuestionReviewApi",
        "fetchAnalyticsOverviewApi",
        "fetchAnalyticsStudentApi",
        "fetchAnalyticsQuestionsApi",
      ],
      () =>
        import("./analytics-client").then((m) =>
          m.createAnalyticsClient(http, deps),
        ),
    ),
    ...lazyMethods(
      [
        "previewLearningPackApi",
        "downloadLearningPackApi",
        "downloadAttachmentApi",
      ],
      () =>
        import("./export-client").then((m) => m.createExportClient(http, deps)),
    ),
    ...lazyMethods(
      ["fetchBackupSnapshots", "fetchApiToken", "resetApiToken"],
      () =>
        loadSessionAuth().then((m) =>
          m.createAccountSettingsClient(http, deps),
        ),
    ),
    ...lazyMethods(
      [
        "fetchCapabilityProfile",
        "saveCapabilityProfile",
        "fetchPracticeFeedbackSettings",
        "savePracticeFeedbackSettings",
        "fetchTeacherAiSettingsApi",
        "saveTeacherAiSettingsApi",
        "fetchTeacherAiPromptsApi",
        "saveTeacherAiPromptsApi",
        "fetchAiPolicyOverrideApi",
        "putAiPolicyOverrideApi",
      ],
      () =>
        import("./ai-policy-client").then((m) =>
          m.createAiPolicyClient(http, deps),
        ),
    ),
    ...lazyMethods(
      [
        "fetchStudentAiConnectionsApi",
        "createStudentAiConnectionApi",
        "patchStudentAiConnectionApi",
        "deleteStudentAiConnectionApi",
        "testStudentAiConnectionApi",
      ],
      () =>
        import("./ai-connections-client").then((m) =>
          m.createAiConnectionsClient(http, deps),
        ),
    ),
    ...lazyMethods(
      [
        "fetchStudentAiConnectionModelsApi",
        "probeStudentAiConnectionApi",
        "fetchStudentAiStatusApi",
        "createStudentAiTaskApi",
        "fetchStudentAiAttemptReviewPreviewApi",
        "listStudentAiAttemptReviewsApi",
        "createStudentAiAttemptReviewApi",
        "postStudentAiAttemptReviewActionApi",
        "listStudentAiTasksApi",
        "fetchStudentAiTaskApi",
        "openStudentAiReplyApi",
      ],
      () =>
        import("./ai-tasks-client").then((m) =>
          m.createAiTasksClient(http, deps),
        ),
    ),
    ...lazyMethods(
      [
        "followupStudentAiTaskApi",
        "fetchStudentAiQueueSummaryApi",
        "listStudentAiQueueApi",
        "studentAiTaskActionApi",
      ],
      () =>
        import("./ai-conversations-client").then((m) =>
          m.createAiConversationsClient(http, deps),
        ),
    ),
    ...lazyMethods(
      ["fetchStudentReports", "fetchReportDetail"],
      () => loadPracticeRecords().then((m) => m.createReportsClient(http, deps)),
    ),
    ...lazyMethods(
      ["fetchMyReports", "fetchMyReport"],
      () =>
        loadPracticeRecords().then((m) => m.createLearnerReportsClient(http)),
    ),
    ...lazyMethods(
      [
        "deleteReportApi",
        "downloadBackupApi",
        "restoreBackupApi",
        "manageCourseCatalogApi",
      ],
      () =>
        import("./backup-client").then((m) => m.createBackupClient(http, deps)),
    ),
  };
  return Object.freeze(services);
}
export type { ClientServices } from "./service-types";
