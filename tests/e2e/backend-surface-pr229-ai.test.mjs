import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  aiConnectionCreateDataSchema,
  aiConnectionListDataSchema,
  aiConnectionModelsDataSchema,
  aiConnectionProbeDataSchema,
  aiConnectionTestDataSchema,
  aiPolicyOverrideDataSchema,
  aiStatusDataSchema,
  aiTaskDetailDataSchema,
  aiTeacherSettingsDataSchema,
} from '@tutor/contract';
import { chromium, loopback, practice, upload } from './fixtures/pr229-b-loopback.mjs';

const settingsPath = '/api/teacher/ai/settings';
const connectionPath = '/api/student/ai/connections';
const policyPath = id => `/api/teacher/students/${id}/ai-policy`;
const browserScript = fileURLToPath(new URL('../../e2e/pr229_ai_consumers.py', import.meta.url));
const transport = fileURLToPath(new URL('../../test-support/ai-diagnostics-test-transport.mjs', import.meta.url));

async function runBrowser(action, session, extra = {}) {
  const response = await session.raw(action === 'policy' ? settingsPath : connectionPath);
  const origin = new URL(response.url).origin;
  const child = spawn('python3', [browserScript], { stdio: ['pipe', 'pipe', 'inherit'], timeout: 55_000 });
  child.stdin.end(JSON.stringify({ action, chromium, origin, cookie: session.cookie, ...extra }));
  const [out, [code]] = await Promise.all([Array.fromAsync(child.stdout), once(child, 'close')]);
  assert.equal(code, 0);
  return JSON.parse(Buffer.concat(out).toString());
}

async function errorCode(response, status, code) {
  assert.equal(response.status, status);
  const result = await response.json();
  assert.equal(result.ok, false);
  assert.equal(result.error, code);
}

