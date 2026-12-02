import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { OwnClassKernelClient } from '@ownclass/web-sdk';
import {
  dispatchBehavior,
  emptyPublicStructure,
  orderingPublicStructureOf,
  studentAnswerFromScalar,
} from '@tutor/contract';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VALID_05_PATH = path.resolve(__dirname, '../../samples/qm/valid-05-固定项排序.md');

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

test('PR #218 (merged into #217): valid-05-固定项排序.md compiles accurate sortableCount + public orderingItems with observational noninterference, partial draft persistence, and rubric grading policy', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-w4-order-'));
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
    const nsId = 'ns_w4_ordering';
    const teacherToken = v3.sessionStore.createSession({
      subjectType: 'teacher',
      subjectId: 't_main',
      namespaceId: nsId,
    }).token;
    const studentToken = v3.sessionStore.createSession({
      subjectType: 'student',
      subjectId: 'stu_order_1',
      namespaceId: nsId,
    }).token;

    const teacherClient = new OwnClassKernelClient({
      baseUrl: srv.baseUrl,
      headers: {
        'x-portal': 'teacher',
        'x-learner-id': 'stu_order_1',
        cookie: `tutor_session=${teacherToken}`,
      },
    });
    const studentClient = new OwnClassKernelClient({
      baseUrl: srv.baseUrl,
      headers: { 'x-portal': 'student', cookie: `tutor_student_session=${studentToken}` },
    });

    const sourceMd = fs.readFileSync(VALID_05_PATH, 'utf8');
    const mutatedAnswerMd = sourceMd
      .replace(/it-2\nit-4\nit-5\nit-1\nit-3/, 'it-2\nit-6\nit-3\nit-5\nit-4')
      .replace(/it-3\nit-2\nit-1\nit-4/, 'it-3\nit-5\nit-4\nit-2');

    const pubA = await teacherClient.publishDocument({
      documentKind: 'ownclass.md-dsl',
      specId: 'spec_valid05_a',
      specVersion: '1.0.0',
      presetId: 'instant_practice',
      source: sourceMd,
    });
    const pubB = await teacherClient.publishDocument({
      documentKind: 'ownclass.md-dsl',
      specId: 'spec_valid05_b',
      specVersion: '1.0.0',
      presetId: 'instant_practice',
      source: mutatedAnswerMd,
    });
    assert.equal(pubA.ok && pubB.ok, true);

    const runA = await studentClient.startRun({
      operationId: 'op_order_a',
      spec: { kind: 'registered', specId: 'spec_valid05_a', specVersion: '1.0.0' },
    });
    const runB = await studentClient.startRun({
      operationId: 'op_order_b',
      spec: { kind: 'registered', specId: 'spec_valid05_b', specVersion: '1.0.0' },
    });
    assert.equal(runA.ok && runB.ok, true);

    const bootA = await studentClient.getBootstrap(runA.value.run.runId);
    const bootB = await studentClient.getBootstrap(runB.value.run.runId);
    assert.equal(bootA.ok && bootB.ok, true);

    const px1 = bootA.value.publicItems.find((i) => i.itemId === 'px-1');
    const px2 = bootA.value.publicItems.find((i) => i.itemId === 'px-2');
    assert.ok(px1 && px2, 'px-1 and px-2 public items must exist');

    assert.equal(px1.publicPayload.sortableCount, 4, 'px-1 has 6 items - 1 fixed - 1 distractor = 4 sortable items');
    assert.equal(px2.publicPayload.sortableCount, 3, 'px-2 has 5 items - 1 fixed - 1 distractor = 3 sortable items');

    const items1 = px1.publicPayload.orderingItems;
    assert.equal(items1.length, 6);
    const fixedIt2 = items1.find((it) => it.id === 'it-2');
    assert.ok(fixedIt2);
    assert.equal(fixedIt2.fixedPosition, 1);
    assert.equal(fixedIt2.text.includes('如何对一部作品作出恰如其分的评价'), true);

    for (const nonFixedId of ['it-1', 'it-3', 'it-4', 'it-5', 'it-6']) {
      const item = items1.find((it) => it.id === nonFixedId);
      assert.ok(item, `item ${nonFixedId} must be projected`);
      assert.equal(item.fixedPosition, null);
    }

    const allKeys = collectKeysRecursive(bootA.value);
    assert.equal(allKeys.has('distractor'), false, 'must never leak distractor flag to student');
    assert.equal(allKeys.has('answers'), false, 'must never leak reference answers');
    assert.equal(allKeys.has('sequence'), false, 'must never leak reference sequence before release');
    assert.equal(allKeys.has('solutionMd'), false, 'must never leak solutionMd before release');

    assert.deepEqual(
      bootA.value.publicItems,
      bootB.value.publicItems,
      'Observational noninterference: permuting reference sequence and distractor choice must produce identical student publicItems'
    );

    const partialScalar = JSON.stringify({
      kind: 'ordering',
      sequence: ['it-2', 'it-4', 'it-5'],
    });
    const draftSave = await studentClient.saveSlotDraft({
      runId: runA.value.run.runId,
      nodeId: 'px-1',
      slotId: 'response',
      expectedRevision: 0,
      mutationId: 'mut_px1_partial',
      draft: partialScalar,
    });
    assert.equal(draftSave.ok && draftSave.value.status === 'saved', true);

    const viewAfterDraft = await studentClient.getView(runA.value.run.runId);
    assert.equal(viewAfterDraft.ok, true);
    assert.equal(viewAfterDraft.value.nodes['px-1'].attemptCount, 0, 'draft save must never create formal deliveries');

    const draftRead = await studentClient.listRunSlotDrafts(runA.value.run.runId);
    assert.equal(draftRead.ok, true);
    const parsedDraft = studentAnswerFromScalar('ordering', draftRead.value.drafts[0].draft);
    assert.deepEqual(parsedDraft, {
      kind: 'ordering',
      sequence: ['it-2', 'it-4', 'it-5'],
    });

    const wrongWithDistractorScalar = JSON.stringify({
      kind: 'ordering',
      sequence: ['it-2', 'it-6', 'it-5', 'it-1', 'it-3'],
    });
    const correctScalar = JSON.stringify({
      kind: 'ordering',
      sequence: ['it-2', 'it-4', 'it-5', 'it-1', 'it-3'],
    });

    const cases = [
      { label: 'incomplete', scalar: partialScalar, verdict: 'incorrect', score: 0 },
      { label: 'wrong_distractor', scalar: wrongWithDistractorScalar, verdict: 'incorrect', score: 0 },
      { label: 'correct', scalar: correctScalar, verdict: 'correct', score: 1 },
    ];

    for (const [idx, c] of cases.entries()) {
      const subRun = await studentClient.startRun({
        operationId: `op_order_grade_${idx}`,
        spec: { kind: 'registered', specId: 'spec_valid05_a', specVersion: '1.0.0' },
      });
      assert.equal(subRun.ok, true);
      const runId = subRun.value.run.runId;

      const subRes = await studentClient.executeCommand(runId, {
        kind: 'submit_delivery',
        operationId: `sub_order_${idx}`,
        runId,
        nodeId: 'px-1',
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: 'response', payload: { kind: 'scalar', value: c.scalar } }],
      });
      assert.equal(subRes.ok, true);
      assert.equal(
        subRes.value.view.nodes['px-1'].feedback,
        undefined,
        `ordering (${c.label}) has validation.shape === rubric: server must not fabricate auto-grading`
      );

      const decoded = studentAnswerFromScalar('ordering', c.scalar);
      assert.ok(decoded);
      const formattedDisplay = dispatchBehavior(decoded, 'display', {
        ...emptyPublicStructure,
        ordering: orderingPublicStructureOf(items1),
      });
      assert.equal(formattedDisplay.includes('如何对一部作品作出恰如其分的评价'), true);

      const verdictRes = await teacherClient.executeCommand(runId, {
        kind: 'record_verdict',
        action: 'assert',
        operationId: `verdict_order_${idx}`,
        runId,
        target: {
          scope: 'slot',
          deliveryId: subRes.value.fact.factId,
          slotId: 'response',
          unitId: 'teacher_manual',
        },
        lane: 'manual',
        expectedRevision: 'append_only',
        outcome: c.verdict,
        score: c.score,
      });
      assert.equal(verdictRes.ok, true);

      const studentAfterVerdict = await studentClient.getView(runId);
      assert.equal(studentAfterVerdict.ok, true);
      assert.equal(studentAfterVerdict.value.nodes['px-1'].feedback?.verdictFields?.outcome, c.verdict);
      if (c.verdict === 'correct') {
        assert.equal(studentAfterVerdict.value.nodes['px-1'].feedback?.verdictFields?.score, 1);
      } else {
        assert.equal(
          studentAfterVerdict.value.nodes['px-1'].feedback?.assets,
          undefined,
          'wrong/incomplete verdict must not disclose reference answer before reveal'
        );
      }
    }
  } finally {
    await srv.close();
    v3.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
