import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { ActorContext, ActorOpaqueId, NamespaceId } from '@learning-kernel/core';
import { readableInkPngSize } from '@ownclass/plugins';
import {
  AI_MATERIAL_MAX_COUNT,
  AI_MATERIAL_PNG_MAX_BYTES,
  AI_MATERIAL_TOTAL_MAX_BYTES,
  aiTaskMaterialInternalSchema,
  aiTaskMaterialSchema,
  type AiMaterialBatchUploadItem,
} from '@tutor/contract';
import {
  FormalAiTaskError,
  formalAiTaskRecordSchema,
  readFormalAiCurrentTaskPolicy,
  requireUsableMode,
  resolveFormalAiBlobDir,
  transcriptId,
  type FormalAiTaskRecord,
  type FormalAiTaskUnlockedRepo,
} from './formal-ai-task-context.js';
import type { McpIdentity } from './mcp-auth.js';

export type FormalAiTaskMaterialPublic = z.infer<typeof aiTaskMaterialSchema>;
export type FormalAiTaskMaterialInternal = z.infer<typeof aiTaskMaterialInternalSchema>;

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MATERIALS_SUBDIR = 'ai-task-materials';
const SAFE_SEGMENT_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const FILE_PARAM_RE = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?:\.png)?$/;
const DATA_PNG_PREFIX_RE = /^data:image\/png;base64,/i;
const DATA_OTHER_PREFIX_RE = /^data:/i;
const BASE64_BODY_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function isSafePathSegment(segment: string): boolean {
  return (
    SAFE_SEGMENT_RE.test(segment) &&
    segment !== '.' &&
    segment !== '..' &&
    !segment.includes('..') &&
    !segment.includes('/') &&
    !segment.includes('\\')
  );
}

function resolveRealBlobRoot(blobDir: string): string {
  const resolved = path.resolve(blobDir);
  fs.mkdirSync(resolved, { recursive: true });
  return fs.realpathSync(resolved);
}

function ensureContainedDirectory(realRoot: string, segments: readonly string[]): string {
  let current = realRoot;
  for (const segment of segments) {
    const next = path.resolve(current, segment);
    if (!next.startsWith(realRoot + path.sep)) {
      throw new FormalAiTaskError('VALIDATION_ERROR', '材料存储目录越界。', 400);
    }
    if (!fs.existsSync(next)) {
      fs.mkdirSync(next);
    }
    const stat = fs.lstatSync(next);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new FormalAiTaskError('CAPABILITY_UNAVAILABLE', '材料存储目录状态异常。', 503);
    }
    const realNext = fs.realpathSync(next);
    if (!realNext.startsWith(realRoot + path.sep)) {
      throw new FormalAiTaskError('CAPABILITY_UNAVAILABLE', '材料存储目录软链越界。', 503);
    }
    current = realNext;
  }
  return current;
}

