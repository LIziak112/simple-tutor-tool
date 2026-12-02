import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { questionReviewDataSchema, teacherAttemptListDataSchema, courseProgressDataSchema, courseDetailDataSchema, courseStudentViewDataSchema, studentCourseDetailDataSchema, analyticsOverviewDataSchema, learningContextRequestSchema, learningContextSchema } from '@tutor/contract';
import { isolated, unitMarkdown, names, check } from './fixture.mjs';

export function learning() { return isolated(async ({ t, s, sid, stable, tick, now, raw }) => {
  const q1 = '同题再错', q2 = '作业独错', q3 = '课程独错';
  const { unitId } = await t('/api/teacher/import/commit', 'POST', { markdown: unitMarkdown('audit_review', '三题单元', [q1, q2, q3]) });
  const course = await t('/api/teacher/courses', 'POST', { name: '复验课程' });
  const base = `/api/teacher/courses/${course.id}`;
  await t(base + '/members', 'POST', { studentIds: [sid] });
  await t(base + '/items', 'POST', { items: [{ kind: 'unit', refId: unitId }], visible: true });
  const reviewUrl = `/api/teacher/students/${sid}/question-review`;
  const review = async query => questionReviewDataSchema.parse(await t(reviewUrl + '?' + new URLSearchParams(query)));
  const list = async query => teacherAttemptListDataSchema.parse(await t('/api/teacher/attempts?' + new URLSearchParams(query)));
  const progress = async () => courseProgressDataSchema.parse(await t(base + '/progress'));
  assert.deepEqual([(await review({})).total, (await progress()).cells.length], [0, 0]);
  const assignment = await t('/api/teacher/assignments', 'POST', { title: '独立作业', unitIds: [unitId], studentIds: [sid] });
  const routes = [`/api/student/assignments/${assignment.assignments[0].id}`, `/api/student/courses/${course.id}/units/${unitId}`];
  const submitted = [], runs = [];
  for (const [round, route] of routes.entries()) {
    tick(3600);
    const { runId } = await s(route + '/attempt', 'POST', {}); runs.push(runId);
    const boot = await s(`/api/kernel/runs/${runId}/bootstrap`);
    const seen = [];
    for (const node of boot.spec.nodes) {
      const slot = node.slots[0]; const item = boot.publicItems.find(i => i.itemId === slot.itemRef.itemId && i.version === slot.itemRef.version);
      const stem = item.publicPayload.stemMd.trim(); seen.push(stem); tick();
      const wrong = stem === q1 || stem === (round === 0 ? q2 : q3);
      await s(`/api/kernel/runs/${runId}/commands`, 'POST', { kind: 'submit_delivery', operationId: randomUUID(), runId, nodeId: node.nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: slot.slotId, payload: { kind: 'scalar', value: wrong ? 'B' : 'A' } }] });
    }
    assert.deepEqual(names(seen), names([q1, q2, q3])); tick(10); await s(route + '/submit', 'POST', { runId }); submitted.push(now());
  }
  const expected = names([q1, q2, q3]);
  return stable(async () => {
    const records = (await s('/api/student/records')).records;
    assert.equal(records.length, 2);
    const alias = new Map();
    for (const [idx, run] of runs.entries()) {
      const r = records.find(row => row.runId === run); assert(r); assert.equal(r.submittedAt, submitted[idx]);
      alias.set(r.attemptId, idx === 0 ? '作业' : '课程');
      const d = await t('/api/teacher/attempts/' + r.attemptId);
      assert.deepEqual(names(d.questions.filter(q => q.finalCorrect === false).map(q => q.publicQuestion.stemMd.trim())), names([q1, idx === 0 ? q2 : q3]));
    }
    const all = await review({ kind: 'wrong' });
    const qs = v => names(v.questions.map(q => q.stemMd.trim()));
    const short = await review({ limit: 1 });
    const pages = []; const visited = new Set(); let page = short;
    for (;;) {
      pages.push(qs(page)); if (!page.nextCursor) break;
      assert(!visited.has(page.nextCursor) && pages.length <= 4, '游标循环'); visited.add(page.nextCursor);
      page = await review({ limit: 1, cursor: page.nextCursor });
    }
    const cards = async params => (await list(params)).attempts.map(a => alias.get(a.attemptId) ?? '未知');
    const p = await progress(); assert.equal(p.members.length, 1); assert.equal(p.units.length, 1);
    const overview = analyticsOverviewDataSchema.parse(await t('/api/teacher/analytics/overview?days=all'));
    const oc = overview.matrix.cells.find(c => c.kind === 'course-unit' && c.studentId === sid && c.unitId === unitId);
    assert(oc); assert.deepEqual([oc.attemptCount, oc.firstScore, oc.status], [1, 33, 'graded']);
    const detail = courseDetailDataSchema.parse(await t(base)); const unit = detail.items.find(i => i.refId === unitId); assert(unit);
    const visible = studentCourseDetailDataSchema.parse(await s('/api/student/courses/' + course.id));
    assert(visible.items.some(i => i.refId === unitId));
    const pv = await raw('teacher', base + '/student-view?studentId=' + sid);
    const preview = pv.ok ? courseStudentViewDataSchema.safeParse((await pv.json()).data) : null;
    const previewMatches = Boolean(preview?.success && preview.data.studentId === sid && preview.data.isMember && !preview.data.courseArchived && !preview.data.studentArchived && JSON.stringify(preview.data.items.map(i => i.id)) === JSON.stringify(visible.items.map(i => i.id)));
    const record = records.find(row => row.runId === runs[1]);
    const detailAgain = await t('/api/teacher/attempts/' + record.attemptId);
    const lastQuestion = detailAgain.questions.at(-1); assert.equal(lastQuestion.no, 3);
    const source = learningContextSchema.parse(await s('/api/student/learning-context/resolve', 'POST', learningContextRequestSchema.parse({kind: 'question', attemptId: record.attemptId, questionId: lastQuestion.questionId, surface: 'result'})));
    const resolved = await s('/api/student/attempts/' + record.attemptId + '/context'); assert.equal(resolved.runId, runs[1]);
    const hint = await t('/api/teacher/assignments/check', 'POST', {studentIds: [sid], unitIds:[unitId]});
    assert(hint.hints.some(h => h.courseId === course.id && h.submittedCount === 1));
    const ref = all.questions.filter(q => q.stemMd.trim() === q1).map(q => `${alias.get(q.attemptId)}:${q.redoCount}`).sort();
    return { controls: { wrongByRound: [[q1, q2], [q1, q3]], submitted, matrix: [oc.attemptCount, oc.firstScore, oc.status], restartEqual: true }, results: [
      check('review-representative', { total: 3, rows: expected, representative: ['课程:1'] }, { total: all.total, rows: qs(all), representative: ref }),
      check('review-kind', [[], []], [qs(await review({ kind: 'unsure' })), qs(await review({ kind: 'corrected' }))]),
      check('review-scope', [names([q1, q3]), names([q1, q3]), names([q1, q2])], [qs(await review({ courseId: course.id })), qs(await review({ from: submitted[0] })), qs(await review({ to: submitted[0] }))]),
      check('review-pages', { totals: 3, sizes: [1, 1, 1], rows: expected }, { totals: short.total, sizes: pages.map(p => p.length), rows: names(pages.flat()) }),
      check('record-pages', [['课程'], ['作业'], ['课程']], [await cards({ limit: 1, offset: 0 }), await cards({ limit: 1, offset: 1 }), await cards({ unitId })]),
      check('course-progress', [[1, 1, oc.firstScore, 1, '课程']], p.cells.map(c => [c.count, c.submittedCount, c.firstScore, c.history.length, alias.get(c.history[0]?.attemptId)])),
      check('course-detail', { hasAttempts: true, questionCount: 3 }, { hasAttempts: detail.hasAttempts, questionCount: unit.questionCount }),
      check('course-preview', [200, true], [pv.status, previewMatches]),
      check('source-coordinate', [3, 3, true], [source.session?.questionNo, source.session?.questionCount, source.content.courseId === course.id]),
    ] };
  });
}); }

