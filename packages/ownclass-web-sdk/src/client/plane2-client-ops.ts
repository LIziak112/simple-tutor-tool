/**
 * Plane 2 (`/api/v3/annotations/*` & `/api/v3/cognitive/*`) HTTP Client Operations
 *
 * Narrow internal collaborator for `OwnClassKernelClient`.
 */
import type { KernelErrorCode, Result, RunId } from '@learning-kernel/core';
import type {
  ErrorCodeGuard,
  KernelClientResult,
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

export interface ResolvedCognitiveMemory {
  readonly memoryId: string;
  readonly content: string;
  readonly userEdited: boolean;
}

export type CognitiveChatErrorCode = KernelErrorCode | 'NOT_FOUND';
export type AnnotationPhase = 'scratch' | 'correction';

export interface Plane2ClientContext {
  readonly baseUrl: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly credentials: RequestCredentials;
  readonly fetchImpl: typeof fetch;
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

const cognitiveMemoriesSchema: KernelValueSchema<{
  readonly learnerOpaqueId: string;
  readonly memories: readonly ResolvedCognitiveMemory[];
}> = {
  safeParse(raw: unknown) {
    if (!isPlainRecord(raw)) return { success: false };
    const learnerOpaqueId = raw['learnerOpaqueId'];
    const memoriesRaw = raw['memories'];
    if (typeof learnerOpaqueId !== 'string' || !Array.isArray(memoriesRaw)) return { success: false };
    const memories: ResolvedCognitiveMemory[] = [];
    for (const item of memoriesRaw) {
      if (
        !isPlainRecord(item) ||
        typeof item['memoryId'] !== 'string' ||
        typeof item['content'] !== 'string' ||
        typeof item['userEdited'] !== 'boolean'
      ) {
        return { success: false };
      }
      memories.push({
        memoryId: item['memoryId'],
        content: item['content'],
        userEdited: item['userEdited'],
      });
    }
    return { success: true, data: { learnerOpaqueId, memories } };
  },
};

const overrideCognitiveMemorySchema: KernelValueSchema<{
  readonly memoryId: string;
  readonly kind: 'user_edit' | 'user_delete_tombstone';
}> = {
  safeParse(raw: unknown) {
    if (!isPlainRecord(raw)) return { success: false };
    const memoryId = raw['memoryId'];
    const kind = raw['kind'];
    if (typeof memoryId !== 'string') return { success: false };
    if (kind !== 'user_edit' && kind !== 'user_delete_tombstone') return { success: false };
    return { success: true, data: { memoryId, kind } };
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
    const ct = res.headers.get('content-type') ?? '';
    if (!ct.includes('application/json')) {
      return {
        ok: false,
        error: { code: fallbackCode, message: `HTTP ${res.status}`, retryable: transient },
      };
    }
    let parsed: unknown;
    try {
      parsed =
        typeof res.text === 'function'
          ? JSON.parse(await ctx.awaitWithSignal(res.text(), effectiveSignal))
          : await ctx.awaitWithSignal(res.json(), effectiveSignal);
    } catch {
      return {
        ok: false,
        error: { code: fallbackCode, message: `Malformed JSON response (HTTP ${res.status}).`, retryable: transient || res.ok },
      };
    }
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

export function getCognitiveMemoriesOp(
  ctx: Plane2ClientContext,
  signal?: AbortSignal,
): Promise<Result<{ readonly learnerOpaqueId: string; readonly memories: readonly ResolvedCognitiveMemory[] }>> {
  return ctx.request('GET', '/api/v3/cognitive/memories', undefined, signal, {
    valueSchema: cognitiveMemoriesSchema,
  });
}

export function overrideCognitiveMemoryOp(
  ctx: Plane2ClientContext,
  input: {
    readonly memoryId: string;
    readonly kind: 'user_edit' | 'user_delete_tombstone';
    readonly editedContent?: string;
  },
  signal?: AbortSignal,
): Promise<Result<{ readonly memoryId: string; readonly kind: 'user_edit' | 'user_delete_tombstone' }>> {
  return ctx.request(
    'PUT',
    `/api/v3/cognitive/memories/${encodeURIComponent(input.memoryId)}/override`,
    {
      kind: input.kind,
      ...(input.editedContent !== undefined ? { editedContent: input.editedContent } : {}),
    },
    signal,
    { valueSchema: overrideCognitiveMemorySchema },
  );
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
