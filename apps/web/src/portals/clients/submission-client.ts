import {
  ATTEMPT_SUBMIT_MAX_QUESTIONS,
  type AttemptDetailData,
  attemptDetailDataSchema,
  type AttemptSubmitRequest,
  attemptBatchSubmissionBatchSchema,
  attemptBatchSubmissionReceiptSchema,
  attemptBatchSubmissionSessionSchema,
  attemptResultDataSchema,
} from "@tutor/contract";
import { z } from "zod";
import { getDraftSessionEpoch } from "@/features/persistence/draft-store";
import { ApiError } from "@/lib/api-response";
import { withRequestDeadline } from "@/lib/request-deadline";
import type { HttpRuntime } from "./http-runtime";

const nullDataSchema = z.null();

export function createSubmissionClient(http: HttpRuntime) {
  const { api } = http;
  function submitAttemptApi(
    attemptId: string,
    input: AttemptSubmitRequest,
  ): Promise<AttemptDetailData> {
    if (input.revisions.length <= ATTEMPT_SUBMIT_MAX_QUESTIONS) {
      return withRequestDeadline(
        (signal) =>
          api.request(
            attemptDetailDataSchema,
            `/api/student/attempts/${encodeURIComponent(attemptId)}/submit`,
            { method: "POST", json: input, signal },
          ),
        "交卷",
      );
    }
    return submitBatches(attemptId, input);
  }
  async function submitBatches(
    attemptId: string,
    input: AttemptSubmitRequest,
  ): Promise<AttemptDetailData> {
    const epoch = getDraftSessionEpoch();
    const ensureSession = () => {
      if (epoch !== getDraftSessionEpoch()) {
        throw new Error("作答会话已切换，请重新打开练习");
      }
    };
    const basePath = `/api/student/attempts/${encodeURIComponent(attemptId)}/submit-batches`;
    const requestOptions = () => ({ signal: AbortSignal.timeout(30_000) });
    const batchCount = Math.ceil(
      input.revisions.length / ATTEMPT_SUBMIT_MAX_QUESTIONS,
    );
    const session = await api.request(attemptBatchSubmissionSessionSchema, basePath, {
      method: "POST",
      json: { batchCount },
      ...requestOptions(),
    });
    const submissionPath = `${basePath}/${encodeURIComponent(session.submissionId)}`;
    const byQuestion = new Map(
      input.evidence?.map((item) => [item.questionId, item]),
    );
    try {
      for (let batchIndex = 0; batchIndex < batchCount; batchIndex++) {
        ensureSession();
        const start = batchIndex * ATTEMPT_SUBMIT_MAX_QUESTIONS;
        const revisions = input.revisions.slice(
          start,
          start + ATTEMPT_SUBMIT_MAX_QUESTIONS,
        );
        const evidence = revisions.flatMap(({ questionId }) => {
          const item = byQuestion.get(questionId);
          return item === undefined ? [] : [item];
        });
        const json = attemptBatchSubmissionBatchSchema.parse({
          batchIndex,
          revisions,
          evidence,
        });
        const stage = () =>
          api.request(attemptBatchSubmissionReceiptSchema, submissionPath, {
            method: "PUT",
            json,
            ...requestOptions(),
          });
        const receipt = await stage().catch((error: unknown) => {
          if (error instanceof ApiError && error.status < 500) throw error;
          ensureSession();
          return stage();
        });
        if (receipt.batchIndex !== batchIndex) {
          throw new Error("服务器返回的交卷批次不一致，请重试");
        }
      }
      ensureSession();
      const result = await api.request(
        attemptResultDataSchema,
        `${submissionPath}/finish`,
        {
          method: "POST",
          json: { confirmedSavedAnswers: input.confirmedSavedAnswers },
          ...requestOptions(),
        },
      );
      ensureSession();
      return result;
    } catch (error) {
      if (epoch === getDraftSessionEpoch()) {
        void api
          .request(nullDataSchema, submissionPath, {
            method: "DELETE",
            ...requestOptions(),
          })
          .catch(() => undefined);
      }
      throw error;
    }
  }
  return { submitAttemptApi };
}