export function learningFacts() { return isolated(async ({t,s,raw,sid,stable}) => {
  const {unitId} = await t('/api/teacher/import/commit','POST',{markdown:unitMarkdown('fact_fixture','题级事实',['答对但存疑','答错后订正'])});
  const {assignments} = await t('/api/teacher/assignments','POST',{title:'分类验证',unitIds:[unitId],studentIds:[sid]});
  const path='/api/student/assignments/'+assignments[0].id, run=await s(path+'/attempt','POST',{});
  const boot = await s(`/api/kernel/runs/${run.runId}/bootstrap`), nodes = boot.spec.nodes;
  const record=(await s('/api/student/records')).records.find(r=>r.runId===run.runId); assert(record);
  const detail=await t('/api/teacher/attempts/'+record.attemptId); const [first,second]=['答对但存疑','答错后订正'].map(stem=>detail.questions.find(q=>q.publicQuestion.stemMd.trim()===stem)); assert(first && second);
  const ar='/api/student/attempts/'+record.attemptId;
  const flag=(await raw('student',ar+'/flags/'+first.questionId,'PUT',{flag:'unsure'})).status;
  for (const n of nodes) { const slot=n.slots[0]; const item=boot.publicItems.find(i=>i.itemId===slot.itemRef.itemId && i.version===slot.itemRef.version); assert(item); const q=detail.questions.find(q=>q.publicQuestion.stemMd.trim()===item.publicPayload.stemMd.trim()); assert(q); await s(`/api/kernel/runs/${run.runId}/commands`,'POST',{kind:'submit_delivery',operationId:randomUUID(),runId:run.runId,nodeId:n.nodeId,attemptIntent:{mode:'start_new',expectedAttemptCount:0},entries:[{slotId:slot.slotId,payload:{kind:'scalar',value:q.questionId===first.questionId?'A':'B'}}]}); }
  await s(path+'/submit','POST',{runId:run.runId});
  const checked=await t('/api/teacher/attempts/'+record.attemptId);
  assert.equal(checked.questions.length, 2);
  for (const [q, expected] of [[first, true], [second, false]]) assert.equal(checked.questions.find(row => row.questionId === q.questionId)?.finalCorrect, expected);
  const correction=(await raw('student',ar+'/notes/'+second.questionId+'/corrections','POST',{copyFromOriginal:false})).status;
  const projection=await stable(async ()=>{const read=async k=>questionReviewDataSchema.parse(await t(`/api/teacher/students/${sid}/question-review?kind=${k}`)).questions; const a=await read('unsure'), b=await read('corrected'); return [a.length===1 && a[0].questionId===first.questionId && a[0].studentFlag==='unsure',b.length===1 && b[0].questionId===second.questionId && b[0].hasCorrection];});
  return {controls:{judgedRows:2,onlySecondWrong:true},status:{flag,correction},results:[check('review-positive-facts',[true,true,true,true],[flag>=200 && flag<300,correction>=200 && correction<300,...projection])]};
}); }
