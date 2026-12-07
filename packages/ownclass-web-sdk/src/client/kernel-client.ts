/**
 * Stage 3C: Thin Kernel-Native Frontend SDK (`OwnClassKernelClient`)
 */
import { KERNEL_ID_PATTERN } from '@learning-kernel/core';
import type {
  ActorOpaqueId,
  ArtifactRef,
  ItemId,
  ItemVersion,
  KernelCommand,
  KernelErrorCode,
  NamespaceId,
  NodeId,
  PrincipalId,
  ProjectedView,
  PublicContentItem,
  Result,
  RunAnchor,
  RunId,
  SlotId,
  TelemetryEventInput,
} from '@learning-kernel/core';
import {
  type KernelAnswerDraft,
  type WriteKernelAnswerDraft,
  kernelAnswerDraftSchema,
  writeKernelAnswerDraftSchema,
} from '@tutor/contract';
import {
  type CognitiveChatErrorCode,
  type Plane2ClientContext,
  type ResolvedCognitiveMemory,
  type SaveNodeAnnotationOutcome,
  getCognitiveChatOp,
  getCognitiveMemoriesOp,
  getNodeAnnotationOp,
  overrideCognitiveMemoryOp,
  saveCognitiveChatOp,
  saveNodeAnnotationOp,
} from './plane2-client-ops.js';

export const DEFAULT_KERNEL_COMMAND_TIMEOUT_MS = 15_000;

export type KernelCommandEnvelope =
  | KernelCommand
  | (Extract<KernelCommand, { readonly kind: 'submit_delivery' }> & { readonly companionInk?: ArtifactRef });

export interface PublicSlotSpec {
  readonly slotId: SlotId;
  readonly itemRef?: { readonly itemId: ItemId; readonly version: ItemVersion };
  readonly acceptKinds: readonly ('scalar' | 'explicit_blank' | 'artifact_ref' | 'reuse_delivery')[];
  readonly artifactDriverId?: string;
}

export interface PublicNodeSpec {
  readonly nodeId: NodeId;
  readonly materialRefs: readonly { readonly itemId: ItemId; readonly version: ItemVersion }[];
  readonly slots: readonly PublicSlotSpec[];
}

export interface PublicRunSpec {
  readonly specId: string;
  readonly version: string;
  readonly nodes: readonly PublicNodeSpec[];
}

export interface RunBootstrapData {
  readonly runId: RunId;
  readonly namespaceId?: NamespaceId;
  readonly principalId?: PrincipalId;
  readonly learnerOpaqueId?: ActorOpaqueId;
  readonly originErasureSeq?: number;
  readonly spec: PublicRunSpec;
  readonly publicItems: readonly Omit<PublicContentItem, 'ownerPrincipalId' | 'restrictedAssetKeys'>[];
  readonly initialView: ProjectedView;
  readonly historicalReview?: unknown;
  readonly orderingReferences?: unknown;
  readonly teacherReview?: unknown;
}

export type AnswerDraftResult =
  | { readonly status: 'saved' | 'conflict'; readonly draft: KernelAnswerDraft }
  | { readonly status: 'locked' | 'unavailable' };

export interface RenderedArtifactData {
  readonly mimeType: string;
  readonly representation: unknown;
  readonly generatedFromRevision: number;
}

export interface KernelClientOptions {
  readonly baseUrl: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly credentials?: RequestCredentials;
  readonly fetchImpl?: typeof fetch;
  readonly onTombstone?: (signal: KernelTombstoneSignal) => void;
  readonly commandTimeoutMs?: number;
}

export type KernelTombstoneSignal =
  | { readonly kind: 'run_erased'; readonly runId: RunId }
  | { readonly kind: 'subject_erased'; readonly learnerOpaqueId: ActorOpaqueId; readonly erasedThroughSeq: number };

export type KernelClientResult<T, ErrorCode extends string = KernelErrorCode> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: ErrorCode; readonly message: string; readonly retryable: boolean } };

export type ErrorCodeGuard<ErrorCode extends string> = (code: string) => code is ErrorCode;

const KERNEL_ERROR_CODES = new Set<string>([
  'VALIDATION_FAILED',
  'UNAUTHORIZED',
  'IDEMPOTENCY_CONFLICT',
  'CONCURRENCY_CONFLICT',
  'STATE_NOT_ALLOWED',
  'CAPABILITY_UNAVAILABLE',
  'PRIVACY_THRESHOLD_UNMET',
] satisfies readonly KernelErrorCode[]);

function isKernelErrorCode(code: string): code is KernelErrorCode {
  return KERNEL_ERROR_CODES.has(code);
}

