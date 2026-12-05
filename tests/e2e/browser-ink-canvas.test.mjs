import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, scryptSync } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test, { after, before } from 'node:test';
import { crc32, deflateSync, gzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { computeJcsDigest } from '@learning-kernel/core';
import { questionSchema } from '@tutor/contract';

const teacherId = '30100000-0000-4000-8000-000000000001';
const studentId = '30100000-0000-4000-8000-000000000002';
const otherId = '30100000-0000-4000-8000-000000000003';
const courseId = '30100000-0000-4000-8000-000000000004';
const oldId = (n) => `30100000-0000-4000-8000-${String(n + 100).padStart(12, '0')}`;
const responseId = (n, q) => oldId(1000 + 10 * n + q);
const unitId = 'w3-unit';
const password = 'Wave3-synthetic-only!';
const started = '2026-12-01T08:00:00.000Z';
const submitted = '2026-12-01T08:06:00.000Z';
const now = '2026-12-01T08:10:00.000Z';
const textOfMaterial = '甲班收到了二十八本书';
const materialSource = `::::material{id=books title="图书统计"}\n${textOfMaterial}\n\n第二段原文。\n::::`;
const groupSource = '::::group{id=group_a title="第一组"}\n::ref{material=books}\n::ref{question=q1}\n::ref{question=q2}\n::::';
const otherGroup = '::::group{id=group_b title="第二组"}\n::ref{material=books}\n::ref{question=q3}\n::::';
const questions = [1, 2, 3, 4].map((n) => ({
  id: `q${n}`,
  stemMd: `作答第 ${n} 题`,
  type: 'solve',
  difficulty: 1,
  hintCount: 0,
  knowledge: [],
  sourceMd: `::::question{id=q${n} type=solve difficulty=1}\n作答第 ${n} 题\n\n:::answer\n4\n:::\n::::`,
}));
const stroke = { tool: 'pen', color: '#102030', weight: 6, points: [{ x: 12, y: 34, p: 0.5, t: 0 }, { x: 56, y: 78, p: 0.8, t: 25 }] };
const later = { ...stroke, points: [{ x: 21, y: 43, p: 0.6, t: 0 }] };
const annotation = (strokes = [stroke]) => ({ version: 1, baseWidth: 600, baseHeight: 400, strokes });
const note = (strokes) => ({ version: 1, ink: { width: 1000, strokes }, paperHeightLogical: 900, background: 'grid' });
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const uint = (n) => { const data = Buffer.alloc(4); data.writeUInt32BE(n); return data; };

function makePng(width, height) {
  const scanlines = Buffer.alloc((width + 1) * height);
  const chunk = (type, data) => {
    const fields = Buffer.concat([Buffer.from(type), data]);
    return Buffer.concat([uint(data.length), fields, uint(crc32(fields))]);
  };
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', Buffer.concat([uint(width), uint(height), Buffer.from([8, 0, 0, 0, 0])])),
    chunk('IDAT', deflateSync(scanlines)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
const image = makePng(600, 400);

function seedLegacySource(dir) {
  fs.mkdirSync(dir);
  const db = new Database(path.join(dir, 'tutor.db'));
  db.exec(`
    CREATE TABLE teachers (id, login_name, password_hash, created_at);
    CREATE TABLE students (id, teacher_id, display_name, link_token, link_enabled, password_enabled, created_at);
    CREATE TABLE library_folders (id, teacher_id, name, "order", created_at);
    CREATE TABLE courses (id, teacher_id, title, description, "order", created_at, archived_at);
    CREATE TABLE course_students (course_id, student_id, joined_at);
    CREATE TABLE lectures (id, teacher_id, title, "order", markdown);
    CREATE TABLE units (id, teacher_id, title, "order", updated_at, deleted_at, lecture_id);
    CREATE TABLE questions (id, teacher_id, unit_id, "order", source_md, deleted_at);
    CREATE TABLE materials (id, teacher_id, unit_id, title, source_md, content_md, "order", deleted_at);
    CREATE TABLE question_groups (id, teacher_id, unit_id, title, source_md, "order", deleted_at);
    CREATE TABLE course_items (id, course_id, item_type, ref_id, title, "order", visible, created_at, parent_id);
    CREATE TABLE assignments (id, teacher_id, course_id, unit_id, title, created_at, answer_release, due_at, allow_per_question_feedback, allow_redo);
    CREATE TABLE assignment_units (assignment_id, unit_id, "order");
    CREATE TABLE assignment_students (assignment_id, student_id, added_at, removed_at);
    CREATE TABLE attempts (id, student_id, source_type, assignment_id, course_id, unit_id, started_at, submitted_at, last_activity_at,
      status, feedback_mode, attempt_no, deadline_at, time_limit_sec, grace_period_sec, active_sec);
    CREATE TABLE responses (id, attempt_id, question_id, unit_id, question_snapshot_json, answer_json, answered, submitted_at,
      grading_policy, auto_correct, final_correct, answer_revision, question_version, active_sec, student_flag, change_count, ink_id);
    CREATE TABLE annotation_bases (id, attempt_id, question_id, question_revision_id, phase, snapshot_hash,
      base_render_version, layout_json, image_path, image_hash, pixel_width, pixel_height, state);
    CREATE TABLE annotations (id, attempt_id, question_id, phase, base_id, revision, body_path, hash, stroke_count, point_count, sealed_at, updated_at);
    CREATE TABLE notes (id, attempt_id, question_id, question_revision_id, phase, current_revision, current_version_id);
    CREATE TABLE note_versions (id, note_id, revision, body_path, hash, stroke_count, point_count, paper_width, paper_height, server_saved_at, render_version);
    CREATE TABLE submission_evidence (id, attempt_id, question_id, state, version_id, recorded_at);
    CREATE TABLE ink (id, attempt_id, question_id, strokes_path, png_path, width, height, stroke_count, updated_at);
    CREATE TABLE memos (id, client_id, deleted_at, student_id, seq, anchor_json, anchor_attempt_id, context_json, text, created_at);
  `);
  const add = (table, fields) => {
    const keys = Object.keys(fields);
    db.prepare(`INSERT INTO ${table} (${keys.map((k) => `"${k}"`).join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...Object.values(fields));
  };
  const save = (relative, bytes) => {
    const file = path.join(dir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    return relative;
  };
  const saveDoc = (directory, doc) => {
    const bytes = Buffer.from(JSON.stringify(doc));
    const hash = digest(bytes);
    return { hash, file: save(`blobs/${directory}/${hash}.json.gz`, gzipSync(bytes)) };
  };
  const salt = '00112233445566778899aabbccddeeff';
  const key = scryptSync(password, Buffer.from(salt, 'hex'), 64).toString('hex');
  add('teachers', { id: teacherId, login_name: 'wave3_teacher', password_hash: `scrypt$16384$8$1$${salt}$${key}`, created_at: started });
  for (const [id, token] of [[studentId, 'wave3-synthetic-student'], [otherId, 'wave3-synthetic-other']]) {
    add('students', { id, teacher_id: teacherId, display_name: token, link_token: token, link_enabled: 1, password_enabled: 0, created_at: started });
    add('course_students', { course_id: courseId, student_id: id, joined_at: started });
  }
  add('courses', { id: courseId, teacher_id: teacherId, title: 'Wave 3', description: '', order: 0, created_at: started });
  add('units', { id: unitId, teacher_id: teacherId, title: '图书单元', order: 0, updated_at: started });
  questions.forEach((q, i) => add('questions', {
    id: q.id, teacher_id: teacherId, unit_id: unitId, order: 3 + i,
    source_md: q.id === 'q3' ? q.sourceMd.replace(q.stemMd, q.stemMd + '\n::ref{material=books}') : q.sourceMd,
  }));
  add('materials', { id: 'books', teacher_id: teacherId, unit_id: unitId, source_md: materialSource, order: 0 });
  add('question_groups', { id: 'group_a', teacher_id: teacherId, unit_id: unitId, source_md: groupSource, order: 1 });
  add('question_groups', { id: 'group_b', teacher_id: teacherId, unit_id: unitId, source_md: otherGroup, order: 2 });
  for (const [n, owner, closedAt, active] of [[1, studentId, null, null], [2, studentId, submitted, 37], [3, studentId, submitted, 0], [4, otherId, null, null]]) {
    const id = oldId(n);
    add('assignments', { id, teacher_id: teacherId, course_id: courseId, unit_id: unitId, title: `Wave3 #${n}`, created_at: started, answer_release: 'on_submit', allow_per_question_feedback: 1, allow_redo: 1 });
    add('assignment_units', { assignment_id: id, unit_id: unitId, order: 0 });
    for (const learner of [studentId, otherId]) add('assignment_students', { assignment_id: id, student_id: learner, added_at: started });
    add('attempts', { id, student_id: owner, source_type: 'assignment', assignment_id: id, course_id: courseId, unit_id: unitId, started_at: started, submitted_at: closedAt, last_activity_at: submitted, status: closedAt ? 'submitted' : 'draft', active_sec: active, feedback_mode: closedAt ? 'after_attempt' : 'per_question', attempt_no: 1 });
    questions.forEach((q, i) => {
      const answer = n === 1 && i > 1 ? null : JSON.stringify({ kind: 'final', finalAnswer: '4' });
      const didSubmit = closedAt || (n === 1 && i === 1);
      add('responses', {
        id: responseId(n, i + 1), attempt_id: id, question_id: q.id, unit_id: unitId, question_snapshot_json: JSON.stringify(q),
        answer_json: answer, answered: Number(answer !== null), submitted_at: didSubmit ? submitted : null,
        grading_policy: 'auto', auto_correct: didSubmit ? 1 : null, final_correct: didSubmit ? 1 : null,
        answer_revision: answer === null ? 0 : 1, question_version: 3, active_sec: i === 0 ? active : null,
        change_count: i === 0 ? (n === 2 ? 4 : n === 3 ? 0 : null) : null, student_flag: n === 2 && i === 0 ? 'unsure' : null,
        ink_id: n === 2 && i === 0 ? oldId(840) : null,
      });
    });
  }
  const sig = 'a'.repeat(64);
  const layoutFor = (qRevId) => ({
    renderVersion: 4, renderProfile: 'whole-question-v1', questionRevisionId: qRevId, cssWidth: 300, cssHeight: 200,
    pixelRatio: 2, styleVersion: 1, contentSignature: sig, geometrySignature: sig, fontSignature: sig,
    compatibility: { version: 1, contentSignature: sig, blocks: [{ tag: 'div', x: 0, y: 0, width: 300, height: 200 }], fonts: [['font', '16px', '400', 'normal', '20px']], textRects: [] },
  });
  for (const [n, q, strokes, withLayout, sealed] of [[1, 1, [stroke], true, null], [1, 2, [stroke], false, null], [2, 1, [stroke], true, submitted], [4, 1, [later], true, null]]) {
    const id = responseId(n, q);
    const doc = saveDoc('annotation-bodies', annotation(strokes));
    const imgHash = digest(image);
    add('annotation_bases', { id, attempt_id: oldId(n), question_id: `q${q}`, question_revision_id: id, phase: 'scratch', snapshot_hash: computeJcsDigest(questionSchema.parse(questions[q - 1])).split(':').at(-1), base_render_version: withLayout ? 4 : 1, layout_json: withLayout ? JSON.stringify(layoutFor(id)) : null, image_path: save(`blobs/annotations/${imgHash}.png`, image), image_hash: imgHash, pixel_width: 600, pixel_height: 400, state: 'ready' });
    add('annotations', { id, attempt_id: oldId(n), question_id: `q${q}`, phase: 'scratch', base_id: id, revision: 1, body_path: doc.file, hash: doc.hash, stroke_count: 1, point_count: strokes[0].points.length, sealed_at: sealed, updated_at: started });
  }
  const oldNote = oldId(850), v1 = oldId(851), v2 = oldId(852);
  add('notes', { id: oldNote, attempt_id: oldId(2), question_id: 'q1', question_revision_id: responseId(2, 1), phase: 'scratch', current_revision: 2, current_version_id: v2 });
  for (const [id, revision, strokes] of [[v1, 1, [stroke]], [v2, 2, [later]]]) {
    const doc = saveDoc(`notes/${oldNote}`, note(strokes));
    add('note_versions', { id, note_id: oldNote, revision, body_path: doc.file, hash: doc.hash, stroke_count: 1, point_count: strokes[0].points.length, paper_width: 1000, paper_height: 900, server_saved_at: started, render_version: 1 });
  }
  for (const [q, state] of [[1, 'frozen'], [2, 'none'], [3, 'missing'], [4, 'legacy_unverified']]) {
    add('submission_evidence', { id: oldId(860 + q), attempt_id: oldId(2), question_id: `q${q}`, state, version_id: q === 1 ? v1 : null, recorded_at: submitted });
  }
  const ink = saveDoc(`ink/${oldId(2)}`, { engine: 'atrament', version: 1, data: { width: 1000, strokes: [stroke] }, updatedAt: Date.parse(started) });
  add('ink', { id: oldId(840), attempt_id: oldId(2), question_id: 'q1', strokes_path: ink.file, png_path: save(`blobs/ink/${oldId(2)}/q1.png`, image), width: 600, height: 400, stroke_count: 1, updated_at: started });
  db.close();
}

const serverEntryCode = `
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { createOwnClassV3Server } from './apps/server/dist/v3-app.js';
const data = process.env.OWNCLASS_DATA_DIR;
process.env.OWNCLASS_SECRET_KEY = fs.readFileSync(path.join(data, 'secret.key'), 'utf8').trim();
const nowIso = () => '${now}';
const app = createOwnClassV3Server({
  databasePath: path.join(data, 'ownclass.db'), blobDir: path.join(data, 'blobs'), backupDir: path.join(data, 'backups'),
  sharedDir: path.join(data, 'shared'), webRoot: path.resolve('apps/web/dist'), clock: { nowIso, monotonicMs: () => Date.parse(nowIso()) },
});
const http = createServer(getRequestListener(app.app.fetch));
http.listen(0, '127.0.0.1', () => process.stdout.write(String(http.address().port) + '\\n'));
process.once('message', () => {
  http.close(() => { app.close(); process.exit(0); });
  http.closeIdleConnections();
});
`;

async function createMigratedFixture(t, modifySource) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-ink-canvas-'));
  const source = path.join(dir, 'source');
  const target = path.join(dir, 'target');
  const env = { ...process.env, OWNCLASS_DATA_DIR: target };
  delete env.OWNCLASS_SECRET_KEY;
  let proc;
  let base;
  const cookies = new Map();

  async function stop() {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    const exit = once(proc, 'exit');
    proc.send('close');
    assert.deepEqual(await exit, [0, null]);
  }
  t.after(async () => { try { await stop(); } finally { fs.rmSync(dir, { recursive: true, force: true }); } });
  seedLegacySource(source);
  modifySource?.(source);

  const migrated = spawnSync(process.execPath, ['scripts/migrate-v2-to-v3.mjs', '--source', source, '--target', target], { encoding: 'utf8', env });
  assert.equal(migrated.signal, null);
  assert.equal(migrated.status, 0, migrated.stdout + migrated.stderr);

  async function http(user, url, data, { status = 200, method = data === undefined ? 'GET' : 'POST' } = {}) {
    const r = await fetch(base + url, {
      method,
      headers: { ...(user ? { cookie: cookies.get(user), 'x-portal': user === 'teacher' ? 'teacher' : 'student' } : {}), 'content-type': 'application/json' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    const body = await r.json();
    assert.equal(r.status, status, url + ' ' + JSON.stringify(body));
    return user ? body.data ?? body.value ?? body : r.headers.get('set-cookie')?.split(';')[0];
  }

  async function restart() {
    await stop();
    proc = spawn(process.execPath, ['--input-type=module', '-e', serverEntryCode], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env });
    let stderr = '';
    proc.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    const port = await Promise.race([
      once(proc.stdout, 'data').then(([out]) => String(out).trim()),
      once(proc, 'exit').then(() => { throw new Error(stderr || 'ink fixture server exited'); }),
    ]);
    assert.match(port, /^\d+$/);
    base = `http://127.0.0.1:${port}`;
    for (const role of ['student', 'other']) {
      cookies.set(role, await http(null, '/api/auth/student-link-login', { loginToken: `wave3-synthetic-${role}` }));
    }
    cookies.set('teacher', await http(null, '/api/public/teacher/login', { loginName: 'wave3_teacher', password }));
  }

  await restart();
  const student = (...args) => http('student', ...args);
  const teacher = (...args) => http('teacher', ...args);
  return {
    student, teacher, http, restart, origin: () => base,
    boot: (runId) => student(`/api/kernel/runs/${runId}/bootstrap`),
    view: (runId) => student(`/api/kernel/runs/${runId}/view`),
    detail: (row) => teacher(`/api/teacher/attempts/${row.attemptId}`),
  };
}

function findQuestion(boot, id) {
  const item = boot.publicItems.find((i) => i.publicPayload?.id === id && i.kind.startsWith('ownclass.question.'));
  const nodes = boot.spec.nodes.filter((n) => n.slots.some((s) => s.itemRef?.itemId === item?.itemId && s.itemRef?.version === item?.version));
  assert.equal(nodes.length, 1, id);
  return nodes[0];
}

async function createStageQuestionInkFixture(t) {
  const f = await createMigratedFixture(t, (source) => {
    const db = new Database(path.join(source, 'tutor.db'));
    db.prepare('UPDATE materials SET source_md = ? WHERE id = ?')
      .run(materialSource.replace(textOfMaterial, textOfMaterial + ' {{slot-1}}。'), 'books');
    const update = db.prepare('UPDATE questions SET source_md = ? WHERE id = ?');
    for (const { id, stemMd } of questions) {
      const binding = id === 'q1' ? '\n::ref{material=books slot=slot-1}' : '';
      update.run(`::::question{id=${id} type=choice difficulty=1}\n${stemMd}${binding}\n\n- [x] 第一个选项\n- [ ] 第二个选项\n::::`, id);
    }
    db.close();
  });
  const assignmentId = oldId(2);
  const { runId } = await f.student(`/api/student/assignments/${assignmentId}/attempt`, {
    redo: true, workflowVersion: 1, feedbackMode: 'per_question',
  });
  const boot = await f.boot(runId);
  const nodes = questions.map(({ id }) => findQuestion(boot, id));
  return { f, assignmentId, runId, nodes };
}

function startInkDaemon() {
  const python = process.platform === 'win32' ? 'py.exe' : 'python3';
  const proc = spawn(python, ['tests/e2e/ink-browser-daemon.py'], {
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  proc.stderr.setEncoding('utf8').on('data', (chunk) => process.stderr.write(chunk));
  const rl = readline.createInterface({ input: proc.stdout });
  const pending = new Map();
  let nextId = 1;
  let readyResolve;
  let readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });

  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.ready) {
      readyResolve(msg);
      return;
    }
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(new Error(msg.error || 'Daemon case failed'));
  });

  proc.once('exit', (code, signal) => {
    const err = new Error(`ink-browser-daemon exited early (code=${code}, signal=${signal})`);
    readyReject(err);
    for (const entry of pending.values()) entry.reject(err);
    pending.clear();
  });

  return {
    ready,
    run(suite, payload) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        proc.stdin.write(JSON.stringify({ id, suite, payload }) + '\n');
      });
    },
    async close() {
      rl.close();
      if (proc.exitCode === null && proc.signalCode === null) {
        const exited = once(proc, 'exit');
        proc.stdin.end();
        await exited;
      }
    },
  };
}

