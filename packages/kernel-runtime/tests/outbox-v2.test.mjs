import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  DefaultGuard,
  PersistentSqliteKernel,
  StartupExclusiveLock,
  buildFactOutboxEnvelopeV2,
  isValidOutboxEnvelopeV2,
  upgradeOutboxV1ToV2,
} from '../dist/index.js';

test('V-8: OutboxEnvelopeV2 strictly distinguishes run_erased (authorityErasureSeq) vs learner_erased (erasedThroughSeq)', () => {
  const validFact = buildFactOutboxEnvelopeV2({
    cursor: 'seq:1',
    namespaceId: 'default',
    recordedAt: '2026-11-26T00:00:00.000Z',
    runId: 'i1:run_1',
    learnerOpaqueId: 'i1:opq_1',
    authorityErasureSeq: 0,
    specId: 'spec_1',
    specVersion: '1.0.0',
    fact: {
      envelopeVersion: 1,
      payloadVersion: 1,
      factId: 'i1:del_1',
      runSeq: 1,
      runId: 'i1:run_1',
      operationId: 'op_1',
      payloadHash: 'sha256:jcs-v1:abc',
      actorOpaqueId: 'i1:opq_1',
      actorKind: 'human',
      recordedAt: '2026-11-26T00:00:00.000Z',
      kind: 'delivery',
      nodeId: 'n1',
      attemptId: 'att_1',
      entries: [],
      isPostReveal: false,
    },
  });
  assert.equal(isValidOutboxEnvelopeV2(validFact), true);

  // Valid run_erased
  assert.equal(
    isValidOutboxEnvelopeV2({
      outboxVersion: 2,
      cursor: 'seq:2',
      namespaceId: 'default',
      recordedAt: '2026-11-26T00:00:00.000Z',
      kind: 'run_erased',
      runId: 'i1:run_1',
      learnerOpaqueId: 'i1:opq_1',
      authorityErasureSeq: 5,
    }),
    true
  );

  // Invalid run_erased conflating affectedRunIds / erasedThroughSeq MUST be rejected
  assert.equal(
    isValidOutboxEnvelopeV2({
      outboxVersion: 2,
      cursor: 'seq:2',
      namespaceId: 'default',
      recordedAt: '2026-11-26T00:00:00.000Z',
      kind: 'run_erased',
      runId: 'i1:run_1',
      learnerOpaqueId: 'i1:opq_1',
      authorityErasureSeq: 5,
      affectedRunIds: ['i1:run_1'],
    }),
    false
  );

  // Valid learner_erased
  assert.equal(
    isValidOutboxEnvelopeV2({
      outboxVersion: 2,
      cursor: 'seq:3',
      namespaceId: 'default',
      recordedAt: '2026-11-26T00:00:00.000Z',
      kind: 'learner_erased',
      learnerOpaqueId: 'i1:opq_1',
      erasedThroughSeq: 7,
      affectedRunIds: ['i1:run_1', 'i1:run_2'],
    }),
    true
  );

  // Invalid learner_erased using authorityErasureSeq MUST be rejected
  assert.equal(
    isValidOutboxEnvelopeV2({
      outboxVersion: 2,
      cursor: 'seq:3',
      namespaceId: 'default',
      recordedAt: '2026-11-26T00:00:00.000Z',
      kind: 'learner_erased',
      learnerOpaqueId: 'i1:opq_1',
      authorityErasureSeq: 7,
      affectedRunIds: ['i1:run_1'],
    }),
    false
  );
});

test('V-8: legacy v1 entries with unprovable provenance are quarantined rather than fabricated', () => {
  const res = upgradeOutboxV1ToV2(
    [
      {
        schemaVersion: 1,
        cursor: 'seq:1',
        namespaceId: 'default',
        recordedAt: '2026-11-26T00:00:00.000Z',
        kind: 'lifecycle',
        event: {
          schemaVersion: 1,
          eventType: 'run_erased',
          runId: 'run_old',
          learnerId: 'u1',
        },
      },
    ],
    () => undefined
  );
  assert.equal(res.upgraded.length, 0);
  assert.equal(res.quarantined.length, 1);
  assert.equal(res.quarantined[0].reason, 'LEGACY_LIFECYCLE_LACKS_AUTHORITY_SEQ');
});

