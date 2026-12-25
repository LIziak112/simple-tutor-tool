import type {
  AssignmentCheckData,
  AssignmentCheckRequest,
  AssignmentCreateData,
  AssignmentCreateRequest,
  AssignmentDetailData,
  AssignmentSealPreview,
  AssignmentUpdateRequest,
  Attachment,
  AttachmentListData,
  AttachmentUpdate,
  CourseCreateRequest,
  CourseData,
  CourseDetailData,
  CourseItemsAddData,
  CourseItemsAddRequest,
  CourseItemsReorderRequest,
  CourseItemUpdateRequest,
  CourseListData,
  CourseMembersRequest,
  CourseProgressData,
  CourseStudentViewData,
  CourseUpdateRequest,
  ImportCommitData,
  LectureDetail,
  LectureMetaData,
  LectureMetaUpdate,
  LectureUpdateData,
  LectureUpdateRequest,
  LibraryBatchData,
  LibraryBatchRequest,
  LibraryFolder,
  LibraryFolderCreate,
  LibraryFolderReorder,
  LibraryFolderUpdate,
  LibraryLectureList,
  LibraryUnitList,
  LibraryUsage,
  MediaUploadResult,
  QuestionDetail,
  QuestionUpdateData,
  QuestionUpdateRequest,
  ReorderRequest,
  SealExpiredAssignmentReceipt,
  SealExpiredAssignmentRequest,
  SharedFileList,
  SharedImportRequest,
  SharedPreviewData,
  SharedPreviewRequest,
  SharedPublishData,
  StudentAttachmentListData,
  TeacherAssignment,
  TeacherAssignmentListData,
  UnitMetaData,
  UnitMetaUpdate,
} from "@tutor/contract";
import type { LibraryListParams } from "@/features/runtime/client-types";
import type { UploadAttachmentOptions } from "./attachments-types";

export interface ContentPorts {
  fetchQuestionDetail(id: string, unitId?: string): Promise<QuestionDetail>;
  updateQuestion(
    id: string,
    request: QuestionUpdateRequest,
    unitId?: string,
  ): Promise<QuestionUpdateData>;
  deleteQuestionApi(id: string, unitId?: string): Promise<null>;
  fetchLectureDetail(id: string): Promise<LectureDetail>;
  updateLecture(
    id: string,
    request: LectureUpdateRequest,
  ): Promise<LectureUpdateData>;
  deleteLectureApi(id: string): Promise<null>;
  reorderContentApi(request: ReorderRequest): Promise<null>;
  createCourseApi(request: CourseCreateRequest): Promise<CourseData>;
  updateCourseApi(
    id: string,
    request: CourseUpdateRequest,
  ): Promise<CourseData>;
  deleteCourseApi(id: string): Promise<null>;
}

export interface CoursesPorts {
  fetchTeacherCourses(archived: boolean): Promise<CourseListData>;
  fetchCourseDetail(id: string): Promise<CourseDetailData>;
  fetchCourseStudentView(
    courseId: string,
    studentId: string,
  ): Promise<CourseStudentViewData>;
  addCourseItemsApi(
    courseId: string,
    request: CourseItemsAddRequest,
  ): Promise<CourseItemsAddData>;
  reorderCourseItemsApi(
    courseId: string,
    request: CourseItemsReorderRequest,
  ): Promise<null>;
  updateCourseItemApi(
    id: string,
    request: CourseItemUpdateRequest,
  ): Promise<CourseDetailData["items"][number]>;
  deleteCourseItemApi(id: string): Promise<null>;
  addCourseMembersApi(
    courseId: string,
    request: CourseMembersRequest,
  ): Promise<null>;
  removeCourseMembersApi(
    courseId: string,
    request: CourseMembersRequest,
  ): Promise<null>;
}

