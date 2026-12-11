import { runIdToUuid } from './host-crypto-primitives.js';
import { eraseSubmittedEvidence, importedInkOwnership, inkArtifactRefSchema } from './host-submitted-evidence.js';
import { eraseQuestionLearning } from './host-question-learning.js';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { KERNEL_ID_PATTERN } from '@learning-kernel/core';
import type {
  ArtifactRef,
  DeliveryFact,
  DeliveryPayload,
  RunId,
} from '@learning-kernel/core';
import type { ErasureLedgerRecord, SqliteAuthorityStore } from '@ownclass/authority-store';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  eraseHostMemosForSubject,
  hostMemoOwnerKeyHash,
  tombstoneDeletedHostMemo,
  type HostMemoDurabilityStore,
} from './host-memo-store.js';
import { pruneHostMemoMedia } from './memo-media-service.js';

const SAFE_ARTIFACT_ID = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_REUSE_DEPTH = 32;

export const HOST_RUN_ERASURE_TABLES = Object.freeze([
  'host_frozen_draft_ink',
  'host_answer_draft_conflicts',
  'host_learning_answer_drafts',
  'host_submission_audit',
  'host_run_origins',
  'host_course_attempt_sources',
  'host_wrong_practice_operations',
  'host_question_rubric_reviews',
  'host_learning_attempts',
] as const);

export const HOST_SUBJECT_ERASURE_TABLES = Object.freeze([
  'host_lecture_events',
  'host_student_ai_connections',
  'host_student_ai_tasks',
  'host_answer_draft_conflicts',
  'host_submission_audit',
  'host_wrong_practice_operations',
  'host_student_passwords',
  'host_course_members',
  'host_assignment_students',
  'host_students',
] as const);

export const ERASURE_REGISTERED_TABLES = Object.freeze([
  ...new Set<string>([
    ...HOST_RUN_ERASURE_TABLES,
    ...HOST_SUBJECT_ERASURE_TABLES,
    // Delegated host run/subject erasure tables (host-blob-erasure + question-learning + submitted-evidence + memos)
    'host_lesson_redo_operations',
    'host_memos',
    'host_question_learning',
    'host_legacy_run_focus',
    'host_question_corrections',
    'host_legacy_response_metadata',
    'host_submitted_evidence',
    'host_native_submission_scratch',
    // Plane 1 kernel tables purged atomically by SqliteKernelStore forceKernelErasure
    'attempts',
    'command_idempotency',
    'erased_runs_queue',
    'eval_jobs',
    'facts',
    'outbox',
    'principal_bindings',
    'runs',
    'start_run_idempotency',
    'telemetry_events',
    // Plane 2 annotation.db tables purged by SqliteAnnotationStore erasure participant
    'historical_node_annotations',
    'node_annotations',
    // Plane 2 cognitive.db tables purged by SqliteCognitiveStore erasure participant
    'chat_session_transcripts',
    'experiment_assignments',
    'exploration_trails',
    'memory_auto_projections',
    'memory_user_overrides',
    'skill_execution_traces',
    'study_schedule_records',
  ]),
]);

export const ERASURE_EXEMPT_TABLES: Readonly<Record<string, string>> = Object.freeze({
  erasure_ledger:
    '权威单调擦除总账（authority.db）：记录 opaqueId / runId 墓碑水位以阻断旧备份恢复复活，绝不可随擦除自删。',
  erased_subject_owners:
    '已擦除主体单向 SHA-256 owner_key_hash 映射（authority.db）：用于在恢复旧快照时反查并重放宿主业务表擦除，不含明文学生身份。',
  run_erasure_origins:
    'Run 擦除世代起源登记表（authority.db）：为跨恢复世代的 Run 水位判定提供单调参照，仅存 opaqueId 与序号。',
  replica_registry:
    '副本参与者世代登记表（authority.db）：追踪需回执 PurgeAck 的参与者集合以确保擦除收敛，仅存 opaqueId 与世代号。',
  tool_invocation_consumptions:
    'At-Most-Once 外部工具调用幂等消费账本（authority.db）：防止备份恢复后外部副作用工具重放执行。',
});

