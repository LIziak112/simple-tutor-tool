import type {
  BackupSnapshotList,
  ContentTree,
  Device,
  DeviceListData,
  DeviceMergeIntent,
  ImportBatchData,
  ImportCommitData,
  ImportCommitRequest,
  ImportPreviewBatchData,
  ImportPreviewBatchRequest,
  ImportPreviewData,
  ImportPreviewRequest,
  PersonalLoginRequest,
  PersonalLogoutData,
  PersonalRegisterRequest,
  PersonalSessionData,
  PersonalSessionRole,
  PublicConfigData,
  PublicSessionSnapshot,
  SpecFileName,
  StudentAssignmentListData,
  StudentCourseDetailData,
  StudentCourseListData,
  StudentCreateData,
  StudentCreateRequest,
  StudentLectureDetail,
  StudentLectureListData,
  StudentListData,
  StudentLoginRequest,
  StudentMeData,
  StudentResetLinkData,
  StudentResetPasswordData,
  StudentSummary,
  StudentUpdateRequest,
  TeacherApiTokenData,
  TeacherApiTokenResetData,
  TeacherInfo,
  TeacherLoginData,
  TeacherLoginRequest,
  TeacherRegisterRequest,
  TeacherSetupRequest,
  TeacherStatusData,
} from "@tutor/contract";
import type { HealthData } from "@/features/runtime/client-types";
import type { DeviceOwner } from "./devices-types";

export interface GeneralPorts {
  fetchHealth(): Promise<HealthData>;
  saveBlobAs(blob: Blob, filename: string): void;
  fetchTeacherStatus(): Promise<TeacherStatusData>;
  fetchPublicConfig(): Promise<PublicConfigData>;
  fetchPublicSession(signal?: AbortSignal): Promise<PublicSessionSnapshot>;
  fetchSpecFile(file: SpecFileName): Promise<string>;
  setupTeacher(request: TeacherSetupRequest): Promise<TeacherInfo>;
  loginTeacher(request: TeacherLoginRequest): Promise<TeacherLoginData>;
  registerTeacher(request: TeacherRegisterRequest): Promise<TeacherInfo>;
  logoutTeacher(): Promise<null>;
  fetchTeacherMe(signal?: AbortSignal): Promise<TeacherInfo>;
  fetchContentTree(): Promise<ContentTree>;
  previewImport(request: ImportPreviewRequest): Promise<ImportPreviewData>;
  commitImport(request: ImportCommitRequest): Promise<ImportCommitData>;
  previewImportBatch(
    request: ImportPreviewBatchRequest,
  ): Promise<ImportPreviewBatchData>;
  fetchImportBatch(batchId: string): Promise<ImportBatchData>;
}

export interface LearnerSessionPorts {
  loginStudentApi(request: StudentLoginRequest): Promise<StudentMeData>;
  fetchStudentMe(signal?: AbortSignal): Promise<StudentMeData>;
  logoutStudentApi(): Promise<null>;
  fetchStudentAssignmentsApi(): Promise<StudentAssignmentListData>;
  fetchStudentLecturesApi(): Promise<StudentLectureListData>;
  fetchStudentCoursesApi(): Promise<StudentCourseListData>;
  fetchStudentCourseApi(id: string): Promise<StudentCourseDetailData>;
  fetchStudentLectureApi(
    id: string,
    courseId?: string | undefined,
  ): Promise<StudentLectureDetail>;
}

export interface PersonalSessionPorts {
  registerPersonalApi(
    request: PersonalRegisterRequest,
  ): Promise<PersonalSessionData>;
  loginPersonalApi(request: PersonalLoginRequest): Promise<PersonalSessionData>;
  checkPersonalSessionApi(
    role: PersonalSessionRole,
  ): Promise<PersonalSessionData | null>;
  logoutPersonalApi(role: PersonalSessionRole): Promise<PersonalLogoutData>;
}

export interface StudentLinkPorts {
  loginStudentByLinkApi(
    token: string,
    signal?: AbortSignal,
  ): Promise<StudentMeData>;
}

export interface AccountSettingsPorts {
  fetchBackupSnapshots(): Promise<BackupSnapshotList>;
  fetchApiToken(): Promise<TeacherApiTokenData>;
  resetApiToken(): Promise<TeacherApiTokenResetData>;
}

export interface DevicesPorts {
  listDevicesApi(
    role: DeviceOwner["type"],
    signal?: AbortSignal,
  ): Promise<DeviceListData>;
  renameDeviceApi(
    role: DeviceOwner["type"],
    id: string,
    name: string | null,
    signal?: AbortSignal,
  ): Promise<Device>;
  mergeDevicesApi(
    role: DeviceOwner["type"],
    source: string,
    target: string,
    signal?: AbortSignal,
    intent?: DeviceMergeIntent,
  ): Promise<Device>;
  revokeDeviceSessionsApi(
    role: DeviceOwner["type"],
    id: string,
    signal?: AbortSignal,
  ): Promise<{ revoked: number }>;
  revokeUnassignedSessionsApi(
    role: DeviceOwner["type"],
    signal?: AbortSignal,
  ): Promise<{ revoked: number }>;
  readDeviceSessionOwner(
    role: DeviceOwner["type"],
    signal?: AbortSignal,
  ): Promise<string | null>;
}

export interface StudentsPorts {
  fetchStudentsApi(includeArchived: boolean): Promise<StudentListData>;
  createStudentApi(request: StudentCreateRequest): Promise<StudentCreateData>;
  updateStudentApi(
    id: string,
    request: StudentUpdateRequest,
  ): Promise<StudentSummary>;
  resetStudentPasswordApi(id: string): Promise<StudentResetPasswordData>;
  resetStudentLinkApi(id: string): Promise<StudentResetLinkData>;
}
