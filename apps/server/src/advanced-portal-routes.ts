import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { ActorContext, ActorOpaqueId, Clock, NamespaceId, PrincipalId } from '@learning-kernel/core';
import type { SqliteAuthorityStore } from '@ownclass/authority-store';
import type { SqliteCognitiveStore } from '@ownclass/cognitive-core';
import { STUDENT_SESSION_COOKIE, type RestartableOwnClassKernel } from '@ownclass/plugins';
import { ensureAdminConsoleSchema, mountAdminConsoleRoutes } from './admin-console-routes.js';
import { HostAttachmentService, ensureHostAttachmentSchema } from './host-attachment-service.js';
import { mountHostAttachmentRoutes } from './host-attachment-routes.js';
import { readCookieValue } from './host-crypto-primitives.js';
import { ensureStageCSchema } from './host-stagec-kv.js';
import type { SqliteSessionStore } from './sqlite-session-store.js';
import { ensureStudentAiSchema, mountStudentAiConnectionRoutes } from './student-ai-connection-service.js';

export function ensureAdvancedSchema(db: Database.Database): void {
  ensureStageCSchema(db);
  ensureStudentAiSchema(db);
  ensureAdminConsoleSchema(db);
  ensureHostAttachmentSchema(db);
}

const createAiTaskSchema = z.object({
  connectionId: z.string().max(128).optional().nullable(),
  prompt: z.string().trim().min(1).max(4000),
});

type MountAdvancedPortalDeps = {
  readonly app: Hono;
  readonly getDb: () => Database.Database;
  readonly handle: RestartableOwnClassKernel;
  readonly sessionStore: SqliteSessionStore;
  readonly clock: Clock;
  readonly blobDir: string;
  readonly sharedDir?: string;
  readonly adminPrincipalIds: ReadonlySet<string>;
  readonly readJsonBounded: (
    req: Request,
  ) => Promise<
    | { readonly ok: true; readonly data: Record<string, unknown> }
    | { readonly ok: false; readonly status: 400 | 413 | 415; readonly message: string }
  >;
  readonly cognitiveStore?: SqliteCognitiveStore;
  readonly authorityStore?: SqliteAuthorityStore;
  readonly resolveActorOpaqueId?: (actor: ActorContext) => ActorOpaqueId;
  readonly wakeAiWorker?: () => void;
};

