import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import { annotationDocSchema, annotationPhaseSchema, historicalAnnotationSchema } from '@tutor/contract';
import {
  KERNEL_ID_PATTERN,
  computeJcsDigest,
  type ActorContext,
  type ActorOpaqueId,
  type NodeId,
  type ProjectedView,
  type RunId,
  type VersionedDigest,
} from '@learning-kernel/core';
import { readableInkPngSize, type RestartableOwnClassKernel } from '@ownclass/plugins';
import type { MergeAnnotationDraftResult, VersionedAnnotationDraft } from '@ownclass/annotation-store';
import { ExplorationTrailViewSchema, evaluateIttPromotionGate } from '@ownclass/cognitive-core';
import { boundFrozenDraftInk } from './host-answer-drafts.js';
import { submittedInkRefs } from './host-submitted-evidence.js';
import { deriveScopedAnnotationArtifactId } from './kernel-run-host-guard.js';
import type { MultiKernelHostBundle } from './multikernel-coordinator.js';

const MAX_TOOL_TTL_MS = 3_600_000;
const MIN_TOOL_TTL_MS = 1_000;

function isValidKernelId(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 128 && KERNEL_ID_PATTERN.test(v);
}

function isReservedChatTranscriptId(id: string): boolean {
  return ['ai_task_', 'attempt_review_', 'learning-report:', 'v2-history:'].some((prefix) => id.startsWith(prefix));
}

const annotationAnchor = z.string().min(1);
const textMarks = z.array(
  z.strictObject({
    id: z.string(),
    kind: z.enum(['highlight', 'callout', 'underline']),
    range: z.tuple([z.number(), z.number()]),
    note: z.string().optional(),
  }),
);
const inkStroke = z.strictObject({
  strokeId: z.string().min(1),
  tool: z.enum(['pen', 'highlighter']),
  color: z.string(),
  width: z.number().positive(),
  points: z
    .array(
      z.strictObject({ x: z.number(), y: z.number(), pressure: z.number(), timestampMs: z.number() }),
    )
    .min(1),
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
  strokes: z.array(
    inkStroke.extend({
      coordinateHeight: z.number().positive().optional(),
      placement: z
        .strictObject({
          key: z.string().regex(/^sha256:jcs-v1:[a-f0-9]{64}$/),
          x: z.number(),
          y: z.number(),
          width: z.number().positive(),
          height: z.number().positive(),
        })
        .optional(),
    }),
  ),
});

const declaredAnnotationFormat = z.object({
  anchorTargetId: annotationAnchor,
  format: z.string().min(1).refine((format) => format.trim() === format), marks: z.array(z.unknown()),
});

function canReplaceOpaqueAnnotation(previous: VersionedAnnotationDraft, request: VersionedAnnotationDraft) {
  if (previous.payloadSchemaVersion !== request.payloadSchemaVersion) return false;
  if (isDeepStrictEqual(previous.draft, request.draft)) return true;
  const existing = declaredAnnotationFormat.safeParse(previous.draft);
  const incoming = declaredAnnotationFormat.safeParse(request.draft);
  return (
    existing.success &&
    incoming.success &&
    existing.data.format === incoming.data.format &&
    existing.data.anchorTargetId === incoming.data.anchorTargetId
  );
}

function decodeNativeAnnotation(record: VersionedAnnotationDraft) {
  if (record.payloadSchemaVersion !== 1) return undefined;
  const native = nativeInkAnnotation.safeParse(record.draft);
  if (native.success) return native.data;
  const text = legacyTextAnnotation.safeParse(record.draft);
  if (text.success) return { ...text.data, strokes: undefined, logicalWidth: undefined };
  const extension = extensionInkAnnotation.safeParse(record.draft);
  if (extension.success) {
    return {
      anchorTargetId: extension.data.anchorTargetId, marks: undefined, strokes: extension.data.marks,
      logicalWidth: undefined,
    };
  }
  return undefined;
}

