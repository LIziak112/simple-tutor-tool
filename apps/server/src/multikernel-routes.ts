import fs from 'node:fs';
import path from 'node:path';
import type { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
  KERNEL_ID_PATTERN,
  computeJcsDigest,
  type ActorContext,
  type ActorOpaqueId,
  type NamespaceId,
  type NodeId,
  type OutboxEnvelopeV2,
  type RunId,
  type SlotId,
  type SpecDocument,
  type VersionedDigest,
} from '@learning-kernel/core';
import { upgradeOutboxV1ToV2 } from '@learning-kernel/runtime';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  ProductRecoveryCoordinator,
  SqliteAuthorityStore,
  type ErasureScope,
  type ErasureLedgerRecord,
} from '@ownclass/authority-store';
import { SqliteAnnotationStore } from '@ownclass/annotation-store';
import {
  AuthorityBackedToolExecutor,
  ExplorationTrailViewSchema,
  SqliteCognitiveStore,
  evaluateIttPromotionGate,
} from '@ownclass/cognitive-core';

export interface MultiKernelHostDeps {
  readonly app: Hono;
  readonly handle: RestartableOwnClassKernel;
  readonly databasePath: string;
  readonly backupDir: string;
  readonly clock: { readonly nowIso: () => string };
  readonly isSystemAdmin: (actor: ActorContext) => boolean;
  readonly resolvePortalAndActor: (c: any) =>
    | { readonly ok: true; readonly actor: ActorContext }
    | { readonly ok: false; readonly status: 400 | 401; readonly message: string };
  readonly readJsonBounded: (req: Request) => Promise<
    | { readonly ok: true; readonly data: Record<string, unknown> }
    | { readonly ok: false; readonly status: ContentfulStatusCode; readonly message: string }
  >;
  readonly authorizeLearningRead?: (actor: ActorContext, runId: string) => Promise<boolean>;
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
  sealScratchpadsForSubmission(
    actor: ActorContext,
    runId: RunId,
    options?: {
      readonly nodeIds?: readonly NodeId[];
      readonly unverifiedNodeIds?: readonly NodeId[];
      readonly preserveExisting?: boolean;
      readonly sealSource?: string;
    }
  ): Promise<number>;
  backupCompanionStores(backupName: string): void;
  restoreWithAuthority(
    backupName: string,
    kernelBackupPath: string
  ): Promise<{ readonly newIncarnation: number; readonly replayedErasureCount: number }>;
  close(): void;
}

const MAX_TOOL_TTL_MS = 3_600_000;
const MIN_TOOL_TTL_MS = 1_000;
const MAX_SCALAR_DRAFT_CHARS = 128 * 1024;
const MAX_INK_DRAFT_CHARS = 512 * 1024;
const MAX_SCRATCHPAD_BYTES = 512 * 1024;
const INK_DRAFT_SLOT_SUFFIX = '__ink';

function isValidKernelId(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 128 && KERNEL_ID_PATTERN.test(v);
}

function isBoundedInkDraftJson(raw: string): boolean {
  if (raw === '') return true;
  if (raw.length > MAX_INK_DRAFT_CHARS) return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
    const strokes = Reflect.get(parsed, 'strokes');
    return Array.isArray(strokes) && strokes.length <= 5_000;
  } catch {
    return false;
  }
}

function isBoundedScratchpadStrokes(raw: unknown): raw is readonly unknown[] {
  if (!Array.isArray(raw) || raw.length > 5_000) return false;
  const serialized = JSON.stringify(raw);
  return Buffer.byteLength(serialized, 'utf8') <= MAX_SCRATCHPAD_BYTES;
}

export function authorityStorePathForDatabase(databasePath: string): string {
  const baseDir = path.dirname(path.resolve(databasePath));
  const stem = path.basename(databasePath, path.extname(databasePath));
  return path.join(baseDir, `${stem}.authority.db`);
}

