import {
  contentTreeSchema,
  type ContentTree,
  importBatchDataSchema,
  type ImportBatchData,
  importCommitDataSchema,
  type ImportCommitData,
  type ImportCommitRequest,
  importPreviewBatchDataSchema,
  type ImportPreviewBatchData,
  type ImportPreviewBatchRequest,
  importPreviewDataSchema,
  type ImportPreviewData,
  type ImportPreviewRequest,
  publicConfigDataSchema,
  type PublicConfigData,
  publicSessionSnapshotSchema,
  type PublicSessionSnapshot,
  specFileContentTypes,
  type SpecFileName,
  teacherInfoSchema,
  type TeacherInfo,
  teacherLoginDataSchema,
  type TeacherLoginData,
  type TeacherLoginRequest,
  type TeacherRegisterRequest,
  type TeacherSetupRequest,
  teacherStatusDataSchema,
  type TeacherStatusData,
} from "@tutor/contract";
import { z } from "zod";
import type { HealthData } from "@/features/runtime/client-types";
import { invalidApiResponse } from "@/lib/api-response";
import { saveBlobAs } from "@/lib/save-blob";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

const healthDataSchema = z.object({ time: z.string() });
const nullDataSchema = z.null();

export function createGeneralClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api, fetch } = http;
  function fetchHealth(): Promise<HealthData> {
    return api.request(healthDataSchema, "/api/public/health");
  }

  function filenameFromDisposition(res: Response, fallback: string): string {
    const disposition = res.headers.get("content-disposition") ?? "";
    const star = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
    if (star !== undefined) {
      try {
        return decodeURIComponent(star);
      } catch {
        // 落到下方 filename= 解析
      }
    }
    const matched = /filename(?!\*)="?([^";]+)"?/i.exec(disposition)?.[1];
    return matched !== undefined && matched.length > 0 ? matched : fallback;
  }
  function fetchTeacherStatus(): Promise<TeacherStatusData> {
    return api.request(teacherStatusDataSchema, "/api/public/teacher/status");
  }
  function fetchPublicConfig(): Promise<PublicConfigData> {
    return api.request(publicConfigDataSchema, "/api/public/config");
  }
  function fetchPublicSession(
    signal?: AbortSignal,
  ): Promise<PublicSessionSnapshot> {
    return api.request(
      publicSessionSnapshotSchema,
      "/api/public/session",
      signal === undefined ? {} : { signal },
    );
  }
  async function fetchSpecFile(file: SpecFileName): Promise<string> {
    let res: Response;
    try {
      res = await fetch(`/api/public/spec/${encodeURIComponent(file)}`);
    } catch {
      throw new Error("连不上服务器，请检查网络或稍后重试");
    }
    if (res.status === 404) {
      throw new Error("规范文档不存在（spec 文件缺失，请检查服务端部署）");
    }
    if (!res.ok) throw invalidApiResponse(res.status);
    const contentType = res.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase();
    if (contentType !== specFileContentTypes[file].split(";")[0]) {
      throw new Error("规范文档响应格式无效");
    }
    const content = await res.text();
    if (!content.trim()) throw new Error("规范文档响应为空");
    return content;
  }
  function setupTeacher(request: TeacherSetupRequest): Promise<TeacherInfo> {
    return api.request(teacherInfoSchema, "/api/public/teacher/setup", {
      method: "POST",
      json: request,
    });
  }
  function loginTeacher(
    request: TeacherLoginRequest,
  ): Promise<TeacherLoginData> {
    return api.request(teacherLoginDataSchema, "/api/public/teacher/login", {
      method: "POST",
      json: request,
    });
  }
  function registerTeacher(
    request: TeacherRegisterRequest,
  ): Promise<TeacherInfo> {
    return api.request(teacherInfoSchema, "/api/public/teacher/register", {
      method: "POST",
      json: request,
    });
  }
  function logoutTeacher(): Promise<null> {
    return api.request(nullDataSchema, "/api/teacher/logout", {
      method: "POST",
    });
  }
  function fetchTeacherMe(signal?: AbortSignal): Promise<TeacherInfo> {
    return api.request(
      teacherInfoSchema,
      "/api/teacher/me",
      signal === undefined ? {} : { signal },
    );
  }
  function fetchContentTree(): Promise<ContentTree> {
    return api.request(contentTreeSchema, "/api/teacher/content");
  }
  function previewImport(
    request: ImportPreviewRequest,
  ): Promise<ImportPreviewData> {
    return api.request(importPreviewDataSchema, "/api/teacher/import/preview", {
      method: "POST",
      json: request,
    });
  }
  function commitImport(
    request: ImportCommitRequest,
  ): Promise<ImportCommitData> {
    return api.request(importCommitDataSchema, "/api/teacher/import/commit", {
      method: "POST",
      json: request,
    });
  }
  function previewImportBatch(
    request: ImportPreviewBatchRequest,
  ): Promise<ImportPreviewBatchData> {
    return api.request(
      importPreviewBatchDataSchema,
      "/api/teacher/import/preview-batch",
      { method: "POST", json: request },
    );
  }
  function fetchImportBatch(batchId: string): Promise<ImportBatchData> {
    return api.request(
      importBatchDataSchema,
      `/api/teacher/import/batches/${encodeURIComponent(batchId)}`,
    );
  }
  return {
    fetchHealth,
    saveBlobAs,
    fetchTeacherStatus,
    fetchPublicConfig,
    fetchPublicSession,
    fetchSpecFile,
    setupTeacher,
    loginTeacher,
    registerTeacher,
    logoutTeacher,
    fetchTeacherMe,
    fetchContentTree,
    previewImport,
    commitImport,
    previewImportBatch,
    fetchImportBatch,
    filenameFromDisposition,
  };
}
