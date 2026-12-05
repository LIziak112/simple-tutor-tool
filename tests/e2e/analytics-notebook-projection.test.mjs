import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { analyticsOverviewDataSchema, studentNotebookDataSchema, wrongQuestionsDataSchema, notebookKernelEvidenceSchema } from '@tutor/contract';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';

const markdown = (unit = 'source_one', stem = 'Frozen source question') => `---\nkind: practice\nunit: ${unit}\ntitle: ${unit}\n---\n\n::::question{id=same_question type=choice difficulty=1}\n${stem}\n- [x] 2\n- [ ] 3\n::::\n`;
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'analytics-notebook-'));
  let now = '2026-11-27T10:00:00.000Z';
  const server = createOwnClassV3Server({ databasePath: path.join(dir, 'db'), blobDir: path.join(dir, 'blobs'), backupDir: path.join(dir, 'backups'), clock: { nowIso: () => now, monotonicMs: () => Date.parse(now) } });
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  async function raw(cookie, url, body, method = body === undefined ? 'GET' : 'POST') {
    return server.app.request('http://localhost' + url, { method, headers: { Cookie: cookie, 'Content-Type': 'application/json', 'x-portal': cookie.includes('student') ? 'student' : 'teacher' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  async function req(cookie, url, body, status = 200, method) {
    const response = await raw(cookie, url, body, method); const json = await response.json();
    assert.equal(response.status, status, url + ': ' + JSON.stringify(json)); return json.data ?? json.value;
  }
  let hasTeacher = false;
  async function register(name) {
    const response = await raw('', hasTeacher ? '/api/public/teacher/register' : '/api/public/teacher/setup', { loginName: name, password: 'Synthetic-only-123!' });
    assert.equal(response.status, 201); hasTeacher = true; return response.headers.get('set-cookie').split(';')[0];
  }
  const tc = await register('projection_owner');
  async function student(name, teacher = tc) {
    const data = await req(teacher, '/api/teacher/students', { displayName: name }, 201);
    const response = await raw('', '/api/public/s/' + encodeURIComponent(data.linkToken));
    assert.equal(response.status, 200); return { id: data.student.id, cookie: response.headers.get('set-cookie').split(';')[0] };
  }
  const learner = await student('Learner');
  const unit = await req(tc, '/api/teacher/import/commit', { markdown: markdown() });
  async function assignment(options = {}) { return (await req(tc, '/api/teacher/assignments', { title: 'Same source assignment', unitIds: [unit.unitId], studentIds: [learner.id], ...options }, 201)).assignments[0]; }
  async function start(a, who = learner) { return req(who.cookie, `/api/student/assignments/${a.id}/attempt`, {}); }
  async function answer(open, options = {}, who = learner) {
    const bootstrap = open.view ? null : await req(who.cookie, `/api/kernel/runs/${open.runId}/bootstrap`);
    const nodeId = open.view ? Object.keys(open.view.nodes)[0] : bootstrap.spec.nodes[0].nodeId;
    return req(who.cookie, `/api/kernel/runs/${open.runId}/commands`, { kind: 'submit_delivery', operationId: randomUUID(), runId: open.runId, nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 }, entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'B' } }], ...options });
  }
  const submit = (a, open, who = learner) => req(who.cookie, `/api/student/assignments/${a.id}/submit`, { runId: open.runId });
  async function complete(a, options = {}) { const opened = await start(a); await answer(opened, options); await submit(a, opened); return opened; }
  const overview = async (query = '?days=all', cookie = tc) => analyticsOverviewDataSchema.parse(await req(cookie, '/api/teacher/analytics/overview' + query));
  const wrong = async (who = learner) => wrongQuestionsDataSchema.parse(await req(who.cookie, '/api/student/wrong-questions')).questions;
  const notebook = async (id, who = learner) => req(who.cookie, '/api/student/notebook/questions/' + encodeURIComponent(id));
  return { server, tc, learner, unit, student, register, raw, req, assignment, start, answer, submit, complete, overview, wrong, notebook, tick: value => { now = value; } };
}

