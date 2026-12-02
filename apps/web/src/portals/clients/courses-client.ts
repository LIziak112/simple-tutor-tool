import {
  type CourseDetailData,
  courseDetailDataSchema,
  type CourseItemsAddData,
  courseItemsAddDataSchema,
  type CourseItemsAddRequest,
  type CourseItemsReorderRequest,
  courseItemDataSchema,
  type CourseItemUpdateRequest,
  type CourseListData,
  courseListDataSchema,
  type CourseMembersRequest,
  type CourseStudentViewData,
  courseStudentViewDataSchema,
} from "@tutor/contract";
import { z } from "zod";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

const nullDataSchema = z.null();

export function createCoursesClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api } = http;
  function fetchTeacherCourses(archived: boolean): Promise<CourseListData> {
    return api.request(courseListDataSchema, "/api/teacher/courses", {
      query: { archived: archived ? "true" : undefined },
    });
  }
  function fetchCourseDetail(id: string): Promise<CourseDetailData> {
    return api.request(
      courseDetailDataSchema,
      `/api/teacher/courses/${encodeURIComponent(id)}`,
    );
  }
  function fetchCourseStudentView(
    courseId: string,
    studentId: string,
  ): Promise<CourseStudentViewData> {
    return api.request(
      courseStudentViewDataSchema,
      `/api/teacher/courses/${encodeURIComponent(courseId)}/student-view`,
      { query: { studentId } },
    );
  }
  function addCourseItemsApi(
    courseId: string,
    request: CourseItemsAddRequest,
  ): Promise<CourseItemsAddData> {
    return api.request(
      courseItemsAddDataSchema,
      `/api/teacher/courses/${encodeURIComponent(courseId)}/items`,
      { method: "POST", json: request },
    );
  }
  function reorderCourseItemsApi(
    courseId: string,
    request: CourseItemsReorderRequest,
  ): Promise<null> {
    return api.request(
      nullDataSchema,
      `/api/teacher/courses/${encodeURIComponent(courseId)}/items/order`,
      { method: "PUT", json: request },
    );
  }
  function updateCourseItemApi(
    id: string,
    request: CourseItemUpdateRequest,
  ): Promise<CourseDetailData["items"][number]> {
    return api.request(
      courseItemDataSchema,
      `/api/teacher/course-items/${encodeURIComponent(id)}`,
      { method: "PATCH", json: request },
    );
  }
  function deleteCourseItemApi(id: string): Promise<null> {
    return api.request(
      nullDataSchema,
      `/api/teacher/course-items/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  }
  function addCourseMembersApi(
    courseId: string,
    request: CourseMembersRequest,
  ): Promise<null> {
    return api.request(
      nullDataSchema,
      `/api/teacher/courses/${encodeURIComponent(courseId)}/members`,
      { method: "POST", json: request },
    );
  }
  function removeCourseMembersApi(
    courseId: string,
    request: CourseMembersRequest,
  ): Promise<null> {
    return api.request(
      nullDataSchema,
      `/api/teacher/courses/${encodeURIComponent(courseId)}/members`,
      { method: "DELETE", json: request },
    );
  }
  return {
    fetchTeacherCourses,
    fetchCourseDetail,
    fetchCourseStudentView,
    addCourseItemsApi,
    reorderCourseItemsApi,
    updateCourseItemApi,
    deleteCourseItemApi,
    addCourseMembersApi,
    removeCourseMembersApi,
  };
}