export function mountMultiKernelHostRoutes(deps: MultiKernelHostDeps): MultiKernelHostBundle {
  const baseDir = path.dirname(path.resolve(deps.databasePath));
  const stem = path.basename(deps.databasePath, path.extname(databasePathOrStem(deps.databasePath)));
  function databasePathOrStem(p: string): string {
    return p;
  }
  const authorityPath = authorityStorePathForDatabase(deps.databasePath);
  const annotationPath = path.join(baseDir, `${stem}.annotation.db`);
  const cognitivePath = path.join(baseDir, `${stem}.cognitive.db`);

  const nowMs = () => Date.parse(deps.clock.nowIso()) || 1_700_000_000_000;
  const authorityStore = new SqliteAuthorityStore(authorityPath, nowMs);
  const annotationStore = new SqliteAnnotationStore(annotationPath);
  const cognitiveStore = new SqliteCognitiveStore(cognitivePath);
  const recoveryCoordinator = new ProductRecoveryCoordinator(authorityStore);
  const toolExecutor = new AuthorityBackedToolExecutor(authorityStore);

  const startupInc = authorityStore.getCurrentIncarnation();
  if (startupInc > 1) {
    deps.handle.app.kernel.engine.setRestoreIncarnation(startupInc, true);
    deps.handle.app.kernel.subsystems.setRestoreIncarnation(startupInc, true);
  }

  const companionBackupPath = (backupName: string, suffix: string) =>
    path.join(path.resolve(deps.backupDir), `${backupName}.${suffix}`);

  let pendingKernelBackupPath: string | null = null;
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
      deps.onKernelStoreReopened?.();
    },
    rollbackRestore: () => {
      if (preRestoreKernelPath) {
        if (!fs.existsSync(preRestoreKernelPath)) throw new Error('Kernel rollback snapshot is missing.');
        deps.handle.restoreFromFile(preRestoreKernelPath);
      }
      const currentIncarnation = authorityStore.getCurrentIncarnation();
      deps.handle.app.kernel.engine.setRestoreIncarnation(currentIncarnation, true);
      deps.handle.app.kernel.subsystems.setRestoreIncarnation(newIncarnationOrCurrent(currentIncarnation), true);
      deps.onKernelStoreReopened?.();
      if (preRestoreKernelPath) {
        fs.rmSync(preRestoreKernelPath, { force: true });
        preRestoreKernelPath = null;
      }
    },
    forceApplyErasure: (record) => {
      const erased = deps.handle.app.kernel.engine.forceEraseForAuthority({
        namespaceId: record.namespaceId,
        scope:
          record.scope.scope === 'run'
            ? { scope: 'run', runId: record.scope.runId }
            : { scope: 'subject', learnerOpaqueId: record.scope.learnerOpaqueId },
      });
      if (erased.length > 0) {
        deps.handle.app.kernel.store.persist(deps.handle.app.kernel.engine, deps.handle.app.kernel.subsystems);
      }
      deps.onAuthorityErasure?.();
    },
  });

  function newIncarnationOrCurrent(inc: number): number {
    return inc;
  }

  recoveryCoordinator.registerAuthoritativeStore(
    annotationStore.asRecoveryParticipant((backupId) => companionBackupPath(backupId, 'annotation.db'))
  );
  recoveryCoordinator.registerAuthoritativeStore(
    cognitiveStore.asAuthoritativeRecoveryParticipant((backupId) => companionBackupPath(backupId, 'cognitive.db'))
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
        const immutableOriginSeq = authorityStore.getRunOriginErasureSeq(runId) ?? 0;
        return {
          learnerOpaqueId: anchor.learnerOpaqueId,
          authorityErasureSeq: immutableOriginSeq,
          specId: anchor.specId,
          specVersion: anchor.specVersion,
        };
      }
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

  function resolveActorOpaqueId(actor: ActorContext): ActorOpaqueId {
    const res = deps.handle.app.kernel.engine.ensurePrincipalOpaqueId(actor.namespaceId, actor.principalId);
    if (res.created) {
      deps.handle.app.kernel.store.persist(deps.handle.app.kernel.engine, deps.handle.app.kernel.subsystems);
    }
    return res.actorOpaqueId;
  }

  async function sealScratchpadsForSubmission(
    actor: ActorContext,
    runId: RunId,
    options?: {
      readonly nodeIds?: readonly NodeId[];
      readonly unverifiedNodeIds?: readonly NodeId[];
      readonly preserveExisting?: boolean;
      readonly sealSource?: string;
    }
  ): Promise<number> {
    const anchor = deps.handle.app.kernel.engine.getRunAnchor(runId);
    if (!anchor) return 0;
    const bootRes = await deps.handle.app.kernel.engine.getAuthorizedRunBootstrap(actor, runId);
    const allRunNodeIds: readonly NodeId[] = bootRes.ok
      ? bootRes.value.spec.nodes.map((n) => n.nodeId)
      : (options?.nodeIds ?? []);
    const allowedSet = new Set<string>(allRunNodeIds);
    const targets: readonly NodeId[] = options?.nodeIds
      ? options.nodeIds.filter((nid) => allowedSet.has(nid))
      : allRunNodeIds;
    const unverifiedSet = new Set<string>(options?.unverifiedNodeIds ?? []);
    const serverOriginErasureSeq = authorityStore.getLatestErasureSeq() + 1;
    const ts = nowMs();

    for (const nodeId of targets) {
      const scopeKey = `${anchor.namespaceId}|${anchor.learnerOpaqueId}|${runId}|${nodeId}`;
      annotationStore.sealNodeScratchpad({
        scopeKey,
        namespaceId: anchor.namespaceId,
        learnerOpaqueId: anchor.learnerOpaqueId,
        runId,
        nodeId,
        originErasureSeq: serverOriginErasureSeq,
        sealSource: options?.sealSource ?? 'submit',
        forceUnverified: unverifiedSet.has(nodeId),
        ...(options?.preserveExisting !== undefined
          ? { preserveExisting: options.preserveExisting }
          : {}),
        nowMs: ts,
      });
    }
    return targets.length;
  }

  recoveryCoordinator.registerRebuildableProjection(
    cognitiveStore.asProjectionRecoveryParticipant((frozenSnapshotCursor) => {
      const { entries } = collectOutboxV2FromKernel({ afterCursor: frozenSnapshotCursor });
      return entries;
    })
  );

  async function authorizeRunNodeAndResolveOpaqueId(
    actor: ActorContext,
    runIdRaw: string,
    nodeIdRaw: string
  ): Promise<
    | { readonly ok: true; readonly runId: RunId; readonly nodeId: NodeId; readonly learnerOpaqueId: ActorOpaqueId }
    | { readonly ok: false; readonly status: ContentfulStatusCode; readonly message: string }
  > {
    if (!isValidKernelId(runIdRaw) || !isValidKernelId(nodeIdRaw)) {
      return { ok: false, status: 400, message: 'Invalid runId or nodeId format.' };
    }
    const runId = runIdRaw as RunId;
    const nodeId = nodeIdRaw as NodeId;
    const viewRes = await deps.handle.app.kernel.engine.getView(actor, runId);
    if (!viewRes.ok) {
      const status: ContentfulStatusCode = viewRes.error.code === 'UNAUTHORIZED' ? 403 : 404;
      return { ok: false, status, message: viewRes.error.message };
    }
    if (!viewRes.value.nodes || !(nodeId in viewRes.value.nodes)) {
      return { ok: false, status: 404, message: `Node "${nodeId}" not found in run "${runId}".` };
    }
    const anchor = deps.handle.app.kernel.engine.getRunAnchor(runId);
    if (!anchor) {
      return { ok: false, status: 404, message: `Run "${runId}" not found.` };
    }
    return { ok: true, runId, nodeId, learnerOpaqueId: anchor.learnerOpaqueId };
  }

  async function authorizeOwnRunForDrafts(
    actor: ActorContext,
    runIdRaw: string
  ): Promise<
    | {
        readonly ok: true;
        readonly runId: RunId;
        readonly learnerOpaqueId: ActorOpaqueId;
        readonly spec: SpecDocument;
      }
    | { readonly ok: false; readonly status: ContentfulStatusCode; readonly message: string }
  > {
    if (!isValidKernelId(runIdRaw)) {
      return { ok: false, status: 400, message: 'Invalid runId format.' };
    }
    const runId = runIdRaw as RunId;
    const anchor = deps.handle.app.kernel.engine.getRunAnchor(runId);
    if (!anchor || anchor.namespaceId !== actor.namespaceId) {
      return { ok: false, status: 404, message: `Run "${runId}" not found.` };
    }
    const actorOpaqueId = resolveActorOpaqueId(actor);
    if (actorOpaqueId !== anchor.learnerOpaqueId) {
      return { ok: false, status: 403, message: 'Unsubmitted slot drafts are isolated to the owning learner.' };
    }
    const bootRes = await deps.handle.app.kernel.engine.getAuthorizedRunBootstrap(actor, runId);
    if (!bootRes.ok) {
      const status: ContentfulStatusCode = bootRes.error.code === 'UNAUTHORIZED' ? 403 : 404;
      return { ok: false, status, message: bootRes.error.message };
    }
    return {
      ok: true,
      runId,
      learnerOpaqueId: anchor.learnerOpaqueId,
      spec: bootRes.value.spec,
    };
  }

  deps.app.get('/api/v3/drafts/:runId', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } },
        auth.status
      );
    }
    const check = await authorizeOwnRunForDrafts(auth.actor, c.req.param('runId'));
    if (!check.ok) {
      return c.json(
        {
          ok: false,
          error: {
            code: check.status === 403 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED',
            message: check.message,
            retryable: false,
          },
        },
        check.status
      );
    }
    const allDrafts = annotationStore.listRunSlotDrafts(
      auth.actor.namespaceId,
      check.learnerOpaqueId,
      check.runId
    );
    const validFrozenKeys = new Set<string>();
    for (const node of check.spec.nodes) {
      for (const slot of node.slots) {
        const frozenKey = slot.itemRef
          ? `${slot.itemRef.itemId}@${slot.itemRef.version}`
          : `${check.spec.specId}@${check.spec.version}`;
        if (slot.acceptKinds.includes('scalar')) {
          validFrozenKeys.add(`${node.nodeId}|${frozenKey}|${slot.slotId}`);
        }
        if (slot.acceptKinds.includes('artifact_ref') && slot.artifactDriverId === 'ownclass.ink') {
          validFrozenKeys.add(`${node.nodeId}|${frozenKey}|${slot.slotId}${INK_DRAFT_SLOT_SUFFIX}`);
        }
      }
    }
    const drafts = allDrafts.filter((d) =>
      validFrozenKeys.has(`${d.nodeId}|${d.frozenItemKey}|${d.slotId}`)
    );
    return c.json({ ok: true, value: { drafts } });
  });

  deps.app.post('/api/v3/drafts/:runId/:nodeId/:slotId', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } },
        auth.status
      );
    }
    const nodeIdRaw = c.req.param('nodeId');
    const slotIdRaw = c.req.param('slotId');
    if (!isValidKernelId(nodeIdRaw) || !isValidKernelId(slotIdRaw)) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid nodeId or slotId format.', retryable: false } },
        400
      );
    }
    const check = await authorizeOwnRunForDrafts(auth.actor, c.req.param('runId'));
    if (!check.ok) {
      return c.json(
        {
          ok: false,
          error: {
            code: check.status === 403 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED',
            message: check.message,
            retryable: false,
          },
        },
        check.status
      );
    }

    const isInkChannel = slotIdRaw.endsWith(INK_DRAFT_SLOT_SUFFIX);
    const baseSlotId = isInkChannel
      ? slotIdRaw.slice(0, -INK_DRAFT_SLOT_SUFFIX.length)
      : slotIdRaw;
    const nodeSpec = check.spec.nodes.find((n) => n.nodeId === nodeIdRaw);
    const slotSpec = nodeSpec?.slots.find((s) => s.slotId === baseSlotId);
    if (!nodeSpec || !slotSpec) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Slot not found in frozen run spec.', retryable: false } },
        404
      );
    }
    if (isInkChannel) {
      if (!slotSpec.acceptKinds.includes('artifact_ref') || slotSpec.artifactDriverId !== 'ownclass.ink') {
        return c.json(
          { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Handwriting ink slot not bound in frozen run spec.', retryable: false } },
          404
        );
      }
    } else if (!slotSpec.acceptKinds.includes('scalar')) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Scalar slot not found in frozen run spec.', retryable: false } },
        404
      );
    }

    const body = await deps.readJsonBounded(c.req.raw);
    if (!body.ok) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } },
        body.status
      );
    }
    const expectedRevision = Number(body.data['expectedRevision']);
    const mutationId = String(body.data['mutationId'] ?? '');
    const payloadSchemaVersion = Number(body.data['payloadSchemaVersion'] ?? 1);
    const draftRaw = body.data['draft'];
    const isDraftValid =
      typeof draftRaw === 'string' &&
      (isInkChannel ? isBoundedInkDraftJson(draftRaw) : draftRaw.length <= MAX_SCALAR_DRAFT_CHARS);
    if (
      !Number.isInteger(expectedRevision) ||
      expectedRevision < 0 ||
      !isValidKernelId(mutationId) ||
      !Number.isInteger(payloadSchemaVersion) ||
      payloadSchemaVersion < 1 ||
      !isDraftValid
    ) {
      return c.json(
        {
          ok: false,
          error: {
            code: 'VALIDATION_FAILED',
            message: 'Invalid expectedRevision, mutationId, payloadSchemaVersion, or draft payload.',
            retryable: false,
          },
        },
        400
      );
    }

    const frozenItemKey = slotSpec.itemRef
      ? `${slotSpec.itemRef.itemId}@${slotSpec.itemRef.version}`
      : `${check.spec.specId}@${check.spec.version}`;
    const serverOriginErasureSeq = authorityStore.getLatestErasureSeq() + 1;
    const scopeKey = `${auth.actor.namespaceId}|${check.learnerOpaqueId}|${check.runId}|${nodeSpec.nodeId}|${frozenItemKey}|${slotIdRaw}`;

    const res = annotationStore.saveSlotDraft({
      scopeKey,
      namespaceId: auth.actor.namespaceId,
      learnerOpaqueId: check.learnerOpaqueId,
      runId: check.runId,
      nodeId: nodeSpec.nodeId,
      frozenItemKey,
      slotId: slotIdRaw as SlotId,
      originErasureSeq: serverOriginErasureSeq,
      expectedRevision,
      mutationId,
      payloadSchemaVersion,
      draft: draftRaw,
      nowMs: nowMs(),
    });
    const status: ContentfulStatusCode = res.status === 'saved' ? 200 : 409;
    if (res.status === 'revision_conflict') {
      const latestRec = annotationStore.getAnnotation(scopeKey);
      return c.json(
        {
          ok: false,
          value: {
            ...res,
            latestDraft: latestRec?.draft ?? null,
            latestUpdatedAtMs: latestRec?.updatedAtMs ?? 0,
          },
        },
        status
      );
    }
    return c.json({ ok: res.status === 'saved', value: res }, status);
  });

  deps.app.get('/api/v3/scratchpads/:runId', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } },
        auth.status
      );
    }
    const runIdRaw = c.req.param('runId');
    if (!isValidKernelId(runIdRaw)) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid runId format.', retryable: false } },
        400
      );
    }
    const runId = runIdRaw as RunId;
    if (deps.authorizeLearningRead) {
      const okRead = await deps.authorizeLearningRead(auth.actor, runId);
      if (!okRead) {
        return c.json(
          { ok: false, error: { code: 'UNAUTHORIZED', message: 'Not authorized to inspect run scratchpads.', retryable: false } },
          403
        );
      }
    }
    const bootRes = await deps.handle.app.kernel.engine.getAuthorizedRunBootstrap(auth.actor, runId);
    if (!bootRes.ok) {
      const status: ContentfulStatusCode = bootRes.error.code === 'UNAUTHORIZED' ? 403 : 404;
      return c.json(
        { ok: false, error: { code: bootRes.error.code, message: bootRes.error.message, retryable: false } },
        status
      );
    }
    const anchor = deps.handle.app.kernel.engine.getRunAnchor(runId);
    if (!anchor) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Run anchor not found.', retryable: false } },
        404
      );
    }
    const actorOpaqueId = resolveActorOpaqueId(auth.actor);
    const isOwningLearner = actorOpaqueId === anchor.learnerOpaqueId;
    const nodeIds = bootRes.value.spec.nodes.map((n) => n.nodeId);
    const items = annotationStore.listRunScratchpads({
      namespaceId: anchor.namespaceId,
      learnerOpaqueId: anchor.learnerOpaqueId,
      runId,
      nodeIds,
      includeUnsealedLatest: isOwningLearner,
    });
    return c.json({ ok: true, value: { items } });
  });

  deps.app.post('/api/v3/scratchpads/:runId/seal', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } },
        auth.status
      );
    }
    const check = await authorizeOwnRunForDrafts(auth.actor, c.req.param('runId'));
    if (!check.ok) {
      return c.json(
        {
          ok: false,
          error: {
            code: check.status === 403 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED',
            message: check.message,
            retryable: false,
          },
        },
        check.status
      );
    }
    const body = await deps.readJsonBounded(c.req.raw);
    if (!body.ok) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } },
        body.status
      );
    }
    const rawNodeIds = Array.isArray(body.data['nodeIds'])
      ? (body.data['nodeIds'].filter((id): id is string => isValidKernelId(id)) as NodeId[])
      : undefined;
    const rawUnverified = Array.isArray(body.data['unverifiedNodeIds'])
      ? (body.data['unverifiedNodeIds'].filter((id): id is string => isValidKernelId(id)) as NodeId[])
      : undefined;
    const preserveExisting = body.data['preserveExisting'] === true;

    const sealedCount = await sealScratchpadsForSubmission(auth.actor, check.runId, {
      ...(rawNodeIds ? { nodeIds: rawNodeIds } : {}),
      ...(rawUnverified ? { unverifiedNodeIds: rawUnverified } : {}),
      preserveExisting,
      sealSource: 'client_seal',
    });
    return c.json({ ok: true, value: { sealedCount } });
  });

  deps.app.post('/api/v3/scratchpads/:runId/:nodeId', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) {
      return c.json(
        { ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } },
        auth.status
      );
    }
    const nodeIdRaw = c.req.param('nodeId');
    if (!isValidKernelId(nodeIdRaw)) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid nodeId format.', retryable: false } },
        400
      );
    }
    const check = await authorizeOwnRunForDrafts(auth.actor, c.req.param('runId'));
    if (!check.ok) {
      return c.json(
        {
          ok: false,
          error: {
            code: check.status === 403 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED',
            message: check.message,
            retryable: false,
          },
        },
        check.status
      );
    }
    const nodeSpec = check.spec.nodes.find((n) => n.nodeId === nodeIdRaw);
    if (!nodeSpec) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Question node not found in run spec.', retryable: false } },
        404
      );
    }
    const body = await deps.readJsonBounded(c.req.raw);
    if (!body.ok) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } },
        body.status
      );
    }
    const mutationId = String(body.data['mutationId'] ?? '');
    const strokesRaw = body.data['strokes'];
    if (!isValidKernelId(mutationId) || !isBoundedScratchpadStrokes(strokesRaw)) {
      return c.json(
        {
          ok: false,
          error: {
            code: 'VALIDATION_FAILED',
            message: 'Invalid mutationId or oversized scratchpad strokes payload.',
            retryable: false,
          },
        },
        400
      );
    }
    const serverOriginErasureSeq = authorityStore.getLatestErasureSeq() + 1;
    const scopeKey = `${auth.actor.namespaceId}|${check.learnerOpaqueId}|${check.runId}|${nodeSpec.nodeId}`;
    const res = annotationStore.saveScratchpadVersion({
      scopeKey,
      namespaceId: auth.actor.namespaceId,
      learnerOpaqueId: check.learnerOpaqueId,
      runId: check.runId,
      nodeId: nodeSpec.nodeId,
      originErasureSeq: serverOriginErasureSeq,
      mutationId,
      strokes: strokesRaw,
      nowMs: nowMs(),
    });
    if (res.status === 'idempotency_conflict') {
      return c.json(
        {
          ok: false,
          error: { code: 'IDEMPOTENCY_CONFLICT', message: 'Scratchpad mutationId reused with different strokes.', retryable: false },
        },
        409
      );
    }
    return c.json({ ok: true, value: res });
  });

  deps.app.get('/api/v3/annotations/:runId/:nodeId', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const check = await authorizeRunNodeAndResolveOpaqueId(auth.actor, c.req.param('runId'), c.req.param('nodeId'));
    if (!check.ok) {
      return c.json({ ok: false, error: { code: check.status === 403 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: check.message, retryable: false } }, check.status);
    }
    const scopeKey = `${auth.actor.namespaceId}|${check.learnerOpaqueId}|${check.runId}|${check.nodeId}`;
    const record = annotationStore.getAnnotation(scopeKey);
    return c.json({ ok: true, value: record ?? { revision: 0, draft: null } });
  });

  deps.app.post('/api/v3/annotations/:runId/:nodeId', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const check = await authorizeRunNodeAndResolveOpaqueId(auth.actor, c.req.param('runId'), c.req.param('nodeId'));
    if (!check.ok) {
      return c.json({ ok: false, error: { code: check.status === 403 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: check.message, retryable: false } }, check.status);
    }
    const body = await deps.readJsonBounded(c.req.raw);
    if (!body.ok) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    }
    const expectedRevision = Number(body.data['expectedRevision']);
    const mutationId = String(body.data['mutationId'] ?? '');
    const payloadSchemaVersion = Number(body.data['payloadSchemaVersion'] ?? 1);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0 || !isValidKernelId(mutationId)) {
      return c.json(
        { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid expectedRevision or mutationId.', retryable: false } },
        400
      );
    }

    const serverOriginErasureSeq = authorityStore.getLatestErasureSeq() + 1;
    const scopeKey = `${auth.actor.namespaceId}|${check.learnerOpaqueId}|${check.runId}|${check.nodeId}`;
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
      draft: body.data['draft'],
      nowMs: nowMs(),
    });
    const status: ContentfulStatusCode = res.status === 'saved' ? 200 : 409;
    if (res.status === 'revision_conflict') {
      const latestRec = annotationStore.getAnnotation(scopeKey);
      return c.json(
        {
          ok: false,
          value: {
            ...res,
            latestDraft: latestRec?.draft ?? null,
            latestUpdatedAtMs: latestRec?.updatedAtMs ?? 0,
          },
        },
        status
      );
    }
    return c.json({ ok: res.status === 'saved', value: res }, status);
  });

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
    const rawScope = body.data['scope'] as ErasureScope;
    const eraseOpId = body.data['eraseOpId'];
    if (!isValidKernelId(eraseOpId) || !rawScope || (rawScope.scope !== 'run' && rawScope.scope !== 'subject')) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid eraseOpId or scope.', retryable: false } }, 400);
    }
    if (rawScope.scope === 'run' && !isValidKernelId(rawScope.runId)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid scope.runId.', retryable: false } }, 400);
    }
    if (rawScope.scope === 'subject' && !isValidKernelId(rawScope.learnerOpaqueId)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid scope.learnerOpaqueId.', retryable: false } }, 400);
    }
    const nextWatermark = authorityStore.getLatestErasureSeq() + 1;
    const scope: ErasureScope =
      rawScope.scope === 'subject'
        ? {
            scope: 'subject',
            learnerOpaqueId: rawScope.learnerOpaqueId,
            erasedThroughSeq:
              typeof rawScope.erasedThroughSeq === 'number' &&
              Number.isInteger(rawScope.erasedThroughSeq) &&
              rawScope.erasedThroughSeq >= 0 &&
              rawScope.erasedThroughSeq <= nextWatermark
                ? rawScope.erasedThroughSeq
                : nextWatermark,
          }
        : rawScope;
    const accepted = authorityStore.acceptErasure({
      eraseOpId,
      namespaceId: auth.actor.namespaceId,
      scope,
      baselineParticipants: ['kernel.db', 'annotation.db', 'cognitive.db:authoritative', ...(deps.onBeforeAuthorityErasure ? ['host-attachments'] : [])],
      nowMs: nowMs(),
    });
    const latest = authorityStore.listAllErasures().find((e) => e.eraseOpId === eraseOpId);
    if (latest) {
      deps.onBeforeAuthorityErasure?.(latest);
      const erasedRuns = deps.handle.app.kernel.engine.forceEraseForAuthority({
        namespaceId: latest.namespaceId,
        scope:
          latest.scope.scope === 'run'
            ? { scope: 'run', runId: latest.scope.runId }
            : { scope: 'subject', learnerOpaqueId: latest.scope.learnerOpaqueId },
      });
      if (erasedRuns.length > 0) {
        deps.handle.app.kernel.store.persist(deps.handle.app.kernel.engine, deps.handle.app.kernel.subsystems);
      }
      annotationStore.applyErasure(latest);
      cognitiveStore.forceApplyErasure(latest);
      deps.onAuthorityErasure?.();
      const ackTime = nowMs();
      authorityStore.recordPurgeAck({ eraseOpId, participantId: 'kernel.db', scope: latest.scope, purgedAtMs: ackTime });
      authorityStore.recordPurgeAck({ eraseOpId, participantId: 'annotation.db', scope: latest.scope, purgedAtMs: ackTime });
      authorityStore.recordPurgeAck({ eraseOpId, participantId: 'cognitive.db:authoritative', scope: latest.scope, purgedAtMs: ackTime });
      if (deps.onBeforeAuthorityErasure) authorityStore.recordPurgeAck({ eraseOpId, participantId: 'host-attachments', scope: latest.scope, purgedAtMs: ackTime });
    }
    return c.json({ ok: true, value: accepted });
  });

  deps.app.get('/api/v3/authority/erasure/:eraseOpId', (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok || !deps.isSystemAdmin(auth.actor)) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Admin privileges required.', retryable: false } }, 403);
    }
    return c.json({ ok: true, value: authorityStore.getErasureStatus(c.req.param('eraseOpId')) });
  });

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
    const learnerOpaqueId = resolveActorOpaqueId(auth.actor);
    const serverOriginErasureSeq = authorityStore.getLatestErasureSeq() + 1;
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
    const transcriptIds = cognitiveStore.listChatTranscripts(auth.actor.namespaceId, learnerOpaqueId);
    return c.json({ ok: true, value: { learnerOpaqueId, transcriptIds } });
  });

  deps.app.get('/api/v3/cognitive/chats/:transcriptId', (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const transcriptId = c.req.param('transcriptId');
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
    if (!isValidKernelId(transcriptId) || transcriptId.startsWith('ai_task_') || transcriptId.startsWith('learning-report:')) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid or reserved transcriptId.', retryable: false } }, 400);
    }
    const body = await deps.readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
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
    sealScratchpadsForSubmission,
    backupCompanionStores(backupName: string) {
      fs.mkdirSync(path.resolve(deps.backupDir), { recursive: true });
      annotationStore.backupToFile(companionBackupPath(backupName, 'annotation.db'));
      cognitiveStore.backupToFile(companionBackupPath(backupName, 'cognitive.db'));
    },
    async restoreWithAuthority(backupName: string, kernelBackupPath: string) {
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

      deps.handle.restoreFromFile(kernelBackupPath);
      const newInc = authorityStore.issueNextIncarnation(backupName, nowMs());
      deps.handle.app.kernel.engine.setRestoreIncarnation(newInc, true);
      deps.handle.app.kernel.subsystems.setRestoreIncarnation(newInc, true);
      deps.onKernelStoreReopened?.();
      const erasures = authorityStore.listAllErasures();
      for (const e of erasures) {
        deps.onBeforeAuthorityErasure?.(e);
        deps.handle.app.kernel.engine.forceEraseForAuthority({
          namespaceId: e.namespaceId,
          scope:
            e.scope.scope === 'run'
              ? { scope: 'run', runId: e.scope.runId }
              : { scope: 'subject', learnerOpaqueId: e.scope.learnerOpaqueId },
        });
        annotationStore.applyErasure(e);
        cognitiveStore.forceApplyErasure(e);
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
