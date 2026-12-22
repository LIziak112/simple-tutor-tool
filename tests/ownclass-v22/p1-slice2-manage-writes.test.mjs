import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { listen } from '../../apps/server/v22/server.mjs';

function createJar(baseUrl) {
  let cookie = '';
  return {
    getCookie: () => cookie,
    async postJson(route, body) {
      const res = await fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      });
      const sc = res.headers.getSetCookie?.() ?? [];
      if (sc.length > 0) cookie = sc.map((c) => c.split(';')[0]).join('; ');
      const text = await res.text();
      return { status: res.status, headers: res.headers, data: text ? JSON.parse(text) : null };
    },
    async postForm(route, formData) {
      const res = await fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: { ...(cookie ? { cookie } : {}) },
        body: formData,
      });
      const sc = res.headers.getSetCookie?.() ?? [];
      if (sc.length > 0) cookie = sc.map((c) => c.split(';')[0]).join('; ');
      const text = await res.text();
      return { status: res.status, headers: res.headers, data: text ? JSON.parse(text) : null };
    },
    async postRaw(route, body) {
      const res = await fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      });
      return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
    },
    async getRaw(route) {
      const res = await fetch(`${baseUrl}${route}`, {
        method: 'GET',
        headers: { ...(cookie ? { cookie } : {}) },
      });
      return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
    },
  };
}

