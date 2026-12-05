import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AiPromptSettingsPutRequest } from "@tutor/contract";
import { usePortalClients } from "@/features/runtime/portal-runtime";

/**
 * 教师 AI 提示词槽位查询封装（出题助手开场指令 + 学情数据包 5 个任务目标）：
 * 查看 useQuery（refetchOnWindowFocus 关闭，后台重取不覆盖本地草稿）；
 * 保存 useMutation 成功后写回缓存并失效重取。
 */

/** 教师 AI 提示词查询键（保存成功后失效重取） */
export const teacherAiPromptsKey = ["teacher", "ai-prompts"] as const;

/** 教师 AI 提示词草稿键（切分类不丢；登出时由设置页清除） */
export const teacherAiPromptsDraftKey = [
  "teacher",
  "ai-prompts-draft",
] as const;

/** 读教师 AI 提示词槽位 */
export function useTeacherAiPrompts() {
  const { fetchTeacherAiPromptsApi } = usePortalClients();

  return useQuery({
    queryKey: teacherAiPromptsKey,
    queryFn: fetchTeacherAiPromptsApi,
    refetchOnWindowFocus: false,
  });
}

/** 保存教师 AI 提示词槽位（409 AI_SETTINGS_STALE 由组件按 ApiError 分支） */
export function useSaveTeacherAiPrompts() {
  const { saveTeacherAiPromptsApi } = usePortalClients();

  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (request: AiPromptSettingsPutRequest) =>
      saveTeacherAiPromptsApi(request),
    onSuccess: (data) => {
      queryClient.setQueryData(teacherAiPromptsKey, data);
      void queryClient.invalidateQueries({ queryKey: teacherAiPromptsKey });
    },
  });
}
