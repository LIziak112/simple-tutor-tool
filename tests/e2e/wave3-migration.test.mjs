import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { gunzipSync, gzipSync, inflateRawSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { computeJcsDigest } from '@learning-kernel/core';
import { lintDocument } from '@tutor/md-dsl';
import { ensureStageCSchema } from '../../apps/server/dist/host-stagec-kv.js';
import { planLegacyAssignmentIds } from '../../scripts/migrate-v2-legacy-codecs.mjs';
import { assertSeparateMigrationDirectories } from '../../scripts/migrate-v2-to-v3.mjs';
import { createV3TestServer } from '../harness/in-process-v3-server.mjs';
import {
  WAVE3_COURSE_ID as courseId,
  WAVE3_GROUP_SOURCE as groupSource,
  WAVE3_IMAGE as image,
  WAVE3_LATER_STROKE as later,
  WAVE3_NOW as now,
  WAVE3_OTHER_GROUP as otherGroup,
  WAVE3_OTHER_ID as otherId,
  WAVE3_PASSWORD as password,
  WAVE3_QUESTIONS as questions,
  WAVE3_STARTED as started,
  WAVE3_STROKE as stroke,
  WAVE3_STUDENT_ID as studentId,
  WAVE3_SUBMITTED as submitted,
  WAVE3_TEACHER_ID as teacherId,
  WAVE3_TEXT_OF_MATERIAL as textOfMaterial,
  WAVE3_UNIT_ID as unitId,
  makeTestPng as png,
  prepareMigratedWorkspace,
  seedWave3LegacySource as sourceFixture,
  sha256Digest as digest,
  wave3Annotation as annotation,
  wave3Note as note,
  wave3OldId as oldId,
  wave3ResponseId as responseId,
} from '../harness/legacy-migration-fixture.mjs';

async function fixture(t, modifySource, { subprocess = false } = {}) {
  const ws = await prepareMigratedWorkspace({
    prefix: 'ownclass-wave3-',
    templateKey: 'wave3-default',
    inProcess: true,
    seedSource: (src) => sourceFixture(src),
    mutateSource: modifySource ?? null,
  });
  const srv = createV3TestServer({
    initialDataDir: ws.target,
    subprocess,
    clock: { nowIso: () => now, monotonicMs: () => Date.parse(now) },
    accounts: [
      { role: 'student', portal: 'student', loginPath: '/api/auth/student-link-login', body: { loginToken: 'wave3-synthetic-student' } },
      { role: 'other', portal: 'student', loginPath: '/api/auth/student-link-login', body: { loginToken: 'wave3-synthetic-other' } },
      { role: 'teacher', portal: 'teacher', loginPath: '/api/public/teacher/login', body: { loginName: 'wave3_teacher', password } },
    ],
  });
  t.after(async () => {
    try {
      await srv.stop();
    } finally {
      ws.cleanup();
    }
  });
  await srv.restart();

  const { student, teacher, http, fetch: srvFetch, restart, stop, origin } = srv;
  const record = async (n, user = 'student') => {
    const { records } = await http(user, '/api/student/records');
    const found = records.find((r) => r.assignmentId === oldId(n));
    assert.ok(found, `record ${n} for ${user}`);
    return found;
  };
  const boot = (runId) => student(`/api/kernel/runs/${runId}/bootstrap`);
  const view = (runId) => student(`/api/kernel/runs/${runId}/view`);
  const detail = (rowItem) => teacher(`/api/teacher/attempts/${rowItem.attemptId}`);

  return {
    report: ws.report,
    result: ws.result,
    student,
    teacher,
    http,
    record,
    boot,
    view,
    detail,
    restart,
    repeat: ws.repeat,
    stop,
    target: ws.target,
    offline: ws.offline,
    verifyTarget: ws.verifyTarget,
    origin,
    fetch: srvFetch,
  };
}

function findQuestion(boot, id) {
  const item = boot.publicItems.find((i) => i.publicPayload?.id === id && i.kind.startsWith('ownclass.question.'));
  const nodes = boot.spec.nodes.filter((n) => n.slots.some((s) => s.itemRef?.itemId === item?.itemId && s.itemRef?.version === item?.version));
  assert.equal(nodes.length, 1, id);
  return nodes[0];
}
const row = (detail, id) => detail.questions.find((q) => q.publicQuestion?.id === id);

test('W3-201 source annotation is attached to the authorized frozen node', async t => {
  const f = await fixture(t);
  const { runId } = await f.record(1);
  const boot = await f.boot(runId);
  const node = findQuestion(boot, 'q1');
  const url = `/api/v3/annotations/${runId}/${node.nodeId}`;
  const data = await f.student(url);
  assert.equal(data.revision, 1);
  assert.deepEqual(data.draft.strokes, [stroke]);
  assert.equal(data.historical.access, 'editable');
  assert.equal(data.historical.phase, 'scratch');
  assert.equal(data.historical.layout.renderProfile, 'whole-question-v1');
  assert.equal(data.historical.sourceResponseId, responseId(1, 1));
  assert.equal(data.historical.bodySha256, digest(Buffer.from(JSON.stringify(annotation()))));
  assert.deepEqual(Buffer.from(data.historical.base.pngBase64, 'base64'), image);
  assert.equal((await f.view(runId)).nodes[node.nodeId].attempts.length, 0);
  const withoutLayout = findQuestion(boot, 'q2');
  const archiveUrl = `/api/v3/annotations/${runId}/${withoutLayout.nodeId}`;
  assert.equal((await f.student(archiveUrl)).historical.access, 'view_only');
  await f.student(archiveUrl, { expectedRevision: 1, mutationId: 'cannot_write', draft: annotation([later]) }, { status: 409 });
  const sealed = await f.record(2);
  const sealedNode = findQuestion(await f.boot(sealed.runId), 'q1');
  const sealedUrl = `/api/v3/annotations/${sealed.runId}/${sealedNode.nodeId}`;
  assert.equal((await f.student(sealedUrl)).historical.sealedAt, submitted);
  await f.student(sealedUrl, { expectedRevision: 1, mutationId: 'cannot_write', draft: annotation([later]) }, { status: 409 });
  const saved = await f.student(url, { expectedRevision: 1, mutationId: 'update_annotation', draft: annotation([later]) });
  assert.equal(saved.newRevision, 2);
  const changed = await f.student(url);
  assert.deepEqual(changed.draft.strokes, [later]);
  assert.deepEqual(changed.historical.document.strokes, [stroke]);
  await f.http('other', url, undefined, { status: 403 });
  await f.restart(await f.repeat());
  const repeated = await f.record(1);
  const repeatedNode = findQuestion(await f.boot(repeated.runId), 'q1');
  assert.deepEqual((await f.student(`/api/v3/annotations/${repeated.runId}/${repeatedNode.nodeId}`)).draft.strokes, [stroke]);
});

test('W3-219 sealed scratch uses the submitted version and exposes distinct evidence states', async t => {
  const f = await fixture(t);
  const record = await f.record(2);
  const detail = await f.detail(record);
  assert.deepEqual(detail.questions.map(q => q.hasScratch), [true, false, false, false]);
  assert.deepEqual(detail.questions.map(q => q.scratchEvidence.state), ['frozen', 'none', 'missing', 'legacy_unverified']);
  const q = detail.questions[0];
  assert.equal(q.scratchEvidence.revision, 1);
  assert.deepEqual(q.scratchEvidence.document, note([stroke]));
  const own = `/api/student/attempts/${record.attemptId}/context`;
  const result = await f.student(own);
  assert.deepEqual(result.questionFacts[0].scratchEvidence, q.scratchEvidence);
  await f.http('other', own, undefined, { status: 404 });
  await f.restart();
  assert.deepEqual((await f.student(own)).questionFacts[0].scratchEvidence, q.scratchEvidence);
});

test('W3-220 teacher and learner can read frozen handwriting alongside its scalar', async t => {
  const f = await fixture(t);
  const record = await f.record(2);
  const q = row(await f.detail(record), 'q1');
  assert.deepEqual(q.answer, { kind: 'final', finalAnswer: '4' });
  assert.equal(q.ink?.hasStrokes, true);
  assert.deepEqual([q.ink.width, q.ink.height], [600, 400]);
  assert.equal(q.inkState, 'frozen');
  const read = await f.teacher(q.ink.documentUrl);
  assert.deepEqual(read.representation.strokes, [stroke]);
  assert.deepEqual(await f.teacher(q.ink.pngUrl, undefined, { raw: true }), image);
  const result = await f.student(`/api/student/attempts/${record.attemptId}/context`);
  assert.deepEqual(await f.student(result.questionFacts[0].ink.pngUrl, undefined, { raw: true }), image);
  await f.http('other', q.ink.documentUrl, undefined, { status: 403 });
  assert.equal(row(await f.detail(record), 'q2').ink, null);
  await f.restart();
  assert.deepEqual((await f.student(q.ink.documentUrl)).representation.strokes, [stroke]);
});

test('W3-221 legacy focus seconds distinguish measured time, measured zero and unknown', async t => {
  const f = await fixture(t);
  for (const [n, activeSec] of [[2, 37], [3, 0], [1, null]]) {
    const card = await f.detail(await f.record(n));
    assert.equal(card.activeSec, activeSec);
    assert.equal(row(card, 'q1').activeSec, activeSec);
    assert.equal(row(card, 'q2').activeSec, null);
    assert.deepEqual(card.time, { metric: 'legacy_focus', version: null, activeSec });
  }
});

test('W3-222 and W3-223 read edit count and unsure independently of published work', async t => {
  const f = await fixture(t);
  for (const [n, changeCount, studentFlag] of [[2, 4, 'unsure'], [3, 0, null], [1, null, null]]) {
    const record = await f.record(n);
    const detail = await f.detail(record);
    const question = row(detail, 'q1');
    assert.equal(question.changeCount, changeCount);
    assert.equal(question.studentFlag, studentFlag);
    assert.equal(row(detail, 'q2').changeCount, null);
    const student = await f.student(`/api/student/attempts/${record.attemptId}/context`);
    assert.deepEqual([student.questionFacts[0].changeCount, student.questionFacts[0].studentFlag], [changeCount, studentFlag]);
    const node = findQuestion(await f.boot(record.runId), 'q1');
    const deliveries = (await f.view(record.runId)).nodes[node.nodeId].attempts.flatMap(a => a.deliveries);
    assert.equal(deliveries.length, n === 1 ? 0 : 1);
  }
});

test('W3-207 migrated teacher source round trips material and ordered groups', async t => {
  const f = await fixture(t);
  const published = await f.teacher(`/api/teacher/library/units/${unitId}/publish`, {});
  assert.ok(published.filename);
  const { markdown } = await f.teacher('/api/teacher/shared/preview', { filename: published.filename });

  assert.equal(markdown.split(textOfMaterial).length, 2);
  assert.ok(markdown.includes(groupSource));
  assert.ok(markdown.includes(otherGroup));
  const inspect = source => {
    const { parsed, issues } = lintDocument(source);
    assert.deepEqual(issues.filter(item => item.level === 'error'), []);
    assert.deepEqual(parsed.materials.map(m => m.id), ['books']);
    assert.deepEqual(parsed.groups.map(g => [g.title, g.questionIds]), [['第一组', ['q1', 'q2']], ['第二组', ['q3']]]);
    assert.deepEqual(parsed.units[0].questions.find(q => q.id === 'q3').materialRefs.map(ref => ref.material), ['books']);
    assert.equal(parsed.units[0].questions.find(q => q.id === 'q4').materialRefs, undefined);
  };
  inspect(markdown);
  const edited = markdown.replace('第二段原文。', '重新发布第二段。');
  const native = await f.teacher('/api/teacher/import/commit', { markdown: edited });
  const republished = await f.teacher(`/api/teacher/library/units/${native.unitId}/publish`, {});
  const reread = await f.teacher('/api/teacher/shared/preview', { filename: republished.filename });
  assert.match(reread.markdown, /重新发布第二段/);
  inspect(reread.markdown);
});

test('W3-209 migration maps both memo identities or keeps the text without a target', async t => {
  const f = await fixture(t);
  const record = await f.record(2);
  const question = row(await f.detail(record), 'q2');
  const verify = async () => {
    const { memos } = await f.student('/api/student/memos');
    assert.equal(memos.length, 4);
    const located = memos.find(m => m.id === oldId(901));
    const noTarget = memos.filter(m => m.id !== located.id);
    assert.equal(located.anchor.attemptId, record.attemptId);
    assert.equal(located.context.session.attemptId, record.attemptId);
    assert.equal(located.context.session.questionRevisionId, question.publicQuestion.questionRevisionId);
    assert.equal(located.context.session.questionNo, 2);
    assert.deepEqual(noTarget.map(m => m.text).sort(), ['他人的来源', '无锚正文', '来源缺失'].sort());
    assert.ok(noTarget.every(m => m.anchor.kind === 'none' && m.context?.session == null));
    assert.equal(located.sourceUnavailable, undefined);
    assert.equal(memos.find(m => m.id === oldId(902)).sourceUnavailable, undefined);
    for (const id of [oldId(903), oldId(904)]) {
      const unavailable = memos.find(m => m.id === id);
      assert.equal(unavailable.sourceUnavailable, true);
      assert.equal(unavailable.context, null);
      for (const route of ['source-target', 'source-question']) {
        assert.deepEqual(await f.student('/api/student/memos/' + id + '/' + route), { kind: 'unavailable' });
      }
    }
  };
  await verify();
  await f.restart(await f.repeat());
  await verify();
});

test('W3-210 source resolver requires ownership and authorization of the exact target', async t => {
  const f = await fixture(t);
  const record = await f.record(2);
  const endpoint = id => `/api/student/memos/${id}/source-target`;
  const sourceQuestion = id => `/api/student/memos/${id}/source-question`;
  assert.equal((await f.student(`/api/student/attempts/${record.attemptId}/context`)).attemptId, record.attemptId);
  const expected = { kind: 'attempt', attemptId: record.attemptId, questionId: 'q2', replaced: false };
  assert.deepEqual(await f.student(endpoint(oldId(901))), expected);
  const frozen = await f.student(sourceQuestion(oldId(901)));
  const q2 = row(await f.detail(record), 'q2');
  assert.deepEqual([frozen.kind, frozen.attemptPath, frozen.questionNo, frozen.questionCount],
    ['question', `/s/attempts/${record.attemptId}`, 2, 4]);
  assert.deepEqual(frozen.question, q2.publicQuestion);
  assert.deepEqual(frozen.answer, q2.answer);
  assert.deepEqual(await f.student(endpoint(oldId(902))), { kind: 'unavailable' });
  assert.deepEqual(await f.student(sourceQuestion(oldId(902))), { kind: 'unavailable' });
  assert.deepEqual(await f.student(endpoint(oldId(904))), { kind: 'unavailable' });
  await f.http('other', endpoint(oldId(901)), undefined, { status: 404 });
  await f.http('other', sourceQuestion(oldId(901)), undefined, { status: 404 });
  const own = await f.student('/api/student/memos', { clientId: oldId(911), text: '原生来源',
    anchor: { kind: 'question', attemptId: record.attemptId, questionId: 'q2', label: '原生记录' } }, { status: 201 });
  assert.deepEqual(await f.student(endpoint(own.id)), expected);
  const draft = await f.record(1);
  const draftMemo = await f.student('/api/student/memos', { clientId: oldId(912), text: '撤回后保留正文',
    anchor: { kind: 'question', attemptId: draft.attemptId, questionId: 'q2', label: '未交卷' } }, { status: 201 });
  assert.equal((await f.student(endpoint(draftMemo.id))).attemptId, draft.attemptId);
  await f.stop();
  const db = new Database(path.join(f.target, 'ownclass.db'));
  db.prepare('UPDATE host_assignment_students SET removed_at=? WHERE assignment_id=? AND student_id=?').run(now, oldId(1), studentId);
  db.prepare('DELETE FROM host_assignments WHERE id=?').run(oldId(2));
  db.close();
  await f.restart();
  await f.student(`/api/student/attempts/${draft.attemptId}/context`, undefined, { status: 404 });
  for (const id of [draftMemo.id, own.id, oldId(901)]) {
    assert.deepEqual(await f.student(endpoint(id)), { kind: 'unavailable' });
    assert.deepEqual(await f.student(sourceQuestion(id)), { kind: 'unavailable' });
  }
  const list = await f.student('/api/student/memos');
  for (const [id, text] of [[draftMemo.id, '撤回后保留正文'], [own.id, '原生来源'], [oldId(901), '有题目来源']]) {
    const item = list.memos.find(memo => memo.id === id);
    assert.equal(item.text, text);
    assert.deepEqual(item.anchor, { kind: 'none' });
    assert.equal(item.context, null);
    assert.equal(item.sourceUnavailable, true);
    assert.ok(!JSON.stringify(item).includes(record.attemptId));
    assert.ok(!JSON.stringify(item).includes(draft.attemptId));
    assert.ok(!JSON.stringify(item).includes(frozen.question.questionRevisionId));
  }
  assert.equal(list.memos.find(memo => memo.id === oldId(902)).sourceUnavailable, undefined);
  for (const attemptId of [draft.attemptId, record.attemptId]) {
    assert.deepEqual((await f.student('/api/student/memos?attemptId=' + attemptId)).memos, []);
  }
  assert.deepEqual((await f.http('other', '/api/student/memos')).memos, []);
});

test('W3-222/W3-223 native draft CAS counts edits once and keeps flags on the same node', async t => {
  const f = await fixture(t);
  const { runId } = await f.student(`/api/student/assignments/${oldId(2)}/attempt`, { redo: true });
  const node = findQuestion(await f.boot(runId), 'q1');
  const url = `/api/kernel/runs/${runId}/answer-drafts/${node.nodeId}/${node.slots[0].slotId}`;
  const write = (expectedRevision, value, fields = {}, status = 200) =>
    f.student(url, { expectedRevision, value, ...fields }, { method: 'PUT', status });
  await write(0, null, { studentFlag: 'unsure' });
  const first = JSON.stringify({ kind: 'final', finalAnswer: '4' });
  const changed = JSON.stringify({ kind: 'final', finalAnswer: '5' });
  await write(1, first);
  await write(2, changed);
  await write(2, changed, {}, 409);
  await write(3, changed);
  const facts = async () => (await f.student(`/api/student/attempts/${runId}/context`)).questionFacts;
  assert.deepEqual((await facts()).map(q => [q.changeCount, q.studentFlag]), [[1, 'unsure'], [null, null], [null, null], [null, null]]);
  await write(4, changed, { studentFlag: null });
  await f.restart();
  assert.deepEqual((await facts()).map(q => [q.changeCount, q.studentFlag]), [[1, null], [null, null], [null, null], [null, null]]);
  assert.equal((await f.view(runId)).nodes[node.nodeId].attempts.length, 0);
});

test('W3-220 missing vector remains unverified and scalar is unaffected', async t => {
  const f = await fixture(t, source => {
    const db = new Database(path.join(source, 'tutor.db'));
    db.prepare('UPDATE ink SET strokes_path=?').run(`blobs/ink/${oldId(2)}/missing.json.gz`);
    db.close();
  });
  const q = row(await f.detail(await f.record(2)), 'q1');
  assert.equal(q.inkState, 'legacy_unverified');
  assert.equal(q.ink, null);
  assert.deepEqual(q.answer, { kind: 'final', finalAnswer: '4' });
  assert.equal(f.result.status, 1);
  assert.match(f.report.needsReview.find(r => r.responseId === responseId(2, 1)).reason, /Referenced blob is missing/);
});

test('W3-220 native frozen handwriting resolves from the delivery, not a later freeze', async t => {
  const f = await fixture(t);
  const { runId } = await f.student(`/api/student/assignments/${oldId(2)}/attempt`, { redo: true });
  const node = findQuestion(await f.boot(runId), 'q1');
  const freeze = strokes => f.student('/api/kernel/artifacts/freeze', {
    driverKey: 'ownclass.ink@1.0.0',
    rawContent: { engine: 'atrament', logicalWidth: 1000, strokes, snapshotPngBase64: image.toString('base64') },
  });
  const ref = await freeze([stroke]);
  await f.student(`/api/kernel/runs/${runId}/commands`, { kind: 'submit_delivery', operationId: 'w3-native-ink',
    runId, nodeId: node.nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'artifact_ref', ref } }] });
  await freeze([later]);
  const q = row(await f.detail({ attemptId: runId }), 'q1');
  assert.equal(q.inkState, 'frozen');
  assert.deepEqual((await f.teacher(q.ink.documentUrl)).representation.strokes, [stroke]);
});

