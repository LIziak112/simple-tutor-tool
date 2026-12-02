import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { OwnClassKernelClient } from '@ownclass/web-sdk';
import { studentAnswerFromScalar } from '@tutor/contract';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VALID_04_PATH = path.resolve(__dirname, '../../samples/qm/valid-04-七选五.md');

function startEphemeralServer(honoApp) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyBuf = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
    const url = `http://127.0.0.1${req.url ?? '/'}`;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) headers.set(k, v.join(', '));
      else if (typeof v === 'string') headers.set(k, v);
    }
    const resp = await honoApp.fetch(
      new Request(url, {
        method: req.method ?? 'GET',
        headers,
        ...(bodyBuf && req.method !== 'GET' && req.method !== 'HEAD' ? { body: bodyBuf } : {}),
      })
    );
    const resHeaders = {};
    resp.headers.forEach((val, key) => {
      resHeaders[key] = val;
    });
    res.writeHead(resp.status, resHeaders);
    res.end(Buffer.from(await resp.arrayBuffer()));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function collectKeysRecursive(obj, keys = new Set()) {
  if (Array.isArray(obj)) {
    for (const item of obj) collectKeysRecursive(item, keys);
    return keys;
  }
  if (typeof obj === 'object' && obj !== null) {
    for (const [k, v] of Object.entries(obj)) {
      keys.add(k);
      collectKeysRecursive(v, keys);
    }
  }
  return keys;
}

