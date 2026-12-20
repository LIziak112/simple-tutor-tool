import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { listen, restoreWithAuthority } from '../../apps/server/v22/server.mjs';
import { cutoverLegacyAuthority, openStores } from '../../packages/authority-store/v22/storage.mjs';
import { migrateV3ToV22 } from '../../scripts/migrate-v3-to-v2_2.mjs';
import { checkpointAndCleanSqliteDir, createV3TestServer } from '../harness/in-process-v3-server.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../..');
const MIGRATOR_CLI = path.join(REPO_ROOT, 'scripts', 'migrate-v3-to-v2_2.mjs');

const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
);

function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function snapshotDirectoryDigests(rootDir) {
  const map = new Map();
  const walk = (cur, relPrefix = '') => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) map.set(rel, sha256File(full));
    }
  };
  walk(rootDir);
  return map;
}

function createV22CookieJar(baseUrl) {
  let cookie = '';
  return {
    async post(route, body, headers = {}) {
      const res = await fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(cookie ? { cookie } : {}),
          ...headers,
        },
        body: JSON.stringify(body),
      });
      const setCookies = res.headers.getSetCookie?.() ?? [];
      if (setCookies.length > 0) cookie = setCookies.map((c) => c.split(';')[0]).join('; ');
      const text = await res.text();
      return { status: res.status, data: text ? JSON.parse(text) : null };
    },
    async getRaw(route, headers = {}) {
      const res = await fetch(`${baseUrl}${route}`, {
        method: 'GET',
        headers: { ...(cookie ? { cookie } : {}), ...headers },
      });
      return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()) };
    },
  };
}

/**
 * Builds the comprehensive Tier A V3 Golden Source Directory by driving the untouched
 * `in-process-v3-server.mjs` HTTP routes + real `samples/{qm,v2}` Markdown corpora,
 * plus sidecar annotation/cognitive/KV records matching the 4-DB V3 schema.
 */
