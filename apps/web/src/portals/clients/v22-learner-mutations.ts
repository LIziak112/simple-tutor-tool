import {
  type AttemptStartData,
  attemptStartDataSchema,
  DEVICE_ID_HEADER,
  DEVICE_INFO_HEADER,
  type InkProfile,
  type InkProfileWrite,
  inkProfileSchema,
  MEMO_OUTBOX_ACCOUNT_HEADER,
  type Memo,
  type MemoCreateMedia,
  type MemoCreateText,
  memoSchema,
  memoShareStateSchema,
  type PracticeWorkflowStartOptions,
  type WrongPracticeScope,
} from "@tutor/contract";
import { z, type ZodType } from "zod";
import type { InkProfileAccount } from "@/features/ink/ink-profile-store";
import {
  MemoNetworkError,
  type UploadMemoMediaOptions,
} from "@/features/runtime/ports/memos-types";
import { parseUploadResponse } from "@/lib/api-response";
import { currentDevice } from "@/lib/device-registration";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

const deletedIdSchema = z.object({ id: z.string().min(1) });
const unknownSchema = z.unknown();

export function createV22LearnerMutationOverrides(
  http: HttpRuntime,
): Partial<ClientServices> {
  function mutate<T>(
    schema: ZodType<T>,
    op: string,
    params: unknown = {},
    signal?: AbortSignal,
  ): Promise<T> {
    return http.api.request(schema, "/portal/mutate", {
      method: "POST",
      json: { op, params },
      ...(signal === undefined ? {} : { signal }),
    });
  }

  return {
    startWrongPracticeApi: (
      questionIds: string[],
      options?: PracticeWorkflowStartOptions,
      scope?: WrongPracticeScope,
      operationId?: string,
    ): Promise<AttemptStartData> =>
      mutate(attemptStartDataSchema, "student.startWrongPractice", {
        questionIds,
        ...(options !== undefined ? { ...options } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(operationId !== undefined ? { operationId } : {}),
      }),

    createTextMemoApi: (
      input: MemoCreateText,
      account: string,
    ): Promise<Memo> =>
      mutate(memoSchema, "student.createTextMemo", { input, account }),

    deleteMemoApi: (id: string) =>
      mutate(deletedIdSchema, "student.deleteMemo", { id }),

    uploadMemoMediaApi: (
      blob: Blob,
      fields: MemoCreateMedia,
      account: string,
      options: UploadMemoMediaOptions = {},
    ): Promise<Memo> => {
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
        if (fields.deviceId !== undefined) {
          form.append("deviceId", fields.deviceId);
        }
        if (fields.tags !== undefined) {
          form.append("tags", JSON.stringify(fields.tags));
        }
        if (fields.device !== undefined) {
          form.append("device", fields.device);
        }
        if (fields.recordedAt !== undefined) {
          form.append("recordedAt", fields.recordedAt);
        }
        if (fields.durationSec !== undefined) {
          form.append("durationSec", String(fields.durationSec));
        }
        const xhr = http.xhr();
        xhr.open("POST", "/portal/upload-memo-media");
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
          options.signal?.reason ??
          new DOMException("已取消上传", "AbortError");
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
          try {
            resolve(
              parseUploadResponse(
                xhr.status,
                xhr.responseText,
                memoSchema,
                "服务器返回的随笔信息不完整，请刷新后查看",
              ),
            );
          } catch (err) {
            fail(err);
          }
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
    },

    shareMemoApi: (id: string, teacherId: string) =>
      mutate(memoShareStateSchema, "student.shareMemo", { id, teacherId }),

    revokeMemoShareApi: (id: string) =>
      mutate(deletedIdSchema, "student.revokeMemoShare", { id }),

    saveInkProfileApi: (
      account: InkProfileAccount,
      body: InkProfileWrite,
      id?: string,
      revision?: number,
    ): Promise<InkProfile> =>
      mutate(inkProfileSchema, "common.saveInkProfile", {
        role: account.role,
        body,
        ...(id !== undefined ? { id } : {}),
        ...(revision !== undefined ? { revision } : {}),
      }),

    deleteInkProfileApi: async (
      account: InkProfileAccount,
      id: string,
    ): Promise<void> => {
      await mutate(unknownSchema, "common.deleteInkProfile", {
        role: account.role,
        id,
      });
    },
  };
}
