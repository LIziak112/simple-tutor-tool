import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { stopIpcServer } from './fixtures/stop-ipc-server.mjs';
import { browserEnabled, checkMemoSourceInBrowser } from './wave3-memo-browser.mjs';

const childCode = `
import path from 'node:path';
import { createServer } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { createOwnClassV3Server } from './apps/server/dist/v3-app.js';
const data = process.env.OWNCLASS_DATA_DIR;
const nowIso = () => '2026-12-01T08:10:00.000Z';
const server = createOwnClassV3Server({
  databasePath: path.join(data, 'ownclass.db'), blobDir: path.join(data, 'blobs'), backupDir: path.join(data, 'backups'),
  sharedDir: path.join(data, 'shared'), webRoot: process.env.W3_MEMO_BROWSER === '1' ? path.resolve('apps/web/dist') : undefined, clock: { nowIso, monotonicMs: () => Date.parse(nowIso()) },
});
const listener = createServer(getRequestListener(server.app.fetch));
listener.listen(0, '127.0.0.1', () => process.stdout.write(String(listener.address().port) + '\\n'));
process.on('message', message => {
  if (message?.type !== 'ownclass.shutdown') return;
  listener.close(error => { server.close(); process.exit(error ? 1 : 0); });
  listener.closeIdleConnections();
});
`;

