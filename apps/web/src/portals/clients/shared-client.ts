import {
  importCommitDataSchema,
  type ImportCommitData,
  sharedFileListSchema,
  type SharedFileList,
  type SharedImportRequest,
  sharedPreviewDataSchema,
  type SharedPreviewData,
  type SharedPreviewRequest,
  sharedPublishDataSchema,
  type SharedPublishData,
} from "@tutor/contract";
import { z } from "zod";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

const nullDataSchema = z.null();

export function createSharedClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api } = http;
  function fetchSharedFiles(): Promise<SharedFileList> {
    return api.request(sharedFileListSchema, "/api/teacher/shared");
  }
  function publishUnitToSharedApi(id: string): Promise<SharedPublishData> {
    return api.request(
      sharedPublishDataSchema,
      `/api/teacher/library/units/${encodeURIComponent(id)}/publish`,
      { method: "POST" },
    );
  }
  function publishLectureToSharedApi(id: string): Promise<SharedPublishData> {
    return api.request(
      sharedPublishDataSchema,
      `/api/teacher/library/lectures/${encodeURIComponent(id)}/publish`,
      { method: "POST" },
    );
  }
  function previewSharedFile(
    request: SharedPreviewRequest,
  ): Promise<SharedPreviewData> {
    return api.request(sharedPreviewDataSchema, "/api/teacher/shared/preview", {
      method: "POST",
      json: request,
    });
  }
  function importSharedFile(
    request: SharedImportRequest,
  ): Promise<ImportCommitData> {
    return api.request(importCommitDataSchema, "/api/teacher/shared/import", {
      method: "POST",
      json: request,
    });
  }
  function deleteSharedFileApi(filename: string): Promise<null> {
    return api.request(
      nullDataSchema,
      `/api/teacher/shared/${encodeURIComponent(filename)}`,
      { method: "DELETE" },
    );
  }
  function fetchAdminSharedFiles(): Promise<SharedFileList> {
    return api.request(sharedFileListSchema, "/api/admin/shared-files");
  }
  function deleteAdminSharedFileApi(filename: string): Promise<null> {
    return api.request(
      nullDataSchema,
      `/api/admin/shared-files/${encodeURIComponent(filename)}`,
      { method: "DELETE" },
    );
  }
  return {
    fetchSharedFiles,
    publishUnitToSharedApi,
    publishLectureToSharedApi,
    previewSharedFile,
    importSharedFile,
    deleteSharedFileApi,
    fetchAdminSharedFiles,
    deleteAdminSharedFileApi,
  };
}
