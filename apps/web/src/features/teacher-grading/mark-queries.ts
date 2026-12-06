import type {
  DeliveryId,
  FactId,
  OperationId,
  RunId,
  SlotId,
} from "@learning-kernel/core";
import { OwnClassKernelClient } from "@ownclass/web-sdk";
import type { QueryClient } from "@tanstack/react-query";
import {
  type UseMutationResult,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { z } from "zod";
import type { PendingMarkListParams } from "@/features/runtime/client-types";
import { usePortalClients } from "@/features/runtime/portal-runtime";

/** 队列筛选参数形态（界面层） */
export type { PendingMarkListParams } from "@/features/runtime/client-types";

const verdictFactReceiptSchema = z.object({
  factId: z.string().min(1),
  casRevision: z.number().int().nonnegative(),
});

export type VerdictFactReceipt = z.infer<typeof verdictFactReceiptSchema>;

export interface AssertPendingMarkVariables {
  readonly runId: string;
  readonly deliveryId: string;
  readonly slotId: string;
  readonly targetUnitId: string;
  readonly mark: "correct" | "wrong";
  readonly comment: string;
  readonly operationId?: string;
}

export interface RevokePendingMarkVariables {
  readonly runId: string;
  readonly revokedFactId: string;
  readonly expectedRevision: number;
  readonly operationId?: string;
}

function toKernelId<T extends string>(raw: string, field: string): T {
  const value = raw.trim();
  if (!value || /\s/.test(value)) {
    throw new Error(`无效批改标识：${field}`);
  }
  return value as T;
}

function makeKernelOpId(prefix: string): OperationId {
  const suffix =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return toKernelId<OperationId>(`${prefix}_${suffix}`, "operationId");
}

function createTeacherKernelClient(): OwnClassKernelClient {
  return new OwnClassKernelClient({
    baseUrl: "",
    headers: { "x-portal": "teacher" },
    fetchImpl: (input, init) => globalThis.fetch(input, init),
  });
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

/**
 * 通过 V3 Kernel `record_verdict` (`action: 'assert'`, `lane: 'manual'`) 判定待批题。
 * 注意 `/t/data/pending` 与个人管理端 `/p/manage/data/pending` 均携带 `x-portal: 'teacher'`
 * 以通过人工批改轨道授权，并返回确认后的 `{ factId, casRevision }` 供 `U` 键精准撤回。
 */
export function useAssertPendingMark(): UseMutationResult<
  VerdictFactReceipt,
  Error,
  AssertPendingMarkVariables
> {
  const queryClient = useQueryClient();
  return useMutation<VerdictFactReceipt, Error, AssertPendingMarkVariables>({
    mutationFn: async ({
      runId,
      deliveryId,
      slotId,
      targetUnitId,
      mark,
      comment,
      operationId,
    }) => {
      const client = createTeacherKernelClient();
      const checkedRunId = toKernelId<RunId>(runId, "runId");
      const trimmed = comment.trim();
      const res = await client.executeCommand(checkedRunId, {
        kind: "record_verdict",
        action: "assert",
        operationId:
          operationId !== undefined
            ? toKernelId<OperationId>(operationId, "operationId")
            : makeKernelOpId("grade"),
        runId: checkedRunId,
        target: {
          scope: "slot",
          deliveryId: toKernelId<DeliveryId>(deliveryId, "deliveryId"),
          slotId: toKernelId<SlotId>(slotId, "slotId"),
          unitId: targetUnitId,
        },
        lane: "manual",
        expectedRevision: "append_only",
        outcome: mark === "correct" ? "correct" : "incorrect",
        score: mark === "correct" ? 1 : 0,
        ...(trimmed.length > 0 ? { rationale: trimmed } : {}),
      });
      if (!res.ok) {
        throw new Error(res.error.message);
      }
      return verdictFactReceiptSchema.parse(res.value.fact);
    },
    onSuccess: () => invalidateMarkCaches(queryClient),
  });
}

/** 通过 V3 Kernel `record_verdict` (`action: 'revoke'`) 撤回上一次人工判定 */
export function useRevokePendingMark(): UseMutationResult<
  void,
  Error,
  RevokePendingMarkVariables
> {
  const queryClient = useQueryClient();
  return useMutation<void, Error, RevokePendingMarkVariables>({
    mutationFn: async ({
      runId,
      revokedFactId,
      expectedRevision,
      operationId,
    }) => {
      const client = createTeacherKernelClient();
      const checkedRunId = toKernelId<RunId>(runId, "runId");
      const res = await client.executeCommand(checkedRunId, {
        kind: "record_verdict",
        action: "revoke",
        operationId:
          operationId !== undefined
            ? toKernelId<OperationId>(operationId, "operationId")
            : makeKernelOpId("revoke"),
        runId: checkedRunId,
        revokedFactId: toKernelId<FactId>(revokedFactId, "revokedFactId"),
        expectedRevision,
      });
      if (!res.ok) {
        throw new Error(res.error.message);
      }
    },
    onSuccess: () => invalidateMarkCaches(queryClient),
  });
}
