import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { events, kinds } from './fixtures/p05-service-bench.mjs';
import { draft, ink, openDraftRoom, peer, readDraft } from './fixtures/p07-draft-room.mjs';

let room;

function observeTime() {
  room.service.db.exec(`
    CREATE TEMP TABLE p07_ticks(run TEXT, slot INTEGER, seconds INTEGER);
    CREATE TEMP TRIGGER p07_count_time AFTER UPDATE ON main.participant_draft_meta
      WHEN NEW.active_sec != OLD.active_sec
      BEGIN INSERT INTO p07_ticks VALUES(NEW.run,NEW.slot,NEW.active_sec - OLD.active_sec); END;
    CREATE TEMP TRIGGER p07_new_time AFTER INSERT ON main.participant_draft_meta
      WHEN NEW.active_sec != 0
      BEGIN INSERT INTO p07_ticks VALUES(NEW.run,NEW.slot,NEW.active_sec); END;
  `);
}

before(async () => {
  room = await openDraftRoom();
  observeTime();
});

after(async () => room?.close());

function receipt(reply, revision, value) {
  assert.equal(reply.status, 200);
  assert.equal(reply.body.ok, true);
  assert.deepEqual(reply.body.data, { revision, value });
}

function conflict(reply, revision, value) {
  assert.equal(reply.status, 409);
  assert.equal(reply.body.ok, false);
  assert.notEqual(reply.body.error, 'DRAFT_LOCKED');
  assert.deepEqual(reply.body.data, { revision, value });
}

async function checkState(target, version, value, ticks = version) {
  const progress = {
    answeredOnce: version ? 1 : 0, changeCount: Math.max(0, version - 1),
    studentFlag: version ? 'unsure' : null, activeSec: version,
  };
  const beforeRead = readDraft(room.db, target);
  receipt(await room.request(target), version, value);
  const teacher = await room.progress(target);
  const changes = room.service.db.prepare('SELECT seconds FROM p07_ticks WHERE run=? AND slot=0 ORDER BY rowid')
    .all(target.run).map(row => row.seconds);
  assert.deepEqual({
    ...beforeRead, teacher, changes,
  }, {
    pageRevision: version, revision: version, value, progress, teacher: progress, changes: Array(ticks).fill(1),
  });
  assert.deepEqual(readDraft(room.db, target), beforeRead);
  assert.deepEqual(kinds(events(room.db, target.run)), ['Govern']);
}

test('P07 U15 首笔与改笔各有一次计时，教师能读到存疑和修改次数', async () => {
  const target = await room.begin('fresh');
  await checkState(target, 0, null);
  const first = draft('save_1');
  const next = draft('save_2', 1, ink(88));
  receipt(await room.request(target, first), 1, first.value);
  await checkState(target, 1, first.value);
  receipt(await room.request(target, next), 2, next.value);
  await checkState(target, 2, next.value);
});

for (const [index, scenario] of ['连续三次', '并行两次', '调整键序', '丢失回执'].entries()) {
  test('P07 U15 ' + scenario + '均只保存同一份手写草稿一次', async () => {
    const target = await room.begin('retry_' + index);
    const input = draft('m1');
    const send = () => room.request(target, input);
    let replies;
    if (scenario === '并行两次') {
      replies = await Promise.all([send(), send()]);
    } else if (scenario === '调整键序') {
      const reordered = Object.fromEntries(Object.entries(input).reverse());
      assert.notEqual(JSON.stringify(input), JSON.stringify(reordered));
      replies = [await send(), await room.request(target, reordered)];
    } else if (scenario === '丢失回执') {
      await room.loseResponse(target, input);
      await checkState(target, 1, input.value);
      replies = [await send()];
    } else {
      replies = [await send(), await send(), await send()];
    }
    for (const reply of replies) {
      receipt(reply, 1, input.value);
      assert.deepEqual(reply, replies[0]);
    }
    await checkState(target, 1, input.value);
  });
}

test('P07 U15 并发同号异文只能有一个写入，冲突方读回胜出的版本', async () => {
  const target = await room.begin('race');
  const inputs = [draft('race'), draft('race', 0, ink(93))];
  const results = await Promise.all(inputs.map(input => room.request(target, input)));
  assert.deepEqual(results.map(reply => reply.status).sort(), [200, 409]);
  const winner = results.findIndex(reply => reply.status === 200);
  const { value } = inputs[winner];
  receipt(results[winner], 1, value);
  conflict(results[1 - winner], 1, value);
  await checkState(target, 1, value);
});

for (const [key, value] of [['value', ink(92)], ['studentFlag', null]]) {
  test('P07 U15 同操作号改变 ' + key + ' 要返回可供客户端恢复的冲突', async () => {
    const target = await room.begin('conflict_' + key);
    const input = draft('save');
    receipt(await room.request(target, input), 1, input.value);
    const response = await room.request(target, { ...input, [key]: value });
    conflict(response, 1, input.value);
    await checkState(target, 1, input.value);
    const updated = draft('retry', 1, ink(96));
    receipt(await room.request(target, updated), 2, updated.value);
    await checkState(target, 2, updated.value);
  });
}

