/**
 * OwnClass InkArtifactDriver (Kernel v2.7 ArtifactDriver SPI)
 *
 * Hardened P1-5 & PR-8 (IR-08c):
 * - H-2: Deep runtime validation of `InkDocPayload` (bounded stroke/point/element counts,
 *   finite numbers, valid `deleted` array, plain-object `appState`, string `snapshotPngBase64`),
 *   uncompressed UTF-8 byte-size check BEFORE JCS/gzip, and `{ maxOutputLength }` on `gunzipSync`.
 * - M-1: Tenant-scoped `artifactId` (`sha256(namespaceId + '\0' + contentHash)`), bounded `EEXIST`
 *   retry loop, `realpathSync` symlink guard, and orphan `.json.gz` cleanup on PNG write failure.
 * - L-1: Includes `pngSha256` in `canonicalPayload` so `contentHash` covers the companion PNG.
 * - IR-08c: Evicts excess soft-deleted tombstones FIFO (`MAX_DELETED_POINTS = 8_000`) prior to
 *   canonical freeze while retaining 100% of active strokes and tombstone-duplicate filtering.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type {
  ActorContext,
  ArtifactDriver,
  ArtifactId,
  ArtifactRef,
  Result,
  SlotSpec,
  VersionedDigest,
} from '@learning-kernel/core';
import { computeJcsDigest } from '@learning-kernel/core';
import { readableInkPngSize, renderAtramentInkPng } from '../ink-png.js';

export const INK_LOGICAL_WIDTH = 1000 as const;
export const INK_MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
export const INK_MAX_DELETED_POINTS = 8_000;
const MAX_STROKES = 5_000;
const MAX_DELETED_STROKES_INPUT = 20_000;
const MAX_POINTS_PER_STROKE = 20_000;
const MAX_TOTAL_POINTS = 200_000;
const MAX_EXCALIDRAW_ELEMENTS = 5_000;
const MAX_EEXIST_RETRIES = 4;
const SAFE_ARTIFACT_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;

export interface InkStrokePoint {
  readonly x: number;
  readonly y: number;
  readonly p: number;
  readonly t: number;
}

export interface InkStroke {
  readonly id?: string;
  readonly tool: 'pen' | 'highlighter';
  readonly color: string;
  readonly weight: number;
  readonly points: readonly InkStrokePoint[];
  readonly pointer?: 'pen' | 'touch' | 'mouse';
  readonly startedAt?: number;
}

export interface InkDeletedStroke extends InkStroke {
  readonly id: string;
  readonly deletedAt: number;
  readonly deletedBy: 'eraser' | 'clear' | 'undo';
}

export type InkDocPayload =
  | {
      readonly engine: 'atrament';
      readonly logicalWidth: typeof INK_LOGICAL_WIDTH;
      readonly strokes: readonly InkStroke[];
      readonly deleted?: readonly InkDeletedStroke[];
      readonly snapshotPngBase64?: string;
    }
  | {
      readonly engine: 'excalidraw';
      readonly logicalWidth: typeof INK_LOGICAL_WIDTH;
      readonly elements: readonly Readonly<Record<string, unknown>>[];
      readonly appState?: Readonly<Record<string, unknown>>;
      readonly snapshotPngBase64?: string;
    };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isSafeArtifactId(id: string): boolean {
  return SAFE_ARTIFACT_ID_RE.test(id) && !id.includes('..') && !id.includes('/') && !id.includes('\\');
}

export function deriveInkArtifactId(namespaceId: string, contentHash: string): ArtifactId {
  const tenantHash = crypto.createHash('sha256').update(`${namespaceId}\0${contentHash}`).digest('hex').slice(0, 24);
  return `ink_${tenantHash}` as ArtifactId;
}

function isValidStroke(raw: unknown, pointBudget?: { total: number }): raw is InkStroke {
  if (!isPlainRecord(raw)) return false;
  if (raw['tool'] !== 'pen' && raw['tool'] !== 'highlighter') return false;
  if (typeof raw['color'] !== 'string' || raw['color'].length === 0 || raw['color'].length > 64) return false;
  if (!isFiniteNum(raw['weight']) || raw['weight'] <= 0 || raw['weight'] > 200) return false;
  if (!Array.isArray(raw['points']) || raw['points'].length > MAX_POINTS_PER_STROKE) return false;
  if (pointBudget && raw['deleted'] !== true) {
    pointBudget.total += raw['points'].length;
    if (pointBudget.total > MAX_TOTAL_POINTS) return false;
  }
  for (const pt of raw['points']) {
    if (!isPlainRecord(pt)) return false;
    if (!isFiniteNum(pt['x']) || !isFiniteNum(pt['y']) || !isFiniteNum(pt['p']) || !isFiniteNum(pt['t'])) {
      return false;
    }
  }
  return true;
}

function evictExcessTombstonesFifo<T extends { readonly points: readonly unknown[] }>(
  deleted: readonly T[],
  maxDeletedPoints = INK_MAX_DELETED_POINTS,
): readonly T[] {
  let totalPoints = 0;
  for (const d of deleted) totalPoints += d.points.length;
  if (totalPoints <= maxDeletedPoints) return deleted;
  let startIdx = 0;
  while (startIdx < deleted.length && totalPoints > maxDeletedPoints) {
    totalPoints -= deleted[startIdx]!.points.length;
    startIdx += 1;
  }
  return deleted.slice(startIdx);
}

function evictInlineDeletedFromStrokes(
  strokes: readonly InkStroke[],
  remainingDeletedBudget: number,
): readonly InkStroke[] {
  let inlineDeletedPoints = 0;
  for (const s of strokes) {
    if ((s as { readonly deleted?: unknown }).deleted === true) {
      inlineDeletedPoints += s.points.length;
    }
  }
  if (inlineDeletedPoints <= remainingDeletedBudget) return strokes;
  const out: InkStroke[] = [];
  for (const s of strokes) {
    if ((s as { readonly deleted?: unknown }).deleted === true && inlineDeletedPoints > remainingDeletedBudget) {
      inlineDeletedPoints -= s.points.length;
      continue;
    }
    out.push(s);
  }
  return out;
}

function isInkDocPayload(raw: unknown): raw is InkDocPayload {
  if (!isPlainRecord(raw)) return false;
  if (raw['logicalWidth'] !== INK_LOGICAL_WIDTH) return false;
  if (raw['snapshotPngBase64'] !== undefined && typeof raw['snapshotPngBase64'] !== 'string') return false;

  if (raw['engine'] === 'atrament') {
    if (!Array.isArray(raw['strokes']) || raw['strokes'].length > MAX_STROKES) return false;
    const activeBudget = { total: 0 };
    for (const s of raw['strokes']) {
      if (!isValidStroke(s, activeBudget)) return false;
    }
    if (raw['deleted'] !== undefined) {
      if (!Array.isArray(raw['deleted']) || raw['deleted'].length > MAX_DELETED_STROKES_INPUT) return false;
      for (const d of raw['deleted']) {
        if (!isValidStroke(d)) return false;
      }
    }
    return true;
  }

  if (raw['engine'] === 'excalidraw') {
    if (!Array.isArray(raw['elements']) || raw['elements'].length > MAX_EXCALIDRAW_ELEMENTS) return false;
    for (const el of raw['elements']) {
      if (!isPlainRecord(el)) return false;
    }
    if (raw['appState'] !== undefined && !isPlainRecord(raw['appState'])) return false;
    return true;
  }

  return false;
}

function prepareInkCanonicalPayload(rawContent: unknown): Result<{
  readonly serialized: string;
  readonly pngBytes: Buffer | null;
  readonly contentHash: VersionedDigest;
}> {
  if (!isInkDocPayload(rawContent)) {
    return {
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: 'Invalid InkDoc payload: requires logicalWidth=1000 and bounded atrament(strokes[]) or excalidraw(elements[]).',
        retryable: false,
      },
    };
  }

  const payload = rawContent;
  let pngBytes: Buffer | null = null;
  let pngSha256: string | undefined;
  if (payload.snapshotPngBase64 !== undefined && payload.snapshotPngBase64.length > 0) {
    if (payload.snapshotPngBase64.length > INK_MAX_UPLOAD_BYTES * 2) {
      return {
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: 'PNG snapshot exceeds maximum allowed size.', retryable: false },
      };
    }
    const cleanB64 = payload.snapshotPngBase64.replace(/^data:image\/png;base64,/, '');
    pngBytes = Buffer.from(cleanB64, 'base64');
    if (pngBytes.byteLength > INK_MAX_UPLOAD_BYTES || !readableInkPngSize(pngBytes)) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION_FAILED',
          message: 'Invalid PNG snapshot: image is incomplete, undecodable or exceeds the image budget.',
          retryable: false,
        },
      };
    }
    pngSha256 = crypto.createHash('sha256').update(pngBytes).digest('hex');
  } else if (payload.engine === 'atrament') {
    pngBytes = renderAtramentInkPng(payload.strokes, payload.logicalWidth, payload.deleted).pngBytes;
    if (pngBytes.byteLength > INK_MAX_UPLOAD_BYTES) {
      return {
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: 'Rasterized PNG snapshot exceeds maximum allowed size.', retryable: false },
      };
    }
    pngSha256 = crypto.createHash('sha256').update(pngBytes).digest('hex');
  }

  let canonicalPayload: Record<string, unknown>;
  switch (payload.engine) {
    case 'atrament': {
      const rawDeleted = payload.deleted ?? [];
      const trimmedDeleted = evictExcessTombstonesFifo(rawDeleted, INK_MAX_DELETED_POINTS);
      let keptDeletedPoints = 0;
      for (const d of trimmedDeleted) keptDeletedPoints += d.points.length;
      const evictedIds =
        trimmedDeleted.length < rawDeleted.length
          ? new Set(
              rawDeleted
                .slice(0, rawDeleted.length - trimmedDeleted.length)
                .map((d) => d.id)
                .filter((id): id is string => typeof id === 'string' && id.length > 0),
            )
          : null;
      const dedupedStrokes = evictedIds
        ? payload.strokes.filter((s) => !(s.id && evictedIds.has(s.id)))
        : payload.strokes;
      const trimmedStrokes = evictInlineDeletedFromStrokes(
        dedupedStrokes,
        Math.max(0, INK_MAX_DELETED_POINTS - keptDeletedPoints),
      );
      canonicalPayload = {
        engine: 'atrament',
        logicalWidth: INK_LOGICAL_WIDTH,
        strokes: trimmedStrokes,
        deleted: trimmedDeleted,
        ...(pngSha256 ? { pngSha256 } : {}),
      };
      break;
    }
    case 'excalidraw': {
      canonicalPayload = {
        engine: 'excalidraw',
        logicalWidth: INK_LOGICAL_WIDTH,
        elements: payload.elements,
        ...(payload.appState !== undefined ? { appState: payload.appState } : {}),
        ...(pngSha256 ? { pngSha256 } : {}),
      };
      break;
    }
    default: {
      const _exhaustive: never = payload;
      return {
        ok: false,
        error: {
          code: 'VALIDATION_FAILED',
          message: `Unsupported ink engine: ${String(_exhaustive)}`,
          retryable: false,
        },
      };
    }
  }

  // H-2 FIX: Check UNCOMPRESSED UTF-8 byte length BEFORE JCS hashing and gzip compression!
  const serialized = JSON.stringify(canonicalPayload);
  const uncompressedBytes = Buffer.byteLength(serialized, 'utf8');
  if (uncompressedBytes + (pngBytes?.byteLength ?? 0) > INK_MAX_UPLOAD_BYTES) {
    return {
      ok: false,
      error: {
        code: 'VALIDATION_FAILED',
        message: `Ink artifact exceeds uncompressed upload cap (${INK_MAX_UPLOAD_BYTES} bytes).`,
        retryable: false,
      },
    };
  }

  return { ok: true, value: { serialized, pngBytes, contentHash: computeJcsDigest(canonicalPayload) } };
}

/** Compute the exact canonical JCS digest (including deterministic pngSha256) produced by freezeAndVerify. */
export function computeInkPayloadDigest(rawContent: unknown): VersionedDigest | undefined {
  const prepared = prepareInkCanonicalPayload(rawContent);
  return prepared.ok ? prepared.value.contentHash : undefined;
}

