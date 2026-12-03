import { eraseSubmittedEvidence, importedInkOwnership } from './host-submitted-evidence.js';
import { eraseQuestionLearning } from './host-question-learning.js';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ArtifactRef,
  DeliveryFact,
  DeliveryPayload,
  RunId,
} from '@learning-kernel/core';
import type { ErasureLedgerRecord } from '@ownclass/authority-store';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  eraseHostMemosForSubject,
  type HostMemoDurabilityStore,
} from './host-memo-store.js';
import { pruneHostMemoMedia } from './memo-media-service.js';

const SAFE_ARTIFACT_ID = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_REUSE_DEPTH = 32;

type RunOwner = {
  readonly namespaceId: string;
  readonly learnerOpaqueId: string;
};

type ArtifactOwner = {
  readonly ref: ArtifactRef;
  readonly runIds: Set<RunId>;
};

type OwnershipIndex = {
  readonly runs: Map<RunId, RunOwner>;
  readonly principals: Map<string, string>;
  readonly artifacts: Map<string, ArtifactOwner>;
  readonly erasedRunIds: Set<RunId>;
  readonly removedArtifacts: Set<string>;
};

export type HostBlobErasureReport = {
  readonly targetedRunCount: number;
  readonly removedArtifactCount: number;
  readonly removedFileCount: number;
  readonly removedMemoCount: number;
  readonly removedMemoShareCount: number;
};

function principalKey(namespaceId: string, learnerOpaqueId: string): string {
  return `${namespaceId}\0${learnerOpaqueId}`;
}

function artifactKey(ref: ArtifactRef): string {
  return `${ref.driverId}\0${ref.artifactId}\0${ref.revision}`;
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
}

function supportedArtifactFilenames(ref: ArtifactRef): readonly string[] {
  if (!SAFE_ARTIFACT_ID.test(ref.artifactId) || ref.artifactId.includes('..')) return [];
  if (!Number.isInteger(ref.revision) || ref.revision < 1) return [];
  switch (ref.driverId) {
    case 'ownclass.ink':
      return [
        `${ref.artifactId}.r${ref.revision}.json.gz`,
        `${ref.artifactId}.r${ref.revision}.png`,
      ];
    case 'ownclass.annotation':
      return [`${ref.artifactId}.r${ref.revision}.ann.json`];
    default:
      return [];
  }
}

function resolveArtifactRef(
  payload: DeliveryPayload,
  deliveries: ReadonlyMap<string, DeliveryFact>,
  visited: ReadonlySet<string>,
  depth: number,
): ArtifactRef | null {
  switch (payload.kind) {
    case 'scalar':
    case 'explicit_blank':
      return null;
    case 'artifact_ref':
      return payload.ref;
    case 'reuse_delivery': {
      if (payload.frozenPayload !== undefined) {
        return payload.frozenPayload.kind === 'artifact_ref' ? payload.frozenPayload.ref : null;
      }
      if (depth >= MAX_REUSE_DEPTH || visited.has(payload.sourceDeliveryId)) return null;
      const source = deliveries.get(payload.sourceDeliveryId);
      if (!source || (payload.sourceRunId !== undefined && source.runId !== payload.sourceRunId)) return null;
      const sourceEntry = source.entries.find(entry => entry.slotId === payload.sourceSlotId);
      if (!sourceEntry) return null;
      const nextVisited = new Set(visited);
      nextVisited.add(payload.sourceDeliveryId);
      return resolveArtifactRef(sourceEntry.payload, deliveries, nextVisited, depth + 1);
    }
    default: {
      const _exhaustive: never = payload;
      return _exhaustive;
    }
  }
}

export class HostBlobErasure {
  private readonly root: string;
  private recoveryIndex: OwnershipIndex | null = null;

  constructor(
    private readonly handle: RestartableOwnClassKernel,
    blobDir: string,
    private readonly memoDurability: HostMemoDurabilityStore,
  ) {
    fs.mkdirSync(path.resolve(blobDir), { recursive: true });
    this.root = fs.realpathSync(path.resolve(blobDir));
  }

  captureRecoverySnapshot(): void {
    this.recoveryIndex = this.captureOwnership();
    pruneHostMemoMedia(this.handle.app.kernel.store.db, this.root);
  }

  clearRecoverySnapshot(): void {
    this.recoveryIndex = null;
  }

  eraseLive(record: ErasureLedgerRecord): HostBlobErasureReport {
    return this.applyErasure(this.captureOwnership(), record, true);
  }

  replayRecoveryErasure(record: ErasureLedgerRecord): HostBlobErasureReport {
    if (!this.recoveryIndex) {
      throw new Error('Host blob recovery ownership was not captured before erasure replay.');
    }
    return this.applyErasure(this.recoveryIndex, record, false);
  }