test('V-8: PersistentSqliteKernel rolls back in-memory outbox & suppresses wakeup on persist() failure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-outbox-rollback-'));
  try {
    const guard = new DefaultGuard({
      async resolveGrant({ actor }) {
        return {
          capabilities: new Set([
            'spec:publish',
            'run:start',
            'delivery:write',
            'read:run_status',
            'read:outbox',
          ]),
          readableNamespaces: [actor.namespaceId],
        };
      },
    });
    const k = new PersistentSqliteKernel({
      databasePath: path.join(dir, 'kernel.db'),
      guard,
      clock: { nowIso: () => '2026-11-26T00:00:00.000Z' },
    });
    const actor = {
      namespaceId: 'default',
      principalId: 'u1',
      principalKind: 'human',
      learnerId: 'u1',
      auditPurpose: 'rollback-test',
    };
    await k.registerSpec(actor, {
      schemaVersion: 1,
      namespaceId: 'default',
      specId: 's1',
      version: '1.0.0',
      ephemeral: false,
      nodes: [
        {
          nodeId: 'n1',
          materialRefs: [],
          slots: [{ slotId: 'sl1', acceptKinds: ['scalar'], evidenceTier: 'p', objectiveIds: ['o1'] }],
          submissionMode: 'atomic_all_slots',
          dependsOn: [],
          completionRole: 'required',
        },
      ],
      defaultPolicies: {
        retry: { maxAttempts: 2, lockOn: ['correct'], allowAmendOnIncomplete: false, maxAmendmentsPerAttempt: 0, allowPostRevealPractice: false },
        reveal: { allowWhen: 'never', allowHintBeforeSubmit: false, allowedScaffolds: [] },
        feedback: { mode: 'immediate_full', onWrongOrIncomplete: { verdictFields: [], assetKeys: [] }, onCorrectOrRevealed: { verdictFields: [], assetKeys: [] }, allowPerNodeBreakdown: true },
        rollup: { lanePrecedence: ['auto'], objectiveLanes: ['auto'], excludeSelfAuthoredFromObjective: true, fallbackToSelfAuthoredOnRevoke: false, unitAggregation: 'all_correct', attemptAggregation: 'latest_attempt', summaryBasis: 'objective_only' },
        timing: { mode: 'none' },
      },
      lockedPolicyKeys: [],
    });
    const started = await k.startRun({
      actor,
      operationId: 'op_start',
      spec: { kind: 'registered', specId: 's1', specVersion: '1.0.0' },
    });
    assert.equal(started.ok, true);

    const wakeups = [];
    await k.engine.subscribeOutboxWakeup(actor, (c) => wakeups.push(c));

    // Inject SQLite persist failure!
    const origPersist = k.store.persist.bind(k.store);
    k.store.persist = () => {
      throw new Error('INJECTED_SQLITE_DISK_FULL');
    };

    await assert.rejects(
      () =>
        k.executeCommand(actor, {
          kind: 'submit_delivery',
          operationId: 'op_del_fail',
          runId: started.value.run.runId,
          nodeId: 'n1',
          attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
          entries: [{ slotId: 'sl1', payload: { kind: 'scalar', value: '42' } }],
        }),
      /INJECTED_SQLITE_DISK_FULL/
    );

    // P2 MUST see 0 wakeups and 0 uncommitted outbox entries!
    assert.equal(wakeups.length, 0);
    const polled = await k.engine.pollOutboxSince(actor, { limit: 50 });
    assert.equal(polled.ok, true);
    assert.equal(polled.value.entries.length, 0);

    k.store.persist = origPersist;
    const command = {
      kind: 'submit_delivery', runId: started.value.run.runId, nodeId: 'n1',
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 'sl1', payload: { kind: 'scalar', value: '42' } }],
    };
    const success = k.executeCommand(actor, { ...command, operationId: 'op_committed' });
    const failure = k.withCommitVisiblePersistence(
      () => k.engine.executeCommand(actor, {
        ...command,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 1 },
        operationId: 'op_failed_after_committed',
      }),
      () => { throw new Error('COMPANION_WRITE_FAILED'); },
    );
    assert.equal((await success).ok, true);
    await assert.rejects(failure, /COMPANION_WRITE_FAILED/);
    assert.equal(k.engine.getDiagnostics().factsCount, 1);
    assert.equal(k.store.db.prepare('SELECT operation_id FROM facts').pluck().get(), 'op_committed');
    assert.equal(wakeups.length, 1);

    k.store.db.exec(`
      CREATE TRIGGER deny_fact_delete BEFORE DELETE ON facts BEGIN SELECT RAISE(ABORT, 'unchanged fact deleted'); END;
      CREATE TRIGGER deny_fact_update BEFORE UPDATE ON facts BEGIN SELECT RAISE(ABORT, 'unchanged fact updated'); END;
    `);
    const next = await k.startRun({ actor, operationId: 'op_unrelated_run', spec: { kind: 'registered', specId: 's1', specVersion: '1.0.0' } });
    assert.equal(next.ok, true);
    k.store.db.exec('DROP TRIGGER deny_fact_delete; DROP TRIGGER deny_fact_update');
    const { runId, learnerOpaqueId } = started.value.run;
    k.withSynchronousPersistence(() => k.engine.forceEraseForAuthority({
      namespaceId: actor.namespaceId,
      scope: { scope: 'subject', learnerOpaqueId, erasedThroughSeq: 1 },
      runOriginErasureSeq: id => id === runId ? 1 : 2,
    }));
    assert.equal(k.engine.getDiagnostics().factsCount, 0);
    assert.equal(k.engine.getRunAnchor(runId), undefined);
    assert.equal(k.engine.getRunAnchor(next.value.run.runId)?.learnerOpaqueId, learnerOpaqueId);
    assert.equal(k.engine.getPrincipalOpaqueId(actor.namespaceId, actor.principalId), learnerOpaqueId);
    assert.deepEqual(k.store.db.prepare('SELECT operation_id FROM start_run_idempotency').pluck().all(), ['op_unrelated_run']);
    k.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Startup lock reclaims a departed PID and protects an active writer', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-stale-lock-'));
  const db = path.join(dir, 'kernel.db');
  const lock = new StartupExclusiveLock(db);
  t.after(() => { lock.release(); fs.rmSync(dir, { recursive: true, force: true }); });
  const child = spawnSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' });
  assert.equal(child.status, 0);
  fs.writeFileSync(db + '.lock', JSON.stringify({ pid: Number(child.stdout.trim()), acquiredAt: '2026-11-26T00:00:00Z' }));
  assert.equal(lock.acquire('2026-11-26T00:00:01Z').ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(db + '.lock', 'utf8')), { pid: process.pid, startedAt: '2026-11-26T00:00:01Z' });
  assert.equal(new StartupExclusiveLock(db).acquire('2026-11-26T00:00:02Z').ok, false);
  assert.equal(new StartupExclusiveLock(pathToFileURL(db).href + '?mode=rw').acquire('2026-11-26T00:00:02Z').ok, false);
});
