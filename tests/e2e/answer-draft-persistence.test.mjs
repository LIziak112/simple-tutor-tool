import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { SqliteAnnotationStore } from '@ownclass/annotation-store';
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

test('PR #212 (merged #212): server-side slot answer draft CAS persistence, zero-delivery invariant, account isolation, dual-device conflict preservation, and erasure purge', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-w4-draft-'));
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
    const nsId = 'ns_w4_draft';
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
unit: u_draft_test
---

# 草稿隔离测试

::::question{id=q-1 type=choice difficulty=2 knowledge="基础"}
1 + 1 = ?
- [x] 2
- [ ] 3
::::
`;

    const pub = await teacherClient.publishDocument({
      documentKind: 'ownclass.md-dsl',
      specId: 'spec_draft_w4',
      specVersion: '1.0.0',
      presetId: 'instant_practice',
      source: md,
    });
    assert.equal(pub.ok, true);

    const aliceRunRes = await aliceClient.startRun({
      operationId: 'op_start_alice_1',
      spec: { kind: 'registered', specId: 'spec_draft_w4', specVersion: '1.0.0' },
    });
    assert.equal(aliceRunRes.ok, true);
    const aliceRunId = aliceRunRes.value.run.runId;

    const bobRunRes = await bobClient.startRun({
      operationId: 'op_start_bob_1',
      spec: { kind: 'registered', specId: 'spec_draft_w4', specVersion: '1.0.0' },
    });
    assert.equal(bobRunRes.ok, true);
    const bobRunId = bobRunRes.value.run.runId;

    const saveRes = await aliceClient.saveSlotDraft({
      runId: aliceRunId,
      nodeId: 'q-1',
      slotId: 'response',
      expectedRevision: 0,
      mutationId: 'mut_alice_1',
      draft: 'A',
    });
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.value.status, 'saved');
    assert.equal(saveRes.value.newRevision, 1);
    assert.equal(saveRes.value.replayed, false);

    const replayRes = await aliceClient.saveSlotDraft({
      runId: aliceRunId,
      nodeId: 'q-1',
      slotId: 'response',
      expectedRevision: 0,
      mutationId: 'mut_alice_1',
      draft: 'A',
    });
    assert.equal(replayRes.ok, true);
    assert.equal(replayRes.value.status, 'saved');
    assert.equal(replayRes.value.newRevision, 1);
    assert.equal(replayRes.value.replayed, true);

    const viewAfterDraft = await aliceClient.getView(aliceRunId);
    assert.equal(viewAfterDraft.ok, true);
    assert.equal(viewAfterDraft.value.nodes['q-1'].attempts.length, 0);

    const listRes = await aliceClient.listRunSlotDrafts(aliceRunId);
    assert.equal(listRes.ok, true);
    assert.equal(listRes.value.drafts.length, 1);
    assert.equal(listRes.value.drafts[0].draft, 'A');
    assert.equal(listRes.value.drafts[0].revision, 1);
    assert.equal(listRes.value.drafts[0].frozenItemKey, 'q-1@1.0.0');

    const bobCrossRead = await fetch(`${srv.baseUrl}/api/v3/drafts/${aliceRunId}`, {
      headers: {
        'x-portal': 'student',
        cookie: `tutor_student_session=${bobToken}`,
      },
    });
    assert.equal(bobCrossRead.status, 403);

    const teacherSnoopRead = await fetch(`${srv.baseUrl}/api/v3/drafts/${aliceRunId}`, {
      headers: {
        'x-portal': 'teacher',
        cookie: `tutor_session=${teacherToken}`,
      },
    });
    assert.equal(teacherSnoopRead.status, 403);

    const bobOwnRead = await bobClient.listRunSlotDrafts(bobRunId);
    assert.equal(bobOwnRead.ok, true);
    assert.equal(bobOwnRead.value.drafts.length, 0);

    const conflictRes = await aliceClient.saveSlotDraft({
      runId: aliceRunId,
      nodeId: 'q-1',
      slotId: 'response',
      expectedRevision: 0,
      mutationId: 'mut_alice_device2',
      draft: 'B',
    });
    assert.equal(conflictRes.ok, true);
    assert.equal(conflictRes.value.status, 'revision_conflict');
    assert.equal(conflictRes.value.latestRevision, 1);
    assert.equal(conflictRes.value.latestDraft, 'A');

    const erasureRes = await fetch(`${srv.baseUrl}/api/v3/authority/erasure`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-portal': 'teacher',
        cookie: `tutor_session=${teacherToken}`,
      },
      body: JSON.stringify({
        eraseOpId: 'erase_alice_run_1',
        scope: { scope: 'run', runId: aliceRunId },
      }),
    });
    assert.equal(erasureRes.status, 200);
    const reader = new SqliteAnnotationStore(path.join(dbDir, 'live.annotation.db'));
    try {
      assert.equal(
        reader.listRunSlotDrafts(nsId, aliceRunRes.value.run.learnerOpaqueId, aliceRunId).length,
        0
      );
    } finally {
      reader.close();
    }
  } finally {
    await srv.close();
    v3.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
