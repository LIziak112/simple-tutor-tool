/**
 * Plane 2 & Plane 3 (`/api/v3/annotations/*`, `/api/v3/scratch-drafts/*` & `/api/v3/cognitive/*`)
 * HTTP Client Operations — narrow internal collaborator for `OwnClassKernelClient`.
 */
import { KERNEL_ID_PATTERN, type ActorOpaqueId, type KernelErrorCode, type Result, type RunId } from '@learning-kernel/core';
import { type NoteDoc, noteDocSchema } from '@tutor/contract';
import type {
  ErrorCodeGuard,
  KernelClientResult,
  KernelTombstoneSignal,
  KernelValueSchema,
} from './kernel-client.js';

const KERNEL_ERROR_CODES = new Set<string>([
  'VALIDATION_FAILED',
  'UNAUTHORIZED',
  'IDEMPOTENCY_CONFLICT',
  'CONCURRENCY_CONFLICT',
  'STATE_NOT_ALLOWED',
  'CAPABILITY_UNAVAILABLE',
  'PRIVACY_THRESHOLD_UNMET',
] satisfies readonly KernelErrorCode[]);

export function isKernelErrorCode(code: string): code is KernelErrorCode {
  return KERNEL_ERROR_CODES.has(code);
}

/**
 * Classifies gateway/proxy transient HTTP statuses (`408 Request Timeout`, `425 Too Early`,
 * `429 Too Many Requests`, `500..599` Bad Gateway / Service Unavailable / Gateway Timeout)
 * as `retryable: true` even when reverse proxies return HTML error pages instead of JSON.
 */
export function isTransientHttpStatus(status: number): boolean {
  return status === 0 || status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

export type CognitiveChatErrorCode = KernelErrorCode | 'NOT_FOUND';
export type AnnotationPhase = 'scratch' | 'correction';
export type ScratchDraftPhase = 'attempt' | 'scratch' | 'correction';
export type ScratchDraftDeniedKind = 'denied_access' | 'denied_content';

export interface ScratchDraftReadValue {
  readonly revision: number;
  readonly document: NoteDoc | null;
  readonly rawDocument: unknown;
}

export type PutScratchDraftOutcome =
  | { readonly status: 'saved'; readonly newRevision: number }
  | {
      readonly status: 'conflict';
      readonly conflictKind: 'revision_conflict' | 'idempotency_conflict';
      readonly latestRevision?: number | undefined;
    }
  | {
      readonly status: 'denied';
      readonly deniedKind: ScratchDraftDeniedKind;
      readonly httpStatus: number;
      readonly errorCode?: string | undefined;
    };

export interface Plane2ClientContext {
  readonly baseUrl: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly credentials: RequestCredentials;
  readonly fetchImpl: typeof fetch;
  readonly onTombstone?: ((signal: KernelTombstoneSignal) => void) | undefined;
  withRequestTimeout(signal?: AbortSignal): AbortSignal;
  awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T>;
  request<T, AdditionalErrorCode extends string = never>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    options?: {
      readonly isAdditionalErrorCode?: ErrorCodeGuard<AdditionalErrorCode> | undefined;
      readonly valueSchema?: KernelValueSchema<T> | undefined;
      readonly timeoutMs?: number | undefined;
    },
  ): Promise<KernelClientResult<T, KernelErrorCode | AdditionalErrorCode>>;
}

function isPlainRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}

function isKernelId(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 128 && KERNEL_ID_PATTERN.test(raw);
}

function parseTombstoneSignal(raw: unknown): KernelTombstoneSignal | null {
  if (!isPlainRecord(raw)) return null;
  if (raw['kind'] === 'run_erased' && isKernelId(raw['runId'])) {
    return { kind: 'run_erased', runId: raw['runId'] as RunId };
  }
  if (
    raw['kind'] === 'subject_erased' &&
    isKernelId(raw['learnerOpaqueId']) &&
    typeof raw['erasedThroughSeq'] === 'number' &&
    Number.isSafeInteger(raw['erasedThroughSeq']) &&
    raw['erasedThroughSeq'] >= 0
  ) {
    return {
      kind: 'subject_erased',
      learnerOpaqueId: raw['learnerOpaqueId'] as ActorOpaqueId,
      erasedThroughSeq: raw['erasedThroughSeq'],
    };
  }
  return null;
}

