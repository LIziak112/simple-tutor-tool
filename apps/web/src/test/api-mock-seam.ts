/** 纯测试期 ApiServices 具名重导出接缝；零顶层 DOM 访问，生产代码严禁引用。 */
import { defaultClientServices } from "@/portals/clients/default-services";

export type * from "@/features/runtime/client-types";
export type * from "@/features/runtime/ports/attachments-types";
export type * from "@/features/runtime/ports/devices-types";
export * from "@/features/runtime/ports/memos-types";
export { ApiError } from "@/lib/api-response";

export const addCourseItemsApi = defaultClientServices.addCourseItemsApi;
export const addCourseMembersApi = defaultClientServices.addCourseMembersApi;
export const batchLibraryApi = defaultClientServices.batchLibraryApi;
export const checkAssignmentApi = defaultClientServices.checkAssignmentApi;
export const checkPersonalSessionApi =
  defaultClientServices.checkPersonalSessionApi;
export const commitImport = defaultClientServices.commitImport;
export const createAdminTeacherApi =
  defaultClientServices.createAdminTeacherApi;
export const createAssignmentApi = defaultClientServices.createAssignmentApi;
export const createCourseApi = defaultClientServices.createCourseApi;
export const createEventQueue = defaultClientServices.createEventQueue;
export const createLibraryFolderApi =
  defaultClientServices.createLibraryFolderApi;
export const createStudentAiAttemptReviewApi =
  defaultClientServices.createStudentAiAttemptReviewApi;
export const createStudentAiConnectionApi =
  defaultClientServices.createStudentAiConnectionApi;
export const createStudentAiTaskApi =
  defaultClientServices.createStudentAiTaskApi;
export const createStudentApi = defaultClientServices.createStudentApi;
export const createTextMemoApi = defaultClientServices.createTextMemoApi;
export const deleteAdminSharedFileApi =
  defaultClientServices.deleteAdminSharedFileApi;
export const deleteAssignmentApi = defaultClientServices.deleteAssignmentApi;
export const deleteAttachmentApi = defaultClientServices.deleteAttachmentApi;
export const deleteCourseApi = defaultClientServices.deleteCourseApi;
export const deleteCourseItemApi = defaultClientServices.deleteCourseItemApi;
export const deleteInkProfileApi = defaultClientServices.deleteInkProfileApi;
export const deleteLectureApi = defaultClientServices.deleteLectureApi;
export const deleteLibraryFolderApi =
  defaultClientServices.deleteLibraryFolderApi;
export const deleteMemoApi = defaultClientServices.deleteMemoApi;
export const deleteQuestionApi = defaultClientServices.deleteQuestionApi;
export const deleteReportApi = defaultClientServices.deleteReportApi;
export const deleteSharedFileApi = defaultClientServices.deleteSharedFileApi;
export const deleteStudentAiConnectionApi =
  defaultClientServices.deleteStudentAiConnectionApi;
export const deleteUnitApi = defaultClientServices.deleteUnitApi;
export const disableAdminTeacherApi =
  defaultClientServices.disableAdminTeacherApi;
export const downloadAttachmentApi =
  defaultClientServices.downloadAttachmentApi;
export const downloadBackupApi = defaultClientServices.downloadBackupApi;
export const downloadExportMd = defaultClientServices.downloadExportMd;
export const downloadLearningPackApi =
  defaultClientServices.downloadLearningPackApi;
export const downloadTeacherExportCsv =
  defaultClientServices.downloadTeacherExportCsv;
export const downloadTeachingPack = defaultClientServices.downloadTeachingPack;
export const enableAdminTeacherApi =
  defaultClientServices.enableAdminTeacherApi;
export const fetchAdminOverview = defaultClientServices.fetchAdminOverview;
export const fetchAdminSettings = defaultClientServices.fetchAdminSettings;
export const fetchAdminSharedFiles =
  defaultClientServices.fetchAdminSharedFiles;
export const fetchAdminTeachers = defaultClientServices.fetchAdminTeachers;
export const fetchAiPolicyOverrideApi =
  defaultClientServices.fetchAiPolicyOverrideApi;
export const fetchAnalyticsOverviewApi =
  defaultClientServices.fetchAnalyticsOverviewApi;
