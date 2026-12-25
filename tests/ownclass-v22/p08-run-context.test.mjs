import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { listen } from '../../apps/server/v22/server.mjs';
import { snapshot } from './fixtures/p07-ledger-room.mjs';

const space = 'p08_math';
const teacher = 'teacher_p08';
const learner = 'student_a';
const peer = 'student_b';
const personal = 'solo_p08';
const question = {
  type: 'choice', stemMd: '一加一等于几？', options: ['1', '2'], answers: { kind: 'choice', index: 1 },
};

async function classroom(t, study = false) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-p08-context-'));
  const users = (study ? [personal] : [teacher, learner, peer]).map(id => ({
    id, space, password: randomUUID(), credential: randomUUID(),
  }));
  let app, db;
  const cookies = new Map();
  async function stop() {
    cookies.clear();
    db?.close();
    db = undefined;
    await app?.close();
    app = undefined;
  }
  t.after(async () => {
    try { await stop(); } finally { rmSync(dir, { force: true, recursive: true, maxRetries: 3 }); }
  });

  async function start(initial) {
    app = await listen(dir, { host: '127.0.0.1', port: 0, trustProxy: false });
    db = new DatabaseSync(join(dir, 'workspace.db'), { readOnly: true });
    for (const user of users) {
      const { id, password, credential } = user;
      if (initial) {
        if (study) await app.enrollPersonal(id, password);
        else await app.enroll(id, space, id === teacher ? 'teacher' : 'student', password, credential);
      }
      const login = await fetch(app.url + (study ? '/personal/session' : '/session'), {
        method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(study ? { id, password } : user),
      });
      assert.equal(login.status, 200);
      assert.equal((await login.json()).id, id);
      const cookie = login.headers.get('set-cookie')?.split(';')[0];
      assert.ok(cookie?.startsWith('ownclass_v22_sid='));
      cookies.set(id, cookie);
    }
  }

  async function request(id, path, body) {
    assert.ok(cookies.has(id));
    const headers = { cookie: cookies.get(id), 'x-portal': id === teacher ? 'teacher' : 'student' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(app.url + path, {
      method: body === undefined ? 'GET' : 'POST', headers, redirect: 'error', body: JSON.stringify(body),
    });
    return { status: response.status, json: await response.json() };
  }
  async function ok(id, path, body) {
    const { status, json } = await request(id, path, body);
    assert.equal(status, 200, id + ' ' + path + ' 应能正常使用');
    assert.notEqual(json.ok, false);
    return json.data ?? json;
  }
  function state() {
    const result = snapshot(db);
    for (const table of ['run_order', 'run_lineage', 'entities', 'snapshot_locks']) {
      result[table] = db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all();
    }
    return result;
  }
  await start(true);
  return { ok, request, state, async restart() { await stop(); await start(false); } };
}

async function assignments(room, tag, runs) {
  const entityId = 'paper_' + tag;
  const lockId = 'lock_' + tag;
  const cohortId = 'class_' + tag;
  const output = await room.ok(teacher, '/teacher/author', {
    entities: [{ id: entityId, descriptor: question }],
    locks: [{ entityId, lockId, weights: [10000] }],
    cohorts: [{ entityId, lockId, cohortId, policy: { disclosure: 'immediate_after_seal' } }],
    runs: runs.map(([runId, studentId]) => ({ runId, studentId, lockId, entityId, cohortId, kinds: ['auto'] })),
  });
  assert.deepEqual(output.createdRuns, runs.map(([runId]) => runId));
  return '/api/student/assignments/' + cohortId;
}

