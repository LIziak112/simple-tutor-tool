import type { ActorContext, Clock } from '@learning-kernel/core';
import { memoShareInputSchema, memoShareStateSchema } from '@tutor/contract';
import type Database from 'better-sqlite3';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';
import { getKvPref } from './host-kv-prefs.js';
import { ensureStageCSchema } from './host-stagec-kv.js';
import type { MountStudentPortalDeps } from './student-portal-types.js';

type MemoShareDeps = Pick<MountStudentPortalDeps, 'app' | 'getDb' | 'clock' | 'readJsonBounded'> & {
  studentActor(c: Context): ActorContext | null;
  findOwnedMemoId(db: Database.Database, actor: ActorContext, publicId: string): string | undefined;
};

const memoTeacherRowSchema = z.object({ account_id: z.string().min(1) }).strict();
const memoShareRowSchema = z.object({ teacher_id: z.string().min(1) }).strict();

function availableMemoTeacherId(
  db: Database.Database,
  namespaceId: string,
): string | null {
  const teachers = z.array(memoTeacherRowSchema).parse(
    db
      .prepare(
        `SELECT account_id
         FROM host_accounts
         WHERE namespace_id = ? AND role = 'teacher'
         ORDER BY created_at ASC, account_id ASC`,
      )
      .all(namespaceId),
  );
  return (
    teachers.find(
      (teacher) =>
        getKvPref<string>(
          db,
          namespaceId,
          teacher.account_id,
          'account_kind',
          'class',
        ) !== 'personal',
    )?.account_id ?? null
  );
}

function memoShareState(
  db: Database.Database,
  actor: ActorContext,
  storedId: string,
) {
  const availableTeacherId = availableMemoTeacherId(db, actor.namespaceId);
  const row = memoShareRowSchema.optional().parse(
    db
      .prepare(
        `SELECT teacher_id
         FROM host_memo_shares
         WHERE namespace_id = ? AND owner_principal_id = ? AND memo_id = ?`,
      )
      .get(actor.namespaceId, actor.principalId, storedId),
  );
  return memoShareStateSchema.parse({
    teacherId:
      row !== undefined && row.teacher_id === availableTeacherId
        ? row.teacher_id
        : null,
    availableTeacherId,
  });
}

function grantMemoShare(
  db: Database.Database,
  actor: ActorContext,
  storedId: string | undefined,
  requestedTeacherId: string,
  clock: Clock,
) {
  const teacherId = availableMemoTeacherId(db, actor.namespaceId);
  if (storedId === undefined || teacherId === null || requestedTeacherId !== teacherId) return null;
  db.prepare(
    `INSERT INTO host_memo_shares
     (namespace_id, owner_principal_id, memo_id, teacher_id, shared_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(namespace_id, owner_principal_id, memo_id)
     DO NOTHING`,
  ).run(actor.namespaceId, actor.principalId, storedId, teacherId, clock.nowIso());
  return memoShareState(db, actor, storedId);
}

function memoNotFound(c: Context) {
  return c.json({ ok: false, error: 'MEMO_NOT_FOUND', message: '随笔不存在。' }, 404);
}

export function mountStudentMemoShareRoutes({
  app, getDb, clock, readJsonBounded, studentActor, findOwnedMemoId,
}: MemoShareDeps) {
  const requireStudent = createMiddleware<{ Variables: { shareActor: ActorContext } }>(async (c, next) => {
    const actor = studentActor(c);
    if (!actor) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    c.set('shareActor', actor);
    await next();
  });

  function lookupMemo(actor: ActorContext, publicId: string) {
    const db = getDb();
    ensureStageCSchema(db);
    return { db, storedId: findOwnedMemoId(db, actor, publicId) };
  }

  app.get('/api/student/memos/:id/share', requireStudent, (c) => {
    const actor = c.var.shareActor;
    const { db, storedId } = lookupMemo(actor, c.req.param('id'));
    if (storedId === undefined) return memoNotFound(c);
    return c.json({ ok: true, data: memoShareState(db, actor, storedId) });
  });

  app.put('/api/student/memos/:id/share', requireStudent, async (c) => {
    const actor = c.var.shareActor;
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
    const parsed = memoShareInputSchema.strict().safeParse(body.data);
    if (!parsed.success) return c.json({ ok: false, error: 'VALIDATION_ERROR', message: parsed.error.message }, 400);

    const { db, storedId } = lookupMemo(actor, c.req.param('id'));
    const data = grantMemoShare(db, actor, storedId, parsed.data.teacherId, clock);
    if (data === null) {
      return c.json({ ok: false, error: 'MEMO_NOT_FOUND', message: '随笔或归属教师不存在。' }, 404);
    }
    return c.json({ ok: true, data });
  });

  app.delete('/api/student/memos/:id/share', requireStudent, (c) => {
    const actor = c.var.shareActor;
    const publicId = c.req.param('id');
    const { db, storedId } = lookupMemo(actor, publicId);
    if (storedId === undefined) return memoNotFound(c);
    db.prepare(
      `DELETE FROM host_memo_shares
       WHERE namespace_id = ? AND owner_principal_id = ? AND memo_id = ?`,
    ).run(actor.namespaceId, actor.principalId, storedId);
    return c.json({ ok: true, data: { id: publicId } });
  });
}
