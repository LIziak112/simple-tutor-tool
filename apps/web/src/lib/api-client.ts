import { deviceFetch } from "./device-registration";
import { createTypedApiClient } from "./typed-api-client";

/** 同源 API；每个成功响应都由调用方提供的共享 Zod 契约验证。 */
export const api = createTypedApiClient(deviceFetch);
