import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ActorContext } from '@learning-kernel/core';
import {
  AI_MCP_LEASE_MINUTES,
  AI_TASK_ACTIVE_PER_QUESTION,
  AI_TASK_ALLOWED_ACTIONS,
  AI_TASK_DAILY_PER_STUDENT,
  AI_TASK_PENDING_PER_STUDENT,
  AI_TASK_QUEUE_BUCKETS,
  type AiTaskCreateRequest,
  type AiTaskPublic,
} from '@tutor/contract';
import {
  allowedActionsForChannel,
  configuredChannelBaseUrl,
  FormalAiTaskError,
  formalAiTaskRecordSchema,
  ownsMcpConnection,
  type FormalAiTaskLease,
  type FormalAiTaskRecord,
  type FormalAiTaskUnlockedRepo,
} from './formal-ai-task-context.js';

export const MATERIAL_WAIT_TIMEOUT_MS = 15_000;
export const AI_MCP_LEASE_MAX_TOTAL_MS = 60 * 60 * 1000;

const ACTIVE_QUOTA_STATUSES: ReadonlySet<AiTaskPublic['status']> = new Set([
  ...AI_TASK_QUEUE_BUCKETS.pending,
  ...AI_TASK_QUEUE_BUCKETS.processing,
]);

export function isFormalAiAwaitingMaterials(record: FormalAiTaskRecord, nowIso: string): boolean {
  return Boolean(
    record.awaitingMaterialsUntil !== null &&
      record.awaitingMaterialsUntil !== undefined &&
      Date.parse(record.awaitingMaterialsUntil) > Date.parse(nowIso),
  );
}

export function projectExpiredMcpLease(
  record: FormalAiTaskRecord,
  nowIso: string,
): { readonly changed: boolean; readonly record: FormalAiTaskRecord } {
  const nowMs = Date.parse(nowIso);
  const lease = record.lease;
  const expired =
    record.task.channel === 'mcp' &&
    record.task.status === 'claimed' &&
    lease !== null &&
    lease !== undefined &&
    (Date.parse(lease.leaseUntil) <= nowMs ||
      (lease.claimedAt !== undefined && Date.parse(lease.claimedAt) + AI_MCP_LEASE_MAX_TOTAL_MS <= nowMs));
  if (!expired) return { changed: false, record };
  return {
    changed: true,
    record: formalAiTaskRecordSchema.parse({
      ...record,
      task: {
        ...record.task,
        status: 'created',
        allowedActions: allowedActionsForChannel(record.task.channel, AI_TASK_ALLOWED_ACTIONS.created),
        updatedAt: nowIso,
      },
      lease: null,
    }),
  };
}

export function assertFormalAiChannelConfigured(
  db: Database.Database,
  actor: ActorContext,
  channel: AiTaskCreateRequest['channel'],
): void {
  const baseUrl = configuredChannelBaseUrl(channel);
  const sql =
    channel === 'inapp'
      ? `SELECT 1 FROM host_student_ai_connections
         WHERE namespace_id = ? AND student_id = ? AND base_url LIKE ? LIMIT 1`
      : `SELECT 1 FROM host_student_ai_connections
         WHERE namespace_id = ? AND student_id = ? AND base_url = ? LIMIT 1`;
  const found = db.prepare(sql).get(actor.namespaceId, actor.principalId, baseUrl);
  if (!found) {
    throw new FormalAiTaskError('AI_CONNECTION_REQUIRED', '请先配置所选 AI 通道。', 409);
  }
}

export function assertFormalAiTaskCreationQuota(
  records: readonly FormalAiTaskRecord[],
  input: {
    readonly attemptId: string;
    readonly questionId: string;
    readonly nowIso: string;
  },
): void {
  const dayKey = input.nowIso.slice(0, 10);
  let activeForQuestion = 0;
  let activeForStudent = 0;
  let dailyForStudent = 0;

  for (const record of records) {
    const task = projectExpiredMcpLease(record, input.nowIso).record.task;
    if (task.createdAt.slice(0, 10) === dayKey) {
      dailyForStudent += 1;
    }
    if (task.archivedAt !== null || !ACTIVE_QUOTA_STATUSES.has(task.status)) {
      continue;
    }
    activeForStudent += 1;
    if (task.attemptId === input.attemptId && task.questionId === input.questionId) {
      activeForQuestion += 1;
    }
  }

  if (activeForQuestion >= AI_TASK_ACTIVE_PER_QUESTION) {
    throw new FormalAiTaskError(
      'AI_TASK_LIMIT_REACHED',
      `本题进行中的 AI 任务已达上限（${AI_TASK_ACTIVE_PER_QUESTION} 个），请先完成或取消现有任务。`,
      429,
    );
  }
  if (activeForStudent >= AI_TASK_PENDING_PER_STUDENT) {
    throw new FormalAiTaskError(
      'AI_TASK_LIMIT_REACHED',
      `待处理 AI 任务总数已达上限（${AI_TASK_PENDING_PER_STUDENT} 个），请先完成或取消现有任务。`,
      429,
    );
  }
  if (dailyForStudent >= AI_TASK_DAILY_PER_STUDENT) {
    throw new FormalAiTaskError(
      'AI_TASK_LIMIT_REACHED',
      `今日 AI 任务创建次数已达上限（${AI_TASK_DAILY_PER_STUDENT} 次），请明日再试。`,
      429,
    );
  }
}

