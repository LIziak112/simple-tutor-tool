import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const worker = fileURLToPath(new URL('./fixtures/pr228-analytics-server.mjs', import.meta.url));

async function syntheticServer(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ownclass-pr229-'));
  let now = Date.now(), child, origin;
  const secret = randomUUID() + randomUUID();
  async function stop() {
    if (!child || child.exitCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    assert.deepEqual(await exited, [0, null]);
  }
  t.after(async () => {
    try { await stop(); } finally { await rm(dir, { recursive: true, force: true }); }
  });
  async function restart() {
    await stop();
    const next = fork(worker, {
      env: { ...process.env, OWNCLASS_DATA_DIR: dir, OWNCLASS_SECRET_KEY: secret, OWNCLASS_TEST_TIME: new Date(now).toISOString() },
    });
    child = next;
    const [{ port }] = await Promise.race([
      once(next, 'message'),
      once(next, 'exit').then(([code]) => { throw new Error('Fixture server exited: ' + code); }),
    ]);
    origin = 'http://127.0.0.1:' + port;
    return next.pid;
  }
  async function tick(seconds = 1) {
    now += seconds * 1000;
    const time = new Date(now).toISOString();
    const received = once(child, 'message');
    child.send({ time });
    assert.deepEqual((await received)[0], { time });
    return time;
  }
  async function request(role, path, method = 'GET', json, cookie = '') {
    const response = await fetch(origin + path, {
      method, headers: { cookie, 'x-portal': role, 'content-type': 'application/json' },
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
    });
    const body = response.headers.get('content-type')?.includes('application/json')
      ? await response.json() : { ok: false, message: await response.text() };
    return { status: response.status, body, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  function session(role, cookie) {
    assert(cookie);
    const raw = (path, method, json) => request(role, path, method, json, cookie);
    const data = async (...args) => {
      const result = await raw(...args);
      assert(result.status >= 200 && result.status < 300 && result.body.ok, JSON.stringify({ args: args.slice(0, 2), ...result.body }));
      return result.body.data ?? result.body.value;
    };
    return { raw, data };
  }

  const pid = await restart();
  const setup = await request('teacher', '/api/public/teacher/setup', 'POST', {
    loginName: 'pr229_teacher', password: 'Test-' + randomUUID(),
  });
  assert.equal(setup.status, 201);
  const teacher = session('teacher', setup.cookie);
  async function student(name) {
    const { student, linkToken } = await teacher.data('/api/teacher/students', 'POST', { displayName: name });
    const login = await request('student', '/api/auth/student-link-login', 'POST', { loginToken: linkToken });
    assert.equal(login.status, 200);
    return { id: student.id, ...session('student', login.cookie) };
  }
  return { pid, restart, tick, teacher, student };
}

function markdown(kind, unit, title, stems) {
  const questions = stems.map((stem, index) =>
    `::::question{id=${unit}_${index + 1} type=choice difficulty=1}\n${stem}\n- [x] 甲\n- [ ] 乙\n::::\n`);
  return `---\nkind: ${kind}\nunit: ${unit}\ntitle: ${title}\n---\n\n# ${title}\n\n${questions.join('\n')}`;
}

async function deliver(student, runId, answer, step) {
  const path = '/api/kernel/runs/' + runId;
  const boot = await student.data(path + '/bootstrap');
  for (const [index, node] of boot.spec.nodes.entries()) {
    await step?.(node, index, boot);
    await student.data(path + '/commands', 'POST', {
      kind: 'submit_delivery', operationId: randomUUID(), runId, nodeId: node.nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: answer(index) } }],
    });
  }
}

