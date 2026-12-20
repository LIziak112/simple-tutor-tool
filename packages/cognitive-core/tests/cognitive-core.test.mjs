import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeJcsDigest } from '@learning-kernel/core';
import { SqliteAuthorityStore, ProductRecoveryCoordinator } from '@ownclass/authority-store';
import {
  SqliteCognitiveStore,
  computeDeterministicMemoryId,
  AuthorityBackedToolExecutor,
  ExplorationTrailViewSchema,
  evaluateIttPromotionGate,
} from '../dist/index.js';

test('Run erasure removes run-owned transcripts, trails and memories within its tenant', t => {
  const store = new SqliteCognitiveStore(':memory:');
  t.after(() => store.close());
  const runId = 'run_shared';
  const learnerOpaqueId = 'opq_L';
  const now = '2026-11-26T00:00:00Z';
  const artifactId = 'art_1';
  const contentHash = computeJcsDigest({ artifactId });
  for (const namespaceId of ['default', 'other']) {
    store.saveChatTranscript({ namespaceId, learnerOpaqueId, transcriptId: 'ai_task_1',
      originErasureSeq: 1, content: { task: { attemptId: runId } }, createdAt: now });
    store.saveExplorationTrail({ namespaceId, learnerOpaqueId, originErasureSeq: 1, updatedAt: now,
      trail: { trailId: 'tr_1', state: 'RUNNING', entries: [{ runId, nodeId: 'n1', skillVersion: '1.0.0', checkpointDigest: 'sha' }] } });
    store.pinAssetForRun({ namespaceId, runId, artifactId, revision: 1, contentHash });
    store.ingestOutboxV2Batch([{ kind: 'fact', cursor: 'seq:1', recordedAt: now, namespaceId,
      runContext: { runId, learnerOpaqueId, authorityErasureSeq: 1 },
      fact: { factId: 'f1', kind: 'delivery' },
    }]);
  }
  const namespaceId = 'default';
  const memoryId = store.queryResolvedMemories(namespaceId, learnerOpaqueId)[0].memoryId;
  store.applyUserMemoryOverride({ namespaceId, learnerOpaqueId, memoryId,
    originErasureSeq: 1, kind: 'user_edit', updatedAt: now, editedContent: 'Private edit' });
  store.forceApplyErasure({ namespaceId, scope: { scope: 'run', runId } });
  assert.equal(store.listChatTranscripts(namespaceId, learnerOpaqueId).length, 0);
  assert.equal(store.listExplorationTrails(namespaceId, learnerOpaqueId).length, 0);
  assert.equal(store.queryResolvedMemories(namespaceId, learnerOpaqueId).length, 0);
  assert.equal(store.getAssetPinCount(artifactId, 1, namespaceId).count, 0);
  assert.equal(store.listChatTranscripts('other', learnerOpaqueId).length, 1);
  assert.equal(store.listExplorationTrails('other', learnerOpaqueId).length, 1);
  assert.equal(store.queryResolvedMemories('other', learnerOpaqueId).length, 1);
  assert.equal(store.getAssetPinCount(artifactId, 1, 'other').count, 1);
});