function decodeAndValidatePng(item: AiMaterialBatchUploadItem): {
  readonly bytes: Buffer;
  readonly width: number;
  readonly height: number;
} {
  const raw = item.pngBase64.trim();
  if (DATA_OTHER_PREFIX_RE.test(raw) && !DATA_PNG_PREFIX_RE.test(raw)) {
    throw new FormalAiTaskError('VALIDATION_ERROR', '材料仅支持 PNG 图片格式。', 400);
  }
  const stripped = raw.replace(DATA_PNG_PREFIX_RE, '').replace(/\s+/g, '');
  if (stripped.length === 0 || stripped.length % 4 === 1 || !BASE64_BODY_RE.test(stripped)) {
    throw new FormalAiTaskError('VALIDATION_ERROR', '材料图片 Base64 编码无效。', 400);
  }
  const padding = stripped.endsWith('==') ? 2 : stripped.endsWith('=') ? 1 : 0;
  const estimatedBytes = Math.floor((stripped.length * 3) / 4) - padding;
  if (estimatedBytes <= 0) {
    throw new FormalAiTaskError('VALIDATION_ERROR', '材料图片内容为空。', 400);
  }
  if (estimatedBytes > AI_MATERIAL_PNG_MAX_BYTES) {
    throw new FormalAiTaskError('AI_MATERIAL_TOO_LARGE', '单张手写材料图片不能超过 2MiB。', 400);
  }
  const bytes = Buffer.from(stripped, 'base64');
  if (bytes.byteLength <= 0) {
    throw new FormalAiTaskError('VALIDATION_ERROR', '材料图片内容为空。', 400);
  }
  if (bytes.byteLength > AI_MATERIAL_PNG_MAX_BYTES) {
    throw new FormalAiTaskError('AI_MATERIAL_TOO_LARGE', '单张手写材料图片不能超过 2MiB。', 400);
  }
  if (bytes.byteLength < 24 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new FormalAiTaskError('VALIDATION_ERROR', '材料文件不是合法的 PNG 图片（魔数校验失败）。', 400);
  }
  const ihdrLen = bytes.readUInt32BE(8);
  const ihdrType = bytes.toString('latin1', 12, 16);
  if (ihdrLen !== 13 || ihdrType !== 'IHDR') {
    throw new FormalAiTaskError('VALIDATION_ERROR', '材料 PNG 缺少合法的 IHDR 头。', 400);
  }
  const ihdrWidth = bytes.readUInt32BE(16);
  const ihdrHeight = bytes.readUInt32BE(20);
  const decodedSize = readableInkPngSize(bytes);
  if (
    !decodedSize ||
    decodedSize.width !== ihdrWidth ||
    decodedSize.height !== ihdrHeight ||
    decodedSize.width !== item.pixelWidth ||
    decodedSize.height !== item.pixelHeight
  ) {
    throw new FormalAiTaskError(
      'VALIDATION_ERROR',
      '材料 PNG 结构无效或申报宽高与实际像素尺寸不一致。',
      400,
    );
  }
  return { bytes, width: decodedSize.width, height: decodedSize.height };
}

export function storeFormalAiTaskMaterials(input: {
  readonly blobDir: string;
  readonly namespaceId: string;
  readonly taskId: string;
  readonly items: readonly AiMaterialBatchUploadItem[];
}): {
  readonly publicMaterials: readonly FormalAiTaskMaterialPublic[];
  readonly internalMaterials: readonly FormalAiTaskMaterialInternal[];
  readonly totalBytes: number;
} {
  const parsedTaskId = z.uuid().safeParse(input.taskId);
  if (!isSafePathSegment(input.namespaceId) || !parsedTaskId.success) {
    throw new FormalAiTaskError('VALIDATION_ERROR', '任务标识或租户空间格式无效。', 400);
  }
  if (input.items.length > AI_MATERIAL_MAX_COUNT) {
    throw new FormalAiTaskError('AI_MATERIAL_COUNT', '单题最多上传 12 张手写材料图片。', 400);
  }
  if (input.items.length === 0) {
    return { publicMaterials: [], internalMaterials: [], totalBytes: 0 };
  }

  let totalBytes = 0;
  const prepared = input.items.map((item) => {
    const decoded = decodeAndValidatePng(item);
    totalBytes += decoded.bytes.byteLength;
    if (totalBytes > AI_MATERIAL_TOTAL_MAX_BYTES) {
      throw new FormalAiTaskError('AI_MATERIAL_TOO_LARGE', '单题手写材料总大小不能超过 8MiB。', 400);
    }
    const id = crypto.randomUUID();
    const hash = crypto.createHash('sha256').update(decoded.bytes).digest('hex');
    return {
      id,
      item,
      bytes: decoded.bytes,
      width: decoded.width,
      height: decoded.height,
      hash,
    };
  });

  const realRoot = resolveRealBlobRoot(input.blobDir);
  const taskDir = ensureContainedDirectory(realRoot, [
    MATERIALS_SUBDIR,
    input.namespaceId,
    parsedTaskId.data,
  ]);
  const writtenFiles: string[] = [];
  const publicMaterials: FormalAiTaskMaterialPublic[] = [];
  const internalMaterials: FormalAiTaskMaterialInternal[] = [];

  try {
    for (const entry of prepared) {
      const filename = `${entry.id}.png`;
      const absFile = path.resolve(taskDir, filename);
      if (!absFile.startsWith(taskDir + path.sep)) {
        throw new FormalAiTaskError('VALIDATION_ERROR', '材料文件路径越界。', 400);
      }
      fs.writeFileSync(absFile, entry.bytes, { flag: 'wx' });
      writtenFiles.push(absFile);

      const publicRow = aiTaskMaterialSchema.parse({
        id: entry.id,
        taskId: parsedTaskId.data,
        kind: entry.item.kind,
        pageIndex: entry.item.pageIndex,
        pixelWidth: entry.width,
        pixelHeight: entry.height,
        byteSize: entry.bytes.byteLength,
        hash: entry.hash,
        state: 'ready',
        missingReason: null,
      });
      const relPngPath = path.posix.join(
        MATERIALS_SUBDIR,
        input.namespaceId,
        parsedTaskId.data,
        filename,
      );
      const internalRow = aiTaskMaterialInternalSchema.parse({
        ...publicRow,
        pngPath: relPngPath,
      });
      publicMaterials.push(publicRow);
      internalMaterials.push(internalRow);
    }
  } catch (error) {
    for (const file of writtenFiles) {
      fs.rmSync(file, { force: true });
    }
    throw error;
  }

  return { publicMaterials, internalMaterials, totalBytes };
}

