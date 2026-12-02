import { z } from 'zod';
import type { ErasureLedgerRecord, SqliteAuthorityStore } from './authority-store.js';

export const RecoveryUnitManifestSchema = z.object({
  backupId: z.string().min(1),
  takenFromFrozenSnapshotCursor: z.string().min(1),
  blobLockedRevisions: z.record(z.string(), z.number().int().nonnegative()),
  createdAt: z.string().min(1),
});
export type RecoveryUnitManifest = z.infer<typeof RecoveryUnitManifestSchema>;

export interface AuthoritativeStoreParticipant {
  readonly storeId: string;
  restoreFromBackup(backupId: string, newIncarnation: number): Promise<void> | void;
  rollbackRestore(): Promise<void> | void;
  forceApplyErasure(record: ErasureLedgerRecord): Promise<void> | void;
}

export interface RebuildableProjectionParticipant {
  readonly projectionId: string;
  clearAndRebuild(input: {
    readonly newIncarnation: number;
    readonly frozenSnapshotCursor: string;
  }): Promise<{ readonly reconciled: true; readonly appliedThroughCursor: string }>;
}

export interface RecoveryExecutionReceipt {
  readonly backupId: string;
  readonly newIncarnation: number;
  readonly replayedErasureCount: number;
  readonly reconciledProjections: readonly string[];
}

/**
 * Product-Level Recovery Coordinator (P-A7, P1-4 Fail-Closed Rollback Hardened)
 */
export class ProductRecoveryCoordinator {
  private readonly authority: SqliteAuthorityStore;
  private readonly authoritativeStores = new Map<string, AuthoritativeStoreParticipant>();
  private readonly projections = new Map<string, RebuildableProjectionParticipant>();
  private writesPaused = false;
  private stuckInFailedRollback = false;

  constructor(authority: SqliteAuthorityStore) {
    this.authority = authority;
  }

  registerAuthoritativeStore(store: AuthoritativeStoreParticipant): void {
    this.authoritativeStores.set(store.storeId, store);
  }

  registerRebuildableProjection(proj: RebuildableProjectionParticipant): void {
    this.projections.set(proj.projectionId, proj);
  }

  listRegisteredStores(): readonly string[] {
    return Array.from(this.authoritativeStores.keys()).sort();
  }

  listRegisteredProjections(): readonly string[] {
    return Array.from(this.projections.keys()).sort();
  }

  isWritesPaused(): boolean {
    if (this.writesPaused || this.stuckInFailedRollback) return true;
    try {
      return this.authority.getIncompleteRecovery() !== null;
    } catch {
      // Unavailable or unreadable recovery state cannot authorize reopening the host.
      return true;
    }
  }

  isIncarnationActive(writeIncarnation: number): boolean {
    return !this.isWritesPaused() && writeIncarnation === this.authority.getCurrentIncarnation();
  }

  async restoreFromManifest(manifest: RecoveryUnitManifest, nowMs: number): Promise<RecoveryExecutionReceipt> {
    const parsed = RecoveryUnitManifestSchema.parse(manifest);
    if (this.isWritesPaused()) {
      throw new Error('Recovery already in progress or halted after failed rollback.');
    }

    this.writesPaused = true;
    const restoredStores: AuthoritativeStoreParticipant[] = [];
    let rollbackFailed = false;
    let recoveryOperationId: string | undefined;
    try {
      recoveryOperationId = this.authority.beginRecovery(parsed.backupId, nowMs);
      const newIncarnation = this.authority.issueNextIncarnation(parsed.backupId, nowMs);

      for (const store of this.authoritativeStores.values()) {
        // A participant can throw after replacing its data; it must still be rolled back.
        restoredStores.push(store);
        await store.restoreFromBackup(parsed.backupId, newIncarnation);
      }

      const erasures = this.authority.listAllErasures();
      for (const erasure of erasures) {
        for (const store of this.authoritativeStores.values()) {
          await store.forceApplyErasure(erasure);
        }
      }

      const reconciledProjections: string[] = [];
      for (const proj of this.projections.values()) {
        const ack = await proj.clearAndRebuild({
          newIncarnation,
          frozenSnapshotCursor: parsed.takenFromFrozenSnapshotCursor,
        });
        if (!ack.reconciled) {
          throw new Error(`Projection "${proj.projectionId}" failed reconciliation ACK.`);
        }
        reconciledProjections.push(proj.projectionId);
      }

      this.authority.completeRecovery(recoveryOperationId, 'restored');
      return {
        backupId: parsed.backupId,
        newIncarnation,
        replayedErasureCount: erasures.length,
        reconciledProjections,
      };
    } catch (err) {
      for (const store of restoredStores.reverse()) {
        try {
          await store.rollbackRestore();
        } catch {
          rollbackFailed = true;
        }
      }
      if (recoveryOperationId) {
        try {
          if (rollbackFailed) this.authority.markRecoveryRollbackFailed(recoveryOperationId);
          else this.authority.completeRecovery(recoveryOperationId, 'rolled_back');
        } catch {
          // Leave the durable in-progress marker intact when its outcome cannot be committed.
          rollbackFailed = true;
        }
      }
      if (rollbackFailed) {
        // Fail-closed in this process as well as after restarting from the durable fence.
        this.stuckInFailedRollback = true;
      }
      throw err;
    } finally {
      if (!rollbackFailed) {
        this.writesPaused = false;
      }
    }
  }
}
