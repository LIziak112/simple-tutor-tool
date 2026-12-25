import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { events, openClass, space, student, teacher } from './fixtures/p05-service-bench.mjs';
import { evidence, owner, snapshot, write } from './fixtures/p07-ledger-room.mjs';
import { peer, release } from './fixtures/p08-settlement.mjs';
import { assignment, author, begin, exam, instant, phase, query, runStatus } from './fixtures/p09-exam.mjs';

const cutoff = instant + 1000;
const later = cutoff + 60_000;
const questions = [{ type: 'response', stemMd: '写出第一步。' }];
const clockPaper = (room, name, students = [student], deadlineMs = cutoff) => author(room, name, {
  type: 'lecture', questions, kinds: ['manual'], deadlineMs, students,
});
const routes = {
  write: run => ['/write', { run: run.runId, nonce: 'seal', command: { type: 'seal' } }],
  exam: run => ['/exam/submit', { run: run.runId, nonce: 'exam', answers: [], seal: true }],
  assignment: run => [assignment(run, 'submit'), { runId: run.runId }],
};
const expire = (room, run) => write(room, run.runId, 'expire', { type: 'expire' }, teacher);

async function opened(room, name) {
  const [run] = await clockPaper(room, name);
  await begin(room, run);
  return run;
}

function changed(room, before) {
  const after = snapshot(room.db);
  return Object.keys(before).filter(key => !isDeepStrictEqual(before[key], after[key]));
}

async function rejectStudent(room, run, route, denied = [409]) {
  const before = snapshot(room.db);
  let status = 200;
  try {
    await room.request(student, ...route(run));
  } catch (error) {
    if (!(error instanceof assert.AssertionError) || error.expected !== 200 || !Number.isInteger(error.actual)) throw error;
    status = error.actual;
  }
  assert.deepEqual({ status: denied.includes(status) ? '拒绝' : status, changed: changed(room, before) },
    { status: '拒绝', changed: [] });
}

test('K07 学生主动交卷在截止前一毫秒可用，到点及过期后均不得封卷', async t => {
  const room = await exam(t);
  for (const [name, route] of Object.entries(routes)) {
    for (const offset of [-1, 0, 1]) {
      await t.test(name + ' 截止偏移 ' + offset + ' 毫秒', async () => {
        t.mock.timers.setTime(instant);
        const run = await opened(room, 'boundary_' + name + '_' + (offset + 1));
        t.mock.timers.setTime(cutoff + offset);
        if (offset < 0) {
          await room.request(student, ...route(run));
          assert.equal(runStatus(room, run).phase, 'SUBMITTED_FROZEN');
        } else {
          assert.equal((await phase(room, run)).phase, 'LOCKED_EXPIRED');
          await rejectStudent(room, run, route);
        }
      });
    }
  }
});

const extend = (room, run, nonce = 'extend', newDeadlineMs = later, status = 200) =>
  room.request(teacher, '/teacher/reopen-expired', { run: run.runId, nonce, newDeadlineMs }, status);

test('K07 截止只读，离开后重启并重新登录不触发封卷，客户端回拨也不能恢复学生交卷权限', async t => {
  const room = await exam(t);
  const run = await opened(room, 'read_clock');
  const before = snapshot(room.db);
  t.mock.timers.setTime(cutoff);
  await room.restart();
  const native = await phase(room, run);
  const snapshotView = (await room.request(student, '/portal/snapshot', { nowMs: instant })).data;
  const projected = snapshotView.runs.find(row => row.runId === run.runId).interaction;
  const current = (await room.request(student, assignment(run, 'session'))).data.data.attempt;
  assert.equal(runStatus(room, run).phase, 'IN_PROGRESS');
  assert.deepEqual(changed(room, before), []);
  assert.deepEqual({
    reads: [native, projected].map(view => [view.phase, view.allowedCommands.includes('seal')]),
    session: [current.allowedActions.submit, current.submittedAt, current.view.runCompleted],
  }, { reads: [['LOCKED_EXPIRED', false], ['LOCKED_EXPIRED', false]], session: [false, null, false] });
});

test('K07 已落账过期即使服务时钟回拨仍不接受学生交卷', async t => {
  const room = await exam(t);
  for (const [name, route] of Object.entries(routes)) {
    for (const now of [cutoff, instant]) {
      await t.test(name + (now === instant ? ' 过期落账后时钟回拨' : ' 过期已落账'), async () => {
        t.mock.timers.setTime(instant);
        const run = await opened(room, 'saved_' + name + '_' + now);
        t.mock.timers.setTime(cutoff);
        await expire(room, run);
        t.mock.timers.setTime(now);
        assert.equal(runStatus(room, run).phase, 'LOCKED_EXPIRED');
        assert.equal((await phase(room, run)).phase, 'LOCKED_EXPIRED');
        await rejectStudent(room, run, route);
      });
    }
  }
});

