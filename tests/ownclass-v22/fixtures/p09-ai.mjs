import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { openClass, space, teacher } from './p05-service-bench.mjs';
import { author, begin, instant, kernel } from './p09-exam.mjs';

export const secret = '手批参照甲仅教师可见';
export const questions = [
  { type: 'choice', stemMd: '哪项是正确的等式？', options: ['一', '二'], answers: { kind: 'choice', index: 1 } },
  { type: 'response', stemMd: '请解释理由。', answers: { kind: 'response', referenceMd: secret } },
];

export async function aiClass(t) {
  t.mock.timers.enable({ apis: ['Date'], now: instant });
  const base = await openClass({ students: [] });
  t.after(() => base.close());
  const account = { id: 'teacher_ai', space, password: randomUUID(), credential: randomUUID() };
  await base.svc.enroll(account.id, space, 'teacher', account.password, account.credential);
  const headers = new Map();
  async function login(key, path, body) {
    const response = await fetch(base.svc.url + path, {
      method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    const actor = await response.json();
    assert.equal(actor.space, space);
    assert.equal(actor.id, key === teacher ? account.id : key);
    const cookie = response.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie);
    headers.set(key, { cookie, 'x-portal': key === teacher ? 'teacher' : 'student', 'content-type': 'application/json' });
  }

  async function raw(id, path, body) {
    assert.ok(headers.has(id));
    const response = await fetch(base.svc.url + path, {
      method: body === undefined ? 'GET' : 'POST', headers: headers.get(id),
      redirect: 'error', body: JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok && !response.headers.get('content-type')?.includes('json')) {
      return { status: response.status, data: text };
    }
    return { status: response.status, data: text ? JSON.parse(text) : null };
  }

  async function request(id, path, body, expected = 200) {
    const result = await raw(id, path, body);
    assert.equal(result.status, expected, path + ' ' + (body?.op ?? '') + ' 实际响应 ' + result.status);
    return result;
  }

  const loginTeacher = () => login(teacher, '/session', account);
  await loginTeacher();
  const students = [];
  for (const [displayName, loginName] of [['同学甲', 'ai_a'], ['同学乙', 'ai_b']]) {
    const { data } = await request(teacher, '/portal/mutate', { op: 'teacher.createStudent', params: { displayName, loginName } });
    const { id, linkToken } = data.data.student;
    await login(id, '/space/session', { linkToken });
    students.push({ id, linkToken });
  }
  const [student, peer] = students.map(s => s.id);
  return {
    student, peer, request, raw,
    get db() { return base.db; },
    get service() { return base.svc; },
    access(run, asTeacher = false) {
      const actor = asTeacher ? { space, id: account.id, role: 'teacher' } : { space, id: run.studentId, role: 'student' };
      return base.svc.core.runAccess(actor, run.runId);
    },
    async restart() {
      headers.clear();
      await base.restart();
      await loginTeacher();
      for (const { id, linkToken } of students) await login(id, '/space/session', { linkToken });
    },
  };
}

export async function paper(room, name, { assistance = 'open', id = room.student, deadlineMs = null, start = true } = {}) {
  const policy = { disclosure: 'on_cohort_release', ...(assistance ? { aiAssistance: assistance } : {}) };
  const [run] = await author(room, name, {
    questions, type: 'lecture', kinds: ['auto', 'manual'], policy, students: [id], deadlineMs,
  });
  if (!start) return run;
  const { attemptId } = await begin(room, run);
  const boot = await kernel(room, run, 'bootstrap', id);
  const { id: questionId, stemMd } = boot.publicItems[0].publicPayload;
  assert.equal(stemMd, questions[0].stemMd);
  assert.ok(questionId);
  return { ...run, attemptId, questionId };
}

export async function policy(room, run, source, mode) {
  const subject = source === 'assignment' ? { type: source, id: run.cohortId } : { type: source, id: run.studentId };
  const settings = source === 'teacher';
  const write = settings ? { op: 'teacher.saveAiSettings', params: { defaultMode: mode } }
    : { op: 'teacher.putAiPolicyOverride', params: { subject, mode } };
  const read = settings ? { op: 'teacher.aiSettings', params: {} }
    : { op: 'teacher.aiPolicyOverride', params: { subject } };
  for (const [path, body] of [['/portal/mutate', write], ['/portal/query', read]]) {
    const { data } = await room.request(teacher, path, body);
    assert.equal(data.ok, true);
    assert.equal(settings ? data.data.defaultMode : data.data.mode, mode);
  }
}

export const api = '/api/student/ai';
export const channels = ['portal', 'rest'];
export const scope = ({ attemptId, questionId }) => ({ attemptId, questionId });
export const payload = run => ({
  ...scope(run), question: '怎样验证这一步？', channel: 'mcp', mutationId: randomUUID(),
  materials: { annotation: true, draft: true, formalInk: false },
});
export const review = (run, version) => ({
  attemptId: run.attemptId, expectedPreviewVersion: version, mutationId: randomUUID(),
  purpose: '请整理本次练习的思路。', channel: 'mcp',
});

export function call(room, channel, op, path, params, { mutate = false, id = room.student } = {}) {
  if (channel === 'portal') {
    return room.raw(id, mutate ? '/portal/mutate' : '/portal/query', { op: 'student.' + op, params });
  }
  const route = api + path + (!mutate && Object.keys(params).length ? '?' + new URLSearchParams(params) : '');
  return room.raw(id, route, mutate ? params : undefined);
}

export const status = (room, channel, run) => call(room, channel, 'aiStatus', '/status', scope(run));
export const create = (room, channel, input) => call(room, channel, 'createAiTask', '/tasks', input, { mutate: true });
export const preview = (room, channel, run) =>
  call(room, channel, 'aiAttemptReviewPreview', '/attempt-reviews/preview', { attemptId: run.attemptId });
export const createReview = (room, channel, input) =>
  call(room, channel, 'createAiAttemptReview', '/attempt-reviews', input, { mutate: true });

export function ok({ status, data }) {
  assert.equal(status, 200, '应允许请求，实际 ' + status + ' ' + JSON.stringify(data?.error));
  assert.equal(data.ok, true);
  return data.data;
}

export function saved(room) {
  return Object.fromEntries(['staging_proposals_v22', 'cognitive_records_v22', 'oc_runs', 'oc_pages', 'oc_commands', 'causal_events', 'oc_marks', 'entities', 'knowledge_edges']
    .map(table => [table, room.db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()]));
}

export function differences(room, before) {
  const after = saved(room);
  return Object.keys(before).filter(table => !isDeepStrictEqual(before[table], after[table]));
}

export const refused = response => [400, 403, 404, 409].includes(response.status);
export function denial(room, before, response) {
  return {
    status: refused(response) ? '拒绝' : response.status,
    writes: differences(room, before),
  };
}

export async function mustRefuse(room, action) {
  const before = saved(room);
  const response = await action();
  assert.deepEqual(denial(room, before, response), { status: '拒绝', writes: [] });
}

export async function withdraw(room, run) {
  const replacement = { ...questions[0], answers: { kind: 'choice', index: 0 } };
  const newDescriptor = { type: 'lecture', title: '测验', stemMd: '题干', questions: [replacement, questions[1]] };
  const { data } = await room.request(teacher, '/teacher/errata', {
    entityId: run.entityId, runs: [run.runId], slot: 0, nonce: 'withdraw', newDescriptor,
  });
  assert.equal(data.ok, true);
  assert.equal(room.access(run).phase, 'SUBMITTED_FROZEN');
}

export async function publishAgain(room, run) {
  await room.request(teacher, '/teacher/grade-and-release', {
    run: run.runId, nonce: 'corrected', grades: [{ slot: 0, bp: 0 }], release: true,
  });
  assert.equal(room.access(run).phase, 'RELEASED');
}
