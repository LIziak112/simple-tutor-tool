import crypto from 'node:crypto';
import path from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import { KERNEL_ID_PATTERN, type ActorContext, type Clock } from '@learning-kernel/core';
import { sqliteFilePath, WriteQueueBusyError } from '@learning-kernel/runtime';
import { SqliteAuthorityStore } from '@ownclass/authority-store';
import {
  resolveActorFromCookies,
  RestartableOwnClassKernel,
  type OwnClassRole,
} from '@ownclass/plugins';
import { ensureAdvancedSchema, mountAdvancedPortalRoutes } from './advanced-portal-routes.js';
import { AiTaskWorker } from './ai-task-worker.js';
import { AssignmentError, AssignmentService, mountAssignmentRoutes } from './assignment-service.js';
import { AttemptReviewService, mountAttemptReviewRoutes } from './attempt-review-service.js';
import { mountCognitiveAnnotationRoutes } from './cognitive-annotation-routes.js';
import { CourseLearningError } from './course-learning-service.js';
import { FormalAiTaskService } from './formal-ai-task-service.js';
import { BackupError, HostBackupService } from './host-backup-service.js';
import { mountHostBackupRoutes } from './host-backup-routes.js';
import { HostBlobErasure } from './host-blob-erasure.js';
import { getSecretMaterialForBackup } from './host-crypto-primitives.js';
import { HostMediaService, mountHostMediaRoutes } from './host-media-service.js';
import { HostMemoService } from './host-memo-service.js';
import { HostMemoDurabilityStore } from './host-memo-store.js';
import { ensureRubricReviewsSchema } from './host-rubric-reviews.js';
import { ensureOuterSchema, ensureStageCSchema, registerInitializedSqliteTables } from './host-stagec-kv.js';
import {
  applyGatewayResponseHeaders,
  checkCsrfRequest,
  getOrInitRequestTrace,
  isHttpsRequest,
  readJsonBounded,
  writeStructuredServerErrorLog,
} from './http-boundary.js';
import { mountKernelRuntimeRoutes } from './kernel-runtime-routes.js';
import { ensureLectureEventSchema } from './lecture-event-routes.js';
import { extractSocketRemoteAddress, isTrustedProxyPeer } from './login-rate-limit.js';
import { mountMcpRoutes } from './mcp-routes.js';
import { mountMemoMediaRoutes } from './memo-media-routes.js';
import { MemoMediaService, pruneHostMemoMedia } from './memo-media-service.js';
import {
  authorityStorePathForDatabase,
  createMultiKernelCoordinator,
  type MultiKernelHostBundle,
} from './multikernel-coordinator.js';
import { mountOriginalPortalShellRoutes } from './portal-compat-routes.js';
import { mountProductionWeb } from './production-web.js';
import { ReportService, mountReportRoutes } from './report-service.js';
import { ContentImportService } from './shared-content-service.js';
import { mountSpecDocumentRoutes } from './spec-documents.js';
import { SqliteSessionStore } from './sqlite-session-store.js';
import { mountStudentPortalRoutes } from './student-portal-routes.js';
import { mountTeacherPortalRoutes } from './teacher-portal-routes.js';
import { WrongPracticeService, mountWrongPracticeRoutes } from './wrong-practice-service.js';

type CreateV3ServerOptions = {
  readonly databasePath?: string;
  readonly dbPath?: string;
  readonly blobDir: string;
  readonly backupDir: string;
  readonly sharedDir?: string;
  readonly webRoot?: string;
  readonly clock?: Clock;
  readonly adminPrincipalIds?: readonly string[];
};

