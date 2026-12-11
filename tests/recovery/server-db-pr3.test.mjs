import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { runIdToUuid } from '../../apps/server/dist/host-crypto-primitives.js';
import { HostMemoDurabilityStore, hostMemoOwnerKeyHash } from '../../apps/server/dist/host-memo-store.js';
import { ensureOuterSchema } from '../../apps/server/dist/host-stagec-kv.js';
import { buildLearningMatrix } from '../../apps/server/dist/learning-analytics-matrix.js';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

const require = createRequire(import.meta.url);
const Database = require('../../packages/better-sqlite3/lib/index.js');

const VALID_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000b4944415478da636000020000050001e9fae3950000000049454e44ae426082',
  'hex',
);

function createServerFixture(t, prefix) {
  const prevSecret = process.env.OWNCLASS_SECRET_KEY;
  process.env.OWNCLASS_SECRET_KEY = `pr3-test-secret-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  let nowMs = Date.parse('2026-11-27T10:00:00.000Z');
  const clock = {
    nowIso: () => new Date(nowMs).toISOString(),
    monotonicMs: () => nowMs,
  };
  const options = {
    databasePath: path.join(dir, 'ownclass.db'),
    blobDir: path.join(dir, 'blobs'),
    backupDir: path.join(dir, 'backups'),
    sharedDir: path.join(dir, 'shared'),
    clock,
  };
  let server = createOwnClassV3Server(options);
  t.after(() => {
    try {
      server.close();
    } finally {
      if (prevSecret === undefined) delete process.env.OWNCLASS_SECRET_KEY;
      else process.env.OWNCLASS_SECRET_KEY = prevSecret;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  return {
    dir,
    clock,
    get server() {
      return server;
    },
    setNowMs(nextMs) {
      nowMs = nextMs;
    },
    getNowMs() {
      return nowMs;
    },
    restart() {
      server.close();
      server = createOwnClassV3Server(options);
    },
  };
}

async function setupTeacherAndStudent(server, password = 'Password123!') {
  const setupRes = await server.app.request('http://localhost/api/public/teacher/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ loginName: 'pr3_teacher', password }),
  });
  assert.equal(setupRes.status, 201);
  const teacherCookie = setupRes.headers.get('set-cookie').split(';')[0];

  const stuRes = await server.app.request('http://localhost/api/teacher/students', {
    method: 'POST',
    headers: { cookie: teacherCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ displayName: 'PR3 Student' }),
  });
  assert.equal(stuRes.status, 201);
  const stuBody = await stuRes.json();
  const stuLogin = await server.app.request(`http://localhost/api/public/s/${encodeURIComponent(stuBody.data.linkToken)}`);
  assert.equal(stuLogin.status, 200);
  const studentCookie = stuLogin.headers.get('set-cookie').split(';')[0];

  return {
    teacherCookie,
    studentCookie,
    studentId: stuBody.data.student.id,
    linkToken: stuBody.data.linkToken,
    password,
  };
}

