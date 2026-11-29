import {
  type Device,
  type DeviceListData,
  type DeviceMergeIntent,
  deviceListDataSchema,
  deviceSchema,
} from "@tutor/contract";
import { z } from "zod";
import type { DeviceOwner } from "@/features/runtime/ports/devices-types";
import { ApiError } from "@/lib/api-response";
import type { HttpRuntime } from "./http-runtime";

const revokedSessionsDataSchema = z.object({
  revoked: z.number().int().nonnegative(),
});
const sessionOwnerDataSchema = z.object({ id: z.string().min(1) });

export function createDevicesClient(http: HttpRuntime) {
  const { api } = http;
  const basePath = (role: DeviceOwner["type"]) => `/api/${role}/devices`;
  function listDevicesApi(
    role: DeviceOwner["type"],
    signal?: AbortSignal,
  ): Promise<DeviceListData> {
    return api.request(deviceListDataSchema, basePath(role), {
      ...(signal !== undefined ? { signal } : {}),
    });
  }
  function renameDeviceApi(
    role: DeviceOwner["type"],
    id: string,
    name: string | null,
    signal?: AbortSignal,
  ): Promise<Device> {
    return api.request(
      deviceSchema,
      `${basePath(role)}/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        json: { name },
        ...(signal !== undefined ? { signal } : {}),
      },
    );
  }
  function mergeDevicesApi(
    role: DeviceOwner["type"],
    source: string,
    target: string,
    signal?: AbortSignal,
    intent?: DeviceMergeIntent,
  ): Promise<Device> {
    return api.request(
      deviceSchema,
      `${basePath(role)}/${encodeURIComponent(source)}/merge`,
      {
        method: "POST",
        json: {
          targetDeviceId: target,
          ...(intent === undefined ? {} : { intent }),
        },
        ...(signal !== undefined ? { signal } : {}),
      },
    );
  }
  function revokeDeviceSessionsApi(
    role: DeviceOwner["type"],
    id: string,
    signal?: AbortSignal,
  ): Promise<{ revoked: number }> {
    return api.request(
      revokedSessionsDataSchema,
      `${basePath(role)}/${encodeURIComponent(id)}/revoke-sessions`,
      {
        method: "POST",
        ...(signal !== undefined ? { signal } : {}),
      },
    );
  }
  function revokeUnassignedSessionsApi(
    role: DeviceOwner["type"],
    signal?: AbortSignal,
  ): Promise<{ revoked: number }> {
    return api.request(
      revokedSessionsDataSchema,
      `${basePath(role)}/unassigned-sessions/revoke`,
      {
        method: "POST",
        ...(signal !== undefined ? { signal } : {}),
      },
    );
  }
  async function readDeviceSessionOwner(
    role: DeviceOwner["type"],
    signal?: AbortSignal,
  ): Promise<string | null> {
    try {
      const data = await api.request(sessionOwnerDataSchema, `/api/${role}/me`, {
        ...(signal !== undefined ? { signal } : {}),
      });
      return data.id;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return null;
      throw error;
    }
  }
  return {
    listDevicesApi,
    renameDeviceApi,
    mergeDevicesApi,
    revokeDeviceSessionsApi,
    revokeUnassignedSessionsApi,
    readDeviceSessionOwner,
  };
}
