import { z } from "zod";
import { teacherLoginNameSchema } from "./auth.ts";
import { importCommitDataSchema, importPreviewDataSchema } from "./content-api.ts";

/** 共享文件名：禁止路径分隔符、`.` / `..` 与 NUL，防路径穿越 */
export const sharedFilenameSchema = z
  .string()
  .min(1, "文件名不能为空")
  .max(255, "文件名过长")
  .refine(
    (name) =>
      !name.includes("/") &&
      !name.includes("\\") &&
      name !== "." &&
      name !== ".." &&
      !name.includes("\0"),
    "文件名不合法（不能包含路径分隔符）",
  );

const sharedFileKindSchema = z.enum(["lecture", "practice", "lesson"]);
const sharedFileSourceSchema = z.enum(["published", "local"]);

export const sharedFileSummarySchema = z.object({
  filename: z.string().min(1),
  kind: sharedFileKindSchema,
  title: z.string().min(1),
  questionCount: z.number().int().min(0),
  publisher: teacherLoginNameSchema.nullable(),
  publishedAt: z.string().min(1),
  source: sharedFileSourceSchema,
  canDelete: z.boolean(),
});

export const sharedFileListSchema = z.object({
  files: z.array(sharedFileSummarySchema),
  truncated: z.boolean(),
  oversizeHidden: z.number().int().min(0),
});

export const sharedPublishDataSchema = z.object({
  filename: z.string().min(1),
});

export const sharedPreviewRequestSchema = z.object({
  filename: sharedFilenameSchema,
  folderId: z.uuid("folderId 必须是 UUID 格式").nullable().optional(),
});

export const sharedImportRequestSchema = z.object({
  filename: sharedFilenameSchema,
  folderId: z.uuid("folderId 必须是 UUID 格式").nullable().optional(),
});

export const sharedPreviewDataSchema = importPreviewDataSchema.extend({
  markdown: z.string(),
});

export const sharedImportDataSchema = importCommitDataSchema;

export const sharedErrorCodeSchema = z.enum([
  "SHARED_FILE_NOT_FOUND",
  "FORBIDDEN_SHARED_FILE",
]);

export type SharedFileSummary = z.infer<typeof sharedFileSummarySchema>;
export type SharedFileList = z.infer<typeof sharedFileListSchema>;
export type SharedPublishData = z.infer<typeof sharedPublishDataSchema>;
export type SharedPreviewRequest = z.infer<typeof sharedPreviewRequestSchema>;
export type SharedPreviewData = z.infer<typeof sharedPreviewDataSchema>;
export type SharedImportRequest = z.infer<typeof sharedImportRequestSchema>;

// ---------- 运行时公开配置契约（GET /api/public/config） ----------

export const publicConfigDataSchema = z.object({
  pwaEnabled: z.boolean(),
  publicUrl: z.string().min(1),
});
export type PublicConfigData = z.infer<typeof publicConfigDataSchema>;

// ---------- DSL 规范文件直出契约（GET /api/public/spec/:file） ----------

export const specFileNames = [
  "rules.md",
  "example.md",
  "prompt.md",
  "schema.json",
  "capabilities.json",
] as const;

export type SpecFileName = (typeof specFileNames)[number];
export const specFileNameSchema = z.enum(specFileNames);

export const specFileContentTypes: Readonly<Record<SpecFileName, string>> = {
  "rules.md": "text/markdown; charset=utf-8",
  "example.md": "text/markdown; charset=utf-8",
  "prompt.md": "text/markdown; charset=utf-8",
  "schema.json": "application/json; charset=utf-8",
  "capabilities.json": "application/json; charset=utf-8",
};

// ---------- 请求诊断响应头解析 ----------

const REQUEST_ID_HEADER = "x-request-id";
const BUILD_VERSION_HEADER = "x-build-version";

export type RequestDiagnostics = {
  readonly requestId: string | null;
  readonly buildVersion: string | null;
};

const requestIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const buildVersionPattern = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,79}$/;

function parseBuildVersion(value?: string | null): string | null {
  return value != null && buildVersionPattern.test(value) ? value : null;
}

export function responseDiagnosticsOf(headers: {
  get(name: string): string | null;
}): RequestDiagnostics {
  const requestId = headers.get(REQUEST_ID_HEADER);
  return {
    requestId:
      requestId !== null && requestIdPattern.test(requestId) ? requestId : null,
    buildVersion: parseBuildVersion(headers.get(BUILD_VERSION_HEADER)),
  };
}
