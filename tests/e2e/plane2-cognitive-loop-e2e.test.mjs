import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';
import { hashHostPassword } from '../../apps/server/dist/password-auth.js';

test('Plane 2 Runtime Closed-Loop E2E: Outbox->Cognitive sync, memory user_edit & tombstone survival across restore rebuild, chat/trail/media pins, ITT HTTP loop, and zero-resurrection subject erasure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-plane2-loop-'));
  const srv = createOwnClassV3Server({
    databasePath: path.join(dir, 'ownclass.db'),
    blobDir: path.join(dir, 'blobs'),
    backupDir: path.join(dir, 'backups'),
    clock: { nowIso: () => '2026-11-26T00:00:00.000Z' },
    adminPrincipalIds: ['teacher_admin'],
  });

  try {
    const tSess = srv.sessionStore.createSession({
      subjectType: 'teacher',
      subjectId: 'teacher_admin',
      namespaceId: 'default',
      nowIso: '2026-11-26T00:00:00.000Z',
    });
    const s1Sess = srv.sessionStore.createSession({
      subjectType: 'student',
      subjectId: 'student_p2_keep',
      namespaceId: 'default',
      nowIso: '2026-11-26T00:00:00.000Z',
    });
    const s2Sess = srv.sessionStore.createSession({
      subjectType: 'student',
      subjectId: 'student_p2_erase',
      namespaceId: 'default',
      nowIso: '2026-11-26T00:00:00.000Z',
    });

    const teacherHeaders = {
      cookie: `tutor_session=${tSess.token}`,
      'content-type': 'application/json',
      'x-portal': 'teacher',
    };
    const s1Headers = {
      cookie: `tutor_student_session=${s1Sess.token}`,
      'content-type': 'application/json',
      'x-portal': 'student',
    };
    const s2Headers = {
      cookie: `tutor_student_session=${s2Sess.token}`,
      'content-type': 'application/json',
      'x-portal': 'student',
    };

    const teacherActor = {
      namespaceId: 'default',
      principalId: 'teacher_admin',
      principalKind: 'human',
      auditPurpose: 'plane2_e2e',
      hostMeta: { role: 'teacher' },
    };

    // Register a 2-node spec so student_1 produces >= 2 deterministic facts/memories
    const regSpec = await srv.handle.app.kernel.registerSpec(teacherActor, {
      schemaVersion: 1,
      namespaceId: 'default',
      specId: 'spec_p2',
      version: '1.0.0',
      ephemeral: false,
      nodes: [
        {
          nodeId: 'n1',
          materialRefs: [],
          slots: [{ slotId: 's1', acceptKinds: ['scalar'], evidenceTier: 'primary', objectiveIds: ['o1'] }],
          submissionMode: 'atomic_all_slots',
          dependsOn: [],
          completionRole: 'required',
        },
        {
          nodeId: 'n2',
          materialRefs: [],
          slots: [{ slotId: 's2', acceptKinds: ['scalar'], evidenceTier: 'primary', objectiveIds: ['o2'] }],
          submissionMode: 'atomic_all_slots',
          dependsOn: [],
          completionRole: 'required',
        },
      ],
      defaultPolicies: {
        retry: { maxAttempts: 2, lockOn: ['correct'], allowAmendOnIncomplete: false, maxAmendmentsPerAttempt: 0, allowPostRevealPractice: false },
        reveal: { allowWhen: 'never', allowHintBeforeSubmit: false, allowedScaffolds: [] },
        feedback: {
          mode: 'immediate_full',
          onWrongOrIncomplete: { verdictFields: ['outcome'], assetKeys: [] },
          onCorrectOrRevealed: { verdictFields: ['outcome'], assetKeys: [] },
          allowPerNodeBreakdown: true,
        },
        rollup: {
          lanePrecedence: ['auto', 'self'],
          objectiveLanes: ['auto'],
          excludeSelfAuthoredFromObjective: true,
          fallbackToSelfAuthoredOnRevoke: false,
          unitAggregation: 'all_correct',
          attemptAggregation: 'latest_attempt',
          summaryBasis: 'objective_only',
        },
        timing: { mode: 'none' },
      },
      lockedPolicyKeys: [],
    });
    assert.equal(regSpec.ok, true);

    // Start runs for student 1 (2 runs for media pin test) and student 2 (will be erased)
    const startRun = async (headers, opId) => {
      const res = await srv.app.request('/api/kernel/runs', {
        method: 'POST',
        headers,
        body: JSON.stringify({ operationId: opId, spec: { kind: 'registered', specId: 'spec_p2', specVersion: '1.0.0' } }),
      });
      assert.equal(res.status, 200);
      return (await res.json()).value.run;
    };
    const run1A = await startRun(s1Headers, 'op_p2_r1a');
    const run1B = await startRun(s1Headers, 'op_p2_r1b');
    const run2 = await startRun(s2Headers, 'op_p2_r2');

    // Submit deliveries for student 1 (n1 + n2) and student 2 (n1)
    const submitScalar = async (headers, runId, nodeId, slotId, opId, val) => {
      const res = await srv.app.request(`/api/kernel/runs/${runId}/commands`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          kind: 'submit_delivery',
          operationId: opId,
          runId,
          nodeId,
          attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
          entries: [{ slotId, payload: { kind: 'scalar', value: val } }],
        }),
      });
      assert.equal(res.status, 200);
    };
    await submitScalar(s1Headers, run1A.runId, 'n1', 's1', 'op_s1_n1', 'alpha');
    await submitScalar(s1Headers, run1A.runId, 'n2', 's2', 'op_s1_n2', 'beta');
    await submitScalar(s2Headers, run2.runId, 'n1', 's1', 'op_s2_n1', 'gamma');

    // 1. Outbox -> Cognitive Sync & Deterministic Memory Projection
    const syncRes = await srv.app.request('/api/v3/cognitive/sync', { method: 'POST', headers: s1Headers });
    assert.equal(syncRes.status, 200);
    const syncJson = await syncRes.json();
    assert.equal(syncJson.ok, true);
    assert.ok(syncJson.value.syncedCount >= 3);

    const mem1Res = await srv.app.request('/api/v3/cognitive/memories', { method: 'GET', headers: s1Headers });
    assert.equal(mem1Res.status, 200);
    const mem1Json = await mem1Res.json();
    assert.equal(mem1Json.ok, true);
    assert.equal(mem1Json.value.memories.length, 2);
    const [m1, m2] = mem1Json.value.memories;

    // 2. Apply user_edit on m1 & user_delete_tombstone on m2
    const editRes = await srv.app.request(`/api/v3/cognitive/memories/${encodeURIComponent(m1.memoryId)}/override`, {
      method: 'PUT',
      headers: s1Headers,
      body: JSON.stringify({ kind: 'user_edit', editedContent: 'Student refined note for m1' }),
    });
    assert.equal(editRes.status, 200);

    const delRes = await srv.app.request(`/api/v3/cognitive/memories/${encodeURIComponent(m2.memoryId)}/override`, {
      method: 'PUT',
      headers: s1Headers,
      body: JSON.stringify({ kind: 'user_delete_tombstone' }),
    });
    assert.equal(delRes.status, 200);

    const mem1After = await (await srv.app.request('/api/v3/cognitive/memories', { method: 'GET', headers: s1Headers })).json();
    assert.equal(mem1After.value.memories.length, 1);
    assert.equal(mem1After.value.memories[0].memoryId, m1.memoryId);
    assert.equal(mem1After.value.memories[0].content, 'Student refined note for m1');
    assert.equal(mem1After.value.memories[0].userEdited, true);

    // 3. Authoritative Chat Transcripts & ExplorationTrails (with loop-budget rejection)
    const saveChatS2 = await srv.app.request('/api/v3/cognitive/chats/chat_s2_1', {
      method: 'POST',
      headers: s2Headers,
      body: JSON.stringify({ content: { messages: [{ role: 'user', text: 'Help me with Q1' }] } }),
    });
    assert.equal(saveChatS2.status, 200);
    const getChatS2 = await (await srv.app.request('/api/v3/cognitive/chats/chat_s2_1', { method: 'GET', headers: s2Headers })).json();
    assert.equal(getChatS2.ok, true);
    assert.equal(getChatS2.value.content.messages[0].text, 'Help me with Q1');

    // Valid trail
    const saveTrailOk = await srv.app.request('/api/v3/cognitive/trails/trail_s2_1', {
      method: 'PUT',
      headers: s2Headers,
      body: JSON.stringify({
        state: 'RUNNING',
        maxLoopVisitsPerNode: 2,
        entries: [{ runId: run2.runId, nodeId: 'n1', skillVersion: '1.0.0', checkpointDigest: 'sha256:cp1' }],
      }),
    });
    assert.equal(saveTrailOk.status, 200);

    // Invalid trail exceeding maxLoopVisitsPerNode must fail closed with 400
    const saveTrailBad = await srv.app.request('/api/v3/cognitive/trails/trail_bad', {
      method: 'PUT',
      headers: s2Headers,
      body: JSON.stringify({
        state: 'RUNNING',
        maxLoopVisitsPerNode: 1,
        entries: [
          { runId: 'r_loop_1', nodeId: 'n1', skillVersion: '1.0.0', checkpointDigest: 'sha256:a' },
          { runId: 'r_loop_2', nodeId: 'n1', skillVersion: '1.0.0', checkpointDigest: 'sha256:b' },
        ],
      }),
    });
    assert.equal(saveTrailBad.status, 400);

    // 4. Cross-Run Media Pin Refcount
    const pinA = await srv.app.request('/api/v3/cognitive/media/pin', {
      method: 'POST',
      headers: s1Headers,
      body: JSON.stringify({ artifactId: 'art_shared', revision: 1, runId: run1A.runId, contentHash: 'sha256:jcs-v1:img1' }),
    });
    assert.equal((await pinA.json()).value.count, 1);
    const pinB = await srv.app.request('/api/v3/cognitive/media/pin', {
      method: 'POST',
      headers: s1Headers,
      body: JSON.stringify({ artifactId: 'art_shared', revision: 1, runId: run1B.runId, contentHash: 'sha256:jcs-v1:img1' }),
    });
    assert.equal((await pinB.json()).value.count, 2);

    const unpinA = await srv.app.request(`/api/v3/cognitive/media/pin/${run1A.runId}`, { method: 'DELETE', headers: s1Headers });
    assert.equal((await unpinA.json()).value.unpinnedAssets.length, 0);
    const pinCountAfter = await (await srv.app.request(`/api/v3/cognitive/media/pins/art_shared/1?runId=${run1B.runId}`, { method: 'GET', headers: s1Headers })).json();
    assert.equal(pinCountAfter.value.count, 1);

    // 5. Full 4-DB Backup -> Subject Erasure of Student 2 -> Restore Old Backup!
    const adminPw = 'Synthetic-admin-123!';
    const adminSalt = '0123456789abcdef0123456789abcdef';
    srv.handle.app.kernel.store.db.prepare(
      "INSERT INTO host_accounts (account_id, namespace_id, role, username, password_salt, password_hash, display_name, created_at) VALUES ('teacher_admin', 'default', 'teacher', 'teacher_admin', ?, ?, 'Admin', '2026-11-26T00:00:00.000Z')"
    ).run(adminSalt, hashHostPassword(adminPw, adminSalt));
    const bakRes = await srv.app.request('http://localhost/api/teacher/backup/download', {
      headers: { cookie: teacherHeaders.cookie, 'x-portal': 'teacher' },
    });
    assert.equal(bakRes.status, 200);
    const bakZip = await bakRes.arrayBuffer();

    // Erase Student 2 via Authority Store (after backup was taken!)
    const eraseRes = await srv.app.request('/api/v3/authority/erasure', {
      method: 'POST',
      headers: teacherHeaders,
      body: JSON.stringify({
        eraseOpId: 'erase_s2_p2',
        scope: { scope: 'subject', learnerOpaqueId: run2.learnerOpaqueId },
      }),
    });
    assert.equal(eraseRes.status, 200);

    const assertPurged = async () => {
      assert.equal(srv.cognitiveStore.queryResolvedMemories('default', run2.learnerOpaqueId).length, 0);
      assert.equal(srv.cognitiveStore.listChatTranscripts('default', run2.learnerOpaqueId).length, 0);
      assert.equal(srv.cognitiveStore.listExplorationTrails('default', run2.learnerOpaqueId).length, 0);
      for (const part of ['memories', 'chats', 'trails']) {
        const response = await srv.app.request(`/api/v3/cognitive/${part}`, { headers: s2Headers });
        assert.equal(response.status, 401);
      }
    };
    await assertPurged();

    // Restore the OLD backup (which contained Student 2's data AND before Student 1's projection rebuild)
    const restoreForm = new FormData();
    restoreForm.set('password', adminPw);
    restoreForm.set('zip', new File([bakZip], 'plane2_snap.zip', { type: 'application/zip' }));
    const restoreRes = await srv.app.request('http://localhost/api/teacher/backup/restore', {
      method: 'POST',
      headers: { cookie: teacherHeaders.cookie, 'x-portal': 'teacher' },
      body: restoreForm,
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(srv.authorityStore.getCurrentIncarnation(), 2);
    teacherHeaders.cookie = `tutor_session=${srv.sessionStore.createSession({ subjectType: 'teacher', subjectId: 'teacher_admin', namespaceId: 'default', nowIso: '2026-11-26T00:00:00.000Z' }).token}`;
    s1Headers.cookie = `tutor_student_session=${srv.sessionStore.createSession({ subjectType: 'student', subjectId: 'student_p2_keep', namespaceId: 'default', nowIso: '2026-11-26T00:00:00.000Z' }).token}`;

    // Verify Student 1's projections were rebuilt deterministically AND user_edit + user_delete_tombstone survived!
    const mem1PostRestore = await (await srv.app.request('/api/v3/cognitive/memories', { method: 'GET', headers: s1Headers })).json();
    assert.equal(mem1PostRestore.value.memories.length, 1);
    assert.equal(mem1PostRestore.value.memories[0].memoryId, m1.memoryId);
    assert.equal(mem1PostRestore.value.memories[0].content, 'Student refined note for m1');
    assert.equal(mem1PostRestore.value.memories[0].userEdited, true);

    await assertPurged();

    // 6. ITT Experiment Write + Read HTTP Loop
    for (let i = 1; i <= 5; i++) {
      const aRes = await srv.app.request('/api/v3/cognitive/experiments/exp_p2/assign', {
        method: 'POST',
        headers: teacherHeaders,
        body: JSON.stringify({
          assignmentUnitId: `unit_${i}`,
          learnerOpaqueId: `opq_u_${i}`,
          variantGroup: i % 2 === 0 ? 'canary' : 'control',
          policyVersion: 'v2.0',
        }),
      });
      assert.equal(aRes.status, 200);
    }
    for (let i = 1; i <= 4; i++) {
      const trRes = await srv.app.request('/api/v3/cognitive/experiments/exp_p2/traces', {
        method: 'POST',
        headers: teacherHeaders,
        body: JSON.stringify({
          traceId: `tr_${i}`,
          assignmentUnitId: `unit_${i}`,
          learnerOpaqueId: `opq_u_${i}`,
          outcomeScore: 0.85,
        }),
      });
      assert.equal(trRes.status, 200);
    }
    const ittRes = await srv.app.request('/api/v3/cognitive/experiments/exp_p2/itt', { method: 'GET', headers: teacherHeaders });
    assert.equal(ittRes.status, 200);
    const ittJson = await ittRes.json();
    assert.equal(ittJson.value.totalAssigned, 5);
    assert.equal(ittJson.value.totalStartedTraces, 4);
    assert.equal(ittJson.value.dropoutRate, 0.2);
    assert.equal(ittJson.value.promotionGate.allowPromotion, false);
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