function isTombstone(raw: unknown): raw is KernelTombstoneSignal {
  if (typeof raw !== 'object' || raw === null) return false;
  const kind = Reflect.get(raw, 'kind');
  if (kind === 'run_erased') {
    const id = Reflect.get(raw, 'runId');
    return typeof id === 'string' && KERNEL_ID_PATTERN.test(id);
  }
  if (kind !== 'subject_erased') return false;
  const id = Reflect.get(raw, 'learnerOpaqueId');
  const seq = Reflect.get(raw, 'erasedThroughSeq');
  return typeof id === 'string' && KERNEL_ID_PATTERN.test(id) && typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0;
}

function isResultEnvelope<T, ErrorCode extends string>(
  raw: unknown,
  isErrorCode: ErrorCodeGuard<ErrorCode>,
): raw is KernelClientResult<T, ErrorCode> {
  if (typeof raw !== 'object' || raw === null) return false;
  const ok = Reflect.get(raw, 'ok');
  if (ok === true && Reflect.has(raw, 'value')) return true;
  const rawError = Reflect.get(raw, 'error');
  if (ok === false && typeof rawError === 'object' && rawError !== null) {
    const code = Reflect.get(rawError, 'code');
    return (
      typeof code === 'string' &&
      isErrorCode(code) &&
      typeof Reflect.get(rawError, 'message') === 'string' &&
      typeof Reflect.get(rawError, 'retryable') === 'boolean'
    );
  }
  return false;
}

function toAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === 'string' && reason.length > 0 ? reason : '请求超时或已取消，请重试。');
}

