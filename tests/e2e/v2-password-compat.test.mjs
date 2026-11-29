import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

function makeV2ScryptHash(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('hex')}$${key.toString('hex')}`;
}

test('migrated v2 scrypt$N$r$p$salt$hash passwords authenticate on teacher and student login routes', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-pw-compat-'));
  const server = createOwnClassV3Server({
    databasePath: path.join(dir, 'ownclass.db'),
    blobDir: path.join(dir, 'blobs'),
    backupDir: path.join(dir, 'backups'),
  });
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const db = server.handle.app.kernel.store.db;
  const now = new Date().toISOString();
  const teacherId = crypto.randomUUID();
  const ns = `ns_${teacherId.replace(/-/g, '').slice(0, 16)}`;
  const studentId = crypto.randomUUID();

  db.prepare(
    `INSERT INTO host_accounts (account_id, namespace_id, role, username, password_salt, password_hash, display_name, created_at)
     VALUES (?, ?, 'teacher', ?, '', ?, ?, ?)`,
  ).run(teacherId, ns, 'migrated_teacher', makeV2ScryptHash('LegacyV2TeacherPass!'), 'migrated_teacher', now);

  db.prepare(
    `INSERT INTO host_students (student_id, namespace_id, display_name, login_token_hash, login_token_expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(studentId, ns, 'Migrated Student', crypto.createHash('sha256').update('tok').digest('hex'), '2099-01-01T00:00:00.000Z', now);

  db.prepare(
    `INSERT INTO host_student_passwords (student_id, namespace_id, login_name, password_salt, password_hash, updated_at)
     VALUES (?, ?, ?, '', ?, ?)`,
  ).run(studentId, ns, 'migrated_student', makeV2ScryptHash('LegacyV2StudentPass!'), now);

  db.prepare(
    `INSERT INTO host_kv_prefs (namespace_id, scope_id, pref_key, value_json, updated_at)
     VALUES (?, ?, 'student_meta', ?, ?)`,
  ).run(ns, studentId, JSON.stringify({ loginName: 'migrated_student', linkEnabled: true, passwordEnabled: true, archived: false }), now);

  // Teacher login with v2 password hash succeeds; wrong password fails
  const tOk = await server.app.request('http://localhost/api/public/teacher/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ loginName: 'migrated_teacher', password: 'LegacyV2TeacherPass!' }),
  });
  assert.equal(tOk.status, 200);

  const tBad = await server.app.request('http://localhost/api/public/teacher/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ loginName: 'migrated_teacher', password: 'WrongPassword!' }),
  });
  assert.equal(tBad.status, 401);

  // Student password login with v2 password hash succeeds; wrong password fails
  const sOk = await server.app.request('http://localhost/api/public/student/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ loginName: 'migrated_student', password: 'LegacyV2StudentPass!' }),
  });
  assert.equal(sOk.status, 200);

  const sBad = await server.app.request('http://localhost/api/public/student/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ loginName: 'migrated_student', password: 'WrongPassword!' }),
  });
  assert.equal(sBad.status, 401);
});
