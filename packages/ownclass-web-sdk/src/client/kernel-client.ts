/**
 * Stage 3C + PR-9 + PR-3 Hardening: Thin Kernel-Native Frontend SDK (`OwnClassKernelClient`)
 *
 * - Runtime `valueSchema` validation on every response (zero blind `as T` casting).
 * - Bounded default timeouts: `15_000ms` for standard APIs, `2_000ms` non-blocking for telemetry.
 * - Weak-network transient classification: HTTP `408`, `425`, `429`, and `500..599` (including
 *   non-JSON Caddy/Nginx HTML error pages or truncated JSON) always classify as `retryable: true`
 *   so client submission journals are never mistakenly wiped.
 * - Plane 3 scratch-draft transport (`getScratchDraft` / `putScratchDraft`) with dynamic
 *   `globalThis.fetch` resolution and `404 STATE_NOT_ALLOWED` `onTombstone` callback propagation.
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
  type NoteDoc,
  type WriteKernelAnswerDraft,
  kernelAnswerDraftSchema,
  writeKernelAnswerDraftSchema,
} from '@tutor/contract';
import {
  type CognitiveChatErrorCode,
  type Plane2ClientContext,
  type PutScratchDraftOutcome,
  type SaveNodeAnnotationOutcome,
  type ScratchDraftDeniedKind,
  type ScratchDraftPhase,
  type ScratchDraftReadValue,
  getCognitiveChatOp,
  getNodeAnnotationOp,
  getScratchDraftOp,
  isKernelErrorCode,
  isTransientHttpStatus,
  putScratchDraftOp,
  saveCognitiveChatOp,
  saveNodeAnnotationOp,
} from './plane2-client-ops.js';

export {
  isKernelErrorCode,
  isTransientHttpStatus,
  type PutScratchDraftOutcome,
  type ScratchDraftDeniedKind,
  type ScratchDraftPhase,
  type ScratchDraftReadValue,
};

export const DEFAULT_KERNEL_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_KERNEL_COMMAND_TIMEOUT_MS = DEFAULT_KERNEL_REQUEST_TIMEOUT_MS;
export const DEFAULT_KERNEL_TELEMETRY_TIMEOUT_MS = 2_000;

export type KernelSchemaParseResult<T> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly error?: unknown };

export interface KernelValueSchema<T> {
  safeParse(input: unknown): KernelSchemaParseResult<T>;
}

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
  readonly historicalDeadline?: unknown;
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
  readonly requestTimeoutMs?: number;
  readonly telemetryTimeoutMs?: number;
}

export interface KernelRequestCallOptions<T> {
  readonly signal?: AbortSignal | undefined;
  readonly valueSchema?: KernelValueSchema<T> | undefined;
  readonly timeoutMs?: number | undefined;
}

export type KernelTombstoneSignal =
  | { readonly kind: 'run_erased'; readonly runId: RunId }
  | { readonly kind: 'subject_erased'; readonly learnerOpaqueId: ActorOpaqueId; readonly erasedThroughSeq: number };

export type KernelClientResult<T, ErrorCode extends string = KernelErrorCode> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: ErrorCode; readonly message: string; readonly retryable: boolean } };

export type ErrorCodeGuard<ErrorCode extends string> = (code: string) => code is ErrorCode;

function isPlainRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}

function isKernelIdentifier(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 128 && KERNEL_ID_PATTERN.test(raw);
}

function isTombstone(raw: unknown): raw is KernelTombstoneSignal {
  if (!isPlainRecord(raw)) return false;
  const kind = raw['kind'];
  if (kind === 'run_erased') {
    return isKernelIdentifier(raw['runId']);
  }
  if (kind !== 'subject_erased') return false;
  const id = raw['learnerOpaqueId'];
  const seq = raw['erasedThroughSeq'];
  return isKernelIdentifier(id) && typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0;
}

type RawResultEnvelope<ErrorCode extends string> =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: { readonly code: ErrorCode; readonly message: string; readonly retryable: boolean } };

function parseRawResultEnvelope<ErrorCode extends string>(
  raw: unknown,
  isErrorCode: ErrorCodeGuard<ErrorCode>,
): RawResultEnvelope<ErrorCode> | null {
  if (!isPlainRecord(raw)) return null;
  const ok = raw['ok'];
  if (ok === true && 'value' in raw) {
    return { ok: true, value: raw['value'] };
  }
  const rawError = raw['error'];
  if (ok === false && isPlainRecord(rawError)) {
    const code = rawError['code'];
    const message = rawError['message'];
    const retryable = rawError['retryable'];
    if (
      typeof code === 'string' &&
      isErrorCode(code) &&
      typeof message === 'string' &&
      typeof retryable === 'boolean'
    ) {
      return { ok: false, error: { code, message, retryable } };
    }
  }
  return null;
}

function isProjectedViewShape(raw: unknown): raw is ProjectedView {
  if (!isPlainRecord(raw) || !isKernelIdentifier(raw['runId'])) return false;
  if (raw['nodes'] !== undefined && !isPlainRecord(raw['nodes'])) return false;
  if (raw['policyRevision'] !== undefined && (typeof raw['policyRevision'] !== 'number' || !Number.isFinite(raw['policyRevision']))) {
    return false;
  }
  if (raw['deadlineRevision'] !== undefined && (typeof raw['deadlineRevision'] !== 'number' || !Number.isFinite(raw['deadlineRevision']))) {
    return false;
  }
  return true;
}

const projectedViewSchema: KernelValueSchema<ProjectedView> = {
  safeParse(raw: unknown) {
    return isProjectedViewShape(raw) ? { success: true, data: raw } : { success: false };
  },
};

function isArtifactRefShape(raw: unknown): raw is ArtifactRef {
  return (
    isPlainRecord(raw) &&
    isKernelIdentifier(raw['artifactId']) &&
    typeof raw['revision'] === 'number' &&
    Number.isInteger(raw['revision']) &&
    raw['revision'] >= 1 &&
    typeof raw['driverId'] === 'string' &&
    typeof raw['mimeType'] === 'string' &&
    typeof raw['contentHash'] === 'string'
  );
}

const artifactRefSchema: KernelValueSchema<ArtifactRef> = {
  safeParse(raw: unknown) {
    return isArtifactRefShape(raw) ? { success: true, data: raw } : { success: false };
  },
};

const publishDocumentSchema: KernelValueSchema<{
  readonly specId: string;
  readonly specVersion: string;
  readonly itemCount: number;
}> = {
  safeParse(raw: unknown) {
    if (!isPlainRecord(raw)) return { success: false };
    const specId = raw['specId'];
    const specVersion = raw['specVersion'];
    const itemCount = raw['itemCount'];
    if (typeof specId !== 'string' || typeof specVersion !== 'string' || typeof itemCount !== 'number' || !Number.isFinite(itemCount)) {
      return { success: false };
    }
    return { success: true, data: { specId, specVersion, itemCount } };
  },
};

function isRunAnchorShape(raw: unknown): raw is RunAnchor {
  return isPlainRecord(raw) && isKernelIdentifier(raw['runId']);
}

const startRunSchema: KernelValueSchema<{ readonly run: RunAnchor; readonly view: ProjectedView }> = {
  safeParse(raw: unknown) {
    if (!isPlainRecord(raw)) return { success: false };
    const run = raw['run'];
    const view = raw['view'];
    if (!isRunAnchorShape(run) || !isProjectedViewShape(view)) return { success: false };
    return { success: true, data: { run, view } };
  },
};

const executeCommandSchema: KernelValueSchema<{ readonly fact: unknown; readonly view: ProjectedView }> = {
  safeParse(raw: unknown) {
    if (!isPlainRecord(raw) || !isProjectedViewShape(raw['view'])) return { success: false };
    return { success: true, data: { fact: raw['fact'], view: raw['view'] } };
  },
};

function isPublicRunSpecShape(raw: unknown): raw is PublicRunSpec {
  if (!isPlainRecord(raw) || !Array.isArray(raw['nodes'])) return false;
  for (const node of raw['nodes']) {
    if (!isPlainRecord(node) || !isKernelIdentifier(node['nodeId']) || !Array.isArray(node['slots'])) {
      return false;
    }
  }
  return true;
}

function isRunBootstrapShape(raw: unknown): raw is RunBootstrapData {
  if (!isPlainRecord(raw)) return false;
  if (!isKernelIdentifier(raw['runId'])) return false;
  if (!isPublicRunSpecShape(raw['spec'])) return false;
  if (!Array.isArray(raw['publicItems'])) return false;
  if (!isProjectedViewShape(raw['initialView'])) return false;
  if (raw['namespaceId'] !== undefined && !isKernelIdentifier(raw['namespaceId'])) return false;
  if (raw['principalId'] !== undefined && !isKernelIdentifier(raw['principalId'])) return false;
  return true;
}

const runBootstrapSchema: KernelValueSchema<RunBootstrapData> = {
  safeParse(raw: unknown) {
    return isRunBootstrapShape(raw) ? { success: true, data: raw } : { success: false };
  },
};

const renderedArtifactSchema: KernelValueSchema<RenderedArtifactData> = {
  safeParse(raw: unknown) {
    if (!isPlainRecord(raw) || !('representation' in raw)) return { success: false };
    const mimeType = raw['mimeType'];
    const generatedFromRevision = raw['generatedFromRevision'];
    if (mimeType !== undefined && typeof mimeType !== 'string') {
      return { success: false };
    }
    if (
      generatedFromRevision !== undefined &&
      (typeof generatedFromRevision !== 'number' || !Number.isFinite(generatedFromRevision))
    ) {
      return { success: false };
    }
    return {
      success: true,
      data: {
        mimeType: mimeType ?? 'application/json',
        representation: raw['representation'],
        generatedFromRevision: generatedFromRevision ?? 1,
      },
    };
  },
};

const recordTelemetrySchema: KernelValueSchema<{ readonly acceptedCount: number }> = {
  safeParse(raw: unknown) {
    if (!isPlainRecord(raw)) return { success: false };
    const acceptedCount = raw['acceptedCount'];
    if (typeof acceptedCount !== 'number' || !Number.isFinite(acceptedCount) || acceptedCount < 0) {
      return { success: false };
    }
    return { success: true, data: { acceptedCount } };
  },
};

function resolvePositiveTimeoutMs(candidate: number | undefined, fallback: number): number {
  return typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0 ? candidate : fallback;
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
  private readonly requestTimeoutMs: number;
  private readonly commandTimeoutMs: number;
  private readonly telemetryTimeoutMs: number;
  private readonly plane2Ctx: Plane2ClientContext;

  constructor(options: KernelClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.headers = options.headers ?? {};
    this.credentials = options.credentials ?? 'include';
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    if (options.onTombstone) this.onTombstone = options.onTombstone;
    this.requestTimeoutMs = resolvePositiveTimeoutMs(
      options.requestTimeoutMs ?? options.commandTimeoutMs,
      DEFAULT_KERNEL_REQUEST_TIMEOUT_MS,
    );
    this.commandTimeoutMs = resolvePositiveTimeoutMs(
      options.commandTimeoutMs ?? options.requestTimeoutMs,
      this.requestTimeoutMs,
    );
    this.telemetryTimeoutMs = resolvePositiveTimeoutMs(
      options.telemetryTimeoutMs,
      DEFAULT_KERNEL_TELEMETRY_TIMEOUT_MS,
    );
    this.plane2Ctx = {
      baseUrl: this.baseUrl,
      headers: this.headers,
      credentials: this.credentials,
      fetchImpl: this.fetchImpl,
      onTombstone: this.onTombstone,
      withRequestTimeout: (sig?: AbortSignal) => this.withTimeout(sig, this.requestTimeoutMs),
      awaitWithSignal: awaitWithAbort,
      request: this.request.bind(this),
    };
  }

  private withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  }

  private async request<T, AdditionalErrorCode extends string = never>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    options?: {
      readonly isAdditionalErrorCode?: ErrorCodeGuard<AdditionalErrorCode> | undefined;
      readonly valueSchema?: KernelValueSchema<T> | undefined;
      readonly timeoutMs?: number | undefined;
    },
  ): Promise<KernelClientResult<T, KernelErrorCode | AdditionalErrorCode>> {
    const effectiveTimeoutMs = resolvePositiveTimeoutMs(options?.timeoutMs, this.requestTimeoutMs);
    const effectiveSignal = this.withTimeout(signal, effectiveTimeoutMs);
    const isAllowedErrorCode = (code: string): code is KernelErrorCode | AdditionalErrorCode =>
      isKernelErrorCode(code) || (options?.isAdditionalErrorCode?.(code) ?? false);
    try {
      const res = await awaitWithAbort(
        this.fetchImpl(`${this.baseUrl}${path}`, {
          method,
          credentials: this.credentials,
          signal: effectiveSignal,
          headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...this.headers },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
        effectiveSignal,
      );
      const transient = isTransientHttpStatus(res.status);
      const fallbackCode: KernelErrorCode =
        res.status === 401 || res.status === 403 ? 'UNAUTHORIZED' : 'CAPABILITY_UNAVAILABLE';
      const contentType = res.headers.get('content-type') ?? '';
      if (!contentType.includes('application/json')) {
        // Non-JSON gateway HTML (408/429/502/503/504 or 200 captive-portal HTML) is transient/retryable
        return {
          ok: false,
          error: {
            code: fallbackCode,
            message: `Unexpected HTTP ${res.status} non-JSON response.`,
            retryable: transient || (res.status >= 200 && res.status < 300),
          },
        };
      }
      let parsedJson: unknown;
      if (typeof res.text === 'function') {
        const rawText = await awaitWithAbort(res.text(), effectiveSignal);
        try {
          parsedJson = JSON.parse(rawText);
        } catch {
          return {
            ok: false,
            error: {
              code: fallbackCode,
              message: `Malformed or truncated JSON body (HTTP ${res.status}).`,
              retryable: transient || (res.status >= 200 && res.status < 300),
            },
          };
        }
      } else {
        try {
          parsedJson = await awaitWithAbort(res.json(), effectiveSignal);
        } catch (parseOrAbortErr) {
          if (effectiveSignal.aborted) throw parseOrAbortErr;
          return {
            ok: false,
            error: {
              code: fallbackCode,
              message: `Malformed or truncated JSON body (HTTP ${res.status}).`,
              retryable: transient || (res.status >= 200 && res.status < 300),
            },
          };
        }
      }
      const envelope = parseRawResultEnvelope<KernelErrorCode | AdditionalErrorCode>(parsedJson, isAllowedErrorCode);
      if (!envelope) {
        return {
          ok: false,
          error: {
            code: fallbackCode,
            message: `Malformed JSON envelope (HTTP ${res.status}).`,
            retryable: transient || (res.status >= 200 && res.status < 300),
          },
        };
      }
      if (!envelope.ok) {
        if (envelope.error.code === 'STATE_NOT_ALLOWED' && res.status === 404 && isPlainRecord(parsedJson)) {
          const tombstone = parsedJson['tombstone'];
          if (isTombstone(tombstone)) this.onTombstone?.(tombstone);
        }
        return transient && !envelope.error.retryable
          ? { ok: false, error: { ...envelope.error, retryable: true } }
          : envelope;
      }
      if (!options?.valueSchema) {
        return {
          ok: false,
          error: {
            code: 'VALIDATION_FAILED',
            message: `Missing valueSchema for ${path}.`,
            retryable: false,
          },
        };
      }
      const validated = options.valueSchema.safeParse(envelope.value);
      if (!validated.success) {
        return {
          ok: false,
          error: {
            code: transient ? 'CAPABILITY_UNAVAILABLE' : 'VALIDATION_FAILED',
            message: `Invalid response payload for ${path} (HTTP ${res.status}).`,
            retryable: transient,
          },
        };
      }
      return { ok: true, value: validated.data };
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'CAPABILITY_UNAVAILABLE',
          message: err instanceof Error ? err.message : String(err),
          retryable: true,
        },
      };
    }
  }

  publishDocument(
    input: {
      readonly documentKind: string;
      readonly specId: string;
      readonly specVersion: string;
      readonly presetId: string;
      readonly presetOptions?: Readonly<Record<string, unknown>>;
      readonly source: unknown;
    },
    signal?: AbortSignal,
    options?: Pick<KernelRequestCallOptions<{ readonly specId: string; readonly specVersion: string; readonly itemCount: number }>, 'valueSchema' | 'timeoutMs'>,
  ): Promise<Result<{ readonly specId: string; readonly specVersion: string; readonly itemCount: number }>> {
    return this.request('POST', '/api/kernel/documents/publish', input, signal, {
      valueSchema: options?.valueSchema ?? publishDocumentSchema,
      timeoutMs: options?.timeoutMs,
    });
  }

  freezeArtifact(
    input: { readonly driverKey: string; readonly rawContent: unknown; readonly runId?: RunId; readonly nodeId?: string },
    signal?: AbortSignal,
    options?: Pick<KernelRequestCallOptions<ArtifactRef>, 'valueSchema' | 'timeoutMs'>,
  ): Promise<Result<ArtifactRef>> {
    return this.request('POST', '/api/kernel/artifacts/freeze', input, signal, {
      valueSchema: options?.valueSchema ?? artifactRefSchema,
      timeoutMs: options?.timeoutMs ?? this.commandTimeoutMs,
    });
  }

  startRun(
    input: { readonly operationId: string; readonly spec: { readonly kind: 'registered'; readonly specId: string; readonly specVersion: string } },
    signal?: AbortSignal,
    options?: Pick<KernelRequestCallOptions<{ readonly run: RunAnchor; readonly view: ProjectedView }>, 'valueSchema' | 'timeoutMs'>,
  ): Promise<Result<{ readonly run: RunAnchor; readonly view: ProjectedView }>> {
    return this.request('POST', '/api/kernel/runs', input, signal, {
      valueSchema: options?.valueSchema ?? startRunSchema,
      timeoutMs: options?.timeoutMs,
    });
  }

  executeCommand(
    runId: RunId,
    command: KernelCommandEnvelope,
    signal?: AbortSignal,
    options?: Pick<KernelRequestCallOptions<{ readonly fact: unknown; readonly view: ProjectedView }>, 'valueSchema' | 'timeoutMs'>,
  ): Promise<Result<{ readonly fact: unknown; readonly view: ProjectedView }>> {
    return this.request<{ readonly fact: unknown; readonly view: ProjectedView }, 'DRAFT_REQUIRED'>(
      'POST',
      `/api/kernel/runs/${encodeURIComponent(runId)}/commands`,
      command,
      signal,
      {
        isAdditionalErrorCode: (code): code is 'DRAFT_REQUIRED' => code === 'DRAFT_REQUIRED',
        valueSchema: options?.valueSchema ?? executeCommandSchema,
        timeoutMs: options?.timeoutMs ?? this.commandTimeoutMs,
      },
    ).then((result) => {
      if (result.ok) return result;
      const code: KernelErrorCode = result.error.code === 'DRAFT_REQUIRED' ? 'STATE_NOT_ALLOWED' : result.error.code;
      return { ok: false, error: { ...result.error, code } };
    });
  }

  getView(
    runId: RunId,
    signal?: AbortSignal,
    options?: Pick<KernelRequestCallOptions<ProjectedView>, 'valueSchema' | 'timeoutMs'>,
  ): Promise<Result<ProjectedView>> {
    return this.request('GET', `/api/kernel/runs/${encodeURIComponent(runId)}/view`, undefined, signal, {
      valueSchema: options?.valueSchema ?? projectedViewSchema,
      timeoutMs: options?.timeoutMs,
    });
  }

  getBootstrap(
    runId: RunId,
    signal?: AbortSignal,
    options?: Pick<KernelRequestCallOptions<RunBootstrapData>, 'valueSchema' | 'timeoutMs'>,
  ): Promise<Result<RunBootstrapData>> {
    return this.request<RunBootstrapData>(
      'GET',
      `/api/kernel/runs/${encodeURIComponent(runId)}/bootstrap`,
      undefined,
      signal,
      {
        valueSchema: options?.valueSchema ?? runBootstrapSchema,
        timeoutMs: options?.timeoutMs,
      },
    ).then((result) => {
      if (!result.ok) return result;
      const { learnerOpaqueId, originErasureSeq } = result.value;
      const validScope =
        (learnerOpaqueId === undefined && originErasureSeq === undefined) ||
        (isKernelIdentifier(learnerOpaqueId) &&
          typeof originErasureSeq === 'number' &&
          Number.isSafeInteger(originErasureSeq) &&
          originErasureSeq >= 0);
      return validScope
        ? result
        : { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid offline draft scope.', retryable: false } };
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
    const effectiveSignal = this.withTimeout(signal, this.requestTimeoutMs);
    try {
      const response = await awaitWithAbort(
        this.fetchImpl(`${this.baseUrl}/api/kernel/runs/${path[0]}/answer-drafts/${path[1]}/${path[2]}`, {
          method: payload ? 'PUT' : 'GET',
          credentials: this.credentials,
          signal: effectiveSignal,
          headers: payload ? { 'content-type': 'application/json', ...this.headers } : this.headers,
          ...(payload ? { body: JSON.stringify(payload) } : {}),
        }),
        effectiveSignal,
      );
      const raw: unknown =
        typeof response.text === 'function'
          ? JSON.parse(await awaitWithAbort(response.text(), effectiveSignal))
          : await awaitWithAbort(response.json(), effectiveSignal);
      if (isPlainRecord(raw)) {
        if (response.status === 409 && raw['error'] === 'DRAFT_LOCKED') return { status: 'locked' };
        const draft = kernelAnswerDraftSchema.safeParse(raw['data']);
        if (draft.success) {
          if (response.ok && raw['ok'] === true) return { status: 'saved', draft: draft.data };
          if (payload && response.status === 409 && raw['ok'] === false) return { status: 'conflict', draft: draft.data };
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
    signal?: AbortSignal,
  ): Promise<Blob> {
    const effectiveSignal = this.withTimeout(signal, this.requestTimeoutMs);
    const query = new URLSearchParams({ runId, nodeId, format: 'png' });
    const url = `${this.baseUrl}/api/kernel/artifacts/ownclass.ink/${encodeURIComponent(ref.artifactId)}/${ref.revision}?${query}`;
    const response = await awaitWithAbort(
      this.fetchImpl(url, { credentials: this.credentials, headers: this.headers, signal: effectiveSignal }),
      effectiveSignal,
    );
    if (!response.ok || response.headers.get('content-type') !== 'image/png') {
      throw new Error('无法读取已保存的手写图像。');
    }
    return awaitWithAbort(response.blob(), effectiveSignal);
  }

  renderArtifact(
    input: { readonly driverId: string; readonly artifactId: string; readonly revision: number | 'latest'; readonly runId: RunId; readonly nodeId?: string },
    signal?: AbortSignal,
    options?: Pick<KernelRequestCallOptions<RenderedArtifactData>, 'valueSchema' | 'timeoutMs'>,
  ): Promise<Result<RenderedArtifactData>> {
    if (input.revision !== 'latest' && (!Number.isInteger(input.revision) || input.revision < 1)) {
      return Promise.resolve({
        ok: false,
        error: { code: 'VALIDATION_FAILED', message: 'revision must be a positive integer or "latest".', retryable: false },
      });
    }
    const qs = new URLSearchParams({ runId: input.runId });
    if (input.nodeId) qs.set('nodeId', input.nodeId);
    return this.request(
      'GET',
      `/api/kernel/artifacts/${encodeURIComponent(input.driverId)}/${encodeURIComponent(input.artifactId)}/${input.revision}?${qs}`,
      undefined,
      signal,
      {
        valueSchema: options?.valueSchema ?? renderedArtifactSchema,
        timeoutMs: options?.timeoutMs,
      },
    );
  }

  recordTelemetry(
    events: readonly TelemetryEventInput[],
    signal?: AbortSignal,
    options?: Pick<KernelRequestCallOptions<{ readonly acceptedCount: number }>, 'valueSchema' | 'timeoutMs'>,
  ): Promise<Result<{ readonly acceptedCount: number }>> {
    return this.request('POST', '/api/kernel/telemetry', { events }, signal, {
      valueSchema: options?.valueSchema ?? recordTelemetrySchema,
      timeoutMs: options?.timeoutMs ?? this.telemetryTimeoutMs,
    });
  }

  getNodeAnnotation(
    runId: RunId,
    nodeId: string,
    signal?: AbortSignal,
    options?: { readonly phase?: 'scratch' | 'correction' },
  ): Promise<Result<{ readonly revision: number; readonly draft: unknown; readonly historical?: unknown }>> {
    return getNodeAnnotationOp(this.plane2Ctx, runId, nodeId, signal, options);
  }

  saveNodeAnnotation(
    input: { readonly runId: RunId; readonly nodeId: string; readonly expectedRevision: number; readonly mutationId: string; readonly payloadSchemaVersion?: number; readonly draft: unknown },
    signal?: AbortSignal,
  ): Promise<Result<SaveNodeAnnotationOutcome>> {
    return saveNodeAnnotationOp(this.plane2Ctx, input, signal);
  }

  getScratchDraft(
    runId: RunId,
    nodeId: string,
    options?: { readonly phase?: ScratchDraftPhase | undefined; readonly signal?: AbortSignal | undefined },
  ): Promise<Result<ScratchDraftReadValue>> {
    return getScratchDraftOp(this.plane2Ctx, runId, nodeId, options);
  }

  putScratchDraft(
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
    return putScratchDraftOp(this.plane2Ctx, runId, nodeId, input);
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
