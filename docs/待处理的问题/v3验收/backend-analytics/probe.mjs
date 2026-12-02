import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { analyticsOverviewDataSchema, analyticsQuestionsDataSchema, analyticsStudentDataSchema } from '@tutor/contract';
import { createOwnClassV3Server } from '../../../../apps/server/dist/v3-app.js';

// 不接受实例、路径、账号或密钥参数。仅访问进程内 Hono 路由；两个会话均在临时库中创建。
const args = process.argv.slice(2);
assert(args.length === 0 || (args.length === 1 && args[0] === '--observe'), '用法：node probe.mjs [--observe]');
const dir = mkdtempSync(path.join(tmpdir(), 'ownclass-analytics-readback-'));
process.env.OWNCLASS_SECRET_KEY = randomUUID() + randomUUID();
let now = '2026-11-01T16:03:00.000Z'; // 北京已是 11 月 2 日周一。
const tick = seconds => { now = new Date(Date.parse(now) + seconds * 1000).toISOString(); };
const config = {
  databasePath: path.join(dir, 'db'), blobDir: path.join(dir, 'blobs'), backupDir: path.join(dir, 'backups'),
  clock: { nowIso: () => now, monotonicMs: () => Date.parse(now) },
};
let server;
const questions = ['Q1', 'Q2', 'Q3'];
const tags = { Q1: ['分数运算', '约分'], Q2: ['分数运算'], Q3: ['分数运算'] };
const markdown = ['---', 'kind: practice', 'unit: analytics_sample', 'title: 学情复验单元', '---', '',
  ...questions.map(q => `::::question{id=sample_${q} type=choice difficulty=1 knowledge="${tags[q].join('|')}"}\n合成题 ${q}\n- [x] 甲\n- [ ] 乙\n- [ ] 丙\n::::\n`),
].join('\n');

function label(stem) {
  const matches = questions.filter(q => stem.trim() === `合成题 ${q}`);
  assert.equal(matches.length, 1, '只用夹具预先指定的题干标记对照，不用作答顺序或内部 ID 猜题');
  return matches[0];
}
function sorted(rows) {
  return [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b), 'en'));
}
const rate = value => value === null ? null : Number(value.toFixed(4));
const tally = data => [data.correctCount, data.judgedCount];
const trend = rows => rows.map(w => [w.weekStart, w.attemptCount, w.correctCount, w.judgedCount, rate(w.correctRate)]);
const knowledge = rows => sorted(rows.map(r => [r.knowledge, r.wrongCount, r.judgedCount, rate(r.correctRate)]));
const check = (id, expected, actual) => ({ id, pass: isDeepStrictEqual(expected, actual), expected, actual });

