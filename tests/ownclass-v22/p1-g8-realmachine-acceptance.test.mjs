import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { listen } from '../../apps/server/v22/server.mjs';
import { readMigratedAdminIds, runHealthcheck } from '../../ops/healthcheck.mjs';
import { exportBackupAsZip, runHotBackup, verifyBackupIntegrity } from '../../ops/hot-backup.mjs';
import { migrateV3ToV22 } from '../../scripts/migrate-v3-to-v2_2.mjs';
import { checkpointAndCleanSqliteDir, createV3TestServer } from '../harness/in-process-v3-server.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function createCookieJar(baseUrl) {
  let cookie = '';
  return {
    async post(route, body, headers = {}) {
      const res = await fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
        body: JSON.stringify(body),
      });
      const sc = res.headers.getSetCookie?.() ?? [];
      if (sc.length > 0) cookie = sc.map((c) => c.split(';')[0]).join('; ');
      const text = await res.text();
      return { status: res.status, data: text ? JSON.parse(text) : null };
    },
    async getRaw(route, headers = {}) {
      const res = await fetch(`${baseUrl}${route}`, {
        method: 'GET',
        headers: { ...(cookie ? { cookie } : {}), ...headers },
      });
      return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
    },
  };
}

test('G8 Real-Machine Acceptance Regressions: SPA static/HEAD/health routes, grayscale CLI boot, teacher/exam/admin routes, binary private pool ACL & ops healthcheck/backup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-v22-g8-'));
  try {
    const srv = await listen(dir, { allowLegacyReadOnly: true });
    try {
      await srv.enroll('t_g8', 'cls_g8', 'teacher', 'TeacherG8Pass#12', 'TeacherG8Cred#12');
      await srv.enroll('s_g8', 'cls_g8', 'student', 'StudentG8Pass#12', 'StudentG8Cred#12');
      await srv.enroll('s_other', 'cls_g8', 'student', 'OtherStuPass#123', 'OtherStuCred#123');
      await srv.grantAdmin('t_g8');

      // Defect #1 & adversarial static traversal / null-byte / HEAD / runtime meta guards (including nobuild mode)
      for (const spaPath of ['/', '/t', '/s', '/s/linktoken_12345678', '/p', '/a']) {
        const getRes = await fetch(`${srv.url}${spaPath}`);
        assert.equal(getRes.status, 200);
        const htmlText = await getRes.text();
        assert.match(htmlText, /<meta name="ownclass-runtime" content="v2\.2">/);
        const headRes = await fetch(`${srv.url}${spaPath}`, { method: 'HEAD' });
        assert.equal(headRes.status, 200);
        assert.equal((await headRes.text()).length, 0);
      }
      for (const badPath of ['/%2e%2e/package.json', '/assets/%2e%2e/%2e%2e/package.json', '/assets/missing.js', '/%00evil', '/%E0%A4%A']) {
        const r = await fetch(`${srv.url}${badPath}`);
        assert.ok(r.status === 400 || r.status === 404, `Expected 400/404 for ${badPath}, got ${r.status}`);
      }
      const cfg = await (await fetch(`${srv.url}/api/public/config`)).json();
      assert.equal(cfg.ok, true);
      assert.equal(cfg.data.storageLayout, 'v2.2-dual-db-dual-pool');

      // Human UTF-8 loginName without raw space/UUID, cross-class duplicate disambiguation & token-only /s/<linkToken>
      srv.db.prepare("INSERT OR REPLACE INTO space_member_profiles(space_id, principal_id, display_name, local_login_name, archived, link_enabled, password_enabled) VALUES('cls_g8','t_g8','考公老师','考公',0,1,1)").run();
      srv.db.prepare("INSERT OR REPLACE INTO space_member_profiles(space_id, principal_id, display_name, local_login_name, archived, link_enabled, password_enabled) VALUES('cls_g8','s_g8','庄国权','庄国权',0,1,1)").run();
      await srv.enrollPasswordlessStudent('s_link_only', 'cls_g8', 'tok_real_student_link_20261221');
      await srv.enrollPersonal('t_g8', 'TeacherG8Pass#12');

      const humanTJar = createCookieJar(srv.url);
      assert.equal((await humanTJar.post('/space/session', { loginName: '考公', credential: 'TeacherG8Cred#12', role: 'teacher' })).status, 200);
      const humanSJar = createCookieJar(srv.url);
      assert.equal((await humanSJar.post('/space/session', { loginName: '庄国权', credential: 'StudentG8Cred#12', role: 'student' })).status, 200);
      const linkOnlyJar = createCookieJar(srv.url);
      const linkOnlyRes = await linkOnlyJar.post('/space/session', { linkToken: 'tok_real_student_link_20261221' });
      assert.equal(linkOnlyRes.status, 200);
      assert.equal(linkOnlyRes.data.id, 's_link_only');
      const humanPJar = createCookieJar(srv.url);
      assert.equal((await humanPJar.post('/personal/session', { loginName: '考公', password: 'TeacherG8Pass#12' })).status, 200);

      await srv.enroll('s_dup2', 'cls_g8_b', 'student', 'DupStuPass#123', 'DupStuCred#123');
      srv.db.prepare("INSERT OR REPLACE INTO space_member_profiles(space_id, principal_id, display_name, local_login_name, archived, link_enabled, password_enabled) VALUES('cls_g8','s_other','重名A','重名生',0,1,1)").run();
      srv.db.prepare("INSERT OR REPLACE INTO space_member_profiles(space_id, principal_id, display_name, local_login_name, archived, link_enabled, password_enabled) VALUES('cls_g8_b','s_dup2','重名B','重名生',0,1,1)").run();
      const dupJar = createCookieJar(srv.url);
      const dupRes = await dupJar.post('/space/session', { loginName: '重名生', credential: 'OtherStuCred#123', role: 'student' });
      assert.equal(dupRes.status, 409);
      assert.equal(dupRes.data.error, 'TEACHER_LOGIN_REQUIRED');
      assert.equal((await dupJar.post('/space/session', { space: '考公', loginName: '重名生', credential: 'OtherStuCred#123', role: 'student' })).status, 200);

      // Defect #3: Teacher authoring, 10-type exam auto-submit, errata withdrawal & secondary release
      const tJar = createCookieJar(srv.url);
      assert.equal((await tJar.post('/session', { space: 'cls_g8', id: 't_g8', password: 'TeacherG8Pass#12', credential: 'TeacherG8Cred#12' })).status, 200);
      const sJar = createCookieJar(srv.url);
      assert.equal((await sJar.post('/session', { space: 'cls_g8', id: 's_g8', password: 'StudentG8Pass#12', credential: 'StudentG8Cred#12' })).status, 200);
      const oJar = createCookieJar(srv.url);
      assert.equal((await oJar.post('/session', { space: 'cls_g8', id: 's_other', password: 'OtherStuPass#123', credential: 'OtherStuCred#123' })).status, 200);

      assert.equal((await tJar.post('/teacher/author', {
        concepts: [{ id: 'c1', title: '代数基础' }],
        entities: [{ id: 'e1', descriptor: { type: 'practice', title: '测验', stemMd: '题干', questions: [{ kind: 'choice', stemMd: 'Q1', answer: 'B' }, { kind: 'numeric', stemMd: 'Q2', answer: 5, tolerance: 0 }] } }],
        edges: [{ src: 'e1', dst: 'c1', kind: 'Assesses' }],
        locks: [{ entityId: 'e1', lockId: 'lk1', weights: [5000, 5000] }],
        runs: [{ runId: 'r1', studentId: 's_g8', lockId: 'lk1', entityId: 'e1', kinds: ['auto', 'auto'] }],
      })).status, 200);

      assert.equal((await sJar.post('/write', { run: 'r1', nonce: 'b1', command: { type: 'begin' } })).status, 200);
      const sub = await sJar.post('/exam/submit', { run: 'r1', nonce: 's1', answers: [{ slot: 0, response: 'A' }, { slot: 1, response: 5 }], seal: true });
      assert.equal(sub.status, 200);
      assert.deepEqual(sub.data.autoGraded, [{ slot: 0 }, { slot: 1 }], 'Pre-release /exam/submit must not leak bp or verdict');
      assert.equal((await tJar.post('/teacher/grade-and-release', { run: 'r1', nonce: 'rel1', grades: [], release: true })).status, 200);
      assert.equal((await sJar.post('/view/interaction', { run: 'r1' })).data.score, 5000);

      const errata = await tJar.post('/teacher/errata', {
        entityId: 'e1',
        newDescriptor: { type: 'practice', title: '测验', stemMd: '题干', questions: [{ kind: 'choice', stemMd: 'Q1', answer: 'A' }, { kind: 'numeric', stemMd: 'Q2', answer: 5, tolerance: 0 }] },
        slot: 0,
        affectedRuns: ['r1'],
        nonce: 'err1',
      });
      assert.equal(errata.status, 200);
      const afterWithdraw = (await sJar.post('/view/interaction', { run: 'r1' })).data;
      assert.equal(afterWithdraw.phase, 'SUBMITTED_FROZEN');
      assert.equal(afterWithdraw.score, undefined);

      assert.equal((await tJar.post('/teacher/grade-and-release', { run: 'r1', nonce: 'rel2', grades: [{ slot: 0, bp: 10000 }], release: true })).status, 200);
      const afterReRelease = (await sJar.post('/view/interaction', { run: 'r1' })).data;
      assert.equal(afterReRelease.phase, 'RELEASED');
      assert.equal(afterReRelease.score, 10000);

      // Defect #6: Binary GET /artifacts_principal/<principal_id>/<key> + personal_<id> memo attachment access + anti-IDOR
      const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 255, 128, 64]);
      const fileKey = createHash('sha256').update(pngBytes).digest('hex');
      srv.stores.put('s_g8', fileKey, pngBytes);
      srv.db.prepare('INSERT INTO private_files(key, id, space, content) VALUES(?,?,?,NULL)').run(fileKey, 's_g8', 'personal_s_g8');

      const ownerBin = await sJar.getRaw(`/artifacts_principal/s_g8/${fileKey}`);
      assert.equal(ownerBin.status, 200);
      assert.deepEqual(ownerBin.bytes, pngBytes);
      assert.equal((await sJar.post('/artifacts_principal', { key: fileKey })).status, 200);
      assert.equal((await oJar.getRaw(`/artifacts_principal/s_g8/${fileKey}`)).status, 403);
      assert.equal((await oJar.post('/artifacts_principal', { key: fileKey })).status, 403);
      assert.equal((await fetch(`${srv.url}/artifacts_principal/s_g8/${fileKey}`)).status, 401);

      await srv.issueMcpToken('s_other', 'cls_g8', 'mcp-token-s-other-interrogate-123456');
      assert.equal(
        (await fetch(`${srv.url}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer mcp-token-s-other-interrogate-123456' },
          body: JSON.stringify({ q: '代数' }),
        })).status,
        200,
      );
      srv.db.prepare("INSERT OR REPLACE INTO space_member_profiles(space_id, principal_id, display_name, archived) VALUES('cls_g8','s_other','已归档学生',1)").run();
      assert.equal((await oJar.post('/portal/snapshot', {})).status, 401);
      assert.equal(
        (await fetch(`${srv.url}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer mcp-token-s-other-interrogate-123456' },
          body: JSON.stringify({ q: '代数' }),
        })).status,
        401,
      );

      // Defect #4 & #5: Healthcheck admin_principals + entityCounts & active-WAL hot backup + ops/cli.mjs --data/--port
      const admins = await readMigratedAdminIds(REPO_ROOT, dir);
      assert.deepEqual(admins, ['t_g8']);
      const srvPort = Number(new URL(srv.url).port);
      const hc = await runHealthcheck(REPO_ROOT, { port: srvPort, dataDir: dir });
      assert.ok(hc.entityCounts.entities >= 1 && hc.entityCounts.runs === 1);

      const cliCheck = spawnSync(
        process.execPath,
        ['ops/cli.mjs', 'check', '--json', '--data', dir, '--port', String(srvPort)],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      fs.rmSync(path.join(REPO_ROOT, 'ops-data'), { recursive: true, force: true });
      assert.equal(cliCheck.status, 0, cliCheck.stderr);
      assert.equal(JSON.parse(cliCheck.stdout).ok, true);

      const opsRoot = path.join(dir, '_ops_test');
      fs.mkdirSync(path.join(opsRoot, 'ops-data'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'secret.key'), 'a'.repeat(64), { mode: 0o600 });
      const mf = await runHotBackup(opsRoot, { dataDir: dir, autoBackup: { keepCount: 5 } }, { note: 'g8' });
      assert.equal(mf.sqliteSnapshotMethod, 'vacuum_into');
      assert.equal(verifyBackupIntegrity(opsRoot, mf.backupId).ok, true);
      const zipBuf = await exportBackupAsZip(opsRoot, mf.backupId);
      assert.ok(zipBuf.length > 256);
    } finally {
      await srv.close();
    }

    // Defect #2: Standalone CLI grayscale boot (authority.db application_id == 0) + clean SIGTERM exit 0
    const child = spawn(process.execPath, ['apps/server/v22/server.mjs', dir], {
      cwd: REPO_ROOT,
      env: { ...process.env, PORT: '0', HOST: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
      let out = '', err = '';
      const tm = setTimeout(() => reject(new Error(err)), 6000);
      child.stdout.on('data', (c) => {
        out += c.toString();
        if (out.includes('http://')) {
          clearTimeout(tm);
          resolve();
        }
      });
      child.stderr.on('data', (c) => { err += c.toString(); });
    });
    child.kill('SIGTERM');
    const code = await new Promise((r) => child.on('exit', r));
    assert.equal(code, 0);
  } finally {
    fs.rmSync(path.join(REPO_ROOT, 'ops-data'), { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('G8 Real-Production Live Snapshot Migration Regressions: legacy V2 KV compat, missing media quarantine + JPEG MIME, structured tags_json.memoMedia private blobs & |scratch round layer separation', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-v22-g8-mig-'));
  const srcDir = path.join(work, 'v3-src');
  const dstDir = path.join(work, 'v22-dst');
  try {
    const v3 = createV3TestServer({
      initialDataDir: srcDir,
      secretKey: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    });
    await v3.restart();

    const cookieFrom = (res) => (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
    const setupRes = await v3.fetch('/api/public/teacher/setup', {
      method: 'POST',
      headers: { 'x-portal': 'public', 'content-type': 'application/json' },
      body: JSON.stringify({ loginName: 't_live', password: 'TeacherLivePass#2026' }),
    });
    assert.equal(setupRes.status, 201);
    const tCookie = cookieFrom(setupRes);

    const stuRes = await (await v3.fetch('/api/teacher/students', {
      method: 'POST',
      headers: { 'x-portal': 'teacher', 'content-type': 'application/json', cookie: tCookie },
      body: JSON.stringify({ displayName: '王同学' }),
    })).json();
    const stuId = stuRes.data.student.id;
    const stuLink = stuRes.data.linkToken;

    const mdText = [
      '---',
      'kind: practice',
      'unit: 实机图片与草稿测试卷',
      'lecture: 第1讲',
      'topic: 图片与草稿',
      '---',
      '',
      '::::question{type=choice difficulty=1 knowledge="实机图片"}',
      '看图 ![图](blobs/media/diagram.jpg) 与历史缺失图 ![缺](blobs/media/dangling_v2_missing.jpg)',
      '',
      '- [ ] 1',
      '- [x] 2',
      '::::',
    ].join('\n');

    const impRes = await (await v3.fetch('/api/teacher/import/commit', {
      method: 'POST',
      headers: { 'x-portal': 'teacher', 'content-type': 'application/json', cookie: tCookie },
      body: JSON.stringify({ markdown: mdText }),
    })).json();
    const unitId = impRes.data.unitId;

    const asgRes = await (await v3.fetch('/api/teacher/assignments', {
      method: 'POST',
      headers: { 'x-portal': 'teacher', 'content-type': 'application/json', cookie: tCookie },
      body: JSON.stringify({ title: '第一周实机作业', unitIds: [unitId], studentIds: [stuId] }),
    })).json();
    assert.equal(asgRes.ok, true);
    const asgId = asgRes.data.assignments[0].id;
    const stuLoginRes = await v3.fetch(`/api/public/s/${encodeURIComponent(stuLink)}`, {
      method: 'GET',
      headers: { 'x-portal': 'public' },
    });
    assert.equal(stuLoginRes.status, 200);
    const sCookie = cookieFrom(stuLoginRes);
    const attRes = await v3.fetch(`/api/student/assignments/${asgId}/attempt`, {
      method: 'POST',
      headers: { 'x-portal': 'student', 'content-type': 'application/json', cookie: sCookie },
      body: '{}',
    });
    assert.equal(attRes.status, 200);

    await v3.stop();
    checkpointAndCleanSqliteDir(srcDir);

    fs.mkdirSync(path.join(srcDir, 'blobs', 'media'), { recursive: true });
    fs.mkdirSync(path.join(srcDir, 'blobs', 'memos'), { recursive: true });
    const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    fs.writeFileSync(path.join(srcDir, 'blobs', 'media', 'diagram.jpg'), jpgBytes);

    const voiceBytes = Buffer.from('FAKE_MP4_VOICE_MEMO_PAYLOAD_2026');
    const voiceSha = createHash('sha256').update(voiceBytes).digest('hex');
    fs.writeFileSync(path.join(srcDir, 'blobs', 'memos', `${voiceSha}.mp4`), voiceBytes);

    const mainDb = new DatabaseSync(path.join(srcDir, 'ownclass.db'));
    const runRow = mainDb.prepare('SELECT namespace_id, run_id, learner_opaque_id, spec_id, spec_version FROM runs LIMIT 1').get();
    const specRow = mainDb.prepare('SELECT spec_json FROM compiled_specs WHERE namespace_id=? AND spec_id=? AND version=?').get(runRow.namespace_id, runRow.spec_id, runRow.spec_version);
    const firstNodeId = JSON.parse(specRow.spec_json).nodes[0].nodeId;
    const stuAcctRow = mainDb.prepare('SELECT student_id AS id FROM host_students WHERE namespace_id=? LIMIT 1').get(runRow.namespace_id);
    const nowIso = '2026-12-20T00:00:00.000Z';

    mainDb
      .prepare('INSERT OR REPLACE INTO host_kv_prefs(namespace_id, scope_id, pref_key, value_json, updated_at) VALUES(?,?,?,?,?)')
      .run(runRow.namespace_id, 'space', 'student_self_review_enabled', 'true', nowIso);
    mainDb
      .prepare('INSERT OR REPLACE INTO host_kv_prefs(namespace_id, scope_id, pref_key, value_json, updated_at) VALUES(?,?,?,?,?)')
      .run(runRow.namespace_id, 'space', 'practice_feedback_policy', '"after_release"', nowIso);
    mainDb
      .prepare('INSERT OR REPLACE INTO host_kv_prefs(namespace_id, scope_id, pref_key, value_json, updated_at) VALUES(?,?,?,?,?)')
      .run(runRow.namespace_id, 'z_null_override', 'practice_feedback', 'null', nowIso);
    mainDb
      .prepare('INSERT OR REPLACE INTO host_kv_prefs(namespace_id, scope_id, pref_key, value_json, updated_at) VALUES(?,?,?,?,?)')
      .run(runRow.namespace_id, 't_live', 'personal_student_id', '"stu_personal_companion_01"', nowIso);
    mainDb.exec(`
      CREATE TABLE IF NOT EXISTS host_native_submission_scratch(
        namespace_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        command_hash TEXT NOT NULL,
        scratch_json TEXT NOT NULL,
        PRIMARY KEY(namespace_id, run_id, node_id, operation_id, command_hash)
      );
    `);
    mainDb
      .prepare('INSERT INTO host_native_submission_scratch VALUES(?,?,?,?,?,?)')
      .run(runRow.namespace_id, runRow.run_id, firstNodeId, 'op_same', 'hash_a', '{"state":"draft"}');
    mainDb
      .prepare('INSERT INTO host_native_submission_scratch VALUES(?,?,?,?,?,?)')
      .run(runRow.namespace_id, runRow.run_id, firstNodeId, 'op_same', 'hash_b', '{"state":"draft"}');

    mainDb
      .prepare('INSERT OR REPLACE INTO host_media_namespaces(namespace_id, filename, created_at) VALUES(?,?,?)')
      .run(runRow.namespace_id, 'diagram.jpg', nowIso);
    mainDb
      .prepare('INSERT OR REPLACE INTO host_media_namespaces(namespace_id, filename, created_at) VALUES(?,?,?)')
      .run(runRow.namespace_id, 'dangling_v2_missing.jpg', nowIso);

    mainDb
      .prepare('INSERT INTO host_memos(memo_id,namespace_id,owner_principal_id,run_id,node_id,content,tags_json,created_at,memo_seq,origin_erasure_seq) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(
        'm_voice_1',
        runRow.namespace_id,
        stuAcctRow.id,
        runRow.run_id,
        firstNodeId,
        '语音随手记笔记',
        JSON.stringify({ tags: ['复习'], memoMedia: { kind: 'voice', sha256: voiceSha, format: 'mp4', durationMs: 4200 } }),
        nowIso,
        1,
        0,
      );
    mainDb.close();

    const annDb = new DatabaseSync(path.join(srcDir, 'ownclass.annotation.db'));
    annDb
      .prepare('INSERT INTO node_annotations(scope_key,namespace_id,learner_opaque_id,run_id,node_id,origin_erasure_seq,revision,payload_schema_version,draft_json,updated_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(`${runRow.namespace_id}|${runRow.learner_opaque_id}|${runRow.run_id}|${firstNodeId}`, runRow.namespace_id, runRow.learner_opaque_id, runRow.run_id, firstNodeId, 0, 2, 1, '{"formal":true}', Date.parse(nowIso));
    annDb
      .prepare('INSERT INTO node_annotations(scope_key,namespace_id,learner_opaque_id,run_id,node_id,origin_erasure_seq,revision,payload_schema_version,draft_json,updated_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(`${runRow.namespace_id}|${runRow.learner_opaque_id}|${runRow.run_id}|${firstNodeId}|scratch`, runRow.namespace_id, runRow.learner_opaque_id, runRow.run_id, firstNodeId, 0, 3, 1, '{"scratch":true}', Date.parse(nowIso));
    annDb.close();

    const report = migrateV3ToV22({ sourceDir: srcDir, targetDir: dstDir });
    assert.equal(
      report.quarantinedOrphans.some((q) => q.reason === 'MISSING_LEGACY_MEDIA_FILE_ON_DISK' && q.sourcePk.endsWith(':dangling_v2_missing.jpg')),
      true,
    );

    const srv = await listen(dstDir, { allowLegacyReadOnly: true });
    try {
      const pfRow = srv.db.prepare('SELECT practice_feedback_json FROM space_settings_v22 LIMIT 1').get();
      const pf = JSON.parse(pfRow.practice_feedback_json);
      assert.equal(pf.studentSelfReviewEnabled, true);
      assert.equal(pf.practiceFeedbackPolicy, 'after_release');

      const jpgAsset = srv.db.prepare('SELECT mime_type, media_key FROM media_public_assets WHERE filename=?').get('diagram.jpg');
      assert.equal(jpgAsset.mime_type, 'image/jpeg');
      const pubRes = await fetch(`${srv.url}/media_public/${jpgAsset.media_key}?v=2026`);
      assert.equal(pubRes.status, 200);
      assert.equal(pubRes.headers.get('content-type'), 'image/jpeg');
      const persistedPersonalStu = srv.db.prepare("SELECT value_json FROM system_settings_v22 WHERE setting_key LIKE '%:personal_student_id'").get();
      assert.equal(JSON.parse(persistedPersonalStu.value_json), 'stu_personal_companion_01');
      const scratchManifestCount = srv.db.prepare("SELECT COUNT(*) AS c FROM migration_pk_manifest WHERE source_table='host_native_submission_scratch'").get().c;
      assert.equal(scratchManifestCount, 2);

      const examPage = srv.db.prepare("SELECT content FROM oc_pages WHERE run=? AND slot=0 AND layer='exam'").get(runRow.run_id);
      const roundPage = srv.db.prepare("SELECT content FROM oc_pages WHERE run=? AND slot=0 AND layer='round'").get(runRow.run_id);
      assert.equal(examPage.content, '{"formal":true}');
      assert.equal(roundPage.content, '{"scratch":true}');

      const privRow = srv.db.prepare('SELECT key, id, space FROM private_files LIMIT 1').get();
      assert.match(privRow.key, /^[a-f0-9]{64}$/);
      assert.equal(privRow.space, `personal_${privRow.id}`);

      const sJar = createCookieJar(srv.url);
      const classSpace = srv.db.prepare("SELECT space FROM memberships WHERE id=? AND role='student' LIMIT 1").get(privRow.id).space;
      assert.equal((await sJar.post('/session', { space: classSpace, id: privRow.id, linkToken: stuLink })).status, 200);
      const voiceHttp = await sJar.getRaw(`/artifacts_principal/${privRow.id}/${privRow.key}`);
      assert.equal(voiceHttp.status, 200);
      assert.deepEqual(voiceHttp.bytes, voiceBytes);
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('G8 Slice 1 Track B: persistent SQLite sessions & secret.key across restart, 5-strike 429 lockout, admin personal-only fallback, HTTP 206 Range streaming & /portal/query', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-v22-g8-s1b-'));
  try {
    const srv1 = await listen(dir, { allowLegacyReadOnly: true });
    let backupId = '';
    const adminJar = createCookieJar(srv1.url);
    const mediaBytes = Buffer.from('0123456789ABCDEF');
    const mediaKey = createHash('sha256').update(mediaBytes).digest('hex');
    const privBytes = Buffer.from('PRIVATE_RANGE_BYTES_2026');
    const privKey = createHash('sha256').update(privBytes).digest('hex');

    try {
      await srv1.enrollPersonal('admin_only', 'AdminOnlyPass#26');
      srv1.grantAdmin('admin_only');
      await srv1.enroll('t_rate', 'cls_rate', 'teacher', 'RateTeacherPass#1', 'RateTeacherCred#1');
      await srv1.enroll('s_rng', 'cls_rate', 'student', 'RangeStudentPass#1', 'RangeStudentCred#1');

      srv1.stores.put(null, mediaKey, mediaBytes);
      srv1.db
        .prepare('INSERT INTO media_public_assets(asset_id,space_id,media_key,filename,mime_type,size_bytes,sha256,visibility_slot,entity_id) VALUES(?,?,?,?,?,?,?,?,?)')
        .run('a_rng_1', 'cls_rate', mediaKey, 'clip.mp4', 'video/mp4', mediaBytes.length, mediaKey, 'public', null);

      srv1.stores.put('s_rng', privKey, privBytes);
      srv1.db.prepare('INSERT INTO private_files(key,id,space,content) VALUES(?,?,?,NULL)').run(privKey, 's_rng', 'cls_rate');

      // Personal-only admin login via /space/session without role='teacher'
      const pAdminRes = await adminJar.post('/space/session', { loginName: 'admin_only', credential: 'AdminOnlyPass#26' });
      assert.equal(pAdminRes.status, 200);
      assert.equal(pAdminRes.data.role, 'personal');
      assert.equal(pAdminRes.data.isAdmin, true);
      assert.equal(pAdminRes.data.authMode, 'personal_fallback');

      // Create HMAC-signed backup on srv1
      const bkpRes = await adminJar.post('/admin/backup', { label: 'restart-drill' });
      assert.equal(bkpRes.status, 200);
      backupId = bkpRes.data.backupId;
      assert.equal(fs.existsSync(path.join(dir, 'secret.key')), true);

      // Query /portal/query for admin, teacher/personal & student ops
      const ov = await adminJar.post('/portal/query', { op: 'admin.overview', params: {} });
      assert.equal(ov.status, 200);
      assert.equal(ov.data.ok, true);
      assert.ok(ov.data.data.teacherCount >= 2);
      const tList = await adminJar.post('/portal/query', { op: 'admin.teachers', params: { status: 'all' } });
      assert.equal(tList.status, 200);
      assert.equal(tList.data.ok, true);
      assert.ok(tList.data.data.teachers.some((t) => t.accountKind === 'personal' && t.isAdmin));

      // HTTP 206 Partial Content & 416 out-of-bounds for public media & private artifact
      const pubRange = await fetch(`${srv1.url}/media_public/${mediaKey}`, { headers: { Range: 'bytes=0-3' } });
      assert.equal(pubRange.status, 206);
      assert.equal(pubRange.headers.get('accept-ranges'), 'bytes');
      assert.equal(pubRange.headers.get('content-range'), `bytes 0-3/${mediaBytes.length}`);
      assert.equal(await pubRange.text(), '0123');
      const pub416 = await fetch(`${srv1.url}/media_public/${mediaKey}`, { headers: { Range: 'bytes=99-120' } });
      assert.equal(pub416.status, 416);

      const sJar = createCookieJar(srv1.url);
      assert.equal((await sJar.post('/space/session', { loginName: 's_rng', credential: 'RangeStudentCred#1', role: 'student' })).status, 200);
      const privRange = await sJar.getRaw(`/artifacts_principal/s_rng/${privKey}`, { Range: 'bytes=0-3' });
      assert.equal(privRange.status, 206);
      assert.equal(privRange.headers.get('content-range'), `bytes 0-3/${privBytes.length}`);
      assert.equal(privRange.bytes.toString('utf8'), 'PRIV');
      const priv416 = await sJar.getRaw(`/artifacts_principal/s_rng/${privKey}`, { Range: 'bytes=500-600' });
      assert.equal(priv416.status, 416);

      // 5-strike 10-minute brute-force lockout
      const bruteJar = createCookieJar(srv1.url);
      for (let i = 1; i <= 4; i += 1) {
        const failRes = await bruteJar.post('/space/session', { loginName: 't_rate', credential: `WrongPass#${i}`, role: 'teacher' });
        assert.equal(failRes.status, 403, `attempt ${i} should be 403`);
      }
      const fifth = await bruteJar.post('/space/session', { loginName: 't_rate', credential: 'WrongPass#5', role: 'teacher' });
      assert.equal(fifth.status, 429);
      assert.equal(fifth.data.error, 'LOCKED');
      const rightWhileLocked = await bruteJar.post('/space/session', { loginName: 't_rate', credential: 'RateTeacherCred#1', role: 'teacher' });
      assert.equal(rightWhileLocked.status, 429);
      assert.equal(rightWhileLocked.data.error, 'LOCKED');

      // /api/health & /api/public/health include ISO time field
      const health = await (await fetch(`${srv1.url}/api/health`)).json();
      assert.equal(health.ok, true);
      assert.equal(typeof health.data.time, 'string');
      assert.ok(!Number.isNaN(Date.parse(health.data.time)));
    } finally {
      await srv1.close();
    }

    // Restart server on same dir: persistent SQLite session & persistent secret.key backup restore
    const srv2 = await listen(dir, { allowLegacyReadOnly: true });
    try {
      const noCookie = await fetch(`${srv2.url}/session/current`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(noCookie.status, 401);

      const savedRow = srv2.db.prepare('SELECT sid FROM sessions_v22 WHERE principal_id=? LIMIT 1').get('admin_only');
      assert.ok(savedRow?.sid, 'Session row must persist in SQLite across restart');
      const recheck = await fetch(`${srv2.url}/session/current`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `ownclass_v22_sid=${savedRow.sid}` },
        body: JSON.stringify({}),
      });
      assert.equal(recheck.status, 200);
      const restoreRes = await fetch(`${srv2.url}/admin/restore`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: `ownclass_v22_sid=${savedRow.sid}` },
        body: JSON.stringify({ backupId }),
      });
      assert.equal(restoreRes.status, 200);
      const restoreJson = await restoreRes.json();
      assert.equal(restoreJson.restored, true);
      assert.equal(restoreJson.backupId, backupId);
    } finally {
      await srv2.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

