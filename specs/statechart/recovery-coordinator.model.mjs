import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifyAndCompileStatechart } from './engine.mjs';
import { importRepoModule, installLiveTsHooks } from './live-ts-loader.mjs';
import {
  recoveryCoordinatorInvariants,
  recoveryCoordinatorView,
} from './recovery-coordinator.view.mjs';

export const RECOVERY_COVERED_FILES = [
  'packages/authority-store/src/recovery-coordinator.ts',
  'packages/authority-store/src/authority-store.ts',
  'packages/authority-store/v22/storage.mjs',
  'apps/server/v22/replay.mjs',
];

const MANIFEST_FIXTURE = {
  backupId: 'backup_v22_snap_v0',
  takenFromFrozenSnapshotCursor: 'seq:0',
  blobLockedRevisions: {},
  createdAt: '2026-12-06T00:00:00.000Z',
};

function makeLiveState(hasErasure) {
  return {
    phase: 'live',
    hasErasure,
    workspaceData: 'live_v1',
    artifactsData: 'live_v1',
    erasedOnWorkspace: hasErasure,
    erasedOnArtifacts: hasErasure,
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
  const [
    { ProductRecoveryCoordinator },
    { SqliteAuthorityStore },
    { openStores },
    { replay },
    { install, save, lock },
    { connect },
    { attachProjections },
    { ensureAuthSchema, restoreWithAuthority },
  ] = await Promise.all([
    importRepoModule('packages/authority-store/src/recovery-coordinator.ts'),
    importRepoModule('packages/authority-store/src/authority-store.ts'),
    importRepoModule('packages/authority-store/v22/storage.mjs'),
    importRepoModule('apps/server/v22/replay.mjs'),
    importRepoModule('packages/ownclass-l2/kernel.mjs'),
    importRepoModule('packages/ownclass-l3/flow.mjs'),
    importRepoModule('packages/ownclass-l4/projections.mjs'),
    importRepoModule('apps/server/v22/server.mjs'),
  ]);

  function verifyV22DualPoolErasureReplay() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-s4-v22-rec-'));
    try {
      const stores = openStores(tmpDir);
      try {
        install(stores.workspace);
        connect(stores.workspace);
        ensureAuthSchema(stores.workspace);
        stores.workspace.prepare("INSERT INTO principals VALUES('stu_erased','pw')").run();
        const fileKey = 'a'.repeat(64);
        stores.put('stu_erased', fileKey, 'private_ink_payload');
        stores.workspace.prepare("INSERT INTO private_files VALUES(?,'stu_erased','sp_1',NULL)").run(fileKey);
        stores.store.append({
          namespaceId: 'sp_1',
          eraseOpId: 'erase_v22_subj_1',
          scope: { kind: 'subject', learnerOpaqueId: 'stu_erased', erasedThroughSeq: 999 },
          participants: ['workspace', 'artifacts_principal'],
        });
        replay(stores);
        save(stores.workspace, 'sp_1', 'q_rec', { type: 'fill', stemMd: 'Q', answers: { kind: 'fill', blanks: [['1']] } });
        lock(stores.workspace, 'sp_1', 'q_rec', 'sp_1', 'lock_rec', [10000]);
        const core = connect(stores.workspace);
        const projections = attachProjections(stores.workspace, core);
        const t = { space: 'sp_1', id: 't_rec', role: 'teacher' };
        const s = { space: 'sp_1', id: 'stu_run_erased', role: 'student' };
        core.create(t, 'run_rec_1', 'stu_run_erased', 'lock_rec', 'q_rec', ['auto']);
        core.write(s, 'run_rec_1', 'n1', { type: 'begin' });
        core.write(s, 'run_rec_1', 'n2', { type: 'attempt', i: 0, answer: '0' });
        core.write(s, 'run_rec_1', 'n3', { type: 'seal' });
        core.write(t, 'run_rec_1', 'n4', { type: 'grade', i: 0, epoch: 0, bp: 0 });
        core.write(t, 'run_rec_1', 'n5', { type: 'publish' });
        stores.store.append({
          namespaceId: 'sp_1',
          eraseOpId: 'erase_v22_run_1',
          scope: { kind: 'run', runId: 'run_rec_1' },
          participants: ['workspace', 'artifacts_principal'],
        });
        const wsCleanSubj = !stores.workspace.prepare("SELECT 1 FROM principals WHERE id='stu_erased'").get();
        const poolClean = !fs.existsSync(path.join(tmpDir, 'artifacts_principal', 'stu_erased'));
        stores.close();
        restoreWithAuthority(tmpDir);
        const recheck = openStores(tmpDir);
        try {
          const core2 = connect(recheck.workspace);
          const proj2 = attachProjections(recheck.workspace, core2);
          const gapsAfter = proj2.readMistakeGaps(s);
          const leakedFacet = recheck.workspace
            .prepare("SELECT 1 FROM entity_facets WHERE instr(facet_json, 'run_rec_1') > 0")
            .get();
          return { wsClean: wsCleanSubj && gapsAfter.length === 0 && !leakedFacet, poolClean };
        } finally {
          recheck.close();
        }
      } finally {
        try { stores.close(); } catch {}
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  async function executeRealRecoveryStep(hasErasure, faultMode, retestHaltedFence = false) {
    const authority = new SqliteAuthorityStore(':memory:', () => 1_700_000_000_000);
    try {
      if (hasErasure) {
        authority.acceptErasure({
          eraseOpId: 'erase_op_run_1',
          namespaceId: 'sp_v22_rec',
          scope: { scope: 'run', runId: 'run_erased_1' },
          baselineParticipants: ['workspace', 'artifacts_principal'],
          nowMs: 1_700_000_000_010,
        });
      }

      const coordinator = new ProductRecoveryCoordinator(authority);
      let workspaceData = 'live_v1';
      let artifactsData = 'live_v1';
      let erasedOnWorkspace = hasErasure;
      let erasedOnArtifacts = hasErasure;
      let hadRollbackError = false;

      coordinator.registerAuthoritativeStore({
        storeId: 'workspace',
        restoreFromBackup: () => {
          workspaceData = 'backup_v0';
          erasedOnWorkspace = false;
        },
        rollbackRestore: () => {
          if (faultMode === 'rollback_fail') {
            hadRollbackError = true;
            throw new Error('workspace.db rollback snapshot unreadable');
          }
          workspaceData = 'live_v1';
          erasedOnWorkspace = hasErasure;
        },
        forceApplyErasure: () => {
          erasedOnWorkspace = true;
        },
      });

      coordinator.registerAuthoritativeStore({
        storeId: 'artifacts_principal',
        restoreFromBackup: () => {
          if (faultMode === 'store_fail' || faultMode === 'rollback_fail') {
            throw new Error('artifacts_principal backup archive corrupted');
          }
          artifactsData = 'backup_v0';
          erasedOnArtifacts = false;
        },
        rollbackRestore: () => {
          artifactsData = 'live_v1';
          erasedOnArtifacts = hasErasure;
        },
        forceApplyErasure: () => {
          erasedOnArtifacts = true;
        },
      });

      coordinator.registerRebuildableProjection({
        projectionId: 'entity_facets',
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

      if (phase === 'restored' && hasErasure && !retestHaltedFence) {
        const v22Check = verifyV22DualPoolErasureReplay();
        erasedOnWorkspace = erasedOnWorkspace && v22Check.wsClean;
        erasedOnArtifacts = erasedOnArtifacts && v22Check.poolClean;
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
        workspaceData,
        artifactsData,
        erasedOnWorkspace: retestHaltedFence ? false : erasedOnWorkspace,
        erasedOnArtifacts: retestHaltedFence ? false : erasedOnArtifacts,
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
    boundsNoteCn: 'v2.2 双权威参与者（workspace、artifacts_principal）+ 1 个可重建刻面投影（entity_facets），覆盖含/无四范围永久擦除账本、产物池恢复异常、刻面对账失败、逆序回滚成功与二次回滚异常停写封锁全组合',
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
