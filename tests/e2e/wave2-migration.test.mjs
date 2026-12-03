import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID, scryptSync } from 'node:crypto';
import test from 'node:test';
import Database from 'better-sqlite3';
import { toKernelSafeId } from '@ownclass/plugins';
import { serializeKernelInkDoc } from '@tutor/contract';

const teacherId = '20000000-0000-4000-8000-000000000001';
const learnerId = '20000000-0000-4000-8000-000000000002';
const password = 'Synthetic-only-123!';
const loginToken = 'wave2-synthetic-student-token';
const at = time => `2026-11-28T${time}:00.000Z`;
const startedAt = at('10:00');
const submittedAt = at('10:08');
const courseId = n => `22400000-0000-4000-8000-00000000000${n}`;
const paperId = n => `20200000-0000-4000-8000-000000000${String(n).padStart(3, '0')}`;
const choice = (id, stem, correct = 'A', options = ['甲', '乙']) => ({
  id, stemMd: stem, type: 'choice', difficulty: 1, hintCount: 0, knowledge: [], options: options.map(text => ({ text })),
  sourceMd: `::::question{id="${id}" type=choice difficulty=1}\n${stem}\n- [${correct === 'A' ? 'x' : ' '}] ${options[0]}\n- [${correct === 'B' ? 'x' : ' '}] ${options[1]}\n::::`,
});
const openQuestion = id => ({
  id, stemMd: `作答 ${id}`, type: 'solve', difficulty: 1, hintCount: 0, knowledge: [],
  sourceMd: `::::question{id="${id}" type=solve difficulty=1}\n作答 ${id}\n\n:::answer\n4\n:::\n::::`,
});
const correct = { auto_correct: 1, final_correct: 1 };
const response = (question, answer = 'A', fields = {}) => ({ question, answer, ...fields });

