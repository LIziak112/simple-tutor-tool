import {
  studentCreateDataSchema,
  type StudentCreateData,
  type StudentCreateRequest,
  studentListDataSchema,
  type StudentListData,
  studentResetLinkDataSchema,
  type StudentResetLinkData,
  studentResetPasswordDataSchema,
  type StudentResetPasswordData,
  studentSummarySchema,
  type StudentSummary,
  type StudentUpdateRequest,
} from "@tutor/contract";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createStudentsClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api } = http;
  function fetchStudentsApi(
    includeArchived: boolean,
  ): Promise<StudentListData> {
    return api.request(studentListDataSchema, "/api/teacher/students", {
      query: { includeArchived: includeArchived ? "true" : undefined },
    });
  }
  function createStudentApi(
    request: StudentCreateRequest,
  ): Promise<StudentCreateData> {
    return api.request(studentCreateDataSchema, "/api/teacher/students", {
      method: "POST",
      json: request,
    });
  }
  function updateStudentApi(
    id: string,
    request: StudentUpdateRequest,
  ): Promise<StudentSummary> {
    return api.request(
      studentSummarySchema,
      `/api/teacher/students/${encodeURIComponent(id)}`,
      { method: "PATCH", json: request },
    );
  }
  function resetStudentPasswordApi(
    id: string,
  ): Promise<StudentResetPasswordData> {
    return api.request(
      studentResetPasswordDataSchema,
      `/api/teacher/students/${encodeURIComponent(id)}/reset-password`,
      { method: "POST" },
    );
  }
  function resetStudentLinkApi(id: string): Promise<StudentResetLinkData> {
    return api.request(
      studentResetLinkDataSchema,
      `/api/teacher/students/${encodeURIComponent(id)}/reset-link`,
      { method: "POST" },
    );
  }
  return {
    fetchStudentsApi,
    createStudentApi,
    updateStudentApi,
    resetStudentPasswordApi,
    resetStudentLinkApi,
  };
}
