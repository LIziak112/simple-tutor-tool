import { annotationDocSchema, annotationPhaseSchema, historicalAnnotationSchema } from '@tutor/contract';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { runIdToUuid } from './contract-dto-builders.js';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
  KERNEL_ID_PATTERN,
  computeJcsDigest,
  type ActorContext,
  type ActorOpaqueId,
  type NamespaceId,
  type NodeId,
  type OutboxEnvelopeV2,
  type RunAnchor,
  type RunId,
  type VersionedDigest,
} from '@learning-kernel/core';
import { upgradeOutboxV1ToV2 } from '@learning-kernel/runtime';
import { readableInkPngSize, type RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  ProductRecoveryCoordinator,
  SqliteAuthorityStore,
  type ErasureScope,
  type ErasureLedgerRecord,
} from '@ownclass/authority-store';
import {
  SqliteAnnotationStore,
  type MergeAnnotationDraftResult,
  type VersionedAnnotationDraft,
} from '@ownclass/annotation-store';
import {
  AuthorityBackedToolExecutor,
  computeDeterministicMemoryId,
  ExplorationTrailViewSchema,
  SqliteCognitiveStore,
  evaluateIttPromotionGate,
} from '@ownclass/cognitive-core';

const annotationAnchor = z.string().min(1);
const textMarks = z.array(z.strictObject({
  id: z.string(),
  kind: z.enum(['highlight', 'callout', 'underline']),
  range: z.tuple([z.number(), z.number()]),
  note: z.string().optional(),
}));
const inkStroke = z.strictObject({
  strokeId: z.string().min(1),
  tool: z.enum(['pen', 'highlighter']),
  color: z.string(),
  width: z.number().positive(),
  points: z.array(z.strictObject({
    x: z.number(), y: z.number(), pressure: z.number(), timestampMs: z.number(),
  })).min(1),
  layoutRevision: z.number().int().nonnegative().optional(),
  deleted: z.boolean().optional(),
});
const inkStrokes = z.array(inkStroke);
const legacyTextAnnotation = z.strictObject({ anchorTargetId: annotationAnchor, marks: textMarks });
const extensionInkAnnotation = z.strictObject({ anchorTargetId: annotationAnchor, marks: inkStrokes.min(1) });
const nativeInkAnnotation = z.strictObject({
  anchorTargetId: annotationAnchor,
  logicalWidth: z.literal(1000).optional(),
  marks: textMarks.optional(),
  strokes: z.array(inkStroke.extend({
    coordinateHeight: z.number().positive().optional(),
    placement: z.strictObject({
      key: z.string().regex(/^sha256:jcs-v1:[a-f0-9]{64}$/),
      x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive(),
    }).optional(),
  })),
});

const declaredAnnotationFormat = z.object({
  anchorTargetId: annotationAnchor,
  format: z.string().min(1).refine(format => format.trim() === format),
  marks: z.array(z.unknown()),
});

const erasureRequest = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('run'), runId: z.custom<RunId>(isValidKernelId) }),
  z.object({
    scope: z.literal('subject'),
    learnerOpaqueId: z.custom<ActorOpaqueId>(isValidKernelId),
    erasedThroughSeq: z.number().int().nonnegative().optional(),
  }),
]);

function canReplaceOpaqueAnnotation(previous: VersionedAnnotationDraft, request: VersionedAnnotationDraft) {
  if (previous.payloadSchemaVersion !== request.payloadSchemaVersion) return false;
  if (isDeepStrictEqual(previous.draft, request.draft)) return true;

  const existing = declaredAnnotationFormat.safeParse(previous.draft);
  const incoming = declaredAnnotationFormat.safeParse(request.draft);
  return existing.success && incoming.success
    && existing.data.format === incoming.data.format
    && existing.data.anchorTargetId === incoming.data.anchorTargetId;
}

function decodeNativeAnnotation(record: VersionedAnnotationDraft) {
  if (record.payloadSchemaVersion !== 1) return undefined;
  const native = nativeInkAnnotation.safeParse(record.draft);
  if (native.success) return native.data;
  // An empty marks array is ambiguous. Keep it on the text side; ink can be
  // cleared explicitly via top-level strokes: [] or marked deleted by the extension.
  const text = legacyTextAnnotation.safeParse(record.draft);
  if (text.success) return { ...text.data, strokes: undefined, logicalWidth: undefined };
  const extension = extensionInkAnnotation.safeParse(record.draft);
  if (extension.success) return {
    anchorTargetId: extension.data.anchorTargetId, marks: undefined, strokes: extension.data.marks, logicalWidth: undefined,
  };
  return undefined;
}

function mergeNativeAnnotation(previous: VersionedAnnotationDraft, request: VersionedAnnotationDraft): MergeAnnotationDraftResult {
  const existing = decodeNativeAnnotation(previous);
  const incoming = decodeNativeAnnotation(request);
  // Same protocol version does not identify the extension's document format.
  if (!existing && !incoming && canReplaceOpaqueAnnotation(previous, request)) {
    return { status: 'merged', draft: request.draft };
  }
  if (!existing || !incoming || existing.anchorTargetId !== incoming.anchorTargetId) {
    return { status: 'draft_format_conflict' };
  }
  const marks = incoming.marks ?? existing.marks;
  const strokes = incoming.strokes ?? existing.strokes;
  if (marks === undefined || strokes === undefined) return { status: 'merged', draft: request.draft };
  const logicalWidth = incoming.logicalWidth ?? existing.logicalWidth;
  return { status: 'merged', draft: {
    anchorTargetId: incoming.anchorTargetId, marks, strokes,
    ...(logicalWidth === undefined ? {} : { logicalWidth }),
  } };
}

