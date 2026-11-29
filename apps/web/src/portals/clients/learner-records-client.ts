import {
  studentRecordsDataSchema,
  type StudentRecordsData,
  wrongQuestionsDataSchema,
  type WrongQuestionsData,
} from "@tutor/contract";
import type {
  StudentRecordsParams,
  WrongQuestionsParams,
} from "@/features/runtime/client-types";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createLearnerRecordsClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api } = http;
  function fetchStudentRecordsApi(
    params: StudentRecordsParams,
  ): Promise<StudentRecordsData> {
    return api.request(studentRecordsDataSchema, "/api/student/records", {
      query: {
        sort: params.sort,
        sourceType: params.sourceType,
        courseId: params.courseId,
        assignmentId: params.assignmentId,
        status: params.status,
        from: params.from,
        to: params.to,
        limit: params.limit,
        offset: params.offset,
      },
    });
  }
  function fetchStudentWrongQuestionsApi(
    params: WrongQuestionsParams,
  ): Promise<WrongQuestionsData> {
    return api.request(
      wrongQuestionsDataSchema,
      "/api/student/wrong-questions",
      {
        query: {
          knowledge: params.knowledge,
          includeResolved: params.includeResolved,
        },
      },
    );
  }
  return { fetchStudentRecordsApi, fetchStudentWrongQuestionsApi };
}
