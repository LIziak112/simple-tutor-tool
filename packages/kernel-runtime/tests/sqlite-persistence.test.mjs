import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DefaultGuard } from '../dist/guard.js';
import { PersistentSqliteKernel } from '../dist/sqlite-store.js';

function makeClock(iso = '2026-11-24T12:00:00.000Z') {
  let ms = Date.parse(iso);
  return { nowIso: () => new Date(ms).toISOString(), monotonicMs: () => ++ms };
}

const fullResolver = {
  async resolveGrant() {
    return {
      capabilities: new Set([
        'content:write',
        'spec:publish',
        'run:start',
        'delivery:write',
        'verdict:assert',
        'observation:write',
        'read:run_status',
        'read:deliveries',
        'read:verdicts_gated',
        'read:verdicts_raw',
        'read:outbox',
      ]),
      readableNamespaces: ['prod'],
      assertableVerdictLanes: ['auto', 'manual'],
      allowAssetDisclosure: true,
    };
  },
};

test('Production SQLite (better-sqlite3): WAL persistence, crash-restart hydration, idempotency & ON DELETE CASCADE erasure', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lk-sqlite-prod-'));
  const dbPath = path.join(tmpDir, 'kernel.db');
  const actor = { namespaceId: 'prod', principalId: 'stu-1', principalKind: 'human', learnerId: 'stu-1', auditPurpose: 'sqlite-test' };

  let runId;
  let preRestartView;

  // --- Process 1: Write data to real SQLite file on disk ---
  {
    const k1 = new PersistentSqliteKernel({ databasePath: dbPath, clock: makeClock(), guard: new DefaultGuard(fullResolver) });
    assert.equal(k1.store.db.pragma('journal_mode', { simple: true }), 'wal');

    const itemRes = await k1.putContentItem(actor, {
      schemaVersion: 1,
      namespaceId: 'prod',
      itemId: 'q1',
      version: '1',
      kind: 'mcq',
      visibility: 'public',
      ownerPrincipalId: 'stu-1',
      publicPayload: { prompt: '2+2=?' },
      restrictedAssetKeys: ['answer'],
      restrictedAssets: { answer: '4' },
      createdAt: '2026-11-24T12:00:00.000Z',
    });
    assert.equal(itemRes.ok, true);

    const specRes = await k1.registerSpec(actor, {
      schemaVersion: 1,
      namespaceId: 'prod',
      specId: 'quiz-sqlite',
      version: '1.0.0',
      ephemeral: false,
      nodes: [
        {
          nodeId: 'n1',
          materialRefs: [{ itemId: 'q1', version: '1' }],
          slots: [{ slotId: 's1', acceptKinds: ['scalar'], evidenceTier: 'primary', objectiveIds: ['math.add'] }],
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
    assert.equal(specRes.ok, true);

    const startRes = await k1.startRun({
      actor,
      operationId: 'op-start-1',
      spec: { kind: 'registered', specId: 'quiz-sqlite', specVersion: '1.0.0' },
    });
    assert.equal(startRes.ok, true);
    runId = startRes.value.run.runId;

    const delRes = await k1.executeCommand(actor, {
      kind: 'submit_delivery',
      operationId: 'op-del-1',
      runId,
      nodeId: 'n1',
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 's1', payload: { kind: 'scalar', value: '4' } }],
    });
    assert.equal(delRes.ok, true);

    const telRes = await k1.recordTelemetry(actor, [{
      runId,
      nodeId: 'n1',
      eventType: 'focus_change',
      clientAt: '2026-11-24T12:00:05.000Z',
      payload: { focused: true },
    }]);
    assert.equal(telRes.ok, true);

    const job = k1.enqueueEvalJob({
      runId,
      nodeId: 'n1',
      attemptId: delRes.value.fact.attemptId,
      triggerDeliveryId: delRes.value.fact.factId,
      deliveryWatermarkRunSeq: delRes.value.fact.runSeq,
      producesLane: 'auto',
      driverId: 'mcq-auto',
      driverVersion: '1.0.0',
    });
    const lease = k1.leaseJob(job.jobId);
    const commitRes = await k1.commitJobResult(job.jobId, lease.executionId, [
      { slotId: 's1', unitId: 'u1', outcome: 'correct', score: 1 },
    ]);
    assert.equal(commitRes.ok, true);

    preRestartView = (await k1.engine.getView(actor, runId)).value;
    assert.equal(preRestartView.runCompleted, true);
    assert.equal(preRestartView.summary.numerator, 1);

    // Verify physical SQLite tables & integrity
    const integrity = k1.store.verifyIntegrity();
    assert.equal(integrity.integrity, 'ok');
    assert.equal(integrity.foreignKeyViolations, 0);
    assert.equal(k1.store.db.prepare('SELECT COUNT(*) AS c FROM facts WHERE run_id = ?').get(runId).c, 2);
    assert.equal(k1.store.db.prepare('SELECT COUNT(*) AS c FROM telemetry_events WHERE run_id = ?').get(runId).c, 1);
    assert.equal(k1.store.db.prepare('SELECT COUNT(*) AS c FROM eval_jobs WHERE run_id = ?').get(runId).c, 1);

    k1.close();
  }

  // --- Process 2: Cold restart from the exact same SQLite file ---
  {
    const k2 = new PersistentSqliteKernel({ databasePath: dbPath, clock: makeClock('2026-11-24T12:05:00.000Z'), guard: new DefaultGuard(fullResolver) });

    // 1. Hydrated view matches pre-restart view byte-for-byte
    const postRestartView = (await k2.engine.getView(actor, runId)).value;
    assert.deepEqual(postRestartView, preRestartView);

    // 2. Persisted idempotency ledger blocks duplicate startRun & submit_delivery after restart
    const replayStart = await k2.startRun({
      actor,
      operationId: 'op-start-1',
      spec: { kind: 'registered', specId: 'quiz-sqlite', specVersion: '1.0.0' },
    });
    assert.equal(replayStart.ok, true);
    assert.equal(replayStart.value.run.runId, runId);

    const replayDel = await k2.executeCommand(actor, {
      kind: 'submit_delivery',
      operationId: 'op-del-1',
      runId,
      nodeId: 'n1',
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 's1', payload: { kind: 'scalar', value: '4' } }],
    });
    assert.equal(replayDel.ok, true);
    assert.equal(k2.store.db.prepare('SELECT COUNT(*) AS c FROM facts WHERE run_id = ?').get(runId).c, 2);

    // 3. Outbox persisted cleanly across restart
    const out = (await k2.engine.pollOutboxSince(actor, { cursor: 'seq:0', limit: 50 })).value.entries;
    assert.ok(out.length >= 2);

    // 4. Two-stage compliance erasure: Stage 1 tombstone hides immediately, Stage 2 batch purges SQLite rows
    const eraseRes = await k2.eraseRun('prod', runId, 'op-erase-1');
    assert.equal(eraseRes.ok, true);
    assert.equal((await k2.engine.getView(actor, runId)).ok, false);
    const purged = await k2.runBackgroundErasureBatch(500);
    assert.equal(purged.purgedRuns, 1);
    assert.equal(k2.store.db.prepare('SELECT COUNT(*) AS c FROM runs WHERE run_id = ?').get(runId).c, 0);
    assert.equal(k2.store.db.prepare('SELECT COUNT(*) AS c FROM facts WHERE run_id = ?').get(runId).c, 0);
    assert.equal(k2.store.db.prepare('SELECT COUNT(*) AS c FROM eval_jobs WHERE run_id = ?').get(runId).c, 0);

    k2.close();
  }

  // --- Process 3: Verify erasure persists across another restart ---
  {
    const k3 = new PersistentSqliteKernel({ databasePath: dbPath, clock: makeClock('2026-11-24T12:10:00.000Z'), guard: new DefaultGuard(fullResolver) });
    assert.equal((await k3.engine.getView(actor, runId)).ok, false);
    const outAfter = (await k3.engine.pollOutboxSince(actor, { cursor: 'seq:0', limit: 50 })).value.entries;
    assert.equal(outAfter.some((e) => e.kind === 'fact' && e.fact.runId === runId), false);
    k3.close();
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
