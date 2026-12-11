import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  learningPackJsonSchema,
  learningPackPreviewDataSchema,
  learningPackSchema,
  learningPackV2JsonSchema,
  learningPackV2Schema,
} from '../../packages/contract/dist/index.js';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

function cookiePair(response) {
  const raw = response.headers.get('set-cookie');
  assert.ok(raw, 'expected Set-Cookie header');
  return raw.split(';')[0];
}

async function postJson(app, url, cookie, body, extraHeaders = {}) {
  return app.request(`http://localhost${url}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

function unzipEntries(bytes) {
  const buffer = Buffer.from(bytes);
  let eocd = -1;
  for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 65_557); offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  assert.notEqual(eocd, -1, 'ZIP end-of-central-directory record must exist');

  const count = buffer.readUInt16LE(eocd + 10);
  let centralOffset = buffer.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let index = 0; index < count; index += 1) {
    assert.equal(buffer.readUInt32LE(centralOffset), 0x02014b50, 'central directory entry signature');
    const method = buffer.readUInt16LE(centralOffset + 10);
    const compressedSize = buffer.readUInt32LE(centralOffset + 20);
    const nameLength = buffer.readUInt16LE(centralOffset + 28);
    const extraLength = buffer.readUInt16LE(centralOffset + 30);
    const commentLength = buffer.readUInt16LE(centralOffset + 32);
    const localOffset = buffer.readUInt32LE(centralOffset + 42);
    const name = buffer.subarray(centralOffset + 46, centralOffset + 46 + nameLength).toString('utf8');

    assert.equal(buffer.readUInt32LE(localOffset), 0x04034b50, 'local file header signature');
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataOffset, dataOffset + compressedSize);
    const value = method === 0
      ? Buffer.from(compressed)
      : method === 8
        ? zlib.inflateRawSync(compressed)
        : assert.fail(`unsupported ZIP method ${method}`);
    entries.set(name, value);
    centralOffset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

const UNIT_MD = `---
kind: practice
unit: learning_pack_unit
title: 学情包单元
---

::::question{id=q_choice type=choice difficulty=2 knowledge="整数运算"}
$1 + 1 = ?$
- [x] 2
- [ ] 3
:::solution
把两个 1 相加得到 2。
:::
::::
`;

const CONDITIONAL_UNIT_MD = `---
kind: practice
unit: learning_pack_conditional_unit
title: 学情包条件单元
---

::::question{id=q_gate type=choice difficulty=1}
$1 + 1 = ?$
- [x] 2
- [ ] 3
::::

::::question{id=q_remedial type=choice difficulty=1}
$2 + 2 = ?$
- [ ] 3
- [x] 4
::::
`;

const INK_UNIT_MD = `---
kind: practice
unit: learning_pack_ink_unit
title: 学情包手写证据单元
---

::::question{id=q_ink type=solve difficulty=2 knowledge="过程表达"}
请手写完整计算过程。
::::
`;

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

async function createStudent(app, teacherCookie, displayName, loginName) {
  const response = await postJson(app, '/api/teacher/students', teacherCookie, { displayName, loginName });
  assert.equal(response.status, 201);
  return (await response.json()).data;
}

async function startAndCompleteAssignment(app, studentLinkToken, assignmentId, operationSuffix) {
  const login = await app.request(`http://localhost/api/public/s/${encodeURIComponent(studentLinkToken)}`);
  assert.equal(login.status, 200);
  const studentCookie = cookiePair(login);
  const started = await postJson(
    app,
    `/api/student/assignments/${assignmentId}/attempt`,
    studentCookie,
    {},
    { 'x-portal': 'student' },
  );
  if (started.status !== 200) {
    assert.fail(`assignment attempt start failed (${started.status}): ${await started.text()}`);
  }
  const startedData = (await started.json()).data;
  const runId = startedData.runId;
  const nodeId = Object.keys(startedData.view.nodes)[0];
  assert.ok(nodeId, 'assignment attempt must expose at least one Kernel node');
  const submitted = await postJson(
    app,
    `/api/kernel/runs/${runId}/commands`,
    studentCookie,
    {
      kind: 'submit_delivery',
      operationId: `op_learning_pack_${operationSuffix}`,
      runId,
      nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'B' } }],
    },
    { 'x-portal': 'student' },
  );
  if (submitted.status !== 200) {
    assert.fail(`submit delivery failed (${submitted.status}): ${await submitted.text()}`);
  }
  const finished = await postJson(
    app,
    `/api/student/assignments/${assignmentId}/submit`,
    studentCookie,
    { runId },
    { 'x-portal': 'student' },
  );
  if (finished.status !== 200) {
    assert.fail(`whole-paper submit failed (${finished.status}): ${await finished.text()}`);
  }
  return runId;
}

async function createCustomLearningPackFixture(t, input) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `learning-pack-${input.slug}-`));
  let now = '2026-11-27T10:00:00.000Z';
  const clock = {
    nowIso: () => now,
    monotonicMs: () => Date.parse(now),
  };
  const server = createOwnClassV3Server({
    databasePath: path.join(dir, 'db'),
    blobDir: path.join(dir, 'blobs'),
    backupDir: path.join(dir, 'backups'),
    clock,
  });
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const app = server.app;
  const username = `learning_pack_${input.slug}`;
  const setup = await postJson(app, '/api/public/teacher/setup', null, {
    loginName: username,
    password: 'Synthetic-only-123!',
  });
  assert.equal(setup.status, 201);
  const teacherCookie = cookiePair(setup);
  const student = await createStudent(app, teacherCookie, `Learner ${input.slug}`, `learner_${input.slug}`);
  const imported = await postJson(app, '/api/teacher/import/commit', teacherCookie, {
    markdown: input.markdown,
    filename: `${input.slug}.md`,
  });
  assert.equal(imported.status, 200);
  const unit = (await imported.json()).data;
  const createdAssignment = await postJson(app, '/api/teacher/assignments', teacherCookie, {
    unitIds: [unit.unitId],
    studentIds: [student.student.id],
  });
  assert.equal(createdAssignment.status, 201);
  const assignmentId = (await createdAssignment.json()).data.assignments[0].id;

  const db = server.handle.app.kernel.store.db;
  const account = db.prepare(
    'SELECT account_id, namespace_id FROM host_accounts WHERE username = ?',
  ).get(username);
  assert.ok(account);
  const teacherActor = {
    namespaceId: account.namespace_id,
    principalId: account.account_id,
    principalKind: 'human',
    auditPurpose: 'learning-pack-edge-fixture',
    hostMeta: { role: 'teacher' },
  };
  const studentActor = {
    namespaceId: account.namespace_id,
    principalId: student.student.id,
    principalKind: 'human',
    learnerId: student.student.id,
    auditPurpose: 'learning-pack-edge-fixture',
    hostMeta: { role: 'student' },
  };
  const persisted = server.handle.app.kernel.engine.exportPersistenceSnapshot();
  const sourceSpec = persisted.compiledSpecs.find(
    (spec) => spec.namespaceId === account.namespace_id && spec.specId === unit.specId && spec.version === unit.specVersion,
  );
  assert.ok(sourceSpec);
  const customSpec = input.transformSpec(sourceSpec);
  const registered = await server.handle.app.kernel.registerSpec(teacherActor, customSpec);
  assert.equal(registered.ok, true, registered.ok ? '' : registered.error.message);
  db.prepare('UPDATE host_assignments SET spec_id = ?, spec_version = ? WHERE namespace_id = ? AND id = ?')
    .run(customSpec.specId, customSpec.version, account.namespace_id, assignmentId);
  db.prepare('DELETE FROM host_assignment_specs WHERE namespace_id = ? AND assignment_id = ?')
    .run(account.namespace_id, assignmentId);
  db.prepare('INSERT INTO host_assignment_specs(namespace_id, spec_id, assignment_id) VALUES (?, ?, ?)')
    .run(account.namespace_id, customSpec.specId, assignmentId);

  const started = await server.handle.app.kernel.startRun({
    actor: studentActor,
    operationId: `op_start_${input.slug}`,
    spec: { kind: 'registered', specId: customSpec.specId, specVersion: customSpec.version },
  });
  assert.equal(started.ok, true, started.ok ? '' : started.error.message);
  const runId = started.value.run.runId;

  function recordSubmittedAttempt(submittedAt) {
    db.prepare(
      `INSERT INTO host_learning_attempts
         (namespace_id, run_id, student_id, source_type, assignment_id, course_id,
          unit_id, started_at, submitted_at, attempt_no, feedback_mode)
       VALUES (?, ?, ?, 'assignment', ?, NULL, ?, ?, ?, 1, 'after_attempt')`,
    ).run(
      account.namespace_id,
      runId,
      student.student.id,
      assignmentId,
      unit.unitId,
      '2026-11-27T10:00:00.000Z',
      submittedAt,
    );
  }

  return {
    app,
    server,
    teacherCookie,
    teacherActor,
    studentActor,
    student,
    assignmentId,
    unit,
    customSpec,
    runId,
    recordSubmittedAttempt,
    setNow(value) { now = value; },
  };
}

