import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { contentTreeSchema, courseItemDataSchema, libraryFolderListSchema, libraryUnitListSchema, libraryLectureListSchema, libraryUsageSchema, unitMetaDataSchema, lectureEventBatchRequestSchema, learningEventBatchDataSchema } from '@tutor/contract';
import { isolated, unitMarkdown, lectureMarkdown, check, names } from './fixture.mjs';

export function catalog() { return isolated(async ({ t, s, sid, stable, restart, now, raw }) => {
  const froot = '/api/teacher/library/folders', uroot = '/api/teacher/library/units', lroot = '/api/teacher/library/lectures';
  const folders = async () => libraryFolderListSchema.parse(await t(froot)).folders;
  const units = async (q = {}) => libraryUnitListSchema.parse(await t(uroot + '?' + new URLSearchParams(q))).units;
  const lectures = async (q = {}) => libraryLectureListSchema.parse(await t(lroot + '?' + new URLSearchParams(q))).lectures;
  const titles = rows => names(rows.map(r => r.title));
  const f = await t(froot, 'POST', { name: '甲类' });
  const un = async (id, folderId) => (await t('/api/teacher/import/commit', 'POST', { markdown: unitMarkdown(id, id, ['合成选择题']), folderId })).unitId;
  const lec = async (title, folderId) => (await t('/api/teacher/import/commit', 'POST', { markdown: lectureMarkdown(title), folderId })).lectures[0].id;
  const a = await un('audit_in', f.id), b = await un('audit_out', null);
  const la = await lec('甲讲义', f.id), lb = await lec('乙讲义', null);
  const course = await t('/api/teacher/courses', 'POST', { name: '讲义验收课程' });
  const cr = `/api/teacher/courses/${course.id}`;
  await t(cr + '/members', 'POST', { studentIds: [sid] });
  const added = await t(cr + '/items', 'POST', { items: [{ kind: 'lecture', refId: la }], visible: true }); assert.equal(added.added.length, 1);
  const itemId = added.added[0].id;
  assert.match((await s('/api/student/lectures/' + la)).markdown, /普通讲义正文/);
  assert((await t(cr)).items.some(i => i.refId === la && i.visible));
  const seen = await stable(async () => {
    const rows = await folders(), u = await units(), l = await lectures();
    assert.deepEqual(titles(u), ['audit_in', 'audit_out']); assert.deepEqual(titles(l), ['乙讲义', '甲讲义']);
    assert.equal(u.find(x => x.id === a).folderId, f.id); assert.equal(l.find(x => x.id === la).folderId, f.id);
    assert.equal(l.find(x => x.id === lb).folderId, null); assert.deepEqual(titles(await units({ folderId: 'none' })), ['audit_out']);
    const fm = rows.find(x => x.id === f.id); assert(fm);
    const tree = contentTreeSchema.parse(await t('/api/teacher/content'));
    return [check('folder-count', [1, 1], [fm.lectureCount, fm.unitCount]),
      check('library-filter', [['甲讲义'], ['乙讲义'], ['乙讲义'], ['audit_out']], [titles(await lectures({ folderId: f.id })), titles(await lectures({ folderId: 'none' })), titles(await lectures({ q: '乙讲义' })), titles(await units({ q: 'audit_out' }))]),
      check('lecture-usage', 1, l.find(x => x.id === la).courseCount), check('batch-course-picker', true, tree.courses.some(x => x.id === course.id))];
  });
  const eventId = randomUUID();
  const event = lectureEventBatchRequestSchema.parse({ events: [{ type: 'lecture_visible', clientTs: Date.parse(now()), lectureId: la, viewId: randomUUID() }], delivery: { ownerId: sid, lectureId: la, eventIds: [eventId] }, deviceId: randomUUID() });
  const delivery = async () => { const d = learningEventBatchDataSchema.parse(await s('/api/student/events/deliver', 'POST', event)); return [d.accepted, (d.acknowledgedIds ?? []).includes(eventId)]; };
  const first = await delivery(); restart(); const retry = await delivery();
  await t('/api/teacher/units/' + b, 'DELETE');
  const bin = await stable(async () => { assert.deepEqual(titles(await units()), ['audit_in']); return titles(await units({ deleted: '1' })); });
  await t('/api/teacher/units/' + b + '/restore', 'POST'); assert.deepEqual(titles(await units()), ['audit_in', 'audit_out']);
  const usage = await raw('teacher', '/api/teacher/lectures/' + la + '/usage');
  const usageOk = usage.ok && libraryUsageSchema.parse((await usage.json()).data).courses.some(x => x.id === course.id && x.visible);
  const changed = await raw('teacher', `/api/teacher/course-items/${itemId}`, 'PATCH', { visible: false });
  const changeOk = changed.ok && courseItemDataSchema.parse((await changed.json()).data).visible === false;
  const reallyHidden = (await t(cr)).items.find(i => i.id === itemId)?.visible === false;
  const update = await raw('teacher', '/api/teacher/units/' + b, 'PATCH', { topic: '验收新主题' });
  const editOk = update.ok && unitMetaDataSchema.parse((await update.json()).data).topic === '验收新主题' && (await units()).find(x => x.id === b)?.topic === '验收新主题';
  const exported = await raw('teacher', '/api/teacher/units/' + b + '/export.md');
  const exportOk = exported.ok && (await exported.text()).includes('audit_out');
  const removed = await t(froot + '/' + f.id, 'DELETE');
  const moved = await stable(async () => { assert(!(await folders()).some(x => x.id === f.id)); return [(await units()).find(x => x.id === a)?.folderId === null, (await lectures()).find(x => x.id === la)?.folderId === null]; });
  return { controls: { units: ['audit_in', 'audit_out'], lectures: ['乙讲义', '甲讲义'], studentRead: true, restoredUnit: true, restartEqual: true }, results: [...seen,
    check('library-bin', ['audit_out'], bin), check('folder-delete', [1, 1, true, true], [removed?.movedUnits ?? null, removed?.movedLectures ?? null, ...moved]),
    check('library-actions', [true, true, true], [editOk, usageOk, exportOk]), check('course-item-visibility', [true, true], [changeOk, reallyHidden]),
    check('lecture-receipt', [[1, true], [0, true]], [first, retry])], status: { unitEdit: update.status, lectureUsage: usage.status, unitExport: exported.status, itemEdit: changed.status } };
}); }
