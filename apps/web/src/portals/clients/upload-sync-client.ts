import type { Attachment, Memo, MemoCreateMedia } from "@tutor/contract";
import {
  DEVICE_ID_HEADER,
  DEVICE_INFO_HEADER,
  MEMO_OUTBOX_ACCOUNT_HEADER,
} from "@tutor/contract/lite";
import type { UploadAttachmentOptions } from "@/features/runtime/ports/attachments-types";
import {
  MemoNetworkError,
  type UploadMemoMediaOptions,
} from "@/features/runtime/ports/memos-types";
import { currentDevice } from "@/lib/device-registration";
import type { HttpRuntime } from "./http-runtime";

const NETWORK_ERROR_MESSAGE =
  "连不上服务器，请检查网络后重试（已选的文件不会丢，可直接重试）";

let uploadParsersLoader:
  | Promise<{
      parseUploadResponse: typeof import("@/lib/api-response").parseUploadResponse;
      attachmentSchema: typeof import("@tutor/contract").attachmentSchema;
      memoSchema: typeof import("@tutor/contract").memoSchema;
    }>
  | null = null;

function loadUploadParsers() {
  return (uploadParsersLoader ??= Promise.all([
    import("@/lib/api-response"),
    import("@tutor/contract"),
  ])
    .then(([apiResp, contract]) => ({
      parseUploadResponse: apiResp.parseUploadResponse,
      attachmentSchema: contract.attachmentSchema,
      memoSchema: contract.memoSchema,
    }))
    .catch((err) => {
      uploadParsersLoader = null;
      throw err;
    }));
}

/**
 * 同步创建并发送 XHR 上传请求，响应体 Zod 契约校验延迟至 onload 阶段按需加载，
 * 避免在首屏入口静态引入 @tutor/contract 与 zod，同时保持调用方对 XHR 同步启动与即时取消的契约。
 */
export function createUploadSyncClient(http: HttpRuntime) {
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
      if (options.uploadId !== undefined)
        form.append("uploadId", options.uploadId);
      const xhr = http.xhr();
      xhr.open("POST", "/api/teacher/attachments");
      xhr.responseType = "text";
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) {
          options.onProgress?.(Math.min(1, event.loaded / event.total));
        }
      };
      const makeAbortErr = () => {
        const err = new Error("已取消上传");
        err.name = "AbortError";
        return err;
      };
      xhr.onload = () => {
        const { status, responseText } = xhr;
        void loadUploadParsers().then(
          ({ parseUploadResponse, attachmentSchema }) => {
            if (options.signal?.aborted) {
              reject(makeAbortErr());
              return;
            }
            try {
              resolve(
                parseUploadResponse(
                  status,
                  responseText,
                  attachmentSchema,
                  "服务器返回的资料信息不完整，请刷新后查看",
                ),
              );
            } catch (err) {
              reject(err);
            }
          },
          reject,
        );
      };
      xhr.onerror = () => reject(new Error(NETWORK_ERROR_MESSAGE));
      xhr.ontimeout = () => reject(new Error(NETWORK_ERROR_MESSAGE));
      xhr.onabort = () => reject(makeAbortErr());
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

  async function uploadMemoMediaApi(
    blob: Blob,
    fields: MemoCreateMedia,
    account: string,
    options: UploadMemoMediaOptions = {},
  ): Promise<Memo> {
    options.signal?.throwIfAborted();
    return new Promise<Memo>((resolve, reject) => {
      const form = new FormData();
      form.append("file", blob, `${fields.kind}.bin`);
      form.append("clientId", fields.clientId);
      form.append("kind", fields.kind);
      if (fields.text !== undefined && fields.text !== "") {
        form.append("text", fields.text);
      }
      if (fields.anchor !== undefined) {
        form.append("anchor", JSON.stringify(fields.anchor));
      }
      if (fields.context !== undefined) {
        form.append("context", JSON.stringify(fields.context));
      }
      if (fields.deviceId !== undefined)
        form.append("deviceId", fields.deviceId);
      if (fields.tags !== undefined)
        form.append("tags", JSON.stringify(fields.tags));
      if (fields.device !== undefined) form.append("device", fields.device);
      if (fields.recordedAt !== undefined) {
        form.append("recordedAt", fields.recordedAt);
      }
      if (fields.durationSec !== undefined) {
        form.append("durationSec", String(fields.durationSec));
      }
      const xhr = http.xhr();
      xhr.open("POST", "/api/student/memos/media");
      xhr.setRequestHeader(MEMO_OUTBOX_ACCOUNT_HEADER, account);
      xhr.setRequestHeader(DEVICE_ID_HEADER, currentDevice().deviceId);
      xhr.setRequestHeader(DEVICE_INFO_HEADER, JSON.stringify(currentDevice()));
      xhr.responseType = "text";
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) {
          options.onProgress?.(Math.min(1, event.loaded / event.total));
        }
      };
      const abortReason = () =>
        options.signal?.reason ?? new DOMException("已取消上传", "AbortError");
      const cleanup = () =>
        options.signal?.removeEventListener("abort", cancel);
      const fail = (error: unknown) => {
        cleanup();
        reject(error);
      };
      const cancel = () => {
        xhr.abort();
        fail(abortReason());
      };
      xhr.onload = () => {
        cleanup();
        const { status, responseText } = xhr;
        void loadUploadParsers().then(({ parseUploadResponse, memoSchema }) => {
          if (options.signal?.aborted) {
            fail(abortReason());
            return;
          }
          try {
            resolve(
              parseUploadResponse(
                status,
                responseText,
                memoSchema,
                "服务器返回的随笔信息不完整，请刷新后查看",
              ),
            );
          } catch (err) {
            fail(err);
          }
        }, fail);
      };
      xhr.onerror = () => fail(new MemoNetworkError());
      xhr.ontimeout = () => fail(new MemoNetworkError());
      xhr.onabort = () => fail(abortReason());
      if (options.signal !== undefined) {
        if (options.signal.aborted) {
          cancel();
          return;
        }
        options.signal.addEventListener("abort", cancel, { once: true });
      }
      xhr.send(form);
    });
  }

  return { uploadAttachmentApi, uploadMemoMediaApi };
}
