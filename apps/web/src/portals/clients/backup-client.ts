import {
  backupRestoreResultSchema,
  type BackupRestoreResult,
  type CourseCatalogCommand,
  type CourseDetailData,
  courseItemDataSchema,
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
      throw new Error("连不上服务器，请检查网络或稍后重试");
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
  return {
    deleteReportApi,
    downloadBackupApi,
    restoreBackupApi,
    manageCourseCatalogApi,
  };
}
