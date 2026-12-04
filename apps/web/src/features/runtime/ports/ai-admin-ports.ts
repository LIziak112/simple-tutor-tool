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
  AiBatchCreateData,
  AiBatchReviewCreateRequest,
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
  AiMaterialUploadReceiptData,
  AiPolicyInheritableMode,
  AiPolicyOverrideData,
  AiPromptSettingsData,
  AiPromptSettingsPutRequest,
  AiQueueSummaryData,
  AiShareAccessStatusData,
  AiStatusData,
  AiTaskCreateRequest,
  AiTaskDetailData,
  AiTaskFollowupData,
  AiTaskFollowupRequest,
  AiTaskListData,
  AiTaskListQuery,
  AiTaskPublic,
  AiTaskShareData,
  AiTeacherAttemptRecordsData,
  AiTeacherSettingsData,
  AiTeacherSettingsPutRequest,
  AiTeacherTaskDetailData,
  BackupRestoreResult,
  CapabilityProfile,
  CourseCatalogCommand,
  CourseDetailData,
  QuestionProcessBatch,
  QuestionProcessRead,
  QuestionProcessStatus,
  ReviewV2Create,
  ReviewV2Detail,
  ReviewV2RunPublic,
  reviewV2PreviewSchema,
  StudentQuickButtonsData,
  StudentQuickButtonsPutRequest,
  TeacherPracticeFeedbackSettings,
  TeacherPracticeFeedbackSettingsUpdateRequest,
} from "@tutor/contract";
import type { z } from "zod";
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
  createStudentAiShareTicketApi(
    taskId: string,
    request?: { validHours?: number },
  ): Promise<AiTaskShareData>;
  revokeStudentAiShareTicketsApi(
    taskId: string,
  ): Promise<{ revokedCount: number }>;
  followupStudentAiTaskApi(
    taskId: string,
    request: AiTaskFollowupRequest,
  ): Promise<AiTaskFollowupData>;
  uploadStudentAiTaskMaterialsApi(
    taskId: string,
    pages: readonly {
      kind: "annotation" | "draft" | "formal_ink";
      pageIndex: number;
      pixelWidth: number;
      pixelHeight: number;
      png: Blob;
    }[],
  ): Promise<AiMaterialUploadReceiptData>;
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
  fetchTeacherAttemptAiRecordsApi(
    attemptId: string,
  ): Promise<AiTeacherAttemptRecordsData>;
  fetchTeacherAiTaskDetailApi(taskId: string): Promise<AiTeacherTaskDetailData>;
  teacherAiTaskMaterialPngUrl(taskId: string, materialId: string): string;
  fetchStudentQuickButtonsApi(): Promise<StudentQuickButtonsData>;
  saveStudentQuickButtonsApi(
    request: StudentQuickButtonsPutRequest,
  ): Promise<StudentQuickButtonsData>;
}

export interface AiTasksPorts {
  fetchStudentAiConnectionModelsApi(
    request: AiConnectionModelsRequest,
  ): Promise<AiConnectionModelsData>;
  fetchStudentAiShareAccessStatusApi(
    taskId: string,
  ): Promise<AiShareAccessStatusData>;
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
  createStudentAiBatchReviewApi(
    request: AiBatchReviewCreateRequest,
  ): Promise<AiBatchCreateData>;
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

export interface ReviewV2Ports {
  listReviewRuns(
    attemptId: string,
    signal: AbortSignal,
  ): Promise<ReviewV2RunPublic[]>;
  previewReviewRun(
    attemptId: string,
    input: ReviewV2Create,
    signal: AbortSignal,
  ): Promise<z.infer<typeof reviewV2PreviewSchema>>;
  createReviewRun(
    attemptId: string,
    input: ReviewV2Create,
    signal: AbortSignal,
  ): Promise<ReviewV2RunPublic>;
  readReviewRun(runId: string, signal: AbortSignal): Promise<ReviewV2Detail>;
  cancelReviewRun(
    runId: string,
    signal: AbortSignal,
  ): Promise<{ cancelled: true }>;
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
  questionProcessStatusApi(
    attemptId: string,
    method?: "GET" | "POST" | "DELETE",
    signal?: AbortSignal,
  ): Promise<QuestionProcessStatus | null>;
  uploadQuestionProcessApi(
    attemptId: string,
    batch: QuestionProcessBatch,
    signal: AbortSignal,
  ): Promise<{ acceptedThrough: number }>;
  fetchTeacherQuestionProcessApi(
    attemptId: string,
    questionId: string,
    signal: AbortSignal,
  ): Promise<QuestionProcessRead>;
}