function maybeDispatch404Tombstone(
  ctx: Plane2ClientContext,
  httpStatus: number,
  parsedJson: unknown,
): KernelTombstoneSignal | null {
  if (httpStatus !== 404 || !isPlainRecord(parsedJson)) return null;
  const tombstone = parseTombstoneSignal(parsedJson['tombstone']);
  if (!tombstone) return null;
  const rawErr = parsedJson['error'];
  const code = isPlainRecord(rawErr) ? rawErr['code'] : rawErr;
  if (code === undefined || code === 'STATE_NOT_ALLOWED' || code === 'NOT_FOUND') {
    ctx.onTombstone?.(tombstone);
    return tombstone;
  }
  return null;
}

async function readResponseJson(
  ctx: Plane2ClientContext,
  res: Response,
  effectiveSignal: AbortSignal,
): Promise<{ readonly ok: true; readonly data: unknown } | { readonly ok: false }> {
  const ct = typeof res.headers?.get === 'function' ? (res.headers.get('content-type') ?? '') : 'application/json';
  if (ct.length > 0 && !ct.includes('application/json') && !ct.includes('+json')) {
    return { ok: false };
  }
  if (typeof res.text === 'function') {
    const rawText = await ctx.awaitWithSignal(res.text(), effectiveSignal);
    try {
      return { ok: true, data: JSON.parse(rawText) };
    } catch {
      return { ok: false };
    }
  }
  if (typeof res.json === 'function') {
    try {
      return { ok: true, data: await ctx.awaitWithSignal(res.json(), effectiveSignal) };
    } catch (err) {
      if (effectiveSignal.aborted) throw err;
      return { ok: false };
    }
  }
  return { ok: false };
}

function extractErrorCodeString(parsed: Record<string, unknown>): string | undefined {
  const rawErr = parsed['error'];
  if (typeof rawErr === 'string' && rawErr.length > 0) return rawErr;
  if (isPlainRecord(rawErr) && typeof rawErr['code'] === 'string' && rawErr['code'].length > 0) {
    return rawErr['code'];
  }
  return undefined;
}

function isCognitiveChatAdditionalErrorCode(code: string): code is 'NOT_FOUND' {
  return code === 'NOT_FOUND';
}

const nodeAnnotationSchema: KernelValueSchema<{
  readonly revision: number;
  readonly draft: unknown;
  readonly historical?: unknown;
}> = {
  safeParse(raw: unknown) {
    if (!isPlainRecord(raw)) return { success: false };
    const revision = raw['revision'];
    if (typeof revision !== 'number' || !Number.isFinite(revision) || revision < 0) {
      return { success: false };
    }
    return {
      success: true,
      data: {
        ...raw,
        revision,
        draft: raw['draft'],
      },
    };
  },
};

export type SaveNodeAnnotationOutcome =
  | { readonly status: 'saved'; readonly newRevision: number; readonly replayed: boolean }
  | { readonly status: 'idempotency_conflict' }
  | { readonly status: 'revision_conflict'; readonly latestRevision: number };

const saveNodeAnnotationOutcomeSchema: KernelValueSchema<SaveNodeAnnotationOutcome> = {
  safeParse(raw: unknown) {
    if (!isPlainRecord(raw)) return { success: false };
    const status = raw['status'];
    if (status === 'saved') {
      const newRevision = raw['newRevision'];
      const replayed = raw['replayed'];
      if (typeof newRevision === 'number' && Number.isFinite(newRevision) && typeof replayed === 'boolean') {
        return { success: true, data: { status: 'saved', newRevision, replayed } };
      }
      return { success: false };
    }
    if (status === 'idempotency_conflict') {
      return { success: true, data: { status: 'idempotency_conflict' } };
    }
    if (status === 'revision_conflict') {
      const latestRevision = raw['latestRevision'];
      if (typeof latestRevision === 'number' && Number.isFinite(latestRevision)) {
        return { success: true, data: { status: 'revision_conflict', latestRevision } };
      }
    }
    return { success: false };
  },
};

const cognitiveChatSchema: KernelValueSchema<{
  readonly transcriptId: string;
  readonly content: unknown;
  readonly createdAt: string;
}> = {
  safeParse(raw: unknown) {
    if (!isPlainRecord(raw)) return { success: false };
    const transcriptId = raw['transcriptId'];
    const createdAt = raw['createdAt'];
    if (typeof transcriptId !== 'string' || typeof createdAt !== 'string') return { success: false };
    return { success: true, data: { transcriptId, content: raw['content'], createdAt } };
  },
};

