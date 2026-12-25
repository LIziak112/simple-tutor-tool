import {
  makeTeacherOpId,
  postTeacherVerdict,
  type GradeIntent,
  type VerdictReceipt,
} from "./teacher-verdict";
import type { QueryClient } from "@tanstack/react-query";
import {
  type UseMutationResult,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type { PendingMarkListParams } from "@/features/runtime/client-types";
import { usePortalClients } from "@/features/runtime/portal-runtime";

/** 队列筛选参数形态（界面层） */
export type { PendingMarkListParams } from "@/features/runtime/client-types";

interface PendingMarkVariables {
  readonly runId: string;
  readonly intent: GradeIntent;
  readonly operationId: string;
}

export function resolvePendingMark(
  store: Map<string, string>,
  runId: string,
  intent: GradeIntent,
) {
  const key = JSON.stringify([runId, intent]);
  const operationId = store.get(key) ?? makeTeacherOpId(intent.action);
  store.set(key, operationId);
  return { key, variables: { runId, intent, operationId } };
}

/** 待批队列 key（筛选参数对象进入 key） */
const pendingMarksKey = (params: PendingMarkListParams) =>
  ["teacher", "pending-marks", params] as const;

/** 待批队列（D4；submittedAt 升序；三态由页面接 isPending/isError） */
export function usePendingMarks(
  params: PendingMarkListParams,
  options?: { readonly enabled?: boolean | undefined },
) {
  const { fetchPendingMarksApi } = usePortalClients();

  return useQuery({
    queryKey: pendingMarksKey(params),
    queryFn: () => fetchPendingMarksApi(params),
    enabled: options?.enabled ?? true,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
  });
}

/** 批注成功后失效联动的各处缓存（队列页与详情页共用） */
export function invalidateMarkCaches(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({
    queryKey: ["teacher", "pending-marks"],
  });
  void queryClient.invalidateQueries({ queryKey: ["teacher", "attempts"] });
  void queryClient.invalidateQueries({
    queryKey: ["teacher", "attempt-detail"],
  });
  void queryClient.invalidateQueries({ queryKey: ["teacher", "assignments"] });
  void queryClient.invalidateQueries({ queryKey: ["teacher", "courses"] });
  void queryClient.invalidateQueries({ queryKey: ["teacher", "analytics"] });
  void queryClient.invalidateQueries({
    queryKey: ["teacher", "question-review"],
  });
  void queryClient.invalidateQueries({ queryKey: ["student"] });
}

/** 队列和单卷共用同一批改命令。撤回也要以所见目标、版本和事实为准。 */
export function usePendingMarkCommand(): UseMutationResult<
  VerdictReceipt,
  Error,
  PendingMarkVariables
> {
  const queryClient = useQueryClient();
  return useMutation<VerdictReceipt, Error, PendingMarkVariables>({
    mutationFn: async ({ runId, intent, operationId }) => {
      const { fact } = await postTeacherVerdict(runId, intent, operationId);
      return fact;
    },
    onSuccess: () => invalidateMarkCaches(queryClient),
  });
}
