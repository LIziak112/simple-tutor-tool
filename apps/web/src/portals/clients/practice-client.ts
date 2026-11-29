import {
  type AttemptActivateData,
  type AttemptActivateRequest,
  type AttemptAnswerSaveData,
  attemptAnswerSaveDataSchema,
  type AttemptAnswerSaveRequest,
  type AttemptDetailData,
  attemptDetailDataSchema,
  type AttemptFlagData,
  attemptFlagDataSchema,
  type AttemptOpenedQuery,
  type AttemptStartData,
  attemptStartDataSchema,
  type AttemptSummary,
  attemptSummarySchema,
  type AttemptWorkflowUpdateData,
  attemptWorkflowUpdateDataSchema,
  type AttemptWriteProof,
  type CourseAttemptStartOptions,
  type PracticeWorkflowStartOptions,
  type PracticeWorkflowUpdateRequest,
  type StudentFlag,
  type StudentUnitLandingData,
  studentUnitLandingDataSchema,
  type WrongPracticeScope,
} from "@tutor/contract";
import { z } from "zod";
import {
  assertDraftEpoch,
  protectOpenedDraft,
} from "@/features/persistence/attempt-local-session";
import { getDraftSessionEpoch } from "@/features/persistence/draft-store";
import { callApiData } from "@/lib/api-response";
import { readAttemptDetail } from "@/lib/attempt-detail-read";
import { withRequestDeadline } from "@/lib/request-deadline";
import {
  requestAttemptActivation,
  SNAPSHOT_PROOF_CLIENT,
} from "./attempt-write-activation";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

const openedAttemptDataSchema = z.object({
  attempt: attemptSummarySchema.nullable(),
});

export function createPracticeClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api } = http;
  function fetchOpenedAttemptApi(
    query: AttemptOpenedQuery,
  ): Promise<{ attempt: AttemptSummary | null }> {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) search.set(key, value);
    }
    return withRequestDeadline(
      (signal) =>
        api.request(
          openedAttemptDataSchema,
          `/api/student/attempts/opened?${search.toString()}`,
          { signal },
        ),
      "打开练习前核对本机稿",
    );
  }
  function activateAttemptApi(
    attemptId: string,
    request: AttemptActivateRequest,
  ): Promise<AttemptActivateData> {
    return requestAttemptActivation(http, attemptId, request);
  }
  async function protectSource(query: AttemptOpenedQuery): Promise<void> {
    const epoch = getDraftSessionEpoch();
    const opened = await fetchOpenedAttemptApi(query);
    assertDraftEpoch(epoch);
    await protectOpenedDraft(
      opened.attempt,
      activateAttemptApi,
      fetchAttemptApi,
    );
    assertDraftEpoch(epoch);
  }
  async function startAttemptApi(
    assignmentId: string,
    options?: PracticeWorkflowStartOptions,
  ): Promise<AttemptStartData> {
    await protectSource({ sourceType: "assignment", assignmentId });
    return api.request(
      attemptStartDataSchema,
      `/api/student/assignments/${encodeURIComponent(assignmentId)}/attempt`,
      {
        method: "POST",
        ...(options !== undefined ? { json: { ...options } } : {}),
        headers: SNAPSHOT_PROOF_CLIENT.headers,
      },
    );
  }
  function fetchStudentUnitLandingApi(
    courseId: string,
    unitId: string,
  ): Promise<StudentUnitLandingData> {
    return api.request(
      studentUnitLandingDataSchema,
      `/api/student/courses/${encodeURIComponent(courseId)}/units/${encodeURIComponent(unitId)}`,
    );
  }
  async function startCourseAttemptApi(
    courseId: string,
    unitId: string,
    options?: CourseAttemptStartOptions,
  ): Promise<AttemptStartData> {
    if (options?.restartAttemptId === undefined) {
      await protectSource({ sourceType: "course", courseId, unitId });
    }
    return api.request(
      attemptStartDataSchema,
      `/api/student/courses/${encodeURIComponent(courseId)}/units/${encodeURIComponent(unitId)}/attempts`,
      {
        method: "POST",
        ...(options !== undefined ? { json: { ...options } } : {}),
        headers: SNAPSHOT_PROOF_CLIENT.headers,
      },
    );
  }
  function startWrongPracticeApi(
    questionIds: string[],
    options?: PracticeWorkflowStartOptions,
    /** 建卷范围快照（#6980-2）：随卷落库，记录/轮次史标题「练的是什么」 */
    scope?: WrongPracticeScope,
    operationId?: string,
  ): Promise<AttemptStartData> {
    return api.request(attemptStartDataSchema, "/api/student/wrong-practice", {
      method: "POST",
      json: {
        questionIds,
        ...(options !== undefined ? { ...options } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(operationId !== undefined ? { operationId } : {}),
      },
    });
  }
  function saveAttemptAnswerApi(
    attemptId: string,
    questionId: string,
    answer: AttemptAnswerSaveRequest["answer"],
    sync?: Pick<
      AttemptAnswerSaveRequest,
      "baseRevision" | "mutationId" | "questionRevisionId" | "expectedFrozenAt"
    >,
  ): Promise<AttemptAnswerSaveData> {
    return withRequestDeadline(
      (signal) =>
        api.request(
          attemptAnswerSaveDataSchema,
          `/api/student/attempts/${encodeURIComponent(attemptId)}/answers/${encodeURIComponent(questionId)}`,
          {
            method: "PUT",
            json: { answer, ...sync },
            signal,
          },
        ),
      "保存答案",
    );
  }
  function setStudentFlagApi(
    attemptId: string,
    questionId: string,
    flag: StudentFlag | null,
    proof?: AttemptWriteProof,
  ): Promise<AttemptFlagData> {
    return api.request(
      attemptFlagDataSchema,
      `/api/student/attempts/${encodeURIComponent(attemptId)}/flags/${encodeURIComponent(questionId)}`,
      { method: "PUT", json: { flag, ...proof } },
    );
  }
  function fetchAttemptApi(
    attemptId: string,
    signal?: AbortSignal,
    cached?: AttemptDetailData,
  ): Promise<AttemptDetailData> {
    return readAttemptDetail(
      attemptId,
      signal,
      cached,
      (init) =>
        http.fetch(`/api/student/attempts/${encodeURIComponent(attemptId)}`, init),
      (request, reuse) =>
        callApiData(attemptDetailDataSchema, request, reuse),
    );
  }
  function updateAttemptWorkflowApi(
    attemptId: string,
    input: PracticeWorkflowUpdateRequest,
  ): Promise<AttemptWorkflowUpdateData> {
    return api.request(
      attemptWorkflowUpdateDataSchema,
      `/api/student/attempts/${encodeURIComponent(attemptId)}/workflow`,
      { method: "PATCH", json: input },
    );
  }
  return {
    fetchOpenedAttemptApi,
    activateAttemptApi,
    startAttemptApi,
    fetchStudentUnitLandingApi,
    startCourseAttemptApi,
    startWrongPracticeApi,
    saveAttemptAnswerApi,
    setStudentFlagApi,
    fetchAttemptApi,
    updateAttemptWorkflowApi,
  };
}
