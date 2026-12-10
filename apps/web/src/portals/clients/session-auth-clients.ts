import {
  backupSnapshotListDataSchema,
  type BackupSnapshotList,
  studentAssignmentListDataSchema,
  studentCourseDetailDataSchema,
  studentCourseListDataSchema,
  studentLectureDetailSchema,
  studentLectureListDataSchema,
  type StudentLoginRequest,
  type StudentMeData,
  studentMeDataSchema,
  teacherApiTokenDataSchema,
  type TeacherApiTokenData,
  teacherApiTokenResetDataSchema,
  type TeacherApiTokenResetData,
} from "@tutor/contract";
import { z } from "zod";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createAccountSettingsClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api } = http;
  function fetchBackupSnapshots(): Promise<BackupSnapshotList> {
    return api.request(
      backupSnapshotListDataSchema,
      "/api/teacher/backup/snapshots",
    );
  }
  function fetchApiToken(): Promise<TeacherApiTokenData> {
    return api.request(teacherApiTokenDataSchema, "/api/teacher/api-token");
  }
  function resetApiToken(): Promise<TeacherApiTokenResetData> {
    return api.request(teacherApiTokenResetDataSchema, "/api/teacher/api-token", {
      method: "POST",
    });
  }
  return { fetchBackupSnapshots, fetchApiToken, resetApiToken };
}

export function createLearnerSessionClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api } = http;
  return {
    loginStudentApi: (request: StudentLoginRequest) =>
      api.request(studentMeDataSchema, "/api/public/student/login", {
        method: "POST",
        json: request,
      }),
    fetchStudentMe: (signal?: AbortSignal) =>
      api.request(
        studentMeDataSchema,
        "/api/student/me",
        signal === undefined ? {} : { signal },
      ),
    logoutStudentApi: () =>
      api.request(z.null(), "/api/student/logout", { method: "POST", json: {} }),
    fetchStudentAssignmentsApi: () =>
      api.request(studentAssignmentListDataSchema, "/api/student/assignments"),
    fetchStudentLecturesApi: () =>
      api.request(studentLectureListDataSchema, "/api/student/lectures"),
    fetchStudentCoursesApi: () =>
      api.request(studentCourseListDataSchema, "/api/student/courses"),
    fetchStudentCourseApi: (id: string) =>
      api.request(
        studentCourseDetailDataSchema,
        `/api/student/courses/${encodeURIComponent(id)}`,
      ),
    fetchStudentLectureApi: (id: string, courseId?: string) =>
      api.request(
        studentLectureDetailSchema,
        `/api/student/lectures/${encodeURIComponent(id)}`,
        { query: { courseId } },
      ),
  };
}

export function createStudentLinkClient(http: HttpRuntime) {
  const { api } = http;
  function loginStudentByLinkApi(
    token: string,
    signal?: AbortSignal,
  ): Promise<StudentMeData> {
    return api.request(
      studentMeDataSchema,
      `/api/public/s/${encodeURIComponent(token)}`,
      signal === undefined ? {} : { signal },
    );
  }
  return { loginStudentByLinkApi };
}
