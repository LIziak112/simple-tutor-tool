import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

export const space = 'p05_math';
export const concepts = ['algebra', 'equation'];
export const teacher = 'teacher_a';
export const student = 'student_a';
export const answer = '等式两边同时减去相同的数。';
export const question = { type: 'response', stemMd: '解方程时，为什么可以移项？' };
export const worksheet = [
  '---', 'kind: practice', 'unit: 等式性质', '---', '',
  '::::question{id=eq-p05 type=response difficulty=2 knowledge="等式性质"}',
  question.stemMd, '', ':::answer', answer, ':::', '::::',
].join('\n');
const choice = { type: 'choice', stemMd: '一加一等于几？', options: ['1', '2'], answers: { kind: 'choice', index: 1 } };

export async function openClass({ root = resolve(import.meta.dirname, '../../..'), students = [student] } = {}) {
  const { listen } = await import(pathToFileURL(join(root, 'apps/server/v22/server.mjs')));
  const { save, lock, linkEdge } = await import(pathToFileURL(join(root, 'packages/ownclass-l1/assets.mjs')));
  const home = mkdtempSync(join(tmpdir(), 'oc-p05-'));
  const dir = join(home, 'active');
  const identities = [teacher, ...students].map(id => ({
    id, role: id === teacher ? 'teacher' : 'student', password: randomUUID(), credential: randomUUID(),
  }));
  const sessions = new Map();
  let svc;
  let db;

  async function start(enroll) {
    svc = await listen(dir, { host: '127.0.0.1', port: 0, trustProxy: false });
    db = new DatabaseSync(join(dir, 'workspace.db'), { readOnly: true });
    for (const { id, role, password, credential } of identities) {
      if (enroll) await svc.enroll(id, space, role, password, credential);
      const response = await fetch(svc.url + '/session', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ space, id, password, credential }),
      });
      assert.equal(response.status, 200, '合成账号登录');
      assert.deepEqual(await response.json(), { space, id });
      const cookie = response.headers.get('set-cookie')?.split(';')[0];
      assert.ok(cookie?.startsWith('ownclass_v22_sid='));
      sessions.set(id, { cookie, 'x-portal': role, 'content-type': 'application/json' });
    }
  }

  async function stop() {
    db?.close();
    db = undefined;
    await svc?.close();
    svc = undefined;
    sessions.clear();
  }

  async function close() {
    try {
      await stop();
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  async function request(id, path, body, status = 200) {
    const url = svc.url + path;
    const options = { method: body === undefined ? 'GET' : 'POST', headers: sessions.get(id), body: JSON.stringify(body) };
    const before = Date.now();
    const start = performance.now();
    const response = await fetch(url, options);
    const text = await response.text();
    const data = text ? JSON.parse(text) : null;
    const ms = performance.now() - start;
    const after = Date.now();
    assert.equal(response.status, status, `${options.method} ${path}，预期 ${status}，实际 ${response.status}`);
    return { data, before, after, ms };
  }

  const owner = { space, id: teacher, role: 'teacher' };
  try {
    await start(true);
    for (const id of concepts) save(svc.db, space, id, { type: 'lecture', stemMd: '等式性质' });
    for (const [kind, item] of [['manual', question], ['auto', choice]]) {
      const entity = 'q_' + kind;
      save(svc.db, space, entity, item);
      for (const concept of [...concepts].reverse()) linkEdge(svc.db, space, entity, concept, 'Assesses');
      lock(svc.db, space, entity, space, 'lock_' + kind, [10000], svc.stores);
      svc.core.createCohort(owner, 'cohort_' + kind, 'lock_' + kind, entity, { disclosure: 'on_cohort_release' });
    }
  } catch (error) {
    await close();
    throw error;
  }

  return {
    get svc() { return svc; },
    get db() { return db; },
    dir, request, close,
    create(run, id = student, kind = 'manual') {
      svc.core.create(owner, run, id, 'lock_' + kind, 'q_' + kind, [kind], { cohortId: 'cohort_' + kind });
    },
    async restart() {
      await stop();
      await start(false);
    },
  };
}

export function events(db, run) {
  return db.prepare(`SELECT e.* FROM event_links l JOIN causal_events e USING(seq)
    WHERE l.run = ? ORDER BY e.seq`).all(run);
}

export function command(db, run, nonce, id = student) {
  const role = [teacher, 'system_auto_grader'].includes(id) ? 'teacher' : 'student';
  const key = JSON.stringify([space, role, id, run, nonce]);
  const row = db.prepare('SELECT body, ack FROM oc_commands WHERE k=?').get(key);
  assert.ok(row, '缺少命令收据 ' + nonce);
  return { body: JSON.parse(row.body), ack: JSON.parse(row.ack) };
}

export function kinds(rows) {
  return rows.map(row => JSON.parse(row.skeleton_json).kind);
}

export function assertTime(row, { before, after }) {
  assert.ok(Number.isSafeInteger(row.occurred_at) && Number.isSafeInteger(row.recorded_at));
  assert.ok(before <= row.occurred_at && row.occurred_at <= row.recorded_at && row.recorded_at <= after,
    '发生时间与入库时间应位于本次请求区间');
}

export async function bootstrap(room, run, id = student) {
  const changes = () => room.svc.db.prepare('SELECT total_changes() AS n').get().n;
  async function read() {
    const before = changes();
    const { data } = await room.request(id, `/api/kernel/runs/${run}/bootstrap`);
    assert.equal(changes(), before, '读取题面不能开场或写入');
    assert.equal(data.ok, true);
    assert.equal(data.value.runId, run);
    return data.value;
  }
  const { phase, cohort } = room.db.prepare(
    "SELECT json_extract(state,'$.phase') AS phase, cohort_id AS cohort FROM oc_runs WHERE id=?").get(run);
  if (phase === 'NOT_STARTED') {
    const { initialView, spec } = await read();
    assert.deepEqual(events(room.db, run), []);
    assert.equal(spec.nodes.length, 1);
    const node = initialView.nodes[spec.nodes[0].nodeId];
    assert.equal(node.canStartNewAttempt, false);
    assert.deepEqual(node.attempts, []);
    assert.equal(node.allowedCommands.includes('submit_delivery'), false);
    if (cohort) {
      const { data } = await room.request(id, '/api/student/assignments/' + cohort + '/attempt', {
        runId: run, feedbackMode: 'after_attempt', redo: false,
      });
      assert.equal(data.data.runId, run);
      assert.equal(data.data.allowedActions.submit, true);
    } else {
      const { data } = await room.request(id, '/write', { run, nonce: 'open_' + run, command: { type: 'begin' } });
      assert.equal(data.phase, 'IN_PROGRESS');
    }
  } else {
    assert.equal(phase, 'IN_PROGRESS');
  }
  const { spec, initialView } = await read();
  assert.equal(spec.nodes.length, 1);
  const [{ nodeId, slots }] = spec.nodes;
  assert.equal(slots.length, 1);
  assert.deepEqual(initialView.nodes[nodeId].attempts, []);
  assert.ok(initialView.nodes[nodeId].allowedCommands.includes('submit_delivery'));
  const opening = events(room.db, run);
  assert.deepEqual(kinds(opening), ['Govern']);
  assert.deepEqual(JSON.parse(opening[0].payload).body.cmd, { type: 'begin' });
  return { runId: run, nodeId, slotId: slots[0].slotId };
}

export function portalCommands({ runId, nodeId, slotId }, value = answer) {
  return [
    { kind: 'record_observation', runId, nodeId, operationId: randomUUID(),
      observationType: 'hint', meta: { source: 'student_workspace' } },
    { kind: 'submit_delivery', runId, nodeId, operationId: randomUUID(),
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId, payload: { kind: 'scalar', value } }] },
  ];
}

