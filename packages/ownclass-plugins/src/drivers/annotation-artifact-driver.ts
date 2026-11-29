/**
 * OwnClass AnnotationArtifactDriver (Kernel v2.7 ArtifactDriver SPI)
 *
 * Supports optional disk-backed immutable revisions (with path-traversal guard)
 * so annotations survive process restarts cleanly.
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
} from '@learning-kernel/core';
import { computeJcsDigest } from '@learning-kernel/core';

const SAFE_ARTIFACT_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;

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

export class AnnotationArtifactDriver implements ArtifactDriver {
  public readonly driverId = 'ownclass.annotation';
  public readonly version = '1.0.0';
  private readonly blobDir: string | undefined;
  private readonly memStore = new Map<string, AnnotationPayload>();
  private readonly memRev = new Map<string, number>();

  constructor(blobDir?: string) {
    if (blobDir) {
      this.blobDir = path.resolve(blobDir);
      fs.mkdirSync(this.blobDir, { recursive: true });
    }
  }

  private resolveSafePath(filename: string): string | null {
    if (!this.blobDir) return null;
    const full = path.resolve(this.blobDir, filename);
    return full.startsWith(this.blobDir + path.sep) ? full : null;
  }

  /** Return latest persisted revision number (0 if none exists) for H-1 latest-revision restore. */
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
      let maxRev = 0;
      const prefix = `${artifactId}.r`;
      for (const entry of fs.readdirSync(this.blobDir)) {
        if (entry.startsWith(prefix) && entry.endsWith('.ann.json')) {
          const rev = Number(entry.slice(prefix.length, -'.ann.json'.length));
          if (Number.isInteger(rev) && rev > maxRev) maxRev = rev;
        }
      }
      return maxRev + 1;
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
    const payload = input.rawContent as Partial<AnnotationPayload> | null;
    if (!payload || typeof payload.anchorTargetId !== 'string' || !Array.isArray(payload.marks)) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION_FAILED',
          message: 'Invalid AnnotationPayload: requires anchorTargetId and marks[].',
          retryable: false,
        },
      };
    }
    const contentHash = computeJcsDigest(payload);
    const shortHex = contentHash.split(':').at(-1)?.slice(0, 16) ?? '0000000000000000';
    const artifactId = (input.existingArtifactId ?? `ann_${shortHex}`) as ArtifactId;
    const revision = this.nextRevision(artifactId);

    const diskPath = this.resolveSafePath(`${artifactId}.r${revision}.ann.json`);
    if (diskPath) {
      fs.writeFileSync(diskPath, JSON.stringify(payload), { encoding: 'utf8', flag: 'wx' });
    } else {
      this.memStore.set(`${artifactId}@${revision}`, payload as AnnotationPayload);
    }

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
    const diskPath = this.resolveSafePath(`${ref.artifactId}.r${ref.revision}.ann.json`);
    if (diskPath) {
      if (!fs.existsSync(diskPath)) {
        return { ok: false, error: { code: 'VALIDATION_FAILED', message: `Annotation ${ref.artifactId}@${ref.revision} not found.`, retryable: false } };
      }
      const data = JSON.parse(fs.readFileSync(diskPath, 'utf8')) as AnnotationPayload;
      return { ok: true, value: { mimeType: ref.mimeType, representation: data, generatedFromRevision: ref.revision } };
    }
    const data = this.memStore.get(`${ref.artifactId}@${ref.revision}`);
    if (!data) {
      return {
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: `Annotation ${ref.artifactId}@${ref.revision} not found.`, retryable: false },
      };
    }
    return {
      ok: true,
      value: { mimeType: ref.mimeType, representation: data, generatedFromRevision: ref.revision },
    };
  }
}