test('analytics matrix contains published assignments and dense authoritative current-state cells', async t => {
  const f = await fixture(t); const other = await f.student('Unassigned');
  const a = await f.assignment(); const b = await f.assignment({ title: 'Not yet started' });
  await f.complete(a);
  let result = await f.overview();
  assert.equal(result.matrix.assignmentColumns.length, 2, 'two actual publications must produce two columns');
  assert.equal(result.matrix.cells.length, 4, 'dense students x assignments');
  const cell = (studentId, assignmentId) => result.matrix.cells.find(c => c.studentId === studentId && c.assignmentId === assignmentId);
  assert.equal(cell(f.learner.id, a.id).status, 'graded'); assert.equal(cell(f.learner.id, b.id).status, 'not-started');
  assert.equal(cell(other.id, a.id).status, 'not-assigned');
  const draft = await f.start(b); await f.answer(draft); result = await f.overview();
  assert.equal(cell(f.learner.id, b.id).status, 'in-progress');
  f.tick('2026-11-29T10:00:00.000Z'); result = await f.overview('?days=1');
  assert.equal(result.overall.judgedCount, 0); assert.equal(result.matrix.cells.length, 4, 'matrix ignores the statistics date range');
  assert.equal(cell(f.learner.id, a.id).status, 'graded');
});

test('same immutable source aggregates two assignments into one wrong card and two notebook rounds', async t => {
  const f = await fixture(t); const a = await f.assignment(); const b = await f.assignment();
  const first = await f.complete(a); const second = await f.complete(b);
  assert.notEqual(Object.keys(first.view.nodes)[0], Object.keys(second.view.nodes)[0], 'actual assignment composition uses distinct node IDs');
  const wrong = await f.wrong(); assert.equal(wrong.length, 1, 'same source question must not split by remapped nodeId');
  assert.equal(wrong[0].wrongCount, 2); assert.equal(wrong[0].originUnitId, f.unit.unitId);
  const overview = await f.overview();
  assert.equal(overview.focus.points[0].knowledge, '未标注知识点', 'source keys are identities, not invented knowledge labels');
  const representative = overview.focus.points[0].representative;
  assert.equal(representative.sourceQuestionId, wrong[0].questionId);
  const detail = await f.req(f.tc, '/api/teacher/attempts/' + representative.attemptId);
  assert.equal(detail.questions.filter(q => q.questionId === representative.questionId).length, 1);
  const stats = await f.req(f.tc, '/api/teacher/analytics/student/' + f.learner.id + '?days=all');
  assert.equal(stats.knowledge[0].knowledge, '未标注知识点');
  const notebook = studentNotebookDataSchema.parse(await f.notebook(wrong[0].questionId));
  assert.equal(notebook.rounds.length, 2); assert.deepEqual(notebook.rounds.map(r => r.roundOrdinal), [1, 2]);
  assert.ok(notebook.rounds.every(r => r.question.stemMd.includes('Frozen source')));
  // Old deep links use node IDs; resolving one must still expand the proven source history.
  assert.equal((await f.notebook(Object.keys(first.view.nodes)[0])).rounds.length, 2);
});

