import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { getRequestListener } from '@hono/node-server';
import { studentAnswerFromScalar } from '@tutor/contract';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

const submittedPairs = {
  'slot-1': 'opt-2', 'slot-2': 'opt-1', 'slot-3': 'opt-3', 'slot-4': 'opt-4', 'slot-5': 'opt-6',
};

function historicalEvidence() {
  const width = 40, height = 30;
  const uint = n => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(n); return bytes; };
  const chunk = (name, data) => {
    const fields = Buffer.concat([Buffer.from(name), data]);
    return Buffer.concat([uint(data.length), fields, uint(crc32(fields))]);
  };
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', Buffer.concat([uint(width), uint(height), Buffer.from([8, 0, 0, 0, 0])])),
    chunk('IDAT', deflateSync(Buffer.alloc((width + 1) * height))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  const sha = input => createHash('sha256').update(input).digest('hex');
  const document = {
    version: 1, baseWidth: width, baseHeight: height,
    strokes: [{
      tool: 'pen', color: '#102030', weight: 2,
      points: [{ x: 5, y: 5, p: 0.6, t: 0 }, { x: 25, y: 20, p: 0.6, t: 16 }],
    }],
  };
  return {
    sourceRevision: 3, sourceResponseId: 'synthetic-historical-response', phase: 'scratch',
    sealedAt: '2026-11-30T12:00:00Z', access: 'view_only', layout: null, document,
    bodySha256: sha(JSON.stringify(document)),
    base: { width, height, sha256: sha(png), pngBase64: png.toString('base64') },
  };
}

async function browser(caseData) {
  const child = spawn('python3', ['tests/e2e/stage-217-matching.py'], {
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  child.stdin.end(JSON.stringify(caseData));
  assert.deepEqual(await once(child, 'exit'), [0, null], 'targeted Chromium assertions');
}

test('stage #217 matching uses the normal draft, delivery and historical teacher reads', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ownclass-stage-217-test-'));
  const options = {
    databasePath: path.join(dir, 'kernel.db'), blobDir: path.join(dir, 'blobs'),
    backupDir: path.join(dir, 'backups'), sharedDir: path.join(dir, 'shared'),
    webRoot: path.resolve('apps/web/dist'),
  };
  let app, http, origin;
  async function stop() {
    if (!http) return;
    await new Promise((resolve, reject) => http.close(error => error ? reject(error) : resolve()));
    app.close();
    http = undefined;
  }
  async function start() {
    app = createOwnClassV3Server(options);
    http = createServer(getRequestListener(app.app.fetch));
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    origin = 'http://127.0.0.1:' + http.address().port;
  }
  t.after(async () => { try { await stop(); } finally { rmSync(dir, { recursive: true, force: true }); } });
  await start();

  const teacherLogin = { loginName: 'stage_217_test_teacher', password: 'Synthetic-Matching-217!' };
  async function request(route, { cookie, data, method = data === undefined ? 'GET' : 'POST', status = 200 } = {}) {
    const response = await fetch(origin + route, {
      method,
      headers: {
        'content-type': 'application/json', cookie: cookie ?? '',
        'x-portal': cookie?.startsWith('tutor_student_session=') ? 'student' : 'teacher',
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    const body = await response.json();
    assert.equal(response.status, status, route + ': ' + JSON.stringify(body));
    return { body, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  const { cookie: teacher } = await request('/api/auth/register-teacher', {
    data: { username: teacherLogin.loginName, password: teacherLogin.password, displayName: 'Synthetic Teacher' }, status: 201,
  });
  const { body: { data: learner } } = await request('/api/teacher/students', {
    cookie: teacher, data: { displayName: 'Synthetic Learner' }, status: 201,
  });
  const { cookie: student } = await request('/api/auth/student-link-login', { data: { loginToken: learner.linkToken } });
  const { body: { data: unit } } = await request('/api/teacher/import/commit', {
    cookie: teacher, data: { markdown: readFileSync('samples/qm/valid-04-七选五.md', 'utf8') },
  });
  const { body: { data: { assignments: [assignment] } } } = await request('/api/teacher/assignments', {
    cookie: teacher, status: 201, data: {
      operationId: randomUUID(), unitIds: [unit.unitId], studentIds: [learner.student.id],
      unitGrouping: 'merged', allowPerQuestionFeedback: false, allowRedo: false, answerRelease: 'after_due', dueAt: '2099-12-31T00:00:00Z',
    },
  });
  const { body: { data: { runId } } } = await request('/api/student/assignments/' + assignment.id + '/attempt', {
    cookie: student, data: {},
  });
  const bootRoute = '/api/kernel/runs/' + runId + '/bootstrap';
  const { body: { value: boot } } = await request(bootRoute, { cookie: student });
  assert.doesNotMatch(JSON.stringify(boot), /"(?:answers|pairs|distractor|restrictedAssets)"/u);
  const [node] = boot.spec.nodes;
  const slotId = node.slots[0].slotId;
  const nodeId = node.nodeId;
  const annotationRoute = '/api/v3/annotations/' + runId + '/' + nodeId;
  const { namespaceId, learnerOpaqueId } = app.handle.app.kernel.engine.getRunAnchor(runId);
  const evidence = historicalEvidence();
  app.annotationStore.restoreHistoricalAnnotation({
    scopeKey: [namespaceId, learnerOpaqueId, runId, nodeId].join('|'),
    namespaceId, learnerOpaqueId, runId, phase: evidence.phase, originErasureSeq: 1, evidence,
  });
  const before = (await request(annotationRoute, { cookie: teacher })).body.value.historical;
  assert.deepEqual(before, evidence);
  const draftRoute = '/api/kernel/runs/' + runId + '/answer-drafts/' + nodeId + '/' + slotId;
  const existingDraft = { revision: 1, value: JSON.stringify({ kind: 'matching', pairs: { 'slot-3': 'opt-7' } }) };
  assert.deepEqual((await request(draftRoute, {
    cookie: student, method: 'PUT', data: { expectedRevision: 0, value: existingDraft.value },
  })).body.data, existingDraft);

  const caseData = {
    assignmentId: assignment.id, nodeId, slotId, submittedPairs,
    studentLogin: { loginToken: learner.linkToken }, teacherLogin,
  };
  await browser({ ...caseData, origin, phase: 'student' });
  await stop();
  await start();

  for (const cookie of [student, teacher]) {
    const { body: { value } } = await request(bootRoute, { cookie });
    const nodeView = value.initialView.nodes[nodeId];
    assert.equal(nodeView.feedback?.verdictFields?.outcome, undefined);
    const deliveries = nodeView.attempts.at(-1).deliveries;
    assert.equal(deliveries.length, 1);
    const [entry] = deliveries[0].entries;
    assert.equal(entry.slotId, slotId);
    assert.equal(entry.payload.kind, 'scalar');
    assert.deepEqual(studentAnswerFromScalar('matching', entry.payload.value), { kind: 'matching', pairs: submittedPairs });
  }
  assert.deepEqual((await request(draftRoute, { cookie: student })).body.data, existingDraft);
  assert.deepEqual((await request(annotationRoute, { cookie: teacher })).body.value.historical, before);
  console.log('Reopened SQLite: exact student/teacher delivery, canonical draft revision and historical PNG/stroke unchanged');
  const { body: { data: { attempts } } } = await request('/api/teacher/attempts', { cookie: teacher });
  const teacherAttempt = attempts.find(attempt => attempt.runId === runId);
  assert.ok(teacherAttempt, 'the submitted run appears in ordinary teacher records');
  await browser({ ...caseData, origin, attemptId: teacherAttempt.attemptId, phase: 'teacher' });
});
