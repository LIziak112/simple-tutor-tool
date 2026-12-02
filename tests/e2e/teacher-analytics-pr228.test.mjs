import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  analyticsOverviewDataSchema, analyticsQuestionsDataSchema, analyticsStudentDataSchema,
} from '@tutor/contract';

const initialTime = '2026-11-01T16:00:00.000Z';
const serverEntry = new URL('./fixtures/pr228-analytics-server.mjs', import.meta.url);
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
    assert.notEqual(child, originalProcess);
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
      const entry = entries[item.publicPayload.stemMd.trim()];
      assert.ok(entry, item.publicPayload.stemMd);
      const { value, hints = 0, seconds } = entry;
      for (let i = 0; i < hints; i++) {
        await command(session, runId, {
          kind: 'record_observation', nodeId: node.nodeId, observationType: 'hint', meta: { source: 'student_workspace' },
        });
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
    detail, overview, profile, questions, move, renew, acrossRestart, boot, command, now: () => time };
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
