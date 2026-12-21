/**
 * Zero-`web-sdk` `v2.2` Four-Portal Client (`apps/web/src/v22/v22-portal-client.ts`).
 *
 * Strictly cleanroom: zero imports from `@ownclass/web-sdk`, `@learning-kernel/*`,
 * `@ownclass/plugins`, or `@ownclass/cognitive-core`.
 * Communicates with the `v2.2` single-Principal session gateway (`__Host-ownclass_v22_sid`
 * over TLS/trusted proxy or `ownclass_v22_sid` over local HTTP) and `4.1 / 4.2 / 4.5` projections.
 */

export type V22PortalRole = 'teacher' | 'student' | 'personal' | 'admin';

export type V22RollupPolicy =
  | 'first_attempt'
  | 'latest_attempt'
  | 'best_attempt'
  | 'first_pre_reveal';

export interface V22DraftMetaDto {
  readonly answeredOnce: 0 | 1;
  readonly changeCount: number | null;
  readonly studentFlag: 'unsure' | 'confident' | null;
  readonly activeSec: number;
}

export interface V22WorkspaceLayerDto {
  readonly rev: number;
  readonly text: string;
}

export interface V22InteractionSlotDto {
  readonly slot: number;
  readonly kind: 'auto' | 'manual';
  readonly weightBp: number;
  readonly unlocked: boolean;
  readonly submitted: boolean;
  readonly draftMeta: V22DraftMetaDto;
  readonly bp?: number | null;
  readonly epoch?: number;
  readonly needsHumanRecheck?: boolean;
  readonly workspaceLayers?: Readonly<Record<'exam' | 'round' | 'red' | 'book', V22WorkspaceLayerDto>>;
}

export interface V22InteractionViewDto {
  readonly runId: string;
  readonly cohortId?: string | null;
  readonly phase: 'NOT_STARTED' | 'IN_PROGRESS' | 'LOCKED_EXPIRED' | 'SUBMITTED_FROZEN' | 'RELEASED';
  readonly effectiveReleased: boolean;
  readonly allowedCommands: readonly string[];
  readonly question: Readonly<Record<string, unknown>> | null;
  readonly slots: readonly V22InteractionSlotDto[];
  readonly evaluationStatus?: string;
  readonly score?: number | null;
  readonly needsHumanRecheck?: boolean;
  readonly concepts?: readonly string[];
}

export interface V22CourseCatalogNodeDto {
  readonly id: string;
  readonly entityId: string | null;
  readonly order: number;
  readonly weightBp: number | null;
  readonly publishAtMs?: number | null;
  readonly children: readonly V22CourseCatalogNodeDto[];
}

export interface V22CourseCatalogDto {
  readonly courseId: string;
  readonly title: string;
  readonly lifecycle: string;
  readonly tree: readonly V22CourseCatalogNodeDto[];
}

export interface V22CohortRosterEntryDto {
  readonly runId: string;
  readonly studentId: string;
  readonly phase: string;
  readonly evaluationStatus: string;
  readonly score: number | null;
  readonly needsHumanRecheck: boolean;
}

export interface V22CohortRosterDto {
  readonly cohortId: string;
  readonly entityId: string;
  readonly lockId: string;
  readonly cohortReleased: boolean;
  readonly counts: {
    readonly notStarted: number;
    readonly inProgress: number;
    readonly lockedExpired: number;
    readonly pendingManualReview: number;
    readonly awaitingRelease: number;
    readonly released: number;
    readonly needsHumanRecheck: number;
  };
  readonly entries: readonly V22CohortRosterEntryDto[];
}

export interface V22MistakeGapWhyItemDto {
  readonly seq: number;
  readonly type: string;
  readonly runId?: string;
  readonly bp?: number;
  readonly context?: string;
  readonly action?: string;
  readonly targetEventSeq?: number | null;
  readonly reason: string;
}

export interface V22MistakeGapDto {
  readonly projector: 'gap_v22';
  readonly spaceId: string;
  readonly principalId: string;
  readonly targetKey: string;
  readonly version: number;
  readonly status: 'open_gap' | 'assisted_fragile' | 'cleared' | 'shelved' | 'slip_exempt';
  readonly releasedRunCount: number;
  readonly whyTrace: readonly V22MistakeGapWhyItemDto[];
}

export interface V22SlotRollupDto {
  readonly policy: V22RollupPolicy;
  readonly attemptCount: number;
  readonly hadPostRevealOnly: boolean;
  readonly winningAttemptSeq: number | null;
  readonly scoreAuto: number | null;
  readonly scoreSelf: number | null;
  readonly scoreManual: number | null;
  readonly effectiveBp: number | null;
  readonly winningChannel: 'human' | 'auto' | 'self' | null;
  readonly isSelfAuthoredWin: boolean;
  readonly needsHumanRecheck: boolean;
  readonly postRevealLatestBp: number | null;
  readonly draftMeta: V22DraftMetaDto;
  readonly reflections: readonly {
    readonly stuckAt: string;
    readonly errorCause: string;
    readonly noteText: string;
  }[];
}

