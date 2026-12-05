import type {
  AdminOverviewData,
  AdminSettingsData,
  AdminSettingsUpdateRequest,
  AdminTeacherCreateData,
  AdminTeacherCreateRequest,
  AdminTeacherListData,
  AdminTeacherResetPasswordData,
  AdminTeacherResetPasswordRequest,
  AdminTeacherSummary,
  AdminTeacherUpdateRequest,
  AiAttemptReviewAction,
  AiAttemptReviewCreateData,
  AiAttemptReviewCreateRequest,
  AiAttemptReviewDetailData,
  AiAttemptReviewListData,
  AiAttemptReviewPreviewData,
  AiAttemptReviewTaskPublic,
  AiConnectionCreateData,
  AiConnectionCreateRequest,
  AiConnectionDeleteData,
  AiConnectionListData,
  AiConnectionModelsData,
  AiConnectionModelsRequest,
  AiConnectionPatchData,
  AiConnectionPatchRequest,
  AiConnectionProbeData,
  AiConnectionProbeRequest,
  AiConnectionTestData,
  AiPolicyInheritableMode,
  AiPolicyOverrideData,
  AiPromptSettingsData,
  AiPromptSettingsPutRequest,
  AiQueueSummaryData,
  AiStatusData,
  AiTaskCreateRequest,
  AiTaskDetailData,
  AiTaskFollowupData,
  AiTaskFollowupRequest,
  AiTaskListData,
  AiTaskListQuery,
  AiTaskPublic,
  AiTeacherSettingsData,
  AiTeacherSettingsPutRequest,
  BackupRestoreResult,
  CapabilityProfile,
  CourseCatalogCommand,
  CourseDetailData,
  StudentQuickButtonsData,
  StudentQuickButtonsPutRequest,
  TeacherPracticeFeedbackSettings,
  TeacherPracticeFeedbackSettingsUpdateRequest,
} from "@tutor/contract";
import type { AiPolicySubjectRef } from "@/features/runtime/client-types";

export interface AiConnectionsPorts {
  fetchStudentAiConnectionsApi(): Promise<AiConnectionListData>;
  createStudentAiConnectionApi(
    request: AiConnectionCreateRequest,
  ): Promise<AiConnectionCreateData>;
  patchStudentAiConnectionApi(
    connectionId: string,
    request: AiConnectionPatchRequest,
  ): Promise<AiConnectionPatchData>;
  deleteStudentAiConnectionApi(
    connectionId: string,
  ): Promise<AiConnectionDeleteData>;
  testStudentAiConnectionApi(
    connectionId: string,
  ): Promise<AiConnectionTestData>;
}

export interface AiConversationsPorts {
  followupStudentAiTaskApi(
    taskId: string,
    request: AiTaskFollowupRequest,
  ): Promise<AiTaskFollowupData>;
  fetchStudentAiQueueSummaryApi(): Promise<AiQueueSummaryData>;
  listStudentAiQueueApi(
    query: Pick<AiTaskListQuery, "archived" | "limit" | "cursor">,
  ): Promise<AiTaskListData>;
  studentAiTaskActionApi(
    taskId: string,
    action: "cancel" | "resume" | "retry" | "archive",
  ): Promise<AiTaskPublic>;
}

export interface AiPolicyPorts {
  fetchCapabilityProfile(): Promise<CapabilityProfile>;
  saveCapabilityProfile(profile: CapabilityProfile): Promise<CapabilityProfile>;
  fetchPracticeFeedbackSettings(): Promise<TeacherPracticeFeedbackSettings>;
  savePracticeFeedbackSettings(
    request: TeacherPracticeFeedbackSettingsUpdateRequest,
  ): Promise<TeacherPracticeFeedbackSettings>;
  fetchTeacherAiSettingsApi(): Promise<AiTeacherSettingsData>;
  saveTeacherAiSettingsApi(
    request: AiTeacherSettingsPutRequest,
  ): Promise<AiTeacherSettingsData>;
  fetchTeacherAiPromptsApi(): Promise<AiPromptSettingsData>;
  saveTeacherAiPromptsApi(
    request: AiPromptSettingsPutRequest,
  ): Promise<AiPromptSettingsData>;
  fetchStudentAiPromptsApi(): Promise<AiPromptSettingsData>;
  saveStudentAiPromptsApi(
    request: AiPromptSettingsPutRequest,
  ): Promise<AiPromptSettingsData>;
  fetchAiPolicyOverrideApi(
    subject: AiPolicySubjectRef,
  ): Promise<AiPolicyOverrideData>;
  putAiPolicyOverrideApi(
    subject: AiPolicySubjectRef,
    mode: AiPolicyInheritableMode,
  ): Promise<AiPolicyOverrideData>;
  fetchStudentQuickButtonsApi(): Promise<StudentQuickButtonsData>;
  saveStudentQuickButtonsApi(
    request: StudentQuickButtonsPutRequest,
  ): Promise<StudentQuickButtonsData>;
}

