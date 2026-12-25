import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { transaction } from '../../packages/ownclass-l1/assets.mjs';
import { bootstrap, concepts, portalCommands, readView, student, teacher } from './fixtures/p05-service-bench.mjs';
import { classroom, one, owner, portal, sealed, snapshot, write } from './fixtures/p07-ledger-room.mjs';

const release = { type: 'publish' };
const targets = [...concepts, 'q_manual'];

for (const opened of [false, true]) {
  test('P07 ' + (opened ? '已开场' : '交付时自动开场') + '的判分中断，整次操作回滚后原号可重试', async t => {
    const room = await classroom(t);
    const run = 'first_delivery';
    room.create(run, student, 'auto');
    const target = opened ? await bootstrap(room, run) : { runId: run, nodeId: 'node_0', slotId: 'slot_0' };
    const [, submit] = portalCommands(target, '1');
    const before = snapshot(room.db);
    const { db } = room.svc;
    db.exec(`CREATE TEMP TRIGGER stop_mark AFTER INSERT ON oc_marks
      WHEN NEW.attempt IS NOT NULL BEGIN SELECT RAISE(ABORT,'P07_FAILED'); END`);
    try {
      const denied = await portal(room, submit, student, 400);
      assert.equal(denied.error, 'SQLITE_CONSTRAINT');
      assert.equal(denied.message, 'P07_FAILED');
    } finally {
      db.exec('DROP TRIGGER temp.stop_mark');
    }
    const interrupted = snapshot(room.db);
    const first = await portal(room, submit);
    const saved = snapshot(room.db);
    assert.deepEqual((await portal(room, submit)).fact, first.fact);
    assert.deepEqual(snapshot(room.db), saved);
    const attempt = one(room.db, run, 'Attempt');
    const grade = one(room.db, run, 'Evaluate');
    assert.deepEqual([grade.bp, grade.skeleton.parentSeqs], [10000, [attempt.seq]]);
    assert.equal(interrupted.causal_events.length, before.causal_events.length, '自动开场不可单独提交');
    assert.deepEqual(interrupted, before);
  });
}

function versions(db) {
  const views = db.prepare("SELECT json_extract(target, '$[2]') entity, v, applied FROM oc_views ORDER BY entity").all();
  const facets = db.prepare('SELECT target_key, target_version, applied_version FROM entity_facets ORDER BY target_key').all();
  return {
    scores: views.map(row => [row.entity, row.v, row.applied]),
    gaps: facets.map(row => [row.target_key, row.target_version, row.applied_version]),
    outbox: db.prepare('SELECT count(*) n FROM oc_outbox').get().n,
    facetOutbox: db.prepare('SELECT count(*) n FROM facet_outbox').get().n,
  };
}

function expected(applied) {
  const rows = targets.map(key => [key, 1, applied]);
  return { scores: rows, gaps: rows, outbox: applied * targets.length, facetOutbox: applied };
}

async function verifyRelease(room, run) {
  assert.equal(one(room.db, run, 'Govern.RunReleased').bp, 6400);
  assert.deepEqual(versions(room.db), expected(1));
  assert.deepEqual((await room.request(student, '/scores', { entity: 'q_manual' })).data, [6400]);
  const gaps = (await room.request(student, '/facets/gaps', {})).data;
  assert.deepEqual(gaps.map(g => [g.targetKey, g.status, g.releasedRunCount, g.whyTrace.length]),
    targets.map(key => [key, 'open_gap', 1, 1]));
  const before = snapshot(room.db);
  room.svc.core.drain();
  assert.deepEqual(snapshot(room.db), before);
}

