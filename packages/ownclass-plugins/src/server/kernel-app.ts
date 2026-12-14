/**
 * OwnClass Kernel-Native Server Facade & Hardened HTTP API
 *
 * Security-hardened (C-1, M-1, M-2):
 * - Always uses `createSessionHostAuthResolver()` (learner ownership isolation + fail-closed)
 * - HTTP server enforces cookie-based `resolveActorFromCookies()` when `sessionStore` is configured,
 *   never trusting forged `x-role` headers in production mode (dev header auth requires explicit opt-in)
 * - 4MB HTTP body cap (413), strict KernelCommand payload validation & URL vs body `runId` check (400), opaque 500 errors
 * - Dynamic EvaluatorDriver version lookup (no hardcoded `@1.0.0`)
 */
import http from 'node:http';
import {
  KERNEL_ID_PATTERN,
  type ActorContext,
  type ArtifactDriver,
  type Clock,
  type CohortId,
  type CompiledSpec,
  type ContentItem,
  type DeliveryFact,
  type ItemId,
  type ItemVersion,
  type EvaluatorDriver,
  type HostAnchor,
  type KernelCommand,
  type NamespaceId,
  type NodeId,
  type OperationId,
  type PolicyBundle,
  type PrincipalId,
  type Result,
  type RunAnchor,
  type RunId,
  type SlotId,
  type SpecDocument,
  type SpecId,
  type SpecVersion,
  type StartRunSpecInput,
  type TelemetryEventInput,
} from '@learning-kernel/core';
import { DefaultGuard, PersistentSqliteKernel } from '@learning-kernel/runtime';
import { createSessionHostAuthResolver, resolveActorFromCookies, type SessionStore } from '../auth/session-auth-bridge.js';
import { ContentCompilerRegistry, type ContentCompiler } from '../compilers/registry.js';
import { OwnClassMdDslCompiler, type OwnClassMdDslCompilerOptions } from '../compilers/md-dsl-compiler.js';
import { AnnotationArtifactDriver } from '../drivers/annotation-artifact-driver.js';
import { InkArtifactDriver } from '../drivers/ink-artifact-driver.js';
import { OwnClassObjectiveGradingDriver } from '../drivers/objective-grading-driver.js';
import { SpecPresetRegistry, type SpecPresetOptions } from '../presets/spec-presets.js';

export type OwnClassRole = 'teacher' | 'student' | 'personal';

const MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024;
const VALID_VERDICT_OUTCOMES = new Set([
  'correct',
  'incorrect',
  'partial',
  'incomplete',
  'uncertain',
  'unscorable',
]);

export interface OwnClassKernelAppOptions {
  readonly databasePath: string;
  readonly blobDir: string;
  readonly clock?: Clock;
  readonly sessionStore?: SessionStore;
  /** Explicit opt-in ONLY for local unit/dev tests without cookies. Production defaults to false (fail-closed). */
  readonly allowInsecureDevHeaderAuth?: boolean;
  readonly mdDslCompilerOptions?: OwnClassMdDslCompilerOptions;
  readonly extraCompilers?: readonly ContentCompiler[];
  readonly extraArtifactDrivers?: readonly ArtifactDriver[];
  readonly extraEvaluatorDrivers?: readonly EvaluatorDriver[];
}

export class OwnClassKernelApp {
  public readonly kernel: PersistentSqliteKernel;
  public readonly compilers: ContentCompilerRegistry;
  public readonly presets: SpecPresetRegistry;
  public readonly artifactDrivers: Map<string, ArtifactDriver>;
  public readonly evaluatorDrivers: Map<string, EvaluatorDriver>;
  private readonly clock: Clock;
  private readonly sessionStore: SessionStore | undefined;
  private readonly allowInsecureDevHeaderAuth: boolean;
  private readonly itemCache = new Map<string, ContentItem>();
  private readonly pendingStartCompanions = new Map<string, (run: RunAnchor) => void>();

