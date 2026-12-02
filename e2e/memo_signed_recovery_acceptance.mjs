import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoListDataSchema, memoSchema } from '@tutor/contract';
import { z } from 'zod';
import { createOwnClassV3Server } from '../apps/server/dist/v3-app.js';

process.env.OWNCLASS_SECRET_KEY = 'synthetic-signed-memo-recovery-test-only-key';
const dir = mkdtempSync(join(tmpdir(), 'ownclass-signed-memo-'));
const options = {
  databasePath: join(dir, 'ownclass.db'),
  blobDir: join(dir, 'blobs'),
  backupDir: join(dir, 'backups'),
};
let server = createOwnClassV3Server(options);
const cookie = response => {
  const value = response.headers.get('set-cookie');
  assert.ok(value);
  return value.split(';')[0];
};
const request = (url, auth = '', data, method = data === undefined ? 'GET' : 'POST') =>
  server.app.request('http://localhost' + url, {
    method,
    headers: { cookie: auth, 'content-type': 'application/json', 'x-portal': auth.includes('student') ? 'student' : 'teacher' },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
const expectStatus = async (response, status) => {
  assert.equal(response.status, status, await response.clone().text());
  return response;
};

try {
  const setup = await expectStatus(await request('/api/public/teacher/setup', '', {
    loginName: 'signed-memo-operator', password: 'Synthetic-only-123!',
  }), 201);
  const teacher = cookie(setup);
  const studentResponse = await expectStatus(await request('/api/teacher/students', teacher, {
    displayName: 'Synthetic recovery student',
    loginName: 'signed_memo_student', password: 'Synthetic-student-123!',
  }), 201);
  const studentData = z.object({ ok: z.literal(true), data: z.object({ linkToken: z.string().min(1) }) })
    .parse(await studentResponse.json()).data;
  const login = await expectStatus(await request(
    `/api/public/s/${encodeURIComponent(studentData.linkToken)}`,
  ), 200);
  const student = cookie(login);
  const input = {
    clientId: randomUUID(), text: 'Deleted formal memo',
    recordedAt: '2026-11-27T10:00:00.000Z', anchor: { kind: 'none' }, device: 'desktop',
  };
  const formal = await expectStatus(await request('/api/student/memos', student, input), 201);
  const createdMemo = memoSchema.parse((await formal.json()).data);
  assert.equal(createdMemo.seq, 1);
  await expectStatus(await request('/api/memos', student, {
    content: 'Deleted native memo', tags: ['test'],
  }), 201);
  const list = async () => {
    const response = await expectStatus(await request('/api/student/memos', student), 200);
    return memoListDataSchema.parse((await response.json()).data).memos;
  };
  const originals = await list();
  assert.equal(originals.length, 2);
  const download = await expectStatus(await request('/api/teacher/backup/download', teacher), 200);
  assert.match(download.headers.get('content-type'), /application\/zip/);
  const zip = new Uint8Array(await download.arrayBuffer());
  for (const memo of originals) {
    await expectStatus(await request(`/api/student/memos/${memo.id}`, student, undefined, 'DELETE'), 200);
  }
  assert.deepEqual(await list(), []);
  const form = new FormData();
  form.set('password', 'Synthetic-only-123!');
  form.set('zip', new File([zip], 'backup.zip', { type: 'application/zip' }));
  await expectStatus(await server.app.request('http://localhost/api/teacher/backup/restore', {
    method: 'POST', headers: { cookie: teacher, 'x-portal': 'teacher' }, body: form,
  }), 200);
  assert.deepEqual(await list(), []);
  server.close();
  server = createOwnClassV3Server(options);
  assert.deepEqual(await list(), []);
  const retry = await expectStatus(await request('/api/student/memos', student, input), 409);
  assert.equal((await retry.json()).error, 'MEMO_STALE_UPLOAD');
  const freshResponse = await expectStatus(await request('/api/student/memos', student, {
    ...input, clientId: randomUUID(), text: 'Fresh memo after signed restore',
  }), 201);
  const fresh = memoSchema.parse((await freshResponse.json()).data);
  assert.equal(fresh.seq, 3);
  const result = {
    scope: 'In-process real HTTP handlers and signed four-store ZIP; temporary databases only; no listening server or browser workflow.',
    formalAndNativeDeletionSurviveSignedRestore: true,
    deletionSurvivesRestart: true,
    staleUploadStatus: retry.status,
    nextSequence: fresh.seq,
  };
  writeFileSync('reports/portal-retest/signed-memo-recovery.json', JSON.stringify(result, null, 2) + '\n');
  process.stdout.write(JSON.stringify(result) + '\n');
} finally {
  server.close();
  rmSync(dir, { recursive: true, force: true });
}