test('#240 complete settings, versioned partial updates, scoped overrides, and live approval through delivery', async t => {
  const app = await loopback(t);
  const teacher = app.admin;
  const outsider = await app.teacher('ai_policy_other');
  const learner = await app.student(teacher);
  const peer = await app.student(teacher);
  const set = async changes => aiTeacherSettingsDataSchema.parse(await teacher.data(settingsPath, 'PUT', changes));
  const read = async () => aiTeacherSettingsDataSchema.parse(await teacher.data(settingsPath));
  const setOverride = async mode => aiPolicyOverrideDataSchema.parse(await teacher.data(policyPath(learner.id), 'PUT', { mode }));
  const getOverride = async who => aiPolicyOverrideDataSchema.parse(await teacher.data(policyPath(who.id)));

  const initial = await read();
  assert.equal(initial.defaultMode, 'open_study');
  assert.equal(initial.promptsGuided, null);
  assert.deepEqual(await read(), initial);
  const guided = await set({ defaultMode: 'guided_only', baseUpdatedAt: initial.updatedAt });
  assert.notEqual(guided.updatedAt, initial.updatedAt, 'A fixed shared clock must still generate a new revision.');
  assert.equal(guided.promptsGuided, null);
  const marker = '仅用于验收的合成教师提示词';
  const saved = await set({ promptsGuided: marker, baseUpdatedAt: guided.updatedAt });
  assert.equal(saved.defaultMode, 'guided_only');
  assert.equal(saved.promptsGuided, marker);
  await errorCode(await teacher.raw(settingsPath, 'PUT', { defaultMode: 'open_study', baseUpdatedAt: guided.updatedAt }), 409, 'AI_SETTINGS_STALE');
  await errorCode(await teacher.raw(settingsPath, 'PUT', { defaultMode: 'inherit' }), 400, 'VALIDATION_ERROR');
  await errorCode(await teacher.raw(settingsPath, 'PUT', { promptsGuided: '  ' }), 400, 'VALIDATION_ERROR');
  await errorCode(await learner.raw(settingsPath), 401, 'UNAUTHORIZED');
  assert.deepEqual(await set({ baseUpdatedAt: saved.updatedAt }), saved);
  assert.notEqual(await app.restart(), app.pid);
  assert.deepEqual(await read(), saved);

  const reset = await set({ promptsGuided: null, baseUpdatedAt: saved.updatedAt });
  assert.equal(reset.promptsGuided, null);
  assert.equal(reset.defaultMode, 'guided_only');
  await set({ promptsGuided: marker });

  const inherited = { mode: 'inherit', resolution: { usable: true, mode: 'guided_only', reason: 'teacher_default' } };
  const closed = { mode: 'post_submit_only', resolution: { usable: false, reason: 'student_closed' } };
  assert.deepEqual(await getOverride(learner), inherited);
  assert.deepEqual(await setOverride('post_submit_only'), closed);
  assert.deepEqual(await getOverride(peer), inherited);
  await errorCode(await outsider.raw(policyPath(learner.id)), 404, 'NOT_FOUND');
  await errorCode(await outsider.raw(policyPath(learner.id), 'PUT', { mode: 'open_study' }), 404, 'NOT_FOUND');
  await errorCode(await learner.raw(policyPath(learner.id), 'PUT', { mode: 'open_study' }), 401, 'UNAUTHORIZED');
  await errorCode(await teacher.raw(policyPath(learner.id), 'PUT', { mode: 'open_study', teacherId: 'not-an-input' }), 400, 'AI_POLICY_INVALID');

  const { unitId } = await upload(teacher, practice('ai_fixture', '合成练习题'));
  const { assignments: [assignment] } = await teacher.data('/api/teacher/assignments', 'POST', {
    operationId: randomUUID(), unitIds: [unitId], studentIds: [learner.id],
    unitGrouping: 'merged', allowRedo: false, allowPerQuestionFeedback: false,
  });
  const attempt = `/api/student/assignments/${assignment.id}/attempt`;
  const { runId } = await learner.data(attempt, 'POST', {});
  const { spec } = await learner.data(`/api/kernel/runs/${runId}/bootstrap`);
  const [node] = spec.nodes;
  const { records: [record] } = await learner.data('/api/student/records');
  const query = new URLSearchParams({ attemptId: record.attemptId, questionId: node.nodeId });
  const status = async () => aiStatusDataSchema.parse(await learner.data('/api/student/ai/status?' + query));
  const newTask = () => ({
    attemptId: record.attemptId, questionId: node.nodeId, channel: 'mcp', question: '合成提问',
    materials: { annotation: false, draft: false, formalInk: false }, mutationId: randomUUID(),
  });

  const { credential } = aiConnectionCreateDataSchema.parse(await learner.data(connectionPath, 'POST', { channel: 'mcp' }));
  const origin = new URL((await learner.raw(connectionPath)).url).origin;
  const client = new Client({ name: 'synthetic-ai-policy', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp/student', origin), {
    requestInit: { headers: { Authorization: `Bearer ${credential.token}` } },
  }));
  t.after(() => client.close());
  const claim = taskId => client.callTool({ name: 'claim_ai_task', arguments: { taskId } });
  const detail = id => '/api/student/ai/tasks/' + id;

  assert.deepEqual((await status()).resolution, closed.resolution);
  await errorCode(await learner.raw('/api/student/ai/tasks', 'POST', newTask()), 403, 'AI_POLICY_DISABLED');
  assert.deepEqual(await setOverride('inherit'), inherited);
  const projected = await status();
  assert.deepEqual(projected.resolution, inherited.resolution);
  assert.equal(JSON.stringify(projected).includes(marker), false);

  const task = await learner.data('/api/student/ai/tasks', 'POST', newTask());
  assert.equal(task.modeAtSend, 'guided_only');
  await setOverride('post_submit_only');
  assert.equal((await claim(task.id)).isError, true);
  await setOverride('inherit');
  const allowed = await claim(task.id);
  assert.notEqual(allowed.isError, true);
  const snapshot = allowed.structuredContent.context;
  assert.equal(snapshot.referenceAnswerMd, null);
  assert.match(snapshot.promptSnapshotMd, new RegExp(marker));
  assert.match(snapshot.promptSnapshotMd, /不可直接给出最终答案/);
  const reply = '合成回信内容';
  const submitReply = () => client.callTool({
    name: 'submit_ai_reply',
    arguments: { taskId: task.id, leaseToken: allowed.structuredContent.lease.leaseToken, replyMarkdown: reply },
  });
  await setOverride('post_submit_only');
  assert.equal((await submitReply()).isError, true);
  await setOverride('inherit');
  assert.notEqual((await submitReply()).isError, true);
  assert.equal(aiTaskDetailDataSchema.parse(await learner.data(detail(task.id))).messages.at(-1).contentMd, reply);
  const rawTranscript = `/api/v3/cognitive/chats/ai_task_${task.id}`;
  const raw = await learner.raw(rawTranscript);
  assert.equal(raw.status, 404);
  assert.equal((await raw.text()).includes(marker), false);

  await setOverride('post_submit_only');
  await errorCode(await learner.raw(detail(task.id)), 403, 'AI_POLICY_DISABLED');
  await errorCode(await learner.raw(detail(task.id) + '/opened', 'POST', {}), 403, 'AI_POLICY_DISABLED');
  const syntheticAnswer = {
    kind: 'submit_delivery', operationId: randomUUID(), runId, nodeId: node.nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: 'A' } }],
  };
  await learner.data(`/api/kernel/runs/${runId}/commands`, 'POST', syntheticAnswer);
  await learner.data(`/api/student/assignments/${assignment.id}/submit`, 'POST', { runId });
  assert.deepEqual((await status()).resolution, { usable: true, mode: 'open_study', reason: 'completed' });
  assert.equal(aiTaskDetailDataSchema.parse(await learner.data(detail(task.id))).messages.at(-1).contentMd, reply);
  assert.deepEqual(await getOverride(peer), inherited);
  if (chromium) {
    await set({ defaultMode: 'open_study' });
    await setOverride('inherit');
    const paths = await runBrowser('policy', teacher, { studentId: learner.id });
    assert.equal(paths.settingsWrites, 2);
    assert.equal(paths.overrideWrites, 2);
  }
});

