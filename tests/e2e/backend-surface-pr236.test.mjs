import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { listDirectives } from '@tutor/contract';
import { LINT_RULES, renderPromptTemplateMarkdown, renderSpecMarkdown } from '@tutor/md-dsl';

const specRoot = '/api/public/spec/';
const serverEntry = fileURLToPath(new URL('../../apps/server/dist/start.js', import.meta.url));
const official = filename => readFile(new URL(`../../docs/dsl/${filename}`, import.meta.url), 'utf8');

async function startProduct(dataDir, secret) {
  const child = spawn(process.execPath, [serverEntry], {
    cwd: dataDir,
    env: { ...process.env, NODE_ENV: 'production', OWNCLASS_DATA_DIR: dataDir, OWNCLASS_SECRET_KEY: secret,
      OWNCLASS_ADMIN_IDS: '', HOST: '127.0.0.1', PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const exited = once(child, 'exit');
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.send({ type: 'ownclass.shutdown' });
    assert.deepEqual(await exited, [0, null]);
  }
  let stdout = '', stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const listening = new Promise(resolve => child.stdout.on('data', chunk => {
    stdout += chunk;
    const match = stdout.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
    if (match) resolve(match[1]);
  }));
  try {
    const origin = await Promise.race([listening, exited, delay(10_000, null, { ref: false })]);
    assert.equal(typeof origin, 'string', `Production server did not listen: ${stderr}`);
    return { origin, pid: child.pid, stop };
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited.catch(() => {});
    throw error;
  }
}

async function post(origin, path, body, session = {}) {
  const response = await fetch(origin + path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...session }, body: JSON.stringify(body),
  });
  const result = await response.json();
  assert.equal(result.ok, true, `POST ${path} returned ${response.status}`);
  assert(response.ok);
  return { data: result.data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}

async function mcp(origin, endpoint, token, read) {
  const client = new Client({ name: 'spec-delivery-acceptance', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint, origin), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  try { await read(client); } finally { await client.close(); }
}

test('#236 production DSL delivery from the generator, MCP and public spec HTTP boundary', { timeout: 100_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ownclass-pr236-'));
  const secret = randomUUID() + randomUUID();
  let app;
  t.after(async () => {
    try { await app?.stop(); } finally { await rm(dir, { recursive: true, force: true }); }
  });
  app = await startProduct(dir, secret);
  const teacher = { loginName: 'spec_fixture_teacher', password: randomUUID() };
  await post(app.origin, '/api/public/teacher/setup', { loginName: 'spec_fixture_admin', password: randomUUID() });
  const account = await post(app.origin, '/api/public/teacher/register', teacher);
  assert.equal(account.data.isAdmin, false);
  assert(account.cookie);
  const teacherSession = { cookie: account.cookie, 'x-portal': 'teacher' };
  const { data: { token } } = await post(app.origin, '/api/teacher/api-token', {}, teacherSession);

  const directives = listDirectives();
  const documents = {
    'rules.md': renderSpecMarkdown({ directives, rules: LINT_RULES }),
    'example.md': await official('完整样例.md'),
    'prompt.md': renderPromptTemplateMarkdown(directives),
  };
  assert.equal(documents['rules.md'], (await official('规范.md')).replaceAll('\r\n', '\n'));
  assert.equal(documents['prompt.md'], (await official('提示词模板.md')).replaceAll('\r\n', '\n'));

  const compare = async origin => {
    await mcp(origin, '/mcp', token, async client => {
      for (const [file, expected] of Object.entries(documents)) {
        assert(expected.trim());
        const web = await fetch(origin + specRoot + file);
        assert.equal(web.status, 200, file);
        assert.match(web.headers.get('content-type'), /^text\/markdown;\s*charset=utf-8$/i, file);
        assert.equal(await web.text(), expected, file);
        const tool = await client.callTool({ name: 'get_dsl_spec', arguments: { file } });
        assert(!tool.isError, file);
        assert.deepEqual(tool.structuredContent, { file, content: expected }, file);
      }
    });
  };
  await t.test('anonymous HTTP and teacher MCP match the three official texts before and after process restart', async () => {
    await compare(app.origin);
    const pid = app.pid;
    await app.stop();
    app = await startProduct(dir, secret);
    assert.notEqual(app.pid, pid);
    await compare(app.origin);
  });

  await t.test('unknown documents fail and the ordinary student MCP authoring boundary holds', async () => {
    const unknown = await fetch(app.origin + specRoot + 'unknown.md', { headers: { accept: 'text/html' } });
    assert.equal(unknown.status, 404);
    assert.equal((await unknown.json()).error, 'NOT_FOUND');
    const { data: student } = await post(app.origin, '/api/teacher/students', { displayName: '验收学生' }, teacherSession);
    const studentLoginRes = await fetch(app.origin + '/api/public/s/' + encodeURIComponent(student.linkToken));
    assert.equal(studentLoginRes.status, 200);
    const studentLogin = { cookie: studentLoginRes.headers.get('set-cookie')?.split(';')[0] };
    const { data: studentConnection } = await post(app.origin, '/api/student/ai/connections',
      { channel: 'mcp' }, { cookie: studentLogin.cookie, 'x-portal': 'student' });
    await mcp(app.origin, '/mcp/student', studentConnection.credential.token, async client => {
      const { tools } = await client.listTools();
      assert(tools.some(tool => tool.name === 'describe_capabilities'));
      assert(!tools.some(tool => tool.name === 'get_dsl_spec'));
    });
  });

  await t.test('public spec endpoints serve credential-free markdown and never fall back to HTML on browser accept headers', async () => {
    for (const [file, expected] of Object.entries(documents)) {
      const res = await fetch(app.origin + specRoot + file, { headers: { accept: 'text/html,text/markdown,*/*' } });
      assert.equal(res.status, 200);
      assert.doesNotMatch(res.headers.get('content-type') ?? '', /text\/html/i);
      assert.equal(await res.text(), expected);
    }
    for (const bad of ['index.html', 'missing.md']) {
      const res = await fetch(app.origin + specRoot + bad, { headers: { accept: 'text/html' } });
      assert.equal(res.status, 404);
      assert.doesNotMatch(res.headers.get('content-type') ?? '', /text\/html/i);
      assert.equal((await res.json()).error, 'NOT_FOUND');
    }
  });
});