test('#231 course detail, progress and the real member catalog share source and visibility', async t => {
  const { pid, restart, tick, teacher, student } = await syntheticServer(t);
  const member = await student('目录成员');
  const outsider = await student('未加入成员');
  const { unitId } = await teacher.data('/api/teacher/import/commit', 'POST', {
    markdown: markdown('practice', 'stage_catalog', '三题目录', ['甲题', '乙题', '丙题']),
  });
  const { lectures: [lecture] } = await teacher.data('/api/teacher/import/commit', 'POST', {
    markdown: '---\nkind: lecture\n---\n\n# 目录讲义\n\n可见正文。\n',
  });
  const course = await teacher.data('/api/teacher/courses', 'POST', { name: '目录课' });
  const path = '/api/teacher/courses/' + course.id;
  const studentPath = '/api/student/courses/' + course.id;
  await teacher.data(path + '/members', 'POST', { studentIds: [member.id] });
  const { added: [practice, material] } = await teacher.data(path + '/items', 'POST', {
    items: [{ kind: 'unit', refId: unitId }, { kind: 'lecture', refId: lecture.id }], visible: true,
  });
  const detail = () => teacher.data(path);
  const progress = () => teacher.data(path + '/progress');
  const preview = (id = member.id) => teacher.data(path + '/student-view?studentId=' + id);
  async function compareCatalog(ids) {
    const [view, catalog] = await Promise.all([preview(), member.data(studentPath)]);
    assert.equal(view.studentId, member.id);
    assert(view.isMember && !view.studentArchived && !view.courseArchived);
    assert.deepEqual(view.items.map(item => item.id), ids);
    assert.deepEqual(view.items, catalog.items.map(({ id, parentId, kind, refId, title, order }) =>
      ({ id, ...(parentId === undefined ? {} : { parentId }), kind, refId, title, order })));
  }
  await compareCatalog([practice.id, material.id]);
  assert.deepEqual((await preview(outsider.id)).items, []);
  assert.equal((await preview(outsider.id)).isMember, false);
  assert.equal((await outsider.raw(studentPath)).status, 403);
  assert.equal((await member.raw(path + '/student-view?studentId=' + member.id)).status, 401);
  assert.equal((await detail()).items[0].questionCount, 3);
  assert.equal((await detail()).hasAttempts, false);
  assert.deepEqual((await progress()).cells, []);

  const { assignments: [assignment] } = await teacher.data('/api/teacher/assignments', 'POST', {
    title: '独立同资源', unitIds: [unitId], studentIds: [member.id],
  });
  const ap = '/api/student/assignments/' + assignment.id;
  const independent = await member.data(ap + '/attempt', 'POST', {});
  await deliver(member, independent.runId, () => 'A');
  await member.data(ap + '/submit', 'POST', { runId: independent.runId });
  assert.deepEqual((await progress()).cells, []);
  assert.equal((await detail()).hasAttempts, false);

  await tick();
  const practicePath = studentPath + '/units/' + unitId;
  const courseAttempt = await member.data(practicePath + '/attempt', 'POST', {});
  assert.equal((await detail()).hasAttempts, true);
  const opened = (await progress()).cells[0];
  assert.deepEqual([opened.count, opened.submittedCount, opened.firstScore, opened.history[0].status], [1, 0, null, 'draft']);
  await deliver(member, courseAttempt.runId, i => i === 0 ? 'A' : 'B');
  await member.data(practicePath + '/submit', 'POST', { runId: courseAttempt.runId });
  const [completed] = (await progress()).cells;
  const records = (await member.data('/api/student/records')).records;
  const courseRecord = records.find(row => row.runId === courseAttempt.runId);
  assert(courseRecord);
  assert.deepEqual([completed.count, completed.submittedCount, completed.firstScore, completed.history[0].attemptId],
    [1, 1, 33, courseRecord.attemptId]);
  assert.equal((await teacher.data('/api/teacher/attempts/' + courseRecord.attemptId)).courseId, course.id);

  const item = '/api/teacher/course-items/' + material.id;
  assert.equal((await member.raw(item, 'PATCH', { visible: false })).status, 401);
  assert.equal((await teacher.data(item, 'PATCH', { visible: false })).visible, false);
  await compareCatalog([practice.id]);
  assert.equal((await detail()).items.find(row => row.id === material.id).status, 'hidden');
  assert.notEqual(await restart(), pid);
  await compareCatalog([practice.id]);
  assert.deepEqual((await progress()).cells, [completed]);
  await teacher.data(path + '/catalog', 'POST', { action: 'setVisibility', ids: [material.id], visible: true });
  await compareCatalog([practice.id, material.id]);
  await teacher.data(path + '/items/order', 'PUT', { ids: [material.id, practice.id] });
  await restart();
  await compareCatalog([material.id, practice.id]);
});