let daemon;

before(async () => {
  assert.ok(fs.existsSync(path.resolve('apps/web/dist/index.html')), 'Missing apps/web/dist/index.html');
  daemon = startInkDaemon();
  await daemon.ready;
});

after(async () => {
  await daemon?.close();
});

for (const expected of ['recovered', 'lost']) {
  test(`native #212 browser unsubmitted formal handwriting (${expected}) and explicit delivery control`, { timeout: 60_000 }, async (t) => {
    const f = await createMigratedFixture(t);
    const { runId } = await f.student(`/api/student/assignments/${oldId(2)}/attempt`, { redo: true });
    const node = findQuestion(await f.boot(runId), 'q1');
    const ref = await daemon.run('formal-ink', {
      origin: f.origin(), token: 'wave3-synthetic-student', runId, nodeId: node.nodeId, expected,
    });
    const route = `/api/kernel/artifacts/${ref.driverId}/${ref.artifactId}/${ref.revision}?runId=${runId}&nodeId=${node.nodeId}`;
    const learner = await f.student(route);
    const teacher = await f.teacher(route);
    assert.equal(learner.representation.strokes.length, 1);
    assert.deepEqual(teacher, learner);
    assert.equal((await f.view(runId)).nodes[node.nodeId].attempts.flatMap((a) => a.deliveries).length, 1);
  });
}