export function createOwnClassV3Server(options: CreateV3ServerOptions) {
  const rawClock = options.clock;
  const clock: Clock = rawClock
    ? {
        nowIso: () => rawClock.nowIso(),
        monotonicMs:
          typeof rawClock.monotonicMs === 'function'
            ? () => rawClock.monotonicMs()
            : () => {
                const parsed = Date.parse(rawClock.nowIso());
                return Number.isFinite(parsed) ? parsed : Date.now();
              },
      }
    : { nowIso: () => new Date().toISOString(), monotonicMs: () => Date.now() };

  const databaseConnection = options.databasePath ?? options.dbPath ?? ':memory:';
  const resolvedDatabasePath = sqliteFilePath(databaseConnection);
  const storageRoots = [
    options.backupDir,
    options.blobDir,
    options.sharedDir ?? path.join(path.dirname(path.resolve(resolvedDatabasePath)), 'shared'),
  ];
  const normalizedPath = (value: string) =>
    process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  const roots = storageRoots.map(normalizedPath);
  if (roots.some((root, i) => roots.some((other, j) => i !== j && (root === other || root.startsWith(other + path.sep))))) {
    throw new Error('Managed backup and attachment roots must not overlap.');
  }
  if (resolvedDatabasePath !== ':memory:') {
    const database = normalizedPath(resolvedDatabasePath);
    const stem = path.basename(database, path.extname(database));
    const databases = [
      database,
      ...['authority', 'annotation', 'cognitive'].map((kind) => path.join(path.dirname(database), `${stem}.${kind}.db`)),
    ];
    if (databases.some((file) => roots.some((root) => file === root || file.startsWith(root + path.sep)))) {
      throw new Error('Live databases must remain outside managed backup and attachment roots.');
    }
  }
  const adminSet = new Set(options.adminPrincipalIds ?? []);

  let handle!: RestartableOwnClassKernel;
  let sessionStore!: SqliteSessionStore;
  const sessionStoreProxy = {
    findByToken: (token: string) => sessionStore.findByToken(token, clock.nowIso()),
  };

  handle = new RestartableOwnClassKernel({ databasePath: databaseConnection, blobDir: options.blobDir, clock, sessionStore: sessionStoreProxy });
  sessionStore = new SqliteSessionStore(() => handle.app.kernel.store.db);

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
      if (activeRequests > 0) {
        await new Promise<void>((resolve, reject) => {
          const finish = () => {
            clearTimeout(timer);
            drained.delete(finish);
            resolve();
          };
          const timer = setTimeout(() => {
            drained.delete(finish);
            reject(new BackupError('BACKUP_RESTORE_FAILED', '仍有请求执行中，本次备份未开始。', 409));
          }, 10_000);
          drained.add(finish);
        });
      }
      return await fn();
    } finally {
      maintenanceBusy = multiKernel.recoveryCoordinator.isWritesPaused();
      aiWorker?.wake();
    }
  };

  const app = new Hono();

  const finalizeGatewayResponse = (
    c: { readonly req: { readonly raw: Request }; readonly env?: unknown },
    res: Response,
  ): Response => {
    const trace = getOrInitRequestTrace(c.req.raw, () => clock.monotonicMs());
    const trustedPeer = isTrustedProxyPeer(extractSocketRemoteAddress(c));
    return applyGatewayResponseHeaders(res, {
      requestId: trace.requestId,
      isHttps: isHttpsRequest(c.req.raw, trustedPeer),
    });
  };

  app.use('*', async (c, next) => {
    const trace = getOrInitRequestTrace(c.req.raw, () => clock.monotonicMs());
    c.header('x-request-id', trace.requestId);
    const trustedPeer = isTrustedProxyPeer(extractSocketRemoteAddress(c));
    const csrf = checkCsrfRequest(c.req.raw, { trustedProxyPeer: trustedPeer });
    if (!csrf.allowed) {
      const denied =
        csrf.kind === 'mcp'
          ? c.json({ error: csrf.message }, 403)
          : c.json({ ok: false, error: 'FORBIDDEN', message: csrf.message }, 403);
      return finalizeGatewayResponse(c, denied);
    }
    await next();
    c.res = finalizeGatewayResponse(c, c.res);
  });

  app.onError((error, c) => {
    const trace = getOrInitRequestTrace(c.req.raw, () => clock.monotonicMs());
    if (error instanceof AssignmentError || error instanceof CourseLearningError) {
      return finalizeGatewayResponse(
        c,
        c.json(
          {
            ok: false,
            error: error.code,
            message: error.message,
            ...(error instanceof AssignmentError ? error.extra : undefined),
          },
          error.status,
        ),
      );
    }
    if (error instanceof WriteQueueBusyError) {
      return finalizeGatewayResponse(
        c,
        c.json({ ok: false, error: { code: 'CONCURRENCY_CONFLICT', message: error.message, retryable: true } }, 503),
      );
    }
    writeStructuredServerErrorLog({
      ts: clock.nowIso(),
      requestId: trace.requestId,
      method: c.req.method,
      url: c.req.url,
      status: 500,
      durationMs: clock.monotonicMs() - trace.startMs,
      error,
    });
    return finalizeGatewayResponse(
      c,
      c.json(
        {
          ok: false,
          requestId: trace.requestId,
          error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Internal server error.', retryable: true },
        },
        500,
      ),
    );
  });

  const resolvePortalAndActor = (c: {
    req: { header: (name: string) => string | undefined };
  }):
    | { readonly ok: true; readonly actor: ActorContext }
    | { readonly ok: false; readonly status: 400 | 401; readonly message: string } => {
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
    if (!actor) return { ok: false, status: 401, message: 'Authentication required.' };
    return { ok: true, actor };
  };

  const isAdminPrincipal = (principalId: string): boolean => {
    if (adminSet.has(principalId)) return true;
    return Boolean(
      handle.app.kernel.store.db.prepare('SELECT 1 FROM host_admin_accounts WHERE account_id=?').get(principalId),
    );
  };
  const isSystemAdmin = (actor: ActorContext): boolean =>
    actor.hostMeta?.['role'] === 'teacher' && isAdminPrincipal(actor.principalId);

  app.get('/api/health', (c) =>
    c.json({ ok: true, version: '3.0.0-kernel-v2.7', openGeneration: handle.openGeneration }),
  );

  app.use('*', async (c, next) => {
    const pathname = new URL(c.req.url).pathname;
    if (
      (!pathname.startsWith('/api/') && !pathname.startsWith('/mcp')) ||
      pathname === '/api/health' ||
      pathname.startsWith('/api/teacher/backup/')
    ) {
      return next();
    }
    if (isMaintenanceBusy()) {
      return c.json(
        { ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Maintenance in progress.', retryable: true } },
        503,
      );
    }
    activeRequests += 1;
    try {
      return await next();
    } finally {
      activeRequests -= 1;
      if (activeRequests === 0) for (const finish of drained) finish();
    }
  });

  const authorityPath =
    resolvedDatabasePath === ':memory:'
      ? `file:ownclass-authority-${crypto.randomUUID()}?mode=memory&cache=shared`
      : authorityStorePathForDatabase(resolvedDatabasePath, databaseConnection);
  const authorityNowMs = () => Date.parse(clock.nowIso()) || 1_700_000_000_000;
  const authorityStore = (() => {
    try {
      return new SqliteAuthorityStore(authorityPath, authorityNowMs);
    } catch (error) {
      handle.close();
      throw error;
    }
  })();
  const memoDurability = (() => {
    try {
      return new HostMemoDurabilityStore(authorityStore);
    } catch (error) {
      authorityStore.close();
      handle.close();
      throw error;
    }
  })();

  function initializeCoreHostSchemas(mode: 'boot' | 'restore' | 'rollback'): void {
    const db = handle.app.kernel.store.db;
    registerInitializedSqliteTables(db, ['content_items', 'compiled_specs', 'runs']);
    sessionStore.ensureSchema();
    if (mode === 'restore') {
      db.prepare('DELETE FROM host_sessions').run();
    }
    ensureOuterSchema(db);
    ensureStageCSchema(db);
    ensureRubricReviewsSchema(db);
    ensureLectureEventSchema(db);
    ensureAdvancedSchema(db);
    memoDurability.reconcileBusinessDb(db, mode !== 'restore');
  }

  function reinitializeHostAfterRestore(reason: 'restore' | 'rollback' = 'restore'): void {
    initializeCoreHostSchemas(reason);
    courseLearning.ensureSchema();
    imports.ensureSchema();
  }

  const blobErasure = new HostBlobErasure(handle, options.blobDir, memoDurability, () => multiKernel.authorityStore);
  const multiKernel: MultiKernelHostBundle = (() => {
    try {
      return createMultiKernelCoordinator({
        app,
        handle,
        databasePath: resolvedDatabasePath,
        authorityPath,
        authorityStore,
        backupDir: options.backupDir,
        clock,
        isSystemAdmin,
        resolvePortalAndActor,
        readJsonBounded,
        onBeforeAuthorityErasure: (record) => {
          blobErasure.eraseLive(record);
        },
        onKernelStoreReopened: reinitializeHostAfterRestore,
      });
    } catch (error) {
      memoDurability.close();
      authorityStore.close();
      handle.close();
      throw error;
    }
  })();
  mountCognitiveAnnotationRoutes({
    app,
    handle,
    multiKernel,
    clock,
    isSystemAdmin,
    authorizeLearningRead,
    authorizeLearningWrite: (actor, runId) => authorizeLearningRun(actor, runId, 'submit_delivery'),
    resolvePortalAndActor,
    readJsonBounded,
  });

  initializeCoreHostSchemas('boot');
  pruneHostMemoMedia(handle.app.kernel.store.db, options.blobDir);
  const memoMedia = new MemoMediaService({
    getDb: () => handle.app.kernel.store.db,
    blobDir: options.blobDir,
    clock,
    memoDurability,
    latestErasureSeq: () => multiKernel.authorityStore.getLatestErasureSeq(),
    ensureActorBinding: (actor) => {
      multiKernel.resolveActorOpaqueId(actor);
    },
  });
  const assignments = new AssignmentService(
    () => handle.app.kernel.store.db,
    handle,
    clock,
    (run) => {
      multiKernel.authorityStore.recordRunOriginErasureSeq({ ...run, nowMs: Date.parse(clock.nowIso()) });
    },
  );
  mountAssignmentRoutes({
    app,
    service: assignments,
    readJsonBounded,
    resolveActor: (c, portal) =>
      resolveActorFromCookies({ cookieHeader: c.req.header('cookie'), portal, sessions: sessionStoreProxy, nowIso: clock.nowIso() }),
  });

  mountOriginalPortalShellRoutes({
    app, getDb: () => handle.app.kernel.store.db, sessionStore, clock, adminPrincipalIds: adminSet,
    isAdminPrincipal, readJsonBounded,
  });

  const media = new HostMediaService(options.blobDir);
  const imports = new ContentImportService(() => handle.app.kernel.store.db, handle, clock);
  mountTeacherPortalRoutes({
    imports,
    media,
    courseLearning: () => courseLearning,
    blobDir: options.blobDir,
    ...(options.sharedDir === undefined ? {} : { sharedDir: options.sharedDir }),
    app,
    getDb: () => handle.app.kernel.store.db,
    handle,
    sessionStore,
    clock,
    readJsonBounded,
    cognitiveStore: multiKernel.cognitiveStore,
  });

  async function authorizeLearningRun(actor: ActorContext, runId: string, commandKind?: string, manualGrade = false) {
    await assignments.authorizeRun(actor, runId, commandKind);
    await courseLearning.authorizeRun(actor, runId, commandKind, manualGrade);
    await wrongPractice.authorizeRun(actor, runId, commandKind);
  }
  async function authorizeLearningRead(actor: ActorContext, runId: string): Promise<boolean> {
    try {
      await authorizeLearningRun(actor, runId);
      return true;
    } catch (error) {
      if ((error instanceof AssignmentError || error instanceof CourseLearningError) && (error.status === 403 || error.status === 404)) {
        return false;
      }
      throw error;
    }
  }

  const memos = new HostMemoService({
    getDb: () => handle.app.kernel.store.db,
    handle,
    clock,
    memoDurability,
    latestErasureSeq: () => multiKernel.authorityStore.getLatestErasureSeq(),
    currentIncarnation: () => multiKernel.authorityStore.getCurrentIncarnation(),
    ensureActorBinding: (actor) => {
      multiKernel.resolveActorOpaqueId(actor);
    },
    authorizeLearningRead,
    courseLearning: () => courseLearning,
  });
  mountMemoMediaRoutes({ app, service: memoMedia, memos, sessionStore, clock, isMaintenanceBusy });
  const formalAiTasks = new FormalAiTaskService({
    getDb: () => handle.app.kernel.store.db, handle, clock, cognitiveStore: multiKernel.cognitiveStore,
    authorityStore: multiKernel.authorityStore, resolveActorOpaqueId: multiKernel.resolveActorOpaqueId,
    authorizeLearningRead, wakeWorker: () => aiWorker?.wake(),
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
    pruneMemoMedia: (scope) => {
      pruneHostMemoMedia(handle.app.kernel.store.db, options.blobDir, scope);
    },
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
    getDb: () => handle.app.kernel.store.db, cognitiveStore: multiKernel.cognitiveStore,
    authorityStore: multiKernel.authorityStore, clock,
    resolveActorOpaqueId: multiKernel.resolveActorOpaqueId,
  });
  mountReportRoutes({ app, reports, sessionStore, clock });
  const wrongPractice = new WrongPracticeService({
    getDb: () => handle.app.kernel.store.db,
    handle,
    clock,
    authorizeLearningRead,
    latestErasureSeq: () => multiKernel.authorityStore.getLatestErasureSeq(),
    currentIncarnation: () => multiKernel.authorityStore.getCurrentIncarnation(),
    recordOrigin: (run) => multiKernel.authorityStore.recordRunOriginErasureSeq({ ...run, nowMs: Date.parse(clock.nowIso()) }),
  });
  mountWrongPracticeRoutes({
    app,
    service: wrongPractice,
    readJsonBounded,
    resolveActor: (c) =>
      resolveActorFromCookies({ cookieHeader: c.req.header('cookie'), portal: 'student', sessions: sessionStoreProxy, nowIso: clock.nowIso() }),
  });
  mountKernelRuntimeRoutes({
    app, handle, multiKernel, clock, assignments, courseLearning, wrongPractice,
    isMaintenanceBusy, authorizeLearningRun, resolvePortalAndActor, readJsonBounded,
  });
  aiWorker = new AiTaskWorker({
    getDb: () => handle.app.kernel.store.db, cognitiveStore: multiKernel.cognitiveStore,
    formal: formalAiTasks, clock, isMaintenanceBusy,
  });
  const attemptReviews = new AttemptReviewService({
    getDb: () => handle.app.kernel.store.db, handle, clock, cognitiveStore: multiKernel.cognitiveStore,
    authorityStore: multiKernel.authorityStore, resolveActorOpaqueId: multiKernel.resolveActorOpaqueId,
    authorizeLearningRead, secret: getSecretMaterialForBackup,
  });
  mountAttemptReviewRoutes({ app, attemptReviews, sessionStore, clock, readJsonBounded });
  mountHostMediaRoutes({ app, media, sessionStore, clock });
  mountMcpRoutes({
    app,
    getDb: () => handle.app.kernel.store.db,
    handle,
    reports,
    formalAiTasks,
    attemptReviews,
    wrongPractice,
    memos,
    memoMedia,
    media,
    imports,
    assignments,
    clock,
    blobDir: options.blobDir,
    authorizeLearningRead,
    isMaintenanceBusy,
    cognitiveStore: multiKernel.cognitiveStore,
    resolveActorOpaqueId: multiKernel.resolveActorOpaqueId,
  });

  const backupService = new HostBackupService({
    handle,
    multiKernel,
    blobErasure,
    backupDir: options.backupDir,
    blobDir: options.blobDir,
    sharedDir: options.sharedDir ?? path.join(path.dirname(path.resolve(resolvedDatabasePath)), 'shared'),
    nowIso: () => clock.nowIso(),
    secret: getSecretMaterialForBackup,
  });
  mountHostBackupRoutes({
    app,
    service: backupService,
    getDb: () => handle.app.kernel.store.db,
    resolveActor: (c) =>
      resolveActorFromCookies({ cookieHeader: c.req.header('cookie'), portal: 'teacher', sessions: sessionStoreProxy, nowIso: clock.nowIso() }),
    isOperator: isSystemAdmin,
    withMaintenance,
    isMaintenanceBusy,
    secret: getSecretMaterialForBackup,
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
    memoDurability,
    authorityStore: multiKernel.authorityStore,
    annotationStore: multiKernel.annotationStore,
    cognitiveStore: multiKernel.cognitiveStore,
    recoveryCoordinator: multiKernel.recoveryCoordinator,
    async startAutomaticBackups() {
      if (backupTimer) return;
      const takeBackup = async () => {
        try {
          await withMaintenance(() => backupService.snapshot());
        } catch (error) {
          const parsed = z.object({ code: z.string() }).safeParse(error);
          const storageUnavailable =
            parsed.success && ['ENOSPC', 'EDQUOT', 'EACCES', 'EPERM', 'EBUSY', 'BACKUP_TOO_LARGE'].includes(parsed.data.code);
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