test('Migration path preflight detects overlapping directories and link entries without writes', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-preflight-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source-parent', 'source');
  fs.mkdirSync(source, { recursive: true });
  const other = path.join(dir, 'source-parent', 'source-v3');
  fs.mkdirSync(other);
  const sourceLink = path.join(dir, 'source-link');
  const linkInSource = path.join(source, 'other-link');
  fs.symlinkSync(source, sourceLink, 'junction');
  fs.symlinkSync(other, linkInSource, 'junction');
  const overlap = /paths must not overlap/;
  for (const target of [source, path.dirname(source), path.join(source, 'new', 'child'),
    sourceLink, path.join(sourceLink, 'new', 'child'), path.join(sourceLink, 'other-link')]) {
    assert.throws(() => assertSeparateMigrationDirectories(source, target), overlap, target);
  }
  assert.throws(() => assertSeparateMigrationDirectories(path.join(sourceLink, 'other-link'), source), overlap);
  assert.doesNotThrow(() => assertSeparateMigrationDirectories(source, path.join(other, 'new', 'child')));
  const dangling = path.join(dir, 'dangling');
  fs.symlinkSync(path.join(dir, 'no-such-directory'), dangling, 'junction');
  assert.throws(() => assertSeparateMigrationDirectories(source, path.join(dangling, 'nested')), { code: 'ENOENT' });
});