function sourceFixture(source, onlyPapers) {
  fs.mkdirSync(source);
  const db = new Database(path.join(source, 'tutor.db'));
  db.exec(`
    CREATE TABLE teachers (id, login_name, password_hash, created_at);
    CREATE TABLE students (id, teacher_id, display_name, link_token, link_enabled, password_enabled, created_at);
    CREATE TABLE library_folders (id, teacher_id, name, "order", created_at);
    CREATE TABLE courses (id, teacher_id, title, description, "order", created_at, archived_at);
    CREATE TABLE course_students (course_id, student_id, joined_at);
    CREATE TABLE lectures (id, teacher_id, title, "order", markdown);
    CREATE TABLE units (id, teacher_id, title, "order", updated_at, deleted_at, lecture_id);
    CREATE TABLE questions (id, teacher_id, unit_id, "order", source_md, deleted_at);
    CREATE TABLE course_items (id, course_id, item_type, ref_id, title, "order", visible, created_at, parent_id);
    CREATE TABLE assignments (id, teacher_id, course_id, unit_id, title, created_at, answer_release, due_at, allow_per_question_feedback, allow_redo);
    CREATE TABLE assignment_units (assignment_id, unit_id, "order");
    CREATE TABLE assignment_students (assignment_id, student_id, added_at, removed_at);
    CREATE TABLE attempts (id, student_id, source_type, assignment_id, course_id, unit_id, started_at, submitted_at, last_activity_at,
      status, feedback_mode, attempt_no, deadline_at, time_limit_sec, grace_period_sec);
    CREATE TABLE responses (id, attempt_id, question_id, unit_id, question_snapshot_json, answer_json, answered, submitted_at,
      grading_policy, auto_correct, final_correct, teacher_mark, teacher_comment, self_review_verdict, self_review_revision, self_review_at, answer_revision, question_version);
    CREATE TABLE memos (id, deleted_at, student_id, seq);
  `);
  const insert = (table, fields) => {
    const columns = Object.keys(fields).map(key => `"${key}"`).join(', ');
    db.prepare(`INSERT INTO ${table} (${columns}) VALUES (${Object.keys(fields).map(() => '?').join(', ')})`).run(...Object.values(fields));
  };
  const salt = '00112233445566778899aabbccddeeff';
  const key = scryptSync(password, Buffer.from(salt, 'hex'), 64).toString('hex');
  insert('teachers', { id: teacherId, login_name: 'wave2_teacher', password_hash: `scrypt$16384$8$1$${salt}$${key}`, created_at: startedAt });
  insert('students', { id: learnerId, teacher_id: teacherId, display_name: 'Wave 2 learner', link_token: loginToken, link_enabled: 1, password_enabled: 0, created_at: startedAt });
  for (const [n, title, order, archived] of [[2, '第二门', 2, false], [1, '第一门', 1, false], [3, '归档课', 0, true], [4, 'Zeta', 3, false], [5, 'Alpha', 3, false], [6, '非成员课程', 0, false]]) {
    insert('courses', { id: courseId(n), teacher_id: teacherId, title, description: '', order, archived_at: archived ? startedAt : null,
      created_at: at(`09:0${n === 2 ? 0 : n + 1}`) });
    if (n !== 6) insert('course_students', { course_id: courseId(n), student_id: learnerId, joined_at: startedAt });
  }
  function attempt(id, unitId, responses, fields = {}) {
    if (onlyPapers && !onlyPapers.includes(id)) return;
    const data = { id, student_id: learnerId, source_type: 'assignment', assignment_id: id, course_id: null, unit_id: unitId,
      started_at: startedAt, submitted_at: submittedAt, last_activity_at: submittedAt, status: 'submitted', feedback_mode: 'after_attempt', attempt_no: 1, ...fields };
    insert('attempts', data);
    responses.forEach(({ question, answer, ...facts }, row) => {
      const typedAnswer = answer === null ? null : question.type === 'choice'
        ? { kind: 'choice', index: answer.charCodeAt(0) - 65 } : { kind: 'final', finalAnswer: answer };
      insert('responses', { id: `${id}-${row}`, attempt_id: id, question_id: question.id, unit_id: unitId,
        question_snapshot_json: JSON.stringify(question), answer_json: typedAnswer === null ? null : JSON.stringify(typedAnswer), answered: Number(answer !== null),
        submitted_at: null, grading_policy: 'auto', auto_correct: null, final_correct: null, teacher_mark: null,
        teacher_comment: null, self_review_verdict: null, self_review_revision: 0, self_review_at: null, answer_revision: 1, question_version: 3, ...facts });
    });
  }
  function assignment(n, name, current, historical, { attemptFields, retired = [], release = 'on_submit' } = {}) {
    const id = paperId(n);
    const unitId = `wave2_u${n}`;
    insert('units', { id: unitId, teacher_id: teacherId, title: `Wave2 unit ${n}`, order: n, updated_at: at('10:15'), deleted_at: null });
    [...current, ...retired].forEach((q, order) => insert('questions', { id: q.id, teacher_id: teacherId, unit_id: unitId, order,
      source_md: q.sourceMd, deleted_at: order < current.length ? null : at('10:15') }));
    insert('assignments', { id, teacher_id: teacherId, unit_id: unitId, title: name, created_at: startedAt,
      answer_release: release, due_at: release === 'after_due' ? at('11:00') : null, allow_per_question_feedback: 1, allow_redo: 1 });
    insert('assignment_units', { assignment_id: id, unit_id: unitId, order: 0 });
    insert('assignment_students', { assignment_id: id, student_id: learnerId, added_at: startedAt });
    attempt(id, unitId, historical, attemptFields);
  }
  const old = choice('same_id', '一加一', 'A', ['二', '三']);
  old.sourceMd = old.sourceMd.replace('id="same_id" ', '');
  const newer = choice('same_id', '一加二', 'B', ['二', '三']);
  const stable = choice('stable', '没改题', 'A');
  const retired = choice('retired_only', '退役原题', 'A');
  const replacement = choice('new_only', '未作答的新题', 'B');
  assignment(1, '同号改题', [newer], [response(old, 'A', correct)]);
  assignment(2, '未改对照', [stable], [response(stable, 'A', correct)]);
  assignment(3, '同位换题', [replacement], [response(retired, 'A', correct)], { retired: [retired] });
  assignment(4, '首插调序', [choice('inserted', '首插题', 'B'), replacement, stable], [
    response(retired, 'A', correct), response(stable, 'A', correct),
  ], { retired: [retired] });
  assignment(5, '缺快照', [newer], [response(old, 'A', { ...correct, question_snapshot_json: null })]);
  assignment(6, '坏快照', [newer], [response(old, 'A', { ...correct, question_snapshot_json: '{}' })]);
  const collisionA = choice('故意冲突', '冲突的原始号');
  const collisionB = choice(toKernelSafeId(collisionA.id, 'q'), '冲突的规范化号');
  assignment(7, 'ID 规范化碰撞', [collisionB], [response(collisionA, 'A', correct), response(collisionB, 'A', correct)]);
  const inFlight = { status: 'draft', submitted_at: null, last_activity_at: at('10:03') };
  assignment(8, '限时旧卷', [stable], [response(stable, 'A')], {
    attemptFields: { ...inFlight, deadline_at: at('10:05'), time_limit_sec: 300 },
  });
  assignment(9, '不限时对照', [stable], [response(stable, null)], { attemptFields: inFlight });
  assignment(10, '须教师批改', [openQuestion('m1'), openQuestion('m2')], [
    response(openQuestion('m1'), '4', { grading_policy: 'manual_only' }),
    response(openQuestion('m2'), '5', { grading_policy: 'manual_only' }),
  ]);
  const self = { grading_policy: 'reference_self' };
  const selfCorrect = { ...self, self_review_verdict: 'correct', self_review_at: at('10:09'), self_review_revision: 2 };
  const teacherCorrect = { grading_policy: 'manual_only', teacher_mark: 'correct', teacher_comment: '论据充分', final_correct: 1 };
  assignment(11, '自评', ['s1', 's2', 's3'].map(openQuestion), [
    response(openQuestion('s1'), '已自评', selfCorrect), response(openQuestion('s2'), '待自评', self),
    response(openQuestion('s3'), '已批', teacherCorrect),
  ]);
  assignment(12, '晚公布自评', ['s4', 's5'].map(openQuestion), [
    response(openQuestion('s4'), '覆盖', { ...selfCorrect, teacher_mark: 'wrong', teacher_comment: '暂不公布', final_correct: 0 }),
    response(openQuestion('s5'), '从未自评', self),
  ], { release: 'after_due' });
  assignment(13, '待公布教师意见', [stable, openQuestion('m3')], [
    response(stable, 'B', { auto_correct: 0, ...teacherCorrect, grading_policy: 'auto', teacher_comment: '暂不公布的论据' }),
    response(openQuestion('m3'), '未批', { grading_policy: 'manual_only' }),
  ], { release: 'after_due' });
  const conflicted = choice('conflict', '冲突题干甲');
  const conflictingDsl = choice('conflict', '冲突题干乙');
  assignment(14, '同号题干快照冲突', [conflictingDsl], [
    response({ ...conflicted, sourceMd: conflictingDsl.sourceMd }, 'A', correct),
  ]);
  assignment(15, '整个卷都缺少冻结行', [newer], []);
  const shortGrace = { ...inFlight, time_limit_sec: 300, grace_period_sec: 20 };
  assignment(16, '截止前未保存的题', [stable], [response(stable, null, { answer_revision: 0 })], { attemptFields: shortGrace });
  const legacyStem = `${stable.stemMd}\r\n- [x] 甲\r\n- [ ] 乙`;
  assignment(17, '冻结判定和参考项不同', [stable], [response({ ...stable, stemMd: legacyStem }, 'B', correct)]);
  const otherCollision = choice('第二组碰撞', '另一组原始号');
  const otherNormalized = choice(toKernelSafeId(otherCollision.id, 'q'), '另一组规范化号');
  const collisions = [collisionA, collisionB, otherCollision, otherNormalized];
  assignment(20, '两个独立冲突组', [stable], collisions.map(q => response(q, 'A', correct)));
  assignment(21, '二十秒宽限', [stable], [response(stable)], { attemptFields: shortGrace });
  assignment(22, '零秒宽限', [stable], [response(stable)], { attemptFields: { ...shortGrace, grace_period_sec: 0 } });
  assignment(23, '无旧响应且未保存', [stable], [], { attemptFields: shortGrace });
  assignment(24, '无旧响应但截止前保存', [stable], [], { attemptFields: shortGrace });
  assignment(25, '截止前保存手写', [openQuestion('timed_ink')], [], { attemptFields: shortGrace });
  attempt('old-wrong-practice', null, [
    response(choice('draft_only', '仅草稿'), 'A', { answer_revision: 4 }),
    response(choice('submitted_only', '已交题'), 'A', { ...correct, submitted_at: at('10:02') }),
    response(choice('blank_only', '空白题'), null, { answer_revision: 0 }),
  ], { ...inFlight, source_type: 'wrong', assignment_id: null, feedback_mode: 'per_question' });
  for (const [index, ref] of [2, 1].entries()) insert('course_items', {
    id: `22400000-0000-4000-8000-00000000001${index}`, course_id: courseId(1), item_type: 'unit',
    ref_id: `wave2_u${ref}`, title: `Unit ${ref}`, order: index, visible: 1, created_at: startedAt,
  });
  db.close();
}

