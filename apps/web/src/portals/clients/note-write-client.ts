import {
  type StudentNotebookData,
  studentNotebookDataSchema,
} from "@tutor/contract";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createNoteWriteClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api } = http;
  function fetchStudentNotebookApi(
    questionId: string,
  ): Promise<StudentNotebookData> {
    return api.request(
      studentNotebookDataSchema,
      `/api/student/notebook/questions/${encodeURIComponent(questionId)}`,
    );
  }
  return {
    fetchStudentNotebookApi,
  };
}
