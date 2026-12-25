import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { listen } from '../../apps/server/v22/server.mjs';
import { events, kinds, student, teacher } from './fixtures/p05-service-bench.mjs';
import { evidence, learner, one, owner, snapshot, write } from './fixtures/p07-ledger-room.mjs';
import { examRoom, peer, view } from './fixtures/p11-exam.mjs';
import { correct, correction, entityId, prepareExam } from './fixtures/p11-live-regrade.mjs';

const released = 'Govern.RunReleased';
const frozen = ['Attempt', 'Evaluate', released, 'Govern.Errata', 'Govern.RunUnpublished'];

function checkHistory(db, run, expected) {
  const attempt = one(db, run, 'Attempt');
  const dispatch = one(db, run, 'Govern.Errata');
  const { slots: [slot] } = JSON.parse(db.prepare('SELECT state FROM oc_runs WHERE id=?').get(run).state);
  const history = kinds(events(db, run)).filter(k => k !== 'Govern');
  const before = run === 'first' ? 10000 : 0;
  const marks = evidence(db, run, 'Evaluate').map(({ errata_epoch, skeleton, actor_role, bp }) =>
    [errata_epoch, skeleton.errataEpoch, skeleton.parentSeqs, actor_role, bp]);
  const first = [1, 1, [attempt.seq], 'deterministic', before];
  assert.deepEqual([dispatch.skeleton.errataEpoch, slot.errataEpoch, slot.bp], [2, 2, expected]);
  if (expected === null) {
    assert.deepEqual(history, frozen);
    assert.deepEqual(marks, [first]);
    assert.deepEqual(slot.pendingRegrade, {
      dispatchSeq: dispatch.seq, attemptSeq: attempt.seq, versionId: slot.versionId, epoch: 1,
    });
  } else {
    assert.deepEqual(history, [...frozen, 'Evaluate', released]);
    assert.deepEqual(marks, [first, [2, 2, [attempt.seq], 'deterministic', expected]]);
    assert.equal(slot.pendingRegrade, undefined);
  }
}

async function checkScore(room, run, expected) {
  const id = run === 'first' ? student : peer;
  const { data } = await room.request(teacher, '/cohort/roster', { cohort: 'class_' + entityId });
  const entry = data.entries.find(row => row.runId === run);
  const studentView = await view(room, run, id);
  const phase = expected === null ? 'SUBMITTED_FROZEN' : 'RELEASED';
  assert.deepEqual([entry.studentId, entry.phase, entry.score], [id, phase, expected]);
  assert.deepEqual([studentView.phase, studentView.effectiveReleased, studentView.score],
    [phase, expected !== null, expected ?? undefined]);
  const scores = (await room.request(id, '/scores', { entity: entityId })).data;
  assert.deepEqual(scores, expected === null ? [] : [expected]);
}

async function waitForGrade(t, room, run, expected) {
  await t.waitFor(() => assert.equal(evidence(room.db, run, 'Evaluate').length, 2, run + ' 应自动重判'),
    { interval: 25, timeout: 5000 });
  checkHistory(room.db, run, expected);
  await checkScore(room, run, expected);
}

test('K04 服务收到勘误后自行重判，重复勘误和迟到的旧回调不能再次放榜', async t => {
  const room = await examRoom(t);
  await prepareExam(room);
  await checkScore(room, 'first', 10000);
  await correct(room);
  await waitForGrade(t, room, 'first', 0);
  await correct(room);
  await write(room, 'first', 'late', { type: 'grade', i: 0, epoch: 0, bp: 2700 }, teacher);
  await delay(350);
  checkHistory(room.db, 'first', 0);
  await checkScore(room, 'first', 0);
});

test('K04 暂停期间立即撤榜，已取得的读权限失效，恢复只重判一次', async t => {
  const room = await examRoom(t);
  await prepareExam(room);
  const { svc } = room;
  const read = svc.core.prepare(learner, entityId);
  assert.deepEqual(read(), [10000]);
  svc.pauseRegrades();
  await correct(room);
  assert.throws(read, /INVALID_OR_DENIED/);
  await checkScore(room, 'first', null);
  await correct(room);
  await write(room, 'first', 'early', { type: 'grade', i: 0, epoch: 0, bp: 2700 }, teacher);
  await delay(350);
  checkHistory(room.db, 'first', null);
  await checkScore(room, 'first', null);
  svc.resumeRegrades();
  svc.resumeRegrades();
  await waitForGrade(t, room, 'first', 0);
  await room.restart();
  checkHistory(room.db, 'first', 0);
  await checkScore(room, 'first', 0);
});