test('different source units sharing q.id stay distinct while revised source keeps frozen notebook snapshots', async t => {
  const f = await fixture(t); await f.complete(await f.assignment());
  const otherUnit = await f.req(f.tc, '/api/teacher/import/commit', { markdown: markdown('source_two', 'Independent other source') });
  await f.complete(await f.assignment({ unitIds: [otherUnit.unitId] }));
  const revised = await f.req(f.tc, '/api/teacher/import/commit', { markdown: markdown('source_one', 'Revised original source') });
  assert.equal(revised.unitId, f.unit.unitId); assert.notEqual(revised.specVersion, f.unit.specVersion);
  await f.complete(await f.assignment());
  const cards = await f.wrong(); assert.equal(cards.length, 2, 'unit identity, not q.id or assignment node, defines a source');
  const original = cards.find(c => c.originUnitId === f.unit.unitId);
  const history = await f.notebook(original.questionId); assert.equal(history.rounds.length, 2);
  assert.deepEqual(new Set(history.rounds.map(r => r.question.stemMd.trim())), new Set(['Frozen source question', 'Revised original source']));
  assert.equal(new Set(history.rounds.map(r => r.question.questionRevisionId)).size, 2);
  assert.ok(history.rounds.every(r => r.questionVersion === null), 'do not invent legacy numeric versions from semver');
});

test('notebook exposes own projected evidence without hidden feedback or cross-student data', async t => {
  const f = await fixture(t); const other = await f.student('Other learner');
  const a = await f.assignment({ answerRelease: 'after_due', dueAt: '2026-11-28T10:00:00.000Z' });
  const opened = await f.complete(a); const nodeId = Object.keys(opened.view.nodes)[0];
  const book = await f.notebook(nodeId); assert.equal(book.rounds.length, 1);
  const round = book.rounds[0]; assert.equal(round.release, null); assert.equal(round.evidence, null);
  assert.ok(round.kernelEvidence, 'existing Kernel deliveries must not be discarded or forged into NoteVersion IDs');
  assert.equal(round.kernelEvidence.runId, opened.runId); assert.equal(round.kernelEvidence.nodeId, nodeId);
  assert.equal(round.kernelEvidence.deliveries[0].entries[0].payload.value, 'B');
  assert.doesNotMatch(JSON.stringify(round.kernelEvidence), /verdict|outcome|solution|teacherComment|finalCorrect/);
  assert.deepEqual(await f.wrong(), []); assert.deepEqual((await f.notebook(nodeId, other)).rounds, []);
  const foreign = await f.register('foreign_teacher');
  const foreignStudent = await f.student('Foreign learner', foreign);
  assert.deepEqual((await f.notebook(nodeId, foreignStudent)).rounds, []);
  assert.equal((await f.overview('?days=all', foreign)).matrix.assignmentColumns.length, 0);
});

test('actual elapsed time and focused offline intersection replace constant zeros; unknown stays null', async t => {
  const f = await fixture(t); const a = await f.assignment(); const opened = await f.start(a); const nodeId = Object.keys(opened.view.nodes)[0];
  f.tick('2026-11-27T10:00:20.000Z');
  const events = [['question_focus', 0], ['net_offline', 5000], ['net_online', 10000], ['question_blur', 20000]].map(([eventType, ms]) => ({ runId: opened.runId, nodeId, eventType, clientAt: new Date(Date.parse('2026-11-27T10:00:00.000Z') + ms).toISOString(), payload: {} }));
  await f.req(f.learner.cookie, '/api/kernel/telemetry', { events });
  await f.answer(opened, { clientElapsedMs: 20000 }); await f.submit(a, opened);
  const result = await f.overview();
  assert.equal(result.offline.activeSecTotal, 20); assert.equal(result.offline.offlineSecTotal, 5); assert.equal(result.offline.offlineShare, 0.25);
  const cards = (await f.req(f.tc, '/api/teacher/attempts')).attempts;
  assert.equal(cards[0].activeSec, 20);
  const detail = await f.req(f.tc, '/api/teacher/attempts/' + cards[0].attemptId);
  assert.equal(detail.questions[0].activeSec, 20);
  const questionStats = (await f.req(f.tc, '/api/teacher/analytics/questions?days=all')).questions;
  assert.equal(questionStats[0].avgSec, 20); assert.equal(questionStats[0].medianSec, 20); assert.equal(questionStats[0].unitId, f.unit.unitId);
  const studentStats = await f.req(f.tc, '/api/teacher/analytics/student/' + f.learner.id + '?days=all');
  assert.equal(studentStats.offline.activeSecTotal, 20); assert.equal(studentStats.offline.offlineSecTotal, 5);
  await f.complete(await f.assignment());
  const unknown = (await f.req(f.tc, '/api/teacher/attempts')).attempts.find(c => c.runId !== opened.runId);
  assert.equal(unknown.activeSec, null, 'no evidence is not measured zero');
});

