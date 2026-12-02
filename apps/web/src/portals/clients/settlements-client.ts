import {
  type AttemptPartialRequest,
  attemptSettlementResultSchema,
} from "@tutor/contract";
import { callApiData } from "@/lib/api-response";
import type { HttpRuntime } from "./http-runtime";
export function createSettlementsClient(http: HttpRuntime) {
  const { fetch } = http;
  async function settleAttempt(
    attemptId: string,
    request: AttemptPartialRequest,
  ) {
    return callApiData(attemptSettlementResultSchema, () =>
      fetch(
        `/api/student/attempts/${encodeURIComponent(attemptId)}/settlements`,
        {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
        },
      ),
    );
  }
  async function readSettlement(attemptId: string, seq: number) {
    return callApiData(attemptSettlementResultSchema, () =>
      fetch(
        `/api/student/attempts/${encodeURIComponent(attemptId)}/settlements/${seq}`,
        { credentials: "include" },
      ),
    );
  }
  return { settleAttempt, readSettlement };
}