function mergeNativeAnnotation(
  previous: VersionedAnnotationDraft,
  request: VersionedAnnotationDraft,
): MergeAnnotationDraftResult {
  const existing = decodeNativeAnnotation(previous);
  const incoming = decodeNativeAnnotation(request);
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
  return {
    status: 'merged',
    draft: {
      anchorTargetId: incoming.anchorTargetId,
      marks,
      strokes,
      ...(logicalWidth === undefined ? {} : { logicalWidth }),
    },
  };
}

function checkedHistoricalAnnotation(raw: unknown, requestedPhase: 'scratch' | 'correction') {
  if (raw === undefined) return {};
  const parsed = historicalAnnotationSchema.safeParse(raw);
  if (!parsed.success || parsed.data.phase !== requestedPhase) {
    return { issue: 'Stored annotation does not match its original phase or versioned schema.' };
  }
  const { base, layout, sourceResponseId, document, access, sealedAt } = parsed.data;
  if (
    layout &&
    (layout.questionRevisionId !== sourceResponseId ||
      Math.ceil(layout.cssWidth * layout.pixelRatio) !== base.width ||
      Math.ceil(layout.cssHeight * layout.pixelRatio) !== base.height)
  ) {
    return { issue: 'Stored annotation layout is bound to a different frozen response revision or base geometry.' };
  }
  if (access === 'editable' && (!layout || sealedAt !== null)) {
    return { issue: 'Stored annotation layout or sealed state does not permit edits.' };
  }
  const bytes = Buffer.from(base.pngBase64, 'base64');
  const png = readableInkPngSize(bytes);
  if (
    !png ||
    png.width !== base.width ||
    png.height !== base.height ||
    document.baseWidth !== base.width ||
    document.baseHeight !== base.height ||
    createHash('sha256').update(bytes).digest('hex') !== base.sha256
  ) {
    return { issue: 'Stored annotation PNG cannot be decoded or does not match its original base.' };
  }
  return { historical: parsed.data };
}

type PortalHeaderReader = { req: { header: (name: string) => string | undefined } };

type CognitiveAnnotationRouteDeps = {
  readonly app: Hono;
  readonly handle: RestartableOwnClassKernel;
  readonly multiKernel: MultiKernelHostBundle;
  readonly clock: { readonly nowIso: () => string };
  readonly authorizeLearningRead: (actor: ActorContext, runId: RunId) => Promise<boolean>;
  readonly authorizeLearningWrite: (actor: ActorContext, runId: RunId) => Promise<void>;
  readonly isSystemAdmin: (actor: ActorContext) => boolean;
  readonly resolvePortalAndActor: (c: PortalHeaderReader) =>
    | { readonly ok: true; readonly actor: ActorContext }
    | { readonly ok: false; readonly status: 400 | 401; readonly message: string };
  readonly readJsonBounded: (req: Request) => Promise<
    | { readonly ok: true; readonly data: Record<string, unknown> }
    | { readonly ok: false; readonly status: ContentfulStatusCode; readonly message: string }
  >;
};