  constructor(options: OwnClassKernelAppOptions) {
    this.clock = options.clock ?? {
      nowIso: () => new Date().toISOString(),
      monotonicMs: () => Date.now(),
    };
    this.sessionStore = options.sessionStore;
    this.allowInsecureDevHeaderAuth = options.allowInsecureDevHeaderAuth ?? false;

    const inkDriver = new InkArtifactDriver(options.blobDir);
    const annDriver = new AnnotationArtifactDriver(options.blobDir);
    const objGrader = new OwnClassObjectiveGradingDriver();

    this.artifactDrivers = new Map<string, ArtifactDriver>([
      [`${inkDriver.driverId}@${inkDriver.version}`, inkDriver],
      [`${annDriver.driverId}@${annDriver.version}`, annDriver],
    ]);
    for (const d of options.extraArtifactDrivers ?? []) {
      this.artifactDrivers.set(`${d.driverId}@${d.version}`, d);
    }

    this.evaluatorDrivers = new Map<string, EvaluatorDriver>([
      [`${objGrader.driverId}@${objGrader.version}`, objGrader],
    ]);
    for (const d of options.extraEvaluatorDrivers ?? []) {
      this.evaluatorDrivers.set(`${d.driverId}@${d.version}`, d);
    }

    this.compilers = new ContentCompilerRegistry();
    this.compilers.register(new OwnClassMdDslCompiler(options.mdDslCompilerOptions));
    for (const c of options.extraCompilers ?? []) {
      this.compilers.register(c);
    }

    this.presets = new SpecPresetRegistry();

    this.kernel = new PersistentSqliteKernel({
      databasePath: options.databasePath,
      clock: this.clock,
      guard: new DefaultGuard(createSessionHostAuthResolver()),
      artifactDrivers: this.artifactDrivers,
      evaluatorDrivers: this.evaluatorDrivers,
    });
    this.kernel.startRun = (input) => this.executeAtomicStartRun(input);
  }

  private itemCacheKey(ns: string, itemId: string, version: string): string {
    return `${ns}|${itemId}@${version}`;
  }

  private getCachedContentItem(ns: string, itemId: string, version: string) {
    const key = this.itemCacheKey(ns, itemId, version);
    const hit = this.itemCache.get(key);
    if (hit) return hit;
    const found = this.kernel.engine.getContentItem(
      ns as NamespaceId,
      itemId as ItemId,
      version as ItemVersion,
    );
    if (found) this.itemCache.set(key, found);
    return found;
  }

  private findEvaluatorDriver(driverId: string): EvaluatorDriver | undefined {
    for (const d of this.evaluatorDrivers.values()) {
      if (d.driverId === driverId) return d;
    }
    return undefined;
  }

  async publishCompiledBatch(
    actor: ActorContext,
    input: {
      readonly items: readonly ContentItem[];
      readonly specs: readonly SpecDocument[];
    },
    writeCompanion?: (value: { readonly specs: readonly CompiledSpec[]; readonly insertedItemCount: number }) => void,
  ): Promise<Result<{ readonly specs: readonly CompiledSpec[]; readonly insertedItemCount: number }>> {
    const res = await this.kernel.publishCompiledBatch(actor, input, writeCompanion);
    if (res.ok) {
      for (const item of input.items) {
        const key = this.itemCacheKey(item.namespaceId, item.itemId, item.version);
        if (!this.itemCache.has(key)) {
          const committed =
            this.kernel.engine.getContentItem(item.namespaceId, item.itemId, item.version) ?? item;
          this.itemCache.set(key, committed);
        }
      }
    }
    return res;
  }

