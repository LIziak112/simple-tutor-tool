import {
  assignmentSealPreviewRequestSchema,
  assignmentSealPreviewSchema,
} from "@tutor/contract";
import type { ZodType } from "zod";
import { z } from "zod";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

const looseRecordSchema = z.unknown();

/**
 * Create read-only query overrides backed by `POST /portal/query`.
 * Uses `http.api.request(schema, ...)` with runtime validation where exact
 * `@tutor/contract` schemas match, avoiding legacy `/api/teacher/*`, `/api/student/*`,
 * and `/api/admin/*` GET calls during read-only navigation.
 */
export function createV22PortalQueryOverrides(
  http: HttpRuntime,
): Partial<ClientServices> {
  function queryV22<T>(
    schema: ZodType<T>,
    op: string,
    params: unknown = {},
    signal?: AbortSignal,
  ): Promise<T> {
    return http.api.request(schema, "/portal/query", {
      method: "POST",
      json: { op, params },
      ...(signal === undefined ? {} : { signal }),
    });
  }

  return {
    // Teacher & /p/manage read-only queries
    fetchContentTree: () =>
      queryV22(looseRecordSchema, "teacher.contentTree") as ReturnType<
        ClientServices["fetchContentTree"]
      >,
    fetchLibraryFolders: () =>
      queryV22(looseRecordSchema, "teacher.libraryFolders") as ReturnType<
        ClientServices["fetchLibraryFolders"]
      >,
    fetchLibraryLectures: (params) =>
      queryV22(
        looseRecordSchema,
        "teacher.libraryLectures",
        (params ?? {}) as Record<string, unknown>,
      ) as ReturnType<ClientServices["fetchLibraryLectures"]>,
    fetchLibraryUnits: (params) =>
      queryV22(
        looseRecordSchema,
        "teacher.libraryUnits",
        (params ?? {}) as Record<string, unknown>,
      ) as ReturnType<ClientServices["fetchLibraryUnits"]>,
    fetchUnitUsageApi: (id) =>
      queryV22(looseRecordSchema, "teacher.unitUsage", { id }) as ReturnType<
        ClientServices["fetchUnitUsageApi"]
      >,
    fetchLectureUsageApi: (id) =>
      queryV22(looseRecordSchema, "teacher.lectureUsage", { id }) as ReturnType<
        ClientServices["fetchLectureUsageApi"]
      >,
    fetchQuestionDetail: (id, unitId) =>
      queryV22(looseRecordSchema, "teacher.questionDetail", {
        id,
        unitId,
      }) as ReturnType<ClientServices["fetchQuestionDetail"]>,
    fetchLectureDetail: (id) =>
      queryV22(looseRecordSchema, "teacher.lectureDetail", {
        id,
      }) as ReturnType<ClientServices["fetchLectureDetail"]>,
    fetchTeacherCourses: (archived) =>
      queryV22(looseRecordSchema, "teacher.courses", {
        archived,
      }) as ReturnType<ClientServices["fetchTeacherCourses"]>,
    fetchCourseDetail: (id) =>
      queryV22(looseRecordSchema, "teacher.courseDetail", { id }) as ReturnType<
        ClientServices["fetchCourseDetail"]
      >,
    fetchCourseStudentView: (id, studentId) =>
      queryV22(looseRecordSchema, "teacher.courseStudentView", {
        id,
        studentId,
      }) as ReturnType<ClientServices["fetchCourseStudentView"]>,
    fetchCourseProgressApi: (id) =>
      queryV22(looseRecordSchema, "teacher.courseProgress", {
        id,
      }) as ReturnType<ClientServices["fetchCourseProgressApi"]>,
    fetchStudentsApi: (includeArchived) =>
      queryV22(looseRecordSchema, "teacher.students", {
        includeArchived,
      }) as ReturnType<ClientServices["fetchStudentsApi"]>,
    fetchAssignmentsApi: (courseId, includeDeleted) =>
      queryV22(looseRecordSchema, "teacher.assignments", {
        courseId,
        includeDeleted,
      }) as ReturnType<ClientServices["fetchAssignmentsApi"]>,
    fetchAssignmentDetailApi: (id) =>
      queryV22(looseRecordSchema, "teacher.assignmentDetail", {
        id,
      }) as ReturnType<ClientServices["fetchAssignmentDetailApi"]>,
    fetchAssignmentSealPreviewApi: (id, signal) =>
      queryV22(
        assignmentSealPreviewSchema.refine((data) => data.id === id),
        "teacher.assignmentSealPreview",
        assignmentSealPreviewRequestSchema.parse({ id }),
        signal,
      ),
    fetchTeacherAttemptsApi: (params) =>
      queryV22(
        looseRecordSchema,
        "teacher.attempts",
        { ...(params ?? {}) },
      ) as ReturnType<ClientServices["fetchTeacherAttemptsApi"]>,
    fetchTeacherAttemptDetailApi: (attemptId) =>
      queryV22(looseRecordSchema, "teacher.attemptDetail", {
        id: attemptId,
      }) as ReturnType<ClientServices["fetchTeacherAttemptDetailApi"]>,
    fetchPendingMarksApi: (params) =>
      queryV22(
        looseRecordSchema,
        "teacher.pendingMarks",
        (params ?? {}) as Record<string, unknown>,
      ) as ReturnType<ClientServices["fetchPendingMarksApi"]>,
    fetchAnalyticsOverviewApi: (params) =>
      queryV22(
        looseRecordSchema,
        "teacher.analyticsOverview",
        (params ?? {}) as Record<string, unknown>,
      ) as ReturnType<ClientServices["fetchAnalyticsOverviewApi"]>,
    fetchAnalyticsStudentApi: (studentId, params) =>
      queryV22(looseRecordSchema, "teacher.analyticsStudent", {
        studentId,
        ...(params ?? {}),
      }) as ReturnType<ClientServices["fetchAnalyticsStudentApi"]>,
    fetchQuestionReviewApi: (studentId, params) =>
      queryV22(looseRecordSchema, "teacher.questionReview", {
        studentId,
        ...(params ?? {}),
      }) as ReturnType<ClientServices["fetchQuestionReviewApi"]>,
    fetchAnalyticsQuestionsApi: (params) =>
      queryV22(
        looseRecordSchema,
        "teacher.analyticsQuestions",
        (params ?? {}) as Record<string, unknown>,
      ) as ReturnType<ClientServices["fetchAnalyticsQuestionsApi"]>,
    listAttachmentsApi: (params) =>
      queryV22(
        looseRecordSchema,
        "teacher.attachments",
        (params ?? {}) as Record<string, unknown>,
      ) as ReturnType<ClientServices["listAttachmentsApi"]>,
    fetchSharedFiles: () =>
      queryV22(looseRecordSchema, "teacher.sharedFiles") as ReturnType<
        ClientServices["fetchSharedFiles"]
      >,
    fetchBackupSnapshots: () =>
      queryV22(looseRecordSchema, "teacher.backupSnapshots") as ReturnType<
        ClientServices["fetchBackupSnapshots"]
      >,
    fetchApiToken: () =>
      queryV22(looseRecordSchema, "teacher.apiToken") as ReturnType<
        ClientServices["fetchApiToken"]
      >,
    fetchCapabilityProfile: () =>
      queryV22(looseRecordSchema, "teacher.capabilityProfile") as ReturnType<
        ClientServices["fetchCapabilityProfile"]
      >,
    fetchPracticeFeedbackSettings: () =>
      queryV22(
        looseRecordSchema,
        "teacher.practiceFeedbackSettings",
      ) as ReturnType<ClientServices["fetchPracticeFeedbackSettings"]>,
    fetchTeacherAiSettingsApi: () =>
      queryV22(looseRecordSchema, "teacher.aiSettings") as ReturnType<
        ClientServices["fetchTeacherAiSettingsApi"]
      >,
    fetchTeacherAiPromptsApi: () =>
      queryV22(looseRecordSchema, "teacher.aiPrompts") as ReturnType<
        ClientServices["fetchTeacherAiPromptsApi"]
      >,
    fetchAiPolicyOverrideApi: (subject) =>
      queryV22(looseRecordSchema, "teacher.aiPolicyOverride", {
        studentId: typeof subject === "string" ? subject : subject?.id,
        subject,
      }) as ReturnType<ClientServices["fetchAiPolicyOverrideApi"]>,
    fetchStudentReports: (params) =>
      queryV22(
        looseRecordSchema,
        "teacher.studentReports",
        typeof params === "string"
          ? { studentId: params }
          : (params ?? {}) as Record<string, unknown>,
      ) as ReturnType<ClientServices["fetchStudentReports"]>,
    fetchReportDetail: (id) =>
      queryV22(looseRecordSchema, "teacher.reportDetail", { id }) as ReturnType<
        ClientServices["fetchReportDetail"]
      >,
    sharedMemosApi: (studentId, cursor) =>
      queryV22(looseRecordSchema, "teacher.sharedMemos", {
        studentId,
        ...(cursor !== undefined ? { cursor } : {}),
      }) as ReturnType<ClientServices["sharedMemosApi"]>,
    previewLearningPackApi: (params) =>
      queryV22(
        looseRecordSchema,
        "teacher.learningPackPreview",
        (params ?? {}) as Record<string, unknown>,
      ) as ReturnType<ClientServices["previewLearningPackApi"]>,

    // Student & /p/learn read-only queries
    fetchStudentCoursesApi: () =>
      queryV22(looseRecordSchema, "student.courses") as ReturnType<
        ClientServices["fetchStudentCoursesApi"]
      >,
    fetchStudentCourseApi: (id) =>
      queryV22(looseRecordSchema, "student.courseDetail", { id }) as ReturnType<
        ClientServices["fetchStudentCourseApi"]
      >,
    listStudentCourseAttachmentsApi: (courseId) =>
      queryV22(looseRecordSchema, "student.courseAttachments", {
        courseId,
      }) as ReturnType<ClientServices["listStudentCourseAttachmentsApi"]>,
    fetchStudentLecturesApi: () =>
      queryV22(looseRecordSchema, "student.lectures") as ReturnType<
        ClientServices["fetchStudentLecturesApi"]
      >,
    fetchStudentLectureApi: (id, courseId) =>
      queryV22(looseRecordSchema, "student.lectureDetail", {
        id,
        courseId,
      }) as ReturnType<ClientServices["fetchStudentLectureApi"]>,
    fetchLessonLandingApi: (lectureId, courseId) =>
      queryV22(looseRecordSchema, "student.lessonLanding", {
        unitId: lectureId,
        ...(courseId !== undefined ? { courseId } : {}),
      }) as ReturnType<ClientServices["fetchLessonLandingApi"]>,
    fetchStudentAssignmentsApi: () =>
      queryV22(looseRecordSchema, "student.assignments") as ReturnType<
        ClientServices["fetchStudentAssignmentsApi"]
      >,
    fetchStudentRecordsApi: (params) =>
      queryV22(
        looseRecordSchema,
        "student.records",
        (params ?? {}) as Record<string, unknown>,
      ) as ReturnType<ClientServices["fetchStudentRecordsApi"]>,
    fetchStudentWrongQuestionsApi: (params) =>
      queryV22(
        looseRecordSchema,
        "student.wrongQuestions",
        (params ?? {}) as Record<string, unknown>,
      ) as ReturnType<ClientServices["fetchStudentWrongQuestionsApi"]>,
    fetchAttemptContextApi: (attemptId) =>
      queryV22(looseRecordSchema, "student.attemptContext", {
        attemptId,
      }) as ReturnType<ClientServices["fetchAttemptContextApi"]>,
    fetchStudentNotebookApi: (params) =>
      queryV22(
        looseRecordSchema,
        "student.notebook",
        typeof params === "string"
          ? { id: params }
          : (params ?? {}) as Record<string, unknown>,
      ) as ReturnType<ClientServices["fetchStudentNotebookApi"]>,
    listMemosApi: (params) =>
      queryV22(
        looseRecordSchema,
        "student.memos",
        (params ?? {}) as Record<string, unknown>,
      ) as ReturnType<ClientServices["listMemosApi"]>,
    memoTagSuggestionsApi: () =>
      queryV22(looseRecordSchema, "student.memoTags") as ReturnType<
        ClientServices["memoTagSuggestionsApi"]
      >,
    memoShareStateApi: (memoId) =>
      queryV22(looseRecordSchema, "student.memoShareState", {
        memoId,
      }) as ReturnType<ClientServices["memoShareStateApi"]>,
    memoSourceTargetApi: (params) =>
      queryV22(
        looseRecordSchema,
        "student.memoSourceTarget",
        typeof params === "string"
          ? { memoId: params }
          : (params ?? {}) as Record<string, unknown>,
      ) as ReturnType<ClientServices["memoSourceTargetApi"]>,
    memoSourceQuestionApi: (params) =>
      queryV22(
        looseRecordSchema,
        "student.memoSourceQuestion",
        typeof params === "string"
          ? { memoId: params }
          : (params ?? {}) as Record<string, unknown>,
      ) as ReturnType<ClientServices["memoSourceQuestionApi"]>,
    fetchMyReports: () =>
      queryV22(looseRecordSchema, "student.reports") as ReturnType<
        ClientServices["fetchMyReports"]
      >,
    fetchMyReport: (id) =>
      queryV22(looseRecordSchema, "student.reportDetail", { id }) as ReturnType<
        ClientServices["fetchMyReport"]
      >,
    fetchStudentAiConnectionsApi: () =>
      queryV22(looseRecordSchema, "student.aiConnections") as ReturnType<
        ClientServices["fetchStudentAiConnectionsApi"]
      >,
    fetchStudentAiStatusApi: (attemptId, questionId, signal) =>
      queryV22(
        looseRecordSchema,
        "student.aiStatus",
        { attemptId, questionId },
        signal,
      ) as ReturnType<ClientServices["fetchStudentAiStatusApi"]>,
    fetchStudentAiQueueSummaryApi: () =>
      queryV22(looseRecordSchema, "student.aiQueueSummary") as ReturnType<
        ClientServices["fetchStudentAiQueueSummaryApi"]
      >,
    listStudentAiQueueApi: (params) =>
      queryV22(
        looseRecordSchema,
        "student.aiTasks",
        (params ?? {}) as Record<string, unknown>,
      ) as ReturnType<ClientServices["listStudentAiQueueApi"]>,
    listStudentAiTasksApi: (params, signal) =>
      queryV22(
        looseRecordSchema,
        "student.aiTasks",
        (params ?? {}) as Record<string, unknown>,
        signal,
      ) as ReturnType<ClientServices["listStudentAiTasksApi"]>,
    fetchStudentAiTaskApi: (id, signal) =>
      queryV22(
        looseRecordSchema,
        "student.aiTaskDetail",
        { id },
        signal,
      ) as ReturnType<ClientServices["fetchStudentAiTaskApi"]>,
    listStudentAiAttemptReviewsApi: (params) =>
      queryV22(
        looseRecordSchema,
        "student.aiAttemptReviews",
        typeof params === "string"
          ? { attemptId: params }
          : (params ?? {}) as Record<string, unknown>,
      ) as ReturnType<ClientServices["listStudentAiAttemptReviewsApi"]>,
    fetchStudentAiAttemptReviewDetailApi: (id, signal) =>
      queryV22(
        looseRecordSchema,
        "student.aiAttemptReviewDetail",
        { id },
        signal,
      ) as ReturnType<ClientServices["fetchStudentAiAttemptReviewDetailApi"]>,
    fetchStudentAiAttemptReviewPreviewApi: (attemptId) =>
      queryV22(looseRecordSchema, "student.aiAttemptReviewPreview", {
        attemptId,
      }) as ReturnType<ClientServices["fetchStudentAiAttemptReviewPreviewApi"]>,
    fetchInkProfiles: (account) =>
      queryV22(
        z.object({ profiles: z.array(z.unknown()) }),
        "common.inkProfiles",
        { role: account?.role },
      ).then((d) => d.profiles) as ReturnType<
        ClientServices["fetchInkProfiles"]
      >,
    listDevicesApi: () =>
      queryV22(looseRecordSchema, "common.devices") as ReturnType<
        ClientServices["listDevicesApi"]
      >,
    resolveLearningContext: (params) =>
      queryV22(
        looseRecordSchema,
        "common.resolveLearningContext",
        (params ?? {}) as Record<string, unknown>,
      ) as ReturnType<ClientServices["resolveLearningContext"]>,

    // Admin /a read-only queries
    fetchAdminOverview: () =>
      queryV22(looseRecordSchema, "admin.overview") as ReturnType<
        ClientServices["fetchAdminOverview"]
      >,
    fetchAdminTeachers: (status) =>
      queryV22(looseRecordSchema, "admin.teachers", { status }) as ReturnType<
        ClientServices["fetchAdminTeachers"]
      >,
    fetchAdminSettings: () =>
      queryV22(looseRecordSchema, "admin.settings") as ReturnType<
        ClientServices["fetchAdminSettings"]
      >,
    fetchAdminSharedFiles: () =>
      queryV22(looseRecordSchema, "admin.sharedFiles") as ReturnType<
        ClientServices["fetchAdminSharedFiles"]
      >,
  };
}
