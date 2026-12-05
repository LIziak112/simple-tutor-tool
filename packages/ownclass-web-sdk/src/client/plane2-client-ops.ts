/**
 * Plane 2 (`/api/v3/annotations/*` & `/api/v3/cognitive/*`) HTTP Client Operations
 *
 * Narrow internal collaborator for `OwnClassKernelClient`.
 */
import type { KernelErrorCode, Result, RunId } from '@learning-kernel/core';
import type { ErrorCodeGuard, KernelClientResult } from './kernel-client.js';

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
  request<T, AdditionalErrorCode extends string = never>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    isAdditionalErrorCode?: ErrorCodeGuard<AdditionalErrorCode>,
  ): Promise<KernelClientResult<T, KernelErrorCode | AdditionalErrorCode>>;
}

function isCognitiveChatAdditionalErrorCode(code: string): code is 'NOT_FOUND' {
  return code === 'NOT_FOUND';
}

export function getNodeAnnotationOp(
  ctx: Plane2ClientContext,
  runId: RunId,
  nodeId: string,
  signal?: AbortSignal,
  options?: { readonly phase?: AnnotationPhase },
): Promise<Result<{ readonly revision: number; readonly draft: unknown }>> {
  const qs = options?.phase === 'correction' ? '?phase=correction' : '';
  return ctx.request(
    'GET',
    `/api/v3/annotations/${encodeURIComponent(runId)}/${encodeURIComponent(nodeId)}${qs}`,
    undefined,
    signal,
  );
}

export type SaveNodeAnnotationOutcome =
  | { readonly status: 'saved'; readonly newRevision: number; readonly replayed: boolean }
  | { readonly status: 'idempotency_conflict' }
  | { readonly status: 'revision_conflict'; readonly latestRevision: number };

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
  try {
    const res = await ctx.fetchImpl(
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
        ...(signal !== undefined ? { signal } : {}),
      },
    );
    const ct = res.headers.get('content-type') ?? '';
    if (!ct.includes('application/json')) {
      return {
        ok: false,
        error: { code: 'CAPABILITY_UNAVAILABLE', message: `HTTP ${res.status}`, retryable: res.status >= 500 },
      };
    }
    const parsed: unknown = await res.json();
    if (typeof parsed === 'object' && parsed !== null) {
      const value = Reflect.get(parsed, 'value');
      if (typeof value === 'object' && value !== null) {
        const status = Reflect.get(value, 'status');
        if (status === 'saved' || status === 'revision_conflict' || status === 'idempotency_conflict') {
          return { ok: true, value: value as SaveNodeAnnotationOutcome };
        }
      }
      const errObj = Reflect.get(parsed, 'error');
      if (
        typeof errObj === 'object' &&
        errObj !== null &&
        typeof Reflect.get(errObj, 'code') === 'string' &&
        typeof Reflect.get(errObj, 'message') === 'string' &&
        typeof Reflect.get(errObj, 'retryable') === 'boolean'
      ) {
        return {
          ok: false,
          error: {
            code: Reflect.get(errObj, 'code') as KernelErrorCode,
            message: Reflect.get(errObj, 'message') as string,
            retryable: Reflect.get(errObj, 'retryable') as boolean,
          },
        };
      }
    }
    return {
      ok: false,
      error: { code: 'CAPABILITY_UNAVAILABLE', message: `HTTP ${res.status}`, retryable: res.status >= 500 },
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
  return ctx.request('GET', '/api/v3/cognitive/memories', undefined, signal);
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
  >(
    'GET',
    `/api/v3/cognitive/chats/${encodeURIComponent(transcriptId)}`,
    undefined,
    signal,
    isCognitiveChatAdditionalErrorCode,
  );
}

export function saveCognitiveChatOp(
  ctx: Plane2ClientContext,
  transcriptId: string,
  content: unknown,
  signal?: AbortSignal,
): Promise<Result<{ readonly transcriptId: string; readonly learnerOpaqueId: string }>> {
  return ctx.request('POST', `/api/v3/cognitive/chats/${encodeURIComponent(transcriptId)}`, { content }, signal);
}