  async compileAndPublish(
    actor: ActorContext,
    input: {
      readonly documentKind: string;
      readonly specId: string;
      readonly specVersion: string;
      readonly presetId: string;
      readonly presetOptions?: SpecPresetOptions;
      readonly source: unknown;
    }
  ): Promise<Result<{ readonly specId: string; readonly specVersion: string; readonly itemCount: number }>> {
    const compilerRes = this.compilers.get(input.documentKind);
    if (!compilerRes.ok) return compilerRes;
    const presetRes = this.presets.get(input.presetId);
    if (!presetRes.ok) return presetRes;

    const compiled = compilerRes.value.compile({
      namespaceId: actor.namespaceId,
      ownerPrincipalId: actor.principalId,
      specId: input.specId,
      specVersion: input.specVersion,
      source: input.source,
      preset: presetRes.value,
      ...(input.presetOptions ? { presetOptions: input.presetOptions } : {}),
      nowIso: this.clock.nowIso(),
    });
    if (!compiled.ok) return compiled;

    const published = await this.publishCompiledBatch(actor, {
      items: compiled.value.items,
      specs: [compiled.value.spec],
    });
    if (!published.ok) return published;

    return {
      ok: true,
      value: {
        specId: input.specId,
        specVersion: input.specVersion,
        itemCount: compiled.value.items.length,
      },
    };
  }

  private async executeAtomicStartRun(input: {
    readonly actor: ActorContext;
    readonly operationId: OperationId;
    readonly spec: StartRunSpecInput;
    readonly policyOverrides?: Partial<PolicyBundle>;
    readonly cohortId?: CohortId;
    readonly hostAnchor?: HostAnchor;
  }) {
    const key = `${input.actor.namespaceId}\0${input.operationId}`;
    const writeCompanion = this.pendingStartCompanions.get(key);
    let newlyStarted = false;
    return this.kernel.withCommitVisiblePersistence(
      async () => {
        const res = await this.kernel.engine.startRun(input);
        if (res.ok) {
          newlyStarted = !this.kernel.store.db
            .prepare('SELECT 1 FROM runs WHERE run_id = ?')
            .get(res.value.run.runId);
        }
        return res;
      },
      writeCompanion === undefined
        ? undefined
        : (result) => {
            if (newlyStarted && result.ok) writeCompanion(result.value.run);
          },
    );
  }

  async startRun(
    input: {
      readonly actor: ActorContext;
      readonly operationId: OperationId;
      readonly spec: StartRunSpecInput;
      readonly policyOverrides?: Partial<PolicyBundle>;
      readonly cohortId?: CohortId;
      readonly hostAnchor?: HostAnchor;
    },
    writeCompanion?: (run: RunAnchor) => void,
  ) {
    const key = `${input.actor.namespaceId}\0${input.operationId}`;
    if (writeCompanion !== undefined) this.pendingStartCompanions.set(key, writeCompanion);
    try {
      return await this.kernel.startRun(input);
    } finally {
      if (writeCompanion !== undefined) this.pendingStartCompanions.delete(key);
    }
  }

  async freezeArtifact(
    actor: ActorContext,
    driverKey: string,
    rawContent: unknown,
    existingArtifactId?: string
  ) {
    const driver = this.artifactDrivers.get(driverKey);
    if (!driver) {
      return {
        ok: false as const,
        error: { code: 'VALIDATION_FAILED' as const, message: `ArtifactDriver "${driverKey}" not found.`, retryable: false },
      };
    }
    return driver.freezeAndVerify({
      actor,
      rawContent,
      ...(existingArtifactId ? { existingArtifactId } : {}),
    });
  }

