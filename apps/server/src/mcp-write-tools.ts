import crypto from 'node:crypto';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/server';
import {
  IMPORT_MAX_BATCH_BYTES,
  IMPORT_MAX_FILE_BYTES,
  IMPORT_MAX_FILES_PER_BATCH,
  importCommitRequestSchema,
  assignmentCreateRequestSchema,
  assignmentListQuerySchema,
  courseCatalogCommandSchema,
  courseItemsAddRequestSchema,
  mediaUploadResultSchema,
} from '@tutor/contract';
import { fromBufferPromise } from 'yauzl';
import { z } from 'zod';
import { HostCourseCatalogService } from './host-course-catalog-service.js';
import { HostMediaError, MEDIA_MAX_UPLOAD_BYTES, type HostMediaService } from './host-media-service.js';
import { SharedContentError, type ContentImportService } from './shared-content-service.js';
import { type AssignmentService } from './assignment-service.js';
import type { McpIdentity } from './mcp-auth.js';
import { ownerActor, type Guard, type McpContentDeps } from './mcp-content-tools.js';

export interface McpWriteDeps extends McpContentDeps {
  readonly imports: ContentImportService;
  readonly assignments: AssignmentService;
  readonly media: HostMediaService;
}

const MAX_ZIP_RAW_BYTES = 15 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 200;
const MAX_ZIP_UNCOMPRESSED_BYTES = IMPORT_MAX_BATCH_BYTES + 20 * 1024 * 1024;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function decodeBase64(raw: string, maxBytes: number, code: string, label: string): Buffer {
  const cleaned = raw.replace(/\s/g, '');
  if (!cleaned || !BASE64_RE.test(cleaned)) {
    throw new SharedContentError('VALIDATION_ERROR', `${label} Base64 编码无效。`, 400);
  }
  const estimated = Math.floor((cleaned.length * 3) / 4);
  if (estimated > maxBytes + 3) {
    throw new SharedContentError(code, `${label}超过大小上限。`, 413);
  }
  const bytes = Buffer.from(cleaned, 'base64');
  if (bytes.length === 0) {
    throw new SharedContentError('VALIDATION_ERROR', `${label}不能为空。`, 400);
  }
  if (bytes.length > maxBytes) {
    throw new SharedContentError(code, `${label}超过大小上限。`, 413);
  }
  return bytes;
}

interface ExtractedZip {
  readonly markdownFiles: { path: string; markdown: string }[];
  readonly imageFiles: { path: string; bytes: Buffer }[];
}

async function extractImportZip(zipBytes: Buffer): Promise<ExtractedZip> {
  let zip: Awaited<ReturnType<typeof fromBufferPromise>>;
  try {
    zip = await fromBufferPromise(zipBytes, { lazyEntries: true, strictFileNames: true, validateEntrySizes: true });
  } catch {
    throw new SharedContentError('VALIDATION_ERROR', 'ZIP 压缩包无效或已损坏。', 400);
  }
  const markdownFiles: { path: string; markdown: string }[] = [];
  const imageFiles: { path: string; bytes: Buffer }[] = [];
  const seenLower = new Set<string>();
  let totalUncompressed = 0;
  let totalMdBytes = 0;
  try {
    if (zip.entryCount > MAX_ZIP_ENTRIES) {
      throw new SharedContentError('IMPORT_TOO_LARGE', `ZIP 内条目过多（最多 ${MAX_ZIP_ENTRIES} 个）。`, 413);
    }
    for await (const entry of zip.eachEntry()) {
      const normalized = entry.fileName.replaceAll('\\', '/');
      if (normalized.endsWith('/')) continue;
      if (normalized.startsWith('__MACOSX/') || path.posix.basename(normalized) === '.DS_Store') continue;
      if ((entry.generalPurposeBitFlag & 0x1) !== 0) {
        throw new SharedContentError('VALIDATION_ERROR', '不支持加密的 ZIP 压缩包。', 400);
      }
      const unixMode = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (unixMode === 0o120000) {
        throw new SharedContentError('VALIDATION_ERROR', 'ZIP 压缩包不允许包含符号链接。', 400);
      }
      const segments = normalized.split('/');
      if (
        normalized.startsWith('/') ||
        /[:\u0000-\u001f]/.test(normalized) ||
        segments.some(seg => !seg || seg === '.' || seg === '..')
      ) {
        throw new SharedContentError('VALIDATION_ERROR', `ZIP 内存在不安全路径：${normalized}`, 400);
      }
      const lower = normalized.toLowerCase();
      if (seenLower.has(lower)) {
        throw new SharedContentError('VALIDATION_ERROR', `ZIP 内存在重名或大小写冲突文件：${normalized}`, 400);
      }
      seenLower.add(lower);

      const isMd = /\.md$/i.test(normalized);
      const isImage = IMAGE_EXT_RE.test(normalized);
      if (!isMd && !isImage) continue;

      const entryLimit = isMd ? IMPORT_MAX_FILE_BYTES : MEDIA_MAX_UPLOAD_BYTES;
      if (entry.uncompressedSize > entryLimit) {
        throw new SharedContentError('IMPORT_TOO_LARGE', `文件过大：${normalized}`, 413);
      }
      totalUncompressed += entry.uncompressedSize;
      if (totalUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES) {
        throw new SharedContentError('IMPORT_TOO_LARGE', 'ZIP 解压后总大小超过上限。', 413);
      }

      const stream = await zip.openReadStreamPromise(entry);
      const chunks: Buffer[] = [];
      let readSize = 0;
      for await (const chunk of stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        readSize += buf.length;
        if (readSize > entryLimit) {
          throw new SharedContentError('IMPORT_TOO_LARGE', `文件实际解压大小超限：${normalized}`, 413);
        }
        chunks.push(buf);
      }
      const content = Buffer.concat(chunks);
      if (isMd) {
        totalMdBytes += content.length;
        if (markdownFiles.length >= IMPORT_MAX_FILES_PER_BATCH || totalMdBytes > IMPORT_MAX_BATCH_BYTES) {
          throw new SharedContentError('IMPORT_TOO_LARGE', 'ZIP 内 Markdown 超过单批限制（最多 50 个文件、合计 10 MB）。', 413);
        }
        let text: string;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(content);
        } catch {
          throw new SharedContentError('VALIDATION_ERROR', `Markdown 文件不是有效 UTF-8：${normalized}`, 400);
        }
        markdownFiles.push({ path: normalized, markdown: text });
      } else {
        imageFiles.push({ path: normalized, bytes: content });
      }
    }
  } finally {
    zip.close();
  }
  if (markdownFiles.length === 0) {
    throw new SharedContentError('VALIDATION_ERROR', 'ZIP 压缩包中未找到任何 .md 文件。', 400);
  }
  return { markdownFiles, imageFiles };
}

