import {
  type LearningPackExportRequest,
  learningPackPreviewDataSchema,
  type LearningPackPreviewData,
} from "@tutor/contract";
import { throwShellError } from "@/lib/api-response";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createExportClient(
  http: HttpRuntime,
  deps: () => ClientServices,
) {
  const { api, fetch } = http;
  function previewLearningPackApi(
    request: LearningPackExportRequest,
  ): Promise<LearningPackPreviewData> {
    return api.request(
      learningPackPreviewDataSchema,
      "/api/teacher/export/learning-pack/preview",
      { method: "POST", json: request },
    );
  }
  async function downloadLearningPackApi(
    request: LearningPackExportRequest,
  ): Promise<string> {
    let res: Response;
    try {
      res = await fetch("/api/teacher/export/learning-pack", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      });
    } catch {
      throw new Error("连不上服务器，请检查网络或稍后重试");
    }
    if (!res.ok) await throwShellError(res);
    const filename = deps().filenameFromDisposition(res, "learning-pack.zip");
    deps().saveBlobAs(await res.blob(), filename);
    return filename;
  }
  async function downloadAttachmentApi(
    url: string,
    filename: string,
  ): Promise<void> {
    let res: Response;
    try {
      res = await fetch(url);
    } catch {
      throw new Error("连不上服务器，请检查网络后重试");
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        "没有权限读取这张图片（登录可能已过期，请刷新页面后重试）",
      );
    }
    if (!res.ok) throw new Error(`图片下载失败（HTTP ${res.status}）`);
    deps().saveBlobAs(await res.blob(), filename);
  }
  return {
    previewLearningPackApi,
    downloadLearningPackApi,
    downloadAttachmentApi,
  };
}