  async submitAndAutoGrade(
    actor: ActorContext,
    command: Extract<KernelCommand, { readonly kind: 'submit_delivery' }>,
    writeCompanion?: (delivery: DeliveryFact) => void,
  ) {
    let newlySubmitted = false;
    return this.kernel.withCommitVisiblePersistence(async () => {
      const replay = this.kernel.engine._hasRecordedOperation(command.runId, command.operationId);
      const res = await this.kernel.engine.executeCommand(actor, command);
      if (!res.ok || replay || res.value.fact.kind !== 'delivery') return res;
      newlySubmitted = true;

      const delivery = res.value.fact;
      const anchor = this.kernel.engine.getRunAnchor(command.runId);
      const boot = anchor ? await this.kernel.engine.getAuthorizedRunBootstrap(actor, command.runId) : null;
      const spec = boot?.ok ? boot.value.spec : undefined;
      const node = spec?.nodes.find((n) => n.nodeId === command.nodeId);

      if (anchor && spec && node) {
        for (const slot of node.slots) {
          if (!slot.evaluatorDriverId || !slot.itemRef) continue;
          const driver = this.findEvaluatorDriver(slot.evaluatorDriverId);
          if (!driver) continue;

          const item = this.getCachedContentItem(
            anchor.namespaceId,
            slot.itemRef.itemId,
            slot.itemRef.version
          );
          const job = this.kernel.subsystems.enqueueEvalJob({
            runId: command.runId,
            nodeId: command.nodeId,
            attemptId: delivery.attemptId,
            triggerDeliveryId: delivery.factId,
            deliveryWatermarkRunSeq: delivery.runSeq,
            producesLane: driver.producesLane,
            driverId: driver.driverId,
            driverVersion: driver.version,
          });
          const lease = this.kernel.subsystems.leaseJob(job.jobId);
          if (!lease) continue;
          const drafts = await driver.evaluate({
            schemaVersion: 1,
            jobId: job.jobId,
            executionId: lease.executionId,
            runId: command.runId,
            nodeId: command.nodeId,
            attemptId: delivery.attemptId,
            triggerDeliveryId: delivery.factId,
            deliveryWatermarkRunSeq: delivery.runSeq,
            deliveryChainBySlot: { [slot.slotId]: [delivery] } as Record<SlotId, readonly [typeof delivery]>,
            restrictedAssetsBySlot: { [slot.slotId]: item?.restrictedAssets ?? {} } as Record<SlotId, Readonly<Record<string, unknown>>>,
            restrictedAssetsByMaterial: {},
            ruleVersion: driver.version,
          });
          if (!drafts.ok) return drafts;
          const committed = await this.kernel.subsystems.commitJobResult(job.jobId, lease.executionId, drafts.value);
          if (!committed.ok) return committed;
        }
      }

      const latestView = await this.kernel.engine.getView(actor, command.runId);
      if (!latestView.ok) return res;
      return { ok: true as const, value: { fact: delivery, view: latestView.value } };
    }, writeCompanion && (result => {
      if (newlySubmitted && result.ok && result.value.fact.kind === 'delivery') writeCompanion(result.value.fact);
    }));
  }

  private resolveHttpActor(req: http.IncomingMessage): ActorContext | null {
    if (this.sessionStore) {
      const portalHeader = req.headers['x-portal'];
      const portal: OwnClassRole =
        portalHeader === 'teacher' || portalHeader === 'personal' || portalHeader === 'student'
          ? portalHeader
          : 'student';
      const targetLearner = typeof req.headers['x-learner-id'] === 'string' ? req.headers['x-learner-id'] : undefined;
      return resolveActorFromCookies({
        cookieHeader: req.headers.cookie,
        portal,
        sessions: this.sessionStore,
        nowIso: this.clock.nowIso(),
        ...(targetLearner ? { targetLearnerId: targetLearner } : {}),
      });
    }
    if (!this.allowInsecureDevHeaderAuth) {
      return null;
    }
    const role = req.headers['x-role'];
    if (role !== 'teacher' && role !== 'student' && role !== 'personal') return null;
    if (typeof req.headers['x-namespace-id'] !== 'string' || typeof req.headers['x-principal-id'] !== 'string') {
      return null;
    }
    return {
      namespaceId: req.headers['x-namespace-id'] as NamespaceId,
      principalId: req.headers['x-principal-id'] as PrincipalId,
      principalKind: 'human',
      ...(typeof req.headers['x-learner-id'] === 'string' ? { learnerId: req.headers['x-learner-id'] as PrincipalId } : {}),
      auditPurpose: 'http-dev-api',
      hostMeta: { role },
    };
  }