test('PR #217 (merged #217): valid-04-七选五.md compiles matchingSlots + matchingOptions with observational noninterference, draft ID roundtrip, and rubric-pending grading policy', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-w4-match-'));
  const dbDir = path.join(tmpDir, 'db');
  fs.mkdirSync(dbDir, { recursive: true });
  const v3 = createOwnClassV3Server({
    databasePath: path.join(dbDir, 'live.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    backupDir: path.join(tmpDir, 'backups'),
    sharedDir: path.join(tmpDir, 'shared'),
  });
  const srv = await startEphemeralServer(v3.app);

  try {
    const nsId = 'ns_w4_matching';
    const teacherToken = v3.sessionStore.createSession({
      subjectType: 'teacher',
      subjectId: 't_main',
      namespaceId: nsId,
    }).token;
    const studentToken = v3.sessionStore.createSession({
      subjectType: 'student',
      subjectId: 'stu_match_1',
      namespaceId: nsId,
    }).token;

    const teacherClient = new OwnClassKernelClient({
      baseUrl: srv.baseUrl,
      headers: { 'x-portal': 'teacher', cookie: `tutor_session=${teacherToken}` },
    });
    const studentClient = new OwnClassKernelClient({
      baseUrl: srv.baseUrl,
      headers: { 'x-portal': 'student', cookie: `tutor_student_session=${studentToken}` },
    });

    const sourceMd = fs.readFileSync(VALID_04_PATH, 'utf8');
    const mutatedAnswerMd = sourceMd.replace(
      /slot-1 = opt-1\nslot-2 = opt-5\nslot-3 = opt-3\nslot-4 = opt-4\nslot-5 = opt-6/,
      'slot-1 = opt-7\nslot-2 = opt-2\nslot-3 = opt-6\nslot-4 = opt-1\nslot-5 = opt-3'
    );

    const pubA = await teacherClient.publishDocument({
      documentKind: 'ownclass.md-dsl',
      specId: 'spec_valid04_a',
      specVersion: '1.0.0',
      presetId: 'instant_practice',
      source: sourceMd,
    });
    const pubB = await teacherClient.publishDocument({
      documentKind: 'ownclass.md-dsl',
      specId: 'spec_valid04_b',
      specVersion: '1.0.0',
      presetId: 'instant_practice',
      source: mutatedAnswerMd,
    });
    assert.equal(pubA.ok && pubB.ok, true);

    const runA = await studentClient.startRun({
      operationId: 'op_match_a',
      spec: { kind: 'registered', specId: 'spec_valid04_a', specVersion: '1.0.0' },
    });
    const runB = await studentClient.startRun({
      operationId: 'op_match_b',
      spec: { kind: 'registered', specId: 'spec_valid04_b', specVersion: '1.0.0' },
    });
    assert.equal(runA.ok && runB.ok, true);

    const bootA = await studentClient.getBootstrap(runA.value.run.runId);
    const bootB = await studentClient.getBootstrap(runB.value.run.runId);
    assert.equal(bootA.ok && bootB.ok, true);

    const qxItemA = bootA.value.publicItems.find((i) => i.itemId === 'qx-1');
    assert.ok(qxItemA, 'qx-1 public item must exist');
    const payload = qxItemA.publicPayload;

    assert.deepEqual(payload.matchingSlots, [
      { id: 'slot-1', ordinal: 1 },
      { id: 'slot-2', ordinal: 2 },
      { id: 'slot-3', ordinal: 3 },
      { id: 'slot-4', ordinal: 4 },
      { id: 'slot-5', ordinal: 5 },
    ]);
    assert.equal(payload.matchingOptions.allowRepeat, false);
    assert.equal(payload.matchingOptions.options.length, 7);
    assert.equal(payload.matchingOptions.options[0].id, 'opt-1');
    assert.equal(payload.matchingOptions.options[0].text.includes('During deep sleep'), true);

    const allKeys = collectKeysRecursive(bootA.value);
    assert.equal(allKeys.has('distractor'), false, 'must never leak distractor flag');
    assert.equal(allKeys.has('answers'), false, 'must never leak reference answers');
    assert.equal(allKeys.has('pairs'), false, 'must never leak reference pairs before release');

    assert.deepEqual(
      bootA.value.publicItems,
      bootB.value.publicItems,
      'Observational noninterference: permuting matching reference pairs and distractors must yield identical publicItems'
    );

    const partialScalar = JSON.stringify({
      kind: 'matching',
      pairs: { 'slot-1': 'opt-1', 'slot-3': 'opt-3' },
    });
    const draftSave = await studentClient.saveSlotDraft({
      runId: runA.value.run.runId,
      nodeId: 'qx-1',
      slotId: 'response',
      expectedRevision: 0,
      mutationId: 'mut_qx1_partial',
      draft: partialScalar,
    });
    assert.equal(draftSave.ok && draftSave.value.status === 'saved', true);
    const draftRead = await studentClient.listRunSlotDrafts(runA.value.run.runId);
    assert.equal(draftRead.ok, true);
    assert.deepEqual(studentAnswerFromScalar('matching', draftRead.value.drafts[0].draft), {
      kind: 'matching',
      pairs: { 'slot-1': 'opt-1', 'slot-3': 'opt-3' },
    });

    const correctScalar = JSON.stringify({
      kind: 'matching',
      pairs: {
        'slot-1': 'opt-1',
        'slot-2': 'opt-5',
        'slot-3': 'opt-3',
        'slot-4': 'opt-4',
        'slot-5': 'opt-6',
      },
    });
    const wrongScalar = JSON.stringify({
      kind: 'matching',
      pairs: {
        'slot-1': 'opt-2',
        'slot-2': 'opt-7',
        'slot-3': 'opt-3',
        'slot-4': 'opt-4',
        'slot-5': 'opt-6',
      },
    });

    for (const [idx, candidatePayload] of [partialScalar, wrongScalar, correctScalar].entries()) {
      const subRun = await studentClient.startRun({
        operationId: `op_match_grade_${idx}`,
        spec: { kind: 'registered', specId: 'spec_valid04_a', specVersion: '1.0.0' },
      });
      assert.equal(subRun.ok, true);
      const subRes = await studentClient.executeCommand(subRun.value.run.runId, {
        kind: 'submit_delivery',
        operationId: `sub_match_${idx}`,
        runId: subRun.value.run.runId,
        nodeId: 'qx-1',
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: 'response', payload: { kind: 'scalar', value: candidatePayload } }],
      });
      assert.equal(subRes.ok, true);
      assert.equal(
        subRes.value.view.nodes['qx-1'].feedback,
        undefined,
        'matching has validation.shape === rubric: server must NOT fabricate auto-grading'
      );
    }
  } finally {
    await srv.close();
    v3.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