export interface V22AdminBackupManifestDto {
  readonly backupId: string;
  readonly label: string;
  readonly wsDigest: string;
  readonly sig: string;
}

export interface V22PortalSnapshotDto {
  readonly actor: {
    readonly id: string;
    readonly space: string;
    readonly role: 'teacher' | 'student' | 'personal';
    readonly isAdmin: boolean;
  };
  readonly courses: readonly V22CourseCatalogDto[];
  readonly runs: readonly {
    readonly runId: string;
    readonly studentId: string;
    readonly interaction: V22InteractionViewDto;
  }[];
}

export interface V22PortalClientOptions {
  readonly baseUrl: string;
  readonly fetchImpl?: typeof fetch;
  readonly bearerToken?: string | undefined;
}

export class V22HttpError extends Error {
  readonly status: number;

  constructor(status: number, path: string) {
    super(`V22 request failed (${status}) on ${path}`);
    this.name = 'V22HttpError';
    this.status = status;
  }
}

export interface V22PortalClient {
  loginSpaceSession(input: {
    readonly space: string;
    readonly id: string;
    readonly password?: string;
    readonly credential?: string;
    readonly linkToken?: string;
  }): Promise<{ readonly space: string; readonly id: string; readonly authMode?: string }>;
  loginSpacePasswordOnly(input: {
    readonly space: string;
    readonly id?: string;
    readonly loginName?: string;
    readonly credential: string;
  }): Promise<{ readonly id: string; readonly space: string; readonly role: string }>;
  loginPersonalSingleSession(input: {
    readonly id: string;
    readonly password: string;
  }): Promise<{ readonly id: string; readonly space: string; readonly role: 'personal'; readonly singleSession: true }>;
  fetchCurrentSession(): Promise<{
    readonly authenticated: boolean;
    readonly actor: { readonly id: string; readonly space: string; readonly role: string; readonly isAdmin: boolean };
    readonly legacyReadOnly: boolean;
  }>;
  fetchPortalSnapshot(nowMs?: number): Promise<V22PortalSnapshotDto>;
  logout(): Promise<void>;
  fetchInteractionView(runId: string): Promise<V22InteractionViewDto>;
  recordDraftProgress(input: {
    readonly run: string;
    readonly slot: number;
    readonly answerText?: string;
    readonly studentFlag?: 'unsure' | 'confident' | null;
    readonly activeDeltaSec?: number;
  }): Promise<V22DraftMetaDto>;
  dispatchCommand(
    run: string,
    nonce: string,
    command: Readonly<Record<string, unknown>>,
  ): Promise<{ readonly seq?: number; readonly phase?: string; readonly rev?: number }>;
  submitExamAnswers(input: {
    readonly run: string;
    readonly nonce: string;
    readonly answers: readonly { readonly slot: number; readonly answer: unknown }[];
    readonly seal?: boolean;
  }): Promise<{
    readonly runId: string;
    readonly autoGraded: readonly { readonly slot: number; readonly bp: number; readonly verdict: string }[];
    readonly view: V22InteractionViewDto;
  }>;
  submitSelfReview(run: string, slot: number, bp: number): Promise<{
    readonly eventSeq: number;
    readonly attemptSeq: number;
    readonly scoreSelf: number;
    readonly scoreAuto: number | null;
  }>;
  submitReflection(input: {
    readonly run: string;
    readonly slot: number;
    readonly stuckAt: string;
    readonly errorCause: string;
    readonly noteText: string;
    readonly redPenInk?: string;
  }): Promise<{ readonly eventSeq: number; readonly redLayer: V22WorkspaceLayerDto }>;
  startWrongPracticeRedo(input: {
    readonly sourceRun: string;
    readonly newRun: string;
    readonly useLatestRevision: boolean;
  }): Promise<{
    readonly newRunId: string;
    readonly parentEntityId: string;
    readonly sourceRunId: string;
    readonly attemptOrdinal: number;
    readonly distinctRunCountForEntity: number;
  }>;
  fetchSlotRollup(run: string, slot: number, policy: V22RollupPolicy): Promise<V22SlotRollupDto>;
  fetchCourseCatalog(course: string, nowMs?: number): Promise<V22CourseCatalogDto>;
  fetchCohortRoster(cohort: string): Promise<V22CohortRosterDto>;
  fetchMistakeGaps(opts?: { readonly includeCleared?: boolean; readonly targetKey?: string | null }): Promise<readonly V22MistakeGapDto[]>;
  recordCalibration(input: {
    readonly targetKey: string;
    readonly action: 'slip_exempt' | 'shelved' | 'reactivate';
    readonly targetEventSeq?: number | null;
    readonly occurredAtMs?: number;
  }): Promise<{ readonly eventSeq: number; readonly effectiveOccurredAt: number }>;
  exportLearningPackZip(opts?: { readonly course?: string | null; readonly cohort?: string | null }): Promise<Uint8Array>;
  runPersonalSelfStudy(input: {
    readonly action: 'author_and_start' | 'submit_and_release';
    readonly payload: Readonly<Record<string, unknown>>;
  }): Promise<{ readonly runId?: string; readonly view: V22InteractionViewDto; readonly gaps?: readonly V22MistakeGapDto[] }>;
  createAdminBackup(label: string): Promise<V22AdminBackupManifestDto>;
  restoreAdminBackup(backupId: string): Promise<{ readonly restored: boolean; readonly backupId: string }>;
  queryMcp(q: string): Promise<readonly string[]>;
}