const server = `
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { createOwnClassV3Server } from './apps/server/dist/v3-app.js';
const data = process.env.OWNCLASS_DATA_DIR;
process.env.OWNCLASS_SECRET_KEY = fs.readFileSync(path.join(data, 'secret.key'), 'utf8').trim();
const nowIso = () => fs.readFileSync(process.env.WAVE2_TEST_CLOCK, 'utf8');
const app = createOwnClassV3Server({
  databasePath: path.join(data, 'ownclass.db'), blobDir: path.join(data, 'blobs'), backupDir: path.join(data, 'backups'),
  sharedDir: path.join(data, 'shared'), clock: { nowIso, monotonicMs: () => Date.parse(nowIso()) },
});
const http = createServer(getRequestListener(app.app.fetch));
http.listen(0, '127.0.0.1', () => process.stdout.write(String(http.address().port) + '\\n'));
process.once('message', () => http.close(() => { app.close(); process.exit(0); }));
`;

async function fixture(t, onlyPapers) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-wave2-'));
  const source = path.join(dir, 'source');
  const target = path.join(dir, 'target');
  const time = path.join(dir, 'clock');
  const env = { ...process.env, OWNCLASS_DATA_DIR: target, WAVE2_TEST_CLOCK: time };
  delete env.OWNCLASS_SECRET_KEY;
  const tick = date => fs.writeFileSync(time, date);
  tick(at('10:20'));
  let proc;
  let base;
  let sc;
  let tc;
  async function stop() {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    const exit = once(proc, 'exit');
    proc.send('close');
    assert.deepEqual(await exit, [0, null]);
  }
  t.after(async () => { try { await stop(); } finally { fs.rmSync(dir, { recursive: true, force: true }); } });
  sourceFixture(source, onlyPapers?.map(paperId));
  const migrate = (destination = target) => spawnSync(process.execPath,
    ['scripts/migrate-v2-to-v3.mjs', '--source', source, '--target', destination],
    { encoding: 'utf8', env: { ...env, OWNCLASS_DATA_DIR: destination } });
  const migrated = migrate();
  assert.equal(migrated.signal, null);
  assert.ok(fs.existsSync(path.join(target, 'migration-reconciliation.json')), migrated.stderr || migrated.stdout);
  const report = JSON.parse(fs.readFileSync(path.join(target, 'migration-reconciliation.json'), 'utf8'));
  fs.renameSync(source, path.join(dir, 'offline'));
  async function http(role, url, data, { status = 200, method = data === undefined ? 'GET' : 'POST' } = {}) {
    const cookie = role === 'teacher' ? tc : role === 'student' ? sc : undefined;
    const r = await fetch(base + url, { method, headers: { ...(cookie ? { cookie, 'x-portal': role } : {}), 'content-type': 'application/json' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    const body = await r.json();
    assert.equal(r.status, status, url + ' ' + JSON.stringify(body));
    if (!role) return r.headers.get('set-cookie')?.split(';')[0];
    return body.data ?? body.value ?? body;
  }
  async function restart(data = target) {
    await stop();
    tc = undefined;
    sc = undefined;
    proc = spawn(process.execPath, ['--input-type=module', '-e', server], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: { ...env, OWNCLASS_DATA_DIR: data },
    });
    let stderr = '';
    proc.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
    const port = await Promise.race([
      once(proc.stdout, 'data').then(([data]) => String(data).trim()),
      once(proc, 'exit').then(() => { throw new Error(stderr || 'test server exited'); }),
    ]);
    assert.match(port, /^\d+$/);
    base = `http://127.0.0.1:${port}`;
    sc = await http(null, '/api/auth/student-link-login', { loginToken });
    tc = await http(null, '/api/public/teacher/login', { loginName: 'wave2_teacher', password });
    assert.ok(tc && sc);
  }
  await restart();
  const student = (...args) => http('student', ...args);
  const teacher = (...args) => http('teacher', ...args);
  const records = async () => (await student('/api/student/records')).records;
  const record = async n => (await records()).find(r => r.assignmentId === paperId(n));
  const detail = row => teacher(`/api/teacher/attempts/${row.attemptId}`);
  const boot = async runId => student(`/api/kernel/runs/${runId}/bootstrap`);
  const view = runId => student(`/api/kernel/runs/${runId}/view`);
  const verdict = async (role, runId, projected, value, options = {}) => {
    const delivery = projected.attempts.flatMap(a => a.deliveries).at(-1);
    const { slotId } = delivery.entries[0];
    return http(role, `/api/kernel/runs/${runId}/commands`, {
      kind: 'record_verdict', action: 'assert', lane: 'manual', expectedRevision: 'append_only',
      runId, operationId: randomUUID(), target: { scope: 'slot', deliveryId: delivery.factId, slotId, unitId: `auto_${slotId}` },
      outcome: value, ...options.details,
    }, { status: options.status ?? 200 });
  };
  const assignment = n => student(`/api/student/assignments/${paperId(n)}/session`);
  const open = (n, options) => student(`/api/student/assignments/${paperId(n)}/attempt`, options);
  const submit = (n, runId) => student(`/api/student/assignments/${paperId(n)}/submit`, { runId });
  const delivery = (runId, node, data = 'A', options) => student(`/api/kernel/runs/${runId}/commands`, {
    kind: 'submit_delivery', operationId: randomUUID(), runId, nodeId: node.nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: data } }],
  }, options);
  const repeat = () => {
    const second = path.join(dir, 'target-repeat');
    fs.renameSync(path.join(dir, 'offline'), source);
    try { const result = migrate(second); assert.ok(fs.existsSync(path.join(second, 'migration-reconciliation.json')), result.stderr); return second; }
    finally { fs.renameSync(source, path.join(dir, 'offline')); }
  };
  return { tick, restart, repeat, report, migrationExit: migrated.status, student, teacher, records, record, detail, view, boot, assignment, open, submit, delivery, verdict };
}

