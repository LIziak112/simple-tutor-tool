import {
  type PersonalLoginRequest,
  type PersonalLogoutData,
  type PersonalRegisterRequest,
  type PersonalSessionData,
  personalSessionDataSchema,
  type PersonalSessionRole,
} from "@tutor/contract";
import { z } from "zod";
import type { HttpRuntime } from "./http-runtime";

const nullablePersonalSessionDataSchema = personalSessionDataSchema.nullable();
const personalLogoutDataSchema = z.object({ paired: z.boolean() });

export function createPersonalSessionClient(http: HttpRuntime) {
  const { api } = http;
  function registerPersonalApi(
    request: PersonalRegisterRequest,
  ): Promise<PersonalSessionData> {
    return api.request(
      personalSessionDataSchema,
      "/api/public/personal/register",
      { method: "POST", json: request },
    );
  }
  function loginPersonalApi(
    request: PersonalLoginRequest,
  ): Promise<PersonalSessionData> {
    return api.request(personalSessionDataSchema, "/api/public/personal/login", {
      method: "POST",
      json: request,
    });
  }
  function checkPersonalSessionApi(
    role: PersonalSessionRole,
  ): Promise<PersonalSessionData | null> {
    return api.request(
      nullablePersonalSessionDataSchema,
      "/api/public/personal/session/check",
      { method: "POST", json: { role } },
    );
  }
  function logoutPersonalApi(
    role: PersonalSessionRole,
  ): Promise<PersonalLogoutData> {
    return api.request(
      personalLogoutDataSchema,
      "/api/public/personal/session/logout",
      { method: "POST", json: { role } },
    );
  }
  return {
    registerPersonalApi,
    loginPersonalApi,
    checkPersonalSessionApi,
    logoutPersonalApi,
  };
}
