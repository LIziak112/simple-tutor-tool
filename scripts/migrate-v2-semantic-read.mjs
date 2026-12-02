import { createServer } from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { STUDENT_SESSION_COOKIE, TEACHER_SESSION_COOKIE } from '@ownclass/plugins';
import { createOwnClassV3Server } from '../apps/server/dist/v3-app.js';
import { runIdToUuid } from '../apps/server/dist/contract-dto-builders.js';
import { reconcileLegacyExpectations } from './migrate-v2-semantic.mjs';

process.once('message', async ({ directory, expected, now }) => {
  let server;
  let listener;
  const sessions = [];
  try {
    const nowIso = () => now;
    server = createOwnClassV3Server({
      databasePath: path.join(directory, 'ownclass.db'),
      blobDir: path.join(directory, 'blobs'),
      backupDir: path.join(directory, 'backups'),
      sharedDir: path.join(directory, 'shared'),
      clock: { nowIso, monotonicMs: () => Date.parse(now) },
    });
    listener = createServer(getRequestListener(server.app.fetch));
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const origin = `http://127.0.0.1:${listener.address().port}`;
    const cookies = new Map();
    const http = async (paper, role, resource, { binary = false } = {}) => {
      const subjectId = role === 'student' ? paper.studentId : paper.teacherId;
      const namespaceId = paper.namespaceId;
      const accountTable = role === 'student' ? 'host_students' : 'host_accounts';
      const accountId = role === 'student' ? 'student_id' : 'account_id';
      const db = server.handle.app.kernel.store.db;
      const key = JSON.stringify([role, namespaceId, subjectId]);
      if (!cookies.has(key)) {
        // Offline operator already has the database and source-account identities. Issue
        // short-lived normal sessions so all destination data still crosses portal authorization.
        if (!db.prepare(`SELECT 1 FROM ${accountTable} WHERE namespace_id=? AND ${accountId}=?`).get(namespaceId, subjectId)) {
          return { error: 'Mapped portal account does not exist' };
        }
        const session = server.sessionStore.createSession({ subjectType: role, subjectId, namespaceId, nowIso: now, ttlMs: 60_000 });
        sessions.push(session.token);
        cookies.set(key, `${role === 'student' ? STUDENT_SESSION_COOKIE : TEACHER_SESSION_COOKIE}=${session.token}`);
      }
      if (!resource.startsWith('/api/') || resource.startsWith('//')) return { error: 'Invalid destination route' };
      const response = await fetch(origin + resource, { headers: { cookie: cookies.get(key), 'x-portal': role }, signal: AbortSignal.timeout(15_000) });
      if (!response.ok) return { error: `HTTP ${response.status} from ${resource}` };
      if (binary) return { bytes: Buffer.from(await response.arrayBuffer()) };
      const body = await response.json();
      return body.ok === true ? { data: body.value ?? body.data } : { error: `Portal returned unsuccessful result for ${resource}` };
    };
    const results = await reconcileLegacyExpectations(expected, http, runIdToUuid);
    process.send({ results });
  } catch (error) {
    process.send({ error: error instanceof Error ? error.message : String(error) });
  } finally {
    if (listener) {
      listener.closeAllConnections();
      await new Promise(resolve => listener.close(resolve));
    }
    if (server) {
      for (const token of sessions) server.sessionStore.revokeToken(token);
      server.close();
    }
    process.disconnect();
  }
});
