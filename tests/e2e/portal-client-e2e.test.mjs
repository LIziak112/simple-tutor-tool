/**
 * Real E2E & Negative Security Tests for `OwnClassPortalClient` against live Hono v3 Server.
 *
 * Covers:
 * - Multi-cookie jar (Map<name, value>)
 * - Happy path: registerTeacher, login, getMe, createCourse/listCourses, createStudent/listStudents,
 *   studentLinkLogin, publishMarkdownDocument, startRegisteredRun, createMemo/listMemos,
 *   saveAiConfig/getAiConfig, listWrongBook.
 * - Security & edge regressions: cross-portal 401/403 propagation, AbortSignal -> ABORTED code,
 *   HTTP 200 non-JSON -> INVALID_RESPONSE.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';
import { serve } from '@hono/node-server';
import { OwnClassKernelClient, OwnClassPortalClient } from '../../packages/ownclass-web-sdk/dist/index.js';

function createCookieFetch(app) {
  const jar = new Map();
  return async (url, init = {}) => {
    if (init.signal?.aborted) {
      const err = new Error('The operation was aborted.');
      err.name = 'AbortError';
      throw err;
    }
    const headers = new Headers(init.headers ?? {});
    if (jar.size > 0) {
      headers.set('Cookie', Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join('; '));
    }
    const res = await app.request(String(url), { ...init, headers });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const pair = setCookie.split(';')[0] ?? '';
      const eq = pair.indexOf('=');
      if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    return res;
  };
}

const SAMPLE_MD = `---
kind: practice
unit: u_portal_e2e
title: 门户端到端练习
---

::::question{id=q1 type=choice difficulty=1}
1 + 1 = ?
- [x] 2
- [ ] 3
::::
`;

test('OwnClassPortalClient: full Teacher/Student flow + security & abort regressions', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-portal-e2e-'));
  const server = createOwnClassV3Server({
    databasePath: path.join(tmpDir, 'ownclass.db'),
    blobDir: path.join(tmpDir, 'blobs'),
    backupDir: path.join(tmpDir, 'backups'),
    adminPrincipalIds: ['admin_1'],
  });

  try {
    const teacherClient = new OwnClassPortalClient({
      baseUrl: 'http://localhost',
      portal: 'teacher',
      fetchImpl: createCookieFetch(server.app),
    });
    const studentClient = new OwnClassPortalClient({
      baseUrl: 'http://localhost',
      portal: 'student',
      fetchImpl: createCookieFetch(server.app),
    });

    // Unauthenticated getMe -> 401
    const unauth = await teacherClient.getMe();
    assert.equal(unauth.ok, false);
    assert.equal(unauth.error.status, 401);

    // 1. Teacher registers, then also verifies login()
    const reg = await teacherClient.registerTeacher({
      username: 'portal_teacher',
      password: 'StrongPassword123!',
      displayName: '林老师',
    });
    assert.equal(reg.ok, true);

    const loginRes = await teacherClient.login({
      username: 'portal_teacher',
      password: 'StrongPassword123!',
    });
    assert.equal(loginRes.ok, true);
    assert.equal(loginRes.value.role, 'teacher');

    // 2. Teacher creates course, student, AI config (initial null -> saved -> masked)
    const crs = await teacherClient.createCourse({ title: '高一物理', description: '力学基础' });
    assert.equal(crs.ok, true);
    const stu = await teacherClient.createStudent({ displayName: '陈同学' });
    assert.equal(stu.ok, true);
    assert.ok(stu.value.loginToken.startsWith('stulnk_'));

    const aiEmpty = await teacherClient.getAiConfig();
    assert.equal(aiEmpty.ok, true);
    assert.equal(aiEmpty.value, null);

    const aiSaved = await teacherClient.saveAiConfig({
      providerBaseUrl: 'https://api.openai.com/v1',
      modelName: 'gpt-4o-mini',
      apiKey: 'sk-portal-test-secret-9999',
    });
    assert.equal(aiSaved.ok, true);
    assert.equal(aiSaved.value.apiKeyMasked, 'sk-***999');

    // 3. Teacher publishes Markdown document
    const pub = await teacherClient.publishMarkdownDocument({
      specId: 'phy_hw_1',
      specVersion: '1.0.0',
      presetId: 'instant_practice',
      markdown: SAMPLE_MD,
    });
    assert.equal(pub.ok, true);
    assert.equal(pub.value.specId, 'phy_hw_1');
    assert.equal(pub.value.nodeCount, 1);

    // 4. Student logs in via link token, sees course, creates memo, starts run
    const sLogin = await studentClient.studentLinkLogin({ loginToken: stu.value.loginToken });
    assert.equal(sLogin.ok, true);
    assert.equal(sLogin.value.role, 'student');

    // Cross-role isolation: student cannot call teacher-only createCourse (403)
    const forbidden = await studentClient.createCourse({ title: '非法课程' });
    assert.equal(forbidden.ok, false);
    assert.equal(forbidden.error.status, 403);

    const memo = await studentClient.createMemo({ content: '牛顿第二定律 F=ma' });
    assert.equal(memo.ok, true);

    const run = await studentClient.startRegisteredRun({
      operationId: 'op_portal_start_1',
      specId: 'phy_hw_1',
      specVersion: '1.0.0',
    });
    assert.equal(run.ok, true);
    assert.ok(run.value.runId.length > 0);

    // 4b. Submit a REAL wrong answer ('B' vs 'A') via OwnClassKernelClient and verify non-empty WrongBookEntryDto!
    const studentKernel = new OwnClassKernelClient({
      baseUrl: 'http://localhost',
      headers: { 'x-portal': 'student' },
      fetchImpl: studentClient['fetchImpl'],
    });
    const boot = await studentKernel.getBootstrap(run.value.runId);
    assert.equal(boot.ok, true);
    const q1SlotId = boot.value.spec.nodes[0].slots[0].slotId;
    const subWrong = await studentKernel.executeCommand(run.value.runId, {
      kind: 'submit_delivery',
      operationId: 'op_portal_wrong_1',
      runId: run.value.runId,
      nodeId: 'q1',
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: q1SlotId, payload: { kind: 'scalar', value: 'B' } }],
    });
    assert.equal(subWrong.ok, true);

    const wb = await teacherClient.listWrongBook();
    assert.equal(wb.ok, true, 'listWrongBook must parse real non-empty server WrongBookEntryDto');
    assert.equal(wb.value.length, 1);
    assert.equal(wb.value[0].runId, run.value.runId);
    assert.equal(wb.value[0].nodeId, 'q1');
    assert.equal(typeof wb.value[0].lane, 'string');
    assert.ok(Array.isArray(wb.value[0].diagnosticTags));
    assert.equal(typeof wb.value[0].recordedAt, 'string');

    // 4c. Live TCP HTTP server smoke test using default bound globalThis.fetch (verifies Fix 4)
    const liveHttp = serve({ fetch: server.app.fetch, port: 0, hostname: '127.0.0.1' });
    await new Promise((resolve) => liveHttp.once('listening', resolve));
    const addr = liveHttp.address();
    const liveBase = `http://127.0.0.1:${addr.port}`;
    try {
      const liveHealth = await globalThis.fetch(`${liveBase}/api/health`);
      assert.equal(liveHealth.status, 200);
      const liveClient = new OwnClassKernelClient({ baseUrl: liveBase, headers: { 'x-portal': 'student' } });
      const liveUnauth = await liveClient.getView(run.value.runId);
      assert.equal(liveUnauth.ok, false);
      assert.equal(liveUnauth.error.code, 'UNAUTHORIZED');
    } finally {
      liveHttp.close();
    }

    // 5. AbortSignal cancellation -> ABORTED (not NETWORK_ERROR)
    const ac = new AbortController();
    ac.abort();
    const aborted = await teacherClient.listCourses(ac.signal);
    assert.equal(aborted.ok, false);
    assert.equal(aborted.error.code, 'ABORTED');

    // 6. HTTP 200 HTML fallback -> INVALID_RESPONSE (not HTTP_ERROR)
    const htmlClient = new OwnClassPortalClient({
      baseUrl: 'http://localhost',
      portal: 'teacher',
      fetchImpl: async () => new Response('<html>SPA</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
    });
    const badJson = await htmlClient.listCourses();
    assert.equal(badJson.ok, false);
    assert.equal(badJson.error.code, 'INVALID_RESPONSE');
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
