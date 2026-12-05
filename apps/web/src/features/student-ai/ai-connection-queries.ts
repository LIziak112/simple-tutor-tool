import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  AiConnectionCreateData,
  AiConnectionCreateRequest,
  AiConnectionListData,
  AiConnectionModelsRequest,
  AiConnectionPatchRequest,
  AiConnectionProbeRequest,
} from "@tutor/contract";
import { usePortalClients } from "@/features/runtime/portal-runtime";

/** 连接列表查询键(所有写操作成功后失效重取) */
const studentAiConnectionsKey = ["student", "ai-connections"] as const;

/** 连接表单草稿键(gcTime Infinity,切页/卸载重挂不丢未保存编辑) */
export const studentAiConnectionDraftKey = [
  "student",
  "ai-connection-draft",
] as const;

/** 读本人 active 连接列表(未配置 → 空列表) */
export function useStudentAiConnections() {
  const { fetchStudentAiConnectionsApi } = usePortalClients();

  return useQuery({
    queryKey: studentAiConnectionsKey,
    queryFn: fetchStudentAiConnectionsApi,
    refetchOnWindowFocus: false,
  });
}

/** 写操作成功后统一收口:公开视图写回缓存 + 失效重取保持列表新鲜 */
function useInvalidateConnections() {
  const queryClient = useQueryClient();
  return (data: AiConnectionCreateData) => {
    queryClient.setQueryData<AiConnectionListData>(
      studentAiConnectionsKey,
      (prev) => {
        if (prev === undefined) return undefined;
        const others = prev.connections
          .filter((item) => item.id !== data.connection.id)
          .map((item) =>
            data.connection.isDefault ? { ...item, isDefault: false } : item,
          );
        return { connections: [...others, data.connection] };
      },
    );
    void queryClient.invalidateQueries({ queryKey: studentAiConnectionsKey });
    void queryClient.invalidateQueries({ queryKey: ["student", "ai-status"] });
  };
}

/** 创建连接(错误由组件按 ApiError code 分支展示,输入不自动清空) */
export function useCreateStudentAiConnection() {
  const { createStudentAiConnectionApi } = usePortalClients();

  const apply = useInvalidateConnections();
  return useMutation({
    mutationFn: (request: AiConnectionCreateRequest) =>
      createStudentAiConnectionApi(request),
    onSuccess: apply,
    gcTime: 0,
  });
}

/** 更新连接(inapp 不传 apiKey = 保持原 Key;mcp resetToken 见组件确认) */
export function usePatchStudentAiConnection() {
  const { patchStudentAiConnectionApi } = usePortalClients();

  const apply = useInvalidateConnections();
  return useMutation({
    mutationFn: (input: { id: string; request: AiConnectionPatchRequest }) =>
      patchStudentAiConnectionApi(input.id, input.request),
    onSuccess: apply,
    gcTime: 0,
  });
}

/** 删除连接(软删;成功后失效重取,列表即刻回到服务器真值) */
export function useDeleteStudentAiConnection() {
  const { deleteStudentAiConnectionApi } = usePortalClients();

  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (connectionId: string) =>
      deleteStudentAiConnectionApi(connectionId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: studentAiConnectionsKey });
      void queryClient.invalidateQueries({
        queryKey: ["student", "ai-status"],
      });
    },
  });
}

/** 测试连接(inapp 真实探针;结果由组件就地展示,列表经失效重取刷新 verifyStatus 徽章) */
export function useTestStudentAiConnection() {
  const { testStudentAiConnectionApi } = usePortalClients();

  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (connectionId: string) =>
      testStudentAiConnectionApi(connectionId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: studentAiConnectionsKey });
    },
  });
}

/** 诊断变量含短期凭据，组件卸载后立即回收，不保留诊断缓存。 */
export function useStudentAiConnectionModels() {
  const { fetchStudentAiConnectionModelsApi } = usePortalClients();

  return useMutation({
    mutationFn: (request: AiConnectionModelsRequest) =>
      fetchStudentAiConnectionModelsApi(request),
    gcTime: 0,
  });
}

export function useProbeStudentAiConnection() {
  const { probeStudentAiConnectionApi } = usePortalClients();

  return useMutation({
    mutationFn: (request: AiConnectionProbeRequest) =>
      probeStudentAiConnectionApi(request),
    gcTime: 0,
  });
}
