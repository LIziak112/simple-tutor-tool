import type {
  ArtifactRef,
  ItemId,
  ItemVersion,
  KernelCommand,
  KernelErrorCode,
  NamespaceId,
  PrincipalId,
  NodeId,
  ProjectedView,
  PublicContentItem,
  Result,
  RunAnchor,
  RunId,
  SlotId,
  TelemetryEventInput,
} from '@learning-kernel/core';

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
  readonly spec: PublicRunSpec;
  readonly publicItems: readonly Omit<PublicContentItem, 'ownerPrincipalId' | 'restrictedAssetKeys'>[];
  readonly initialView: ProjectedView;
}

export interface RenderedArtifactData {
  readonly mimeType: string;
  readonly representation: unknown;
  readonly generatedFromRevision: number;
}

export interface ResolvedCognitiveMemory {
  readonly memoryId: string;
  readonly content: string;
  readonly userEdited: boolean;
}

export interface ServerSlotDraftItem {
  readonly nodeId: NodeId;
  readonly frozenItemKey?: string;
  readonly slotId: SlotId;
  readonly revision: number;
  readonly payloadSchemaVersion?: number;
  readonly draft: string;
  readonly updatedAtMs: number;
}

export type SaveSlotDraftOutcome =
  | {
      readonly status: 'saved';
      readonly newRevision: number;
      readonly replayed: boolean;
      readonly updatedAtMs?: number;
    }
  | { readonly status: 'idempotency_conflict' }
  | {
      readonly status: 'revision_conflict';
      readonly latestRevision: number;
      readonly latestDraft: string;
      readonly latestUpdatedAtMs?: number;
    };

export type SaveNodeAnnotationOutcome =
  | { readonly status: 'saved'; readonly newRevision: number; readonly replayed: boolean }
  | { readonly status: 'idempotency_conflict' }
  | {
      readonly status: 'revision_conflict';
      readonly latestRevision: number;
      readonly latestDraft?: unknown;
      readonly latestUpdatedAtMs?: number;
    };

export interface ScratchpadSealView {
  readonly status: 'sealed' | 'none' | 'missing' | 'unverified';
  readonly boundVersion: number | null;
  readonly sealedStrokes: readonly unknown[];
  readonly sealedAtMs: number;
}

export interface RunScratchpadNodeItem {
  readonly nodeId: NodeId;
  readonly latestVersion?: number;
  readonly latestStrokes?: readonly unknown[];
  readonly updatedAtMs?: number;
  readonly seal: ScratchpadSealView | null;
}

export interface SaveScratchpadOutcome {
  readonly status: 'saved';
  readonly version: number;
  readonly strokeCount: number;
  readonly replayed: boolean;
  readonly updatedAtMs: number;
}

export interface KernelClientOptions {
  readonly baseUrl: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly credentials?: RequestCredentials;
  readonly fetchImpl?: typeof fetch;
}

export type KernelClientResult<T, ErrorCode extends string = KernelErrorCode> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly error: {
        readonly code: ErrorCode;
        readonly message: string;
        readonly retryable: boolean;
      };
    };

export type CognitiveChatErrorCode = KernelErrorCode | 'NOT_FOUND';

type ErrorCodeGuard<ErrorCode extends string> = (
  code: string,
) => code is ErrorCode;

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

