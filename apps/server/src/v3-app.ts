import { cachedLintDocument, cachedParseDocument } from './dsl-cache.js';
import crypto from 'node:crypto';
import path from 'node:path';
import { Hono } from 'hono';
import { selectiveApiGzip } from './api-compression.js';
import { z } from 'zod';
import { KERNEL_ID_PATTERN, type ActorContext, type Clock, type NamespaceId, type PrincipalId } from '@learning-kernel/core';
import { sqliteFilePath, WriteQueueBusyError } from '@learning-kernel/runtime';
import { SqliteAuthorityStore } from '@ownclass/authority-store';
import {
  resolveActorFromCookies,
  RestartableOwnClassKernel,
  STUDENT_SESSION_COOKIE,
  TEACHER_SESSION_COOKIE,
  type OwnClassRole,
} from '@ownclass/plugins';
import { ensureAdvancedSchema, mountAdvancedPortalRoutes } from './advanced-portal-routes.js';
import { AiTaskWorker } from './ai-task-worker.js';
import { ensureAssignmentSchema } from './assignment-schema.js';
import { AssignmentError, AssignmentService, mountAssignmentRoutes } from './assignment-service.js';
import { AttemptReviewService, mountAttemptReviewRoutes } from './attempt-review-service.js';
import { AttemptSettlementCoordinator } from './attempt-settlement-coordinator.js';
import { mountCognitiveAnnotationRoutes } from './cognitive-annotation-routes.js';
import { CourseLearningError } from './course-learning-service.js';
import { FormalAiTaskService } from './formal-ai-task-service.js';
import { BackupError, HostBackupService, type StagedHostSnapshot } from './host-backup-service.js';
import { mountHostBackupRoutes } from './host-backup-routes.js';
import { HostBlobErasure } from './host-blob-erasure.js';
import { getSecretMaterialForBackup, readCookieValue } from './host-crypto-primitives.js';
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
  type PrincipalBindingTarget,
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

type MaintenanceMode = 'none' | 'backup-fence' | 'backup-packaging' | 'full-fence';

