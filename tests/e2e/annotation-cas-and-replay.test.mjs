import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteAnnotationStore } from '@ownclass/annotation-store';
import { SqliteAuthorityStore, ProductRecoveryCoordinator } from '@ownclass/authority-store';
import {
  ScopeKeySchema,
  RunIdSchema,
  ActorOpaqueIdSchema,
  TransactionalLocalOfflineStore,
  HtmlSandboxController,
  SANDBOX_STRICT_CSP,
} from '@ownclass/workspace-shell';

test('V-15 & W-8: annotation.db enforces bounded idempotency window (A/A replayed, same-key diff-body conflict, A/B/A revision_conflict) & continuous recovery erasure replay', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-step3-ann-'));
  try {
    const annPath = path.join(dir, 'annotation.db');
    const annBackup = path.join(dir, 'annotation.bak.db');
    const store = new SqliteAnnotationStore(annPath);
    const auth = new SqliteAuthorityStore(path.join(dir, 'authority.db'));
    const coord = new ProductRecoveryCoordinator(auth);
    coord.registerAuthoritativeStore(store.asRecoveryParticipant(() => annBackup));

    const base = {
      scopeKey: 'run_1|n1',
      namespaceId: 'default',
      learnerOpaqueId: 'opq_L',
      runId: 'run_1',
      nodeId: 'n1',
      originErasureSeq: 1,
      payloadSchemaVersion: 1,
    };

    // Mutation A (rev 0 -> 1)
    const rA1 = store.saveAnnotation({ ...base, expectedRevision: 0, mutationId: 'mut_A', draft: { marks: [1] }, nowMs: 100 });
    assert.deepEqual(rA1, { status: 'saved', newRevision: 1, replayed: false });

    // A/A exact replay => saved_replayed
    const rA2 = store.saveAnnotation({ ...base, expectedRevision: 0, mutationId: 'mut_A', draft: { marks: [1] }, nowMs: 101 });
    assert.deepEqual(rA2, { status: 'saved', newRevision: 1, replayed: true });

    // Same key, different payload => idempotency_conflict
    const rDiff = store.saveAnnotation({ ...base, expectedRevision: 0, mutationId: 'mut_A', draft: { marks: [999] }, nowMs: 102 });
    assert.deepEqual(rDiff, { status: 'idempotency_conflict' });

    // Mutation B (rev 1 -> 2) slides the bounded window
    const rB = store.saveAnnotation({ ...base, expectedRevision: 1, mutationId: 'mut_B', draft: { marks: [1, 2] }, nowMs: 103 });
    assert.deepEqual(rB, { status: 'saved', newRevision: 2, replayed: false });

    // A/B/A late retry of A => revision_conflict (latestRevision: 2)
    const rABA = store.saveAnnotation({ ...base, expectedRevision: 0, mutationId: 'mut_A', draft: { marks: [1] }, nowMs: 104 });
    assert.deepEqual(rABA, { status: 'revision_conflict', latestRevision: 2 });

    // Take backup while opq_L's annotation exists, then erase opq_L
    store.backupToFile(annBackup);
    auth.acceptErasure({
      eraseOpId: 'op_erase_ann_L',
      namespaceId: 'default',
      scope: { scope: 'subject', learnerOpaqueId: 'opq_L', erasedThroughSeq: 1 },
      baselineParticipants: ['annotation.db'],
      nowMs: 200,
    });
    auth.recordPurgeAck({
      eraseOpId: 'op_erase_ann_L',
      scope: { scope: 'subject', learnerOpaqueId: 'opq_L', erasedThroughSeq: 1 },
      participantId: 'annotation.db',
      purgedAtMs: 205,
    });

    // Restore old backup via ProductRecoveryCoordinator -> erased annotation MUST NOT resurrect!
    await coord.restoreFromManifest(
      { backupId: 'bk_ann_1', takenFromFrozenSnapshotCursor: 'seq:5', blobLockedRevisions: {}, createdAt: '2026-11-26T00:00:00Z' },
      300
    );
    assert.equal(store.getAnnotation('run_1|n1'), undefined);

    store.close();
    auth.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const failureAt of ['resolver', 'snapshot']) {
  test(`annotation recovery does not reuse an earlier rollback image after ${failureAt} failure`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-ann-rollback-state-'));
    const store = new SqliteAnnotationStore(path.join(dir, 'annotation.db'));
    const authority = new SqliteAuthorityStore(path.join(dir, 'authority.db'));
    t.after(() => { store.close(); authority.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const backup = path.join(dir, 'snapshot.db');
    const coordinator = new ProductRecoveryCoordinator(authority);
    let failResolver = false;
    const participant = store.asRecoveryParticipant(() => {
      if (failResolver) throw new Error('snapshot resolver unavailable');
      return backup;
    });
    coordinator.registerAuthoritativeStore(participant);
    const save = (revision, label) => store.saveAnnotation({
      scopeKey: 'run_1|node_1', namespaceId: 'default', learnerOpaqueId: 'learner_1', runId: 'run_1', nodeId: 'node_1',
      originErasureSeq: 1, payloadSchemaVersion: 1, expectedRevision: revision, mutationId: label, draft: { label }, nowMs: 100,
    });
    const manifest = { backupId: 'snapshot', takenFromFrozenSnapshotCursor: 'seq:0', blobLockedRevisions: {}, createdAt: '2026-11-27T00:00:00Z' };
    assert.equal(save(0, 'snapshot').status, 'saved');
    store.backupToFile(backup);
    assert.equal(save(1, 'before-first-restore').status, 'saved');
    await coordinator.restoreFromManifest(manifest, 200);
    assert.equal(save(1, 'current').status, 'saved');
    if (failureAt === 'resolver') failResolver = true;
    else t.mock.method(store, 'backupToFile', () => { throw new Error('snapshot creation unavailable'); });

    await assert.rejects(coordinator.restoreFromManifest(manifest, 300), /snapshot .* unavailable/);
    assert.deepEqual(store.getAnnotation('run_1|node_1').draft, { label: 'current' });
    assert.equal(coordinator.isWritesPaused(), false);
  });
}

for (const rollbackState of ['completed', 'missing']) {
  test(`annotation rollback handles ${rollbackState} rollback images safely`, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-ann-rollback-lifecycle-'));
    const database = path.join(dir, 'annotation.db');
    const store = new SqliteAnnotationStore(database);
    t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const backup = path.join(dir, 'snapshot.db');
    const participant = store.asRecoveryParticipant(() => backup);
    const save = (revision, label) => store.saveAnnotation({
      scopeKey: 'run_1|node_1', namespaceId: 'default', learnerOpaqueId: 'learner_1', runId: 'run_1', nodeId: 'node_1',
      originErasureSeq: 1, payloadSchemaVersion: 1, expectedRevision: revision, mutationId: label, draft: { label }, nowMs: 100,
    });
    assert.equal(save(0, 'snapshot').status, 'saved');
    store.backupToFile(backup);
    assert.equal(save(1, 'before-restore').status, 'saved');
    participant.restoreFromBackup('snapshot', 2);
    if (rollbackState === 'missing') {
      fs.unlinkSync(`${database}.pre-restore.bak`);
      assert.throws(() => participant.rollbackRestore(), /rollback.*missing/i);
    } else {
      participant.rollbackRestore();
      assert.equal(save(2, 'after-rollback').status, 'saved');
      participant.rollbackRestore();
      assert.deepEqual(store.getAnnotation('run_1|node_1').draft, { label: 'after-rollback' });
    }
  });
}

test('W-7: TransactionalLocalOfflineStore blocks late writes via persistent tombstones, refcounts shared base images, and prevents legacy cache resurrection', async () => {
  const offline = new TransactionalLocalOfflineStore();
  offline.putSharedBaseImage('img_shared', { bytes: 'base64...' });

  const scopeA = ScopeKeySchema.parse('run_A|n1');
  const scopeB = ScopeKeySchema.parse('run_B|n1');
  const runA = RunIdSchema.parse('run_A');
  const runB = RunIdSchema.parse('run_B');
  const opqL = ActorOpaqueIdSchema.parse('opq_L');

  assert.equal(
    (await offline.saveDraft({ scopeKey: scopeA, draft: { a: 1 }, sharedBaseImageId: 'img_shared', meta: { runId: runA, learnerOpaqueId: opqL, originErasureSeq: 1 } })).status,
    'saved'
  );
  assert.equal(
    (await offline.saveDraft({ scopeKey: scopeB, draft: { b: 1 }, sharedBaseImageId: 'img_shared', meta: { runId: runB, learnerOpaqueId: opqL, originErasureSeq: 1 } })).status,
    'saved'
  );

  // Erase only run_A: scopeA purged, shared base image KEPT (refcount 2 -> 1) because scopeB still holds it!
  const purgeA = await offline.applyTombstonePurge({ kind: 'run_erased', runId: runA });
  assert.deepEqual(purgeA.purgedScopes, [scopeA]);
  assert.deepEqual(purgeA.freedBaseImages, []);
  assert.equal(offline.hasSharedBaseImage('img_shared'), true);

  // Late async saveDraft for erased run_A MUST be rejected_tombstoned
  const late = await offline.saveDraft({
    scopeKey: scopeA,
    draft: { late: true },
    sharedBaseImageId: 'img_shared',
    meta: { runId: runA, learnerOpaqueId: opqL, originErasureSeq: 1 },
  });
  assert.equal(late.status, 'rejected_tombstoned');

  // Legacy migration: unattributed key quarantined, tombstoned run_A skipped (NO resurrection!)
  const mig = await offline.migrateFromLegacyEntries([
    { key: 'legacy_unknown', record: { draft: { orphan: true } } },
    {
      key: 'legacy_runA',
      record: { scopeKey: scopeA, draft: { resurrected: true }, meta: { runId: runA, learnerOpaqueId: opqL, originErasureSeq: 1 } },
    },
  ]);
  assert.equal(offline.isLegacyWritesFrozen(), true);
  assert.deepEqual(mig.quarantinedKeys, ['legacy_unknown']);
  assert.deepEqual(mig.skippedTombstonedScopes, [scopeA]);
  assert.equal(await offline.loadDraft(scopeA), undefined);

  // Erasing run_B drops refcount 1 -> 0 and frees shared base image
  const purgeB = await offline.applyTombstonePurge({ kind: 'run_erased', runId: runB });
  assert.deepEqual(purgeB.freedBaseImages, ['img_shared']);
  assert.equal(offline.hasSharedBaseImage('img_shared'), false);
});

test('W-13 & V-18: HtmlSandboxController enforces inert focus isolation, strict CSP, source binding, 3-message whitelist & coordinate clamping', () => {
  assert.match(SANDBOX_STRICT_CSP, /connect-src 'none'/);
  assert.doesNotMatch(SANDBOX_STRICT_CSP, /allow-same-origin/);

  const iframeWin = { id: 'iframe_1' };
  const ctrl = new HtmlSandboxController({ expectedSource: iframeWin, bounds: { width: 400, height: 300 } });

  const annState = ctrl.setAnnotationOverlayActive(true);
  assert.equal(annState.iframePointerEvents, 'none');
  assert.equal(annState.iframeInert, true);

  // Untrusted source rejected
  assert.equal(ctrl.handlePostMessage({ source: { id: 'evil' }, data: { kind: 'sandbox:ready' } }).accepted, false);

  // 4th non-whitelisted message rejected
  assert.equal(ctrl.handlePostMessage({ source: iframeWin, data: { kind: 'sandbox:pointer_negotiate' } }).accepted, false);

  // Out-of-bounds coordinates clamped by host
  const okMsg = ctrl.handlePostMessage({
    source: iframeWin,
    data: { kind: 'sandbox:telemetry', point: { x: 999, y: -50 } },
  });
  assert.equal(okMsg.accepted, true);
  assert.deepEqual(okMsg.clampedPoint, { x: 400, y: 0 });
});