function nodesByQuestion(boot) {
  return Object.fromEntries(boot.spec.nodes.flatMap(node => {
    const ref = node.slots.find(slot => slot.itemRef)?.itemRef;
    const item = boot.publicItems.find(item => ref && item.itemId === ref.itemId && item.version === ref.version);
    return item?.publicPayload?.id ? [[item.publicPayload.id, { node, item }]] : [];
  }));
}

test('#204 restored deadline, unlimited and native timed control', async t => {
  const f = await fixture(t);
  const old = (await f.assignment(8)).attempt;
  const unlimited = (await f.assignment(9)).attempt;
  assert.deepEqual([old.view.effectiveDeadline, old.view.deadlinePassed], [at('10:05'), true]);
  assert.deepEqual([unlimited.view.effectiveDeadline ?? null, unlimited.view.deadlinePassed], [null, false]);
  const next = await f.open(2, { redo: true, timeLimitMinutes: 5 });
  assert.equal(next.view.effectiveDeadline, at('10:25'));
  const timedNode = nodesByQuestion(await f.boot(old.runId)).stable.node;
  const canDeliver = async () => (await f.assignment(8)).attempt.view.nodes[timedNode.nodeId].allowedCommands.includes('submit_delivery');
  const draftUrl = `/api/kernel/runs/${old.runId}/answer-drafts/${timedNode.nodeId}/${timedNode.slots[0].slotId}`;
  f.tick(at('10:04'));
  assert.equal((await f.assignment(8)).attempt.view.deadlinePassed, false);
  assert.equal(await canDeliver(), true);
  assert.deepEqual(await f.student(draftUrl), { revision: 1, value: JSON.stringify({ kind: 'choice', index: 0 }) });
  assert.deepEqual(await f.student(draftUrl, { expectedRevision: 1, value: JSON.stringify({ kind: 'choice', index: 1 }) }, { method: 'PUT' }), { revision: 2, value: JSON.stringify({ kind: 'choice', index: 1 }) });
  f.tick(at('10:05'));
  assert.equal((await f.assignment(8)).attempt.view.deadlinePassed, true);
  assert.equal(await canDeliver(), true);
  await f.student(draftUrl, { expectedRevision: 2, value: 'A' }, { method: 'PUT', status: 409 });
  await f.delivery(old.runId, timedNode, 'A', { status: 409 });
  f.tick(at('10:14'));
  assert.equal(await canDeliver(), true);
  await f.delivery(old.runId, timedNode, 'B');
  f.tick(at('10:15'));
  assert.equal(await canDeliver(), false);
  await f.delivery(old.runId, timedNode, 'B', { status: 400 });
  await f.submit(8, old.runId);
  await f.delivery(old.runId, timedNode, 'B', { status: 409 });
  await f.restart();
  assert.equal((await f.assignment(8)).attempt.view.effectiveDeadline, at('10:05'));
  await f.restart(f.repeat());
  const untouched = (await f.assignment(8)).attempt;
  assert.equal(untouched.view.effectiveDeadline, at('10:05'));
  const untouchedNode = nodesByQuestion(await f.boot(untouched.runId)).stable.node;
  const untouchedView = untouched.view.nodes[untouchedNode.nodeId];
  assert.equal(untouchedView.completed, false);
  assert.equal(untouchedView.allowedCommands.includes('submit_delivery'), false);
  await f.delivery(untouched.runId, untouchedNode, 'A', { status: 400 });
  assert.equal((await f.view(untouched.runId)).nodes[untouchedNode.nodeId].attempts?.length ?? 0, 0);
});

test('#224 migrated native course order, ties, archives and membership', async t => {
  const f = await fixture(t);
  const visible = async () => (await f.student('/api/student/courses')).courses.map(c => c.name);
  const expected = ['第一门', '第二门', 'Alpha', 'Zeta'];
  assert.deepEqual(await visible(), expected);
  const first = await f.teacher(`/api/teacher/courses/${courseId(1)}`);
  assert.deepEqual(first.items.map(item => [item.title, item.order]), [['Unit 2', 0], ['Unit 1', 1]]);
  const visibleItems = (await f.student(`/api/student/courses/${courseId(1)}`)).items;
  assert.deepEqual(visibleItems.map(item => item.order), [0, 1]);
  const checkTeacher = async () => {
    const { courses } = await f.teacher('/api/teacher/courses');
    assert.deepEqual(courses.filter(c => c.memberIds.includes(learnerId)).map(c => c.name), await visible());
    assert.equal(courses.find(c => c.name === '第一门').order, 1);
  };
  await checkTeacher();
  const second = await f.teacher('/api/teacher/courses', { title: 'Native Second', order: 9 }, { status: 201 });
  const native = await f.teacher('/api/teacher/courses', { title: 'Native First', order: 8 }, { status: 201 });
  for (const c of [second, native]) {
    await f.teacher(`/api/teacher/courses/${c.id}/members`, { studentIds: [learnerId] });
  }
  assert.deepEqual(await visible(), [...expected, 'Native First', 'Native Second']);
  await f.teacher(`/api/teacher/courses/${second.id}`, { order: 7 }, { method: 'PATCH' });
  await f.teacher(`/api/teacher/courses/${second.id}`, { order: -1 }, { method: 'PATCH', status: 400 });
  await f.restart();
  assert.deepEqual(await visible(), [...expected, 'Native Second', 'Native First']);
  await checkTeacher();
});

