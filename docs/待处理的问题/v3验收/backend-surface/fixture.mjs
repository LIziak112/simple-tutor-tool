import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createOwnClassV3Server } from '../../../../apps/server/dist/v3-app.js';

export const check = (id, expected, actual) => ({ id, pass: isDeepStrictEqual(expected, actual), expected, actual });
export const names = rows => [...rows].sort();
export function unitMarkdown(id, title, labels) {
  return ['---', 'kind: practice', `unit: ${id}`, `title: ${title}`, '---', '', ...labels.map((q, i) => `::::question{id=${id}_${i + 1} type=choice difficulty=1}\n${q}\n- [x] 甲\n- [ ] 乙\n::::\n`)].join('\n');
}
export const lectureMarkdown = title => `---\nkind: lecture\n---\n\n# ${title}\n\n## 合成小节\n\n普通讲义正文。\n`;

export async function isolated(work) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ownclass-surface-'));
  let now = '2026-11-18T01:00:00.000Z', server;
  process.env.OWNCLASS_SECRET_KEY = randomUUID() + randomUUID();
  const options = { databasePath: path.join(dir, 'db'), blobDir: path.join(dir, 'blobs'), backupDir: path.join(dir, 'backups'), sharedDir: path.join(dir, 'shared'), clock: { nowIso: () => now, monotonicMs: () => Date.parse(now) } };
  const open = () => { server = createOwnClassV3Server(options); };
  const tick = (seconds = 1) => { now = new Date(Date.parse(now) + seconds * 1000).toISOString(); return now; };
  const restart = () => { server.close(); server = undefined; open(); };
  try {
    open();
    const cookies = new Map();
    async function raw(role, route, method = 'GET', body, headers = {}) {
      assert(route.startsWith('/') && !route.startsWith('//'));
      return server.app.request('http://localhost' + route, { method, headers: { 'content-type': 'application/json', 'x-portal': role, cookie: cookies.get(role) ?? '', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    }
    async function data(role, route, method, body, headers) {
      const r = await raw(role, route, method, body, headers);
      assert(r.ok, `夹具前置步骤失败：${method ?? 'GET'} ${route.split('?')[0]} (${r.status})`);
      const j = await r.json(); assert.equal(j.ok, true); return Object.hasOwn(j, 'data') ? j.data : j.value;
    }
    async function login(role, route, body) {
      const r = await raw(role, route, 'POST', body); assert(r.ok, '合成账号登录失败：' + r.status);
      const cookie = r.headers.get('set-cookie')?.split(';')[0]; assert(cookie); cookies.set(role, cookie);
    }
    await login('teacher', '/api/public/teacher/setup', { loginName: 'surface_fixture', password: 'Audit-' + randomUUID() });
    const person = await data('teacher', '/api/teacher/students', 'POST', { displayName: '验收学生' });
    await login('student', '/api/auth/student-link-login', { loginToken: person.linkToken });
    const t = (...args) => data('teacher', ...args), s = (...args) => data('student', ...args);
    const status = async (role, ...args) => (await raw(role, ...args)).status;
    const stable = async read => { const before = await read(); restart(); const after = await read(); assert.deepEqual(after, before, '同库重开前后不一致'); return after; };
    const routes = () => [...new Set(server.app.routes.filter(r => !(r.method === 'ALL' && r.path === '/*')).map(r => `${r.method} ${r.path}`))].sort();
    return await work({ raw, t, s, status, routes, stable, restart, tick, now: () => now, sid: person.student.id });
  } finally { try { server?.close(); } finally { rmSync(dir, { recursive: true, force: true }); } }
}
