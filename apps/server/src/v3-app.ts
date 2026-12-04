/**
 * OwnClass v3 Unified Hono Server Entrypoint (Security-Hardened)
 *
 * Remediates all Final Audit findings (C-1, C-2, H-1..H-4, M-1, M-2, L-2):
 * - C-1: Whitelisted field extraction for `startRun` (zero `actor` spread overwrite).
 * - C-2: Per-namespace `OutboxWrongBookProjector` map, cleared on restore/rollback.
 * - H-1: Dynamic `SqliteSessionStore(() => handle.app.kernel.store.db)` + `ensureSchema()` in `finally`.
 * - H-2: Explicit `adminPrincipalIds` authorization for backup/restore + mutex + auto `mkdirSync`.
 * - H-3: Strict `Content-Type: application/json` + explicit `x-portal` validation on writes (CSRF guard).
 * - M-1: Global `app.onError`, plain-object JSON check, accurate HTTP status mapping.
 * - M-2: `KERNEL_ID_PATTERN` validation on `x-learner-id`.
 * - L-2: Symlink / `realpathSync` guard on backup & restore paths.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import { noteDocSchema, parseFrozenKernelInkDraft, parseKernelInkDraftString, questionPublicSchema, writeKernelAnswerDraftSchema, writeKernelScratchDraftSchema } from '@tutor/contract';
import {
  allowsHistoricalGraceDelivery, bindFrozenDraftInk, boundFrozenDraftInk, isHistoricalTimedRun, projectHistoricalGraceView,
  readAnswerDraft, readHistoricalGraceView, saveAnswerDraft,
} from './host-answer-drafts.js';
import { historicalSelfRevision, readReleasedHistoricalReview } from './learning-review-projection.js';
import { effectiveOrderingQuestion, frozenOrderingReview } from './ordering-review-policy.js';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
  KERNEL_ID_PATTERN,
  type ActorContext,
  type ArtifactId,
  type ArtifactRef,
  type PublicContentItem,
  type Clock,
  type KernelCommand,
  type KernelErrorCode,
  type NamespaceId, type NodeId, type RunId,
} from '@learning-kernel/core';
import { sqliteFilePath, WriteQueueBusyError } from '@learning-kernel/runtime';
import {
  AnnotationArtifactDriver,
  InkArtifactDriver,
  OutboxWrongBookProjector,
  resolveActorFromCookies,
  RestartableOwnClassKernel,
  type OwnClassRole,
} from '@ownclass/plugins';
import { ensureOuterSchema, ensureStageCSchema } from './host-stagec-kv.js';
import { mountOuterBusinessRoutes } from './outer-routes.js';
import { mountOriginalPortalShellRoutes } from './portal-compat-routes.js';
import { mountTeacherPortalRoutes } from './teacher-portal-routes.js';
import { isKernelCommand, isKernelTelemetryBody } from './kernel-command-validation.js';
import { isRegisteredKernelStart } from './kernel-start-validation.js';
import { mountStudentPortalRoutes } from './student-portal-routes.js';
import { ensureAdvancedSchema, mountAdvancedPortalRoutes } from './advanced-portal-routes.js';
import { getSecretMaterialForBackup } from './instance-secrets.js';
import { BackupError, HostBackupService } from './host-backup-service.js';
import { mountHostBackupRoutes } from './host-backup-routes.js';
import { ReportService } from './report-service.js';
import { mountReportRoutes } from './report-routes.js';
import { mountMcpRoutes } from './mcp-routes.js';
import { FormalAiTaskService } from './formal-ai-task-service.js';
import { AiTaskWorker } from './ai-task-worker.js';
import { AttemptReviewService } from './attempt-review-service.js';
import { mountAttemptReviewRoutes } from './attempt-review-routes.js';
import { inkArtifactRefSchema, stageNativeSubmissionScratch, submittedInkRefs } from './host-submitted-evidence.js';
import { HostBlobErasure } from './host-blob-erasure.js';
import { HostMemoDurabilityStore } from './host-memo-store.js';
import { HostMemoService } from './host-memo-service.js';
import { MemoMediaService, pruneHostMemoMedia } from './memo-media-service.js';
import { mountMemoMediaRoutes } from './memo-media-routes.js';
import { HostMediaService, mountHostMediaRoutes } from './host-media-service.js';
import { ContentImportService } from './shared-content-service.js';
import { SqliteSessionStore } from './sqlite-session-store.js';
import {
  authorityStorePathForDatabase,
  mountMultiKernelHostRoutes,
  type MultiKernelHostBundle,
} from './multikernel-routes.js';
import { mountProductionWeb } from './production-web.js';
import { mountSpecDocumentRoutes } from './spec-documents.js';
import { AssignmentError, AssignmentService } from './assignment-service.js';
import { CourseLearningError } from './course-learning-service.js';
import { mountAssignmentRoutes } from './assignment-routes.js';
import { WrongPracticeService } from './wrong-practice-service.js';
import { mountWrongPracticeRoutes } from './wrong-practice-routes.js';

type CreateV3ServerOptions = {
  readonly databasePath?: string;
  readonly dbPath?: string;
  readonly blobDir: string;
  readonly backupDir: string;
  readonly sharedDir?: string;
  /** Absolute built frontend directory; omitted for API-only/dev instances. */
  readonly webRoot?: string;
  readonly clock?: Clock;
  /** Principal IDs allowed to invoke whole-DB `/api/admin/backup` & `/api/admin/restore`. */
  readonly adminPrincipalIds?: readonly string[];
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const SAFE_BACKUP_NAME_RE = /^[a-zA-Z0-9._-]{1,64}\.db$/;