test('native student identifiers export through their public UUID aliases', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'learning-pack-native-'));
  const server = createOwnClassV3Server({ databasePath: path.join(dir, 'db'), blobDir: path.join(dir, 'blobs'), backupDir: path.join(dir, 'backups') });
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const app = server.app;
  const setup = await postJson(app, '/api/public/teacher/setup', null, { loginName: 'native_teacher', password: 'Synthetic-only-123!' });
  assert.equal(setup.status, 201); const teacher = cookiePair(setup);
  const native = { studentId: 'stu_a1b2c3d4e5f60718', loginToken: 'stulnk_native_pack_export_token_01' };
  const ownerNs = server.sessionStore.findByToken(teacher.split('=')[1]).namespaceId;
  server.handle.app.kernel.store.db.prepare('INSERT INTO host_students (student_id, namespace_id, display_name, login_token_hash, login_token_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(native.studentId, ownerNs, 'Native private name', (await import('node:crypto')).createHash('sha256').update(native.loginToken, 'utf8').digest('hex'), '2099-01-01T00:00:00.000Z', '2026-11-27T00:00:00.000Z');
  const listed = await app.request('http://localhost/api/teacher/students', { headers: { Cookie: teacher } });
  const studentId = (await listed.json()).data.students[0].id;
  const imported = await postJson(app, '/api/teacher/import/commit', teacher, { markdown: UNIT_MD });
  assert.equal(imported.status, 200); const unit = (await imported.json()).data;
  const createdAssignment = await postJson(app, '/api/teacher/assignments', teacher, { unitIds: [unit.unitId], studentIds: [studentId] });
  assert.equal(createdAssignment.status, 201); const assignmentId = (await createdAssignment.json()).data.assignments[0].id;
  await startAndCompleteAssignment(app, native.loginToken, assignmentId, 'native');
  const request = { scope: { studentIds: [studentId], assignmentId, days: 30 }, modules: { summaries: true, responses: true }, goal: 'diagnose-weakness' };
  const response = await postJson(app, '/api/teacher/export/learning-pack', teacher, request);
  assert.equal(response.status, 200, response.status === 200 ? '' : await response.text());
  const zip = unzipEntries(await response.arrayBuffer());
  const text = zip.get('pack.json').toString('utf8'); const pack = learningPackSchema.parse(JSON.parse(text));
  assert.deepEqual(pack.students.map(s => s.id), [studentId]);
  assert.equal(pack.attempts.summaries[0].studentId, studentId);
  assert.equal(pack.attempts.responses[0].studentId, studentId);
  assert.equal(text.includes('Native private name'), false); assert.equal(text.includes(native.studentId), false);
});

test('exported judgments follow Kernel lane precedence, targeted revokes and the requested historical cutoff', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'learning-pack-verdict-'));
  let now = '2026-11-27T10:00:00.000Z';
  const server = createOwnClassV3Server({ databasePath: path.join(dir, 'db'), blobDir: path.join(dir, 'blobs'), backupDir: path.join(dir, 'backups'), clock: { nowIso: () => now, monotonicMs: () => Date.parse(now) } });
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const app = server.app;
  const setup = await postJson(app, '/api/public/teacher/setup', null, { loginName: 'verdict_teacher', password: 'Synthetic-only-123!' });
  assert.equal(setup.status, 201); const tc = cookiePair(setup);
  const student = await createStudent(app, tc, 'Synthetic learner', 'export_learner');
  const imported = await postJson(app, '/api/teacher/import/commit', tc, { markdown: UNIT_MD });
  assert.equal(imported.status, 200); const unit = (await imported.json()).data;
  const created = await postJson(app, '/api/teacher/assignments', tc, { unitIds: [unit.unitId], studentIds: [student.student.id] });
  assert.equal(created.status, 201); const id = (await created.json()).data.assignments[0].id;
  const runId = await startAndCompleteAssignment(app, student.linkToken, id, 'verdict');
  async function boot() {
    const response = await app.request(`http://localhost/api/kernel/runs/${runId}/bootstrap`, { headers: { Cookie: tc, 'x-portal': 'teacher' } });
    assert.equal(response.status, 200); return (await response.json()).value;
  }
  let operation = 0;
  async function command(input) {
    const response = await postJson(app, `/api/kernel/runs/${runId}/commands`, tc, { runId, operationId: `export_verdict_${++operation}`, ...input }, { 'x-portal': 'teacher' });
    assert.equal(response.status, 200, response.status === 200 ? '' : await response.text());
    return (await response.json()).value.fact;
  }
  async function exported(asOf = now) {
    const response = await postJson(app, '/api/teacher/export/learning-pack', tc, { asOf, scope: { studentIds: [student.student.id], assignmentId: id, days: 'all' }, modules: { summaries: true, responses: true }, goal: 'diagnose-weakness' });
    assert.equal(response.status, 200, response.status === 200 ? '' : await response.text());
    return learningPackSchema.parse(JSON.parse(unzipEntries(await response.arrayBuffer()).get('pack.json').toString('utf8'))).attempts;
  }
  const b = await boot(); const node = b.spec.nodes[0]; const initial = b.initialView.nodes[node.nodeId].feedback.unitVerdicts[0];
  now = '2026-11-27T10:01:00.000Z';
  const manual = await command({ kind: 'record_verdict', action: 'assert', target: initial.target, lane: 'manual', expectedRevision: initial.latestCasRevision, outcome: 'correct' });
  now = '2026-11-27T10:02:00.000Z';
  const lateAuto = await command({ kind: 'record_verdict', action: 'assert', target: initial.target, lane: 'auto', expectedRevision: manual.casRevision, outcome: 'incorrect' });
  assert.equal((await boot()).initialView.summary.numerator, 1);
  const current = await exported();
  assert.equal(current.responses[0].finalCorrect, true, 'manual wins even when a later auto verdict has no producer field');
  assert.equal(current.summaries[0].scoreFinal, 100);
  assert.equal((await exported('2026-11-27T10:00:30.000Z')).responses[0].finalCorrect, false);
  now = '2026-11-27T10:03:00.000Z';
  const newerManual = await command({ kind: 'record_verdict', action: 'assert', target: initial.target, lane: 'manual', expectedRevision: lateAuto.casRevision, outcome: 'correct' });
  now = '2026-11-27T10:04:00.000Z';
  const revocation = await command({ kind: 'record_verdict', action: 'revoke', revokedFactId: manual.factId, expectedRevision: newerManual.casRevision });
  assert.equal((await boot()).initialView.summary.numerator, 1);
  assert.equal((await exported()).responses[0].finalCorrect, true, 'revoking an older verdict must not erase a newer assertion on that lane');
  now = '2026-11-27T10:05:00.000Z';
  await command({ kind: 'record_verdict', action: 'revoke', revokedFactId: newerManual.factId, expectedRevision: revocation.casRevision });
  assert.equal((await exported()).responses[0].finalCorrect, false);
  assert.equal((await exported('2026-11-27T10:04:30.000Z')).responses[0].finalCorrect, true);
});