export function mintFormalAiMcpLease(input: {
  readonly connectionId: string;
  readonly nowIso: string;
  readonly priorClaimedAt?: string;
}): {
  readonly leaseToken: string;
  readonly leaseUntil: string;
  readonly lease: FormalAiTaskLease;
} {
  const nowMs = Date.parse(input.nowIso);
  const claimedAt = input.priorClaimedAt ?? input.nowIso;
  const maxDeadlineMs = Date.parse(claimedAt) + AI_MCP_LEASE_MAX_TOTAL_MS;
  if (maxDeadlineMs <= nowMs) {
    throw new FormalAiTaskError('AI_TASK_CONFLICT', 'MCP 租约累计占用已超过 60 分钟上限。', 409);
  }
  const nextUntilMs = Math.min(nowMs + AI_MCP_LEASE_MINUTES * 60_000, maxDeadlineMs);
  const leaseUntil = new Date(nextUntilMs).toISOString();
  const leaseToken = `stai_lease_${crypto.randomBytes(32).toString('base64url')}`;
  return {
    leaseToken,
    leaseUntil,
    lease: {
      tokenHash: crypto.createHash('sha256').update(leaseToken, 'utf8').digest('hex'),
      leaseUntil,
      connectionId: input.connectionId,
      claimedAt,
    },
  };
}

export function evaluateFormalAiMcpLease(input: {
  readonly db: Database.Database;
  readonly actor: ActorContext;
  readonly record: FormalAiTaskRecord;
  readonly leaseToken: string;
  readonly nowIso: string;
  readonly connectionId?: string;
}): {
  readonly connectionActive: boolean;
  readonly leaseMatches: boolean;
  readonly leaseExpired: boolean;
} {
  const providedHash = crypto.createHash('sha256').update(input.leaseToken, 'utf8').digest();
  const lease = input.record.lease;
  const storedHash =
    lease === null || lease === undefined ? null : Buffer.from(lease.tokenHash, 'hex');
  const leaseConnectionId = lease?.connectionId;
  const connectionActive =
    typeof leaseConnectionId === 'string' &&
    ownsMcpConnection(input.db, input.actor, leaseConnectionId);
  const connectionMatches =
    connectionActive &&
    (input.connectionId === undefined || leaseConnectionId === input.connectionId);
  const leaseMatches =
    input.record.task.status === 'claimed' &&
    connectionMatches &&
    storedHash !== null &&
    storedHash.length === providedHash.length &&
    crypto.timingSafeEqual(storedHash, providedHash);
  const nowMs = Date.parse(input.nowIso);
  const leaseExpired =
    lease !== null &&
    lease !== undefined &&
    (Date.parse(lease.leaseUntil) <= nowMs ||
      (lease.claimedAt !== undefined && Date.parse(lease.claimedAt) + AI_MCP_LEASE_MAX_TOTAL_MS <= nowMs));
  return { connectionActive, leaseMatches, leaseExpired };
}

export function renewFormalAiMcpLeaseUnlocked(
  repo: FormalAiTaskUnlockedRepo,
  actor: ActorContext,
  input: { readonly taskId: string; readonly leaseToken: string },
  connectionId?: string,
): { readonly leaseToken: string; readonly leaseUntil: string } {
  const record = repo.readRawRecord(actor, input.taskId);
  if (!record || record.task.channel !== 'mcp') {
    throw new FormalAiTaskError('NOT_FOUND', 'AI 任务不存在。', 404);
  }
  const nowIso = repo.deps.clock.nowIso();
  const check = evaluateFormalAiMcpLease({
    db: repo.deps.getDb(),
    actor,
    record,
    leaseToken: input.leaseToken,
    nowIso,
    ...(connectionId === undefined ? {} : { connectionId }),
  });
  if (!check.leaseMatches || check.leaseExpired || !record.lease) {
    throw new FormalAiTaskError('AI_TASK_CONFLICT', '租约无效或已过期，无法续期。', 409);
  }
  const minted = mintFormalAiMcpLease({
    connectionId: record.lease.connectionId,
    nowIso,
    priorClaimedAt: record.lease.claimedAt ?? record.task.updatedAt,
  });
  repo.persistRecord(
    actor,
    formalAiTaskRecordSchema.parse({
      ...record,
      lease: minted.lease,
    }),
  );
  return { leaseToken: minted.leaseToken, leaseUntil: minted.leaseUntil };
}