export function createV22PortalClient(options: V22PortalClientOptions): V22PortalClient {
  const base = options.baseUrl.replace(/\/+$/, '');
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);

  function buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (options.bearerToken) {
      headers.authorization = `Bearer ${options.bearerToken}`;
    }
    return headers;
  }

  async function postJson<T>(path: string, payload: Readonly<Record<string, unknown>>): Promise<T> {
    const res = await fetchFn(`${base}${path}`, {
      method: 'POST',
      credentials: 'include',
      headers: buildHeaders(),
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new V22HttpError(res.status, path);
    }
    const raw = await res.text();
    return JSON.parse(raw) as T;
  }

  async function postBinary(path: string, payload: Readonly<Record<string, unknown>>): Promise<Uint8Array> {
    const res = await fetchFn(`${base}${path}`, {
      method: 'POST',
      credentials: 'include',
      headers: buildHeaders(),
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new V22HttpError(res.status, path);
    }
    const buf = await res.arrayBuffer();
    return new Uint8Array(buf);
  }

  return {
    loginSpaceSession(input) {
      if (input.linkToken !== undefined) {
        return postJson('/session', {
          space: input.space,
          id: input.id,
          linkToken: input.linkToken,
        });
      }
      return postJson('/session', {
        space: input.space,
        id: input.id,
        password: input.password ?? '',
        credential: input.credential ?? '',
      });
    },
    loginSpacePasswordOnly(input) {
      return postJson('/space/session', {
        space: input.space,
        ...(input.id ? { id: input.id } : {}),
        ...(input.loginName ? { loginName: input.loginName } : {}),
        credential: input.credential,
      });
    },
    loginPersonalSingleSession(input) {
      return postJson('/personal/session', { id: input.id, password: input.password });
    },
    fetchCurrentSession() {
      return postJson('/session/current', {});
    },
    fetchPortalSnapshot(nowMs) {
      return postJson('/portal/snapshot', { nowMs: nowMs ?? Date.now() });
    },
    async logout() {
      await postJson('/logout', {});
    },
    fetchInteractionView(runId) {
      return postJson('/view/interaction', { run: runId });
    },
    recordDraftProgress(input) {
      return postJson('/draft/progress', {
        run: input.run,
        slot: input.slot,
        answerText: input.answerText ?? '',
        studentFlag: input.studentFlag,
        activeDeltaSec: input.activeDeltaSec ?? 0,
      });
    },
    dispatchCommand(run, nonce, command) {
      return postJson('/write', { run, nonce, command });
    },
    submitExamAnswers(input) {
      return postJson('/exam/submit', {
        run: input.run,
        nonce: input.nonce,
        answers: input.answers,
        seal: input.seal ?? true,
      });
    },
    submitSelfReview(run, slot, bp) {
      return postJson('/exam/self-review', { run, slot, bp });
    },
    submitReflection(input) {
      return postJson('/exam/reflect', {
        run: input.run,
        slot: input.slot,
        stuckAt: input.stuckAt,
        errorCause: input.errorCause,
        noteText: input.noteText,
        redPenInk: input.redPenInk ?? '',
      });
    },
    startWrongPracticeRedo(input) {
      return postJson('/exam/redo', {
        sourceRun: input.sourceRun,
        newRun: input.newRun,
        useLatestRevision: input.useLatestRevision,
      });
    },
    fetchSlotRollup(run, slot, policy) {
      return postJson('/exam/rollup', { run, slot, policy });
    },
    fetchCourseCatalog(course, nowMs) {
      return postJson('/course/catalog', { course, nowMs: nowMs ?? Date.now() });
    },
    fetchCohortRoster(cohort) {
      return postJson('/cohort/roster', { cohort });
    },
    fetchMistakeGaps(opts = {}) {
      return postJson('/facets/gaps', {
        includeCleared: opts.includeCleared ?? true,
        targetKey: opts.targetKey ?? null,
      });
    },
    recordCalibration(input) {
      return postJson('/calibrate', {
        targetKey: input.targetKey,
        action: input.action,
        targetEventSeq: input.targetEventSeq ?? null,
        occurredAtMs: input.occurredAtMs ?? Date.now(),
      });
    },
    exportLearningPackZip(opts = {}) {
      return postBinary('/pack/export', {
        course: opts.course ?? null,
        cohort: opts.cohort ?? null,
      });
    },
    runPersonalSelfStudy(input) {
      return postJson('/personal/self-study', {
        action: input.action,
        payload: input.payload,
      });
    },
    createAdminBackup(label) {
      return postJson('/admin/backup', { label });
    },
    restoreAdminBackup(backupId) {
      return postJson('/admin/restore', { backupId });
    },
    queryMcp(q) {
      return postJson('/mcp', { q });
    },
  };
}
