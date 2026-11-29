/**
 * OwnClass Kernel-Native Server Facade & Hardened HTTP API
 *
 * Security-hardened (C-1, M-1, M-2):
 * - Always uses `createSessionHostAuthResolver()` (learner ownership isolation + fail-closed)
 * - HTTP server enforces cookie-based `resolveActorFromCookies()` when `sessionStore` is configured,
 *   never trusting forged `x-role` headers in production mode (dev header auth requires explicit opt-in)
 * - 4MB HTTP body cap (413), strict URL vs body `runId` check (400), opaque 500 errors
 * - Dynamic EvaluatorDriver version lookup (no hardcoded `@1.0.0`)
 */
import http from 'node:http';
import type {
  ActorContext,
  ArtifactDriver,
  Clock,
  EvaluatorDriver,
  KernelCommand,
  NamespaceId,
  PrincipalId,
  Result,
  RunId,
  SlotId,
  TelemetryEventInput,
} from '@learning-kernel/core';
import { DefaultGuard, PersistentSqliteKernel } from '@learning-kernel/runtime';
import { createSessionHostAuthResolver, resolveActorFromCookies, type SessionStore } from '../auth/session-auth-bridge.js';
import { ContentCompilerRegistry, type ContentCompiler } from '../compilers/registry.js';
import { OwnClassMdDslCompiler } from '../compilers/md-dsl-compiler.js';
import { AnnotationArtifactDriver } from '../drivers/annotation-artifact-driver.js';
import { InkArtifactDriver } from '../drivers/ink-artifact-driver.js';
import { OwnClassObjectiveGradingDriver } from '../drivers/objective-grading-driver.js';
import { SpecPresetRegistry, type SpecPresetOptions } from '../presets/spec-presets.js';

export type OwnClassRole = 'teacher' | 'student' | 'personal';

const MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024;