test('native #212 browser retries a durable formal submission after storage and transport failures', { timeout: 75_000 }, async (t) => {
  const f = await createMigratedFixture(t);
  const url = `/api/student/assignments/${oldId(2)}/attempt`;
  const { runId } = await f.student(url, { redo: true });
  const { runId: otherRunId } = await f.http('other', url, { redo: true });
  const boot = await f.boot(runId);
  const node = findQuestion(boot, 'q1');
  const { factId, command, ink } = await daemon.run('formal-ink', {
    mode: 'durable-replay', origin: f.origin(),
    token: 'wave3-synthetic-student', otherToken: 'wave3-synthetic-other', runId, otherRunId,
    nodeId: node.nodeId, neighborNodeId: findQuestion(boot, 'q2').nodeId,
    otherNodeId: findQuestion(await f.http('other', `/api/kernel/runs/${otherRunId}/bootstrap`), 'q1').nodeId,
  });
  const { ref } = command.entries.find((entry) => entry.payload.kind === 'artifact_ref').payload;
  await f.restart();
  const artifactPath = `/api/kernel/artifacts/${ref.driverId}/${ref.artifactId}/${ref.revision}?runId=${runId}&nodeId=${node.nodeId}`;
  const learner = await f.student(artifactPath);
  assert.deepEqual(await f.teacher(artifactPath), learner);
  assert.deepEqual(
    learner.representation.strokes[0].points,
    ink.strokes[0].points.map(({ x, y, pressure, timestampMs }) => ({ x, y, p: pressure, t: timestampMs })),
  );
  const replay = await f.student(`/api/kernel/runs/${runId}/commands`, command);
  assert.equal(replay.fact.factId, factId);
  assert.equal((await f.view(runId)).nodes[node.nodeId].attempts.flatMap((a) => a.deliveries).length, 1);
});

