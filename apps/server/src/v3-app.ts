import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import { KERNEL_ID_PATTERN, type ActorContext, type Clock, type NamespaceId } from '@learning-kernel/core';
import { sqliteFilePath, WriteQueueBusyError } from '@learning-kernel/runtime';
import {
  OutboxWrongBookProjector,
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
import { ensureOuterSchema, ensureStageCSchema } from './host-stagec-kv.js';
import { mountKernelRuntimeRoutes, statusForKernelError } from './kernel-runtime-routes.js';
import { mountMcpRoutes } from './mcp-routes.js';
import { mountMemoMediaRoutes } from './memo-media-routes.js';
import { MemoMediaService, pruneHostMemoMedia } from './memo-media-service.js';
import {
  authorityStorePathForDatabase,
  createMultiKernelCoordinator,
  type MultiKernelHostBundle,
} from './multikernel-coordinator.js';
import { mountOuterBusinessRoutes } from './outer-routes.js';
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

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const SAFE_BACKUP_NAME_RE = /^[a-zA-Z0-9._-]{1,64}\.db$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function createOwnClassV3Server(options: CreateV3ServerOptions) {
  const clock: Clock = options.clock ?? { nowIso: () => new Date().toISOString(), monotonicMs: () => Date.now() };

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
  const backupRoot = path.resolve(options.backupDir);
  fs.mkdirSync(backupRoot, { recursive: true });
  const realBackupRoot = fs.realpathSync(backupRoot);

  const adminSet = new Set(options.adminPrincipalIds ?? []);

  let handle!: RestartableOwnClassKernel;
  let sessionStore!: SqliteSessionStore;
  const sessionStoreProxy = {
    findByToken: (token: string) => sessionStore.findByToken(token, clock.nowIso()),
  };

  handle = new RestartableOwnClassKernel({ databasePath: databaseConnection, blobDir: options.blobDir, clock, sessionStore: sessionStoreProxy });
  sessionStore = new SqliteSessionStore(() => handle.app.kernel.store.db);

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

  app.onError((error, c) => {
    if (error instanceof AssignmentError || error instanceof CourseLearningError) {
      return c.json({ ok: false, error: error.code, message: error.message }, error.status);
    }
    if (error instanceof WriteQueueBusyError) {
      return c.json({ ok: false, error: { code: 'CONCURRENCY_CONFLICT', message: error.message, retryable: true } }, 503);
    }
    return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Internal server error.', retryable: true } }, 500);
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

  const readJsonBounded = async (
    req: Request,
  ): Promise<
    | { readonly ok: true; readonly data: Record<string, unknown> }
    | { readonly ok: false; readonly status: 400 | 413 | 415; readonly message: string }
  > => {
    const ct = req.headers.get('content-type') ?? '';
    if (!ct.toLowerCase().includes('application/json')) {
      return { ok: false, status: 415, message: 'Content-Type must be application/json.' };
    }
    const raw = await req.arrayBuffer();
    if (raw.byteLength > MAX_BODY_BYTES) return { ok: false, status: 413, message: 'Payload exceeds 4MB limit.' };
    if (raw.byteLength === 0) return { ok: true, data: {} };
    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(raw));
      if (!isPlainObject(parsed)) return { ok: false, status: 400, message: 'Request body must be a JSON object.' };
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
      pathname === '/api/admin/backup' ||
      pathname === '/api/admin/restore' ||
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

  app.post('/api/admin/backup', async (c) => {
    if (isMaintenanceBusy()) {
      return c.json({ ok: false, error: { code: 'CONCURRENCY_CONFLICT', message: 'Maintenance already in progress.', retryable: true } }, 409);
    }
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
    if (isMaintenanceBusy()) {
      return c.json({ ok: false, error: { code: 'CONCURRENCY_CONFLICT', message: 'Another restore is already in progress.', retryable: true } }, 409);
    }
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
      return c.json({
        ok: true,
        value: {
          openGeneration: handle.openGeneration, restoreIncarnation: authRes.newIncarnation,
          replayedErasureCount: authRes.replayedErasureCount,
        },
      });
    } catch {
      if (multiKernel.recoveryCoordinator.isWritesPaused()) {
        return c.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Restore rollback failed; instance remains paused.', retryable: false } }, 503);
      }
      return c.json({ ok: false, error: { code: 'VALIDATION_FAILED', message: 'Restore failed and rolled back cleanly.', retryable: false } }, 400);
    }
  });

  const authorityPath =
    resolvedDatabasePath === ':memory:'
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

  const blobErasure = new HostBlobErasure(handle, options.blobDir, memoDurability, () => multiKernel.authorityStore);
  const multiKernel: MultiKernelHostBundle = (() => {
    try {
      return createMultiKernelCoordinator({
        app,
        handle,
        databasePath: resolvedDatabasePath,
        authorityPath,
        backupDir: options.backupDir,
        clock,
        isSystemAdmin,
        resolvePortalAndActor,
        readJsonBounded,
        onAuthorityErasure: () => wrongBookByNamespace.clear(),
        onBeforeAuthorityErasure: (record) => {
          blobErasure.eraseLive(record);
        },
        onKernelStoreReopened: reinitializeHostAfterRestore,
      });
    } catch (error) {
      memoDurability.close();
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

  ensureStageCSchema(handle.app.kernel.store.db);
  memoDurability.reconcileBusinessDb(handle.app.kernel.store.db, true);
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
    pruneMemoMedia: () => {
      pruneHostMemoMedia(handle.app.kernel.store.db, options.blobDir);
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
    app, handle, multiKernel, clock, assignments, courseLearning, wrongPractice, wrongBookByNamespace,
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