type RunOwner = {
  readonly namespaceId: string;
  readonly learnerOpaqueId: string;
  readonly principalId: string;
  readonly specId: string;
  readonly originErasureSeq: number;
};

type ArtifactOwner = {
  readonly ref: ArtifactRef;
  readonly runIds: Set<RunId>;
};

type OwnershipIndex = {
  readonly runs: Map<RunId, RunOwner>;
  readonly principals: Map<string, string>;
  readonly currentOpaqueByPrincipal: Map<string, string>;
  readonly artifacts: Map<string, ArtifactOwner>;
  readonly erasedRunIds: Set<RunId>;
  readonly removedArtifacts: Set<string>;
};

type HostBlobErasureReport = {
  readonly targetedRunCount: number;
  readonly removedArtifactCount: number;
  readonly removedFileCount: number;
  readonly removedMemoCount: number;
  readonly removedMemoShareCount: number;
};

function principalKey(namespaceId: string, learnerOpaqueId: string): string {
  return `${namespaceId}\0${learnerOpaqueId}`;
}

function artifactKey(ref: ArtifactRef): string {
  return `${ref.driverId}\0${ref.artifactId}\0${ref.revision}`;
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
}

function supportedArtifactFilenames(ref: ArtifactRef): readonly string[] {
  if (!SAFE_ARTIFACT_ID.test(ref.artifactId) || ref.artifactId.includes('..')) return [];
  if (!Number.isInteger(ref.revision) || ref.revision < 1) return [];
  switch (ref.driverId) {
    case 'ownclass.ink':
      return [
        `${ref.artifactId}.r${ref.revision}.json.gz`,
        `${ref.artifactId}.r${ref.revision}.png`,
      ];
    case 'ownclass.annotation':
      return [`${ref.artifactId}.r${ref.revision}.ann.json`];
    default:
      return [];
  }
}

function resolveArtifactRef(
  payload: DeliveryPayload,
  deliveries: ReadonlyMap<string, DeliveryFact>,
  visited: ReadonlySet<string>,
  depth: number,
): ArtifactRef | null {
  switch (payload.kind) {
    case 'scalar':
    case 'explicit_blank':
      return null;
    case 'artifact_ref':
      return payload.ref;
    case 'reuse_delivery': {
      if (payload.frozenPayload !== undefined) {
        return payload.frozenPayload.kind === 'artifact_ref' ? payload.frozenPayload.ref : null;
      }
      if (depth >= MAX_REUSE_DEPTH || visited.has(payload.sourceDeliveryId)) return null;
      const source = deliveries.get(payload.sourceDeliveryId);
      if (!source || (payload.sourceRunId !== undefined && source.runId !== payload.sourceRunId)) return null;
      const sourceEntry = source.entries.find(entry => entry.slotId === payload.sourceSlotId);
      if (!sourceEntry) return null;
      const nextVisited = new Set(visited);
      nextVisited.add(payload.sourceDeliveryId);
      return resolveArtifactRef(sourceEntry.payload, deliveries, nextVisited, depth + 1);
    }
    default: {
      const _exhaustive: never = payload;
      return _exhaustive;
    }
  }
}

export class HostBlobErasure {
  private readonly root: string;
  private recoveryIndex: OwnershipIndex | null = null;

  constructor(
    private readonly handle: RestartableOwnClassKernel,
    blobDir: string,
    private readonly memoDurability: HostMemoDurabilityStore,
    private readonly authorityStore?: () => SqliteAuthorityStore,
  ) {
    fs.mkdirSync(path.resolve(blobDir), { recursive: true });
    this.root = fs.realpathSync(path.resolve(blobDir));
  }

  captureRecoverySnapshot(): void {
    this.recoveryIndex = this.captureOwnership();
    pruneHostMemoMedia(this.handle.app.kernel.store.db, this.root);
  }

  clearRecoverySnapshot(): void {
    this.recoveryIndex = null;
  }