export function readFormalAiTaskMaterialBytes(input: {
  readonly blobDir: string;
  readonly namespaceId: string;
  readonly taskId: string;
  readonly materialIdOrFile: string;
  readonly allowedMaterials?: readonly FormalAiTaskMaterialPublic[];
}): Buffer | null {
  const parsedTaskId = z.uuid().safeParse(input.taskId);
  if (!isSafePathSegment(input.namespaceId) || !parsedTaskId.success) {
    return null;
  }
  const fileMatch = FILE_PARAM_RE.exec(input.materialIdOrFile);
  if (!fileMatch || !fileMatch[1]) {
    return null;
  }
  const parsedMaterialId = z.uuid().safeParse(fileMatch[1].toLowerCase());
  if (!parsedMaterialId.success) {
    return null;
  }
  const materialId = parsedMaterialId.data;
  if (
    input.allowedMaterials !== undefined &&
    !input.allowedMaterials.some((m) => m.id === materialId && m.state === 'ready')
  ) {
    return null;
  }

  let realRoot: string;
  try {
    const resolvedRoot = path.resolve(input.blobDir);
    if (!fs.existsSync(resolvedRoot)) return null;
    realRoot = fs.realpathSync(resolvedRoot);
  } catch {
    return null;
  }

  const materialsBase = path.join(realRoot, MATERIALS_SUBDIR);
  const candidate = path.resolve(
    materialsBase,
    input.namespaceId,
    parsedTaskId.data,
    `${materialId}.png`,
  );
  if (!candidate.startsWith(materialsBase + path.sep)) {
    return null;
  }

  try {
    const stat = fs.lstatSync(candidate);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    if (stat.size < 24 || stat.size > AI_MATERIAL_PNG_MAX_BYTES) return null;
    const realFile = fs.realpathSync(candidate);
    if (!realFile.startsWith(materialsBase + path.sep)) return null;
    const bytes = fs.readFileSync(realFile);
    if (bytes.byteLength < 24 || bytes.byteLength > AI_MATERIAL_PNG_MAX_BYTES) return null;
    if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
    return bytes;
  } catch {
    return null;
  }
}

