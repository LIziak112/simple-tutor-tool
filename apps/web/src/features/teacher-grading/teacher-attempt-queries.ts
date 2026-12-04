import { useQuery } from "@tanstack/react-query";
import type { TeacherAttemptListParams } from "@/features/runtime/client-types";
import { usePortalClients } from "@/features/runtime/portal-runtime";

/** 数据页每页条数（与后端默认一致；D6 上限 200） */
export const ATTEMPT_PAGE_SIZE = 50;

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

/** 笔迹矢量数据 key（T3.3 回放；返回 unknown，由 parseInkReplayData 收窄） */
export const teacherInkReplayKey = (inkId: string) =>
  ["teacher", "ink-replay", inkId] as const;

/**
 * 教师端笔迹矢量数据（T3.3，GET /api/teacher/ink/:inkId.json.gz 解压后 JSON）。
 * 数据不重试：404（文件缺失）/损坏等失败情形按 D12 直接走 PNG 快照降级。
 */
export function useTeacherInkReplay(inkId: string | undefined) {
  const { fetchTeacherInkStrokesApi } = usePortalClients();

  return useQuery({
    queryKey: teacherInkReplayKey(inkId ?? "pending"),
    queryFn: () => fetchTeacherInkStrokesApi(inkId ?? ""),
    enabled: inkId !== undefined,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
}
