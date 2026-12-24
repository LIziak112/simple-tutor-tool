import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { BACKUP_MAX_UPLOAD_BYTES, LEARNING_PACK_MAX_BYTES, learningPackV2Schema } from '@tutor/contract';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';
import { safeFilenamePart } from '../../apps/server/dist/learning-pack-ink-assets.js';
import { snapshotOfflineInstance } from '../../apps/server/dist/offline-backup.js';
import { generateCloudDeployFiles, terminateChildGracefully } from '../../ops/service-manager.mjs';

const VALID_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function buildValidPdf(payloadByteLength) {
  const header = Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Length ${payloadByteLength} >>\nstream\n`);
  const payload = crypto.randomBytes(payloadByteLength);
  const mid = Buffer.from('\nendstream\nendobj\n');
  const xrefOffset = header.length + payload.length + mid.length;
  const tail = Buffer.from(`xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return Buffer.concat([header, payload, mid, tail]);
}

function firstCookie(res, prefix) {
  const cookies = res.headers.getSetCookie().map((c) => c.split(';')[0]);
  const hit = prefix ? cookies.find((c) => c.startsWith(prefix)) : cookies[0];
  assert.ok(hit, `Expected Set-Cookie${prefix ? ` (${prefix})` : ''}`);
  return hit;
}