async function materials(room, who = teacher) {
  await room.ok(who, '/teacher/author', {
    entities: [
      ...['unit_a', 'unit_b'].map(id => ({ id, descriptor: question })),
      ...['lesson_a', 'lesson_b'].map(id => ({
        id, descriptor: { type: 'lecture', title: '基础练习', stemMd: '口算', manifest: {
          items: [{ id: 'item_a', entityId: 'unit_a', order: 0, weightBp: 10000 }],
        } },
      })),
      ...['course_a', 'course_b'].map(id => ({
        id, descriptor: { type: 'course', title: '计算', stemMd: '基础计算', manifest: {
          items: ['unit_a', 'unit_b', 'lesson_a', 'lesson_b'].map((entityId, order) => ({
            id: 'entry_' + order, entityId, order,
          })),
        } },
      })),
    ],
  });
}

const course = (name = 'course_a', unit = 'unit_a') => '/api/student/courses/' + name + '/units/' + unit;
const lesson = (name = 'lesson_a') => '/api/student/lectures/' + name + '/lesson';
const query = (op, params = {}) => ({ op, params });

async function open(room, id, path, suffix = '') {
  const data = await room.ok(id, path + '/attempt' + suffix, { feedbackMode: 'after_attempt' });
  assert.equal(data.allowedActions.submit, true);
  assert.ok(data.runId && data.attemptId && data.attemptId !== data.runId);
  return data;
}

async function refuse(room, target, runId) {
  const before = room.state();
  const { status, json } = await room.request(learner, target, { runId });
  const after = room.state();
  const changed = Object.keys(after).filter(table => !isDeepStrictEqual(before[table], after[table]));
  assert.deepEqual({
    status: [403, 404].includes(status) ? '拒绝' : status,
    returnedRun: json.data?.runId, changed,
  }, { status: '拒绝', returnedRun: undefined, changed: [] });
  assert.equal(json.ok, false);
}

test('P08 门户交卷必须绑定本人和当前作业，显式无效编号不能退回当前卷', async t => {
  const room = await classroom(t);
  for (const [tag, label] of [
    ['peer', '同班另一名学生的原编号'], ['peer_uuid', '同班另一名学生的作答 UUID'],
    ['other', '本人的另一份作业'], ['absent', '显式不存在的场次'],
  ]) {
    await t.test(label, async () => {
      const asg = await assignments(room, tag, [['mine_' + tag, learner], ['peer_' + tag, peer]]);
      const mine = await open(room, learner, asg);
      const other = await open(room, peer, asg);
      assert.notEqual(other.runId, mine.runId);
      let target = other.runId;
      if (tag === 'peer_uuid') target = other.attemptId;
      if (tag === 'absent') target = 'does_not_exist';
      if (tag === 'other') {
        const second = await assignments(room, 'second', [['second_run', learner]]);
        target = (await open(room, learner, second)).runId;
      }
      await refuse(room, asg + '/submit', target);
    });
  }
});

test('P08 课程单元和讲义拒绝串卷，所有卷、回执、页面与事件保持原状', async t => {
  const first = course();
  const notes = lesson();
  const assignment = '/api/student/assignments/class_cross';
  for (const [label, destination, source, student, suffix = ''] of [
    ['同课程不同单元', first, course('course_a', 'unit_b'), learner],
    ['同单元不同课程', first, course('course_b'), learner],
    ['同单元另一名学生', first, first, peer],
    ['不同讲义', notes, lesson('lesson_b'), learner],
    ['同讲义另一名学生', notes, notes, peer],
    ['作业入口收到课程场次', assignment, first, learner],
    ['课程入口收到讲义场次', first, notes, learner],
    ['讲义入口收到作业场次', notes, assignment, learner],
    ['同讲义不同单元', notes, notes, learner, '?unitId=unit_b&courseId=course_a'],
  ]) {
    await t.test(label, async child => {
      const room = await classroom(child);
      await materials(room);
      assert.equal(await assignments(room, 'cross', [['cross_run', learner]]), assignment);
      await open(room, learner, destination);
      const opened = await open(room, student, source, suffix);
      await refuse(room, destination + '/submit', opened.runId);
    });
  }
  const room = await classroom(t);
  await materials(room);
  for (const destination of [first, notes]) {
    await open(room, learner, destination);
    await t.test(destination + ' 不存在的显式编号', () => refuse(room, destination + '/submit', 'unknown_run'));
  }
});

