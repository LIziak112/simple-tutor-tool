/**
 * OwnClass AnnotationArtifactDriver (Kernel v2.7 ArtifactDriver SPI)
 *
 * Supports optional disk-backed immutable revisions (with realpath/symlink containment
 * and JCS digest verification) so annotations survive process restarts cleanly.
 */
import fs from 'node:fs';
import path from 'node:path';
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

const SAFE_ARTIFACT_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const DERIVED_HASH_SENTINEL = 'sha256:jcs-v1:derived';

export interface AnnotationPayload {
  readonly anchorTargetId: string;
  readonly marks: readonly {
    readonly id: string;
    readonly kind: 'highlight' | 'callout' | 'underline';
    readonly range: readonly [number, number];
    readonly note?: string;
  }[];
}

function isSafeId(id: string): boolean {
  return SAFE_ARTIFACT_ID_RE.test(id) && !id.includes('..') && !id.includes('/') && !id.includes('\\');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseCanonicalAnnotationPayload(raw: unknown): AnnotationPayload | null {
  if (!isPlainObject(raw)) return null;
  const anchorTargetId = raw['anchorTargetId'];
  const marks = raw['marks'];
  if (typeof anchorTargetId !== 'string' || anchorTargetId.length === 0 || !Array.isArray(marks)) {
    return null;
  }

  const normalizedMarks: {
    readonly id: string;
    readonly kind: 'highlight' | 'callout' | 'underline';
    readonly range: readonly [number, number];
    readonly note?: string;
  }[] = [];

  for (const item of marks) {
    if (!isPlainObject(item)) return null;
    const id = item['id'];
    const kind = item['kind'];
    const range = item['range'];
    const note = item['note'];
    if (typeof id !== 'string' || id.length === 0) return null;
    if (kind !== 'highlight' && kind !== 'callout' && kind !== 'underline') return null;
    if (
      !Array.isArray(range) ||
      range.length !== 2 ||
      typeof range[0] !== 'number' ||
      !Number.isFinite(range[0]) ||
      typeof range[1] !== 'number' ||
      !Number.isFinite(range[1]) ||
      range[0] > range[1]
    ) {
      return null;
    }
    if (note !== undefined && typeof note !== 'string') return null;
    normalizedMarks.push({
      id,
      kind,
      range: [range[0], range[1]],
      ...(note !== undefined ? { note } : {}),
    });
  }

  return {
    anchorTargetId,
    marks: normalizedMarks,
  };
}

export class AnnotationArtifactDriver implements ArtifactDriver {
  public readonly driverId = 'ownclass.annotation';
  public readonly version = '1.0.0';
  private readonly blobDir: string | undefined;
  private readonly memStore = new Map<string, AnnotationPayload>();
  private readonly memRev = new Map<string, number>();
  private readonly knownHashes = new Map<string, VersionedDigest>();

  constructor(blobDir?: string) {
    if (blobDir) {
      const resolved = path.resolve(blobDir);
      fs.mkdirSync(resolved, { recursive: true });
      this.blobDir = fs.realpathSync(resolved);
    }
  }

  private resolveSafeWritePath(filename: string): string | null {
    if (!this.blobDir) return null;
    const full = path.resolve(this.blobDir, filename);
    if (!full.startsWith(this.blobDir + path.sep)) return null;
    try {
      const parentReal = fs.realpathSync(path.dirname(full));
      if (parentReal !== this.blobDir && !parentReal.startsWith(this.blobDir + path.sep)) return null;
      const existingStat = fs.lstatSync(full, { throwIfNoEntry: false });
      if (existingStat?.isSymbolicLink()) return null;
      return full;
    } catch {
      return null;
    }
  }

  private resolveSafeReadPath(filename: string): string | null {
    if (!this.blobDir) return null;
    const full = path.resolve(this.blobDir, filename);
    if (!full.startsWith(this.blobDir + path.sep)) return null;
    try {
      const stat = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!stat || !stat.isFile() || stat.isSymbolicLink()) return null;
      const realFull = fs.realpathSync(full);
      if (!realFull.startsWith(this.blobDir + path.sep)) return null;
      return realFull;
    } catch {
      return null;
    }
  }

  /** Return latest persisted revision number (0 if none exists) for latest-revision restore. */
  getLatestRevision(artifactId: string): number {
    if (!isSafeId(artifactId)) return 0;
    if (this.blobDir) {
      let maxRev = 0;
      const prefix = `${artifactId}.r`;
      for (const entry of fs.readdirSync(this.blobDir)) {
        if (entry.startsWith(prefix) && entry.endsWith('.ann.json')) {
          const rev = Number(entry.slice(prefix.length, -'.ann.json'.length));
          if (Number.isInteger(rev) && rev > maxRev) maxRev = rev;
        }
      }
      return maxRev;
    }
    return this.memRev.get(artifactId) ?? 0;
  }

  private nextRevision(artifactId: string): number {
    if (this.blobDir) {
      return this.getLatestRevision(artifactId) + 1;
    }
    const next = (this.memRev.get(artifactId) ?? 0) + 1;
    this.memRev.set(artifactId, next);
    return next;
  }

  validateBinding(slot: SlotSpec): Result<void> {
    if (!slot.acceptKinds.includes('artifact_ref')) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION_FAILED',
          message: `Slot "${slot.slotId}" bound to ownclass.annotation must accept "artifact_ref".`,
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
    if (input.existingArtifactId !== undefined && !isSafeId(input.existingArtifactId)) {
      return { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid existingArtifactId.', retryable: false } };
    }
    const canonicalPayload = parseCanonicalAnnotationPayload(input.rawContent);
    if (!canonicalPayload) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION_FAILED',
          message: 'Invalid AnnotationPayload: requires non-empty anchorTargetId and valid marks[].',
          retryable: false,
        },
      };
    }

    const contentHash = computeJcsDigest(canonicalPayload);
    const shortHex = contentHash.split(':').at(-1)?.slice(0, 16) ?? '0000000000000000';
    const nsHex = computeJcsDigest(input.actor.namespaceId).split(':').at(-1)?.slice(0, 8) ?? '00000000';
    const artifactId = (input.existingArtifactId ?? `ann_${nsHex}_${shortHex}`) as ArtifactId;
    const revision = this.nextRevision(artifactId);
    const revKey = `${artifactId}@${revision}`;

    if (this.blobDir) {
      const diskPath = this.resolveSafeWritePath(`${artifactId}.r${revision}.ann.json`);
      if (!diskPath) {
        return {
          ok: false,
          error: { code: 'VALIDATION_FAILED', message: 'Unsafe annotation artifact path.', retryable: false },
        };
      }
      try {
        fs.writeFileSync(diskPath, JSON.stringify(canonicalPayload), { encoding: 'utf8', flag: 'wx' });
      } catch (err) {
        const isConflict = err instanceof Error && 'code' in err && err.code === 'EEXIST';
        return {
          ok: false,
          error: {
            code: isConflict ? 'CONCURRENCY_CONFLICT' : 'CAPABILITY_UNAVAILABLE',
            message: isConflict ? `Annotation revision ${revKey} already exists.` : 'Failed to persist annotation artifact.',
            retryable: isConflict,
          },
        };
      }
    } else {
      this.memStore.set(revKey, canonicalPayload);
    }

    this.knownHashes.set(revKey, contentHash);

    return {
      ok: true,
      value: {
        schemaVersion: 1,
        artifactId,
        revision,
        driverId: this.driverId,
        driverVersion: this.version,
        contentHash,
        mimeType: 'application/vnd.ownclass.annotation+json',
      },
    };
  }

  async renderReadOnly(ref: ArtifactRef): Promise<
    Result<{ readonly mimeType: string; readonly representation: unknown; readonly generatedFromRevision: number }>
  > {
    if (!isSafeId(ref.artifactId) || !Number.isInteger(ref.revision) || ref.revision < 1) {
      return { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid Annotation ref.', retryable: false } };
    }
    const revKey = `${ref.artifactId}@${ref.revision}`;
    let rawData: unknown;

    if (this.blobDir) {
      const diskPath = this.resolveSafeReadPath(`${ref.artifactId}.r${ref.revision}.ann.json`);
      if (!diskPath) {
        return {
          ok: false,
          error: { code: 'VALIDATION_FAILED', message: `Annotation ${revKey} not found.`, retryable: false },
        };
      }
      try {
        rawData = JSON.parse(fs.readFileSync(diskPath, 'utf8'));
      } catch {
        return {
          ok: false,
          error: { code: 'VALIDATION_FAILED', message: `Annotation ${revKey} contains malformed JSON.`, retryable: false },
        };
      }
    } else {
      rawData = this.memStore.get(revKey);
      if (rawData === undefined) {
        return {
          ok: false,
          error: { code: 'VALIDATION_FAILED', message: `Annotation ${revKey} not found.`, retryable: false },
        };
      }
    }

    const validated = parseCanonicalAnnotationPayload(rawData);
    if (!validated) {
      return {
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: `Annotation ${revKey} failed payload schema validation.`, retryable: false },
      };
    }

    const expectedHash =
      ref.contentHash === DERIVED_HASH_SENTINEL ? this.knownHashes.get(revKey) : ref.contentHash;
    if (expectedHash !== undefined && computeJcsDigest(validated) !== expectedHash) {
      return {
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: `Annotation ${revKey} failed contentHash integrity check.`, retryable: false },
      };
    }

    return {
      ok: true,
      value: { mimeType: ref.mimeType, representation: validated, generatedFromRevision: ref.revision },
    };
  }
}
