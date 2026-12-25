import {
  assignmentCheckDataSchema,
  assignmentCreateDataSchema,
  type Attachment,
  attachmentSchema,
  courseDataSchema,
  courseItemDataSchema,
  courseItemsAddDataSchema,
  importBatchDataSchema,
  importCommitDataSchema,
  importPreviewBatchDataSchema,
  importPreviewDataSchema,
  lectureMetaDataSchema,
  lectureUpdateDataSchema,
  libraryBatchDataSchema,
  libraryFolderSchema,
  mediaUploadResultSchema,
  questionUpdateDataSchema,
  sealExpiredAssignmentReceiptSchema,
  sealExpiredAssignmentRequestSchema,
  sharedPreviewDataSchema,
  sharedPublishDataSchema,
  teacherAssignmentSchema,
  unitMetaDataSchema,
} from "@tutor/contract";
import type { ZodType } from "zod";
import { z } from "zod";
import type { UploadAttachmentOptions } from "@/features/runtime/ports/attachments-types";
import { callApiData, parseUploadResponse, throwShellError } from "@/lib/api-response";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

const nullDataSchema = z.null();
const folderDeleteSchema = z.object({
  movedLectures: z.number().int().nonnegative(),
  movedUnits: z.number().int().nonnegative(),
});
const NETWORK_ERR =
  "连不上服务器，请检查网络后重试（已选的文件不会丢，可直接重试）";