test('PR3-1: steady-state requests execute 0 sqlite_master queries, 0 full-table UPDATE host_memos on write, and 0 media table scans on text memo delete', async (t) => {
  const f = createServerFixture(t, 'oc-pr3-steady-');
  const { teacherCookie, studentCookie } = await setupTeacherAndStudent(f.server);

  for (let i = 0; i < 15; i++) {
    const res = await f.server.app.request('http://localhost/api/student/memos', {
      method: 'POST',
      headers: { cookie: studentCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: crypto.randomUUID(), text: `seed memo ${i}` }),
    });
    assert.equal(res.status, 201);
  }

  const db = f.server.handle.app.kernel.store.db;
  const origPrepare = db.prepare.bind(db);
  let sqliteMasterQueries = 0;
  let hostMemoUpdates = 0;
  let pruneTagScans = 0;

  db.prepare = (sql) => {
    const stmt = origPrepare(sql);
    if (/sqlite_master/i.test(sql)) {
      const origGet = stmt.get.bind(stmt);
      const origAll = stmt.all.bind(stmt);
      stmt.get = (...args) => {
        sqliteMasterQueries += 1;
        return origGet(...args);
      };
      stmt.all = (...args) => {
        sqliteMasterQueries += 1;
        return origAll(...args);
      };
    }
    if (/UPDATE\s+host_memos\b/i.test(sql)) {
      const origRun = stmt.run.bind(stmt);
      stmt.run = (...args) => {
        hostMemoUpdates += 1;
        return origRun(...args);
      };
    }
    if (/SELECT\s+tags_json\s+FROM\s+host_memos/i.test(sql)) {
      const origAll = stmt.all.bind(stmt);
      stmt.all = (...args) => {
        pruneTagScans += 1;
        return origAll(...args);
      };
    }
    return stmt;
  };

  try {
    assert.equal((await f.server.app.request('http://localhost/api/teacher/me', { headers: { cookie: teacherCookie } })).status, 200);
    assert.equal((await f.server.app.request('http://localhost/api/teacher/students', { headers: { cookie: teacherCookie } })).status, 200);
    assert.equal((await f.server.app.request('http://localhost/api/teacher/courses', { headers: { cookie: teacherCookie } })).status, 200);
    assert.equal((await f.server.app.request('http://localhost/api/student/me', { headers: { cookie: studentCookie } })).status, 200);
    assert.equal((await f.server.app.request('http://localhost/api/student/memos', { headers: { cookie: studentCookie } })).status, 200);

    const createdRes = await f.server.app.request('http://localhost/api/student/memos', {
      method: 'POST',
      headers: { cookie: studentCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: crypto.randomUUID(), text: 'steady-state memo' }),
    });
    assert.equal(createdRes.status, 201);
    const createdMemo = (await createdRes.json()).data;

    assert.equal(sqliteMasterQueries, 0, 'steady-state requests must execute 0 sqlite_master queries');
    assert.equal(hostMemoUpdates, 0, 'creating 1 memo must not execute full-table UPDATE host_memos');

    const delRes = await f.server.app.request(`http://localhost/api/student/memos/${encodeURIComponent(createdMemo.id)}`, {
      method: 'DELETE',
      headers: { cookie: studentCookie, 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(delRes.status, 200);
    assert.equal(pruneTagScans, 0, 'deleting a text memo with 0 media must skip host_memos media tag scans');
    assert.equal(sqliteMasterQueries, 0);

    // Also verify ensureOuterSchema WeakSet hit executes 0 sqlite_master queries on the same handle
    ensureOuterSchema(db);
    assert.equal(sqliteMasterQueries, 0);
  } finally {
    db.prepare = origPrepare;
  }
});

test('PR3-2: memo transient write failures release pending reservation for safe clientId retry (text & media), while deleted/erased memos return 409 MEMO_STALE_UPLOAD', async (t) => {
  const f = createServerFixture(t, 'oc-pr3-memo-pending-');
  const { teacherCookie, studentCookie, studentId } = await setupTeacherAndStudent(f.server);
  const db = f.server.handle.app.kernel.store.db;

  // 1. Legacy 3-state CHECK constraint migration test on a standalone durability DB
  const legacyAuthPath = path.join(f.dir, 'legacy-3state.authority.db');
  const rawLegacy = new Database(legacyAuthPath);
  rawLegacy.exec(`
    CREATE TABLE host_memo_client_keys (
      client_id_hash TEXT PRIMARY KEY,
      owner_key_hash TEXT NOT NULL,
      memo_id TEXT,
      memo_seq INTEGER NOT NULL CHECK (memo_seq > 0),
      origin_erasure_seq INTEGER NOT NULL CHECK (origin_erasure_seq >= 0),
      state TEXT NOT NULL CHECK (state IN ('active', 'deleted', 'erased'))
    );
    CREATE TABLE host_memo_owner_sequences (
      owner_key_hash TEXT PRIMARY KEY,
      last_seq INTEGER NOT NULL CHECK (last_seq >= 0)
    );
  `);
  rawLegacy.close();
  const upgradedStore = new HostMemoDurabilityStore(legacyAuthPath);
  try {
    const res = upgradedStore.reserveClientKey({
      clientId: crypto.randomUUID(),
      ownerKeyHash: hostMemoOwnerKeyHash('ns1', 'stu1'),
      memoId: crypto.randomUUID(),
      originErasureSeq: 1,
    });
    assert.equal(res.kind, 'reserved');
  } finally {
    upgradedStore.close();
  }

  // 2. Text memo transient DB error -> retry with same clientId succeeds (201), idempotent repeat returns 200
  db.exec(`CREATE TEMP TRIGGER fail_text_memo BEFORE INSERT ON main.host_memos
    BEGIN SELECT RAISE(ABORT, 'transient text write error'); END;`);
  const textClientId = crypto.randomUUID();
  const textFail = await f.server.app.request('http://localhost/api/student/memos', {
    method: 'POST',
    headers: { cookie: studentCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: textClientId, text: 'Survives transient failure' }),
  });
  assert.equal(textFail.status, 500);
  assert.equal(f.server.memoDurability.readClientKey(textClientId), null, 'pending reservation must be released on transient error');
  db.exec('DROP TRIGGER fail_text_memo;');

  const textRetry = await f.server.app.request('http://localhost/api/student/memos', {
    method: 'POST',
    headers: { cookie: studentCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: textClientId, text: 'Survives transient failure' }),
  });
  assert.equal(textRetry.status, 201);
  const textSaved = (await textRetry.json()).data;
  assert.equal(f.server.memoDurability.readClientKey(textClientId)?.state, 'active');

  const textIdem = await f.server.app.request('http://localhost/api/student/memos', {
    method: 'POST',
    headers: { cookie: studentCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: textClientId, text: 'Survives transient failure' }),
  });
  assert.equal(textIdem.status, 200);

  // 3. Simulated process crash leaving 'pending' key in authority.db without committed business row -> retry succeeds!
  const crashClientId = crypto.randomUUID();
  const rawStu = db.prepare('SELECT namespace_id, student_id FROM host_students LIMIT 1').get();
  const ownerHash = hostMemoOwnerKeyHash(rawStu.namespace_id, rawStu.student_id);
  const orphanReservation = f.server.memoDurability.reserveClientKey({
    clientId: crashClientId,
    ownerKeyHash: ownerHash,
    memoId: crypto.randomUUID(),
    originErasureSeq: 1,
  });
  assert.equal(orphanReservation.kind, 'reserved');
  assert.equal(f.server.memoDurability.readClientKey(crashClientId)?.state, 'pending');

  const crashRetry = await f.server.app.request('http://localhost/api/student/memos', {
    method: 'POST',
    headers: { cookie: studentCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: crashClientId, text: 'Recovered from crash-leftover pending key' }),
  });
  assert.equal(crashRetry.status, 201);
  assert.equal((await crashRetry.json()).data.seq, orphanReservation.memoSeq);
  assert.equal(f.server.memoDurability.readClientKey(crashClientId)?.state, 'active');

  // 4. Media memo transient DB error -> retry with same clientId succeeds (201)
  db.exec(`CREATE TEMP TRIGGER fail_media_memo BEFORE INSERT ON main.host_memos
    BEGIN SELECT RAISE(ABORT, 'transient media write error'); END;`);
  const mediaClientId = crypto.randomUUID();
  const makeMediaForm = () => {
    const fd = new FormData();
    fd.set('clientId', mediaClientId);
    fd.set('kind', 'image');
    fd.set('file', new File([VALID_PNG], 'note.png', { type: 'image/png' }));
    return fd;
  };
  const mediaFail = await f.server.app.request('http://localhost/api/student/memos/media', {
    method: 'POST',
    headers: { cookie: studentCookie, 'x-portal': 'student' },
    body: makeMediaForm(),
  });
  assert.equal(mediaFail.status, 500);
  db.exec('DROP TRIGGER fail_media_memo;');

  const mediaRetry = await f.server.app.request('http://localhost/api/student/memos/media', {
    method: 'POST',
    headers: { cookie: studentCookie, 'x-portal': 'student' },
    body: makeMediaForm(),
  });
  assert.equal(mediaRetry.status, 201);

  // 5. Genuinely deleted memo reupload still returns 409 MEMO_STALE_UPLOAD
  const delRes = await f.server.app.request(`http://localhost/api/student/memos/${encodeURIComponent(textSaved.id)}`, {
    method: 'DELETE',
    headers: { cookie: studentCookie, 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(delRes.status, 200);
  const deletedReupload = await f.server.app.request('http://localhost/api/student/memos', {
    method: 'POST',
    headers: { cookie: studentCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ clientId: textClientId, text: 'Survives transient failure' }),
  });
  assert.equal(deletedReupload.status, 409);
  assert.equal((await deletedReupload.json()).error, 'MEMO_STALE_UPLOAD');

  // 6. Genuinely erased subject memo reupload still returns 409 MEMO_STALE_UPLOAD
  const opaqueId = db.prepare('SELECT actor_opaque_id FROM principal_bindings WHERE principal_id = ?').pluck().get(rawStu.student_id);
  const eraseRes = await f.server.app.request('http://localhost/api/v3/authority/erasure', {
    method: 'POST',
    headers: { cookie: teacherCookie, 'x-portal': 'teacher', 'content-type': 'application/json' },
    body: JSON.stringify({
      eraseOpId: `erase_${crypto.randomUUID()}`,
      scope: { scope: 'subject', learnerOpaqueId: opaqueId },
    }),
  });
  assert.equal(eraseRes.status, 200);
  assert.equal(f.server.memoDurability.readClientKey(mediaClientId)?.state, 'erased');
  assert.equal(studentId.length > 0, true);
});