function checkedHistoricalAnnotation(raw: unknown, requestedPhase: 'scratch' | 'correction') {
  if (raw === undefined) return {};
  const parsed = historicalAnnotationSchema.safeParse(raw);
  if (!parsed.success || parsed.data.phase !== requestedPhase) return { issue: 'Stored annotation does not match its original phase or versioned schema.' };
  const { base, layout, sourceResponseId, document, access, sealedAt } = parsed.data;
  if (layout && (layout.questionRevisionId !== sourceResponseId
    || Math.ceil(layout.cssWidth * layout.pixelRatio) !== base.width
    || Math.ceil(layout.cssHeight * layout.pixelRatio) !== base.height)) {
    return { issue: 'Stored annotation layout is bound to a different frozen response revision or base geometry.' };
  }
  if (access === 'editable' && (!layout || sealedAt !== null)) return { issue: 'Stored annotation layout or sealed state does not permit edits.' };
  const bytes = Buffer.from(base.pngBase64, 'base64');
  const png = readableInkPngSize(bytes);
  if (!png || png.width !== base.width || png.height !== base.height
    || document.baseWidth !== base.width || document.baseHeight !== base.height
    || createHash('sha256').update(bytes).digest('hex') !== base.sha256) {
    return { issue: 'Stored annotation PNG cannot be decoded or does not match its original base.' };
  }
  return { historical: parsed.data };
}

export interface MultiKernelHostDeps {
  readonly app: Hono;
  readonly handle: RestartableOwnClassKernel;
  readonly databasePath: string;
  readonly authorityPath: string;
  readonly backupDir: string;
  readonly clock: { readonly nowIso: () => string };
  readonly authorizeLearningRead: (actor: ActorContext, runId: RunId) => Promise<boolean>;
  readonly authorizeLearningWrite: (actor: ActorContext, runId: RunId) => Promise<void>;
  readonly isSystemAdmin: (actor: ActorContext) => boolean;
  readonly resolvePortalAndActor: (c: any) =>
    | { readonly ok: true; readonly actor: ActorContext }
    | { readonly ok: false; readonly status: 400 | 401; readonly message: string };
  readonly readJsonBounded: (req: Request) => Promise<
    | { readonly ok: true; readonly data: Record<string, unknown> }
    | { readonly ok: false; readonly status: ContentfulStatusCode; readonly message: string }
  >;
  readonly onAuthorityErasure?: () => void;
  readonly onBeforeAuthorityErasure?: (record: ErasureLedgerRecord) => void;
  readonly onKernelStoreReopened?: () => void;
}

export interface MultiKernelHostBundle {
  readonly authorityStore: SqliteAuthorityStore;
  readonly annotationStore: SqliteAnnotationStore;
  readonly cognitiveStore: SqliteCognitiveStore;
  readonly recoveryCoordinator: ProductRecoveryCoordinator;
  readonly toolExecutor: AuthorityBackedToolExecutor;
  resolveActorOpaqueId(actor: ActorContext): ActorOpaqueId;
  getWritableRunOrigin(actor: ActorContext, runId: RunId, authorizedAnchor?: RunAnchor): number | undefined;
  replayAcceptedErasures(): void;
  backupCompanionStores(backupName: string): void;
  restoreWithAuthority(
    backupName: string,
    kernelBackupPath: string
  ): Promise<{ readonly newIncarnation: number; readonly replayedErasureCount: number }>;
  close(): void;
}

const MAX_TOOL_TTL_MS = 3_600_000;
const MIN_TOOL_TTL_MS = 1_000;

function isValidKernelId(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 128 && KERNEL_ID_PATTERN.test(v);
}

function isReservedChatTranscriptId(id: string): boolean {
  return ['ai_task_', 'attempt_review_', 'learning-report:', 'v2-history:'].some(prefix => id.startsWith(prefix));
}

export function authorityStorePathForDatabase(databasePath: string, connection = databasePath): string {
  const authorityPath = (name: string) => path.join(path.dirname(path.resolve(name)), path.parse(name).name + '.authority.db');
  // On POSIX, existing URI-based instances may already have companions with a literal "file:" prefix.
  const legacy = authorityPath(connection);
  return databasePath !== connection && fs.existsSync(legacy) ? legacy : authorityPath(databasePath);
}

