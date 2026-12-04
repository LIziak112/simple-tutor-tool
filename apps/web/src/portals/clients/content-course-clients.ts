import {
  assignmentCheckDataSchema,
  type AssignmentCheckRequest,
  assignmentCreateDataSchema,
  type AssignmentCreateRequest,
  assignmentDetailDataSchema,
  type AssignmentUpdateRequest,
  type MediaUploadResult,
  mediaUploadResultSchema,
  teacherAssignmentListDataSchema,
  teacherAssignmentSchema,
} from "@tutor/contract";
import { z } from "zod";
import { callApiData } from "@/lib/api-response";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createAssignmentsClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api } = http;
  const path = (id: string) =>
    `/api/teacher/assignments/${encodeURIComponent(id)}`;
  return {
    fetchAssignmentsApi: (
      courseId: string | undefined,
      includeDeleted: boolean,
    ) =>
      api.request(teacherAssignmentListDataSchema, "/api/teacher/assignments", {
        query: { courseId, includeDeleted },
      }),
    fetchAssignmentDetailApi: (id: string) =>
      api.request(assignmentDetailDataSchema, path(id)),
    checkAssignmentApi: (request: AssignmentCheckRequest) =>
      api.request(
        assignmentCheckDataSchema,
        "/api/teacher/assignments/check",
        { method: "POST", json: request },
      ),
    createAssignmentApi: (request: AssignmentCreateRequest) =>
      api.request(assignmentCreateDataSchema, "/api/teacher/assignments", {
        method: "POST",
        json: request,
      }),
    updateAssignmentApi: (id: string, request: AssignmentUpdateRequest) =>
      api.request(teacherAssignmentSchema, path(id), {
        method: "PATCH",
        json: request,
      }),
    deleteAssignmentApi: (id: string) =>
      api.request(z.null(), path(id), { method: "DELETE", json: {} }),
  };
}

export function createMediaClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { fetch } = http;
  function postTeacherMediaApi(file: File): Promise<MediaUploadResult> {
    const form = new FormData();
    form.append("file", file);
    return callApiData(mediaUploadResultSchema, () =>
      fetch("/api/teacher/media", { method: "POST", body: form }),
    );
  }
  return { postTeacherMediaApi };
}