  eraseLive(record: ErasureLedgerRecord): HostBlobErasureReport {
    return this.applyErasure(this.captureOwnership(), record, true);
  }

  replayRecoveryErasure(record: ErasureLedgerRecord): HostBlobErasureReport {
    if (!this.recoveryIndex) {
      throw new Error('Host blob recovery ownership was not captured before erasure replay.');
    }
    return this.applyErasure(this.recoveryIndex, record, false);
  }

  private captureOwnership(): OwnershipIndex {
    const db = this.handle.app.kernel.store.db;
    const hostOriginSeqByRun = new Map<string, number>();
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_run_origins'").get()) {
      const rowSchema = z.object({ run_id: z.string(), origin_erasure_seq: z.number().int().nonnegative() });
      for (const raw of db.prepare('SELECT run_id, origin_erasure_seq FROM host_run_origins').iterate()) {
        const parsed = rowSchema.safeParse(raw);
        if (parsed.success) hostOriginSeqByRun.set(parsed.data.run_id, parsed.data.origin_erasure_seq);
      }
    }
    const snapshot = this.handle.app.kernel.engine.exportPersistenceSnapshot();
    const runs = new Map<RunId, RunOwner>();
    for (const run of snapshot.runs) {
      runs.set(run.anchor.runId, {
        namespaceId: run.anchor.namespaceId,
        learnerOpaqueId: run.anchor.learnerOpaqueId,
        principalId: run.anchor.learnerId,
        specId: run.anchor.specId,
        originErasureSeq:
          this.authorityStore?.().getRunOriginErasureSeq(run.anchor.runId, run.anchor.namespaceId) ??
          hostOriginSeqByRun.get(run.anchor.runId) ??
          0,
      });
    }

    const principals = new Map<string, string>();
    const currentOpaqueByPrincipal = new Map<string, string>();
    for (const owner of runs.values()) {
      principals.set(principalKey(owner.namespaceId, owner.learnerOpaqueId), owner.principalId);
    }
    for (const binding of snapshot.principalBindings) {
      principals.set(
        principalKey(binding.namespaceId, binding.actorOpaqueId),
        binding.principalId,
      );
      currentOpaqueByPrincipal.set(principalKey(binding.namespaceId, binding.principalId), binding.actorOpaqueId);
    }

    const deliveries = new Map<string, DeliveryFact>();
    for (const fact of snapshot.facts) {
      if (fact.kind === 'delivery') deliveries.set(fact.factId, fact);
    }