export interface AiTasksPorts {
  fetchStudentAiConnectionModelsApi(
    request: AiConnectionModelsRequest,
  ): Promise<AiConnectionModelsData>;
  probeStudentAiConnectionApi(
    request: AiConnectionProbeRequest,
  ): Promise<AiConnectionProbeData>;
  fetchStudentAiStatusApi(
    attemptId: string,
    questionId: string,
  ): Promise<AiStatusData>;
  createStudentAiTaskApi(request: AiTaskCreateRequest): Promise<AiTaskPublic>;
  fetchStudentAiAttemptReviewPreviewApi(
    attemptId: string,
  ): Promise<AiAttemptReviewPreviewData>;
  listStudentAiAttemptReviewsApi(
    attemptId: string,
  ): Promise<AiAttemptReviewListData>;
  createStudentAiAttemptReviewApi(
    request: AiAttemptReviewCreateRequest,
  ): Promise<AiAttemptReviewCreateData>;
  postStudentAiAttemptReviewActionApi(
    taskId: string,
    action: AiAttemptReviewAction,
  ): Promise<AiAttemptReviewTaskPublic>;
  listStudentAiTasksApi(
    query: Pick<AiTaskListQuery, "attemptId" | "questionId">,
  ): Promise<AiTaskListData>;
  fetchStudentAiTaskApi(taskId: string): Promise<AiTaskDetailData>;
  openStudentAiReplyApi(taskId: string): Promise<AiTaskPublic>;
}

export interface ReviewQueuePorts {
  listStudentAiAttemptReviewQueueApi(
    archived: "exclude" | "only",
    attemptId?: string,
  ): Promise<AiAttemptReviewListData>;
  fetchStudentAiAttemptReviewDetailApi(
    taskId: string,
    signal: AbortSignal,
  ): Promise<AiAttemptReviewDetailData>;
}

export interface AdministrationPorts {
  fetchAdminTeachers(
    status: "all" | "active" | "disabled",
  ): Promise<AdminTeacherListData>;
  createAdminTeacherApi(
    request: AdminTeacherCreateRequest,
  ): Promise<AdminTeacherCreateData>;
  updateAdminTeacherApi(
    id: string,
    request: AdminTeacherUpdateRequest,
  ): Promise<AdminTeacherSummary>;
  disableAdminTeacherApi(id: string): Promise<AdminTeacherSummary>;
  enableAdminTeacherApi(id: string): Promise<AdminTeacherSummary>;
  resetAdminTeacherPasswordApi(
    id: string,
    request: AdminTeacherResetPasswordRequest,
  ): Promise<AdminTeacherResetPasswordData>;
  fetchAdminSettings(): Promise<AdminSettingsData>;
  updateAdminSettingsApi(
    request: AdminSettingsUpdateRequest,
  ): Promise<AdminSettingsData>;
  fetchAdminOverview(): Promise<AdminOverviewData>;
}

export interface BackupPorts {
  deleteReportApi(reportId: string): Promise<null>;
  downloadBackupApi(): Promise<string>;
  restoreBackupApi(zip: File, password: string): Promise<BackupRestoreResult>;
  manageCourseCatalogApi(
    courseId: string,
    request: CourseCatalogCommand,
  ): Promise<CourseDetailData["items"][number] | { readonly ok: true }>;
}
