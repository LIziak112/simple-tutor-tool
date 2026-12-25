import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { listen, restoreWithAuthority } from '../../apps/server/v22/server.mjs';
import {
  computeLegacyOwnerKeyHash,
  cutoverLegacyAuthority,
  openStores,
} from '../../packages/authority-store/v22/storage.mjs';
import { install, linkEdge, lock, save } from '../../packages/ownclass-l2/kernel.mjs';
import { connect } from '../../packages/ownclass-l3/flow.mjs';
import { classifyRetrievalContext } from '../../packages/ownclass-l4/classifier.mjs';
import { attachProjections } from '../../packages/ownclass-l4/projections.mjs';

test('4A-1 Pure Retrieval-Context Classifier: distinguishes assisted, warm follow-up, independent practice, and cold transfer', () => {
  assert.deepEqual(
    classifyRetrievalContext({ occurredAtMs: 100_000, exposureWatermark: 2, aiLevel: 0 }),
    { context: 'assisted', clearsGap: false, reason: 'aid_or_answer_exposed_in_run' },
  );
  assert.deepEqual(
    classifyRetrievalContext({ occurredAtMs: 100_000, containerKind: 'inline_lecture' }),
    { context: 'warm_follow_up', clearsGap: false, reason: 'inline_lecture_immediate_drill' },
  );
  assert.deepEqual(
    classifyRetrievalContext({ occurredAtMs: 100_000, lastContactAtMs: 50_000 }),
    { context: 'warm_follow_up', clearsGap: false, reason: 'within_warm_recency_window' },
  );
  assert.deepEqual(
    classifyRetrievalContext({ occurredAtMs: 10_000_000, lastContactAtMs: 100_000 }),
    { context: 'independent_practice', clearsGap: true, reason: 'unassisted_independent_construction' },
  );
  assert.deepEqual(
    classifyRetrievalContext({ occurredAtMs: 100_000_000, lastContactAtMs: 100_000 }),
    { context: 'cold_transfer', clearsGap: true, reason: 'unassisted_cross_cycle_cold_transfer' },
  );
});

