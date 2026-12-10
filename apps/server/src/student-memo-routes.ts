import crypto from 'node:crypto';
import type { ActorContext } from '@learning-kernel/core';
import {
  MEMO_OUTBOX_ACCOUNT_CHANGED,
  MEMO_OUTBOX_ACCOUNT_HEADER,
  memoCreateTextSchema,
  memoListQuerySchema,
  memoTagsSchema,
} from '@tutor/contract';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';
import { toUuidLike } from './host-crypto-primitives.js';
import { HostMemoError } from './host-memo-service.js';
import { tombstoneDeletedHostMemo } from './host-memo-store.js';
import { ensureStageCSchema } from './host-stagec-kv.js';
import {
  findOwnedMemo,
  formatMemoRow,
  paginateOwnedMemos,
  readOwnedMemos,
} from './student-memo-reads.js';
import type { MountStudentPortalDeps } from './student-portal-types.js';

type MemoRouteDeps = Pick<
  MountStudentPortalDeps,
  'app' | 'getDb' | 'memos' | 'readJsonBounded' | 'memoDurability' | 'pruneMemoMedia'
>;
type MemoEnv = { Variables: { memoActor: ActorContext } };
type MemoItemContext = Context<MemoEnv, '/api/student/memos/:id'>;

const memoTextPatchSchema = z.object({ text: z.string().trim().min(1).max(5000) }).strict();
const legacyMemoCreateTextSchema = z
  .object({
    content: z.string().trim().min(1).max(5000),
    tags: memoTagsSchema.optional(),
  })
  .strict();

async function listMemos(c: Context<MemoEnv>, { getDb, memos, memoDurability }: MemoRouteDeps) {
  const actor = c.var.memoActor;
  const query = memoListQuerySchema.safeParse(c.req.query());
  if (!query.success) {
    return c.json({ ok: false, error: 'VALIDATION_ERROR', message: query.error.message }, 400);
  }
  const db = getDb();
  const owned = readOwnedMemos(db, actor.namespaceId, actor.principalId, memoDurability).map((entry) => entry.memo);
  const visible = await memos.projectOwnedMemos(actor, owned);
  c.header('Cache-Control', 'private, no-store');
  try {
    return c.json({ ok: true, data: paginateOwnedMemos(visible, query.data) });
  } catch (error) {
    return c.json(
      {
        ok: false,
        error: 'VALIDATION_ERROR',
        message: error instanceof Error ? error.message : '随笔分页参数无效。',
      },
      400,
    );
  }
}

function listMemoTags(c: Context<MemoEnv>, { getDb, memoDurability }: MemoRouteDeps) {
  const actor = c.var.memoActor;
  const db = getDb();
  const seen = new Set<string>();
  const tags: string[] = [];
  const memos = readOwnedMemos(db, actor.namespaceId, actor.principalId, memoDurability)
    .map((entry) => entry.memo)
    .sort((left, right) => right.recordedAt.localeCompare(left.recordedAt));
  for (const memo of memos) {
    for (const tag of memo.tags) {
      if (seen.has(tag)) continue;
      seen.add(tag);
      tags.push(tag);
    }
  }
  return c.json({ ok: true, data: { tags } });
}

function parseMemoCreate(raw: unknown): ReturnType<typeof memoCreateTextSchema.safeParse> {
  const formal = memoCreateTextSchema.safeParse(raw);
  if (formal.success) return formal;
  const legacy = legacyMemoCreateTextSchema.safeParse(raw);
  if (!legacy.success) return formal;
  return {
    success: true,
    data: memoCreateTextSchema.parse({
      clientId: crypto.randomUUID(),
      text: legacy.data.content,
      tags: legacy.data.tags,
    }),
  };
}

function matchesOutboxAccount(declared: string | undefined, principalId: string): boolean {
  return declared === undefined || declared === principalId || declared === toUuidLike(principalId);
}

async function createMemo(c: Context<MemoEnv>, { readJsonBounded, memos }: MemoRouteDeps) {
  const actor = c.var.memoActor;
  const declaredAccount = c.req.header(MEMO_OUTBOX_ACCOUNT_HEADER);
  if (!matchesOutboxAccount(declaredAccount, actor.principalId)) {
    return c.json(
      {
        ok: false,
        error: MEMO_OUTBOX_ACCOUNT_CHANGED,
        message: '随笔补传账号与当前登录账号不一致。',
      },
      409,
    );
  }
  const body = await readJsonBounded(c.req.raw);
  if (!body.ok) {
    return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
  }
  const input = parseMemoCreate(body.data);
  if (!input.success) {
    return c.json(
      { ok: false, error: 'VALIDATION_ERROR', message: input.error.issues[0]?.message ?? '随笔参数无效。' },
      400,
    );
  }
  try {
    const outcome = memos.createText(actor, input.data);
    const memo = await memos.projectOwnedMemo(actor, outcome.memo);
    return c.json({ ok: true, data: memo }, outcome.created ? 201 : 200);
  } catch (error) {
    if (error instanceof HostMemoError) {
      return c.json({ ok: false, error: error.code, message: error.message }, error.status);
    }
    throw error;
  }
}

