import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const worker = fileURLToPath(new URL('./pr228-analytics-server.mjs', import.meta.url));
const browserScript = fileURLToPath(new URL('../../../e2e/pr229_b_consumers.py', import.meta.url));
const webRoot = fileURLToPath(new URL('../../../apps/web/dist', import.meta.url));
export const chromium = process.env.OWNCLASS_PR229_CHROMIUM;

export async function loopback(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ownclass-pr229-b-'));
  const secret = randomUUID() + randomUUID();
  let child, origin, time = Date.now();
  async function stop() {
    if (!child || child.exitCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    assert.deepEqual(await exited, [0, null]);
  }
  t.after(async () => {
    try { await stop(); } finally { await rm(dir, { recursive: true, force: true }); }
  });
  async function restart() {
    await stop();
    child = fork(worker, {
      env: { ...process.env, OWNCLASS_DATA_DIR: dir, OWNCLASS_SECRET_KEY: secret, OWNCLASS_TEST_TIME: new Date(time).toISOString(),
        ...(chromium ? { OWNCLASS_TEST_WEB_ROOT: webRoot } : {}) },
    });
    const [{ port }] = await Promise.race([
      once(child, 'message'), once(child, 'exit').then(([code]) => { throw new Error('Fixture server exited: ' + code); }),
    ]);
    origin = 'http://127.0.0.1:' + port;
    return child.pid;
  }
  async function tick(seconds = 1) {
    time += seconds * 1000;
    const received = once(child, 'message');
    child.send({ time: new Date(time).toISOString() });
    await received;
  }
  function session(role, cookie = '') {
    const raw = async (route, method = 'GET', body) => fetch(origin + route, {
      headers: { 'x-portal': role, 'content-type': 'application/json', connection: 'close', cookie }, method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).catch(cause => { throw new Error(`Fixture HTTP ${method} ${route.split('?')[0]}`, { cause }); });
    async function data(...args) {
      const response = await raw(...args);
      const json = await response.json();
      assert(response.ok && json.ok, `${args[1] ?? 'GET'} ${args[0]} ${response.status} ${json.error ?? ''}: ${json.message ?? ''}`);
      return json.data ?? json.value;
    }
    return { raw, data, cookie };
  }
  const cookie = response => response.headers.getSetCookie().map(part => part.split(';')[0]).join('; ');
  const pid = await restart();
  const publicApi = session('public');
  const setup = await publicApi.raw('/api/public/teacher/setup', 'POST', { loginName: 'b_setup_teacher', password: randomUUID() });
  assert.equal(setup.status, 201);
  const admin = session('teacher', cookie(setup));
  async function teacher(loginName) {
    const result = await publicApi.raw('/api/auth/register-teacher', 'POST', { username: loginName, password: randomUUID(), displayName: loginName });
    assert.equal(result.status, 201, await result.clone().text());
    return session('teacher', cookie(result));
  }
  async function personal(loginName, inviteCode) {
    const password = randomUUID();
    const registered = await publicApi.raw('/api/public/personal/register', 'POST', { loginName, password, inviteCode });
    assert.equal(registered.status, 201);
    const pair = (await registered.json()).data;
    const signedIn = await publicApi.raw('/api/public/personal/login', 'POST', { loginName, password });
    assert.equal(signedIn.status, 200);
    assert.deepEqual((await signedIn.json()).data, pair);
    const cookies = cookie(signedIn);
    return { pair, loginName, password, teacher: session('teacher', cookies), student: session('student', cookies) };
  }
  async function student(owner) {
    const created = await owner.data('/api/teacher/students', 'POST', { displayName: '合成学生' });
    const login = await publicApi.raw('/api/auth/student-link-login', 'POST', { loginToken: created.linkToken });
    assert.equal(login.status, 200);
    return { id: created.student.id, ...session('student', cookie(login)) };
  }
  async function mcp(owner) {
    const { token } = await owner.data('/api/teacher/api-token', 'POST', {});
    const client = new Client({ name: 'library-acceptance', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
    return client;
  }
  function browser(args) {
    return JSON.parse(execFileSync('python3', [browserScript], {
      input: JSON.stringify({ ...args, chromium, origin }), encoding: 'utf8', timeout: 75_000,
    }));
  }
  return { admin, pid, restart, tick, teacher, personal, student, mcp, browser };
}

export function practice(unit, ...stems) {
  return `---\nkind: practice\nunit: ${unit}\n---\n\n${stems.map((stem, i) => question(`${unit}_${i + 1}`, stem)).join('\n\n')}\n`;
}
export const question = (id, stem) =>
  `::::question{id=${id} type=choice difficulty=1}\n${stem}\n- [x] 甲\n- [ ] 乙\n::::`;
export const lecture = (title, body) => `---\nkind: lecture\n---\n\n# ${title}\n\n${body}\n`;
export const upload = (teacher, markdown, folderId) => teacher.data('/api/teacher/import/commit', 'POST', { markdown, folderId });
export const items = (teacher, courseId, list) => teacher.data(`/api/teacher/courses/${courseId}/items`, 'POST', { items: list, visible: true });
