import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { computeJcsDigest, type ArtifactRef, type ProjectedView } from '@learning-kernel/core';
import {
  failure, SAFE_ARTIFACT_ID_RE,
  type AttemptProjection, type DeliveryFact, type LearningPackFailureResult, type PackFile,
} from './learning-pack-types.js';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_GZIP_INK_BYTES = 2 * 1024 * 1024;
const MAX_EVIDENCE_PIXEL_EDGE = 16_384;
const MAX_EVIDENCE_LOGICAL_HEIGHT = 3000;

export interface InkEvidenceAsset {
  readonly png: Buffer;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly logicalHeight: number;
}

export type InkEvidenceAssetResult =
  | { readonly ok: true; readonly value: InkEvidenceAsset }
  | { readonly ok: false; readonly message: string };

export function safeFilenamePart(value: string): string {
  const cleaned = value.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  return (cleaned || 'item').slice(0, 80);
}

export function readSafeBlob(blobDir: string, filename: string): Buffer | null {
  const root = fs.realpathSync(path.resolve(blobDir));
  const candidate = path.resolve(root, filename);
  if (!candidate.startsWith(root + path.sep) || !fs.existsSync(candidate)) return null;
  const stat = fs.lstatSync(candidate);
  if (!stat.isFile() || stat.isSymbolicLink()) return null;
  const real = fs.realpathSync(candidate);
  if (!real.startsWith(root + path.sep)) return null;
  return fs.readFileSync(real);
}

export function readInkPng(blobDir: string, artifactId: string, revision: number): Buffer | null {
  if (!SAFE_ARTIFACT_ID_RE.test(artifactId) || !Number.isInteger(revision) || revision < 1) return null;
  return readSafeBlob(blobDir, `${artifactId}.r${revision}.png`);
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

function parseEvidencePngDimensions(png: Buffer, label: string): InkEvidenceAssetResult {
  if (png.byteLength < 24 || !png.subarray(0, PNG_MAGIC.byteLength).equals(PNG_MAGIC)) {
    return { ok: false, message: `冻结手写 Artifact ${label} 的 PNG 格式无效。` };
  }
  const pixelWidth = png.readUInt32BE(16);
  const pixelHeight = png.readUInt32BE(20);
  if (!isValidPixelEdge(pixelWidth) || !isValidPixelEdge(pixelHeight)) {
    return { ok: false, message: `冻结手写 Artifact ${label} 的 PNG 尺寸无效。` };
  }
  const logicalHeight = Math.max(1, Math.round((pixelHeight * 1000) / pixelWidth));
  if (logicalHeight > MAX_EVIDENCE_LOGICAL_HEIGHT) {
    return { ok: false, message: `冻结手写 Artifact ${label} 的 PNG 超出证据纸张范围。` };
  }
  return { ok: true, value: { png, pixelWidth, pixelHeight, logicalHeight } };
}

function isSupportedInkArtifactRef(ref: ArtifactRef): boolean {
  if (ref.driverId !== 'ownclass.ink' || !SAFE_ARTIFACT_ID_RE.test(ref.artifactId)) return false;
  return Number.isInteger(ref.revision) && ref.revision >= 1;
}

export function readInkEvidenceAsset(blobDir: string, ref: ArtifactRef): InkEvidenceAssetResult {
  if (!isSupportedInkArtifactRef(ref)) return { ok: false, message: '冻结手写 ArtifactRef 无效或驱动不受支持。' };
  const prefix = `${ref.artifactId}.r${ref.revision}`;
  const label = `${ref.artifactId}@r${ref.revision}`;
  const encoded = readSafeBlob(blobDir, `${prefix}.json.gz`);
  if (!encoded) return { ok: false, message: `冻结手写 Artifact ${label} 不存在。` };
  const hashResult = parseVerifiedInkPngHash(encoded, ref.contentHash, label);
  if (!hashResult.ok) return hashResult;
  const png = readSafeBlob(blobDir, `${prefix}.png`);
  if (!png) return { ok: false, message: `冻结手写 Artifact ${label} 的只读 PNG 快照不存在。` };
  if (crypto.createHash('sha256').update(png).digest('hex') !== hashResult.pngHash) {
    return { ok: false, message: `冻结手写 Artifact ${label} 的 PNG 内容哈希不匹配。` };
  }
  return parseEvidencePngDimensions(png, label);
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
): { readonly ok: true; readonly value: readonly PackFile[] } | LearningPackFailureResult {
  const files: PackFile[] = [];
  for (const attempt of attempts) {
    for (const r of attempt.responses) {
      if (!r.artifactRef || r.artifactRef.driverId !== 'ownclass.ink') continue;
      const png = readInkPng(blobDir, r.artifactRef.artifactId, r.artifactRef.revision);
      if (!png) return failure(400, 'VALIDATION_ERROR', `题目 ${r.questionId} 勾选了手写 PNG，但对应的只读 PNG 快照不存在；已拒绝导出，未静默丢弃。`);
      const name = studentNameById.get(r.studentId) ?? '学生';
      const filePath = `ink/${safeFilenamePart(name)}-${safeFilenamePart(r.questionId)}-${attempt.attemptNo}.png`;
      r.inkFile = filePath;
      files.push({ path: filePath, bytes: png, kind: 'ink', refs: [r.question.ref] });
    }
  }
  return { ok: true, value: files };
}