export const fetchAnalyticsQuestionsApi =
  defaultClientServices.fetchAnalyticsQuestionsApi;
export const fetchAnalyticsStudentApi =
  defaultClientServices.fetchAnalyticsStudentApi;
export const fetchApiToken = defaultClientServices.fetchApiToken;
export const fetchAssignmentDetailApi =
  defaultClientServices.fetchAssignmentDetailApi;
export const fetchAssignmentsApi = defaultClientServices.fetchAssignmentsApi;
export const fetchAttemptContextApi =
  defaultClientServices.fetchAttemptContextApi;
export const fetchBackupSnapshots = defaultClientServices.fetchBackupSnapshots;
export const fetchCapabilityProfile =
  defaultClientServices.fetchCapabilityProfile;
export const fetchContentTree = defaultClientServices.fetchContentTree;
export const fetchCourseDetail = defaultClientServices.fetchCourseDetail;
export const fetchCourseProgressApi =
  defaultClientServices.fetchCourseProgressApi;
export const fetchCourseStudentView =
  defaultClientServices.fetchCourseStudentView;
export const fetchHealth = defaultClientServices.fetchHealth;
export const fetchImportBatch = defaultClientServices.fetchImportBatch;
export const fetchInkProfiles = defaultClientServices.fetchInkProfiles;
export const fetchLectureDetail = defaultClientServices.fetchLectureDetail;
export const fetchLectureUsageApi = defaultClientServices.fetchLectureUsageApi;
export const fetchLessonLandingApi =
  defaultClientServices.fetchLessonLandingApi;
export const fetchLibraryFolders = defaultClientServices.fetchLibraryFolders;
export const fetchLibraryLectures = defaultClientServices.fetchLibraryLectures;
export const fetchLibraryUnits = defaultClientServices.fetchLibraryUnits;
export const fetchMyReport = defaultClientServices.fetchMyReport;
export const fetchMyReports = defaultClientServices.fetchMyReports;
export const fetchPendingMarksApi = defaultClientServices.fetchPendingMarksApi;
export const fetchPracticeFeedbackSettings =
  defaultClientServices.fetchPracticeFeedbackSettings;
export const fetchPublicConfig = defaultClientServices.fetchPublicConfig;
export const fetchQuestionDetail = defaultClientServices.fetchQuestionDetail;
export const fetchQuestionReviewApi =
  defaultClientServices.fetchQuestionReviewApi;
export const fetchReportDetail = defaultClientServices.fetchReportDetail;
export const fetchSharedFiles = defaultClientServices.fetchSharedFiles;
export const fetchSpecFile = defaultClientServices.fetchSpecFile;
export const fetchStudentAiAttemptReviewDetailApi =
  defaultClientServices.fetchStudentAiAttemptReviewDetailApi;
export const fetchStudentAiAttemptReviewPreviewApi =
  defaultClientServices.fetchStudentAiAttemptReviewPreviewApi;
export const fetchStudentAiConnectionModelsApi =
  defaultClientServices.fetchStudentAiConnectionModelsApi;
export const fetchStudentAiConnectionsApi =
  defaultClientServices.fetchStudentAiConnectionsApi;
export const fetchStudentAiPromptsApi =
  defaultClientServices.fetchStudentAiPromptsApi;
export const fetchStudentAiQueueSummaryApi =
  defaultClientServices.fetchStudentAiQueueSummaryApi;
export const fetchStudentAiStatusApi =
  defaultClientServices.fetchStudentAiStatusApi;
export const fetchStudentAiTaskApi =
  defaultClientServices.fetchStudentAiTaskApi;
export const fetchStudentAssignmentsApi =
  defaultClientServices.fetchStudentAssignmentsApi;
export const fetchStudentCourseApi =
  defaultClientServices.fetchStudentCourseApi;
export const fetchStudentCoursesApi =
  defaultClientServices.fetchStudentCoursesApi;
export const fetchStudentLectureApi =
  defaultClientServices.fetchStudentLectureApi;
export const fetchStudentLecturesApi =
  defaultClientServices.fetchStudentLecturesApi;
export const fetchStudentMe = defaultClientServices.fetchStudentMe;
export const fetchStudentNotebookApi =
  defaultClientServices.fetchStudentNotebookApi;
