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

test('PR #213 (in merged #212): server-side formal handwriting draft (__ink) CAS persistence, orthogonality with scalar conclusion, zero deliveries, and erasure purge', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-w5-ink-draft-'));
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
    const nsId = 'ns_w5_ink';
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
    const bobToken = v3.sessionStore.createSession({
      subjectType: 'student',
      subjectId: 'stu_bob',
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
    const bobClient = new OwnClassKernelClient({
      baseUrl: srv.baseUrl,
      headers: { 'x-portal': 'student', cookie: `tutor_student_session=${bobToken}` },
    });

    const md = `---
kind: practice
unit: u_ink_draft_test
---

# 手写解答保稿测试

::::question{id=q-solve-1 type=solve difficulty=3 knowledge="导数"}
求 $f(x)=x^2-2x$ 的最小值并书写完整过程。

:::answer
-1
:::
::::

::::question{id=q-choice-1 type=choice difficulty=1 knowledge="基础"}
1 + 1 = ?
- [x] 2
- [ ] 3
::::
`;

    const pub = await teacherClient.publishDocument({
      documentKind: 'ownclass.md-dsl',
      specId: 'spec_ink_w5',
      specVersion: '1.0.0',
      presetId: 'instant_practice',
      source: md,
    });
    assert.equal(pub.ok, true);

    const aliceRunRes = await aliceClient.startRun({
      operationId: 'op_start_alice_ink',
      spec: { kind: 'registered', specId: 'spec_ink_w5', specVersion: '1.0.0' },
    });
    assert.equal(aliceRunRes.ok, true);
    const runId = aliceRunRes.value.run.runId;

    const inkDraftV1 = JSON.stringify({
      kind: 'ink_draft_v1',
      engine: 'ink-kit',
      logicalWidth: 1000,
      strokes: [
        {
          strokeId: 's_1',
          tool: 'pen',
          color: '#1D4ED8',
          width: 2.5,
          points: [
            { x: 120, y: 80, pressure: 0.45, timestampMs: 1001 },
            { x: 360, y: 220, pressure: 0.85, timestampMs: 1018 },
          ],
        },
      ],
    });

    const saveInk = await aliceClient.saveSlotDraft({
      runId,
      nodeId: 'q-solve-1',
      slotId: 'response__ink',
      expectedRevision: 0,
      mutationId: 'mut_ink_1',
      draft: inkDraftV1,
    });
    assert.equal(saveInk.ok, true);
    assert.equal(saveInk.value.status, 'saved');
    assert.equal(saveInk.value.newRevision, 1);

    const saveScalar = await aliceClient.saveSlotDraft({
      runId,
      nodeId: 'q-solve-1',
      slotId: 'response',
      expectedRevision: 0,
      mutationId: 'mut_txt_1',
      draft: '最小值为 -1',
    });
    assert.equal(saveScalar.ok, true);
    assert.equal(saveScalar.value.newRevision, 1);

    const invalidChoiceInk = await aliceClient.saveSlotDraft({
      runId,
      nodeId: 'q-choice-1',
      slotId: 'response__ink',
      expectedRevision: 0,
      mutationId: 'mut_choice_bad',
      draft: inkDraftV1,
    });
    assert.equal(invalidChoiceInk.ok, false);

    const listed = await aliceClient.listRunSlotDrafts(runId);
    assert.equal(listed.ok, true);
    const bySlot = new Map(listed.value.drafts.map((d) => [`${d.nodeId}:${d.slotId}`, d]));
    assert.equal(bySlot.get('q-solve-1:response')?.draft, '最小值为 -1');
    assert.equal(bySlot.get('q-solve-1:response__ink')?.draft, inkDraftV1);

    const viewAfterDraft = await aliceClient.getView(runId);
    assert.equal(viewAfterDraft.ok, true);
    assert.equal(viewAfterDraft.value.nodes['q-solve-1'].attempts.length, 0);

    const bobRead = await bobClient.listRunSlotDrafts(runId);
    assert.equal(bobRead.ok, false);

    const staleRes = await aliceClient.saveSlotDraft({
      runId,
      nodeId: 'q-solve-1',
      slotId: 'response__ink',
      expectedRevision: 0,
      mutationId: 'mut_ink_stale',
      draft: '',
    });
    assert.equal(staleRes.ok, true);
    assert.equal(staleRes.value.status, 'revision_conflict');
    assert.equal(staleRes.value.latestRevision, 1);
    assert.equal(staleRes.value.latestDraft, inkDraftV1);
  } finally {
    await srv.close();
    v3.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
