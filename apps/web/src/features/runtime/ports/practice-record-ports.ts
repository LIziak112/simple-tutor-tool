import type {
  AnalyticsOverviewData,
  AnalyticsQuestionsData,
  AnalyticsStudentData,
  AttemptContextData,
  AttemptStartData,
  LearningContext,
  LearningContextRequest,
  LearningPackExportRequest,
  LearningPackPreviewData,
  LessonLandingData,
  PendingMarkListData,
  PracticeWorkflowStartOptions,
  QuestionReviewData,
  ReportDetail,
  ReportListData,
  StudentRecordsData,
  TeacherAttemptDetailData,
  TeacherAttemptListData,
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
  startWrongPracticeApi(
    questionIds: string[],
    options?: PracticeWorkflowStartOptions,
    scope?: WrongPracticeScope,
    operationId?: string,
  ): Promise<AttemptStartData>;
}

export interface PracticeMaterialsPorts {
  fetchAttemptContextApi(attemptId: string): Promise<AttemptContextData>;
}

export interface LessonPorts {
  fetchLessonLandingApi(
    lectureId: string,
    courseId?: string | undefined,
  ): Promise<LessonLandingData>;
}

export interface LearningSourcePorts {
  resolveLearningContext(
    reference: LearningContextRequest,
    signal?: AbortSignal,
  ): Promise<LearningContext>;
}

export interface LearnerRecordsPorts {
  readonly wrongQuestionResolution?: "server";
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
  fetchPendingMarksApi(
    params: PendingMarkListParams,
  ): Promise<PendingMarkListData>;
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
  downloadAttachmentApi(url: string, filename: string): Promise<void>;
}