test('timing uses closed focus evidence only, excludes hidden intervals and rejects foreign telemetry', async t => {
  const f = await fixture(t); const a = await f.assignment(); const opened = await f.start(a); const nodeId = Object.keys(opened.view.nodes)[0];
  f.tick('2026-11-27T10:01:00.000Z');
  const at = seconds => new Date(Date.parse('2026-11-27T10:00:00.000Z') + seconds * 1000).toISOString();
  const events = [['question_focus', 0], ['net_offline', 2], ['page_hidden', 5], ['page_visible', 10], ['net_online', 12], ['question_blur', 15],
    ['question_focus', 20], ['net_offline', 30]].map(([eventType, second]) => ({ runId: opened.runId, nodeId, eventType, clientAt: at(second), payload: {} }));
  const other = await f.student('Foreign timing'); await f.req(other.cookie, '/api/kernel/telemetry', { events }, 403);
  await f.req(f.learner.cookie, '/api/kernel/telemetry', { events: [...events].reverse() });
  await f.answer(opened); await f.submit(a, opened);
  const overview = await f.overview();
  assert.equal(overview.offline.activeSecTotal, 10, 'closed [0,5]+[10,15], not the incomplete [20,30] interval');
  assert.equal(overview.offline.offlineSecTotal, 5, 'offline [2,5]+[10,12], hidden [5,10] excluded');
  assert.equal(overview.offline.offlineShare, 0.5);
  const onlyElapsed = await f.start(await f.assignment());
  await f.answer(onlyElapsed, { clientElapsedMs: 9000 });
  const cards = (await f.req(f.tc, '/api/teacher/attempts')).attempts;
  assert.equal(cards.find(c => c.runId === onlyElapsed.runId).activeSec, 9, 'elapsed evidence works without telemetry');
});

test('course matrix includes only current visible units, real redos and namespace-scoped dense member cells', async t => {
  const f = await fixture(t); const nonmember = await f.student('Not enrolled');
  const course = await f.req(f.tc, '/api/teacher/courses', { name: 'Visible course' }, 201);
  await f.req(f.tc, `/api/teacher/courses/${course.id}/members`, { studentIds: [f.learner.id] });
  await f.req(f.tc, `/api/teacher/courses/${course.id}/items`, { items: [{ kind: 'unit', refId: f.unit.unitId }], visible: true }, 201);
  const hiddenUnit = await f.req(f.tc, '/api/teacher/import/commit', { markdown: markdown('hidden_source', 'Hidden course question') });
  await f.req(f.tc, `/api/teacher/courses/${course.id}/items`, { items: [{ kind: 'unit', refId: hiddenUnit.unitId }], visible: false }, 201);
  const base = `/api/student/courses/${course.id}/units/${f.unit.unitId}`;
  let overview = await f.overview();
  assert.equal(overview.matrix.unitColumns.length, 1); assert.equal(overview.matrix.cells.length, 2);
  const cell = sid => overview.matrix.cells.find(c => c.kind === 'course-unit' && c.studentId === sid);
  assert.equal(cell(nonmember.id).status, 'not-assigned'); assert.equal(cell(f.learner.id).status, 'not-started');
  const first = await f.req(f.learner.cookie, base + '/attempt', {}); await f.answer(first); await f.req(f.learner.cookie, base + '/submit', { runId: first.runId });
  const redo = await f.req(f.learner.cookie, base + '/redo', { runId: first.runId });
  overview = await f.overview(); assert.equal(cell(f.learner.id).status, 'in-progress'); assert.equal(cell(f.learner.id).attemptCount, 2);
  assert.equal(cell(f.learner.id).redoCount, 1); assert.equal(cell(f.learner.id).firstScore, 0); assert.equal(overview.redoCount, 0, 'draft redo is not submitted');
  await f.answer(redo, { entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'A' } }] }); await f.req(f.learner.cookie, base + '/submit', { runId: redo.runId });
  overview = await f.overview(); assert.equal(cell(f.learner.id).status, 'graded'); assert.equal(cell(f.learner.id).firstScore, 0);
  assert.equal(overview.overall.judgedCount, 1, 'course redo excluded from first-attempt statistics'); assert.equal(overview.redoCount, 1);
  assert.equal((await f.overview('?days=all&courseId=' + course.id)).matrix.students.length, 1);
  f.tick('2026-11-27T10:01:00.000Z'); await f.complete(await f.assignment());
  assert.equal((await f.wrong()).length, 1, 'assignment/course share the same proven unit source');
  assert.equal((await f.notebook((await f.wrong())[0].questionId)).rounds.length, 3);
  f.tick('2026-11-29T10:00:00.000Z'); overview = await f.overview('?days=1');
  assert.equal(overview.redoCount, 0, 'redo respects time window'); assert.equal(cell(f.learner.id).attemptCount, 2, 'matrix is not time filtered');
});

