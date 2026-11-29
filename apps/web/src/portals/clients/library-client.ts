import {
  courseProgressDataSchema,
  type CourseProgressData,
  lectureMetaDataSchema,
  type LectureMetaData,
  type LectureMetaUpdate,
  libraryBatchDataSchema,
  type LibraryBatchData,
  type LibraryBatchRequest,
  type LibraryFolder,
  type LibraryFolderCreate,
  libraryFolderListSchema,
  type LibraryFolderReorder,
  libraryFolderSchema,
  type LibraryFolderUpdate,
  libraryLectureListSchema,
  type LibraryLectureList,
  libraryUnitListSchema,
  type LibraryUnitList,
  libraryUsageSchema,
  type LibraryUsage,
  unitMetaDataSchema,
  type UnitMetaData,
  type UnitMetaUpdate,
} from "@tutor/contract";
import { z } from "zod";
import type { LibraryListParams } from "@/features/runtime/client-types";
import { throwShellError } from "@/lib/api-response";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

const nullDataSchema = z.null();
const libraryFolderDeleteDataSchema = z.object({
  movedLectures: z.number().int().nonnegative(),
  movedUnits: z.number().int().nonnegative(),
});

export function createLibraryClient(
  http: HttpRuntime,
  deps: () => ClientServices,
) {
  const { api, fetch } = http;
  function fetchCourseProgressApi(
    courseId: string,
  ): Promise<CourseProgressData> {
    return api.request(
      courseProgressDataSchema,
      `/api/teacher/courses/${encodeURIComponent(courseId)}/progress`,
    );
  }
  function libraryListQuery(params: LibraryListParams): Record<string, string> {
    const query: Record<string, string> = {};
    if (params.folderId !== undefined) {
      query.folderId = params.folderId === null ? "none" : params.folderId;
    }
    if (params.q !== undefined && params.q.trim().length > 0) {
      query.q = params.q.trim();
    }
    if (params.deleted) query.deleted = "1";
    return query;
  }
  function fetchLibraryFolders(): Promise<{ folders: LibraryFolder[] }> {
    return api.request(
      libraryFolderListSchema,
      "/api/teacher/library/folders",
    );
  }
  function createLibraryFolderApi(
    request: LibraryFolderCreate,
  ): Promise<LibraryFolder> {
    return api.request(libraryFolderSchema, "/api/teacher/library/folders", {
      method: "POST",
      json: request,
    });
  }
  function renameLibraryFolderApi(
    id: string,
    request: LibraryFolderUpdate,
  ): Promise<LibraryFolder> {
    return api.request(
      libraryFolderSchema,
      `/api/teacher/library/folders/${encodeURIComponent(id)}`,
      { method: "PATCH", json: request },
    );
  }
  function deleteLibraryFolderApi(
    id: string,
  ): Promise<{ movedLectures: number; movedUnits: number }> {
    return api.request(
      libraryFolderDeleteDataSchema,
      `/api/teacher/library/folders/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  }
  function reorderLibraryFoldersApi(
    request: LibraryFolderReorder,
  ): Promise<null> {
    return api.request(
      nullDataSchema,
      "/api/teacher/library/folders/reorder",
      { method: "POST", json: request },
    );
  }
  function fetchLibraryLectures(
    params: LibraryListParams = {},
  ): Promise<LibraryLectureList> {
    return api.request(
      libraryLectureListSchema,
      "/api/teacher/library/lectures",
      { query: libraryListQuery(params) },
    );
  }
  function fetchLibraryUnits(
    params: LibraryListParams = {},
  ): Promise<LibraryUnitList> {
    return api.request(
      libraryUnitListSchema,
      "/api/teacher/library/units",
      { query: libraryListQuery(params) },
    );
  }
  function updateUnitMetaApi(
    id: string,
    request: UnitMetaUpdate,
  ): Promise<UnitMetaData> {
    return api.request(
      unitMetaDataSchema,
      `/api/teacher/units/${encodeURIComponent(id)}`,
      { method: "PATCH", json: request },
    );
  }
  function deleteUnitApi(id: string): Promise<null> {
    return api.request(
      nullDataSchema,
      `/api/teacher/units/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  }
  function restoreUnitApi(id: string): Promise<null> {
    return api.request(
      nullDataSchema,
      `/api/teacher/units/${encodeURIComponent(id)}/restore`,
      { method: "POST" },
    );
  }
  function purgeUnitApi(id: string): Promise<null> {
    return api.request(
      nullDataSchema,
      `/api/teacher/units/${encodeURIComponent(id)}/purge`,
      { method: "DELETE" },
    );
  }
  function updateLectureFolderApi(
    id: string,
    request: LectureMetaUpdate,
  ): Promise<LectureMetaData> {
    return api.request(
      lectureMetaDataSchema,
      `/api/teacher/lectures/${encodeURIComponent(id)}`,
      { method: "PATCH", json: request },
    );
  }
  function restoreLectureApi(id: string): Promise<null> {
    return api.request(
      nullDataSchema,
      `/api/teacher/lectures/${encodeURIComponent(id)}/restore`,
      { method: "POST" },
    );
  }
  function purgeLectureApi(id: string): Promise<null> {
    return api.request(
      nullDataSchema,
      `/api/teacher/lectures/${encodeURIComponent(id)}/purge`,
      { method: "DELETE" },
    );
  }
  function fetchUnitUsageApi(id: string): Promise<LibraryUsage> {
    return api.request(
      libraryUsageSchema,
      `/api/teacher/units/${encodeURIComponent(id)}/usage`,
    );
  }
  function fetchLectureUsageApi(id: string): Promise<LibraryUsage> {
    return api.request(
      libraryUsageSchema,
      `/api/teacher/lectures/${encodeURIComponent(id)}/usage`,
    );
  }
  function batchLibraryApi(
    request: LibraryBatchRequest,
  ): Promise<LibraryBatchData> {
    return api.request(libraryBatchDataSchema, "/api/teacher/library/batch", {
      method: "POST",
      json: request,
    });
  }
  async function downloadExportMd(
    kind: "unit" | "lecture",
    id: string,
  ): Promise<void> {
    const path =
      kind === "unit"
        ? `/api/teacher/units/${encodeURIComponent(id)}/export.md`
        : `/api/teacher/lectures/${encodeURIComponent(id)}/export.md`;
    let res: Response;
    try {
      res = await fetch(path);
    } catch {
      throw new Error(
        "连不上服务器，请确认后端已启动（pnpm --filter server dev）后重试",
      );
    }
    if (!res.ok) await throwShellError(res);
    deps().saveBlobAs(
      await res.blob(),
      deps().filenameFromDisposition(res, `${id}.md`),
    );
  }
  async function downloadTeachingPack(
    kind: "unit" | "lecture",
    id: string,
  ): Promise<void> {
    const path =
      kind === "unit"
        ? `/api/teacher/units/${encodeURIComponent(id)}/export-pack.zip`
        : `/api/teacher/lectures/${encodeURIComponent(id)}/export-pack.zip`;
    let res: Response;
    try {
      res = await fetch(path);
    } catch {
      throw new Error(
        "连不上服务器，请确认后端已启动（pnpm --filter server dev）后重试",
      );
    }
    if (!res.ok) await throwShellError(res);
    deps().saveBlobAs(
      await res.blob(),
      deps().filenameFromDisposition(res, `${id}.zip`),
    );
  }
  return {
    fetchCourseProgressApi,
    fetchLibraryFolders,
    createLibraryFolderApi,
    renameLibraryFolderApi,
    deleteLibraryFolderApi,
    reorderLibraryFoldersApi,
    fetchLibraryLectures,
    fetchLibraryUnits,
    updateUnitMetaApi,
    deleteUnitApi,
    restoreUnitApi,
    purgeUnitApi,
    updateLectureFolderApi,
    restoreLectureApi,
    purgeLectureApi,
    fetchUnitUsageApi,
    fetchLectureUsageApi,
    batchLibraryApi,
    downloadExportMd,
    downloadTeachingPack,
  };
}