const saveCognitiveChatSchema: KernelValueSchema<{
  readonly transcriptId: string;
  readonly learnerOpaqueId: string;
}> = {
  safeParse(raw: unknown) {
    if (!isPlainRecord(raw)) return { success: false };
    const transcriptId = raw['transcriptId'];
    const learnerOpaqueId = raw['learnerOpaqueId'];
    if (typeof transcriptId !== 'string' || typeof learnerOpaqueId !== 'string') return { success: false };
    return { success: true, data: { transcriptId, learnerOpaqueId } };
  },
};

export function getNodeAnnotationOp(
  ctx: Plane2ClientContext,
  runId: RunId,
  nodeId: string,
  signal?: AbortSignal,
  options?: { readonly phase?: AnnotationPhase },
): Promise<Result<{ readonly revision: number; readonly draft: unknown; readonly historical?: unknown }>> {
  const qs = options?.phase === 'correction' ? '?phase=correction' : '';
  return ctx.request(
    'GET',
    `/api/v3/annotations/${encodeURIComponent(runId)}/${encodeURIComponent(nodeId)}${qs}`,
    undefined,
    signal,
    { valueSchema: nodeAnnotationSchema },
  );
}

export async function saveNodeAnnotationOp(
  ctx: Plane2ClientContext,
  input: {
    readonly runId: RunId;
    readonly nodeId: string;
    readonly expectedRevision: number;
    readonly mutationId: string;
    readonly payloadSchemaVersion?: number;
    readonly draft: unknown;
  },
  signal?: AbortSignal,
): Promise<Result<SaveNodeAnnotationOutcome>> {
  const effectiveSignal = ctx.withRequestTimeout(signal);
  try {
    const res = await ctx.awaitWithSignal(
      ctx.fetchImpl(
        `${ctx.baseUrl}/api/v3/annotations/${encodeURIComponent(input.runId)}/${encodeURIComponent(input.nodeId)}`,
        {
          method: 'POST',
          credentials: ctx.credentials,
          headers: { 'content-type': 'application/json', ...ctx.headers },
          body: JSON.stringify({
            expectedRevision: input.expectedRevision,
            mutationId: input.mutationId,
            payloadSchemaVersion: input.payloadSchemaVersion ?? 1,
            draft: input.draft,
          }),
          signal: effectiveSignal,
        },
      ),
      effectiveSignal,
    );
    const transient = isTransientHttpStatus(res.status);
    const fallbackCode: KernelErrorCode =
      res.status === 401 || res.status === 403 ? 'UNAUTHORIZED' : 'CAPABILITY_UNAVAILABLE';
    const body = await readResponseJson(ctx, res, effectiveSignal);
    if (!body.ok) {
      return {
        ok: false,
        error: { code: fallbackCode, message: `HTTP ${res.status}`, retryable: transient || res.ok },
      };
    }
    const parsed = body.data;
    maybeDispatch404Tombstone(ctx, res.status, parsed);
    if (isPlainRecord(parsed)) {
      const outcome = saveNodeAnnotationOutcomeSchema.safeParse(parsed['value']);
      if (outcome.success) {
        return { ok: true, value: outcome.data };
      }
      const errObj = parsed['error'];
      if (isPlainRecord(errObj)) {
        const rawCode = errObj['code'];
        const rawMessage = errObj['message'];
        const rawRetryable = errObj['retryable'];
        if (
          typeof rawCode === 'string' &&
          isKernelErrorCode(rawCode) &&
          typeof rawMessage === 'string' &&
          typeof rawRetryable === 'boolean'
        ) {
          return {
            ok: false,
            error: {
              code: rawCode,
              message: rawMessage,
              retryable: rawRetryable || transient,
            },
          };
        }
      }
    }
    return {
      ok: false,
      error: { code: fallbackCode, message: `HTTP ${res.status}`, retryable: transient },
    };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'CAPABILITY_UNAVAILABLE',
        message: err instanceof Error ? err.message : 'Network error',
        retryable: true,
      },
    };
  }
}