test('K07 学生声称自动不获得受信封存权限', async t => {
  const room = await exam(t);
  const run = await opened(room, 'forged_auto');
  t.mock.timers.setTime(cutoff);
  await expire(room, run);
  await rejectStudent(room, run, r => ['/write', {
    run: r.runId, nonce: 'auto', command: { type: 'seal', automatic: true },
  }], [400, 403, 409]);
  await rejectStudent(room, run, r => ['/exam/submit', {
    run: r.runId, nonce: 'auto', answers: [], seal: true, automatic: true,
  }], [400, 403, 409]);
  await rejectStudent(room, run, r => [assignment(r, 'submit'), { runId: r.runId, automatic: true }], [400, 403, 404, 409]);
});

function receipt(name, data) {
  if (name === 'write') {
    assert.ok(Number.isSafeInteger(data.seq));
    assert.equal(data.phase, 'SUBMITTED_FROZEN');
    return [data.seq, data.phase];
  }
  if (name === 'exam') {
    assert.equal(data.view.phase, 'SUBMITTED_FROZEN');
    return [data.runId, data.view.phase, data.autoGraded];
  }
  assert.ok(data.data.submittedAt);
  return [data.data.runId, data.data.attemptId, data.data.submittedAt];
}

test('K07 成功主动交卷跨截止与重启按原回执重放，教师延期不解冻已交卷', async t => {
  const room = await exam(t);
  const submitted = [];
  for (const [name, route] of Object.entries(routes)) {
    const run = await opened(room, 'replay_' + name);
    const { data } = await room.request(student, ...route(run));
    assert.equal(runStatus(room, run).phase, 'SUBMITTED_FROZEN');
    submitted.push({ name, run, route, first: receipt(name, data) });
  }
  t.mock.timers.setTime(cutoff + 1);
  for (const restart of [false, true]) {
    if (restart) await room.restart();
    for (const { name, run, route, first } of submitted) {
      await t.test(name + (restart ? ' 重启后' : ' 超过截止'), async () => {
        const before = snapshot(room.db);
        const { data } = await room.request(student, ...route(run));
        assert.deepEqual(receipt(name, data), first);
        await extend(room, run, 'late', later, 409);
        assert.deepEqual(changed(room, before), []);
        assert.equal(runStatus(room, run).phase, 'SUBMITTED_FROZEN');
      });
    }
  }
});

test('K07 教师为个人延期后可以主动提交，重复请求不再写入', async t => {
  const room = await exam(t);
  for (const [name, route] of Object.entries(routes)) {
    await t.test(name, async () => {
      t.mock.timers.setTime(instant);
      const run = await opened(room, 'extended_' + name);
      t.mock.timers.setTime(cutoff);
      await expire(room, run);
      await extend(room, run);
      assert.equal(room.svc.core.runAccess(owner, run.runId).deadlineRevision, 2);
      assert.equal((await phase(room, run)).phase, 'IN_PROGRESS');
      await room.request(student, ...route(run));
      assert.equal(runStatus(room, run).phase, 'SUBMITTED_FROZEN');
      const before = snapshot(room.db);
      await room.request(student, ...route(run));
      assert.deepEqual(changed(room, before), []);
    });
  }
});

test('K07 个人学习课程与讲义也不能借学生提交入口封存已过期的卷', async t => {
  const room = await exam(t);
  const id = 'personal_clock';
  const password = randomUUID();
  await room.svc.enrollPersonal(id, password);
  const login = await fetch(room.svc.url + '/personal/session', {
    method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id, password }),
  });
  assert.equal(login.status, 200);
  const account = await login.json();
  const cookie = login.headers.get('set-cookie').split(';')[0];
  async function post(path, body, status = 200) {
    const response = await fetch(room.svc.url + path, {
      method: 'POST', redirect: 'error', headers: { cookie, 'x-portal': 'student', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, status);
    return data;
  }
  const item = { id: 'entry', entityId: 'unit', order: 0 };
  await post('/teacher/author', { entities: [
    { id: 'unit', descriptor: questions[0] },
    { id: 'lesson', descriptor: {
      type: 'lecture', title: '练习', stemMd: '代数', manifest: { items: [{ ...item, weightBp: 10000 }] },
    } },
    { id: 'course', descriptor: { type: 'course', title: '代数', stemMd: '代数', manifest: {
      items: [item, { id: 'other', entityId: 'lesson', order: 1 }],
    } } },
  ] });
  for (const [path, suffix] of [
    ['/api/student/courses/course/units/unit', ''],
    ['/api/student/lectures/lesson/lesson', '?courseId=course'],
  ]) {
    await t.test(path, async () => {
      const { data: run } = await post(path + '/attempt' + suffix, { feedbackMode: 'after_attempt' });
      assert.equal(run.allowedActions.submit, true);
      room.svc.core.write({ space: account.space, id: 'system_practice', role: 'teacher' },
        run.runId, 'expire', { type: 'expire' });
      assert.equal(runStatus(room, run).phase, 'LOCKED_EXPIRED');
      const before = snapshot(room.db);
      await post(path + '/submit' + suffix, { runId: run.runId }, 409);
      assert.deepEqual(changed(room, before), []);
    });
  }
});

