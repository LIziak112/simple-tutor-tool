import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  analyticsOverviewDataSchema, analyticsQuestionsDataSchema, analyticsStudentDataSchema,
} from '@tutor/contract';

const initialTime = '2026-11-01T16:00:00.000Z';
const serverEntry = new URL('./fixtures/pr228-analytics-server.mjs', import.meta.url);
const webRoot = process.env.OWNCLASS_PR228_WEB_ROOT;
const tally = row => [row.correctCount, row.judgedCount];

function choice(stem, knowledge, hints = '') {
  return [
    `::::question{id=q1 type=choice difficulty=1 knowledge="${knowledge}"}`,
    stem, '- [x] 甲', '- [ ] 乙', '- [ ] 丙', hints, '::::',
  ].join('\n');
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ownclass-pr228-'));
  const secret = randomUUID() + randomUUID();
  let time = initialTime;
  let child;
  let address;

  async function stop() {
    if (!child) return;
    const current = child;
    child = undefined;
    if (current.exitCode !== null || current.signalCode !== null) return;
    const exited = once(current, 'exit', { signal: AbortSignal.timeout(5000) });
    current.kill('SIGTERM');
    try {
      assert.deepEqual(await exited, [0, null], 'server must close SQLite before restart');
    } finally {
      if (current.exitCode === null && current.signalCode === null) current.kill('SIGKILL');
    }
  }

  async function start() {
    child = fork(serverEntry, [], {
      execArgv: [],
      env: {
        NODE_ENV: 'test', OWNCLASS_DATA_DIR: dir, OWNCLASS_SECRET_KEY: secret, OWNCLASS_TEST_TIME: time,
        ...(webRoot ? { OWNCLASS_TEST_WEB_ROOT: resolve(webRoot) } : {}),
      },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    const [{ port }] = await once(child, 'message', { signal: AbortSignal.timeout(5000) });
    assert.ok(Number.isSafeInteger(port) && port > 0);
    address = `http://127.0.0.1:${port}`;
  }

  t.after(async () => {
    try { await stop(); } finally { await rm(dir, { recursive: true, force: true }); }
  });
  await start();

  async function move(nextTime) {
    const ack = once(child, 'message', { signal: AbortSignal.timeout(5000) });
    child.send({ time: nextTime });
    const [reply] = await ack;
    assert.deepEqual(reply, { time: nextTime });
    time = nextTime;
  }

  async function acrossRestart(read) {
    const originalProcess = child;
    const before = await read();
    await stop();
    assert.equal(originalProcess.exitCode, 0);
    await start();
    assert.notEqual(child.pid, originalProcess.pid);
    const after = await read();
    assert.deepEqual(after, before, 'new process, same database and sessions');
    return after;
  }

  async function request(session, route, body, status = 200) {
    const response = await fetch(address + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'content-type': 'application/json', cookie: session.cookie ?? '', 'x-portal': session.role,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    const json = await response.json();
    assert.equal(response.status, status, `${route}: ${JSON.stringify(json)}`);
    return { response, json };
  }
  async function api(session, route, body, status) {
    const { json } = await request(session, route, body, status);
    assert.equal(json.ok, true);
    return json.data ?? json.value;
  }
  async function login(role, route, body, status) {
    const { response } = await request({ role }, route, body, status);
    const cookie = response.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie);
    return { role, cookie };
  }
  const teacherCredentials = new Map();
  async function register(username) {
    const credentials = { username, password: 'Synthetic-' + randomUUID() };
    const session = await login('teacher', '/api/auth/register-teacher', { ...credentials, displayName: username }, 201);
    teacherCredentials.set(session, credentials);
    return session;
  }
  const teacher = await register('analytics_owner');
  const studentTokens = new Map();
  async function learner(name, owner = teacher) {
    const { student, linkToken } = await api(owner, '/api/teacher/students', { displayName: name }, 201);
    const session = await login('student', '/api/auth/student-link-login', { loginToken: linkToken });
    const result = { id: student.id, ...session };
    studentTokens.set(result, linkToken);
    return result;
  }
  const student = await learner('Synthetic learner');
  async function renew(...sessions) {
    for (const session of sessions) {
      const fresh = session.role === 'teacher'
        ? await login('teacher', '/api/auth/login', teacherCredentials.get(session))
        : await login('student', '/api/auth/student-link-login', { loginToken: studentTokens.get(session) });
      session.cookie = fresh.cookie;
    }
  }
  const importUnit = async (slug, ...blocks) => {
    const markdown = [`---\nkind: practice\nunit: ${slug}\ntitle: ${slug}\n---\n`, ...blocks].join('\n\n');
    return (await api(teacher, '/api/teacher/import/commit', { markdown })).unitId;
  };
  const course = async (name, owner = teacher) => (await api(owner, '/api/teacher/courses', { name }, 201)).id;
  const assignment = async (unitId, options = {}) => {
    const { assignments } = await api(teacher, '/api/teacher/assignments', {
      title: 'Synthetic assignment', unitIds: [unitId], studentIds: [student.id], ...options,
    }, 201);
    return `/api/student/assignments/${assignments[0].id}`;
  };
  const command = (session, runId, input) => api(session, `/api/kernel/runs/${runId}/commands`, {
    operationId: randomUUID(), runId, ...input,
  });
  const boot = (session, runId) => api(session, `/api/kernel/runs/${runId}/bootstrap`);
  async function answer(runId, entries, session = student) {
    const { spec, publicItems } = await boot(session, runId);
    for (const node of spec.nodes) {
      const [slot] = node.slots;
      const item = publicItems.find(i => i.itemId === slot.itemRef.itemId && i.version === slot.itemRef.version);
      const entry = entries[item.publicPayload.stemMd.trim()] ?? entries[item.publicPayload.id];
      assert.ok(entry, item.publicPayload.stemMd);
      const { value, hints = 0, seconds, openFocus = false } = entry;
      assert.ok(hints <= item.publicPayload.hintCount);
      for (let i = 0; i < hints; i++) {
        const { fact } = await command(session, runId, {
          kind: 'record_observation', nodeId: node.nodeId, observationType: 'hint', meta: { source: 'student_workspace' },
        });
        assert.deepEqual([fact.kind, fact.observationType, fact.nodeId], ['observation', 'hint', node.nodeId]);
      }
      if (seconds !== undefined) {
        const begin = time;
        await move(new Date(Date.parse(begin) + seconds * 1000).toISOString());
        await api(session, '/api/kernel/telemetry', { events: [
          { runId, nodeId: node.nodeId, eventType: 'question_focus', clientAt: begin, payload: {} },
          { runId, nodeId: node.nodeId, eventType: 'question_blur', clientAt: time, payload: {} },
        ] });
        await move(new Date(Date.parse(time) + 1000).toISOString());
      }
      if (openFocus) {
        await api(session, '/api/kernel/telemetry', { events: [
          { runId, nodeId: node.nodeId, eventType: 'question_focus', clientAt: time, payload: {} },
        ] });
        await move(new Date(Date.parse(time) + 30_000).toISOString());
      }
      await command(session, runId, {
        kind: 'submit_delivery', nodeId: node.nodeId,
        attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
        entries: [{ slotId: slot.slotId, payload: { kind: 'scalar', value } }],
      });
    }
  }

  const submit = (route, runId) => api(student, route + '/submit', { runId });
  async function finish(route, entries) {
    const { runId } = await api(student, route + '/attempt', {});
    await answer(runId, entries);
    await submit(route, runId);
    return runId;
  }
  async function detail(runId) {
    const { records } = await api(student, '/api/student/records');
    const record = records.find(row => row.runId === runId);
    assert.ok(record);
    return api(teacher, '/api/teacher/attempts/' + record.attemptId);
  }

  const overview = async (query = 'days=all', session = teacher) => analyticsOverviewDataSchema.parse(
    await api(session, `/api/teacher/analytics/overview?${query}`));
  const profile = async (query = 'days=all', session = teacher) => analyticsStudentDataSchema.parse(
    await api(session, `/api/teacher/analytics/student/${student.id}?${query}`));
  const questions = async (query = 'days=all', session = teacher) => analyticsQuestionsDataSchema.parse(
    await api(session, `/api/teacher/analytics/questions?${query}`)).questions;
  return { api, request, teacher, student, register, learner, importUnit, course, assignment, answer, submit, finish,
    detail, overview, profile, questions, move, renew, acrossRestart, boot, command, now: () => time, origin: () => address };
}

test('228 scope, weeks and redo survive independent process restarts', async t => {
  const f = await fixture(t);
  const stem = 'Course and assignment question';
  const unit = await f.importUnit('analytics_scope', choice(stem, 'scope'));
  const course = await f.course('In scope');
  const empty = await f.course('Empty course');
  const stranger = await f.register('analytics_stranger');
  const foreign = await f.course('Foreign course', stranger);
  const peer = await f.learner('Same teacher other learner');
  await f.api(f.teacher, `/api/teacher/courses/${course}/members`, { studentIds: [f.student.id] });
  await f.api(f.teacher, `/api/teacher/courses/${course}/items`, { items: [{ kind: 'unit', refId: unit }] }, 201);
  const route = `/api/student/courses/${course}/units/${unit}`;
  const wrong = { [stem]: { value: 'B' } };
  const correct = { [stem]: { value: 'A' } };

  const excluded = await f.finish(await f.assignment(unit), wrong);
  // The Beijing week beginning Nov 9 remains empty.
  await f.move('2026-11-15T16:00:00.000Z');
  await f.renew(f.teacher, f.student, stranger, peer);
  const attached = await f.finish(await f.assignment(unit, { courseId: course }), wrong);
  const first = await f.finish(route, correct);
  const firstAt = f.now();
  await f.move('2026-11-15T17:00:00.000Z');
  const { runId: redo } = await f.api(f.student, route + '/redo', { runId: first });
  await f.answer(redo, wrong);
  const focusQuery = `days=all&courseId=${course}`;
  const readCourse = async (query = focusQuery) => {
    const overview = await f.overview(query);
    return {
      overview: tally(overview.overall), profile: tally((await f.profile(query)).totals),
      questions: (await f.questions(query)).map(tally), submittedRedos: overview.redoCount,
      rows: (await f.profile(query)).redo.map(row => [row.courseId, row.unitId, row.attemptCount, row.redoCount, row.firstScore, row.latestSubmittedAt]),
      matrix: overview.matrix.cells.find(cell => cell.kind === 'course-unit'),
    };
  };
  const draft = await f.acrossRestart(readCourse);
  assert.deepEqual([draft.overview, draft.profile, draft.questions], [[1, 2], [1, 2], [[1, 2]]]);
  assert.equal(draft.submittedRedos, 0);
  assert.equal(draft.matrix.status, 'in-progress');
  assert.deepEqual(draft.rows, [[course, unit, 2, 1, 100, firstAt]]);
  await f.submit(route, redo);
  const done = await f.acrossRestart(readCourse);
  assert.deepEqual(done.rows, [[course, unit, 2, 1, 100, f.now()]]);
  assert.deepEqual([done.submittedRedos, done.matrix.status, done.matrix.redoCount], [1, 'graded', 1]);

  const trend = view => view.trend.map(row => [row.weekStart, row.attemptCount, ...tally(row), row.correctRate]);
  const weeks = [
    ['2026-11-02', 1, 0, 1, 0], ['2026-11-09', 0, 0, 0, null], ['2026-11-16', 2, 1, 2, 0.5],
  ];
  assert.deepEqual(trend(await f.overview()), weeks);
  assert.deepEqual(trend(await f.profile()), weeks);
  assert.deepEqual((await f.questions()).map(tally), [[1, 3]]);
  assert.equal((await f.detail(attached)).courseId, course);
  assert.equal((await f.detail(excluded)).courseId, null);
  for (const unused of [empty, foreign, randomUUID()]) {
    const query = `days=all&courseId=${unused}`;
    assert.deepEqual((await f.overview(query)).trend, []);
    assert.deepEqual((await f.profile(query)).trend, []);
    assert.deepEqual((await f.profile(query)).redo, []);
    assert.deepEqual(await f.questions(query), []);
  }

  await f.move('2026-11-15T18:00:00.000Z');
  const { questions: cards } = await f.api(f.student, '/api/student/wrong-questions?includeResolved=true');
  assert.equal(cards.length, 1);
  const { questionId } = cards[0];
  const practice = await f.api(f.student, '/api/student/wrong-practice', {
    questionIds: [questionId], operationId: randomUUID(),
  }, 201);
  await f.answer(practice.runId, correct);
  const counts = async () => [tally((await f.overview()).overall), tally((await f.profile()).totals), (await f.questions()).map(tally)];
  assert.deepEqual(await counts(), [[1, 3], [1, 3], [[1, 3]]]);
  await f.api(f.student, `/api/student/wrong-practice/${practice.runId}/submit`, {});
  await f.acrossRestart(async () => {
    assert.deepEqual(await counts(), [[1, 3], [1, 3], [[1, 3]]]);
    const notebook = await f.api(f.student, `/api/student/notebook/questions/${encodeURIComponent(questionId)}`);
    assert.equal(notebook.rounds.length, 5);
    assert.equal(notebook.rounds.at(-1).sourceType, 'wrong');
    const record = await f.detail(practice.runId);
    assert.deepEqual([record.sourceType, record.scoreFinal], ['wrong', 100]);
  });

  // Matrix and profile redo stay visible beyond the one-day submission window.
  await f.move('2026-11-18T16:00:00.000Z');
  await f.renew(f.teacher, f.student, stranger, peer);
  const afterWindow = await readCourse(`days=1&courseId=${course}`);
  assert.deepEqual([afterWindow.overview, afterWindow.profile, afterWindow.questions, afterWindow.submittedRedos],
    [[0, 0], [0, 0], [], 0]);
  assert.deepEqual(afterWindow.rows, done.rows);
  assert.equal(afterWindow.matrix.latestSubmittedAt, done.matrix.latestSubmittedAt);

  for (const [session, status, error] of [[f.student, 401, 'UNAUTHORIZED'], [stranger, 404, 'STUDENT_NOT_FOUND']]) {
    const { json } = await f.request(session, `/api/teacher/analytics/student/${f.student.id}?days=all`, undefined, status);
    assert.equal(json.error, error);
  }
  for (const path of ['overview', 'questions']) {
    assert.equal((await f.request(peer, `/api/teacher/analytics/${path}`, undefined, 401)).json.error, 'UNAUTHORIZED');
  }
  assert.deepEqual(await f.questions('days=all', stranger), []);
  assert.deepEqual((await f.overview('days=all', stranger)).matrix.students, []);
  assert.equal((await f.request(peer, `/api/kernel/runs/${redo}/bootstrap`, undefined, 403)).json.ok, false);
  for (const path of ['overview', 'questions', `student/${f.student.id}`]) {
    for (const query of ['courseId=abc', 'days=0', 'focusDays=999999999999']) {
      assert.equal((await f.request(f.teacher, `/api/teacher/analytics/${path}?${query}`, undefined, 400)).json.error, 'VALIDATION_ERROR');
    }
  }
});

test('228 frozen identity, effective judgments and wrong answer ranking survive restart', async t => {
  const f = await fixture(t);
  const stem = 'Two source units share this exact stem';
  const unitA = await f.importUnit('analytics_source_a', choice(stem, 'Topic|Alpha'));
  const unitB = await f.importUnit('analytics_source_b', choice(stem, 'Topic|Beta'));
  const first = await f.finish(await f.assignment(unitA), { [stem]: { value: 'B' } });
  assert.equal(await f.importUnit('analytics_source_a', choice(stem, 'Topic|Gamma')), unitA);
  const second = await f.finish(await f.assignment(unitA), { [stem]: { value: 'C' } });
  const distinct = await f.finish(await f.assignment(unitB), { [stem]: { value: 'B' } });
  const judge = 'Synthetic true or false';
  const solve = 'Synthetic handwritten reasoning';
  const other = await f.importUnit('analytics_other_kinds',
    '::::question{id=judge type=judge difficulty=1 knowledge="Judge"}\n' + judge + ' [[正确]]\n::::',
    '::::question{id=solve type=solve difficulty=1 knowledge="Pending"}\n' + solve + '\n::::');
  await f.finish(await f.assignment(other), {
    judge: { value: 'false' }, solve: { value: 'Waiting for manual judgment' },
  });
  const [one, two, separate] = await Promise.all([f.detail(first), f.detail(second), f.detail(distinct)]);
  assert.equal(one.submittedAt, two.submittedAt);
  assert.equal(one.submittedAt, separate.submittedAt);
  assert.notEqual(one.questions[0].questionId, two.questions[0].questionId);
  assert.deepEqual([one, two, separate].map(r => r.questions[0].finalCorrect), [false, false, false]);
  assert.deepEqual([one, two, separate].map(r => r.questions[0].knowledge), [['Topic', 'Alpha'], ['Topic', 'Gamma'], ['Topic', 'Beta']]);

  const newest = [one, two].sort((a, b) => b.attemptId.localeCompare(a.attemptId))[0];
  const older = newest === one ? two : one;
  const winnerRun = newest === one ? first : second;
  const displayChoice = row => row === one || row === separate ? 'B' : 'C';
  async function read() {
    const [profile, overview, questions] = await Promise.all([f.profile(), f.overview(), f.questions()]);
    const statA = questions.find(q => q.unitId === unitA);
    const statB = questions.find(q => q.unitId === unitB);
    assert.ok(statA && statB);
    assert.notEqual(statA.questionId, statB.questionId);
    assert.equal(statA.stemMd, statB.stemMd);
    assert.notEqual(statA.submittedCount, statB.submittedCount);
    const row = type => questions.find(q => q.type === type);
    return {
      totals: [profile.totals.correctCount, profile.totals.judgedCount, profile.totals.pendingCount],
      overall: tally(overview.overall),
      byTopic: Object.fromEntries(profile.knowledge.map(q => [q.knowledge, [q.correctCount, q.wrongCount, q.judgedCount, q.pendingCount]])),
      focus: overview.focus.points.map(q => [q.knowledge, q.wrongCount, q.judgedCount, q.representative.attemptId]),
      sameStemWrong: profile.wrongQuestions.filter(q => q.stemMd === stem).map(q => [q.unitId, q.attemptId, q.questionId, q.answerText]),
      distributions: [statA.wrongAnswers, statB.wrongAnswers, row('judge').wrongAnswers, row('solve').wrongAnswers],
      otherVerdicts: [tally(row('judge')), tally(row('solve')), row('solve').pendingCount],
    };
  }
  const expectedWrong = rows => rows.sort((a, b) => b[1].localeCompare(a[1]) || b[2].localeCompare(a[2]));
  const wrongRow = (unit, row) => [unit, row.attemptId, row.questions[0].questionId, displayChoice(row)];
  const before = await read();
  assert.deepEqual(before.totals, [0, 4, 1]);
  assert.deepEqual(before.overall, [0, 4]);
  assert.deepEqual(before.byTopic, {
    Topic: [0, 3, 3, 0], Alpha: [0, 1, 1, 0], Gamma: [0, 1, 1, 0], Beta: [0, 1, 1, 0],
    Judge: [0, 1, 1, 0], Pending: [0, 0, 0, 1],
  });
  assert.deepEqual(before.focus, [
    ['Topic', 3, 3, newest.attemptId], ['Alpha', 1, 1, one.attemptId], ['Beta', 1, 1, separate.attemptId],
  ]);
  assert.deepEqual(before.sameStemWrong, expectedWrong([wrongRow(unitA, newest), wrongRow(unitB, separate)]));
  assert.deepEqual(before.distributions, [
    [{ answerText: 'B', count: 1 }, { answerText: 'C', count: 1 }], [{ answerText: 'B', count: 1 }], [], [],
  ]);
  assert.deepEqual(before.otherVerdicts, [[0, 1], [0, 0], 1]);
  for (const [unit, attemptId, nodeId, selected] of before.sameStemWrong) {
    const detail = await f.api(f.teacher, '/api/teacher/attempts/' + attemptId);
    const frozen = detail.questions.find(q => q.questionId === nodeId);
    assert.equal(frozen.publicQuestion.stemMd, stem);
    assert.equal(frozen.answer.index, 'ABC'.indexOf(selected));
    assert.ok(unit === unitA || unit === unitB);
  }

  const { initialView } = await f.boot(f.teacher, winnerRun);
  const [initial] = initialView.nodes[newest.questions[0].questionId].feedback.unitVerdicts;
  assert.equal(initial.outcome, 'incorrect');
  await f.command(f.teacher, winnerRun, {
    kind: 'record_verdict', action: 'assert', target: initial.target, lane: 'manual',
    expectedRevision: initial.latestCasRevision, outcome: 'correct',
  });
  const after = await f.acrossRestart(read);
  const overridden = (await f.detail(winnerRun)).questions[0];
  assert.deepEqual([overridden.autoCorrect, overridden.teacherMark, overridden.finalCorrect], [false, 'correct', true]);
  assert.deepEqual(overridden.answer, newest.questions[0].answer);
  assert.deepEqual(after.totals, [1, 4, 1]);
  assert.deepEqual(after.overall, [1, 4]);
  assert.deepEqual(after.byTopic.Topic, [1, 2, 3, 0]);
  assert.deepEqual(after.sameStemWrong, expectedWrong([wrongRow(unitA, older), wrongRow(unitB, separate)]));
  assert.deepEqual(after.distributions[0], [{ answerText: displayChoice(older), count: 1 }]);
  const { questions: cards } = await f.api(f.student, '/api/student/wrong-questions?includeResolved=true');
  const card = cards.find(q => q.originUnitId === unitA && q.stemMd === stem);
  assert.equal(card.rounds.length, 2);

  for (const route of ['overview', 'questions', 'student/' + f.student.id]) {
    const raw = await f.api(f.teacher, '/api/teacher/analytics/' + route + '?days=all');
    assert.doesNotMatch(JSON.stringify(raw), /"(?:events|delivery|deliveries|observations|payload|verdictFields|teacherComment)":/);
  }
});


test('228 wrong-answer distributions cap at five and preserve supported answer types', async t => {
  const f = await fixture(t);
  const stem = 'Pick one with seven options';
  const unit = await f.importUnit('analytics_answer_cap',
    '::::question{id=choice type=choice difficulty=1}\n' + stem + '\n- [x] First\n' +
      ['Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh'].map(option => '- [ ] ' + option).join('\n') + '\n::::',
    '::::question{id=fill type=fill difficulty=1}\nFind the missing number [[4]].\n::::',
    '::::question{id=multi type=multi difficulty=1}\nSelect two entries\n- [x] First\n- [ ] Second\n- [x] Third\n::::');
  for (const [index, value] of [...'BCDEFGG'].entries()) {
    const runId = await f.finish(await f.assignment(unit), {
      [stem]: { value },
      fill: { value: [index % 2 === 0 ? '5' : '4'] },
      multi: { value: index % 2 === 0 ? ['C', 'B'] : ['B', 'C'] },
    });
    if (index % 2 === 0) {
      const { marks } = await f.api(f.teacher, '/api/teacher/pending-marks');
      const mark = marks.find(row => row.runId === runId && row.type === 'fill');
      assert.ok(mark);
      await f.command(f.teacher, runId, {
        kind: 'record_verdict', action: 'assert', lane: 'manual', expectedRevision: 'append_only', outcome: 'incorrect',
        target: { scope: 'slot', deliveryId: mark.deliveryId, slotId: mark.slotId, unitId: 'manual_response' },
      });
    }
  }
  const questions = await f.questions();
  const choices = type => questions.find(row => row.type === type).wrongAnswers.map(row => [row.answerText, row.count]);
  assert.deepEqual(choices('choice'), [['G', 2], ['B', 1], ['C', 1], ['D', 1], ['E', 1]]);
  assert.deepEqual(choices('fill'), [['5', 4]]);
  assert.equal(questions.find(row => row.type === 'fill').pendingCount, 3);
  assert.deepEqual(choices('multi'), [['B、C', 7]]);
});

test('228 profile keeps the newest 200 distinct source questions', async t => {
  const f = await fixture(t);
  const older = await f.importUnit('analytics_older', choice('Old excluded representative', 'Limit'));
  const oldestRun = await f.finish(await f.assignment(older), { 'Old excluded representative': { value: 'B' } });
  await f.move('2026-11-01T16:01:00.000Z');
  const stems = Array.from({ length: 200 }, (_, i) => 'Recent question ' + i);
  const recent = await f.importUnit('analytics_recent', ...stems.map((stem, i) => choice(stem, 'Limit').replace('id=q1 ', `id=q${i} `)));
  const newestRun = await f.finish(await f.assignment(recent), Object.fromEntries(stems.map(stem => [stem, { value: 'B' }])));
  const profile = await f.profile();
  const olderId = (await f.detail(oldestRun)).attemptId;
  const newerId = (await f.detail(newestRun)).attemptId;
  assert.equal(profile.wrongQuestions.length, 200);
  assert.ok(profile.wrongQuestions.every(row => row.attemptId === newerId && row.attemptId !== olderId));
  assert.deepEqual(new Set(profile.wrongQuestions.map(row => row.stemMd)), new Set(stems));
  const nodeIds = profile.wrongQuestions.map(row => row.questionId);
  assert.deepEqual(nodeIds, [...nodeIds].sort((a, b) => b.localeCompare(a)));
  assert.equal((await f.questions()).length, 201);
});

test('228 D6 counts accepted hints independently of slow or unknown time', async t => {
  const f = await fixture(t);
  const stem = 'Two real hints are authored here';
  const hints = '\n:::hint\nTry comparing the terms.\n:::\n\n:::hint\nSimplify the first term.\n:::\n';
  const unit = await f.importUnit('analytics_hints', choice(stem, 'Hints', hints));
  const course = await f.course('Hints course');
  const assignment = () => f.assignment(unit, { courseId: course, allowPerQuestionFeedback: true });
  const controls = [];
  for (const [hintCount, seconds, openFocus] of [[1, 10, false], [2, undefined, false], [0, 10, false], [0, undefined, true]]) {
    const runId = await f.finish(await assignment(), { [stem]: { value: 'A', hints: hintCount, seconds, openFocus } });
    const detail = await f.detail(runId);
    const [question] = detail.questions;
    assert.equal(question.publicQuestion.hintCount, 2);
    assert.deepEqual([question.activeSec, question.finalCorrect], [seconds ?? null, true]);
    controls.push({ runId, attemptId: detail.attemptId, nodeId: question.questionId });
  }
  const query = 'days=all&courseId=' + course;
  const result = await f.acrossRestart(async () => {
    const { entries } = await f.api(f.teacher, '/api/v3/outbox/v2?limit=200');
    const hintFacts = entries.flatMap(entry => entry.fact?.kind === 'observation' && entry.fact.observationType === 'hint' ? [entry.fact] : []);
    assert.deepEqual(controls.map(control => hintFacts.filter(fact => fact.runId === control.runId && fact.nodeId === control.nodeId).length),
      [1, 2, 0, 0]);
    return { profile: (await f.profile(query)).anomalies, questions: await f.questions(query) };
  });
  assert.deepEqual(result.profile.map(q => [q.attemptId, q.questionId, q.hintsUsed, q.activeSec, q.medianSec, q.multipleOfMedian, q.reasons]), [
    [controls[1].attemptId, controls[1].nodeId, 2, null, 10, null, ['hints']],
  ]);
  assert.deepEqual(result.questions.map(q => [q.submittedCount, q.medianSec, q.anomalyCount]), [[4, 10, 1]]);
});

test('228 D6 reference includes out-of-window and redo samples across courses', async t => {
  const f = await fixture(t);
  const stem = 'Keep the teacher-domain D6 reference';
  const unit = await f.importUnit('analytics_timing_scope', choice(stem, 'Timing'));
  const course = await f.course('Scoped timing');
  await f.api(f.teacher, '/api/teacher/courses/' + course + '/members', { studentIds: [f.student.id] });
  await f.api(f.teacher, '/api/teacher/courses/' + course + '/items', { items: [{ kind: 'unit', refId: unit }] }, 201);
  const route = '/api/student/courses/' + course + '/units/' + unit;
  const answer = seconds => ({ [stem]: { value: 'A', seconds } });
  await f.finish(await f.assignment(unit), answer(10));
  await f.finish(await f.assignment(unit), answer(10));
  const first = await f.finish(route, answer(30));
  const { runId: redo } = await f.api(f.student, route + '/redo', { runId: first });
  await f.answer(redo, answer(10));
  await f.submit(route, redo);
  await f.move('2026-11-04T16:00:00.000Z');
  await f.renew(f.teacher, f.student);
  const slow = await f.finish(await f.assignment(unit, { courseId: course }), answer(30));
  const detail = await f.detail(slow);
  assert.equal(detail.questions[0].activeSec, 30);
  const query = 'days=1&courseId=' + course;
  const result = await f.acrossRestart(async () => ({ profile: await f.profile(query), questions: await f.questions(query) }));
  assert.deepEqual(result.questions.map(q => [q.unitId, q.submittedCount, q.medianSec, q.anomalyCount]), [[unit, 1, 30, 1]]);
  assert.deepEqual(result.profile.anomalies.map(q => [q.attemptId, q.medianSec, q.multipleOfMedian, q.reasons]), [
    [detail.attemptId, 10, 3, ['slow']],
  ]);
  assert.equal(result.profile.redo[0].redoCount, 1);
});

test('228 focus representative resolves to one frozen question in its own paper', async t => {
  const f = await fixture(t);
  const stem = 'Identical question text';
  const knowledge = 'Identical topic';
  const unitA = await f.importUnit('focus_source_a', choice(stem, knowledge));
  const unitB = await f.importUnit('focus_source_b', choice(stem, knowledge));
  const wrongAnswer = { [stem]: { value: 'B' } };
  await f.finish(await f.assignment(unitA), wrongAnswer);
  await f.move('2026-11-01T16:01:00.000Z');
  const mergedRun = await f.finish(await f.assignment(unitA, { unitIds: [unitB, unitA] }), wrongAnswer);
  const foreignTeacher = await f.register('foreign_focus_owner');

  const representative = await f.acrossRestart(async () => {
    const overview = await f.overview();
    const point = overview.focus.points.find(row => row.knowledge === knowledge);
    assert.ok(point);
    assert.deepEqual([point.wrongCount, point.judgedCount], [3, 3]);
    const rep = point.representative;
    assert.equal(rep.attemptId, (await f.detail(mergedRun)).attemptId);
    const detail = await f.api(f.teacher, '/api/teacher/attempts/' + rep.attemptId);
    assert.equal(detail.questions.length, 2);
    assert.equal(new Set(detail.questions.map(q => q.questionId)).size, 2);
    for (const question of detail.questions) {
      assert.deepEqual([question.publicQuestion.stemMd.trim(), question.knowledge, question.answer, question.finalCorrect],
        [stem, [knowledge], { kind: 'choice', index: 1 }, false]);
    }
    const targets = detail.questions.filter(question => question.questionId === rep.questionId);
    assert.equal(targets.length, 1, 'representative must identify one frozen detail row');
    assert.equal(rep.questionId, detail.questions[1].questionId);
    const history = (await f.profile()).wrongQuestions;
    const expected = history.find(question => question.unitId === unitA);
    assert.ok(expected);
    assert.equal(rep.questionId, expected.questionId, 'the source with two qualifying wrong answers supplies the representative');
    assert.equal(rep.attemptId, expected.attemptId);

    const stats = await f.questions();
    const repeated = stats.find(question => question.unitId === unitA);
    const distinct = stats.find(question => question.unitId === unitB);
    assert.ok(repeated && distinct);
    assert.deepEqual([tally(repeated), tally(distinct)], [[0, 2], [0, 1]]);
    assert.equal(rep.sourceQuestionId, repeated.questionId);
    assert.notEqual(rep.sourceQuestionId, distinct.questionId);

    assert.deepEqual((await f.overview('days=all', foreignTeacher)).focus.points, []);
    const denied = await f.request(foreignTeacher, '/api/teacher/attempts/' + rep.attemptId, undefined, 404);
    assert.equal(denied.json.error, 'ATTEMPT_NOT_FOUND');
    return rep;
  });

  if (webRoot) {
    const browser = spawnSync('python3', ['e2e/pr228_focus_navigation.py'], {
      encoding: 'utf8', timeout: 90_000,
      input: JSON.stringify({
        origin: f.origin(), cookie: f.teacher.cookie, stem, attemptId: representative.attemptId,
        nodeId: representative.questionId, chromium: process.env.OWNCLASS_PR228_CHROMIUM ?? '/usr/bin/chromium',
      }),
    });
    if (browser.stdout) process.stdout.write(browser.stdout);
    assert.equal(browser.status, 0, browser.error?.message ?? browser.stderr);
  }
});