export function mountMultiKernelHostRoutes(deps: MultiKernelHostDeps): MultiKernelHostBundle {
  const inMemory = deps.databasePath === ':memory:';
  const base = deps.authorityPath.slice(0, -'.authority.db'.length);
  const annotationPath = inMemory ? ':memory:' : base + '.annotation.db';
  const cognitivePath = inMemory ? ':memory:' : base + '.cognitive.db';

  const nowMs = () => Date.parse(deps.clock.nowIso()) || 1_700_000_000_000;
  const authorityStore = new SqliteAuthorityStore(deps.authorityPath, nowMs);
  const annotationStore = new SqliteAnnotationStore(annotationPath);
  const cognitiveStore = new SqliteCognitiveStore(cognitivePath);
  const recoveryCoordinator = new ProductRecoveryCoordinator(authorityStore);
  const toolExecutor = new AuthorityBackedToolExecutor(authorityStore);

  function getWritableRunOrigin(actor: ActorContext, runId: RunId, authorizedAnchor?: RunAnchor): number | undefined {
    const anchor = deps.handle.app.kernel.engine.getRunAnchor(runId);
    if (!anchor || (authorizedAnchor && anchor !== authorizedAnchor)
      || anchor.namespaceId !== actor.namespaceId || anchor.learnerId !== actor.principalId) return;
    const originErasureSeq = authorityStore.getRunOriginErasureSeq(runId) ?? 0;
    if (authorityStore.isRunErased({ namespaceId: anchor.namespaceId, runId, learnerOpaqueId: anchor.learnerOpaqueId, originErasureSeq })) return;
    return originErasureSeq;
  }

  function isCurrentRun(namespaceId: NamespaceId, runId: RunId): boolean {
    const anchor = deps.handle.app.kernel.engine.getRunAnchor(runId);
    return anchor?.namespaceId === namespaceId && !authorityStore.isRunErased({
      namespaceId, runId, learnerOpaqueId: anchor.learnerOpaqueId,
      originErasureSeq: authorityStore.getRunOriginErasureSeq(runId) ?? 0,
    });
  }

  function forceKernelErasure(record: ErasureLedgerRecord, runIds: readonly RunId[]): void {
    const { kernel } = deps.handle.app;
    const removed = kernel.engine.forceEraseForAuthority({
      namespaceId: record.namespaceId,
      scope: record.scope,
      runOriginErasureSeq: runId => authorityStore.getRunOriginErasureSeq(runId),
      knownSubjectRunIds: runIds,
    });
    kernel.subsystems.forceEraseRuns(removed);
  }

  function erasureRunIds(record: ErasureLedgerRecord): readonly RunId[] {
    if (record.scope.scope === 'run') return [record.scope.runId];
    const { erasedThroughSeq, learnerOpaqueId } = record.scope;
    const origins = authorityStore.listRunOrigins(record.namespaceId, learnerOpaqueId);
    const known = new Map(origins.map(origin => [origin.runId, origin.originErasureSeq]));
    const legacy = deps.handle.app.kernel.store.db.prepare('SELECT run_id FROM runs WHERE namespace_id = ? AND learner_opaque_id = ?')
      .pluck().all(record.namespaceId, learnerOpaqueId) as RunId[];
    for (const runId of legacy) if (!known.has(runId)) known.set(runId, 0);
    return [...known].filter(([, sequence]) => sequence <= erasedThroughSeq).map(([runId]) => runId);
  }

  function cognitiveErasureContext(record: ErasureLedgerRecord) {
    const runIds = erasureRunIds(record);
    const { kernel } = deps.handle.app;
    const facts = z.array(z.object({ fact_id: z.string(), learner_opaque_id: z.custom<ActorOpaqueId>(isValidKernelId) }))
      .parse(kernel.store.db.prepare(`SELECT facts.fact_id, runs.learner_opaque_id FROM facts JOIN runs USING (run_id)
        WHERE runs.namespace_id = ? AND runs.run_id IN (SELECT value FROM json_each(?))`)
        .all(record.namespaceId, JSON.stringify(runIds)));
    return {
      runIds,
      attemptRefs: runIds.map(runIdToUuid),
      legacyMemoryIds: facts.map(({ fact_id, learner_opaque_id }) => computeDeterministicMemoryId({
        namespaceId: record.namespaceId, learnerOpaqueId: learner_opaque_id,
        sourceKind: 'kernel_fact', sourceRefId: fact_id, extractorRuleId: 'rule.fact_summary.v1',
      })),
    };
  }

  function applyLiveErasure(record: ErasureLedgerRecord): void {
    const { kernel } = deps.handle.app;
    const context = cognitiveErasureContext(record);
    deps.onBeforeAuthorityErasure?.(record);
    annotationStore.applyErasure(record, context.runIds);
    cognitiveStore.forceApplyErasure(record, context);
    kernel.withSynchronousPersistence(() => forceKernelErasure(record, context.runIds));
    deps.onAuthorityErasure?.();
    const ack = { eraseOpId: record.eraseOpId, scope: record.scope, purgedAtMs: nowMs() };
    for (const participantId of ['kernel.db', 'annotation.db', 'cognitive.db:authoritative']) {
      authorityStore.recordPurgeAck({ ...ack, participantId });
    }
    if (deps.onBeforeAuthorityErasure) authorityStore.recordPurgeAck({ ...ack, participantId: 'host-attachments' });
    kernel.store.db.prepare(`INSERT INTO kernel_meta_counters (counter_key, value) VALUES ('authorityErasureReplayV2', ?)
      ON CONFLICT(counter_key) DO UPDATE SET value = MAX(value, excluded.value)`).run(record.erasureSeq);
  }

  const startupInc = authorityStore.getCurrentIncarnation();
  if (startupInc > 1) {
    deps.handle.app.kernel.engine.setRestoreIncarnation(startupInc, true);
    deps.handle.app.kernel.subsystems.setRestoreIncarnation(startupInc, true);
  }

  const companionBackupPath = (backupName: string, suffix: string) =>
    path.join(path.resolve(deps.backupDir), `${backupName}.${suffix}`);

  // P0-3 FIX: Register kernel.db itself inside ProductRecoveryCoordinator so all 3 authoritative DBs
  // restore and roll back atomically together (eliminating split-brain on mid-restore failure).
  let pendingKernelBackupPath: string | null = null;
  let currentRecoveryErasure: { record: ErasureLedgerRecord; context: ReturnType<typeof cognitiveErasureContext> } | undefined;
  const recoveryErasureContext = (record: ErasureLedgerRecord) =>
    currentRecoveryErasure?.record === record ? currentRecoveryErasure.context : cognitiveErasureContext(record);
  let preRestoreKernelPath: string | null = null;
  recoveryCoordinator.registerAuthoritativeStore({
    storeId: 'kernel.db',
    restoreFromBackup: (_backupId: string, newIncarnation: number) => {
      // A failure before the new rollback image exists must leave the current database alone.
      preRestoreKernelPath = null;
      if (!pendingKernelBackupPath) throw new Error('Kernel backup path not set.');
      const rollback = `${deps.databasePath}.coord-pre-restore.bak`;
      deps.handle.backupToFile(rollback);
      preRestoreKernelPath = rollback;
      deps.handle.restoreFromFile(pendingKernelBackupPath);
      deps.handle.app.kernel.engine.setRestoreIncarnation(newIncarnation, true);
      deps.handle.app.kernel.subsystems.setRestoreIncarnation(newIncarnation, true);
      deps.onKernelStoreReopened?.();
    },
    rollbackRestore: () => {
      if (preRestoreKernelPath) {
        if (!fs.existsSync(preRestoreKernelPath)) throw new Error('Kernel rollback snapshot is missing.');
        deps.handle.restoreFromFile(preRestoreKernelPath);
      }
      // Authority incarnations never roll back, including when preparation itself failed.
      const currentIncarnation = authorityStore.getCurrentIncarnation();
      deps.handle.app.kernel.engine.setRestoreIncarnation(currentIncarnation, true);
      deps.handle.app.kernel.subsystems.setRestoreIncarnation(currentIncarnation, true);
      deps.onKernelStoreReopened?.();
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
    annotationStore.asRecoveryParticipant((backupId) => companionBackupPath(backupId, 'annotation.db'), record => recoveryErasureContext(record).runIds)
  );
  recoveryCoordinator.registerAuthoritativeStore(
    cognitiveStore.asAuthoritativeRecoveryParticipant((backupId) => companionBackupPath(backupId, 'cognitive.db'), record => {
      const context = recoveryErasureContext(record);
      currentRecoveryErasure = undefined;
      return context;
    })
  );
  function parseSeqCursor(cursor: string): number {
    const m = /^seq:(\d+)$/.exec(cursor);
    return m ? Number(m[1]) : 0;
  }

  /** P0-2 & P1-3: O(delta) OutboxEnvelopeV2 reader using immutable run_erasure_origins (NEVER dynamic latestErasureSeq!). */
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
        // Immutable creation-time originErasureSeq (fail-closed 0 for legacy runs without recorded origin)
        const immutableOriginSeq = authorityStore.getRunOriginErasureSeq(runId) ?? 0;
        return {
          learnerOpaqueId: anchor.learnerOpaqueId,
          authorityErasureSeq: immutableOriginSeq,
          specId: anchor.specId,
          specVersion: anchor.specVersion,
        };
      }
    );
    // Zero-resurrection filter: never project facts for runs or subjects erased through >= immutableOriginSeq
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

  function syncCognitiveOutboxForNamespace(namespaceId: NamespaceId): { readonly syncedCount: number; readonly cursor: string } {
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

  /** P0-3 & P1-3: Single authoritative A5 opaque ID via KernelEngine (persisted immediately on first allocation). */
  function resolveActorOpaqueId(actor: ActorContext): ActorOpaqueId {
    const { kernel } = deps.handle.app;
    const existing = kernel.engine.getPrincipalOpaqueId(actor.namespaceId, actor.principalId);
    return existing ?? kernel.withSynchronousPersistence(() => kernel.engine.ensurePrincipalOpaqueId(actor.namespaceId, actor.principalId).actorOpaqueId);
  }

  recoveryCoordinator.registerRebuildableProjection(
    cognitiveStore.asProjectionRecoveryParticipant((frozenSnapshotCursor) => {
      const { entries } = collectOutboxV2FromKernel({ afterCursor: frozenSnapshotCursor });
      return entries;
    })
  );

  /** P0-1 FIX: Authorize runId & nodeId via KernelEngine.getView and resolve real A5 learnerOpaqueId. */
  async function authorizeRunNodeAndResolveOpaqueId(
    actor: ActorContext,
    runIdRaw: string,
    nodeIdRaw: string
  ): Promise<
    | { readonly ok: true; readonly runId: RunId; readonly nodeId: NodeId; readonly learnerOpaqueId: ActorOpaqueId; readonly writable: boolean }
    | { readonly ok: false; readonly status: ContentfulStatusCode; readonly message: string }
  > {
    if (!isValidKernelId(runIdRaw) || !isValidKernelId(nodeIdRaw)) {
      return { ok: false, status: 400, message: 'Invalid runId or nodeId format.' };
    }
    const runId = runIdRaw as RunId;
    const nodeId = nodeIdRaw as NodeId;
    if (!await deps.authorizeLearningRead(actor, runId)) return { ok: false, status: 403, message: 'Learning access was revoked.' };
    const viewRes = await deps.handle.app.kernel.engine.getView(actor, runId);
    if (!viewRes.ok) {
      const status: ContentfulStatusCode = viewRes.error.code === 'UNAUTHORIZED' ? 403 : 404;
      return { ok: false, status, message: viewRes.error.message };
    }
    const node = viewRes.value.nodes?.[nodeId];
    if (!node) {
      return { ok: false, status: 404, message: `Node "${nodeId}" not found in run "${runId}".` };
    }
    const anchor = deps.handle.app.kernel.engine.getRunAnchor(runId);
    if (!anchor || !isCurrentRun(actor.namespaceId, runId)) {
      return { ok: false, status: 404, message: `Run "${runId}" not found.` };
    }
    return { ok: true, runId, nodeId, learnerOpaqueId: anchor.learnerOpaqueId, writable: node.allowedCommands.includes('submit_delivery') };
  }

  // 1. Independent Node Annotation Store Routes (P0-1 hardened: Guard + node membership + A5 opaqueId + server-derived originErasureSeq)
  deps.app.get('/api/v3/annotations/:runId/:nodeId', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const check = await authorizeRunNodeAndResolveOpaqueId(auth.actor, c.req.param('runId'), c.req.param('nodeId'));
    if (!check.ok) {
      return c.json({ ok: false, error: { code: check.status === 403 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: check.message, retryable: false } }, check.status);
    }
    const scopeKey = `${auth.actor.namespaceId}|${check.learnerOpaqueId}|${check.runId}|${check.nodeId}`;
    const phase = annotationPhaseSchema.safeParse(c.req.query('phase') ?? 'scratch');
    if (!phase.success) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid annotation phase.', retryable: false } }, 400);
    const { historical, issue } = checkedHistoricalAnnotation(annotationStore.getHistoricalAnnotation(scopeKey, phase.data), phase.data);
    const record = phase.data === 'scratch' ? annotationStore.getAnnotation(scopeKey) : undefined;
    c.header('Cache-Control', 'private, no-store');
    return c.json({ ok: true, value: {
      ...(record ?? { revision: historical?.sourceRevision ?? 0, draft: historical?.document ?? null }),
      ...(historical ? { historical } : {}),
      ...(issue ? { historicalIssue: issue } : {}),
    } });
  });

  deps.app.post('/api/v3/annotations/:runId/:nodeId', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const body = await deps.readJsonBounded(c.req.raw);
    if (!body.ok) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    }
    const expectedRevision = Number(body.data['expectedRevision']);
    const mutationId = String(body.data['mutationId'] ?? '');
    const payloadSchemaVersion = Number(body.data['payloadSchemaVersion'] ?? 1);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0 || !isValidKernelId(mutationId)
      || !Number.isSafeInteger(payloadSchemaVersion) || payloadSchemaVersion < 1 || body.data['draft'] === undefined) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid annotation draft or revision.', retryable: false } },
        400
      );
    }
    return deps.handle.app.kernel.engine._withWriteLock(c.req.param('runId'), async () => {
      const check = await authorizeRunNodeAndResolveOpaqueId(auth.actor, c.req.param('runId'), c.req.param('nodeId'));
      if (!check.ok) {
        return c.json({ ok: false, error: { code: check.status === 403 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: check.message, retryable: false } }, check.status);
      }
      await deps.authorizeLearningWrite(auth.actor, check.runId);
      const serverOriginErasureSeq = getWritableRunOrigin(auth.actor, check.runId);
      if (serverOriginErasureSeq === undefined) {
        return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'This run cannot be edited by this actor.', retryable: false } }, 403);
      }
      const db = deps.handle.app.kernel.store.db;
      if (!check.writable || db.prepare('SELECT 1 FROM host_learning_attempts WHERE namespace_id=? AND run_id=? AND submitted_at IS NOT NULL').get(auth.actor.namespaceId, check.runId)) {
        return c.json({ ok: false, error: { code: 'CONCURRENCY_CONFLICT', message: 'Annotation is read only.', retryable: false } }, 409);
      }
      const scopeKey = `${auth.actor.namespaceId}|${check.learnerOpaqueId}|${check.runId}|${check.nodeId}`;
      const { historical, issue } = checkedHistoricalAnnotation(annotationStore.getHistoricalAnnotation(scopeKey, 'scratch'), 'scratch');
      if (issue) return c.json({ ok: false, error: { code: 'CONCURRENCY_CONFLICT', message: issue, retryable: false } }, 409);
      let draft: unknown = body.data['draft'];
      if (historical) {
        const inProgress = db.prepare('SELECT 1 FROM host_learning_attempts WHERE namespace_id=? AND run_id=? AND student_id=? AND submitted_at IS NULL')
          .get(auth.actor.namespaceId, check.runId, auth.actor.principalId);
        if (historical.access !== 'editable' || !inProgress) {
          return c.json({ ok: false, error: { code: 'CONCURRENCY_CONFLICT', message: 'Historical annotation is read only.', retryable: false } }, 409);
        }
        const parsed = annotationDocSchema.safeParse(draft);
        if (!parsed.success || parsed.data.baseWidth !== historical.base.width || parsed.data.baseHeight !== historical.base.height) {
          return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Draft must use the verified original base geometry.', retryable: false } }, 400);
        }
        draft = parsed.data;
      }
      const res = annotationStore.saveAnnotation({
        scopeKey,
        namespaceId: auth.actor.namespaceId,
        learnerOpaqueId: check.learnerOpaqueId,
        runId: check.runId,
        nodeId: check.nodeId,
        originErasureSeq: serverOriginErasureSeq,
        expectedRevision,
        mutationId,
        payloadSchemaVersion,
        ...(historical
          ? { initialRevision: historical.sourceRevision }
          : { mergeDraft: (previous: VersionedAnnotationDraft) => mergeNativeAnnotation(previous, { payloadSchemaVersion, draft }) }),
        draft,
        nowMs: nowMs(),
      });
      if (res.status === 'draft_format_conflict') {
        return c.json({ ok: false, error: {
          code: 'CONCURRENCY_CONFLICT', message: 'Existing annotation draft is incompatible with this edit.', retryable: false,
        } }, 409);
      }
      const status: ContentfulStatusCode = res.status === 'saved' ? 200 : 409;
      return c.json({ ok: res.status === 'saved', value: res }, status);
    });
  });

  // 2. Outbox v2 Endpoint (CCR-004, Guard-protected via pollOutboxSince)
  deps.app.get('/api/v3/outbox/v2', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const cursor = c.req.query('cursor');
    const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') ?? 50)));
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
        authorityErasureSeq: authorityStore.getRunOriginErasureSeq(runId) ?? 0,
        specId: anchor.specId,
        specVersion: anchor.specVersion,
      };
    });
    return c.json({
      ok: true,
      value: {
        outboxVersion: 2,
        entries: upgraded.upgraded,
        quarantinedCount: upgraded.quarantined.length,
        nextCursor: polled.value.nextCursor,
      },
    });
  });

  // 3. Authority Store Routes (P0-2 hardened: admin-only replica-grant & erasure + strict input validation)
  deps.app.post('/api/v3/authority/replica-grant', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok || !deps.isSystemAdmin(auth.actor)) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Admin privileges required for replica grant.', retryable: false } }, 403);
    }
    const body = await deps.readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const learnerOpaqueId = body.data['learnerOpaqueId'];
    const participantId = body.data['participantId'];
    const generationSeq = Number(body.data['generationSeq'] ?? 1);
    const runIdRaw = body.data['runId'];
    if (
      !isValidKernelId(learnerOpaqueId) ||
      !isValidKernelId(participantId) ||
      !Number.isInteger(generationSeq) ||
      generationSeq < 0 ||
      (runIdRaw !== undefined && !isValidKernelId(runIdRaw))
    ) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid replica grant parameters.', retryable: false } }, 400);
    }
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
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const requestedScope = erasureRequest.safeParse(body.data['scope']);
    const eraseOpId = body.data['eraseOpId'];
    if (!isValidKernelId(eraseOpId) || !requestedScope.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid eraseOpId or scope.', retryable: false } }, 400);
    }
    const rawScope = requestedScope.data;
    return deps.handle.app.kernel.engine._withWriteLock('__authority_erasure__', () => {
      const existing = authorityStore.listAllErasures().find(record => record.eraseOpId === eraseOpId);
      if (existing && existing.namespaceId !== auth.actor.namespaceId) {
        return c.json({ ok: false, error: { code: 'CONCURRENCY_CONFLICT', message: 'Erasure operation already exists.', retryable: false } }, 409);
      }
      // Server-controlled watermark (never allow client-supplied erasedThroughSeq > nextWatermark to poison future writes)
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
        baselineParticipants: ['kernel.db', 'annotation.db', 'cognitive.db:authoritative', ...(deps.onBeforeAuthorityErasure ? ['host-attachments'] : [])],
        nowMs: nowMs(),
      });
      const latest = existing ?? authorityStore.listAllErasures().find(e => e.eraseOpId === eraseOpId);
      if (!latest) throw new Error('Accepted erasure record is missing.');
      applyLiveErasure(latest);
      const tombstone = latest.scope.scope === 'run' ? { kind: 'run_erased', runId: latest.scope.runId }
        : { kind: 'subject_erased', learnerOpaqueId: latest.scope.learnerOpaqueId, erasedThroughSeq: latest.scope.erasedThroughSeq };
      return c.json({ ok: true, value: accepted, tombstone });
    });
  });

  deps.app.get('/api/v3/authority/erasure/:eraseOpId', (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok || !deps.isSystemAdmin(auth.actor)) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Admin privileges required.', retryable: false } }, 403);
    }
    const eraseOpId = c.req.param('eraseOpId');
    const owned = authorityStore.listAllErasures().some(record => record.eraseOpId === eraseOpId && record.namespaceId === auth.actor.namespaceId);
    return c.json({ ok: true, value: owned ? authorityStore.getErasureStatus(eraseOpId) : null });
  });

  // 4. Cognitive Core Routes (P0-2 hardened: admin/teacher auth, namespace-scoped ITT, strict tool validation & 409 conflict mapping)
  deps.app.post('/api/v3/cognitive/tools/prepare', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const role = auth.actor.hostMeta?.['role'];
    if (role !== 'teacher' && !deps.isSystemAdmin(auth.actor)) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Teacher or admin privileges required for tool preparation.', retryable: false } }, 403);
    }
    const body = await deps.readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const invocationId = body.data['invocationId'];
    const exactToolId = body.data['exactToolId'];
    const exactVersion = body.data['exactVersion'] ?? '1.0.0';
    const turnId = body.data['turnId'] ?? 'turn_1';
    const ttlMs = Number(body.data['ttlMs'] ?? 60_000);
    if (
      !isValidKernelId(invocationId) ||
      !isValidKernelId(exactToolId) ||
      typeof exactVersion !== 'string' ||
      exactVersion.length === 0 ||
      typeof turnId !== 'string' ||
      turnId.length === 0 ||
      !Number.isFinite(ttlMs) ||
      ttlMs < MIN_TOOL_TTL_MS ||
      ttlMs > MAX_TOOL_TTL_MS
    ) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid tool prepare parameters.', retryable: false } }, 400);
    }
    const argsDigest = computeJcsDigest(body.data['args'] ?? {});
    try {
      const rec = authorityStore.prepareToolInvocation({
        invocationId,
        principalId: auth.actor.principalId,
        turnId,
        exactToolId,
        exactVersion,
        argsDigest,
        expiresAtMs: nowMs() + Math.floor(ttlMs),
      });
      return c.json({ ok: true, value: rec });
    } catch {
      return c.json({ ok: false, error: { code: 'CONCURRENCY_CONFLICT', message: 'Duplicate invocationId.', retryable: false } }, 409);
    }
  });

  deps.app.post('/api/v3/cognitive/tools/execute', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const role = auth.actor.hostMeta?.['role'];
    if (role !== 'teacher' && !deps.isSystemAdmin(auth.actor)) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Teacher or admin privileges required for tool execution.', retryable: false } }, 403);
    }
    const body = await deps.readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const invocationId = body.data['invocationId'];
    const exactToolId = body.data['exactToolId'];
    const exactVersion = body.data['exactVersion'] ?? '1.0.0';
    if (!isValidKernelId(invocationId) || !isValidKernelId(exactToolId) || typeof exactVersion !== 'string' || exactVersion.length === 0) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid tool execute parameters.', retryable: false } }, 400);
    }
    const argsDigest = computeJcsDigest(body.data['args'] ?? {}) as VersionedDigest;
    const res = await toolExecutor.executeApproved({
      invocationId,
      principalId: auth.actor.principalId,
      exactToolId,
      exactVersion,
      argsDigest,
      nowMs: nowMs(),
      runExternal: async () => ({ acknowledged: true }),
    });
    return c.json({ ok: res.status === 'executed', value: res }, res.status === 'executed' ? 200 : 409);
  });

  deps.app.get('/api/v3/cognitive/experiments/:experimentId/itt', (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const role = auth.actor.hostMeta?.['role'];
    if (role !== 'teacher' && !deps.isSystemAdmin(auth.actor)) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Teacher or admin privileges required for ITT metrics.', retryable: false } }, 403);
    }
    const stats = cognitiveStore.getIttDenominatorAndStats(c.req.param('experimentId'), auth.actor.namespaceId);
    const gate = evaluateIttPromotionGate({
      totalAssigned: stats.totalAssigned,
      totalStartedTraces: stats.totalStartedTraces,
      minRequiredSampleSize: 80,
      maxAllowedDropoutRate: 0.2,
      canaryMinusControlLowerBound: 0,
      nonInferiorityMargin: 0.02,
      humanApproved: false,
    });
    return c.json({ ok: true, value: { ...stats, promotionGate: gate } });
  });

  // 5. Plane 2 Runtime Closed-Loop Routes (Outbox -> Cognitive Sync, Memories + User Overrides, Chats, ExplorationTrails, Media Pins, ITT Write)
  deps.app.post('/api/v3/cognitive/sync', (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const out = syncCognitiveOutboxForNamespace(auth.actor.namespaceId);
    return c.json({ ok: true, value: out });
  });

  deps.app.get('/api/v3/cognitive/memories', (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    syncCognitiveOutboxForNamespace(auth.actor.namespaceId);
    const learnerOpaqueId = resolveActorOpaqueId(auth.actor);
    const memories = cognitiveStore.queryResolvedMemories(auth.actor.namespaceId, learnerOpaqueId);
    return c.json({ ok: true, value: { learnerOpaqueId, memories } });
  });

  deps.app.put('/api/v3/cognitive/memories/:memoryId/override', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const body = await deps.readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const memoryIdRaw = c.req.param('memoryId');
    if (!isValidKernelId(memoryIdRaw)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid memoryId.', retryable: false } }, 400);
    }
    const memoryId = memoryIdRaw as VersionedDigest;
    const kind = body.data['kind'];
    if (kind !== 'user_edit' && kind !== 'user_delete_tombstone') {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'kind must be user_edit or user_delete_tombstone.', retryable: false } }, 400);
    }
    const editedContent = typeof body.data['editedContent'] === 'string' ? body.data['editedContent'] : undefined;
    if (kind === 'user_edit' && (!editedContent || editedContent.trim().length === 0 || editedContent.length > 4000)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'editedContent must be 1..4000 characters for user_edit.', retryable: false } }, 400);
    }
    if (!deps.resolvePortalAndActor(c).ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Session expired.', retryable: false } }, 401);
    const learnerOpaqueId = resolveActorOpaqueId(auth.actor);
    const serverOriginErasureSeq = cognitiveStore.getProjectedMemoryOrigin(auth.actor.namespaceId, learnerOpaqueId, memoryId);
    if (serverOriginErasureSeq === undefined) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: 'Memory not found.', retryable: false } }, 404);
    }
    cognitiveStore.applyUserMemoryOverride({
      memoryId,
      namespaceId: auth.actor.namespaceId,
      learnerOpaqueId,
      originErasureSeq: serverOriginErasureSeq,
      kind,
      ...(editedContent !== undefined ? { editedContent } : {}),
      updatedAt: deps.clock.nowIso(),
    });
    return c.json({ ok: true, value: { memoryId, kind } });
  });

  deps.app.get('/api/v3/cognitive/chats', (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const learnerOpaqueId = resolveActorOpaqueId(auth.actor);
    const transcriptIds = cognitiveStore.listChatTranscripts(auth.actor.namespaceId, learnerOpaqueId)
      .filter(id => !isReservedChatTranscriptId(id));
    return c.json({ ok: true, value: { learnerOpaqueId, transcriptIds } });
  });

  deps.app.get('/api/v3/cognitive/chats/:transcriptId', (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const transcriptId = c.req.param('transcriptId');
    if (isReservedChatTranscriptId(transcriptId)) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: 'Chat transcript not found.', retryable: false } }, 404);
    }
    if (!isValidKernelId(transcriptId)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid transcriptId.', retryable: false } }, 400);
    }
    const learnerOpaqueId = resolveActorOpaqueId(auth.actor);
    const item = cognitiveStore.getChatTranscript(auth.actor.namespaceId, learnerOpaqueId, transcriptId);
    if (!item) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: 'Chat transcript not found.', retryable: false } }, 404);
    }
    return c.json({ ok: true, value: item });
  });

  deps.app.post('/api/v3/cognitive/chats/:transcriptId', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const transcriptId = c.req.param('transcriptId');
    if (!isValidKernelId(transcriptId) || isReservedChatTranscriptId(transcriptId)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid or reserved transcriptId.', retryable: false } }, 400);
    }
    const body = await deps.readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    if (!deps.resolvePortalAndActor(c).ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Session expired.', retryable: false } }, 401);
    const learnerOpaqueId = resolveActorOpaqueId(auth.actor);
    const serverOriginErasureSeq = authorityStore.getLatestErasureSeq() + 1;
    cognitiveStore.saveChatTranscript({
      transcriptId,
      namespaceId: auth.actor.namespaceId,
      learnerOpaqueId,
      originErasureSeq: serverOriginErasureSeq,
      content: body.data['content'] ?? body.data,
      createdAt: deps.clock.nowIso(),
    });
    return c.json({ ok: true, value: { transcriptId, learnerOpaqueId } });
  });

  deps.app.get('/api/v3/cognitive/trails', (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const learnerOpaqueId = resolveActorOpaqueId(auth.actor);
    const trails = cognitiveStore.listExplorationTrails(auth.actor.namespaceId, learnerOpaqueId);
    return c.json({ ok: true, value: { learnerOpaqueId, trails } });
  });

  deps.app.put('/api/v3/cognitive/trails/:trailId', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const body = await deps.readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const candidate = { ...body.data, trailId: c.req.param('trailId') };
    const parsed = ExplorationTrailViewSchema.safeParse(candidate);
    if (!parsed.success) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_FAILED', message: parsed.error.issues[0]?.message ?? 'Invalid ExplorationTrail.', retryable: false } },
        400
      );
    }
    for (const entry of parsed.data.entries) {
      const viewCheck = await deps.handle.app.kernel.engine.getView(auth.actor, entry.runId);
      if (!viewCheck.ok) {
        return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: `Unauthorized runId "${entry.runId}" in trail.`, retryable: false } }, 403);
      }
    }
    if (parsed.data.entries.some(entry => !isCurrentRun(auth.actor.namespaceId, entry.runId))) {
      return c.json({ ok: false, error: { code: 'STATE_NOT_ALLOWED', message: 'An exploration trail run was erased.', retryable: false } }, 409);
    }
    if (!deps.resolvePortalAndActor(c).ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Session expired.', retryable: false } }, 401);
    const learnerOpaqueId = resolveActorOpaqueId(auth.actor);
    const serverOriginErasureSeq = authorityStore.getLatestErasureSeq() + 1;
    const saved = cognitiveStore.saveExplorationTrail({
      namespaceId: auth.actor.namespaceId,
      learnerOpaqueId,
      originErasureSeq: serverOriginErasureSeq,
      trail: parsed.data,
      updatedAt: deps.clock.nowIso(),
    });
    return c.json({ ok: true, value: saved });
  });

  deps.app.post('/api/v3/cognitive/media/pin', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const body = await deps.readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const artifactId = body.data['artifactId'];
    const revision = Number(body.data['revision']);
    const runIdRaw = body.data['runId'];
    const contentHash = body.data['contentHash'];
    if (
      !isValidKernelId(artifactId) ||
      !Number.isInteger(revision) ||
      revision < 1 ||
      !isValidKernelId(runIdRaw) ||
      typeof contentHash !== 'string' ||
      !/^sha256:[a-zA-Z0-9._:-]{4,128}$/.test(contentHash)
    ) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid media pin payload.', retryable: false } }, 400);
    }
    const viewRes = await deps.handle.app.kernel.engine.getView(auth.actor, runIdRaw as RunId);
    if (!viewRes.ok) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: viewRes.error.message, retryable: false } }, 403);
    }
    if (!isCurrentRun(auth.actor.namespaceId, runIdRaw as RunId)) {
      return c.json({ ok: false, error: { code: 'STATE_NOT_ALLOWED', message: 'This run was erased.', retryable: false } }, 409);
    }
    cognitiveStore.pinAssetForRun({
      namespaceId: auth.actor.namespaceId,
      artifactId,
      revision,
      runId: runIdRaw as RunId,
      contentHash: contentHash as VersionedDigest,
    });
    const stats = cognitiveStore.getAssetPinCount(artifactId, revision, auth.actor.namespaceId);
    return c.json({ ok: true, value: { artifactId, revision, ...stats } });
  });

  deps.app.delete('/api/v3/cognitive/media/pin/:runId', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const runIdRaw = c.req.param('runId');
    if (!isValidKernelId(runIdRaw)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid runId.', retryable: false } }, 400);
    }
    const viewRes = await deps.handle.app.kernel.engine.getView(auth.actor, runIdRaw as RunId);
    if (!viewRes.ok) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: viewRes.error.message, retryable: false } }, 403);
    }
    const res = cognitiveStore.releasePinsForRun(runIdRaw as RunId, auth.actor.namespaceId);
    return c.json({ ok: true, value: res });
  });

  deps.app.get('/api/v3/cognitive/media/pins/:artifactId/:revision', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const artifactId = c.req.param('artifactId');
    const revision = Number(c.req.param('revision'));
    if (!isValidKernelId(artifactId) || !Number.isInteger(revision) || revision < 1) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid artifactId or revision.', retryable: false } }, 400);
    }
    const role = auth.actor.hostMeta?.['role'];
    if (role !== 'teacher' && !deps.isSystemAdmin(auth.actor)) {
      const runIdQ = c.req.query('runId');
      if (!runIdQ || !isValidKernelId(runIdQ)) {
        return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Teacher role or authorized runId query required.', retryable: false } }, 403);
      }
      const viewRes = await deps.handle.app.kernel.engine.getView(auth.actor, runIdQ as RunId);
      if (!viewRes.ok) {
        return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: viewRes.error.message, retryable: false } }, 403);
      }
    }
    return c.json({ ok: true, value: cognitiveStore.getAssetPinCount(artifactId, revision, auth.actor.namespaceId) });
  });

  deps.app.post('/api/v3/cognitive/experiments/:experimentId/assign', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const role = auth.actor.hostMeta?.['role'];
    if (role !== 'teacher' && !deps.isSystemAdmin(auth.actor)) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Teacher or admin privileges required.', retryable: false } }, 403);
    }
    const body = await deps.readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const assignmentUnitId = body.data['assignmentUnitId'];
    const learnerOpaqueId = body.data['learnerOpaqueId'];
    const variantGroup = body.data['variantGroup'];
    const policyVersion = body.data['policyVersion'];
    const experimentId = c.req.param('experimentId');
    if (
      !isValidKernelId(experimentId) ||
      !isValidKernelId(assignmentUnitId) ||
      !isValidKernelId(learnerOpaqueId) ||
      (variantGroup !== 'control' && variantGroup !== 'canary') ||
      typeof policyVersion !== 'string' ||
      policyVersion.length === 0
    ) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid ITT assignment payload.', retryable: false } }, 400);
    }
    cognitiveStore.recordExperimentAssignment({
      experimentId: c.req.param('experimentId'),
      assignmentUnitId,
      namespaceId: auth.actor.namespaceId,
      learnerOpaqueId: learnerOpaqueId as ActorOpaqueId,
      variantGroup,
      policyVersion,
      originErasureSeq: authorityStore.getLatestErasureSeq() + 1,
      assignedAtMs: nowMs(),
    });
    return c.json({ ok: true, value: { assigned: true } });
  });

  deps.app.post('/api/v3/cognitive/experiments/:experimentId/traces', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const role = auth.actor.hostMeta?.['role'];
    if (role !== 'teacher' && !deps.isSystemAdmin(auth.actor)) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Teacher or admin privileges required.', retryable: false } }, 403);
    }
    const body = await deps.readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const traceId = body.data['traceId'];
    const assignmentUnitId = body.data['assignmentUnitId'];
    const learnerOpaqueId = body.data['learnerOpaqueId'];
    const outcomeScore = Number(body.data['outcomeScore']);
    const experimentId = c.req.param('experimentId');
    if (
      !isValidKernelId(experimentId) ||
      !isValidKernelId(traceId) ||
      !isValidKernelId(assignmentUnitId) ||
      !isValidKernelId(learnerOpaqueId) ||
      !Number.isFinite(outcomeScore)
    ) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid skill trace payload.', retryable: false } }, 400);
    }
    cognitiveStore.recordSkillTrace({
      traceId,
      experimentId: c.req.param('experimentId'),
      assignmentUnitId,
      namespaceId: auth.actor.namespaceId,
      learnerOpaqueId: learnerOpaqueId as ActorOpaqueId,
      originErasureSeq: authorityStore.getLatestErasureSeq() + 1,
      outcomeScore,
      recordedAt: deps.clock.nowIso(),
    });
    return c.json({ ok: true, value: { recorded: true } });
  });

  return {
    authorityStore,
    annotationStore,
    cognitiveStore,
    recoveryCoordinator,
    toolExecutor,
    resolveActorOpaqueId,
    getWritableRunOrigin,
    replayAcceptedErasures() {
      const db = deps.handle.app.kernel.store.db;
      const checkpoint = db.prepare("SELECT value FROM kernel_meta_counters WHERE counter_key = 'authorityErasureReplayV2'").pluck().get();
      for (const record of authorityStore.listAllErasures()) {
        const status = authorityStore.getErasureStatus(record.eraseOpId);
        if (typeof checkpoint !== 'number' || record.erasureSeq > checkpoint
          || status.missingParticipants.some(participant => ['kernel.db', 'annotation.db', 'cognitive.db:authoritative', 'host-attachments'].includes(participant))) {
          applyLiveErasure(record);
        }
      }
    },
    backupCompanionStores(backupName: string) {
      fs.mkdirSync(path.resolve(deps.backupDir), { recursive: true });
      annotationStore.backupToFile(companionBackupPath(backupName, 'annotation.db'));
      cognitiveStore.backupToFile(companionBackupPath(backupName, 'cognitive.db'));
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
            nowMs()
          );
          if (preRestoreKernelPath && fs.existsSync(preRestoreKernelPath)) {
            fs.rmSync(preRestoreKernelPath, { force: true });
            preRestoreKernelPath = null;
          }
          return { newIncarnation: receipt.newIncarnation, replayedErasureCount: receipt.replayedErasureCount };
        } finally {
          pendingKernelBackupPath = null;
        }
      }

      // Legacy kernel-only backup (no companion backups): restore kernel + advance incarnation + replay erasures
      deps.handle.restoreFromFile(kernelBackupPath);
      const newInc = authorityStore.issueNextIncarnation(backupName, nowMs());
      deps.handle.app.kernel.engine.setRestoreIncarnation(newInc, true);
      deps.handle.app.kernel.subsystems.setRestoreIncarnation(newInc, true);
      deps.onKernelStoreReopened?.();
      const erasures = authorityStore.listAllErasures();
      for (const e of erasures) {
        const context = cognitiveErasureContext(e);
        deps.onBeforeAuthorityErasure?.(e);
        forceKernelErasure(e, context.runIds);
        annotationStore.applyErasure(e, context.runIds);
        cognitiveStore.forceApplyErasure(e, context);
      }
      deps.handle.app.kernel.store.persist(deps.handle.app.kernel.engine, deps.handle.app.kernel.subsystems);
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