const previewOp = 'teacher.assignmentSealPreview';
const sealOp = 'teacher.sealExpiredAssignment';

async function preview(room, id, counts) {
  const before = snapshot(room.db);
  const result = await query(room, previewOp, { id }, teacher);
  assert.match(result.version, /^[0-9a-f]{64}$/);
  const [eligibleCount, unstartedCount, extendedCount, sealedCount, openCount] = counts;
  assert.deepEqual(result, { id, version: result.version, eligibleCount, unstartedCount, extendedCount, sealedCount, openCount });
  assert.deepEqual(await query(room, previewOp, { id }, teacher), result);
  assert.deepEqual(changed(room, before), []);
  return { id, version: result.version, clientMutationId: randomUUID() };
}

async function confirm(room, params, sealedCount) {
  const { data } = await room.request(teacher, '/portal/mutate', { op: sealOp, params });
  assert.equal(data.ok, true);
  assert.deepEqual(data.data, { ...params, sealedCount });
  return data.data;
}

async function rejected(room, params, code) {
  const before = snapshot(room.db);
  const { data } = await room.request(teacher, '/portal/mutate', { op: sealOp, params }, 409);
  assert.equal(data.ok, false);
  assert.equal(data.error?.code ?? data.error, code);
  assert.deepEqual(changed(room, before), []);
}

function paperRecord(room, run) {
  return {
    state: runStatus(room, run), events: events(room.db, run.runId),
    pages: room.db.prepare('SELECT * FROM oc_pages WHERE run=? ORDER BY rowid').all(run.runId),
  };
}

function governance(room, run, type) {
  return evidence(room.db, run.runId, 'Govern')
    .filter(row => JSON.parse(row.payload).body.cmd.type === type);
}

test('K07 教师明确确认只封同一作业每人末轮的过期未交卷，含未开场白卷，重放不补封后来到期者', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: instant });
  const students = [student, peer, 'blank', 'finished'];
  const room = await openClass({ students });
  t.after(() => room.close());
  const [old, delayed, blank, finished] = await clockPaper(room, 'window', students);
  await begin(room, old);
  const current = { ...old, runId: 'a_latest' };
  await room.request(teacher, '/teacher/author', { runs: [current] });
  await begin(room, current);
  await write(room, current.runId, 'draft', { type: 'draft', i: 0, layer: 'exam', rev: 0, text: '未交的第一步' });
  await begin(room, delayed);
  await begin(room, finished);
  await room.request(finished.studentId, ...routes.assignment(finished));
  const other = await opened(room, 'other_class');
  const detail = await query(room, 'teacher.assignmentDetail', { id: old.cohortId }, teacher);
  assert.ok(detail.id);
  t.mock.timers.setTime(cutoff);
  await extend(room, delayed);
  assert.equal(runStatus(room, delayed).deadline, later);
  const protectedRuns = [old, delayed, finished, other];
  const unchanged = protectedRuns.map(run => paperRecord(room, run));
  assert.deepEqual([current, blank].map(run => runStatus(room, run).phase), ['IN_PROGRESS', 'NOT_STARTED']);
  const params = await preview(room, detail.id, [2, 1, 1, 1, 0]);
  // 教师离开确认页并重新进入，只读预览不可引起任何卷的封存。
  const idle = snapshot(room.db);
  await room.restart();
  assert.equal((await preview(room, detail.id, [2, 1, 1, 1, 0])).version, params.version);
  assert.deepEqual(changed(room, idle), []);
  const result = await confirm(room, params, 2);
  assert.deepEqual(protectedRuns.map(run => paperRecord(room, run)), unchanged);
  for (const run of [current, blank]) {
    assert.equal(runStatus(room, run).phase, 'SUBMITTED_FROZEN');
    assert.equal(evidence(room.db, run.runId, 'Attempt').length, 0);
    assert.deepEqual(governance(room, run, 'seal').map(row => row.skeleton.envelope.authority), ['system']);
  }
  assert.deepEqual(governance(room, blank, 'begin'), []);
  assert.deepEqual(governance(room, blank, 'freeze_draft'), []);
  const frozen = governance(room, current, 'freeze_draft');
  assert.deepEqual(frozen.map(row => row.skeleton.envelope.authority), ['student']);
  assert.deepEqual(JSON.parse(frozen[0].payload).body.snapshot, { rev: 1, text: '未交的第一步' });
  const receiptKey = JSON.stringify([space, 'teacher', teacher, null, params.clientMutationId]);
  assert.equal(room.db.prepare('SELECT COUNT(*) AS n FROM oc_commands WHERE k=?').get(receiptKey).n, 1);
  const latest = await preview(room, detail.id, [0, 0, 1, 3, 0]);
  await rejected(room, latest, 'NO_EXPIRED_RUNS');
  await rejected(room, { ...params, version: latest.version }, 'WORKFLOW_MUTATION_CONFLICT');
  await rejected(room, { ...params, id: other.cohortId }, 'WORKFLOW_MUTATION_CONFLICT');
  const before = snapshot(room.db);
  assert.deepEqual(await confirm(room, params, 2), result);
  t.mock.timers.setTime(later);
  await room.restart();
  assert.deepEqual(await confirm(room, params, 2), result);
  assert.deepEqual(changed(room, before), []);
  assert.deepEqual(protectedRuns.map(run => paperRecord(room, run)), unchanged);
  await preview(room, detail.id, [1, 0, 0, 3, 0]);
});