test('learning-pack export validates the formal request and returns a scoped private ZIP', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-learning-pack-'));
  let nowMs = Date.parse('2026-11-01T09:00:00.000Z');
  const clock = {
    nowIso: () => new Date(nowMs).toISOString(),
    monotonicMs: () => nowMs,
  };
  const server = createOwnClassV3Server({
    databasePath: path.join(tmpDir, 'learning-pack.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    backupDir: path.join(tmpDir, 'backups'),
    clock,
    adminPrincipalIds: [],
  });

  try {
    const app = server.app;
    const setup = await postJson(app, '/api/public/teacher/setup', null, {
      loginName: 'learning_pack_teacher',
      password: 'LearningPack123!',
    });
    assert.equal(setup.status, 201);
    let teacherCookie = cookiePair(setup);

    const imported = await postJson(app, '/api/teacher/import/commit', teacherCookie, {
      markdown: UNIT_MD,
      filename: 'learning-pack.md',
    });
    assert.equal(imported.status, 200);
    const unit = (await imported.json()).data;

    const courseResponse = await postJson(app, '/api/teacher/courses', teacherCookie, {
      title: '仅本租户课程',
      description: 'learning pack scope',
    });
    assert.equal(courseResponse.status, 201);
    const courseId = (await courseResponse.json()).data.id;

    const selectedStudent = await createStudent(app, teacherCookie, '范围内真名甲', 'lp_student_a');
    const excludedStudent = await createStudent(app, teacherCookie, '范围外真名乙', 'lp_student_b');
    for (const studentId of [selectedStudent.student.id, excludedStudent.student.id]) {
      const enrolled = await postJson(app, `/api/teacher/courses/${courseId}/members`, teacherCookie, {
        studentIds: [studentId],
      });
      assert.equal(enrolled.status, 200);
    }

    const oldAssignmentResponse = await postJson(app, '/api/teacher/assignments', teacherCookie, {
      title: '旧作业',
      courseId,
      unitIds: [unit.unitId],
      studentIds: [selectedStudent.student.id],
    });
    assert.equal(oldAssignmentResponse.status, 201);
    const oldAssignmentId = (await oldAssignmentResponse.json()).data.assignments[0].id;
    await startAndCompleteAssignment(app, selectedStudent.linkToken, oldAssignmentId, 'old');

    nowMs = Date.parse('2026-11-24T09:00:00.000Z');
    const relogin = await postJson(app, '/api/public/teacher/login', null, {
      loginName: 'learning_pack_teacher',
      password: 'LearningPack123!',
    });
    assert.equal(relogin.status, 200);
    teacherCookie = cookiePair(relogin);
    const assignmentResponse = await postJson(app, '/api/teacher/assignments', teacherCookie, {
      title: '本周作业',
      courseId,
      unitIds: [unit.unitId],
      studentIds: [selectedStudent.student.id, excludedStudent.student.id],
    });
    assert.equal(assignmentResponse.status, 201);
    const assignmentId = (await assignmentResponse.json()).data.assignments[0].id;
    const selectedRunId = await startAndCompleteAssignment(
      app,
      selectedStudent.linkToken,
      assignmentId,
      'selected',
    );
    await startAndCompleteAssignment(app, excludedStudent.linkToken, assignmentId, 'excluded');

    nowMs = Date.parse('2026-11-25T10:00:00.000Z');
    const request = {
      scope: {
        studentIds: [selectedStudent.student.id],
        courseId,
        assignmentId,
        days: 7,
      },
      modules: {
        lectures: [],
        questions: 'solution',
        responses: true,
        summaries: true,
        ink: false,
        traces: true,
        evidence: false,
      },
      goal: 'diagnose-weakness',
      customPrompt: '只引用数据包里的证据。',
      asOf: '2026-11-25T10:00:00.000Z',
    };

    const previewResponse = await postJson(app, '/api/teacher/export/learning-pack/preview', teacherCookie, request);
    assert.equal(previewResponse.status, 200);
    const previewEnvelope = await previewResponse.json();
    assert.equal(previewEnvelope.ok, true);
    const preview = learningPackPreviewDataSchema.parse(previewEnvelope.data);
    assert.equal(preview.asOf, request.asOf);
    assert.equal(preview.overLimit, false);
    assert.deepEqual(
      preview.files.slice(0, 5).map((file) => file.path),
      ['pack.json', 'summary.md', 'prompt.md', 'schema.json', '映射.txt'],
    );
    assert.equal(preview.totalEstimatedBytes, preview.files.reduce((sum, file) => sum + file.estimatedBytes, 0));

    const exportResponse = await postJson(app, '/api/teacher/export/learning-pack', teacherCookie, request);
    assert.equal(exportResponse.status, 200);
    assert.equal(exportResponse.headers.get('content-type'), 'application/zip');
    assert.match(exportResponse.headers.get('content-disposition') ?? '', /ownclass-learning-pack\.zip/);

    const zip = unzipEntries(await exportResponse.arrayBuffer());
    assert.deepEqual([...zip.keys()].slice(0, 5), [
      'pack.json',
      'summary.md',
      'prompt.md',
      'schema.json',
      '映射.txt',
    ]);
    const pack = learningPackSchema.parse(JSON.parse(zip.get('pack.json').toString('utf8')));
    assert.equal(pack.meta.anonymized, true);
    assert.deepEqual(pack.students.map((student) => student.name), ['学生A']);
    assert.equal(pack.attempts.summaries.length, 1);
    assert.equal(pack.attempts.summaries[0].assignmentId, assignmentId);
    assert.equal(pack.attempts.responses.length, 1);
    assert.equal(pack.content.questions.length, 1);
    assert.equal(pack.content.questions[0].questionId, 'q_choice');
    assert.ok(pack.content.questions[0].answers);
    assert.equal(pack.content.questions[0].solutionMd, '把两个 1 相加得到 2。');
    assert.equal(pack.traces.questions.length, 1);
    assert.equal(pack.summary.overall.attemptCount, 1);
    assert.equal(pack.attempts.summaries[0].attemptId.length, 36);
    assert.notEqual(pack.attempts.summaries[0].attemptId, selectedRunId);

    const packText = zip.get('pack.json').toString('utf8');
    const summaryText = zip.get('summary.md').toString('utf8');
    const promptText = zip.get('prompt.md').toString('utf8');
    const mappingText = zip.get('映射.txt').toString('utf8');
    assert.doesNotMatch(packText, /范围内真名甲|范围外真名乙/);
    assert.doesNotMatch(summaryText, /范围内真名甲|范围外真名乙/);
    assert.match(mappingText, /学生A\s*↔\s*范围内真名甲/);
    assert.doesNotMatch(mappingText, /范围外真名乙/);
    assert.match(promptText, /只引用数据包里的证据/);
    assert.deepEqual(JSON.parse(zip.get('schema.json').toString('utf8')), learningPackJsonSchema());

    const realNameResponse = await postJson(app, '/api/teacher/export/learning-pack', teacherCookie, {
      ...request,
      modules: {
        lectures: [],
        summaries: true,
        responses: false,
        ink: false,
        traces: false,
        evidence: false,
      },
      privacy: { anonymize: false },
    });
    assert.equal(realNameResponse.status, 200);
    const realNameZip = unzipEntries(await realNameResponse.arrayBuffer());
    assert.equal(realNameZip.has('映射.txt'), false);
    const realNamePack = learningPackSchema.parse(JSON.parse(realNameZip.get('pack.json').toString('utf8')));
    assert.deepEqual(realNamePack.students.map((student) => student.name), ['范围内真名甲']);
    assert.equal(realNamePack.content, undefined, 'unselected content section must be omitted');
    assert.equal(realNamePack.attempts.responses, undefined, 'unselected responses must be omitted');
    assert.equal(realNamePack.traces, undefined, 'unselected traces section must be omitted');

    const v2Response = await postJson(app, '/api/teacher/export/learning-pack', teacherCookie, {
      ...request,
      packVersion: 2,
      modules: {
        lectures: [],
        questions: 'answer',
        responses: true,
        summaries: false,
        ink: false,
        traces: false,
        evidence: false,
      },
    });
    assert.equal(v2Response.status, 200);
    const v2Zip = unzipEntries(await v2Response.arrayBuffer());
    const v2Pack = learningPackV2Schema.parse(JSON.parse(v2Zip.get('pack.json').toString('utf8')));
    assert.equal(v2Pack.meta.version, 2);
    assert.match(v2Pack.attempts.responses[0].questionRef, /^q\d{3}$/);
    assert.equal(v2Pack.attempts.responses[0].snapshotHash.length, 64);
    assert.ok(v2Pack.manifest.files.some((file) => file.path === 'schema.json'));
    assert.deepEqual(JSON.parse(v2Zip.get('schema.json').toString('utf8')), learningPackV2JsonSchema());

    const scalarEvidence = await postJson(app, '/api/teacher/export/learning-pack', teacherCookie, {
      ...request,
      packVersion: 2,
      modules: {
        lectures: [],
        responses: true,
        summaries: false,
        ink: false,
        traces: false,
        evidence: true,
      },
    });
    assert.equal(scalarEvidence.status, 200, scalarEvidence.status === 200 ? '' : await scalarEvidence.text());
    const scalarEvidenceZip = unzipEntries(await scalarEvidence.arrayBuffer());
    const scalarEvidencePack = learningPackV2Schema.parse(
      JSON.parse(scalarEvidenceZip.get('pack.json').toString('utf8')),
    );
    assert.deepEqual(scalarEvidencePack.attempts.responses[0].evidenceRefs, ['e001']);
    assert.equal(scalarEvidencePack.evidence[0].state, 'not_collected');
    assert.deepEqual(scalarEvidencePack.evidence[0].images, []);
    assert.equal(
      scalarEvidencePack.manifest.files.some(file => file.kind === 'evidence'),
      false,
      'a scalar delivery must be explicit not_collected evidence, never a fabricated image',
    );

    for (const endpoint of [
      '/api/teacher/export/learning-pack/preview',
      '/api/teacher/export/learning-pack',
    ]) {
      const invalid = await postJson(app, endpoint, teacherCookie, {});
      assert.equal(invalid.status, 400);
      const error = await invalid.json();
      assert.equal(error.ok, false);
      assert.equal(error.error, 'VALIDATION_ERROR');
    }

    const secondTeacher = await postJson(app, '/api/public/teacher/register', null, {
      loginName: 'learning_pack_teacher_2',
      password: 'LearningPack456!',
    });
    assert.equal(secondTeacher.status, 201);
    const secondTeacherCookie = cookiePair(secondTeacher);
    const foreignStudent = await createStudent(app, secondTeacherCookie, '另一租户学生', 'lp_foreign_student');
    const crossNamespace = await postJson(app, '/api/teacher/export/learning-pack', teacherCookie, {
      ...request,
      scope: { studentIds: [foreignStudent.student.id], days: 'all' },
    });
    assert.equal(crossNamespace.status, 404);
    const crossNamespaceError = await crossNamespace.json();
    assert.equal(crossNamespaceError.error, 'STUDENT_NOT_FOUND');
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('evidence export uses authorized frozen Kernel ArtifactRefs and fails closed when artifact history is missing', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'learning-pack-evidence-'));
  const blobDir = path.join(dir, 'blobs');
  const server = createOwnClassV3Server({
    databasePath: path.join(dir, 'db'),
    blobDir,
    backupDir: path.join(dir, 'backups'),
  });
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const app = server.app;
  const setup = await postJson(app, '/api/public/teacher/setup', null, {
    loginName: 'evidence_teacher',
    password: 'Synthetic-only-123!',
  });
  assert.equal(setup.status, 201);
  const teacherCookie = cookiePair(setup);
  const student = await createStudent(app, teacherCookie, 'Evidence learner', 'evidence_learner');
  const imported = await postJson(app, '/api/teacher/import/commit', teacherCookie, {
    markdown: INK_UNIT_MD,
    filename: 'evidence-unit.md',
  });
  assert.equal(imported.status, 200);
  const unit = (await imported.json()).data;
  const assigned = await postJson(app, '/api/teacher/assignments', teacherCookie, {
    unitIds: [unit.unitId],
    studentIds: [student.student.id],
  });
  assert.equal(assigned.status, 201);
  const assignmentId = (await assigned.json()).data.assignments[0].id;

  const login = await app.request(`http://localhost/api/public/s/${encodeURIComponent(student.linkToken)}`);
  assert.equal(login.status, 200);
  const studentCookie = cookiePair(login);
  const started = await postJson(
    app,
    `/api/student/assignments/${assignmentId}/attempt`,
    studentCookie,
    {},
    { 'x-portal': 'student' },
  );
  assert.equal(started.status, 200, started.status === 200 ? '' : await started.text());
  const startedData = (await started.json()).data;
  const nodeId = Object.keys(startedData.view.nodes)[0];
  assert.ok(nodeId);
  const frozen = await postJson(
    app,
    '/api/kernel/artifacts/freeze',
    studentCookie,
    {
      driverKey: 'ownclass.ink@1.0.0',
      runId: startedData.runId,
      nodeId,
      rawContent: {
        engine: 'atrament',
        logicalWidth: 1000,
        strokes: [
          {
            id: 'stroke_evidence_1',
            tool: 'pen',
            color: '#111111',
            weight: 2,
            points: [
              { x: 10, y: 20, p: 0.5, t: 0 },
              { x: 30, y: 40, p: 0.6, t: 20 },
            ],
          },
        ],
        snapshotPngBase64: ONE_PIXEL_PNG.toString('base64'),
      },
    },
    { 'x-portal': 'student' },
  );
  assert.equal(frozen.status, 200, frozen.status === 200 ? '' : await frozen.text());
  const artifactRef = (await frozen.json()).value;
  const delivered = await postJson(
    app,
    `/api/kernel/runs/${startedData.runId}/commands`,
    studentCookie,
    {
      kind: 'submit_delivery',
      operationId: 'op_learning_pack_evidence',
      runId: startedData.runId,
      nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 'response', payload: { kind: 'artifact_ref', ref: artifactRef } }],
    },
    { 'x-portal': 'student' },
  );
  assert.equal(delivered.status, 200, delivered.status === 200 ? '' : await delivered.text());
  const submitted = await postJson(
    app,
    `/api/student/assignments/${assignmentId}/submit`,
    studentCookie,
    { runId: startedData.runId },
    { 'x-portal': 'student' },
  );
  assert.equal(submitted.status, 200, submitted.status === 200 ? '' : await submitted.text());

  const request = {
    packVersion: 2,
    scope: { studentIds: [student.student.id], assignmentId, days: 'all' },
    modules: {
      lectures: [],
      responses: true,
      summaries: false,
      ink: false,
      traces: false,
      evidence: true,
      evidencePhases: ['scratch'],
    },
    goal: 'per-question-review',
  };

  const unauthenticated = await postJson(app, '/api/teacher/export/learning-pack', null, request);
  assert.equal(unauthenticated.status, 401);

  const previewResponse = await postJson(
    app,
    '/api/teacher/export/learning-pack/preview',
    teacherCookie,
    request,
  );
  assert.equal(previewResponse.status, 200, previewResponse.status === 200 ? '' : await previewResponse.text());
  const preview = learningPackPreviewDataSchema.parse((await previewResponse.json()).data);
  assert.deepEqual(preview.evidenceImages, [
    {
      file: 'evidence/e001-original-0.png',
      ref: 'e001',
      phase: 'scratch',
      pageIndex: 0,
      state: 'ready',
      bytes: ONE_PIXEL_PNG.byteLength,
    },
  ]);
  assert.ok(preview.files.some(entry => entry.path === 'evidence/e001-original-0.png'));

  const response = await postJson(app, '/api/teacher/export/learning-pack', teacherCookie, request);
  assert.equal(response.status, 200, response.status === 200 ? '' : await response.text());
  const zip = unzipEntries(await response.arrayBuffer());
  const pack = learningPackV2Schema.parse(JSON.parse(zip.get('pack.json').toString('utf8')));
  assert.equal(pack.meta.modules.evidence, true);
  assert.deepEqual(pack.attempts.responses[0].evidenceRefs, ['e001']);
  assert.equal(pack.evidence.length, 1);
  assert.deepEqual(pack.evidence[0], {
    ref: 'e001',
    attemptId: pack.attempts.responses[0].attemptId,
    studentId: student.student.id,
    questionId: 'q_ink',
    questionRef: pack.attempts.responses[0].questionRef,
    no: 1,
    phase: 'scratch',
    state: 'frozen',
    artifactRef: {
      schemaVersion: artifactRef.schemaVersion,
      artifactId: artifactRef.artifactId,
      revision: artifactRef.revision,
      driverId: artifactRef.driverId,
      driverVersion: artifactRef.driverVersion,
      contentHash: artifactRef.contentHash,
      mimeType: artifactRef.mimeType,
    },
    images: [
      {
        file: 'evidence/e001-original-0.png',
        spec: 'analysis',
        pageIndex: 0,
        crop: { x: 0, y: 0, width: 1000, height: 1000 },
        pixelWidth: 1,
        pixelHeight: 1,
        state: 'ready',
      },
    ],
  });
  assert.deepEqual(zip.get('evidence/e001-original-0.png'), ONE_PIXEL_PNG);
  assert.ok(pack.manifest.files.some(file =>
    file.path === 'evidence/e001-original-0.png' &&
    file.kind === 'evidence' &&
    file.refs.includes('e001')
  ));
  assert.deepEqual(pack.manifest.missing, []);

  const jsonPath = path.join(blobDir, `${artifactRef.artifactId}.r${artifactRef.revision}.json.gz`);
  const pngPath = path.join(blobDir, `${artifactRef.artifactId}.r${artifactRef.revision}.png`);
  const jsonBytes = fs.readFileSync(jsonPath);
  fs.rmSync(jsonPath);
  const missingArtifact = await postJson(app, '/api/teacher/export/learning-pack', teacherCookie, request);
  assert.equal(missingArtifact.status, 400);
  assert.match((await missingArtifact.json()).message, /Artifact.*不存在|冻结手写.*不存在/);
  fs.writeFileSync(jsonPath, jsonBytes);

  fs.rmSync(pngPath);
  const missingPng = await postJson(app, '/api/teacher/export/learning-pack', teacherCookie, request);
  assert.equal(missingPng.status, 400);
  assert.match((await missingPng.json()).message, /PNG.*不存在|只读 PNG 快照不存在/);
});

