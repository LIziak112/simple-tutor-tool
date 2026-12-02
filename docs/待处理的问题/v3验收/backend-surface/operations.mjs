import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DEVICE_ID_HEADER, DEVICE_INFO_HEADER, courseDetailDataSchema, studentCourseDetailDataSchema, libraryFolderSchema, libraryFolderListSchema, libraryUnitListSchema, studentResetLinkDataSchema, inkProfileSchema, inkProfileListSchema } from '@tutor/contract';
import { isolated, unitMarkdown, check } from './fixture.mjs';

export function operations() { return isolated(async ({ t, s, raw, sid, stable, tick }) => {
  const controls = {}, results = [];
  const health = await (await raw('public', '/api/health')).json(); assert.equal(health.ok, true); assert.equal(typeof health.version, 'string');
  const roster = await t('/api/students'); assert.deepEqual(roster.map(x => [x.studentId, x.displayName]), [[sid, '验收学生']]); controls.healthAndSdkRoster = true;
  assert.equal((await s('/api/auth/me')).role,'student');
  const memo = await s('/api/student/memos','POST',{clientId:randomUUID(),text:'初稿',anchor:{kind:'none'},device:'desktop',recordedAt:'2026-11-18T01:00:00.000Z'});
  assert.equal((await s('/api/student/memos/'+memo.id,'PATCH',{text:'改稿'})).text,'改稿'); assert(await stable(async ()=>(await s('/api/student/memos')).memos.some(x=>x.id===memo.id && x.text==='改稿'))); controls.ownMemoEdit = true;
  const fr = '/api/teacher/library/folders', folders = async () => libraryFolderListSchema.parse(await t(fr)).folders;
  const first = libraryFolderSchema.parse(await t(fr, 'POST', { name: '春季' })); tick();
  const second = libraryFolderSchema.parse(await t(fr, 'POST', { name: '秋季' })); tick();
  await t(fr + '/reorder', 'POST', { ids: [second.id, first.id] });
  assert.deepEqual(await stable(async () => (await folders()).map(x => [x.name, x.order])), [['秋季', 0], ['春季', 1]]);
  const changed = libraryFolderSchema.parse(await t(fr + '/' + first.id, 'PATCH', { name: '春季班' }));
  const stored = await stable(async () => (await folders()).find(x => x.id === first.id)); assert.equal(stored.name, '春季班');
  results.push(check('folder-rename-receipt', [true, true, true], [changed.name === stored.name, changed.order === stored.order, changed.createdAt === first.createdAt]));
  const units = [];
  for (const id of ['ops_one', 'ops_two']) units.push((await t('/api/teacher/import/commit', 'POST', { markdown: unitMarkdown(id, id, [id]) })).unitId);
  const course = await t('/api/teacher/courses', 'POST', { name: '目录操作' }), cr = '/api/teacher/courses/' + course.id;
  await t(cr + '/members', 'POST', { studentIds: [sid] });
  const { added } = await t(cr + '/items', 'POST', { items: units.map(refId => ({ kind: 'unit', refId })), visible: true }); assert.equal(added.length, 2);
  const ordered = [added[1].id, added[0].id]; await t(cr + '/items/order', 'PUT', { ids: ordered });
  const itemOrders = await stable(async () => [courseDetailDataSchema.parse(await t(cr)).items.map(x => x.id), studentCourseDetailDataSchema.parse(await s('/api/student/courses/' + course.id)).items.map(x => x.id)]);
  results.push(check('catalog-item-order', [true, true], itemOrders.map(ids => JSON.stringify(ids) === JSON.stringify(ordered))));
  await t('/api/teacher/course-items/' + added[1].id, 'DELETE'); assert.deepEqual((await t(cr)).items.map(x => x.id), [added[0].id]);
  await t(cr, 'DELETE'); assert(!(await t('/api/teacher/courses')).courses.some(x => x.id === course.id));
  const ur = '/api/teacher/units/' + units[1]; await t(ur, 'DELETE'); await t(ur + '/purge', 'DELETE');
  // 用另一个正常资源作对照；不对有关联或真实历史数据的资源做永久删除。
  const survivors = await stable(async () => libraryUnitListSchema.parse(await t('/api/teacher/library/units')).units.map(x => x.id)); assert.deepEqual(survivors, [units[0]]);
  controls.folderOrderAndRemovals = true;
  const created = await t('/api/teacher/assignments', 'POST', { title:'空白到在途', unitIds:[units[0]], studentIds:[sid] });
  const asn = '/api/student/assignments/' + created.assignments[0].id;
  const session = await s(asn + '/session'); assert.equal(session.title, '空白到在途'); assert.equal(session.attempt, null);
  const open = await s(asn + '/attempt', 'POST', {}); assert(await stable(async () => (await s(asn + '/session')).attempt?.runId === open.runId)); controls.assignmentBeforeAfter = true;
  const ink = '/api/student/ink-profiles', pen = inkProfileSchema.parse(await s(ink, 'POST', { name:'试笔', config:{} }));
  const prefs = inkProfileListSchema.parse(await s(ink, 'PUT', { profiles:[pen] })); assert.deepEqual(prefs, {profiles:[pen]}); assert.deepEqual(await stable(async () => inkProfileListSchema.parse(await s(ink))), prefs); controls.studentWholeProfile = true;
  // 只登录系统刚为这个合成学生签发的新链接；不尝试使用已撤销的会话或链接。
  const { linkToken } = studentResetLinkDataSchema.parse(await t('/api/teacher/students/' + sid + '/reset-link', 'POST'));
  assert((await raw('public', '/api/auth/student-link-login', 'POST', {loginToken:linkToken})).ok); controls.newStudentLink = true;
  return { controls, results };
}); }

export async function deviceReceipts() {
  const controls = {};
  for (const role of ['student','teacher']) for (const which of ['device','unassigned']) {
    // 每项单独建库，动作之后不使用旧会话。这里只确认本人管理界面能消费回执。
    controls[role + '-' + which] = await isolated(async ({t,s}) => {
      const request = role === 'teacher' ? t : s, root = `/api/${role}/devices`;
      let route = root + '/unassigned-sessions/revoke';
      if (which === 'device') { const deviceId=randomUUID(); await request(root+'/register','POST',{}, { [DEVICE_ID_HEADER]:deviceId,[DEVICE_INFO_HEADER]:JSON.stringify({deviceId,type:'tablet',browser:'test'}) }); route=root+'/'+deviceId+'/revoke-sessions'; }
      const receipt=await request(route,'POST',{}); assert(Number.isInteger(receipt.revoked) && receipt.revoked >= 0); return true;
    });
  }
  return {controls,results:[]};
}
