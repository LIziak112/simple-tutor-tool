import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { computeJcsDigest, type ArtifactRef, type ProjectedView } from '@learning-kernel/core';
import {
  chargeLearningPackBudget, EMPTY_BUFFER, failure, SAFE_ARTIFACT_ID_RE,
  type AttemptProjection, type DeliveryFact, type LearningPackBuildMode,
  type LearningPackByteBudget, type LearningPackFailureResult, type MissingPackAsset, type PackFile,
} from './learning-pack-types.js';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_GZIP_INK_BYTES = 2 * 1024 * 1024;
const MAX_EVIDENCE_PIXEL_EDGE = 16_384;
const MAX_EVIDENCE_LOGICAL_HEIGHT = 3000;
const MEDIA_MARKDOWN_REF_RE =
  /((?:src\s*=\s*["']?|!?\[[^\]]*\]\(\s*))(?:\.\.?\/|\/)*blobs\/media\/([A-Za-z0-9._-]+\.(?:png|jpe?g|webp|gif))(?=["')\s}#?]|$)/gi;

export interface InkEvidenceAsset {
  readonly png: Buffer;
  readonly byteLength: number;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly logicalHeight: number;
}

type InkEvidenceAssetResult =
  | { readonly ok: true; readonly value: InkEvidenceAsset }
  | LearningPackFailureResult;

export interface AssetCollectionOptions {
  readonly mode?: LearningPackBuildMode;
  readonly budget?: LearningPackByteBudget;
}

/** Slices strictly by Unicode code points so 4-byte UTF-8 surrogate pairs (Emoji / CJK Ext) are never split. */
export function safeFilenamePart(value: string): string {
  const cleaned = value.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  return [...(cleaned || 'item')].slice(0, 80).join('');
}

export function resolveSafeBlobFile(
  blobDir: string,
  relativePath: string,
): { readonly realPath: string; readonly size: number } | null {
  const resolvedBlobDir = path.resolve(blobDir);
  if (!fs.existsSync(resolvedBlobDir)) return null;
  let root: string;
  try {
    const rootStat = fs.lstatSync(resolvedBlobDir);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
    root = fs.realpathSync(resolvedBlobDir);
  } catch {
    return null;
  }
  const candidate = path.resolve(root, relativePath);
  if (!candidate.startsWith(root + path.sep) || !fs.existsSync(candidate)) return null;
  const stat = fs.lstatSync(candidate);
  if (!stat.isFile() || stat.isSymbolicLink()) return null;
  const realPath = fs.realpathSync(candidate);
  if (!realPath.startsWith(root + path.sep)) return null;
  return { realPath, size: stat.size };
}

function readSafeBlob(blobDir: string, relativePath: string): Buffer | null {
  const resolved = resolveSafeBlobFile(blobDir, relativePath);
  return resolved ? fs.readFileSync(resolved.realPath) : null;
}

function readFileHeaderBytes(realPath: string, length: number): Buffer {
  const fd = fs.openSync(realPath, 'r');
  try {
    const buf = Buffer.alloc(length);
    const read = fs.readSync(fd, buf, 0, length, 0);
    return read === length ? buf : buf.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

function resolveInkPngFile(
  blobDir: string,
  artifactId: string,
  revision: number,
): { readonly realPath: string; readonly size: number } | null {
  if (!SAFE_ARTIFACT_ID_RE.test(artifactId) || !Number.isInteger(revision) || revision < 1) return null;
  return resolveSafeBlobFile(blobDir, `${artifactId}.r${revision}.png`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function parseVerifiedInkPngHash(
  encoded: Buffer,
  contentHash: string,
  label: string,
): { readonly ok: true; readonly pngHash: string } | { readonly ok: false; readonly message: string } {
  let payload: unknown;
  try {
    const decoded = zlib.gunzipSync(encoded, { maxOutputLength: MAX_GZIP_INK_BYTES });
    payload = JSON.parse(decoded.toString('utf8')) as unknown;
  } catch {
    return { ok: false, message: `冻结手写 Artifact ${label} 无法校验。` };
  }
  if (computeJcsDigest(payload) !== contentHash) return { ok: false, message: `冻结手写 Artifact ${label} 内容哈希不匹配。` };
  if (!isPlainObject(payload)) return { ok: false, message: `冻结手写 Artifact ${label} 内容格式无效。` };
  const expectedPngHash = payload['pngSha256'];
  if (!isSha256Hex(expectedPngHash)) return { ok: false, message: `冻结手写 Artifact ${label} 未封存只读 PNG 快照。` };
  return { ok: true, pngHash: expectedPngHash };
}

function isValidPixelEdge(edge: number): boolean {
  return edge >= 1 && edge <= MAX_EVIDENCE_PIXEL_EDGE;
}

function parseEvidencePngDimensions(
  pngHeaderOrFull: Buffer,
  pngPayload: Buffer,
  byteLength: number,
  label: string,
): InkEvidenceAssetResult {
  if (pngHeaderOrFull.byteLength < 24 || !pngHeaderOrFull.subarray(0, PNG_MAGIC.byteLength).equals(PNG_MAGIC)) {
    return failure(400, 'VALIDATION_ERROR', `冻结手写 Artifact ${label} 的 PNG 格式无效。`);
  }
  const pixelWidth = pngHeaderOrFull.readUInt32BE(16);
  const pixelHeight = pngHeaderOrFull.readUInt32BE(20);
  if (!isValidPixelEdge(pixelWidth) || !isValidPixelEdge(pixelHeight)) {
    return failure(400, 'VALIDATION_ERROR', `冻结手写 Artifact ${label} 的 PNG 尺寸无效。`);
  }
  const logicalHeight = Math.max(1, Math.round((pixelHeight * 1000) / pixelWidth));
  if (logicalHeight > MAX_EVIDENCE_LOGICAL_HEIGHT) {
    return failure(400, 'VALIDATION_ERROR', `冻结手写 Artifact ${label} 的 PNG 超出证据纸张范围。`);
  }
  return { ok: true, value: { png: pngPayload, byteLength, pixelWidth, pixelHeight, logicalHeight } };
}

function isSupportedInkArtifactRef(ref: ArtifactRef): boolean {
  if (ref.driverId !== 'ownclass.ink' || !SAFE_ARTIFACT_ID_RE.test(ref.artifactId)) return false;
  return Number.isInteger(ref.revision) && ref.revision >= 1;
}

export function readInkEvidenceAsset(
  blobDir: string,
  ref: ArtifactRef,
  options?: AssetCollectionOptions,
): InkEvidenceAssetResult {
  if (!isSupportedInkArtifactRef(ref)) return failure(400, 'VALIDATION_ERROR', '冻结手写 ArtifactRef 无效或驱动不受支持。');
  const prefix = `${ref.artifactId}.r${ref.revision}`;
  const label = `${ref.artifactId}@r${ref.revision}`;
  const encoded = readSafeBlob(blobDir, `${prefix}.json.gz`);
  if (!encoded) return failure(400, 'VALIDATION_ERROR', `冻结手写 Artifact ${label} 不存在。`);
  const hashResult = parseVerifiedInkPngHash(encoded, ref.contentHash, label);
  if (!hashResult.ok) return failure(400, 'VALIDATION_ERROR', hashResult.message);
  const pngFile = resolveSafeBlobFile(blobDir, `${prefix}.png`);
  if (!pngFile) return failure(400, 'VALIDATION_ERROR', `冻结手写 Artifact ${label} 的只读 PNG 快照不存在。`);

  const overBudget = chargeLearningPackBudget(options?.budget, pngFile.size);
  if (overBudget) return overBudget;

  if (options?.mode === 'preview') {
    const header = readFileHeaderBytes(pngFile.realPath, 24);
    return parseEvidencePngDimensions(header, EMPTY_BUFFER, pngFile.size, label);
  }

  const png = fs.readFileSync(pngFile.realPath);
  if (crypto.createHash('sha256').update(png).digest('hex') !== hashResult.pngHash) {
    return failure(400, 'VALIDATION_ERROR', `冻结手写 Artifact ${label} 的 PNG 内容哈希不匹配。`);
  }
  return parseEvidencePngDimensions(png, png, png.byteLength, label);
}

export function projectedDelivery(view: ProjectedView, nodeId: string, deliveryId: string): DeliveryFact | null {
  const node = Object.values(view.nodes ?? {}).find((candidate) => candidate.nodeId === nodeId);
  for (const attempt of node?.attempts ?? []) {
    const delivery = attempt.deliveries.find((candidate) => candidate.factId === deliveryId);
    if (delivery) return delivery;
  }
  return null;
}

export function sameArtifactIdentity(left: ArtifactRef, right: ArtifactRef | null): boolean {
  if (!right) return false;
  return [
    left.driverId === right.driverId, left.artifactId === right.artifactId,
    left.revision === right.revision, left.contentHash === right.contentHash,
  ].every(Boolean);
}

export function collectInkFiles(
  attempts: readonly AttemptProjection[],
  studentNameById: ReadonlyMap<string, string>,
  blobDir: string,
  options?: AssetCollectionOptions,
): { readonly ok: true; readonly value: readonly PackFile[] } | LearningPackFailureResult {
  const files: PackFile[] = [];
  const usedPaths = new Set<string>();
  const previewOnly = options?.mode === 'preview';
  for (const attempt of attempts) {
    for (const r of attempt.responses) {
      if (!r.artifactRef || r.artifactRef.driverId !== 'ownclass.ink') continue;
      const pngFile = resolveInkPngFile(blobDir, r.artifactRef.artifactId, r.artifactRef.revision);
      if (!pngFile) {
        return failure(
          400,
          'VALIDATION_ERROR',
          `题目 ${r.questionId} 勾选了手写 PNG，但对应的只读 PNG 快照不存在；已拒绝导出，未静默丢弃。`,
        );
      }
      const overBudget = chargeLearningPackBudget(options?.budget, pngFile.size);
      if (overBudget) return overBudget;

      const name = studentNameById.get(r.studentId) ?? '学生';
      const disambiguator = r.attemptId.replace(/-/g, '').slice(0, 8);
      const stem = `ink/${safeFilenamePart(name)}-${safeFilenamePart(r.questionId)}-${attempt.attemptNo}-${disambiguator}`;
      let filePath = `${stem}.png`;
      let suffix = 2;
      while (usedPaths.has(filePath)) {
        filePath = `${stem}-${suffix}.png`;
        suffix += 1;
      }
      usedPaths.add(filePath);
      r.inkFile = filePath;
      files.push({
        path: filePath,
        bytes: previewOnly ? EMPTY_BUFFER : fs.readFileSync(pngFile.realPath),
        estimatedBytes: pngFile.size,
        kind: 'ink',
        refs: [r.question.ref],
      });
    }
  }
  return { ok: true, value: files };
}

/**
 * Scans exported Markdown for `blobs/media/<filename>` references (`::image`, Markdown images/links, HTML `<img>`),
 * normalizes leading `/blobs/media/...` or `./blobs/media/...` to offline relative path `blobs/media/<filename>`,
 * and records referenced paths in `collectedPaths`.
 */
export function rewriteAndCollectMarkdownMedia(markdown: string, collectedPaths: Set<string>): string {
  return markdown.replace(MEDIA_MARKDOWN_REF_RE, (fullMatch, prefix: string, rawFilename: string) => {
    if (rawFilename.includes('..') || rawFilename.startsWith('.')) return fullMatch;
    const normalized = `blobs/media/${rawFilename}`;
    collectedPaths.add(normalized);
    return `${prefix}${normalized}`;
  });
}

export function collectMediaPackFiles(
  blobDir: string,
  refsByMediaPath: ReadonlyMap<string, ReadonlySet<string>>,
  options?: AssetCollectionOptions,
):
  | {
      readonly ok: true;
      readonly value: {
        readonly files: readonly PackFile[];
        readonly missing: readonly MissingPackAsset[];
        readonly presentPaths: ReadonlySet<string>;
      };
    }
  | LearningPackFailureResult {
  const files: PackFile[] = [];
  const missing: MissingPackAsset[] = [];
  const presentPaths = new Set<string>();
  const previewOnly = options?.mode === 'preview';

  for (const [mediaPath, refSet] of refsByMediaPath) {
    const filename = mediaPath.slice('blobs/media/'.length);
    const refs = [...refSet];
    const resolved = resolveSafeBlobFile(blobDir, path.join('media', filename));
    if (!resolved) {
      missing.push({ path: mediaPath, kind: 'media', reason: '媒体配图文件不存在。', refs });
      continue;
    }
    const overBudget = chargeLearningPackBudget(options?.budget, resolved.size);
    if (overBudget) return overBudget;

    presentPaths.add(mediaPath);
    files.push({
      path: mediaPath,
      bytes: previewOnly ? EMPTY_BUFFER : fs.readFileSync(resolved.realPath),
      estimatedBytes: resolved.size,
      kind: 'media',
      refs,
    });
  }
  return { ok: true, value: { files, missing, presentPaths } };
}
