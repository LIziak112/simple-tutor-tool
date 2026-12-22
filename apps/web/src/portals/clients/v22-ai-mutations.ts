import {
  type AiAttemptReviewAction,
  aiAttemptReviewCreateDataSchema,
  type AiAttemptReviewCreateRequest,
  aiAttemptReviewListDataSchema,
  aiAttemptReviewTaskPublicSchema,
  aiConnectionCreateDataSchema,
  type AiConnectionCreateRequest,
  aiConnectionDeleteDataSchema,
  aiConnectionModelsDataSchema,
  type AiConnectionModelsRequest,
  aiConnectionPatchDataSchema,
  type AiConnectionPatchRequest,
  aiConnectionProbeDataSchema,
  type AiConnectionProbeRequest,
  aiConnectionTestDataSchema,
  type AiPolicyInheritableMode,
  aiPolicyOverrideDataSchema,
  aiPromptSettingsDataSchema,
  type AiPromptSettingsPutRequest,
  type AiTaskCreateRequest,
  aiTaskFollowupDataSchema,
  type AiTaskFollowupRequest,
  aiTaskPublicSchema,
  aiTeacherSettingsDataSchema,
  type AiTeacherSettingsPutRequest,
} from "@tutor/contract";
import type { ZodType } from "zod";
import type { AiPolicySubjectRef } from "@/features/runtime/client-types";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createV22AiMutationOverrides(
  http: HttpRuntime,
): Partial<ClientServices> {
  function mutate<T>(
    schema: ZodType<T>,
    op: string,
    params: unknown = {},
    signal?: AbortSignal,
  ): Promise<T> {
    return http.api.request(schema, "/portal/mutate", {
      method: "POST",
      json: { op, params },
      ...(signal === undefined ? {} : { signal }),
    });
  }

  function query<T>(
    schema: ZodType<T>,
    op: string,
    params: unknown = {},
    signal?: AbortSignal,
  ): Promise<T> {
    return http.api.request(schema, "/portal/query", {
      method: "POST",
      json: { op, params },
      ...(signal === undefined ? {} : { signal }),
    });
  }

  return {
    saveTeacherAiSettingsApi: (request: AiTeacherSettingsPutRequest) =>
      mutate(aiTeacherSettingsDataSchema, "teacher.saveAiSettings", request),

    saveTeacherAiPromptsApi: (request: AiPromptSettingsPutRequest) =>
      mutate(aiPromptSettingsDataSchema, "teacher.saveAiPrompts", request),

    putAiPolicyOverrideApi: (
      subject: AiPolicySubjectRef,
      mode: AiPolicyInheritableMode,
    ) =>
      mutate(aiPolicyOverrideDataSchema, "teacher.putAiPolicyOverride", {
        subject,
        mode,
      }),

    createStudentAiConnectionApi: (request: AiConnectionCreateRequest) =>
      mutate(aiConnectionCreateDataSchema, "student.createAiConnection", request),

    patchStudentAiConnectionApi: (
      connectionId: string,
      request: AiConnectionPatchRequest,
    ) =>
      mutate(aiConnectionPatchDataSchema, "student.patchAiConnection", {
        connectionId,
        request,
      }),

    deleteStudentAiConnectionApi: (connectionId: string) =>
      mutate(aiConnectionDeleteDataSchema, "student.deleteAiConnection", {
        connectionId,
      }),

    testStudentAiConnectionApi: (connectionId: string) =>
      mutate(aiConnectionTestDataSchema, "student.testAiConnection", {
        connectionId,
      }),

    fetchStudentAiConnectionModelsApi: (request: AiConnectionModelsRequest) =>
      mutate(
        aiConnectionModelsDataSchema,
        "student.aiConnectionModels",
        request,
      ),

    probeStudentAiConnectionApi: (request: AiConnectionProbeRequest) =>
      mutate(
        aiConnectionProbeDataSchema,
        "student.probeAiConnection",
        request,
      ),

    createStudentAiTaskApi: (request: AiTaskCreateRequest) =>
      mutate(aiTaskPublicSchema, "student.createAiTask", request),

    openStudentAiReplyApi: (taskId: string) =>
      mutate(aiTaskPublicSchema, "student.openAiReply", { taskId }),

    followupStudentAiTaskApi: (
      taskId: string,
      request: AiTaskFollowupRequest,
    ) =>
      mutate(aiTaskFollowupDataSchema, "student.followupAiTask", {
        taskId,
        request,
      }),

    studentAiTaskActionApi: (
      taskId: string,
      action: "cancel" | "resume" | "retry" | "archive",
    ) => mutate(aiTaskPublicSchema, "student.aiTaskAction", { taskId, action }),

    createStudentAiAttemptReviewApi: (request: AiAttemptReviewCreateRequest) =>
      mutate(
        aiAttemptReviewCreateDataSchema,
        "student.createAiAttemptReview",
        request,
      ),

    postStudentAiAttemptReviewActionApi: (
      taskId: string,
      action: AiAttemptReviewAction,
    ) =>
      mutate(
        aiAttemptReviewTaskPublicSchema,
        "student.aiAttemptReviewAction",
        { taskId, action },
      ),

    listStudentAiAttemptReviewQueueApi: (
      archived: "exclude" | "only",
      attemptId?: string,
    ) =>
      query(aiAttemptReviewListDataSchema, "student.aiAttemptReviews", {
        archived,
        ...(attemptId !== undefined ? { attemptId } : {}),
      }),
  };
}