test('K07 只有教师可以预览与确认，学生预览或确认都不写入', async t => {
  const room = await exam(t);
  const run = await opened(room, 'teacher_only');
  t.mock.timers.setTime(cutoff);
  const id = run.cohortId;
  const before = snapshot(room.db);
  await room.request(student, '/portal/query', { op: previewOp, params: { id } }, 403);
  await room.request(student, '/portal/mutate', { op: sealOp, params: {
    id, version: '0'.repeat(64), clientMutationId: randomUUID(),
  } }, 403);
  assert.deepEqual(changed(room, before), []);
  const params = await preview(room, id, [1, 0, 0, 0, 0]);
  await room.request(student, '/portal/mutate', { op: sealOp, params }, 403);
  assert.deepEqual(changed(room, before), []);
  await confirm(room, params, 1);
});

test('K07 确认须匹配当前名单及每人截止版本，过时后整批拒绝、不写回执', async t => {
  const room = await exam(t);
  for (const label of ['extend', 'revision', 'clock', 'roster', 'grade']) {
    await t.test(label, async () => {
      t.mock.timers.setTime(instant);
      const [current, other] = await clockPaper(room, 'stale_' + label, [student, peer]);
      await begin(room, current);
      await begin(room, other);
      if (label === 'grade') await write(room, current.runId, 'answer', { type: 'attempt', i: 0, answer: '先移项' });
      t.mock.timers.setTime(cutoff);
      if (label === 'clock' || label === 'revision') await extend(room, other);
      const initial = label === 'clock' || label === 'revision' ? [1, 0, 1, 0, 0] : [2, 0, 0, 0, 0];
      const original = await preview(room, current.cohortId, initial);
      let expected = [2, 0, 0, 0, 0];
      if (label === 'extend') {
        await extend(room, other);
        expected = [1, 0, 1, 0, 0];
      } else if (label === 'revision') {
        await expire(room, other);
        await extend(room, other, 'same_deadline', later);
        assert.equal(runStatus(room, other).deadlineRevision, 3);
        assert.equal(runStatus(room, other).deadline, later);
        expected = initial;
      } else if (label === 'clock') {
        t.mock.timers.setTime(later);
      } else if (label === 'roster') {
        await room.request(teacher, '/teacher/author', { runs: [{ ...other, runId: 'new_round' }] });
        expected = [2, 1, 0, 0, 0];
      } else {
        await write(room, current.runId, 'grade', { type: 'grade', i: 0, epoch: 0, bp: 5000 }, teacher);
      }
      await rejected(room, original, 'ASSIGNMENT_SEAL_STALE');
      const updated = await preview(room, current.cohortId, expected);
      assert.notEqual(updated.version, original.version);
      await confirm(room, updated, expected[0]);
      assert.equal(runStatus(room, current).phase, 'SUBMITTED_FROZEN');
      if (expected[2] === 1) assert.equal(runStatus(room, other).phase, 'IN_PROGRESS');
    });
  }
});