test('W3-209 source-coordinate uses the exact third frozen question on a native course attempt', async t => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ownclass-w3-native-source-'));
  const env = { ...process.env, OWNCLASS_DATA_DIR: data, OWNCLASS_SECRET_KEY: randomUUID() + randomUUID() };
  let proc;
  let base;
  const cookies = new Map();
  t.after(async () => {
    try { await stopIpcServer(proc); }
    finally { fs.rmSync(data, { recursive: true, force: true }); }
  });
  async function restart() {
    await stopIpcServer(proc);
    proc = spawn(process.execPath, ['--input-type=module', '-e', childCode], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    const [port] = await Promise.race([once(proc.stdout, 'data'), once(proc, 'exit')]);
    assert.match(String(port).trim(), /^\d+$/);
    base = 'http://127.0.0.1:' + String(port).trim();
  }
  await restart();
  async function http(role, url, data, { method = data === undefined ? 'GET' : 'POST', status, login = false } = {}) {
    const response = await fetch(base + url, { method, headers: { 'content-type': 'application/json',
      'x-portal': role === 'teacher' ? 'teacher' : 'student', cookie: cookies.get(role) ?? '' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    const body = await response.json();
    if (status) assert.equal(response.status, status, url + ' ' + JSON.stringify(body));
    else assert.ok(response.ok, url + ' ' + JSON.stringify(body));
    if (login) {
      const cookie = response.headers.get('set-cookie')?.split(';')[0];
      assert.ok(cookie);
      cookies.set(role, cookie);
    }
    return body.data ?? body.value ?? body;
  }
  const teacher = (...args) => http('teacher', ...args);
  const student = (...args) => http('student', ...args);
  await teacher('/api/public/teacher/setup', { loginName: 'w3_source_teacher', password: 'Wave3-synthetic-' + randomUUID() }, { login: true });
  const learner = await teacher('/api/teacher/students', { displayName: '来源验收学生' });
  await student('/api/auth/student-link-login', { loginToken: learner.linkToken }, { login: true });
  const other = await teacher('/api/teacher/students', { displayName: '来源反例学生' });
  await http('other', '/api/auth/student-link-login', { loginToken: other.linkToken }, { login: true });
  const markdown = ['---', 'kind: practice', 'unit: source_control', '---', '',
    ...[1, 2, 3].map(n => `::::question{id=source_${n} type=choice difficulty=1}\n第 ${n} 题\n- [x] 甲\n- [ ] 乙\n::::`)].join('\n');
  const { unitId } = await teacher('/api/teacher/import/commit', { markdown });
  const course = await teacher('/api/teacher/courses', { name: '来源课程' });
  const catalog = `/api/teacher/courses/${course.id}`;
  await teacher(catalog + '/members', { studentIds: [learner.student.id] });
  await teacher(catalog + '/items', { items: [{ kind: 'unit', refId: unitId }], visible: true });
  const unit = `/api/student/courses/${course.id}/units/${unitId}`;
  const { runId } = await student(unit + '/attempt', {});
  const boot = await student(`/api/kernel/runs/${runId}/bootstrap`);
  for (const n of boot.spec.nodes) {
    await student(`/api/kernel/runs/${runId}/commands`, { kind: 'submit_delivery', operationId: randomUUID(),
      runId, nodeId: n.nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: n.slots[0].slotId, payload: { kind: 'scalar', value: 'A' } }] });
  }
  await student(unit + '/submit', { runId });
  const draftCourse = await teacher('/api/teacher/courses', { name: '授权撤回对照课程' });
  const draftCatalog = '/api/teacher/courses/' + draftCourse.id;
  await teacher(draftCatalog + '/members', { studentIds: [learner.student.id] });
  await teacher(draftCatalog + '/items', { items: [{ kind: 'unit', refId: unitId }], visible: true });
  const { runId: draftRunId } = await student('/api/student/courses/' + draftCourse.id + '/units/' + unitId + '/attempt', {});
  assert.notEqual(draftRunId, runId);
  const record = (await student('/api/student/records')).records.find(r => r.runId === runId);
  assert.ok(record.attemptId && record.attemptId !== runId);
  const detail = await teacher('/api/teacher/attempts/' + record.attemptId);
  const [first, , third] = detail.questions;
  assert.deepEqual([first.no, third.no], [1, 3]);
  const resolveUrl = '/api/student/learning-context/resolve';
  const request = question => ({ kind: 'question', attemptId: record.attemptId, questionId: question.questionId, surface: 'result' });
  const verify = async () => {
    for (const question of [first, third]) {
      const resolved = await student(resolveUrl, request(question));
      assert.deepEqual([resolved.session.questionNo, resolved.session.questionCount, resolved.content.courseId], [question.no, 3, course.id]);
      assert.equal(resolved.content.unitId, unitId);
      assert.equal(resolved.session.attemptId, record.attemptId);
      assert.equal(resolved.session.questionRevisionId, question.publicQuestion.questionRevisionId);
      assert.equal(resolved.content.questionId, question.publicQuestion.id);
    }
  };
  await verify();
  const draft = (await student('/api/student/records')).records.find(r => r.runId === draftRunId);
  const draftContext = await student(resolveUrl, { ...request(third), attemptId: draft.attemptId, questionId: third.publicQuestion.id });
  const draftInput = { clientId: randomUUID(), text: '撤回后保留原生随笔', context: draftContext,
    anchor: { kind: 'question', attemptId: draft.attemptId, questionId: third.publicQuestion.id, label: '未交卷第三题' } };
  const draftMemo = await student('/api/student/memos', draftInput, { status: 201 });
  const context = await student(resolveUrl, request(third));
  const memo = await student('/api/student/memos', { clientId: randomUUID(), text: '第三题随笔', context,
    anchor: { kind: 'question', attemptId: record.attemptId, questionId: third.questionId, label: '第三题' } }, { status: 201 });
  const noAnchor = await student('/api/student/memos', { clientId: randomUUID(), text: '无来源随笔' }, { status: 201 });
  await restart();
  await verify();
  const sourcePath = id => `/api/student/memos/${id}/source-target`;
  assert.deepEqual(await student(sourcePath(memo.id)),
    { kind: 'attempt', attemptId: record.attemptId, questionId: third.publicQuestion.id, replaced: false });
  assert.deepEqual(await student(sourcePath(noAnchor.id)), { kind: 'unavailable' });
  const denied = await http('other', resolveUrl, request(third), { status: 404 });
  assert.equal(JSON.stringify(denied).includes(third.questionId), false);
  await http('other', sourcePath(memo.id), undefined, { status: 404 });
  await student(resolveUrl, { ...request(third), expectedQuestionRevisionId: first.publicQuestion.questionRevisionId }, { status: 409 });
  const original = await student(`/api/student/memos/${memo.id}/source-question`);
  assert.deepEqual([original.questionNo, original.questionCount, original.question.questionRevisionId],
    [3, 3, third.publicQuestion.questionRevisionId]);
  assert.equal(original.attemptPath, `/s/attempts/${record.attemptId}`);
  const readList = async () => (await student('/api/student/memos')).memos;
  assert.equal((await readList()).find(m => m.id === draftMemo.id).context.session.questionRevisionId, draftContext.session.questionRevisionId);
  assert.equal((await student(sourcePath(draftMemo.id))).attemptId, draft.attemptId);
  await teacher(draftCatalog + '/members', { studentIds: [learner.student.id] }, { method: 'DELETE' });
  await restart();
  const visible = await readList();
  assert.deepEqual(visible.find(m => m.id === memo.id).context.session, context.session);
  assert.deepEqual(visible.find(m => m.id === noAnchor.id).anchor, { kind: 'none' });
  assert.equal(visible.find(m => m.id === noAnchor.id).sourceUnavailable, undefined);
  const deniedDraft = visible.find(m => m.id === draftMemo.id);
  assert.deepEqual([deniedDraft.text, deniedDraft.anchor, deniedDraft.context, deniedDraft.sourceUnavailable],
    [draftInput.text, { kind: 'none' }, null, true]);
  assert.deepEqual(await student(sourcePath(draftMemo.id)), { kind: 'unavailable' });
  assert.deepEqual(await student('/api/student/memos/' + draftMemo.id + '/source-question'), { kind: 'unavailable' });
  assert.equal((await student('/api/student/memos', draftInput, { status: 200 })).sourceUnavailable, true);
  assert.deepEqual((await http('other', '/api/student/memos')).memos, []);
  if (browserEnabled) checkMemoSourceInBrowser({
    id: 'W3-210-BROWSER-NATIVE', origin: base, token: learner.linkToken,
    memo: '第三题随笔', position: '第 3 题 / 共 3 题', stem: third.publicQuestion.stemMd.trim(), attemptId: record.attemptId,
    unavailableMemo: draftInput.text, unanchoredMemo: '无来源随笔',
  });
  await teacher(draftCatalog + '/members', { studentIds: [learner.student.id] });
  await restart();
  const restored = (await readList()).find(m => m.id === draftMemo.id);
  assert.deepEqual(restored.anchor, draftInput.anchor);
  assert.deepEqual(restored.context.session, draftContext.session);
  assert.equal((await student(sourcePath(draftMemo.id))).attemptId, draft.attemptId);
});