test('#200 saved/turned in/blank and a whole submitted paper', async t => {
  const f = await fixture(t);
  const wrong = (await f.records()).find(r => r.sourceType === 'wrong');
  assert.ok(wrong);
  const getDraftUrl = async runId => {
    const { node } = nodesByQuestion(await f.boot(runId)).draft_only;
    return `/api/kernel/runs/${runId}/answer-drafts/${node.nodeId}/${node.slots[0].slotId}`;
  };
  async function compare(runId, expectedDraft) {
    const nodes = nodesByQuestion(await f.boot(runId));
    const view = await f.view(runId);
    const states = ['draft_only', 'submitted_only', 'blank_only'].map(id => view.nodes[nodes[id].node.nodeId]);
    assert.deepEqual(states.map(n => [n.attempts?.flatMap(a => a.deliveries).length ?? 0, n.completed]), [[0, false], [1, true], [0, false]]);
    assert.equal(states[0].feedback?.verdictFields?.outcome, undefined);
    assert.equal(states[1].feedback?.verdictFields?.outcome, 'correct');
    assert.deepEqual(await f.student(await getDraftUrl(runId)), expectedDraft);
    const whole = await f.record(2);
    const wholeNode = nodesByQuestion(await f.boot(whole.runId)).stable.node;
    assert.equal(whole.score, 100);
    assert.equal((await f.view(whole.runId)).nodes[wholeNode.nodeId].attempts.flatMap(a => a.deliveries).length, 1);
  }
  await compare(wrong.runId, { revision: 4, value: JSON.stringify({ kind: 'choice', index: 0 }) });
  const draftUrl = await getDraftUrl(wrong.runId);
  await f.teacher(draftUrl, undefined, { status: 403 });
  assert.deepEqual(await f.student(draftUrl, { expectedRevision: 4, value: 'B' }, { method: 'PUT' }), { revision: 5, value: 'B' });
  assert.deepEqual(await f.student(draftUrl, { expectedRevision: 4, value: 'A' }, { method: 'PUT', status: 409 }), { revision: 5, value: 'B' });
  await f.restart();
  await compare(wrong.runId, { revision: 5, value: 'B' });
  await f.restart(f.repeat());
  const replayed = (await f.records()).find(r => r.sourceType === 'wrong');
  await compare(replayed.runId, { revision: 4, value: JSON.stringify({ kind: 'choice', index: 0 }) });
  await f.restart();
  await compare(wrong.runId, { revision: 5, value: 'B' });
});

test('#202 same ID retains original frozen version and score; current version stays current', async t => {
  const f = await fixture(t);
  const changed = await f.record(1);
  const control = await f.record(2);
  const original = (await f.detail(changed)).questions[0];
  assert.deepEqual([original.publicQuestion.stemMd, original.publicQuestion.options, changed.score, control.score],
    ['一加一', ['二', '三'], 100, 100]);
  assert.equal(original.answer.index, 0);
  assert.equal(original.autoCorrect, true);
  const unchanged = (await f.detail(control)).questions[0];
  assert.deepEqual([unchanged.publicQuestion.stemMd, unchanged.answer.index, unchanged.autoCorrect], ['没改题', 0, true]);
  const studentOld = nodesByQuestion(await f.boot(changed.runId)).same_id;
  assert.equal(studentOld.item.publicPayload.stemMd, '一加一');
  const next = await f.open(1, { redo: true });
  const current = nodesByQuestion(await f.boot(next.runId)).same_id;
  assert.equal(current.item.publicPayload.stemMd, '一加二');
  assert.notEqual(current.item.itemId, studentOld.item.itemId);
  await f.delivery(next.runId, current.node, 'B');
  assert.equal((await f.submit(1, next.runId)).view.summary.numerator, 1);
  for (const n of [5, 6]) {
    assert.ok(f.report.needsReview.some(e => e.attemptId === paperId(n) && e.responseId), `missing/invalid snapshot must be reconciled for ${paperId(n)}`);
    assert.equal((await f.record(n))?.score ?? null, null);
  }
});

test('#203 retired identities, inserted/reordered replacements, collision and repeat', async t => {
  const f = await fixture(t);
  for (const [n, ids] of [[3, ['retired_only']], [4, ['retired_only', 'stable']]]) {
    const row = await f.record(n);
    const boot = await f.boot(row.runId);
    assert.deepEqual(Object.keys(nodesByQuestion(boot)), ids);
    assert.equal(row.score, 100);
    const detail = await f.detail(row);
    assert.equal(detail.questions[0].publicQuestion.stemMd, '退役原题');
    assert.equal(detail.questions[0].answer.index, 0);
    const next = await f.open(n, { redo: true });
    const nodes = nodesByQuestion(await f.boot(next.runId));
    assert.ok(nodes.new_only);
    assert.equal((await f.view(next.runId)).nodes[nodes.new_only.node.nodeId].attempts?.length ?? 0, 0);
  }
  assert.equal(f.report.status, 'NEEDS_REVIEW');
  assert.ok(f.report.needsReview.some(e => e.attemptId === paperId(7) && /colliding normalized/.test(e.reason)), 'collision has an explicit reconciliation entry');
  assert.equal((await f.record(7))?.score ?? null, null);
  await f.restart(f.repeat());
  assert.equal((await f.record(3)).score, 100);
  const r = await f.record(3);
  assert.equal(Object.values((await f.view(r.runId)).nodes)[0].attempts.flatMap(a => a.deliveries).length, 1);
});

test('#225 and #205 manual-only written replies remain pending with no historical automatic grade', async t => {
  const f = await fixture(t);
  const row = await f.record(10);
  const detail = await f.detail(row);
  assert.deepEqual([row.status, row.score, detail.status, detail.pendingCount], ['submitted', null, 'submitted', 2]);
  assert.deepEqual(detail.questions.map(q => [q.answer.finalAnswer, q.autoCorrect, q.finalCorrect, q.teacherMark]), [
    ['4', null, null, null], ['5', null, null, null],
  ]);
  assert.deepEqual(row.resultCounts, { correctCount: 0, totalCount: 2, pendingCount: 2, pendingSelfReviewCount: 0 });
  const boot = await f.boot(row.runId);
  const first = boot.initialView.nodes[nodesByQuestion(boot).m1.node.nodeId];
  await f.verdict('student', row.runId, first, 'correct', { status: 409 });
  assert.equal((await f.detail(row)).pendingCount, 2);
  await f.verdict('teacher', row.runId, first, 'correct');
  const partial = await f.detail(row);
  assert.deepEqual([partial.correctCount, partial.pendingCount, partial.scoreFinal], [1, 1, null]);
  assert.deepEqual(partial.questions.map(q => [q.autoCorrect, q.finalCorrect, q.teacherMark]), [
    [null, true, 'correct'], [null, null, null],
  ]);
  assert.equal((await f.record(10)).score, null);
  assert.equal((await f.record(2)).score, 100);
  const next = await f.open(10, { redo: true });
  const fresh = nodesByQuestion(await f.boot(next.runId));
  await f.delivery(next.runId, fresh.m1.node, '4');
  await f.delivery(next.runId, fresh.m2.node, '5');
  assert.equal((await f.submit(10, next.runId)).view.summary.numerator, 1);
});