test('inactive conditional-required nodes do not require fabricated deliveries in an export', async t => {
  const fixture = await createCustomLearningPackFixture(t, {
    slug: 'conditional',
    markdown: CONDITIONAL_UNIT_MD,
    transformSpec(sourceSpec) {
      assert.equal(sourceSpec.nodes.length, 2);
      const [gate, remedial] = sourceSpec.nodes;
      return {
        ...sourceSpec,
        specId: 'learning_pack_conditional_spec',
        nodes: [
          gate,
          {
            ...remedial,
            dependsOn: [gate.nodeId],
            completionRole: 'conditional_required',
            activationMode: 'dynamic',
            activationCondition: {
              kind: 'on_upstream_outcome',
              nodeId: gate.nodeId,
              outcomes: ['incorrect'],
            },
          },
        ],
        topologicalOrder: [gate.nodeId, remedial.nodeId],
      };
    },
  });
  fixture.setNow('2026-11-27T10:01:00.000Z');
  const gate = fixture.customSpec.nodes[0];
  const submitted = await fixture.server.handle.app.submitAndAutoGrade(fixture.studentActor, {
    kind: 'submit_delivery',
    operationId: 'op_conditional_gate',
    runId: fixture.runId,
    nodeId: gate.nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: gate.slots[0].slotId, payload: { kind: 'scalar', value: 'A' } }],
  });
  assert.equal(submitted.ok, true, submitted.ok ? '' : submitted.error.message);
  assert.equal(submitted.value.view.nodes[fixture.customSpec.nodes[1].nodeId].active, false);
  assert.equal(submitted.value.view.runCompleted, true);
  fixture.recordSubmittedAttempt('2026-11-27T10:01:00.000Z');

  const response = await postJson(
    fixture.app,
    '/api/teacher/export/learning-pack',
    fixture.teacherCookie,
    {
      scope: {
        studentIds: [fixture.student.student.id],
        assignmentId: fixture.assignmentId,
        days: 'all',
      },
      modules: { summaries: true, responses: true },
      goal: 'diagnose-weakness',
    },
  );
  assert.equal(response.status, 200, response.status === 200 ? '' : await response.text());
  const pack = learningPackSchema.parse(
    JSON.parse(unzipEntries(await response.arrayBuffer()).get('pack.json').toString('utf8')),
  );
  assert.equal(pack.attempts.responses.length, 1);
  assert.equal(pack.attempts.responses[0].questionId, 'q_gate');
  assert.equal(pack.attempts.summaries[0].questionCount, 1);
});

