import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { space } from './p05-service-bench.mjs';
import { snapshot } from './p07-ledger-room.mjs';

// 每个阅卷窗口单独登录。重启只重建会话，保留同一合成账号。
export async function client(room, id, role = 'teacher') {
  const credentials = { id, space, password: randomUUID(), credential: randomUUID() };
  await room.svc.enroll(id, space, role, credentials.password, credentials.credential);
  const headers = { 'content-type': 'application/json', 'x-portal': role };
  let active, cookie;
  return async (path, method = 'GET', input) => {
    if (active !== room.svc) {
      active = room.svc;
      const login = await fetch(active.url + '/session', {
        method: 'POST', headers, body: JSON.stringify(credentials), redirect: 'error',
      });
      assert.equal(login.status, 200);
      assert.deepEqual(await login.json(), { space, id });
      cookie = login.headers.get('set-cookie').split(';')[0];
    }
    const response = await fetch(active.url + path, {
      method, headers: { ...headers, cookie }, body: JSON.stringify(input), redirect: 'error',
    });
    return { status: response.status, data: await response.json() };
  };
}

export async function unit(client, runId, nodeId = 'node_1') {
  const { status, data } = await client('/api/kernel/runs/' + runId + '/view');
  assert.equal(status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.value.runId, runId);
  const node = data.value.nodes[nodeId];
  const delivery = node.attempts.at(-1).deliveries.at(-1);
  const [seen] = node.feedback.unitVerdicts;
  assert.deepEqual([delivery.runId, delivery.nodeId, seen.target.deliveryId, seen.target.slotId],
    [runId, nodeId, delivery.factId, delivery.entries[0].slotId]);
  assert.ok(seen.target.unitId);
  assert.ok(Number.isSafeInteger(seen.latestCasRevision));
  return seen;
}

export function rate(runId, seen, operationId, score = 0.5) {
  return {
    kind: 'record_verdict', action: 'assert', runId, operationId, target: seen.target,
    lane: 'manual', expectedRevision: seen.latestCasRevision, outcome: 'partial', score,
  };
}

export function send(client, body, routeRun = body.runId) {
  return client('/api/kernel/runs/' + routeRun + '/commands', 'POST', body);
}

export function accepted({ status, data }) {
  assert.equal(status, 200);
  assert.equal(data.ok, true);
  assert.ok(data.value.fact.factId);
  return data.value.fact;
}

export async function unchanged(room, action, status, code) {
  const before = snapshot(room.db);
  const result = await action();
  if (status) assert.equal(result.status, status);
  else assert.ok([400, 404, 409].includes(result.status), '目标失配必须拒绝，实际 ' + result.status);
  assert.equal(result.data.ok, false);
  if (code) assert.equal(result.data.error.code, code);
  assert.deepEqual(snapshot(room.db), before);
}

export function conflict(room, action) {
  return unchanged(room, action, 409, 'WORKFLOW_MUTATION_CONFLICT');
}
