import {
  adminOverviewDataSchema,
  type AdminOverviewData,
  adminSettingsDataSchema,
  type AdminSettingsData,
  type AdminSettingsUpdateRequest,
  adminTeacherCreateDataSchema,
  type AdminTeacherCreateData,
  type AdminTeacherCreateRequest,
  adminTeacherListDataSchema,
  type AdminTeacherListData,
  adminTeacherResetPasswordDataSchema,
  type AdminTeacherResetPasswordData,
  type AdminTeacherResetPasswordRequest,
  adminTeacherSummarySchema,
  type AdminTeacherSummary,
  type AdminTeacherUpdateRequest,
} from "@tutor/contract";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createAdministrationClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api } = http;
  function fetchAdminTeachers(
    status: "all" | "active" | "disabled",
  ): Promise<AdminTeacherListData> {
    return api.request(adminTeacherListDataSchema, "/api/admin/teachers", {
      query: { status },
    });
  }
  function createAdminTeacherApi(
    request: AdminTeacherCreateRequest,
  ): Promise<AdminTeacherCreateData> {
    return api.request(adminTeacherCreateDataSchema, "/api/admin/teachers", {
      method: "POST",
      json: request,
    });
  }
  function updateAdminTeacherApi(
    id: string,
    request: AdminTeacherUpdateRequest,
  ): Promise<AdminTeacherSummary> {
    return api.request(
      adminTeacherSummarySchema,
      `/api/admin/teachers/${encodeURIComponent(id)}`,
      { method: "PATCH", json: request },
    );
  }
  function disableAdminTeacherApi(id: string): Promise<AdminTeacherSummary> {
    return api.request(
      adminTeacherSummarySchema,
      `/api/admin/teachers/${encodeURIComponent(id)}/disable`,
      { method: "POST" },
    );
  }
  function enableAdminTeacherApi(id: string): Promise<AdminTeacherSummary> {
    return api.request(
      adminTeacherSummarySchema,
      `/api/admin/teachers/${encodeURIComponent(id)}/enable`,
      { method: "POST" },
    );
  }
  function resetAdminTeacherPasswordApi(
    id: string,
    request: AdminTeacherResetPasswordRequest,
  ): Promise<AdminTeacherResetPasswordData> {
    return api.request(
      adminTeacherResetPasswordDataSchema,
      `/api/admin/teachers/${encodeURIComponent(id)}/reset-password`,
      { method: "POST", json: request },
    );
  }
  function fetchAdminSettings(): Promise<AdminSettingsData> {
    return api.request(adminSettingsDataSchema, "/api/admin/settings");
  }
  function updateAdminSettingsApi(
    request: AdminSettingsUpdateRequest,
  ): Promise<AdminSettingsData> {
    return api.request(adminSettingsDataSchema, "/api/admin/settings", {
      method: "PATCH",
      json: request,
    });
  }
  function fetchAdminOverview(): Promise<AdminOverviewData> {
    return api.request(adminOverviewDataSchema, "/api/admin/overview");
  }
  return {
    fetchAdminTeachers,
    createAdminTeacherApi,
    updateAdminTeacherApi,
    disableAdminTeacherApi,
    enableAdminTeacherApi,
    resetAdminTeacherPasswordApi,
    fetchAdminSettings,
    updateAdminSettingsApi,
    fetchAdminOverview,
  };
}