export async function getScratchDraftOp(
  ctx: Plane2ClientContext,
  runId: RunId,
  nodeId: string,
  options?: { readonly phase?: ScratchDraftPhase | undefined; readonly signal?: AbortSignal | undefined },
): Promise<Result<ScratchDraftReadValue>> {
  const qs = options?.phase === 'correction' ? '?phase=correction' : '';
  const effectiveSignal = ctx.withRequestTimeout(options?.signal);
  try {
    const res = await ctx.awaitWithSignal(
      ctx.fetchImpl(
        `${ctx.baseUrl}/api/v3/scratch-drafts/${encodeURIComponent(runId)}/${encodeURIComponent(nodeId)}${qs}`,
        {
          credentials: ctx.credentials,
          headers: { 'x-portal': 'student', ...ctx.headers },
          signal: effectiveSignal,
        },
      ),
      effectiveSignal,
    );
    const transient = isTransientHttpStatus(res.status);
    const body = await readResponseJson(ctx, res, effectiveSignal);
    if (body.ok) {
      const tomb = maybeDispatch404Tombstone(ctx, res.status, body.data);
      if (!res.ok) {
        const rawCode = isPlainRecord(body.data) ? extractErrorCodeString(body.data) : undefined;
        const code: KernelErrorCode =
          tomb || rawCode === 'STATE_NOT_ALLOWED'
            ? 'STATE_NOT_ALLOWED'
            : res.status === 401 || res.status === 403 || rawCode === 'UNAUTHORIZED'
              ? 'UNAUTHORIZED'
              : res.status === 400 || rawCode === 'VALIDATION_FAILED'
                ? 'VALIDATION_FAILED'
                : 'CAPABILITY_UNAVAILABLE';
        return {
          ok: false,
          error: {
            code,
            message: `Scratch draft read failed (HTTP ${res.status}).`,
            retryable: transient,
          },
        };
      }
      if (isPlainRecord(body.data) && body.data['ok'] === true && isPlainRecord(body.data['value'])) {
        const val = body.data['value'];
        const revision = val['revision'];
        if (typeof revision === 'number' && Number.isInteger(revision) && revision >= 0) {
          const rawDoc = val['document'] ?? null;
          if (rawDoc === null) {
            return { ok: true, value: { revision, document: null, rawDocument: null } };
          }
          const parsedDoc = noteDocSchema.safeParse(rawDoc);
          return {
            ok: true,
            value: {
              revision,
              document: parsedDoc.success ? parsedDoc.data : null,
              rawDocument: rawDoc,
            },
          };
        }
      }
      return {
        ok: false,
        error: {
          code: transient ? 'CAPABILITY_UNAVAILABLE' : 'VALIDATION_FAILED',
          message: `Invalid scratch draft response (HTTP ${res.status}).`,
          retryable: transient,
        },
      };
    }
    return {
      ok: false,
      error: {
        code: res.status === 401 || res.status === 403 ? 'UNAUTHORIZED' : 'CAPABILITY_UNAVAILABLE',
        message: `Scratch draft unavailable (HTTP ${res.status}).`,
        retryable: transient || res.ok,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'CAPABILITY_UNAVAILABLE',
        message: err instanceof Error ? err.message : 'Scratch draft unavailable',
        retryable: true,
      },
    };
  }
}