test('native #214 browser eraser cancel restores the exact formal ink snapshot', { timeout: 60_000 }, async (t) => {
  const f = await createMigratedFixture(t);
  const { runId } = await f.student(`/api/student/assignments/${oldId(2)}/attempt`, { redo: true });
  const node = findQuestion(await f.boot(runId), 'q1');
  const out = await daemon.run('formal-ink', {
    mode: 'eraser-cancel', origin: f.origin(), token: 'wave3-synthetic-student', runId, nodeId: node.nodeId,
  });
  assert.equal(out.ok, true);
  assert.ok(out.pixels > 0);
});

test('stage #211/#215 cross-flow preserves grouped material, formal drafts and teacher option alignment', { timeout: 75_000 }, async (t) => {
  const { f, assignmentId, runId, nodes } = await createStageQuestionInkFixture(t);
  assert.equal(nodes[0].materialRefs.length, 1);
  assert.deepEqual(nodes[0].materialRefs, nodes[1].materialRefs);
  await daemon.run('cross-211-215', {
    origin: f.origin(), token: 'wave3-synthetic-student', password, assignmentId, runId,
    nodes: nodes.map((node) => node.nodeId),
  });
  await f.restart();
  const detail = await f.detail({ attemptId: runId });
  assert.ok(detail.questions.every((question) => question.inkState === 'none' && question.ink == null));
  assert.equal(detail.questions.filter((question) => question.scratchEvidence?.state === 'frozen').length, 1);
  const view = await f.view(runId);
  assert.deepEqual(nodes.map(({ nodeId }) => view.nodes[nodeId].attempts.flatMap((a) => a.deliveries).length), [1, 1, 1, 1]);
});