export function assertDelivery(view, delivery, factId) {
  const { runId, nodeId, operationId, entries } = delivery;
  assert.equal(view.runId, runId);
  const node = view.nodes[nodeId];
  assert.equal(node.attemptCount, 1);
  assert.equal(node.attempts.length, 1);
  const [attempt] = node.attempts;
  assert.equal(attempt.deliveries.length, 1);
  const [fact] = attempt.deliveries;
  assert.equal(fact.attemptId, attempt.attemptId);
  assert.equal(fact.factId, factId);
  assert.equal(fact.operationId, operationId);
  assert.equal(fact.nodeId, nodeId);
  assert.equal(fact.runId, runId);
  assert.deepEqual(fact.entries, entries);
  assert.equal(view.progress.submittedNodes, 1);
}

export async function readView(room, run, id = student) {
  const { data } = await room.request(id, `/api/kernel/runs/${run}/view`);
  assert.equal(data.ok, true);
  return data.value;
}

// 计时只覆盖请求和响应解析。通过独立只读连接核算增量，防止缓存收据混入样本。
export async function measureCommand(room, input, { expectedConcepts = concepts, id = student, auto = false } = {}) {
  const { runId: run, nodeId, operationId } = input;
  const hint = input.kind === 'record_observation';
  const watermark = room.db.prepare('SELECT max(seq) AS seq FROM causal_events').get().seq;
  assert.ok(Number.isSafeInteger(watermark));
  const result = await room.request(id, `/api/kernel/runs/${run}/commands`, input);
  assert.equal(result.data.ok, true);
  const { fact, view } = result.data.value;
  assert.ok(typeof fact.factId === 'string' && fact.factId.length);
  assert.equal(view.runId, run);
  assert.equal(view.runCompleted, false);
  assert.equal(fact.kind, hint ? 'observation' : 'delivery');
  const added = room.db.prepare('SELECT * FROM causal_events WHERE seq > ? ORDER BY seq').all(watermark);
  const expected = hint ? ['ObserveAid'] : auto ? ['Attempt', 'Govern', 'Evaluate'] : ['Attempt'];
  assert.deepEqual(kinds(added), expected, '每条命令都须新增相应事实');
  const links = room.db.prepare('SELECT seq,run,actor FROM event_links WHERE seq>? ORDER BY seq').all(watermark);
  assert.equal(links.length, expected.length);
  for (const [i, row] of added.entries()) {
    assertTime(row, result);
    assert.equal(links[i].seq, row.seq);
    assert.equal(links[i].run, run);
    assert.equal(links[i].actor, i === 0 ? id : 'system_auto_grader');
    assert.equal(row.event_space, space);
    assert.deepEqual(JSON.parse(row.concept_ids), expectedConcepts);
    assert.equal(JSON.parse(row.skeleton_json).envelope.exposure, 2);
  }
  const [primary] = added;
  const receipt = command(room.db, run, (hint ? 'obs:' : 'sub:') + operationId, id);
  assert.deepEqual(receipt.ack, { seq: primary.seq, phase: 'IN_PROGRESS' });
  assert.deepEqual(receipt.body, hint ? { type: 'hint' } : { type: 'attempt', i: 0, answer: input.entries[0].payload.value });
  assert.deepEqual(JSON.parse(primary.payload).body.cmd, receipt.body);
  const current = await readView(room, run, id);
  assert.deepEqual(current, view);
  if (hint) {
    assert.equal(fact.observationType, 'hint');
    assert.deepEqual(current.nodes[nodeId].attempts, []);
    const snapshot = await room.request(id, '/portal/snapshot', {});
    assert.equal(snapshot.data.runs.find(item => item.runId === run).exposureWatermark, 2);
  } else {
    assertDelivery(current, input, fact.factId);
    assert.deepEqual(current.nodes[nodeId].attempts[0].deliveries[0], fact);
    const marks = room.db.prepare('SELECT seq, slot, attempt FROM oc_marks WHERE run=? ORDER BY seq').all(run);
    assert.equal(marks.length, auto ? 2 : 1);
    assert.equal(marks[0].seq, primary.seq);
    assert.equal(marks[0].slot, 0);
    assert.equal(marks[0].attempt, null);
    if (auto) {
      assert.equal(marks[1].attempt, primary.seq);
      assert.equal(marks[1].seq, added[2].seq);
    }
    const { data } = await room.request(teacher, '/exam/rollup', { run, slot: 0, policy: 'latest_attempt' });
    assert.equal(data.attemptCount, 1);
    assert.equal(data.winningAttemptSeq, primary.seq);
    assert.equal(data.hadPostRevealOnly, true);
    assert.equal(data.effectiveBp, auto ? added[2].bp : null);
  }
  return { ms: result.ms, fact, view, seq: primary.seq, added: expected };
}