  createHttpServer(): http.Server {
    return http.createServer(async (req, res) => {
      const sendJson = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
      };

      try {
        const url = new URL(req.url ?? '/', 'http://localhost');
        const actor = this.resolveHttpActor(req);
        if (!actor) {
          return sendJson(401, {
            ok: false,
            error: { code: 'UNAUTHORIZED', message: 'Authentication required.', retryable: false },
          });
        }

        const readBody = async (): Promise<{ readonly ok: true; readonly data: Record<string, unknown> } | { readonly ok: false; readonly status: number; readonly message: string }> => {
          const chunks: Buffer[] = [];
          let total = 0;
          for await (const c of req) {
            const buf = c as Buffer;
            total += buf.byteLength;
            if (total > MAX_HTTP_BODY_BYTES) {
              req.destroy();
              return { ok: false, status: 413, message: 'Payload exceeds 4MB limit.' };
            }
            chunks.push(buf);
          }
          if (chunks.length === 0) return { ok: true, data: {} };
          let parsed: unknown;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            return { ok: false, status: 400, message: 'Invalid JSON request body.' };
          }
          if (!isPlainObject(parsed)) {
            return { ok: false, status: 400, message: 'JSON request body must be a plain object.' };
          }
          return { ok: true, data: parsed };
        };

        if (req.method === 'POST' && url.pathname === '/api/kernel/documents/publish') {
          const bodyRes = await readBody();
          if (!bodyRes.ok) return sendJson(bodyRes.status, { ok: false, error: { code: 'VALIDATION_FAILED', message: bodyRes.message, retryable: false } });
          const out = await this.compileAndPublish(actor, bodyRes.data as Parameters<OwnClassKernelApp['compileAndPublish']>[1]);
          return sendJson(out.ok ? 200 : 400, out);
        }
        if (req.method === 'POST' && url.pathname === '/api/kernel/artifacts/freeze') {
          const bodyRes = await readBody();
          if (!bodyRes.ok) return sendJson(bodyRes.status, { ok: false, error: { code: 'VALIDATION_FAILED', message: bodyRes.message, retryable: false } });
          const b = bodyRes.data;
          const out = await this.freezeArtifact(
            actor,
            String(b['driverKey'] ?? ''),
            b['rawContent'],
            typeof b['existingArtifactId'] === 'string' ? b['existingArtifactId'] : undefined
          );
          return sendJson(out.ok ? 200 : 400, out);
        }
        if (req.method === 'POST' && url.pathname === '/api/kernel/runs') {
          const bodyRes = await readBody();
          if (!bodyRes.ok) return sendJson(bodyRes.status, { ok: false, error: { code: 'VALIDATION_FAILED', message: bodyRes.message, retryable: false } });
          const parsedStart = parseStartRunBody(bodyRes.data);
          if (!parsedStart) {
            return sendJson(400, {
              ok: false,
              error: { code: 'VALIDATION_FAILED', message: 'Invalid startRun payload.', retryable: false },
            });
          }
          const out = await this.startRun({
            actor,
            ...parsedStart,
          });
          return sendJson(out.ok ? 200 : 400, out);
        }
        const cmdMatch = /^\/api\/kernel\/runs\/([^/]+)\/commands$/.exec(url.pathname);
        if (req.method === 'POST' && cmdMatch) {
          const urlRunId = safeDecodeUriSegment(cmdMatch[1]!);
          if (urlRunId === null) {
            return sendJson(400, {
              ok: false,
              error: { code: 'VALIDATION_FAILED', message: 'Malformed runId URL parameter.', retryable: false },
            });
          }
          const bodyRes = await readBody();
          if (!bodyRes.ok) return sendJson(bodyRes.status, { ok: false, error: { code: 'VALIDATION_FAILED', message: bodyRes.message, retryable: false } });
          if (!isValidKernelCommand(bodyRes.data)) {
            return sendJson(400, {
              ok: false,
              error: { code: 'VALIDATION_FAILED', message: 'Invalid command payload.', retryable: false },
            });
          }
          if (bodyRes.data.runId !== urlRunId) {
            return sendJson(400, {
              ok: false,
              error: { code: 'VALIDATION_FAILED', message: 'URL runId does not match command.runId.', retryable: false },
            });
          }
          const body: KernelCommand = bodyRes.data;
          const out =
            body.kind === 'submit_delivery'
              ? await this.submitAndAutoGrade(actor, body)
              : await this.kernel.executeCommand(actor, body);
          return sendJson(out.ok ? 200 : 400, out);
        }
        const viewMatch = /^\/api\/kernel\/runs\/([^/]+)\/view$/.exec(url.pathname);
        if (req.method === 'GET' && viewMatch) {
          const urlRunId = safeDecodeUriSegment(viewMatch[1]!);
          if (urlRunId === null) {
            return sendJson(400, {
              ok: false,
              error: { code: 'VALIDATION_FAILED', message: 'Malformed runId URL parameter.', retryable: false },
            });
          }
          const out = await this.kernel.engine.getView(actor, urlRunId as RunId);
          return sendJson(out.ok ? 200 : 403, out);
        }
        if (req.method === 'POST' && url.pathname === '/api/kernel/telemetry') {
          const bodyRes = await readBody();
          if (!bodyRes.ok) return sendJson(bodyRes.status, { ok: false, error: { code: 'VALIDATION_FAILED', message: bodyRes.message, retryable: false } });
          const events = parseTelemetryEvents(bodyRes.data['events']);
          if (!events) {
            return sendJson(400, {
              ok: false,
              error: { code: 'VALIDATION_FAILED', message: 'Invalid telemetry events payload.', retryable: false },
            });
          }
          const out = await this.kernel.recordTelemetry(actor, events);
          return sendJson(out.ok ? 200 : 400, out);
        }

        return sendJson(404, { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Route not found', retryable: false } });
      } catch {
        return sendJson(500, { ok: false, error: { code: 'INTERNAL_ERROR', message: 'Internal server error.', retryable: true } });
      }
    });
  }