function waitForCountZero(
  readCount: () => number,
  waiters: Set<() => void>,
  timeoutMs: number,
  onTimeout?: () => Error,
): Promise<void> {
  if (readCount() <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const finish = () => {
      if (readCount() > 0) return;
      clearTimeout(timer);
      waiters.delete(finish);
      resolve();
    };
    const timer = setTimeout(() => {
      waiters.delete(finish);
      if (onTimeout) reject(onTimeout());
      else resolve();
    }, timeoutMs);
    waiters.add(finish);
  });
}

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

  handle = new RestartableOwnClassKernel({ databasePath: databaseConnection, blobDir: options.blobDir, clock, sessionStore: sessionStoreProxy, mdDslCompilerOptions: { lintDocument: cachedLintDocument, parseDocument: cachedParseDocument } });
  sessionStore = new SqliteSessionStore(() => handle.app.kernel.store.db);

  let maintenanceMode: MaintenanceMode = 'none';
  let activePackagingPromise: Promise<unknown> | null = null;
  let activeMaintenancePromise: Promise<unknown> | null = null;
  let restoreWaiting = false;
  let shuttingDown = false;
  let closed = false;
  let gracefulClosePromise: Promise<void> | null = null;
  let aiWorker: AiTaskWorker | undefined;

  const isRecoveryPaused = () => multiKernel.recoveryCoordinator.isWritesPaused();
  const isReadFenced = () => shuttingDown || maintenanceMode === 'full-fence' || isRecoveryPaused();
  const isWriteFenced = () =>
    shuttingDown || maintenanceMode === 'backup-fence' || maintenanceMode === 'full-fence' || isRecoveryPaused();
  const isBackupBusy = () => shuttingDown || maintenanceMode !== 'none' || restoreWaiting || isRecoveryPaused();
  const isRestoreBusy = () =>
    shuttingDown ||
    maintenanceMode === 'backup-fence' ||
    maintenanceMode === 'full-fence' ||
    restoreWaiting ||
    isRecoveryPaused();

  let activeRequests = 0;
  let activeWriteRequests = 0;
  let activeBackupRouteRequests = 0;
  let backupTimer: ReturnType<typeof setInterval> | undefined;
  let sessionPruneTimer: ReturnType<typeof setInterval> | undefined;
  const allDrained = new Set<() => void>();
  const writesDrained = new Set<() => void>();
  const backupRoutesDrained = new Set<() => void>();

  const trackMaintenancePromise = async <T>(work: () => Promise<T>): Promise<T> => {
    const p = work();
    activeMaintenancePromise = p.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await p;
    } finally {
      if (activeMaintenancePromise !== null) activeMaintenancePromise = null;
    }
  };

  const runFencedBackup = async (prepareInFence?: () => void) => {
    if (isBackupBusy()) throw new BackupError('BACKUP_RESTORE_FAILED', '维护操作正在进行。', 409);
    return trackMaintenancePromise(async () => {
      maintenanceMode = 'backup-fence';
      let staged: StagedHostSnapshot;
      try {
        aiWorker?.interrupt();
        await aiWorker?.waitForIdle(5_000);
        await waitForCountZero(
          () => activeWriteRequests,
          writesDrained,
          10_000,
          () => new BackupError('BACKUP_RESTORE_FAILED', '仍有请求执行中，本次备份未开始。', 409),
        );
        await handle.app.kernel.engine._withWriteLock('__backup_fence__', () => {});
        prepareInFence?.();
        staged = backupService.stageSnapshot();
      } catch (error) {
        maintenanceMode = 'none';
        if (!shuttingDown && !isRecoveryPaused()) aiWorker?.wake();
        throw error;
      }

      maintenanceMode = 'backup-packaging';
      if (!shuttingDown && !isRecoveryPaused()) aiWorker?.wake();

      const packaging = backupService.finalizeStagedSnapshot(staged);
      activePackagingPromise = packaging.then(
        () => undefined,
        () => undefined,
      );
      try {
        return await packaging;
      } finally {
        activePackagingPromise = null;
        if (maintenanceMode === 'backup-packaging') {
          maintenanceMode = 'none';
        }
      }
    });
  };

  const withFullMaintenance = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    if (isRestoreBusy()) throw new BackupError('BACKUP_RESTORE_FAILED', '维护操作正在进行。', 409);
    if (activePackagingPromise) {
      restoreWaiting = true;
      try {
        await activePackagingPromise;
      } finally {
        restoreWaiting = false;
      }
      if (isRestoreBusy() || maintenanceMode !== 'none') {
        throw new BackupError('BACKUP_RESTORE_FAILED', '维护操作正在进行。', 409);
      }
    }
    return trackMaintenancePromise(async () => {
      maintenanceMode = 'full-fence';
      aiWorker?.interrupt();
      try {
        await aiWorker?.waitForIdle(5_000);
        await waitForCountZero(
          () => activeRequests,
          allDrained,
          10_000,
          () => new BackupError('BACKUP_RESTORE_FAILED', '仍有请求执行中，本次备份未开始。', 409),
        );
        await handle.app.kernel.engine._withWriteLock('__restore_fence__', () => {});
        return await fn();
      } finally {
        maintenanceMode = 'none';
        if (!shuttingDown && !isRecoveryPaused()) aiWorker?.wake();
      }
    });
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

  app.use('/api/*', selectiveApiGzip);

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

  app.get('/api/health', (c) => {
    if (shuttingDown) {
      return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Server shutting down.', retryable: true } }, 503);
    }
    return c.json({ ok: true, version: '3.0.0-kernel-v2.7', openGeneration: handle.openGeneration });
  });

  const prebindAuthenticatedWriteCookies = (cookieHeader: string | undefined): Promise<void> | undefined => {
    if (!cookieHeader) return undefined;
    const nowIso = clock.nowIso();
    const targets: PrincipalBindingTarget[] = [];
    for (const cookieName of [TEACHER_SESSION_COOKIE, STUDENT_SESSION_COOKIE]) {
      const token = readCookieValue(cookieHeader, cookieName);
      if (!token) continue;
      const sess = sessionStore.findByToken(token, nowIso);
      if (!sess) continue;
      const namespaceId = sess.namespaceId as NamespaceId;
      const principalId = sess.subjectId as PrincipalId;
      if (handle.app.kernel.engine.getPrincipalOpaqueId(namespaceId, principalId) === undefined) {
        targets.push({ namespaceId, principalId });
      }
    }
    return targets.length > 0 ? multiKernel.ensurePrincipalsBound(targets) : undefined;
  };

  app.use('*', async (c, next) => {
    const pathname = new URL(c.req.url).pathname;
    if ((!pathname.startsWith('/api/') && !pathname.startsWith('/mcp')) || pathname === '/api/health') {
      return next();
    }
    if (shuttingDown) {
      return c.json(
        { ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Server shutting down.', retryable: true } },
        503,
      );
    }
    if (pathname.startsWith('/api/teacher/backup/')) {
      return next();
    }
    const isReadOnlyMethod = c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'OPTIONS';
    if (isReadOnlyMethod ? isReadFenced() : isWriteFenced()) {
      return c.json(
        { ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Maintenance in progress.', retryable: true } },
        503,
      );
    }
    activeRequests += 1;
    if (!isReadOnlyMethod) activeWriteRequests += 1;
    try {
      if (!isReadOnlyMethod) {
        const prebind = prebindAuthenticatedWriteCookies(c.req.header('cookie'));
        if (prebind) await prebind;
      }
      return await next();
    } finally {
      if (!isReadOnlyMethod) {
        activeWriteRequests -= 1;
        if (activeWriteRequests === 0) for (const finish of writesDrained) finish();
      }
      activeRequests -= 1;
      if (activeRequests === 0) for (const finish of allDrained) finish();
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
    ensureAssignmentSchema(db);
    ensureRubricReviewsSchema(db);
    ensureLectureEventSchema(db);
    ensureAdvancedSchema(db);
    memoDurability.reconcileBusinessDb(db, mode !== 'restore');
  }

  function reinitializeHostAfterRestore(reason: 'restore' | 'rollback' | 'finalized' = 'finalized'): void {
    if (reason !== 'finalized') {
      initializeCoreHostSchemas(reason);
      media.ensureSchema();
      courseLearning.ensureSchema();
      imports.ensureSchema();
    }
    if (reason !== 'restore') {
      multiKernel.ensureHostPrincipalsBound();
    }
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
  const settlement = new AttemptSettlementCoordinator(() => handle.app.kernel.store.db, handle, clock);
  const assignments = new AssignmentService(
    () => handle.app.kernel.store.db,
    handle,
    clock,
    (run) => {
      multiKernel.authorityStore.recordRunOriginErasureSeq({ ...run, nowMs: Date.parse(clock.nowIso()) || Date.now() });
    },
    () => multiKernel.authorityStore.getLatestErasureSeq(),
    settlement,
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
    isAdminPrincipal, ensurePrincipalsBound: multiKernel.ensurePrincipalsBound, readJsonBounded,
  });

  const media = new HostMediaService(options.blobDir, () => handle.app.kernel.store.db, () => clock.nowIso());
  const imports = new ContentImportService(() => handle.app.kernel.store.db, handle, clock);
  mountTeacherPortalRoutes({
    imports,
    media,
    courseLearning: () => courseLearning,
    formalAiTasks: () => formalAiTasks,
    authorizeLearningRead: (actor, runId) => authorizeLearningRead(actor, runId),
    blobDir: options.blobDir,
    ...(options.sharedDir === undefined ? {} : { sharedDir: options.sharedDir }),
    app,
    getDb: () => handle.app.kernel.store.db,
    handle,
    sessionStore,
    clock,
    readJsonBounded,
    cognitiveStore: multiKernel.cognitiveStore,
    ensurePrincipalsBound: multiKernel.ensurePrincipalsBound,
  });

  async function authorizeLearningRun(actor: ActorContext, runId: string, commandKind?: string, manualGrade = false) {
    await assignments.authorizeRun(actor, runId, commandKind, manualGrade);
    await courseLearning.authorizeRun(actor, runId, commandKind, manualGrade);
    await wrongPractice.authorizeRun(actor, runId, commandKind, manualGrade);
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
  mountMemoMediaRoutes({
    app,
    service: memoMedia,
    memos,
    sessionStore,
    clock,
    isMaintenanceBusy: isWriteFenced,
    isReadFenced,
  });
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
    ensurePrincipalsBound: multiKernel.ensurePrincipalsBound,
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
    recordOrigin: (run) => multiKernel.authorityStore.recordRunOriginErasureSeq({ ...run, nowMs: Date.parse(clock.nowIso()) || Date.now() }),
    settlement,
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
    isMaintenanceBusy: isWriteFenced, isReadFenced, authorizeLearningRun, resolvePortalAndActor, readJsonBounded,
  });
  aiWorker = new AiTaskWorker({
    getDb: () => handle.app.kernel.store.db, cognitiveStore: multiKernel.cognitiveStore,
    formal: formalAiTasks, clock, isMaintenanceBusy: isWriteFenced,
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
    isMaintenanceBusy: isWriteFenced,
    cognitiveStore: multiKernel.cognitiveStore,
    resolveActorOpaqueId: multiKernel.resolveActorOpaqueId,
    ensureActorOpaqueId: multiKernel.ensureActorOpaqueId,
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
    runFencedBackup,
    withFullMaintenance,
    isBackupBusy,
    isRestoreBusy,
    onRouteEnter: () => {
      activeBackupRouteRequests += 1;
    },
    onRouteLeave: () => {
      activeBackupRouteRequests -= 1;
      if (activeBackupRouteRequests === 0) for (const finish of backupRoutesDrained) finish();
    },
    secret: getSecretMaterialForBackup,
  });

  mountSpecDocumentRoutes(app);
  if (options.webRoot) mountProductionWeb(app, options.webRoot);
  try {
    if (!multiKernel.recoveryCoordinator.isWritesPaused()) {
      multiKernel.replayAcceptedErasures();
      multiKernel.ensureHostPrincipalsBound();
      sessionStore.pruneExpired(clock.nowIso());
    }
    sessionPruneTimer = setInterval(() => {
      if (!shuttingDown && !closed && !isWriteFenced()) {
        try {
          sessionStore.pruneExpired(clock.nowIso());
        } catch {
          // Ignore transient write-lock or maintenance contention during background session pruning.
        }
      }
    }, 24 * 60 * 60 * 1000);
    sessionPruneTimer.unref();
  } catch (error) {
    multiKernel.close();
    memoDurability.close();
    handle.close();
    throw error;
  }

  function checkpointAllOpenDatabases(): void {
    const checkpointDb = (db: { readonly open?: boolean; pragma: (sql: string) => unknown } | undefined) => {
      try {
        if (db?.open !== false) db?.pragma('wal_checkpoint(TRUNCATE)');
      } catch {
        // Ignore in-memory or already-closed handles during teardown.
      }
    };
    checkpointDb(multiKernel.cognitiveStore.getDb());
    checkpointDb(multiKernel.annotationStore.getDb());
    try {
      multiKernel.authorityStore.checkpointWal();
    } catch {
      // Ignore if already closed.
    }
    try {
      checkpointDb(handle.app.kernel.store.db);
    } catch {
      // Ignore if kernel is mid-restore or closed.
    }
  }

  function closeHandlesSync(): void {
    if (closed) return;
    closed = true;
    shuttingDown = true;
    aiWorker?.close();
    if (backupTimer) {
      clearInterval(backupTimer);
      backupTimer = undefined;
    }
    if (sessionPruneTimer) {
      clearInterval(sessionPruneTimer);
      sessionPruneTimer = undefined;
    }
    memoDurability.close();
    multiKernel.close();
    handle.close();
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
    ensureHostPrincipalsBound: () => multiKernel.ensureHostPrincipalsBound(),
    async startAutomaticBackups() {
      if (backupTimer || shuttingDown || closed) return;
      const takeBackup = async () => {
        if (shuttingDown || closed) return;
        if (!isWriteFenced()) {
          try {
            sessionStore.pruneExpired(clock.nowIso());
          } catch {
            // Ignore transient session pruning failure before daily backup.
          }
        }
        try {
          await runFencedBackup();
        } catch (error) {
          const parsed = z.object({ code: z.string() }).safeParse(error);
          const storageUnavailable =
            parsed.success && ['ENOSPC', 'EDQUOT', 'EACCES', 'EPERM', 'EBUSY', 'BACKUP_TOO_LARGE'].includes(parsed.data.code);
          if (!storageUnavailable || multiKernel.recoveryCoordinator.isWritesPaused()) throw error;
          process.stderr.write('Automatic backup failed; inspect storage and take an operator backup.\n');
        }
      };
      await takeBackup();
      if (shuttingDown || closed) return;
      backupTimer = setInterval(() => {
        void takeBackup().catch(() => process.stderr.write('Automatic backup failed; inspect storage and recovery state.\n'));
      }, 24 * 60 * 60 * 1000);
      backupTimer.unref();
    },
    async gracefulClose(): Promise<void> {
      if (closed) return;
      if (gracefulClosePromise) return gracefulClosePromise;
      gracefulClosePromise = (async () => {
        shuttingDown = true;
        if (backupTimer) {
          clearInterval(backupTimer);
          backupTimer = undefined;
        }
        if (sessionPruneTimer) {
          clearInterval(sessionPruneTimer);
          sessionPruneTimer = undefined;
        }
        aiWorker?.stopAccepting();
        await aiWorker?.waitForIdle(5_000);
        await waitForCountZero(() => activeRequests, allDrained, 12_000);
        await waitForCountZero(() => activeBackupRouteRequests, backupRoutesDrained, 12_000);
        if (activeMaintenancePromise) await activeMaintenancePromise;
        if (activePackagingPromise) await activePackagingPromise;
        try {
          await handle.app.kernel.engine._withWriteLock('__graceful_close__', () => {});
        } catch {
          // Ignore if kernel handle was already closed.
        }
        if (!closed) {
          checkpointAllOpenDatabases();
          closeHandlesSync();
        }
      })();
      return gracefulClosePromise;
    },
    close() {
      closeHandlesSync();
    },
  };
}