export class InkArtifactDriver implements ArtifactDriver {
  public readonly driverId = 'ownclass.ink';
  public readonly version = '1.0.0';
  private readonly blobDir: string;

  constructor(blobDir: string) {
    fs.mkdirSync(path.resolve(blobDir), { recursive: true });
    this.blobDir = fs.realpathSync(path.resolve(blobDir));
  }

  private resolveSafePath(filename: string): string | null {
    if (!filename || filename.includes('..') || filename.includes('/') || filename.includes('\\')) return null;
    const full = path.resolve(this.blobDir, filename);
    if (!full.startsWith(this.blobDir + path.sep)) return null;
    try {
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) return null;
      const real = fs.realpathSync(full);
      if (!real.startsWith(this.blobDir + path.sep)) return null;
    } catch {
      // File does not exist yet — safe for creation inside realpath-verified blobDir
    }
    return full;
  }

  private nextRevisionFromDisk(artifactId: string): number {
    let maxRev = 0;
    const prefix = `${artifactId}.r`;
    for (const entry of fs.readdirSync(this.blobDir)) {
      if (entry.startsWith(prefix) && entry.endsWith('.json.gz')) {
        const revStr = entry.slice(prefix.length, -'.json.gz'.length);
        const rev = Number(revStr);
        if (Number.isInteger(rev) && rev > maxRev) maxRev = rev;
      }
    }
    return maxRev + 1;
  }

  validateBinding(slot: SlotSpec): Result<void> {
    if (!slot.acceptKinds.includes('artifact_ref')) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION_FAILED',
          message: `Slot "${slot.slotId}" bound to ownclass.ink must accept "artifact_ref".`,
          retryable: false,
        },
      };
    }
    return { ok: true, value: undefined };
  }

  async freezeAndVerify(input: {
    readonly actor: ActorContext;
    readonly rawContent: unknown;
    readonly existingArtifactId?: string;
  }): Promise<Result<ArtifactRef>> {
    if (input.existingArtifactId !== undefined && !isSafeArtifactId(input.existingArtifactId)) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION_FAILED',
          message: 'Invalid existingArtifactId: must match /^[a-zA-Z0-9._-]{1,64}$/ without path traversal.',
          retryable: false,
        },
      };
    }

    const prepared = prepareInkCanonicalPayload(input.rawContent);
    if (!prepared.ok) return prepared;
    const { serialized, pngBytes, contentHash } = prepared.value;
    const gzipped = zlib.gzipSync(Buffer.from(serialized, 'utf8'));

    // M-1 FIX: Tenant-scoped derived artifactId prevents cross-tenant revision oracle
    const artifactId = input.existingArtifactId !== undefined
      ? input.existingArtifactId as ArtifactId
      : deriveInkArtifactId(input.actor.namespaceId, contentHash);

    // M-1 FIX: Bounded retry loop on EEXIST for concurrent writers
    let writtenRevision = 0;
    let writtenBlobPath = '';
    for (let attempt = 0; attempt < MAX_EEXIST_RETRIES; attempt++) {
      const revision = this.nextRevisionFromDisk(artifactId);
      const blobPath = this.resolveSafePath(`${artifactId}.r${revision}.json.gz`);
      if (!blobPath) {
        return {
          ok: false,
          error: { code: 'VALIDATION_FAILED', message: 'Resolved blob path escaped blobDir.', retryable: false },
        };
      }
      try {
        fs.writeFileSync(blobPath, gzipped, { flag: 'wx' });
        writtenRevision = revision;
        writtenBlobPath = blobPath;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST' && attempt + 1 < MAX_EEXIST_RETRIES) {
          continue;
        }
        return {
          ok: false,
          error: {
            code: code === 'EEXIST' ? 'CONCURRENCY_CONFLICT' : 'CAPABILITY_UNAVAILABLE',
            message: `Failed to persist ink artifact blob: ${err instanceof Error ? err.message : String(err)}`,
            retryable: code === 'EEXIST',
          },
        };
      }
    }

    if (pngBytes) {
      const pngPath = this.resolveSafePath(`${artifactId}.r${writtenRevision}.png`);
      if (!pngPath) {
        try { fs.unlinkSync(writtenBlobPath); } catch { /* best-effort cleanup */ }
        return {
          ok: false,
          error: { code: 'VALIDATION_FAILED', message: 'Resolved PNG path escaped blobDir.', retryable: false },
        };
      }
      try {
        fs.writeFileSync(pngPath, pngBytes, { flag: 'wx' });
      } catch (err) {
        try { fs.unlinkSync(writtenBlobPath); } catch { /* best-effort cleanup */ }
        return {
          ok: false,
          error: {
            code: 'CAPABILITY_UNAVAILABLE',
            message: `Failed to persist ink PNG snapshot: ${err instanceof Error ? err.message : String(err)}`,
            retryable: false,
          },
        };
      }
    }

    return {
      ok: true,
      value: {
        driverId: this.driverId,
        driverVersion: this.version,
        artifactId,
        revision: writtenRevision,
        schemaVersion: 1,
        contentHash,
        mimeType: 'application/vnd.ownclass.ink+json+gzip',
      },
    };
  }

  /** The caller authorizes the exact delivery reference before reading the immutable PNG. */
  readSnapshot(ref: ArtifactRef, expectedHash: string): Buffer | null {
    return this.readVerifiedSnapshot(ref, expectedHash)?.bytes ?? null;
  }

  private readVerifiedSnapshot(ref: ArtifactRef, expectedHash: string) {
    if (!isSafeArtifactId(ref.artifactId) || !Number.isSafeInteger(ref.revision) || ref.revision < 1) return null;
    const file = this.resolveSafePath(`${ref.artifactId}.r${ref.revision}.png`);
    if (!file || !fs.existsSync(file) || fs.statSync(file).size > INK_MAX_UPLOAD_BYTES) return null;
    const bytes = fs.readFileSync(file);
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== expectedHash) return null;
    const size = readableInkPngSize(bytes);
    return size ? { bytes, size } : null;
  }

  async renderReadOnly(
    ref: ArtifactRef
  ): Promise<Result<{ readonly mimeType: string; readonly representation: unknown; readonly generatedFromRevision: number }>> {
    if (!isSafeArtifactId(ref.artifactId) || !Number.isInteger(ref.revision) || ref.revision < 1) {
      return {
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: 'Invalid ArtifactRef for ink read.', retryable: false },
      };
    }

    const blobPath = this.resolveSafePath(`${ref.artifactId}.r${ref.revision}.json.gz`);
    if (!blobPath || !fs.existsSync(blobPath)) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION_FAILED',
          message: `Ink artifact ${ref.artifactId}@r${ref.revision} not found.`,
          retryable: false,
        },
      };
    }

    try {
      // H-2 FIX: Bound gunzip output length to prevent gzip-bomb memory exhaustion
      const raw = zlib.gunzipSync(fs.readFileSync(blobPath), { maxOutputLength: INK_MAX_UPLOAD_BYTES }).toString('utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!isPlainRecord(parsed) || computeJcsDigest(parsed) !== ref.contentHash) {
        return { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Frozen ink content hash mismatch.', retryable: false } };
      }
      const pngHash = parsed['pngSha256'];
      const png = typeof pngHash === 'string' ? this.readVerifiedSnapshot(ref, pngHash) : null;
      const hasPng = png !== null;
      const strokes = parsed['engine'] === 'atrament' ? parsed['strokes'] : parsed['elements'];
      const strokeCount = Array.isArray(strokes) ? strokes.length : undefined;
      const pngSize = png?.size;
      const representation = { ...parsed, ...(strokeCount === undefined ? {} : { strokeCount }), hasPng, ...(pngSize ? { pngSize } : {}) };
      return {
        ok: true,
        value: {
          mimeType: 'application/vnd.ownclass.ink+json',
          representation,
          generatedFromRevision: ref.revision,
        },
      };
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'CAPABILITY_UNAVAILABLE',
          message: `Failed to decode ink artifact: ${err instanceof Error ? err.message : String(err)}`,
          retryable: false,
        },
      };
    }
  }
}