test('Migration path preflight guards the CLI and permits a separate forced migration', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-preflight-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source');
  sourceFixture(source);
  const sourceDb = path.join(source, 'tutor.db');
  const marker = path.join(source, 'source.marker');
  fs.writeFileSync(marker, 'keep source');
  const before = digest(fs.readFileSync(sourceDb));
  const sourceEntries = fs.readdirSync(source);
  const migrate = (target) => {
    const env = { ...process.env, OWNCLASS_DATA_DIR: target };
    delete env.OWNCLASS_SECRET_KEY;
    return spawnSync(process.execPath, ['scripts/migrate-v2-to-v3.mjs', '--source', source, '--target', target, '--force'],
      { encoding: 'utf8', env, timeout: 30_000 });
  };
  const assertSourcePreserved = () => {
    assert.equal(digest(fs.readFileSync(sourceDb)), before);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'keep source');
    assert.deepEqual(fs.readdirSync(source), sourceEntries);
  };

  const nested = path.join(source, 'uncreated-target');
  const rejected = migrate(nested);
  assert.ifError(rejected.error);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /paths must not overlap/);
  assert.equal(fs.existsSync(nested), false);
  assertSourcePreserved();

  const separate = path.join(dir, 'source-v3');
  fs.mkdirSync(separate);
  const stale = path.join(separate, 'stale.marker');
  fs.writeFileSync(stale, 'overwrite this target file');
  const badUsage = spawnSync(process.execPath, ['scripts/migrate-v2-to-v3.mjs', '--source', source, '--target', separate, '--force', '--verify-target'], { encoding: 'utf8' });
  assert.equal(badUsage.status, 2);
  const migrated = migrate(separate);
  assert.ifError(migrated.error);
  assert.equal(migrated.status, 0, migrated.stderr || migrated.stdout);
  assert.equal(JSON.parse(migrated.stdout).status, 'VERIFIED_PASS');
  assert.equal(fs.existsSync(stale), false);
  assertSourcePreserved();
  const cliVerify = spawnSync(process.execPath, ['scripts/migrate-v2-to-v3.mjs', '--source', source, '--target', separate, '--verify-target'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(cliVerify.status, 0, cliVerify.stderr || cliVerify.stdout);
  assert.equal(JSON.parse(cliVerify.stdout).status, 'VERIFIED_PASS');

  const publishedDb = path.join(separate, 'ownclass.db');
  const publishedHash = digest(fs.readFileSync(publishedDb));
  const crashHook = path.join(dir, 'interrupt-publication.mjs');
  fs.writeFileSync(crashHook, `import fs from 'node:fs';
    import path from 'node:path';
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (from === process.env.OWNCLASS_TEST_DEST && path.basename(to) === 'previous') process.exit(77);
    };`);
  const interrupted = spawnSync(process.execPath, ['--import', pathToFileURL(crashHook).href, 'scripts/migrate-v2-to-v3.mjs',
    '--source', source, '--target', separate, '--force'], { encoding: 'utf8', env: { ...process.env, OWNCLASS_TEST_DEST: separate } });
  assert.equal(interrupted.status, 77, interrupted.stderr);
  assert.equal(fs.existsSync(separate), false);
  const broken = new Database(sourceDb);
  broken.exec('DROP TABLE responses');
  broken.close();
  assert.equal(migrate(separate).status, 1);
  assert.equal(digest(fs.readFileSync(publishedDb)), publishedHash);
  const fresh = path.join(dir, 'fresh');
  assert.equal(migrate(fresh).status, 1);
  assert.equal(fs.existsSync(fresh), false);
  const duplicates = new Database(sourceDb);
  duplicates.exec("ALTER TABLE students ADD COLUMN login_name TEXT; ALTER TABLE students ADD COLUMN password_hash TEXT; UPDATE students SET login_name='duplicate',password_hash='historical'");
  duplicates.close();
  const ambiguous = migrate(separate);
  assert.equal(ambiguous.status, 1);
  assert.match(ambiguous.stderr, /Ambiguous student logins/);
  assert.ok([studentId, otherId].every(id => ambiguous.stderr.includes(id)));
  assert.equal(digest(fs.readFileSync(publishedDb)), publishedHash);
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith('.migrate-')), []);
});