  close(): void {
    this.kernel.close();
  }
}

function safeDecodeUriSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function isKernelId(v: unknown): v is string {
  return typeof v === 'string' && v.length >= 1 && v.length <= 128 && KERNEL_ID_PATTERN.test(v);
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function isPosInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

function isHostAnchor(v: unknown): v is HostAnchor {
  return (
    isPlainObject(v) &&
    isNonEmptyString(v['containerType']) &&
    isNonEmptyString(v['containerId']) &&
    (v['meta'] === undefined || isPlainObject(v['meta']))
  );
}

function isSpecDocumentShape(v: unknown): v is SpecDocument {
  return (
    isPlainObject(v) &&
    isPosInt(v['schemaVersion']) &&
    isKernelId(v['namespaceId']) &&
    isNonEmptyString(v['specId']) &&
    isNonEmptyString(v['version']) &&
    Array.isArray(v['nodes']) &&
    isPlainObject(v['defaultPolicies'])
  );
}

function parseStartRunBody(value: Record<string, unknown>): {
  readonly operationId: OperationId;
  readonly spec: StartRunSpecInput;
  readonly policyOverrides?: Partial<PolicyBundle>;
  readonly cohortId?: CohortId;
  readonly hostAnchor?: HostAnchor;
} | null {
  if (!isKernelId(value['operationId']) || !isPlainObject(value['spec'])) {
    return null;
  }
  const rawSpec = value['spec'];
  let spec: StartRunSpecInput;
  if (rawSpec['kind'] === 'registered') {
    if (!isNonEmptyString(rawSpec['specId']) || !isNonEmptyString(rawSpec['specVersion'])) {
      return null;
    }
    spec = {
      kind: 'registered',
      specId: rawSpec['specId'] as SpecId,
      specVersion: rawSpec['specVersion'] as SpecVersion,
    };
  } else if (rawSpec['kind'] === 'ad_hoc') {
    if (!isSpecDocumentShape(rawSpec['document'])) {
      return null;
    }
    spec = {
      kind: 'ad_hoc',
      document: rawSpec['document'],
    };
  } else {
    return null;
  }

  const cohortId = value['cohortId'];
  if (cohortId !== undefined && !isKernelId(cohortId)) return null;
  const policyOverrides = value['policyOverrides'];
  if (policyOverrides !== undefined && !isPlainObject(policyOverrides)) return null;
  const hostAnchor = value['hostAnchor'];
  if (hostAnchor !== undefined && !isHostAnchor(hostAnchor)) return null;

  return {
    operationId: value['operationId'] as OperationId,
    spec,
    ...(policyOverrides !== undefined ? { policyOverrides: policyOverrides as Partial<PolicyBundle> } : {}),
    ...(cohortId !== undefined ? { cohortId: cohortId as CohortId } : {}),
    ...(hostAnchor !== undefined ? { hostAnchor } : {}),
  };
}

function parseTelemetryEvents(raw: unknown): readonly TelemetryEventInput[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const out: TelemetryEventInput[] = [];
  for (const item of raw) {
    if (
      !isPlainObject(item) ||
      !isKernelId(item['runId']) ||
      !isNonEmptyString(item['eventType']) ||
      !isNonEmptyString(item['clientAt']) ||
      (item['nodeId'] !== undefined && !isKernelId(item['nodeId'])) ||
      !isPlainObject(item['payload'])
    ) {
      return null;
    }
    out.push({
      runId: item['runId'] as RunId,
      ...(item['nodeId'] !== undefined ? { nodeId: item['nodeId'] as NodeId } : {}),
      eventType: item['eventType'],
      clientAt: item['clientAt'],
      payload: item['payload'],
    });
  }
  return out;
}

function isValidDirectPayload(p: unknown): p is Record<string, unknown> {
  if (!isPlainObject(p)) return false;
  if (p['kind'] === 'explicit_blank') return true;
  if (p['kind'] === 'scalar') {
    const val = p['value'];
    return (
      typeof val === 'string' ||
      (typeof val === 'number' && Number.isFinite(val)) ||
      typeof val === 'boolean' ||
      (Array.isArray(val) && val.every((item) => typeof item === 'string'))
    );
  }
  if (p['kind'] === 'artifact_ref') {
    const ref = p['ref'];
    return (
      isPlainObject(ref) &&
      isPosInt(ref['schemaVersion']) &&
      isKernelId(ref['artifactId']) &&
      isPosInt(ref['revision']) &&
      isNonEmptyString(ref['driverId']) &&
      isNonEmptyString(ref['driverVersion']) &&
      isNonEmptyString(ref['contentHash']) &&
      isNonEmptyString(ref['mimeType'])
    );
  }
  return false;
}

function isValidDeliveryPayload(p: unknown): boolean {
  if (isValidDirectPayload(p)) return true;
  if (!isPlainObject(p) || p['kind'] !== 'reuse_delivery') return false;
  return (
    (p['sourceRunId'] === undefined || isKernelId(p['sourceRunId'])) &&
    isKernelId(p['sourceDeliveryId']) &&
    isKernelId(p['sourceSlotId']) &&
    (p['frozenPayload'] === undefined || isValidDirectPayload(p['frozenPayload']))
  );
}

function isValidVerdictTarget(t: unknown): boolean {
  if (!isPlainObject(t)) return false;
  if (t['scope'] === 'slot') {
    return (
      isKernelId(t['deliveryId']) &&
      isKernelId(t['slotId']) &&
      isNonEmptyString(t['unitId']) &&
      (t['objectiveId'] === undefined || isKernelId(t['objectiveId']))
    );
  }
  if (t['scope'] === 'attempt_joint') {
    return (
      isKernelId(t['attemptId']) &&
      isKernelId(t['triggerDeliveryId']) &&
      isNonNegInt(t['deliveryWatermarkRunSeq']) &&
      isNonEmptyString(t['unitId']) &&
      (t['objectiveId'] === undefined || isKernelId(t['objectiveId']))
    );
  }
  return false;
}

function isValidKernelCommand(value: Record<string, unknown>): value is Record<string, unknown> & KernelCommand {
  if (!isKernelId(value['runId']) || !isKernelId(value['operationId']) || typeof value['kind'] !== 'string') {
    return false;
  }
  switch (value['kind']) {
    case 'submit_delivery': {
      const intent = value['attemptIntent'];
      const validIntent =
        isPlainObject(intent) &&
        ((intent['mode'] === 'continue' && isKernelId(intent['attemptId'])) ||
          (intent['mode'] === 'start_new' && isNonNegInt(intent['expectedAttemptCount'])));
      const entries = value['entries'];
      const validEntries =
        Array.isArray(entries) &&
        entries.length >= 1 &&
        entries.every(
          (e) =>
            isPlainObject(e) &&
            isKernelId(e['slotId']) &&
            (e['amendsDeliveryId'] === undefined || isKernelId(e['amendsDeliveryId'])) &&
            isValidDeliveryPayload(e['payload']),
        );
      const elapsed = value['clientElapsedMs'];
      const validElapsed = elapsed === undefined || (typeof elapsed === 'number' && Number.isFinite(elapsed) && elapsed >= 0);
      return isKernelId(value['nodeId']) && validIntent && validEntries && validElapsed;
    }
    case 'record_observation': {
      const obs = value['observationType'];
      const validObs =
        obs === 'reveal' ||
        obs === 'hint' ||
        obs === 'scaffold_used' ||
        obs === 'timer_span' ||
        (typeof obs === 'string' && obs.startsWith('custom:') && obs.length > 7);
      return (
        (value['nodeId'] === undefined || isKernelId(value['nodeId'])) &&
        (value['attemptId'] === undefined || isKernelId(value['attemptId'])) &&
        validObs &&
        isPlainObject(value['meta'])
      );
    }
    case 'record_verdict': {
      if (value['action'] === 'assert') {
        const exp = value['expectedRevision'];
        const score = value['score'];
        const tags = value['diagnosticTags'];
        return (
          isValidVerdictTarget(value['target']) &&
          isNonEmptyString(value['lane']) &&
          (exp === 'append_only' || isNonNegInt(exp)) &&
          typeof value['outcome'] === 'string' &&
          VALID_VERDICT_OUTCOMES.has(value['outcome']) &&
          (score === undefined || (typeof score === 'number' && Number.isFinite(score))) &&
          (value['grade'] === undefined || typeof value['grade'] === 'string') &&
          (tags === undefined || (Array.isArray(tags) && tags.every((x) => typeof x === 'string'))) &&
          (value['rationale'] === undefined || typeof value['rationale'] === 'string')
        );
      }
      if (value['action'] === 'revoke') {
        return (
          isKernelId(value['revokedFactId']) &&
          isNonNegInt(value['expectedRevision']) &&
          (value['rationale'] === undefined || typeof value['rationale'] === 'string')
        );
      }
      return false;
    }
    case 'update_runtime_override': {
      const patch = value['patch'];
      return (
        isNonNegInt(value['expectedPolicyRevision']) &&
        (value['expectedDeadlineRevision'] === undefined || isNonNegInt(value['expectedDeadlineRevision'])) &&
        isPlainObject(patch) &&
        (patch['reviewReleased'] === undefined || typeof patch['reviewReleased'] === 'boolean') &&
        (patch['deadlineExtendedTo'] === undefined || isNonEmptyString(patch['deadlineExtendedTo']))
      );
    }
    default:
      return false;
    }
}