export async function putScratchDraftOp(
  ctx: Plane2ClientContext,
  runId: RunId,
  nodeId: string,
  input: {
    readonly expectedRevision: number;
    readonly mutationId?: string | undefined;
    readonly document: NoteDoc;
    readonly phase?: ScratchDraftPhase | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<Result<PutScratchDraftOutcome>> {
  const qs = input.phase === 'correction' ? '?phase=correction' : '';
  const effectiveSignal = ctx.withRequestTimeout(input.signal);
  try {
    const res = await ctx.awaitWithSignal(
      ctx.fetchImpl(
        `${ctx.baseUrl}/api/v3/scratch-drafts/${encodeURIComponent(runId)}/${encodeURIComponent(nodeId)}${qs}`,
        {
          method: 'PUT',
          credentials: ctx.credentials,
          headers: { 'content-type': 'application/json', 'x-portal': 'student', ...ctx.headers },
          body: JSON.stringify({
            expectedRevision: input.expectedRevision,
            ...(input.mutationId !== undefined ? { mutationId: input.mutationId } : {}),
            document: input.document,
          }),
          signal: effectiveSignal,
        },
      ),
      effectiveSignal,
    );
    const transient = isTransientHttpStatus(res.status);
    const body = await readResponseJson(ctx, res, effectiveSignal);
    const parsed = body.ok && isPlainRecord(body.data) ? body.data : null;
    const tomb = maybeDispatch404Tombstone(ctx, res.status, parsed);

    if (res.ok) {
      const rawVal = parsed && parsed['ok'] === true && isPlainRecord(parsed['value']) ? parsed['value'] : null;
      const newRevision = rawVal ? rawVal['newRevision'] : undefined;
      if (
        rawVal &&
        rawVal['status'] === 'saved' &&
        typeof newRevision === 'number' &&
        Number.isInteger(newRevision) &&
        newRevision > 0
      ) {
        return { ok: true, value: { status: 'saved', newRevision } };
      }
      return {
        ok: false,
        error: {
          code: 'VALIDATION_FAILED',
          message: `Malformed scratch draft save receipt (HTTP ${res.status}).`,
          retryable: true,
        },
      };
    }

    const errorCode = parsed ? extractErrorCodeString(parsed) : undefined;
    if (res.status === 403 || (res.status === 404 && (tomb !== null || errorCode === 'STATE_NOT_ALLOWED'))) {
      return {
        ok: true,
        value: {
          status: 'denied',
          deniedKind: 'denied_access',
          httpStatus: res.status,
          ...(errorCode !== undefined ? { errorCode } : {}),
        },
      };
    }
    if (res.status === 409) {
      if (errorCode === 'DRAFT_LOCKED' || errorCode === 'STATE_NOT_ALLOWED') {
        return {
          ok: true,
          value: {
            status: 'denied',
            deniedKind: 'denied_access',
            httpStatus: 409,
            errorCode,
          },
        };
      }
      const val = parsed && isPlainRecord(parsed['value']) ? parsed['value'] : null;
      const conflictKind =
        val && val['status'] === 'idempotency_conflict' ? 'idempotency_conflict' : 'revision_conflict';
      const latestRevision =
        val && typeof val['latestRevision'] === 'number' && Number.isFinite(val['latestRevision'])
          ? val['latestRevision']
          : undefined;
      return {
        ok: true,
        value: {
          status: 'conflict',
          conflictKind,
          ...(latestRevision !== undefined ? { latestRevision } : {}),
        },
      };
    }
    if (res.status === 400 || res.status === 413 || res.status === 422) {
      return {
        ok: true,
        value: {
          status: 'denied',
          deniedKind: 'denied_content',
          httpStatus: res.status,
          ...(errorCode !== undefined ? { errorCode } : {}),
        },
      };
    }

    return {
      ok: false,
      error: {
        code: res.status === 401 ? 'UNAUTHORIZED' : 'CAPABILITY_UNAVAILABLE',
        message: `Scratch draft save failed (${res.status})`,
        retryable: transient || res.status !== 401,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'CAPABILITY_UNAVAILABLE',
        message: err instanceof Error ? err.message : 'Scratch draft save failed',
        retryable: true,
      },
    };
  }
}

export function getCognitiveChatOp(
  ctx: Plane2ClientContext,
  transcriptId: string,
  signal?: AbortSignal,
): Promise<
  KernelClientResult<
    { readonly transcriptId: string; readonly content: unknown; readonly createdAt: string },
    CognitiveChatErrorCode
  >
> {
  return ctx.request<
    { readonly transcriptId: string; readonly content: unknown; readonly createdAt: string },
    'NOT_FOUND'
  >('GET', `/api/v3/cognitive/chats/${encodeURIComponent(transcriptId)}`, undefined, signal, {
    isAdditionalErrorCode: isCognitiveChatAdditionalErrorCode,
    valueSchema: cognitiveChatSchema,
  });
}

export function saveCognitiveChatOp(
  ctx: Plane2ClientContext,
  transcriptId: string,
  content: unknown,
  signal?: AbortSignal,
): Promise<Result<{ readonly transcriptId: string; readonly learnerOpaqueId: string }>> {
  return ctx.request('POST', `/api/v3/cognitive/chats/${encodeURIComponent(transcriptId)}`, { content }, signal, {
    valueSchema: saveCognitiveChatSchema,
  });
}