test('An existing v3 credentials table upgrades in place to per-teacher uniqueness', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE host_student_passwords(student_id TEXT PRIMARY KEY, namespace_id TEXT NOT NULL, login_name TEXT NOT NULL UNIQUE,
      password_salt TEXT NOT NULL, password_hash TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO host_student_passwords VALUES ('first','ns1','same','salt','old-hash','date')`);
    ensureStageCSchema(db);
    ensureStageCSchema(db);
    assert.equal(db.prepare('SELECT password_hash FROM host_student_passwords WHERE student_id=?').pluck().get('first'), 'old-hash');
    const insert = db.prepare("INSERT INTO host_student_passwords VALUES (?,?,'same','salt','new-hash','date')");
    insert.run('second', 'ns2');
    assert.throws(() => insert.run('third', 'ns1'), /UNIQUE/);
  } finally { db.close(); }
});

test('Migration preserves teacher-scoped student logins, preferences, scheduled catalog entries and memo watermarks', async t => {
  const token = 'octok_synthetic_teacher_migration';
  const sharedLogin = 'student_'.padEnd(64, 'x');
  const itemId = oldId(981);
  const secondStudent = oldId(982);
  const f = await fixture(t, source => {
    const db = new Database(path.join(source, 'tutor.db'));
    try {
      db.exec(`ALTER TABLE teachers ADD COLUMN api_token TEXT;
        ALTER TABLE teachers ADD COLUMN practice_feedback_policy TEXT;
        ALTER TABLE teachers ADD COLUMN student_self_review_enabled INTEGER;
        ALTER TABLE students ADD COLUMN login_name TEXT;
        ALTER TABLE students ADD COLUMN password_hash TEXT;
        ALTER TABLE course_items ADD COLUMN publish_at TEXT`);
      db.prepare('UPDATE teachers SET api_token=?, practice_feedback_policy=?, student_self_review_enabled=1').run(token, 'after_attempt');
      db.prepare('INSERT INTO teachers(id, login_name, password_hash, created_at) SELECT ?,?,password_hash,created_at FROM teachers').run(oldId(983), 'second_teacher');
      db.prepare('UPDATE students SET login_name=?, password_enabled=1, password_hash=(SELECT password_hash FROM teachers WHERE id=?) WHERE id=?')
        .run(sharedLogin, teacherId, studentId);
      db.prepare(`INSERT INTO students(id,teacher_id,display_name,login_name,link_token,link_enabled,password_enabled,password_hash,created_at)
        SELECT ?,?,'Second learner',login_name,'second-synthetic',1,1,password_hash,created_at FROM students WHERE id=?`)
        .run(secondStudent, oldId(983), studentId);
      db.prepare(`INSERT INTO course_items(id,course_id,item_type,ref_id,title,"order",visible,created_at,publish_at)
        VALUES (?,?,'unit',?,'Scheduled',0,1,?,?)`).run(itemId, courseId, unitId, started, '2099-01-01T00:00:00.000Z');
    } finally { db.close(); }
  });
  assert.equal(f.result.status, 0, f.result.stderr || f.result.stdout);
  const login = async teacherLoginName => {
    const result = await f.fetch(f.origin() + '/api/public/student/login', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ loginName: sharedLogin, password, teacherLoginName }) });
    return [result.status, await result.json()];
  };
  assert.equal((await login())[1].error, 'TEACHER_LOGIN_REQUIRED');
  assert.equal((await login('wave3_teacher'))[1].data.id, studentId);
  assert.equal((await login('second_teacher'))[1].data.id, secondStudent);
  assert.equal((await login('absent_teacher'))[0], 401);
  const settings = await f.teacher('/api/teacher/settings/practice-feedback');
  assert.deepEqual([settings.practiceFeedbackPolicy, settings.studentSelfReviewEnabled], ['after_attempt', true]);
  assert.equal((await f.teacher('/api/teacher/api-token')).token, token);
  assert.ok(!(await f.student(`/api/student/courses/${courseId}`)).items.some(item => item.id === itemId));
  const inspect = new Database(path.join(f.target, 'ownclass.db'), { readonly: true });
  try {
    assert.equal(inspect.prepare("SELECT value_json FROM host_kv_prefs WHERE scope_id=? AND pref_key='course_item_publish_at'").pluck().get(itemId), '"2099-01-01T00:00:00.000Z"');
    assert.deepEqual(inspect.prepare('SELECT DISTINCT origin_erasure_seq FROM host_memos').pluck().all(), [1]);
    assert.deepEqual(inspect.prepare('SELECT DISTINCT origin_erasure_seq FROM host_memo_client_keys').pluck().all(), [1]);
  } finally { inspect.close(); }
});

test('W3-199 formal CLI reports authorized semantic reconciliation separately from transport', async t => {
  const f = await fixture(t);
  assert.equal(f.result.status, 0, JSON.stringify(f.report));
  assert.equal(f.report.status, 'VERIFIED_PASS');
  assert.equal(f.report.semantic.consistent, true);
  for (const key of ['frozen_question', 'delivery', 'verdict', 'annotation', 'deadline']) {
    assert.ok((f.report.semantic.categories[key].verified ?? 0) + (f.report.semantic.categories[key].not_applicable ?? 0) > 0, key);
  }
  const record = await f.record(2);
  assert.deepEqual(row(await f.detail(record), 'q1').answer, { kind: 'final', finalAnswer: '4' });
  assert.equal((await f.student(`/api/student/attempts/${record.attemptId}/context`)).questionFacts[0].inkState, 'frozen');
});

test('FMEA-07 preserves ink-only submission, text, blank, and draft as distinct historical answers', async t => {
  const pixels = Buffer.alloc(601 * 400);
  for (let y = 0; y < 400; y++) pixels.fill(255, y * 601 + 1, (y + 1) * 601);
  for (let x = 12; x <= 56; x++) pixels[(34 + x - 12) * 601 + 1 + x] = 0;
  const writtenImage = png(600, 400, pixels);
  const f = await fixture(t, source => {
    const db = new Database(path.join(source, 'tutor.db'));
    try {
      const inkId = oldId(840);
      db.exec('ALTER TABLE responses ADD COLUMN teacher_mark TEXT');
      assert.equal(db.prepare(`UPDATE responses SET answer_json=NULL, grading_policy='manual_only', auto_correct=NULL,
        final_correct=1, teacher_mark='correct' WHERE id=? AND answered=1 AND ink_id=?`).run(responseId(2, 1), inkId).changes, 1);
      const { png_path } = db.prepare('SELECT png_path FROM ink WHERE id=?').get(inkId);
      fs.writeFileSync(path.join(source, png_path), writtenImage);
      assert.equal(db.prepare(`UPDATE responses SET answer_json=?, answered=0, auto_correct=NULL, final_correct=NULL
        WHERE id=?`).run(JSON.stringify({ kind: 'final', finalAnswer: '' }), responseId(2, 3)).changes, 1);
    } finally {
      db.close();
    }
  });

  const record = await f.record(2);
  const node = findQuestion(await f.boot(record.runId), 'q1');
  const detail = await f.detail(record);
  const teacherInk = row(detail, 'q1');
  const context = await f.student(`/api/student/attempts/${record.attemptId}/context`);
  const studentInk = context.questionFacts.find(question => question.nodeId === node.nodeId);
  assert.equal(teacherInk.answer, null);
  assert.equal(teacherInk.answered, true);
  assert.equal(teacherInk.finalCorrect, true);
  assert.equal(teacherInk.autoCorrect, null);
  assert.equal(teacherInk.teacherMark, 'correct');
  assert.ok(teacherInk.responseId);
  const view = await f.view(record.runId);
  const [inkDelivery] = view.nodes[node.nodeId].attempts.flatMap(attempt => attempt.deliveries);
  assert.deepEqual(inkDelivery.entries.map(entry => entry.payload.kind), ['artifact_ref']);
  for (const [get, question] of [[f.teacher, teacherInk], [f.student, studentInk]]) {
    assert.equal(question.inkState, 'frozen');
    assert.deepEqual(await get(question.ink.pngUrl, undefined, { raw: true }), writtenImage);
    assert.deepEqual((await get(question.ink.documentUrl)).representation.strokes, [stroke]);
  }
  assert.deepEqual(row(detail, 'q2').answer, { kind: 'final', finalAnswer: '4' });
  const blank = row(detail, 'q3');
  assert.equal(blank.answer, null);
  assert.equal(blank.answered, false);
  assert.equal(blank.inkState, 'none');
  assert.equal(view.nodes[blank.questionId].attempts[0].deliveries[0].entries[0].payload.kind, 'explicit_blank');
  const unsubmitted = row(await f.detail(await f.record(1)), 'q1');
  assert.equal(unsubmitted.answer, null);
  assert.equal(unsubmitted.answered, false);
  assert.equal(unsubmitted.responseId, null);
  assert.equal(f.result.status, 0, JSON.stringify(f.report));
  assert.equal(f.report.status, 'VERIFIED_PASS');
  await f.stop();
  assert.equal((await f.verifyTarget()).report.status, 'VERIFIED_PASS');
});

test('FMEA-07 preserves existing assignment UUIDs and resolves destination collisions deterministically', () => {
  const slug = { id: 'book-count-practice', teacher_id: teacherId };
  const other = { id: 'fractions-practice', teacher_id: teacherId };
  const initial = planLegacyAssignmentIds([slug]).get(slug.id);
  const reserved = { id: initial.toUpperCase(), teacher_id: teacherId };
  const inputs = [slug, other, reserved];
  const first = planLegacyAssignmentIds(inputs);
  const second = planLegacyAssignmentIds([...inputs].reverse());
  assert.equal(first.get(reserved.id), reserved.id);
  assert.notEqual(first.get(slug.id), initial);
  assert.equal(new Set([...first.values()].map(id => id.toLowerCase())).size, inputs.length);
  assert.deepEqual(first, second);
});

test('FMEA-07 normalizes assignment slugs across teacher and student reads', async t => {
  const sourceId = 'book-count-practice';
  const f = await fixture(t, source => {
    const db = new Database(path.join(source, 'tutor.db'));
    try {
      db.transaction(() => {
        const original = oldId(2);
        assert.equal(db.prepare('UPDATE assignments SET id=? WHERE id=?').run(sourceId, original).changes, 1);
        assert.ok(db.prepare('UPDATE assignment_units SET assignment_id=? WHERE assignment_id=?').run(sourceId, original).changes);
        assert.ok(db.prepare('UPDATE assignment_students SET assignment_id=? WHERE assignment_id=?').run(sourceId, original).changes);
        assert.ok(db.prepare('UPDATE attempts SET assignment_id=? WHERE assignment_id=?').run(sourceId, original).changes);
      })();
    } finally {
      db.close();
    }
  });

  const control = oldId(3);
  assert.equal((await f.teacher(`/api/teacher/assignments/${control}`)).id, control);
  assert.equal((await f.student(`/api/student/assignments/${control}/session`)).title, 'Wave3 #3');
  const fromTeacher = (await f.teacher('/api/teacher/assignments')).assignments.find(a => a.title === 'Wave3 #2');
  const fromStudent = (await f.student('/api/student/assignments')).assignments.find(a => a.title === 'Wave3 #2');
  assert.match(fromTeacher.id, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
  assert.equal(fromStudent.id, fromTeacher.id);
  const assignment = await f.teacher(`/api/teacher/assignments/${fromTeacher.id}`);
  const session = await f.student(`/api/student/assignments/${fromTeacher.id}/session`);
  assert.equal(assignment.id, fromTeacher.id);
  assert.equal(session.title, assignment.title);
  const records = (await f.student('/api/student/records')).records;
  const record = records.find(r => r.assignmentId === assignment.id);
  assert.ok(record);
  assert.equal((await f.detail(record)).assignmentId, assignment.id);
  const context = await f.student(`/api/student/attempts/${record.attemptId}/context`);
  assert.equal(context.assignmentId, assignment.id);
  assert.equal(row(await f.detail(record), 'q1').answer.finalAnswer, '4');
  assert.equal(f.result.status, 0, JSON.stringify(f.report));
  assert.equal(f.report.status, 'VERIFIED_PASS');
  assert.deepEqual(f.report.legacyAssignmentIds, [{ sourceId, assignmentId: assignment.id }]);
  assert.deepEqual(f.report.checks.find(check => check.entity === 'legacy_assignment_ids'),
    { entity: 'legacy_assignment_ids', source: 1, target: 1, match: true });
  await f.stop();
  const verified = await f.verifyTarget();
  assert.equal(verified.code, 0, JSON.stringify(verified.report));
  assert.deepEqual(verified.report.legacyAssignmentIds, f.report.legacyAssignmentIds);
});

test('W3-199 formal gate fails for a saved draft that acquired a false delivery', async t => {
  const f = await fixture(t);
  assert.equal(f.result.status, 0, JSON.stringify(f.report));
  const { runId } = await f.record(1);
  const node = findQuestion(await f.boot(runId), 'q1');
  await f.student(`/api/kernel/runs/${runId}/commands`, { kind: 'submit_delivery', operationId: 'w3_false_delivery',
    runId, nodeId: node.nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: '4' } }] });
  await f.stop();
  const { code, report } = await f.verifyTarget();
  assert.equal(code, 1, JSON.stringify(report));
  assert.equal(report.transport.complete, true, JSON.stringify(report.assetMigration?.verification));
  const failures = report.semantic.differences.filter(d => d.status === 'failed');
  assert.deepEqual(failures.map(d => [d.category, d.responseId]), [['delivery', responseId(1, 1)]]);
  assert.match(failures[0].reason, /Expected draft.*submitted/);

  const db = new Database(path.join(f.target, 'ownclass.db'));
  try {
    assert.equal(db.prepare('UPDATE principal_bindings SET created_at = ? WHERE principal_id = ?')
      .run('1999-01-01T00:00:00.000Z', studentId).changes, 1);
  } finally { db.close(); }
  const changed = await f.verifyTarget();
  assert.equal(changed.code, 1);
  assert.equal(changed.report.transport.complete, false);
  assert.ok(changed.report.assetMigration.verification.mismatches.includes('principals'));
});

test('W3-199 formal gate fails for copied circles missing from the learner annotation route', async t => {
  const f = await fixture(t);
  assert.equal(f.result.status, 0, JSON.stringify(f.report));
  const { runId } = await f.record(1);
  const node = findQuestion(await f.boot(runId), 'q1');
  await f.stop();
  const db = new Database(path.join(f.target, 'ownclass.annotation.db'));
  const removed = db.prepare('DELETE FROM historical_node_annotations WHERE scope_key LIKE ?').run(`%|${runId}|${node.nodeId}`);
  db.close();
  assert.equal(removed.changes, 1);
  const { code, report } = await f.verifyTarget();
  assert.equal(code, 1, JSON.stringify(report));
  assert.equal(report.blobStats.mismatches.length, 0);
  assert.equal(report.transport.complete, true);
  const failures = report.semantic.differences.filter(d => d.status === 'failed');
  assert.deepEqual(failures.map(d => [d.category, d.responseId]), [['annotation', responseId(1, 1)]]);
  assert.match(failures[0].reason, /Copied original annotation is unreadable/);
});

test('W3-199 formal gate fails when frozen response coordinates point at a neighboring question', async t => {
  const f = await fixture(t);
  assert.equal(f.result.status, 0, JSON.stringify(f.report));
  await f.stop();
  const file = path.join(f.target, 'migration-reconciliation.json');
  const originalReport = JSON.parse(fs.readFileSync(file, 'utf8'));
  const nodes = originalReport.coordinates[oldId(2)].nodes;
  const a = responseId(2, 3);
  const b = responseId(2, 4);
  [nodes[a], nodes[b]] = [nodes[b], nodes[a]];
  fs.writeFileSync(file, JSON.stringify(originalReport));
  const { code, report } = await f.verifyTarget();
  assert.equal(code, 1, JSON.stringify(report));
  assert.equal(report.transport.complete, true);
  assert.deepEqual(report.semantic.differences.filter(d => d.category === 'frozen_question' && d.status === 'failed').map(d => d.responseId), [a, b]);
});

test('W3-223 teacher trace export shares historical time and edit-count semantics', async t => {
  const f = await fixture(t);
  async function traces(n) {
    const zip = await f.teacher('/api/teacher/export/learning-pack', {
      scope: { studentIds: [studentId], assignmentId: oldId(n), days: 'all' },
      modules: { summaries: true, traces: true }, goal: 'diagnose-weakness', asOf: now,
    }, { raw: true });
    assert.equal(zip.readUInt32LE(), 0x04034b50);
    assert.equal(zip.readUInt16LE(8), 8);
    const offset = 30 + zip.readUInt16LE(26) + zip.readUInt16LE(28);
    assert.equal(zip.toString('utf8', 30, 30 + zip.readUInt16LE(26)), 'pack.json');
    const pack = JSON.parse(inflateRawSync(zip.subarray(offset, offset + zip.readUInt32LE(18))).toString());
    return pack.traces.questions;
  }
  for (const [n, seconds, edits] of [[2, 37, 4], [3, 0, 0]]) {
    const questions = await traces(n);
    assert.deepEqual(questions.filter(q => q.questionId === 'q1').map(q => [q.activeSec, q.changeCount]), [[seconds, edits]]);
    assert.deepEqual(questions.filter(q => q.questionId === 'q2').map(q => [q.activeSec, q.changeCount]), [[null, null]]);
  }
});

test('W3-219 native scratch seals the original draft and rejects edits after settlement', async t => {
  const f = await fixture(t);
  const assignmentId = oldId(2);
  const { runId } = await f.student(`/api/student/assignments/${assignmentId}/attempt`, { redo: true });
  const boot = await f.boot(runId);
  const node = findQuestion(boot, 'q1');
  const scratchUrl = `/api/v3/scratch-drafts/${runId}/${node.nodeId}`;
  const first = await f.student(scratchUrl, { expectedRevision: 0, mutationId: 'native_scratch1', document: note([stroke]) }, { method: 'PUT' });
  const commandUrl = `/api/kernel/runs/${runId}/commands`;
  const command = { kind: 'submit_delivery', operationId: 'native_seal_1', runId, nodeId: node.nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: '4' } }] };
  await f.student(commandUrl, command);
  const canWriteScratch = nodeView => nodeView.allowedCommands.some(kind => kind === 'submit_delivery' || kind === 'amend_delivery');
  const afterDelivery = await f.view(runId);
  assert.equal(canWriteScratch(afterDelivery.nodes[node.nodeId]), false);
  const locked = await f.student(scratchUrl, { expectedRevision: 1, mutationId: 'native_scratch2', document: note([later]) }, { method: 'PUT', status: 409 });
  assert.equal(locked.error, 'DRAFT_LOCKED');

  const otherNodes = questions.filter(q => q.id !== 'q1').map(q => findQuestion(boot, q.id));
  const openNode = otherNodes[0];
  assert.equal(canWriteScratch(afterDelivery.nodes[openNode.nodeId]), true);
  const openScratchUrl = `/api/v3/scratch-drafts/${runId}/${openNode.nodeId}`;
  await f.student(openScratchUrl, { expectedRevision: 0, mutationId: 'open_node_scratch', document: note([later]) }, { method: 'PUT' });
  await f.student(commandUrl, command);
  for (const otherNode of otherNodes) {
    await f.student(commandUrl, { ...command, operationId: `native_seal_${otherNode.nodeId}`, nodeId: otherNode.nodeId,
      entries: [{ slotId: otherNode.slots[0].slotId, payload: { kind: 'scalar', value: '4' } }] });
  }
  const settlement = await f.student(`/api/student/assignments/${assignmentId}/submit`, { runId });
  assert.ok(settlement.submittedAt);
  const submitted = await f.student(openScratchUrl, { expectedRevision: 1, mutationId: 'submitted_scratch', document: note([stroke]) },
    { method: 'PUT', status: 409 });
  assert.equal(submitted.error, 'ALREADY_SUBMITTED');

  await f.restart();
  const teacher = row(await f.detail({ attemptId: runId }), 'q1');
  assert.equal(teacher.hasScratch, true);
  assert.equal(teacher.scratchEvidence.state, 'frozen');
  assert.equal(teacher.scratchEvidence.revision, first.newRevision);
  assert.deepEqual(teacher.scratchEvidence.document, note([stroke]));
  assert.deepEqual((await f.student(scratchUrl)).document, note([stroke]));
  assert.deepEqual((await f.student(openScratchUrl)).document, note([later]));
  const own = await f.student(`/api/student/attempts/${runId}/context`);
  assert.deepEqual(own.questionFacts.find(q => q.nodeId === node.nodeId).scratchEvidence, teacher.scratchEvidence);
  const view = await f.view(runId);
  assert.equal(view.nodes[node.nodeId].attempts.flatMap(attempt => attempt.deliveries).length, 1);
  await f.http('other', scratchUrl, undefined, { status: 403 });
});

test('W3-REVIEW source PNGs require decodable pixels and identify both affected entities', async t => {
  const scanlines = Buffer.alloc(601 * 400);
  scanlines[0] = 5; // Complete zlib and PNG checksums with an illegal filter.
  const f = await fixture(t, source => {
    const db = new Database(path.join(source, 'tutor.db'));
    const cut = image.subarray(0, 33);
    const newPath = 'blobs/annotations/truncated.png';
    fs.writeFileSync(path.join(source, newPath), cut);
    assert.equal(db.prepare('UPDATE annotation_bases SET image_path=?,image_hash=? WHERE id=?')
      .run(newPath, digest(cut), responseId(1, 1)).changes, 1);
    const { png_path } = db.prepare('SELECT png_path FROM ink WHERE id=?').get(oldId(840));
    fs.writeFileSync(path.join(source, png_path), png(600, 400, scanlines));
    db.close();
  });
  assert.equal(f.result.status, 1, JSON.stringify(f.report));
  assert.equal(f.report.status, 'NEEDS_REVIEW');
  const draft = await f.record(1);
  const boot = await f.boot(draft.runId);
  const getAnnotation = node => f.student('/api/v3/annotations/' + draft.runId + '/' + node.nodeId);
  const corrupt = await getAnnotation(findQuestion(boot, 'q1'));
  assert.equal(corrupt.historical, undefined);
  const good = await getAnnotation(findQuestion(boot, 'q2'));
  assert.deepEqual(Buffer.from(good.historical.base.pngBase64, 'base64'), image);
  const submitted = row(await f.detail(await f.record(2)), 'q1');
  assert.deepEqual([submitted.answer, submitted.inkState, submitted.ink],
    [{ kind: 'final', finalAnswer: '4' }, 'legacy_unverified', null]);

  await f.stop();
  const verify = await f.verifyTarget();
  assert.equal(verify.code, 1, JSON.stringify(verify.report));
  for (const report of [f.report, verify.report]) {
    const unreadable = report.semantic.differences.filter(d => d.blocking && /PNG cannot be decoded/.test(d.reason));
    assert.deepEqual(unreadable.map(d => [d.category, d.responseId, d.entityId]), [
      ['annotation', responseId(1, 1), responseId(1, 1)],
      ['submitted_ink', responseId(2, 1), oldId(840)],
    ]);
  }
  fs.writeFileSync(path.join(f.target, 'blobs/annotations/truncated.png'), Buffer.from('transport corruption'));
  const corrupted = await f.verifyTarget();
  assert.equal(corrupted.code, 1);
  assert.equal(corrupted.report.status, 'MISMATCH_FOUND');
  assert.equal(corrupted.report.transport.complete, false);
  assert.ok(corrupted.report.needsReview.length > 0);
});

test('W3-REVIEW previously stored corrupt PNG is not served from either authorized surface', async t => {
  const f = await fixture(t);
  assert.equal(f.result.status, 0, JSON.stringify(f.report));
  const draft = await f.record(1);
  const node = findQuestion(await f.boot(draft.runId), 'q1');
  const annotationUrl = '/api/v3/annotations/' + draft.runId + '/' + node.nodeId;
  const historical = (await f.student(annotationUrl)).historical;
  const submitted = await f.record(2);
  const ink = row(await f.detail(submitted), 'q1').ink;
  assert.deepEqual(await f.student(ink.pngUrl, undefined, { raw: true }), image);
  await f.stop();

  const cut = image.subarray(0, 33);
  const cutHash = digest(cut);
  const annotations = new Database(path.join(f.target, 'ownclass.annotation.db'));
  const cutBase = { ...historical.base, sha256: cutHash, pngBase64: cut.toString('base64') };
  assert.equal(annotations.prepare('UPDATE historical_node_annotations SET evidence_json=? WHERE scope_key LIKE ? AND phase=?')
    .run(JSON.stringify({ ...historical, base: cutBase }), '%|' + draft.runId + '|' + node.nodeId, 'scratch').changes, 1);
  annotations.close();

  const db = new Database(path.join(f.target, 'ownclass.db'));
  const storedInk = db.prepare('SELECT delivery_id,ink_ref_json FROM host_submitted_evidence WHERE run_id=? AND ink_ref_json IS NOT NULL').get(submitted.runId);
  const ref = JSON.parse(storedInk.ink_ref_json);
  const blob = path.join(f.target, 'blobs', ref.artifactId + '.r' + ref.revision);
  const doc = JSON.parse(gunzipSync(fs.readFileSync(blob + '.json.gz')).toString());
  doc.pngSha256 = cutHash;
  fs.writeFileSync(blob + '.json.gz', gzipSync(Buffer.from(JSON.stringify(doc))));
  fs.writeFileSync(blob + '.png', cut);
  ref.contentHash = computeJcsDigest(doc);
  assert.equal(db.prepare('UPDATE host_submitted_evidence SET ink_ref_json=? WHERE run_id=? AND delivery_id=?')
    .run(JSON.stringify(ref), submitted.runId, storedInk.delivery_id).changes, 1);
  db.close();

  await f.restart();
  const corrupted = await f.student(annotationUrl);
  assert.equal(corrupted.historical, undefined);
  assert.match(corrupted.historicalIssue, /PNG cannot be decoded/);
  await f.student(annotationUrl, { expectedRevision: 1, mutationId: 'bad_base', draft: annotation() }, { status: 409 });
  const submittedQ = row(await f.detail(submitted), 'q1');
  assert.deepEqual([submittedQ.inkState, submittedQ.ink], ['legacy_unverified', null]);
  await f.student(ink.pngUrl, undefined, { status: 404 });

  await f.stop();
  const { code, report } = await f.verifyTarget();
  assert.equal(code, 1);
  assert.equal(report.transport.complete, true);
  assert.deepEqual(report.semantic.differences.filter(d => d.status === 'failed').map(d => [d.category, d.responseId, d.entityId]), [
    ['annotation', responseId(1, 1), responseId(1, 1)],
    ['submitted_ink', responseId(2, 1), oldId(840)],
  ]);
});

test('W3-REVIEW source and target annotation layouts stay bound to their original frozen question', async t => {
  const first = responseId(1, 1);
  const second = responseId(1, 2);
  await t.test('source layout refers to a neighboring response', async t => {
    const f = await fixture(t, source => {
      const db = new Database(path.join(source, 'tutor.db'));
      const raw = db.prepare('SELECT layout_json FROM annotation_bases WHERE id=?').get(first);
      const layout = { ...JSON.parse(raw.layout_json), questionRevisionId: second };
      assert.equal(db.prepare('UPDATE annotation_bases SET layout_json=? WHERE id=?').run(JSON.stringify(layout), first).changes, 1);
      db.close();
    });
    assert.equal(f.result.status, 1);
    const failure = f.report.semantic.differences.find(d => d.category === 'annotation' && d.blocking);
    assert.deepEqual([failure.responseId, failure.entityId], [first, first]);
    assert.match(failure.reason, /different frozen response revision/);
  });
  await t.test('target identifies a neighboring response or changes original layout evidence', async t => {
    const f = await fixture(t);
    assert.equal(f.result.status, 0);
    const draft = await f.record(1);
    const node = findQuestion(await f.boot(draft.runId), 'q1');
    const url = '/api/v3/annotations/' + draft.runId + '/' + node.nodeId;
    const original = (await f.student(url)).historical;
    assert.equal(original.layout.questionRevisionId, first);

    for (const change of [{ questionRevisionId: second }, { geometrySignature: 'b'.repeat(64) }]) {
      await f.stop();
      const db = new Database(path.join(f.target, 'ownclass.annotation.db'));
      const altered = { ...original, layout: { ...original.layout, ...change } };
      assert.equal(db.prepare('UPDATE historical_node_annotations SET evidence_json=? WHERE scope_key LIKE ? AND phase=?')
        .run(JSON.stringify(altered), '%|' + draft.runId + '|' + node.nodeId, 'scratch').changes, 1);
      db.close();
      await f.restart();
      if (change.questionRevisionId) {
        const value = await f.student(url);
        assert.equal(value.historical, undefined);
        assert.match(value.historicalIssue, /different frozen response revision/);
      }
      await f.stop();
      const { code, report } = await f.verifyTarget();
      assert.equal(code, 1, JSON.stringify(report));
      assert.equal(report.transport.complete, true);
      const [failure] = report.semantic.differences.filter(d => d.status === 'failed');
      assert.deepEqual([failure.category, failure.responseId, failure.entityId], ['annotation', first, first]);
      assert.match(failure.reason, /layout.*(frozen response revision|geometry)/);
    }
  });
});

test('W3-R3 explicit old sealed binding is blocking when it names the neighboring response', async t => {
  const f = await fixture(t, source => {
    const db = new Database(path.join(source, 'tutor.db'));
    assert.equal(db.prepare('UPDATE notes SET question_revision_id=? WHERE id=?')
      .run(responseId(2, 2), oldId(850)).changes, 1);
    db.close();
  });
  await f.restart();
  const submitted = await f.record(2);
  const teacher = row(await f.detail(submitted), 'q1');
  const student = await f.student('/api/student/attempts/' + submitted.attemptId + '/context');
  assert.equal(teacher.scratchEvidence.state, 'legacy_unverified');
  assert.deepEqual(student.questionFacts.find(q => q.nodeId === teacher.questionId).scratchEvidence, teacher.scratchEvidence);
  await f.stop();
  const verify = await f.verifyTarget();
  assert.equal(f.result.status, 1);
  assert.equal(verify.code, 1);
  for (const report of [f.report, verify.report]) {
    const failures = report.semantic.differences.filter(d => d.blocking);
    assert.deepEqual(failures.map(d => [d.category, d.responseId, d.entityId, d.status]),
      [['scratch', responseId(2, 1), oldId(851), 'insufficient_evidence']]);
    assert.match(failures[0].reason, /does not identify this response/);
  }
});

test('v2 draft answers, handwritten artifacts, scratch heads and response metadata survive migration and verification', async t => {
  const draftAttempt = oldId(1);
  const response = responseId(1, 3);
  const handwritingId = oldId(870);
  const noteId = oldId(871);
  const versionId = oldId(872);
  const sceneInkId = oldId(873);
  const elements = [{ id: 'historical-line', type: 'line', x: 10, y: 12, points: [[0, 0], [40, 40]] }];
  const answer = { kind: 'final', finalAnswer: '4' };
  const f = await fixture(t, source => {
    const db = new Database(path.join(source, 'tutor.db'));
    db.exec(`ALTER TABLE ink ADD COLUMN revision INTEGER DEFAULT 1;
      ALTER TABLE notes ADD COLUMN reflection_stuck_at TEXT;
      ALTER TABLE notes ADD COLUMN reflection_error_cause TEXT;
      ALTER TABLE responses ADD COLUMN hints_used INTEGER;
      ALTER TABLE responses ADD COLUMN hints_opened_json TEXT;
      ALTER TABLE responses ADD COLUMN rubric_agent_json TEXT;`);
    const oldInk = db.prepare('SELECT strokes_path,png_path FROM ink WHERE id=?').get(oldId(840));
    const inkPath = `blobs/ink/${draftAttempt}`;
    fs.mkdirSync(path.join(source, inkPath), { recursive: true });
    const strokesPath = `${inkPath}/draft.json.gz`;
    const scenePath = `${inkPath}/scene.json.gz`;
    const pngPath = `${inkPath}/draft.png`;
    fs.copyFileSync(path.join(source, oldInk.strokes_path), path.join(source, strokesPath));
    fs.copyFileSync(path.join(source, oldInk.png_path), path.join(source, pngPath));
    fs.writeFileSync(path.join(source, scenePath), gzipSync(Buffer.from(JSON.stringify({ engine: 'excalidraw', version: 1,
      data: { scene: { elements } }, updatedAt: Date.parse(started) }))));
    const insertInk = db.prepare('INSERT INTO ink (id,attempt_id,question_id,strokes_path,png_path,width,height,stroke_count,updated_at,revision) VALUES (?,?,?,?,?,600,400,1,?,3)');
    insertInk.run(handwritingId, draftAttempt, 'q3', strokesPath, pngPath, started);
    insertInk.run(sceneInkId, draftAttempt, 'q4', scenePath, pngPath, started);
    db.prepare('UPDATE responses SET ink_id=? WHERE id=?').run(sceneInkId, responseId(1, 4));
    db.prepare(`UPDATE responses SET answer_json=?,answer_revision=4,ink_id=?,hints_used=2,hints_opened_json='[0,1]',rubric_agent_json=? WHERE id=?`)
      .run(JSON.stringify(answer), handwritingId, '{"summary":"original"}', response);
    db.prepare("UPDATE responses SET grading_policy='manual_only',auto_correct=NULL,final_correct=NULL WHERE id=?").run(responseId(2, 1));
    db.prepare(`INSERT INTO notes VALUES (?,?,?,?, 'scratch',2,?,'移项','符号写反')`).run(noteId, draftAttempt, 'q3', response, versionId);
    db.prepare(`INSERT INTO note_versions SELECT ?,?,revision,body_path,hash,stroke_count,point_count,paper_width,paper_height,server_saved_at,render_version
      FROM note_versions WHERE id=?`).run(versionId, noteId, oldId(852));
    db.close();
  });
  assert.equal(f.report.status, 'VERIFIED_PASS', JSON.stringify(f.report));
  const record = await f.record(1);
  const boot = await f.boot(record.runId);
  const node = findQuestion(boot, 'q3');
  const slotId = node.slots[0].slotId;
  const route = `/api/kernel/runs/${record.runId}/answer-drafts/${node.nodeId}/${slotId}`;
  assert.deepEqual(await f.student(route), { revision: 4, value: JSON.stringify(answer) });
  const frozen = await f.student(route + '__ink');
  assert.equal(frozen.revision, 3);
  assert.equal(JSON.parse(frozen.value).ref.driverId, 'ownclass.ink');
  const sceneNode = findQuestion(boot, 'q4');
  const sceneDraft = await f.student(`/api/kernel/runs/${record.runId}/answer-drafts/${sceneNode.nodeId}/${sceneNode.slots[0].slotId}__ink`);
  const sceneRef = JSON.parse(sceneDraft.value).ref;
  const documentUrl = `/api/kernel/artifacts/ownclass.ink/${sceneRef.artifactId}/${sceneRef.revision}?runId=${record.runId}&nodeId=${sceneNode.nodeId}`;
  assert.deepEqual((await f.student(documentUrl)).representation.elements, elements);
  assert.deepEqual(await f.student(documentUrl + '&format=png', undefined, { raw: true }), image);
  assert.deepEqual(await f.student(`/api/v3/scratch-drafts/${record.runId}/${node.nodeId}`), { revision: 2, document: note([later]) });
  assert.equal(row(await f.detail(record), 'q3').hintsUsed, 2);
  const pending = row(await f.detail(await f.record(2)), 'q1');
  assert.deepEqual((await f.teacher('/api/teacher/pending-marks')).marks.find(mark => mark.responseId === pending.responseId)?.ink, pending.ink);
  await f.stop();
  const db = new Database(path.join(f.target, 'ownclass.db'));
  const saved = db.prepare('SELECT metadata_json FROM host_legacy_response_metadata WHERE run_id=? AND node_id=?').get(record.runId, node.nodeId);
  assert.deepEqual(JSON.parse(saved.metadata_json), {
    fields: { hints_used: 2, hints_opened_json: '[0,1]', rubric_agent_json: '{"summary":"original"}' },
    reflections: [{ noteId, phase: 'scratch', revision: 2, sealedAt: null, stuckAt: '移项', errorCause: '符号写反' }],
  });
  assert.equal((await f.verifyTarget()).code, 0);
  assert.equal(db.prepare('DELETE FROM host_learning_answer_drafts WHERE run_id=? AND node_id=? AND slot_id=?').run(record.runId, node.nodeId, slotId).changes, 1);
  db.close();
  const verify = await f.verifyTarget();
  assert.equal(verify.code, 1);
  assert.equal(verify.report.status, 'MISMATCH_FOUND');
  assert.ok(verify.report.semantic.differences.some(d => d.category === 'answer_draft' && d.status === 'failed' && d.responseId === response));
});

test('v2 revoked assignment access still verifies the preserved draft and frozen nodes', async t => {
  const f = await fixture(t, source => {
    const db = new Database(path.join(source, 'tutor.db'));
    db.exec('ALTER TABLE assignments ADD COLUMN deleted_at TEXT');
    db.prepare('UPDATE assignments SET deleted_at=? WHERE id=?').run(submitted, oldId(1));
    db.close();
  });
  assert.equal(f.report.status, 'VERIFIED_PASS', JSON.stringify(f.report));
  const paper = f.report.coordinates[oldId(1)];
  await f.student(`/api/kernel/runs/${paper.runId}/bootstrap`, undefined, { status: 403 });
  assert.equal((await f.detail({ attemptId: paper.runId })).questions.length, questions.length);
  await f.stop();
  assert.equal((await f.verifyTarget()).code, 0);
  const db = new Database(path.join(f.target, 'ownclass.db'));
  assert.equal(db.prepare('UPDATE host_question_learning SET change_count=99 WHERE run_id=? AND node_id=?').run(paper.runId, paper.nodes[responseId(1, 3)]).changes, 1);
  db.close();
  const verify = await f.verifyTarget();
  assert.equal(verify.report.status, 'MISMATCH_FOUND');
  assert.ok(verify.report.semantic.differences.some(d => d.category === 'learning_facts' && d.status === 'failed' && d.responseId === responseId(1, 3)));
});

test('W3-R3 evidence matrix rejects extra, missing and mismatched observations independently', async t => {
  const f = await fixture(t);
  assert.equal(f.result.status, 0, JSON.stringify(f.report));
  const paper = await f.record(2);
  const boot = await f.boot(paper.runId);
  const [first, second] = ['q1', 'q2'].map(id => findQuestion(boot, id).nodeId);
  const teacher = await f.detail(paper);
  const textOnly = row(teacher, 'q2');
  const withInk = row(teacher, 'q1');
  const own = await f.student('/api/student/attempts/' + paper.attemptId + '/context');
  assert.deepEqual([textOnly.inkState, textOnly.ink], ['none', null]);
  assert.equal(withInk.inkState, 'frozen');
  assert.deepEqual(own.questionFacts.find(q => q.nodeId === first).ink, withInk.ink);
  await f.stop();
  const clean = await f.verifyTarget();
  assert.equal(clean.code, 0);
  assert.equal(clean.report.status, 'VERIFIED_PASS');
  assert.ok(clean.report.semantic.differences.some(d => d.category === 'scratch'
    && d.responseId === responseId(2, 4) && d.status === 'insufficient_evidence' && !d.blocking));

  const cases = [
    {
      name: 'neighboring text-only response acquires handwriting', category: 'submitted_ink', response: responseId(2, 2),
      entity: withInk.ink.inkId, reason: /No original handwriting delivery/,
      table: 'host_submitted_evidence', column: 'ink_ref_json', node: second,
      altered: db => db.prepare('SELECT ink_ref_json FROM host_submitted_evidence WHERE run_id=? AND node_id=?').get(paper.runId, first).ink_ref_json,
    }, {
      name: 'original delivered handwriting disappears', category: 'submitted_ink', response: responseId(2, 1),
      entity: oldId(840), reason: /not readable as its original vector and PNG/,
      table: 'host_submitted_evidence', column: 'ink_ref_json', node: first, altered: () => null,
    }, {
      name: 'declared sealed scratch becomes unverified at the destination', category: 'scratch', response: responseId(2, 1),
      entity: oldId(851), reason: /does not match the sealed version/,
      table: 'host_submitted_evidence', column: 'scratch_json', node: first, altered: () => JSON.stringify({ state: 'legacy_unverified' }),
    }, {
      name: 'source response count changes', category: 'learning_facts', response: responseId(2, 2),
      entity: null, reason: /answer-change count differs/,
      table: 'host_question_learning', column: 'change_count', node: second, altered: () => 1,
    },
  ];
  for (const entry of cases) await t.test(entry.name, async () => {
    const { table, column, node } = entry;
    const database = () => new Database(path.join(f.target, 'ownclass.db'));
    const db = database();
    const read = db.prepare('SELECT ' + column + ' AS original FROM ' + table + ' WHERE run_id=? AND node_id=?');
    const update = connection => connection.prepare('UPDATE ' + table + ' SET ' + column + '=? WHERE run_id=? AND node_id=?');
    const { original } = read.get(paper.runId, node);
    assert.equal(update(db).run(entry.altered(db), paper.runId, node).changes, 1);
    db.close();
    try {
      const { code, report } = await f.verifyTarget();
      assert.equal(code, 1, JSON.stringify(report));
      assert.equal(report.status, 'MISMATCH_FOUND');
      assert.equal(report.transport.complete, true);
      const failures = report.semantic.differences.filter(d => d.blocking);
      assert.deepEqual(failures.map(d => [d.category, d.responseId, d.entityId]), [[entry.category, entry.response, entry.entity]]);
      assert.match(failures[0].reason, entry.reason);
    } finally {
      const restore = database();
      assert.equal(update(restore).run(original, paper.runId, node).changes, 1);
      restore.close();
    }
  });

  await t.test('an annotation appears under a role absent in the source', async () => {
    const file = path.join(f.target, 'ownclass.annotation.db');
    const db = new Database(file);
    const id = '%|' + paper.runId + '|' + first;
    const { evidence_json } = db.prepare('SELECT evidence_json FROM historical_node_annotations WHERE scope_key LIKE ? AND phase=?').get(id, 'scratch');
    const altered = { ...JSON.parse(evidence_json), phase: 'correction' };
    assert.equal(db.prepare(`INSERT INTO historical_node_annotations
      SELECT scope_key, 'correction', namespace_id, learner_opaque_id, run_id, origin_erasure_seq, ?
      FROM historical_node_annotations WHERE scope_key LIKE ? AND phase=?`)
      .run(JSON.stringify(altered), id, 'scratch').changes, 1);
    db.close();
    try {
      const { code, report } = await f.verifyTarget();
      assert.equal(code, 1, JSON.stringify(report));
      const [failure, ...other] = report.semantic.differences.filter(d => d.blocking);
      assert.equal(other.length, 0);
      assert.deepEqual([failure.category, failure.responseId, failure.entityId], ['annotation', responseId(2, 1), responseId(2, 1)]);
      assert.match(failure.reason, /No original annotation exists/);
    } finally {
      const restore = new Database(file);
      assert.equal(restore.prepare('DELETE FROM historical_node_annotations WHERE scope_key LIKE ? AND phase=?').run(id, 'correction').changes, 1);
      restore.close();
    }
  });
});

test('W3-R4 optional legacy scratch tables preserve authoritative declarations and exact bindings', async t => {
  const { makeLegacyInkEvidenceReaders } = await import('../../scripts/migrate-v2-ink-evidence.mjs');
  const cases = [
    { name: 'all tables populated', state: 'frozen', kind: 'declared' },
    { name: 'missing declaration table', sql: 'DROP TABLE submission_evidence', unrecorded: /No original submission_evidence table/ },
    { name: 'empty declaration table', sql: 'DELETE FROM submission_evidence', unrecorded: /No submission evidence row/ },
    { name: 'missing version table', sql: 'DROP TABLE note_versions', state: 'missing', reason: /note_versions table is missing/ },
    { name: 'empty version table', sql: 'DELETE FROM note_versions', state: 'missing', reason: /version row is missing/ },
    { name: 'version table has only the later edit', sql: "DELETE FROM note_versions WHERE revision=1", state: 'missing', reason: /version row is missing/ },
    { name: 'missing owner table', sql: 'DROP TABLE notes', state: 'legacy_unverified', reason: /notes table is missing/ },
    { name: 'empty owner table', sql: 'DELETE FROM notes', state: 'legacy_unverified', reason: /ownership row is missing/ },
    { name: 'both support tables missing', sql: 'DROP TABLE notes; DROP TABLE note_versions', state: 'missing', reason: /note_versions table is missing/ },
    { name: 'bound original body missing', sql: "UPDATE note_versions SET body_path='blobs/notes/not-present.json.gz' WHERE revision=1",
      state: 'missing', reason: /Referenced blob is missing/ },
  ];
  for (const entry of cases) await t.test(entry.name, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-scratch-shape-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const source = path.join(dir, 'source');
    sourceFixture(source);
    const db = new Database(path.join(source, 'tutor.db'));
    try {
      if (entry.sql) db.exec(entry.sql);
      const reader = makeLegacyInkEvidenceReaders(db, source, (database, name) =>
        database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined);
      const rows = db.prepare('SELECT * FROM responses WHERE attempt_id=? ORDER BY question_id').all(oldId(2));
      const inspected = rows.map(reader.inspectScratch);
      assert.deepEqual(rows.map(reader.readScratch), inspected.map(e => e.value));
      if (entry.unrecorded) {
        for (const evidence of inspected) {
          assert.deepEqual([evidence.kind, evidence.value.state], ['unrecorded', 'legacy_unverified']);
          assert.match(evidence.value.reason, entry.unrecorded);
        }
        return;
      }

      const [sealed, none, missing, unknown] = inspected;
      assert.deepEqual([none.kind, none.value.state, missing.kind, missing.value.state, unknown.kind, unknown.value.state],
        ['declared', 'none', 'declared', 'missing', 'unrecorded', 'legacy_unverified']);
      assert.deepEqual([sealed.kind, sealed.value.state, sealed.entityId], [entry.kind ?? 'invalid', entry.state, oldId(851)]);
      if (entry.reason) assert.match(sealed.reason, entry.reason);
      else {
        assert.equal(sealed.value.revision, 1);
        assert.deepEqual(sealed.value.document, note([stroke]));
      }
    } finally {
      db.close();
    }
  });
});

test('W3-R4 import and verify distinguish preserved states from known sealed evidence loss', async t => {
  const controls = [
    { name: 'only explicit declarations, both support tables absent',
      sql: "UPDATE submission_evidence SET state='none',version_id=NULL WHERE state='frozen'; DROP TABLE notes; DROP TABLE note_versions",
      state: 'none' },
    { name: 'sealed link survives without its version table', sql: 'DROP TABLE note_versions', state: 'missing', reason: /note_versions table is missing/ },
    { name: 'sealed version and original hash survive without the owner table', sql: 'DROP TABLE notes',
      state: 'legacy_unverified', reason: /notes table is missing/ },
    { name: 'verified owner and version survive without the original body',
      sql: "UPDATE note_versions SET body_path='blobs/notes/not-present.json.gz' WHERE revision=1",
      state: 'missing', reason: /Referenced blob is missing/ },
  ];
  for (const entry of controls) await t.test(entry.name, async t => {
    const f = await fixture(t, source => {
      const db = new Database(path.join(source, 'tutor.db'));
      db.exec(entry.sql);
      db.close();
    });
    await f.restart();
    const paper = await f.record(2);
    const teacher = await f.detail(paper);
    const learner = await f.student('/api/student/attempts/' + paper.attemptId + '/context');
    assert.deepEqual(teacher.questions.map(q => q.scratchEvidence.state), [entry.state, 'none', 'missing', 'legacy_unverified']);
    for (const question of teacher.questions) {
      assert.deepEqual(learner.questionFacts.find(fact => fact.nodeId === question.questionId).scratchEvidence, question.scratchEvidence);
      assert.equal(question.hasScratch, false);
    }
    await f.stop();
    const verify = await f.verifyTarget();
    const expectedExit = entry.reason ? 1 : 0;
    assert.deepEqual([f.result.status, verify.code], [expectedExit, expectedExit]);
    for (const report of [f.report, verify.report]) {
      assert.equal(report.transport.complete, true);
      const failures = report.semantic.differences.filter(d => d.blocking);
      if (entry.reason) {
        assert.notEqual(report.status, 'VERIFIED_PASS');
        assert.deepEqual(failures.map(d => [d.category, d.responseId, d.entityId, d.status]),
          [['scratch', responseId(2, 1), oldId(851), 'insufficient_evidence']]);
        assert.match(failures[0].reason, entry.reason);
      } else {
        assert.equal(report.status, 'VERIFIED_PASS');
        assert.deepEqual(failures, []);
      }
    }
  });
});
