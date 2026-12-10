import type Database from 'better-sqlite3';
import type { Hono } from 'hono';
import type { ActorContext, ActorOpaqueId, Clock } from '@learning-kernel/core';
import type { SqliteAuthorityStore } from '@ownclass/authority-store';
import type { SqliteCognitiveStore } from '@ownclass/cognitive-core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import type { FormalAiTaskService } from './formal-ai-task-service.js';
import type { HostMemoService } from './host-memo-service.js';
import type { HostMemoDurabilityStore } from './host-memo-store.js';
import type { PruneHostMemoMediaScope } from './memo-media-service.js';
import type { SqliteSessionStore } from './sqlite-session-store.js';
import type { AuthorizeLearningRead } from './student-learning-reads.js';

export type StudentAiEnv = { Variables: { actor: ActorContext } };

export interface MountStudentPortalDeps {
  readonly authorizeLearningRead: AuthorizeLearningRead;
  readonly app: Hono;
  readonly getDb: () => Database.Database;
  readonly handle: RestartableOwnClassKernel;
  readonly sessionStore: SqliteSessionStore;
  readonly clock: Clock;
  readonly readJsonBounded: (
    req: Request
  ) => Promise<{ readonly ok: true; readonly data: Record<string, unknown> } | { readonly ok: false; readonly status: 400 | 413 | 415; readonly message: string }>;
  readonly cognitiveStore?: SqliteCognitiveStore;
  readonly authorityStore?: SqliteAuthorityStore;
  readonly memoDurability: HostMemoDurabilityStore;
  readonly memos: HostMemoService;
  readonly pruneMemoMedia: (scope?: PruneHostMemoMediaScope) => void;
  readonly resolveActorOpaqueId?: (actor: ActorContext) => ActorOpaqueId;
  readonly formalAiTasks: FormalAiTaskService;
}