test('#205 preserves self, teacher and pending self-review independently', async t => {
  const f = await fixture(t);
  const row = await f.record(11);
  const detail = await f.detail(row);
  assert.deepEqual([detail.correctCount, detail.pendingCount, detail.selfReviewPendingCount], [2, 0, 1]);
  assert.deepEqual(detail.questions.map(q => [q.gradingPolicy, q.selfReview, q.finalCorrect, q.teacherMark]), [
    ['reference_self', { verdict: 'correct', at: at('10:09'), revision: 2 }, null, null],
    ['reference_self', null, null, null],
    ['manual_only', null, true, 'correct'],
  ]);
  assert.deepEqual(row.resultCounts, { correctCount: 2, totalCount: 3, pendingCount: 0, pendingSelfReviewCount: 1 });
  assert.equal(row.score, null);
  const blind = await f.record(12);
  assert.equal(blind.answersReleased, false);
  assert.equal(blind.score, null);
  assert.equal(blind.resultCounts, null);
  const blindTeacher = await f.detail(blind);
  assert.deepEqual(blindTeacher.questions.map(q => [q.selfReview?.revision ?? null, q.finalCorrect, q.teacherMark]), [[2, false, 'wrong'], [null, null, null]]);
  assert.equal(blindTeacher.selfReviewPendingCount, 1);
  const blindBoot = await f.boot(blind.runId);
  assert.doesNotMatch(JSON.stringify(blindBoot), /legacy-self|暂不公布/);
  assert.equal(blindBoot.historicalReview, undefined);
  const pendingNode = nodesByQuestion(blindBoot).s5.node;
  const pendingView = blindBoot.initialView.nodes[pendingNode.nodeId];
  const selfDetails = { lane: 'self', expectedRevision: 0, operationId: randomUUID() };
  await f.verdict('student', blind.runId, pendingView, 'correct', { status: 409, details: selfDetails });
  f.tick(at('11:01'));
  const published = await f.record(12);
  assert.equal(published.resultCounts.correctCount, 0);
  assert.equal(published.resultCounts.pendingSelfReviewCount, 1);
  const nodes = nodesByQuestion(await f.boot(blind.runId));
  assert.equal((await f.view(blind.runId)).nodes[nodes.s4.node.nodeId].feedback.verdictFields.outcome, 'incorrect');
  const publishedBoot = await f.boot(blind.runId);
  assert.equal(publishedBoot.historicalReview[nodes.s4.node.nodeId].selfReviewAllowed, false);
  assert.equal(publishedBoot.historicalReview[nodes.s5.node.nodeId].selfReviewAllowed, true);
  await f.verdict('student', blind.runId, publishedBoot.initialView.nodes[nodes.s4.node.nodeId], 'correct', { status: 409, details: selfDetails });
  await f.verdict('student', blind.runId, pendingView, 'correct', { details: selfDetails });
  await f.verdict('student', blind.runId, pendingView, 'correct', { details: selfDetails });
  const updated = await f.detail(blind);
  assert.equal(updated.questions[1].selfReview.revision, 1);
  assert.equal(updated.selfReviewPendingCount, 0);
  assert.equal(updated.correctCount, 1);
  assert.equal(updated.scoreFinal, null);
  const initial = await f.boot(row.runId);
  const priorSelf = initial.initialView.nodes[nodesByQuestion(initial).s1.node.nodeId];
  await f.verdict('teacher', row.runId, priorSelf, 'incorrect', { details: { rationale: '复核改判' } });
  const overridden = await f.detail(row);
  assert.deepEqual([overridden.questions[0].selfReview.revision, overridden.questions[0].teacherMark, overridden.correctCount], [2, 'wrong', 1]);
  assert.equal((await f.record(11)).resultCounts.correctCount, 1);
});

test('#206 and #205 restore teacher marks and rationale without leaking them before publication', async t => {
  const f = await fixture(t);
  const row = await f.record(13);
  const detail = await f.detail(row);
  assert.deepEqual(detail.questions.map(q => [q.autoCorrect, q.finalCorrect, q.teacherMark, q.teacherComment]), [
    [false, true, 'correct', '暂不公布的论据'], [null, null, null, null],
  ]);
  assert.equal(row.answersReleased, false);
  assert.doesNotMatch(JSON.stringify(await f.boot(row.runId)), /暂不公布的论据/);
  const releasedReview = await f.detail(await f.record(11));
  assert.equal(releasedReview.questions.find(q => q.teacherMark).teacherComment, '论据充分');
  const native = await f.open(13, { redo: true });
  const initial = nodesByQuestion(await f.boot(native.runId));
  await f.delivery(native.runId, initial.stable.node, 'B');
  await f.delivery(native.runId, initial.m3.node, '4');
  await f.submit(13, native.runId);
  const nativeBefore = await f.view(native.runId);
  await f.verdict('teacher', native.runId, nativeBefore.nodes[initial.stable.node.nodeId], 'correct', {
    details: { rationale: 'v3 原生评语' },
  });
  const nativeRow = (await f.records()).find(r => r.runId === native.runId);
  assert.deepEqual((await f.detail(nativeRow)).questions.map(q => [q.autoCorrect, q.finalCorrect, q.teacherMark, q.teacherComment]), [
    [false, true, 'correct', 'v3 原生评语'], [true, true, null, null],
  ]);
  assert.doesNotMatch(JSON.stringify(await f.boot(native.runId)), /v3 原生评语/);
  await f.restart();
  assert.deepEqual(await f.detail(row), detail);
  f.tick(at('11:01'));
  const migrated = await f.boot(row.runId);
  assert.equal(migrated.historicalReview[nodesByQuestion(migrated).stable.node.nodeId].teacherComment, '暂不公布的论据');
  assert.equal((await f.view(native.runId)).summary.numerator, 2);
});