test('#232 a single published lesson has its own resumable and replayable course rounds', async t => {
  const { pid, restart, tick, teacher, student } = await syntheticServer(t);
  const member = await student('讲练成员');
  const blocked = await student('讲练外人');
  const publish = async (name, unit, stems, visible) => {
    const folder = await teacher.data('/api/teacher/library/folders', 'POST', { name });
    const imported = await teacher.data('/api/teacher/import/commit', 'POST', {
      markdown: markdown('lesson', unit, '同名讲练', stems), folderId: folder.id,
    });
    const [lecture] = imported.lectures;
    const course = await teacher.data('/api/teacher/courses', 'POST', { name });
    const teacherPath = '/api/teacher/courses/' + course.id;
    await teacher.data(teacherPath + '/members', 'POST', { studentIds: [member.id] });
    const { added: [item] } = await teacher.data(teacherPath + '/items', 'POST', {
      items: [{ kind: 'lecture', refId: lecture.id }], visible,
    });
    const route = '/api/student/lectures/' + lecture.id;
    const suffix = '?courseId=' + course.id;
    return { lecture, item, course, unitId: imported.unitId, teacherPath, route, action: name => route + '/lesson/' + name + suffix };
  };
  const left = await publish('讲练甲课程', 'lesson_left', ['甲课第一题私有标记', '甲课第二题私有标记'], true);
  const right = await publish('讲练乙课程', 'lesson_right', ['乙课程的题'], false);
  const landing = () => member.data(left.action('landing'));
  const initial = await landing();
  assert.deepEqual([initial.questionCount, initial.attempts.length, initial.summary], [2, 0, null]);
  assert(!JSON.stringify(initial).includes('甲课第一题私有标记'));
  const lectureDetail = await member.data(left.route + '?courseId=' + left.course.id);
  assert.equal(lectureDetail.markdown, null);
  const catalog = await member.data('/api/student/courses/' + left.course.id);
  assert.deepEqual(catalog.items.map(({ id, kind }) => [id, kind]), [[left.item.id, 'lecture']]);
  assert.equal((await blocked.raw(left.action('attempt'), 'POST', {})).status, 403);
  assert.equal((await member.raw(right.action('landing'))).status, 404);
  assert.equal((await member.raw(right.action('attempt'), 'POST', {})).status, 404);

  const open = () => member.data(left.action('attempt'), 'POST', {});
  const [first, duplicate] = await Promise.all([
    open(), member.data(left.route + '/lesson/attempt', 'POST', {}),
  ]);
  assert.equal(first.runId, duplicate.runId);
  assert.equal((await open()).attemptId, first.attemptId);
  assert.equal((await member.raw(left.action('redo'), 'POST', { operationId: randomUUID(), expectedAttemptId: first.attemptId })).status, 409);
  const firstBoot = await member.data('/api/kernel/runs/' + first.runId + '/bootstrap');
  assert.deepEqual(firstBoot.publicItems.filter(item => item.kind.startsWith('ownclass.question.')).map(item => item.publicPayload.stemMd.trim()).sort(),
    ['甲课第一题私有标记', '甲课第二题私有标记']);
  assert(!JSON.stringify(firstBoot).includes('::::question'));
  await deliver(member, first.runId, () => 'A');
  await tick();
  await member.data(left.action('submit'), 'POST', { runId: first.runId });
  assert.equal((await landing()).summary.firstScore, 100);

  const intent = { operationId: randomUUID(), expectedAttemptId: first.attemptId };
  const redo = (body = intent) => member.data(left.action('redo'), 'POST', body);
  assert.equal((await member.raw(left.route + '/lesson/restart', 'POST', intent)).status, 404);
  assert.equal((await blocked.raw(left.action('redo'), 'POST', intent)).status, 403);
  const [second, replay] = await Promise.all([redo(), redo({ ...intent, operationId: randomUUID() })]);
  assert.notEqual(second.runId, first.runId);
  assert.deepEqual(second, replay);
  const drafted = await landing();
  assert.deepEqual([drafted.summary.count, drafted.summary.submittedCount, drafted.summary.firstScore], [2, 1, 100]);
  assert.notEqual(await restart(), pid);
  assert.equal((await redo()).runId, second.runId);
  assert.equal((await open()).runId, second.runId);
  await deliver(member, second.runId, i => i === 0 ? 'A' : 'B');
  await tick();
  await member.data(left.action('submit'), 'POST', { runId: second.runId });
  assert.equal((await redo()).runId, second.runId);
  assert.equal((await member.raw(left.action('redo'), 'POST', { ...intent, expectedAttemptId: second.attemptId })).status, 409);
  const finished = await landing();
  assert.deepEqual(finished.attempts.map(row => [row.attemptId, row.score]), [[second.attemptId, 50], [first.attemptId, 100]]);
  await restart();
  assert.deepEqual(await landing(), finished);
  for (const [round, score] of [[first, 100], [second, 50]]) {
    const context = await member.data('/api/student/attempts/' + round.attemptId + '/context');
    assert.deepEqual([context.runId, context.courseId, context.unitId, context.score], [round.runId, left.course.id, left.unitId, score]);
  }
  await teacher.data('/api/teacher/course-items/' + right.item.id, 'PATCH', { visible: true });
  const other = await member.data(right.action('landing'));
  assert.equal(other.questionCount, 1);
  assert.deepEqual(other.attempts, []);
  assert.equal((await member.raw(right.action('redo'), 'POST', { ...intent, operationId: randomUUID() })).status, 404);
});