export interface FormalAiLeaseCoordinatorHost {
  nowIso(): string;
  isLocked(actor: ActorContext): boolean;
  scheduleExclusiveSweep(actor: ActorContext, sweep: () => void): void;
  readRawRecords(actor: ActorContext): readonly FormalAiTaskRecord[];
  readRawRecord(actor: ActorContext, taskId: string): FormalAiTaskRecord | null;
  persistRecord(actor: ActorContext, record: FormalAiTaskRecord): void;
  notifyWakeWorker(): void;
  runOutsideLock(fn: () => void): void;
}

export class FormalAiLeaseCoordinator {
  private readonly materialWaitTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly host: FormalAiLeaseCoordinatorHost) {}

  clearMaterialWaitTimer(taskId: string): void {
    const existing = this.materialWaitTimers.get(taskId);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.materialWaitTimers.delete(taskId);
    }
  }

  scheduleMaterialWaitTimer(taskId: string, delayMs = MATERIAL_WAIT_TIMEOUT_MS): void {
    this.clearMaterialWaitTimer(taskId);
    this.host.runOutsideLock(() => {
      const timer = setTimeout(() => {
        this.materialWaitTimers.delete(taskId);
        this.host.notifyWakeWorker();
      }, delayMs);
      timer.unref?.();
      this.materialWaitTimers.set(taskId, timer);
    });
  }

  wakeIfMaterialWaitExpired(records: readonly FormalAiTaskRecord[], nowIso: string): void {
    let shouldWake = false;
    const nowMs = Date.parse(nowIso);
    for (const record of records) {
      if (
        record.task.channel === 'inapp' &&
        record.task.status === 'created' &&
        record.awaitingMaterialsUntil !== null &&
        record.awaitingMaterialsUntil !== undefined &&
        Date.parse(record.awaitingMaterialsUntil) <= nowMs
      ) {
        this.clearMaterialWaitTimer(record.task.id);
        shouldWake = true;
      }
    }
    if (shouldWake) {
      this.host.notifyWakeWorker();
    }
  }

  reconcileRecordInLock(actor: ActorContext, record: FormalAiTaskRecord): FormalAiTaskRecord {
    const projected = projectExpiredMcpLease(record, this.host.nowIso());
    if (projected.changed) this.host.persistRecord(actor, projected.record);
    return projected.record;
  }

  private sweepExpiredLeasesUnlocked(actor: ActorContext): void {
    const nowIso = this.host.nowIso();
    for (const raw of this.host.readRawRecords(actor)) {
      const projected = projectExpiredMcpLease(raw, nowIso);
      if (projected.changed) this.host.persistRecord(actor, projected.record);
    }
  }

  private scheduleDeferredLeaseSweep(actor: ActorContext): void {
    this.host.scheduleExclusiveSweep(actor, () => {
      this.sweepExpiredLeasesUnlocked(actor);
    });
  }

  reconcileExpiredLeases(actor: ActorContext): void {
    const nowIso = this.host.nowIso();
    const rawRecords = this.host.readRawRecords(actor);
    this.wakeIfMaterialWaitExpired(rawRecords, nowIso);
    const expiredRecords: FormalAiTaskRecord[] = [];
    for (const raw of rawRecords) {
      const projected = projectExpiredMcpLease(raw, nowIso);
      if (projected.changed) expiredRecords.push(projected.record);
    }
    if (expiredRecords.length === 0) return;
    if (this.host.isLocked(actor)) {
      this.scheduleDeferredLeaseSweep(actor);
      return;
    }
    for (const next of expiredRecords) {
      this.host.persistRecord(actor, next);
    }
  }

  readReconciledRecord(actor: ActorContext, taskId: string): FormalAiTaskRecord | null {
    const raw = this.host.readRawRecord(actor, taskId);
    if (!raw) return null;
    const projected = projectExpiredMcpLease(raw, this.host.nowIso());
    if (!projected.changed) return raw;
    if (this.host.isLocked(actor)) {
      this.scheduleDeferredLeaseSweep(actor);
      return projected.record;
    }
    this.host.persistRecord(actor, projected.record);
    return projected.record;
  }

  listReconciledRecords(actor: ActorContext): readonly FormalAiTaskRecord[] {
    const nowIso = this.host.nowIso();
    const locked = this.host.isLocked(actor);
    let sawExpired = false;
    const result = this.host.readRawRecords(actor).map((raw) => {
      const projected = projectExpiredMcpLease(raw, nowIso);
      if (!projected.changed) return raw;
      sawExpired = true;
      if (!locked) this.host.persistRecord(actor, projected.record);
      return projected.record;
    });
    if (sawExpired && locked) this.scheduleDeferredLeaseSweep(actor);
    this.wakeIfMaterialWaitExpired(result, nowIso);
    return result;
  }
}