export function createV22ManageContentMutationOverrides(
  http: HttpRuntime,
  deps: () => ClientServices,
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

  async function downloadViaPost(
    url: string,
    body: Record<string, unknown>,
    fallbackFilename: string,
  ): Promise<void> {
    let res: Response;
    try {
      res = await http.fetch(url, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      throw new Error("连不上服务器，请检查网络或稍后重试");
    }
    if (!res.ok) await throwShellError(res);
    deps().saveBlobAs(
      await res.blob(),
      deps().filenameFromDisposition(res, fallbackFilename),
    );
  }

  function uploadAttachmentApi(
    file: File,
    options: UploadAttachmentOptions = {},
  ): Promise<Attachment> {
    return new Promise<Attachment>((resolve, reject) => {
      const form = new FormData();
      form.append("file", file, file.name);
      if (options.courseId !== undefined) {
        form.append("courseId", options.courseId);
      }
      if (options.visibility !== undefined) {
        form.append("visibility", options.visibility);
      }
      if (options.uploadId !== undefined) {
        form.append("uploadId", options.uploadId);
      }
      const xhr = http.xhr();
      xhr.open("POST", "/portal/upload-attachment");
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
        if (options.signal?.aborted) {
          reject(makeAbortErr());
          return;
        }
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
      xhr.onerror = () => reject(new Error(NETWORK_ERR));
      xhr.ontimeout = () => reject(new Error(NETWORK_ERR));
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

  return {
    previewImport: (request) =>
      mutate(importPreviewDataSchema, "teacher.previewImport", request),
    commitImport: (request) =>
      mutate(importCommitDataSchema, "teacher.commitImport", request),
    previewImportBatch: (request) =>
      mutate(
        importPreviewBatchDataSchema,
        "teacher.previewImportBatch",
        request,
      ),
    fetchImportBatch: (batchId) =>
      http.api.request(importBatchDataSchema, "/portal/query", {
        method: "POST",
        json: { op: "teacher.importBatch", params: { batchId } },
      }),

    updateQuestion: (id, request, unitId) =>
      mutate(questionUpdateDataSchema, "teacher.updateQuestion", {
        id,
        request,
        unitId,
      }),
    deleteQuestionApi: (id, unitId) =>
      mutate(nullDataSchema, "teacher.deleteQuestion", { id, unitId }),
    updateLecture: (id, request) =>
      mutate(lectureUpdateDataSchema, "teacher.updateLecture", { id, request }),
    deleteLectureApi: (id) =>
      mutate(nullDataSchema, "teacher.deleteLecture", { id }),
    reorderContentApi: (request) =>
      mutate(nullDataSchema, "teacher.reorderContent", request),
    createCourseApi: (request) =>
      mutate(courseDataSchema, "teacher.createCourse", request),
    updateCourseApi: (id, request) =>
      mutate(courseDataSchema, "teacher.updateCourse", { id, request }),
    deleteCourseApi: (id) =>
      mutate(nullDataSchema, "teacher.deleteCourse", { id }),

    addCourseItemsApi: (courseId, request) =>
      mutate(courseItemsAddDataSchema, "teacher.addCourseItems", {
        courseId,
        request,
      }),
    reorderCourseItemsApi: (courseId, request) =>
      mutate(nullDataSchema, "teacher.reorderCourseItems", {
        courseId,
        request,
      }),
    updateCourseItemApi: (id, request) =>
      mutate(courseItemDataSchema, "teacher.updateCourseItem", { id, request }),
    deleteCourseItemApi: (id) =>
      mutate(nullDataSchema, "teacher.deleteCourseItem", { id }),
    addCourseMembersApi: (courseId, request) =>
      mutate(nullDataSchema, "teacher.addCourseMembers", { courseId, request }),
    removeCourseMembersApi: (courseId, request) =>
      mutate(nullDataSchema, "teacher.removeCourseMembers", {
        courseId,
        request,
      }),

    checkAssignmentApi: (request) =>
      mutate(assignmentCheckDataSchema, "teacher.checkAssignment", request),
    createAssignmentApi: (request) =>
      mutate(assignmentCreateDataSchema, "teacher.createAssignment", request),
    updateAssignmentApi: (id, request) =>
      mutate(teacherAssignmentSchema, "teacher.updateAssignment", {
        id,
        request,
      }),
    deleteAssignmentApi: (id) =>
      mutate(nullDataSchema, "teacher.deleteAssignment", { id }),
    sealExpiredAssignmentApi: (request) =>
      mutate(
        sealExpiredAssignmentReceiptSchema.refine(
          (receipt) =>
            receipt.id === request.id &&
            receipt.version === request.version &&
            receipt.clientMutationId === request.clientMutationId,
        ),
        "teacher.sealExpiredAssignment",
        sealExpiredAssignmentRequestSchema.parse(request),
        AbortSignal.timeout(30_000),
      ),

    createLibraryFolderApi: (request) =>
      mutate(libraryFolderSchema, "teacher.createLibraryFolder", request),
    renameLibraryFolderApi: (id, request) =>
      mutate(libraryFolderSchema, "teacher.renameLibraryFolder", {
        id,
        request,
      }),
    deleteLibraryFolderApi: (id) =>
      mutate(folderDeleteSchema, "teacher.deleteLibraryFolder", { id }),
    reorderLibraryFoldersApi: (request) =>
      mutate(nullDataSchema, "teacher.reorderLibraryFolders", request),
    updateUnitMetaApi: (id, request) =>
      mutate(unitMetaDataSchema, "teacher.updateUnitMeta", { id, request }),
    deleteUnitApi: (id) => mutate(nullDataSchema, "teacher.deleteUnit", { id }),
    restoreUnitApi: (id) =>
      mutate(nullDataSchema, "teacher.restoreUnit", { id }),
    purgeUnitApi: (id) => mutate(nullDataSchema, "teacher.purgeUnit", { id }),
    updateLectureFolderApi: (id, request) =>
      mutate(lectureMetaDataSchema, "teacher.updateLectureFolder", {
        id,
        request,
      }),
    restoreLectureApi: (id) =>
      mutate(nullDataSchema, "teacher.restoreLecture", { id }),
    purgeLectureApi: (id) =>
      mutate(nullDataSchema, "teacher.purgeLecture", { id }),
    batchLibraryApi: (request) =>
      mutate(libraryBatchDataSchema, "teacher.batchLibrary", request),
    downloadExportMd: (kind, id) =>
      downloadViaPost("/portal/export-md", { kind, id }, `${id}.md`),
    downloadTeachingPack: (kind, id) =>
      downloadViaPost("/portal/export-teaching-pack", { kind, id }, `${id}.zip`),

    publishUnitToSharedApi: (id) =>
      mutate(sharedPublishDataSchema, "teacher.publishUnitToShared", { id }),
    publishLectureToSharedApi: (id) =>
      mutate(sharedPublishDataSchema, "teacher.publishLectureToShared", { id }),
    previewSharedFile: (request) =>
      mutate(sharedPreviewDataSchema, "teacher.previewSharedFile", request),
    importSharedFile: (request) =>
      mutate(importCommitDataSchema, "teacher.importSharedFile", request),
    deleteSharedFileApi: (filename) =>
      mutate(nullDataSchema, "teacher.deleteSharedFile", { filename }),

    postTeacherMediaApi: (file) => {
      const form = new FormData();
      form.append("file", file);
      return callApiData(mediaUploadResultSchema, () =>
        http.fetch("/portal/upload-media", { method: "POST", body: form }),
      );
    },
    uploadAttachmentApi,
    updateAttachmentApi: (id, patch) =>
      mutate(attachmentSchema, "teacher.updateAttachment", { id, patch }),
    deleteAttachmentApi: (id) =>
      mutate(nullDataSchema, "teacher.deleteAttachment", { id }),
    downloadTeacherExportCsv: (params) =>
      downloadViaPost(
        "/portal/export-csv",
        (params ?? {}) as Record<string, unknown>,
        "tutor-export.csv",
      ),
  };
}
