/**
 * Stage C Comprehensive Route-by-Route Full-Portal E2E Verification
 *
 * Verifies ZERO 404s across EVERY page in original `TeacherLayout` and `StudentLayout`
 * running on Hono v3 + SQLite + Kernel v2.8, including:
 * - Public health/config/status
 * - Teacher setup, folders, real @tutor/md-dsl import preview & commit -> Kernel spec,
 *   courses, students, assignments, attempts, pending-marks, analytics, ink-profiles, settings, AI, backup
 * - Student link login, assignments -> start real Kernel run, courses, lectures, wrong-questions,
 *   records, memos CRUD, ink-profiles, AI queue-summary, and telemetry events.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { aiStatusDataSchema, memoSchema } from '../../packages/contract/dist/index.js';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

function cookiePair(res) {
  const raw = res.headers.get('set-cookie');
  assert.ok(raw, 'Expected Set-Cookie header');
  return raw.split(';')[0];
}

const STAGE_C_MD = `---
kind: practice
unit: u_stage_c
title: 阶段 C 实测练习
---

::::question{id=q1 type=choice difficulty=1}
$2 + 3 = ?$
- [x] 5
- [ ] 6
::::
`;

test('Stage C Full Portal E2E: Zero 404s across all TeacherLayout & StudentLayout pages on Hono v3', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-stage-c-'));
  const server = createOwnClassV3Server({
    databasePath: path.join(tmpDir, 'ownclass.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    backupDir: path.join(tmpDir, 'backups'),
    adminPrincipalIds: [],
  });
  const app = server.app;

  try {
    // 1. Public health, config, teacher status
    const health = await app.request('http://localhost/api/public/health');
    assert.equal(health.status, 200);
    const healthJson = await health.json();
    assert.equal(healthJson.ok, true);
    assert.equal(typeof healthJson.data.time, 'string');

    assert.equal((await app.request('http://localhost/api/public/config')).status, 200);
    assert.equal((await app.request('http://localhost/api/public/teacher/status')).status, 200);

    // 2. Teacher setup
    const setupRes = await app.request('http://localhost/api/public/teacher/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ loginName: 'stage_c_teacher', password: 'Password123!' }),
    });
    assert.equal(setupRes.status, 201);
    const tCookie = cookiePair(setupRes);
    const tHeaders = { Cookie: tCookie, 'Content-Type': 'application/json' };

    // 3. Every Teacher GET page endpoint returns 200 (zero 404s)
    const teacherGets = [
      '/api/teacher/me',
      '/api/teacher/library/folders',
      '/api/teacher/library/units',
      '/api/teacher/library/lectures',
      '/api/teacher/content',
      '/api/teacher/shared',
      '/api/teacher/attachments',
      '/api/teacher/courses',
      '/api/teacher/students',
      '/api/teacher/assignments',
      '/api/teacher/attempts',
      '/api/teacher/pending-marks',
      '/api/teacher/analytics/overview',
      '/api/teacher/analytics/questions',
      '/api/teacher/ink-profiles',
      '/api/teacher/settings/practice-feedback',
      '/api/teacher/settings/capability-profile',
      '/api/teacher/ai/settings',
      '/api/teacher/ai/prompts',
      '/api/teacher/api-token',
      '/api/teacher/backup/snapshots',
    ];
    for (const ep of teacherGets) {
      const r = await app.request(`http://localhost${ep}`, { headers: { Cookie: tCookie } });
      assert.equal(r.status, 200, `Teacher GET ${ep} must return 200, got ${r.status}`);
      const j = await r.json();
      assert.equal(j.ok, true, `Teacher GET ${ep} must return ok: true`);
    }

    // 4. Teacher CRUD: folder + real @tutor/md-dsl import preview & commit -> Kernel v2.8 + course + student + assignment
    const folderRes = await app.request('http://localhost/api/teacher/library/folders', {
      method: 'POST',
      headers: tHeaders,
      body: JSON.stringify({ name: '春季讲义' }),
    });
    assert.equal(folderRes.status, 201);

    const previewRes = await app.request('http://localhost/api/teacher/import/preview', {
      method: 'POST',
      headers: tHeaders,
      body: JSON.stringify({ markdown: STAGE_C_MD }),
    });
    assert.equal(previewRes.status, 200);
    assert.equal((await previewRes.json()).data.valid, true);

    const commitRes = await app.request('http://localhost/api/teacher/import/commit', {
      method: 'POST',
      headers: tHeaders,
      body: JSON.stringify({ markdown: STAGE_C_MD, filename: 'stage-c.md' }),
    });
    assert.equal(commitRes.status, 200);
    const committed = (await commitRes.json()).data;
    assert.ok(committed.specId.startsWith('unit_'));

    const crsRes = await app.request('http://localhost/api/teacher/courses', {
      method: 'POST',
      headers: tHeaders,
      body: JSON.stringify({ name: '初三数学冲刺', description: '压轴题专题' }),
    });
    assert.equal(crsRes.status, 201);
    const courseId = (await crsRes.json()).data.id;

    const stuRes = await app.request('http://localhost/api/teacher/students', {
      method: 'POST',
      headers: tHeaders,
      body: JSON.stringify({ displayName: '李华' }),
    });
    assert.equal(stuRes.status, 201, await stuRes.clone().text());
    const stuJson = (await stuRes.json()).data;
    const stuId = stuJson.student.id;
    const stuLinkToken = stuJson.linkToken;

    const asgnRes = await app.request('http://localhost/api/teacher/assignments', {
      method: 'POST',
      headers: tHeaders,
      body: JSON.stringify({ title: '阶段 C 随堂测', courseId, unitIds: [committed.unitId], studentIds: [stuId] }),
    });
    assert.equal(asgnRes.status, 201);
    const assignmentId = (await asgnRes.json()).data.assignments[0].id;
    const enrollRes = await app.request(`http://localhost/api/teacher/courses/${courseId}/members`, {
      method: 'POST',
      headers: tHeaders,
      body: JSON.stringify({ studentIds: [stuId] }),
    });
    assert.equal(enrollRes.status, 200);
    const lectureRes = await app.request('http://localhost/api/teacher/import/commit', {
      method: 'POST', headers: tHeaders,
      body: JSON.stringify({ markdown: '---\nkind: lecture\n---\n\n# 阶段 C 讲义\n\n## 第一节\n\n作答前阅读。\n' }),
    });
    assert.equal(lectureRes.status, 200);
    const { data: { lectures: [{ id: lectureId }] } } = await lectureRes.json();
    const itemRes = await app.request(`http://localhost/api/teacher/courses/${courseId}/items`, {
      method: 'POST', headers: tHeaders,
      body: JSON.stringify({ visible: true, items: [{ kind: 'lecture', refId: lectureId }] }),
    });
    assert.ok(itemRes.ok, await itemRes.text());

    // 5. Student link login via original /api/public/s/:token
    const sLoginRes = await app.request(`http://localhost/api/public/s/${encodeURIComponent(stuLinkToken)}`);
    assert.equal(sLoginRes.status, 200);
    const sCookie = cookiePair(sLoginRes);
    const sHeaders = { Cookie: sCookie, 'Content-Type': 'application/json' };

    // 6. Every Student GET page endpoint returns 200 (zero 404s)
    const studentGets = [
      '/api/student/me',
      '/api/student/assignments',
      '/api/student/courses',
      '/api/student/lectures',
      '/api/student/wrong-questions',
      '/api/student/records',
      '/api/student/memos',
      '/api/student/memos/tags',
      '/api/student/ink-profiles',
      '/api/student/ai/queue-summary',
      '/api/student/ai/tasks',
      '/api/student/ai/connections',
      '/api/student/ai/prompts',
      '/api/student/ai/quick-buttons',
    ];
    for (const ep of studentGets) {
      const r = await app.request(`http://localhost${ep}`, { headers: { Cookie: sCookie } });
      assert.equal(r.status, 200, `Student GET ${ep} must return 200, got ${r.status}`);
      const j = await r.json();
      assert.equal(j.ok, true, `Student GET ${ep} must return ok: true`);
    }

    // 7. Student starts assignment -> REAL Kernel v2.8 run created!
    const startAsgn = await app.request(`http://localhost/api/student/assignments/${assignmentId}/attempt`, {
      method: 'POST',
      headers: sHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(startAsgn.status, 200);
    const runId = (await startAsgn.json()).data.runId;
    assert.ok(typeof runId === 'string' && runId.length > 0);

    // 8. Student opens Kernel bootstrap for that run (O(1) Kernel v2.8)
    const bootRes = await app.request(`http://localhost/api/kernel/runs/${runId}/bootstrap`, {
      headers: { Cookie: sCookie, 'x-portal': 'student' },
    });
    assert.equal(bootRes.status, 200);
    const bootstrap = (await bootRes.json()).value;
    assert.equal(bootstrap.spec.nodes.length, 1);
    const missingAiContext = await app.request('http://localhost/api/student/ai/status', { headers: sHeaders });
    assert.equal(missingAiContext.status, 400);
    const records = await app.request('http://localhost/api/student/records', { headers: sHeaders });
    assert.equal(records.status, 200);
    const record = (await records.json()).data.records[0];
    const statusQuery = new URLSearchParams({ attemptId: record.attemptId, questionId: bootstrap.spec.nodes[0].nodeId });
    const aiStatus = await app.request(`http://localhost/api/student/ai/status?${statusQuery}`, { headers: sHeaders });
    assert.equal(aiStatus.status, 200);
    aiStatusDataSchema.parse((await aiStatus.json()).data);

    // 9. Student creates & lists memo, and delivers telemetry events
    const memoRes = await app.request('http://localhost/api/student/memos', {
      method: 'POST',
      headers: sHeaders,
      body: JSON.stringify({ clientId: randomUUID(), text: '阶段 C 随手记测试', tags: ['数学'] }),
    });
    assert.equal(memoRes.status, 201);
    const memo = memoSchema.parse((await memoRes.json()).data);
    assert.equal(memo.text, '阶段 C 随手记测试');
    assert.deepEqual(memo.tags, ['数学']);
    const deliver = (body) => app.request('http://localhost/api/student/events/deliver', {
      method: 'POST',
      headers: sHeaders,
      body: JSON.stringify(body),
    });
    const eventId = randomUUID();
    const events = [{ type: 'lecture_visible', clientTs: Date.now(), lectureId, viewId: randomUUID() }];
    const missingScope = await deliver({ events });
    assert.equal(missingScope.status, 400);
    assert.equal((await missingScope.json()).error, 'VALIDATION_ERROR');
    const evRes = await deliver({ events, delivery: { ownerId: stuId, lectureId, eventIds: [eventId] } });
    assert.equal(evRes.status, 200);
    assert.deepEqual((await evRes.json()).data, { accepted: 1, acknowledgedIds: [eventId] });
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