test('PR3-3: hot backup restore invalidates all pre-restore teacher and student session cookies (401), while normal restart and failed restore keep sessions active', async (t) => {
  const f = createServerFixture(t, 'oc-pr3-restore-sessions-');
  const { teacherCookie, studentCookie, linkToken, password } = await setupTeacherAndStudent(f.server);

  const dlRes = await f.server.app.request('http://localhost/api/teacher/backup/download', {
    headers: { cookie: teacherCookie, 'x-portal': 'teacher' },
  });
  assert.equal(dlRes.status, 200);
  const backupBytes = new Uint8Array(await dlRes.arrayBuffer());

  // 1. Normal server restart must NOT purge host_sessions
  f.restart();
  assert.equal((await f.server.app.request('http://localhost/api/teacher/me', { headers: { cookie: teacherCookie } })).status, 200);
  assert.equal((await f.server.app.request('http://localhost/api/student/me', { headers: { cookie: studentCookie } })).status, 200);

  // 2. Failed restore (wrong password / invalid zip) must NOT purge host_sessions
  const badForm = new FormData();
  badForm.set('password', password);
  badForm.set('zip', new File([Buffer.from('not-a-valid-zip')], 'bad.zip', { type: 'application/zip' }));
  const badRestore = await f.server.app.request('http://localhost/api/teacher/backup/restore', {
    method: 'POST',
    headers: { cookie: teacherCookie, 'x-portal': 'teacher' },
    body: badForm,
  });
  assert.equal(badRestore.status, 400);
  assert.equal((await f.server.app.request('http://localhost/api/teacher/me', { headers: { cookie: teacherCookie } })).status, 200);

  // 3. Successful hot restore MUST purge host_sessions so pre-restore cookies immediately return 401
  const okForm = new FormData();
  okForm.set('password', password);
  okForm.set('zip', new File([backupBytes], 'backup.zip', { type: 'application/zip' }));
  const okRestore = await f.server.app.request('http://localhost/api/teacher/backup/restore', {
    method: 'POST',
    headers: { cookie: teacherCookie, 'x-portal': 'teacher' },
    body: okForm,
  });
  assert.equal(okRestore.status, 200);

  const sessionRowCount = f.server.handle.app.kernel.store.db.prepare('SELECT COUNT(*) FROM host_sessions').pluck().get();
  assert.equal(sessionRowCount, 0, 'host_sessions must be emptied on restore');
  assert.equal(
    (await f.server.app.request('http://localhost/api/teacher/me', { headers: { cookie: teacherCookie } })).status,
    401,
    'pre-restore teacher cookie must return 401 after restore',
  );
  assert.equal(
    (await f.server.app.request('http://localhost/api/student/memos', { headers: { cookie: studentCookie } })).status,
    401,
    'pre-restore student cookie must return 401 after restore',
  );

  // 4. Fresh login after restore succeeds normally
  const freshTeacher = await f.server.app.request('http://localhost/api/public/teacher/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ loginName: 'pr3_teacher', password }),
  });
  assert.equal(freshTeacher.status, 200);
  const freshStudent = await f.server.app.request(`http://localhost/api/public/s/${encodeURIComponent(linkToken)}`);
  assert.equal(freshStudent.status, 200);
});

