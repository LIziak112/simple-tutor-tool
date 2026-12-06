import { verifyAndCompileStatechart } from './engine.mjs';
import { importRepoModule, installLiveTsHooks } from './live-ts-loader.mjs';
import {
  recoveryCoordinatorInvariants,
  recoveryCoordinatorView,
} from './recovery-coordinator.view.mjs';

export const RECOVERY_COVERED_FILES = [
  'packages/authority-store/src/recovery-coordinator.ts',
  'packages/authority-store/src/authority-store.ts',
];

const MANIFEST_FIXTURE = {
  backupId: 'backup_snap_v0',
  takenFromFrozenSnapshotCursor: 'seq:0',
  blobLockedRevisions: {},
  createdAt: '2026-12-06T00:00:00.000Z',
};

function makeLiveState(hasErasure) {
  return {
    phase: 'live',
    hasErasure,
    storeAData: 'live_v1',
    storeBData: 'live_v1',
    erasedOnA: hasErasure,
    erasedOnB: hasErasure,
    hadRollbackError: false,
    writesPaused: false,
    newIncarnation: 1,
    oldIncarnationActive: true,
    currentIncarnationActive: true,
    incompleteStatus: 'none',
    recheckedHalted: false,
  };
}

export async function runRecoveryCoordinatorModelCheck(opts = {}) {
  installLiveTsHooks();
  const view = typeof opts?.state === 'function' ? opts : (opts?.view ?? recoveryCoordinatorView);
  const [{ ProductRecoveryCoordinator }, { SqliteAuthorityStore }] = await Promise.all([
    importRepoModule('packages/authority-store/src/recovery-coordinator.ts'),
    importRepoModule('packages/authority-store/src/authority-store.ts'),
  ]);

  async function executeRealRecoveryStep(hasErasure, faultMode, retestHaltedFence = false) {
    const authority = new SqliteAuthorityStore(':memory:', () => 1_700_000_000_000);
    try {
      if (hasErasure) {
        authority.acceptErasure({
          eraseOpId: 'erase_op_1',
          namespaceId: 'ns_s4_rec',
          scope: { scope: 'run', runId: 'run_erased_1' },
          baselineParticipants: ['storeA', 'storeB'],
          nowMs: 1_700_000_000_010,
        });
      }

      const coordinator = new ProductRecoveryCoordinator(authority);
      let storeAData = 'live_v1';
      let storeBData = 'live_v1';
      let erasedOnA = hasErasure;
      let erasedOnB = hasErasure;
      let hadRollbackError = false;

      coordinator.registerAuthoritativeStore({
        storeId: 'storeA',
        restoreFromBackup: () => {
          storeAData = 'backup_v0';
          erasedOnA = false;
        },
        rollbackRestore: () => {
          if (faultMode === 'rollback_fail') {
            hadRollbackError = true;
            throw new Error('storeA rollback snapshot unreadable');
          }
          storeAData = 'live_v1';
          erasedOnA = hasErasure;
        },
        forceApplyErasure: () => {
          erasedOnA = true;
        },
      });

      coordinator.registerAuthoritativeStore({
        storeId: 'storeB',
        restoreFromBackup: () => {
          if (faultMode === 'store_fail' || faultMode === 'rollback_fail') {
            throw new Error('storeB backup file corrupted');
          }
          storeBData = 'backup_v0';
          erasedOnB = false;
        },
        rollbackRestore: () => {
          storeBData = 'live_v1';
          erasedOnB = hasErasure;
        },
        forceApplyErasure: () => {
          erasedOnB = true;
        },
      });

      coordinator.registerRebuildableProjection({
        projectionId: 'cognitive_proj',
        clearAndRebuild: async () => {
          if (faultMode === 'proj_fail') {
            return { reconciled: false, appliedThroughCursor: 'seq:0' };
          }
          return { reconciled: true, appliedThroughCursor: 'seq:1' };
        },
      });

      let phase = 'restored';
      try {
        await coordinator.restoreFromManifest(MANIFEST_FIXTURE, 1_700_000_001_000);
      } catch {
        phase = coordinator.isWritesPaused() ? 'halted' : 'rolled_back';
      }

      if (retestHaltedFence) {
        try {
          await coordinator.restoreFromManifest(MANIFEST_FIXTURE, 1_700_000_002_000);
          phase = 'restored';
        } catch {
          phase = coordinator.isWritesPaused() ? 'halted' : 'rolled_back';
        }
      }

      const currentInc = authority.getCurrentIncarnation();
      const writesPaused = coordinator.isWritesPaused();
      return {
        phase,
        hasErasure: retestHaltedFence ? false : hasErasure,
        storeAData,
        storeBData,
        erasedOnA: retestHaltedFence ? false : erasedOnA,
        erasedOnB: retestHaltedFence ? false : erasedOnB,
        hadRollbackError,
        writesPaused,
        newIncarnation: currentInc,
        oldIncarnationActive: coordinator.isIncarnationActive(1),
        currentIncarnationActive: coordinator.isIncarnationActive(currentInc),
        incompleteStatus: authority.getIncompleteRecovery()?.status ?? 'none',
        recheckedHalted: retestHaltedFence,
      };
    } finally {
      authority.close();
    }
  }

  return verifyAndCompileStatechart({
    name: 'recovery-coordinator',
    coveredFiles: RECOVERY_COVERED_FILES,
    boundsNoteCn: '2 个权威存储参与者（storeA、storeB）+ 1 个可重建投影参与者（cognitive_proj），覆盖含/无永久擦除账本、从库恢复异常、投影对账失败、逆序回滚成功与二次回滚异常停写封锁全组合',
    initialStates: [makeLiveState(false), makeLiveState(true)],
    async nextSteps(vars) {
      if (vars.phase === 'live') {
        const [okNext, storeFailNext, projFailNext, rbFailNext] = await Promise.all([
          executeRealRecoveryStep(vars.hasErasure, 'none', false),
          executeRealRecoveryStep(vars.hasErasure, 'store_fail', false),
          executeRealRecoveryStep(vars.hasErasure, 'proj_fail', false),
          executeRealRecoveryStep(vars.hasErasure, 'rollback_fail', false),
        ]);
        return [
          { action: 'restore_ok', next: okNext },
          { action: 'restore_fail_store_rollback_ok', next: storeFailNext },
          { action: 'restore_fail_proj_rollback_ok', next: projFailNext },
          { action: 'restore_fail_rollback_fail', next: rbFailNext },
        ];
      }
      if (vars.phase === 'halted' && !vars.recheckedHalted) {
        const rechecked = await executeRealRecoveryStep(false, 'rollback_fail', true);
        return [{ action: 'retry_while_halted', next: rechecked }];
      }
      return [];
    },
    invariants: recoveryCoordinatorInvariants,
    view,
  });
}