test('K04 内层勘误随外层回滚，只有最外层提交后才能通知和重判', async t => {
  const room = await examRoom(t);
  await prepareExam(room);
  const { db, svc: { core } } = room;
  const state = () => ({
    ...snapshot(db),
    locks: db.prepare('SELECT * FROM snapshot_locks ORDER BY lock_id').all(),
    items: db.prepare('SELECT * FROM snapshot_lock_items ORDER BY lock_id,position').all(),
  });
  const before = state();
  let signals = 0;
  const unsubscribe = core.onPendingRegrade(() => { signals++; });
  t.after(unsubscribe);
  function stage() {
    core.errata(owner, 'repair', correction(['first']));
    assert.equal(core.hasPendingRegrade(), true);
    assert.equal(signals, 0);
    assert.deepEqual(state(), before);
  }
  assert.throws(() => core.atomically(() => {
    stage();
    throw new Error('撤销外层事务');
  }), /撤销外层事务/);
  await delay(350);
  assert.equal(signals, 0);
  assert.equal(core.hasPendingRegrade(), false);
  assert.deepEqual(state(), before);
  await checkScore(room, 'first', 10000);
  core.atomically(stage);
  assert.equal(signals, 1);
  await waitForGrade(t, room, 'first', 0);
  assert.equal(core.hasPendingRegrade(), false);
});

test('K04 同批首场写评价失败只回滚该场，后场照常出分，重启补齐首场', async t => {
  const room = await examRoom(t);
  await prepareExam(room, true);
  const warnings = [];
  const collect = warning => {
    if (warning.code === 'OWNCLASS_REGRADE_FAILED') warnings.push(warning);
  };
  process.on('warning', collect);
  t.after(() => process.off('warning', collect));
  room.svc.db.exec(`CREATE TEMP TRIGGER fault_first BEFORE INSERT ON oc_marks
    WHEN NEW.run='first' AND NEW.attempt IS NOT NULL AND NEW.epoch=2
    BEGIN SELECT RAISE(ABORT, '测试首场重判写入失败'); END;`);
  await correct(room, ['first', 'second']);
  await waitForGrade(t, room, 'second', 10000);
  assert.equal(warnings.length, 1);
  checkHistory(room.db, 'first', null);
  await checkScore(room, 'first', null);
  const second = events(room.db, 'second');
  room.svc.db.exec('DROP TRIGGER temp.fault_first');
  await room.restart();
  checkHistory(room.db, 'first', 0);
  await checkScore(room, 'first', 0);
  assert.deepEqual(events(room.db, 'second'), second);
  await checkScore(room, 'second', 10000);
});

test('K04 勘误提交后进程直接退出，重新监听时自动追平，再次启动不重复放榜', async t => {
  const home = mkdtempSync(join(tmpdir(), 'oc-p11-restart-'));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const child = spawnSync(process.execPath, [join(import.meta.dirname, 'fixtures/p11-live-regrade.mjs')], {
    env: { ...process.env, TEMP: home, TMP: home, TMPDIR: home }, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(child.status, 73, child.error?.message ?? child.stderr);
  const dir = child.stdout;
  assert.equal(dirname(dirname(dir)), home);
  const db = new DatabaseSync(join(dir, 'workspace.db'), { readOnly: true });
  try {
    checkHistory(db, 'first', null);
  } finally {
    db.close();
  }
  for (let startup = 1; startup <= 2; startup++) {
    const svc = await listen(dir, { host: '127.0.0.1', port: 0, trustProxy: false });
    try {
      checkHistory(svc.db, 'first', 0);
      assert.deepEqual(svc.core.read(learner, entityId), [0]);
    } finally {
      await svc.close();
    }
  }
});