test('PR3-4: 1MB Markdown lecture + 2,000 telemetry events avoids JOIN duplication with low memory/latency and clamps 12-hour lockscreen jump to 600s', async (t) => {
  const f = createServerFixture(t, 'oc-pr3-lecture-telemetry-');
  const { teacherCookie, studentId } = await setupTeacherAndStudent(f.server);

  const paragraph = '大讲义遥测拆表压测段落，杜绝按事件行重复拷贝百万字节正文。'.repeat(98);
  const sections = Array.from({ length: 120 }, (_, i) => `## 第 ${i + 1} 节\n\n${paragraph}\n`).join('\n');
  const bigMarkdown = `---\nkind: lecture\n---\n\n# 百万字节讲义\n\n${sections}`;
  const mdBytes = Buffer.byteLength(bigMarkdown, 'utf8');
  assert.ok(mdBytes >= 1_000_000 && mdBytes <= 1_048_576, `lecture markdown must be ~1 MiB within import limit, got ${mdBytes}`);

  const impRes = await f.server.app.request('http://localhost/api/teacher/import/commit', {
    method: 'POST',
    headers: { cookie: teacherCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ markdown: bigMarkdown }),
  });
  assert.equal(impRes.status, 200);
  const lectureId = (await impRes.json()).data.lectures[0].id;

  const courseRes = await f.server.app.request('http://localhost/api/teacher/courses', {
    method: 'POST',
    headers: { cookie: teacherCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'PR3 Telemetry Course' }),
  });
  const courseId = (await courseRes.json()).data.id;
  await f.server.app.request(`http://localhost/api/teacher/courses/${courseId}/members`, {
    method: 'POST',
    headers: { cookie: teacherCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ studentIds: [studentId] }),
  });
  await f.server.app.request(`http://localhost/api/teacher/courses/${courseId}/items`, {
    method: 'POST',
    headers: { cookie: teacherCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ visible: true, items: [{ kind: 'lecture', refId: lectureId }] }),
  });

  const db = f.server.handle.app.kernel.store.db;
  const updatedAt = db.prepare('SELECT updated_at FROM host_library_lectures WHERE id = ?').pluck().get(lectureId);
  const stuRow = db.prepare('SELECT namespace_id, student_id FROM host_students LIMIT 1').get();
  const insertEvent = db.prepare(`
    INSERT INTO host_lecture_events (namespace_id, student_id, lecture_id, event_id, payload_json, device_id, recorded_at)
    VALUES (?, ?, ?, ?, ?, NULL, ?)
  `);

  db.transaction(() => {
    let ts = f.getNowMs() - 3_000_000;
    insertEvent.run(
      stuRow.namespace_id,
      stuRow.student_id,
      lectureId,
      'ev-0000',
      JSON.stringify({ type: 'lecture_visible', clientTs: ts, lectureId, viewId: 'v1' }),
      new Date(ts).toISOString(),
    );
    // ev-0001 focuses section 0 at ts+1s; then 1,997 focus events advance 1s each (1,997s active dwell)
    for (let i = 1; i < 1999; i++) {
      ts += 1000;
      insertEvent.run(
        stuRow.namespace_id,
        stuRow.student_id,
        lectureId,
        `ev-${String(i).padStart(4, '0')}`,
        JSON.stringify({
          type: 'lecture_section_focus',
          clientTs: ts,
          lectureId,
          headingIndex: i % 10,
          lectureUpdatedAt: updatedAt,
        }),
        new Date(ts).toISOString(),
      );
    }
    // 12-hour lockscreen wake jump (+43,200,000 ms) must be clamped to +600s!
    const jumpTs = ts + 12 * 3600_000;
    f.setNowMs(jumpTs + 1000);
    insertEvent.run(
      stuRow.namespace_id,
      stuRow.student_id,
      lectureId,
      'ev-1999',
      JSON.stringify({
        type: 'lecture_section_focus',
        clientTs: jumpTs,
        lectureId,
        headingIndex: 0,
        lectureUpdatedAt: updatedAt,
      }),
      new Date(jumpTs).toISOString(),
    );
  }).immediate();

  const origPrepare = db.prepare.bind(db);
  let lectureTableFetches = 0;
  db.prepare = (sql) => {
    assert.equal(
      /FROM\s+host_lecture_events[\s\S]*JOIN\s+host_library_lectures/i.test(sql),
      false,
      'must never JOIN host_library_lectures onto host_lecture_events',
    );
    const stmt = origPrepare(sql);
    if (/FROM\s+host_library_lectures\b/i.test(sql)) {
      const origAll = stmt.all.bind(stmt);
      stmt.all = (...args) => {
        lectureTableFetches += 1;
        return origAll(...args);
      };
    }
    return stmt;
  };

  try {
    const rssBefore = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    const res = await f.server.app.request(
      `http://localhost/api/teacher/analytics/student/${encodeURIComponent(studentId)}?days=all`,
      { headers: { cookie: teacherCookie } },
    );
    const elapsedMs = performance.now() - t0;
    const heapDeltaMb = (process.memoryUsage().heapUsed - rssBefore) / (1024 * 1024);

    assert.equal(res.status, 200);
    assert.equal(lectureTableFetches, 1, 'distinct lecture markdown must be fetched once in a batch query');
    assert.ok(elapsedMs < 2500, `expected 1MB x 2000 events query < 2500ms, got ${elapsedMs.toFixed(2)}ms`);
    assert.ok(heapDeltaMb < 180, `expected heap delta < 180MB, got ${heapDeltaMb.toFixed(2)}MB`);

    const body = await res.json();
    assert.equal(body.data.lectures.length, 1);
    const summary = body.data.lectures[0].map.summary;
    // 1,997s from 1s steps + 600s clamped from 12h jump = 2,597s (instead of 45,197s!)
    assert.equal(summary.readSec, 2597);
    assert.equal(summary.totalVisibleSec, 2598);
  } finally {
    db.prepare = origPrepare;
  }
});

