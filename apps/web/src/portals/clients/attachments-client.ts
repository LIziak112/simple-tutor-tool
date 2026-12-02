import {
  type Attachment,
  attachmentListDataSchema,
  type AttachmentListData,
  attachmentSchema,
  type AttachmentUpdate,
  studentAttachmentListDataSchema,
  type StudentAttachmentListData,
} from "@tutor/contract";
import { z } from "zod";
import type { UploadAttachmentOptions } from "@/features/runtime/ports/attachments-types";
import { parseUploadResponse } from "@/lib/api-response";
import type { HttpRuntime } from "./http-runtime";

const nullDataSchema = z.null();

export function createAttachmentsClient(http: HttpRuntime) {
  const { api } = http;
  function listAttachmentsApi(courseId?: string): Promise<AttachmentListData> {
    return api.request(attachmentListDataSchema, "/api/teacher/attachments", {
      query: { courseId },
    });
  }
  function updateAttachmentApi(
    id: string,
    patch: AttachmentUpdate,
  ): Promise<Attachment> {
    return api.request(
      attachmentSchema,
      `/api/teacher/attachments/${encodeURIComponent(id)}`,
      { method: "PATCH", json: patch },
    );
  }
  function deleteAttachmentApi(id: string): Promise<null> {
    return api.request(
      nullDataSchema,
      `/api/teacher/attachments/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  }
  function listStudentCourseAttachmentsApi(
    courseId: string,
  ): Promise<StudentAttachmentListData> {
    return api.request(
      studentAttachmentListDataSchema,
      `/api/student/courses/${encodeURIComponent(courseId)}/attachments`,
    );
  }
  const NETWORK_ERROR_MESSAGE =
    "连不上服务器，请检查网络后重试（已选的文件不会丢，可直接重试）";
  function uploadAttachmentApi(
    file: File,
    options: UploadAttachmentOptions = {},
  ): Promise<Attachment> {
    return new Promise<Attachment>((resolve, reject) => {
      const form = new FormData();
      form.append("file", file, file.name);
      if (options.courseId !== undefined)
        form.append("courseId", options.courseId);
      if (options.visibility !== undefined) {
        form.append("visibility", options.visibility);
      }
      if (options.uploadId !== undefined) form.append("uploadId", options.uploadId);
      const xhr = http.xhr();
      xhr.open("POST", "/api/teacher/attachments");
      xhr.responseType = "text";
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) {
          options.onProgress?.(Math.min(1, event.loaded / event.total));
        }
      };
      xhr.onload = () => {
        try {
          resolve(
            parseUploadResponse(
              xhr.status,
              xhr.responseText,
              attachmentSchema,
              "服务器返回的资料信息不完整，请刷新后查看",
            ),
          );
        } catch (err) {
          reject(err);
        }
      };
      xhr.onerror = () => reject(new Error(NETWORK_ERROR_MESSAGE));
      xhr.ontimeout = () => reject(new Error(NETWORK_ERROR_MESSAGE));
      xhr.onabort = () => {
        const err = new Error("已取消上传");
        err.name = "AbortError";
        reject(err);
      };
      if (options.signal !== undefined) {
        if (options.signal.aborted) {
          xhr.abort();
          return;
        }
        options.signal.addEventListener("abort", () => xhr.abort(), {
          once: true,
        });
      }
      xhr.send(form);
    });
  }
  return {
    listAttachmentsApi,
    updateAttachmentApi,
    deleteAttachmentApi,
    listStudentCourseAttachmentsApi,
    uploadAttachmentApi,
  };
}
