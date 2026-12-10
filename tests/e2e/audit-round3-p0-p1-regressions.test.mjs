import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';
import { hashHostPassword } from '../../apps/server/dist/password-auth.js';

test('Round 3 Audit Security Regressions: P0-1 composite PK IDOR, P0-2 2nd-erasure zombie resurrection, P0-3 pre-run opaqueId split, P1-1 media pin tenant isolation, P1-2 PurgeAck convergence, P1-4 ai_task_ prefix & >50 queue-summary', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-audit-r3-'));
  const srv = createOwnClassV3Server({
    databasePath: path.join(dir, 'ownclass.db'),
    blobDir: path.join(dir, 'blobs'),
    backupDir: path.join(dir, 'backups'),
    clock: { nowIso: () => '2026-11-26T00:00:00.000Z' },
    adminPrincipalIds: ['teacher_admin'],
  });

  try {
    const mkHeaders = (subjectType, subjectId, namespaceId) => {
      const s = srv.sessionStore.createSession({
        subjectType,
        subjectId,
        namespaceId,
        nowIso: '2026-11-26T00:00:00.000Z',
      });
      const cookie = subjectType === 'teacher' ? `tutor_session=${s.token}` : `tutor_student_session=${s.token}`;
      return { cookie, 'content-type': 'application/json', 'x-portal': subjectType };
    };
    const enroll = (studentId, namespaceId) => {
      srv.handle.app.kernel.store.db.prepare(`INSERT INTO host_students
        (student_id, namespace_id, display_name, login_token_hash, login_token_expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(
        studentId, namespaceId, studentId, `fixture_login:${namespaceId}:${studentId}`,
        '2027-11-26T00:00:00.000Z', '2026-11-26T00:00:00.000Z',
      );
      return mkHeaders('student', studentId, namespaceId);
    };

    const adminPw = 'Synthetic-admin-123!';
    const adminSalt = '0123456789abcdef0123456789abcdef';
    srv.handle.app.kernel.store.db.prepare(
      "INSERT INTO host_accounts (account_id, namespace_id, role, username, password_salt, password_hash, display_name, created_at) VALUES ('teacher_admin', 'default', 'teacher', 'teacher_admin', ?, ?, 'Admin', '2026-11-26T00:00:00.000Z')"
    ).run(adminSalt, hashHostPassword(adminPw, adminSalt));
    const tDefault = mkHeaders('teacher', 'teacher_admin', 'default');
    const tTenantB = mkHeaders('teacher', 'teacher_b', 'tenant_b');
    const s1 = enroll('s1_victim', 'default');
    const s2 = enroll('s2_attacker', 'default');
    const sTenantB = enroll('s3_tenant_b', 'tenant_b');
    const sPreRun = enroll('s_prerun_user', 'default');

    // Register spec in default namespace
    const regRes = await srv.handle.app.kernel.registerSpec(
      { namespaceId: 'default', principalId: 'teacher_admin', principalKind: 'human', auditPurpose: 'audit', hostMeta: { role: 'teacher' } },
      {
        schemaVersion: 1,
        namespaceId: 'default',
        specId: 'spec_r3',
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
        ],
        defaultPolicies: {
          retry: { maxAttempts: 2, lockOn: ['correct'], allowAmendOnIncomplete: false, maxAmendmentsPerAttempt: 0, allowPostRevealPractice: false },
          reveal: { allowWhen: 'never', allowHintBeforeSubmit: false, allowedScaffolds: [] },
          feedback: { mode: 'immediate_full', onWrongOrIncomplete: { verdictFields: ['outcome'], assetKeys: [] }, onCorrectOrRevealed: { verdictFields: ['outcome'], assetKeys: [] }, allowPerNodeBreakdown: true },
          rollup: { lanePrecedence: ['auto', 'self'], objectiveLanes: ['auto'], excludeSelfAuthoredFromObjective: true, fallbackToSelfAuthoredOnRevoke: false, unitAggregation: 'all_correct', attemptAggregation: 'latest_attempt', summaryBasis: 'objective_only' },
          timing: { mode: 'none' },
        },
        lockedPolicyKeys: [],
      }
    );
    assert.equal(regRes.ok, true);

    // === P0-1: Cross-Student & Cross-Tenant IDOR Overwrite Blocked ===
    assert.equal((await srv.app.request('/api/v3/cognitive/chats/shared_id', { method: 'POST', headers: s1, body: JSON.stringify({ content: { secret: 'victim_data' } }) })).status, 200);
    assert.equal((await srv.app.request('/api/v3/cognitive/chats/shared_id', { method: 'POST', headers: s2, body: JSON.stringify({ content: { secret: 's2_hijack' } }) })).status, 200);
    assert.equal((await srv.app.request('/api/v3/cognitive/chats/shared_id', { method: 'POST', headers: sTenantB, body: JSON.stringify({ content: { secret: 'tenant_b_hijack' } }) })).status, 200);

    const s1Read = await (await srv.app.request('/api/v3/cognitive/chats/shared_id', { method: 'GET', headers: s1 })).json();
    assert.equal(s1Read.value.content.secret, 'victim_data');

    // Cross-tenant ITT trace & assignment isolation
    assert.equal((await srv.app.request('/api/v3/cognitive/experiments/exp_shared/assign', { method: 'POST', headers: tDefault, body: JSON.stringify({ assignmentUnitId: 'u1', learnerOpaqueId: 'opq_a', variantGroup: 'control', policyVersion: 'v1' }) })).status, 200);
    assert.equal((await srv.app.request('/api/v3/cognitive/experiments/exp_shared/assign', { method: 'POST', headers: tTenantB, body: JSON.stringify({ assignmentUnitId: 'u1', learnerOpaqueId: 'opq_b', variantGroup: 'canary', policyVersion: 'v1' }) })).status, 200);
    assert.equal((await srv.app.request('/api/v3/cognitive/experiments/exp_shared/traces', { method: 'POST', headers: tDefault, body: JSON.stringify({ traceId: 'tr_shared', assignmentUnitId: 'u1', learnerOpaqueId: 'opq_a', outcomeScore: 0.9 }) })).status, 200);
    assert.equal((await srv.app.request('/api/v3/cognitive/experiments/exp_shared/traces', { method: 'POST', headers: tTenantB, body: JSON.stringify({ traceId: 'tr_shared', assignmentUnitId: 'u1', learnerOpaqueId: 'opq_b', outcomeScore: 0.1 }) })).status, 200);

    const ittA = await (await srv.app.request('/api/v3/cognitive/experiments/exp_shared/itt', { method: 'GET', headers: tDefault })).json();
    const ittB = await (await srv.app.request('/api/v3/cognitive/experiments/exp_shared/itt', { method: 'GET', headers: tTenantB })).json();
    assert.equal(ittA.value.totalAssigned, 1);
    assert.equal(ittA.value.totalStartedTraces, 1);
    assert.equal(ittB.value.totalAssigned, 1);
    assert.equal(ittB.value.totalStartedTraces, 1);

    // === P0-2 & P1-2: 2nd Erasure Zombie Resurrection Blocked + Post-Erasure Fresh Run Preserved + PurgeAck ===
    const startRun = async (headers, opId) => {
      const r = await srv.app.request('/api/kernel/runs', {
        method: 'POST',
        headers,
        body: JSON.stringify({ operationId: opId, spec: { kind: 'registered', specId: 'spec_r3', specVersion: '1.0.0' } }),
      });
      assert.equal(r.status, 200);
      return (await r.json()).value.run;
    };
    const submitRun = async (headers, runId, opId, val) => {
      const r = await srv.app.request(`/api/kernel/runs/${runId}/commands`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          kind: 'submit_delivery',
          operationId: opId,
          runId,
          nodeId: 'n1',
          attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
          entries: [{ slotId: 's1', payload: { kind: 'scalar', value: val } }],
        }),
      });
      assert.equal(r.status, 200);
    };

    const r1 = await startRun(s1, 'op_p02_r1');
    await submitRun(s1, r1.runId, 'op_p02_sub1', 'old_s1');
    const r2 = await startRun(s2, 'op_p02_r2');
    await submitRun(s2, r2.runId, 'op_p02_sub2', 'old_s2');

    // Backup BEFORE erasures
    const bakRes = await srv.app.request('http://localhost/api/teacher/backup/download', { headers: { cookie: tDefault.cookie, 'x-portal': 'teacher' } });
    assert.equal(bakRes.status, 200);
    const bakZip = await bakRes.arrayBuffer();

    // Erasure #1: Erase s1 (even with forged erasedThroughSeq=9999 -> clamped to server watermark!)
    const e1 = await srv.app.request('/api/v3/authority/erasure', {
      method: 'POST',
      headers: tDefault,
      body: JSON.stringify({ eraseOpId: 'erase_s1_p02', scope: { scope: 'subject', learnerOpaqueId: r1.learnerOpaqueId, erasedThroughSeq: 9999 } }),
    });
    assert.equal(e1.status, 200);
    assert.equal((await e1.json()).tombstone.erasedThroughSeq, 1);
    assert.equal((await srv.app.request('/api/v3/cognitive/memories', { headers: s1 })).status, 401);

    // Verify P1-2 PurgeAck converged immediately
    const e1Status = await (await srv.app.request('/api/v3/authority/erasure/erase_s1_p02', { method: 'GET', headers: tDefault })).json();
    assert.equal(e1Status.value.status, 'Purged');

    // Erasure #2: Erase unrelated s2 -> advances global latestErasureSeq to 2!
    const e2 = await srv.app.request('/api/v3/authority/erasure', {
      method: 'POST',
      headers: tDefault,
      body: JSON.stringify({ eraseOpId: 'erase_s2_p02', scope: { scope: 'subject', learnerOpaqueId: r2.learnerOpaqueId } }),
    });
    assert.equal(e2.status, 200);
    assert.equal((await srv.app.request('/api/v3/cognitive/memories', { headers: s2 })).status, 401);

    // Restore old backup -> s1's old r1 MUST NOT resurrect even though global latestSeq (2) > s1.erasedThroughSeq (1)!
    const restoreForm = new FormData();
    restoreForm.set('password', adminPw);
    restoreForm.set('zip', new File([bakZip], 'p02_bak.zip', { type: 'application/zip' }));
    assert.equal((await srv.app.request('http://localhost/api/teacher/backup/restore', { method: 'POST', headers: { cookie: tDefault.cookie, 'x-portal': 'teacher' }, body: restoreForm })).status, 200);
    Object.assign(tDefault, mkHeaders('teacher', 'teacher_admin', 'default'));
    Object.assign(tTenantB, mkHeaders('teacher', 'teacher_b', 'tenant_b'));
    Object.assign(sTenantB, mkHeaders('student', 's3_tenant_b', 'tenant_b'));
    Object.assign(sPreRun, mkHeaders('student', 's_prerun_user', 'default'));
    for (const [headers, run] of [[s1, r1], [s2, r2]]) {
      assert.equal((await srv.app.request('/api/v3/cognitive/memories', { headers })).status, 401);
      assert.equal(srv.handle.app.kernel.engine.getRunAnchor(run.runId), undefined);
      assert.equal(srv.cognitiveStore.queryResolvedMemories('default', run.learnerOpaqueId).length, 0);
      assert.equal(srv.cognitiveStore.getChatTranscript('default', run.learnerOpaqueId, 'shared_id'), null);
    }
    assert.equal((await srv.app.request('/api/v3/cognitive/chats/shared_id', { headers: sTenantB })).status, 200);

    // Re-enrollment creates a fresh profile and session, then starts a new generation.
    const s1Fresh = enroll('s1_victim', 'default');
    const s2Fresh = enroll('s2_attacker', 'default');
    assert.notEqual(s1Fresh.cookie, s1.cookie);
    assert.notEqual(s2Fresh.cookie, s2.cookie);
    const r1Fresh = await startRun(s1Fresh, 'op_p02_r1_fresh');
    assert.notEqual(r1Fresh.learnerOpaqueId, r1.learnerOpaqueId);
    assert.equal(srv.authorityStore.getRunOriginErasureSeq(r1Fresh.runId), 3);
    await submitRun(s1Fresh, r1Fresh.runId, 'op_p02_sub1_fresh', 'fresh_s1');
    const s1MemFresh = await (await srv.app.request('/api/v3/cognitive/memories', { method: 'GET', headers: s1Fresh })).json();
    assert.equal(s1MemFresh.value.memories.length, 1);

    // === P0-3: Pre-Run Student AI Task Keeps Exact Kernel A5 opaqueId & Purges Cleanly ===
    const preAi = await srv.app.request('/api/student/ai/companion-tasks', {
      method: 'POST',
      headers: sPreRun,
      body: JSON.stringify({ prompt: 'before first run' }),
    });
    assert.equal(preAi.status, 201);
    const preRunObj = await startRun(sPreRun, 'op_p03_first_run');
    // Still readable AFTER starting first run (no identity split!)
    const preTasksAfterRun = await (await srv.app.request('/api/student/ai/companion-tasks', { method: 'GET', headers: sPreRun })).json();
    assert.equal(preTasksAfterRun.data.tasks.length, 1);
    // Erasing by kernel's learnerOpaqueId purges the pre-run AI task (no erasure escape!)
    assert.equal((await srv.app.request('/api/v3/authority/erasure', {
      method: 'POST',
      headers: tDefault,
      body: JSON.stringify({ eraseOpId: 'erase_prerun_p03', scope: { scope: 'subject', learnerOpaqueId: preRunObj.learnerOpaqueId } }),
    })).status, 200);
    assert.equal((await srv.app.request('/api/student/ai/companion-tasks', { headers: sPreRun })).status, 401);
    assert.equal(srv.cognitiveStore.listChatTranscriptRecords('default', preRunObj.learnerOpaqueId, 'ai_task_').length, 0);

    // === P1-1: Media Pin Cross-Tenant Isolation ===
    assert.equal((await srv.app.request('/api/v3/cognitive/media/pin', {
      method: 'POST',
      headers: s1Fresh,
      body: JSON.stringify({ artifactId: 'art_secret', revision: 1, runId: r1Fresh.runId, contentHash: 'sha256:jcs-v1:secret1' }),
    })).status, 200);
    // Student without authorized runId gets 403
    assert.equal((await srv.app.request('/api/v3/cognitive/media/pins/art_secret/1', { method: 'GET', headers: sTenantB })).status, 403);
    // Cross-tenant teacher gets count 0 (zero leakage)
    const pinTenantB = await (await srv.app.request('/api/v3/cognitive/media/pins/art_secret/1', { method: 'GET', headers: tTenantB })).json();
    assert.equal(pinTenantB.value.count, 0);

    // === P1-4: Reserved ai_task_ Prefix Blocked + >50 Tasks Queue Summary Accurate ===
    assert.equal((await srv.app.request('/api/v3/cognitive/chats/ai_task_forged', {
      method: 'POST',
      headers: s2Fresh,
      body: JSON.stringify({ content: { status: 'completed', resultText: 'forged' } }),
    })).status, 400);

    for (let i = 0; i < 55; i++) {
      const r = await srv.app.request('/api/student/ai/companion-tasks', {
        method: 'POST',
        headers: s2Fresh,
        body: JSON.stringify({ prompt: `bulk task ${i}` }),
      });
      assert.equal(r.status, 201);
    }
    const qSum = await (await srv.app.request('/api/student/ai/queue-summary', { method: 'GET', headers: s2Fresh })).json();
    assert.deepEqual(qSum.data, { pendingCount: 55, processingCount: 0, unreadReplyCount: 0 });
    const list50 = await (await srv.app.request('/api/student/ai/companion-tasks', { method: 'GET', headers: s2Fresh })).json();
    assert.equal(list50.data.tasks.length, 50);
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