for (const rollback of [true, false]) {
  test('P07 嵌套事务中放榜，外层' + (rollback ? '回滚不消费' : '提交后才消费'), async t => {
    const room = await classroom(t);
    const run = 'nested';
    await sealed(room, run);
    const { db, core } = room.svc;
    const before = snapshot(room.db);
    const observations = [];
    core.onDrain(() => observations.push(room.db.prepare('SELECT score FROM oc_runs WHERE id=?').get(run).score));
    let inside;
    const outer = () => transaction(db, () => {
      const ack = core.write(owner, run, 'release', release);
      assert.equal(ack.phase, 'RELEASED');
      assert.equal(one(db, run, 'Govern.RunReleased').bp, 6400);
      assert.deepEqual(snapshot(room.db), before);
      inside = versions(db);
      if (rollback) throw new Error('中断外层事务');
    });
    if (rollback) {
      assert.throws(outer, { message: '中断外层事务' });
      assert.deepEqual(snapshot(room.db), before);
      assert.deepEqual(observations, []);
      await write(room, run, 'release', release, teacher);
    } else {
      outer();
    }
    assert.deepEqual(inside, expected(0));
    assert.deepEqual(observations, [6400]);
    await verifyRelease(room, run);
  });
}

for (const stage of ['before', 'after']) {
  test('P07 进程在' + (stage === 'before' ? '外层提交前退出，重启无残留' : '提交后消费前退出，重启只追平一次'), async t => {
    const room = await classroom(t);
    const run = 'interrupted';
    await sealed(room, run);
    const before = snapshot(room.db);
    const child = spawnSync(process.execPath, [
      join(import.meta.dirname, 'fixtures/p07-ledger-interrupt.mjs'), room.dir, stage,
    ], { encoding: 'utf8', timeout: 30000 });
    assert.ifError(child.error);
    assert.equal(child.status, stage === 'before' ? 71 : 72, child.stderr);
    if (stage === 'before') {
      assert.deepEqual(snapshot(room.db), before);
      await room.restart();
      assert.deepEqual(snapshot(room.db), before);
      assert.deepEqual((await room.request(student, '/scores', { entity: 'q_manual' })).data, []);
      await write(room, run, 'release', release, teacher);
    } else {
      const ack = JSON.parse(child.stdout);
      assert.equal(one(room.db, run, 'Govern.RunReleased').bp, 6400);
      assert.deepEqual(versions(room.db), expected(0));
      const committed = snapshot(room.db);
      assert.equal(committed.oc_commands.length, before.oc_commands.length + 1);
      assert.deepEqual(JSON.parse(committed.oc_commands.at(-1).ack), ack);
      await room.restart();
      await verifyRelease(room, run);
      const caughtUp = snapshot(room.db);
      assert.deepEqual(caughtUp.causal_events, committed.causal_events);
      assert.deepEqual(await write(room, run, 'release', release, teacher), ack);
      assert.deepEqual(snapshot(room.db), caughtUp);
    }
    await verifyRelease(room, run);
    const after = snapshot(room.db);
    await room.restart();
    assert.deepEqual(snapshot(room.db), after);
  });
}

for (const viaPortal of [false, true]) {
  test('P07 暂停消费后' + (viaPortal ? '门户' : '专用入口') + '放榜，读取不追平，恢复后仅发布一次', async t => {
    const room = await classroom(t);
    const run = 'paused';
    await sealed(room, run);
    const { core, db } = room.svc;
    core.pause(true);
    const input = { kind: 'update_runtime_override', runId: run, operationId: 'published', patch: { reviewReleased: true } };
    const send = async () => viaPortal
      ? (await portal(room, input, teacher)).fact
      : write(room, run, 'published', release, teacher);
    const ack = await send();
    assert.deepEqual(versions(room.db), expected(0));
    const before = snapshot(room.db);
    const changes = () => db.prepare('SELECT total_changes() n').get().n;
    const previous = changes();
    await room.request(student, '/scores', { entity: 'q_manual' }, 403);
    await room.request(student, '/facets/gaps', {}, 403);
    const current = await room.request(student, '/view/interaction', { run });
    assert.equal(current.data.score, 6400);
    assert.equal((await readView(room, run)).runCompleted, true);
    assert.equal(changes(), previous);
    assert.deepEqual(snapshot(room.db), before);
    assert.deepEqual(await send(), ack);
    assert.deepEqual(snapshot(room.db), before);
    core.pause(false);
    core.drain();
    await verifyRelease(room, run);
    const applied = snapshot(room.db);
    assert.deepEqual(await send(), ack);
    assert.deepEqual(snapshot(room.db), applied);
  });
}