export const fetchStudentQuickButtonsApi =
  defaultClientServices.fetchStudentQuickButtonsApi;
export const fetchStudentRecordsApi =
  defaultClientServices.fetchStudentRecordsApi;
export const fetchStudentReports = defaultClientServices.fetchStudentReports;
export const fetchStudentWrongQuestionsApi =
  defaultClientServices.fetchStudentWrongQuestionsApi;
export const fetchStudentsApi = defaultClientServices.fetchStudentsApi;
export const fetchTeacherAiPromptsApi =
  defaultClientServices.fetchTeacherAiPromptsApi;
export const fetchTeacherAiSettingsApi =
  defaultClientServices.fetchTeacherAiSettingsApi;
export const fetchTeacherAttemptDetailApi =
  defaultClientServices.fetchTeacherAttemptDetailApi;
export const fetchTeacherAttemptsApi =
  defaultClientServices.fetchTeacherAttemptsApi;
export const fetchTeacherCourses = defaultClientServices.fetchTeacherCourses;
export const fetchTeacherMe = defaultClientServices.fetchTeacherMe;
export const fetchTeacherStatus = defaultClientServices.fetchTeacherStatus;
export const fetchUnitUsageApi = defaultClientServices.fetchUnitUsageApi;
export const followupStudentAiTaskApi =
  defaultClientServices.followupStudentAiTaskApi;
export const importSharedFile = defaultClientServices.importSharedFile;
export const isEvidenceDownloadUrl =
  defaultClientServices.isEvidenceDownloadUrl;
export const listAttachmentsApi = defaultClientServices.listAttachmentsApi;
export const listDevicesApi = defaultClientServices.listDevicesApi;
export const listMemosApi = defaultClientServices.listMemosApi;
export const listStudentAiAttemptReviewQueueApi =
  defaultClientServices.listStudentAiAttemptReviewQueueApi;
export const listStudentAiAttemptReviewsApi =
  defaultClientServices.listStudentAiAttemptReviewsApi;
export const listStudentAiQueueApi =
  defaultClientServices.listStudentAiQueueApi;
export const listStudentAiTasksApi =
  defaultClientServices.listStudentAiTasksApi;
export const listStudentCourseAttachmentsApi =
  defaultClientServices.listStudentCourseAttachmentsApi;
export const loginPersonalApi = defaultClientServices.loginPersonalApi;
export const loginStudentApi = defaultClientServices.loginStudentApi;
export const loginStudentByLinkApi =
  defaultClientServices.loginStudentByLinkApi;
export const loginTeacher = defaultClientServices.loginTeacher;
export const logoutPersonalApi = defaultClientServices.logoutPersonalApi;
export const logoutStudentApi = defaultClientServices.logoutStudentApi;
export const logoutTeacher = defaultClientServices.logoutTeacher;
export const manageCourseCatalogApi =
  defaultClientServices.manageCourseCatalogApi;
export const memoShareStateApi = defaultClientServices.memoShareStateApi;
export const memoSourceQuestionApi =
  defaultClientServices.memoSourceQuestionApi;
export const memoSourceTargetApi = defaultClientServices.memoSourceTargetApi;
export const memoTagSuggestionsApi =
  defaultClientServices.memoTagSuggestionsApi;
export const mergeDevicesApi = defaultClientServices.mergeDevicesApi;
export const openStudentAiReplyApi =
  defaultClientServices.openStudentAiReplyApi;
export const patchStudentAiConnectionApi =
  defaultClientServices.patchStudentAiConnectionApi;
export const postStudentAiAttemptReviewActionApi =
  defaultClientServices.postStudentAiAttemptReviewActionApi;
export const postTeacherMediaApi = defaultClientServices.postTeacherMediaApi;
export const previewImport = defaultClientServices.previewImport;
export const previewImportBatch = defaultClientServices.previewImportBatch;
export const previewLearningPackApi =
  defaultClientServices.previewLearningPackApi;
export const previewSharedFile = defaultClientServices.previewSharedFile;
export const probeStudentAiConnectionApi =
  defaultClientServices.probeStudentAiConnectionApi;
export const publishLectureToSharedApi =
  defaultClientServices.publishLectureToSharedApi;
export const publishUnitToSharedApi =
  defaultClientServices.publishUnitToSharedApi;
