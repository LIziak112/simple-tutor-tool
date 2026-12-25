import { useQuery } from "@tanstack/react-query";
import type {
  StudentRecordsParams,
  WrongQuestionsParams,
} from "@/features/runtime/client-types";
import { usePortalClients } from "@/features/runtime/portal-runtime";

/**
 * 学生端「我的记录」与错题本数据查询（T3.5，D10/D11）：
 * - 记录列表 key 含完整查询参数（筛选/分页任一变化都是独立缓存条目）；
 * - 错题本无分页（单学生错题规模有限，与待批队列同口径）；
 * - 三态由页面接 isPending / isError 呈现（UI 约定）。
 */

/** 我的记录每页条数（与后端默认一致；D10 上限 200） */
export const STUDENT_RECORDS_PAGE_SIZE = 50;

/** 我的记录列表 key（参数对象进入 key，结构共享保证引用稳定时命中缓存） */
export const studentRecordsKey = (params: StudentRecordsParams) =>
  ["student", "records", params] as const;

/** 我的记录（D10：本人全部作答倒序索引 + 筛选 + 分页） */
export function useStudentRecords(params: StudentRecordsParams) {
  const { fetchStudentRecordsApi } = usePortalClients();

  return useQuery({
    queryKey: studentRecordsKey(params),
    queryFn: () => fetchStudentRecordsApi(params),
    // 返回列表时重新核对活动时间，避免刚续作的记录被旧缓存压住。
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
}

/** 错题本 key（knowledge/includeResolved 任一变化都是独立缓存条目） */
export const studentWrongQuestionsKey = (params: WrongQuestionsParams) =>
  ["student", "wrong-questions", params] as const;

/**
 * 首页和错题本共用完整题单。新版重进时核对最新放榜状态，旧版保留原缓存时长。
 */
export function useStudentWrongQuestions(params: WrongQuestionsParams) {
  const { fetchStudentWrongQuestionsApi, wrongQuestionResolution } =
    usePortalClients();
  const server = wrongQuestionResolution === "server";

  const query = useQuery({
    queryKey: studentWrongQuestionsKey(params),
    queryFn: () => fetchStudentWrongQuestionsApi(params),
    staleTime: server ? 0 : 15_000,
    refetchOnWindowFocus: server,
    ...(server ? { retry: false, gcTime: 0 } : {}),
  });
  // 撤榜或请求失败后，保留在缓存中的旧答案不能继续展示或用于组卷。
  return server && query.isRefetchError ? { ...query, data: undefined } : query;
}