test('historical joint-evaluator export rejects missing pending state instead of reusing an old watermark', async t => {
  const fixture = await createCustomLearningPackFixture(t, {
    slug: 'joint_pending',
    markdown: UNIT_MD,
    transformSpec(sourceSpec) {
      assert.equal(sourceSpec.nodes.length, 1);
      const node = sourceSpec.nodes[0];
      const evaluatorDriverId = node.slots[0].evaluatorDriverId;
      assert.ok(evaluatorDriverId);
      const slots = node.slots.map(({ evaluatorDriverId: _evaluatorDriverId, ...slot }) => slot);
      return {
        ...sourceSpec,
        specId: 'learning_pack_joint_pending_spec',
        nodes: [{
          ...node,
          slots,
          nodeEvaluatorDriverId: evaluatorDriverId,
          nodeEvalTrigger: 'on_every_delivery',
        }],
        defaultPolicies: {
          ...sourceSpec.defaultPolicies,
          retry: {
            ...sourceSpec.defaultPolicies.retry,
            lockOn: [],
            allowAmendOnIncomplete: true,
            maxAmendmentsPerAttempt: 2,
          },
        },
      };
    },
  });
  const kernel = fixture.server.handle.app.kernel;
  const node = fixture.customSpec.nodes[0];
  fixture.setNow('2026-11-27T10:01:00.000Z');
  const first = await kernel.executeCommand(fixture.studentActor, {
    kind: 'submit_delivery',
    operationId: 'op_joint_first',
    runId: fixture.runId,
    nodeId: node.nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: 'A' } }],
  });
  assert.equal(first.ok, true, first.ok ? '' : first.error.message);

  fixture.setNow('2026-11-27T10:02:00.000Z');
  const oldVerdict = await kernel.executeCommand(fixture.teacherActor, {
    kind: 'record_verdict',
    operationId: 'op_joint_old_verdict',
    runId: fixture.runId,
    action: 'assert',
    target: {
      scope: 'attempt_joint',
      attemptId: first.value.fact.attemptId,
      triggerDeliveryId: first.value.fact.factId,
      deliveryWatermarkRunSeq: first.value.fact.runSeq,
      unitId: 'joint-evaluation',
    },
    lane: 'auto',
    expectedRevision: 0,
    outcome: 'incomplete',
  });
  assert.equal(oldVerdict.ok, true, oldVerdict.ok ? '' : oldVerdict.error.message);

  fixture.setNow('2026-11-27T10:03:00.000Z');
  const second = await kernel.executeCommand(fixture.studentActor, {
    kind: 'submit_delivery',
    operationId: 'op_joint_amend',
    runId: fixture.runId,
    nodeId: node.nodeId,
    attemptIntent: { mode: 'continue', attemptId: first.value.fact.attemptId },
    entries: [{
      slotId: node.slots[0].slotId,
      payload: { kind: 'scalar', value: 'B' },
      amendsDeliveryId: first.value.fact.factId,
    }],
  });
  assert.equal(second.ok, true, second.ok ? '' : second.error.message);
  kernel.enqueueEvalJob({
    runId: fixture.runId,
    nodeId: node.nodeId,
    attemptId: first.value.fact.attemptId,
    triggerDeliveryId: second.value.fact.factId,
    deliveryWatermarkRunSeq: second.value.fact.runSeq,
    producesLane: 'auto',
    driverId: node.nodeEvaluatorDriverId,
    driverVersion: '1.0.0',
  });
  const live = await kernel.engine.getView(fixture.studentActor, fixture.runId);
  assert.equal(live.ok, true, live.ok ? '' : live.error.message);
  assert.equal(live.value.nodes[node.nodeId].hasPendingEval, true, 'fixture must have a real pending joint evaluation');
  fixture.recordSubmittedAttempt('2026-11-27T10:03:00.000Z');
  fixture.setNow('2026-11-27T10:04:00.000Z');

  const response = await postJson(
    fixture.app,
    '/api/teacher/export/learning-pack',
    fixture.teacherCookie,
    {
      asOf: '2026-11-27T10:03:30.000Z',
      scope: {
        studentIds: [fixture.student.student.id],
        assignmentId: fixture.assignmentId,
        days: 'all',
      },
      modules: { summaries: true, responses: true },
      goal: 'diagnose-weakness',
    },
  );
  assert.equal(response.status, 400);
  const error = await response.json();
  assert.equal(error.error, 'VALIDATION_ERROR');
  assert.match(error.message, /历史.*联合评测.*无法可靠重建/);
});

