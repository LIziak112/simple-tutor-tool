import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  adminTeacherCreateDataSchema,
  adminTeacherListDataSchema,
  adminTeacherResetPasswordDataSchema,
  adminTeacherSummarySchema,
  aiPromptSettingsDataSchema,
  inkProfileListSchema,
  inkProfileSchema,
  studentQuickButtonsDataSchema,
} from '@tutor/contract';
import { loopback } from './fixtures/pr229-b-loopback.mjs';

const teachers = '/api/admin/teachers';
const teacherLogin = '/api/public/teacher/login';

async function expectError(response, status, code) {
  assert.equal(response.status, status);
  assert.equal((await response.json()).error, code);
}

test('#238 admin receipts match the roster and persisted teacher credentials', async (t) => {
  const env = await loopback(t);
  const { admin } = env;
  const list = async (status = 'all') =>
    adminTeacherListDataSchema.parse(await admin.data(teachers + '?status=' + status)).teachers;
  const signIn = (loginName, password) => admin.raw(teacherLogin, 'POST', { loginName, password });
  const original = (await list())[0];
  const suppliedPassword = randomUUID();

  const generatedResponse = await admin.raw(teachers, 'POST', { loginName: 'admin_generated' });
  assert.equal(generatedResponse.status, 201);
  assert.equal(generatedResponse.headers.get('cache-control'), 'no-store');
  const generated = adminTeacherCreateDataSchema.parse((await generatedResponse.json()).data);
  assert.equal(generated.initialPassword?.length, 12);
  assert.equal((await signIn('admin_generated', generated.initialPassword)).status, 200);
  assert.deepEqual((await list()).find(({ id }) => id === generated.teacher.id), generated.teacher);
  assert.equal((await list()).length, 2);

  const suppliedResponse = await admin.raw(teachers, 'POST', {
    loginName: 'admin_supplied', password: suppliedPassword, isAdmin: true,
  });
  assert.equal(suppliedResponse.status, 201);
  const supplied = adminTeacherCreateDataSchema.parse((await suppliedResponse.json()).data);
  assert.equal(supplied.initialPassword, null);
  assert.equal(supplied.teacher.isAdmin, false);
  assert.equal((await list()).length, 3);
  assert.deepEqual((await list()).find(({ id }) => id === supplied.teacher.id), supplied.teacher);
  await expectError(await admin.raw(teachers, 'POST', { loginName: 'admin_supplied' }), 409, 'TEACHER_LOGIN_EXISTS');
  assert.equal((await list()).length, 3);
  const target = teachers + '/' + supplied.teacher.id;

  const student = await env.student(admin);
  const ordinary = await env.teacher('admin_ordinary');
  const sdkId = (await ordinary.data('/api/auth/me')).principalId;
  const sdkTeacher = (await list()).find((row) => row.loginName === 'admin_ordinary');
  assert.notEqual(sdkTeacher.id, sdkId);
  const sdkRoute = teachers + '/' + sdkTeacher.id;
  assert.deepEqual(await admin.data(sdkRoute + '/enable', 'POST'), sdkTeacher);
  for (const actor of [student, ordinary]) {
    await expectError(await actor.raw(teachers), 403, 'ADMIN_ONLY');
    await expectError(await actor.raw(teachers, 'POST', { loginName: 'forbidden_teacher' }), 403, 'ADMIN_ONLY');
    await expectError(await actor.raw(target, 'PATCH', { loginName: 'forbidden_teacher' }), 403, 'ADMIN_ONLY');
    await expectError(await actor.raw(target + '/reset-password', 'POST', {}), 403, 'ADMIN_ONLY');
    await expectError(await actor.raw(target + '/disable', 'POST'), 403, 'ADMIN_ONLY');
    await expectError(await actor.raw(target + '/enable', 'POST'), 403, 'ADMIN_ONLY');
  }
  const health = await admin.raw('/api/health');
  await expectError(await env.fetch(new URL(teachers, health.url)), 401, 'UNAUTHORIZED');
  await expectError(await admin.raw(teachers + '/' + student.id + '/enable', 'POST'), 404, 'TEACHER_NOT_FOUND');
  await expectError(await admin.raw(teachers + '/' + original.id + '/disable', 'POST'), 400, 'VALIDATION_FAILED');
  await expectError(await admin.raw(teachers + '/' + original.id, 'PATCH', { isAdmin: false }), 409, 'LAST_ADMIN');
  const grant = adminTeacherSummarySchema.parse(await admin.data(target, 'PATCH', { isAdmin: true }));
  assert.equal(grant.isAdmin, true);
  const revoke = adminTeacherSummarySchema.parse(await admin.data(target, 'PATCH', { isAdmin: false }));
  assert.equal(revoke.isAdmin, false);

  const beforeDisable = await signIn('admin_supplied', suppliedPassword);
  assert.equal(beforeDisable.status, 200);
  const disabled = adminTeacherSummarySchema.parse(await admin.data(target + '/disable', 'POST'));
  assert(disabled.disabledAt !== null);
  assert.deepEqual(disabled, (await list('disabled')).find(({ id }) => id === supplied.teacher.id));
  assert.deepEqual(await admin.data(target + '/disable', 'POST'), disabled);
  assert(!(await list('active')).some(({ id }) => id === supplied.teacher.id));
  await expectError(await signIn('admin_supplied', suppliedPassword), 403, 'ACCOUNT_DISABLED');

  const enabled = adminTeacherSummarySchema.parse(await admin.data(target + '/enable', 'POST'));
  assert.deepEqual(enabled, supplied.teacher);
  assert.deepEqual((await list('active')).find(({ id }) => id === supplied.teacher.id), enabled);
  assert.equal((await list('disabled')).length, 0);
  assert.equal((await signIn('admin_supplied', suppliedPassword)).status, 200);

  await expectError(await admin.raw(target, 'PATCH', { loginName: 'admin_generated' }), 409, 'TEACHER_LOGIN_EXISTS');
  const renamed = adminTeacherSummarySchema.parse(await admin.data(target, 'PATCH', { loginName: 'admin_renamed' }));
  assert.deepEqual(renamed, { ...supplied.teacher, loginName: 'admin_renamed' });
  assert.deepEqual((await list()).find(({ id }) => id === supplied.teacher.id), renamed);
  await expectError(await signIn('admin_supplied', suppliedPassword), 401, 'INVALID_CREDENTIALS');
  assert.equal((await signIn('admin_renamed', suppliedPassword)).status, 200);

  const newPassword = randomUUID();
  const reset = await admin.raw(target + '/reset-password', 'POST', { password: newPassword });
  assert.equal(reset.status, 200);
  assert.equal(reset.headers.get('cache-control'), 'no-store');
  assert(adminTeacherResetPasswordDataSchema.parse((await reset.json()).data).password === newPassword);
  const generatedReset = await admin.data(teachers + '/' + generated.teacher.id + '/reset-password', 'POST', {});
  const generatedNewPassword = adminTeacherResetPasswordDataSchema.parse(generatedReset).password;
  assert.equal(generatedNewPassword.length, 12);

  const inviteCode = randomUUID();
  await admin.data('/api/admin/settings', 'PATCH', { personalInviteCode: inviteCode });
  await env.personal('admin_personal', inviteCode);
  const personal = (await list()).find(({ loginName }) => loginName === 'admin_personal');
  assert.equal(personal.accountKind, 'personal');
  assert.equal(personal.studentCount, 1);
  await expectError(await admin.raw(teachers + '/' + personal.id, 'PATCH', { isAdmin: true }), 409, 'PERSONAL_ACCOUNT_RESTRICTED');
  assert.equal((await list()).find(({ id }) => id === personal.id).isAdmin, false);

  assert.notEqual(await env.restart(), env.pid);
  const roster = await admin.data(teachers);
  assert.deepEqual(adminTeacherListDataSchema.parse(roster).teachers.find(({ id }) => id === supplied.teacher.id), renamed);
  assert(roster.teachers.every((row) => !Object.keys(row).some((key) => /password/i.test(key))));
  await expectError(await signIn('admin_renamed', suppliedPassword), 401, 'INVALID_CREDENTIALS');
  await expectError(await signIn('admin_generated', generated.initialPassword), 401, 'INVALID_CREDENTIALS');
  const signedIn = await signIn('admin_renamed', newPassword);
  assert.equal(signedIn.status, 200);
  assert.equal((await signedIn.json()).data.id, supplied.teacher.id);
  assert.equal((await signIn('admin_generated', generatedNewPassword)).status, 200);
});

