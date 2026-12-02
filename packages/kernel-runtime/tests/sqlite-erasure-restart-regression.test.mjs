/**
 * Regression Tests for SQLite Kernel Restart Bugs:
 * 1. `sqlite-store.ts:382`: Stage 1 erasure followed by process restart MUST preserve
 *    the Stage 2 pending deletion queue (`erased_runs_queue`) so `runBackgroundErasureBatch`
 *    still physically purges the erased run's rows after restart.
 * 2. `sqlite-store.ts:357`: Deleting rows via Stage 2 erasure + restarting MUST NOT rewind
 *    `idCounter` / `jobCounter` / `execCounter` or collide with surviving `run_*` / `opq_*` IDs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DefaultGuard } from '../dist/guard.js';
import { PersistentSqliteKernel } from '../dist/sqlite-store.js';

const fullResolver = {
  async resolveGrant() {
    return {
      capabilities: new Set([
        'content:write', 'spec:publish', 'run:start', 'delivery:write',
        'verdict:assert', 'observation:write', 'read:run_status',
        'read:deliveries', 'read:verdicts_gated', 'read:verdicts_raw', 'read:outbox',
      ]),
      readableNamespaces: ['ns_reg'],
      assertableVerdictLanes: ['auto', 'manual'],
      allowAssetDisclosure: true,
    };
  },
};

function makeClock(start = '2026-11-25T10:00:00.000Z') {
  let ms = Date.parse(start);
  return {
    nowIso: () => {
      ms += 1000;
      return new Date(ms).toISOString();
    },
    nowMs: () => ms,
  };
}

function suffixNum(id) {
  const m = /_(\d+)$/.exec(id);
  return m ? Number(m[1]) : 0;
}

test('SQLite Store Restart Regressions: preserves Stage-2 erasure queue & monotonic ID high-water marks', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-sqlite-reg-'));
  const dbPath = path.join(tmpDir, 'kernel.db');
  const ns = 'ns_reg';
  const teacher = { principalId: 'teacher_1', principalKind: 'human', namespaceId: ns, auditPurpose: 'instruction' };
  const stuErase = { principalId: 'stu_erase', principalKind: 'human', learnerId: 'stu_erase', namespaceId: ns, auditPurpose: 'instruction' };
  const stuKeep = { principalId: 'stu_keep', principalKind: 'human', learnerId: 'stu_keep', namespaceId: ns, auditPurpose: 'instruction' };
  const stuNew = { principalId: 'stu_new', principalKind: 'human', learnerId: 'stu_new', namespaceId: ns, auditPurpose: 'instruction' };

  const clock = makeClock();

  try {
    // Phase 1: Seed spec + 2 learners with runs & deliveries, then run Stage-1 erasure on stu_erase WITHOUT Stage-2
    const k1 = new PersistentSqliteKernel({ databasePath: dbPath, clock, guard: new DefaultGuard(fullResolver) });
    const putItem = await k1.putContentItem(teacher, {
      schemaVersion: 1,
      namespaceId: ns,
      itemId: 'item_1',
      version: '1',
      kind: 'mcq',
      visibility: 'public',
      ownerPrincipalId: 'teacher_1',
      publicPayload: { prompt: '1+1=?' },
      restrictedAssetKeys: ['answer'],
      restrictedAssets: { answer: '2' },
      createdAt: clock.nowIso(),
    });
    assert.equal(putItem.ok, true);

    const regSpec = await k1.registerSpec(teacher, {
      schemaVersion: 1,
      namespaceId: ns,
      specId: 'spec_reg',
      version: '1',
      ephemeral: false,
      nodes: [
        {
          nodeId: 'n1',
          materialRefs: [{ itemId: 'item_1', version: '1' }],
          slots: [{ slotId: 's1', acceptKinds: ['scalar'], evidenceTier: 'primary', objectiveIds: ['obj_1'] }],
          submissionMode: 'atomic_all_slots',
          dependsOn: [],
          completionRole: 'required',
        },
      ],
      defaultPolicies: {
        retry: { maxAttempts: 2, lockOn: ['correct'], allowAmendOnIncomplete: false, maxAmendmentsPerAttempt: 0, allowPostRevealPractice: false },
        reveal: { allowWhen: 'after_correct', allowHintBeforeSubmit: false, allowedScaffolds: [] },
        feedback: {
          mode: 'progressive',
          onWrongOrIncomplete: { verdictFields: ['outcome'], assetKeys: [] },
          onCorrectOrRevealed: { verdictFields: ['outcome', 'score'], assetKeys: ['answer'] },
          allowPerNodeBreakdown: true,
        },
        rollup: {
          lanePrecedence: ['manual', 'auto'],
          objectiveLanes: ['manual', 'auto'],
          excludeSelfAuthoredFromObjective: true,
          fallbackToSelfAuthoredOnRevoke: false,
          unitAggregation: 'all_correct',
          attemptAggregation: 'latest_attempt',
          summaryBasis: 'objective_only',
        },
        timing: { mode: 'none' },
      },
      lockedPolicyKeys: [],
      maxDisclosableAssetKeys: ['answer'],
    });
    assert.equal(regSpec.ok, true);

    const rErase = await k1.startRun({ actor: stuErase, operationId: 'op_r1', spec: { kind: 'registered', specId: 'spec_reg', specVersion: '1' } });
    assert.equal(rErase.ok, true);
    const eraseRunId = rErase.value.run.runId;
    await k1.executeCommand(stuErase, {
      kind: 'submit_delivery',
      operationId: 'op_d1',
      runId: eraseRunId,
      nodeId: 'n1',
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 's1', payload: { kind: 'scalar', value: '2' } }],
    });

    const rKeep = await k1.startRun({ actor: stuKeep, operationId: 'op_r2', spec: { kind: 'registered', specId: 'spec_reg', specVersion: '1' } });
    assert.equal(rKeep.ok, true);
    const keepRunId = rKeep.value.run.runId;
    const keepOpaqueId = rKeep.value.run.learnerOpaqueId;
    const highWaterBeforeErase = Math.max(suffixNum(eraseRunId), suffixNum(keepRunId), suffixNum(keepOpaqueId));

    // Stage 1 compliance erasure (tombstone + enqueue for Stage 2), then immediately restart!
    const eraseRes = await k1.subsystems.eraseLearner(ns, 'stu_erase', 'gdpr_test'); k1.store.persist(k1.engine, k1.subsystems);
    assert.equal(eraseRes.ok, true);
    k1.close();

    // Phase 2: Reopen kernel (process restart) — pending erasure queue MUST survive!
    const k2 = new PersistentSqliteKernel({ databasePath: dbPath, clock, guard: new DefaultGuard(fullResolver) });
    const stage2 = await k2.runBackgroundErasureBatch(500);
    assert.equal(stage2.purgedRuns, 1, 'Stage-2 erasure queue must survive restart and purge the erased run');
    const remainingFactsForErased = k2.store.db.prepare('SELECT COUNT(1) AS cnt FROM facts WHERE run_id = ?').get(eraseRunId);
    assert.equal(remainingFactsForErased.cnt, 0, 'Erased run facts must be physically deleted from SQLite');
    k2.close();

    // Phase 3: Reopen kernel AGAIN after rows were physically deleted — IDs MUST NOT rewind or collide!
    const k3 = new PersistentSqliteKernel({ databasePath: dbPath, clock, guard: new DefaultGuard(fullResolver) });
    const rNew = await k3.startRun({ actor: stuNew, operationId: 'op_r3', spec: { kind: 'registered', specId: 'spec_reg', specVersion: '1' } });
    assert.equal(rNew.ok, true);
    const newRunId = rNew.value.run.runId;
    const newOpaqueId = rNew.value.run.learnerOpaqueId;

    assert.notEqual(newRunId, keepRunId, 'New runId must never collide with surviving runId');
    assert.notEqual(newRunId, eraseRunId, 'New runId must never reuse erased runId');
    assert.notEqual(newOpaqueId, keepOpaqueId, 'New learnerOpaqueId must never collide with surviving binding');
    assert.ok(
      suffixNum(newRunId) > highWaterBeforeErase,
      `Expected monotonic newRunId (${newRunId}) > previous high-water (${highWaterBeforeErase})`
    );

    const integrity = k3.store.verifyIntegrity();
    assert.equal(integrity.integrity, 'ok');
    assert.equal(integrity.foreignKeyViolations, 0);
    k3.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