test('Track 4: native pure ink and scalar + companionInk export 200 ZIP, enforce bidirectional idempotency, isolate multi-round redos, and physically erase blobs', async t => {
  const { readableInkPngSize } = await import('../../packages/ownclass-plugins/dist/index.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'learning-pack-track4-'));
  const blobDir = path.join(dir, 'blobs');
  const server = createOwnClassV3Server({
    databasePath: path.join(dir, 'db'),
    blobDir,
    backupDir: path.join(dir, 'backups'),
  });
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const app = server.app;

  const setup = await postJson(app, '/api/public/teacher/setup', null, {
    loginName: 'teacher_track4',
    password: 'Synthetic-only-123!',
  });
  assert.equal(setup.status, 201);
  const teacherCookie = cookiePair(setup);
  const student1 = await createStudent(app, teacherCookie, '学生甲', 'stu_t4_1');
  const student2 = await createStudent(app, teacherCookie, '学生乙', 'stu_t4_2');

  const mixedMd = `---
kind: practice
unit: track4_mixed_ink_unit
title: Track 4 原生手写与伴随手写单元
---

::::question{id=q_ink_only type=response difficulty=2}
请仅用手写板写出完整证明步骤。
::::

::::question{id=q_solve_both type=solve difficulty=2}
求 $6 \\times 7$ 的值，并在手写板写出竖式。
:::answer
42
:::
::::
`;
  const imported = await postJson(app, '/api/teacher/import/commit', teacherCookie, {
    markdown: mixedMd,
    filename: 'track4-mixed.md',
  });
  assert.equal(imported.status, 200);
  const unit = (await imported.json()).data;

  const createdAssignment = await postJson(app, '/api/teacher/assignments', teacherCookie, {
    unitIds: [unit.unitId],
    studentIds: [student1.student.id, student2.student.id],
  });
  assert.equal(createdAssignment.status, 201);
  const assignmentId = (await createdAssignment.json()).data.assignments[0].id;

  const login1 = await app.request(`http://localhost/api/public/s/${encodeURIComponent(student1.linkToken)}`);
  assert.equal(login1.status, 200);
  const student1Cookie = cookiePair(login1);

  const started1Res = await postJson(app, `/api/student/assignments/${assignmentId}/attempt`, student1Cookie, {}, { 'x-portal': 'student' });
  assert.equal(started1Res.status, 200);
  const started1 = (await started1Res.json()).data;
  const runId1 = started1.runId;

  const boot1Res = await app.request(`http://localhost/api/kernel/runs/${runId1}/bootstrap`, {
    headers: { Cookie: student1Cookie, 'x-portal': 'student' },
  });
  assert.equal(boot1Res.status, 200);
  const boot1 = (await boot1Res.json()).value;
  const nodeByQuestionId = new Map();
  for (const node of boot1.spec.nodes) {
    const itemRef = node.slots[0]?.itemRef;
    const item = boot1.publicItems.find(ci => ci.itemId === itemRef?.itemId && ci.version === itemRef?.version);
    if (item?.publicPayload?.id) nodeByQuestionId.set(item.publicPayload.id, node.nodeId);
  }
  const nodeInkOnly = nodeByQuestionId.get('q_ink_only');
  const nodeSolveBoth = nodeByQuestionId.get('q_solve_both');
  assert.ok(nodeInkOnly && nodeSolveBoth);

  // 1) Pure V3 native ink WITHOUT snapshotPngBase64
  const freezePureRes = await postJson(app, '/api/kernel/artifacts/freeze', student1Cookie, {
    driverKey: 'ownclass.ink@1.0.0',
    runId: runId1,
    nodeId: nodeInkOnly,
    rawContent: {
      engine: 'atrament',
      logicalWidth: 1000,
      strokes: [{
        id: 'stk_pure_01',
        tool: 'pen',
        color: '#1c1b1a',
        weight: 4,
        points: [{ x: 80, y: 120, p: 0.6, t: 0 }, { x: 220, y: 180, p: 0.7, t: 24 }],
      }],
      deleted: [],
    },
  }, { 'x-portal': 'student' });
  assert.equal(freezePureRes.status, 200);
  const pureInkRef = (await freezePureRes.json()).value;

  const subPureRes = await postJson(app, `/api/kernel/runs/${runId1}/commands`, student1Cookie, {
    kind: 'submit_delivery',
    operationId: 'op_t4_pure_ink',
    runId: runId1,
    nodeId: nodeInkOnly,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'artifact_ref', ref: pureInkRef } }],
  }, { 'x-portal': 'student' });
  assert.equal(subPureRes.status, 200);

  // Bidirectional idempotency direction A: originally submitted WITHOUT companionInk, replayed WITH companionInk -> 409
  const replayUnexpectedCompanion = await postJson(app, `/api/kernel/runs/${runId1}/commands`, student1Cookie, {
    kind: 'submit_delivery',
    operationId: 'op_t4_pure_ink',
    runId: runId1,
    nodeId: nodeInkOnly,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'artifact_ref', ref: pureInkRef } }],
    companionInk: pureInkRef,
  }, { 'x-portal': 'student' });
  assert.equal(replayUnexpectedCompanion.status, 409);
  assert.equal((await replayUnexpectedCompanion.json()).error?.code, 'IDEMPOTENCY_CONFLICT');

  // 2) Mixed solve question: save scratch draft + freeze ink + submit scalar '42' with companionInk
  const putScratch = await app.request(`http://localhost/api/v3/scratch-drafts/${runId1}/${nodeSolveBoth}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: student1Cookie, 'x-portal': 'student' },
    body: JSON.stringify({
      expectedRevision: 0,
      mutationId: 'mut_scratch_t4',
      document: {
        version: 1,
        ink: {
          width: 1000,
          strokes: [{ id: 'stk_scr_001', tool: 'pen', color: '#222222', weight: 2, points: [{ x: 30, y: 40, p: 0.5, t: 0 }, { x: 60, y: 70, p: 0.5, t: 10 }] }],
        },
      },
    }),
  });
  assert.equal(putScratch.status, 200, putScratch.status === 200 ? '' : await putScratch.text());

  const freezeCompRes = await postJson(app, '/api/kernel/artifacts/freeze', student1Cookie, {
    driverKey: 'ownclass.ink@1.0.0',
    runId: runId1,
    nodeId: nodeSolveBoth,
    rawContent: {
      engine: 'atrament',
      logicalWidth: 1000,
      strokes: [{
        id: 'stk_comp_01',
        tool: 'pen',
        color: '#0f4c81',
        weight: 3,
        points: [{ x: 100, y: 90, p: 0.5, t: 0 }, { x: 260, y: 210, p: 0.6, t: 30 }],
      }],
      deleted: [],
    },
  }, { 'x-portal': 'student' });
  assert.equal(freezeCompRes.status, 200);
  const compInkRef = (await freezeCompRes.json()).value;

  const subBothPayload = {
    kind: 'submit_delivery',
    operationId: 'op_t4_both_1',
    runId: runId1,
    nodeId: nodeSolveBoth,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '42' } }],
    companionInk: compInkRef,
  };
  const subBothRes = await postJson(app, `/api/kernel/runs/${runId1}/commands`, student1Cookie, subBothPayload, { 'x-portal': 'student' });
  assert.equal(subBothRes.status, 200, subBothRes.status === 200 ? '' : await subBothRes.text());

  // Exact idempotent replay with matching companionInk -> 200
  const replayExact = await postJson(app, `/api/kernel/runs/${runId1}/commands`, student1Cookie, subBothPayload, { 'x-portal': 'student' });
  assert.equal(replayExact.status, 200);

  // Bidirectional idempotency direction B: originally submitted WITH companionInk, replayed WITHOUT companionInk -> 409
  const { companionInk: _omitted, ...subBothWithoutCompanion } = subBothPayload;
  const replayMissingCompanion = await postJson(app, `/api/kernel/runs/${runId1}/commands`, student1Cookie, subBothWithoutCompanion, { 'x-portal': 'student' });
  assert.equal(replayMissingCompanion.status, 409);
  assert.equal((await replayMissingCompanion.json()).error?.code, 'IDEMPOTENCY_CONFLICT');

  const finish1 = await postJson(app, `/api/student/assignments/${assignmentId}/submit`, student1Cookie, { runId: runId1 }, { 'x-portal': 'student' });
  assert.equal(finish1.status, 200);

  // Verify student context preserves BOTH frozen handwriting AND sealed scratch alongside auto-graded scalar '42'
  const ctx1Res = await app.request(`http://localhost/api/student/attempts/${runId1}/context`, {
    headers: { Cookie: student1Cookie, 'x-portal': 'student' },
  });
  assert.equal(ctx1Res.status, 200);
  const ctx1 = (await ctx1Res.json()).data;
  const attemptId1 = ctx1.attemptId;
  const q1Fact = ctx1.questionFacts.find(f => f.questionId === 'q_ink_only');
  const q2Fact = ctx1.questionFacts.find(f => f.questionId === 'q_solve_both');
  assert.equal(q1Fact?.inkState, 'frozen');
  assert.ok(q1Fact?.ink?.pngUrl);
  assert.equal(q2Fact?.inkState, 'frozen');
  assert.ok(q2Fact?.ink?.pngUrl);
  assert.equal(q2Fact?.scratchEvidence?.state, 'frozen', 'sealScratchSnapshot must preserve native scratch alongside companionInk');

  // Verify teacher detail & pending-marks queue
  const tDetail1Res = await app.request(`http://localhost/api/teacher/attempts/${attemptId1}`, {
    headers: { Cookie: teacherCookie, 'x-portal': 'teacher' },
  });
  assert.equal(tDetail1Res.status, 200);
  const tDetail1 = (await tDetail1Res.json()).data;
  const tQ2 = tDetail1.questions.find(q => q.questionId === nodeSolveBoth);
  assert.deepEqual(tQ2?.answer, { kind: 'final', finalAnswer: '42' });
  assert.equal(tQ2?.autoCorrect, true);
  assert.equal(tQ2?.inkState, 'frozen');

  const pendingRes = await app.request('http://localhost/api/teacher/pending-marks', {
    headers: { Cookie: teacherCookie, 'x-portal': 'teacher' },
  });
  assert.equal(pendingRes.status, 200);
  const pendingMarks = (await pendingRes.json()).data.marks;
  const q1Card = pendingMarks.find(c => c.attemptId === attemptId1 && c.questionId === nodeInkOnly);
  assert.ok(q1Card?.ink?.pngUrl, 'Pending mark card for native pure ink must include pngUrl');

  // Verify learning pack export with BOTH ink:true AND evidence:true returns 200 ZIP
  const packReq = {
    packVersion: 2,
    scope: { studentIds: [student1.student.id], assignmentId, days: 'all' },
    modules: {
      lectures: [],
      responses: true,
      summaries: true,
      ink: true,
      traces: false,
      evidence: true,
      evidencePhases: ['scratch'],
    },
    goal: 'per-question-review',
  };
  const exportRes = await postJson(app, '/api/teacher/export/learning-pack', teacherCookie, packReq);
  assert.equal(exportRes.status, 200, exportRes.status === 200 ? '' : await exportRes.text());
  const zip = unzipEntries(await exportRes.arrayBuffer());
  const pack = learningPackV2Schema.parse(JSON.parse(zip.get('pack.json').toString('utf8')));
  const respSolve = pack.attempts.responses.find(r => r.questionId === 'q_solve_both');
  assert.equal(respSolve?.answerText, '42');
  assert.equal(pack.evidence.length, 2);
  for (const ev of pack.evidence) {
    assert.equal(ev.state, 'frozen');
    const evImgBytes = zip.get(ev.images[0].file);
    assert.ok(evImgBytes && readableInkPngSize(evImgBytes));
  }

  // 4) Multi-round redo isolation (same-run instant_practice) + INV-3 physical erasure on student2
  const pubPracRes = await postJson(app, '/api/kernel/documents/publish', teacherCookie, {
    documentKind: 'ownclass.md-dsl',
    specId: 'track4_prac_spec',
    specVersion: '1.0.0',
    presetId: 'instant_practice',
    source: mixedMd,
  }, { 'x-portal': 'teacher' });
  assert.equal(pubPracRes.status, 200);
  const login2 = await app.request(`http://localhost/api/public/s/${encodeURIComponent(student2.linkToken)}`);
  assert.equal(login2.status, 200);
  const student2Cookie = cookiePair(login2);
  const started2Res = await postJson(app, '/api/kernel/runs', student2Cookie, {
    operationId: 'op_t4_s2_prac_start',
    spec: { kind: 'registered', specId: 'track4_prac_spec', specVersion: '1.0.0' },
  }, { 'x-portal': 'student' });
  assert.equal(started2Res.status, 200, started2Res.status === 200 ? '' : await started2Res.text());
  const run2Data = (await started2Res.json()).value.run;
  const runId2 = run2Data.runId;
  const boot2 = (await (await app.request(`http://localhost/api/kernel/runs/${runId2}/bootstrap`, {
    headers: { Cookie: student2Cookie, 'x-portal': 'student' },
  })).json()).value;
  const pracNodeByQId = new Map();
  for (const node of boot2.spec.nodes) {
    const itemRef = node.slots[0]?.itemRef;
    const item = boot2.publicItems.find(ci => ci.itemId === itemRef?.itemId && ci.version === itemRef?.version);
    if (item?.publicPayload?.id) pracNodeByQId.set(item.publicPayload.id, node.nodeId);
  }
  const pNodeInkOnly = pracNodeByQId.get('q_ink_only');
  const pNodeSolveBoth = pracNodeByQId.get('q_solve_both');
  assert.ok(pNodeInkOnly && pNodeSolveBoth);

  const freezeR1Res = await postJson(app, '/api/kernel/artifacts/freeze', student2Cookie, {
    driverKey: 'ownclass.ink@1.0.0',
    runId: runId2,
    nodeId: pNodeSolveBoth,
    rawContent: {
      engine: 'atrament',
      logicalWidth: 1000,
      strokes: [{ id: 'stk_r1_0001', tool: 'pen', color: '#333', weight: 3, points: [{ x: 15, y: 25, p: 0.5, t: 0 }, { x: 45, y: 55, p: 0.5, t: 12 }] }],
      deleted: [],
    },
  }, { 'x-portal': 'student' });
  assert.equal(freezeR1Res.status, 200);
  const refR1 = (await freezeR1Res.json()).value;

  const r1Sub = await postJson(app, `/api/kernel/runs/${runId2}/commands`, student2Cookie, {
    kind: 'submit_delivery',
    operationId: 'op_t4_s2_r1',
    runId: runId2,
    nodeId: pNodeSolveBoth,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '10' } }],
    companionInk: refR1,
  }, { 'x-portal': 'student' });
  assert.equal(r1Sub.status, 200);

  // Round 2 on SAME runId2: student2 retries q_solve_both with scalar-only '42' (no companionInk)
  const r2Sub = await postJson(app, `/api/kernel/runs/${runId2}/commands`, student2Cookie, {
    kind: 'submit_delivery',
    operationId: 'op_t4_s2_r2',
    runId: runId2,
    nodeId: pNodeSolveBoth,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 1 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '42' } }],
  }, { 'x-portal': 'student' });
  assert.equal(r2Sub.status, 200);

  const r2Other = await postJson(app, `/api/kernel/runs/${runId2}/commands`, student2Cookie, {
    kind: 'submit_delivery',
    operationId: 'op_t4_s2_other',
    runId: runId2,
    nodeId: pNodeInkOnly,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: 'response', payload: { kind: 'scalar', value: '已证' } }],
  }, { 'x-portal': 'student' });
  assert.equal(r2Other.status, 200);

  server.handle.app.kernel.store.db.prepare(
    `INSERT INTO host_learning_attempts
       (namespace_id, run_id, student_id, source_type, assignment_id, course_id,
        unit_id, started_at, submitted_at, attempt_no, feedback_mode)
     VALUES (?, ?, ?, 'assignment', ?, NULL, ?, ?, ?, 1, 'per_question')`,
  ).run(
    run2Data.namespaceId,
    runId2,
    student2.student.id,
    assignmentId,
    unit.unitId,
    '2026-12-05T00:00:00.000Z',
    '2026-12-05T00:05:00.000Z',
  );

  const ctx2 = (await (await app.request(`http://localhost/api/student/attempts/${runId2}/context`, {
    headers: { Cookie: student2Cookie, 'x-portal': 'student' },
  })).json()).data;
  const s2SolveFact = ctx2.questionFacts.find(f => f.questionId === 'q_solve_both');
  assert.equal(s2SolveFact?.inkState, 'none', 'Round 2 scalar-only redo must NOT leak Round 1 companionInk');
  assert.equal(s2SolveFact?.ink, null);

  // Single-run erasure on runId2 physically deletes refR1 .json.gz and .png while preserving student1's blobs
  const refR1Gz = path.join(blobDir, `${refR1.artifactId}.r${refR1.revision}.json.gz`);
  const refR1Png = path.join(blobDir, `${refR1.artifactId}.r${refR1.revision}.png`);
  const compPng = path.join(blobDir, `${compInkRef.artifactId}.r${compInkRef.revision}.png`);
  assert.equal(fs.existsSync(refR1Gz), true);
  assert.equal(fs.existsSync(refR1Png), true);

  const eraseRes = await postJson(app, '/api/v3/authority/erasure', teacherCookie, {
    eraseOpId: 'erase_op_t4_s2',
    scope: { scope: 'run', runId: runId2 },
  }, { 'x-portal': 'teacher' });
  assert.equal(eraseRes.status, 200, eraseRes.status === 200 ? '' : await eraseRes.text());
  assert.equal(fs.existsSync(refR1Gz), false, 'Single-run erasure must physically remove companion .json.gz');
  assert.equal(fs.existsSync(refR1Png), false, 'Single-run erasure must physically remove companion .png');
  assert.equal(fs.existsSync(compPng), true, 'Other student companion PNG must remain untouched');
});