export function mountAdvancedPortalRoutes(deps: MountAdvancedPortalDeps): void {
  const {
    app,
    getDb,
    handle,
    sessionStore,
    clock,
    blobDir,
    adminPrincipalIds,
    readJsonBounded,
    cognitiveStore,
    authorityStore,
    resolveActorOpaqueId,
  } = deps;

  const studentActorOpaqueId = (namespaceId: NamespaceId, principalId: string): ActorOpaqueId => {
    if (resolveActorOpaqueId) {
      return resolveActorOpaqueId({
        namespaceId,
        principalId: principalId as PrincipalId,
        principalKind: 'human',
        auditPurpose: 'student_ai',
        hostMeta: { role: 'student' },
      });
    }
    return principalId as ActorOpaqueId;
  };

  ensureAdvancedSchema(getDb());

  const attachments = new HostAttachmentService(getDb, clock, blobDir);
  mountHostAttachmentRoutes({ app, attachments, sessionStore, clock });
  mountStudentAiConnectionRoutes({ app, getDb, sessionStore, clock, readJsonBounded });
  mountAdminConsoleRoutes({
    app,
    getDb,
    handle,
    sessionStore,
    clock,
    ...(deps.sharedDir === undefined ? {} : { sharedDir: deps.sharedDir }),
    adminPrincipalIds,
    readJsonBounded,
  });

  const requireStudent = (c: { req: { header: (name: string) => string | undefined } }) => {
    const token = readCookieValue(c.req.header('cookie'), STUDENT_SESSION_COOKIE);
    if (!token) return null;
    const sess = sessionStore.findByToken(token, clock.nowIso());
    if (!sess || sess.subjectType !== 'student') return null;
    return { principalId: sess.subjectId, namespaceId: sess.namespaceId as NamespaceId };
  };

  app.post('/api/student/ai/companion-tasks', async (c) => {
    const auth = requireStudent(c);
    if (!auth) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
    const parsed = createAiTaskSchema.safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: '请输入有效的提问内容。' }, 400);
    const db = getDb();
    ensureStudentAiSchema(db);
    if (parsed.data.connectionId) {
      const conn = db
        .prepare('SELECT 1 FROM host_student_ai_connections WHERE id = ? AND namespace_id = ? AND student_id = ?')
        .get(parsed.data.connectionId, auth.namespaceId, auth.principalId);
      if (!conn) {
        return c.json({ ok: false, error: 'NOT_FOUND', message: '指定的 AI 连接不存在。' }, 404);
      }
    }
    const id = crypto.randomUUID();
    const nowIso = clock.nowIso();
    if (cognitiveStore) {
      const learnerOpaqueId = studentActorOpaqueId(auth.namespaceId, auth.principalId);
      const originErasureSeq = (authorityStore?.getLatestErasureSeq() ?? 0) + 1;
      cognitiveStore.saveChatTranscript({
        transcriptId: `ai_task_${id}`,
        namespaceId: auth.namespaceId,
        learnerOpaqueId,
        originErasureSeq,
        content: {
          kind: 'student_ai_task',
          id,
          connectionId: parsed.data.connectionId ?? null,
          prompt: parsed.data.prompt,
          status: 'queued',
          resultText: '',
          openedAt: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        createdAt: nowIso,
      });
    } else {
      db.prepare(
        `INSERT INTO host_student_ai_tasks (id, namespace_id, student_id, connection_id, prompt, status, result_text, opened_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'queued', '', NULL, ?, ?)`,
      ).run(id, auth.namespaceId, auth.principalId, parsed.data.connectionId ?? null, parsed.data.prompt, nowIso, nowIso);
    }
    deps.wakeAiWorker?.();
    return c.json({ ok: true, data: { id, status: 'queued', prompt: parsed.data.prompt, createdAt: nowIso } }, 201);
  });

  app.get('/api/student/ai/companion-tasks/:id', (c) => {
    const auth = requireStudent(c);
    if (!auth) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const taskId = c.req.param('id');
    if (cognitiveStore) {
      const learnerOpaqueId = studentActorOpaqueId(auth.namespaceId, auth.principalId);
      const item = cognitiveStore.getChatTranscript(auth.namespaceId, learnerOpaqueId, `ai_task_${taskId}`);
      const d = z
        .object({
          kind: z.literal('student_ai_task'),
          id: z.uuid(),
          prompt: z.string(),
          status: z.enum(['queued', 'running', 'completed', 'failed']),
          resultText: z.string(),
          openedAt: z.string().nullable(),
          createdAt: z.string(),
        })
        .safeParse(item?.content);
      if (d.success) {
        const { kind: _kind, ...data } = d.data;
        return c.json({ ok: true, data });
      }
    }
    const db = getDb();
    ensureStudentAiSchema(db);
    const row = db
      .prepare(
        'SELECT id, prompt, status, result_text, opened_at, created_at FROM host_student_ai_tasks WHERE id = ? AND namespace_id = ? AND student_id = ?',
      )
      .get(taskId, auth.namespaceId, auth.principalId) as
      | { id: string; prompt: string; status: string; result_text: string; opened_at: string | null; created_at: string }
      | undefined;
    if (!row) return c.json({ ok: false, error: 'NOT_FOUND', message: 'AI 任务不存在。' }, 404);
    return c.json({
      ok: true,
      data: {
        id: row.id,
        prompt: row.prompt,
        status: row.status,
        resultText: row.result_text,
        openedAt: row.opened_at,
        createdAt: row.created_at,
      },
    });
  });

  app.post('/api/student/ai/companion-tasks/:id/opened', (c) => {
    const auth = requireStudent(c);
    if (!auth) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    const taskId = c.req.param('id');
    if (cognitiveStore) {
      const learnerOpaqueId = studentActorOpaqueId(auth.namespaceId, auth.principalId);
      const item = cognitiveStore.getChatTranscript(auth.namespaceId, learnerOpaqueId, `ai_task_${taskId}`);
      if (item && item.content && typeof item.content === 'object') {
        const nowIso = clock.nowIso();
        const d = item.content as Record<string, unknown>;
        if (d['kind'] !== 'student_ai_task') {
          return c.json({ ok: false, error: 'NOT_FOUND', message: 'AI 任务不存在。' }, 404);
        }
        cognitiveStore.updateChatTranscript({
          transcriptId: `ai_task_${taskId}`,
          namespaceId: auth.namespaceId,
          learnerOpaqueId,
          content: { ...d, openedAt: nowIso, updatedAt: nowIso },
        });
        return c.json({ ok: true, data: null });
      }
    }
    getDb()
      .prepare('UPDATE host_student_ai_tasks SET opened_at = ? WHERE id = ? AND namespace_id = ? AND student_id = ?')
      .run(clock.nowIso(), taskId, auth.namespaceId, auth.principalId);
    return c.json({ ok: true, data: null });
  });
}
