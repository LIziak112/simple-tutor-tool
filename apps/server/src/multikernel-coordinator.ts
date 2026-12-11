import fs from 'node:fs';
import path from 'node:path';
import type { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import {
  KERNEL_ID_PATTERN,
  type ActorContext,
  type ActorOpaqueId,
  type NamespaceId,
  type OutboxEnvelopeV2,
  type PrincipalId,
  type RunAnchor,
  type RunId,
} from '@learning-kernel/core';
import { upgradeOutboxV1ToV2 } from '@learning-kernel/runtime';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  ProductRecoveryCoordinator,
  SqliteAuthorityStore,
  type ErasureLedgerRecord,
  type ErasureScope,
} from '@ownclass/authority-store';
import { SqliteAnnotationStore } from '@ownclass/annotation-store';
import { AuthorityBackedToolExecutor, computeDeterministicMemoryId, SqliteCognitiveStore } from '@ownclass/cognitive-core';
import { runIdToUuid } from './host-crypto-primitives.js';
import { hasCachedSqliteTable } from './host-stagec-kv.js';

function isValidKernelId(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 128 && KERNEL_ID_PATTERN.test(v);
}

const erasureRequest = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('run'), runId: z.custom<RunId>(isValidKernelId) }),
  z.object({
    scope: z.literal('subject'), learnerOpaqueId: z.custom<ActorOpaqueId>(isValidKernelId),
    erasedThroughSeq: z.number().int().nonnegative().optional(),
  }),
]);

const hostRunOriginRowSchema = z.object({
  namespace_id: z.string(),
  run_id: z.string(),
  learner_opaque_id: z.string(),
  origin_erasure_seq: z.number().int().nonnegative(),
  created_at_ms: z.number().int(),
});

type PortalHeaderReader = { req: { header: (name: string) => string | undefined } };

export type PrincipalBindingTarget = {
  readonly namespaceId: NamespaceId;
  readonly principalId: PrincipalId;
};

type MultiKernelCoordinatorDeps = {
  readonly app: Hono;
  readonly handle: RestartableOwnClassKernel;
  readonly databasePath: string;
  readonly authorityPath: string;
  readonly authorityStore?: SqliteAuthorityStore;
  readonly backupDir: string;
  readonly clock: { readonly nowIso: () => string };
  readonly isSystemAdmin: (actor: ActorContext) => boolean;
  readonly resolvePortalAndActor: (c: PortalHeaderReader) =>
    | { readonly ok: true; readonly actor: ActorContext }
    | { readonly ok: false; readonly status: 400 | 401; readonly message: string };
  readonly readJsonBounded: (req: Request) => Promise<
    | { readonly ok: true; readonly data: Record<string, unknown> }
    | { readonly ok: false; readonly status: ContentfulStatusCode; readonly message: string }
  >;
  readonly onAuthorityErasure?: () => void;
  readonly onBeforeAuthorityErasure?: (record: ErasureLedgerRecord) => void;
  readonly onKernelStoreReopened?: (reason: 'restore' | 'rollback' | 'finalized') => void;
};

export interface MultiKernelHostBundle {
  readonly inMemory: boolean;
  readonly authorityStore: SqliteAuthorityStore;
  readonly annotationStore: SqliteAnnotationStore;
  readonly cognitiveStore: SqliteCognitiveStore;
  readonly recoveryCoordinator: ProductRecoveryCoordinator;
  readonly toolExecutor: AuthorityBackedToolExecutor;
  resolveActorOpaqueId(actor: ActorContext): ActorOpaqueId;
  ensureActorOpaqueId(actor: ActorContext): Promise<ActorOpaqueId>;
  ensurePrincipalsBound(bindings: readonly PrincipalBindingTarget[]): Promise<void>;
  ensureHostPrincipalsBound(namespaceFilter?: NamespaceId): void;
  resolveRunOriginErasureSeq(runId: RunId, namespaceId?: NamespaceId): number;
  getWritableRunOrigin(actor: ActorContext, runId: RunId, authorizedAnchor?: RunAnchor): number | undefined;
  isCurrentRun(namespaceId: NamespaceId, runId: RunId): boolean;
  syncCognitiveOutboxForNamespace(namespaceId: NamespaceId): { readonly syncedCount: number; readonly cursor: string };
  replayAcceptedErasures(): void;
  restoreWithAuthority(
    backupName: string,
    kernelBackupPath: string,
  ): Promise<{ readonly newIncarnation: number; readonly replayedErasureCount: number }>;
  close(): void;
}