    const artifacts = new Map<string, ArtifactOwner>();
    for (const delivery of deliveries.values()) {
      for (const entry of delivery.entries) {
        const ref = resolveArtifactRef(entry.payload, deliveries, new Set([delivery.factId]), 0);
        if (!ref || supportedArtifactFilenames(ref).length === 0) continue;
        const key = artifactKey(ref);
        const existing = artifacts.get(key);
        if (existing) {
          existing.runIds.add(delivery.runId);
        } else {
          artifacts.set(key, { ref, runIds: new Set([delivery.runId]) });
        }
      }
    }
    for (const row of importedInkOwnership(db)) {
      const delivery = deliveries.get(row.delivery_id);
      if (!delivery || delivery.runId !== row.run_id || runs.get(delivery.runId)?.namespaceId !== row.namespace_id) continue;
      const k = artifactKey(row.ref);
      const existing = artifacts.get(k);
      if (existing) existing.runIds.add(delivery.runId);
      else artifacts.set(k, { ref: row.ref, runIds: new Set([delivery.runId]) });
    }
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_frozen_draft_ink'").get()) {
      const draftBinding = z.object({ namespace_id: z.string(), ref_json: z.string(),
        run_id: z.custom<RunId>(id => typeof id === 'string' && KERNEL_ID_PATTERN.test(id)) });
      for (const raw of db.prepare('SELECT namespace_id,run_id,ref_json FROM host_frozen_draft_ink').iterate()) {
        const row = draftBinding.parse(raw);
        if (runs.get(row.run_id)?.namespaceId !== row.namespace_id) continue;
        const ref = inkArtifactRefSchema.parse(JSON.parse(row.ref_json));
        const key = artifactKey(ref);
        const existing = artifacts.get(key);
        if (existing) existing.runIds.add(row.run_id);
        else artifacts.set(key, { ref, runIds: new Set([row.run_id]) });
      }
    }
    return {
      runs,
      principals,
      currentOpaqueByPrincipal,
      artifacts,
      erasedRunIds: new Set(),
      removedArtifacts: new Set(),
    };
  }

  private applyErasure(
    index: OwnershipIndex,
    record: ErasureLedgerRecord,
    importLiveMemoState: boolean,
  ): HostBlobErasureReport {
    const targeted = new Set<RunId>();
    const { namespaceId, scope } = record;
    if (scope.scope === 'run') {
      const owner = index.runs.get(scope.runId);
      if (!owner || owner.namespaceId === namespaceId) targeted.add(scope.runId);
    } else {
      for (const [runId, owner] of index.runs) {
        if (
          owner.namespaceId === namespaceId &&
          owner.learnerOpaqueId === scope.learnerOpaqueId &&
          owner.originErasureSeq <= scope.erasedThroughSeq
        ) {
          targeted.add(runId);
        }
      }
      for (const origin of this.authorityStore?.().listRunOrigins(namespaceId, scope.learnerOpaqueId) ?? []) {
        if (origin.originErasureSeq <= scope.erasedThroughSeq) targeted.add(origin.runId);
      }
    }
    const db = this.handle.app.kernel.store.db;
    let removedMemoCount = 0;
    let removedMemoShareCount = 0;
    const tables = new Set(z.array(z.string()).parse(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all()));
    if (scope.scope === 'subject' && tables.has('host_run_origins')) {
      const storedOrigins = z
        .array(z.object({ run_id: z.custom<RunId>(id => typeof id === 'string' && KERNEL_ID_PATTERN.test(id)), origin_erasure_seq: z.number().int().nonnegative() }))
        .parse(
          db
            .prepare('SELECT run_id, origin_erasure_seq FROM host_run_origins WHERE namespace_id = ? AND learner_opaque_id = ?')
            .all(namespaceId, scope.learnerOpaqueId),
        );
      for (const row of storedOrigins) {
        if (row.origin_erasure_seq <= scope.erasedThroughSeq) targeted.add(row.run_id);
      }
    }
    db.transaction(() => {
      const targetedRuns = JSON.stringify([...targeted]);
      const runSelector = 'IN (SELECT value FROM json_each(?))';
      if (scope.scope === 'subject' && tables.has('host_learning_attempts')) {
        const key = principalKey(namespaceId, scope.learnerOpaqueId);
        if (!index.principals.has(key)) {
          const owners = z.array(z.string()).parse(db.prepare(`SELECT DISTINCT attempt.student_id
            FROM host_learning_attempts AS attempt JOIN host_students AS student
              ON student.student_id = attempt.student_id AND student.namespace_id = attempt.namespace_id
            WHERE attempt.namespace_id = ? AND attempt.run_id ${runSelector}`).pluck().all(namespaceId, targetedRuns));
          if (owners.length === 1 && owners[0]) index.principals.set(key, owners[0]);
        }
      }

      const candidateWrongSpecs = new Set<string>();
      for (const runId of targeted) {
        const specId = index.runs.get(runId)?.specId;
        if (specId?.startsWith('wrong_')) candidateWrongSpecs.add(specId);
      }
      if (tables.has('runs') && targeted.size > 0) {
        const dbSpecIds = z.array(z.string()).parse(
          db.prepare(`SELECT DISTINCT spec_id FROM runs WHERE namespace_id = ? AND run_id ${runSelector}`).pluck().all(namespaceId, targetedRuns),
        );
        for (const specId of dbSpecIds) {
          if (specId.startsWith('wrong_')) candidateWrongSpecs.add(specId);
        }
      }

      for (const table of HOST_RUN_ERASURE_TABLES) {
        if (tables.has(table)) db.prepare(`DELETE FROM ${table} WHERE namespace_id = ? AND run_id ${runSelector}`).run(namespaceId, targetedRuns);
      }
      if (scope.scope === 'subject' && tables.has('host_run_origins')) {
        db.prepare(
          'DELETE FROM host_run_origins WHERE namespace_id = ? AND learner_opaque_id = ? AND origin_erasure_seq <= ?',
        ).run(namespaceId, scope.learnerOpaqueId, scope.erasedThroughSeq);
      }
      if (tables.has('host_wrong_practice_sources') && candidateWrongSpecs.size > 0) {
        const deleteWrongSource = db.prepare('DELETE FROM host_wrong_practice_sources WHERE namespace_id = ? AND spec_id = ?');
        for (const specId of candidateWrongSpecs) {
          const stillReferenced = [...index.runs].some(
            ([rId, owner]) =>
              owner.namespaceId === namespaceId &&
              owner.specId === specId &&
              !targeted.has(rId) &&
              !index.erasedRunIds.has(rId),
          );
          if (!stillReferenced) {
            deleteWrongSource.run(namespaceId, specId);
          }
        }
      }
      if (tables.has('host_student_ai_tasks') && targeted.size > 0) {
        const aiTaskCols = new Set(
          z.array(z.object({ name: z.string() })).parse(db.prepare("PRAGMA table_info('host_student_ai_tasks')").all()).map(c => c.name),
        );
        if (aiTaskCols.has('run_id')) {
          db.prepare(`DELETE FROM host_student_ai_tasks WHERE namespace_id = ? AND run_id ${runSelector}`).run(namespaceId, targetedRuns);
        }
        if (aiTaskCols.has('attempt_id')) {
          const attemptRefs = JSON.stringify([...targeted, ...[...targeted].map(r => runIdToUuid(r))]);
          db.prepare(`DELETE FROM host_student_ai_tasks WHERE namespace_id = ? AND attempt_id ${runSelector}`).run(namespaceId, attemptRefs);
        }
      }
      if (tables.has('host_lesson_redo_operations')) {
        db.prepare(`DELETE FROM host_lesson_redo_operations WHERE namespace_id = ?
          AND (previous_run_id ${runSelector} OR next_run_id ${runSelector})`).run(namespaceId, targetedRuns, targetedRuns);
      }
      for (const runId of targeted) {
        eraseQuestionLearning(db, namespaceId, runId);
        eraseSubmittedEvidence(db, namespaceId, runId);
      }
      const memoIds = z.array(z.string()).parse(db.prepare(`SELECT memo_id FROM host_memos WHERE namespace_id = ? AND run_id ${runSelector}`)
        .pluck().all(namespaceId, targetedRuns));
      for (const id of memoIds) {
        this.memoDurability.tombstoneDeletedMemo(id);
        tombstoneDeletedHostMemo(db, id);
      }
      removedMemoShareCount += db.prepare(`DELETE FROM host_memo_shares WHERE namespace_id = ?
        AND memo_id IN (SELECT value FROM json_each(?))`).run(namespaceId, JSON.stringify(memoIds)).changes;
      removedMemoCount += db.prepare(`DELETE FROM host_memos WHERE namespace_id = ? AND run_id ${runSelector}`).run(namespaceId, targetedRuns).changes;

      if (scope.scope === 'subject') {
        const authority = this.authorityStore?.();
        const key = principalKey(namespaceId, scope.learnerOpaqueId);
        let principalId = index.principals.get(key);
        if (principalId === undefined) {
          const ownerHash = authority?.getErasedSubjectOwner(namespaceId, scope.learnerOpaqueId);
          if (ownerHash !== undefined) {
            const students = z.array(z.string()).parse(db.prepare('SELECT student_id FROM host_students WHERE namespace_id = ?')
              .pluck().all(namespaceId));
            principalId = students.find(studentId => hostMemoOwnerKeyHash(namespaceId, studentId) === ownerHash);
            if (principalId !== undefined) index.principals.set(key, principalId);
          }
        }
        if (principalId === undefined) return;
        // Older backups may contain the account and its sessions but predate the first opaque ID allocation.
        authority?.rememberErasedSubjectOwner(namespaceId, scope.learnerOpaqueId, hostMemoOwnerKeyHash(namespaceId, principalId));
        const removed = eraseHostMemosForSubject(db, this.memoDurability, {
          namespaceId,
          principalId,
          erasedThroughSeq: scope.erasedThroughSeq,
          importLiveState: importLiveMemoState,
        });
        removedMemoCount += removed.removedMemoCount;
        removedMemoShareCount += removed.removedMemoShareCount;
        const retainedEnrollment = [...index.runs].some(([runId, owner]) => owner.namespaceId === namespaceId
          && owner.principalId === principalId && !targeted.has(runId) && !index.erasedRunIds.has(runId));
        const currentOpaqueId = index.currentOpaqueByPrincipal.get(principalKey(namespaceId, principalId));
        if (retainedEnrollment || (currentOpaqueId && currentOpaqueId !== scope.learnerOpaqueId)) return;
        const student = db.prepare('SELECT created_at FROM host_students WHERE namespace_id = ? AND student_id = ?').pluck().get(namespaceId, principalId);
        if (typeof student === 'string' && Date.parse(student) > record.acceptedAtMs) return;
        for (const table of HOST_SUBJECT_ERASURE_TABLES) {
          if (tables.has(table)) db.prepare(`DELETE FROM ${table} WHERE namespace_id = ? AND student_id = ?`).run(namespaceId, principalId);
        }
        if (tables.has('host_wrong_practice_sources')) {
          const activeWrongSpecs = new Set(
            [...index.runs]
              .filter(([rId, owner]) => owner.namespaceId === namespaceId && !targeted.has(rId) && !index.erasedRunIds.has(rId) && owner.specId.startsWith('wrong_'))
              .map(([, owner]) => owner.specId),
          );
          const storedWrongSpecs = z.array(z.string()).parse(
            db.prepare('SELECT DISTINCT spec_id FROM host_wrong_practice_sources WHERE namespace_id = ?').pluck().all(namespaceId),
          );
          const deleteWrongSource = db.prepare('DELETE FROM host_wrong_practice_sources WHERE namespace_id = ? AND spec_id = ?');
          for (const specId of storedWrongSpecs) {
            if (!activeWrongSpecs.has(specId)) deleteWrongSource.run(namespaceId, specId);
          }
        }
        db.prepare('DELETE FROM host_kv_prefs WHERE namespace_id = ? AND scope_id = ?').run(namespaceId, principalId);
        db.prepare("DELETE FROM host_sessions WHERE namespace_id = ? AND subject_type = 'student' AND subject_id = ?").run(namespaceId, principalId);
      }
    }).immediate();
    for (const runId of targeted) index.erasedRunIds.add(runId);

    let removedArtifactCount = 0;
    let removedFileCount = pruneHostMemoMedia(this.handle.app.kernel.store.db, this.root);
    for (const [key, artifact] of index.artifacts) {
      if (index.removedArtifacts.has(key) || artifact.runIds.size === 0) continue;
      if (![...artifact.runIds].every(runId => index.erasedRunIds.has(runId))) continue;
      for (const filename of supportedArtifactFilenames(artifact.ref)) {
        if (this.removeSafeFile(filename)) removedFileCount += 1;
      }
      index.removedArtifacts.add(key);
      removedArtifactCount += 1;
    }
    return {
      targetedRunCount: targeted.size,
      removedArtifactCount,
      removedFileCount,
      removedMemoCount,
      removedMemoShareCount,
    };
  }

  private removeSafeFile(filename: string): boolean {
    const target = path.resolve(this.root, filename);
    if (!target.startsWith(this.root + path.sep)) {
      throw new Error('Resolved artifact path escaped blobDir.');
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(target);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return false;
      throw error;
    }
    if (stat.isDirectory()) throw new Error('Artifact path unexpectedly resolves to a directory.');
    fs.unlinkSync(target);
    return true;
  }
}