async function race(actor, route, first, second, errorCode) {
  const send = async (body) => {
    const response = await actor.raw(route, 'PUT', body);
    return { status: response.status, payload: await response.json() };
  };
  const responses = await Promise.all([send(first), send(second)]);
  const [winner, conflict] = responses.sort((a, b) => a.status - b.status);
  assert.deepEqual([winner.status, conflict.status], [200, 409]);
  assert.equal(conflict.payload.error, errorCode);
  return winner.payload.data;
}

test('#239 same-tick wins and retries retain per-resource revisions after process restart', async (t) => {
  const env = await loopback(t);
  const teacher = await env.teacher('revision_teacher');
  const otherTeacher = await env.teacher('revision_other');
  const student = await env.student(teacher);
  const otherStudent = await env.student(teacher);
  const finalReadChecks = [];
  for (const [role, actor, other, key] of [
    ['teacher', teacher, otherTeacher, 'content-ai-instruction'],
    ['student', student, otherStudent, 'review-pack-student'],
  ]) {
    const ink = '/api/' + role + '/ink-profiles';
    const p = inkProfileSchema.parse(await actor.data(ink, 'POST', { name: '基线笔', config: {} }));
    const q = inkProfileSchema.parse(await actor.data(ink, 'POST', { name: '独立笔', config: {} }));
    const item = ink + '/' + p.id;
    const write = (name) => ({ name, revision: p.revision, config: p.config });
    const won = inkProfileSchema.parse(await race(actor, item, write('窗口甲'), write('窗口乙'), 'INK_PROFILE_STALE'));
    assert.equal(won.revision, p.revision + 1);
    await expectError(await actor.raw(item, 'PUT', { ...write('错误版本'), revision: won.revision + 1 }), 409, 'INK_PROFILE_STALE');
    await expectError(await other.raw(item, 'PUT', write('他人笔')), 404, 'NOT_FOUND');
    const independent = inkProfileSchema.parse(await actor.data(ink + '/' + q.id, 'PUT', { ...write('另一支笔'), revision: q.revision }));
    const readInk = async () => inkProfileListSchema.parse(await actor.data(ink)).profiles;
    await expectError(await actor.raw(ink, 'PUT', { profiles: [p, q] }), 409, 'INK_PROFILE_STALE');
    await expectError(await actor.raw(ink, 'PUT', { profiles: [won] }), 409, 'INK_PROFILE_STALE');
    assert.deepEqual(await actor.data(ink, 'PUT', { profiles: [won, independent] }), { profiles: [won, independent] });
    const deleted = inkProfileSchema.parse(await actor.data(ink, 'POST', { name: '临时笔', config: {} }));
    const removal = await actor.raw(ink + '/' + deleted.id, 'DELETE');
    await removal.arrayBuffer();
    assert.equal(removal.status, 200);
    await expectError(await actor.raw(ink, 'PUT', { profiles: [won, independent, deleted] }), 409, 'INK_PROFILE_STALE');
    assert.deepEqual(await readInk(), [won, independent]);
    const retried = inkProfileSchema.parse(await actor.data(item, 'PUT', { ...write('重读再写'), revision: won.revision }));
    assert.equal(retried.revision, won.revision + 1);
    finalReadChecks.push(async () => assert.deepEqual(await readInk(), [retried, independent]));

    const prompts = '/api/' + role + '/ai/prompts';
    const readPrompts = async (from = actor) => aiPromptSettingsDataSchema.parse(await from.data(prompts));
    const base = await readPrompts();
    const otherBase = await readPrompts(other);
    const prompt = (body, baseUpdatedAt = base.updatedAt) => ({ updates: [{ key, body }], baseUpdatedAt });
    const buttons = '/api/student/ai/quick-buttons';
    const baseButtons = role === 'student' ? studentQuickButtonsDataSchema.parse(await actor.data(buttons)) : null;
    await env.tick();
    assert.equal((await readPrompts()).updatedAt, base.updatedAt);
    const win = aiPromptSettingsDataSchema.parse(await race(actor, prompts, prompt('窗口甲'), prompt('窗口乙'), 'AI_SETTINGS_STALE'));
    assert.notEqual(win.updatedAt, base.updatedAt);
    assert.deepEqual(await readPrompts(), win);
    assert.deepEqual(await readPrompts(other), otherBase);
    const independentPrompt = aiPromptSettingsDataSchema.parse(await other.data(prompts, 'PUT', prompt('其他账号')));
    assert.equal(independentPrompt.slots.find((slot) => slot.key === key).body, '其他账号');
    const next = aiPromptSettingsDataSchema.parse(await actor.data(prompts, 'PUT', prompt(null, win.updatedAt)));
    assert(Date.parse(next.updatedAt) > Date.parse(win.updatedAt));
    assert.equal(next.slots.find((slot) => slot.key === key).isCustom, false);
    await expectError(await actor.raw(prompts, 'PUT', prompt('重置前草稿', win.updatedAt)), 409, 'AI_SETTINGS_STALE');
    finalReadChecks.push(async () => assert.deepEqual(await readPrompts(), next));

    if (baseButtons) {
      const buttonWrite = (name, baseUpdatedAt = baseButtons.updatedAt) => ({
        buttons: [{ ...baseButtons.buttons[0], name }],
        baseUpdatedAt,
      });
      const buttonsWon = studentQuickButtonsDataSchema.parse(await race(
        actor, buttons, buttonWrite('按钮甲'), buttonWrite('按钮乙'), 'AI_SETTINGS_STALE',
      ));
      assert.deepEqual(await actor.data(buttons), buttonsWon);
      await other.data(buttons, 'PUT', buttonWrite('同班他人按钮'));
      const emptied = studentQuickButtonsDataSchema.parse(await actor.data(buttons, 'PUT', {
        buttons: [], baseUpdatedAt: buttonsWon.updatedAt,
      }));
      assert.deepEqual(emptied.buttons, []);
      assert(Date.parse(emptied.updatedAt) > Date.parse(buttonsWon.updatedAt));
      await expectError(await actor.raw(buttons, 'PUT', buttonWrite('清空前草稿', buttonsWon.updatedAt)), 409, 'AI_SETTINGS_STALE');
      finalReadChecks.push(async () => assert.deepEqual(await actor.data(buttons), emptied));
    }
  }

  assert.notEqual(await env.restart(), env.pid);
  for (const check of finalReadChecks) await check();
});

