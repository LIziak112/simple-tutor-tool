import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createV3TestServer } from '../../harness/in-process-v3-server.mjs';

export async function loopback(t, { listen = false } = {}) {
  const srv = createV3TestServer({
    prefix: 'ownclass-pr229-b-',
    secretKey: randomUUID() + randomUUID(),
    initialTime: new Date().toISOString(),
    listen,
  });
  const mcpClients = [];
  t.after(async () => {
    for (const c of mcpClients) {
      try { await c.close(); } catch { /* ignore */ }
    }
    await srv.dispose();
  });

  function session(role, cookie = '') {
    const raw = async (route, method = 'GET', body) =>
      srv.fetch(srv.origin() + route, {
        headers: { 'x-portal': role, 'content-type': 'application/json', connection: 'close', cookie },
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }).catch((cause) => {
        throw new Error(`Fixture HTTP ${method} ${route.split('?')[0]}`, { cause });
      });
    async function data(...args) {
      const response = await raw(...args);
      const json = await response.json();
      assert(response.ok && json.ok, `${args[1] ?? 'GET'} ${args[0]} ${response.status} ${json.error ?? ''}: ${json.message ?? ''}`);
      return json.data ?? json.value;
    }
    return { raw, data, cookie };
  }

  const cookie = (response) => response.headers.getSetCookie().map((part) => part.split(';')[0]).join('; ');
  const pid = await srv.restart();
  const publicApi = session('public');
  const setup = await publicApi.raw('/api/public/teacher/setup', 'POST', { loginName: 'b_setup_teacher', password: randomUUID() });
  assert.equal(setup.status, 201);
  const admin = session('teacher', cookie(setup));

  async function teacher(loginName) {
    const result = await publicApi.raw('/api/auth/register-teacher', 'POST', {
      username: loginName,
      password: randomUUID(),
      displayName: loginName,
    });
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
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', srv.origin()), {
        fetch: srv.fetch,
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    mcpClients.push(client);
    return client;
  }

  return {
    admin,
    pid,
    restart: () => srv.restart(),
    tick: (seconds = 1) => srv.tick(seconds),
    teacher,
    personal,
    student,
    mcp,
    session,
    fetch: srv.fetch,
    origin: () => srv.origin(),
  };
}

export function practice(unit, ...stems) {
  return `---\nkind: practice\nunit: ${unit}\n---\n\n${stems.map((stem, i) => question(`${unit}_${i + 1}`, stem)).join('\n\n')}\n`;
}
export const question = (id, stem) =>
  `::::question{id=${id} type=choice difficulty=1}\n${stem}\n- [x] 甲\n- [ ] 乙\n::::`;
export const lecture = (title, body) => `---\nkind: lecture\n---\n\n# ${title}\n\n${body}\n`;
export const upload = (teacher, markdown, folderId) => teacher.data('/api/teacher/import/commit', 'POST', { markdown, folderId });
export const items = (teacher, courseId, list) => teacher.data(`/api/teacher/courses/${courseId}/items`, 'POST', { items: list, visible: true });