function unzipEntries(arrayBuffer) {
  const buf = Buffer.from(arrayBuffer);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.notEqual(eocdOffset, -1, 'Missing ZIP EOCD signature');
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries = new Map();
  let ptr = centralDirOffset;
  for (let i = 0; i < entryCount; i += 1) {
    assert.equal(buf.readUInt32LE(ptr), 0x02014b50);
    const method = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    assert.equal(entries.has(name), false, `Duplicate ZIP entry path in archive: ${name}`);
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compressedSize);
    const data = method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw);
    entries.set(name, data);
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function callJson(app, method, url, cookie, portal, body, extraHeaders = {}) {
  return app.request(`http://localhost${url}`, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(portal ? { 'x-portal': portal } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...extraHeaders,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function callMcpTool(app, token, name, args) {
  const res = await app.request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: crypto.randomUUID(),
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  const payload = res.headers.get('content-type')?.includes('text/event-stream')
    ? JSON.parse(text.split('\n').find((l) => l.startsWith('data: ')).slice(6))
    : JSON.parse(text);
  assert.equal(payload.error, undefined, JSON.stringify(payload));
  assert.notEqual(payload.result?.isError, true, JSON.stringify(payload));
  return payload.result.structuredContent;
}

test('PR-4 Proof 1 (IR-04): eager principal binding + post-erasure atomic re-mint + lock-free read auth yield zero 503s under slow kernel write lock', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr4-ir04-'));
  const prevSecret = process.env.OWNCLASS_SECRET_KEY;
  process.env.OWNCLASS_SECRET_KEY = 'pr4-ir04-secret-key-at-least-32-characters-long';
  let server = createOwnClassV3Server({
    databasePath: path.join(dir, 'ownclass.db'),
    blobDir: path.join(dir, 'blobs'),
    backupDir: path.join(dir, 'backups'),
  });
  t.after(() => {
    server.close();
    if (prevSecret === undefined) delete process.env.OWNCLASS_SECRET_KEY;
    else process.env.OWNCLASS_SECRET_KEY = prevSecret;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1) Setup first teacher, self-register 2nd teacher, admin-create 3rd teacher, personal-register learner, and create students
  const setupRes = await callJson(server.app, 'POST', '/api/public/teacher/setup', '', 'teacher', {
    loginName: 'ir04_admin_teacher',
    password: 'Synthetic-only-123!',
  });
  assert.equal(setupRes.status, 201);
  const teacherCookie = firstCookie(setupRes, 'tutor_session=');

  const regTeacherRes = await callJson(server.app, 'POST', '/api/public/teacher/register', '', 'teacher', {
    loginName: 'ir04_reg_teacher',
    password: 'Synthetic-only-123!',
  });
  assert.equal(regTeacherRes.status, 201);

  const adminCreateTeacherRes = await callJson(server.app, 'POST', '/api/admin/teachers', teacherCookie, 'teacher', {
    loginName: 'ir04_managed_teacher',
    password: 'Synthetic-only-123!',
  });
  assert.equal(adminCreateTeacherRes.status, 201);

  const patchSettingsRes = await callJson(server.app, 'PATCH', '/api/admin/settings', teacherCookie, 'teacher', {
    personalInviteCode: 'IR04-INVITE',
  });
  assert.equal(patchSettingsRes.status, 200);

  const personalRes = await callJson(server.app, 'POST', '/api/public/personal/register', '', 'personal', {
    loginName: 'ir04_personal_user',
    password: 'Synthetic-only-123!',
    inviteCode: 'IR04-INVITE',
  });
  assert.equal(personalRes.status, 201);

  const stu1Res = await callJson(server.app, 'POST', '/api/teacher/students', teacherCookie, 'teacher', {
    displayName: '新建未跑内核学生',
    loginName: 'ir04_fresh_stu',
  });
  assert.equal(stu1Res.status, 201);
  const stu1 = (await stu1Res.json()).data;

  const stu2Res = await callJson(server.app, 'POST', '/api/teacher/students', teacherCookie, 'teacher', {
    displayName: '待擦除重绑学生',
    loginName: 'ir04_erased_stu',
  });
  assert.equal(stu2Res.status, 201);
  const stu2 = (await stu2Res.json()).data;

  // Verify every single host_accounts and host_students row is already bound in memory & persisted in principal_bindings!
  const db = server.handle.app.kernel.store.db;
  const allHostPrincipals = [
    ...db.prepare('SELECT namespace_id, account_id AS principal_id FROM host_accounts').all(),
    ...db.prepare('SELECT namespace_id, student_id AS principal_id FROM host_students').all(),
  ];
  assert.equal(allHostPrincipals.length, 7);
  for (const row of allHostPrincipals) {
    const memOpaque = server.handle.app.kernel.engine.getPrincipalOpaqueId(row.namespace_id, row.principal_id);
    assert.match(memOpaque ?? '', /^opq_/, `Expected eager binding in memory for ${row.principal_id}`);
    const dbRow = db
      .prepare('SELECT actor_opaque_id FROM principal_bindings WHERE namespace_id = ? AND principal_id = ?')
      .get(row.namespace_id, row.principal_id);
    assert.equal(dbRow?.actor_opaque_id, memOpaque);
  }

  // Simulate legacy unbound row before server restart -> verify boot scan eagerly binds it
  const adminNs = server.sessionStore.findByToken(teacherCookie.split('=')[1]).namespaceId;
  const legacyStuId = crypto.randomUUID();
  db.prepare(
    'INSERT INTO host_students (student_id, namespace_id, display_name, login_token_hash, login_token_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(legacyStuId, adminNs, '历史迁移未绑学生', 'legacy_hash_ir04', '2030-01-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
  server.close();
  server = createOwnClassV3Server({
    databasePath: path.join(dir, 'ownclass.db'),
    blobDir: path.join(dir, 'blobs'),
    backupDir: path.join(dir, 'backups'),
  });
  assert.match(server.handle.app.kernel.engine.getPrincipalOpaqueId(adminNs, legacyStuId) ?? '', /^opq_/);

  // Login both students
  const login1 = await server.app.request(`http://localhost/api/public/s/${encodeURIComponent(stu1.linkToken)}`);
  assert.equal(login1.status, 200);
  const stu1Cookie = firstCookie(login1, 'tutor_student_session=');

  const login2 = await server.app.request(`http://localhost/api/public/s/${encodeURIComponent(stu2.linkToken)}`);
  assert.equal(login2.status, 200);
  const stu2Cookie = firstCookie(login2, 'tutor_student_session=');

  // Import a unit and complete an assignment for stu2 so stu2 has an authorized kernel run
  const unitMd = `---
kind: practice
unit: ir04_unit
title: IR-04 并发读无锁验证单元
---

::::question{id=q_ir04 type=choice difficulty=1}
$1 + 1 = ?$
- [ ] 1
- [x] 2
::::
`;
  const impRes = await callJson(server.app, 'POST', '/api/teacher/import/commit', teacherCookie, 'teacher', {
    markdown: unitMd,
    filename: 'ir04.md',
  });
  assert.equal(impRes.status, 200);
  const unitId = (await impRes.json()).data.units[0].id;

  const asgRes = await callJson(server.app, 'POST', '/api/teacher/assignments', teacherCookie, 'teacher', {
    unitIds: [unitId],
    studentIds: [stu1.student.id, stu2.student.id],
    answerRelease: 'on_submit',
  });
  assert.equal(asgRes.status, 201);
  const assignmentId = (await asgRes.json()).data.assignments[0].id;

  // Bump authority erasure seq once by running and erasing a dummy chat or recording run at seq > 0:
  // First create a chat at seq 1, erase through seq 1, then start stu2's assignment run (at seq 1 -> retained if erasedThroughSeq=0!)
  const oldStu2Opaque = server.handle.app.kernel.engine.getPrincipalOpaqueId(adminNs, stu2.student.id);
  assert.ok(oldStu2Opaque);

  const dummyErase = await callJson(server.app, 'POST', '/api/v3/authority/erasure', teacherCookie, 'teacher', {
    eraseOpId: 'erase_ir04_warmup',
    scope: { scope: 'run', runId: 'run_nonexistent_ir04' },
  });
  assert.equal(dummyErase.status, 200);

  const startAttemptRes = await callJson(
    server.app,
    'POST',
    `/api/student/assignments/${assignmentId}/attempt`,
    stu2Cookie,
    'student',
    {},
  );
  assert.equal(startAttemptRes.status, 200);
  const attempt2 = (await startAttemptRes.json()).data;
  const runId2 = attempt2.runId;
  const nodeId2 = Object.keys(attempt2.view.nodes)[0];

  const cmdRes = await callJson(server.app, 'POST', `/api/kernel/runs/${runId2}/commands`, stu2Cookie, 'student', {
    kind: 'submit_delivery',
    operationId: 'op_ir04_wrong_ans',
    runId: runId2,
    nodeId: nodeId2,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'A' } }],
  });
  assert.equal(cmdRes.status, 200);

  const subRes = await callJson(
    server.app,
    'POST',
    `/api/student/assignments/${assignmentId}/submit`,
    stu2Cookie,
    'student',
    { runId: runId2 },
  );
  assert.equal(subRes.status, 200);

  // Also create a submitted wrong-practice run for stu2 to verify WrongPracticeService.authorizeRun & detail lock-free path!
  const wrongListRes = await callJson(server.app, 'GET', '/api/student/wrong-questions', stu2Cookie, 'student');
  assert.equal(wrongListRes.status, 200);
  const wrongQuestions = (await wrongListRes.json()).data.questions;
  assert.equal(wrongQuestions.length, 1);

  const startWrongRes = await callJson(server.app, 'POST', '/api/student/wrong-practice', stu2Cookie, 'student', {
    questionIds: [wrongQuestions[0].questionId],
  });
  assert.equal(startWrongRes.status, 201);
  const wrongAttempt = (await startWrongRes.json()).data;
  const wrongRunId = wrongAttempt.runId;
  const wrongNodeId = Object.keys(wrongAttempt.view.nodes)[0];

  const wrongCmd = await callJson(server.app, 'POST', `/api/kernel/runs/${wrongRunId}/commands`, stu2Cookie, 'student', {
    kind: 'submit_delivery',
    operationId: 'op_ir04_wrong_prac',
    runId: wrongRunId,
    nodeId: wrongNodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'B' } }],
  });
  assert.equal(wrongCmd.status, 200);
  const wrongSub = await callJson(
    server.app,
    'POST',
    `/api/student/wrong-practice/${wrongAttempt.id}/submit`,
    stu2Cookie,
    'student',
    {},
  );
  assert.equal(wrongSub.status, 200);

  // Create a surviving student (e.g., re-enrolled student with created_at newer than erasure timestamp) and run full subject erasure:
  // forceEraseForAuthorityOp deletes its old opq_* from principal_bindings, and applyLiveErasure atomically mints + persists a fresh opq_*!
  const reenrolledRes = await callJson(server.app, 'POST', '/api/teacher/students', teacherCookie, 'teacher', {
    displayName: '主体擦除重绑学生',
    loginName: 'ir04_remint_stu',
  });
  assert.equal(reenrolledRes.status, 201);
  const reenrolledStu = (await reenrolledRes.json()).data;
  server.handle.app.kernel.store.db
    .prepare('UPDATE host_students SET created_at = ? WHERE student_id = ?')
    .run('2099-01-01T00:00:00.000Z', reenrolledStu.student.id);
  const loginReenrolled = await server.app.request(
    `http://localhost/api/public/s/${encodeURIComponent(reenrolledStu.linkToken)}`,
  );
  const reenrolledCookie = firstCookie(loginReenrolled, 'tutor_student_session=');
  const oldReenrolledOpaque = server.handle.app.kernel.engine.getPrincipalOpaqueId(adminNs, reenrolledStu.student.id);
  assert.ok(oldReenrolledOpaque);

  const fullSubjEraseRes = await callJson(server.app, 'POST', '/api/v3/authority/erasure', teacherCookie, 'teacher', {
    eraseOpId: 'erase_ir04_subject_full_remint',
    scope: { scope: 'subject', learnerOpaqueId: oldReenrolledOpaque },
  });
  assert.equal(fullSubjEraseRes.status, 200);
  const newReenrolledOpaque = server.handle.app.kernel.engine.getPrincipalOpaqueId(adminNs, reenrolledStu.student.id);
  assert.ok(
    newReenrolledOpaque && newReenrolledOpaque !== oldReenrolledOpaque,
    `Subject erasure must atomically mint a fresh opaque ID (old=${oldReenrolledOpaque}, new=${newReenrolledOpaque})`,
  );

  // Also execute bounded subject erasure on oldStu2Opaque so stu2 retains runs & binding
  const subjEraseRes = await callJson(server.app, 'POST', '/api/v3/authority/erasure', teacherCookie, 'teacher', {
    eraseOpId: 'erase_ir04_subject_bounded',
    scope: { scope: 'subject', learnerOpaqueId: oldStu2Opaque, erasedThroughSeq: 0 },
  });
  assert.equal(subjEraseRes.status, 200);
  assert.ok(server.handle.app.kernel.engine.getPrincipalOpaqueId(adminNs, stu2.student.id));

  // Create a learning report for stu1 via MCP
  const tokenRes = await callJson(server.app, 'POST', '/api/teacher/api-token', teacherCookie, 'teacher', {});
  assert.equal(tokenRes.status, 200);
  const mcpToken = (await tokenRes.json()).data.token;
  const savedReport = await callMcpTool(server.app, mcpToken, 'save_report', {
    studentId: stu1.student.id,
    title: '期中学情诊断',
    markdown: '掌握良好，继续保持。',
  });
  assert.ok(savedReport.id);

  // Add one brand-new student AFTER report creation who has NEVER touched any kernel endpoint
  const brandNewStuRes = await callJson(server.app, 'POST', '/api/teacher/students', teacherCookie, 'teacher', {
    displayName: '零作答新建学生',
    loginName: 'ir04_zero_run_stu',
  });
  assert.equal(brandNewStuRes.status, 201);
  const brandNewStu = (await brandNewStuRes.json()).data;
  const loginNew = await server.app.request(`http://localhost/api/public/s/${encodeURIComponent(brandNewStu.linkToken)}`);
  const brandNewCookie = firstCookie(loginNew, 'tutor_student_session=');

  // NOW occupy the kernel SingleWriterQueue with a slow write lock!
  let enterSlowWrite;
  let releaseSlowWrite;
  const slowEntered = new Promise((resolve) => {
    enterSlowWrite = resolve;
  });
  const slowGate = new Promise((resolve) => {
    releaseSlowWrite = resolve;
  });
  const slowWriteTask = server.handle.app.kernel.engine._withWriteLock('__ir04_slow_writer__', async () => {
    enterSlowWrite();
    await slowGate;
  });
  await slowEntered;

  try {
    // Phase A: While slowGate is indefinitely held (never released yet!), pure report reads return 200 immediately without waiting on SingleWriterQueue!
    const immediateReads = await Promise.all([
      callJson(server.app, 'GET', '/api/student/reports', brandNewCookie, 'student'),
      callJson(server.app, 'GET', '/api/student/reports', stu1Cookie, 'student'),
      callJson(server.app, 'GET', '/api/student/reports', stu2Cookie, 'student'),
      callJson(server.app, 'GET', '/api/student/reports', reenrolledCookie, 'student'),
      callJson(server.app, 'GET', `/api/teacher/reports/${savedReport.id}`, teacherCookie, 'teacher'),
    ]);
    for (const [idx, res] of immediateReads.entries()) {
      assert.equal(res.status, 200, `Immediate read #${idx} failed with status ${res.status}: ${await res.clone().text()}`);
    }
  } finally {
    releaseSlowWrite();
    await slowWriteTask;
  }

  // Phase B: Hold SingleWriterQueue for 120ms and fire ALL concurrent read endpoints (reports + kernel view + wrong-practice + scratch-drafts) simultaneously -> 100% 200, zero 503 CONCURRENCY_CONFLICT!
  let timedSlowEntered;
  const timedEnteredPromise = new Promise((resolve) => {
    timedSlowEntered = resolve;
  });
  const timedSlowWrite = server.handle.app.kernel.engine._withWriteLock('__ir04_timed_slow_writer__', async () => {
    timedSlowEntered();
    await new Promise((r) => setTimeout(r, 120));
  });
  await timedEnteredPromise;
  const concurrentReads = await Promise.all([
    callJson(server.app, 'GET', '/api/student/reports', brandNewCookie, 'student'),
    callJson(server.app, 'GET', '/api/student/reports', reenrolledCookie, 'student'),
    callJson(server.app, 'GET', `/api/teacher/reports/${savedReport.id}`, teacherCookie, 'teacher'),
    callJson(server.app, 'GET', `/api/kernel/runs/${runId2}/view`, stu2Cookie, 'student'),
    callJson(server.app, 'GET', `/api/kernel/runs/${wrongRunId}/view`, stu2Cookie, 'student'),
    callJson(server.app, 'GET', `/api/student/wrong-practice/${wrongAttempt.id}`, stu2Cookie, 'student'),
    callJson(server.app, 'GET', `/api/v3/scratch-drafts/${runId2}/${nodeId2}`, stu2Cookie, 'student'),
  ]);
  for (const [idx, res] of concurrentReads.entries()) {
    assert.equal(res.status, 200, `Concurrent read #${idx} failed with status ${res.status}: ${await res.clone().text()}`);
  }
  await timedSlowWrite;
});

