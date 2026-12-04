import type {
  AnalyticsOverviewData,
  AnalyticsQuestionsData,
  AnalyticsStudentData,
  AttemptActivateData,
  AttemptActivateRequest,
  AttemptAnswerSaveData,
  AttemptAnswerSaveRequest,
  AttemptContextData,
  AttemptDetailData,
  AttemptEvent,
  AttemptFlagData,
  AttemptMaterialRevisions,
  AttemptOpenedQuery,
  AttemptStartData,
  AttemptSummary,
  AttemptWorkflowUpdateData,
  AttemptWriteProof,
  CourseAttemptStartOptions,
  HintOpenData,
  LearningContext,
  LearningContextRequest,
  LearningEventBatchData,
  LearningPackExportRequest,
  LearningPackPreviewData,
  LectureEvent,
  LessonLandingData,
  LessonQuestionSubmitData,
  LessonQuestionSubmitRequest,
  LessonRestartRequest,
  LessonStartData,
  MarkRequest,
  MarkResponseData,
  PendingMarkListData,
  PracticeQuestionFeedbackData,
  PracticeQuestionSubmitData,
  PracticeQuestionSubmitRequest,
  PracticeWorkflowStartOptions,
  PracticeWorkflowUpdateRequest,
  QuestionReviewData,
  ReportDetail,
  ReportListData,
  ReviewPackPreviewData,
  ReviewPackRole,
  SelfReviewData,
  SelfReviewRequest,
  StudentFlag,
  StudentRecordsData,
  StudentUnitLandingData,
  TeacherAttemptDetailData,
  TeacherAttemptListData,
  TeacherAttemptReplayData,
  WrongPracticeScope,
  WrongQuestionsData,
} from "@tutor/contract";
import type {
  AnalyticsFetchParams,
  PendingMarkListParams,
  QuestionReviewParams,
  StudentRecordsParams,
  TeacherAttemptListParams,
  TeacherExportCsvParams,
  WrongQuestionsParams,
} from "@/features/runtime/client-types";

export interface PracticePorts {
  fetchOpenedAttemptApi(
    query: AttemptOpenedQuery,
  ): Promise<{ attempt: AttemptSummary | null }>;
  activateAttemptApi(
    attemptId: string,
    request: AttemptActivateRequest,
  ): Promise<AttemptActivateData>;
  startAttemptApi(
    assignmentId: string,
    options?: PracticeWorkflowStartOptions,
  ): Promise<AttemptStartData>;
  fetchStudentUnitLandingApi(
    courseId: string,
    unitId: string,
  ): Promise<StudentUnitLandingData>;
  startCourseAttemptApi(
    courseId: string,
    unitId: string,
    options?: CourseAttemptStartOptions,
  ): Promise<AttemptStartData>;
  startWrongPracticeApi(
    questionIds: string[],
    options?: PracticeWorkflowStartOptions,
    scope?: WrongPracticeScope,
    operationId?: string,
  ): Promise<AttemptStartData>;
  saveAttemptAnswerApi(
    attemptId: string,
    questionId: string,
    answer: AttemptAnswerSaveRequest["answer"],
    sync?: Pick<
      AttemptAnswerSaveRequest,
      "baseRevision" | "mutationId" | "questionRevisionId" | "expectedFrozenAt"
    >,
  ): Promise<AttemptAnswerSaveData>;
  setStudentFlagApi(
    attemptId: string,
    questionId: string,
    flag: StudentFlag | null,
    proof?: AttemptWriteProof,
  ): Promise<AttemptFlagData>;
  fetchAttemptApi(
    attemptId: string,
    signal?: AbortSignal,
    cached?: AttemptDetailData,
  ): Promise<AttemptDetailData>;
  updateAttemptWorkflowApi(
    attemptId: string,
    input: PracticeWorkflowUpdateRequest,
  ): Promise<AttemptWorkflowUpdateData>;
}

export interface PracticeMaterialsPorts {
  fetchAttemptMaterialRevisionsApi(
    attemptId: string,
  ): Promise<AttemptMaterialRevisions>;
  fetchAttemptContextApi(attemptId: string): Promise<AttemptContextData>;
  openAttemptHintApi(
    attemptId: string,
    questionId: string,
    index: number,
    proof?: AttemptWriteProof,
  ): Promise<HintOpenData>;
}

