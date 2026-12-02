import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { aiQueueSummaryDataSchema } from '@tutor/contract';
import { createOwnClassV3Server } from '../../apps/server/dist/v3-app.js';
import { mountStudentPortalRoutes } from '../../apps/server/dist/student-portal-routes.js';

for (const storage of ['cognitive', 'legacy']) {
  test(`queue summary counts waiting, processing and unread independently (${storage})`, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ownclass-queue-'));
    const clock = { nowIso: () => '2026-11-27T08:00:00.000Z' };
    const srv = createOwnClassV3Server({ databasePath: path.join(dir,'ownclass.db'), blobDir: path.join(dir,'blobs'), backupDir: path.join(dir,'backups'), clock, adminPrincipalIds: [] });
    try {
      const app = new Hono();
      const db = srv.handle.app.kernel.store.db;
      mountStudentPortalRoutes({app, getDb: () => db, handle: srv.handle, sessionStore: srv.sessionStore, clock,
        readJsonBounded: async () => { throw new Error('No body expected'); },
        ...(storage === 'cognitive' ? {cognitiveStore: srv.cognitiveStore, resolveActorOpaqueId: () => 'test_opaque'} : {})});
      const session = srv.sessionStore.createSession({ subjectType:'student', subjectId:'s1', namespaceId:'class1', nowIso:clock.nowIso() });
      async function summary() {
        const r = await app.request('/api/student/ai/queue-summary',{headers:{cookie:`tutor_student_session=${session.token}`}});
        assert.equal(r.status,200); return aiQueueSummaryDataSchema.parse((await r.json()).data);
      }
      assert.deepEqual(await summary(),{pendingCount:0,processingCount:0,unreadReplyCount:0});
      const states = [['queued',null],['queued',null],['running',null],['completed',null],['completed',clock.nowIso()],['failed',null]];
      for (const [i,[status,openedAt]] of states.entries()) {
        const id = `fixture_${i}`;
        if (storage === 'cognitive') srv.cognitiveStore.saveChatTranscript({transcriptId:`ai_task_${id}`,namespaceId:'class1',learnerOpaqueId:'test_opaque',originErasureSeq:1,content:{id,status,openedAt},createdAt:clock.nowIso()});
        else db.prepare('INSERT INTO host_student_ai_tasks (id,namespace_id,student_id,prompt,status,opened_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)').run(id,'class1','s1','fixture',status,openedAt,clock.nowIso(),clock.nowIso());
      }
      assert.deepEqual(await summary(),{pendingCount:2,processingCount:1,unreadReplyCount:1});
    } finally {srv.close();rmSync(dir,{recursive:true,force:true});}
  });
}