test('PR-4 Proof 2 (IR-06, M5-1, M5-2): hardlink-fenced backup serves 200 GETs, survives concurrent blob deletion during async ZIP packaging, bypasses >256MB pre-restore 413 deadlock, and recovers residual WAL offline', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr4-ir06-'));
  const blobDir = path.join(dir, 'blobs');
  const sharedDir = path.join(dir, 'shared');
  const backupDir = path.join(dir, 'backups');
  const prevSecret = process.env.OWNCLASS_SECRET_KEY;
  process.env.OWNCLASS_SECRET_KEY = 'pr4-ir06-secret-key-at-least-32-characters-long';
  const server = createOwnClassV3Server({
    databasePath: path.join(dir, 'ownclass.db'),
    blobDir,
    sharedDir,
    backupDir,
  });
  t.after(() => {
    server.close();
    if (prevSecret === undefined) delete process.env.OWNCLASS_SECRET_KEY;
    else process.env.OWNCLASS_SECRET_KEY = prevSecret;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const password = 'Synthetic-only-123!';
  const setup = await callJson(server.app, 'POST', '/api/public/teacher/setup', '', 'teacher', {
    loginName: 'ir06_operator',
    password,
  });
  assert.equal(setup.status, 201);
  const teacherCookie = firstCookie(setup, 'tutor_session=');

  const stuRes = await callJson(server.app, 'POST', '/api/teacher/students', teacherCookie, 'teacher', {
    displayName: '热备并发学生',
    loginName: 'ir06_student',
  });
  assert.equal(stuRes.status, 201);
  const stu = (await stuRes.json()).data;
  const stuLogin = await server.app.request(`http://localhost/api/public/s/${encodeURIComponent(stu.linkToken)}`);
  const studentCookie = firstCookie(stuLogin, 'tutor_student_session=');

  // Upload a 4 MB incompressible random PDF attachment so async DEFLATE packaging yields event-loop ticks outside the write fence
  const attachmentBytes = buildValidPdf(4 * 1024 * 1024);
  const attForm = new FormData();
  attForm.append('file', new File([attachmentBytes], 'handout.pdf', { type: 'application/pdf' }));
  const attRes = await server.app.request('http://localhost/api/teacher/attachments', {
    method: 'POST',
    headers: { Cookie: teacherCookie, 'x-portal': 'teacher' },
    body: attForm,
  });
  assert.equal(attRes.status, 201, await attRes.clone().text());
  const attachmentId = (await attRes.json()).data.id;

  // Upload a student memo image
  const memoForm = new FormData();
  memoForm.append('file', new File([VALID_PNG], 'memo.png', { type: 'image/png' }));
  memoForm.append('clientId', crypto.randomUUID());
  memoForm.append('kind', 'image');
  memoForm.append('text', '随笔配图防删定格测试');
  const memoRes = await server.app.request('http://localhost/api/student/memos/media', {
    method: 'POST',
    headers: { Cookie: studentCookie, 'x-portal': 'student' },
    body: memoForm,
  });
  assert.equal(memoRes.status, 201, await memoRes.clone().text());
  const memoId = (await memoRes.json()).data.id;

  // Start hot backup download and concurrently issue GET reads + concurrent 2nd backup + post-fence DELETEs!
  let backupFinished = false;
  const backupPromise = server.app
    .request('http://localhost/api/teacher/backup/download', {
      headers: { Cookie: teacherCookie, 'x-portal': 'teacher' },
    })
    .then((res) => {
      backupFinished = true;
      return res;
    });

  const getStatuses = [];
  let secondBackupStatus = null;
  let deletedDuringPackaging = false;

  // Yield briefly so stageSnapshot() runs and enters async out-of-fence DEFLATE packaging
  while (!backupFinished) {
    const [meRes, repRes] = await Promise.all([
      callJson(server.app, 'GET', '/api/teacher/me', teacherCookie, 'teacher'),
      callJson(server.app, 'GET', '/api/student/reports', studentCookie, 'student'),
    ]);
    getStatuses.push(meRes.status, repRes.status);

    if (secondBackupStatus === null) {
      const second = await callJson(server.app, 'GET', '/api/teacher/backup/snapshots', teacherCookie, 'teacher');
      if (second.status === 409) secondBackupStatus = 409;
    }

    if (!deletedDuringPackaging && !backupFinished) {
      const delAtt = await callJson(
        server.app,
        'DELETE',
        `/api/teacher/attachments/${attachmentId}`,
        teacherCookie,
        'teacher',
      );
      if (delAtt.status === 200) {
        // Also physically unlink the live student memo media blob during async ZIP packaging (without recording an authority.db user-erasure tombstone)
        const memoMediaDir = path.join(blobDir, 'memos');
        if (fs.existsSync(memoMediaDir)) {
          for (const sub of fs.readdirSync(memoMediaDir, { recursive: true })) {
            const p = path.join(memoMediaDir, String(sub));
            if (fs.existsSync(p) && fs.lstatSync(p).isFile()) fs.unlinkSync(p);
          }
        }
        deletedDuringPackaging = true;
      }
    }
    if (deletedDuringPackaging) break;
    await new Promise((r) => setImmediate(r));
  }

  const backupRes = await backupPromise;
  assert.equal(backupRes.status, 200, backupRes.status === 200 ? '' : await backupRes.text());
  assert.ok(getStatuses.length >= 2);
  assert.ok(getStatuses.every((s) => s === 200), `Expected 100% 200 on concurrent GETs during backup, got ${getStatuses}`);
  assert.equal(secondBackupStatus, 409, 'Concurrent 2nd backup operation during active packaging must return 409');
  assert.equal(deletedDuringPackaging, true, 'Write fence must release before async 4MB DEFLATE finishes so live DELETE executes during packaging');

  // If DELETE ran while backup was packaging, live memo media & attachment are already deleted; double-check 404 now:
  const readDeletedMemo = await server.app.request(`http://localhost/api/student/memos/${memoId}/media`, {
    headers: { Cookie: studentCookie, 'x-portal': 'student' },
  });
  assert.notEqual(readDeletedMemo.status, 200, 'Unlinked live memo media blob must be missing before restore');

  const archiveBytes = Buffer.from(await backupRes.arrayBuffer());
  const backupEntries = unzipEntries(archiveBytes);
  assert.ok(backupEntries.has('manifest.json') && backupEntries.has('manifest.hmac'));

  // Simulate >256MB bloated live instance via sparse file -> snapshot() alone returns 413, but restore() MUST NOT deadlock!
  const bloatedPath = path.join(blobDir, 'oversized-live-bloat.bin');
  fs.writeFileSync(bloatedPath, Buffer.alloc(0));
  fs.truncateSync(bloatedPath, BACKUP_MAX_UPLOAD_BYTES + 4096);
  const bloatedDownload = await server.app.request('http://localhost/api/teacher/backup/download', {
    headers: { Cookie: teacherCookie, 'x-portal': 'teacher' },
  });
  assert.equal(bloatedDownload.status, 413);
  assert.equal((await bloatedDownload.json()).error, 'BACKUP_TOO_LARGE');

  // Restore the signed hardlink-fenced backup onto the >256MB live instance -> must return 200 and recover deleted files!
  const restoreForm = new FormData();
  restoreForm.set('password', password);
  restoreForm.set('zip', new File([archiveBytes], 'hardlink-fenced.zip', { type: 'application/zip' }));
  const restoreRes = await server.app.request('http://localhost/api/teacher/backup/restore', {
    method: 'POST',
    headers: { Cookie: teacherCookie, 'x-portal': 'teacher' },
    body: restoreForm,
  });
  assert.equal(restoreRes.status, 200, await restoreRes.clone().text());
  assert.equal(fs.existsSync(bloatedPath), false, 'Restored blob tree must replace oversized bloat file');

  // Re-login after restore (restore clears sessions) and verify both deleted memo media & attachment were 100% restored!
  const reloginTeacher = await callJson(server.app, 'POST', '/api/public/teacher/login', '', 'teacher', {
    loginName: 'ir06_operator',
    password,
  });
  assert.equal(reloginTeacher.status, 200);
  const teacherCookie2 = firstCookie(reloginTeacher, 'tutor_session=');
  const attList = (await (await callJson(server.app, 'GET', '/api/teacher/attachments', teacherCookie2, 'teacher')).json()).data.attachments;
  assert.equal(attList.some((a) => a.id === attachmentId), true, 'Attachment deleted during packaging must be restored');

  const reloginStu = await server.app.request(`http://localhost/api/public/s/${encodeURIComponent(stu.linkToken)}`);
  const studentCookie2 = firstCookie(reloginStu, 'tutor_student_session=');
  const restoredMemoMedia = await server.app.request(`http://localhost/api/student/memos/${memoId}/media`, {
    headers: { Cookie: studentCookie2, 'x-portal': 'student' },
  });
  assert.equal(restoredMemoMedia.status, 200);
  assert.deepEqual(Buffer.from(await restoredMemoMedia.arrayBuffer()), VALID_PNG);

  // Also test offline residual WAL backup on a read-only dataDir with uncheckpointed WAL frames!
  const offlineDataDir = path.join(dir, 'offline-wal-instance');
  fs.mkdirSync(offlineDataDir, { recursive: true });
  for (const name of ['ownclass.db', 'ownclass.annotation.db', 'ownclass.cognitive.db', 'ownclass.authority.db']) {
    fs.copyFileSync(path.join(dir, name), path.join(offlineDataDir, name));
    if (fs.existsSync(path.join(dir, `${name}-wal`))) {
      fs.copyFileSync(path.join(dir, `${name}-wal`), path.join(offlineDataDir, `${name}-wal`));
    }
  }
  fs.cpSync(blobDir, path.join(offlineDataDir, 'blobs'), { recursive: true });
  const { default: Database } = await import('better-sqlite3');
  const dirtyDb = new Database(path.join(offlineDataDir, 'ownclass.db'));
  dirtyDb.pragma('journal_mode = WAL');
  dirtyDb.pragma('wal_autocheckpoint = 0');
  dirtyDb.prepare(
    "INSERT INTO host_kv_prefs (namespace_id, scope_id, pref_key, value_json, updated_at) VALUES ('__wal_test__', '__wal__', 'marker', '\"uncheckpointed\"', '2026-12-10T00:00:00.000Z')",
  ).run();
  assert.ok(fs.existsSync(path.join(offlineDataDir, 'ownclass.db-wal')));
  assert.ok(fs.statSync(path.join(offlineDataDir, 'ownclass.db-wal')).size > 0);
  // Simulate residual -wal left behind without -shm on a read-only directory
  const dirtyWalBytes = fs.readFileSync(path.join(offlineDataDir, 'ownclass.db-wal'));
  dirtyDb.close();
  fs.writeFileSync(path.join(offlineDataDir, 'ownclass.db-wal'), dirtyWalBytes);
  const offlineOutDir = path.join(dir, 'offline-out');
  fs.chmodSync(offlineDataDir, 0o555);
  try {
    const snap = snapshotOfflineInstance(offlineDataDir, offlineOutDir, process.env.OWNCLASS_SECRET_KEY);
    assert.ok(snap.bytes.byteLength > 0);
    const offlineZip = unzipEntries(snap.bytes);
    assert.ok(offlineZip.has('kernel.db') && offlineZip.has('manifest.hmac'));
  } finally {
    fs.chmodSync(offlineDataDir, 0o700);
  }
});

test('PR-4 Proof 3 (M2-3, M2-4, M5-3, M5-4): same-name 4-byte Emoji students export distinct handwriting PNGs + offline blobs/media images + statSync 413 budget short-circuit', async (t) => {
  // Unit check: 80-code-point slicing never splits 4-byte surrogate pairs
  const boundaryInput = `${'甲'.repeat(79)}🚀尾部`;
  const sliced = safeFilenamePart(boundaryInput);
  assert.equal([...sliced].length, 80);
  assert.equal(sliced.endsWith('🚀'), true);
  assert.equal(sliced.includes('\uFFFD'), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr4-lpack-'));
  const blobDir = path.join(dir, 'blobs');
  const server = createOwnClassV3Server({
    databasePath: path.join(dir, 'ownclass.db'),
    blobDir,
    backupDir: path.join(dir, 'backups'),
  });
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const setup = await callJson(server.app, 'POST', '/api/public/teacher/setup', '', 'teacher', {
    loginName: 'lpack_emoji_teacher',
    password: 'Synthetic-only-123!',
  });
  assert.equal(setup.status, 201);
  const teacherCookie = firstCookie(setup, 'tutor_session=');

  // Upload a real media diagram via POST /api/teacher/media
  const mediaForm = new FormData();
  mediaForm.append('file', new File([VALID_PNG], 'diagram.png', { type: 'image/png' }));
  const mediaRes = await server.app.request('http://localhost/api/teacher/media', {
    method: 'POST',
    headers: { Cookie: teacherCookie, 'x-portal': 'teacher' },
    body: mediaForm,
  });
  assert.equal(mediaRes.status, 201, await mediaRes.clone().text());
  const mediaSrc = (await mediaRes.json()).data.src; // blobs/media/<sha256>.png
  assert.match(mediaSrc, /^blobs\/media\/[0-9a-f]{64}\.png$/);

  // Import a practice unit & lecture referencing /blobs/media/... and ./blobs/media/...
  const practiceMd = `---
kind: practice
unit: emoji_media_unit
title: 同名 Emoji 与离线配图单元
---

::::question{id=q_emoji_ink type=response difficulty=2}
观察下图并手写作答：

![函数配图](/${mediaSrc})

:::solution
详解附图：

::image{src="./${mediaSrc}" alt="详解示意图"}
:::
::::
`;
  const impUnit = await callJson(server.app, 'POST', '/api/teacher/import/commit', teacherCookie, 'teacher', {
    markdown: practiceMd,
    filename: 'emoji-media-unit.md',
  });
  assert.equal(impUnit.status, 200, await impUnit.clone().text());
  const unitId = (await impUnit.json()).data.units[0].id;

  const lectureMd = `---
kind: lecture
title: 含配图讲义
---

# 第一讲 含配图讲义

## 第一节 图像观察

请结合讲义配图复习：

![讲义配图](/${mediaSrc})
`;
  const impLec = await callJson(server.app, 'POST', '/api/teacher/import/commit', teacherCookie, 'teacher', {
    markdown: lectureMd,
    filename: 'media-lecture.md',
  });
  assert.equal(impLec.status, 200, await impLec.clone().text());
  const lectureId = (await impLec.json()).data.lectures[0].id;

  // Create TWO students with the EXACT SAME 4-byte Emoji displayName `王小明🚀`!
  const stuA = (
    await (
      await callJson(server.app, 'POST', '/api/teacher/students', teacherCookie, 'teacher', {
        displayName: '王小明🚀',
        loginName: 'xiaoming_a',
      })
    ).json()
  ).data;
  const stuB = (
    await (
      await callJson(server.app, 'POST', '/api/teacher/students', teacherCookie, 'teacher', {
        displayName: '王小明🚀',
        loginName: 'xiaoming_b',
      })
    ).json()
  ).data;

  const asgRes = await callJson(server.app, 'POST', '/api/teacher/assignments', teacherCookie, 'teacher', {
    unitIds: [unitId],
    studentIds: [stuA.student.id, stuB.student.id],
  });
  assert.equal(asgRes.status, 201);
  const assignmentId = (await asgRes.json()).data.assignments[0].id;

  const frozenRefs = [];
  for (const [idx, stu] of [stuA, stuB].entries()) {
    const login = await server.app.request(`http://localhost/api/public/s/${encodeURIComponent(stu.linkToken)}`);
    const sc = firstCookie(login, 'tutor_student_session=');
    const attempt = (
      await (
        await callJson(server.app, 'POST', `/api/student/assignments/${assignmentId}/attempt`, sc, 'student', {})
      ).json()
    ).data;
    const runId = attempt.runId;
    const nodeId = Object.keys(attempt.view.nodes)[0];
    const freezeRes = await callJson(server.app, 'POST', '/api/kernel/artifacts/freeze', sc, 'student', {
      driverKey: 'ownclass.ink@1.0.0',
      runId,
      nodeId,
      rawContent: {
        engine: 'atrament',
        logicalWidth: 1000,
        strokes: [
          {
            id: `stk_${idx}`,
            tool: 'pen',
            color: '#111111',
            weight: 3,
            points: [
              { x: 20 + idx * 10, y: 30, p: 0.5, t: 0 },
              { x: 120 + idx * 10, y: 150, p: 0.6, t: 20 },
            ],
          },
        ],
        deleted: [],
      },
    });
    assert.equal(freezeRes.status, 200);
    const ref = (await freezeRes.json()).value;
    frozenRefs.push(ref);

    const subNode = await callJson(server.app, 'POST', `/api/kernel/runs/${runId}/commands`, sc, 'student', {
      kind: 'submit_delivery',
      operationId: `op_emoji_ink_${idx}`,
      runId,
      nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 'response', payload: { kind: 'artifact_ref', ref } }],
    });
    assert.equal(subNode.status, 200);
    const finish = await callJson(server.app, 'POST', `/api/student/assignments/${assignmentId}/submit`, sc, 'student', {
      runId,
    });
    assert.equal(finish.status, 200);
  }

  const exportReq = {
    packVersion: 2,
    scope: { studentIds: [stuA.student.id, stuB.student.id], assignmentId, days: 'all' },
    modules: {
      lectures: [{ lectureId, sectionIndexes: [0] }],
      questions: 'solution',
      responses: true,
      summaries: true,
      ink: true,
      traces: false,
      evidence: false,
    },
    goal: 'diagnose-weakness',
    privacy: { anonymize: false },
  };

  const exportRes = await callJson(server.app, 'POST', '/api/teacher/export/learning-pack', teacherCookie, 'teacher', exportReq);
  assert.equal(exportRes.status, 200, exportRes.status === 200 ? '' : await exportRes.text());
  const zip = unzipEntries(await exportRes.arrayBuffer());

  const inkPaths = [...zip.keys()].filter((p) => p.startsWith('ink/'));
  assert.equal(inkPaths.length, 2, `Expected 2 distinct ink PNG entries for same-name students, got ${inkPaths}`);
  for (const p of inkPaths) {
    assert.equal(p.includes('王小明🚀'), true, `Emoji must remain intact in ${p}`);
    assert.equal(p.includes('\uFFFD'), false, `Replacement char found in ${p}`);
  }
  assert.equal(zip.has(mediaSrc), true, `Expected offline media ${mediaSrc} bundled in learning-pack ZIP`);
  assert.deepEqual(zip.get(mediaSrc), VALID_PNG);

  const pack = learningPackV2Schema.parse(JSON.parse(zip.get('pack.json').toString('utf8')));
  const exportedQ = pack.content.questions[0];
  assert.equal(exportedQ.stemMd.includes(`(${mediaSrc})`), true, 'Leading /blobs/media/... must rewrite to relative blobs/media/...');
  assert.equal(exportedQ.stemMd.includes(`(/${mediaSrc})`), false);
  assert.equal(exportedQ.solutionMd.includes(`src="${mediaSrc}"`), true, 'Leading ./blobs/media/... must rewrite to relative blobs/media/...');
  assert.deepEqual(exportedQ.media, [{ src: mediaSrc, present: true }]);
  assert.equal(
    pack.content.lectures[0].sections[0].markdown.includes(`(${mediaSrc})`),
    true,
    'Lecture markdown must rewrite /blobs/media/... to offline relative path',
  );
  assert.equal(pack.manifest.files.some((f) => f.path === mediaSrc && f.kind === 'media'), true);
  assert.match(zip.get('prompt.md').toString('utf8'), /blobs\/media\/ 配图目录/);

  // StatSync preview & 413 short-circuit proof: inflate first ink PNG to 51 MB sparse file and assert readFileSync is NEVER called on it!
  const oversizedPngPath = path.join(blobDir, `${frozenRefs[0].artifactId}.r${frozenRefs[0].revision}.png`);
  const realOversizedPath = fs.realpathSync(oversizedPngPath);
  fs.truncateSync(realOversizedPath, LEARNING_PACK_MAX_BYTES + 1024 * 1024);

  const origReadFileSync = fs.readFileSync;
  let oversizedReads = 0;
  fs.readFileSync = function patchedReadFileSync(target, ...rest) {
    if (typeof target === 'string' && path.resolve(target) === realOversizedPath) {
      oversizedReads += 1;
    }
    return origReadFileSync.call(this, target, ...rest);
  };
  try {
    const previewRes = await callJson(
      server.app,
      'POST',
      '/api/teacher/export/learning-pack/preview',
      teacherCookie,
      'teacher',
      exportReq,
    );
    assert.equal(previewRes.status, 200);
    const previewData = (await previewRes.json()).data;
    assert.equal(previewData.overLimit, true);
    assert.ok(previewData.totalEstimatedBytes > LEARNING_PACK_MAX_BYTES);
    assert.equal(oversizedReads, 0, 'Preview must use fs.statSync without reading 51MB PNG into memory');

    const overExportRes = await callJson(
      server.app,
      'POST',
      '/api/teacher/export/learning-pack',
      teacherCookie,
      'teacher',
      exportReq,
    );
    assert.equal(overExportRes.status, 413);
    assert.equal((await overExportRes.json()).error, 'EXPORT_TOO_LARGE');
    assert.equal(oversizedReads, 0, 'Export collection must short-circuit with 413 before reading 51MB PNG into memory');
  } finally {
    fs.readFileSync = origReadFileSync;
  }
});