export interface LibraryPorts {
  fetchCourseProgressApi(courseId: string): Promise<CourseProgressData>;
  fetchLibraryFolders(): Promise<{ folders: LibraryFolder[] }>;
  createLibraryFolderApi(request: LibraryFolderCreate): Promise<LibraryFolder>;
  renameLibraryFolderApi(
    id: string,
    request: LibraryFolderUpdate,
  ): Promise<LibraryFolder>;
  deleteLibraryFolderApi(id: string): Promise<{
    movedLectures: number;
    movedUnits: number;
  }>;
  reorderLibraryFoldersApi(request: LibraryFolderReorder): Promise<null>;
  fetchLibraryLectures(params?: LibraryListParams): Promise<LibraryLectureList>;
  fetchLibraryUnits(params?: LibraryListParams): Promise<LibraryUnitList>;
  updateUnitMetaApi(id: string, request: UnitMetaUpdate): Promise<UnitMetaData>;
  deleteUnitApi(id: string): Promise<null>;
  restoreUnitApi(id: string): Promise<null>;
  purgeUnitApi(id: string): Promise<null>;
  updateLectureFolderApi(
    id: string,
    request: LectureMetaUpdate,
  ): Promise<LectureMetaData>;
  restoreLectureApi(id: string): Promise<null>;
  purgeLectureApi(id: string): Promise<null>;
  fetchUnitUsageApi(id: string): Promise<LibraryUsage>;
  fetchLectureUsageApi(id: string): Promise<LibraryUsage>;
  batchLibraryApi(request: LibraryBatchRequest): Promise<LibraryBatchData>;
  downloadExportMd(kind: "unit" | "lecture", id: string): Promise<void>;
  downloadTeachingPack(kind: "unit" | "lecture", id: string): Promise<void>;
}

export interface AssignmentsPorts {
  fetchAssignmentsApi(
    courseId: string | undefined,
    includeDeleted: boolean,
  ): Promise<TeacherAssignmentListData>;
  fetchAssignmentDetailApi(id: string): Promise<AssignmentDetailData>;
  fetchAssignmentSealPreviewApi?(
    id: string,
    signal?: AbortSignal,
  ): Promise<AssignmentSealPreview>;
  sealExpiredAssignmentApi?(
    request: SealExpiredAssignmentRequest,
  ): Promise<SealExpiredAssignmentReceipt>;
  checkAssignmentApi(
    request: AssignmentCheckRequest,
  ): Promise<AssignmentCheckData>;
  createAssignmentApi(
    request: AssignmentCreateRequest,
  ): Promise<AssignmentCreateData>;
  updateAssignmentApi(
    id: string,
    request: AssignmentUpdateRequest,
  ): Promise<TeacherAssignment>;
  deleteAssignmentApi(id: string): Promise<null>;
}

export interface AttachmentsPorts {
  listAttachmentsApi(courseId?: string): Promise<AttachmentListData>;
  updateAttachmentApi(id: string, patch: AttachmentUpdate): Promise<Attachment>;
  deleteAttachmentApi(id: string): Promise<null>;
  listStudentCourseAttachmentsApi(
    courseId: string,
  ): Promise<StudentAttachmentListData>;
  uploadAttachmentApi(
    file: File,
    options?: UploadAttachmentOptions,
  ): Promise<Attachment>;
}

export interface MediaPorts {
  postTeacherMediaApi(file: File): Promise<MediaUploadResult>;
}

export interface SharedPorts {
  fetchSharedFiles(): Promise<SharedFileList>;
  publishUnitToSharedApi(id: string): Promise<SharedPublishData>;
  publishLectureToSharedApi(id: string): Promise<SharedPublishData>;
  previewSharedFile(request: SharedPreviewRequest): Promise<SharedPreviewData>;
  importSharedFile(request: SharedImportRequest): Promise<ImportCommitData>;
  deleteSharedFileApi(filename: string): Promise<null>;
  fetchAdminSharedFiles(): Promise<SharedFileList>;
  deleteAdminSharedFileApi(filename: string): Promise<null>;
}
