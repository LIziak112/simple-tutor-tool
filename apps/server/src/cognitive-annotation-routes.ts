import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import { annotationDocSchema, annotationPhaseSchema, historicalAnnotationSchema } from '@tutor/contract';
import {
  KERNEL_ID_PATTERN,
  type ActorContext,
  type ActorOpaqueId,
  type NodeId,
  type RunId,
} from '@learning-kernel/core';
import { readableInkPngSize, type RestartableOwnClassKernel } from '@ownclass/plugins';
import type { MergeAnnotationDraftResult, VersionedAnnotationDraft } from '@ownclass/annotation-store';
import type { MultiKernelHostBundle } from './multikernel-coordinator.js';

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
  format: z.string().min(1).refine((format) => format.trim() === format),
  marks: z.array(z.unknown()),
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
      anchorTargetId: extension.data.anchorTargetId,
      marks: undefined,
      strokes: extension.data.marks,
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
    authorityStore,
    annotationStore,
    cognitiveStore,
    resolveActorOpaqueId,
    getWritableRunOrigin,
    isCurrentRun,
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
      ok: true,
      runId,
      nodeId,
      learnerOpaqueId: anchor.learnerOpaqueId,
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
    const learnerOpaqueId = deps.handle.app.kernel.engine.getPrincipalOpaqueId(
      auth.actor.namespaceId,
      auth.actor.principalId,
    );
    if (!learnerOpaqueId) {
      return c.json({ ok: false, error: { code: 'NOT_FOUND', message: 'Chat transcript not found.', retryable: false } }, 404);
    }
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
}