  private captureOwnership(): OwnershipIndex {
    const snapshot = this.handle.app.kernel.engine.exportPersistenceSnapshot();
    const runs = new Map<RunId, RunOwner>();
    for (const run of snapshot.runs) {
      runs.set(run.anchor.runId, {
        namespaceId: run.anchor.namespaceId,
        learnerOpaqueId: run.anchor.learnerOpaqueId,
      });
    }

    const principals = new Map<string, string>();
    for (const binding of snapshot.principalBindings) {
      principals.set(
        principalKey(binding.namespaceId, binding.actorOpaqueId),
        binding.principalId,
      );
    }

    const deliveries = new Map<string, DeliveryFact>();
    for (const fact of snapshot.facts) {
      if (fact.kind === 'delivery') deliveries.set(fact.factId, fact);
    }

    const artifacts = new Map<string, ArtifactOwner>();
    for (const delivery of deliveries.values()) {
      for (const entry of delivery.entries) {
        const ref = resolveArtifactRef(entry.payload, deliveries, new Set([delivery.factId]), 0);
        if (!ref || supportedArtifactFilenames(ref).length === 0) continue;
        const key = artifactKey(ref);
        const existing = artifacts.get(key);
        if (existing) {
          existing.runIds.add(delivery.runId);
        } else {
          artifacts.set(key, { ref, runIds: new Set([delivery.runId]) });
        }
      }
    }
    for (const row of importedInkOwnership(this.handle.app.kernel.store.db)) {
      const delivery = deliveries.get(row.delivery_id);
      if (!delivery || delivery.runId !== row.run_id || runs.get(delivery.runId)?.namespaceId !== row.namespace_id) continue;
      const k = artifactKey(row.ref);
      const existing = artifacts.get(k);
      if (existing) existing.runIds.add(delivery.runId);
      else artifacts.set(k, { ref: row.ref, runIds: new Set([delivery.runId]) });
    }
    return {
      runs,
      principals,
      artifacts,
      erasedRunIds: new Set(),
      removedArtifacts: new Set(),
    };
  }

  private applyErasure(
    index: OwnershipIndex,
    record: ErasureLedgerRecord,
    importLiveMemoState: boolean,
  ): HostBlobErasureReport {
    const targeted = new Set<RunId>();
    if (record.scope.scope === 'run') {
      const owner = index.runs.get(record.scope.runId);
      if (owner?.namespaceId === record.namespaceId) targeted.add(record.scope.runId);
    } else {
      for (const [runId, owner] of index.runs) {
        if (
          owner.namespaceId === record.namespaceId &&
          owner.learnerOpaqueId === record.scope.learnerOpaqueId
        ) {
          targeted.add(runId);
        }
      }
    }
    const db = this.handle.app.kernel.store.db;
    const draftTableExists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_learning_answer_drafts'").get();
    const removeDrafts = draftTableExists
      ? db.prepare('DELETE FROM host_learning_answer_drafts WHERE namespace_id=? AND run_id=?')
      : undefined;
    for (const runId of targeted) {
      index.erasedRunIds.add(runId);
      removeDrafts?.run(record.namespaceId, runId);
      eraseQuestionLearning(db, record.namespaceId, runId);
      eraseSubmittedEvidence(db, record.namespaceId, runId);
    }

    let removedMemoCount = 0;
    let removedMemoShareCount = 0;
    if (record.scope.scope === 'subject') {
      const principalId = index.principals.get(
        principalKey(record.namespaceId, record.scope.learnerOpaqueId),
      );
      if (principalId !== undefined) {
        const db = this.handle.app.kernel.store.db;
        const removed = eraseHostMemosForSubject(db, this.memoDurability, {
          namespaceId: record.namespaceId,
          principalId,
          erasedThroughSeq: record.scope.erasedThroughSeq,
          importLiveState: importLiveMemoState,
        });
        removedMemoCount = removed.removedMemoCount;
        removedMemoShareCount = removed.removedMemoShareCount;
      }
    }

    let removedArtifactCount = 0;
    let removedFileCount = pruneHostMemoMedia(this.handle.app.kernel.store.db, this.root);
    for (const [key, artifact] of index.artifacts) {
      if (index.removedArtifacts.has(key) || artifact.runIds.size === 0) continue;
      if (![...artifact.runIds].every(runId => index.erasedRunIds.has(runId))) continue;
      for (const filename of supportedArtifactFilenames(artifact.ref)) {
        if (this.removeSafeFile(filename)) removedFileCount += 1;
      }
      index.removedArtifacts.add(key);
      removedArtifactCount += 1;
    }
    return {
      targetedRunCount: targeted.size,
      removedArtifactCount,
      removedFileCount,
      removedMemoCount,
      removedMemoShareCount,
    };
  }

  private removeSafeFile(filename: string): boolean {
    const target = path.resolve(this.root, filename);
    if (!target.startsWith(this.root + path.sep)) {
      throw new Error('Resolved artifact path escaped blobDir.');
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(target);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return false;
      throw error;
    }
    if (stat.isDirectory()) throw new Error('Artifact path unexpectedly resolves to a directory.');
    fs.unlinkSync(target);
    return true;
  }
}
