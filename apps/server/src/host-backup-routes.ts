import crypto from 'node:crypto';
import { verifyHostPassword, dummyHostPasswordWork } from './password-auth.js';
import type Database from 'better-sqlite3';
import type { Hono, Context } from 'hono';
import { z } from 'zod';
import { BACKUP_MAX_UPLOAD_BYTES, BACKUP_UPLOAD_BODY_LIMIT, backupRestoreResultSchema, backupSnapshotListDataSchema } from '@tutor/contract';
import type { ActorContext } from '@learning-kernel/core';
import { BackupError, type HostBackupService } from './host-backup-service.js';

export interface HostBackupRouteDeps {
  readonly app: Hono;
  readonly service: HostBackupService;
  readonly getDb: () => Database.Database;
  readonly resolveActor: (c: Context) => ActorContext | null;
  readonly isOperator: (actor: ActorContext) => boolean;
  readonly withMaintenance: <T>(fn: () => Promise<T> | T) => Promise<T>;
  readonly isMaintenanceBusy: () => boolean;
  readonly secret: () => string;
}
async function boundedMultipart(request: Request): Promise<FormData> {
  if (!request.headers.get('content-type')?.startsWith('multipart/form-data;')) throw new BackupError('BACKUP_ZIP_INVALID', '请上传 multipart ZIP 与登录密码。');
  const length = Number(request.headers.get('content-length') ?? 0);
  if (!Number.isFinite(length) || length > BACKUP_UPLOAD_BODY_LIMIT) throw new BackupError('BACKUP_TOO_LARGE', '备份上传超过大小限制。', 413);
  const reader = request.body?.getReader();
  if (!reader) throw new BackupError('BACKUP_ZIP_INVALID', '缺少备份文件。');
  const parts: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.length;
      if (size > BACKUP_UPLOAD_BODY_LIMIT) { await reader.cancel(); throw new BackupError('BACKUP_TOO_LARGE', '备份上传超过大小限制。', 413); }
      parts.push(value);
    }
    const response = new Response(Buffer.concat(parts), { headers: { 'content-type': request.headers.get('content-type')! } });
    try { return await response.formData(); } catch { throw new BackupError('BACKUP_ZIP_INVALID', '备份上传格式不合法。'); }
  } finally { reader.releaseLock(); }
}

export function mountHostBackupRoutes(deps: HostBackupRouteDeps): void {
  const { app, service } = deps;
  const usedChallenges = new Map<string, number>();
  // The ops process reads the ZIP from the instance filesystem. Only its filename crosses HTTP.
  app.post('/api/teacher/backup/ops-snapshot', async c => {
    const challenge = c.req.header('x-ownclass-backup-challenge') ?? '';
    const signature = c.req.header('x-ownclass-backup-signature') ?? '';
    const now = Date.now();
    for (const [key, expires] of usedChallenges) if (expires < now) usedChallenges.delete(key);
    if (!/^\d{13}\.[a-f0-9]{32}$/.test(challenge) || !/^[a-f0-9]{64}$/.test(signature) ||
        Math.abs(now - Number(challenge.slice(0, 13))) > 30_000 || usedChallenges.has(challenge)) {
      return c.json({ ok: false }, 403);
    }
    const mac = crypto.createHmac('sha256', deps.secret()).update('ops-snapshot-v1:' + challenge).digest();
    if (!crypto.timingSafeEqual(mac, Buffer.from(signature, 'hex'))) return c.json({ ok: false }, 403);
    usedChallenges.set(challenge, now + 60_000);
    const { filename, fileCount } = await deps.withMaintenance(() => service.snapshot());
    return c.json({ filename, fileCount });
  });
  const run = async (c: Context, fn: (actor: ActorContext) => Promise<Response> | Response) => {
    c.header('Cache-Control', 'no-store');
    if (deps.isMaintenanceBusy()) return c.json({ ok: false, error: 'BACKUP_RESTORE_FAILED', message: '维护操作正在进行。' }, 409);
    const actor = deps.resolveActor(c);
    if (!actor) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    if (!deps.isOperator(actor)) return c.json({ ok: false, error: 'BACKUP_OPERATOR_REQUIRED', message: '只有实例管理员可以备份与恢复整站数据。' }, 403);
    const origin = c.req.header('origin');
    const expectedOrigin = new URL(process.env['PUBLIC_URL'] ?? c.req.url).origin;
    if (c.req.header('sec-fetch-site') === 'cross-site' || (origin && origin !== expectedOrigin)) return c.json({ ok: false, error: 'FORBIDDEN', message: '不允许跨站备份请求。' }, 403);
    try { return await fn(actor); }
    catch (error) {
      if (error instanceof BackupError) return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      return c.json({ ok: false, error: 'BACKUP_RESTORE_FAILED', message: '备份操作失败，未确认成功。请检查服务端存储状态。' }, 500);
    }
  };
  app.get('/api/teacher/backup/snapshots', c => run(c, () => c.json({ ok: true, data: backupSnapshotListDataSchema.parse({ snapshots: service.list().snapshots.slice(0, 14) }) })));
  app.get('/api/teacher/backup/download', c => run(c, async actor => {
    const snapshot = await deps.withMaintenance(() => {
      const fresh = deps.resolveActor(c);
      if (!fresh || fresh.principalId !== actor.principalId || !deps.isOperator(fresh)) throw new BackupError('BACKUP_OPERATOR_REQUIRED', '备份操作权限已失效。', 403);
      return service.snapshot();
    });
    c.header('Content-Type', 'application/zip'); c.header('Content-Disposition', `attachment; filename="${snapshot.filename}"`);
    return c.body(new Uint8Array(snapshot.bytes));
  }));
  app.post('/api/teacher/backup/restore', c => run(c, async actor => {
    const form = await boundedMultipart(c.req.raw);
    const zip = form.get('zip'), password = form.get('password');
    if (!(zip instanceof File) || typeof password !== 'string' || password.length === 0 || password.length > 1024 || form.getAll('zip').length !== 1 || form.getAll('password').length !== 1) throw new BackupError('BACKUP_ZIP_INVALID', '请提供一个 ZIP 文件和登录密码。');
    if (zip.size > BACKUP_MAX_UPLOAD_BYTES) throw new BackupError('BACKUP_TOO_LARGE', 'ZIP 文件不能超过 256 MB。', 413);
    const bytes = Buffer.from(await zip.arrayBuffer());
    const result = await deps.withMaintenance(async () => {
      // Upload parsing and request draining can yield; authorize only the final state.
      const fresh = deps.resolveActor(c);
      if (!fresh || fresh.principalId !== actor.principalId || !deps.isOperator(fresh)) throw new BackupError('BACKUP_OPERATOR_REQUIRED', '备份操作权限已失效。', 403);
      const account = z.object({ password_salt: z.string(), password_hash: z.string() }).optional().parse(deps.getDb().prepare("SELECT password_salt, password_hash FROM host_accounts WHERE account_id=? AND role='teacher'").get(fresh.principalId));
      if (!account) { dummyHostPasswordWork(password); throw new BackupError('BACKUP_INVALID_PASSWORD', '当前登录密码不正确。', 403); }
      if (!verifyHostPassword(password, account.password_salt, account.password_hash)) throw new BackupError('BACKUP_INVALID_PASSWORD', '当前登录密码不正确。', 403);
      return service.restore(bytes);
    });
    return c.json({ ok: true, data: backupRestoreResultSchema.parse(result) });
  }));
}