export function mountCognitiveAnnotationRoutes(deps: CognitiveAnnotationRouteDeps): void {
  const {
    authorityStore, annotationStore, cognitiveStore, toolExecutor, resolveActorOpaqueId,
    getWritableRunOrigin, isCurrentRun, syncCognitiveOutboxForNamespace,
  } = deps.multiKernel;
  const nowMs = () => Date.parse(deps.clock.nowIso()) || 1_700_000_000_000;

  async function authorizeRunNodeAndResolveOpaqueId(
    actor: ActorContext,
    runIdRaw: string,
    nodeIdRaw: string,
  ): Promise<
    | { readonly ok: true; readonly runId: RunId; readonly nodeId: NodeId; readonly learnerOpaqueId: ActorOpaqueId; readonly writable: boolean }
    | { readonly ok: false; readonly status: ContentfulStatusCode; readonly message: string }
  > {
    if (!isValidKernelId(runIdRaw) || !isValidKernelId(nodeIdRaw)) {
      return { ok: false, status: 400, message: 'Invalid runId or nodeId format.' };
    }
    const runId = runIdRaw as RunId;
    const nodeId = nodeIdRaw as NodeId;
    if (!(await deps.authorizeLearningRead(actor, runId))) {
      return { ok: false, status: 403, message: 'Learning access was revoked.' };
    }
    const viewRes = await deps.handle.app.kernel.engine.getView(actor, runId);
    if (!viewRes.ok) {
      const status: ContentfulStatusCode = viewRes.error.code === 'UNAUTHORIZED' ? 403 : 404;
      return { ok: false, status, message: viewRes.error.message };
    }
    const node = viewRes.value.nodes?.[nodeId];
    if (!node) return { ok: false, status: 404, message: `Node "${nodeId}" not found in run "${runId}".` };
    const anchor = deps.handle.app.kernel.engine.getRunAnchor(runId);
    if (!anchor || !isCurrentRun(actor.namespaceId, runId)) {
      return { ok: false, status: 404, message: `Run "${runId}" not found.` };
    }
    return {
      ok: true, runId, nodeId, learnerOpaqueId: anchor.learnerOpaqueId,
      writable: node.allowedCommands.includes('submit_delivery'),
    };
  }

  deps.app.get('/api/v3/annotations/:runId/:nodeId', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const check = await authorizeRunNodeAndResolveOpaqueId(auth.actor, c.req.param('runId'), c.req.param('nodeId'));
    if (!check.ok) {
      return c.json(
        { ok: false, error: { code: check.status === 403 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: check.message, retryable: false } },
        check.status,
      );
    }
    const scopeKey = `${auth.actor.namespaceId}|${check.learnerOpaqueId}|${check.runId}|${check.nodeId}`;
    const phase = annotationPhaseSchema.safeParse(c.req.query('phase') ?? 'scratch');
    if (!phase.success) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid annotation phase.', retryable: false } }, 400);
    const { historical, issue } = checkedHistoricalAnnotation(annotationStore.getHistoricalAnnotation(scopeKey, phase.data), phase.data);
    const record = phase.data === 'scratch' ? annotationStore.getAnnotation(scopeKey) : undefined;
    c.header('Cache-Control', 'private, no-store');
    return c.json({
      ok: true,
      value: {
        ...(record ?? { revision: historical?.sourceRevision ?? 0, draft: historical?.document ?? null }),
        ...(historical ? { historical } : {}),
        ...(issue ? { historicalIssue: issue } : {}),
      },
    });
  });

  deps.app.post('/api/v3/annotations/:runId/:nodeId', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const runIdParam = c.req.param('runId');
    const nodeIdParam = c.req.param('nodeId');
    if (!isValidKernelId(runIdParam) || !isValidKernelId(nodeIdParam)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid runId or nodeId format.', retryable: false } }, 400);
    }
    const body = await deps.readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const rawExpectedRevision = body.data['expectedRevision'];
    const mutationId = typeof body.data['mutationId'] === 'string' ? body.data['mutationId'] : '';
    const rawPayloadSchemaVersion = body.data['payloadSchemaVersion'] ?? 1;
    if (
      typeof rawExpectedRevision !== 'number' ||
      !Number.isInteger(rawExpectedRevision) ||
      rawExpectedRevision < 0 ||
      !isValidKernelId(mutationId) ||
      typeof rawPayloadSchemaVersion !== 'number' ||
      !Number.isSafeInteger(rawPayloadSchemaVersion) ||
      rawPayloadSchemaVersion < 1 ||
      body.data['draft'] === undefined
    ) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid annotation draft or revision.', retryable: false } }, 400);
    }
    const expectedRevision = rawExpectedRevision;
    const payloadSchemaVersion = rawPayloadSchemaVersion;
    return deps.handle.app.kernel.engine._withWriteLock(runIdParam, async () => {
      const check = await authorizeRunNodeAndResolveOpaqueId(auth.actor, runIdParam, nodeIdParam);
      if (!check.ok) {
        return c.json(
          { ok: false, error: { code: check.status === 403 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: check.message, retryable: false } },
          check.status,
        );
      }
      await deps.authorizeLearningWrite(auth.actor, check.runId);
      const serverOriginErasureSeq = getWritableRunOrigin(auth.actor, check.runId);
      if (serverOriginErasureSeq === undefined) {
        return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'This run cannot be edited by this actor.', retryable: false } }, 403);
      }
      const db = deps.handle.app.kernel.store.db;
      if (
        !check.writable ||
        db.prepare('SELECT 1 FROM host_learning_attempts WHERE namespace_id=? AND run_id=? AND submitted_at IS NOT NULL').get(auth.actor.namespaceId, check.runId)
      ) {
        return c.json({ ok: false, error: { code: 'CONCURRENCY_CONFLICT', message: 'Annotation is read only.', retryable: false } }, 409);
      }
      const scopeKey = `${auth.actor.namespaceId}|${check.learnerOpaqueId}|${check.runId}|${check.nodeId}`;
      const { historical, issue } = checkedHistoricalAnnotation(annotationStore.getHistoricalAnnotation(scopeKey, 'scratch'), 'scratch');
      if (issue) return c.json({ ok: false, error: { code: 'CONCURRENCY_CONFLICT', message: issue, retryable: false } }, 409);
      let draft: unknown = body.data['draft'];
      if (historical) {
        const inProgress = db
          .prepare('SELECT 1 FROM host_learning_attempts WHERE namespace_id=? AND run_id=? AND student_id=? AND submitted_at IS NULL')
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
        return c.json(
          { ok: false, error: { code: 'CONCURRENCY_CONFLICT', message: 'Existing annotation draft is incompatible with this edit.', retryable: false } },
          409,
        );
      }
      const status: ContentfulStatusCode = res.status === 'saved' ? 200 : 409;
      return c.json({ ok: res.status === 'saved', value: res }, status);
    });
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
    const rawTtlMs = body.data['ttlMs'] ?? 60_000;
    if (
      !isValidKernelId(invocationId) ||
      !isValidKernelId(exactToolId) ||
      typeof exactVersion !== 'string' ||
      exactVersion.length === 0 ||
      typeof turnId !== 'string' ||
      turnId.length === 0 ||
      typeof rawTtlMs !== 'number' ||
      !Number.isFinite(rawTtlMs) ||
      rawTtlMs < MIN_TOOL_TTL_MS ||
      rawTtlMs > MAX_TOOL_TTL_MS
    ) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid tool prepare parameters.', retryable: false } }, 400);
    }
    const ttlMs = rawTtlMs;
    const argsDigest = computeJcsDigest(body.data['args'] ?? {});
    try {
      const rec = authorityStore.prepareToolInvocation({
        invocationId, principalId: auth.actor.principalId, turnId, exactToolId, exactVersion, argsDigest,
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
      totalAssigned: stats.totalAssigned, totalStartedTraces: stats.totalStartedTraces,
      minRequiredSampleSize: 80, maxAllowedDropoutRate: 0.2, canaryMinusControlLowerBound: 0,
      nonInferiorityMargin: 0.02, humanApproved: false,
    });
    return c.json({ ok: true, value: { ...stats, promotionGate: gate } });
  });

  deps.app.post('/api/v3/cognitive/sync', (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    return c.json({ ok: true, value: syncCognitiveOutboxForNamespace(auth.actor.namespaceId) });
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
    const transcriptIds = cognitiveStore
      .listChatTranscripts(auth.actor.namespaceId, learnerOpaqueId)
      .filter((id) => !isReservedChatTranscriptId(id));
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
      transcriptId, namespaceId: auth.actor.namespaceId, learnerOpaqueId,
      originErasureSeq: serverOriginErasureSeq, content: body.data['content'] ?? body.data,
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

  function isArtifactBoundToRun(
    namespaceId: string,
    runId: RunId,
    view: ProjectedView,
    artifactId: string,
    revision: number,
    expectedHash?: string,
  ): boolean {
    const db = deps.handle.app.kernel.store.db;
    const matchHash = (hash: string) => expectedHash === undefined || hash === expectedHash;
    for (const [nodeId, nv] of Object.entries(view.nodes ?? {})) {
      if (deriveScopedAnnotationArtifactId(namespaceId, runId, nodeId) === artifactId) return true;
      const boundDraft = boundFrozenDraftInk(db, { namespaceId, runId, nodeId }, artifactId, revision);
      if (boundDraft && matchHash(boundDraft.contentHash)) return true;
      for (const att of nv.attempts ?? []) {
        for (const del of att.deliveries) {
          if (submittedInkRefs(db, { namespaceId, runId, nodeId }, del).some((r) => r.artifactId === artifactId && r.revision === revision && matchHash(r.contentHash))) {
            return true;
          }
          for (const entry of del.entries) {
            const p = entry.payload.kind === 'reuse_delivery' ? entry.payload.frozenPayload : entry.payload;
            if (p?.kind === 'artifact_ref' && p.ref.artifactId === artifactId && p.ref.revision === revision && matchHash(p.ref.contentHash)) {
              return true;
            }
          }
        }
      }
    }
    const pinnedRow = z
      .object({ content_hash: z.string() })
      .optional()
      .parse(
        cognitiveStore
          .getDb()
          .prepare('SELECT content_hash FROM asset_pin_ledger WHERE namespace_id = ? AND artifact_id = ? AND revision = ? AND pinned_by_run_id = ? LIMIT 1')
          .get(namespaceId, artifactId, revision, runId),
      );
    return pinnedRow !== undefined && matchHash(pinnedRow.content_hash);
  }

  function canAssociatePinWithRun(
    namespaceId: string,
    runId: RunId,
    learnerOpaqueId: ActorOpaqueId,
    view: ProjectedView,
    artifactId: string,
    revision: number,
    contentHash: string,
  ): boolean {
    if (isArtifactBoundToRun(namespaceId, runId, view, artifactId, revision, contentHash)) {
      return true;
    }
    const db = deps.handle.app.kernel.store.db;
    if (artifactId.startsWith('ink_') || artifactId.startsWith('ann_')) {
      return false;
    }
    if (
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'host_frozen_draft_ink'").get() &&
      db.prepare('SELECT 1 FROM host_frozen_draft_ink WHERE namespace_id = ? AND artifact_id = ? AND revision = ? LIMIT 1').get(namespaceId, artifactId, revision)
    ) {
      return false;
    }
    if (
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'artifacts'").get() &&
      db.prepare('SELECT 1 FROM artifacts WHERE artifact_id = ? AND revision = ? LIMIT 1').get(artifactId, revision)
    ) {
      return false;
    }
    const existingPins = z
      .array(z.object({ pinned_by_run_id: z.string(), content_hash: z.string() }))
      .parse(
        cognitiveStore
          .getDb()
          .prepare('SELECT pinned_by_run_id, content_hash FROM asset_pin_ledger WHERE namespace_id = ? AND artifact_id = ? AND revision = ?')
          .all(namespaceId, artifactId, revision),
      );
    for (const pin of existingPins) {
      if (pin.content_hash !== contentHash) return false;
      const pinOwner = deps.handle.app.kernel.engine.getRunAnchor(pin.pinned_by_run_id as RunId)?.learnerOpaqueId;
      if (!pinOwner || pinOwner !== learnerOpaqueId) return false;
    }
    return true;
  }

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
        400,
      );
    }
    for (const entry of parsed.data.entries) {
      if (!(await deps.authorizeLearningRead(auth.actor, entry.runId))) {
        return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: `Unauthorized runId "${entry.runId}" in trail.`, retryable: false } }, 403);
      }
      await deps.authorizeLearningWrite(auth.actor, entry.runId);
      const viewCheck = await deps.handle.app.kernel.engine.getView(auth.actor, entry.runId);
      if (!viewCheck.ok) {
        return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: `Unauthorized runId "${entry.runId}" in trail.`, retryable: false } }, 403);
      }
    }
    if (parsed.data.entries.some((entry) => !isCurrentRun(auth.actor.namespaceId, entry.runId))) {
      return c.json({ ok: false, error: { code: 'STATE_NOT_ALLOWED', message: 'An exploration trail run was erased.', retryable: false } }, 409);
    }
    if (!deps.resolvePortalAndActor(c).ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Session expired.', retryable: false } }, 401);
    const learnerOpaqueId = resolveActorOpaqueId(auth.actor);
    const serverOriginErasureSeq = authorityStore.getLatestErasureSeq() + 1;
    const saved = cognitiveStore.saveExplorationTrail({
      namespaceId: auth.actor.namespaceId, learnerOpaqueId, originErasureSeq: serverOriginErasureSeq,
      trail: parsed.data, updatedAt: deps.clock.nowIso(),
    });
    return c.json({ ok: true, value: saved });
  });

  deps.app.post('/api/v3/cognitive/media/pin', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const body = await deps.readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const artifactId = body.data['artifactId'];
    const rawRevision = body.data['revision'];
    const runIdRaw = body.data['runId'];
    const contentHash = body.data['contentHash'];
    if (
      !isValidKernelId(artifactId) ||
      typeof rawRevision !== 'number' ||
      !Number.isInteger(rawRevision) ||
      rawRevision < 1 ||
      !isValidKernelId(runIdRaw) ||
      typeof contentHash !== 'string' ||
      !/^sha256:[a-zA-Z0-9._:-]{4,128}$/.test(contentHash)
    ) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid media pin payload.', retryable: false } }, 400);
    }
    const revision = rawRevision;
    const runId = runIdRaw as RunId;
    if (!(await deps.authorizeLearningRead(auth.actor, runId))) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Learning access was revoked.', retryable: false } }, 403);
    }
    await deps.authorizeLearningWrite(auth.actor, runId);
    const viewRes = await deps.handle.app.kernel.engine.getView(auth.actor, runId);
    if (!viewRes.ok) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: viewRes.error.message, retryable: false } }, 403);
    }
    const anchor = deps.handle.app.kernel.engine.getRunAnchor(runId);
    if (!anchor || !isCurrentRun(auth.actor.namespaceId, runId)) {
      return c.json({ ok: false, error: { code: 'STATE_NOT_ALLOWED', message: 'This run was erased.', retryable: false } }, 409);
    }
    if (auth.actor.hostMeta?.['role'] !== 'teacher' && !deps.isSystemAdmin(auth.actor) && getWritableRunOrigin(auth.actor, runId, anchor) === undefined) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'This run cannot be modified by this actor.', retryable: false } }, 403);
    }
    if (!canAssociatePinWithRun(auth.actor.namespaceId, runId, anchor.learnerOpaqueId, viewRes.value, artifactId, revision, contentHash)) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Artifact is not associated with target run.', retryable: false } }, 403);
    }
    cognitiveStore.pinAssetForRun({
      namespaceId: auth.actor.namespaceId, artifactId, revision, runId,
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
    const runId = runIdRaw as RunId;
    if (!(await deps.authorizeLearningRead(auth.actor, runId))) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Learning access was revoked.', retryable: false } }, 403);
    }
    await deps.authorizeLearningWrite(auth.actor, runId);
    const viewRes = await deps.handle.app.kernel.engine.getView(auth.actor, runId);
    if (!viewRes.ok) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: viewRes.error.message, retryable: false } }, 403);
    }
    if (auth.actor.hostMeta?.['role'] !== 'teacher' && !deps.isSystemAdmin(auth.actor) && getWritableRunOrigin(auth.actor, runId) === undefined) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'This run cannot be modified by this actor.', retryable: false } }, 403);
    }
    return c.json({ ok: true, value: cognitiveStore.releasePinsForRun(runId, auth.actor.namespaceId) });
  });

  deps.app.get('/api/v3/cognitive/media/pins/:artifactId/:revision', async (c) => {
    const auth = deps.resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: auth.message, retryable: false } }, auth.status);
    const artifactId = c.req.param('artifactId');
    const rawRevision = c.req.param('revision');
    const revision = /^\d+$/.test(rawRevision) ? Number(rawRevision) : Number.NaN;
    if (!isValidKernelId(artifactId) || !Number.isInteger(revision) || revision < 1) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid artifactId or revision.', retryable: false } }, 400);
    }
    const role = auth.actor.hostMeta?.['role'];
    const runIdQ = c.req.query('runId');
    if (role !== 'teacher' && !deps.isSystemAdmin(auth.actor)) {
      if (!runIdQ || !isValidKernelId(runIdQ)) {
        return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Teacher role or authorized runId query required.', retryable: false } }, 403);
      }
      const runId = runIdQ as RunId;
      if (!(await deps.authorizeLearningRead(auth.actor, runId))) {
        return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Learning access was revoked.', retryable: false } }, 403);
      }
      const viewRes = await deps.handle.app.kernel.engine.getView(auth.actor, runId);
      if (!viewRes.ok) {
        return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: viewRes.error.message, retryable: false } }, 403);
      }
      if (!isArtifactBoundToRun(auth.actor.namespaceId, runId, viewRes.value, artifactId, revision)) {
        return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Artifact is not associated with target run.', retryable: false } }, 403);
      }
    } else if (runIdQ !== undefined) {
      if (!isValidKernelId(runIdQ)) {
        return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid runId query.', retryable: false } }, 400);
      }
      const runId = runIdQ as RunId;
      if (!(await deps.authorizeLearningRead(auth.actor, runId))) {
        return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Learning access was revoked.', retryable: false } }, 403);
      }
      const viewRes = await deps.handle.app.kernel.engine.getView(auth.actor, runId);
      if (!viewRes.ok || !isArtifactBoundToRun(auth.actor.namespaceId, runId, viewRes.value, artifactId, revision)) {
        return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Artifact is not associated with target run.', retryable: false } }, 403);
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
      experimentId, assignmentUnitId, namespaceId: auth.actor.namespaceId,
      learnerOpaqueId: learnerOpaqueId as ActorOpaqueId, variantGroup, policyVersion,
      originErasureSeq: authorityStore.getLatestErasureSeq() + 1, assignedAtMs: nowMs(),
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
    const rawOutcomeScore = body.data['outcomeScore'];
    const experimentId = c.req.param('experimentId');
    if (
      !isValidKernelId(experimentId) ||
      !isValidKernelId(traceId) ||
      !isValidKernelId(assignmentUnitId) ||
      !isValidKernelId(learnerOpaqueId) ||
      typeof rawOutcomeScore !== 'number' ||
      !Number.isFinite(rawOutcomeScore)
    ) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid skill trace payload.', retryable: false } }, 400);
    }
    const outcomeScore = rawOutcomeScore;
    cognitiveStore.recordSkillTrace({
      traceId, experimentId, assignmentUnitId, namespaceId: auth.actor.namespaceId,
      learnerOpaqueId: learnerOpaqueId as ActorOpaqueId,
      originErasureSeq: authorityStore.getLatestErasureSeq() + 1, outcomeScore,
      recordedAt: deps.clock.nowIso(),
    });
    return c.json({ ok: true, value: { recorded: true } });
  });
}
