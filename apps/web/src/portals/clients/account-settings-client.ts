import {
  backupSnapshotListDataSchema,
  type BackupSnapshotList,
  teacherApiTokenDataSchema,
  type TeacherApiTokenData,
  teacherApiTokenResetDataSchema,
  type TeacherApiTokenResetData,
} from "@tutor/contract";
import type { HttpRuntime } from "./http-runtime";
import type { ClientServices } from "./service-types";

export function createAccountSettingsClient(
  http: HttpRuntime,
  _deps: () => ClientServices,
) {
  const { api } = http;
  function fetchBackupSnapshots(): Promise<BackupSnapshotList> {
    return api.request(
      backupSnapshotListDataSchema,
      "/api/teacher/backup/snapshots",
    );
  }
  function fetchApiToken(): Promise<TeacherApiTokenData> {
    return api.request(teacherApiTokenDataSchema, "/api/teacher/api-token");
  }
  function resetApiToken(): Promise<TeacherApiTokenResetData> {
    return api.request(teacherApiTokenResetDataSchema, "/api/teacher/api-token", {
      method: "POST",
    });
  }
  return { fetchBackupSnapshots, fetchApiToken, resetApiToken };
}
