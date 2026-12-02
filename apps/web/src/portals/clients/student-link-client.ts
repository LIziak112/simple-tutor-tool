import { studentMeDataSchema, type StudentMeData } from "@tutor/contract";
import type { HttpRuntime } from "./http-runtime";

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