export interface LessonPorts {
  fetchLessonLandingApi(
    lectureId: string,
    courseId?: string | undefined,
  ): Promise<LessonLandingData>;
  startLessonAttemptApi(
    lectureId: string,
    courseId?: string | undefined,
  ): Promise<LessonStartData>;
  submitLessonQuestionApi(
    attemptId: string,
    questionId: string,
    request: LessonQuestionSubmitRequest,
  ): Promise<LessonQuestionSubmitData>;
  submitPracticeQuestionApi(
    attemptId: string,
    questionId: string,
    request: PracticeQuestionSubmitRequest,
  ): Promise<PracticeQuestionSubmitData>;
  fetchPracticeQuestionFeedbackApi(
    attemptId: string,
    questionId: string,
  ): Promise<PracticeQuestionFeedbackData>;
  saveSelfReviewApi(
    attemptId: string,
    questionId: string,
    request: SelfReviewRequest,
  ): Promise<SelfReviewData>;
}

export interface LessonRestartPorts {
  restartLessonAttemptApi(
    lectureId: string,
    request?: LessonRestartRequest,
  ): Promise<LessonStartData>;
}

export interface EventsPorts {
  postAttemptEventsApi(
    attemptId: string,
    events: readonly AttemptEvent[],
    viewId?: string,
  ): Promise<LearningEventBatchData>;
  postLectureEventsApi(
    events: readonly LectureEvent[],
  ): Promise<LearningEventBatchData>;
}

export interface LearningSourcePorts {
  resolveLearningContext(
    reference: LearningContextRequest,
    signal?: AbortSignal,
  ): Promise<LearningContext>;
}

export interface LearnerRecordsPorts {
  fetchStudentRecordsApi(
    params: StudentRecordsParams,
  ): Promise<StudentRecordsData>;
  fetchStudentWrongQuestionsApi(
    params: WrongQuestionsParams,
  ): Promise<WrongQuestionsData>;
}

export interface TeacherRecordsPorts {
  fetchTeacherAttemptsApi(
    params: TeacherAttemptListParams,
  ): Promise<TeacherAttemptListData>;
  fetchTeacherAttemptDetailApi(
    attemptId: string,
  ): Promise<TeacherAttemptDetailData>;
  fetchTeacherAttemptReplayApi(
    attemptId: string,
  ): Promise<TeacherAttemptReplayData>;
  fetchPendingMarksApi(
    params: PendingMarkListParams,
  ): Promise<PendingMarkListData>;
  markResponseApi(
    responseId: string,
    request: MarkRequest,
  ): Promise<MarkResponseData>;
  downloadTeacherExportCsv(params: TeacherExportCsvParams): Promise<void>;
}

export interface AnalyticsPorts {
  fetchQuestionReviewApi(
    studentId: string,
    params: QuestionReviewParams,
  ): Promise<QuestionReviewData>;
  fetchAnalyticsOverviewApi(
    params?: AnalyticsFetchParams,
  ): Promise<AnalyticsOverviewData>;
  fetchAnalyticsStudentApi(
    studentId: string,
    params?: AnalyticsFetchParams,
  ): Promise<AnalyticsStudentData>;
  fetchAnalyticsQuestionsApi(
    params?: AnalyticsFetchParams,
  ): Promise<AnalyticsQuestionsData>;
}

export interface ReportsPorts {
  fetchStudentReports(studentId: string): Promise<ReportListData>;
  fetchReportDetail(reportId: string): Promise<ReportDetail>;
  fetchMyReports(): Promise<ReportListData>;
  fetchMyReport(reportId: string): Promise<ReportDetail>;
}

export interface ExportPorts {
  previewLearningPackApi(
    request: LearningPackExportRequest,
  ): Promise<LearningPackPreviewData>;
  downloadLearningPackApi(request: LearningPackExportRequest): Promise<string>;
  fetchReviewPackPreviewApi(
    role: ReviewPackRole,
    attemptId: string,
    questionId: string,
  ): Promise<ReviewPackPreviewData>;
  downloadReviewPackApi(
    role: ReviewPackRole,
    attemptId: string,
    questionId: string,
  ): Promise<string>;
  downloadAttachmentApi(url: string, filename: string): Promise<void>;
}