test('P07 U15 旧版本新操作拒收，按当前版本重新保存成功', async () => {
  const target = await room.begin('stale');
  const input = draft('a');
  receipt(await room.request(target, input), 1, input.value);
  conflict(await room.request(target, draft('b', 0, ink(91))), 1, input.value);
  await checkState(target, 1, input.value);
  const updated = draft('c', 1, ink(91));
  receipt(await room.request(target, updated), 2, updated.value);
  await checkState(target, 2, updated.value);
});

test('P07 U15 未提供可选操作号时仍按版本保存，旧客户端不能覆盖新笔迹', async () => {
  const target = await room.begin('no_id');
  const input = { expectedRevision: 0, value: ink(), studentFlag: 'unsure' };
  receipt(await room.request(target, input), 1, input.value);
  conflict(await room.request(target, { ...input, value: ink(78) }), 1, input.value);
  await checkState(target, 1, input.value);
  const updated = { ...input, expectedRevision: 1, value: ink(83) };
  receipt(await room.request(target, updated), 2, updated.value);
  await checkState(target, 2, updated.value);
});

test('P07 U15 另一位学生不能取走回执，其他参与实例可以复用操作号', async () => {
  const target = await room.begin('owner');
  const second = await room.begin('second');
  const other = await room.begin('other', peer);
  const input = draft('shared');
  receipt(await room.request(target, input), 1, input.value);
  const denied = await room.request({ ...target, id: peer }, input);
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error.code, 'UNAUTHORIZED');
  assert.equal(denied.body.data, undefined);
  for (const [item, value] of [[second, ink(78)], [other, ink(82)]]) {
    receipt(await room.request(item, { ...input, value }), 1, value);
    await checkState(item, 1, value);
  }
  await checkState(target, 1, input.value);
});

test('P07 U15 手写保存和其他命令独立使用同一个操作号', async () => {
  const target = await room.begin('kinds');
  const input = draft('begin_kinds');
  receipt(await room.request(target, input), 1, input.value);
  const other = { run: target.run, nonce: input.clientMutationId, command: { type: 'hint' } };
  const send = () => room.request({ ...target, path: '/write' }, other, 'POST');
  const reply = await send();
  assert.equal(reply.status, 200);
  assert.deepEqual(await send(), reply);
  assert.deepEqual(kinds(events(room.db, target.run)), ['Govern', 'ObserveAid']);
  assert.equal(reply.body.seq, events(room.db, target.run)[1].seq);
  receipt(await room.request(target), 1, input.value);
  assert.equal((await room.progress(target)).activeSec, 1);
});

test('P07 U15 新笔迹已保存，迟到的旧操作仍拿到原收据', async () => {
  const target = await room.begin('delayed');
  const input = draft('old');
  const updated = draft('new', 1, ink(71));
  const first = await room.request(target, input);
  receipt(first, 1, input.value);
  receipt(await room.request(target, updated), 2, updated.value);
  const replay = await room.request(target, input);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay, first);
  await checkState(target, 2, updated.value);
});

test('P07 U15 读到新版本后重发旧操作，重启后仍需返回原收据并保留新笔迹', async () => {
  const target = await room.begin('restart');
  const input = draft('first');
  const updated = draft('next', 1, ink(89));
  const first = await room.request(target, input);
  receipt(first, 1, input.value);
  receipt(await room.request(target, updated), 2, updated.value);
  await checkState(target, 2, updated.value);
  await room.restart();
  observeTime();
  await checkState(target, 2, updated.value, 0);
  const replay = await room.request(target, input);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay, first);
  await checkState(target, 2, updated.value, 0);
});

test('P07 U15 进度入账中断时连同页面和收据回滚，解除故障后同号可重发', async () => {
  const target = await room.begin('atomic');
  const input = draft('atomic_save');
  const db = room.service.db;
  const commands = () => room.db.prepare('SELECT * FROM oc_commands ORDER BY k').all();
  const beforeWrite = commands();
  db.exec(`CREATE TEMP TRIGGER p07_abort AFTER UPDATE ON main.participant_draft_meta
    WHEN NEW.active_sec > OLD.active_sec BEGIN SELECT RAISE(ABORT,'P07_PROGRESS_ABORT'); END`);
  let response;
  try {
    assert.throws(() => db.prepare('UPDATE participant_draft_meta SET active_sec=1 WHERE run=?').run(target.run),
      /P07_PROGRESS_ABORT/);
    response = await room.request(target, input);
  } finally {
    db.exec('DROP TRIGGER temp.p07_abort');
  }
  assert.ok(response.status >= 400 && response.status < 600, '进度回滚后却收到成功收据，HTTP ' + response.status);
  assert.deepEqual(commands(), beforeWrite);
  await checkState(target, 0, null);
  receipt(await room.request(target, input), 1, input.value);
  await checkState(target, 1, input.value);
});
