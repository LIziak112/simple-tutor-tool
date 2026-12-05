import {
  type AiPolicyInheritableMode,
  aiPolicyOverrideDataSchema,
  type AiPolicyOverrideData,
  aiPromptSettingsDataSchema,
  type AiPromptSettingsData,
  type AiPromptSettingsPutRequest,
  aiTeacherSettingsDataSchema,
  type AiTeacherSettingsData,
  type AiTeacherSettingsPutRequest,
  capabilityProfileSchema,
  type CapabilityProfile,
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
  return {
    fetchCapabilityProfile,
    saveCapabilityProfile,
    fetchPracticeFeedbackSettings,
    savePracticeFeedbackSettings,
    fetchTeacherAiSettingsApi,
    saveTeacherAiSettingsApi,
    fetchTeacherAiPromptsApi,
    saveTeacherAiPromptsApi,
    fetchAiPolicyOverrideApi,
    putAiPolicyOverrideApi,
  };
}
