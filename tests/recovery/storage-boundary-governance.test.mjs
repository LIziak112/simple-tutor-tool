import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { DEVICE_ID_HEADER, DEVICE_INFO_HEADER } from '@tutor/contract';
import { createV3TestServer } from '../harness/in-process-v3-server.mjs';

const PRACTICE_MD = `---
kind: practice
unit: u_storage_gov
title: 存储边界治理练习
---

::::question{id=q1 type=choice difficulty=1}
1 + 1 = ?
- [x] 2
- [ ] 3
::::
`;

const LECTURE_ROOT_MD = `---
kind: lecture
title: 公开根讲义
---

# 公开根讲义

公开内容
`;

const LECTURE_SECRET_MD = `---
kind: lecture
title: 隐藏分节讲义
---

# 隐藏分节讲义

绝密分节内容
`;

const LECTURE_FUTURE_MD = `---
kind: lecture
title: 2099定时讲义
---

# 2099定时讲义

定时未开放内容
`;

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function extractCookieToken(cookiePair) {
  const eq = cookiePair.indexOf('=');
  return eq >= 0 ? decodeURIComponent(cookiePair.slice(eq + 1)) : cookiePair;
}

test('PR-C [C1/C2/C3]: fail-closed authz KV parsing, ghost session revocation, and tolerant cognitive/ink/learning deserialization', async (t) => {
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));

  const srv = createV3TestServer({
    initialTime: '2026-12-11T08:00:00.000Z',
  });
  t.after(async () => {
    console.warn = origWarn;
    await srv.dispose();
  });
  await srv.restart();

  async function rawJson(cookie, portal, url, { method = 'GET', body, extraHeaders = {} } = {}) {
    const res = await srv.fetch(url, {
      method,
      headers: {
        ...(cookie ? { cookie, 'x-portal': portal } : {}),
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
        ...extraHeaders,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { throw new Error(`${method} ${url} returned non-JSON (${res.status}): ${text}`); }
    return { status: res.status, json, setCookie: res.headers.getSetCookie?.() ?? [] };
  }

  const setupRes = await rawJson('', 'teacher', '/api/public/teacher/setup', {
    method: 'POST',
    body: { loginName: 'gov_teacher', password: 'Testing-only-123!' },
  });
  assert.equal(setupRes.status, 201, JSON.stringify(setupRes.json));
  // Create a second login session so setup session stays NULL-device unassigned while tCookie binds currentDeviceId
  const loginRes = await rawJson('', 'teacher', '/api/public/teacher/login', {
    method: 'POST',
    body: { loginName: 'gov_teacher', password: 'Testing-only-123!' },
  });
  assert.equal(loginRes.status, 200, JSON.stringify(loginRes.json));
  const tCookie = loginRes.setCookie[0].split(';')[0];
  const tToken = extractCookieToken(tCookie);
  const tTokenHash = hashToken(tToken);

  const db = srv.instance().handle.app.kernel.store.db;
  const cogStore = srv.instance().cognitiveStore;
  const sessionStore = srv.instance().sessionStore;

  const tSessionRow = db
    .prepare('SELECT subject_id, namespace_id FROM host_sessions WHERE token_hash = ?')
    .get(tTokenHash);
  assert.ok(tSessionRow);
  const namespaceId = tSessionRow.namespace_id;
  const teacherId = tSessionRow.subject_id;

  // ---------------------------------------------------------------------------
  // [C3] Session device_id self-heal, ghost non-UUID session accounting & revocation, and dirty logout
  // ---------------------------------------------------------------------------
  db.prepare('UPDATE host_sessions SET device_id = ? WHERE token_hash = ?').run('legacy-non-uuid-current', tTokenHash);

  const ghostSessionNonUuid = sessionStore.createSession({
    subjectType: 'teacher',
    subjectId: teacherId,
    namespaceId,
    nowIso: '2026-12-11T08:00:00.000Z',
  });
  db.prepare('UPDATE host_sessions SET device_id = ? WHERE token_hash = ?').run(
    'ghost-ipad-v2',
    hashToken(ghostSessionNonUuid.token),
  );

  const orphanUuid = '99999999-9999-4999-8999-999999999999';
  const ghostSessionOrphanUuid = sessionStore.createSession({
    subjectType: 'teacher',
    subjectId: teacherId,
    namespaceId,
    deviceId: orphanUuid,
    nowIso: '2026-12-11T08:00:00.000Z',
  });

  const currentDeviceId = '11111111-1111-4111-8111-111111111111';
  const devicesRes = await rawJson(tCookie, 'teacher', '/api/teacher/devices', {
    extraHeaders: {
      [DEVICE_ID_HEADER]: currentDeviceId,
      [DEVICE_INFO_HEADER]: JSON.stringify({
        deviceId: currentDeviceId,
        type: 'tablet',
        os: 'iPadOS',
        browser: 'Safari',
        standalone: true,
      }),
    },
  });
  assert.equal(devicesRes.status, 200, JSON.stringify(devicesRes.json));
  assert.equal(devicesRes.json.data.currentDeviceId, currentDeviceId);
  assert.equal(devicesRes.json.data.devices.length, 1);
  assert.equal(devicesRes.json.data.devices[0].activeSessionCount, 1);
  // 1 setup session (NULL device_id) + 1 non-UUID ghost + 1 unregistered UUID ghost = 3 unassigned sessions!
  assert.equal(devicesRes.json.data.unassignedSessionCount, 3);

  const revokeUnassignedRes = await rawJson(
    tCookie,
    'teacher',
    '/api/teacher/devices/unassigned-sessions/revoke',
    { method: 'POST', body: {} },
  );
  assert.equal(revokeUnassignedRes.status, 200);
  assert.equal(revokeUnassignedRes.json.data.revoked, 3);
  assert.equal(sessionStore.findByToken(ghostSessionNonUuid.token, '2026-12-11T08:00:00.000Z'), null);
  assert.equal(sessionStore.findByToken(ghostSessionOrphanUuid.token, '2026-12-11T08:00:00.000Z'), null);
  assert.ok(sessionStore.findByToken(tToken, '2026-12-11T08:00:00.000Z'));

  const afterRevokeDevices = await rawJson(tCookie, 'teacher', '/api/teacher/devices', {
    extraHeaders: { [DEVICE_ID_HEADER]: currentDeviceId },
  });
  assert.equal(afterRevokeDevices.status, 200);
  assert.equal(afterRevokeDevices.json.data.unassignedSessionCount, 0);

  // Dirty `is_personal_account` row on logout does not throw 500
  const dirtyLogoutSession = sessionStore.createSession({
    subjectType: 'teacher',
    subjectId: teacherId,
    namespaceId,
    nowIso: '2026-12-11T08:00:00.000Z',
  });
  db.prepare('UPDATE host_sessions SET is_personal_account = 99 WHERE token_hash = ?').run(
    hashToken(dirtyLogoutSession.token),
  );
  const teacherCookieName = tCookie.split('=')[0];
  const dirtyCookie = `${teacherCookieName}=${encodeURIComponent(dirtyLogoutSession.token)}`;
  const dirtyLogoutRes = await rawJson(dirtyCookie, 'teacher', '/api/teacher/logout', {
    method: 'POST',
    body: {},
  });
  assert.equal(dirtyLogoutRes.status, 200);
  assert.equal(
    db.prepare('SELECT 1 FROM host_sessions WHERE token_hash = ?').get(hashToken(dirtyLogoutSession.token)),
    undefined,
  );

  // ---------------------------------------------------------------------------
  // [C3] Corrupt `ink_profiles` ("null" and malformed JSON) survives GET/POST/PUT/DELETE
  // ---------------------------------------------------------------------------
  db.prepare(
    `INSERT INTO host_kv_prefs (namespace_id, scope_id, pref_key, value_json, updated_at)
     VALUES (?, ?, 'ink_profiles', 'null', '2026-12-11T08:00:00.000Z')
     ON CONFLICT(namespace_id, scope_id, pref_key) DO UPDATE SET value_json = excluded.value_json`,
  ).run(namespaceId, teacherId);

  const getNullInk = await rawJson(tCookie, 'teacher', '/api/teacher/ink-profiles');
  assert.equal(getNullInk.status, 200);
  assert.deepEqual(getNullInk.json.data, { profiles: [] });

  const postInkOnNull = await rawJson(tCookie, 'teacher', '/api/teacher/ink-profiles', {
    method: 'POST',
    body: { name: '自愈钢笔', config: { smoothing: 0.5 } },
  });
  assert.equal(postInkOnNull.status, 201);
  const createdInkId = postInkOnNull.json.data.id;

  db.prepare(
    "UPDATE host_kv_prefs SET value_json = '{corrupt' WHERE namespace_id = ? AND scope_id = ? AND pref_key = 'ink_profiles'",
  ).run(namespaceId, teacherId);
  const delInkOnCorrupt = await rawJson(tCookie, 'teacher', `/api/teacher/ink-profiles/${createdInkId}`, {
    method: 'DELETE',
  });
  assert.equal(delInkOnCorrupt.status, 200);

  // ---------------------------------------------------------------------------
  // [C1] Directional Fail-Closed `course_item_parents`, `course_item_publish_at`, `course_meta`, `student_meta`
  // ---------------------------------------------------------------------------
  const unitImp = (
    await rawJson(tCookie, 'teacher', '/api/teacher/import/commit', {
      method: 'POST',
      body: { markdown: PRACTICE_MD, filename: 'practice.md' },
    })
  ).json.data;
  const rootLecImp = (
    await rawJson(tCookie, 'teacher', '/api/teacher/import/commit', {
      method: 'POST',
      body: { markdown: LECTURE_ROOT_MD, filename: 'root.md' },
    })
  ).json.data;
  const secretLecImp = (
    await rawJson(tCookie, 'teacher', '/api/teacher/import/commit', {
      method: 'POST',
      body: { markdown: LECTURE_SECRET_MD, filename: 'secret.md' },
    })
  ).json.data;
  const futureLecImp = (
    await rawJson(tCookie, 'teacher', '/api/teacher/import/commit', {
      method: 'POST',
      body: { markdown: LECTURE_FUTURE_MD, filename: 'future.md' },
    })
  ).json.data;

  const rootLectureId = (rootLecImp.lectures?.[0]?.id ?? rootLecImp.lectureIds?.[0]);
  const secretLectureId = (secretLecImp.lectures?.[0]?.id ?? secretLecImp.lectureIds?.[0]);
  const futureLectureId = (futureLecImp.lectures?.[0]?.id ?? futureLecImp.lectureIds?.[0]);

  const course = (
    await rawJson(tCookie, 'teacher', '/api/teacher/courses', {
      method: 'POST',
      body: { name: '权限防泄露课程' },
    })
  ).json.data;
  const stuCreated = (
    await rawJson(tCookie, 'teacher', '/api/teacher/students', {
      method: 'POST',
      body: { displayName: '测试学生甲' },
    })
  ).json.data;
  const publicStuId = stuCreated.student.id;
  const sLoginRes = await rawJson('', 'student', `/api/public/s/${encodeURIComponent(stuCreated.linkToken)}`);
  assert.equal(sLoginRes.status, 200);
  const sCookie = sLoginRes.setCookie[0].split(';')[0];
  const sTokenHash = hashToken(extractCookieToken(sCookie));
  const internalStudentId = db.prepare('SELECT subject_id FROM host_sessions WHERE token_hash = ?').get(sTokenHash).subject_id;

  assert.equal(
    (
      await rawJson(tCookie, 'teacher', `/api/teacher/courses/${course.id}/members`, {
        method: 'POST',
        body: { studentIds: [publicStuId] },
      })
    ).status,
    200,
  );

  // Add root lecture, future lecture, practice unit, and hidden section + secret child lecture
  const addItems = await rawJson(tCookie, 'teacher', `/api/teacher/courses/${course.id}/items`, {
    method: 'POST',
    body: {
      items: [
        { kind: 'lecture', refId: rootLectureId },
        { kind: 'lecture', refId: futureLectureId },
        { kind: 'unit', refId: unitImp.unitId },
        { kind: 'section', title: '教师隐藏备课夹' },
        { kind: 'lecture', refId: secretLectureId },
      ],
      visible: true,
    },
  });
  assert.equal(addItems.status, 201, JSON.stringify(addItems.json));

  const detailBefore = (await rawJson(tCookie, 'teacher', `/api/teacher/courses/${course.id}`)).json.data;
  const sectionItem = detailBefore.items.find((it) => it.kind === 'section');
  const secretItem = detailBefore.items.find((it) => it.refId === secretLectureId);
  const futureItem = detailBefore.items.find((it) => it.refId === futureLectureId);
  const rootItem = detailBefore.items.find((it) => it.refId === rootLectureId);

  // Move secretItem into sectionItem, hide sectionItem, and schedule futureItem to 2099
  const moveRes = await rawJson(tCookie, 'teacher', `/api/teacher/courses/${course.id}/catalog`, {
    method: 'POST',
    body: { action: 'move', ids: [secretItem.id], parentId: sectionItem.id },
  });
  assert.equal(moveRes.status, 200);
  assert.equal(
    (
      await rawJson(tCookie, 'teacher', `/api/teacher/course-items/${sectionItem.id}`, {
        method: 'PATCH',
        body: { visible: false },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await rawJson(tCookie, 'teacher', `/api/teacher/course-items/${futureItem.id}`, {
        method: 'PATCH',
        body: { publishAt: '2099-01-01T00:00:00.000Z' },
      })
    ).status,
    200,
  );

  // Baseline check: student sees ONLY rootItem and unit, NOT secretItem or futureItem
  const stuCourseClean = await rawJson(sCookie, 'student', `/api/student/courses/${course.id}`);
  assert.equal(stuCourseClean.status, 200);
  assert.deepEqual(
    stuCourseClean.json.data.items.map((i) => i.refId).sort(),
    [rootLectureId, unitImp.unitId].sort(),
  );

  // 1) Corrupt `course_item_parents` entry for `secretItem.id` (invalid parent UUID, then non-section parent)
  for (const badParent of ['not-a-valid-uuid', rootItem.id, '88888888-8888-4888-8888-888888888888']) {
    db.prepare(
      "UPDATE host_kv_prefs SET value_json = ? WHERE namespace_id = ? AND scope_id = ? AND pref_key = 'course_item_parents'",
    ).run(JSON.stringify({ [secretItem.id]: badParent, [rootItem.id]: null }), namespaceId, course.id);

    const stuDetail = await rawJson(sCookie, 'student', `/api/student/courses/${course.id}`);
    assert.equal(stuDetail.status, 200);
    assert.equal(
      stuDetail.json.data.items.some((i) => i.refId === secretLectureId),
      false,
      `secret lecture must never promote to root when parent=${badParent}`,
    );
    assert.equal(
      stuDetail.json.data.items.some((i) => i.refId === rootLectureId),
      true,
      'valid sibling root lecture remains visible during entry-level isolation',
    );
    const directSecret = await rawJson(sCookie, 'student', `/api/student/lectures/${secretLectureId}`);
    assert.equal(directSecret.status, 404);
    const teacherDetail = await rawJson(tCookie, 'teacher', `/api/teacher/courses/${course.id}`);
    assert.equal(teacherDetail.status, 200);
  }

  // 2) Corrupt whole `course_item_parents` JSON -> student fail-closed `items = []`, teacher falls back cleanly
  db.prepare(
    "UPDATE host_kv_prefs SET value_json = '{corrupt-parents' WHERE namespace_id = ? AND scope_id = ? AND pref_key = 'course_item_parents'",
  ).run(namespaceId, course.id);
  const stuWholeCorrupt = await rawJson(sCookie, 'student', `/api/student/courses/${course.id}`);
  assert.equal(stuWholeCorrupt.status, 200);
  assert.deepEqual(stuWholeCorrupt.json.data.items, []);
  const teacherWholeCorrupt = await rawJson(tCookie, 'teacher', `/api/teacher/courses/${course.id}`);
  assert.equal(teacherWholeCorrupt.status, 200);

  // Restore valid parent map before testing `course_item_publish_at`
  db.prepare(
    "UPDATE host_kv_prefs SET value_json = ? WHERE namespace_id = ? AND scope_id = ? AND pref_key = 'course_item_parents'",
  ).run(JSON.stringify({ [secretItem.id]: sectionItem.id }), namespaceId, course.id);

  // 3) Corrupt `course_item_publish_at` -> NEVER becomes immediate `null` publish!
  for (const badPublishJson of ['"not-an-iso-timestamp"', '{broken-publish', '12345']) {
    db.prepare(
      "UPDATE host_kv_prefs SET value_json = ? WHERE namespace_id = ? AND scope_id = ? AND pref_key = 'course_item_publish_at'",
    ).run(badPublishJson, namespaceId, futureItem.id);

    const stuCourse = await rawJson(sCookie, 'student', `/api/student/courses/${course.id}`);
    assert.equal(stuCourse.status, 200);
    assert.equal(stuCourse.json.data.items.some((i) => i.refId === futureLectureId), false);
    const stuFutureDirect = await rawJson(sCookie, 'student', `/api/student/lectures/${futureLectureId}`);
    assert.equal(stuFutureDirect.status, 404);
    const tCourse = await rawJson(tCookie, 'teacher', `/api/teacher/courses/${course.id}`);
    assert.equal(tCourse.status, 200);
    assert.equal(tCourse.json.data.items.find((i) => i.id === futureItem.id).status, 'scheduled');
  }

  // 4) Corrupt `course_meta` -> fail-closed archived for student, 200 repairable for teacher
  db.prepare(
    `INSERT INTO host_kv_prefs (namespace_id, scope_id, pref_key, value_json, updated_at)
     VALUES (?, ?, 'course_meta', '{corrupt-course-meta', '2026-12-11T08:00:00.000Z')
     ON CONFLICT(namespace_id, scope_id, pref_key) DO UPDATE SET value_json = excluded.value_json`,
  ).run(namespaceId, course.id);

  const stuCoursesWhenMetaCorrupt = await rawJson(sCookie, 'student', '/api/student/courses');
  assert.equal(stuCoursesWhenMetaCorrupt.status, 200);
  assert.deepEqual(stuCoursesWhenMetaCorrupt.json.data.courses, []);
  const stuCourseDirectDenied = await rawJson(sCookie, 'student', `/api/student/courses/${course.id}`);
  assert.equal(stuCourseDirectDenied.status, 403);

  const teacherActiveCourses = await rawJson(tCookie, 'teacher', '/api/teacher/courses');
  assert.equal(teacherActiveCourses.status, 200);
  assert.deepEqual(teacherActiveCourses.json.data.courses, []);
  const teacherArchivedCourses = await rawJson(tCookie, 'teacher', '/api/teacher/courses?archived=true');
  assert.equal(teacherArchivedCourses.status, 200);
  assert.equal(teacherArchivedCourses.json.data.courses.find((c) => c.id === course.id).archived, true);
  const teacherCourseDetailOnCorruptMeta = await rawJson(tCookie, 'teacher', `/api/teacher/courses/${course.id}`);
  assert.equal(teacherCourseDetailOnCorruptMeta.status, 200);
  assert.equal(teacherCourseDetailOnCorruptMeta.json.data.archived, true);
  const teacherMatrixOnCorruptMeta = await rawJson(tCookie, 'teacher', '/api/teacher/analytics/overview');
  assert.equal(teacherMatrixOnCorruptMeta.status, 200);

  // Teacher repairs course_meta via PATCH
  const repairCourseRes = await rawJson(tCookie, 'teacher', `/api/teacher/courses/${course.id}`, {
    method: 'PATCH',
    body: { archived: false },
  });
  assert.equal(repairCourseRes.status, 200);
  assert.equal(repairCourseRes.json.data.archived, false);

  // ---------------------------------------------------------------------------
  // [C2 & C3] Corrupt `chat_session_transcripts` (ai_task_*, attempt_review_*, learning-report:*) & `metadata_json`
  // ---------------------------------------------------------------------------
  // Start and submit a course unit attempt so we also test corrupt `host_legacy_response_metadata`
  const openAttempt = await rawJson(
    sCookie,
    'student',
    `/api/student/courses/${course.id}/units/${unitImp.unitId}/attempt`,
    { method: 'POST', body: {} },
  );
  assert.equal(openAttempt.status, 200, JSON.stringify(openAttempt.json));
  const { runId, attemptId } = openAttempt.json.data;

  db.prepare(
    `INSERT INTO host_question_learning (namespace_id, run_id, node_id, source, active_sec, change_count, student_flag, answered_once)
     VALUES (?, ?, 'q1', 'v2_response', 12, 1, 'unsure', 1)`,
  ).run(namespaceId, runId);
  db.prepare(
    `INSERT INTO host_legacy_response_metadata (namespace_id, run_id, node_id, metadata_json)
     VALUES (?, ?, 'q1', '{corrupt-metadata-json')`,
  ).run(namespaceId, runId);

  const recordsOnCorruptMeta = await rawJson(sCookie, 'student', '/api/student/records');
  assert.equal(recordsOnCorruptMeta.status, 200);
  const contextOnCorruptMeta = await rawJson(sCookie, 'student', `/api/student/attempts/${attemptId}/context`);
  assert.equal(contextOnCorruptMeta.status, 200);
  const teacherAttemptsOnCorruptMeta = await rawJson(tCookie, 'teacher', '/api/teacher/attempts');
  assert.equal(teacherAttemptsOnCorruptMeta.status, 200);

  // Inject corrupt cognitive transcripts for the student's opaque learner ID
  srv.instance().ensureHostPrincipalsBound();
  const learnerOpaqueId = srv
    .instance()
    .handle.app.kernel.engine.getPrincipalOpaqueId(namespaceId, internalStudentId);
  assert.ok(learnerOpaqueId);
  const badReportUuid = '77777777-7777-4777-8777-777777777777';
  const badReviewUuid = '66666666-6666-4666-8666-666666666666';
  const insertTranscript = cogStore
    .getDb()
    .prepare(
      'INSERT INTO chat_session_transcripts (transcript_id, namespace_id, learner_opaque_id, origin_erasure_seq, content_json, created_at) VALUES (?, ?, ?, 1, ?, ?)',
    );
  insertTranscript.run('ai_task_corrupt_1', namespaceId, learnerOpaqueId, '{corrupt', '2026-12-11T08:01:00.000Z');
  insertTranscript.run(`attempt_review_${badReviewUuid}`, namespaceId, learnerOpaqueId, '{corrupt', '2026-12-11T08:01:01.000Z');
  insertTranscript.run(
    'attempt_review_bad_schema',
    namespaceId,
    learnerOpaqueId,
    JSON.stringify({ kind: 'attempt_review', schemaVersion: 999 }),
    '2026-12-11T08:01:02.000Z',
  );
  insertTranscript.run(`learning-report:${badReportUuid}`, namespaceId, learnerOpaqueId, '{corrupt', '2026-12-11T08:01:03.000Z');
  insertTranscript.run(
    'learning-report:bad_schema',
    namespaceId,
    learnerOpaqueId,
    JSON.stringify({ state: 'published', broken: true }),
    '2026-12-11T08:01:04.000Z',
  );

  assert.equal((await rawJson(sCookie, 'student', '/api/student/ai/queue-summary')).status, 200);
  assert.equal((await rawJson(sCookie, 'student', '/api/student/ai/tasks')).status, 200);

  const reviewsList = await rawJson(sCookie, 'student', '/api/student/ai/attempt-reviews');
  assert.equal(reviewsList.status, 200);
  assert.deepEqual(reviewsList.json.data.tasks, []);
  const corruptReviewDetail = await rawJson(sCookie, 'student', `/api/student/ai/attempt-reviews/${badReviewUuid}`);
  assert.equal(corruptReviewDetail.status, 404);

  const stuReportsList = await rawJson(sCookie, 'student', '/api/student/reports');
  assert.equal(stuReportsList.status, 200);
  assert.deepEqual(stuReportsList.json.data.reports, []);
  const corruptReportDetail = await rawJson(sCookie, 'student', `/api/student/reports/${badReportUuid}`);
  assert.equal(corruptReportDetail.status, 404);
  const teacherReportsList = await rawJson(tCookie, 'teacher', `/api/teacher/students/${publicStuId}/reports`);
  assert.equal(teacherReportsList.status, 200);

  // Finally, corrupt `student_meta` -> fail-closed blocks student session immediately while teacher endpoints stay 200!
  db.prepare(
    `INSERT INTO host_kv_prefs (namespace_id, scope_id, pref_key, value_json, updated_at)
     VALUES (?, ?, 'student_meta', '{corrupt-student-meta', '2026-12-11T08:02:00.000Z')
     ON CONFLICT(namespace_id, scope_id, pref_key) DO UPDATE SET value_json = excluded.value_json`,
  ).run(namespaceId, internalStudentId);

  const blockedStudentRes = await rawJson(sCookie, 'student', '/api/student/courses');
  assert.equal(blockedStudentRes.status, 401);
  const teacherStudentAnalytics = await rawJson(tCookie, 'teacher', `/api/teacher/analytics/student/${publicStuId}`);
  assert.equal(teacherStudentAnalytics.status, 200);
  const teacherStudentReports = await rawJson(tCookie, 'teacher', `/api/teacher/students/${publicStuId}/reports`);
  assert.equal(teacherStudentReports.status, 200);

  assert.ok(warnings.some((w) => w.includes('host_kv_prefs_deserialization_failed')));
  assert.ok(warnings.some((w) => w.includes('cognitive_store_deserialization_failed')));
  assert.ok(warnings.some((w) => w.includes('question_learning_deserialization_failed')));
});