test('#241 real loopback diagnostics isolate keys, normalize output and never save a draft', async t => {
  let providerMode = 'online';
  const seen = [];
  const sensitiveKey = `synthetic-${randomUUID()}`;
  const draftKey = `synthetic-draft-${randomUUID()}`;
  const mock = createServer(async (req, res) => {
    const body = Buffer.concat(await Array.fromAsync(req)).toString();
    seen.push({ path: req.url, method: req.method, auth: req.headers.authorization, body });
    if (providerMode === 'offline') return req.socket.destroy();
    if (providerMode === 'redirect') {
      res.writeHead(302, { location: '/credential-capture' });
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/v1/models') {
      const data = [{ id: 'audit-model', secret: sensitiveKey }, { id: '' }, { id: 'audit-model' }];
      if (req.headers.authorization === 'Bearer abc') data.push({ id: 'echo-abc-model' });
      return res.end(JSON.stringify({ data }));
    }
    res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }], opaque: sensitiveKey }));
  }).listen(0, '127.0.0.1');
  await once(mock, 'listening');
  t.after(() => new Promise(resolve => mock.close(resolve)));
  const previous = { node: process.env.NODE_OPTIONS, mock: process.env.OWNCLASS_TEST_AI_MOCK };
  process.env.NODE_OPTIONS = `${previous.node ?? ''} --import=${transport}`.trim();
  process.env.OWNCLASS_TEST_AI_MOCK = `http://127.0.0.1:${mock.address().port}`;
  t.after(() => {
    if (previous.node === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous.node;
    if (previous.mock === undefined) delete process.env.OWNCLASS_TEST_AI_MOCK;
    else process.env.OWNCLASS_TEST_AI_MOCK = previous.mock;
  });

  const app = await loopback(t);
  const owner = await app.student(app.admin);
  const peer = await app.student(app.admin);
  const baseUrl = 'https://example.invalid/v1';
  const { connection } = aiConnectionCreateDataSchema.parse(await owner.data(connectionPath, 'POST', {
    channel: 'inapp', baseUrl, model: 'original-model', apiKey: sensitiveKey,
  }));
  const { connection: other } = aiConnectionCreateDataSchema.parse(await peer.data(connectionPath, 'POST', {
    channel: 'inapp', baseUrl, model: 'foreign-model', apiKey: `synthetic-${randomUUID()}`,
  }));
  const list = async session => aiConnectionListDataSchema.parse(await session.data(connectionPath)).connections;
  const at = connectionPath + '/' + connection.id;
  const diagnostic = async (path, schema, body) => {
    const response = await owner.raw(path, 'POST', body);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control') ?? '', /no-store/);
    const text = await response.text();
    for (const key of [sensitiveKey, draftKey]) assert.equal(text.includes(key), false);
    return schema.parse(JSON.parse(text).data);
  };
  const savedTest = () => diagnostic(at + '/test', aiConnectionTestDataSchema);

  await errorCode(await peer.raw(at + '/test', 'POST'), 404, 'NOT_FOUND');
  await errorCode(await owner.raw(connectionPath + '/models', 'POST', { baseUrl, connectionId: other.id, apiKey: draftKey }), 404, 'NOT_FOUND');
  await errorCode(await owner.raw(connectionPath + '/models', 'POST', { baseUrl: baseUrl + '/changed', connectionId: connection.id }), 400, 'AI_CONNECTION_INVALID');
  await errorCode(await owner.raw(at, 'PATCH', { channel: 'inapp', baseUrl: baseUrl + '/changed' }), 400, 'AI_CONNECTION_INVALID');
  await errorCode(await owner.raw(connectionPath + '/probe', 'POST', { baseUrl: 'https://127.0.0.1/v1', model: 'fake', apiKey: draftKey }), 400, 'AI_CONNECTION_INVALID');
  assert.equal(seen.length, 0);

  providerMode = 'offline';
  const failed = await savedTest();
  assert.equal(failed.verifyStatus, 'failed');
  assert.equal(failed.verifiedAt, null);
  assert.ok(failed.message);
  assert.equal((await list(peer))[0].verifyStatus, 'unverified');
  assert.equal((await list(owner))[0].verifyStatus, 'failed');
  assert.notEqual(await app.restart(), app.pid);
  assert.equal((await list(owner))[0].verifyStatus, 'failed');

  providerMode = 'online';
  const good = await savedTest();
  assert.equal(good.verifyStatus, 'verified');
  assert.ok(Number.isFinite(Date.parse(good.verifiedAt)));
  assert.ok(good.message);
  const before = await list(owner);
  const result = await diagnostic(connectionPath + '/models', aiConnectionModelsDataSchema, { baseUrl, connectionId: connection.id });
  assert.deepEqual(result.models, ['audit-model']);
  const draft = { baseUrl, connectionId: connection.id, model: result.models[0], apiKey: draftKey };
  const draftTest = body => diagnostic(connectionPath + '/probe', aiConnectionProbeDataSchema, body);
  const verified = await draftTest(draft);
  assert.equal(verified.verifyStatus, 'verified');
  assert.ok(verified.durationMs >= 0);
  providerMode = 'offline';
  assert.equal((await draftTest(draft)).verifyStatus, 'failed');
  providerMode = 'redirect';
  assert.equal((await draftTest(draft)).verifyStatus, 'failed');
  assert.ok(seen.every(call => call.path !== '/credential-capture'));
  const requestsBeforeDns = seen.length;
  assert.equal((await draftTest({ baseUrl: 'https://private-dns.invalid/v1', apiKey: draftKey, model: 'audit-model' })).verifyStatus, 'failed');
  assert.equal(seen.length, requestsBeforeDns);
  assert.deepEqual(await list(owner), before);
  assert.notEqual(await app.restart(), app.pid);
  assert.deepEqual(await list(owner), before);

  for (const call of seen) {
    if (call.path === '/v1/models') {
      assert.equal(call.method, 'GET');
      assert.equal(call.auth, `Bearer ${sensitiveKey}`);
      assert.equal(call.body, '');
    } else {
      assert.equal(call.path, '/v1/chat/completions');
      assert.equal(call.method, 'POST');
      const input = JSON.parse(call.body);
      assert.deepEqual(Object.keys(input).sort(), ['max_tokens', 'messages', 'model', 'stream']);
      assert.deepEqual(input.messages, [{ role: 'user', content: 'Reply with OK.' }]);
      assert.equal(call.auth, `Bearer ${input.model === 'original-model' ? sensitiveKey : draftKey}`);
    }
  }
  providerMode = 'online';
  const shortKeyModels = await diagnostic(connectionPath + '/models', aiConnectionModelsDataSchema, { baseUrl, apiKey: 'abc' });
  assert.deepEqual(shortKeyModels.models, ['audit-model']);
  if (chromium) {
    const paths = await runBrowser('diagnostics', owner, { connectionId: connection.id });
    assert.deepEqual(paths, { savedTests: 1, modelLists: 1, draftTests: 1, saves: 0 });
    assert.equal((await list(owner))[0].model, 'original-model');
  }
});