function rewriteCompanionImageSrcs(markdown: string, mdPath: string, imageMap: ReadonlyMap<string, string>): string {
  if (imageMap.size === 0) return markdown;
  const mdDir = path.posix.dirname(mdPath);
  return markdown.replace(/src=(["'])([^"']+)\1/g, (full, quote: string, rawSrc: string) => {
    const cleaned = rawSrc.replaceAll('\\', '/').replace(/^\.\//, '');
    const resolved = mdDir === '.' ? cleaned : path.posix.normalize(path.posix.join(mdDir, cleaned));
    const mapped = imageMap.get(cleaned) ?? imageMap.get(resolved) ?? imageMap.get(path.posix.basename(cleaned));
    return mapped ? `src=${quote}${mapped}${quote}` : full;
  });
}

export function registerMcpWriteTools(server: McpServer, deps: McpWriteDeps, identity: McpIdentity, guarded: Guard): void {
  if (identity.endpoint === 'student') return;
  const actor = ownerActor(identity);
  const catalog = new HostCourseCatalogService(deps.getDb, deps.clock);

  server.registerTool('import_markdown', {
    description: '复用网页导入服务检查或导入 DSL Markdown。默认 mode=preview 不写入；明确 mode=commit 才编译发布并保存。',
    inputSchema: importCommitRequestSchema.extend({
      markdown: z.string().min(1).max(IMPORT_MAX_FILE_BYTES),
      filename: z.string().min(1).max(255).default('mcp.md'),
      mode: z.enum(['preview', 'commit']).default('preview'),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, ({ mode, ...input }) => guarded(() => mode === 'preview' ? deps.imports.preview(actor, input) : deps.imports.commit(actor, input)));

  server.registerTool('upload_image', {
    description: '上传题目或讲义配图（PNG/JPEG/WebP/GIF，≤10MB，校验真实文件头），返回内容寻址路径 blobs/media/<sha256>.<ext> 及 ::image 用法片段。',
    inputSchema: z.object({
      dataBase64: z.string().min(1).max(14_000_000),
      filename: z.string().trim().min(1).max(255).optional(),
    }).strict(),
    outputSchema: mediaUploadResultSchema.extend({ usage: z.string() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, ({ dataBase64, filename }) => guarded(() => {
    const label = filename ? `「${filename}」` : '图片';
    const bytes = decodeBase64(dataBase64, MEDIA_MAX_UPLOAD_BYTES, 'MEDIA_TOO_LARGE', label);
    const uploaded = deps.media.upload(bytes, actor.namespaceId);
    return { ...uploaded, usage: `::image{src="${uploaded.src}" alt="图片说明"}` };
  }));

  server.registerTool('import_zip', {
    description: '从 Base64 编码的 ZIP 包批量预览或导入 DSL Markdown（可附带同包配图）。默认 mode=preview 不写入；明确 mode=commit 才保存配图并逐篇导入。',
    inputSchema: z.object({
      dataBase64: z.string().min(1).max(21_000_000),
      filename: z.string().trim().min(1).max(255).optional(),
      mode: z.enum(['preview', 'commit']).default('preview'),
      folderId: z.string().min(1).max(256).nullable().optional(),
      autoFolderBySubdir: z.boolean().default(true),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, ({ dataBase64, filename, mode, folderId, autoFolderBySubdir }) => guarded(async () => {
    const label = filename ? `「${filename}」` : 'ZIP 压缩包';
    const zipBytes = decodeBase64(dataBase64, MAX_ZIP_RAW_BYTES, 'IMPORT_TOO_LARGE', label);
    const extracted = await extractImportZip(zipBytes);
    const preview = deps.imports.previewBatch(actor, {
      files: extracted.markdownFiles,
      folderId: folderId ?? null,
      autoFolderBySubdir,
    });
    if (mode === 'preview') {
      return { mode: 'preview', ...preview, mediaCount: extracted.imageFiles.length };
    }
    if (preview.files.some(file => file.hasError)) {
      throw new SharedContentError('IMPORT_VALIDATION_FAILED', 'ZIP 批次存在校验错误或冲突，请先使用 mode=preview 查看详情并修正。', 422);
    }
    const imageMap = new Map<string, string>();
    const mediaUploaded: { path: string; src: string; bytes: number }[] = [];
    for (const img of extracted.imageFiles) {
      const uploaded = deps.media.upload(img.bytes, actor.namespaceId);
      imageMap.set(img.path, uploaded.src);
      const base = path.posix.basename(img.path);
      if (!imageMap.has(base)) imageMap.set(base, uploaded.src);
      mediaUploaded.push({ path: img.path, src: uploaded.src, bytes: uploaded.bytes });
    }
    const batchId = crypto.randomUUID();
    const results: Record<string, unknown>[] = [];
    for (const plan of preview.files) {
      const source = extracted.markdownFiles.find(file => file.path === plan.path);
      if (!source) continue;
      const rewritten = rewriteCompanionImageSrcs(source.markdown, source.path, imageMap);
      const committed = await deps.imports.commit(actor, {
        markdown: rewritten,
        filename: path.posix.basename(source.path),
        ...(plan.folderId !== null ? { folderId: plan.folderId } : plan.folderName ? { folderName: plan.folderName } : {}),
        batchId,
        sourcePath: source.path,
      });
      results.push({ path: source.path, ...committed });
    }
    return {
      mode: 'commit',
      batchId,
      importedCount: results.length,
      mediaUploaded,
      files: results,
    };
  }));

  server.registerTool('add_course_content', {
    description: '向本人课程添加已有单元、讲义或分节，校验资源归属及父分节；重复资源跳过，不修改 Kernel 学习事实。',
    inputSchema: courseItemsAddRequestSchema.extend({ courseId: z.uuid(), items: courseItemsAddRequestSchema.shape.items.max(500) }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, ({ courseId, ...input }) => guarded(() => catalog.add(actor, courseId, input)));

  server.registerTool('manage_course_catalog', {
    description: '使用网页同一课程目录命令整理本人课程；拒绝跨租户、错误父分节及循环，删除只移除课程引用。',
    inputSchema: z.object({ courseId: z.uuid(), command: courseCatalogCommandSchema }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, ({ courseId, command }) => guarded(() => catalog.command(actor, courseId, command)));

  if (identity.endpoint !== 'teacher') return;

  server.registerTool('create_assignment', {
    description: '使用正式 Host 作业服务为名下学生发布真实 Kernel 作业；operationId 必填，同标识重试不会重复布置。个人账号不提供此工具。',
    inputSchema: assignmentCreateRequestSchema.safeExtend({ operationId: z.uuid() }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, input => guarded(() => deps.assignments.create(actor, input)));

  server.registerTool('list_assignments', {
    description: '读取本人作业与服务端计算的状态；可按课程及是否包含已删除作业筛选。',
    inputSchema: assignmentListQuerySchema.strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, input => guarded(() => deps.assignments.list(actor, input)));

  server.registerTool('delete_assignment', {
    description: '删除本人作业入口，保留历史 Kernel 作答；学生不能继续从列表访问。跨教师拒绝。',
    inputSchema: z.object({ assignmentId: z.uuid() }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, ({ assignmentId }) => guarded(async () => { await deps.assignments.delete(actor, assignmentId); return { deleted: true }; }));
}