async function patchMemo(c: MemoItemContext, { getDb, readJsonBounded, memos, memoDurability }: MemoRouteDeps) {
  const actor = c.var.memoActor;
  const body = await readJsonBounded(c.req.raw);
  if (!body.ok) {
    return c.json({ ok: false, error: 'VALIDATION_ERROR', message: body.message }, body.status);
  }
  const parsed = memoTextPatchSchema.safeParse(body.data);
  if (!parsed.success) {
    return c.json({ ok: false, error: 'VALIDATION_ERROR', message: parsed.error.message }, 400);
  }
  const db = getDb();
  const existing = findOwnedMemo(db, actor.namespaceId, actor.principalId, c.req.param('id'), memoDurability);
  if (existing === null) {
    return c.json({ ok: false, error: 'MEMO_NOT_FOUND', message: '随笔不存在。' }, 404);
  }
  if (existing.memo.kind !== 'text') {
    return c.json({ ok: false, error: 'MEMO_IMMUTABLE', message: '媒体随笔原件不可通过文本编辑修改。' }, 409);
  }
  db.prepare(
    `UPDATE host_memos
     SET content = ?
     WHERE memo_id = ? AND namespace_id = ? AND owner_principal_id = ?`,
  ).run(parsed.data.text, existing.row.memo_id, actor.namespaceId, actor.principalId);
  const updated = formatMemoRow({ ...existing.row, content: parsed.data.text }, existing.metadata);
  return c.json({ ok: true, data: await memos.projectOwnedMemo(actor, updated) });
}

function deleteMemo(c: MemoItemContext, deps: MemoRouteDeps) {
  const { getDb, memoDurability } = deps;
  const actor = c.var.memoActor;
  const db = getDb();
  const existing = findOwnedMemo(db, actor.namespaceId, actor.principalId, c.req.param('id'), memoDurability);
  if (existing === null) {
    return c.json({ ok: false, error: 'MEMO_NOT_FOUND', message: '随笔不存在。' }, 404);
  }
  memoDurability.tombstoneDeletedMemo(existing.row.memo_id);
  db.transaction(() => {
    tombstoneDeletedHostMemo(db, existing.row.memo_id);
    db.prepare(
      `DELETE FROM host_memo_shares
       WHERE namespace_id = ? AND owner_principal_id = ? AND memo_id = ?`,
    ).run(actor.namespaceId, actor.principalId, existing.row.memo_id);
    db.prepare(
      `DELETE FROM host_memos
       WHERE memo_id = ? AND namespace_id = ? AND owner_principal_id = ?`,
    ).run(existing.row.memo_id, actor.namespaceId, actor.principalId);
  }).immediate();
  deps.pruneMemoMedia({
    namespaceId: actor.namespaceId,
    candidateTagsJson: [existing.row.tags_json],
  });
  return c.json({ ok: true, data: { id: existing.memo.id } });
}

async function readMemoSource(
  c: Context<MemoEnv>,
  deps: MemoRouteDeps,
  resource: 'source-target' | 'source-question',
) {
  const actor = c.var.memoActor;
  const db = deps.getDb();
  const existing = findOwnedMemo(db, actor.namespaceId, actor.principalId, c.req.param('id') ?? '', deps.memoDurability);
  if (existing === null) {
    return c.json({ ok: false, error: 'MEMO_NOT_FOUND', message: '随笔不存在。' }, 404);
  }
  c.header('Cache-Control', 'private, no-store');
  const data =
    resource === 'source-question'
      ? await deps.memos.readSourceQuestion(actor, existing.memo)
      : await deps.memos.resolveSourceTarget(actor, existing.memo);
  return c.json({ ok: true, data });
}

export function mountStudentMemoRoutes(deps: MemoRouteDeps, studentActor: (c: Context) => ActorContext | null) {
  const { app, getDb } = deps;
  ensureStageCSchema(getDb());
  const requireStudent = createMiddleware<MemoEnv>(async (c, next) => {
    const actor = studentActor(c);
    if (!actor) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录学生账号。' }, 401);
    c.set('memoActor', actor);
    await next();
  });

  app.get('/api/student/memos', requireStudent, (c) => listMemos(c, deps));
  app.get('/api/student/memos/tags', requireStudent, (c) => listMemoTags(c, deps));
  app.post('/api/student/memos', requireStudent, (c) => createMemo(c, deps));
  app.get('/api/student/memos/:id/source-target', requireStudent, (c) => readMemoSource(c, deps, 'source-target'));
  app.get('/api/student/memos/:id/source-question', requireStudent, (c) => readMemoSource(c, deps, 'source-question'));
  app.patch('/api/student/memos/:id', requireStudent, (c) => patchMemo(c, deps));
  app.delete('/api/student/memos/:id', requireStudent, (c) => deleteMemo(c, deps));
}
