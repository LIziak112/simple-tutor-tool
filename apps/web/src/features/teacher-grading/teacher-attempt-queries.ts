import { useQuery } from "@tanstack/react-query";
import type { TeacherAttemptListParams } from "@/features/runtime/client-types";
import { usePortalClients } from "@/features/runtime/portal-runtime";

/** 数据页每页条数（与后端默认一致；D6 上限 200） */
export const ATTEMPT_PAGE_SIZE = 50;

export type InkReplayPortal = "teacher" | "student" | "personal";

/** 作答卡片列表 key（参数对象进入 key，结构共享保证引用稳定时命中缓存） */
export const teacherAttemptsKey = (params: TeacherAttemptListParams) =>
  ["teacher", "attempts", params] as const;

/** 作答卡片列表（D6：筛选 + 分页；三态由页面接 isPending/isError） */
export function useTeacherAttempts(params: TeacherAttemptListParams) {
  const { fetchTeacherAttemptsApi } = usePortalClients();

  return useQuery({
    queryKey: teacherAttemptsKey(params),
    queryFn: () => fetchTeacherAttemptsApi(params),
    staleTime: 15_000,
    refetchOnWindowFocus: false,
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 将 V3 `InkArtifactDriver` 的 `{ ok: true, value: { representation } }` 载荷适配为
 * `parseInkReplayData` 支持的标准 `{ version: 1, engine, data }` 结构（兼容直出 v1 文档）。
 */
export function adaptKernelInkToReplayInput(raw: unknown): unknown {
  if (!isPlainRecord(raw)) return raw;
  if (raw.version === 1 && typeof raw.engine === "string") return raw;
  if (raw.ok !== true || !isPlainRecord(raw.value)) return raw;
  const rep = raw.value.representation;
  if (!isPlainRecord(rep)) return raw;
  if (rep.engine === "atrament") {
    return {
      version: 1,
      engine: "atrament",
      data: {
        width: typeof rep.logicalWidth === "number" ? rep.logicalWidth : 1000,
        strokes: rep.strokes,
        deleted: Array.isArray(rep.deleted) ? rep.deleted : [],
      },
    };
  }
  if (rep.engine === "excalidraw") {
    return {
      version: 1,
      engine: "excalidraw",
      data: {
        scene: {
          elements: rep.elements,
          ...(isPlainRecord(rep.appState) ? { appState: rep.appState } : {}),
        },
      },
    };
  }
  return raw;
}

export function resolveInkReplayPortalHeader(
  portal: InkReplayPortal = "teacher",
): "teacher" | "student" {
  return portal === "personal" ? "student" : portal;
}

export async function fetchTeacherInkReplayDocument(
  documentUrl: string,
  portal: InkReplayPortal = "teacher",
): Promise<unknown> {
  const response = await globalThis.fetch(documentUrl, {
    credentials: "include",
    headers: { "x-portal": resolveInkReplayPortalHeader(portal) },
  });
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok) {
    if (isPlainRecord(body)) {
      const nestedErr = body.error;
      if (isPlainRecord(nestedErr) && typeof nestedErr.message === "string") {
        throw new Error(nestedErr.message);
      }
      if (typeof body.message === "string") {
        throw new Error(body.message);
      }
    }
    throw new Error(`HTTP ${response.status}`);
  }
  return adaptKernelInkToReplayInput(body);
}

/** 笔迹矢量数据 key（纳入 portal 防多门户缓存互串） */
export const teacherInkReplayKey = (
  documentUrl: string,
  portal: InkReplayPortal = "teacher",
) =>
  portal === "teacher"
    ? (["teacher", "ink-replay", documentUrl] as const)
    : ([portal, "ink-replay", documentUrl] as const);

/**
 * 双门户笔迹矢量回放数据查询（支持 teacher / student / personal）。
 * 数据不重试：404 / 损坏等失败情形直接走 PNG 快照降级。
 */
export function useTeacherInkReplay(
  documentUrl: string | undefined,
  portal: InkReplayPortal = "teacher",
) {
  const enabled = Boolean(documentUrl);
  return useQuery({
    queryKey: teacherInkReplayKey(documentUrl ?? "none", portal),
    queryFn: () => fetchTeacherInkReplayDocument(documentUrl ?? "", portal),
    enabled,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
}