export interface OwnClassKernelAppOptions {
  readonly databasePath: string;
  readonly blobDir: string;
  readonly clock?: Clock;
  readonly sessionStore?: SessionStore;
  /** Explicit opt-in ONLY for local unit/dev tests without cookies. Production defaults to false (fail-closed). */
  readonly allowInsecureDevHeaderAuth?: boolean;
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
  private readonly itemCache = new Map<string, import('@learning-kernel/core').ContentItem>();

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
    this.compilers.register(new OwnClassMdDslCompiler());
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
  }

  private itemCacheKey(ns: string, itemId: string, version: string): string {
    return `${ns}|${itemId}@${version}`;
  }

  private getCachedContentItem(ns: string, itemId: string, version: string) {
    const key = this.itemCacheKey(ns, itemId, version);
    const hit = this.itemCache.get(key);
    if (hit) return hit;
    for (const ci of this.kernel.engine.exportPersistenceSnapshot().contentItems) {
      this.itemCache.set(this.itemCacheKey(ci.namespaceId, ci.itemId, ci.version), ci);
    }
    return this.itemCache.get(key);
  }

  private findEvaluatorDriver(driverId: string): EvaluatorDriver | undefined {
    for (const d of this.evaluatorDrivers.values()) {
      if (d.driverId === driverId) return d;
    }
    return undefined;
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

    for (const item of compiled.value.items) {
      const key = this.itemCacheKey(item.namespaceId, item.itemId, item.version);
      if (this.itemCache.has(key)) continue;
      const r = await this.kernel.engine.putContentItem(actor, item);
      if (!r.ok) {
        if (r.error.message.includes('already exists')) {
          this.getCachedContentItem(item.namespaceId, item.itemId, item.version);
          continue;
        }
        return r;
      }
      this.itemCache.set(key, item);
    }
    const reg = await this.kernel.registerSpec(actor, compiled.value.spec);
    if (!reg.ok) return reg;

    return {
      ok: true,
      value: {
        specId: input.specId,
        specVersion: input.specVersion,
        itemCount: compiled.value.items.length,
      },
    };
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
    command: Extract<KernelCommand, { readonly kind: 'submit_delivery' }>
  ) {
    let preEngine: ReturnType<PersistentSqliteKernel['engine']['exportPersistenceSnapshot']> | undefined;
    let preSubsystems: ReturnType<PersistentSqliteKernel['subsystems']['exportPersistenceSnapshot']> | undefined;
    this.kernel.engine._setDeferOutboxWakeup(true);
    try {
      const res = await this.kernel.engine.executeCommand(actor, command);
      if (!res.ok || res.value.fact.kind !== 'delivery') return res;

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
          if (drafts.ok) {
            await this.kernel.subsystems.commitJobResult(job.jobId, lease.executionId, drafts.value);
          }
        }
      }

      preEngine = this.kernel.engine.exportPersistenceSnapshot();
      preSubsystems = this.kernel.subsystems.exportPersistenceSnapshot();
      this.kernel.store.persist(this.kernel.engine, this.kernel.subsystems);
      this.kernel.engine._flushPendingOutboxWakeups();

      const latestView = await this.kernel.engine.getView(actor, command.runId);
      if (!latestView.ok) return res;
      return { ok: true as const, value: { fact: delivery, view: latestView.value } };
    } catch (err) {
      if (preEngine && preSubsystems) {
        this.kernel.engine.hydrateFromPersistenceSnapshot(preEngine);
        this.kernel.subsystems.hydrateFromPersistenceSnapshot(preSubsystems);
      }
      throw err;
    } finally {
      this.kernel.engine._setDeferOutboxWakeup(false);
    }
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
      // Fail-closed: no sessionStore and dev header auth not explicitly opted in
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
          try {
            return { ok: true, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> };
          } catch {
            return { ok: false, status: 400, message: 'Invalid JSON request body.' };
          }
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
          const b = bodyRes.data;
          const out = await this.kernel.startRun({
            actor,
            operationId: b['operationId'] as Parameters<PersistentSqliteKernel['startRun']>[0]['operationId'],
            spec: b['spec'] as Parameters<PersistentSqliteKernel['startRun']>[0]['spec'],
            ...(b['policyOverrides'] !== undefined ? { policyOverrides: b['policyOverrides'] as NonNullable<Parameters<PersistentSqliteKernel['startRun']>[0]['policyOverrides']> } : {}),
            ...(b['cohortId'] !== undefined ? { cohortId: b['cohortId'] as NonNullable<Parameters<PersistentSqliteKernel['startRun']>[0]['cohortId']> } : {}),
            ...(b['hostAnchor'] !== undefined ? { hostAnchor: b['hostAnchor'] as NonNullable<Parameters<PersistentSqliteKernel['startRun']>[0]['hostAnchor']> } : {}),
          });
          return sendJson(out.ok ? 200 : 400, out);
        }
        const cmdMatch = /^\/api\/kernel\/runs\/([^/]+)\/commands$/.exec(url.pathname);
        if (req.method === 'POST' && cmdMatch) {
          const bodyRes = await readBody();
          if (!bodyRes.ok) return sendJson(bodyRes.status, { ok: false, error: { code: 'VALIDATION_FAILED', message: bodyRes.message, retryable: false } });
          const urlRunId = decodeURIComponent(cmdMatch[1]!);
          const body = bodyRes.data as unknown as KernelCommand;
          if (body.runId !== urlRunId) {
            return sendJson(400, {
              ok: false,
              error: { code: 'VALIDATION_FAILED', message: 'URL runId does not match command.runId.', retryable: false },
            });
          }
          const out =
            body.kind === 'submit_delivery'
              ? await this.submitAndAutoGrade(actor, body)
              : await this.kernel.executeCommand(actor, body);
          return sendJson(out.ok ? 200 : 400, out);
        }
        const viewMatch = /^\/api\/kernel\/runs\/([^/]+)\/view$/.exec(url.pathname);
        if (req.method === 'GET' && viewMatch) {
          const out = await this.kernel.engine.getView(actor, decodeURIComponent(viewMatch[1]!) as RunId);
          return sendJson(out.ok ? 200 : 403, out);
        }
        if (req.method === 'POST' && url.pathname === '/api/kernel/telemetry') {
          const bodyRes = await readBody();
          if (!bodyRes.ok) return sendJson(bodyRes.status, { ok: false, error: { code: 'VALIDATION_FAILED', message: bodyRes.message, retryable: false } });
          const out = await this.kernel.recordTelemetry(actor, (bodyRes.data['events'] ?? []) as readonly TelemetryEventInput[]);
          return sendJson(out.ok ? 200 : 400, out);
        }

        return sendJson(404, { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Route not found', retryable: false } });
      } catch {
        // Opaque 500 error: never leak internal stack traces or filesystem paths
        return sendJson(500, { ok: false, error: { code: 'INTERNAL_ERROR', message: 'Internal server error.', retryable: true } });
      }
    });
  }

  close(): void {
    this.kernel.close();
  }
}