test('#202 contradictory public stems and submitted papers without frozen rows are quarantined', async t => {
  const f = await fixture(t, [14, 15, 17]);
  await f.restart();
  assert.equal(f.migrationExit, 1);
  assert.equal(f.report.status, 'NEEDS_REVIEW');
  assert.deepEqual(f.report.needsReview.map(({ attemptId, responseId, questionId, reason }) => [
    attemptId, responseId ?? null, questionId ?? null, reason,
  ]), [
    [paperId(14), `${paperId(14)}-0`, 'conflict', 'Frozen public stemMd did not match its DSL source'],
    [paperId(15), null, null, 'Submitted legacy attempt has no frozen question rows'],
  ]);
  for (const n of [14, 15]) {
    assert.equal(await f.record(n), undefined);
    assert.equal((await f.teacher(`/api/teacher/attempts?assignmentId=${paperId(n)}`)).attempts.length, 0);
    assert.equal((await f.assignment(n)).attempt, null);
  }
  const valid = await f.record(17);
  assert.equal(valid.score, 100);
  const [question] = (await f.detail(valid)).questions;
  assert.deepEqual([question.publicQuestion.stemMd, question.answer.index, question.autoCorrect], ['没改题', 1, true]);
  assert.equal(nodesByQuestion(await f.boot(valid.runId)).stable.item.publicPayload.stemMd, '没改题');
  const reopened = await f.open(15, {});
  assert.equal(nodesByQuestion(await f.boot(reopened.runId)).same_id.item.publicPayload.stemMd, '一加二');
});

test('#203 review lists every response in both normalized-ID collision groups', async t => {
  const f = await fixture(t, [20]);
  await f.restart();
  assert.equal(f.migrationExit, 1);
  assert.equal(f.report.status, 'NEEDS_REVIEW');
  const issues = f.report.needsReview.filter(issue => issue.attemptId === paperId(20));
  assert.deepEqual(issues.map(issue => issue.responseId), [0, 1, 2, 3].map(i => `${paperId(20)}-${i}`));
  assert.ok(issues.every(issue => /colliding normalized question identity/.test(issue.reason)));
  assert.equal(issues[0].reason, issues[1].reason);
  assert.equal(issues[2].reason, issues[3].reason);
  assert.notEqual(issues[0].reason, issues[2].reason);
  assert.equal(await f.record(20), undefined);
  assert.equal((await f.teacher(`/api/teacher/attempts?assignmentId=${paperId(20)}`)).attempts.length, 0);
});

async function inspectTimedAssignment(f, number, expected, deadline = at('10:05'), questionId = 'stable') {
  const attempt = (await f.assignment(number)).attempt;
  const boot = await f.boot(attempt.runId);
  const { node } = nodesByQuestion(boot)[questionId];
  for (const view of [attempt.view, boot.initialView, await f.view(attempt.runId)]) {
    const projected = view.nodes[node.nodeId];
    assert.equal(view.effectiveDeadline, deadline);
    assert.equal(projected.allowedCommands.includes('submit_delivery'), expected);
    assert.equal(projected.canStartNewAttempt, expected);
  }
  return { runId: attempt.runId, node,
    draftUrl: `/api/kernel/runs/${attempt.runId}/answer-drafts/${node.nodeId}/${node.slots[0].slotId}` };
}

test('#204 projected delivery and command agree on usable drafts at the deadline and grace boundaries', async t => {
  const f = await fixture(t, [16, 21, 22]);
  f.tick('2026-11-28T10:04:59.000Z');
  const onTime = await inspectTimedAssignment(f, 16, true);
  assert.deepEqual(await f.student(onTime.draftUrl), { revision: 0, value: null });
  await f.delivery(onTime.runId, onTime.node);

  await f.restart(f.repeat());
  f.tick(at('10:05'));
  const noDraft = await inspectTimedAssignment(f, 16, false);
  assert.deepEqual(await f.student(noDraft.draftUrl), { revision: 0, value: null });
  assert.equal((await f.delivery(noDraft.runId, noDraft.node, 'A', { status: 409 })).error.code, 'DRAFT_REQUIRED');
  const noGrace = await inspectTimedAssignment(f, 22, false);
  await f.delivery(noGrace.runId, noGrace.node, 'A', { status: 400 });
  f.tick('2026-11-28T10:05:19.000Z');
  const usableDraft = await inspectTimedAssignment(f, 21, true);
  assert.equal((await f.delivery(usableDraft.runId, usableDraft.node, 'B', { status: 409 })).error.code, 'DRAFT_REQUIRED');
  await f.delivery(usableDraft.runId, usableDraft.node);

  await f.restart();
  f.tick('2026-11-28T10:05:20.000Z');
  const expired = await inspectTimedAssignment(f, 21, false);
  await f.delivery(expired.runId, expired.node, 'A', { status: 400 });
  assert.equal((await f.view(expired.runId)).nodes[expired.node.nodeId].attemptCount, 0);
});