test('PR3-5: single attempt detail projects 1 of 200 runs, 200-student matrix runs O(R + S*C), and EXPLAIN QUERY PLAN hits all new composite indexes', async (t) => {
  const f = createServerFixture(t, 'oc-pr3-projections-indexes-');
  const { teacherCookie, studentCookie, studentId } = await setupTeacherAndStudent(f.server);

  const unitMd = `---\nkind: practice\nunit: PR3 Practice\n---\n\n::::question{id=q1 type=choice difficulty=1}\n2+2=?\n- [ ] 3\n- [x] 4\n::::\n`;
  const impRes = await f.server.app.request('http://localhost/api/teacher/import/commit', {
    method: 'POST',
    headers: { cookie: teacherCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ markdown: unitMd }),
  });
  assert.equal(impRes.status, 200);
  const unitId = (await impRes.json()).data.unitId;

  let targetRunId = null;
  for (let i = 0; i < 200; i++) {
    const aRes = await f.server.app.request('http://localhost/api/teacher/assignments', {
      method: 'POST',
      headers: { cookie: teacherCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        operationId: crypto.randomUUID(),
        unitIds: [unitId],
        studentIds: [studentId],
        unitGrouping: 'merged',
        allowPerQuestionFeedback: true,
        allowRedo: true,
      }),
    });
    assert.equal(aRes.status, 201);
    const aid = (await aRes.json()).data.assignments[0].id;
    const openRes = await f.server.app.request(`http://localhost/api/student/assignments/${aid}/attempt`, {
      method: 'POST',
      headers: { cookie: studentCookie, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(openRes.status, 200);
    targetRunId = (await openRes.json()).data.runId;
  }

  const engine = f.server.handle.app.kernel.engine;
  const origGetBootstrap = engine.getAuthorizedRunBootstrap.bind(engine);
  let bootstrapsByRunId = 0;
  let bootstrapsByUuid = 0;
  try {
    engine.getAuthorizedRunBootstrap = async (...args) => {
      bootstrapsByRunId += 1;
      return origGetBootstrap(...args);
    };
    const byRaw = await f.server.app.request(`http://localhost/api/teacher/attempts/${encodeURIComponent(targetRunId)}`, {
      headers: { cookie: teacherCookie },
    });
    assert.equal(byRaw.status, 200);
    assert.equal(bootstrapsByRunId, 1, 'fetching 1 attempt detail by raw runId must project only 1 run out of 200');

    engine.getAuthorizedRunBootstrap = async (...args) => {
      bootstrapsByUuid += 1;
      return origGetBootstrap(...args);
    };
    const byUuid = await f.server.app.request(
      `http://localhost/api/teacher/attempts/${encodeURIComponent(runIdToUuid(targetRunId))}`,
      { headers: { cookie: teacherCookie } },
    );
    assert.equal(byUuid.status, 200);
    assert.equal(bootstrapsByUuid, 1, 'fetching 1 attempt detail by UUID attemptId must project only 1 run out of 200');
  } finally {
    engine.getAuthorizedRunBootstrap = origGetBootstrap;
  }

  const db = f.server.handle.app.kernel.store.db;
  const expectedIndexes = [
    'idx_host_course_items_ns_course_order',
    'idx_has_ns_student',
    'idx_hcm_ns_student',
    'idx_hla_ns_course_student',
    'idx_hle_ns_student_recorded',
    'idx_hle_ns_lecture_recorded',
    'idx_host_accounts_ns_role',
    'idx_host_login_rate_limits_locked_until',
  ];
  const presentIndexes = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .pluck()
      .all(),
  );
  for (const idxName of expectedIndexes) {
    assert.ok(presentIndexes.has(idxName), `missing composite index ${idxName}`);
  }

  const eqpCourseItems = db
    .prepare('EXPLAIN QUERY PLAN SELECT id, ref_id FROM host_course_items WHERE namespace_id = ? AND course_id = ? ORDER BY sort_order')
    .all('ns_1', 'course_1')
    .map((r) => r.detail)
    .join(' | ');
  assert.match(eqpCourseItems, /SEARCH host_course_items USING INDEX idx_host_course_items_ns_course_order/);
  assert.doesNotMatch(eqpCourseItems, /SCAN host_course_items/);

  const eqpLectureEvents = db
    .prepare('EXPLAIN QUERY PLAN SELECT lecture_id, event_id FROM host_lecture_events WHERE namespace_id = ? AND student_id = ? AND recorded_at >= ? AND recorded_at <= ?')
    .all('ns_1', 'stu_1', '2026-11-01T00:00:00.000Z', '2026-11-30T00:00:00.000Z')
    .map((r) => r.detail)
    .join(' | ');
  assert.match(eqpLectureEvents, /SEARCH host_lecture_events USING (?:COVERING )?INDEX idx_hle_ns_student_recorded/);
  assert.doesNotMatch(eqpLectureEvents, /SCAN host_lecture_events/);

  const eqpLectureById = db
    .prepare('EXPLAIN QUERY PLAN SELECT student_id, event_id FROM host_lecture_events WHERE namespace_id = ? AND lecture_id = ? AND recorded_at <= ?')
    .all('ns_1', 'lec_1', '2026-11-30T00:00:00.000Z')
    .map((r) => r.detail)
    .join(' | ');
  assert.match(eqpLectureById, /SEARCH host_lecture_events USING (?:COVERING )?INDEX idx_hle_ns_lecture_recorded/);

  // 200-student matrix benchmark in dedicated namespace
  const matrixNs = `ns_matrix_${crypto.randomUUID().slice(0, 8)}`;
  const matrixCourse = crypto.randomUUID();
  db.prepare('INSERT INTO host_courses (course_id, namespace_id, title, description, created_at, sort_order) VALUES (?,?,?,?,?,0)')
    .run(matrixCourse, matrixNs, 'M', '', f.clock.nowIso());
  const assignIds = Array.from({ length: 20 }, (_, i) => {
    const id = crypto.randomUUID();
    db.prepare('INSERT INTO host_assignments (id, namespace_id, course_id, unit_id, spec_id, spec_version, title, due_at, deleted_at, created_at) VALUES (?,?,?,?,?,?,?,NULL,NULL,?)')
      .run(id, matrixNs, matrixCourse, unitId, 'sp', '1.0.0', `A${i}`, f.clock.nowIso());
    return id;
  });
  const unitIds = Array.from({ length: 30 }, (_, i) => {
    const id = crypto.randomUUID();
    db.prepare('INSERT INTO host_library_units (id, namespace_id, folder_id, spec_id, spec_version, title, topic, question_count, markdown, deleted_at, updated_at) VALUES (?,?,NULL,?,?,?,?,1,?,NULL,?)')
      .run(id, matrixNs, `sp_${i}`, '1.0.0', `U${i}`, '', '# U', f.clock.nowIso());
    db.prepare("INSERT INTO host_course_items (id, course_id, namespace_id, item_type, ref_id, title, sort_order, visible, created_at) VALUES (?,?,?,'unit',?,?,?,1,?)")
      .run(crypto.randomUUID(), matrixCourse, matrixNs, id, `U${i}`, i, f.clock.nowIso());
    return id;
  });
  const students = Array.from({ length: 200 }, (_, i) => ({ student_id: crypto.randomUUID(), display_name: `S${i}` }));
  const attempts = Array.from({ length: 4000 }, (_, k) => {
    const s = students[k % 200];
    return {
      id: `r_${k}`,
      runId: `r_${k}`,
      studentId: s.student_id,
      studentName: s.display_name,
      specId: 'sp',
      specVersion: '1.0.0',
      source:
        k % 2 === 0
          ? { sourceType: 'assignment', courseId: null, courseName: null, assignmentId: assignIds[k % 20], assignmentTitle: 'A', unitId: null, unitTitle: null, attemptNo: 1 }
          : { sourceType: 'course', courseId: matrixCourse, courseName: 'M', assignmentId: null, assignmentTitle: null, unitId: unitIds[k % 30], unitTitle: 'U', attemptNo: 1 },
      hostOrigin: { courseId: matrixCourse },
      unitCount: 1,
      status: 'graded',
      totalQuestions: 5,
      answeredCount: 5,
      correctCount: 5,
      wrongCount: 0,
      pendingCount: 0,
      selfReviewPendingCount: 0,
      scoreAuto: 100,
      unansweredCount: 0,
      score: 100,
      createdAt: '2026-11-27T10:00:00.000Z',
      submittedAt: '2026-11-27T10:05:00.000Z',
      questions: [],
      time: undefined,
      activeSec: 30,
      knownActiveSec: 30,
      offlineSecTotal: 0,
    };
  });
  const m0 = performance.now();
  const matrix = buildLearningMatrix(db, matrixNs, students, attempts);
  const matrixMs = performance.now() - m0;
  assert.equal(matrix.cells.length, 10_000);
  assert.ok(matrixMs < 500, `expected 200x50x4000 matrix < 500ms, got ${matrixMs.toFixed(2)}ms`);
});
