import {
  backupRestoreResultSchema,
  type BackupRestoreResult,
  type CourseCatalogCommand,
  type CourseDetailData,
  courseItemDataSchema,
  type QuestionProcessBatch,
  type QuestionProcessRead,
  questionProcessReadSchema,
  type QuestionProcessStatus,
  questionProcessStatusSchema,
} from "@tutor/contract";
import { z } from "zod";
import { callApiData, throwShellError } from "@/lib/api-response";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

const nullDataSchema = z.null();
const courseCatalogDataSchema = z.union([
  courseItemDataSchema,
  z.object({ ok: z.literal(true) }),
]);
const questionProcessStatusDataSchema = questionProcessStatusSchema.nullable();
const questionProcessUploadDataSchema = z.object({
  acceptedThrough: z.number().int().nonnegative(),
});

type CourseCatalogData =
  | CourseDetailData["items"][number]
  | { readonly ok: true };

export function createBackupClient(
  http: HttpRuntime,
  deps: () => ClientServices,
) {
  const { api, fetch } = http;
  function deleteReportApi(reportId: string): Promise<null> {
    return api.request(
      nullDataSchema,
      `/api/teacher/reports/${encodeURIComponent(reportId)}`,
      { method: "DELETE" },
    );
  }
  async function downloadBackupApi(): Promise<string> {
    let res: Response;
    try {
      res = await fetch("/api/teacher/backup/download", { method: "GET" });
    } catch {
      throw new Error(
        "连不上服务器，请确认后端已启动（pnpm --filter server dev）后重试",
      );
    }
    if (!res.ok) await throwShellError(res);
    const filename = deps().filenameFromDisposition(res, "tutor-backup.zip");
    deps().saveBlobAs(await res.blob(), filename);
    return filename;
  }
  function restoreBackupApi(
    zip: File,
    password: string,
  ): Promise<BackupRestoreResult> {
    const form = new FormData();
    form.append("zip", zip);
    form.append("password", password);
    return callApiData(backupRestoreResultSchema, () =>
      fetch("/api/teacher/backup/restore", { method: "POST", body: form }),
    );
  }
  function manageCourseCatalogApi(
    courseId: string,
    request: CourseCatalogCommand,
  ): Promise<CourseCatalogData> {
    return api.request(
      courseCatalogDataSchema,
      `/api/teacher/courses/${encodeURIComponent(courseId)}/catalog`,
      { method: "POST", json: request },
    );
  }
  function questionProcessStatusApi(
    attemptId: string,
    method: "GET" | "POST" | "DELETE" = "GET",
    signal?: AbortSignal,
  ): Promise<QuestionProcessStatus | null> {
    return api.request(
      questionProcessStatusDataSchema,
      `/api/student/attempts/${encodeURIComponent(attemptId)}/question-process`,
      { method, ...(signal !== undefined ? { signal } : {}) },
    );
  }
  function uploadQuestionProcessApi(
    attemptId: string,
    batch: QuestionProcessBatch,
    signal: AbortSignal,
  ): Promise<{ acceptedThrough: number }> {
    return api.request(
      questionProcessUploadDataSchema,
      `/api/student/attempts/${encodeURIComponent(attemptId)}/question-process`,
      { method: "PUT", json: batch, signal },
    );
  }
  function fetchTeacherQuestionProcessApi(
    attemptId: string,
    questionId: string,
    signal: AbortSignal,
  ): Promise<QuestionProcessRead> {
    return api.request(
      questionProcessReadSchema,
      `/api/teacher/attempts/${encodeURIComponent(attemptId)}/questions/${encodeURIComponent(questionId)}/process`,
      { signal },
    );
  }
  return {
    deleteReportApi,
    downloadBackupApi,
    restoreBackupApi,
    manageCourseCatalogApi,
    questionProcessStatusApi,
    uploadQuestionProcessApi,
    fetchTeacherQuestionProcessApi,
  };
}