test('stage #211 offline question ink survives both refresh timings, stays scoped and does not submit', { timeout: 80_000 }, async (t) => {
  const { f, assignmentId, runId, nodes } = await createStageQuestionInkFixture(t);
  const other = await f.http('other', `/api/student/assignments/${assignmentId}/attempt`, {
    redo: true, workflowVersion: 1, feedbackMode: 'per_question',
  });
  const otherBoot = await f.http('other', `/api/kernel/runs/${other.runId}/bootstrap`);
  const otherNodeId = findQuestion(otherBoot, 'q1').nodeId;
  await daemon.run('offline-211', {
    origin: f.origin(), token: 'wave3-synthetic-student', password, assignmentId, runId,
    otherRunId: other.runId, otherNodeId, nodes: nodes.map((node) => node.nodeId),
  });
  await f.restart();
  const [first, second] = await Promise.all(nodes.slice(0, 2).map(({ nodeId }) => f.student(`/api/v3/annotations/${runId}/${nodeId}`)));
  assert.equal(first.revision, 3);
  assert.deepEqual(first.draft.strokes, []);
  assert.equal(second.revision, 2);
  assert.equal(second.draft.strokes.length, 2);
  const otherAnnotation = await f.http('other', `/api/v3/annotations/${other.runId}/${otherNodeId}`);
  assert.deepEqual(otherAnnotation, { revision: 0, draft: null });
  const view = await f.view(runId);
  assert.ok(nodes.every(({ nodeId }) => view.nodes[nodeId].attempts.every((a) => a.deliveries.length === 0)));
});