export function authorityStorePathForDatabase(databasePath: string, connection = databasePath): string {
  const authorityPath = (name: string) =>
    path.join(path.dirname(path.resolve(name)), path.parse(name).name + '.authority.db');
  const legacy = authorityPath(connection);
  return databasePath !== connection && fs.existsSync(legacy) ? legacy : authorityPath(databasePath);
}

const hostPrincipalRowSchema = z.object({
  namespace_id: z.string(),
  principal_id: z.string(),
});

export function createMultiKernelCoordinator(deps: MultiKernelCoordinatorDeps): MultiKernelHostBundle {
  const inMemory = deps.databasePath === ':memory:';
  const base = deps.authorityPath.slice(0, -'.authority.db'.length);
  const annotationPath = inMemory ? ':memory:' : base + '.annotation.db';
  const cognitivePath = inMemory ? ':memory:' : base + '.cognitive.db';

  const nowMs = () => Date.parse(deps.clock.nowIso()) || 1_700_000_000_000;
  const ownsAuthorityStore = deps.authorityStore === undefined;
  const authorityStore = deps.authorityStore ?? new SqliteAuthorityStore(deps.authorityPath, nowMs);
  let openedAnnotation: SqliteAnnotationStore | undefined;
  let openedCognitive: SqliteCognitiveStore | undefined;
  try {
    openedAnnotation = new SqliteAnnotationStore(annotationPath);
    openedCognitive = new SqliteCognitiveStore(cognitivePath);
  } catch (err) {
    openedCognitive?.close();
    openedAnnotation?.close();
    if (ownsAuthorityStore) authorityStore.close();
    throw err;
  }
  const annotationStore = openedAnnotation;
  const cognitiveStore = openedCognitive;
  const recoveryCoordinator = new ProductRecoveryCoordinator(authorityStore);
  const toolExecutor = new AuthorityBackedToolExecutor(authorityStore);

  function reconcileRunOriginsFromKernelDb(): void {
    const db = deps.handle.app.kernel.store.db;
    if (!hasCachedSqliteTable(db, 'host_run_origins')) return;
    const rows = z
      .array(hostRunOriginRowSchema)
      .parse(
        db
          .prepare(
            'SELECT namespace_id, run_id, learner_opaque_id, origin_erasure_seq, created_at_ms FROM host_run_origins',
          )
          .all(),
      );
    for (const row of rows) {
      if (!isValidKernelId(row.namespace_id) || !isValidKernelId(row.run_id) || !isValidKernelId(row.learner_opaque_id)) {
        continue;
      }
      const runId = row.run_id as RunId;
      if (authorityStore.getRunOriginErasureSeq(runId) !== undefined) continue;
      authorityStore.recordRunOriginErasureSeq({
        runId,
        namespaceId: row.namespace_id as NamespaceId,
        learnerOpaqueId: row.learner_opaque_id as ActorOpaqueId,
        originErasureSeq: row.origin_erasure_seq,
        nowMs: row.created_at_ms,
      });
    }
  }

  function resolveRunOriginErasureSeq(runId: RunId, namespaceId?: NamespaceId): number {
    const existing = authorityStore.getRunOriginErasureSeq(runId);
    if (existing !== undefined) return existing;
    const db = deps.handle.app.kernel.store.db;
    if (hasCachedSqliteTable(db, 'host_run_origins')) {
      const raw =
        namespaceId !== undefined
          ? db
              .prepare(
                'SELECT namespace_id, run_id, learner_opaque_id, origin_erasure_seq, created_at_ms FROM host_run_origins WHERE namespace_id = ? AND run_id = ?',
              )
              .get(namespaceId, runId)
          : db
              .prepare(
                'SELECT namespace_id, run_id, learner_opaque_id, origin_erasure_seq, created_at_ms FROM host_run_origins WHERE run_id = ? LIMIT 1',
              )
              .get(runId);
      const parsed = hostRunOriginRowSchema.safeParse(raw);
      if (
        parsed.success &&
        isValidKernelId(parsed.data.namespace_id) &&
        isValidKernelId(parsed.data.learner_opaque_id)
      ) {
        authorityStore.recordRunOriginErasureSeq({
          runId,
          namespaceId: parsed.data.namespace_id as NamespaceId,
          learnerOpaqueId: parsed.data.learner_opaque_id as ActorOpaqueId,
          originErasureSeq: parsed.data.origin_erasure_seq,
          nowMs: parsed.data.created_at_ms,
        });
        return parsed.data.origin_erasure_seq;
      }
    }
    return 0;
  }

  function collectUnboundHostPrincipals(namespaceFilter?: NamespaceId): PrincipalBindingTarget[] {
    const { kernel } = deps.handle.app;
    const db = kernel.store.db;
    const tables = new Set(
      z.array(z.string()).parse(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all()),
    );
    const pending: PrincipalBindingTarget[] = [];
    const seen = new Set<string>();
    const scanQuery = (sql: string, params: readonly string[]) => {
      for (const raw of db.prepare(sql).all(...params)) {
        const parsed = hostPrincipalRowSchema.safeParse(raw);
        if (!parsed.success) continue;
        const { namespace_id: ns, principal_id: pid } = parsed.data;
        if (!isValidKernelId(ns) || !isValidKernelId(pid)) continue;
        const key = `${ns}\n${pid}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const namespaceId = ns as NamespaceId;
        const principalId = pid as PrincipalId;
        if (kernel.engine.getPrincipalOpaqueId(namespaceId, principalId) === undefined) {
          pending.push({ namespaceId, principalId });
        }
      }
    };
    if (tables.has('host_students')) {
      if (namespaceFilter !== undefined) {
        scanQuery('SELECT namespace_id, student_id AS principal_id FROM host_students WHERE namespace_id = ?', [namespaceFilter]);
      } else {
        scanQuery('SELECT namespace_id, student_id AS principal_id FROM host_students', []);
      }
    }
    if (tables.has('host_accounts')) {
      if (namespaceFilter !== undefined) {
        scanQuery('SELECT namespace_id, account_id AS principal_id FROM host_accounts WHERE namespace_id = ?', [namespaceFilter]);
      } else {
        scanQuery('SELECT namespace_id, account_id AS principal_id FROM host_accounts', []);
      }
    }
    return pending;
  }

  function bindTargetsInMemory(targets: readonly PrincipalBindingTarget[]): number {
    const { engine } = deps.handle.app.kernel;
    let minted = 0;
    for (const target of targets) {
      if (engine.getPrincipalOpaqueId(target.namespaceId, target.principalId) === undefined) {
        engine.ensurePrincipalOpaqueId(target.namespaceId, target.principalId);
        minted += 1;
      }
    }
    return minted;
  }

  function ensureHostPrincipalsBound(namespaceFilter?: NamespaceId): void {
    const missing = collectUnboundHostPrincipals(namespaceFilter);
    if (missing.length === 0) return;
    deps.handle.app.kernel.withSynchronousPersistence(() => {
      bindTargetsInMemory(missing);
    });
  }

  function getWritableRunOrigin(actor: ActorContext, runId: RunId, authorizedAnchor?: RunAnchor): number | undefined {
    const anchor = deps.handle.app.kernel.engine.getRunAnchor(runId);
    if (
      !anchor ||
      (authorizedAnchor && anchor !== authorizedAnchor) ||
      anchor.namespaceId !== actor.namespaceId ||
      anchor.learnerId !== actor.principalId
    ) {
      return;
    }
    const originErasureSeq = resolveRunOriginErasureSeq(runId, anchor.namespaceId);
    if (
      authorityStore.isRunErased({ namespaceId: anchor.namespaceId, runId, learnerOpaqueId: anchor.learnerOpaqueId, originErasureSeq })
    ) {
      return;
    }
    return originErasureSeq;
  }

  function isCurrentRun(namespaceId: NamespaceId, runId: RunId): boolean {
    const anchor = deps.handle.app.kernel.engine.getRunAnchor(runId);
    return (
      anchor?.namespaceId === namespaceId &&
      !authorityStore.isRunErased({
        namespaceId, runId, learnerOpaqueId: anchor.learnerOpaqueId,
        originErasureSeq: resolveRunOriginErasureSeq(runId, namespaceId),
      })
    );
  }

  function forceKernelErasure(record: ErasureLedgerRecord, runIds: readonly RunId[]): void {
    const { kernel } = deps.handle.app;
    const removed = kernel.engine.forceEraseForAuthority({
      namespaceId: record.namespaceId, scope: record.scope,
      runOriginErasureSeq: (runId) => resolveRunOriginErasureSeq(runId, record.namespaceId),
      knownSubjectRunIds: runIds,
    });
    kernel.subsystems.forceEraseRuns(removed);
  }

  function erasureRunIds(record: ErasureLedgerRecord): readonly RunId[] {
    if (record.scope.scope === 'run') return [record.scope.runId];
    reconcileRunOriginsFromKernelDb();
    const { erasedThroughSeq, learnerOpaqueId } = record.scope;
    const origins = authorityStore.listRunOrigins(record.namespaceId, learnerOpaqueId);
    const known = new Map(origins.map((origin) => [origin.runId, origin.originErasureSeq]));
    const legacy = deps.handle.app.kernel.store.db
      .prepare('SELECT run_id FROM runs WHERE namespace_id = ? AND learner_opaque_id = ?')
      .pluck()
      .all(record.namespaceId, learnerOpaqueId) as RunId[];
    for (const runId of legacy) if (!known.has(runId)) known.set(runId, resolveRunOriginErasureSeq(runId, record.namespaceId));
    return [...known].filter(([, sequence]) => sequence <= erasedThroughSeq).map(([runId]) => runId);
  }

  function cognitiveErasureContext(record: ErasureLedgerRecord) {
    const runIds = erasureRunIds(record);
    const { kernel } = deps.handle.app;
    const facts = z
      .array(z.object({ fact_id: z.string(), learner_opaque_id: z.custom<ActorOpaqueId>(isValidKernelId) }))
      .parse(
        kernel.store.db
          .prepare(
            `SELECT facts.fact_id, runs.learner_opaque_id FROM facts JOIN runs USING (run_id)
             WHERE runs.namespace_id = ? AND runs.run_id IN (SELECT value FROM json_each(?))`,
          )
          .all(record.namespaceId, JSON.stringify(runIds)),
      );
    return {
      runIds,
      attemptRefs: runIds.map(runIdToUuid),
      legacyMemoryIds: facts.map(({ fact_id, learner_opaque_id }) =>
        computeDeterministicMemoryId({
          namespaceId: record.namespaceId, learnerOpaqueId: learner_opaque_id, sourceKind: 'kernel_fact',
          sourceRefId: fact_id, extractorRuleId: 'rule.fact_summary.v1',
        }),
      ),
    };
  }

  function applyLiveErasure(record: ErasureLedgerRecord): void {
    const { kernel } = deps.handle.app;
    const context = cognitiveErasureContext(record);
    deps.onBeforeAuthorityErasure?.(record);
    annotationStore.applyErasure(record, context.runIds);
    cognitiveStore.forceApplyErasure(record, context);
    kernel.withSynchronousPersistence(() => {
      forceKernelErasure(record, context.runIds);
      if (record.scope.scope === 'subject') {
        bindTargetsInMemory(collectUnboundHostPrincipals(record.namespaceId));
      }
    });
    deps.onAuthorityErasure?.();
    const ack = { eraseOpId: record.eraseOpId, scope: record.scope, purgedAtMs: nowMs() };
    for (const participantId of ['kernel.db', 'annotation.db', 'cognitive.db:authoritative']) {
      authorityStore.recordPurgeAck({ ...ack, participantId });
    }
    if (deps.onBeforeAuthorityErasure) authorityStore.recordPurgeAck({ ...ack, participantId: 'host-attachments' });
    kernel.store.db
      .prepare(
        `INSERT INTO kernel_meta_counters (counter_key, value) VALUES ('authorityErasureReplayV2', ?)
         ON CONFLICT(counter_key) DO UPDATE SET value = MAX(value, excluded.value)`,
      )
      .run(record.erasureSeq);
  }

  const startupInc = authorityStore.getCurrentIncarnation();
  if (startupInc > 1) {
    deps.handle.app.kernel.engine.setRestoreIncarnation(startupInc, true);
    deps.handle.app.kernel.subsystems.setRestoreIncarnation(startupInc, true);
  }

  const companionBackupPath = (backupName: string, suffix: string) =>
    path.join(path.resolve(deps.backupDir), `${backupName}.${suffix}`);

  let pendingKernelBackupPath: string | null = null;
  let currentRecoveryErasure:
    | { record: ErasureLedgerRecord; context: ReturnType<typeof cognitiveErasureContext> }
    | undefined;
  const recoveryErasureContext = (record: ErasureLedgerRecord) =>
    currentRecoveryErasure?.record === record ? currentRecoveryErasure.context : cognitiveErasureContext(record);
  let preRestoreKernelPath: string | null = null;

  recoveryCoordinator.registerAuthoritativeStore({
    storeId: 'kernel.db',
    restoreFromBackup: (_backupId: string, newIncarnation: number) => {
      preRestoreKernelPath = null;
      if (!pendingKernelBackupPath) throw new Error('Kernel backup path not set.');
      const rollback = `${deps.databasePath}.coord-pre-restore.bak`;
      deps.handle.backupToFile(rollback);
      preRestoreKernelPath = rollback;
      deps.handle.restoreFromFile(pendingKernelBackupPath);
      deps.handle.app.kernel.engine.setRestoreIncarnation(newIncarnation, true);
      deps.handle.app.kernel.subsystems.setRestoreIncarnation(newIncarnation, true);
      deps.onKernelStoreReopened?.('restore');
      reconcileRunOriginsFromKernelDb();
    },
    rollbackRestore: () => {
      if (preRestoreKernelPath) {
        if (!fs.existsSync(preRestoreKernelPath)) throw new Error('Kernel rollback snapshot is missing.');
        deps.handle.restoreFromFile(preRestoreKernelPath);
      }
      const currentIncarnation = authorityStore.getCurrentIncarnation();
      deps.handle.app.kernel.engine.setRestoreIncarnation(currentIncarnation, true);
      deps.handle.app.kernel.subsystems.setRestoreIncarnation(currentIncarnation, true);
      deps.onKernelStoreReopened?.('rollback');
      reconcileRunOriginsFromKernelDb();
      if (preRestoreKernelPath) {
        fs.rmSync(preRestoreKernelPath, { force: true });
        preRestoreKernelPath = null;
      }
    },
    forceApplyErasure: (record) => {
      currentRecoveryErasure = { record, context: cognitiveErasureContext(record) };
      const { context } = currentRecoveryErasure;
      deps.handle.app.kernel.withSynchronousPersistence(() => forceKernelErasure(record, context.runIds));
      deps.onAuthorityErasure?.();
    },
  });

  recoveryCoordinator.registerAuthoritativeStore(
    annotationStore.asRecoveryParticipant(
      (backupId) => companionBackupPath(backupId, 'annotation.db'),
      (record) => recoveryErasureContext(record).runIds,
    ),
  );
  recoveryCoordinator.registerAuthoritativeStore(
    cognitiveStore.asAuthoritativeRecoveryParticipant(
      (backupId) => companionBackupPath(backupId, 'cognitive.db'),
      (record) => {
        const context = recoveryErasureContext(record);
        currentRecoveryErasure = undefined;
        return context;
      },
    ),
  );

  function parseSeqCursor(cursor: string): number {
    const m = /^seq:(\d+)$/.exec(cursor);
    return m ? Number(m[1]) : 0;
  }

  function collectOutboxV2FromKernel(options?: {
    readonly namespaceId?: NamespaceId;
    readonly afterCursor?: string;
  }): { readonly entries: readonly OutboxEnvelopeV2[]; readonly nextCursor: string } {
    const afterSeq = parseSeqCursor(options?.afterCursor ?? 'seq:0');
    const filtered = deps.handle.app.kernel.engine.readOutboxSlice({
      ...(options?.namespaceId !== undefined ? { namespaceId: options.namespaceId } : {}),
      afterSeq,
    });
    const erasures = authorityStore.listAllErasures();
    const erasedRunIds = new Set<string>();
    const erasedLearnerMaxSeq = new Map<string, number>();
    for (const e of erasures) {
      if (e.scope.scope === 'run') {
        erasedRunIds.add(e.scope.runId);
      } else {
        const k = `${e.namespaceId}|${e.scope.learnerOpaqueId}`;
        const prev = erasedLearnerMaxSeq.get(k) ?? -1;
        if (e.scope.erasedThroughSeq > prev) {
          erasedLearnerMaxSeq.set(k, e.scope.erasedThroughSeq);
        }
      }
    }
    const { upgraded } = upgradeOutboxV1ToV2(
      filtered.map((o) => o.entry),
      (runId) => {
        const anchor = deps.handle.app.kernel.engine.getRunAnchor(runId);
        if (!anchor) return undefined;
        const immutableOriginSeq = resolveRunOriginErasureSeq(runId, anchor.namespaceId);
        return {
          learnerOpaqueId: anchor.learnerOpaqueId, authorityErasureSeq: immutableOriginSeq,
          specId: anchor.specId, specVersion: anchor.specVersion,
        };
      },
    );
    const safeEntries = upgraded.filter((env) => {
      if (env.kind !== 'fact') return true;
      if (erasedRunIds.has(env.runContext.runId)) return false;
      const erasedThrough = erasedLearnerMaxSeq.get(`${env.namespaceId}|${env.runContext.learnerOpaqueId}`);
      if (erasedThrough !== undefined && env.runContext.authorityErasureSeq <= erasedThrough) return false;
      return true;
    });
    const maxSeq = filtered.length > 0 ? filtered[filtered.length - 1]!.seq : afterSeq;
    return { entries: safeEntries, nextCursor: `seq:${maxSeq}` };
  }

  function syncCognitiveOutboxForNamespace(namespaceId: NamespaceId): {
    readonly syncedCount: number;
    readonly cursor: string;
  } {
    const prevCursor = cognitiveStore.getProjectionCursor(namespaceId);
    const { entries, nextCursor } = collectOutboxV2FromKernel({ namespaceId, afterCursor: prevCursor });
    if (entries.length > 0) {
      cognitiveStore.ingestOutboxV2Batch(entries);
    }
    if (nextCursor !== prevCursor) {
      cognitiveStore.setProjectionCursor(namespaceId, nextCursor, deps.clock.nowIso());
    }
    return { syncedCount: entries.length, cursor: nextCursor };
  }

  function resolveActorOpaqueId(actor: ActorContext): ActorOpaqueId {
    const { kernel } = deps.handle.app;
    const existing = kernel.engine.getPrincipalOpaqueId(actor.namespaceId, actor.principalId);
    if (existing !== undefined) return existing;
    return kernel.withSynchronousPersistence(
      () => kernel.engine.ensurePrincipalOpaqueId(actor.namespaceId, actor.principalId).actorOpaqueId,
    );
  }

  async function ensureActorOpaqueId(actor: ActorContext): Promise<ActorOpaqueId> {
    const { kernel } = deps.handle.app;
    const existing = kernel.engine.getPrincipalOpaqueId(actor.namespaceId, actor.principalId);
    if (existing !== undefined) return existing;
    const bound = await kernel.withCommitVisiblePersistence(() => ({
      ok: true as const,
      value: kernel.engine.ensurePrincipalOpaqueId(actor.namespaceId, actor.principalId).actorOpaqueId,
    }));
    return bound.value;
  }

  async function ensurePrincipalsBound(bindings: readonly PrincipalBindingTarget[]): Promise<void> {
    const { kernel } = deps.handle.app;
    const missing = bindings.filter(
      (b) => kernel.engine.getPrincipalOpaqueId(b.namespaceId, b.principalId) === undefined,
    );
    if (missing.length === 0) return;
    await kernel.withCommitVisiblePersistence(() => ({
      ok: bindTargetsInMemory(missing) > 0,
    }));
  }

  recoveryCoordinator.registerRebuildableProjection(
    cognitiveStore.asProjectionRecoveryParticipant((frozenSnapshotCursor) => {
      const { entries } = collectOutboxV2FromKernel({ afterCursor: frozenSnapshotCursor });
      return entries;
    }),
  );

  deps.app.get('/api/v3/outbox/v2', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    }
    const cursor = c.req.query('cursor');
    const rawLimit = c.req.query('limit');
    if (rawLimit !== undefined && (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1)) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid limit parameter.', retryable: false } },
        400,
      );
    }
    const limit = Math.min(200, rawLimit === undefined ? 50 : Number(rawLimit));
    const polled = await deps.handle.app.kernel.engine.pollOutboxSince(auth.actor, {
      ...(cursor ? { cursor } : {}),
      limit,
    });
    if (!polled.ok) {
      return c.json({ ok: false, error: polled.error }, polled.error.code === 'UNAUTHORIZED' ? 403 : 400);
    }

    const upgraded = upgradeOutboxV1ToV2(polled.value.entries, (runId) => {
      const anchor = deps.handle.app.kernel.engine.getRunAnchor(runId);
      if (!anchor) return undefined;
      return {
        learnerOpaqueId: anchor.learnerOpaqueId,
        authorityErasureSeq: resolveRunOriginErasureSeq(runId, anchor.namespaceId),
        specId: anchor.specId,
        specVersion: anchor.specVersion,
      };
    });
    return c.json({
      ok: true,
      value: {
        outboxVersion: 2, entries: upgraded.upgraded, quarantinedCount: upgraded.quarantined.length,
        nextCursor: polled.value.nextCursor,
      },
    });
  });

  deps.app.post('/api/v3/authority/replica-grant', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok || !deps.isSystemAdmin(auth.actor)) {
      return c.json(
        { ok: false, error: { code: 'UNAUTHORIZED', message: 'Admin privileges required for replica grant.', retryable: false } },
        403,
      );
    }
    const body = await deps.readJsonBounded(c.req.raw);
    if (!body.ok) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    }
    const learnerOpaqueId = body.data['learnerOpaqueId'];
    const participantId = body.data['participantId'];
    const rawGenerationSeq = body.data['generationSeq'] ?? 1;
    const runIdRaw = body.data['runId'];
    if (
      !isValidKernelId(learnerOpaqueId) ||
      !isValidKernelId(participantId) ||
      typeof rawGenerationSeq !== 'number' ||
      !Number.isInteger(rawGenerationSeq) ||
      rawGenerationSeq < 0 ||
      (runIdRaw !== undefined && !isValidKernelId(runIdRaw))
    ) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid replica grant parameters.', retryable: false } },
        400,
      );
    }
    const generationSeq = rawGenerationSeq;
    const grant = authorityStore.grantReplicaAccess({
      namespaceId: auth.actor.namespaceId,
      ...(typeof runIdRaw === 'string' ? { runId: runIdRaw as RunId } : {}),
      learnerOpaqueId: learnerOpaqueId as ActorOpaqueId,
      generationSeq,
      participantId,
      nowMs: nowMs(),
    });
    return c.json({ ok: grant.granted, value: grant }, grant.granted ? 200 : 409);
  });

  deps.app.post('/api/v3/authority/erasure', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok || !deps.isSystemAdmin(auth.actor)) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Admin privileges required.', retryable: false } }, 403);
    }
    const body = await deps.readJsonBounded(c.req.raw);
    if (!body.ok) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    }
    const requestedScope = erasureRequest.safeParse(body.data['scope']);
    const eraseOpId = body.data['eraseOpId'];
    if (!isValidKernelId(eraseOpId) || !requestedScope.success) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid eraseOpId or scope.', retryable: false } },
        400,
      );
    }
    const rawScope = requestedScope.data;
    return deps.handle.app.kernel.engine._withWriteLock('__authority_erasure__', () => {
      const existing = authorityStore.listAllErasures().find((record) => record.eraseOpId === eraseOpId);
      if (existing && existing.namespaceId !== auth.actor.namespaceId) {
        return c.json(
          { ok: false, error: { code: 'CONCURRENCY_CONFLICT', message: 'Erasure operation already exists.', retryable: false } },
          409,
        );
      }
      const nextWatermark = authorityStore.getLatestErasureSeq() + 1;
      const scope: ErasureScope =
        rawScope.scope === 'subject'
          ? {
              scope: 'subject',
              learnerOpaqueId: rawScope.learnerOpaqueId,
              erasedThroughSeq: Math.min(rawScope.erasedThroughSeq ?? nextWatermark, nextWatermark),
            }
          : rawScope;
      const accepted = authorityStore.acceptErasure({
        eraseOpId,
        namespaceId: auth.actor.namespaceId,
        scope,
        baselineParticipants: [
          'kernel.db',
          'annotation.db',
          'cognitive.db:authoritative',
          ...(deps.onBeforeAuthorityErasure ? ['host-attachments'] : []),
        ],
        nowMs: nowMs(),
      });
      const latest = existing ?? authorityStore.listAllErasures().find((e) => e.eraseOpId === eraseOpId);
      if (!latest) throw new Error('Accepted erasure record is missing.');
      applyLiveErasure(latest);
      const tombstone =
        latest.scope.scope === 'run'
          ? { kind: 'run_erased', runId: latest.scope.runId }
          : {
              kind: 'subject_erased', learnerOpaqueId: latest.scope.learnerOpaqueId,
              erasedThroughSeq: latest.scope.erasedThroughSeq,
            };
      return c.json({ ok: true, value: accepted, tombstone });
    });
  });

  deps.app.get('/api/v3/authority/erasure/:eraseOpId', (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok || !deps.isSystemAdmin(auth.actor)) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Admin privileges required.', retryable: false } }, 403);
    }
    const eraseOpId = c.req.param('eraseOpId');
    const owned = authorityStore
      .listAllErasures()
      .some((record) => record.eraseOpId === eraseOpId && record.namespaceId === auth.actor.namespaceId);
    return c.json({ ok: true, value: owned ? authorityStore.getErasureStatus(eraseOpId) : null });
  });

  return {
    inMemory,
    authorityStore,
    annotationStore,
    cognitiveStore,
    recoveryCoordinator,
    toolExecutor,
    resolveActorOpaqueId,
    ensureActorOpaqueId,
    ensurePrincipalsBound,
    ensureHostPrincipalsBound,
    resolveRunOriginErasureSeq,
    getWritableRunOrigin,
    isCurrentRun,
    syncCognitiveOutboxForNamespace,
    replayAcceptedErasures() {
      reconcileRunOriginsFromKernelDb();
      const db = deps.handle.app.kernel.store.db;
      const checkpoint = db
        .prepare("SELECT value FROM kernel_meta_counters WHERE counter_key = 'authorityErasureReplayV2'")
        .pluck()
        .get();
      for (const record of authorityStore.listAllErasures()) {
        const status = authorityStore.getErasureStatus(record.eraseOpId);
        if (
          typeof checkpoint !== 'number' ||
          record.erasureSeq > checkpoint ||
          status.missingParticipants.some((participant) =>
            ['kernel.db', 'annotation.db', 'cognitive.db:authoritative', 'host-attachments'].includes(participant),
          )
        ) {
          applyLiveErasure(record);
        }
      }
    },
    async restoreWithAuthority(backupName: string, kernelBackupPath: string) {
      if (inMemory) throw new Error('Cannot restore a file backup into an in-memory server.');
      const hasCompanionBackups =
        fs.existsSync(companionBackupPath(backupName, 'annotation.db')) &&
        fs.existsSync(companionBackupPath(backupName, 'cognitive.db'));

      if (hasCompanionBackups) {
        pendingKernelBackupPath = kernelBackupPath;
        try {
          const receipt = await recoveryCoordinator.restoreFromManifest(
            {
              backupId: backupName,
              takenFromFrozenSnapshotCursor: 'seq:0',
              blobLockedRevisions: {},
              createdAt: deps.clock.nowIso(),
            },
            nowMs(),
          );
          ensureHostPrincipalsBound();
          deps.onKernelStoreReopened?.('finalized');
          if (preRestoreKernelPath && fs.existsSync(preRestoreKernelPath)) {
            fs.rmSync(preRestoreKernelPath, { force: true });
            preRestoreKernelPath = null;
          }
          return { newIncarnation: receipt.newIncarnation, replayedErasureCount: receipt.replayedErasureCount };
        } finally {
          pendingKernelBackupPath = null;
        }
      }

      deps.handle.restoreFromFile(kernelBackupPath);
      const newInc = authorityStore.issueNextIncarnation(backupName, nowMs());
      deps.handle.app.kernel.engine.setRestoreIncarnation(newInc, true);
      deps.handle.app.kernel.subsystems.setRestoreIncarnation(newInc, true);
      deps.onKernelStoreReopened?.('restore');
      reconcileRunOriginsFromKernelDb();
      const erasures = authorityStore.listAllErasures();
      for (const e of erasures) {
        const context = cognitiveErasureContext(e);
        deps.onBeforeAuthorityErasure?.(e);
        forceKernelErasure(e, context.runIds);
        annotationStore.applyErasure(e, context.runIds);
        cognitiveStore.forceApplyErasure(e, context);
      }
      bindTargetsInMemory(collectUnboundHostPrincipals());
      deps.handle.app.kernel.store.persist(deps.handle.app.kernel.engine, deps.handle.app.kernel.subsystems);
      deps.onKernelStoreReopened?.('finalized');
      cognitiveStore.clearRebuildableProjections();
      const { entries: rebuiltEntries } = collectOutboxV2FromKernel({ afterCursor: 'seq:0' });
      if (rebuiltEntries.length > 0) {
        cognitiveStore.ingestOutboxV2Batch(rebuiltEntries);
        const byNs = new Map<NamespaceId, string>();
        for (const e of rebuiltEntries) byNs.set(e.namespaceId, e.cursor);
        for (const [ns, cur] of byNs.entries()) cognitiveStore.setProjectionCursor(ns, cur, deps.clock.nowIso());
      }
      return { newIncarnation: newInc, replayedErasureCount: erasures.length };
    },
    close() {
      cognitiveStore.close();
      annotationStore.close();
      authorityStore.close();
    },
  };
}