test('legacy source recovery requires exact frozen composition, never current library text or q.id guesses', async t => {
  const f = await fixture(t); const a = await f.assignment(); const b = await f.assignment();
  await f.complete(a); await f.complete(b);
  const db = f.server.handle.app.kernel.store.db;
  db.prepare('DELETE FROM host_assignment_question_origins').run();
  await f.req(f.tc, '/api/teacher/import/commit', { markdown: markdown('source_one', 'Live content changed after both submissions') });
  let wrong = await f.wrong(); assert.equal(wrong.length, 1, 'existing immutable composition is sufficient for a proved mapping');
  const book = await f.notebook(wrong[0].questionId); assert.equal(book.rounds.length, 2);
  assert.ok(book.rounds.every(r => r.question.stemMd.includes('Frozen source question')));
  db.prepare('DELETE FROM host_assignment_units WHERE assignment_id=?').run(b.id);
  wrong = await f.wrong(); assert.equal(wrong.length, 2, 'missing historical provenance is isolated instead of guessing the live source');
  assert.equal(wrong.filter(q => q.originUnitId === null).length, 1);
});

test('notebook artifact evidence references a real frozen revision and the strict schema rejects grading additions', async t => {
  const f = await fixture(t);
  const unit = await f.req(f.tc, '/api/teacher/import/commit', { markdown: '---\nkind: practice\nunit: ink_source\n---\n\n::::question{id=ink_q type=solve difficulty=1}\nExplain in ink.\n::::\n' });
  const a = await f.assignment({ unitIds: [unit.unitId], answerRelease: 'after_due', dueAt: '2026-11-28T10:00:00.000Z' });
  const opened = await f.start(a); const nodeId = Object.keys(opened.view.nodes)[0];
  const ref = await f.req(f.learner.cookie, '/api/kernel/artifacts/freeze', { driverKey: 'ownclass.ink@1.0.0', runId: opened.runId, nodeId,
    rawContent: { engine: 'atrament', logicalWidth: 1000, strokes: [{ tool: 'pen', color: '#222222', weight: 2, points: [{ x: 10, y: 10, p: 0.5, t: 0 }, { x: 20, y: 20, p: 0.5, t: 1 }] }], deleted: [] } });
  await f.answer(opened, { entries: [{ slotId: 'response', payload: { kind: 'artifact_ref', ref } }] }); await f.submit(a, opened);
  const book = studentNotebookDataSchema.parse(await f.notebook(nodeId)); const evidence = notebookKernelEvidenceSchema.parse(book.rounds[0].kernelEvidence);
  assert.deepEqual(evidence.deliveries[0].entries[0].payload.ref, ref);
  assert.equal(book.rounds[0].evidence, null); assert.equal(book.rounds[0].release, null);
  assert.equal(notebookKernelEvidenceSchema.safeParse({ ...evidence, outcome: 'correct' }).success, false);
  const payload = evidence.deliveries[0].entries[0].payload;
  assert.equal(notebookKernelEvidenceSchema.safeParse({ ...evidence, deliveries: [{ ...evidence.deliveries[0], entries: [{ slotId: 'response', payload: { ...payload, ref: { ...payload.ref, teacherComment: 'hidden' } } }] }] }).success, false);
  await f.req(f.learner.cookie, `/api/kernel/artifacts/${ref.driverId}/${ref.artifactId}/${ref.revision}?runId=${opened.runId}&nodeId=${nodeId}`);
  const other = await f.student('Not artifact owner');
  await f.req(other.cookie, `/api/kernel/artifacts/${ref.driverId}/${ref.artifactId}/${ref.revision}?runId=${opened.runId}&nodeId=${nodeId}`, undefined, 403);
});