export const purgeLectureApi = defaultClientServices.purgeLectureApi;
export const purgeUnitApi = defaultClientServices.purgeUnitApi;
export const putAiPolicyOverrideApi =
  defaultClientServices.putAiPolicyOverrideApi;
export const readDeviceSessionOwner =
  defaultClientServices.readDeviceSessionOwner;
export const registerPersonalApi = defaultClientServices.registerPersonalApi;
export const registerTeacher = defaultClientServices.registerTeacher;
export const removeCourseMembersApi =
  defaultClientServices.removeCourseMembersApi;
export const renameDeviceApi = defaultClientServices.renameDeviceApi;
export const renameLibraryFolderApi =
  defaultClientServices.renameLibraryFolderApi;
export const reorderContentApi = defaultClientServices.reorderContentApi;
export const reorderCourseItemsApi =
  defaultClientServices.reorderCourseItemsApi;
export const reorderLibraryFoldersApi =
  defaultClientServices.reorderLibraryFoldersApi;
export const resetAdminTeacherPasswordApi =
  defaultClientServices.resetAdminTeacherPasswordApi;
export const resetApiToken = defaultClientServices.resetApiToken;
export const resetStudentLinkApi = defaultClientServices.resetStudentLinkApi;
export const resetStudentPasswordApi =
  defaultClientServices.resetStudentPasswordApi;
export const resolveLearningContext =
  defaultClientServices.resolveLearningContext;
export const restoreBackupApi = defaultClientServices.restoreBackupApi;
export const restoreLectureApi = defaultClientServices.restoreLectureApi;
export const restoreUnitApi = defaultClientServices.restoreUnitApi;
export const revokeDeviceSessionsApi =
  defaultClientServices.revokeDeviceSessionsApi;
export const revokeMemoShareApi = defaultClientServices.revokeMemoShareApi;
export const revokeUnassignedSessionsApi =
  defaultClientServices.revokeUnassignedSessionsApi;
export const saveBlobAs = defaultClientServices.saveBlobAs;
export const saveCapabilityProfile =
  defaultClientServices.saveCapabilityProfile;
export const saveInkProfileApi = defaultClientServices.saveInkProfileApi;
export const savePracticeFeedbackSettings =
  defaultClientServices.savePracticeFeedbackSettings;
export const saveStudentAiPromptsApi =
  defaultClientServices.saveStudentAiPromptsApi;
export const saveStudentQuickButtonsApi =
  defaultClientServices.saveStudentQuickButtonsApi;
export const saveTeacherAiPromptsApi =
  defaultClientServices.saveTeacherAiPromptsApi;
export const saveTeacherAiSettingsApi =
  defaultClientServices.saveTeacherAiSettingsApi;
export const setupTeacher = defaultClientServices.setupTeacher;
export const shareMemoApi = defaultClientServices.shareMemoApi;
export const sharedMemoMediaUrl = defaultClientServices.sharedMemoMediaUrl;
export const sharedMemosApi = defaultClientServices.sharedMemosApi;
export const startWrongPracticeApi =
  defaultClientServices.startWrongPracticeApi;
export const studentAiTaskActionApi =
  defaultClientServices.studentAiTaskActionApi;
export const testStudentAiConnectionApi =
  defaultClientServices.testStudentAiConnectionApi;
export const updateAdminSettingsApi =
  defaultClientServices.updateAdminSettingsApi;
export const updateAdminTeacherApi =
  defaultClientServices.updateAdminTeacherApi;
export const updateAssignmentApi = defaultClientServices.updateAssignmentApi;
export const updateAttachmentApi = defaultClientServices.updateAttachmentApi;
export const updateCourseApi = defaultClientServices.updateCourseApi;
export const updateCourseItemApi = defaultClientServices.updateCourseItemApi;
export const updateLecture = defaultClientServices.updateLecture;
export const updateLectureFolderApi =
  defaultClientServices.updateLectureFolderApi;
export const updateQuestion = defaultClientServices.updateQuestion;
export const updateStudentApi = defaultClientServices.updateStudentApi;
export const updateUnitMetaApi = defaultClientServices.updateUnitMetaApi;
export const uploadAttachmentApi = defaultClientServices.uploadAttachmentApi;
export const uploadMemoMediaApi = defaultClientServices.uploadMemoMediaApi;
