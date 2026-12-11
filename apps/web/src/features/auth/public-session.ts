import { useQuery } from "@tanstack/react-query";
import type { PublicSessionSnapshot } from "@tutor/contract";
import { usePortalClients } from "@/features/runtime/portal-runtime";

export const publicSessionKey = ["public", "session"] as const;

/**
 * 公开页与登录壳零 401 只读会话快照探测（GET /api/public/session）。
 * 严禁在此处回写 ["teacher", "me"] 或 ["student", "me"] 缓存，以防慢回包击穿在途 AuthOperation。
 */
export function usePublicSession() {
  const { fetchPublicSession } = usePortalClients();
  return useQuery<PublicSessionSnapshot>({
    queryKey: publicSessionKey,
    queryFn: ({ signal }) => fetchPublicSession(signal),
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
}
