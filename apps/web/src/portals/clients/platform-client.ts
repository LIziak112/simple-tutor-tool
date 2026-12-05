import type { PlatformPorts } from "@/features/runtime/ports/platform";
import type { HttpRuntime } from "./http-runtime";

export function createPlatformClient(
  _http: HttpRuntime,
): Omit<PlatformPorts, "createEventQueue"> {
  return {
    sharedMemoMediaUrl: (studentId, memoId) =>
      `/api/teacher/students/${encodeURIComponent(studentId)}/memos/${encodeURIComponent(memoId)}/media`,
    isEvidenceDownloadUrl: (url) =>
      url?.startsWith("/api/teacher/note-versions/") ?? false,
  };
}