test('V-6: deterministic memoryId preserves user_edit & user_delete_tombstone across projection rebuild, and subject erasure purges overrides + chat without resurrection', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-step4-cog-'));
  try {
    const cogPath = path.join(dir, 'cognitive.db');
    const cogBackup = path.join(dir, 'cognitive.bak.db');
    const auth = new SqliteAuthorityStore(path.join(dir, 'authority.db'));
    const cog = new SqliteCognitiveStore(cogPath);

    const outboxBatch = [
      {
        outboxVersion: 2,
        cursor: 'seq:1',
        namespaceId: 'default',
        recordedAt: '2026-11-26T00:00:00Z',
        kind: 'fact',
        runContext: { runId: 'i1:run_1', learnerOpaqueId: 'opq_L', authorityErasureSeq: 1, specId: 's1', specVersion: '1.0.0' },
        fact: { factId: 'f_edit', kind: 'delivery' },
      },
      {
        outboxVersion: 2,
        cursor: 'seq:2',
        namespaceId: 'default',
        recordedAt: '2026-11-26T00:00:01Z',
        kind: 'fact',
        runContext: { runId: 'i1:run_1', learnerOpaqueId: 'opq_L', authorityErasureSeq: 1, specId: 's1', specVersion: '1.0.0' },
        fact: { factId: 'f_del', kind: 'delivery' },
      },
    ];

    cog.ingestOutboxV2Batch(outboxBatch);
    const idEdit = computeDeterministicMemoryId({
      namespaceId: 'default',
      learnerOpaqueId: 'opq_L',
      sourceKind: 'kernel_fact',
      sourceRefId: 'f_edit',
      extractorRuleId: 'rule.fact_summary.v1',
    });
    const idDel = computeDeterministicMemoryId({
      namespaceId: 'default',
      learnerOpaqueId: 'opq_L',
      sourceKind: 'kernel_fact',
      sourceRefId: 'f_del',
      extractorRuleId: 'rule.fact_summary.v1',
    });

    cog.applyUserMemoryOverride({
      memoryId: idEdit,
      namespaceId: 'default',
      learnerOpaqueId: 'opq_L',
      originErasureSeq: 1,
      kind: 'user_edit',
      editedContent: 'user custom note',
      updatedAt: '2026-11-26T00:01:00Z',
    });
    cog.applyUserMemoryOverride({
      memoryId: idDel,
      namespaceId: 'default',
      learnerOpaqueId: 'opq_L',
      originErasureSeq: 1,
      kind: 'user_delete_tombstone',
      updatedAt: '2026-11-26T00:01:01Z',
    });
    cog.saveChatTranscript({
      transcriptId: 'chat_L_1',
      namespaceId: 'default',
      learnerOpaqueId: 'opq_L',
      originErasureSeq: 1,
      content: { text: 'private chat' },
      createdAt: '2026-11-26T00:01:02Z',
    });

    // Clear auto projections and rebuild -> edit & delete tombstone MUST survive 100% deterministically!
    cog.clearRebuildableProjections();
    cog.ingestOutboxV2Batch(outboxBatch);
    const resolved = cog.queryResolvedMemories('default', 'opq_L');
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].memoryId, idEdit);
    assert.equal(resolved[0].content, 'user custom note');
    assert.equal(resolved[0].userEdited, true);

    // Take backup, then erase subject opq_L, then restore old backup via ProductRecoveryCoordinator
    cog.backupToFile(cogBackup);
    auth.acceptErasure({
      eraseOpId: 'op_erase_cog_L',
      namespaceId: 'default',
      scope: { scope: 'subject', learnerOpaqueId: 'opq_L', erasedThroughSeq: 1 },
      baselineParticipants: ['cognitive.db:authoritative'],
      nowMs: 200,
    });

    const coord = new ProductRecoveryCoordinator(auth);
    coord.registerAuthoritativeStore(cog.asAuthoritativeRecoveryParticipant(() => cogBackup));
    coord.registerRebuildableProjection(cog.asProjectionRecoveryParticipant(() => []));

    await coord.restoreFromManifest(
      { backupId: 'bk_cog', takenFromFrozenSnapshotCursor: 'seq:2', blobLockedRevisions: {}, createdAt: '2026-11-26T00:02:00Z' },
      300
    );

    // Erased overrides AND chat transcripts MUST NOT resurrect!
    assert.equal(cog.queryResolvedMemories('default', 'opq_L').length, 0);
    assert.equal(cog.listChatTranscripts('default', 'opq_L').length, 0);

    cog.close();
    auth.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const failureAt of ['resolver', 'snapshot']) {
  test(`cognitive recovery does not reuse an earlier rollback image after ${failureAt} failure`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-cog-rollback-state-'));
    const store = new SqliteCognitiveStore(path.join(dir, 'cognitive.db'));
    const authority = new SqliteAuthorityStore(path.join(dir, 'authority.db'));
    t.after(() => { store.close(); authority.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const backup = path.join(dir, 'snapshot.db');
    const coordinator = new ProductRecoveryCoordinator(authority);
    let failResolver = false;
    coordinator.registerAuthoritativeStore(store.asAuthoritativeRecoveryParticipant(() => {
      if (failResolver) throw new Error('snapshot resolver unavailable');
      return backup;
    }));
    const save = label => store.saveChatTranscript({
      transcriptId: 'chat_1', namespaceId: 'default', learnerOpaqueId: 'learner_1', originErasureSeq: 1,
      content: { label }, createdAt: '2026-11-27T00:00:00Z',
    });
    const manifest = { backupId: 'snapshot', takenFromFrozenSnapshotCursor: 'seq:0', blobLockedRevisions: {}, createdAt: '2026-11-27T00:00:00Z' };
    save('snapshot');
    store.backupToFile(backup);
    save('before-first-restore');
    await coordinator.restoreFromManifest(manifest, 200);
    save('current');
    if (failureAt === 'resolver') failResolver = true;
    else t.mock.method(store, 'backupToFile', () => { throw new Error('snapshot creation unavailable'); });

    await assert.rejects(coordinator.restoreFromManifest(manifest, 300), /snapshot .* unavailable/);
    assert.deepEqual(store.getChatTranscript('default', 'learner_1', 'chat_1').content, { label: 'current' });
    assert.equal(coordinator.isWritesPaused(), false);
  });
}

for (const rollbackState of ['completed', 'missing']) {
  test(`cognitive rollback handles ${rollbackState} rollback images safely`, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-cog-rollback-lifecycle-'));
    const database = path.join(dir, 'cognitive.db');
    const store = new SqliteCognitiveStore(database);
    t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const backup = path.join(dir, 'snapshot.db');
    const participant = store.asAuthoritativeRecoveryParticipant(() => backup);
    const save = label => store.saveChatTranscript({
      transcriptId: 'chat_1', namespaceId: 'default', learnerOpaqueId: 'learner_1', originErasureSeq: 1,
      content: { label }, createdAt: '2026-11-27T00:00:00Z',
    });
    save('snapshot');
    store.backupToFile(backup);
    save('before-restore');
    participant.restoreFromBackup('snapshot', 2);
    if (rollbackState === 'missing') {
      fs.unlinkSync(`${database}.pre-restore.bak`);
      assert.throws(() => participant.rollbackRestore(), /rollback.*missing/i);
    } else {
      participant.rollbackRestore();
      save('after-rollback');
      participant.rollbackRestore();
      assert.deepEqual(store.getChatTranscript('default', 'learner_1', 'chat_1').content, { label: 'after-rollback' });
    }
  });
}