test('#204 in-flight imports with zero source response rows use the same grace policy', async t => {
  const f = await fixture(t, [23, 24]);
  assert.equal(f.migrationExit, 0);
  assert.deepEqual(f.report.needsReview, []);
  await f.restart();

  const before = '2026-11-28T10:04:59.000Z';
  f.tick(before);
  const saved = await inspectTimedAssignment(f, 24, true);
  const draft = { revision: 1, value: 'A' };
  const save = { expectedRevision: 0, value: draft.value };
  assert.deepEqual(await f.student(saved.draftUrl, save, { method: 'PUT' }), draft);
  const native = await f.open(2, { timeLimitMinutes: 1 });

  f.tick('2026-11-28T10:05:10.000Z');
  const empty = await inspectTimedAssignment(f, 23, false);
  assert.deepEqual(await f.student(empty.draftUrl), { revision: 0, value: null });
  await f.student(empty.draftUrl, save, { method: 'PUT', status: 409 });
  assert.equal((await f.delivery(empty.runId, empty.node, 'A', { status: 409 })).error.code, 'DRAFT_REQUIRED');
  const untouched = (await f.view(empty.runId)).nodes[empty.node.nodeId];
  assert.equal(untouched.attemptCount, 0);
  assert.equal(untouched.feedback?.verdictFields?.outcome, undefined);

  const eligible = await inspectTimedAssignment(f, 24, true);
  assert.deepEqual(await f.student(eligible.draftUrl), draft);
  await f.delivery(eligible.runId, eligible.node, 'B', { status: 409 });
  assert.equal((await f.delivery(eligible.runId, eligible.node)).fact.kind, 'delivery');

  f.tick('2026-11-28T10:06:10.000Z');
  const fresh = await inspectTimedAssignment(f, 2, true, '2026-11-28T10:05:59.000Z');
  assert.equal(fresh.runId, native.runId);
  assert.deepEqual(await f.student(fresh.draftUrl), { revision: 0, value: null });
  await f.delivery(fresh.runId, fresh.node);

  await f.restart(f.repeat());
  f.tick(before);
  const onTimeEmpty = await inspectTimedAssignment(f, 23, true);
  assert.deepEqual(await f.student(onTimeEmpty.draftUrl), { revision: 0, value: null });
  await f.delivery(onTimeEmpty.runId, onTimeEmpty.node);
  const repeatSaved = await inspectTimedAssignment(f, 24, true);
  assert.deepEqual(await f.student(repeatSaved.draftUrl, save, { method: 'PUT' }), draft);
  f.tick('2026-11-28T10:05:20.000Z');
  const expired = await inspectTimedAssignment(f, 24, false);
  await f.delivery(expired.runId, expired.node, 'A', { status: 400 });
  assert.equal((await f.view(expired.runId)).nodes[expired.node.nodeId].attemptCount, 0);
});

test('#204 a pre-cutoff ink draft can be submitted from its frozen artifact during grace', async t => {
  const f = await fixture(t, [25]);
  f.tick('2026-11-28T10:04:59.000Z');
  const { runId, node, draftUrl } = await inspectTimedAssignment(f, 25, true, at('10:05'), 'timed_ink');
  const slot = node.slots.find(candidate => candidate.artifactDriverId === 'ownclass.ink');
  assert.ok(slot);
  const ink = {
    engine: 'ink-kit', logicalWidth: 1000, strokes: [{
      strokeId: 'answer-stroke', tool: 'pen', color: '#1d4ed8', width: 2.5,
      points: [{ x: 12, y: 40, pressure: 0.5, timestampMs: 1 }],
    }],
  };
  const url = draftUrl + (slot.acceptKinds.includes('scalar') ? '__ink' : '');
  const draft = { expectedRevision: 0, value: JSON.stringify({ kind: 'ink_draft_v1', ...ink }) };
  assert.deepEqual(await f.student(url, draft, { method: 'PUT' }), { revision: 1, value: draft.value });

  f.tick('2026-11-28T10:05:10.000Z');
  await inspectTimedAssignment(f, 25, true, at('10:05'), 'timed_ink');
  const ref = await f.student('/api/kernel/artifacts/freeze', { driverKey: 'ownclass.ink@1.0.0', rawContent: serializeKernelInkDoc(ink) });
  const delivery = await f.student(`/api/kernel/runs/${runId}/commands`, {
    kind: 'submit_delivery', operationId: randomUUID(), runId, nodeId: node.nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: slot.slotId, payload: { kind: 'artifact_ref', ref } }],
  });
  assert.equal(delivery.fact.entries[0].payload.ref.contentHash, ref.contentHash);
});

test('Grace submission uses the exact saved ink revision and locks scratch at the deadline', async t => {
  const f = await fixture(t, [25]);
  f.tick('2026-11-28T10:04:59.000Z');
  const { runId, node, draftUrl } = await inspectTimedAssignment(f, 25, true, at('10:05'), 'timed_ink');
  const slot = node.slots.find(candidate => candidate.artifactDriverId === 'ownclass.ink');
  const scope = { runId, nodeId: node.nodeId };
  const ink = { engine: 'atrament', logicalWidth: 1000, strokes: [{ tool: 'pen', color: '#111111', weight: 2,
    points: [{ x: 4, y: 6, p: 0.5, t: 1 }] }] };
  const freeze = () => f.student('/api/kernel/artifacts/freeze', { driverKey: 'ownclass.ink@1.0.0', ...scope, rawContent: ink });
  const original = await freeze();
  const another = await freeze();
  assert.equal(original.contentHash, another.contentHash);
  assert.notEqual(original.revision, another.revision);
  const url = draftUrl + (slot.acceptKinds.includes('scalar') ? '__ink' : '');
  const value = JSON.stringify({ kind: 'frozen_ink_draft_v1', ref: original });
  await f.student(url, { expectedRevision: 0, value }, { method: 'PUT' });
  const scratchUrl = `/api/v3/scratch-drafts/${runId}/${node.nodeId}`;
  const write = { expectedRevision: 0, mutationId: 'before-cutoff', document: {
    version: 1, ink: { width: 1000, strokes: ink.strokes }, paperHeightLogical: 900, background: 'grid',
  } };
  await f.student(scratchUrl, write, { method: 'PUT' });
  f.tick(at('10:05'));
  await f.student(scratchUrl, { ...write, expectedRevision: 1, mutationId: 'at-cutoff' }, { method: 'PUT', status: 409 });
  assert.equal((await f.student(scratchUrl)).revision, 1);
  const operationId = randomUUID();
  const submit = (ref, status) => f.student(`/api/kernel/runs/${runId}/commands`, {
    kind: 'submit_delivery', ...scope, operationId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: slot.slotId, payload: { kind: 'artifact_ref', ref } }],
  }, { status });
  f.tick('2026-11-28T10:05:10.000Z');
  assert.equal((await submit(another, 409)).error.code, 'DRAFT_REQUIRED');
  assert.deepEqual((await submit(original, 200)).fact.entries[0].payload.ref, original);
});
