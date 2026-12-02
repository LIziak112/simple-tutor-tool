import {
  type CourseCreateRequest,
  type CourseData,
  courseDataSchema,
  type CourseUpdateRequest,
  type LectureDetail,
  lectureDetailSchema,
  type LectureUpdateData,
  lectureUpdateDataSchema,
  type LectureUpdateRequest,
  type QuestionDetail,
  questionDetailSchema,
  type QuestionUpdateData,
  questionUpdateDataSchema,
  type QuestionUpdateRequest,
  type ReorderRequest,
} from "@tutor/contract";
import { z } from "zod";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

const nullDataSchema = z.null();

export function createContentClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api } = http;
  function fetchQuestionDetail(id: string, unitId?: string): Promise<QuestionDetail> {
    return api.request(
      questionDetailSchema,
      `/api/teacher/questions/${encodeURIComponent(id)}`,
      { query: unitId === undefined ? {} : { unitId } },
    );
  }
  function updateQuestion(
    id: string,
    request: QuestionUpdateRequest,
    unitId?: string,
  ): Promise<QuestionUpdateData> {
    return api.request(
      questionUpdateDataSchema,
      `/api/teacher/questions/${encodeURIComponent(id)}`,
      { method: "PUT", json: request, query: unitId === undefined ? {} : { unitId } },
    );
  }
  function deleteQuestionApi(id: string): Promise<null> {
    return api.request(
      nullDataSchema,
      `/api/teacher/questions/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  }
  function fetchLectureDetail(id: string): Promise<LectureDetail> {
    return api.request(
      lectureDetailSchema,
      `/api/teacher/lectures/${encodeURIComponent(id)}`,
    );
  }
  function updateLecture(
    id: string,
    request: LectureUpdateRequest,
  ): Promise<LectureUpdateData> {
    return api.request(
      lectureUpdateDataSchema,
      `/api/teacher/lectures/${encodeURIComponent(id)}`,
      { method: "PUT", json: request },
    );
  }
  function deleteLectureApi(id: string): Promise<null> {
    return api.request(
      nullDataSchema,
      `/api/teacher/lectures/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  }
  function reorderContentApi(request: ReorderRequest): Promise<null> {
    return api.request(nullDataSchema, "/api/teacher/reorder", {
      method: "POST",
      json: request,
    });
  }
  function createCourseApi(request: CourseCreateRequest): Promise<CourseData> {
    return api.request(courseDataSchema, "/api/teacher/courses", {
      method: "POST",
      json: request,
    });
  }
  function updateCourseApi(
    id: string,
    request: CourseUpdateRequest,
  ): Promise<CourseData> {
    return api.request(
      courseDataSchema,
      `/api/teacher/courses/${encodeURIComponent(id)}`,
      { method: "PATCH", json: request },
    );
  }
  function deleteCourseApi(id: string): Promise<null> {
    return api.request(
      nullDataSchema,
      `/api/teacher/courses/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  }
  return {
    fetchQuestionDetail,
    updateQuestion,
    deleteQuestionApi,
    fetchLectureDetail,
    updateLecture,
    deleteLectureApi,
    reorderContentApi,
    createCourseApi,
    updateCourseApi,
    deleteCourseApi,
  };
}
