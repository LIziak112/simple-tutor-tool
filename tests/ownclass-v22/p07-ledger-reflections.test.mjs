import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { concepts, space, student, teacher } from './fixtures/p05-service-bench.mjs';
import { classroom, one, sealed, snapshot, write } from './fixtures/p07-ledger-room.mjs';

const reflection = { stuckAt: '移项', errorCause: '漏了负号', noteText: '两侧同减一' };
const commands = [
  {
    path: '/exam/self-review', kind: 'EvaluateSelf', table: 'slot_self_reviews',
    request: run => ({ run, slot: 0, bp: 7600 }), change: { bp: 8500 },
  },
  {
    path: '/exam/reflect', kind: 'Synthesize', table: 'slot_reflections',
    request: run => ({ run, slot: 0, ...reflection, redPenInk: '订正图层' }), change: { noteText: '改动订正' },
  },
  {
    path: '/calibrate', kind: 'Calibrate', table: 'learner_calibrations',
    request: (_, targetEventSeq) => ({ targetKey: 'q_manual', action: 'slip_exempt', targetEventSeq }),
    change: { action: 'shelved' },
  },
];

for (const { path, kind, table, request, change } of commands) {
  test('P07 ' + path + ' 原有请求仍可读，按原场次和作答签章', async t => {
    const room = await classroom(t);
    const run = 'retained';
    const attempt = await sealed(room, run);
    const { data } = await room.request(student, path, request(run, attempt));
    const persisted = room.db.prepare('SELECT event_seq FROM ' + table).all();
    assert.deepEqual(persisted.map(r => r.event_seq), [data.eventSeq]);
    const row = one(room.db, run, kind);
    assert.equal(row.seq, data.eventSeq);
    assert.deepEqual([row.lock_id, row.skeleton.slot, row.skeleton.parentSeqs], ['lock_manual', 0, [attempt]]);
    assert.deepEqual(JSON.parse(row.concept_ids), concepts);
    const { authority, authorityWeight, exposure, ai } = row.skeleton.envelope;
    assert.deepEqual([authority, authorityWeight, exposure, ai], ['student', 1, 0, 0]);
  });

  test('P07 ' + path + ' 复送和重启不重复记账，同号异文不能替换原收据', async t => {
    const room = await classroom(t);
    const run = 'resubmit';
    const attempt = await sealed(room, run);
    await write(room, run, 'release', { type: 'publish' }, teacher);
    const body = { ...request(run, attempt), nonce: 'one_action' };
    const first = (await room.request(student, path, body)).data;
    const stored = snapshot(room.db);
    assert.deepEqual(stored[table].map(r => r.event_seq), [first.eventSeq]);
    const row = one(room.db, run, kind);
    assert.equal(row.seq, first.eventSeq);
    assert.deepEqual(row.skeleton.parentSeqs, [attempt]);
    assert.deepEqual(JSON.parse(row.concept_ids), concepts);
    if (kind === 'EvaluateSelf') {
      assert.equal(first.attemptSeq, attempt);
      assert.equal(first.scoreSelf, 7600);
      const result = await room.request(student, '/exam/rollup', { run, slot: 0 });
      assert.deepEqual([result.data.scoreSelf, result.data.scoreManual], [7600, 6400]);
    }
    if (kind === 'Synthesize') {
      assert.deepEqual(first.redLayer, { rev: 1, text: body.redPenInk });
      const result = await room.request(student, '/exam/rollup', { run, slot: 0 });
      assert.deepEqual(result.data.reflections, [reflection]);
    }
    if (kind === 'Calibrate') {
      const gaps = await room.request(student, '/facets/gaps', { targetKey: 'q_manual' });
      assert.deepEqual(gaps.data.map(g => g.status), ['slip_exempt']);
    }
    assert.deepEqual((await room.request(student, path, body)).data, first);
    await room.restart();
    const conflict = await room.request(student, path, { ...body, ...change }, 409);
    assert.equal(conflict.data.error.code, 'WORKFLOW_MUTATION_CONFLICT');
    assert.deepEqual((await room.request(student, path, body)).data, first);
    assert.deepEqual(snapshot(room.db), stored);
  });
}

// 既有测试助手只接 GET 和 POST。为订正接口在同一临时班级单独登录一位合成学生。
async function correctionClient(room, id) {
  const password = randomUUID();
  const credential = randomUUID();
  await room.svc.enroll(id, space, 'student', password, credential);
  const headers = { 'content-type': 'application/json', 'x-portal': 'student' };
  const session = await fetch(room.svc.url + '/session', {
    method: 'POST', headers, body: JSON.stringify({ id, space, password, credential }),
  });
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), { space, id });
  const cookie = session.headers.get('set-cookie').split(';')[0];
  return async (path, method, body, status = 200) => {
    const response = await fetch(room.svc.url + path, {
      method, headers: { ...headers, cookie }, body: JSON.stringify(body),
    });
    assert.equal(response.status, status, method + ' ' + path);
    return response.json();
  };
}

test('P07 门户订正与专用反思使用同一操作号，各入口只读回一份订正', async t => {
  const room = await classroom(t);
  const id = 'corrector';
  const request = await correctionClient(room, id);
  const run = 'correction';
  room.create(run, id);
  const send = (nonce, command) => request('/write', 'POST', { run, nonce, command });
  await send('open', { type: 'begin' });
  const answer = await send('answer', { type: 'attempt', i: 0, answer: '原答' });
  await send('seal', { type: 'seal' });
  const operationId = randomUUID();
  const path = '/api/student/attempts/' + run + '/review-facts';
  const body = {
    kind: 'correction', operationId, stuckAt: reflection.stuckAt,
    errorCause: reflection.errorCause, note: reflection.noteText,
  };
  const first = (await request(path + '/node_0', 'PUT', body)).data;
  assert.equal(first.correction.revision, 1);
  assert.equal(first.correction.note, reflection.noteText);
  const original = snapshot(room.db);
  assert.deepEqual((await request(path + '/node_0', 'PUT', body)).data, first);
  const reflected = await request('/exam/reflect', 'POST', { run, slot: 0, nonce: operationId, ...reflection });
  const row = one(room.db, run, 'Synthesize');
  assert.equal(row.seq, reflected.eventSeq);
  assert.deepEqual(row.skeleton.parentSeqs, [answer.seq]);
  assert.deepEqual(JSON.parse(row.concept_ids), concepts);
  assert.deepEqual(original.slot_reflections.map(r => r.event_seq), [row.seq]);
  await request(path + '/node_0', 'PUT', { ...body, note: '不同文字' }, 409);
  const result = (await request(path, 'GET')).data.questions[0].correction;
  assert.deepEqual([result.revision, result.note], [1, reflection.noteText]);
  assert.deepEqual(snapshot(room.db), original);
});
