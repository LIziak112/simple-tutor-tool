import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ATTEMPT_SNAPSHOT_PROOF_HEADER, aiTeacherSettingsDataSchema, aiTeacherSettingsPutRequestSchema, aiPolicyOverrideDataSchema, aiPromptSettingsDataSchema, aiPromptSettingsPutRequestSchema, studentQuickButtonsDataSchema, studentQuickButtonsPutRequestSchema, lessonLandingDataSchema, lessonStartDataSchema, libraryBatchDataSchema } from '@tutor/contract';
import { isolated, unitMarkdown, check } from './fixture.mjs';

export function workflows() { return isolated(async ({ t, s, raw, sid, tick, stable }) => {
  const results = [];
  const md = unitMarkdown('embedded_surface', '两题讲练', ['随堂甲', '随堂乙']).replace('kind: practice', 'kind: lesson').replace('::::question', '# 两题讲练\n\n先读再练。\n\n::::question');
  const imported = await t('/api/teacher/import/commit', 'POST', { markdown: md, filename: 'lesson.md' });
  assert.equal(imported.units.length, 1); assert.equal(imported.lectures.length, 1); assert.equal(imported.questionCount, 2);
  const lid = imported.lectures[0].id, uid = imported.unitId;
  const course = await t('/api/teacher/courses', 'POST', { name: '随堂练习' });
  const cr = `/api/teacher/courses/${course.id}`, sr = `/api/student/lectures/${lid}/lesson`, query = '?courseId=' + course.id;
  await t(cr + '/members', 'POST', { studentIds: [sid] });
  await t(cr + '/items', 'POST', { items: [{ kind: 'lecture', refId: lid }], visible: true });
  const landing = async () => lessonLandingDataSchema.parse(await s(sr + '/landing' + query));
  const onlyLecture = await stable(async () => (await landing()).questionCount);
  const entry = await raw('student', sr + '/attempt' + query, 'POST', {});
  results.push(check('embedded-lesson', [2, true], [onlyLecture, entry.ok]));
  // 另一条课程状态用于隔离：题并未在导入时消失，问题在于讲练与课程目录的关联。
  if (!entry.ok) await t(cr + '/items', 'POST', { items: [{ kind: 'unit', refId: uid }], visible: false });
  assert.equal((await landing()).questionCount, 2);
  const run = await s(sr + '/attempt' + query, 'POST', {});
  const boot = await s(`/api/kernel/runs/${run.runId}/bootstrap`); assert.equal(boot.spec.nodes.length, 2);
  for (const node of boot.spec.nodes) await s(`/api/kernel/runs/${run.runId}/commands`, 'POST', { kind: 'submit_delivery', operationId: randomUUID(), runId: run.runId, nodeId: node.nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: 'A' } }] });
  await s(sr + '/submit' + query, 'POST', {runId: run.runId});
  const history = await stable(async () => { const l = await landing(); return [l.summary?.submittedCount, l.summary?.firstScore, l.attempts.length]; }); assert.deepEqual(history, [1, 100, 1]);
  const attempt = (await landing()).attempts[0].attemptId, op = randomUUID();
  const restart = await raw('student', sr + '/restart', 'POST', { operationId: op, expectedAttemptId: attempt }, { [ATTEMPT_SNAPSHOT_PROOF_HEADER]: '1' });
  const accepted = restart.ok && lessonStartDataSchema.safeParse((await restart.json()).data).success;
  results.push(check('lesson-restart', [true, 2], [accepted, (await landing()).attempts.length]));
  const folder = await t('/api/teacher/library/folders', 'POST', { name: '课内' });
  const batch = await raw('teacher', '/api/teacher/library/batch', 'POST', { action: 'move', kind: 'lecture', ids: [lid], folderId: folder.id });
  results.push(check('batch-move', [true, true], [batch.ok && libraryBatchDataSchema.safeParse((await batch.json()).data).success, (await t('/api/teacher/library/lectures')).lectures.find(x => x.id === lid)?.folderId === folder.id]));
  const ai = '/api/teacher/ai/settings'; const initial = aiTeacherSettingsDataSchema.safeParse(await t(ai)).success;
  const one = aiTeacherSettingsDataSchema.safeParse(await t(ai, 'PUT', aiTeacherSettingsPutRequestSchema.parse({ defaultMode: 'guided_only' }))).success;
  await t(ai, 'PUT', aiTeacherSettingsPutRequestSchema.parse({ promptsGuided: '请分两步讲解' }));
  const read = await stable(async () => { const d = await t(ai); return [aiTeacherSettingsDataSchema.safeParse(d).success, d.defaultMode ?? null, d.promptsGuided ?? null]; });
  results.push(check('ai-settings', [true, true, true, 'guided_only', '请分两步讲解'], [initial, one, ...read]));
  const ov = `/api/teacher/students/${sid}/ai-policy`;
  const readOv = async (method, body) => { const r = await raw('teacher', ov, method, body); return r.ok && aiPolicyOverrideDataSchema.safeParse((await r.json()).data).success; };
  results.push(check('ai-override', [true, true], [await readOv('GET'), await readOv('PUT', { mode: 'guided_only' })]));
  for (const [role, request, key] of [['teacher', t, 'content-ai-instruction'], ['student', s, 'review-pack-student']]) {
    const path = `/api/${role}/ai/prompts`, get = async () => aiPromptSettingsDataSchema.parse(await request(path));
    const base = (await get()).updatedAt; tick(5);
    await request(path, 'PUT', aiPromptSettingsPutRequestSchema.parse({updates:[{key, body:'第一稿'}], baseUpdatedAt: base}));
    assert.equal((await get()).slots.find(x => x.key === key)?.body, '第一稿'); tick(5);
    const stale = await raw(role, path, 'PUT', aiPromptSettingsPutRequestSchema.parse({updates:[{key, body:'迟到稿'}], baseUpdatedAt: base}));
    results.push(check(`${role}-prompt-revision`, [409, '第一稿'], [stale.status, await stable(async () => (await get()).slots.find(x => x.key === key)?.body)]));
  }
  const buttons = '/api/student/ai/quick-buttons', base = studentQuickButtonsDataSchema.parse(await s(buttons)); assert(base.buttons.length);
  const btn = {...base.buttons[0], name:'首个按钮', orderIndex:0}; tick(5);
  await s(buttons, 'PUT', studentQuickButtonsPutRequestSchema.parse({ buttons:[btn], baseUpdatedAt: base.updatedAt }));
  assert.equal(studentQuickButtonsDataSchema.parse(await s(buttons)).buttons[0].name, '首个按钮'); tick(5);
  const late = await raw('student', buttons, 'PUT', studentQuickButtonsPutRequestSchema.parse({buttons:[{...btn,name:'旧按钮'}],baseUpdatedAt:base.updatedAt}));
  results.push(check('quick-button-revision', [409, '首个按钮'], [late.status, await stable(async () => studentQuickButtonsDataSchema.parse(await s(buttons)).buttons[0]?.name)]));
  return { controls: { importedQuestions: 2, withUnit: history, promptAndButtonCurrentWrite: true }, results, status: {lessonOnly:entry.status, restart:restart.status, batchMove:batch.status} };
}); }