async function request(session, route, body, status = 200) {
  const response = await server.app.request('http://localhost' + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', cookie: session?.cookie ?? '', 'x-portal': session?.role ?? 'teacher' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.equal(response.status, status, '夹具 HTTP 状态异常：' + route.split('?')[0]);
  return response;
}
async function api(session, route, body, status) {
  const json = await (await request(session, route, body, status)).json();
  assert.equal(json.ok, true);
  return json.data ?? json.value;
}
async function login(role, route, body, status = 200) {
  const response = await request({ role, cookie: '' }, route, body, status);
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  assert(cookie);
  return { role, cookie };
}
async function acrossRestart(read) {
  const before = await read();
  server.close(); server = undefined;
  server = createOwnClassV3Server(config);
  const after = await read();
  assert.deepEqual(after, before, '同一临时库、同一身份，重开服务后的读数不一致');
  return after;
}

async function audit() {
  server = createOwnClassV3Server(config);
  const credentials = { username: 'analytics_fixture', password: 'Audit-' + randomUUID() };
  let teacher = await login('teacher', '/api/auth/register-teacher', { ...credentials, displayName: '合成教师' }, 201);
  const person = await api(teacher, '/api/teacher/students', { displayName: '合成学生' }, 201);
  const loginStudent = () => login('student', '/api/auth/student-link-login', { loginToken: person.linkToken });
  let student = await loginStudent();
  const unit = await api(teacher, '/api/teacher/import/commit', { markdown });
  const course = await api(teacher, '/api/teacher/courses', { name: '学情复验课程' }, 201);
  await api(teacher, `/api/teacher/courses/${course.id}/members`, { studentIds: [person.student.id] });
  await api(teacher, `/api/teacher/courses/${course.id}/items`, { items: [{ kind: 'unit', refId: unit.unitId }], visible: true }, 201);
  const courseRoute = `/api/student/courses/${course.id}/units/${unit.unitId}`;
  const history = [];

  const overview = async (query = 'days=all&focusDays=30') => analyticsOverviewDataSchema.parse(await api(teacher, '/api/teacher/analytics/overview?' + query));
  const profile = async (query = 'days=all') => analyticsStudentDataSchema.parse(await api(teacher, `/api/teacher/analytics/student/${person.student.id}?` + query));
  const byQuestion = async (query = 'days=all') => {
    const data = analyticsQuestionsDataSchema.parse(await api(teacher, '/api/teacher/analytics/questions?' + query));
    const byName = new Map(data.questions.map(q => [label(q.stemMd), q]));
    assert.equal(byName.size, data.questions.length, '题目统计不得重复同一已证实的源题');
    return questions.map(q => byName.get(q)).filter(Boolean);
  };
  function matrix(o) {
    const cell = o.matrix.cells.find(c => c.kind === 'course-unit' && c.unitId === unit.unitId && c.studentId === person.student.id);
    assert(cell);
    return { attempts: cell.attemptCount, redos: cell.redoCount, first: cell.firstScore, status: cell.status };
  }
  function redoRows(p) {
    return p.redo.map(r => ({ sameCourseAndUnit: r.courseId === course.id && r.unitId === unit.unitId,
      attempts: r.attemptCount, redos: r.redoCount, first: r.firstScore, latest: r.latestSubmittedAt }));
  }

  async function answer(runId, entries) {
    const boot = await api(student, `/api/kernel/runs/${runId}/bootstrap`);
    const seen = [];
    for (const node of boot.spec.nodes) {
      const slot = node.slots[0];
      const item = boot.publicItems.find(i => i.itemId === slot.itemRef.itemId && i.version === slot.itemRef.version);
      const q = label(item.publicPayload.stemMd);
      assert.deepEqual(item.publicPayload.knowledge, tags[q]);
      const { choice, seconds } = entries[q];
      seen.push(q);
      tick(1); // 不同题的焦点事件不共用边界时刻。
      if (seconds !== null) {
        const focusAt = now;
        tick(seconds);
        const events = [['question_focus', focusAt], ['question_blur', now]].map(([eventType, clientAt]) =>
          ({ runId, nodeId: node.nodeId, eventType, clientAt, payload: {} }));
        await api(student, '/api/kernel/telemetry', { events });
      }
      await api(student, `/api/kernel/runs/${runId}/commands`, {
        kind: 'submit_delivery', operationId: randomUUID(), runId, nodeId: node.nodeId,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: slot.slotId, payload: { kind: 'scalar', value: choice } }],
      });
    }
    assert.deepEqual(seen.sort(), Object.keys(entries).sort());
  }
  async function finish(alias, source, route, opened, choices, seconds) {
    const entries = Object.fromEntries(questions.map((q, i) => [q, { choice: choices[i], seconds: seconds[i] }]));
    await answer(opened.runId, entries);
    await api(student, route + '/submit', { runId: opened.runId });
    history.push({ alias, source, runId: opened.runId, submittedAt: now, choices, seconds });
  }
  async function assignment(alias, choices, seconds) {
    const publication = await api(teacher, '/api/teacher/assignments', { title: alias, unitIds: [unit.unitId], studentIds: [person.student.id] }, 201);
    const route = `/api/student/assignments/${publication.assignments[0].id}`;
    await finish(alias, 'assignment', route, await api(student, route + '/attempt', {}), choices, seconds);
  }
  const empty = await overview();
  assert.deepEqual([empty.overall.judgedCount, empty.overall.correctRate, empty.trend], [0, null, []]);
  await assignment('A1', ['B', 'B', 'A'], [10, 10, null]);
  now = '2026-11-15T16:03:00.000Z';
  // 跨过正常会话期限后重新登录，不绕过身份校验或延长有效期。
  teacher = await login('teacher', '/api/auth/login', credentials);
  student = await loginStudent();
  await assignment('A2', ['C', 'B', 'A'], [30, 20, null]);
  now = '2026-11-16T10:00:00.000Z';
  const first = await api(student, courseRoute + '/attempt', {});
  await finish('C1', 'course', courseRoute, first, ['A', 'A', 'A'], [10, 10, null]);
  now = '2026-11-16T11:00:00.000Z';
  const redo = await api(student, courseRoute + '/redo', { runId: first.runId });
  assert.notEqual(redo.runId, first.runId);
  const draft = await acrossRestart(async () => {
    const o = await overview();
    return { matrix: matrix(o), submittedRedos: o.redoCount, profile: redoRows(await profile()) };
  });
  assert.deepEqual(draft.matrix, { attempts: 2, redos: 1, first: 100, status: 'in-progress' });
  assert.equal(draft.submittedRedos, 0);
  await finish('C2', 'course', courseRoute, redo, ['B', 'B', 'B'], [10, 10, null]);

  async function readPrimary() {
    const records = (await api(student, '/api/student/records')).records;
    assert.equal(records.length, history.length);
    const aliases = new Map();
    const details = [];
    for (const h of history) {
      const r = records.find(record => record.runId === h.runId);
      assert(r); assert.equal(r.submittedAt, h.submittedAt); assert.equal(r.sourceType, h.source);
      aliases.set(r.attemptId, h.alias);
      const detail = await api(teacher, '/api/teacher/attempts/' + r.attemptId);
      const byName = new Map(detail.questions.map(q => [label(q.publicQuestion.stemMd), q]));
      assert.equal(detail.questions.length, 3);
      const rows = questions.map(name => byName.get(name));
      assert.deepEqual(rows.map(q => q.answer), h.choices.map(choice => ({ kind: 'choice', index: 'ABC'.indexOf(choice) })));
      assert.deepEqual(rows.map(q => q.activeSec), h.seconds);
      assert.deepEqual(rows.map(q => q.finalCorrect), h.choices.map(choice => choice === 'A'));
      details.push({ attempt: h.alias, submittedAt: r.submittedAt, source: r.sourceType,
        choices: rows.map(q => 'ABC'[q.answer.index]), seconds: rows.map(q => q.activeSec), correct: rows.map(q => q.finalCorrect) });
    }
    const o = await overview(), p = await profile(), qs = await byQuestion();
    assert.equal(qs.length, 3);
    assert.deepEqual(tally(o.overall), [5, 9]);
    assert.deepEqual(qs.map(q => q.judgedCount - q.correctCount), [2, 2, 0]);
    assert.deepEqual(matrix(o), { attempts: 2, redos: 1, first: 100, status: 'graded' });
    assert.equal(o.redoCount, 1);
    const narrow = await byQuestion('days=1');
    assert.deepEqual(qs.map(q => q.medianSec), [10, 10, null]);
    assert.deepEqual(narrow.map(q => q.medianSec), [20, 15, null]);
    const anomalies = p => sorted(p.anomalies.map(r => [label(r.stemMd), aliases.get(r.attemptId) ?? '未知轮次', r.activeSec, r.medianSec, r.multipleOfMedian, r.reasons]));
    const courseQuery = `days=all&courseId=${course.id}`;
    const courseOverview = tally((await overview(courseQuery)).overall);
    assert.deepEqual(courseOverview, [3, 3]);

    const topicRows = sorted([['分数运算', 4, 9, rate(5/9)], ['约分', 2, 3, rate(1/3)]]);
    const weeks = [['2026-11-02', 1, 1, 3, rate(1/3)], ['2026-11-09', 0, 0, 0, null], ['2026-11-16', 2, 4, 6, rate(4/6)]];
    const redoAt = latest => [{ sameCourseAndUnit: true, attempts: 2, redos: 1, first: 100, latest }];
    const anomalous = { counts: [1, 0, 0], rows: [['Q1', 'A2', 30, 10, 3, ['slow']]] };
    return {
      controls: { details, overall: tally(o.overall), questionWrongCounts: qs.map(q => q.judgedCount - q.correctCount),
        mediansAll: qs.map(q => q.medianSec), mediansOneDay: narrow.map(q => q.medianSec), courseOverview,
        redoDraft: { matrix: draft.matrix, submittedRedos: draft.submittedRedos }, redoSubmitted: { matrix: matrix(o), submittedRedos: o.redoCount } },
      results: [
        check('course-filter', { profile: [3, 3], questions: [[1, 1], [1, 1], [1, 1]] },
          { profile: tally((await profile(courseQuery)).totals), questions: (await byQuestion(courseQuery)).map(tally) }),
        check('knowledge', { focus: topicRows, profile: topicRows }, { focus: knowledge(o.focus.points), profile: knowledge(p.knowledge) }),
        check('wrong-history', sorted([['Q1', 'A2', 'C'], ['Q2', 'A2', 'B']]),
          sorted(p.wrongQuestions.map(q => [label(q.stemMd), aliases.get(q.attemptId) ?? '未知轮次', q.answerText]))),
        check('wrong-choice-distribution', [[['B', 1], ['C', 1]], [['B', 2]], []],
          qs.map(q => sorted(q.wrongAnswers.map(w => [w.answerText, w.count])))),
        check('empty-week', { overview: weeks, profile: weeks }, { overview: trend(o.trend), profile: trend(p.trend) }),
        check('course-redo', { draft: redoAt(history[2].submittedAt), submitted: redoAt(history[3].submittedAt) }, { draft: draft.profile, submitted: redoRows(p) }),
        check('slow-question', { all: anomalous, oneDay: anomalous }, { all: { counts: qs.map(q => q.anomalyCount), rows: anomalies(p) },
          oneDay: { counts: narrow.map(q => q.anomalyCount), rows: anomalies(await profile('days=1')) } }),
      ],
    };
  }
  const primary = await acrossRestart(readPrimary);

  // 错题重练最后单独引入；它不影响上面七项的证据。
  now = '2026-11-16T12:00:00.000Z';
  const cards = (await api(student, '/api/student/wrong-questions?includeResolved=true')).questions;
  const source = cards.find(q => label(q.stemMd) === 'Q1');
  assert(source); assert.equal(source.rounds.length, 4);
  const w = await api(student, '/api/student/wrong-practice', { questionIds: [source.questionId], operationId: randomUUID() }, 201);
  await answer(w.runId, { Q1: { choice: 'A', seconds: null } });
  async function regularCounts() {
    return { overview: tally((await overview()).overall), profile: tally((await profile()).totals), questions: (await byQuestion()).map(tally) };
  }
  const before = await regularCounts();
  assert.deepEqual(before, { overview: [5, 9], profile: [5, 9], questions: [[1, 3], [1, 3], [3, 3]] });
  await api(student, `/api/student/wrong-practice/${w.runId}/submit`, {});
  const after = await acrossRestart(async () => {
    const records = (await api(student, '/api/student/records')).records;
    assert.equal(records.length, 5);
    const record = records.find(r => r.runId === w.runId);
    assert(record); assert.equal(record.submittedAt, now); assert.equal(record.sourceType, 'wrong'); assert.equal(record.score, 100);
    const book = await api(student, '/api/student/notebook/questions/' + encodeURIComponent(source.questionId));
    assert.equal(book.rounds.length, 5); assert.equal(book.rounds.at(-1).sourceType, 'wrong');
    return regularCounts();
  });
  return { schemaVersion: 1, restartMatches: true, controls: { ...primary.controls, wrongPractice: { source: 'wrong', score: 100, personalRounds: 5 } },
    results: [check('wrong-practice-scope', before, after), ...primary.results] };
}

try {
  const report = await audit();
  console.log(JSON.stringify(report, null, 2));
  if (!args.includes('--observe') && report.results.some(r => !r.pass)) process.exitCode = 1;
} finally {
  try { server?.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
}