test('Slice 2 Backend Write Gateways: Teacher org/content/course/assignment/media/attachment, Personal manage, Admin teachers & signed ZIP backup/restore across restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-v22-slice2-'));
  try {
    const srv = await listen(dir, { allowLegacyReadOnly: true });
    let createdCourseUuid = '';
    let createdStudentUuid = '';
    let issuedLinkToken = '';
    let backupZipBytes = null;

    try {
      // 1. Public setupTeacher initializes first admin teacher
      const adminTeacherJar = createJar(srv.url);
      const setupRes = await adminTeacherJar.postJson('/portal/mutate', {
        op: 'public.setupTeacher',
        params: { loginName: 'teacher_alpha', password: 'AlphaPassword#2026' },
      });
      assert.equal(setupRes.status, 200);
      assert.equal(setupRes.data.ok, true);
      assert.equal(setupRes.data.data.isAdmin, true);

      // 2. Teacher imports practice unit & lecture, creates library folder, creates course, uploads attachment & media
      const folderRes = await adminTeacherJar.postJson('/portal/mutate', {
        op: 'teacher.createLibraryFolder',
        params: { name: '七年级代数' },
      });
      assert.equal(folderRes.status, 200);
      const folderId = folderRes.data.data.id;

      const unitMd = [
        '---',
        'kind: practice',
        'unit: 一元一次方程提高练习',
        'topic: 方程',
        '---',
        '',
        '::::question{type=choice difficulty=2 knowledge="移项"}',
        '解方程 $2x + 3 = 7$，则 $x$ 的值为？',
        '',
        '- [ ] 1',
        '- [x] 2',
        '::::',
        '',
        '::::question{type=solve difficulty=3 knowledge="应用题"}',
        '请写出列方程解应用题的完整步骤。',
        '',
        ':::solution',
        '审、设、列、解、验、答。',
        ':::',
        '::::',
      ].join('\n');

      const previewRes = await adminTeacherJar.postJson('/portal/mutate', {
        op: 'teacher.previewImport',
        params: { markdown: unitMd, filename: 'eq-unit-1.md', folderId },
      });
      assert.equal(previewRes.status, 200);
      assert.equal(previewRes.data.data.summary.questionCount, 2);

      const commitRes = await adminTeacherJar.postJson('/portal/mutate', {
        op: 'teacher.commitImport',
        params: { markdown: unitMd, filename: 'eq-unit-1.md', folderId },
      });
      assert.equal(commitRes.status, 200);
      assert.equal(commitRes.data.data.questions.inserted, 2);
      const importedUnitId = commitRes.data.data.units[0].id;

      // Publish unit to shared library
      const pubShared = await adminTeacherJar.postJson('/portal/mutate', {
        op: 'teacher.publishUnitToShared',
        params: { id: importedUnitId },
      });
      assert.equal(pubShared.status, 200);
      assert.match(pubShared.data.data.filename, /\.md$/);

      // Create student & reset passwordless link
      const stuCreate = await adminTeacherJar.postJson('/portal/mutate', {
        op: 'teacher.createStudent',
        params: { displayName: '李小明', loginName: 'lixiaoming' },
      });
      assert.equal(stuCreate.status, 200);
      assert.ok(stuCreate.data.data.initialPassword);
      assert.ok(stuCreate.data.data.student.linkToken);
      createdStudentUuid = stuCreate.data.data.student.id;

      const linkReset = await adminTeacherJar.postJson('/portal/mutate', {
        op: 'teacher.resetStudentLink',
        params: { id: createdStudentUuid },
      });
      assert.equal(linkReset.status, 200);
      issuedLinkToken = linkReset.data.data.linkToken;

      // Create course, add imported unit item, and upload PDF attachment
      const crsRes = await adminTeacherJar.postJson('/portal/mutate', {
        op: 'teacher.createCourse',
        params: { title: '秋季数学提高班', description: '核心代数专题' },
      });
      assert.equal(crsRes.status, 200);
      createdCourseUuid = crsRes.data.data.id;

      const addItemsRes = await adminTeacherJar.postJson('/portal/mutate', {
        op: 'teacher.addCourseItems',
        params: {
          courseId: createdCourseUuid,
          request: { items: [{ kind: 'unit', refId: importedUnitId }], visible: true },
        },
      });
      assert.equal(addItemsRes.status, 200);
      assert.equal(addItemsRes.data.data.added.length, 1);

      const attForm = new FormData();
      attForm.append('file', new Blob(['%PDF-1.4\nSample Teaching Handout\n%%EOF'], { type: 'application/pdf' }), '讲义导学案.pdf');
      attForm.append('courseId', createdCourseUuid);
      attForm.append('visibility', 'students');
      const attUp = await adminTeacherJar.postForm('/portal/upload-attachment', attForm);
      assert.equal(attUp.status, 201);
      assert.equal(attUp.data.data.format, 'pdf');

      const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      const mediaForm = new FormData();
      mediaForm.append('file', new Blob([pngHeader], { type: 'image/png' }), 'figure.png');
      const mediaUp = await adminTeacherJar.postForm('/portal/upload-media', mediaForm);
      assert.equal(mediaUp.status, 200);
      assert.match(mediaUp.data.data.src, /^blobs\/media\/[0-9a-f]{64}\.png$/);

      // Assign homework to student
      const asgCreate = await adminTeacherJar.postJson('/portal/mutate', {
        op: 'teacher.createAssignment',
        params: {
          title: '第一讲课后作业',
          courseId: createdCourseUuid,
          unitIds: [importedUnitId],
          studentIds: [createdStudentUuid],
          answerRelease: 'on_submit',
        },
      });
      assert.equal(asgCreate.status, 200);
      assert.equal(asgCreate.data.data.assignments.length, 1);
      assert.equal(asgCreate.data.data.assignments[0].totalQuestionCount, 2);

      // Student logs in via passwordless linkToken and sees assigned homework & course attachment
      const stuJar = createJar(srv.url);
      const stuLogin = await stuJar.postJson('/space/session', { linkToken: issuedLinkToken });
      assert.equal(stuLogin.status, 200);
      const stuAsgs = await stuJar.postJson('/portal/query', { op: 'student.assignments', params: {} });
      assert.equal(stuAsgs.data.data.assignments.length, 1);
      assert.equal(stuAsgs.data.data.assignments[0].title, '第一讲课后作业');
      const stuAtts = await stuJar.postJson('/portal/query', {
        op: 'student.courseAttachments',
        params: { courseId: createdCourseUuid },
      });
      assert.equal(stuAtts.data.data.attachments.length, 1);
      const dlAtt = await stuJar.getRaw(`/api/student/attachments/${stuAtts.data.data.attachments[0].id}/file`);
      assert.equal(dlAtt.status, 200);
      assert.match(dlAtt.bytes.toString('latin1'), /^%PDF-1\.4/);

      // 3. Admin enables personal invite code & creates second teacher
      const setRes = await adminTeacherJar.postJson('/portal/mutate', {
        op: 'admin.updateSettings',
        params: { allowRegistration: true, personalInviteCode: 'INVITE2026' },
      });
      assert.equal(setRes.status, 200);
      assert.equal(setRes.data.data.personalInviteCode, 'INVITE2026');

      const newTeacher = await adminTeacherJar.postJson('/portal/mutate', {
        op: 'admin.createTeacher',
        params: { loginName: 'teacher_beta' },
      });
      assert.equal(newTeacher.status, 200);
      assert.ok(newTeacher.data.data.initialPassword);

      // 4. Personal user registers with invite code & builds personal library + course
      const personalJar = createJar(srv.url);
      const pReg = await personalJar.postJson('/portal/mutate', {
        op: 'public.registerPersonal',
        params: { loginName: 'self_learner', password: 'SelfPassword#2026', inviteCode: 'INVITE2026' },
      });
      assert.equal(pReg.status, 200);
      assert.equal(pReg.data.data.teacher.accountKind, 'personal');

      const pImport = await personalJar.postJson('/portal/mutate', {
        op: 'teacher.commitImport',
        params: { markdown: '---\nkind: lecture\ntitle: 个人自习笔记\n---\n\n# 个人自习笔记\n\n函数与导数核心概念。', filename: 'calculus.md' },
      });
      assert.equal(pImport.status, 200);
      assert.equal(pImport.data.data.lectures.length, 1);

      const pCourse = await personalJar.postJson('/portal/mutate', {
        op: 'teacher.createCourse',
        params: { title: '个人公考冲刺计划' },
      });
      assert.equal(pCourse.status, 200);

      // 5. Admin downloads secret.key-signed hot backup ZIP
      const bkpDl = await adminTeacherJar.postRaw('/portal/backup/download', { label: 'slice2-e2e' });
      assert.equal(bkpDl.status, 200);
      assert.equal(bkpDl.headers.get('content-type'), 'application/zip');
      assert.ok(bkpDl.bytes.length > 100);
      backupZipBytes = bkpDl.bytes;

      // Mutate state after backup (create a transient teacher_gamma), then restore backup ZIP and verify teacher_gamma is rolled back!
      const gamma = await adminTeacherJar.postJson('/portal/mutate', {
        op: 'admin.createTeacher',
        params: { loginName: 'teacher_gamma' },
      });
      assert.equal(gamma.status, 200);

      // Wrong password must fail with 403 BACKUP_INVALID_PASSWORD
      const badForm = new FormData();
      badForm.append('zip', new Blob([backupZipBytes], { type: 'application/zip' }), 'backup.zip');
      badForm.append('password', 'WrongAdminPassword');
      const badRestore = await adminTeacherJar.postForm('/portal/restore-backup', badForm);
      assert.equal(badRestore.status, 403);
      assert.equal(badRestore.data.error, 'BACKUP_INVALID_PASSWORD');

      // Valid password + valid HMAC signature restores state cleanly
      const goodForm = new FormData();
      goodForm.append('zip', new Blob([backupZipBytes], { type: 'application/zip' }), 'backup.zip');
      goodForm.append('password', 'AlphaPassword#2026');
      const goodRestore = await adminTeacherJar.postForm('/portal/restore-backup', goodForm);
      assert.equal(goodRestore.status, 200, JSON.stringify(goodRestore.data));
      assert.equal(goodRestore.data.data.sessionWarning, true);
      assert.ok(goodRestore.data.data.restoredFiles >= 2);
    } finally {
      await srv.close();
    }

    // 6. Restart server cold on same dataDir to prove deterministic UUID resolution & durable persistence!
    const srv2 = await listen(dir, { allowLegacyReadOnly: true });
    try {
      const adminJar2 = createJar(srv2.url);
      assert.equal(
        (await adminJar2.postJson('/space/session', { loginName: 'teacher_alpha', credential: 'AlphaPassword#2026' })).status,
        200,
      );
      const teachersAfterRestore = await adminJar2.postJson('/portal/query', { op: 'admin.teachers', params: { status: 'all' } });
      const loginNames = teachersAfterRestore.data.data.teachers.map((t) => t.loginName);
      assert.ok(loginNames.includes('teacher_alpha'));
      assert.ok(loginNames.includes('teacher_beta'));
      assert.ok(!loginNames.includes('teacher_gamma'), 'Transient teacher created after backup must be reverted by restore');

      // Cold-start UUID resolution without calling teacher.courses first!
      const crsDetailCold = await adminJar2.postJson('/portal/query', {
        op: 'teacher.courseDetail',
        params: { id: createdCourseUuid },
      });
      assert.equal(crsDetailCold.status, 200);
      assert.equal(crsDetailCold.data.data.name, '秋季数学提高班');
      assert.equal(crsDetailCold.data.data.items.length, 1);
    } finally {
      await srv2.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