test('V-9: cross-Run media holding refcount keeps Run B media intact after erasing Run A', () => {
  const cog = new SqliteCognitiveStore(':memory:');
  const hash = computeJcsDigest({ bytes: 'media_blob_1' });
  cog.pinAssetForRun({ artifactId: 'media_1', revision: 1, runId: 'run_A', contentHash: hash });
  cog.pinAssetForRun({ artifactId: 'media_1', revision: 1, runId: 'run_B', contentHash: hash });

  const relA = cog.releasePinsForRun('run_A');
  assert.equal(relA.unpinnedAssets.length, 0);
  assert.equal(cog.getAssetPinCount('media_1', 1).count, 1);
  assert.equal(cog.getAssetPinCount('media_1', 1).contentHash, hash);

  const relB = cog.releasePinsForRun('run_B');
  assert.equal(relB.unpinnedAssets.length, 1);
  assert.equal(cog.getAssetPinCount('media_1', 1).count, 0);
  cog.close();
});

test('V-10: AuthorityBackedToolExecutor enforces never-rollback At-Most-Once across backup restore & blocks blind retry on uncertain crash', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-step4-tool-'));
  try {
    const auth = new SqliteAuthorityStore(path.join(dir, 'authority.db'));
    const exec = new AuthorityBackedToolExecutor(auth);
    const digest = computeJcsDigest({ amount: 10 });

    // 1. Prepare -> execute once -> restore old backup (advancing incarnation) -> replay MUST NOT re-execute!
    auth.prepareToolInvocation({
      invocationId: 'inv_1',
      principalId: 'u1',
      turnId: 't1',
      exactToolId: 'tool.send_notice',
      exactVersion: '1.0.0',
      argsDigest: digest,
      expiresAtMs: 999999,
    });
    let calls = 0;
    const first = await exec.executeApproved({
      invocationId: 'inv_1',
      principalId: 'u1',
      exactToolId: 'tool.send_notice',
      exactVersion: '1.0.0',
      argsDigest: digest,
      nowMs: 100,
      runExternal: async () => {
        calls += 1;
        return 'ok';
      },
    });
    assert.equal(first.status, 'executed');
    assert.equal(calls, 1);

    // Simulate restore advancing restoreIncarnation (authority.db never rolls back!)
    auth.issueNextIncarnation('bk_before_exec', 200);
    const replay = await exec.executeApproved({
      invocationId: 'inv_1',
      principalId: 'u1',
      exactToolId: 'tool.send_notice',
      exactVersion: '1.0.0',
      argsDigest: digest,
      nowMs: 250,
      runExternal: async () => {
        calls += 1;
        return 'should_never_run';
      },
    });
    assert.equal(replay.status, 'already_consumed');
    assert.equal(calls, 1);

    // 2. Unconsumed approval from prior incarnation is automatically invalidated by restore!
    auth.prepareToolInvocation({
      invocationId: 'inv_stale',
      principalId: 'u1',
      turnId: 't2',
      exactToolId: 'tool.send_notice',
      exactVersion: '1.0.0',
      argsDigest: digest,
      expiresAtMs: 999999,
    });
    auth.issueNextIncarnation('bk_next', 300);
    const stale = await exec.executeApproved({
      invocationId: 'inv_stale',
      principalId: 'u1',
      exactToolId: 'tool.send_notice',
      exactVersion: '1.0.0',
      argsDigest: digest,
      nowMs: 310,
      runExternal: async () => 'never',
    });
    assert.equal(stale.status, 'invalidated_by_restore');

    // 3. External call crash enters `uncertain_requires_reconcile` and blocks blind auto-retry!
    auth.prepareToolInvocation({
      invocationId: 'inv_crash',
      principalId: 'u1',
      turnId: 't3',
      exactToolId: 'tool.charge',
      exactVersion: '1.0.0',
      argsDigest: digest,
      expiresAtMs: 999999,
    });
    const crashed = await exec.executeApproved({
      invocationId: 'inv_crash',
      principalId: 'u1',
      exactToolId: 'tool.charge',
      exactVersion: '1.0.0',
      argsDigest: digest,
      nowMs: 400,
      runExternal: async () => {
        throw new Error('NETWORK_TIMEOUT_AFTER_SEND');
      },
    });
    assert.equal(crashed.status, 'uncertain_requires_reconcile');
    const blindRetry = await exec.executeApproved({
      invocationId: 'inv_crash',
      principalId: 'u1',
      exactToolId: 'tool.charge',
      exactVersion: '1.0.0',
      argsDigest: digest,
      nowMs: 410,
      runExternal: async () => 'must_not_blind_retry',
    });
    assert.equal(blindRetry.status, 'uncertain_requires_reconcile');

    auth.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('V-12 & V-17: ITT denominator stays 100 across restore (100 assigned / 60 started), rejects insufficient sample or high dropout, and ExplorationTrail enforces maxLoopVisitsPerNode', () => {
  const cog = new SqliteCognitiveStore(':memory:');
  for (let i = 1; i <= 100; i++) {
    cog.recordExperimentAssignment({
      experimentId: 'exp_1',
      assignmentUnitId: `unit_${i}`,
      namespaceId: 'default',
      learnerOpaqueId: `opq_${i}`,
      variantGroup: i <= 50 ? 'control' : 'canary',
      policyVersion: '1.0.0',
      originErasureSeq: 1,
      assignedAtMs: 1000 + i,
    });
    if (i <= 60) {
      cog.recordSkillTrace({
        traceId: `tr_${i}`,
        experimentId: 'exp_1',
        assignmentUnitId: `unit_${i}`,
        namespaceId: 'default',
        learnerOpaqueId: `opq_${i}`,
        originErasureSeq: 1,
        outcomeScore: 0.85,
        recordedAt: '2026-11-26T00:00:00Z',
      });
    }
  }

  const before = cog.getIttDenominatorAndStats('exp_1');
  assert.equal(before.totalAssigned, 100);
  assert.equal(before.totalStartedTraces, 60);

  // Clearing rebuildable projections (traces) MUST keep authoritative ITT denominator = 100!
  cog.clearRebuildableProjections();
  const afterClear = cog.getIttDenominatorAndStats('exp_1');
  assert.equal(afterClear.totalAssigned, 100);
  assert.equal(afterClear.totalStartedTraces, 0);

  // High dropout (40% > 20%) rejects promotion
  const highDrop = evaluateIttPromotionGate({
    totalAssigned: 100,
    totalStartedTraces: 60,
    minRequiredSampleSize: 80,
    maxAllowedDropoutRate: 0.2,
    canaryMinusControlLowerBound: 0.01,
    nonInferiorityMargin: 0.02,
    humanApproved: true,
  });
  assert.equal(highDrop.allowPromotion, false);

  // Missing human approval rejects promotion even when stats pass
  const noHuman = evaluateIttPromotionGate({
    totalAssigned: 100,
    totalStartedTraces: 95,
    minRequiredSampleSize: 80,
    maxAllowedDropoutRate: 0.2,
    canaryMinusControlLowerBound: 0.01,
    nonInferiorityMargin: 0.02,
    humanApproved: false,
  });
  assert.equal(noHuman.allowPromotion, false);

  // V-17: ExplorationTrail rejects exceeding maxLoopVisitsPerNode = 1
  const badTrail = ExplorationTrailViewSchema.safeParse({
    trailId: 'trail_1',
    state: 'RUNNING',
    maxLoopVisitsPerNode: 1,
    entries: [
      { runId: 'i1:run_1', nodeId: 'n1', skillVersion: '1.0.0', checkpointDigest: 'd1' },
      { runId: 'i1:run_2', nodeId: 'n1', skillVersion: '1.0.0', checkpointDigest: 'd2' },
    ],
  });
  assert.equal(badTrail.success, false);
  cog.close();
});

test('listChatTranscriptRecords treats underscore and percent characters in prefix as literals and cleans up rollback snapshot', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-cog-like-'));
  const dbPath = path.join(dir, 'cognitive.db');
  const backupPath = path.join(dir, 'cognitive-snap.db');
  const store = new SqliteCognitiveStore(dbPath);
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  store.saveChatTranscript({
    transcriptId: 'task_1',
    namespaceId: 'default',
    learnerOpaqueId: 'opq_1',
    originErasureSeq: 1,
    content: { n: 1 },
    createdAt: '2026-11-28T00:00:01Z',
  });
  store.saveChatTranscript({
    transcriptId: 'taskX1',
    namespaceId: 'default',
    learnerOpaqueId: 'opq_1',
    originErasureSeq: 1,
    content: { n: 2 },
    createdAt: '2026-11-28T00:00:02Z',
  });
  store.saveChatTranscript({
    transcriptId: '%literal_1',
    namespaceId: 'default',
    learnerOpaqueId: 'opq_1',
    originErasureSeq: 1,
    content: { n: 3 },
    createdAt: '2026-11-28T00:00:03Z',
  });

  assert.deepEqual(
    store.listChatTranscriptRecords('default', 'opq_1', 'task_').map((r) => r.transcriptId),
    ['task_1'],
  );
  assert.deepEqual(
    store.listChatTranscriptRecords('default', 'opq_1', '%').map((r) => r.transcriptId),
    ['%literal_1'],
  );

  store.backupToFile(backupPath);
  const participant = store.asAuthoritativeRecoveryParticipant(() => backupPath);
  participant.restoreFromBackup('bk_snap', 2);
  participant.rollbackRestore();
  assert.equal(fs.existsSync(`${dbPath}.pre-restore.bak`), false);
});

test('SqliteCognitiveStore tolerates corrupt JSON and schema-mismatched rows across transcript and trail reads', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-cog-corrupt-'));
  const dbPath = path.join(dir, 'cognitive.db');
  const store = new SqliteCognitiveStore(dbPath);
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  t.after(() => {
    console.warn = origWarn;
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  store.saveChatTranscript({
    transcriptId: 'ai_task_valid',
    namespaceId: 'ns1',
    learnerOpaqueId: 'opq1',
    originErasureSeq: 1,
    content: { kind: 'formal_ai_task', schemaVersion: 1, task: { status: 'queued', channel: 'mcp' } },
    createdAt: '2026-12-01T00:00:01.000Z',
  });
  store.getDb().prepare(
    'INSERT INTO chat_session_transcripts (transcript_id, namespace_id, learner_opaque_id, origin_erasure_seq, content_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('ai_task_corrupt', 'ns1', 'opq1', 1, '{corrupt-json', '2026-12-01T00:00:02.000Z');

  assert.equal(store.getChatTranscript('ns1', 'opq1', 'ai_task_corrupt'), null);
  assert.deepEqual(
    store.listChatTranscriptRecords('ns1', 'opq1', 'ai_task_').map((r) => r.transcriptId),
    ['ai_task_valid'],
  );
  const work = store.listChatTranscriptWork(
    [{ kind: 'formal_ai_task', statePath: '$.task.status', states: ['queued'], channel: 'mcp' }],
    null,
  );
  assert.deepEqual(work.map((r) => r.transcriptId), ['ai_task_valid']);

  store.getDb().prepare(
    'INSERT INTO exploration_trails (trail_id, namespace_id, learner_opaque_id, origin_erasure_seq, trail_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('trail_bad_json', 'ns1', 'opq1', 1, '{bad', '2026-12-01T00:00:03.000Z');
  store.getDb().prepare(
    'INSERT INTO exploration_trails (trail_id, namespace_id, learner_opaque_id, origin_erasure_seq, trail_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('trail_bad_schema', 'ns1', 'opq1', 1, JSON.stringify({ unexpected: true }), '2026-12-01T00:00:04.000Z');

  assert.deepEqual(store.listExplorationTrails('ns1', 'opq1'), []);
  assert.ok(warnings.some((w) => w.includes('cognitive_store_deserialization_failed')));
});

test('listAiTaskQueueHeaders skips malformed JSON and non-object rows without throwing', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cog-queue-headers-'));
  const dbPath = path.join(dir, 'cognitive.db');
  const store = new SqliteCognitiveStore(dbPath);
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  t.after(() => {
    console.warn = origWarn;
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  store.saveChatTranscript({
    transcriptId: 'ai_task_ok',
    namespaceId: 'ns_q',
    learnerOpaqueId: 'opq_1',
    originErasureSeq: 1,
    content: { kind: 'formal_ai_task_v1', task: { status: 'queued', channel: 'inapp', replyDeliveredAt: null } },
    createdAt: '2026-12-11T00:00:00.000Z',
  });
  store.getDb().prepare(
    'INSERT INTO chat_session_transcripts (transcript_id, namespace_id, learner_opaque_id, origin_erasure_seq, content_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('ai_task_corrupt', 'ns_q', 'opq_1', 1, '{malformed_json', '2026-12-11T00:01:00.000Z');
  store.getDb().prepare(
    'INSERT INTO chat_session_transcripts (transcript_id, namespace_id, learner_opaque_id, origin_erasure_seq, content_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('ai_task_scalar', 'ns_q', 'opq_1', 1, '"not_an_object"', '2026-12-11T00:02:00.000Z');

  const headers = store.listAiTaskQueueHeaders('ns_q', 'opq_1', 'ai_task_');
  assert.equal(headers.length, 1);
  assert.equal(headers[0].transcriptId, 'ai_task_ok');
  assert.equal(JSON.parse(headers[0].taskJson).status, 'queued');
  assert.equal(headers[0].claimedMcpRecordJson, null);
  assert.equal(warnings.filter((w) => w.includes('cognitive_store_deserialization_failed')).length, 2);
});

test('TLA-ts audit: evaluateIttPromotionGate fails closed on out-of-bounds trace counts (started > assigned, negative, or NaN)', () => {
  const base = {
    totalAssigned: 100,
    totalStartedTraces: 95,
    minRequiredSampleSize: 50,
    maxAllowedDropoutRate: 0.1,
    canaryMinusControlLowerBound: 0.02,
    nonInferiorityMargin: 0.05,
    humanApproved: true,
  };
  assert.equal(evaluateIttPromotionGate(base).allowPromotion, true);

  const startedExceedsAssigned = evaluateIttPromotionGate({
    ...base,
    totalAssigned: 100,
    totalStartedTraces: 250,
  });
  assert.equal(startedExceedsAssigned.allowPromotion, false);
  assert.ok(startedExceedsAssigned.reasons.some((r) => r.startsWith('INVALID_ITT_TRACE_COUNTS')));

  const negativeCounts = evaluateIttPromotionGate({
    ...base,
    totalAssigned: 100,
    totalStartedTraces: -5,
  });
  assert.equal(negativeCounts.allowPromotion, false);
  assert.ok(negativeCounts.reasons.some((r) => r.startsWith('INVALID_ITT_TRACE_COUNTS')));

  const nanMargin = evaluateIttPromotionGate({
    ...base,
    canaryMinusControlLowerBound: Number.NaN,
  });
  assert.equal(nanMargin.allowPromotion, false);
  assert.ok(nanMargin.reasons.includes('FAILED_NON_INFERIORITY_BOUND'));
});