test('notebook resolves unambiguous short question.id, blocks cross-unit ambiguity, and returns V3 corrections and scratchpad', async t => {
  const f = await fixture(t);
  const a1 = await f.assignment();
  const opened1 = await f.start(a1);
  const nodeId1 = Object.keys(opened1.view.nodes)[0];
  const scratchRes = await f.raw(f.learner.cookie, `/api/v3/scratch-drafts/${encodeURIComponent(opened1.runId)}/${encodeURIComponent(nodeId1)}`, {
    expectedRevision: 0,
    mutationId: 'mut_nb_scratch_1',
    document: {
      version: 1, paperHeightLogical: 400, background: 'grid',
      ink: { width: 1000, strokes: [{ id: 'stroke_nb_0001', tool: 'pen', color: '#222222', weight: 2, points: [{ x: 15, y: 25, p: 0.5, t: 0 }, { x: 45, y: 65, p: 0.5, t: 20 }] }] },
    },
  }, 'PUT');
  assert.equal(scratchRes.status, 200);
  await f.answer(opened1);
  await f.submit(a1, opened1);

  // Unambiguous short DSL question id ('same_question') resolves the assignment round even though nodeId is hashed an_...
  const byShort = studentNotebookDataSchema.parse(await f.notebook('same_question'));
  assert.equal(byShort.rounds.length, 1);
  assert.equal(byShort.rounds[0].evidence, null);
  assert.equal(byShort.rounds[0].scratchEvidence?.state, 'frozen');
  assert.equal(byShort.rounds[0].correctionNote, null);

  // Save V3 text correction and verify notebook echoes correctionNote
  await f.req(f.learner.cookie, `/api/student/attempts/${byShort.rounds[0].attemptId}/review-facts/${encodeURIComponent(nodeId1)}`, {
    kind: 'correction', text: '订正笔记：移项变号后得 2。', expectedRevision: 0,
  }, 200, 'PUT');
  const withCorr = studentNotebookDataSchema.parse(await f.notebook('same_question'));
  assert.equal(withCorr.rounds[0].correctionNote?.text, '订正笔记：移项变号后得 2。');
  assert.equal(withCorr.rounds[0].correctionNote?.revision, 1);

  // Once a second distinct source unit also submits a question with id='same_question', short id becomes ambiguous -> rounds: []
  const secondUnit = await f.req(f.tc, '/api/teacher/import/commit', { markdown: markdown('source_two_ambig', 'Another unit sharing same_question') });
  await f.complete(await f.assignment({ unitIds: [secondUnit.unitId] }));
  const ambiguous = studentNotebookDataSchema.parse(await f.notebook('same_question'));
  assert.deepEqual(ambiguous.rounds, []);
});