for (const flow of ['admin', 'teacher', 'student']) {
  test('HTTP ' + flow + ' flow accepts receipts, rejects stale conflict and saves after reload', async (t) => {
    const env = await loopback(t);
    const { admin } = env;
    if (flow === 'admin') {
      const gen = adminTeacherCreateDataSchema.parse(await admin.data(teachers, 'POST', { loginName: 'flow_generated' }));
      assert.equal(gen.initialPassword?.length, 12);
      const sup = adminTeacherCreateDataSchema.parse(await admin.data(teachers, 'POST', {
        loginName: 'flow_supplied', password: randomUUID(),
      }));
      assert.equal(sup.initialPassword, null);
      const target = `${teachers}/${sup.teacher.id}`;
      assert.ok((await admin.data(`${target}/disable`, 'POST')).disabledAt);
      assert.equal((await admin.data(`${target}/enable`, 'POST')).disabledAt, null);
      assert.equal((await admin.data(target, 'PATCH', { loginName: 'flow_renamed' })).loginName, 'flow_renamed');
      const reset = adminTeacherResetPasswordDataSchema.parse(await admin.data(`${target}/reset-password`, 'POST', {}));
      assert.equal((await admin.raw(teacherLogin, 'POST', { loginName: 'flow_renamed', password: reset.password })).status, 200);
      return;
    }
    if (flow === 'teacher') {
      const password = randomUUID();
      await admin.data(teachers, 'POST', { loginName: 'flow_teacher', password });
      const signedIn = await admin.raw(teacherLogin, 'POST', { loginName: 'flow_teacher', password });
      assert.equal(signedIn.status, 200);
      const actor = env.session('teacher', signedIn.headers.getSetCookie()[0].split(';')[0]);
      const created = inkProfileSchema.parse(await actor.data('/api/teacher/ink-profiles', 'POST', { name: '起点笔', config: {} }));
      const route = `/api/teacher/ink-profiles/${created.id}`;
      const won = inkProfileSchema.parse(await actor.data(route, 'PUT', { name: '新窗口笔', revision: created.revision, config: created.config }));
      await expectError(await actor.raw(route, 'PUT', { name: '旧窗口笔', revision: created.revision, config: created.config }), 409, 'INK_PROFILE_STALE');
      const reloaded = inkProfileListSchema.parse(await actor.data('/api/teacher/ink-profiles')).profiles[0];
      assert.equal(reloaded.revision, won.revision);
      const saved = inkProfileSchema.parse(await actor.data(route, 'PUT', { name: '重载后修改笔', revision: reloaded.revision, config: reloaded.config }));
      assert.equal(saved.revision, 3);
      return;
    }
    const actor = await env.student(admin);
    const route = '/api/student/ai/quick-buttons';
    const initial = studentQuickButtonsDataSchema.parse(await actor.data(route));
    await env.tick();
    const won = studentQuickButtonsDataSchema.parse(await actor.data(route, 'PUT', {
      buttons: [{ ...initial.buttons[0], name: '新窗口内容' }], baseUpdatedAt: initial.updatedAt,
    }));
    await expectError(await actor.raw(route, 'PUT', {
      buttons: [{ ...initial.buttons[0], name: '旧窗口草稿' }], baseUpdatedAt: initial.updatedAt,
    }), 409, 'AI_SETTINGS_STALE');
    const reloaded = studentQuickButtonsDataSchema.parse(await actor.data(route));
    assert.equal(reloaded.updatedAt, won.updatedAt);
    await env.tick();
    const saved = studentQuickButtonsDataSchema.parse(await actor.data(route, 'PUT', {
      buttons: [{ ...reloaded.buttons[0], name: '重载后修改' }], baseUpdatedAt: reloaded.updatedAt,
    }));
    assert.equal(saved.buttons[0].name, '重载后修改');
  });
}
