import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { listen } from '../../../apps/server/v22/server.mjs';

export const teacher = 'teacher';
export const student = 'student';
export const personal = 'personal';
export const space = 'geometry_class';
export const source = 'personal_' + teacher;

export async function classroom(t, { withStudy = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-p06-class-'));
  let service;
  let reader;
  const cookies = new Map();
  const accounts = [teacher, student].map(id => ({ id, space, password: randomUUID(), credential: randomUUID() }));

  async function stop() {
    reader?.close();
    reader = undefined;
    await service?.close();
    service = undefined;
    cookies.clear();
  }

  t.after(async () => {
    try {
      await stop();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  async function login(role, path, credentials) {
    const response = await fetch(service.url + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(credentials), redirect: 'error',
    });
    assert.equal(response.status, 200, '合成账号登录 ' + role);
    assert.equal((await response.json()).space, role === personal ? source : space);
    const cookie = response.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie?.startsWith('ownclass_v22_sid='));
    cookies.set(role, cookie);
  }

  async function start(first) {
    service = await listen(dir, { host: '127.0.0.1', port: 0, trustProxy: false });
    reader = new DatabaseSync(join(dir, 'workspace.db'), { readOnly: true });
    for (const account of accounts) {
      const { id, password, credential } = account;
      if (first) await service.enroll(id, space, id, password, credential);
      await login(id, '/session', account);
    }
    if (first && withStudy) {
      const { id, password } = accounts[0];
      await service.enrollPersonal(id, password);
      await login(personal, '/personal/session', { id, password });
    }
  }

  async function request(role, path, body) {
    assert.ok(cookies.has(role));
    const multipart = body instanceof FormData;
    const headers = { cookie: cookies.get(role), 'x-portal': role };
    if (!multipart && body !== undefined) headers['content-type'] = 'application/json';
    return fetch(service.url + path, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', headers,
      body: multipart ? body : JSON.stringify(body),
    });
  }

  async function json(role, path, body) {
    const response = await request(role, path, body);
    const raw = await response.text();
    assert.equal(response.status, 200, role + ' ' + path + ' 应成功');
    return { raw, data: JSON.parse(raw) };
  }

  async function bootstrap(role, runId) {
    const { raw, data } = await json(role, '/api/kernel/runs/' + runId + '/bootstrap');
    assert.equal(data.ok, true);
    assert.equal(data.value.runId, runId);
    assert.equal(data.value.namespaceId, space);
    return { raw, ...data.value };
  }

  await start(true);
  return {
    get reader() { return reader; },
    request, json, bootstrap,
    async restart({ withdraw = false } = {}) {
      if (withdraw) {
        assert.ok(withStudy);
        service.stores.store.append({
          namespaceId: source, eraseOpId: 'remove_p06_study', scope: { kind: 'space', spaceId: source },
        });
      }
      await stop();
      await start(false);
    },
  };
}
