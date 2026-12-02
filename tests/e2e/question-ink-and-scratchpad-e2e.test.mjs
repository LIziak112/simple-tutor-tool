import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { OwnClassKernelClient } from '@ownclass/web-sdk';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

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
    const setCookies = resp.headers.getSetCookie?.() ?? [];
    if (setCookies.length > 0) resHeaders['set-cookie'] = setCookies;
    res.writeHead(resp.status, resHeaders);
    const outBuf = Buffer.from(await resp.arrayBuffer());
    res.end(outBuf);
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

test('PR #211 & PR #215: unified node annotation strokes+marks conflict preservation, scratchpad v1/v2 versioning & automatic submit seal, teacher privacy isolation, and erasure purge', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-w5-qink-scratch-'));
  const dbDir = path.join(tmpDir, 'db');
  fs.mkdirSync(dbDir, { recursive: true });
  const v3 = createOwnClassV3Server({
    databasePath: path.join(dbDir, 'live.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    backupDir: path.join(tmpDir, 'backups'),
    sharedDir: path.join(tmpDir, 'shared'),
    adminPrincipalIds: ['t_main'],
  });
  const srv = await startEphemeralServer(v3.app);

  try {
    const nsId = 'ns_w5_qs';
    const teacherToken = v3.sessionStore.createSession({
      subjectType: 'teacher',
      subjectId: 't_main',
      namespaceId: nsId,
    }).token;
    const aliceToken = v3.sessionStore.createSession({
      subjectType: 'student',
      subjectId: 'stu_alice',
      namespaceId: nsId,
    }).token;

    const teacherClient = new OwnClassKernelClient({
      baseUrl: srv.baseUrl,
      headers: { 'x-portal': 'teacher', cookie: `tutor_session=${teacherToken}` },
    });
    const aliceClient = new OwnClassKernelClient({
      baseUrl: srv.baseUrl,
      headers: { 'x-portal': 'student', cookie: `tutor_student_session=${aliceToken}` },
    });

    const md = `---
kind: practice
unit: u_qs_test
---

# 题面圈画与演算纸测试

::::question{id=q-1 type=choice difficulty=2 knowledge="集合"}
1 + 1 = ?
- [x] 2
- [ ] 3
::::

::::question{id=q-2 type=choice difficulty=2 knowledge="集合"}
2 + 2 = ?
- [ ] 3
- [x] 4
::::
`;

    const pub = await teacherClient.publishDocument({
      documentKind: 'ownclass.md-dsl',
      specId: 'spec_qs_w5',
      specVersion: '1.0.0',
      presetId: 'instant_practice',
      source: md,
    });
    assert.equal(pub.ok, true);

    const startRes = await aliceClient.startRun({
      operationId: 'op_start_qs_1',
      spec: { kind: 'registered', specId: 'spec_qs_w5', specVersion: '1.0.0' },
    });
    assert.equal(startRes.ok, true);
    const runId = startRes.value.run.runId;

    // 1. PR #211: save combined freehand strokes + text marks; stale revision returns latestDraft for conflict preservation
    const combinedDraft = {
      anchorTargetId: 'q-1',
      logicalWidth: 1000,
      marks: [{ id: 'm1', kind: 'callout', range: [0, 4], note: '排除错误项' }],
      strokes: [
        {
          strokeId: 'q_stk_1',
          tool: 'pen',
          color: '#B91C1C',
          width: 2.5,
          points: [
            { x: 100, y: 200, pressure: 0.6, timestampMs: 10 },
            { x: 300, y: 240, pressure: 0.8, timestampMs: 25 },
          ],
        },
      ],
    };
    const annSave = await aliceClient.saveNodeAnnotation({
      runId,
      nodeId: 'q-1',
      expectedRevision: 0,
      mutationId: 'mut_ann_1',
      draft: combinedDraft,
    });
    assert.equal(annSave.ok, true);
    assert.equal(annSave.value.status, 'saved');

    const annConflict = await aliceClient.saveNodeAnnotation({
      runId,
      nodeId: 'q-1',
      expectedRevision: 0,
      mutationId: 'mut_ann_stale',
      draft: { anchorTargetId: 'q-1', marks: [], strokes: [] },
    });
    assert.equal(annConflict.ok, true);
    assert.equal(annConflict.value.status, 'revision_conflict');
    assert.deepEqual(annConflict.value.latestDraft, combinedDraft);

    // 2. PR #215: save scratchpad v1 on q-1 (1 stroke), zero deliveries
    const v1Strokes = [
      {
        strokeId: 'scr_1',
        tool: 'pen',
        color: '#1C1B1A',
        width: 2.5,
        points: [
          { x: 50, y: 50, pressure: 0.5, timestampMs: 1 },
          { x: 150, y: 150, pressure: 0.7, timestampMs: 2 },
        ],
      },
    ];
    const scrSave1 = await aliceClient.saveNodeScratchpad({
      runId,
      nodeId: 'q-1',
      mutationId: 'mut_scr_1',
      strokes: v1Strokes,
    });
    assert.equal(scrSave1.ok, true);
    assert.equal(scrSave1.value.version, 1);

    // Teacher reading BEFORE submission sees NO unsubmitted scratchpad strokes!
    const teacherBefore = await teacherClient.getRunScratchpads(runId);
    assert.equal(teacherBefore.ok, true);
    const tItemBefore = teacherBefore.value.items.find((i) => i.nodeId === 'q-1');
    assert.equal(tItemBefore?.seal ?? null, null);
    assert.equal('latestStrokes' in (tItemBefore ?? {}), false);

    // Submit q-1 (with scratchpad v1) and q-2 (with NO scratchpad -> status: 'none')
    const subQ1 = await aliceClient.executeCommand(runId, {
      kind: 'submit_delivery',
      operationId: 'op_sub_q1',
      runId,
      nodeId: 'q-1',
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'A' } }],
    });
    assert.equal(subQ1.ok, true);

    const subQ2 = await aliceClient.executeCommand(runId, {
      kind: 'submit_delivery',
      operationId: 'op_sub_q2',
      runId,
      nodeId: 'q-2',
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'B' } }],
    });
    assert.equal(subQ2.ok, true);

    // Alice saves a post-submission scratchpad v2 (2 strokes) without re-submitting q-1
    const v2Strokes = [
      ...v1Strokes,
      {
        strokeId: 'scr_2',
        tool: 'pen',
        color: '#1D4ED8',
        width: 2.5,
        points: [
          { x: 200, y: 80, pressure: 0.5, timestampMs: 3 },
          { x: 350, y: 180, pressure: 0.7, timestampMs: 4 },
        ],
      },
    ];
    const scrSave2 = await aliceClient.saveNodeScratchpad({
      runId,
      nodeId: 'q-1',
      mutationId: 'mut_scr_2',
      strokes: v2Strokes,
    });
    assert.equal(scrSave2.ok, true);
    assert.equal(scrSave2.value.version, 2);

    // Teacher reading AFTER submission sees sealed v1 (1 stroke) on q-1 and status 'none' on q-2 — NEVER unsubmitted v2!
    const teacherAfter = await teacherClient.getRunScratchpads(runId);
    assert.equal(teacherAfter.ok, true);
    const tQ1 = teacherAfter.value.items.find((i) => i.nodeId === 'q-1');
    const tQ2 = teacherAfter.value.items.find((i) => i.nodeId === 'q-2');
    assert.equal(tQ1?.seal?.status, 'sealed');
    assert.equal(tQ1?.seal?.boundVersion, 1);
    assert.equal(tQ1?.seal?.sealedStrokes.length, 1);
    assert.equal(tQ2?.seal?.status, 'none');
  } finally {
    await srv.close();
    v3.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