async function submitTwice(room, id, path, { omitted = false, uuid = false, suffix = '' } = {}) {
  const opened = await open(room, id, path, suffix);
  const body = { runId: uuid ? opened.attemptId : opened.runId };
  const submit = input => room.ok(id, path + '/submit' + suffix, input);
  const first = await submit(omitted ? {} : body);
  assert.deepEqual([first.runId, first.attemptId, first.allowedActions.submit],
    [opened.runId, opened.attemptId, false]);
  assert.ok(first.submittedAt);
  const before = room.state();
  const retry = await submit(body);
  assert.deepEqual([retry.runId, retry.attemptId, retry.submittedAt, retry.allowedActions.submit],
    [opened.runId, opened.attemptId, first.submittedAt, false]);
  assert.deepEqual(room.state(), before);
}

test('P08 本人可按作答 UUID 或现有默认场次交卷，显式重发不增加事件', async t => {
  const room = await classroom(t);
  await materials(room);
  for (const [label, path, options] of [
    ['作业 UUID', await assignments(room, 'own', [['own_run', learner]]), { uuid: true }],
    ['作业省略编号', await assignments(room, 'default', [['default_run', learner]]), { omitted: true }],
    ['课程省略编号', course(), { omitted: true }],
    ['讲义携带课程与单元', lesson(), { suffix: '?courseId=course_a&unitId=unit_b' }],
  ]) await t.test(label, () => submitTwice(room, learner, path, options));
});

test('P08 个人学习者可提交本人的课程和讲义，原场次重发不变', async t => {
  const room = await classroom(t, true);
  await materials(room, personal);
  await t.test('个人课程', () => submitTwice(room, personal, course()));
  await t.test('个人讲义', () => submitTwice(room, personal, lesson(), { suffix: '?courseId=course_a' }));
});

test('P08 本人已判作答移出默认 50 条以后，原编号和 UUID 仍能独立读回同一卷', async t => {
  const room = await classroom(t);
  const runId = 'a_old_graded';
  const asg = await assignments(room, 'history', [[runId, learner], ['peer_history', peer]]);
  const { attemptId } = await open(room, learner, asg);
  await room.ok(learner, '/exam/submit', {
    run: runId, nonce: 'history_answer', answers: [{ slot: 0, answer: { kind: 'choice', index: 1 } }], seal: false,
  });
  await room.ok(learner, asg + '/submit', { runId });
  const records = params => room.ok(learner, '/portal/query', query('student.records', params));
  const expected = [runId, attemptId, 'graded', 100];
  const brief = r => [r.runId, r.attemptId, r.status, r.score];
  const initial = await records();
  assert.deepEqual(initial.records.map(brief), [expected]);

  const newer = Array.from({ length: 50 }, (_, i) => ['z_new_' + i, learner]);
  await assignments(room, 'newer', newer);
  for (const [run] of newer) await room.ok(learner, '/write', { run, nonce: 'begin', command: { type: 'begin' } });
  const first = await records();
  assert.deepEqual([first.total, first.records.length, first.records.some(r => r.runId === runId)], [51, 50, false]);
  assert.deepEqual((await records({ offset: 50 })).records.map(brief), [expected]);

  for (const restart of [false, true]) {
    if (restart) await room.restart();
    const before = room.state();
    for (const key of [runId, attemptId]) {
      const via = key === runId ? '场次编号' : '作答 UUID';
      for (const [entry, path, body] of [
        ['门户', '/portal/query', query('student.attemptContext', { attemptId: key })],
        ['详情', '/api/student/attempts/' + key + '/context', undefined],
      ]) {
        await t.test((restart ? '重启后' : '重启前') + entry + via, async () => {
          const other = await room.request(peer, path, body);
          assert.deepEqual([other.status, other.json.data], [404, undefined]);
          assert.deepEqual(brief(await room.ok(learner, path, body)), expected);
        });
      }
    }
    assert.deepEqual(room.state(), before);
  }
});