async function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) throw toAbortError(signal);
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(toAbortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export class OwnClassKernelClient {
  private readonly baseUrl: string;
  private readonly headers: Readonly<Record<string, string>>;
  private readonly credentials: RequestCredentials;
  private readonly fetchImpl: typeof fetch;
  private readonly onTombstone?: (signal: KernelTombstoneSignal) => void;
  private readonly commandTimeoutMs: number;
  private readonly plane2Ctx: Plane2ClientContext;

  constructor(options: KernelClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.headers = options.headers ?? {};
    this.credentials = options.credentials ?? 'include';
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    if (options.onTombstone) this.onTombstone = options.onTombstone;
    this.commandTimeoutMs =
      typeof options.commandTimeoutMs === 'number' && Number.isFinite(options.commandTimeoutMs) && options.commandTimeoutMs > 0
        ? options.commandTimeoutMs
        : DEFAULT_KERNEL_COMMAND_TIMEOUT_MS;
    this.plane2Ctx = {
      baseUrl: this.baseUrl,
      headers: this.headers,
      credentials: this.credentials,
      fetchImpl: this.fetchImpl,
      request: this.request.bind(this),
    };
  }

  private withCommandTimeout(signal?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(this.commandTimeoutMs);
    return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  }

  private async request<T, AdditionalErrorCode extends string = never>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    isAdditionalErrorCode?: ErrorCodeGuard<AdditionalErrorCode>,
  ): Promise<KernelClientResult<T, KernelErrorCode | AdditionalErrorCode>> {
    const isAllowedErrorCode = (code: string): code is KernelErrorCode | AdditionalErrorCode =>
      isKernelErrorCode(code) || (isAdditionalErrorCode?.(code) ?? false);
    try {
      const res = await awaitWithAbort(
        this.fetchImpl(`${this.baseUrl}${path}`, {
          method,
          credentials: this.credentials,
          ...(signal ? { signal } : {}),
          headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...this.headers },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
        signal,
      );
      const fallbackCode = res.status === 401 || res.status === 403 ? 'UNAUTHORIZED' : 'CAPABILITY_UNAVAILABLE';
      if (!(res.headers.get('content-type') ?? '').includes('application/json')) {
        return { ok: false, error: { code: fallbackCode, message: `Unexpected HTTP ${res.status} non-JSON response.`, retryable: res.status >= 500 } };
      }
      const parsed: unknown = await awaitWithAbort(res.json(), signal);
      if (!isResultEnvelope<T, KernelErrorCode | AdditionalErrorCode>(parsed, isAllowedErrorCode)) {
        return { ok: false, error: { code: fallbackCode, message: `Malformed JSON envelope (HTTP ${res.status}).`, retryable: res.status >= 500 } };
      }
      if (!parsed.ok && parsed.error.code === 'STATE_NOT_ALLOWED' && res.status === 404) {
        const tombstone: unknown = Reflect.get(parsed, 'tombstone');
        if (isTombstone(tombstone)) this.onTombstone?.(tombstone);
      }
      return parsed;
    } catch (err) {
      return { ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: err instanceof Error ? err.message : String(err), retryable: true } };
    }
  }

  publishDocument(
    input: { readonly documentKind: string; readonly specId: string; readonly specVersion: string; readonly presetId: string; readonly presetOptions?: Readonly<Record<string, unknown>>; readonly source: unknown },
    signal?: AbortSignal,
  ): Promise<Result<{ readonly specId: string; readonly specVersion: string; readonly itemCount: number }>> {
    return this.request('POST', '/api/kernel/documents/publish', input, signal);
  }

  freezeArtifact(
    input: { readonly driverKey: string; readonly rawContent: unknown; readonly runId?: RunId; readonly nodeId?: string },
    signal?: AbortSignal,
  ): Promise<Result<ArtifactRef>> {
    return this.request('POST', '/api/kernel/artifacts/freeze', input, this.withCommandTimeout(signal));
  }

  startRun(
    input: { readonly operationId: string; readonly spec: { readonly kind: 'registered'; readonly specId: string; readonly specVersion: string } },
    signal?: AbortSignal,
  ): Promise<Result<{ readonly run: RunAnchor; readonly view: ProjectedView }>> {
    return this.request('POST', '/api/kernel/runs', input, signal);
  }

  executeCommand(
    runId: RunId,
    command: KernelCommandEnvelope,
    signal?: AbortSignal,
  ): Promise<Result<{ readonly fact: unknown; readonly view: ProjectedView }>> {
    return this.request<{ readonly fact: unknown; readonly view: ProjectedView }, 'DRAFT_REQUIRED'>(
      'POST',
      `/api/kernel/runs/${encodeURIComponent(runId)}/commands`,
      command,
      this.withCommandTimeout(signal),
      (code): code is 'DRAFT_REQUIRED' => code === 'DRAFT_REQUIRED',
    ).then((result) => {
      if (result.ok) return result;
      const code: KernelErrorCode = result.error.code === 'DRAFT_REQUIRED' ? 'STATE_NOT_ALLOWED' : result.error.code;
      return { ok: false, error: { ...result.error, code } };
    });
  }

  getView(runId: RunId, signal?: AbortSignal): Promise<Result<ProjectedView>> {
    return this.request('GET', `/api/kernel/runs/${encodeURIComponent(runId)}/view`, undefined, signal);
  }

  getBootstrap(runId: RunId, signal?: AbortSignal): Promise<Result<RunBootstrapData>> {
    return this.request<RunBootstrapData>('GET', `/api/kernel/runs/${encodeURIComponent(runId)}/bootstrap`, undefined, signal).then((result) => {
      if (!result.ok) return result;
      if (typeof result.value !== 'object' || result.value === null) {
        return { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid run bootstrap.', retryable: false } };
      }
      const { learnerOpaqueId, originErasureSeq } = result.value;
      const validScope =
        (learnerOpaqueId === undefined && originErasureSeq === undefined) ||
        (typeof learnerOpaqueId === 'string' &&
          KERNEL_ID_PATTERN.test(learnerOpaqueId) &&
          typeof originErasureSeq === 'number' &&
          Number.isSafeInteger(originErasureSeq) &&
          originErasureSeq >= 0);
      return validScope ? result : { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid offline draft scope.', retryable: false } };
    });
  }

  getAnswerDraft(runId: RunId, nodeId: NodeId, slotId: string, signal?: AbortSignal): Promise<AnswerDraftResult> {
    return this.answerDraftRequest(runId, nodeId, slotId, undefined, signal);
  }

  saveAnswerDraft(runId: RunId, nodeId: NodeId, slotId: string, payload: WriteKernelAnswerDraft, signal?: AbortSignal): Promise<AnswerDraftResult> {
    return this.answerDraftRequest(runId, nodeId, slotId, writeKernelAnswerDraftSchema.parse(payload), signal);
  }

  private async answerDraftRequest(
    runId: RunId,
    nodeId: NodeId,
    slotId: string,
    payload?: WriteKernelAnswerDraft,
    signal?: AbortSignal,
  ): Promise<AnswerDraftResult> {
    const path = [runId, nodeId, slotId].map(encodeURIComponent);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/api/kernel/runs/${path[0]}/answer-drafts/${path[1]}/${path[2]}`, {
        method: payload ? 'PUT' : 'GET',
        credentials: this.credentials,
        signal: signal ?? null,
        headers: payload ? { 'content-type': 'application/json', ...this.headers } : this.headers,
        ...(payload ? { body: JSON.stringify(payload) } : {}),
      });
      const raw: unknown = await response.json();
      if (typeof raw === 'object' && raw !== null) {
        if (response.status === 409 && Reflect.get(raw, 'error') === 'DRAFT_LOCKED') return { status: 'locked' };
        const draft = kernelAnswerDraftSchema.safeParse(Reflect.get(raw, 'data'));
        if (draft.success) {
          if (response.ok && Reflect.get(raw, 'ok') === true) return { status: 'saved', draft: draft.data };
          if (payload && response.status === 409 && Reflect.get(raw, 'ok') === false) return { status: 'conflict', draft: draft.data };
        }
      }
    } catch {
      /* Workspace retains local draft for retry. */
    }
    return { status: 'unavailable' };
  }

  async readInkSnapshot(
    runId: RunId,
    nodeId: string,
    ref: { readonly artifactId: string; readonly revision: number },
    signal: AbortSignal,
  ): Promise<Blob> {
    const query = new URLSearchParams({ runId, nodeId, format: 'png' });
    const url = `${this.baseUrl}/api/kernel/artifacts/ownclass.ink/${encodeURIComponent(ref.artifactId)}/${ref.revision}?${query}`;
    const response = await this.fetchImpl(url, { credentials: this.credentials, headers: this.headers, signal });
    if (!response.ok || response.headers.get('content-type') !== 'image/png') throw new Error('无法读取已保存的手写图像。');
    return response.blob();
  }

  renderArtifact(
    input: { readonly driverId: string; readonly artifactId: string; readonly revision: number | 'latest'; readonly runId: RunId; readonly nodeId?: string },
    signal?: AbortSignal,
  ): Promise<Result<RenderedArtifactData>> {
    if (input.revision !== 'latest' && (!Number.isInteger(input.revision) || input.revision < 1)) {
      return Promise.resolve({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'revision must be a positive integer or "latest".', retryable: false } });
    }
    const qs = new URLSearchParams({ runId: input.runId });
    if (input.nodeId) qs.set('nodeId', input.nodeId);
    return this.request('GET', `/api/kernel/artifacts/${encodeURIComponent(input.driverId)}/${encodeURIComponent(input.artifactId)}/${input.revision}?${qs}`, undefined, signal);
  }

  recordTelemetry(events: readonly TelemetryEventInput[], signal?: AbortSignal): Promise<Result<{ readonly acceptedCount: number }>> {
    return this.request('POST', '/api/kernel/telemetry', { events }, signal);
  }

  getNodeAnnotation(
    runId: RunId,
    nodeId: string,
    signal?: AbortSignal,
    options?: { readonly phase?: 'scratch' | 'correction' },
  ): Promise<Result<{ readonly revision: number; readonly draft: unknown }>> {
    return getNodeAnnotationOp(this.plane2Ctx, runId, nodeId, signal, options);
  }

  saveNodeAnnotation(
    input: { readonly runId: RunId; readonly nodeId: string; readonly expectedRevision: number; readonly mutationId: string; readonly payloadSchemaVersion?: number; readonly draft: unknown },
    signal?: AbortSignal,
  ): Promise<Result<SaveNodeAnnotationOutcome>> {
    return saveNodeAnnotationOp(this.plane2Ctx, input, signal);
  }

  getCognitiveMemories(signal?: AbortSignal): Promise<Result<{ readonly learnerOpaqueId: string; readonly memories: readonly ResolvedCognitiveMemory[] }>> {
    return getCognitiveMemoriesOp(this.plane2Ctx, signal);
  }

  overrideCognitiveMemory(
    input: { readonly memoryId: string; readonly kind: 'user_edit' | 'user_delete_tombstone'; readonly editedContent?: string },
    signal?: AbortSignal,
  ): Promise<Result<{ readonly memoryId: string; readonly kind: 'user_edit' | 'user_delete_tombstone' }>> {
    return overrideCognitiveMemoryOp(this.plane2Ctx, input, signal);
  }

  getCognitiveChat(
    transcriptId: string,
    signal?: AbortSignal,
  ): Promise<KernelClientResult<{ readonly transcriptId: string; readonly content: unknown; readonly createdAt: string }, CognitiveChatErrorCode>> {
    return getCognitiveChatOp(this.plane2Ctx, transcriptId, signal);
  }

  saveCognitiveChat(
    transcriptId: string,
    content: unknown,
    signal?: AbortSignal,
  ): Promise<Result<{ readonly transcriptId: string; readonly learnerOpaqueId: string }>> {
    return saveCognitiveChatOp(this.plane2Ctx, transcriptId, content, signal);
  }
}