test('Domain 5 Pre-Write Legacy authority.db Compatibility, Cutover Upgrade & NUL-Delimited Tombstone Index', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-v22-legacy-auth-'));
  try {
    // 1) Simulate a live V3 authority.db (application_id = 0, binary CHECK ('run','subject'), plus host_memo_client_keys)
    const authPath = path.join(dir, 'authority.db');
    const legacyDb = new DatabaseSync(authPath);
    legacyDb.exec(`
      CREATE TABLE erasure_ledger (
        erasure_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        erase_op_id TEXT UNIQUE NOT NULL,
        namespace_id TEXT NOT NULL,
        scope_kind TEXT NOT NULL CHECK (scope_kind IN ('run', 'subject')),
        run_id TEXT,
        learner_opaque_id TEXT,
        erased_through_seq INTEGER,
        required_participants_json TEXT NOT NULL,
        accepted_at_ms INTEGER NOT NULL
      );
      INSERT INTO erasure_ledger(erase_op_id, namespace_id, scope_kind, learner_opaque_id, erased_through_seq, required_participants_json, accepted_at_ms)
      VALUES ('op-v3-1', 'cls1', 'subject', 'legacy-stu-shadow', 50, '["workspace"]', 1700000000000);
      CREATE TABLE host_memo_client_keys (
        namespace_id TEXT NOT NULL,
        owner_account_id TEXT NOT NULL,
        client_memo_key TEXT NOT NULL,
        memo_id TEXT,
        state TEXT NOT NULL
      );
      INSERT INTO host_memo_client_keys VALUES ('cls1', 'acc1', 'ck1', 'memo-deleted-1', 'deleted');
      INSERT INTO host_memo_client_keys VALUES ('cls1', 'acc1', 'ck2', 'memo-alive-1', 'active');
    `);
    legacyDb.close();

    // Default openStores fails closed with LEGACY_READ_ONLY
    assert.throws(() => openStores(dir), { code: 'LEGACY_READ_ONLY' });

    // Pre-write read-only check mode reads legacy erasures & memo tombstones WITHOUT mutating application_id or schema
    const preWrite = openStores(dir, { allowLegacyReadOnly: true });
    assert.equal(preWrite.legacyReadOnly, true);
    assert.equal(preWrite.store.listAllErasures().length, 1);
    assert.equal(preWrite.store.listLegacyMemoTombstones().length, 1);
    assert.equal(preWrite.store.listLegacyMemoTombstones()[0].memo_id, 'memo-deleted-1');
    assert.throws(
      () => preWrite.store.append({ namespaceId: 'cls1', eraseOpId: 'op-block', scope: { kind: 'entity', entityId: 'e1' } }),
      { code: 'LEGACY_READ_ONLY' },
    );
    preWrite.close();

    const checkAppId = new DatabaseSync(authPath, { readOnly: true });
    assert.equal(checkAppId.prepare('PRAGMA application_id').get().application_id, 0);
    checkAppId.close();

    // Upon cutover to new writes, cutoverLegacyAuthority preserves watermark and enables 4-scope erasures + NUL tombstone index
    cutoverLegacyAuthority(authPath);
    const active = openStores(dir);
    assert.equal(active.legacyReadOnly, false);
    assert.equal(active.store.listAllErasures().length, 1);
    assert.equal(active.store.listAllErasures()[0].erasureSeq, 1);
    active.store.append({ namespaceId: 'cls1', eraseOpId: 'op-v22-2', scope: { kind: 'entity', entityId: 'memo-2' } });
    active.store.bindTombstoneKey('cls1', 'cls1', 'legacy-stu-shadow', 'merged-principal-uuid');

    install(active.workspace);
    save(active.workspace, 'cls1', 'memo-deleted-1', { type: 'memo', stemMd: 'Should be purged by memo tombstone' });
    save(active.workspace, 'cls1', 'memo-2', { type: 'memo', stemMd: 'Should be purged by entity scope' });
    save(active.workspace, 'cls1', 'memo-alive-1', { type: 'memo', stemMd: 'Alive memo' });
    const core = connect(active.workspace);
    save(active.workspace, 'cls1', 'q1', { type: 'choice', stemMd: 'Q', options: ['A', 'B'], answers: { kind: 'choice', index: 0 } });
    lock(active.workspace, 'cls1', 'q1', 'cls1', 'lock1', [10000]);
    core.create({ space: 'cls1', id: 't1', role: 'teacher' }, 'run-merged', 'merged-principal-uuid', 'lock1', 'q1', ['auto']);
    active.close();

    // Replay wipes memo-deleted-1, memo-2, AND run-merged via NUL-delimited sha256('cls1\0legacy-stu-shadow') tombstone index!
    assert.equal(computeLegacyOwnerKeyHash('cls1', 'legacy-stu-shadow').length, 64);
    restoreWithAuthority(dir);

    const verifyStores = openStores(dir);
    const survivingEntities = verifyStores.workspace.prepare('SELECT id FROM entities ORDER BY id').pluck().all();
    assert.deepEqual(survivingEntities, ['memo-alive-1', 'q1']);
    const survivingRuns = verifyStores.workspace.prepare('SELECT id FROM oc_runs').pluck().all();
    assert.deepEqual(survivingRuns, []);
    verifyStores.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('L3-L4 End-to-End Business Projections (4.1 / 4.2 / 4.5), Draft answered_once/NULL change_count, Passwordless Students, MCP Bearer & SameSite=Lax Cookie Isolation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-v22-l3l4-'));
  const svc = await listen(dir, { trustProxy: true });
  try {
    const { workspace: db } = svc.stores;
    const { core, projections } = svc;

    // 1) Enroll teacher, passwordless class-link student, and issue MCP token
    await svc.enroll('teacher-1', 'classA', 'teacher', 'global-teacher-pw', 'space-teacher-pw');
    await svc.enrollPasswordlessStudent('stu-link-1', 'classA', 'invite-token-classA-stu1');
    await svc.issueMcpToken('teacher-1', 'classA', 'mcp-secret-token-teacher-12345');

    const post = async (route, body, headers = {}) =>
      fetch(`${svc.url}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https', ...headers },
        body: JSON.stringify(body),
      });

    // Verify SameSite=Lax + __Host-ownclass_v22_sid + zero interference with :443 tutor_session / tutor_student_session
    const stuLogin = await post(
      '/session',
      { space: 'classA', id: 'stu-link-1', linkToken: 'invite-token-classA-stu1' },
      { cookie: 'tutor_session=v2prod; tutor_student_session=v2stu' },
    );
    assert.equal(stuLogin.status, 200);
    const stuSetCookie = stuLogin.headers.get('set-cookie');
    assert.match(stuSetCookie, /^__Host-ownclass_v22_sid=/);
    assert.match(stuSetCookie, /SameSite=Lax/);
    assert.match(stuSetCookie, /Secure/);
    assert.doesNotMatch(stuSetCookie, /tutor_session|Domain=/);
    const stuCookie = stuSetCookie.split(';')[0];

    const tchLogin = await post('/session', {
      space: 'classA',
      id: 'teacher-1',
      password: 'global-teacher-pw',
      credential: 'space-teacher-pw',
    });
    assert.equal(tchLogin.status, 200);
    const tchCookie = tchLogin.headers.get('set-cookie').split(';')[0];

    // MCP Bearer token works without browser session cookie, and rejects invalid bearer token
    save(db, 'classA', 'concept-linear', { type: 'lecture', title: 'Linear Concept', stemMd: 'Equation balance principle' });
    save(db, 'classA', 'q-eq', {
      type: 'fill',
      stemMd: 'Solve 2x = 6: [[3]]',
      answers: { kind: 'fill', blanks: [['3']] },
      analysisMd: 'Divide both sides by 2 to get x = 3.',
    });
    linkEdge(db, 'classA', 'q-eq', 'concept-linear', 'Assesses');

    const mcpOk = await post('/mcp', { q: 'Equation' }, { authorization: 'Bearer mcp-secret-token-teacher-12345' });
    assert.equal(mcpOk.status, 200);
    assert.deepEqual(await mcpOk.json(), ['concept-linear']);

    const mcpBad = await post('/mcp', { q: 'Equation' }, { authorization: 'Bearer wrong-token-0000000000' });
    assert.equal(mcpBad.status, 401);

    // 2) Module 4.1 Course Catalog Tree with scheduled publishAtMs filtering
    save(db, 'classA', 'course-alg', {
      type: 'course',
      title: 'Algebra I',
      stemMd: 'Algebra curriculum',
      manifest: {
        items: [
          { id: 'ch-1', parentId: null, order: 1 },
          { id: 'lesson-now', parentId: 'ch-1', entityId: 'concept-linear', order: 1, publishAtMs: 1_000 },
          { id: 'lesson-future', parentId: 'ch-1', entityId: 'q-eq', order: 2, publishAtMs: 9_000_000_000_000 },
        ],
      },
    });

    const stuCatalog = await (await post('/course/catalog', { course: 'course-alg', nowMs: 5_000 }, { cookie: stuCookie })).json();
    assert.equal(stuCatalog.tree[0].children.length, 1);
    assert.equal(stuCatalog.tree[0].children[0].id, 'lesson-now');

    const tchCatalog = await (await post('/course/catalog', { course: 'course-alg', nowMs: 5_000 }, { cookie: tchCookie })).json();
    assert.equal(tchCatalog.tree[0].children.length, 2);

    // 3) Dual-layer Cohort + Participant Run + Draft answered_once & nullable change_count invariants
    const tchActor = { space: 'classA', id: 'teacher-1', role: 'teacher' };
    const stuActor = { space: 'classA', id: 'stu-link-1', role: 'student' };
    lock(db, 'classA', 'q-eq', 'classA', 'lock-eq-1', [6000, 4000]);
    core.createCohort(tchActor, 'cohort-1', 'lock-eq-1', 'q-eq', { containerKind: 'assignment' });
    core.create(tchActor, 'run-1', 'stu-link-1', 'lock-eq-1', 'q-eq', ['auto', 'manual'], { cohortId: 'cohort-1' });

    // Seed slot 0 with migrated answered_once=0, change_count=0; slot 1 with legacy change_count=NULL, answered_once=1
    core.seedDraftMeta(tchActor, 'run-1', 0, { answeredOnce: 0, changeCount: 0, studentFlag: 'unsure', activeSec: 15 });
    core.seedDraftMeta(tchActor, 'run-1', 1, { answeredOnce: 1, changeCount: null, studentFlag: null, activeSec: 20, lastAnswerText: 'old' });

    await post('/write', { run: 'run-1', nonce: 'n1', command: { type: 'begin' } }, { cookie: stuCookie });

    // First answer on answered_once=0 sets answeredOnce=1 and keeps changeCount=0!
    const p1 = await (
      await post(
        '/draft/progress',
        { run: 'run-1', slot: 0, answerText: 'x=2', studentFlag: 'unsure', activeDeltaSec: 10 },
        { cookie: stuCookie },
      )
    ).json();
    assert.deepEqual(p1, { answeredOnce: 1, changeCount: 0, studentFlag: 'unsure', activeSec: 25 });

    // Subsequent distinct answer on answered_once=1 increments changeCount to 1!
    const p2 = await (
      await post(
        '/draft/progress',
        { run: 'run-1', slot: 0, answerText: 'x=3', studentFlag: 'unsure', activeDeltaSec: 5 },
        { cookie: stuCookie },
      )
    ).json();
    assert.deepEqual(p2, { answeredOnce: 1, changeCount: 1, studentFlag: 'unsure', activeSec: 30 });

    // Legacy slot 1 with change_count=NULL stays null on edits (never coerced to 0)!
    const pLegacy = await (
      await post(
        '/draft/progress',
        { run: 'run-1', slot: 1, answerText: 'new-step', studentFlag: null, activeDeltaSec: 5 },
        { cookie: stuCookie },
      )
    ).json();
    assert.equal(pLegacy.changeCount, null);

    // 单独封存原有草稿或提示，未交付的两槽都不能产生评分。回滚后再走真实交付流程。
    function rejectUnanswered(run, bp) {
      db.exec('SAVEPOINT unanswered');
      try {
        const closed = core.write(stuActor, run, 'empty-seal', { type: 'seal' });
        assert.equal(closed.phase, 'SUBMITTED_FROZEN');
        const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
        const before = changes();
        for (const i of [0, 1]) {
          assert.throws(() => core.write(tchActor, run, 'empty-grade-' + i, { type: 'grade', i, epoch: 0, bp }),
            /INVALID_OR_DENIED/);
          assert.equal(changes(), before);
        }
        assert.deepEqual(db.prepare('SELECT * FROM oc_marks WHERE run=?').all(run), []);
      } finally {
        db.exec('ROLLBACK TO unanswered; RELEASE unanswered');
      }
      assert.equal(core.inspect(tchActor, run).phase, 'IN_PROGRESS');
    }
    rejectUnanswered('run-1', 5000);
    for (const [i, answer] of ['x=3', 'new-step'].entries()) {
      const sent = await post('/write', {
        run: 'run-1', nonce: 'answer-' + i, command: { type: 'attempt', i, answer },
      }, { cookie: stuCookie });
      assert.equal(sent.status, 200);
      assert.equal((await sent.json()).phase, 'IN_PROGRESS');
    }

    // 4) Module 4.5 Interaction View before release hides analysisMd & unreleased scores
    await post('/write', { run: 'run-1', nonce: 'n2', command: { type: 'seal' } }, { cookie: stuCookie });
    await post('/write', { run: 'run-1', nonce: 'n3', command: { type: 'grade', i: 0, epoch: 0, bp: 5000 } }, { cookie: tchCookie });
    await post('/write', { run: 'run-1', nonce: 'n4', command: { type: 'grade', i: 1, epoch: 0, bp: 5000 } }, { cookie: tchCookie });
    assert.deepEqual(core.inspect(tchActor, 'run-1').slots.map(slot => slot.bp), [5000, 5000]);

    const preReleaseView = await (await post('/view/interaction', { run: 'run-1' }, { cookie: stuCookie })).json();
    assert.equal(preReleaseView.effectiveReleased, false);
    assert.equal(preReleaseView.score, undefined);
    assert.equal(JSON.stringify(preReleaseView.question).includes('Divide both sides'), false);

    // Unreleased score MUST NOT appear in 4.2 Mistake Gaps!
    const preReleaseGaps = await (await post('/facets/gaps', { includeCleared: true }, { cookie: stuCookie })).json();
    assert.deepEqual(preReleaseGaps, []);

    // Roster (4.1) shows awaitingRelease = 1 to teacher
    const rosterBefore = await (await post('/cohort/roster', { cohort: 'cohort-1' }, { cookie: tchCookie })).json();
    assert.equal(rosterBefore.counts.awaitingRelease, 1);

    // 5) Cohort Release -> triggers 4.2 Mistake Gap exposure on BOTH q-eq AND ancestor concept-linear with Why Trace!
    core.publishCohort(tchActor, 'cohort-1', 'pub-1');
    const postReleaseView = await (await post('/view/interaction', { run: 'run-1' }, { cookie: stuCookie })).json();
    assert.equal(postReleaseView.effectiveReleased, true);
    assert.equal(postReleaseView.score, 5000);
    assert.equal(JSON.stringify(postReleaseView.question).includes('Divide both sides'), true);

    const openGaps = await (await post('/facets/gaps', { includeCleared: false }, { cookie: stuCookie })).json();
    assert.deepEqual(
      openGaps.map((g) => [g.targetKey, g.status]),
      [
        ['concept-linear', 'open_gap'],
        ['q-eq', 'open_gap'],
      ],
    );
    assert.equal(openGaps[0].whyTrace[0].type, 'gap_exposed');

    // Verify (watermark, dirty_facet_keys) Outbox populated
    const outbox1 = projections.readFacetOutbox(stuActor);
    assert.ok(outbox1.length >= 1);
    assert.deepEqual(outbox1[0].dirtyFacetKeys, ['concept-linear', 'q-eq']);

    // 6) Errata withdrawal while consumer is paused: readMistakeGaps fails closed (zero stale leak, zero DB writes!)
    core.pause(true);
    await post('/write', { run: 'run-1', nonce: 'n5', command: { type: 'errata', i: 0 } }, { cookie: tchCookie });
    const changesBefore = db.prepare('SELECT total_changes() AS n').get().n;
    const pausedGapRes = await post('/facets/gaps', { includeCleared: true }, { cookie: stuCookie });
    assert.equal(pausedGapRes.status, 403);
    assert.equal(db.prepare('SELECT total_changes() AS n').get().n, changesBefore);

    // Drain after withdrawal removes retracted run-1 -> no active gap!
    core.pause(false);
    core.drain();
    const retractedGaps = await (await post('/facets/gaps', { includeCleared: false }, { cookie: stuCookie })).json();
    assert.deepEqual(retractedGaps, []);

    // Re-grade epoch 1 to 5000 -> re-releases run-1 and re-exposes open_gap
    await post('/write', { run: 'run-1', nonce: 'n6', command: { type: 'grade', i: 0, epoch: 1, bp: 5000 } }, { cookie: tchCookie });
    assert.equal((await (await post('/facets/gaps', { includeCleared: false }, { cookie: stuCookie })).json()).length, 2);

    // 7) Assisted pass (hint used -> exposure=2) transitions open_gap -> assisted_fragile (does NOT clear gap!)
    core.create(tchActor, 'run-2', 'stu-link-1', 'lock-eq-1', 'q-eq', ['auto', 'manual']);
    core.write(stuActor, 'run-2', 'r2-1', { type: 'begin' });
    core.write(stuActor, 'run-2', 'r2-2', { type: 'hint' });
    rejectUnanswered('run-2', 10000);
    core.write(stuActor, 'run-2', 'r2-answer-0', { type: 'attempt', i: 0, answer: '3' });
    core.write(stuActor, 'run-2', 'r2-answer-1', { type: 'attempt', i: 1, answer: '两边同时除以 2' });
    core.write(stuActor, 'run-2', 'r2-3', { type: 'seal' });
    core.write(tchActor, 'run-2', 'r2-4', { type: 'grade', i: 0, epoch: 0, bp: 10000 });
    core.write(tchActor, 'run-2', 'r2-5', { type: 'grade', i: 1, epoch: 0, bp: 10000 });
    assert.deepEqual(core.inspect(tchActor, 'run-2').slots.map(slot => slot.bp), [10000, 10000]);
    core.write(tchActor, 'run-2', 'r2-6', { type: 'publish' });

    const fragileGaps = await (await post('/facets/gaps', { includeCleared: false }, { cookie: stuCookie })).json();
    assert.deepEqual(
      fragileGaps.map((g) => [g.targetKey, g.status]),
      [
        ['concept-linear', 'assisted_fragile'],
        ['q-eq', 'assisted_fragile'],
      ],
    );

    // 8) Learner Calibrate (`shelved` and `reactivate`) + Learning Pack ZIP export
    await post(
      '/calibrate',
      { targetKey: 'q-eq', action: 'shelved', targetEventSeq: null, occurredAtMs: Date.now() + 1000 },
      { cookie: stuCookie },
    );
    const afterShelve = await (await post('/facets/gaps', { includeCleared: false }, { cookie: stuCookie })).json();
    assert.deepEqual(afterShelve.map((g) => g.targetKey), ['concept-linear']);

    const packRes = await post('/pack/export', { course: 'course-alg', cohort: 'cohort-1' }, { cookie: tchCookie });
    assert.equal(packRes.status, 200);
    const zipBuf = Buffer.from(await packRes.arrayBuffer());
    const entriesList = execFileSync(
      'python3',
      ['-c', 'import zipfile,sys,io,json;z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()));print(json.dumps(sorted(z.namelist())))'],
      { input: zipBuf },
    ).toString();
    assert.deepEqual(JSON.parse(entriesList), ['catalog.json', 'roster.json']);
  } finally {
    await svc.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