function isCognitiveChatAdditionalErrorCode(
  code: string,
): code is 'NOT_FOUND' {
  return code === 'NOT_FOUND';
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

function isSaveSlotDraftOutcome(raw: unknown): raw is SaveSlotDraftOutcome {
  if (typeof raw !== 'object' || raw === null) return false;
  const status = Reflect.get(raw, 'status');
  if (status === 'saved') {
    return (
      typeof Reflect.get(raw, 'newRevision') === 'number' &&
      typeof Reflect.get(raw, 'replayed') === 'boolean'
    );
  }
  if (status === 'idempotency_conflict') {
    return true;
  }
  if (status === 'revision_conflict') {
    return (
      typeof Reflect.get(raw, 'latestRevision') === 'number' &&
      typeof Reflect.get(raw, 'latestDraft') === 'string'
    );
  }
  return false;
}

export class OwnClassKernelClient {
  private readonly baseUrl: string;
  private readonly headers: Readonly<Record<string, string>>;
  private readonly credentials: RequestCredentials;
  private readonly fetchImpl: typeof fetch;

  constructor(options: KernelClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.headers = options.headers ?? {};
    this.credentials = options.credentials ?? 'include';
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private async request<T, AdditionalErrorCode extends string = never>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    isAdditionalErrorCode?: ErrorCodeGuard<AdditionalErrorCode>,
  ): Promise<KernelClientResult<T, KernelErrorCode | AdditionalErrorCode>> {
    const isAllowedErrorCode = (
      code: string,
    ): code is KernelErrorCode | AdditionalErrorCode =>
      isKernelErrorCode(code) ||
      (isAdditionalErrorCode?.(code) ?? false);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        credentials: this.credentials,
        ...(signal ? { signal } : {}),
        headers: {
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...this.headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const contentType = res.headers.get('content-type') ?? '';
      if (!contentType.includes('application/json')) {
        return {
          ok: false,
          error: {
            code: res.status === 401 || res.status === 403 ? 'UNAUTHORIZED' : 'CAPABILITY_UNAVAILABLE',
            message: `Unexpected HTTP ${res.status} non-JSON response.`,
            retryable: res.status >= 500,
          },
        };
      }
      const parsed: unknown = await res.json();
      if (
        !isResultEnvelope<T, KernelErrorCode | AdditionalErrorCode>(
          parsed,
          isAllowedErrorCode,
        )
      ) {
        return {
          ok: false,
          error: {
            code: res.status === 401 || res.status === 403 ? 'UNAUTHORIZED' : 'CAPABILITY_UNAVAILABLE',
            message: `Malformed JSON envelope (HTTP ${res.status}).`,
            retryable: res.status >= 500,
          },
        };
      }
      return parsed;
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
    signal?: AbortSignal
  ): Promise<Result<{ readonly specId: string; readonly specVersion: string; readonly itemCount: number }>> {
    return this.request('POST', '/api/kernel/documents/publish', input, signal);
  }

  freezeArtifact(
    input: {
      readonly driverKey: string;
      readonly rawContent: unknown;
      readonly runId?: RunId;
      readonly nodeId?: string;
    },
    signal?: AbortSignal
  ): Promise<Result<ArtifactRef>> {
    return this.request('POST', '/api/kernel/artifacts/freeze', input, signal);
  }

  startRun(
    input: {
      readonly operationId: string;
      readonly spec: { readonly kind: 'registered'; readonly specId: string; readonly specVersion: string };
    },
    signal?: AbortSignal
  ): Promise<Result<{ readonly run: RunAnchor; readonly view: ProjectedView }>> {
    return this.request('POST', '/api/kernel/runs', input, signal);
  }

  executeCommand(
    runId: RunId,
    command: KernelCommand,
    signal?: AbortSignal
  ): Promise<Result<{ readonly fact: unknown; readonly view: ProjectedView }>> {
    return this.request('POST', `/api/kernel/runs/${encodeURIComponent(runId)}/commands`, command, signal);
  }

  getView(runId: RunId, signal?: AbortSignal): Promise<Result<ProjectedView>> {
    return this.request('GET', `/api/kernel/runs/${encodeURIComponent(runId)}/view`, undefined, signal);
  }

  getBootstrap(runId: RunId, signal?: AbortSignal): Promise<Result<RunBootstrapData>> {
    return this.request('GET', `/api/kernel/runs/${encodeURIComponent(runId)}/bootstrap`, undefined, signal);
  }

  renderArtifact(
    input: {
      readonly driverId: string;
      readonly artifactId: string;
      readonly revision: number | 'latest';
      readonly runId: RunId;
      readonly nodeId?: string;
    },
    signal?: AbortSignal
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
      `/api/kernel/artifacts/${encodeURIComponent(input.driverId)}/${encodeURIComponent(input.artifactId)}/${input.revision}?${qs.toString()}`,
      undefined,
      signal
    );
  }

  recordTelemetry(
    events: readonly TelemetryEventInput[],
    signal?: AbortSignal
  ): Promise<Result<{ readonly acceptedCount: number }>> {
    return this.request('POST', '/api/kernel/telemetry', { events }, signal);
  }

  listRunSlotDrafts(
    runId: RunId,
    signal?: AbortSignal
  ): Promise<Result<{ readonly drafts: readonly ServerSlotDraftItem[] }>> {
    return this.request('GET', `/api/v3/drafts/${encodeURIComponent(runId)}`, undefined, signal);
  }

  async saveSlotDraft(
    input: {
      readonly runId: RunId;
      readonly nodeId: NodeId;
      readonly slotId: SlotId;
      readonly expectedRevision: number;
      readonly mutationId: string;
      readonly payloadSchemaVersion?: number;
      readonly draft: string;
    },
    signal?: AbortSignal
  ): Promise<Result<SaveSlotDraftOutcome>> {
    try {
      const res = await this.fetchImpl(
        `${this.baseUrl}/api/v3/drafts/${encodeURIComponent(input.runId)}/${encodeURIComponent(input.nodeId)}/${encodeURIComponent(input.slotId)}`,
        {
          method: 'POST',
          credentials: this.credentials,
          headers: { 'content-type': 'application/json', ...this.headers },
          body: JSON.stringify({
            expectedRevision: input.expectedRevision,
            mutationId: input.mutationId,
            payloadSchemaVersion: input.payloadSchemaVersion ?? 1,
            draft: input.draft,
          }),
          ...(signal !== undefined ? { signal } : {}),
        }
      );
      const ct = res.headers.get('content-type') ?? '';
      if (!ct.includes('application/json')) {
        return {
          ok: false,
          error: {
            code: res.status === 401 || res.status === 403 ? 'UNAUTHORIZED' : 'CAPABILITY_UNAVAILABLE',
            message: `HTTP ${res.status}`,
            retryable: res.status >= 500,
          },
        };
      }
      const parsed: unknown = await res.json();
      if (typeof parsed === 'object' && parsed !== null) {
        const rawVal = Reflect.get(parsed, 'value');
        if (isSaveSlotDraftOutcome(rawVal)) {
          return { ok: true, value: rawVal };
        }
        if (isResultEnvelope<SaveSlotDraftOutcome, KernelErrorCode>(parsed, isKernelErrorCode)) {
          return parsed;
        }
      }
      return {
        ok: false,
        error: {
          code: res.status === 401 || res.status === 403 ? 'UNAUTHORIZED' : 'CAPABILITY_UNAVAILABLE',
          message: `HTTP ${res.status}`,
          retryable: res.status >= 500,
        },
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

  getNodeAnnotation(
    runId: RunId,
    nodeId: string,
    signal?: AbortSignal
  ): Promise<Result<{ readonly revision: number; readonly draft: unknown; readonly updatedAtMs?: number }>> {
    return this.request(
      'GET',
      `/api/v3/annotations/${encodeURIComponent(runId)}/${encodeURIComponent(nodeId)}`,
      undefined,
      signal
    );
  }

  async saveNodeAnnotation(
    input: {
      readonly runId: RunId;
      readonly nodeId: string;
      readonly expectedRevision: number;
      readonly mutationId: string;
      readonly payloadSchemaVersion?: number;
      readonly draft: unknown;
    },
    signal?: AbortSignal
  ): Promise<Result<SaveNodeAnnotationOutcome>> {
    try {
      const res = await this.fetchImpl(
        `${this.baseUrl}/api/v3/annotations/${encodeURIComponent(input.runId)}/${encodeURIComponent(input.nodeId)}`,
        {
          method: 'POST',
          credentials: this.credentials,
          headers: { 'content-type': 'application/json', ...this.headers },
          body: JSON.stringify({
            expectedRevision: input.expectedRevision,
            mutationId: input.mutationId,
            payloadSchemaVersion: input.payloadSchemaVersion ?? 1,
            draft: input.draft,
          }),
          ...(signal !== undefined ? { signal } : {}),
        }
      );
      const ct = res.headers.get('content-type') ?? '';
      if (!ct.includes('application/json')) {
        return {
          ok: false,
          error: { code: 'CAPABILITY_UNAVAILABLE', message: `HTTP ${res.status}`, retryable: res.status >= 500 },
        };
      }
      const parsed = (await res.json()) as {
        ok?: boolean;
        value?: SaveNodeAnnotationOutcome;
        error?: { code: string; message: string; retryable: boolean };
      };
      if (
        parsed &&
        parsed.value &&
        (parsed.value.status === 'saved' ||
          parsed.value.status === 'revision_conflict' ||
          parsed.value.status === 'idempotency_conflict')
      ) {
        if (parsed.value.status === 'revision_conflict' && parsed.value.latestDraft === undefined) {
          const latest = await this.getNodeAnnotation(input.runId, input.nodeId, signal);
          if (latest.ok) {
            return {
              ok: true,
              value: {
                ...parsed.value,
                latestRevision: latest.value.revision,
                latestDraft: latest.value.draft,
                ...(latest.value.updatedAtMs !== undefined
                  ? { latestUpdatedAtMs: latest.value.updatedAtMs }
                  : {}),
              },
            };
          }
        }
        return { ok: true, value: parsed.value };
      }
      if (parsed?.error) {
        return { ok: false, error: parsed.error as never };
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

  getRunScratchpads(
    runId: RunId,
    signal?: AbortSignal
  ): Promise<Result<{ readonly items: readonly RunScratchpadNodeItem[] }>> {
    return this.request('GET', `/api/v3/scratchpads/${encodeURIComponent(runId)}`, undefined, signal);
  }

  saveNodeScratchpad(
    input: {
      readonly runId: RunId;
      readonly nodeId: string;
      readonly mutationId: string;
      readonly strokes: readonly unknown[];
    },
    signal?: AbortSignal
  ): Promise<Result<SaveScratchpadOutcome>> {
    return this.request(
      'POST',
      `/api/v3/scratchpads/${encodeURIComponent(input.runId)}/${encodeURIComponent(input.nodeId)}`,
      {
        mutationId: input.mutationId,
        strokes: input.strokes,
      },
      signal
    );
  }

  sealRunScratchpads(
    input: {
      readonly runId: RunId;
      readonly nodeIds?: readonly string[];
      readonly unverifiedNodeIds?: readonly string[];
      readonly preserveExisting?: boolean;
    },
    signal?: AbortSignal
  ): Promise<Result<{ readonly sealedCount: number }>> {
    return this.request(
      'POST',
      `/api/v3/scratchpads/${encodeURIComponent(input.runId)}/seal`,
      {
        ...(input.nodeIds ? { nodeIds: input.nodeIds } : {}),
        ...(input.unverifiedNodeIds ? { unverifiedNodeIds: input.unverifiedNodeIds } : {}),
        ...(input.preserveExisting !== undefined ? { preserveExisting: input.preserveExisting } : {}),
      },
      signal
    );
  }

  syncCognitive(signal?: AbortSignal): Promise<Result<{ readonly syncedCount: number; readonly cursor: string }>> {
    return this.request('POST', '/api/v3/cognitive/sync', {}, signal);
  }

  getCognitiveMemories(
    signal?: AbortSignal
  ): Promise<Result<{ readonly learnerOpaqueId: string; readonly memories: readonly ResolvedCognitiveMemory[] }>> {
    return this.request('GET', '/api/v3/cognitive/memories', undefined, signal);
  }

  overrideCognitiveMemory(
    input: {
      readonly memoryId: string;
      readonly kind: 'user_edit' | 'user_delete_tombstone';
      readonly editedContent?: string;
    },
    signal?: AbortSignal
  ): Promise<Result<{ readonly memoryId: string; readonly kind: 'user_edit' | 'user_delete_tombstone' }>> {
    return this.request(
      'PUT',
      `/api/v3/cognitive/memories/${encodeURIComponent(input.memoryId)}/override`,
      {
        kind: input.kind,
        ...(input.editedContent !== undefined ? { editedContent: input.editedContent } : {}),
      },
      signal
    );
  }

  listCognitiveChats(
    signal?: AbortSignal
  ): Promise<Result<{ readonly learnerOpaqueId: string; readonly transcriptIds: readonly string[] }>> {
    return this.request('GET', '/api/v3/cognitive/chats', undefined, signal);
  }

  getCognitiveChat(
    transcriptId: string,
    signal?: AbortSignal
  ): Promise<
    KernelClientResult<
      { readonly transcriptId: string; readonly content: unknown; readonly createdAt: string },
      CognitiveChatErrorCode
    >
  > {
    return this.request<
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

  saveCognitiveChat(
    transcriptId: string,
    content: unknown,
    signal?: AbortSignal
  ): Promise<Result<{ readonly transcriptId: string; readonly learnerOpaqueId: string }>> {
    return this.request('POST', `/api/v3/cognitive/chats/${encodeURIComponent(transcriptId)}`, { content }, signal);
  }
}
