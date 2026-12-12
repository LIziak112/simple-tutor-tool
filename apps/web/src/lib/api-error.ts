import type { RequestDiagnostics } from "@tutor/contract";

/** 业务错误可按错误码分支处理，extra 携带统一响应壳以外的诊断。 */
export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly extra?: Record<string, unknown>,
    readonly diagnostics?: RequestDiagnostics,
  ) {
    super(message);
    this.name = "ApiError";
  }
}
