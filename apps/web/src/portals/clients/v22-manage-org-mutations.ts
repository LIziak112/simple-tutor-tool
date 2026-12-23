import {
  adminSettingsDataSchema,
  adminTeacherCreateDataSchema,
  adminTeacherResetPasswordDataSchema,
  adminTeacherSummarySchema,
  backupRestoreResultSchema,
  capabilityProfileSchema,
  courseItemDataSchema,
  deviceSchema,
  personalSessionDataSchema,
  studentCreateDataSchema,
  studentResetLinkDataSchema,
  studentResetPasswordDataSchema,
  studentSummarySchema,
  teacherApiTokenResetDataSchema,
  teacherInfoSchema,
  teacherPracticeFeedbackSettingsSchema,
} from "@tutor/contract";
import type { ZodType } from "zod";
import { z } from "zod";
import { callApiData } from "@/lib/api-response";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

const nullDataSchema = z.null();
const revokedSessionsDataSchema = z.object({
  revoked: z.number().int().nonnegative(),
});
const courseCatalogDataSchema = z.union([
  courseItemDataSchema,
  z.object({ ok: z.literal(true) }),
]);

export function createV22ManageOrgMutationOverrides(
  http: HttpRuntime,
  clearSessionCache: () => void,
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

  return {
    setupTeacher: (request) =>
      mutate(teacherInfoSchema, "public.setupTeacher", request).then((d) => {
        clearSessionCache();
        return d;
      }),
    registerTeacher: (request) =>
      mutate(teacherInfoSchema, "public.registerTeacher", request).then((d) => {
        clearSessionCache();
        return d;
      }),
    registerPersonalApi: (request) =>
      mutate(personalSessionDataSchema, "public.registerPersonal", request).then(
        (d) => {
          clearSessionCache();
          return d;
        },
      ),

    createStudentApi: (request) =>
      mutate(studentCreateDataSchema, "teacher.createStudent", request),
    updateStudentApi: (id, request) =>
      mutate(studentSummarySchema, "teacher.updateStudent", { id, request }),
    resetStudentPasswordApi: (id) =>
      mutate(studentResetPasswordDataSchema, "teacher.resetStudentPassword", {
        id,
      }),
    resetStudentLinkApi: (id) =>
      mutate(studentResetLinkDataSchema, "teacher.resetStudentLink", { id }),

    renameDeviceApi: (role, id, name, signal) =>
      mutate(deviceSchema, "common.renameDevice", { role, id, name }, signal),
    mergeDevicesApi: (role, source, target, signal, intent) =>
      mutate(
        deviceSchema,
        "common.mergeDevices",
        {
          role,
          source,
          targetDeviceId: target,
          ...(intent === undefined ? {} : { intent }),
        },
        signal,
      ),
    revokeDeviceSessionsApi: (role, id, signal) =>
      mutate(
        revokedSessionsDataSchema,
        "common.revokeDeviceSessions",
        { role, id },
        signal,
      ),
    revokeUnassignedSessionsApi: (role, signal) =>
      mutate(
        revokedSessionsDataSchema,
        "common.revokeUnassignedSessions",
        { role },
        signal,
      ),

    resetApiToken: () =>
      mutate(teacherApiTokenResetDataSchema, "teacher.resetApiToken", {}),
    saveCapabilityProfile: (profile) =>
      mutate(
        capabilityProfileSchema,
        "teacher.saveCapabilityProfile",
        profile,
      ),
    savePracticeFeedbackSettings: (request) =>
      mutate(
        teacherPracticeFeedbackSettingsSchema,
        "teacher.savePracticeFeedbackSettings",
        request,
      ),

    createAdminTeacherApi: (request) =>
      mutate(adminTeacherCreateDataSchema, "admin.createTeacher", request),
    updateAdminTeacherApi: (id, request) =>
      mutate(adminTeacherSummarySchema, "admin.updateTeacher", { id, request }),
    disableAdminTeacherApi: (id) =>
      mutate(adminTeacherSummarySchema, "admin.disableTeacher", { id }),
    enableAdminTeacherApi: (id) =>
      mutate(adminTeacherSummarySchema, "admin.enableTeacher", { id }),
    resetAdminTeacherPasswordApi: (id, request) =>
      mutate(adminTeacherResetPasswordDataSchema, "admin.resetTeacherPassword", {
        id,
        request,
      }),
    updateAdminSettingsApi: (request) =>
      mutate(adminSettingsDataSchema, "admin.updateSettings", request),
    deleteAdminSharedFileApi: (filename) =>
      mutate(nullDataSchema, "admin.deleteSharedFile", { filename }),

    deleteReportApi: (reportId) =>
      mutate(nullDataSchema, "teacher.deleteReport", { reportId }),
    restoreBackupApi: (zip, password) => {
      const form = new FormData();
      form.append("zip", zip);
      form.append("password", password);
      return callApiData(backupRestoreResultSchema, () =>
        http.fetch("/portal/restore-backup", { method: "POST", body: form }),
      );
    },
    manageCourseCatalogApi: (courseId, request) =>
      mutate(courseCatalogDataSchema, "teacher.manageCourseCatalog", {
        courseId,
        request,
      }),
  };
}