export function readFormalAiActorTaskMaterialPng(
  repo: FormalAiTaskUnlockedRepo,
  actor: ActorContext,
  taskId: string,
  materialIdOrFile: string,
  blobDir?: string,
): Buffer | null {
  const parsedTaskId = z.uuid().safeParse(taskId);
  if (!parsedTaskId.success) return null;
  const record = repo.readRawRecord(actor, parsedTaskId.data);
  if (!record) return null;
  let targetBlobDir: string;
  try {
    targetBlobDir = resolveFormalAiBlobDir(repo.deps, blobDir);
  } catch {
    return null;
  }
  return readFormalAiTaskMaterialBytes({
    blobDir: targetBlobDir,
    namespaceId: actor.namespaceId,
    taskId: record.task.id,
    materialIdOrFile,
    allowedMaterials: record.task.materials,
  });
}

export async function readFormalAiMcpTaskMaterial(
  repo: FormalAiTaskUnlockedRepo,
  identity: McpIdentity,
  taskId: string,
  materialIdOrFile: string,
  blobDir?: string,
): Promise<{
  readonly bytes: Buffer;
  readonly material: FormalAiTaskMaterialPublic;
} | null> {
  const parsedTaskId = z.uuid().safeParse(taskId);
  if (!parsedTaskId.success) return null;
  let targetBlobDir: string;
  try {
    targetBlobDir = resolveFormalAiBlobDir(repo.deps, blobDir);
  } catch {
    return null;
  }

  let record: FormalAiTaskRecord | null = null;
  let namespaceId: NamespaceId = identity.actor.namespaceId;

  if (identity.endpoint === 'teacher') {
    const owner = repo.deps.cognitiveStore.findChatTranscriptOwner(transcriptId(parsedTaskId.data));
    if (!owner || owner.namespaceId !== identity.actor.namespaceId) return null;
    const member = repo.deps
      .getDb()
      .prepare(
        `SELECT 1 FROM principal_bindings b
         JOIN host_students s
           ON s.namespace_id = b.namespace_id AND s.student_id = b.principal_id
         WHERE b.namespace_id = ? AND b.actor_opaque_id = ? AND b.tombstoned_at IS NULL
         LIMIT 1`,
      )
      .get(owner.namespaceId, owner.learnerOpaqueId);
    if (!member) return null;
    const stored = repo.deps.cognitiveStore.getChatTranscript(
      owner.namespaceId as NamespaceId,
      owner.learnerOpaqueId as ActorOpaqueId,
      transcriptId(parsedTaskId.data),
    );
    const parsedRecord = formalAiTaskRecordSchema.safeParse(stored?.content);
    if (!parsedRecord.success) return null;
    record = parsedRecord.data;
    namespaceId = owner.namespaceId as NamespaceId;
  } else {
    record = repo.readRawRecord(identity.actor, parsedTaskId.data);
    if (!record) return null;
    const { resolution } = await readFormalAiCurrentTaskPolicy(
      repo.deps,
      identity.actor,
      record.task,
    );
    const hasReplies = record.messages.some((m) => m.role === 'assistant');
    requireUsableMode(resolution, hasReplies ? record.task.modeAtSend : undefined);
  }

  const ready = record.task.materials.filter((m) => m.state === 'ready');
  const cleaned = materialIdOrFile.replace(/\.png$/i, '').toLowerCase();
  const matched = ready.find((m) => m.id.toLowerCase() === cleaned);
  if (!matched) return null;
  const bytes = readFormalAiTaskMaterialBytes({
    blobDir: targetBlobDir,
    namespaceId,
    taskId: record.task.id,
    materialIdOrFile: matched.id,
    allowedMaterials: record.task.materials,
  });
  return bytes ? { bytes, material: matched } : null;
}

export function pngBytesResponse(
  pngBytes: Buffer,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(new Uint8Array(pngBytes), {
    status: 200,
    headers: {
      'Content-Type': 'image/png',
      'Content-Length': String(pngBytes.byteLength),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });
}