function statusForKernelError(code: KernelErrorCode): ContentfulStatusCode {
  switch (code) {
    case 'UNAUTHORIZED':
      return 403;
    case 'CONCURRENCY_CONFLICT':
    case 'IDEMPOTENCY_CONFLICT':
      return 409;
    case 'CAPABILITY_UNAVAILABLE':
      return 503;
    default:
      return 400;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isValidRunId(raw: string): raw is RunId {
  return raw.length > 0 && raw.length <= 128 && KERNEL_ID_PATTERN.test(raw);
}

/** Deterministic, collision-free, tenant+run+node scoped ArtifactId (fixes C-1 & H-2). */
function deriveScopedAnnotationArtifactId(namespaceId: string, runId: string, nodeId: string): ArtifactId {
  const digest = crypto.createHash('sha256').update(`${namespaceId}\0${runId}\0${nodeId}`, 'utf8').digest('hex').slice(0, 32);
  return `ann_${digest}` as ArtifactId;
}

function isValidArtifactId(raw: string): raw is ArtifactId {
  return /^[a-zA-Z0-9._-]{1,64}$/.test(raw) && !raw.includes('..');
}



const publishDocumentBodySchema = z.object({
  documentKind: z.string().trim().min(1).max(128),
  specId: z.string().trim().min(1).max(128).regex(KERNEL_ID_PATTERN),
  specVersion: z.string().trim().min(1).max(64),
  presetId: z.string().trim().min(1).max(128),
  presetOptions: z.record(z.string(), z.unknown()).optional(),
  source: z.unknown(),
});

export function createOwnClassV3Server(options: CreateV3ServerOptions) {
  const clock: Clock = options.clock ?? {
    nowIso: () => new Date().toISOString(),
    monotonicMs: () => Date.now(),
  };

  const databaseConnection = options.databasePath ?? options.dbPath ?? ':memory:';
  const resolvedDatabasePath = sqliteFilePath(databaseConnection);
  const storageRoots = [options.backupDir, options.blobDir, options.sharedDir ?? path.join(path.dirname(path.resolve(resolvedDatabasePath)), 'shared')];
  const normalizedPath = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  const roots = storageRoots.map(normalizedPath);
  if (roots.some((root, i) => roots.some((other, j) => i !== j && (root === other || root.startsWith(other + path.sep))))) {
    throw new Error('Managed backup and attachment roots must not overlap.');
  }
  if (resolvedDatabasePath !== ':memory:') {
    const database = normalizedPath(resolvedDatabasePath);
    const stem = path.basename(database, path.extname(database));
    const databases = [
      database,
      ...['authority', 'annotation', 'cognitive'].map((kind) =>
        path.join(path.dirname(database), `${stem}.${kind}.db`),
      ),
    ];
    if (databases.some(file => roots.some(root => file === root || file.startsWith(root + path.sep)))) {
      throw new Error('Live databases must remain outside managed backup and attachment roots.');
    }
  }
  const backupRoot = path.resolve(options.backupDir);
  fs.mkdirSync(backupRoot, { recursive: true });
  const realBackupRoot = fs.realpathSync(backupRoot);

  const adminSet = new Set(options.adminPrincipalIds ?? []);

  let handle!: RestartableOwnClassKernel;
  let sessionStore!: SqliteSessionStore;
  const sessionStoreProxy = {
    findByToken: (token: string) => sessionStore.findByToken(token, clock.nowIso()),
  };

  handle = new RestartableOwnClassKernel({
    databasePath: databaseConnection,
    blobDir: options.blobDir,
    clock,
    sessionStore: sessionStoreProxy,
  });
  // Dynamic getter guarantees rollback or hot-restore NEVER leaves a closed DB handle (H-1)
  sessionStore = new SqliteSessionStore(() => handle.app.kernel.store.db);

  // Per-namespace isolated WrongBook projectors (C-2)
  const wrongBookByNamespace = new Map<NamespaceId, OutboxWrongBookProjector>();
  let maintenanceBusy = false;
  let aiWorker: AiTaskWorker | undefined;
  const isMaintenanceBusy = () => maintenanceBusy || multiKernel.recoveryCoordinator.isWritesPaused();
  let activeRequests = 0;
  let backupTimer: ReturnType<typeof setInterval> | undefined;
  const drained = new Set<() => void>();
  const withMaintenance = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    if (isMaintenanceBusy()) throw new BackupError('BACKUP_RESTORE_FAILED', '维护操作正在进行。', 409);
    maintenanceBusy = true;
    aiWorker?.interrupt();
    try {
      if (activeRequests > 0) await new Promise<void>((resolve, reject) => {
        const finish = () => { clearTimeout(timer); drained.delete(finish); resolve(); };
        const timer = setTimeout(() => { drained.delete(finish); reject(new BackupError('BACKUP_RESTORE_FAILED', '仍有请求执行中，本次备份未开始。', 409)); }, 10_000);
        drained.add(finish);
      });
      return await fn();
    } finally {
      maintenanceBusy = multiKernel.recoveryCoordinator.isWritesPaused();
      aiWorker?.wake();
    }
  };

  const app = new Hono();

  app.onError((error, c) => {
    if (error instanceof AssignmentError || error instanceof CourseLearningError) return c.json({ ok: false, error: error.code, message: error.message }, error.status);
    if (error instanceof WriteQueueBusyError) return c.json({ ok: false, error: { code: 'CONCURRENCY_CONFLICT', message: error.message, retryable: true } }, 503);
    return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Internal server error.', retryable: true } }, 500);
  });

  const resolvePortalAndActor = (
    c: { req: { header: (name: string) => string | undefined } }
  ): { readonly ok: true; readonly actor: ActorContext } | { readonly ok: false; readonly status: 400 | 401; readonly message: string } => {
    const portalHeader = c.req.header('x-portal');
    if (portalHeader !== 'teacher' && portalHeader !== 'student' && portalHeader !== 'personal') {
      return { ok: false, status: 400, message: 'Header x-portal must be teacher, student, or personal.' };
    }
    const rawLearner = c.req.header('x-learner-id');
    let targetLearner: string | undefined;
    if (rawLearner !== undefined) {
      const trimmed = rawLearner.trim();
      if (!trimmed || trimmed.length > 128 || !KERNEL_ID_PATTERN.test(trimmed)) {
        return { ok: false, status: 400, message: 'Invalid x-learner-id header format.' };
      }
      targetLearner = trimmed;
    }

    const actor = resolveActorFromCookies({
      cookieHeader: c.req.header('cookie'),
      portal: portalHeader as OwnClassRole,
      sessions: sessionStoreProxy,
      nowIso: clock.nowIso(),
      ...(targetLearner ? { targetLearnerId: targetLearner } : {}),
    });
    if (!actor) {
      return { ok: false, status: 401, message: 'Authentication required.' };
    }
    return { ok: true, actor };
  };

  const readJsonBounded = async (
    req: Request
  ): Promise<{ readonly ok: true; readonly data: Record<string, unknown> } | { readonly ok: false; readonly status: 400 | 413 | 415; readonly message: string }> => {
    const ct = req.headers.get('content-type') ?? '';
    if (!ct.toLowerCase().includes('application/json')) {
      return { ok: false, status: 415, message: 'Content-Type must be application/json.' };
    }
    const raw = await req.arrayBuffer();
    if (raw.byteLength > MAX_BODY_BYTES) {
      return { ok: false, status: 413, message: 'Payload exceeds 4MB limit.' };
    }
    if (raw.byteLength === 0) return { ok: true, data: {} };
    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(raw));
      if (!isPlainObject(parsed)) {
        return { ok: false, status: 400, message: 'Request body must be a JSON object.' };
      }
      return { ok: true, data: parsed };
    } catch {
      return { ok: false, status: 400, message: 'Invalid JSON body.' };
    }
  };

  const resolveSafeBackupTarget = (filename: string, mustExist: boolean): string | null => {
    if (!SAFE_BACKUP_NAME_RE.test(filename)) return null;
    fs.mkdirSync(backupRoot, { recursive: true });
    const candidate = path.resolve(realBackupRoot, filename);
    if (!candidate.startsWith(realBackupRoot + path.sep)) return null;
    if (fs.existsSync(candidate)) {
      const st = fs.lstatSync(candidate);
      if (st.isSymbolicLink()) return null;
      const real = fs.realpathSync(candidate);
      if (!real.startsWith(realBackupRoot + path.sep)) return null;
    } else if (mustExist) {
      return null;
    }
    return candidate;
  };

  const isAdminPrincipal = (principalId: string): boolean => {
    if (adminSet.has(principalId)) return true;
    const db = handle.app.kernel.store.db;
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_admin_accounts'").get()) return false;
    return Boolean(db.prepare('SELECT 1 FROM host_admin_accounts WHERE account_id=?').get(principalId));
  };
  const isSystemAdmin = (actor: ActorContext): boolean => actor.hostMeta?.['role'] === 'teacher' && isAdminPrincipal(actor.principalId);

  app.get('/api/health', (c) =>
    c.json({ ok: true, version: '3.0.0-kernel-v2.7', openGeneration: handle.openGeneration })
  );

  // H-3 FIX: Shared maintenance guard covering ALL /api/* routes (kernel + outer) except health & admin
  app.use('*', async (c, next) => {
    const pathname = new URL(c.req.url).pathname;
    if ((!pathname.startsWith('/api/') && !pathname.startsWith('/mcp')) || pathname === '/api/health' || pathname === '/api/admin/backup' || pathname === '/api/admin/restore' || pathname.startsWith('/api/teacher/backup/')) {
      return next();
    }
    if (isMaintenanceBusy()) {
      return c.json(
        { ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Maintenance in progress.', retryable: true } },
        503
      );
    }
    activeRequests += 1;
    try { return await next(); }
    finally { activeRequests -= 1; if (activeRequests === 0) for (const finish of drained) finish(); }
  });

  app.post('/api/kernel/documents/publish', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Maintenance in progress.', retryable: true } }, 503);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const parsedPub = publishDocumentBodySchema.safeParse(body.data);
    if (!parsedPub.success) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: parsedPub.error.issues[0]?.message ?? 'Invalid publish payload.', retryable: false } }, 400);
    }
    const out = await handle.app.compileAndPublish(
      auth.actor,
      parsedPub.data as unknown as Parameters<typeof handle.app.compileAndPublish>[1]
    );
    return c.json(out, out.ok ? 200 : statusForKernelError(out.error.code));
  });

  app.post('/api/kernel/artifacts/freeze', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Maintenance in progress.', retryable: true } }, 503);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const b = body.data;
    const driverKey = String(b['driverKey'] ?? '');

    // C-1 FIX: Never trust caller-supplied existingArtifactId!
    // For ownclass.annotation, require authorized (runId, nodeId) and derive server-side scoped ID.
    let serverDerivedId: string | undefined;
    if (driverKey === 'ownclass.ink@1.0.0' && (b['runId'] !== undefined || b['nodeId'] !== undefined)) {
      const runId = b['runId'], nodeId = b['nodeId'];
      if (typeof runId !== 'string' || !isValidRunId(runId) || typeof nodeId !== 'string' || !KERNEL_ID_PATTERN.test(nodeId)) {
        return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid ink scope.', retryable: false } }, 400);
      }
      return handle.app.kernel.engine._withWriteLock(runId, async () => {
        const anchor = handle.app.kernel.engine.getRunAnchor(runId);
        await authorizeLearningRun(auth.actor, runId, 'freeze_artifact');
        if (!anchor || anchor.learnerId !== auth.actor.principalId || multiKernel.getWritableRunOrigin(auth.actor, runId, anchor) === undefined) {
          return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid ink owner.', retryable: false } }, 403);
        }
        const boot = await handle.app.kernel.engine.getAuthorizedRunBootstrap(auth.actor, runId);
        if (!boot.ok) return c.json(boot, statusForKernelError(boot.error.code));
        if (!boot.value.spec.nodes.some(node => node.nodeId === nodeId && node.slots.some(slot => slot.artifactDriverId === 'ownclass.ink'))) {
          return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Node has no ink slot.', retryable: false } }, 400);
        }
        const out = await handle.app.freezeArtifact(auth.actor, driverKey, b['rawContent']);
        if (out.ok) bindFrozenDraftInk(handle.app.kernel.store.db, { namespaceId: auth.actor.namespaceId, runId, nodeId }, inkArtifactRefSchema.parse(out.value));
        return c.json(out, out.ok ? 200 : statusForKernelError(out.error.code));
      });
    }
    if (driverKey.startsWith('ownclass.annotation@')) {
      const rawRunId = typeof b['runId'] === 'string' ? b['runId'] : '';
      const rawNodeId = typeof b['nodeId'] === 'string' ? b['nodeId'] : '';
      if (!isValidRunId(rawRunId) || !rawNodeId || !KERNEL_ID_PATTERN.test(rawNodeId)) {
        return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Annotation freeze requires valid runId and nodeId.', retryable: false } }, 400);
      }
      await authorizeLearningRun(auth.actor, rawRunId, 'freeze_artifact');
      const viewRes = await handle.app.kernel.engine.getView(auth.actor, rawRunId);
      if (!viewRes.ok) {
        return c.json(viewRes, statusForKernelError(viewRes.error.code));
      }
      if (!viewRes.value.nodes?.[rawNodeId as keyof typeof viewRes.value.nodes]) {
        return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'nodeId does not belong to run.', retryable: false } }, 400);
      }
      serverDerivedId = deriveScopedAnnotationArtifactId(auth.actor.namespaceId, rawRunId, rawNodeId);
    }

    const out = await handle.app.freezeArtifact(
      auth.actor,
      driverKey,
      b['rawContent'],
      serverDerivedId
    );
    return c.json(out, out.ok ? 200 : statusForKernelError(out.error.code));
  });

  app.post('/api/kernel/runs', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Maintenance in progress.', retryable: true } }, 503);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const b = body.data;
    // No HTTP session role has spec:author_ad_hoc; authored content must use the publish boundary.
    if (isPlainObject(b) && isPlainObject(b['spec']) && b['spec']['kind'] === 'ad_hoc') {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: '临时试卷编写不对门户会话开放。', retryable: false } }, 403);
    }
    if (!isRegisteredKernelStart(b)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid registered startRun payload.', retryable: false } }, 400);
    }
    const startGuardInput = { spec: b.spec, ...(b.hostAnchor ? { hostAnchor: { ...b.hostAnchor } } : {}) };
    if (b.spec.specId.startsWith('v2_frozen_') || assignments.blocksDirectStart(auth.actor.namespaceId, startGuardInput) || courseLearning.blocksDirectStart(auth.actor.namespaceId, startGuardInput) || wrongPractice.blocksDirectStart(startGuardInput)) {
      throw new AssignmentError('UNAUTHORIZED', '请通过作业或课程入口开卷，不能绕过名单与策略。', 403);
    }
    return handle.app.kernel.engine._withWriteLock('__host_start_run__', async () => {
      if (!resolvePortalAndActor(c).ok) return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Session expired.', retryable: false } }, 401);
      const out = await handle.app.kernel.startRun({
        actor: auth.actor,
        operationId: b.operationId,
        spec: b.spec,
        ...(b.policyOverrides !== undefined ? { policyOverrides: b.policyOverrides } : {}),
        ...(b.cohortId !== undefined ? { cohortId: b.cohortId } : {}),
        ...(b.hostAnchor !== undefined ? { hostAnchor: b.hostAnchor } : {}),
      });
      if (out.ok) {
        multiKernel.authorityStore.recordRunOriginErasureSeq({
          runId: out.value.run.runId,
          namespaceId: out.value.run.namespaceId,
          learnerOpaqueId: out.value.run.learnerOpaqueId,
          nowMs: Date.parse(clock.nowIso()) || Date.now(),
        });
      }
      return c.json(out, out.ok ? 200 : statusForKernelError(out.error.code));
    });
  });

  app.post('/api/kernel/runs/:runId/commands', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Maintenance in progress.', retryable: true } }, 503);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const urlRunId = c.req.param('runId');
    if (!isValidRunId(urlRunId)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid runId format.', retryable: false } }, 400);
    }
    const cmd = body.data;
    if (!isKernelCommand(cmd)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid command payload.', retryable: false } }, 400);
    }
    if (cmd.runId !== urlRunId) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'URL runId does not match command.runId.', retryable: false } }, 400);
    }
    return handle.app.kernel.engine._withWriteLock(urlRunId, async () => {
      const anchor = handle.app.kernel.engine.getRunAnchor(urlRunId);
      if (anchor && multiKernel.authorityStore.isRunErased({ namespaceId: anchor.namespaceId, runId: urlRunId,
        learnerOpaqueId: anchor.learnerOpaqueId, originErasureSeq: multiKernel.authorityStore.getRunOriginErasureSeq(urlRunId) ?? 0 })) {
        return c.json({ ok: false, error: { code: 'STATE_NOT_ALLOWED', message: 'This run was erased.', retryable: false } }, 409);
      }
      const frozenSelfReview = cmd.kind === 'record_verdict' && cmd.action === 'assert' && cmd.lane === 'self'
        && (anchor?.specId.startsWith('v2_frozen_') || frozenOrderingReview(anchor) !== undefined)
        && auth.actor.hostMeta?.['role'] === 'student';
      const manualGrade = cmd.kind === 'record_verdict' && cmd.action === 'assert' && cmd.lane === 'manual';
      await authorizeLearningRun(auth.actor, urlRunId, frozenSelfReview ? undefined : cmd.kind, manualGrade);
      if (frozenSelfReview) {
        const boot = await handle.app.kernel.engine.getAuthorizedRunBootstrap(auth.actor, urlRunId);
        if (!boot.ok) return c.json(boot, statusForKernelError(boot.error.code));
        const released = await releasedHistoricalReview(auth.actor, urlRunId, boot.value);
        const { target } = cmd;
        const response = target.scope === 'slot' && target.objectiveId === undefined
          ? released?.outcomes.find(row => row.target.deliveryId === target.deliveryId && row.target.slotId === target.slotId
            && row.target.unitId === target.unitId)
          : undefined;
        if (!response?.public.selfReviewAllowed || (cmd.outcome !== 'correct' && cmd.outcome !== 'incorrect') || cmd.expectedRevision === 'append_only') {
          return c.json({ ok: false, error: 'SELF_REVIEW_NOT_ALLOWED' }, 409);
        }
        const previous = response.related.find(v => v.operationId === cmd.operationId && v.lane === 'self' && v.isSelfAuthored);
        const retry = previous && historicalSelfRevision(previous.grade) === cmd.expectedRevision + 1 && previous.outcome === cmd.outcome;
        if (!retry && (response.public.selfReview?.revision ?? 0) !== cmd.expectedRevision) {
          return c.json({ ok: false, error: 'SELF_REVIEW_REVISION_CONFLICT' }, 409);
        }
        const out = await handle.app.kernel.executeCommand(auth.actor, {
          kind: 'record_verdict', action: 'assert', lane: 'self', runId: cmd.runId, operationId: cmd.operationId, target: response.target,
          expectedRevision: retry ? previous.expectedRevision : response.casRevision,
          outcome: cmd.outcome, score: cmd.outcome === 'correct' ? 1 : 0, grade: `legacy-self:${cmd.expectedRevision + 1}`,
        });
        return c.json(out, out.ok ? 200 : statusForKernelError(out.error.code));
      }
      const db = handle.app.kernel.store.db;
      let writeScratch: (() => void) | undefined;
      if (cmd.kind === 'submit_delivery' && anchor?.namespaceId === auth.actor.namespaceId && anchor.learnerId === auth.actor.principalId) {
        const view = await handle.app.kernel.engine.getView(auth.actor, urlRunId);
        if (!view.ok) return c.json(view, statusForKernelError(view.error.code));
        const node = view.value.nodes?.[cmd.nodeId];
        const prior = node?.attempts?.some(attempt => attempt.deliveries.some(delivery => delivery.operationId === cmd.operationId));
        if (node && !prior) {
          const scope = { namespaceId: auth.actor.namespaceId, runId: urlRunId, nodeId: cmd.nodeId };
          const scratchKey = [scope.namespaceId, anchor.learnerOpaqueId, scope.runId, scope.nodeId, 'scratch'].join('|');
          const draft = multiKernel.annotationStore.getAnnotation(scratchKey);
          writeScratch = () => stageNativeSubmissionScratch(db, scope, cmd, draft);
        }
      }
      if (cmd.kind === 'submit_delivery' && anchor && isHistoricalTimedRun(db, anchor)) {
        const boot = await handle.app.kernel.engine.getAuthorizedRunBootstrap(auth.actor, urlRunId);
        if (!boot.ok) return c.json(boot, statusForKernelError(boot.error.code));
        const alreadyRecorded = handle.app.kernel.engine._hasRecordedOperation(urlRunId, cmd.operationId);
        if (!alreadyRecorded && !allowsHistoricalGraceDelivery(db, auth.actor.namespaceId, boot.value, cmd)) {
          return c.json({ ok: false, error: { code: 'DRAFT_REQUIRED', message: '只能补传截止前保存的答案。', retryable: false } }, 409);
        }
        if (!alreadyRecorded && boot.value.view.deadlinePassed) {
          for (const { payload } of cmd.entries) {
            if (payload.kind !== 'artifact_ref') continue;
            const driver = handle.app.artifactDrivers.get(payload.ref.driverId + '@' + payload.ref.driverVersion);
            if (!(await driver?.renderReadOnly?.(payload.ref))?.ok) {
              return c.json({ ok: false, error: { code: 'DRAFT_REQUIRED', message: '无法核验补传的手写作答。', retryable: false } }, 409);
            }
          }
        }
        const result = await handle.app.submitAndAutoGrade(auth.actor, cmd, writeScratch);
        if (!result.ok) return c.json(result, statusForKernelError(result.error.code));
        const view = anchor.learnerId === auth.actor.principalId
          ? projectHistoricalGraceView(db, auth.actor.namespaceId, { ...boot.value, view: result.value.view })
          : result.value.view;
        return c.json({ ok: true, value: { ...result.value, view } });
      }
      const out =
        cmd.kind === 'submit_delivery'
          ? await handle.app.submitAndAutoGrade(auth.actor, cmd, writeScratch)
          : await handle.app.kernel.executeCommand(auth.actor, cmd);
      return c.json(out, out.ok ? 200 : statusForKernelError(out.error.code));
    });
  });

  app.on(['GET', 'PUT'], '/api/kernel/runs/:runId/answer-drafts/:nodeId/:slotId', async c => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: 'CAPABILITY_UNAVAILABLE' }, 503);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: 'UNAUTHORIZED', message: auth.message }, auth.status);
    const { runId, nodeId, slotId } = c.req.param();
    if (!isValidRunId(runId)) return c.json({ ok: false, error: 'VALIDATION_FAILED' }, 400);
    const writing = c.req.method === 'PUT';
    const body = writing ? await readJsonBounded(c.req.raw) : undefined;
    if (body && !body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
    const actor = auth.actor;
    const handleDraft = async () => {
      const anchor = handle.app.kernel.engine.getRunAnchor(runId);
      if (!anchor || anchor.namespaceId !== actor.namespaceId || anchor.learnerId !== actor.principalId) {
        return c.json({ ok: false, error: 'UNAUTHORIZED' }, 403);
      }
      await authorizeLearningRun(actor, runId, writing ? 'submit_delivery' : undefined);
      const boot = await handle.app.kernel.engine.getAuthorizedRunBootstrap(actor, runId);
      if (!boot.ok) return c.json(boot, statusForKernelError(boot.error.code));
      const node = boot.value.spec.nodes.find(n => n.nodeId === nodeId);
      const slot = node?.slots.find(s => s.slotId === slotId);
      const inkAlias = !slot && node?.slots.some(s => s.slotId + '__ink' === slotId && s.acceptKinds.includes('scalar')
        && s.artifactDriverId === 'ownclass.ink' && s.acceptKinds.includes('artifact_ref'));
      const inkDraft = inkAlias || (slot?.artifactDriverId === 'ownclass.ink'
        && slot.acceptKinds.includes('artifact_ref') && !slot.acceptKinds.includes('scalar'));
      if (!node || (!inkDraft && !slot?.acceptKinds.includes('scalar'))) {
        return c.json({ ok: false, error: 'VALIDATION_FAILED' }, 400);
      }
      const db = handle.app.kernel.store.db;
      const scope = { namespaceId: actor.namespaceId, runId, nodeId, slotId };
      c.header('Cache-Control', 'private, no-store');
      if (multiKernel.getWritableRunOrigin(actor, runId, anchor) === undefined) {
        return c.json({ ok: false, error: 'UNAUTHORIZED' }, 403);
      }
      if (!writing) return c.json({ ok: true, data: readAnswerDraft(db, scope) });
      const savedAt = clock.nowIso();
      const commands = boot.value.view.nodes?.[node.nodeId]?.allowedCommands;
      const deadline = boot.value.view.effectiveDeadline;
      if (db.prepare('SELECT 1 FROM host_learning_attempts WHERE namespace_id=? AND run_id=? AND student_id=? AND submitted_at IS NOT NULL').get(actor.namespaceId, runId, actor.principalId) ||
        boot.value.view.deadlinePassed || (deadline && Date.parse(savedAt) >= Date.parse(deadline)) ||
        !(commands?.includes('submit_delivery') || commands?.includes('amend_delivery'))) {
        return c.json({ ok: false, error: 'DRAFT_LOCKED' }, 409);
      }
      const input = writeKernelAnswerDraftSchema.safeParse(body?.data);
      if (!input.success) return c.json({ ok: false, error: 'VALIDATION_FAILED' }, 400);
      const frozen = inkDraft && parseFrozenKernelInkDraft(input.data.value);
      if (frozen) {
        const bound = boundFrozenDraftInk(db, scope, frozen.artifactId, frozen.revision);
        if (!bound || bound.contentHash !== frozen.contentHash) return c.json({ ok: false, error: 'VALIDATION_FAILED' }, 400);
      } else if (inkDraft && input.data.value !== null && !parseKernelInkDraftString(input.data.value)) {
        return c.json({ ok: false, error: 'VALIDATION_FAILED' }, 400);
      }
      const result = saveAnswerDraft(db, scope, input.data, savedAt);
      return c.json({ ok: result.status === 'saved', data: result.draft }, result.status === 'saved' ? 200 : 409);
    };
    return writing ? handle.app.kernel.engine._withWriteLock(runId, handleDraft) : handleDraft();
  });

  app.on(['GET', 'PUT'], '/api/v3/scratch-drafts/:runId/:nodeId', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: 'CAPABILITY_UNAVAILABLE' }, 503);
    const authentication = resolvePortalAndActor(c);
    if (!authentication.ok) return c.json({ ok: false, error: 'UNAUTHORIZED' }, authentication.status);
    const actor = authentication.actor;
    if (actor.hostMeta?.['role'] !== 'student') return c.json({ ok: false, error: 'UNAUTHORIZED' }, 403);
    const writing = c.req.method === 'PUT';
    const runId = c.req.param('runId');
    const rawNode = c.req.param('nodeId');
    if (!isValidRunId(runId) || !KERNEL_ID_PATTERN.test(rawNode)) return c.json({ ok: false, error: 'VALIDATION_FAILED' }, 400);
    const body = writing ? await readJsonBounded(c.req.raw) : undefined;
    if (body && !body.ok) return c.json({ ok: false, error: 'VALIDATION_FAILED', message: body.message }, body.status);
    return handle.app.kernel.engine._withWriteLock(runId, async () => {
      const anchor = handle.app.kernel.engine.getRunAnchor(runId);
      if (!anchor || anchor.namespaceId !== actor.namespaceId || anchor.learnerId !== actor.principalId) {
        return c.json({ ok: false, error: 'UNAUTHORIZED' }, 403);
      }
      await authorizeLearningRun(actor, runId, writing ? 'submit_delivery' : undefined);
      const view = await handle.app.kernel.engine.getView(actor, runId);
      if (!view.ok) return c.json(view, statusForKernelError(view.error.code));
      const nodeId = rawNode as NodeId;
      const node = view.value.nodes?.[nodeId];
      if (!node) return c.json({ ok: false, error: 'NOT_FOUND' }, 404);
      const originErasureSeq = multiKernel.getWritableRunOrigin(actor, runId, anchor);
      if (originErasureSeq === undefined) return c.json({ ok: false, error: 'NOT_FOUND' }, 404);
      const scopeKey = [actor.namespaceId, anchor.learnerOpaqueId, runId, nodeId, 'scratch'].join('|');
      const store = multiKernel.annotationStore;
      c.header('Cache-Control', 'private, no-store');
      if (!writing) {
        const draft = store.getAnnotation(scopeKey);
        return c.json({ ok: true, value: draft ? { revision: draft.revision, document: noteDocSchema.parse(draft.draft) }
          : { revision: 0, document: null } });
      }
      const nowMs = Date.parse(clock.nowIso());
      const deadline = view.value.effectiveDeadline;
      if (view.value.deadlinePassed || (deadline && nowMs >= Date.parse(deadline))
        || !(node.allowedCommands.includes('submit_delivery') || node.allowedCommands.includes('amend_delivery'))
        || handle.app.kernel.store.db.prepare('SELECT 1 FROM host_learning_attempts WHERE namespace_id=? AND run_id=? AND submitted_at IS NOT NULL').get(actor.namespaceId, runId)) {
        return c.json({ ok: false, error: 'DRAFT_LOCKED' }, 409);
      }
      const write = writeKernelScratchDraftSchema.safeParse(body?.data);
      if (!write.success) return c.json({ ok: false, error: 'VALIDATION_FAILED' }, 400);
      const result = store.saveAnnotation({
        scopeKey, namespaceId: actor.namespaceId, learnerOpaqueId: anchor.learnerOpaqueId, runId, nodeId,
        originErasureSeq,
        expectedRevision: write.data.expectedRevision, mutationId: write.data.mutationId, payloadSchemaVersion: 1,
        draft: write.data.document, nowMs,
      });
      return c.json({ ok: result.status === 'saved', value: result }, result.status === 'saved' ? 200 : 409);
    });
  });

  app.get('/api/kernel/runs/:runId/view', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Maintenance in progress.', retryable: true } }, 503);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    const rawRunId = c.req.param('runId');
    if (!isValidRunId(rawRunId)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid runId format.', retryable: false } }, 400);
    }
    c.header('Cache-Control', 'private, no-store');
    const tombstone = getRunTombstone(auth.actor, rawRunId);
    if (tombstone) return c.json({ ok: false, error: { code: 'STATE_NOT_ALLOWED', message: 'This run was erased.', retryable: false }, tombstone }, 404);
    await authorizeLearningRun(auth.actor, rawRunId);
    const out = await readHistoricalGraceView(handle, handle.app.kernel.store.db, auth.actor, rawRunId);
    return c.json(out, out.ok ? 200 : statusForKernelError(out.error.code));
  });

  app.get('/api/kernel/runs/:runId/bootstrap', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Maintenance in progress.', retryable: true } }, 503);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    const rawRunId = c.req.param('runId');
    if (!isValidRunId(rawRunId)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid runId format.', retryable: false } }, 400);
    }
    c.header('Cache-Control', 'private, no-store');
    const tombstone = getRunTombstone(auth.actor, rawRunId);
    if (tombstone) return c.json({ ok: false, error: { code: 'STATE_NOT_ALLOWED', message: 'This run was erased.', retryable: false }, tombstone }, 404);
    await authorizeLearningRun(auth.actor, rawRunId);
    // Kernel v2.8 M-2 FIX: O(1) targeted authorized bootstrap (zero exportPersistenceSnapshot calls!)
    const bootRes = await handle.app.kernel.engine.getAuthorizedRunBootstrap(auth.actor, rawRunId);
    if (!bootRes.ok) {
      return c.json(bootRes, statusForKernelError(bootRes.error.code));
    }
    const { spec, publicItems: rawPublicItems } = bootRes.value;
    const anchor = handle.app.kernel.engine.getRunAnchor(rawRunId);
    const db = handle.app.kernel.store.db;
    const view = anchor && anchor.learnerId === auth.actor.principalId && isHistoricalTimedRun(db, anchor)
      ? projectHistoricalGraceView(db, auth.actor.namespaceId, bootRes.value)
      : bootRes.value.view;
    const review = await releasedHistoricalReview(auth.actor, rawRunId, bootRes.value);
    const originErasureSeq = multiKernel.authorityStore.getRunOriginErasureSeq(rawRunId) ?? 0;
    if (!anchor || handle.app.kernel.engine.getRunAnchor(rawRunId) !== anchor
      || multiKernel.authorityStore.isRunErased({ namespaceId: anchor.namespaceId, runId: rawRunId,
        learnerOpaqueId: anchor.learnerOpaqueId, originErasureSeq })) {
      return c.json({ ok: false, error: { code: 'STATE_NOT_ALLOWED', message: 'This run was erased.', retryable: false } }, 404);
    }

    // Return minimal public Spec DTO (no evaluatorDriverId, activationCondition, customPlugin.params, or ownerPrincipalId)
    const publicSpec = {
      specId: spec.specId,
      version: spec.version,
      nodes: spec.nodes.map((n) => ({
        nodeId: n.nodeId,
        materialRefs: n.materialRefs,
        slots: n.slots.map((s) => ({
          slotId: s.slotId,
          ...(s.itemRef !== undefined ? { itemRef: s.itemRef } : {}),
          acceptKinds: s.acceptKinds,
          ...(s.artifactDriverId !== undefined ? { artifactDriverId: s.artifactDriverId } : {}),
        })),
      })),
    };

    const publicItems: Omit<PublicContentItem, 'ownerPrincipalId' | 'restrictedAssetKeys'>[] = rawPublicItems.map(ci => {
      const ordering = ci.kind === 'ownclass.question.ordering'
        ? questionPublicSchema.safeParse(ci.publicPayload) : undefined;
      return {
        schemaVersion: ci.schemaVersion,
        namespaceId: ci.namespaceId,
        itemId: ci.itemId,
        version: ci.version,
        kind: ci.kind,
        visibility: ci.visibility,
        publicPayload: ordering?.success ? effectiveOrderingQuestion(ordering.data, anchor) : ci.publicPayload,
        createdAt: ci.createdAt,
      };
    });

    return c.json({
      ok: true,
      value: {
        runId: rawRunId,
        namespaceId: auth.actor.namespaceId,
        principalId: auth.actor.principalId,
        learnerOpaqueId: anchor.learnerOpaqueId,
        originErasureSeq,
        spec: publicSpec,
        publicItems,
        initialView: view,
        ...(anchor?.frozenPolicies.timing.mode === 'hard_deadline' && anchor.frozenPolicies.timing.fixedDeadlineAt ? {
          historicalDeadline: { at: anchor.frozenPolicies.timing.fixedDeadlineAt, graceSeconds: anchor.frozenPolicies.timing.gracePeriodSeconds ?? 0 },
        } : {}),
        ...(review ? { historicalReview: review.publicFeedback,
          ...(Object.keys(review.orderingReferences).length ? { orderingReferences: review.orderingReferences } : {}),
        } : {}),
      },
    });
  });

  app.get('/api/kernel/artifacts/:driverId/:artifactId/:revision', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Maintenance in progress.', retryable: true } }, 503);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);

    const rawRunId = c.req.query('runId') ?? '';
    const rawNodeId = c.req.query('nodeId') ?? '';
    const driverId = c.req.param('driverId');
    const rawArtifactId = c.req.param('artifactId');
    const rawRev = c.req.param('revision');
    const isLatestReq = rawRev === 'latest';
    const parsedRev = isLatestReq ? 0 : Number(rawRev);

    if (!isValidRunId(rawRunId) || (!isLatestReq && (!Number.isInteger(parsedRev) || parsedRev < 1))) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid runId or revision.', retryable: false } }, 400);
    }

    await authorizeLearningRun(auth.actor, rawRunId);
    const viewRes = await handle.app.kernel.engine.getView(auth.actor, rawRunId);
    if (!viewRes.ok) {
      return c.json(viewRes, statusForKernelError(viewRes.error.code));
    }

    let driver;
    for (const d of handle.app.artifactDrivers.values()) {
      if (d.driverId === driverId) {
        driver = d;
        break;
      }
    }
    if (!driver) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: `ArtifactDriver "${driverId}" not registered.`, retryable: false } }, 404);
    }

    // H-1 & H-2 FIX: For ownclass.annotation, derive exact server-side SHA-256 artifactId from (namespaceId, runId, nodeId)
    if (driverId === 'ownclass.annotation') {
      if (!rawNodeId || !KERNEL_ID_PATTERN.test(rawNodeId) || !viewRes.value.nodes?.[rawNodeId as keyof typeof viewRes.value.nodes]) {
        return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Annotation read requires valid nodeId belonging to run.', retryable: false } }, 400);
      }
      const derivedId = deriveScopedAnnotationArtifactId(auth.actor.namespaceId, rawRunId, rawNodeId);
      // If caller passed a specific artifactId (other than 'by-node'), it MUST match the derived ID!
      if (rawArtifactId !== 'by-node' && rawArtifactId !== derivedId) {
        return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Artifact does not belong to authorized run/node.', retryable: false } }, 403);
      }
      const revToRead = isLatestReq
        ? (driver instanceof AnnotationArtifactDriver ? driver.getLatestRevision(derivedId) : 1)
        : parsedRev;
      if (revToRead < 1) {
        return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'No annotation revision exists yet.', retryable: false } }, 404);
      }
      const rendered = await driver.renderReadOnly({
        schemaVersion: 1,
        artifactId: derivedId,
        revision: revToRead,
        driverId: driver.driverId,
        driverVersion: driver.version,
        contentHash: 'sha256:jcs-v1:derived',
        mimeType: 'application/vnd.ownclass.annotation+json',
      });
      return c.json(rendered, rendered.ok ? 200 : statusForKernelError(rendered.error.code));
    }

    // Submitted evidence is visible through the projected run. Draft ink is also visible to its owner.
    if (!isValidArtifactId(rawArtifactId) || isLatestReq) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid artifactId or revision.', retryable: false } }, 400);
    }
    const db = handle.app.kernel.store.db;
    const matchesArtifact = (ref: ArtifactRef) => ref.driverId === driverId && ref.artifactId === rawArtifactId && ref.revision === parsedRev;
    let foundRef: ArtifactRef | undefined;
    if (driverId === 'ownclass.ink' && rawNodeId) {
      const anchor = handle.app.kernel.engine.getRunAnchor(rawRunId);
      if (anchor && anchor.learnerId === auth.actor.principalId && multiKernel.getWritableRunOrigin(auth.actor, rawRunId, anchor) !== undefined) {
        foundRef = boundFrozenDraftInk(db, { namespaceId: auth.actor.namespaceId, runId: rawRunId, nodeId: rawNodeId }, rawArtifactId, parsedRev);
      }
    }
    for (const [nodeId, nv] of Object.entries(viewRes.value.nodes ?? {})) {
      if (rawNodeId && rawNodeId !== nodeId) continue;
      for (const att of nv.attempts ?? []) {
        for (const del of att.deliveries) {
          if (driverId === 'ownclass.ink') {
            foundRef ??= submittedInkRefs(db, { namespaceId: auth.actor.namespaceId, runId: rawRunId, nodeId }, del).find(matchesArtifact);
          } else {
            for (const entry of del.entries) {
              const p = entry.payload.kind === 'reuse_delivery' ? entry.payload.frozenPayload : entry.payload;
              if (p?.kind === 'artifact_ref' && matchesArtifact(p.ref)) foundRef ??= p.ref;
            }
          }
        }
      }
    }
    if (!foundRef) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Artifact not bound to authorized run.', retryable: false } }, 403);
    }
    const rendered = await driver.renderReadOnly(foundRef);
    c.header('Cache-Control', 'private, no-store');
    if (rendered.ok && driver instanceof InkArtifactDriver && c.req.query('format') === 'png') {
      const verified = z.object({ pngSha256: z.string().regex(/^[0-9a-f]{64}$/) }).safeParse(rendered.value.representation);
      const png = verified.success ? driver.readSnapshot(foundRef, verified.data.pngSha256) : null;
      return png ? c.body(new Uint8Array(png), 200, { 'Content-Type': 'image/png' })
        : c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Verified ink PNG is missing.', retryable: false } }, 404);
    }
    return c.json(rendered, rendered.ok ? 200 : statusForKernelError(rendered.error.code));
  });

  app.post('/api/kernel/telemetry', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Maintenance in progress.', retryable: true } }, 503);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok) return c.json({ ok: false, error: { code: auth.status === 401 ? 'UNAUTHORIZED' : 'VALIDATION_FAILED', message: auth.message, retryable: false } }, auth.status);
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const input = body.data;
    if (!isKernelTelemetryBody(input)) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid telemetry events.', retryable: false } }, 400);
    }
    const nodesByRun = new Map<RunId, ReadonlySet<string>>();
    for (const runId of new Set(input.events.map(event => event.runId))) {
      await authorizeLearningRun(auth.actor, runId);
      const bootstrap = await handle.app.kernel.engine.getAuthorizedRunBootstrap(auth.actor, runId);
      if (!bootstrap.ok) return c.json(bootstrap, statusForKernelError(bootstrap.error.code));
      nodesByRun.set(runId, new Set(bootstrap.value.spec.nodes.map(node => node.nodeId)));
    }
    if (input.events.some(event => event.nodeId !== undefined && !nodesByRun.get(event.runId)?.has(event.nodeId))) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Telemetry node does not belong to the run.', retryable: false } }, 400);
    }
    const out = await handle.app.kernel.recordTelemetry(auth.actor, input.events);
    return c.json(out, out.ok ? 200 : statusForKernelError(out.error.code));
  });

  app.get('/api/wrong-book', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Maintenance in progress.', retryable: true } }, 503);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok || auth.actor.hostMeta?.['role'] !== 'teacher') {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Teacher session required.', retryable: false } }, 401);
    }
    // C-2 FIX: Strict per-namespace projector isolation
    let projector = wrongBookByNamespace.get(auth.actor.namespaceId);
    if (!projector) {
      projector = new OutboxWrongBookProjector();
      wrongBookByNamespace.set(auth.actor.namespaceId, projector);
    }
    await projector.sync(handle.app, auth.actor, {
      lookupAuthorityErasureSeq: (_ns, _opq, runId) => (runId ? multiKernel.authorityStore.getRunOriginErasureSeq(runId) ?? 0 : 0),
    });
    return c.json({ ok: true, value: projector.listWrongEntries() });
  });

  app.post('/api/admin/backup', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: { code: 'CONCURRENCY_CONFLICT', message: 'Maintenance already in progress.', retryable: true } }, 409);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok || !isSystemAdmin(auth.actor)) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'System administrator privileges required.', retryable: false } }, 403);
    }
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const name = String(body.data['filename'] ?? 'backup.db');
    const target = resolveSafeBackupTarget(name, false);
    if (!target) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid backup filename or path.', retryable: false } }, 400);
    }
    try {
      await withMaintenance(() => {
        handle.backupToFile(target);
        multiKernel.backupCompanionStores(name);
      });
      return c.json({ ok: true, value: { filename: name } });
    } catch {
      return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Backup failed.', retryable: true } }, 500);
    }
  });

  app.post('/api/admin/restore', async (c) => {
    if (isMaintenanceBusy()) return c.json({ ok: false, error: { code: 'CONCURRENCY_CONFLICT', message: 'Another restore is already in progress.', retryable: true } }, 409);
    const auth = resolvePortalAndActor(c);
    if (!auth.ok || !isSystemAdmin(auth.actor)) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'System administrator privileges required.', retryable: false } }, 403);
    }
    const body = await readJsonBounded(c.req.raw);
    if (!body.ok) return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: body.message, retryable: false } }, body.status);
    const name = String(body.data['filename'] ?? '');
    const target = resolveSafeBackupTarget(name, true);
    if (!target) {
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Invalid or missing backup file.', retryable: false } }, 400);
    }
    try {
      const authRes = await withMaintenance(() => backupService.restoreDatabaseSnapshot(name, target));
      return c.json({ ok: true, value: { openGeneration: handle.openGeneration, restoreIncarnation: authRes.newIncarnation, replayedErasureCount: authRes.replayedErasureCount } });
    } catch {
      if (multiKernel.recoveryCoordinator.isWritesPaused()) return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Restore rollback failed; instance remains paused.', retryable: false } }, 503);
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Restore failed and rolled back cleanly.', retryable: false } }, 400);
    }
  });

  // Both authority connections share this instance's SQLite memory database.
  const authorityPath = resolvedDatabasePath === ':memory:'
    ? `file:ownclass-authority-${crypto.randomUUID()}?mode=memory&cache=shared`
    : authorityStorePathForDatabase(resolvedDatabasePath, databaseConnection);
  const memoDurability = (() => {
    try {
      return new HostMemoDurabilityStore(authorityPath);
    } catch (error) {
      handle.close();
      throw error;
    }
  })();

  function reinitializeHostAfterRestore(): void {
    sessionStore.ensureSchema();
    ensureOuterSchema(handle.app.kernel.store.db);
    ensureStageCSchema(handle.app.kernel.store.db);
    memoDurability.reconcileBusinessDb(handle.app.kernel.store.db, false);
    ensureAdvancedSchema(handle.app.kernel.store.db);
    courseLearning.ensureSchema();
    imports.ensureSchema();
    wrongBookByNamespace.clear();
  }

  const blobErasure = new HostBlobErasure(
    handle,
    options.blobDir,
    memoDurability,
    () => multiKernel.authorityStore,
  );
  const multiKernel: MultiKernelHostBundle = (() => {
    try {
      return mountMultiKernelHostRoutes({
        app,
        handle,
        databasePath: resolvedDatabasePath,
        authorityPath,
        backupDir: options.backupDir,
        clock,
        isSystemAdmin,
        authorizeLearningRead,
        authorizeLearningWrite: (actor, runId) => authorizeLearningRun(actor, runId, 'submit_delivery'),
        resolvePortalAndActor,
        readJsonBounded,
        onAuthorityErasure: () => wrongBookByNamespace.clear(),
        onBeforeAuthorityErasure: record => { blobErasure.eraseLive(record); },
        onKernelStoreReopened: reinitializeHostAfterRestore,
      });
    } catch (error) {
      memoDurability.close();
      handle.close();
      throw error;
    }
  })();

  ensureStageCSchema(handle.app.kernel.store.db);
  memoDurability.reconcileBusinessDb(handle.app.kernel.store.db, true);
  pruneHostMemoMedia(handle.app.kernel.store.db, options.blobDir);
  const memoMedia = new MemoMediaService({
    getDb: () => handle.app.kernel.store.db,
    blobDir: options.blobDir,
    clock,
    memoDurability,
    latestErasureSeq: () => multiKernel.authorityStore.getLatestErasureSeq(),
    ensureActorBinding: actor => { multiKernel.resolveActorOpaqueId(actor); },
  });
  const assignments = new AssignmentService(() => handle.app.kernel.store.db, handle, clock, run => {
    multiKernel.authorityStore.recordRunOriginErasureSeq({ ...run, nowMs: Date.parse(clock.nowIso()) });
  });
  mountAssignmentRoutes({
    app, service: assignments, readJsonBounded,
    resolveActor: (c, portal) => resolveActorFromCookies({ cookieHeader: c.req.header('cookie'), portal, sessions: sessionStoreProxy, nowIso: clock.nowIso() }),
  });

  mountOuterBusinessRoutes({
    app,
    getDb: () => handle.app.kernel.store.db,
    handle,
    sessionStore,
    clock,
    memoDurability,
    latestErasureSeq: () => multiKernel.authorityStore.getLatestErasureSeq(),
    ensureActorBinding: (actor) => {
      multiKernel.resolveActorOpaqueId(actor);
    },
    isMaintenanceBusy,
    statusForKernelError,
    resolvePortalAndActor,
    readJsonBounded,
  });

  mountOriginalPortalShellRoutes({
    app,
    getDb: () => handle.app.kernel.store.db,
    sessionStore,
    clock,
    adminPrincipalIds: adminSet,
    isAdminPrincipal,
    readJsonBounded,
  });

  const media = new HostMediaService(options.blobDir);
  const imports = new ContentImportService(() => handle.app.kernel.store.db, handle, clock);
  mountTeacherPortalRoutes({
    imports,
    media,
    courseLearning: () => courseLearning,
    ...(options.sharedDir === undefined ? {} : { sharedDir: options.sharedDir }),
    app,
    getDb: () => handle.app.kernel.store.db,
    handle,
    sessionStore,
    clock,
    readJsonBounded,
  });

  async function releasedHistoricalReview(
    actor: ActorContext,
    runId: RunId,
    boot: Parameters<typeof readReleasedHistoricalReview>[3],
  ) {
    if (actor.hostMeta?.['role'] !== 'student' || boot.view.summary === undefined) return;
    const nativeOrdering = frozenOrderingReview(handle.app.kernel.engine.getRunAnchor(runId)) === true
      && boot.publicItems.some(item => item.kind === 'ownclass.question.ordering');
    if (!boot.spec.specId.startsWith('v2_frozen_') && !nativeOrdering) return;
    const submitted = handle.app.kernel.store.db.prepare(
      'SELECT 1 FROM host_learning_attempts WHERE namespace_id=? AND run_id=? AND student_id=? AND submitted_at IS NOT NULL',
    ).get(actor.namespaceId, runId, actor.principalId);
    if (submitted) return readReleasedHistoricalReview(handle, actor, runId, boot);
  }

  async function authorizeLearningRun(actor: ActorContext, runId: string, commandKind?: string, manualGrade = false) {
    await assignments.authorizeRun(actor, runId, commandKind);
    await courseLearning.authorizeRun(actor, runId, commandKind, manualGrade);
    await wrongPractice.authorizeRun(actor, runId, commandKind);
  }
  async function authorizeLearningRead(actor: ActorContext, runId: string): Promise<boolean> {
    try { await authorizeLearningRun(actor, runId); return true; }
    catch (error) {
      if ((error instanceof AssignmentError || error instanceof CourseLearningError) && (error.status === 403 || error.status === 404)) return false;
      throw error;
    }
  }
  function getRunTombstone(actor: ActorContext, runId: RunId) {
    const opaqueId = handle.app.kernel.engine.getPrincipalOpaqueId(actor.namespaceId, actor.principalId);
    return opaqueId ? multiKernel.authorityStore.getRunTombstone(actor.namespaceId, runId, opaqueId) : undefined;
  }
  const memos = new HostMemoService({
    getDb: () => handle.app.kernel.store.db,
    handle,
    clock,
    memoDurability,
    latestErasureSeq: () => multiKernel.authorityStore.getLatestErasureSeq(),
    currentIncarnation: () => multiKernel.authorityStore.getCurrentIncarnation(),
    ensureActorBinding: actor => { multiKernel.resolveActorOpaqueId(actor); },
    authorizeLearningRead,
    courseLearning: () => courseLearning,
  });
  mountMemoMediaRoutes({ app, service: memoMedia, memos, sessionStore, clock, isMaintenanceBusy });
  const formalAiTasks = new FormalAiTaskService({
    getDb: () => handle.app.kernel.store.db, handle, clock,
    cognitiveStore: multiKernel.cognitiveStore, authorityStore: multiKernel.authorityStore,
    resolveActorOpaqueId: multiKernel.resolveActorOpaqueId, authorizeLearningRead,
    wakeWorker: () => aiWorker?.wake(),
  });
  const courseLearning = mountStudentPortalRoutes({
    authorizeLearningRead,
    memos,
    app,
    getDb: () => handle.app.kernel.store.db,
    handle,
    sessionStore,
    clock,
    readJsonBounded,
    cognitiveStore: multiKernel.cognitiveStore,
    authorityStore: multiKernel.authorityStore,
    memoDurability,
    pruneMemoMedia: () => { pruneHostMemoMedia(handle.app.kernel.store.db, options.blobDir); },
    resolveActorOpaqueId: multiKernel.resolveActorOpaqueId,
    formalAiTasks,
  });

  mountAdvancedPortalRoutes({
    ...(options.sharedDir === undefined ? {} : { sharedDir: options.sharedDir }),
    app,
    getDb: () => handle.app.kernel.store.db,
    handle,
    sessionStore,
    clock,
    blobDir: options.blobDir,
    adminPrincipalIds: adminSet,
    readJsonBounded,
    cognitiveStore: multiKernel.cognitiveStore,
    authorityStore: multiKernel.authorityStore,
    resolveActorOpaqueId: multiKernel.resolveActorOpaqueId,
    wakeAiWorker: () => aiWorker?.wake(),
  });

  const reports = new ReportService({
    getDb: () => handle.app.kernel.store.db,
    cognitiveStore: multiKernel.cognitiveStore, authorityStore: multiKernel.authorityStore,
    clock, resolveActorOpaqueId: multiKernel.resolveActorOpaqueId,
  });
  mountReportRoutes({ app, reports, sessionStore, clock });
  const wrongPractice = new WrongPracticeService({
    getDb: () => handle.app.kernel.store.db, handle, clock, authorizeLearningRead,
    latestErasureSeq: () => multiKernel.authorityStore.getLatestErasureSeq(),
    currentIncarnation: () => multiKernel.authorityStore.getCurrentIncarnation(),
    recordOrigin: run => multiKernel.authorityStore.recordRunOriginErasureSeq({ ...run, nowMs: Date.parse(clock.nowIso()) }),
  });
  mountWrongPracticeRoutes({ app, service: wrongPractice, readJsonBounded,
    resolveActor: c => resolveActorFromCookies({ cookieHeader: c.req.header('cookie'), portal: 'student', sessions: sessionStoreProxy, nowIso: clock.nowIso() }),
  });
  aiWorker = new AiTaskWorker({ getDb: () => handle.app.kernel.store.db, cognitiveStore: multiKernel.cognitiveStore,
    formal: formalAiTasks, clock, isMaintenanceBusy });
  const attemptReviews = new AttemptReviewService({
    getDb: () => handle.app.kernel.store.db, handle, clock,
    cognitiveStore: multiKernel.cognitiveStore, authorityStore: multiKernel.authorityStore,
    resolveActorOpaqueId: multiKernel.resolveActorOpaqueId, authorizeLearningRead,
    secret: getSecretMaterialForBackup,
  });
  mountAttemptReviewRoutes({ app, attemptReviews, sessionStore, clock, readJsonBounded });
  mountHostMediaRoutes({ app, media, sessionStore, clock });
  mountMcpRoutes({
    app, getDb: () => handle.app.kernel.store.db, handle, reports, formalAiTasks, attemptReviews, wrongPractice, memos, memoMedia, media,
    imports, assignments, clock, blobDir: options.blobDir,
    authorizeLearningRead, isMaintenanceBusy,
  });

  const backupService = new HostBackupService({
    handle, multiKernel, blobErasure, backupDir: options.backupDir, blobDir: options.blobDir,
    sharedDir: options.sharedDir ?? path.join(path.dirname(path.resolve(resolvedDatabasePath)), 'shared'),
    nowIso: () => clock.nowIso(), secret: getSecretMaterialForBackup,
  });
  mountHostBackupRoutes({
    app, service: backupService, getDb: () => handle.app.kernel.store.db,
    resolveActor: c => resolveActorFromCookies({ cookieHeader: c.req.header('cookie'), portal: 'teacher', sessions: sessionStoreProxy, nowIso: clock.nowIso() }),
    isOperator: isSystemAdmin, withMaintenance, isMaintenanceBusy, secret: getSecretMaterialForBackup,
  });

  mountSpecDocumentRoutes(app);
  if (options.webRoot) mountProductionWeb(app, options.webRoot);
  try {
    if (!multiKernel.recoveryCoordinator.isWritesPaused()) multiKernel.replayAcceptedErasures();
  } catch (error) {
    multiKernel.close();
    memoDurability.close();
    handle.close();
    throw error;
  }

  return {
    app,
    handle,
    sessionStore,
    authorityStore: multiKernel.authorityStore,
    annotationStore: multiKernel.annotationStore,
    cognitiveStore: multiKernel.cognitiveStore,
    recoveryCoordinator: multiKernel.recoveryCoordinator,
    async startAutomaticBackups() {
      if (backupTimer) return;
      const takeBackup = async () => {
        try { await withMaintenance(() => backupService.snapshot()); }
        catch (error) {
          const parsed = z.object({ code: z.string() }).safeParse(error);
          const storageUnavailable = parsed.success && ['ENOSPC', 'EDQUOT', 'EACCES', 'EPERM', 'EBUSY', 'BACKUP_TOO_LARGE'].includes(parsed.data.code);
          if (!storageUnavailable || multiKernel.recoveryCoordinator.isWritesPaused()) throw error;
          process.stderr.write('Automatic backup failed; inspect storage and take an operator backup.\n');
        }
      };
      await takeBackup();
      backupTimer = setInterval(() => {
        void takeBackup().catch(() => process.stderr.write('Automatic backup failed; inspect storage and recovery state.\n'));
      }, 24 * 60 * 60 * 1000);
      backupTimer.unref();
    },
    close() {
      aiWorker?.close();
      if (backupTimer) clearInterval(backupTimer);
      memoDurability.close();
      multiKernel.close();
      handle.close();
    },
  };
}