test('K07 无截止不自动结束，教师曾显式置为过期的场次可在确认后封存', async t => {
  const room = await exam(t);
  const [run, other] = await clockPaper(room, 'no_due', [student, peer], null);
  await begin(room, run);
  await expire(room, run);
  const params = await preview(room, run.cohortId, [1, 0, 0, 0, 1]);
  await confirm(room, params, 1);
  assert.deepEqual([run, other].map(item => runStatus(room, item).phase), ['SUBMITTED_FROZEN', 'NOT_STARTED']);
});

test('K07 班级已放榜，教师确认后空卷直达公布，仍有手批则等到末笔再公布', async t => {
  const room = await exam(t);
  const [pending, empty] = await clockPaper(room, 'after_publish', [student, peer]);
  await begin(room, pending);
  await write(room, pending.runId, 'answer', { type: 'attempt', i: 0, answer: '原答' });
  t.mock.timers.setTime(cutoff);
  await release(room, pending);
  assert.deepEqual([pending, empty].map(item => runStatus(room, item).phase), ['LOCKED_EXPIRED', 'LOCKED_EXPIRED']);
  const params = await preview(room, pending.cohortId, [2, 1, 0, 0, 0]);
  await confirm(room, params, 2);
  const published = run => evidence(room.db, run.runId, 'Govern.RunReleased').map(row => row.bp);
  assert.equal(runStatus(room, empty).phase, 'RELEASED');
  assert.deepEqual(published(empty), [0]);
  assert.equal(evidence(room.db, empty.runId, 'Attempt').length, 0);
  assert.equal(runStatus(room, pending).phase, 'SUBMITTED_FROZEN');
  assert.equal(evidence(room.db, pending.runId, 'Attempt').length, 1);
  assert.deepEqual(published(pending), []);
  await write(room, pending.runId, 'grade', { type: 'grade', i: 0, epoch: 0, bp: 5000 }, teacher);
  assert.equal(runStatus(room, pending).phase, 'RELEASED');
  assert.deepEqual(published(pending), [5000]);
  const before = snapshot(room.db);
  await confirm(room, params, 2);
  assert.deepEqual(changed(room, before), []);
});

test('K07 确认封存中途写入第二张卷失败，整批及回执回滚，原操作号恢复后只生效一次', async t => {
  const room = await exam(t);
  const runs = await clockPaper(room, 'batch_rollback', [student, peer]);
  await begin(room, runs[0]);
  await write(room, runs[0].runId, 'draft', { type: 'draft', i: 0, layer: 'exam', rev: 0, text: '未交草稿' });
  t.mock.timers.setTime(cutoff);
  const params = await preview(room, runs[0].cohortId, [2, 1, 0, 0, 0]);
  const initial = runs.map(run => paperRecord(room, run));
  // 仅本测试连接可见。只有另一张卷已经在同一事务内改为封卷才触发，和处理顺序无关。
  room.svc.db.exec(`CREATE TEMP TRIGGER fail_second_seal BEFORE UPDATE OF state ON oc_runs
    WHEN NEW.cohort_id='class_batch_rollback' AND json_extract(NEW.state,'$.phase')='SUBMITTED_FROZEN'
      AND EXISTS (SELECT 1 FROM oc_runs r WHERE r.cohort_id=NEW.cohort_id AND r.id<>NEW.id
                  AND json_extract(r.state,'$.phase')='SUBMITTED_FROZEN')
    BEGIN SELECT RAISE(ABORT, 'second seal failed'); END`);
  try {
    await rejected(room, params, 'STATE_NOT_ALLOWED');
    assert.deepEqual(runs.map(run => paperRecord(room, run)), initial);
  } finally {
    room.svc.db.exec('DROP TRIGGER temp.fail_second_seal');
  }
  assert.equal((await preview(room, params.id, [2, 1, 0, 0, 0])).version, params.version);
  const receipt = await confirm(room, params, 2);
  for (const run of runs) {
    assert.equal(runStatus(room, run).phase, 'SUBMITTED_FROZEN');
    assert.equal(governance(room, run, 'seal').length, 1);
    assert.equal(evidence(room.db, run.runId, 'Attempt').length, 0);
  }
  assert.equal(governance(room, runs[0], 'freeze_draft').length, 1);
  assert.equal(governance(room, runs[1], 'freeze_draft').length, 0);
  const final = snapshot(room.db);
  assert.deepEqual(await confirm(room, params, 2), receipt);
  assert.deepEqual(changed(room, final), []);
});