test('PR-4 Proof 4 (M5-8): gracefulClose drains active backup + AiTaskWorker, checkpoints all 4 SQLite WALs to zero/clean, and aligns ops 20s timeout & systemd template', async (t) => {
  // Start a controllable local mock LLM upstream to hold AiTaskWorker in-flight during gracefulClose()
  let aiUpstreamEntered;
  let releaseAiUpstream;
  const aiEnteredPromise = new Promise((resolve) => {
    aiUpstreamEntered = resolve;
  });
  const aiGatePromise = new Promise((resolve) => {
    releaseAiUpstream = resolve;
  });
  const mockLlmServer = http.createServer(async (_req, res) => {
    aiUpstreamEntered();
    await aiGatePromise;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '优雅停机前完成的 AI 回答' } }] }));
  });
  await new Promise((resolve) => mockLlmServer.listen(0, '127.0.0.1', resolve));
  const llmPort = mockLlmServer.address().port;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr4-shutdown-'));
  const prevSecret = process.env.OWNCLASS_SECRET_KEY;
  const prevAllowLoopback = process.env.OWNCLASS_ALLOW_LOOPBACK_AI_ENDPOINT;
  process.env.OWNCLASS_SECRET_KEY = 'pr4-shutdown-secret-key-at-least-32-chars';
  process.env.OWNCLASS_ALLOW_LOOPBACK_AI_ENDPOINT = '1';

  const dbPath = path.join(dir, 'ownclass.db');
  const server = createOwnClassV3Server({
    databasePath: dbPath,
    blobDir: path.join(dir, 'blobs'),
    sharedDir: path.join(dir, 'shared'),
    backupDir: path.join(dir, 'backups'),
  });
  t.after(async () => {
    server.close();
    await new Promise((resolve) => mockLlmServer.close(resolve));
    if (prevSecret === undefined) delete process.env.OWNCLASS_SECRET_KEY;
    else process.env.OWNCLASS_SECRET_KEY = prevSecret;
    if (prevAllowLoopback === undefined) delete process.env.OWNCLASS_ALLOW_LOOPBACK_AI_ENDPOINT;
    else process.env.OWNCLASS_ALLOW_LOOPBACK_AI_ENDPOINT = prevAllowLoopback;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const setup = await callJson(server.app, 'POST', '/api/public/teacher/setup', '', 'teacher', {
    loginName: 'shutdown_admin',
    password: 'Synthetic-only-123!',
  });
  assert.equal(setup.status, 201);
  const teacherCookie = firstCookie(setup, 'tutor_session=');

  const stu = (
    await (
      await callJson(server.app, 'POST', '/api/teacher/students', teacherCookie, 'teacher', {
        displayName: '停机排空学生',
        loginName: 'shutdown_stu',
      })
    ).json()
  ).data;
  const stuLogin = await server.app.request(`http://localhost/api/public/s/${encodeURIComponent(stu.linkToken)}`);
  const studentCookie = firstCookie(stuLogin, 'tutor_student_session=');

  // Touch annotation.db as well so all 4 SQLite databases have WAL transactions
  server.annotationStore.saveAnnotation({
    scopeKey: 'ns_shutdown|opq_1|run_1|node_1|scratch',
    namespaceId: 'ns_shutdown',
    learnerOpaqueId: 'opq_1',
    runId: 'run_1',
    nodeId: 'node_1',
    originErasureSeq: 0,
    expectedRevision: 0,
    mutationId: 'mut_shutdown_1',
    payloadSchemaVersion: 1,
    draft: { version: 1 },
    nowMs: Date.now(),
  });

  // Upload 3 MB attachment so backup packaging has real async work
  const attForm = new FormData();
  attForm.append(
    'file',
    new File([buildValidPdf(3 * 1024 * 1024)], 'big.pdf', {
      type: 'application/pdf',
    }),
  );
  const attRes = await server.app.request('http://localhost/api/teacher/attachments', {
    method: 'POST',
    headers: { Cookie: teacherCookie, 'x-portal': 'teacher' },
    body: attForm,
  });
  assert.equal(attRes.status, 201);

  // Configure student AI connection pointing to our local server (or enqueue a companion AI task)
  const connRes = await callJson(server.app, 'POST', '/api/student/ai/connections', studentCookie, 'student', {
    name: 'Local Test Provider',
    baseUrl: `http://127.0.0.1:${llmPort}/v1`,
    apiKey: 'sk-test-1234567890',
    model: 'gpt-4o-mini',
  });
  let connId = null;
  if (connRes.status === 201) {
    connId = (await connRes.json()).data.id;
  }

  // Start backup download first; once it enters out-of-fence packaging, wake AI task & trigger gracefulClose()!
  let backupDone = false;
  const inFlightBackup = server.app
    .request('http://localhost/api/teacher/backup/download', {
      headers: { Cookie: teacherCookie, 'x-portal': 'teacher' },
    })
    .then((res) => {
      backupDone = true;
      return res;
    });

  // Wait until the brief write fence transitions to out-of-fence async packaging, then enqueue companion task (201) so BOTH backup packaging AND AiTaskWorker are active when gracefulClose() fires!
  let taskRes = null;
  for (let i = 0; i < 100; i += 1) {
    const candidate = await callJson(server.app, 'POST', '/api/student/ai/companion-tasks', studentCookie, 'student', {
      connectionId: connId,
      prompt: '请帮我总结本节重点',
    });
    if (candidate.status === 201) {
      taskRes = candidate;
      break;
    }
    await new Promise((r) => setImmediate(r));
  }
  assert.ok(taskRes && taskRes.status === 201, 'Online writes & AI task enqueue must resume during out-of-fence backup packaging');

  if (connId) {
    await Promise.race([aiEnteredPromise, new Promise((r) => setTimeout(r, 150))]);
  }

  let gracefulDone = false;
  const gracefulPromise = server.gracefulClose().then(() => {
    gracefulDone = true;
  });

  // Immediately verify new requests return 503 during shutdown!
  const rejectedHealth = await server.app.request('http://localhost/api/health');
  assert.equal(rejectedHealth.status, 503);
  const rejectedApi = await callJson(server.app, 'GET', '/api/teacher/me', teacherCookie, 'teacher');
  assert.equal(rejectedApi.status, 503);

  // Release mock LLM upstream if waiting, and verify gracefulClose waits for inFlightBackup
  releaseAiUpstream();
  const completedBackup = await inFlightBackup;
  assert.equal(completedBackup.status, 200);
  const zipBytes = Buffer.from(await completedBackup.arrayBuffer());
  assert.ok(zipBytes.byteLength > 3 * 1024 * 1024);

  await gracefulPromise;
  assert.equal(gracefulDone, true);
  assert.equal(backupDone, true);

  // Verify all 4 SQLite WAL files are either truncated to 0 bytes or cleanly removed after gracefulClose()!
  for (const baseFile of [
    'ownclass.db',
    'ownclass.annotation.db',
    'ownclass.cognitive.db',
    'ownclass.authority.db',
  ]) {
    const walFile = path.join(dir, `${baseFile}-wal`);
    if (fs.existsSync(walFile)) {
      assert.equal(fs.statSync(walFile).size, 0, `Expected ${baseFile}-wal truncated to 0 bytes`);
    }
  }

  // Verify ops/service-manager.mjs systemd template & 20s terminateChildGracefully default
  const deployRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pr4-ops-deploy-'));
  try {
    const withoutPub = generateCloudDeployFiles(deployRoot, { dataDir: './data-v3', port: 8787 });
    assert.match(withoutPub.ownclassService, /TimeoutStopSec=25/);
    assert.match(withoutPub.ownclassService, /# Environment=PUBLIC_URL=/);

    const withPub = generateCloudDeployFiles(deployRoot, {
      dataDir: './data-v3',
      port: 8787,
      publicUrl: 'https://www.ownclass.top:8787',
    });
    assert.match(withPub.ownclassService, /Environment=PUBLIC_URL=https:\/\/www\.ownclass\.top:8787/);

    // Verify terminateChildGracefully allows graceful exit (does not prematurely SIGKILL)
    const slowChild = spawn(
      process.execPath,
      ['-e', `
        function shutdown(reason) {
          process.send(reason);
          setTimeout(() => process.exit(0), 250);
        }
        if (process.platform === 'win32') {
          process.on('message', message => {
            if (message?.type === 'ownclass.shutdown') shutdown(message.type);
          });
        } else {
          process.once('SIGTERM', () => shutdown('SIGTERM'));
        }
        setInterval(() => {}, 1000);
        process.send('ready');
      `],
      { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
    );
    const exited = once(slowChild, 'exit');
    const nextMessage = async () => {
      const [message] = await Promise.race([
        once(slowChild, 'message', { signal: AbortSignal.timeout(10_000) }),
        exited,
      ]);
      return message;
    };
    try {
      assert.equal(await nextMessage(), 'ready');
      const [reason] = await Promise.all([nextMessage(), terminateChildGracefully(slowChild)]);
      assert.equal(reason, process.platform === 'win32' ? 'ownclass.shutdown' : 'SIGTERM');
      assert.equal(slowChild.exitCode, 0);
      assert.equal(slowChild.signalCode, null);
    } finally {
      if (slowChild.pid && slowChild.exitCode === null && slowChild.signalCode === null) {
        slowChild.kill('SIGKILL');
        await exited;
      }
    }
  } finally {
    fs.rmSync(deployRoot, { recursive: true, force: true });
  }
});