async function buildTierAGoldenV3Fixture(sourceDir) {
  fs.mkdirSync(sourceDir, { recursive: true });
  const srv = createV3TestServer({
    initialDataDir: sourceDir,
    secretKey: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    initialTime: '2026-12-10T09:00:00.000Z',
  });
  await srv.restart();

  const cookieFrom = (res) => (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  const mkPortal = (role, cookie = '') => ({
    cookie,
    async raw(route, method = 'GET', body) {
      return srv.fetch(route, {
        method,
        headers: { 'x-portal': role, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    },
    async data(route, method = 'GET', body) {
      const r = await this.raw(route, method, body);
      const j = await r.json();
      assert.ok(r.ok && j.ok, `V3 ${method} ${route} failed (${r.status}): ${JSON.stringify(j)}`);
      return j.data ?? j.value;
    },
  });

  const pub = mkPortal('public');
  const submitAllRunNodes = async (studentPortal, runId, answerVal = 'A') => {
    const boot = await studentPortal.data(`/api/kernel/runs/${runId}/bootstrap`);
    for (const node of boot.spec.nodes) {
      const responseSlot = node.slots.find((sl) => sl.acceptKinds.includes('scalar')) ?? node.slots[0];
      await studentPortal.data(`/api/kernel/runs/${runId}/commands`, 'POST', {
        kind: 'submit_delivery',
        operationId: randomUUID(),
        runId,
        nodeId: node.nodeId,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: responseSlot.slotId, payload: { kind: 'scalar', value: answerVal } }],
      });
    }
    return boot;
  };


  // 1. Setup admin teacher t_lin (Class A) & second teacher t_wang (Class B) & personal user p_self (/p)
  const tLinPw = 'TeacherLinPass#2026';
  const setupRes = await pub.raw('/api/public/teacher/setup', 'POST', { loginName: 't_lin', password: tLinPw });
  assert.equal(setupRes.status, 201);
  const linCookies = cookieFrom(setupRes);
  const tLin = mkPortal('teacher', linCookies);
  const aLin = mkPortal('admin', linCookies);

  // Configure __system__/__admin__ settings via real V3 PATCH /api/admin/settings
  await aLin.data('/api/admin/settings', 'PATCH', {
    allowRegistration: true,
    personalInviteCode: 'INVITE22',
  });

  const tWangPw = 'TeacherWangPass#2026';
  const regWang = await pub.raw('/api/public/teacher/register', 'POST', { loginName: 't_wang', password: tWangPw });
  assert.equal(regWang.status, 201, await regWang.clone().text());
  const tWang = mkPortal('teacher', cookieFrom(regWang));

  const pSelfPw = 'PersonalSelfPass#2026';
  const regPersonal = await pub.raw('/api/public/personal/register', 'POST', {
    loginName: 'p_self',
    password: pSelfPw,
    inviteCode: 'INVITE22',
  });
  assert.equal(regPersonal.status, 201, await regPersonal.clone().text());
  const loginPersonal = await pub.raw('/api/public/personal/login', 'POST', { loginName: 'p_self', password: pSelfPw });
  assert.equal(loginPersonal.status, 200);
  const personalPair = (await loginPersonal.json()).data;
  const pCookies = cookieFrom(loginPersonal);
  const pTeacher = mkPortal('teacher', pCookies);
  const pStudent = mkPortal('student', pCookies);

  // 2. Issue Teacher MCP token for t_lin
  const { token: teacherMcpToken } = await tLin.data('/api/teacher/api-token', 'POST', {});
  assert.ok(teacherMcpToken.length >= 16);

  // 3. Create cross-class homonym students ("张小明" in Class A AND "张小明" in Class B) + passwordless student "李华"
  const stuACreated = await tLin.data('/api/teacher/students', 'POST', { displayName: '张小明' });
  const stuALogin = await pub.raw(`/api/public/s/${encodeURIComponent(stuACreated.linkToken)}`, 'GET');
  assert.equal(stuALogin.status, 200);
  const stuA = { publicId: stuACreated.student.id, linkToken: stuACreated.linkToken, ...mkPortal('student', cookieFrom(stuALogin)) };

  const stuLiCreated = await tLin.data('/api/teacher/students', 'POST', { displayName: '李华' });
  const stuLiLogin = await pub.raw(`/api/public/s/${encodeURIComponent(stuLiCreated.linkToken)}`, 'GET');
  assert.equal(stuLiLogin.status, 200);
  const stuLi = { publicId: stuLiCreated.student.id, linkToken: stuLiCreated.linkToken, ...mkPortal('student', cookieFrom(stuLiLogin)) };

  const stuBCreated = await tWang.data('/api/teacher/students', 'POST', { displayName: '张小明' });
  const stuBLogin = await pub.raw(`/api/public/s/${encodeURIComponent(stuBCreated.linkToken)}`, 'GET');
  assert.equal(stuBLogin.status, 200);
  const stuB = { publicId: stuBCreated.student.id, linkToken: stuBCreated.linkToken, ...mkPortal('student', cookieFrom(stuBLogin)) };

  // Set loginName & space password for stuA ("张小明" in Class A) via real V3 roster routes
  const stuASpacePw = 'StuASpacePass#123';
  await tLin.data(`/api/teacher/students/${stuA.publicId}`, 'PATCH', { loginName: 'xiaoming' });
  await tLin.data(`/api/teacher/students/${stuA.publicId}/reset-password`, 'POST', { password: stuASpacePw });
  const stuARelogin = await pub.raw(`/api/public/s/${encodeURIComponent(stuACreated.linkToken)}`, 'GET');
  assert.equal(stuARelogin.status, 200);
  Object.assign(stuA, mkPortal('student', cookieFrom(stuARelogin)));

  // 4. Import real samples/{qm,v2} Markdown into Class A, Class B & Personal /p
  const qmOrderingMd = fs.readFileSync(path.join(REPO_ROOT, 'samples/qm/valid-05-固定项排序.md'), 'utf8');
  const v2PracticeMd = fs.readFileSync(path.join(REPO_ROOT, 'samples/v2/练习样例.md'), 'utf8');
  const v2LectureMd = fs.readFileSync(path.join(REPO_ROOT, 'samples/v2/讲义样例.md'), 'utf8');

  const folderA = await tLin.data('/api/teacher/library/folders', 'POST', { name: '初一数学核心题库' });
  const impPracticeA = await tLin.data('/api/teacher/import/commit', 'POST', { markdown: v2PracticeMd, folderId: folderA.id });
  const impOrderingA = await tLin.data('/api/teacher/import/commit', 'POST', { markdown: qmOrderingMd, folderId: folderA.id });
  const impLectureA = await tLin.data('/api/teacher/import/commit', 'POST', { markdown: v2LectureMd, folderId: folderA.id });
  const lectureAId = impLectureA.lectures[0].id;

  const impClassB = await tWang.data('/api/teacher/import/commit', 'POST', { markdown: v2PracticeMd });
  const impPersonal = await pTeacher.data('/api/teacher/import/commit', 'POST', { markdown: v2PracticeMd });

  fs.mkdirSync(path.join(sourceDir, 'shared'), { recursive: true });
  fs.writeFileSync(
    path.join(sourceDir, 'shared', 'shared-linear-equations.md'),
    '---\nkind: lecture\n---\n\n# 共享一元一次方程总纲\n\n等式两边同加同减性质不变。\n',
    'utf8',
  );

  // 5. Build Course Catalog in Class A
  const courseA = await tLin.data('/api/teacher/courses', 'POST', { name: '初一上册代数精讲' });
  await tLin.data(`/api/teacher/courses/${courseA.id}/members`, 'POST', { studentIds: [stuA.publicId, stuLi.publicId] });
  const addedItems = await tLin.data(`/api/teacher/courses/${courseA.id}/items`, 'POST', {
    items: [
      { kind: 'lecture', refId: lectureAId },
      { kind: 'unit', refId: impPracticeA.unitId },
      { kind: 'unit', refId: impOrderingA.unitId },
    ],
    visible: true,
  });
  const [lecItem, pracItem, ordItem] = addedItems.added;
  await tLin.data(`/api/teacher/course-items/${ordItem.id}`, 'PATCH', { visible: false });

  // 6. Publish Assignments & Runs across states
  const asgPracticeRes = await tLin.data('/api/teacher/assignments', 'POST', {
    title: '第一周代数基础作业',
    unitIds: [impPracticeA.unitId],
    studentIds: [stuA.publicId, stuLi.publicId],
  });
  const asgPractice = asgPracticeRes.assignments[0];

  const runStuAPrac = await stuA.data(`/api/student/assignments/${asgPractice.id}/attempt`, 'POST', {});
  const bootPrac = await submitAllRunNodes(stuA, runStuAPrac.runId, 'A');
  const firstPracNode = bootPrac.spec.nodes[0];
  await stuA.data(`/api/student/assignments/${asgPractice.id}/submit`, 'POST', { runId: runStuAPrac.runId });

  const runStuLiDraft = await stuLi.data(`/api/student/assignments/${asgPractice.id}/attempt`, 'POST', {});

  const asgOrdRes = await tLin.data('/api/teacher/assignments', 'POST', {
    title: '固定项排序自评作业',
    unitIds: [impOrderingA.unitId],
    studentIds: [stuA.publicId],
  });
  const asgOrd = asgOrdRes.assignments[0];
  const runStuAOrd = await stuA.data(`/api/student/assignments/${asgOrd.id}/attempt`, 'POST', {});
  const bootOrd = await submitAllRunNodes(stuA, runStuAOrd.runId, '①③②④');
  const ordNode0 = bootOrd.spec.nodes[0];
  await stuA.data(`/api/student/assignments/${asgOrd.id}/submit`, 'POST', { runId: runStuAOrd.runId });

  const asgUnreleasedRes = await tLin.data('/api/teacher/assignments', 'POST', {
    title: '期中闭卷待放榜测验',
    unitIds: [impPracticeA.unitId],
    studentIds: [stuA.publicId],
    dueAt: '2026-12-30T12:00:00.000Z',
    answerRelease: 'after_due',
  });
  const asgUnreleased = asgUnreleasedRes.assignments[0];
  const runStuAFrozen = await stuA.data(`/api/student/assignments/${asgUnreleased.id}/attempt`, 'POST', {});
  await submitAllRunNodes(stuA, runStuAFrozen.runId, 'B');
  await stuA.data(`/api/student/assignments/${asgUnreleased.id}/submit`, 'POST', { runId: runStuAFrozen.runId });

  const runStuACourse = await stuA.data(`/api/student/courses/${courseA.id}/units/${impPracticeA.unitId}/attempt`, 'POST', {});
  await submitAllRunNodes(stuA, runStuACourse.runId, 'A');
  await stuA.data(`/api/student/courses/${courseA.id}/units/${impPracticeA.unitId}/submit`, 'POST', { runId: runStuACourse.runId });

  const asgBRes = await tWang.data('/api/teacher/assignments', 'POST', {
    title: '二班同名学生独立作业',
    unitIds: [impClassB.unitId],
    studentIds: [stuB.publicId],
  });
  const runStuB = await stuB.data(`/api/student/assignments/${asgBRes.assignments[0].id}/attempt`, 'POST', {});

  const asgPersonalRes = await pTeacher.data('/api/teacher/assignments', 'POST', {
    title: '个人自修练习单',
    unitIds: [impPersonal.unitId],
    studentIds: [personalPair.student.id],
  });
  const runPersonal = await pStudent.data(`/api/student/assignments/${asgPersonalRes.assignments[0].id}/attempt`, 'POST', {});

  // Export Golden Read Snapshot from real V3 HTTP APIs BEFORE stopping V3!
  const v3GoldenTeacherCourse = await tLin.data(`/api/teacher/courses/${courseA.id}`);
  const v3GoldenStudentCourse = await stuA.data(`/api/student/courses/${courseA.id}`);
  const v3GoldenStudentRecords = await stuA.data('/api/student/records');
  const v3GoldenRosterA = await tLin.data('/api/teacher/students');
  const v3GoldenRosterB = await tWang.data('/api/teacher/students');

  await srv.stop();
  checkpointAndCleanSqliteDir(sourceDir);

  const mainDb = new DatabaseSync(path.join(sourceDir, 'ownclass.db'));
  const authDb = new DatabaseSync(path.join(sourceDir, 'ownclass.authority.db'));
  const annDb = new DatabaseSync(path.join(sourceDir, 'ownclass.annotation.db'));
  const cogDb = new DatabaseSync(path.join(sourceDir, 'ownclass.cognitive.db'));

  const linRow = mainDb.prepare("SELECT account_id, namespace_id FROM host_accounts WHERE username='t_lin'").get();
  const wangRow = mainDb.prepare("SELECT account_id, namespace_id FROM host_accounts WHERE username='t_wang'").get();
  const pAccRow = mainDb.prepare("SELECT account_id, namespace_id FROM host_accounts WHERE username='p_self'").get();
  const pStuRow = mainDb.prepare('SELECT student_id FROM host_students WHERE namespace_id=?').get(pAccRow.namespace_id);

  const stuARawId = mainDb.prepare("SELECT student_id FROM host_students WHERE namespace_id=? AND display_name='张小明'").get(linRow.namespace_id).student_id;
  const stuLiRawId = mainDb.prepare("SELECT student_id FROM host_students WHERE namespace_id=? AND display_name='李华'").get(linRow.namespace_id).student_id;
  const stuBRawId = mainDb.prepare("SELECT student_id FROM host_students WHERE namespace_id=? AND display_name='张小明'").get(wangRow.namespace_id).student_id;
  const courseARawId = mainDb.prepare('SELECT course_id FROM host_courses WHERE namespace_id=?').get(linRow.namespace_id).course_id;
  const rawRunId = (pubOrRawRunId) => {
    const direct = mainDb.prepare('SELECT run_id FROM runs WHERE run_id=?').get(pubOrRawRunId);
    if (direct) return direct.run_id;
    const byHla = mainDb.prepare('SELECT run_id FROM host_learning_attempts WHERE run_id=?').get(pubOrRawRunId);
    return byHla?.run_id ?? pubOrRawRunId;
  };
  const runPracRaw = rawRunId(runStuAPrac.runId);
  const runLiDraftRaw = rawRunId(runStuLiDraft.runId);
  const runOrdRaw = rawRunId(runStuAOrd.runId);
  const runFrozenRaw = rawRunId(runStuAFrozen.runId);
  const runCourseRaw = rawRunId(runStuACourse.runId);
  const runErasedBRaw = rawRunId(runStuB.runId);
  const runPersonalRaw = rawRunId(runPersonal.runId);

  const nowIso = '2026-12-10T09:30:00.000Z';
  const upsertKv = mainDb.prepare(
    'INSERT OR REPLACE INTO host_kv_prefs(namespace_id, scope_id, pref_key, value_json, updated_at) VALUES(?,?,?,?,?)',
  );
  upsertKv.run(linRow.namespace_id, courseARawId, 'course_item_parents', JSON.stringify({ [pracItem.id]: lecItem.id }), nowIso);
  upsertKv.run(linRow.namespace_id, pracItem.id, 'course_item_publish_at', JSON.stringify('2026-12-01T00:00:00.000Z'), nowIso);
  upsertKv.run(linRow.namespace_id, courseARawId, 'course_meta', JSON.stringify({ archivedAt: null }), nowIso);
  upsertKv.run(linRow.namespace_id, stuARawId, 'login_name', JSON.stringify('xiaoming'), nowIso);
  upsertKv.run(linRow.namespace_id, '__ns__', 'ai_settings', JSON.stringify({ defaultMode: 'socratic' }), nowIso);
  upsertKv.run(linRow.namespace_id, stuARawId, 'ai_policy_override', JSON.stringify('full_assist'), nowIso);
  upsertKv.run(linRow.namespace_id, '__ns__', 'practice_feedback', JSON.stringify({ immediateObjective: true }), nowIso);
  upsertKv.run(linRow.namespace_id, '__ns__', 'capability_profile', JSON.stringify({ tier: 'pro' }), nowIso);

  upsertKv.run(
    pAccRow.namespace_id,
    pAccRow.account_id,
    'ink_profiles',
    JSON.stringify({
      profiles: [
        { id: 'pen_shared', label: '主力钢笔(新)', revision: 3, updatedAt: '2026-12-10T09:20:00.000Z' },
        { id: 'pen_teacher_only', label: '红批笔', revision: 1, updatedAt: '2026-12-10T09:00:00.000Z' },
      ],
    }),
    nowIso,
  );
  upsertKv.run(
    pAccRow.namespace_id,
    pStuRow.student_id,
    'student_ink_profiles',
    JSON.stringify([
      { id: 'pen_shared', label: '主力钢笔(旧)', revision: 1, updatedAt: '2026-12-09T09:00:00.000Z' },
      { id: 'pen_student_only', label: '草稿铅笔', revision: 2, updatedAt: '2026-12-10T09:10:00.000Z' },
    ]),
    nowIso,
  );
  upsertKv.run(pAccRow.namespace_id, pAccRow.account_id, 'registered_devices', JSON.stringify([{ deviceId: 'ipad_pro_1', name: 'iPad Pro', lastSeenAt: '2026-12-10T08:00:00.000Z' }]), nowIso);
  upsertKv.run(pAccRow.namespace_id, pStuRow.student_id, 'registered_devices', JSON.stringify([{ deviceId: 'mac_desk_1', name: 'Mac Studio', lastSeenAt: '2026-12-10T09:00:00.000Z' }]), nowIso);
  upsertKv.run(pAccRow.namespace_id, pAccRow.account_id, 'ai_prompts_slots', JSON.stringify({ rubric_hint: { body: '按步骤给分', updatedAt: '2026-12-10T09:00:00.000Z' } }), nowIso);
  upsertKv.run(pAccRow.namespace_id, pStuRow.student_id, 'ai_prompts_slots', JSON.stringify({ socratic_ask: { body: '先问已知条件', updatedAt: '2026-12-10T09:05:00.000Z' } }), nowIso);

  const studentRawMcpToken = 'stu_mcp_secret_token_1234567890abcdef';
  const studentMcpHash = createHash('sha256').update(`ai-mcp-token:${studentRawMcpToken}`).digest('hex');
  mainDb
    .prepare(
      'INSERT INTO host_student_ai_connections(id,namespace_id,student_id,label,base_url,model_name,api_key_ciphertext,mcp_token_hash,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    )
    .run('conn_mcp_stuA', linRow.namespace_id, stuARawId, 'Cursor MCP', 'channel://mcp', 'mcp', `sha256:${studentMcpHash}`, studentMcpHash, nowIso, nowIso);
  mainDb
    .prepare(
      'INSERT INTO host_student_ai_connections(id,namespace_id,student_id,label,base_url,model_name,api_key_ciphertext,mcp_token_hash,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    )
    .run('conn_llm_stuA', linRow.namespace_id, stuARawId, 'DeepSeek Math', 'https://api.example.com/v1', 'deepseek-reasoner', 'enc:v1:preserved_ciphertext', null, nowIso, nowIso);

  mainDb
    .prepare('INSERT OR REPLACE INTO host_library_unit_companions(namespace_id, unit_id, lecture_id) VALUES(?,?,?)')
    .run(linRow.namespace_id, impPracticeA.unitId, lectureAId);

  const pngSha = createHash('sha256').update(TINY_PNG_BYTES).digest('hex');
  const mediaFilename = `${pngSha}.png`;
  fs.mkdirSync(path.join(sourceDir, 'blobs', 'media'), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'blobs', 'media', mediaFilename), TINY_PNG_BYTES);
  mainDb.prepare('INSERT OR REPLACE INTO host_media_namespaces(namespace_id, filename, created_at) VALUES(?,?,?)').run(linRow.namespace_id, mediaFilename, nowIso);

  fs.mkdirSync(path.join(sourceDir, 'blobs', 'attachments'), { recursive: true });
  const teacherSecretBytes = Buffer.from('TEACHER_ONLY_ANSWER_SHEET_PDF_BYTES');
  const teacherSecretSha = createHash('sha256').update(teacherSecretBytes).digest('hex');
  fs.writeFileSync(path.join(sourceDir, 'blobs', 'attachments', 'teacher-key.pdf'), teacherSecretBytes);
  const publicHandoutBytes = Buffer.from('STUDENT_PUBLIC_HANDOUT_PDF_BYTES');
  const publicHandoutSha = createHash('sha256').update(publicHandoutBytes).digest('hex');
  fs.writeFileSync(path.join(sourceDir, 'blobs', 'attachments', 'student-handout.pdf'), publicHandoutBytes);

  mainDb
    .prepare(
      'INSERT INTO host_attachments(id,namespace_id,course_id,filename,mime_type,size_bytes,storage_rel_path,created_at,visibility,sha256) VALUES(?,?,?,?,?,?,?,?,?,?)',
    )
    .run('att_secret_1', linRow.namespace_id, courseARawId, '教师保密评分标准.pdf', 'application/pdf', teacherSecretBytes.length, 'teacher-key.pdf', nowIso, 'teacher_only', teacherSecretSha);
  mainDb
    .prepare(
      'INSERT INTO host_attachments(id,namespace_id,course_id,filename,mime_type,size_bytes,storage_rel_path,created_at,visibility,sha256) VALUES(?,?,?,?,?,?,?,?,?,?)',
    )
    .run('att_pub_1', linRow.namespace_id, courseARawId, '学生公开预习单.pdf', 'application/pdf', publicHandoutBytes.length, 'student-handout.pdf', nowIso, 'students', publicHandoutSha);

  fs.mkdirSync(path.join(sourceDir, 'blobs', 'memos'), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'blobs', 'memos', 'memo_sketch_1.png'), TINY_PNG_BYTES);
  mainDb
    .prepare('INSERT INTO host_memos(memo_id,namespace_id,owner_principal_id,run_id,node_id,content,tags_json,created_at,memo_seq,origin_erasure_seq) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run('memo_alive_1', linRow.namespace_id, stuARawId, runPracRaw, firstPracNode.nodeId, '移项记得变号 ![sketch](blobs/memos/memo_sketch_1.png)', '["移项"]', nowIso, 1, 0);
  mainDb
    .prepare('INSERT INTO host_memo_shares(namespace_id,owner_principal_id,memo_id,teacher_id,shared_at) VALUES(?,?,?,?,?)')
    .run(linRow.namespace_id, stuARawId, 'memo_alive_1', linRow.account_id, nowIso);

  mainDb
    .prepare('INSERT INTO host_memos(memo_id,namespace_id,owner_principal_id,run_id,node_id,content,tags_json,created_at,memo_seq,origin_erasure_seq) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run('memo_deleted_ghost', linRow.namespace_id, stuARawId, null, null, '这条已删随手记绝不能复活', '[]', nowIso, 2, 0);
  const stuAOwnerHash = createHash('sha256').update(`${linRow.namespace_id}\0${stuARawId}`).digest('hex');
  authDb
    .prepare('INSERT INTO host_memo_client_keys(client_id_hash,owner_key_hash,memo_id,memo_seq,origin_erasure_seq,state) VALUES(?,?,?,?,?,?)')
    .run(createHash('sha256').update('cli_del_1').digest('hex'), stuAOwnerHash, 'memo_deleted_ghost', 2, 0, 'deleted');

  authDb
    .prepare(
      'INSERT INTO erasure_ledger(erase_op_id,namespace_id,scope_kind,run_id,learner_opaque_id,erased_through_seq,required_participants_json,accepted_at_ms) VALUES(?,?,?,?,?,?,?,?)',
    )
    .run('erase_pre_mig_runB', wangRow.namespace_id, 'run', runErasedBRaw, null, null, '["kernel"]', Date.parse(nowIso));

  const liDraftNodeId = firstPracNode.nodeId;
  mainDb
    .prepare('INSERT OR REPLACE INTO host_question_learning(namespace_id,run_id,node_id,source,active_sec,change_count,student_flag,answered_once) VALUES(?,?,?,?,?,?,?,?)')
    .run(linRow.namespace_id, runLiDraftRaw, liDraftNodeId, 'answer_draft', 22, 0, 'unsure', 0);
  mainDb
    .prepare('INSERT OR REPLACE INTO host_question_learning(namespace_id,run_id,node_id,source,active_sec,change_count,student_flag,answered_once) VALUES(?,?,?,?,?,?,?,?)')
    .run(linRow.namespace_id, runPracRaw, firstPracNode.nodeId, 'v2_response', 45, 2, 'unsure', 1);
  mainDb
    .prepare('INSERT OR REPLACE INTO host_legacy_response_metadata(namespace_id,run_id,node_id,metadata_json) VALUES(?,?,?,?)')
    .run(
      linRow.namespace_id,
      runPracRaw,
      firstPracNode.nodeId,
      JSON.stringify({
        hints_used: [1],
        reflections: [{ stuckAt: '移项符号', errorCause: '忘记变负号', note: '移项必变号' }],
      }),
    );
  mainDb
    .prepare('INSERT OR REPLACE INTO host_question_corrections(namespace_id,run_id,node_id,text,stuck_at,error_cause,note_body,revision,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(linRow.namespace_id, runPracRaw, firstPracNode.nodeId, 'RED_PEN_STROKE_V1', '合并同类项', '系数漏减', '红笔重做一遍', 1, nowIso);
  mainDb
    .prepare('INSERT OR REPLACE INTO host_question_rubric_reviews(namespace_id,run_id,node_id,self_json,agent_json,final_json,pending_task_id,updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(linRow.namespace_id, runOrdRaw, ordNode0.nodeId, JSON.stringify({ scoreRatio: 1, correct: true }), null, null, null, nowIso);
  const insRubric = mainDb.prepare(
    'INSERT OR REPLACE INTO host_question_rubric_reviews(namespace_id,run_id,node_id,self_json,agent_json,final_json,pending_task_id,updated_at) VALUES(?,?,?,?,?,?,?,?)',
  );
  for (const n of bootPrac.spec.nodes) {
    insRubric.run(linRow.namespace_id, runPracRaw, n.nodeId, null, null, JSON.stringify({ scoreRatio: 1, correct: true }), null, nowIso);
  }

  annDb
    .prepare('INSERT INTO node_annotations(scope_key,namespace_id,learner_opaque_id,run_id,node_id,origin_erasure_seq,revision,payload_schema_version,draft_json,updated_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(`ann_${runLiDraftRaw}`, linRow.namespace_id, stuLiRawId, runLiDraftRaw, liDraftNodeId, 0, 2, 1, '{"strokes":[{"id":"s1"}]}', Date.parse(nowIso));

  const stuAOpaque =
    mainDb.prepare('SELECT actor_opaque_id FROM principal_bindings WHERE namespace_id=? AND principal_id=?').get(linRow.namespace_id, stuARawId)?.actor_opaque_id ??
    stuARawId;
  const companionTaskId = '11111111-2222-4333-8444-555555555555';
  const matDir = path.join(sourceDir, 'blobs', 'ai-task-materials', linRow.namespace_id, companionTaskId);
  fs.mkdirSync(matDir, { recursive: true });
  fs.writeFileSync(path.join(matDir, 'handwritten-step.png'), TINY_PNG_BYTES);

  const insTr = cogDb.prepare(
    'INSERT INTO chat_session_transcripts(transcript_id,namespace_id,learner_opaque_id,origin_erasure_seq,content_json,created_at) VALUES(?,?,?,?,?,?)',
  );
  insTr.run('learning-report:rep_001', linRow.namespace_id, stuAOpaque, 0, JSON.stringify({ title: '阶段学情诊断报告', markdown: '代数移项掌握扎实。' }), nowIso);
  insTr.run(`attempt_review_${runPracRaw}`, linRow.namespace_id, stuAOpaque, 0, JSON.stringify({ runId: runPracRaw, summary: '整卷复盘完成' }), nowIso);
  insTr.run(
    'ai_task_rubric_unreleased_1',
    linRow.namespace_id,
    stuAOpaque,
    0,
    JSON.stringify({ purpose: 'rubric_opinion', runId: runFrozenRaw, opinion: '建议扣2分步骤分（未放榜禁对学生暴露）' }),
    nowIso,
  );
  insTr.run(
    `ai_task_${companionTaskId}`,
    linRow.namespace_id,
    stuAOpaque,
    0,
    JSON.stringify({ purpose: 'socratic_companion', runId: runPracRaw, materials: [{ filename: 'handwritten-step.png' }], turns: ['请先观察等号左边'] }),
    nowIso,
  );

  cogDb
    .prepare('INSERT INTO memory_user_overrides(memory_id,namespace_id,learner_opaque_id,origin_erasure_seq,kind,edited_content,updated_at) VALUES(?,?,?,?,?,?,?)')
    .run('mem_1', linRow.namespace_id, stuAOpaque, 0, 'user_delete_tombstone', null, nowIso);
  cogDb
    .prepare('INSERT INTO study_schedule_records(schedule_id,namespace_id,learner_opaque_id,item_id,schedule_time_zone,study_day_key,status,bury_siblings,origin_erasure_seq) VALUES(?,?,?,?,?,?,?,?,?)')
    .run('sched_skip_1', linRow.namespace_id, stuAOpaque, impPracticeA.unitId, 'Asia/Shanghai', '2026-12-10', 'skipped', 1, 0);

  for (const d of [mainDb, authDb, annDb, cogDb]) d.close();
  checkpointAndCleanSqliteDir(sourceDir);

  return {
    classANamespace: linRow.namespace_id,
    classBNamespace: wangRow.namespace_id,
    personalNamespace: pAccRow.namespace_id,
    teacherLin: { id: linRow.account_id, password: tLinPw, mcpToken: teacherMcpToken },
    teacherWang: { id: wangRow.account_id, password: tWangPw },
    personalSelf: { accountId: pAccRow.account_id, shadowStudentId: pStuRow.student_id, password: pSelfPw },
    stuA: { id: stuARawId, linkToken: stuA.linkToken, spacePassword: stuASpacePw, loginName: 'xiaoming', mcpToken: studentRawMcpToken },
    stuLi: { id: stuLiRawId, linkToken: stuLi.linkToken },
    stuB: { id: stuBRawId, linkToken: stuB.linkToken },
    courseAId: courseARawId,
    unitPracticeId: impPracticeA.unitId,
    unitOrderingId: impOrderingA.unitId,
    lectureAId,
    runs: {
      prac: runPracRaw,
      liDraft: runLiDraftRaw,
      ord: runOrdRaw,
      frozen: runFrozenRaw,
      course: runCourseRaw,
      erasedRunB: runErasedBRaw,
      personal: runPersonalRaw,
    },
    v3Golden: {
      teacherCourse: v3GoldenTeacherCourse,
      studentCourse: v3GoldenStudentCourse,
      studentRecords: v3GoldenStudentRecords,
      rosterA: v3GoldenRosterA,
      rosterB: v3GoldenRosterB,
    },
  };
}

test('G6 (P1-2) Guardrail: in-process-v3-server.mjs and legacy V3 server routes remain 100% untouched during G6', () => {
  const diff = execFileSync('git', ['diff', '--name-only', 'origin/v3', '--', 'tests/harness/in-process-v3-server.mjs', 'apps/server/src/'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).trim();
  assert.equal(diff, '', `Frozen V3 golden baseline files were modified:\n${diff}`);
});

test('G6 (P1-2) Tier A: Real V3 + samples/{qm,v2} Golden Snapshot vs v2.2 9-item black-box diff = 0, 2x deterministic rebuild, restoreWithAuthority replay & source SHA-256 zero diff', async () => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-v22-g6-tiera-'));
  try {
    const sourceDir = path.join(rootTmp, 'v3-source');
    const fx = await buildTierAGoldenV3Fixture(sourceDir);
    const beforeSourceDigests = snapshotDirectoryDigests(sourceDir);
    assert.ok(beforeSourceDigests.size >= 10, 'Expected 4 SQLite DBs + secret.key + blobs + shared files');

    const targetDir1 = path.join(rootTmp, 'v22-target-1');
    const dryReportFile = path.join(rootTmp, 'dry-report.json');
    const dryRes = migrateV3ToV22({ sourceDir, targetDir: targetDir1, dryRun: true, reportPath: dryReportFile });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(fs.existsSync(targetDir1), false, '--dry-run must NOT create or touch --target');
    assert.equal(dryRes.integrity.bidirectionalDiffCount, 0);
    assert.equal(Object.keys(dryRes.kvPrefsCoverage).length, 16);

    const nonEmptyDir = path.join(rootTmp, 'non-empty-target');
    fs.mkdirSync(nonEmptyDir, { recursive: true });
    fs.writeFileSync(path.join(nonEmptyDir, 'sentinel.txt'), 'keep');
    assert.throws(
      () => migrateV3ToV22({ sourceDir, targetDir: nonEmptyDir }),
      (err) => err?.code === 'TARGET_DIR_NOT_EMPTY',
    );
    assert.equal(fs.readFileSync(path.join(nonEmptyDir, 'sentinel.txt'), 'utf8'), 'keep');

    const report1Path = path.join(rootTmp, 'report-1.json');
    const rep1 = migrateV3ToV22({ sourceDir, targetDir: targetDir1, reportPath: report1Path });
    assert.equal(rep1.ok, true);
    assert.equal(rep1.integrity.bidirectionalDiffCount, 0);
    assert.equal(rep1.integrity.pragmaIntegrityCheck, 'ok');
    assert.equal(rep1.integrity.pragmaForeignKeyCheckCount, 0);
    assert.equal(rep1.authorityPreservedInPlace.legacyReadOnly, true);
    assert.equal(rep1.authorityPreservedInPlace.erasureLedgerEnumUntouched, true);

    const targetDir2 = path.join(rootTmp, 'v22-target-2');
    const report2Path = path.join(rootTmp, 'report-2.json');
    const cliRun = spawnSync(
      process.execPath,
      [MIGRATOR_CLI, '--source', sourceDir, '--target', targetDir2, '--report', report2Path],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(cliRun.status, 0, `CLI failed: ${cliRun.stderr}`);
    const rep2 = JSON.parse(fs.readFileSync(report2Path, 'utf8'));
    assert.deepEqual(rep2.tables, rep1.tables, 'Two independent rebuilds must produce identical per-table migration counts');
    assert.deepEqual(rep2.chatTranscriptSplit, rep1.chatTranscriptSplit);
    assert.deepEqual(rep2.personalMerges, rep1.personalMerges);

    const afterSourceDigests = snapshotDirectoryDigests(sourceDir);
    assert.deepEqual(
      [...afterSourceDigests.entries()],
      [...beforeSourceDigests.entries()],
      'Source 4 DBs, blobs/, and shared/ SHA-256 digests MUST remain 100% untouched',
    );

    const authProbe = new DatabaseSync(path.join(targetDir1, 'authority.db'), { readOnly: true });
    const authLedgerSql = authProbe.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='erasure_ledger'").get().sql;
    assert.equal(authLedgerSql.includes("'entity'"), false, 'Pre-cutover authority.db erasure_ledger enum must stay untouched');
    authProbe.close();

    const svc = await listen(targetDir1, { allowLegacyReadOnly: true });
    try {
      const teacherJar = createV22CookieJar(svc.url);
      const tLogin = await teacherJar.post('/session', {
        space: fx.classANamespace,
        id: fx.teacherLin.id,
        password: fx.teacherLin.password,
        credential: fx.teacherLin.password,
      });
      assert.equal(tLogin.status, 200);

      const stuTokenJar = createV22CookieJar(svc.url);
      const sTokLogin = await stuTokenJar.post('/session', {
        space: fx.classANamespace,
        id: fx.stuA.id,
        linkToken: fx.stuA.linkToken,
      });
      assert.equal(sTokLogin.status, 200);

      const stuPwJar = createV22CookieJar(svc.url);
      const sPwLogin = await stuPwJar.post('/space/session', {
        space: fx.classANamespace,
        loginName: fx.stuA.loginName,
        credential: fx.stuA.spacePassword,
      });
      assert.equal(sPwLogin.status, 200);
      assert.equal(sPwLogin.data.id, fx.stuA.id);

      const personalJar = createV22CookieJar(svc.url);
      const pLogin = await personalJar.post('/personal/session', {
        loginName: 'p_self',
        password: fx.personalSelf.password,
      });
      assert.equal(pLogin.status, 200);
      assert.equal(pLogin.data.id, fx.personalSelf.accountId);
      assert.equal(pLogin.data.singleSession, true);

      const mcpTeacherSnap = await fetch(`${svc.url}/portal/snapshot`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${fx.teacherLin.mcpToken}` },
        body: JSON.stringify({}),
      });
      assert.equal(mcpTeacherSnap.status, 200);

      const mcpStudentGaps = await fetch(`${svc.url}/facets/gaps`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${fx.stuA.mcpToken}` },
        body: JSON.stringify({ includeCleared: true }),
      });
      assert.equal(mcpStudentGaps.status, 200);

      const tSnap = (await teacherJar.post('/portal/snapshot', { nowMs: Date.parse('2026-12-10T10:00:00.000Z') })).data;
      const sSnap = (await stuPwJar.post('/portal/snapshot', { nowMs: Date.parse('2026-12-10T10:00:00.000Z') })).data;
      const pSnap = (await personalJar.post('/portal/snapshot', { nowMs: Date.parse('2026-12-10T10:00:00.000Z') })).data;

      const wangJar = createV22CookieJar(svc.url);
      await wangJar.post('/session', {
        space: fx.classBNamespace,
        id: fx.teacherWang.id,
        password: fx.teacherWang.password,
        credential: fx.teacherWang.password,
      });
      const wSnap = (await wangJar.post('/portal/snapshot', {})).data;

      const blackBoxDiffs = [];

      if (pSnap.entities.some((e) => e.id.includes('memo_deleted_ghost')) || tSnap.entities.some((e) => e.id.includes('memo_deleted_ghost'))) {
        blackBoxDiffs.push('item1:resurrected_deleted_memo');
      }
      if (wSnap.runs.some((r) => r.runId === fx.runs.erasedRunB)) {
        blackBoxDiffs.push('item1:resurrected_erased_run');
      }

      const stuARosterIds = tSnap.roster.filter((m) => m.displayName === '张小明').map((m) => m.principalId);
      const stuBRosterIds = wSnap.roster.filter((m) => m.displayName === '张小明').map((m) => m.principalId);
      if (stuARosterIds.length !== 1 || stuBRosterIds.length !== 1 || stuARosterIds[0] === stuBRosterIds[0]) {
        blackBoxDiffs.push('item2:homonym_merged_or_missing');
      }
      if (
        pSnap.prefs.inkProfiles.length !== 3 ||
        pSnap.prefs.inkProfiles.find((p) => p.id === 'pen_shared')?.revision !== 3 ||
        pSnap.prefs.registeredDevices.length !== 2 ||
        Object.keys(pSnap.prefs.aiPrompts).length !== 2
      ) {
        blackBoxDiffs.push('item2:personal_dual_prefs_union_mismatch');
      }

      const tCourse = tSnap.courses.find((c) => c.courseId === fx.courseAId);
      const sCourse = sSnap.courses.find((c) => c.courseId === fx.courseAId);
      const countTree = (nodes) => (nodes ?? []).reduce((acc, n) => acc + 1 + countTree(n.children), 0);
      const tFlatCount = countTree(tCourse?.tree);
      const sFlatCount = countTree(sCourse?.tree);
      if (tFlatCount !== fx.v3Golden.teacherCourse.items.length || sFlatCount !== fx.v3Golden.studentCourse.items.length) {
        blackBoxDiffs.push(`item3:course_catalog_count_diff(${tFlatCount}/${sFlatCount})`);
      }
      if (
        tSnap.spaceSettings.aiSettings?.defaultMode !== 'socratic' ||
        tSnap.systemSettings?.['__system__:__admin__']?.personalInviteCode !== 'INVITE22' ||
        sSnap.prefs.aiConnections.length !== 1
      ) {
        blackBoxDiffs.push('item3:kv_or_ai_connection_mismatch');
      }

      const liJar = createV22CookieJar(svc.url);
      await liJar.post('/session', { space: fx.classANamespace, id: fx.stuLi.id, linkToken: fx.stuLi.linkToken });
      const liViewBefore = (await liJar.post('/view/interaction', { run: fx.runs.liDraft })).data;
      if (
        liViewBefore.phase !== 'IN_PROGRESS' ||
        liViewBefore.slots[0].draftMeta.studentFlag !== 'unsure' ||
        liViewBefore.slots[0].draftMeta.answeredOnce !== 0
      ) {
        blackBoxDiffs.push('item4:draft_unsure_or_answered_once_mismatch');
      }
      const liFirstWrite = (
        await liJar.post('/draft/progress', {
          run: fx.runs.liDraft,
          slot: 0,
          answerText: 'first answer after migration',
          studentFlag: 'unsure',
          activeDeltaSec: 8,
        })
      ).data;
      if (liFirstWrite.answeredOnce !== 1 || liFirstWrite.changeCount !== 0) {
        blackBoxDiffs.push('item4:answered_once_0_first_write_incremented_change_count');
      }

      const ordRollup = (await stuPwJar.post('/exam/rollup', { run: fx.runs.ord, slot: 0, policy: 'first_attempt' })).data;
      if (ordRollup.scoreAuto !== null || ordRollup.scoreSelf !== 10000) {
        blackBoxDiffs.push(`item4:ordering_self_review_coerced_scoreAuto(${ordRollup.scoreAuto})`);
      }
      const pracRunSnap = sSnap.runs.find((r) => r.runId === fx.runs.prac);
      if (
        pracRunSnap?.exposureWatermark < 2 ||
        pracRunSnap?.slotRollups?.[0]?.reflections?.length !== 2 ||
        pracRunSnap?.slotRollups?.[0]?.redPenLayer?.text !== 'RED_PEN_STROKE_V1'
      ) {
        blackBoxDiffs.push('item4:hints_reflections_or_red_pen_missing');
      }

      const courseRunSnap = sSnap.runs.find((r) => r.runId === fx.runs.course);
      if (
        !pracRunSnap ||
        !courseRunSnap ||
        pracRunSnap.runId === courseRunSnap.runId ||
        !tSnap.knowledgeEdges.some((e) => e.src === fx.lectureAId && e.dst === fx.unitPracticeId && e.kind === 'Explains')
      ) {
        blackBoxDiffs.push('item5:origin_lineage_or_explains_edge_mismatch');
      }

      const secretAsset = tSnap.attachments.find((a) => a.visibilitySlot === 'restricted');
      const publicAsset = tSnap.attachments.find((a) => a.visibilitySlot === 'public' && a.filename.endsWith('.pdf'));
      const tReadSecret = await teacherJar.getRaw(`/media_public/${secretAsset.mediaKey}`);
      const sReadSecret = await stuPwJar.getRaw(`/media_public/${secretAsset.mediaKey}`);
      const sReadPublic = await stuPwJar.getRaw(`/media_public/${publicAsset.mediaKey}`);
      if (tReadSecret.status !== 200 || sReadSecret.status !== 403 || sReadPublic.status !== 200 || tSnap.sharedLibrary.length !== 1) {
        blackBoxDiffs.push('item6:dual_pool_acl_or_shared_library_mismatch');
      }
      const stuAPrivateKey = sSnap.privateFiles[0];
      const liIdorRes = await liJar.post('/artifacts_principal', { key: stuAPrivateKey });
      if (liIdorRes.status !== 403) {
        blackBoxDiffs.push('item6:private_pool_idor_not_blocked');
      }

      if (
        tSnap.cognitive.learningReports.length !== 1 ||
        tSnap.cognitive.attemptReviews.length !== 1 ||
        tSnap.cognitive.teacherRubricProposals.length !== 1 ||
        tSnap.cognitive.studentCompanions.length !== 1 ||
        sSnap.cognitive.teacherRubricProposals.length !== 0 ||
        sSnap.calibrations.length !== 2
      ) {
        blackBoxDiffs.push('item7:cognitive_4way_split_or_calibrate_mismatch');
      }

      const frzStudentView = sSnap.runs.find((r) => r.runId === fx.runs.frozen)?.interaction;
      if (frzStudentView?.phase !== 'SUBMITTED_FROZEN' || frzStudentView?.score !== undefined) {
        blackBoxDiffs.push('item7:unreleased_frozen_run_leaked_score');
      }

      assert.deepEqual(blackBoxDiffs, [], `Expected 0 Golden Snapshot black-box diffs, got: ${blackBoxDiffs.join(', ')}`);
    } finally {
      await svc.close();
    }

    const restoreDrillDir = path.join(rootTmp, 'restore-replay-drill');
    fs.cpSync(targetDir1, restoreDrillDir, { recursive: true });

    cutoverLegacyAuthority(path.join(restoreDrillDir, 'authority.db'), path.join(restoreDrillDir, 'workspace.db'));
    const drillStores = openStores(restoreDrillDir);
    drillStores.store.append({
      namespaceId: fx.personalNamespace,
      eraseOpId: 'erase_post_cutover_personal_shadow',
      scope: { kind: 'subject', learnerOpaqueId: fx.personalSelf.shadowStudentId, erasedThroughSeq: 999999 },
      participants: ['workspace'],
    });
    drillStores.store.append({
      namespaceId: fx.classANamespace,
      eraseOpId: 'erase_post_cutover_entity',
      scope: { kind: 'entity', entityId: fx.lectureAId },
      participants: ['workspace'],
    });
    drillStores.close();

    restoreWithAuthority(restoreDrillDir);
    restoreWithAuthority(restoreDrillDir);

    const postReplayDb = new DatabaseSync(path.join(restoreDrillDir, 'workspace.db'), { readOnly: true });
    const survivingPersonal = postReplayDb.prepare('SELECT 1 FROM principals WHERE id=?').get(fx.personalSelf.accountId);
    assert.equal(survivingPersonal, undefined, 'Merged /p principal MUST be erased via NUL tombstone_key_index when legacy shadow student_id is tombstoned');
    assert.equal(fs.existsSync(path.join(restoreDrillDir, 'artifacts_principal', fx.personalSelf.accountId)), false);
    const erasedLecture = postReplayDb.prepare('SELECT 1 FROM entities WHERE space_id=? AND id=?').get(fx.classANamespace, fx.lectureAId);
    assert.equal(erasedLecture, undefined);
    const gateRow = postReplayDb.prepare('SELECT opened, active_erase_op_id FROM _erasure_gate WHERE id=1').get();
    assert.equal(gateRow.opened, 0);
    assert.equal(gateRow.active_erase_op_id, null);
    postReplayDb.close();
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
});

test('G6 (P1-2) Tier B: Historical change_count=NULL preservation, orphan sidecar quarantine report & broken-FK / missing-file / dead-table Fail-fast rollback', async () => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-v22-g6-tierb-'));
  try {
    const baseSource = path.join(rootTmp, 'base-v3');
    const fx = await buildTierAGoldenV3Fixture(baseSource);

    const b1Source = path.join(rootTmp, 'b1-source');
    fs.cpSync(baseSource, b1Source, { recursive: true });
    {
      const db = new DatabaseSync(path.join(b1Source, 'ownclass.db'));
      const ann = new DatabaseSync(path.join(b1Source, 'ownclass.annotation.db'));
      const cog = new DatabaseSync(path.join(b1Source, 'ownclass.cognitive.db'));
      db.prepare('UPDATE host_question_learning SET answered_once=1, change_count=NULL WHERE run_id=?').run(fx.runs.liDraft);
      db.prepare(
        "INSERT INTO host_question_learning(namespace_id,run_id,node_id,source,active_sec,change_count,student_flag,answered_once) VALUES(?,'run_ghost_999','n1','answer_draft',10,1,NULL,1)",
      ).run(fx.classANamespace);
      ann
        .prepare(
          "INSERT INTO node_annotations(scope_key,namespace_id,learner_opaque_id,run_id,node_id,origin_erasure_seq,revision,payload_schema_version,draft_json,updated_at_ms) VALUES('orphan_ann_1',?,'stu_ghost','run_ghost_999','n1',0,1,1,'{}',1000)",
        )
        .run(fx.classANamespace);
      cog
        .prepare("INSERT INTO asset_pin_ledger(namespace_id,artifact_id,revision,pinned_by_run_id,content_hash) VALUES(?,'art_ghost',1,'run_ghost_999','sha256:00')")
        .run(fx.classANamespace);
      db.close();
      ann.close();
      cog.close();
      checkpointAndCleanSqliteDir(b1Source);
    }

    const b1Target = path.join(rootTmp, 'b1-target');
    const b1Report = migrateV3ToV22({ sourceDir: b1Source, targetDir: b1Target });
    assert.equal(b1Report.ok, true);
    assert.ok(b1Report.quarantinedOrphans.length >= 3, `Expected >=3 quarantined orphans, got ${b1Report.quarantinedOrphans.length}`);

    const svcB1 = await listen(b1Target, { allowLegacyReadOnly: true });
    try {
      const liJar = createV22CookieJar(svcB1.url);
      await liJar.post('/session', { space: fx.classANamespace, id: fx.stuLi.id, linkToken: fx.stuLi.linkToken });
      const view = (await liJar.post('/view/interaction', { run: fx.runs.liDraft })).data;
      assert.equal(view.slots[0].draftMeta.answeredOnce, 1);
      assert.equal(view.slots[0].draftMeta.changeCount, null, 'Migrated historical change_count=NULL must stay null');
      const afterEdit = (
        await liJar.post('/draft/progress', {
          run: fx.runs.liDraft,
          slot: 0,
          answerText: 'edited answer on historical null change_count',
          studentFlag: 'unsure',
          activeDeltaSec: 6,
        })
      ).data;
      assert.equal(afterEdit.changeCount, null, 'Subsequent draft edits must NOT coerce historical NULL change_count to 0/1');
    } finally {
      await svcB1.close();
    }

    const b2Source = path.join(rootTmp, 'b2-dead-table');
    fs.cpSync(baseSource, b2Source, { recursive: true });
    {
      const cog = new DatabaseSync(path.join(b2Source, 'ownclass.cognitive.db'));
      cog
        .prepare(
          "INSERT INTO experiment_assignments(experiment_id,assignment_unit_id,namespace_id,learner_opaque_id,variant_group,policy_version,origin_erasure_seq,assigned_at_ms) VALUES('exp1','u1',?,'opq1','control','v1',0,1000)",
        )
        .run(fx.classANamespace);
      cog.close();
      checkpointAndCleanSqliteDir(b2Source);
    }
    const b2Target = path.join(rootTmp, 'b2-target');
    assert.throws(
      () => migrateV3ToV22({ sourceDir: b2Source, targetDir: b2Target }),
      (err) => err?.code === 'NON_EMPTY_DEAD_TABLE',
    );
    assert.equal(fs.existsSync(b2Target), false);

    const b3Source = path.join(rootTmp, 'b3-broken-fk');
    fs.cpSync(baseSource, b3Source, { recursive: true });
    {
      const db = new DatabaseSync(path.join(b3Source, 'ownclass.db'));
      db.prepare('PRAGMA foreign_keys = OFF').run();
      db.prepare(
        "INSERT INTO runs(run_id,namespace_id,schema_version,spec_id,spec_version,spec_integrity_digest,learner_id,learner_opaque_id,rollup_rule_version,status,run_json,created_at) VALUES('run_corrupt_fk',?,1,'missing_spec_999','1.0.0','sha256:0',?,'opq_bad',1,'active','{}','2026-12-10T00:00:00.000Z')",
      ).run(fx.classANamespace, fx.stuA.id);
      db.close();
      checkpointAndCleanSqliteDir(b3Source);
    }
    const b3Target = path.join(rootTmp, 'b3-target');
    assert.throws(
      () => migrateV3ToV22({ sourceDir: b3Source, targetDir: b3Target }),
      (err) => err?.code === 'BROKEN_CORE_FOREIGN_KEY',
    );
    assert.equal(fs.existsSync(b3Target), false);

    const b4Source = path.join(rootTmp, 'b4-missing-blob');
    fs.cpSync(baseSource, b4Source, { recursive: true });
    fs.rmSync(path.join(b4Source, 'blobs', 'attachments', 'teacher-key.pdf'));
    const b4Target = path.join(rootTmp, 'b4-target');
    assert.throws(
      () => migrateV3ToV22({ sourceDir: b4Source, targetDir: b4Target }),
      (err) => err?.code === 'MISSING_SOURCE_BLOB',
    );
    assert.equal(fs.existsSync(b4Target), false);

    const b5Source = path.join(rootTmp, 'b5-personal-cardinality');
    fs.cpSync(baseSource, b5Source, { recursive: true });
    {
      const db = new DatabaseSync(path.join(b5Source, 'ownclass.db'));
      db.prepare(
        "INSERT INTO host_students(student_id,namespace_id,display_name,login_token_hash,login_token_expires_at,created_at) VALUES('extra_shadow_stu',?,'影子二号','deadbeef_unique_hash','2027-01-01T00:00:00.000Z','2026-12-10T00:00:00.000Z')",
      ).run(fx.personalNamespace);
      db.close();
      checkpointAndCleanSqliteDir(b5Source);
    }
    const b5Target = path.join(rootTmp, 'b5-target');
    assert.throws(
      () => migrateV3ToV22({ sourceDir: b5Source, targetDir: b5Target }),
      (err) => err?.code === 'PERSONAL_CARDINALITY_VIOLATION',
    );
    assert.equal(fs.existsSync(b5Target), false);
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
});

function cloneScaleV3Corpus(baseSourceDir, destSourceDir, targetRunCount) {
  fs.cpSync(baseSourceDir, destSourceDir, { recursive: true });
  const db = new DatabaseSync(path.join(destSourceDir, 'ownclass.db'));
  const cog = new DatabaseSync(path.join(destSourceDir, 'ownclass.cognitive.db'));

  const templateHla = db.prepare("SELECT * FROM host_learning_attempts WHERE source_type='course' LIMIT 1").get()
    ?? db.prepare('SELECT * FROM host_learning_attempts LIMIT 1').get();
  const templateRun = db.prepare('SELECT * FROM runs WHERE run_id=?').get(templateHla.run_id);
  const templateFacts = db.prepare('SELECT * FROM facts WHERE run_id=? ORDER BY run_seq ASC').all(templateRun.run_id);
  const templateTr = cog.prepare('SELECT * FROM chat_session_transcripts LIMIT 1').get();

  const insRun = db.prepare(
    `INSERT INTO runs(
      run_id,namespace_id,schema_version,spec_id,spec_version,spec_integrity_digest,
      learner_id,learner_opaque_id,cohort_id,rollup_rule_version,policy_revision,deadline_revision,
      status,run_json,next_run_seq,created_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const insHla = db.prepare(
    `INSERT INTO host_learning_attempts(
      namespace_id,run_id,student_id,source_type,assignment_id,course_id,unit_id,started_at,submitted_at,attempt_no,feedback_mode
    ) VALUES(?,?,?,'course',NULL,NULL,?,?,?,?,'after_attempt')`,
  );
  const insFact = db.prepare(
    `INSERT INTO facts(
      fact_id,run_id,run_seq,kind,node_id,attempt_id,operation_id,execution_id,fact_json,recorded_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
  );
  const insQl = db.prepare(
    `INSERT INTO host_question_learning(
      namespace_id,run_id,node_id,source,active_sec,change_count,student_flag,answered_once
    ) VALUES(?,?,?,'v2_response',30,1,'unsure',1)`,
  );
  const insTr = cog.prepare(
    `INSERT INTO chat_session_transcripts(
      transcript_id,namespace_id,learner_opaque_id,origin_erasure_seq,content_json,created_at
    ) VALUES(?,?,?,?,?,?)`,
  );

  db.exec('BEGIN IMMEDIATE');
  for (let i = 1; i <= targetRunCount; i += 1) {
    const rid = `scale_run_${String(i).padStart(6, '0')}`;
    insRun.run(
      rid,
      templateRun.namespace_id,
      templateRun.schema_version,
      templateRun.spec_id,
      templateRun.spec_version,
      templateRun.spec_integrity_digest,
      templateRun.learner_id,
      templateRun.learner_opaque_id,
      null,
      templateRun.rollup_rule_version,
      templateRun.policy_revision,
      templateRun.deadline_revision,
      'settled',
      templateRun.run_json,
      templateRun.next_run_seq,
      templateRun.created_at,
    );
    insHla.run(
      templateRun.namespace_id,
      rid,
      templateRun.learner_id,
      templateHla.unit_id,
      templateHla.started_at,
      templateHla.submitted_at ?? templateRun.created_at,
      i + 10,
    );
    const factIdRemap = new Map(templateFacts.map((tf) => [tf.fact_id, `${rid}_f_${tf.run_seq}`]));
    for (const tf of templateFacts) {
      const clonedJson = JSON.parse(tf.fact_json);
      clonedJson.factId = factIdRemap.get(tf.fact_id);
      clonedJson.runId = rid;
      if (clonedJson.target?.deliveryId && factIdRemap.has(clonedJson.target.deliveryId)) {
        clonedJson.target = { ...clonedJson.target, deliveryId: factIdRemap.get(clonedJson.target.deliveryId) };
      }
      insFact.run(
        factIdRemap.get(tf.fact_id),
        rid,
        tf.run_seq,
        tf.kind,
        tf.node_id,
        tf.attempt_id ? `${rid}_${tf.attempt_id}` : null,
        `${rid}_op_${tf.run_seq}`,
        tf.execution_id,
        JSON.stringify(clonedJson),
        tf.recorded_at,
      );
    }
    if (templateFacts[0]?.node_id) {
      insQl.run(templateRun.namespace_id, rid, templateFacts[0].node_id);
    }
  }
  db.exec('COMMIT');

  cog.exec('BEGIN IMMEDIATE');
  for (let i = 1; i <= targetRunCount; i += 1) {
    insTr.run(
      `v2-history:scale_tr_${String(i).padStart(6, '0')}`,
      templateTr.namespace_id,
      templateTr.learner_opaque_id,
      0,
      templateTr.content_json,
      templateTr.created_at,
    );
  }
  cog.exec('COMMIT');

  db.close();
  cog.close();
  checkpointAndCleanSqliteDir(destSourceDir);
}

test('G6 (P1-2) Tier C: 10x scale clone streaming migration keeps peak RSS < 512 MB with near-constant memory slope relative to 1x', async () => {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-v22-g6-tierc-'));
  try {
    const baseSource = path.join(rootTmp, 'base-v3');
    await buildTierAGoldenV3Fixture(baseSource);

    const src1x = path.join(rootTmp, 'src-1x');
    const dst1x = path.join(rootTmp, 'dst-1x');
    const rep1xPath = path.join(rootTmp, 'rep-1x.json');
    cloneScaleV3Corpus(baseSource, src1x, 150);

    const src10x = path.join(rootTmp, 'src-10x');
    const dst10x = path.join(rootTmp, 'dst-10x');
    const rep10xPath = path.join(rootTmp, 'rep-10x.json');
    cloneScaleV3Corpus(baseSource, src10x, 1500);

    const run1x = spawnSync(
      process.execPath,
      [MIGRATOR_CLI, '--source', src1x, '--target', dst1x, '--page-size', '128', '--report', rep1xPath],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 120_000 },
    );
    assert.equal(run1x.status, 0, `1x CLI failed: ${run1x.stderr}`);
    const rep1x = JSON.parse(fs.readFileSync(rep1xPath, 'utf8'));

    const run10x = spawnSync(
      process.execPath,
      [MIGRATOR_CLI, '--source', src10x, '--target', dst10x, '--page-size', '128', '--report', rep10xPath],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 180_000 },
    );
    assert.equal(run10x.status, 0, `10x CLI failed: ${run10x.stderr}`);
    const rep10x = JSON.parse(fs.readFileSync(rep10xPath, 'utf8'));

    assert.equal(rep10x.integrity.pragmaIntegrityCheck, 'ok');
    assert.equal(rep10x.integrity.pragmaForeignKeyCheckCount, 0);
    assert.equal(rep10x.integrity.bidirectionalDiffCount, 0);
    assert.ok(rep10x.integrity.totalManifestRows >= 9000, `Expected >=9000 manifest rows at 10x scale, got ${rep10x.integrity.totalManifestRows}`);
    assert.ok(rep10x.peakRssMb < 512, `Expected 10x peak RSS < 512 MB, got ${rep10x.peakRssMb} MB`);

    const rssRatio = rep10x.peakRssMb / Math.max(1, rep1x.peakRssMb);
    const rssDeltaMb = rep10x.peakRssMb - rep1x.peakRssMb;
    assert.ok(
      rssRatio < 2.0 && rssDeltaMb < 160,
      `Expected near-constant streaming RSS slope (1x=${rep1x.peakRssMb} MB -> 10x=${rep10x.peakRssMb} MB, ratio=${rssRatio.toFixed(2)})`,
    );
  } finally {
    fs.rmSync(rootTmp, { recursive: true, force: true });
  }
});
