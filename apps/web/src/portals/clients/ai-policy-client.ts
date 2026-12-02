import {
  type AiPolicyInheritableMode,
  aiPolicyOverrideDataSchema,
  type AiPolicyOverrideData,
  aiPromptSettingsDataSchema,
  type AiPromptSettingsData,
  type AiPromptSettingsPutRequest,
  aiTeacherAttemptRecordsDataSchema,
  type AiTeacherAttemptRecordsData,
  aiTeacherSettingsDataSchema,
  type AiTeacherSettingsData,
  type AiTeacherSettingsPutRequest,
  aiTeacherTaskDetailDataSchema,
  type AiTeacherTaskDetailData,
  capabilityProfileSchema,
  type CapabilityProfile,
  studentQuickButtonsDataSchema,
  type StudentQuickButtonsData,
  type StudentQuickButtonsPutRequest,
  teacherPracticeFeedbackSettingsSchema,
  type TeacherPracticeFeedbackSettings,
  type TeacherPracticeFeedbackSettingsUpdateRequest,
} from "@tutor/contract";
import type { AiPolicySubjectRef } from "@/features/runtime/client-types";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createAiPolicyClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api } = http;
  function fetchCapabilityProfile(): Promise<CapabilityProfile> {
    return api.request(
      capabilityProfileSchema,
      "/api/teacher/settings/capability-profile",
    );
  }
  function saveCapabilityProfile(
    profile: CapabilityProfile,
  ): Promise<CapabilityProfile> {
    return api.request(
      capabilityProfileSchema,
      "/api/teacher/settings/capability-profile",
      { method: "PUT", json: profile },
    );
  }
  function fetchPracticeFeedbackSettings(): Promise<TeacherPracticeFeedbackSettings> {
    return api.request(
      teacherPracticeFeedbackSettingsSchema,
      "/api/teacher/settings/practice-feedback",
    );
  }
  function savePracticeFeedbackSettings(
    request: TeacherPracticeFeedbackSettingsUpdateRequest,
  ): Promise<TeacherPracticeFeedbackSettings> {
    return api.request(
      teacherPracticeFeedbackSettingsSchema,
      "/api/teacher/settings/practice-feedback",
      { method: "PUT", json: request },
    );
  }
  function fetchTeacherAiSettingsApi(): Promise<AiTeacherSettingsData> {
    return api.request(aiTeacherSettingsDataSchema, "/api/teacher/ai/settings");
  }
  function saveTeacherAiSettingsApi(
    request: AiTeacherSettingsPutRequest,
  ): Promise<AiTeacherSettingsData> {
    return api.request(aiTeacherSettingsDataSchema, "/api/teacher/ai/settings", {
      method: "PUT",
      json: request,
    });
  }
  function fetchTeacherAiPromptsApi(): Promise<AiPromptSettingsData> {
    return api.request(aiPromptSettingsDataSchema, "/api/teacher/ai/prompts");
  }
  function saveTeacherAiPromptsApi(
    request: AiPromptSettingsPutRequest,
  ): Promise<AiPromptSettingsData> {
    return api.request(aiPromptSettingsDataSchema, "/api/teacher/ai/prompts", {
      method: "PUT",
      json: request,
    });
  }
  function fetchStudentAiPromptsApi(): Promise<AiPromptSettingsData> {
    return api.request(aiPromptSettingsDataSchema, "/api/student/ai/prompts");
  }
  function saveStudentAiPromptsApi(
    request: AiPromptSettingsPutRequest,
  ): Promise<AiPromptSettingsData> {
    return api.request(aiPromptSettingsDataSchema, "/api/student/ai/prompts", {
      method: "PUT",
      json: request,
    });
  }
  function policyPath(subject: AiPolicySubjectRef): string {
    const collection = subject.type === "student" ? "students" : "assignments";
    return `/api/teacher/${collection}/${encodeURIComponent(subject.id)}/ai-policy`;
  }
  function fetchAiPolicyOverrideApi(
    subject: AiPolicySubjectRef,
  ): Promise<AiPolicyOverrideData> {
    return api.request(aiPolicyOverrideDataSchema, policyPath(subject));
  }
  function putAiPolicyOverrideApi(
    subject: AiPolicySubjectRef,
    mode: AiPolicyInheritableMode,
  ): Promise<AiPolicyOverrideData> {
    return api.request(aiPolicyOverrideDataSchema, policyPath(subject), {
      method: "PUT",
      json: { mode },
    });
  }
  function fetchTeacherAttemptAiRecordsApi(
    attemptId: string,
  ): Promise<AiTeacherAttemptRecordsData> {
    return api.request(
      aiTeacherAttemptRecordsDataSchema,
      `/api/teacher/attempts/${encodeURIComponent(attemptId)}/ai-records`,
    );
  }
  function fetchTeacherAiTaskDetailApi(
    taskId: string,
  ): Promise<AiTeacherTaskDetailData> {
    return api.request(
      aiTeacherTaskDetailDataSchema,
      `/api/teacher/ai/tasks/${encodeURIComponent(taskId)}`,
    );
  }
  function teacherAiTaskMaterialPngUrl(
    taskId: string,
    materialId: string,
  ): string {
    return `/api/teacher/ai/tasks/${encodeURIComponent(taskId)}/materials/${encodeURIComponent(materialId)}/image.png`;
  }
  function fetchStudentQuickButtonsApi(): Promise<StudentQuickButtonsData> {
    return api.request(
      studentQuickButtonsDataSchema,
      "/api/student/ai/quick-buttons",
    );
  }
  function saveStudentQuickButtonsApi(
    request: StudentQuickButtonsPutRequest,
  ): Promise<StudentQuickButtonsData> {
    return api.request(
      studentQuickButtonsDataSchema,
      "/api/student/ai/quick-buttons",
      { method: "PUT", json: request },
    );
  }
  return {
    fetchCapabilityProfile,
    saveCapabilityProfile,
    fetchPracticeFeedbackSettings,
    savePracticeFeedbackSettings,
    fetchTeacherAiSettingsApi,
    saveTeacherAiSettingsApi,
    fetchTeacherAiPromptsApi,
    saveTeacherAiPromptsApi,
    fetchStudentAiPromptsApi,
    saveStudentAiPromptsApi,
    fetchAiPolicyOverrideApi,
    putAiPolicyOverrideApi,
    fetchTeacherAttemptAiRecordsApi,
    fetchTeacherAiTaskDetailApi,
    teacherAiTaskMaterialPngUrl,
    fetchStudentQuickButtonsApi,
    saveStudentQuickButtonsApi,
  };
}
