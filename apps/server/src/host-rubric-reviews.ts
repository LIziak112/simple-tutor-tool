import type { ActorOpaqueId, NamespaceId } from '@learning-kernel/core';
import type { SqliteCognitiveStore } from '@ownclass/cognitive-core';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  AI_REPLY_MAX_CHARS,
  aiContextSnapshotSchema,
  aiMessageSchema,
  aiTaskPublicSchema,
  rubricFinalRequestSchema,
  rubricOpinionBlockOf,
  rubricRatingsProblem,
  rubricReviewSchema,
  rubricSchema,
  rubricSelfRequestSchema,
  type Rubric,
  type RubricReview,
} from '@tutor/contract';
import { runIdToUuid } from './host-crypto-primitives.js';
import { hasCachedSqliteTable, registerInitializedSqliteTables } from './host-stagec-kv.js';

/**
 * 宿主开放题量表评定持久化、AI 量表参谋回信幂等同步与存量旧卷公开量表只读回填底座：
 * - `host_question_rubric_reviews` 按 `(namespace_id, run_id, node_id)` 存储本人自评、AI 意见、最终裁定与在途任务；
 * - 从 `cognitiveStore` 幂等同步 `purpose === 'rubric_opinion'` 的正式 AI 任务结果，剥离原始 JSON 围栏块并防死锁释放 `pending_task_id`；
 * - 对升级前已编译落库、缺失 `publicPayload.rubric` 的存量题目，从 `content_items.payload_json`
 *   只读提取 `restrictedAssets.question.rubric` 并经 `rubricSchema` 白名单校验回填，绝不混入答案或解析。
 */

export interface RubricReviewScope {
  readonly namespaceId: string;
  readonly runId: string;
  readonly nodeId: string;
}

const storedFormalAiRubricTranscriptSchema = z
  .object({
    kind: z.literal('formal_ai_task'),
    schemaVersion: z.literal(1),
    mutationId: z.string().min(1),
    task: aiTaskPublicSchema,
    contextSnapshot: aiContextSnapshotSchema,
    messages: z.array(aiMessageSchema),
  })
  .passthrough();

type StoredFormalAiRubricTranscript = z.infer<typeof storedFormalAiRubricTranscriptSchema>;

const storedRowSchema = z.object({
  node_id: z.string().min(1),
  self_json: z.string().nullable(),
  agent_json: z.string().nullable(),
  final_json: z.string().nullable(),
  pending_task_id: z.string().nullable(),
  updated_at: z.string().min(1),
});

const singleStoredRowSchema = storedRowSchema.omit({ node_id: true });

const contentItemPayloadRowSchema = z.object({
  payload_json: z.string(),
});

const storedContentItemRubricSchema = z.object({
  publicPayload: z
    .object({
      rubric: z.unknown().optional(),
    })
    .optional(),
  restrictedAssets: z
    .object({
      question: z
        .object({
          rubric: z.unknown().optional(),
        })
        .optional(),
    })
    .optional(),
});

const runLookupRowSchema = z.object({
  run_id: z.string().min(1),
  spec_id: z.string().min(1),
  spec_version: z.string().min(1),
});

const compiledSpecNodesSchema = z.object({
  nodes: z.array(
    z.object({
      nodeId: z.string().min(1),
      slots: z.array(
        z.object({
          itemRef: z
            .object({
              itemId: z.string().min(1),
              version: z.string().min(1),
            })
            .optional(),
        }),
      ),
    }),
  ),
});

const agentOpinionWriteSchema = z
  .object({
    ratings: z
      .array(
        z
          .object({
            id: z.string().min(1),
            level: z.number().int().min(1).max(4),
            evidence: z.string().max(300).optional(),
          })
          .strict(),
      )
      .min(1),
    note: z.string().max(300),
    taskId: z.uuid().optional(),
  })
  .strict();

export type AgentRubricOpinionInput = z.infer<typeof agentOpinionWriteSchema>;

export type SaveRubricReviewResult =
  | { readonly ok: true; readonly review: RubricReview }
  | {
      readonly ok: false;
      readonly status: 400 | 409;
      readonly code: 'VALIDATION_ERROR' | 'RUBRIC_CONFLICT';
      readonly message: string;
    };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const rubricReviewsInitializedDbs = new WeakSet<Database.Database>();

function hasSqliteTable(db: Database.Database, tableName: string): boolean {
  return hasCachedSqliteTable(db, tableName);
}

export function ensureRubricReviewsSchema(db: Database.Database): void {
  if (rubricReviewsInitializedDbs.has(db)) {
    return;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS host_question_rubric_reviews (
      namespace_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      self_json TEXT,
      agent_json TEXT,
      final_json TEXT,
      pending_task_id TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (namespace_id, run_id, node_id)
    );
  `);
  rubricReviewsInitializedDbs.add(db);
  registerInitializedSqliteTables(db, ['host_question_rubric_reviews']);
}

export function backfillLegacyPublicQuestionRubric(
  db: Database.Database,
  item: {
    readonly namespaceId: string;
    readonly itemId: string;
    readonly version: string;
    readonly kind: string;
    readonly publicPayload: unknown;
  },
): unknown {
  if (!item.kind.startsWith('ownclass.question.')) return item.publicPayload;
  if (!isPlainRecord(item.publicPayload) || item.publicPayload['rubric'] !== undefined) {
    return item.publicPayload;
  }
  if (!hasSqliteTable(db, 'content_items')) return item.publicPayload;

  const rawRow = db
    .prepare(
      'SELECT payload_json FROM content_items WHERE namespace_id = ? AND item_id = ? AND version = ?',
    )
    .get(item.namespaceId, item.itemId, item.version);
  const row = contentItemPayloadRowSchema.safeParse(rawRow);
  if (!row.success) return item.publicPayload;

  try {
    const parsedPayload: unknown = JSON.parse(row.data.payload_json);
    const envelope = storedContentItemRubricSchema.safeParse(parsedPayload);
    if (!envelope.success) return item.publicPayload;
    const rawRubric = envelope.data.restrictedAssets?.question?.rubric;
    if (rawRubric === undefined) return item.publicPayload;
    const checked = rubricSchema.safeParse(rawRubric);
    if (!checked.success) return item.publicPayload;
    return {
      ...item.publicPayload,
      rubric: checked.data,
    };
  } catch {
    return item.publicPayload;
  }
}

function parseJsonColumn(raw: string | null): unknown {
  if (raw === null) return null;
  const parsed: unknown = JSON.parse(raw);
  return parsed;
}

function projectRubricReview(
  rubric: Rubric,
  row: z.infer<typeof singleStoredRowSchema> | undefined,
): RubricReview {
  return rubricReviewSchema.parse({
    rubric,
    self: row ? parseJsonColumn(row.self_json) : null,
    agent: row ? parseJsonColumn(row.agent_json) : null,
    final: row ? parseJsonColumn(row.final_json) : null,
    pendingAgentTaskId: row?.pending_task_id ?? null,
  });
}

export function readQuestionRubricReview(
  db: Database.Database,
  scope: RubricReviewScope,
  rubric: Rubric,
): RubricReview {
  ensureRubricReviewsSchema(db);
  const raw = db
    .prepare(
      `SELECT self_json, agent_json, final_json, pending_task_id, updated_at
       FROM host_question_rubric_reviews
       WHERE namespace_id = ? AND run_id = ? AND node_id = ?`,
    )
    .get(scope.namespaceId, scope.runId, scope.nodeId);
  const row = raw ? singleStoredRowSchema.parse(raw) : undefined;
  return projectRubricReview(rubric, row);
}

export function readRunRubricReviews(
  db: Database.Database,
  namespaceId: string,
  runId: string,
  rubricByNodeId: Readonly<Record<string, Rubric>>,
): Record<string, RubricReview> {
  ensureRubricReviewsSchema(db);
  const rows = z
    .array(storedRowSchema)
    .parse(
      db
        .prepare(
          `SELECT node_id, self_json, agent_json, final_json, pending_task_id, updated_at
           FROM host_question_rubric_reviews
           WHERE namespace_id = ? AND run_id = ?`,
        )
        .all(namespaceId, runId),
    );
  const byNode = new Map(rows.map((row) => [row.node_id, row]));
  const out: Record<string, RubricReview> = {};
  for (const [nodeId, rubric] of Object.entries(rubricByNodeId)) {
    out[nodeId] = projectRubricReview(rubric, byNode.get(nodeId));
  }
  return out;
}

export function saveSelfRubricReview(
  db: Database.Database,
  scope: RubricReviewScope,
  rubric: Rubric,
  rawInput: unknown,
  nowIso: string,
): SaveRubricReviewResult {
  ensureRubricReviewsSchema(db);
  const parsed = rubricSelfRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues[0]?.message ?? '量表自评参数无效。',
    };
  }
  const problem = rubricRatingsProblem(rubric, parsed.data.ratings);
  if (problem !== null) {
    return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: problem };
  }
  const selfAssessment = {
    source: 'self' as const,
    ratings: parsed.data.ratings,
    note: parsed.data.note,
    at: nowIso,
  };
  return db.transaction(() => {
    db.prepare(
      `INSERT INTO host_question_rubric_reviews
        (namespace_id, run_id, node_id, self_json, agent_json, final_json, pending_task_id, updated_at)
       VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?)
       ON CONFLICT(namespace_id, run_id, node_id)
       DO UPDATE SET self_json = excluded.self_json, updated_at = excluded.updated_at`,
    ).run(scope.namespaceId, scope.runId, scope.nodeId, JSON.stringify(selfAssessment), nowIso);
    return { ok: true as const, review: readQuestionRubricReview(db, scope, rubric) };
  })();
}

export function saveFinalRubricReview(
  db: Database.Database,
  scope: RubricReviewScope,
  rubric: Rubric,
  rawInput: unknown,
  nowIso: string,
): SaveRubricReviewResult {
  ensureRubricReviewsSchema(db);
  const parsed = rubricFinalRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues[0]?.message ?? '量表裁定参数无效。',
    };
  }
  return db.transaction((): SaveRubricReviewResult => {
    const current = readQuestionRubricReview(db, scope, rubric);
    let ratings = parsed.data.ratings;
    if (parsed.data.decision === 'self') {
      if (!current.self) {
        return {
          ok: false,
          status: 409,
          code: 'RUBRIC_CONFLICT',
          message: '尚未完成本人自评，无法直接保留自评。',
        };
      }
      ratings = current.self.ratings;
    } else if (parsed.data.decision === 'agent') {
      if (!current.agent) {
        return {
          ok: false,
          status: 409,
          code: 'RUBRIC_CONFLICT',
          message: '尚未收到 AI 量表意见，无法采纳意见。',
        };
      }
      ratings = current.agent.ratings;
    } else if (!ratings) {
      return {
        ok: false,
        status: 400,
        code: 'VALIDATION_ERROR',
        message: '自行改写裁定必须提供完整各项档位。',
      };
    }

    const problem = rubricRatingsProblem(rubric, ratings);
    if (problem !== null) {
      return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: problem };
    }

    const finalAdjudication = {
      decision: parsed.data.decision,
      ratings,
      note: parsed.data.note,
      at: nowIso,
    };
    db.prepare(
      `INSERT INTO host_question_rubric_reviews
        (namespace_id, run_id, node_id, self_json, agent_json, final_json, pending_task_id, updated_at)
       VALUES (?, ?, ?, NULL, NULL, ?, NULL, ?)
       ON CONFLICT(namespace_id, run_id, node_id)
       DO UPDATE SET final_json = excluded.final_json, updated_at = excluded.updated_at`,
    ).run(scope.namespaceId, scope.runId, scope.nodeId, JSON.stringify(finalAdjudication), nowIso);
    return { ok: true, review: readQuestionRubricReview(db, scope, rubric) };
  })();
}

export function saveAgentRubricOpinion(
  db: Database.Database,
  scope: RubricReviewScope,
  rubric: Rubric,
  rawInput: unknown,
  nowIso: string,
): SaveRubricReviewResult {
  ensureRubricReviewsSchema(db);
  const parsed = agentOpinionWriteSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      code: 'VALIDATION_ERROR',
      message: parsed.error.issues[0]?.message ?? 'AI 量表意见格式无效。',
    };
  }
  const problem = rubricRatingsProblem(rubric, parsed.data.ratings);
  if (problem !== null) {
    return { ok: false, status: 400, code: 'VALIDATION_ERROR', message: problem };
  }
  const agentAssessment = {
    source: 'agent' as const,
    ratings: parsed.data.ratings,
    note: parsed.data.note,
    at: nowIso,
    ...(parsed.data.taskId !== undefined ? { taskId: parsed.data.taskId } : {}),
  };
  return db.transaction(() => {
    db.prepare(
      `INSERT INTO host_question_rubric_reviews
        (namespace_id, run_id, node_id, self_json, agent_json, final_json, pending_task_id, updated_at)
       VALUES (?, ?, ?, NULL, ?, NULL, NULL, ?)
       ON CONFLICT(namespace_id, run_id, node_id)
       DO UPDATE SET
         agent_json = excluded.agent_json,
         pending_task_id = CASE
           WHEN pending_task_id IS NULL OR pending_task_id = ? THEN NULL
           ELSE pending_task_id
         END,
         updated_at = excluded.updated_at`,
    ).run(
      scope.namespaceId,
      scope.runId,
      scope.nodeId,
      JSON.stringify(agentAssessment),
      nowIso,
      parsed.data.taskId ?? '',
    );
    return { ok: true as const, review: readQuestionRubricReview(db, scope, rubric) };
  })();
}

export function setPendingRubricAgentTask(
  db: Database.Database,
  scope: RubricReviewScope,
  pendingTaskId: string | null,
  nowIso: string,
): void {
  ensureRubricReviewsSchema(db);
  if (pendingTaskId !== null) {
    z.uuid().parse(pendingTaskId);
  }
  db.prepare(
    `INSERT INTO host_question_rubric_reviews
      (namespace_id, run_id, node_id, self_json, agent_json, final_json, pending_task_id, updated_at)
     VALUES (?, ?, ?, NULL, NULL, NULL, ?, ?)
     ON CONFLICT(namespace_id, run_id, node_id)
     DO UPDATE SET pending_task_id = excluded.pending_task_id, updated_at = excluded.updated_at`,
  ).run(scope.namespaceId, scope.runId, scope.nodeId, pendingTaskId, nowIso);
}

export function clearPendingRubricAgentTaskByTaskId(
  db: Database.Database,
  namespaceId: string,
  taskId: string,
  nowIso: string,
): number {
  ensureRubricReviewsSchema(db);
  const res = db
    .prepare(
      `UPDATE host_question_rubric_reviews
       SET pending_task_id = NULL, updated_at = ?
       WHERE namespace_id = ? AND pending_task_id = ?`,
    )
    .run(nowIso, namespaceId, taskId);
  return res.changes;
}

function normalizeUnclosedRubricOpinionFence(markdown: string): string {
  const normalized = markdown.replace(/\r\n?/g, '\n');
  let inRubricFence = false;
  for (const line of normalized.split('\n')) {
    if (!inRubricFence && /^[ \t]*```rubric-opinion[^\n]*$/.test(line)) {
      inRubricFence = true;
    } else if (inRubricFence && /^[ \t]*```[ \t]*$/.test(line)) {
      inRubricFence = false;
    }
  }
  return inRubricFence ? `${normalized.trimEnd()}\n\`\`\`` : normalized;
}

function formatRubricOpinionReadableSummary(
  rubric: Rubric,
  opinion: {
    readonly ratings: readonly {
      readonly id: string;
      readonly level: number;
      readonly evidence?: string | undefined;
    }[];
    readonly note: string;
  },
): string {
  const titleById = new Map(rubric.items.map((item) => [item.id, item.title]));
  const lines = opinion.ratings.map((r) => {
    const title = titleById.get(r.id) ?? r.id;
    return r.evidence
      ? `- **${title}**：${r.level} / ${rubric.levels} 档（依据：${r.evidence}）`
      : `- **${title}**：${r.level} / ${rubric.levels} 档`;
  });
  if (opinion.note) {
    lines.push(`- **综合评语**：${opinion.note}`);
  }
  return `### 量表参谋评定意见\n${lines.join('\n')}`;
}

function resolveRunRowForAttempt(
  db: Database.Database,
  namespaceId: string,
  learnerOpaqueId: string | undefined,
  attemptId: string,
): z.infer<typeof runLookupRowSchema> | null {
  if (!hasSqliteTable(db, 'runs')) return null;
  const rawRows = learnerOpaqueId
    ? db
        .prepare(
          'SELECT run_id, spec_id, spec_version FROM runs WHERE namespace_id = ? AND learner_opaque_id = ?',
        )
        .all(namespaceId, learnerOpaqueId)
    : db
        .prepare('SELECT run_id, spec_id, spec_version FROM runs WHERE namespace_id = ?')
        .all(namespaceId);
  const rows = z.array(runLookupRowSchema).safeParse(rawRows);
  if (!rows.success) return null;
  return (
    rows.data.find((row) => row.run_id === attemptId || runIdToUuid(row.run_id) === attemptId) ??
    null
  );
}

function resolveNodeRubricFromKernelTables(
  db: Database.Database,
  namespaceId: string,
  runRow: z.infer<typeof runLookupRowSchema>,
  nodeId: string,
): Rubric | undefined {
  if (!hasSqliteTable(db, 'compiled_specs') || !hasSqliteTable(db, 'content_items')) {
    return undefined;
  }
  const specRow = z
    .object({ spec_json: z.string() })
    .safeParse(
      db
        .prepare(
          'SELECT spec_json FROM compiled_specs WHERE namespace_id = ? AND spec_id = ? AND version = ?',
        )
        .get(namespaceId, runRow.spec_id, runRow.spec_version),
    );
  if (!specRow.success) return undefined;
  try {
    const parsedSpec = compiledSpecNodesSchema.safeParse(JSON.parse(specRow.data.spec_json));
    if (!parsedSpec.success) return undefined;
    const node = parsedSpec.data.nodes.find((item) => item.nodeId === nodeId);
    const itemRef = node?.slots.find((slot) => slot.itemRef)?.itemRef;
    if (!itemRef) return undefined;
    const itemRow = contentItemPayloadRowSchema.safeParse(
      db
        .prepare(
          'SELECT payload_json FROM content_items WHERE namespace_id = ? AND item_id = ? AND version = ?',
        )
        .get(namespaceId, itemRef.itemId, itemRef.version),
    );
    if (!itemRow.success) return undefined;
    const parsedItem = storedContentItemRubricSchema.safeParse(JSON.parse(itemRow.data.payload_json));
    if (!parsedItem.success) return undefined;
    const rawRubric =
      parsedItem.data.publicPayload?.rubric ?? parsedItem.data.restrictedAssets?.question?.rubric;
    const checked = rubricSchema.safeParse(rawRubric);
    return checked.success ? checked.data : undefined;
  } catch {
    return undefined;
  }
}

export interface SyncRubricOpinionParams {
  readonly db: Database.Database;
  readonly cognitiveStore: SqliteCognitiveStore;
  readonly namespaceId: NamespaceId;
  readonly learnerOpaqueId?: ActorOpaqueId | undefined;
  readonly taskId: string;
  readonly nowIso: string;
  readonly runIdHint?: string | undefined;
  readonly rubricByNodeId?: Readonly<Record<string, Rubric>> | undefined;
}

export function syncRubricOpinionFromAiTranscript(params: SyncRubricOpinionParams): void {
  ensureRubricReviewsSchema(params.db);
  const txId = `ai_task_${params.taskId}`;
  const foundOwner =
    params.learnerOpaqueId !== undefined
      ? { namespaceId: params.namespaceId, learnerOpaqueId: params.learnerOpaqueId }
      : (() => {
          const rawOwner = params.cognitiveStore.findChatTranscriptOwner(txId);
          return rawOwner && rawOwner.namespaceId === params.namespaceId
            ? {
                namespaceId: params.namespaceId,
                learnerOpaqueId: rawOwner.learnerOpaqueId as ActorOpaqueId,
              }
            : null;
        })();
  if (!foundOwner) {
    clearPendingRubricAgentTaskByTaskId(params.db, params.namespaceId, params.taskId, params.nowIso);
    return;
  }

  const stored = params.cognitiveStore.getChatTranscript(
    params.namespaceId,
    foundOwner.learnerOpaqueId,
    txId,
  );
  if (!stored) {
    clearPendingRubricAgentTaskByTaskId(params.db, params.namespaceId, params.taskId, params.nowIso);
    return;
  }

  const parsedRecord = storedFormalAiRubricTranscriptSchema.safeParse(stored.content);
  if (!parsedRecord.success) return;
  const record: StoredFormalAiRubricTranscript = parsedRecord.data;
  if (record.contextSnapshot.purpose !== 'rubric_opinion') return;

  const status = record.task.status;
  if (
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'paused' ||
    status === 'uncertain'
  ) {
    clearPendingRubricAgentTaskByTaskId(params.db, params.namespaceId, record.task.id, params.nowIso);
    return;
  }
  if (status !== 'replied') return;

  let lastAssistantIdx = -1;
  for (let i = record.messages.length - 1; i >= 0; i -= 1) {
    if (record.messages[i]?.role === 'assistant') {
      lastAssistantIdx = i;
      break;
    }
  }
  if (lastAssistantIdx < 0) {
    clearPendingRubricAgentTaskByTaskId(params.db, params.namespaceId, record.task.id, params.nowIso);
    return;
  }

  const nodeId = record.task.questionId;
  const runRow =
    params.runIdHint !== undefined
      ? null
      : resolveRunRowForAttempt(
          params.db,
          params.namespaceId,
          foundOwner.learnerOpaqueId,
          record.task.attemptId,
        );
  const runId = params.runIdHint ?? runRow?.run_id ?? null;
  const rubric =
    params.rubricByNodeId?.[nodeId] ??
    record.contextSnapshot.rubric ??
    (runRow
      ? resolveNodeRubricFromKernelTables(params.db, params.namespaceId, runRow, nodeId)
      : undefined);

  if (!runId || !rubric) {
    clearPendingRubricAgentTaskByTaskId(params.db, params.namespaceId, record.task.id, params.nowIso);
    return;
  }

  const assistantMsg = record.messages[lastAssistantIdx]!;
  const normalizedMd = normalizeUnclosedRubricOpinionFence(assistantMsg.contentMd);
  const parsedBlock = rubricOpinionBlockOf(normalizedMd);

  const rewriteTranscriptMessage = (replacementBody: string) => {
    const trimmed = replacementBody.trim();
    const bounded = (trimmed.length > 0 ? trimmed : 'AI 参谋未返回结构化量表档位。').slice(
      0,
      AI_REPLY_MAX_CHARS,
    );
    if (bounded === assistantMsg.contentMd) return;
    const nextMessages = record.messages.map((msg, idx) =>
      idx === lastAssistantIdx ? { ...msg, contentMd: bounded } : msg,
    );
    const nextRecord = storedFormalAiRubricTranscriptSchema.parse({
      ...record,
      messages: nextMessages,
    });
    params.cognitiveStore.updateChatTranscript({
      namespaceId: params.namespaceId,
      learnerOpaqueId: foundOwner.learnerOpaqueId,
      transcriptId: txId,
      content: nextRecord,
    });
  };

  if (parsedBlock.kind === 'ok' && rubricRatingsProblem(rubric, parsedBlock.opinion.ratings) === null) {
    saveAgentRubricOpinion(
      params.db,
      { namespaceId: params.namespaceId, runId, nodeId },
      rubric,
      {
        ratings: parsedBlock.opinion.ratings,
        note: parsedBlock.opinion.note,
        taskId: record.task.id,
      },
      params.nowIso,
    );
    clearPendingRubricAgentTaskByTaskId(params.db, params.namespaceId, record.task.id, params.nowIso);
    const summaryMd = formatRubricOpinionReadableSummary(rubric, parsedBlock.opinion);
    rewriteTranscriptMessage(parsedBlock.rest ? `${parsedBlock.rest}\n\n${summaryMd}` : summaryMd);
    return;
  }

  if (parsedBlock.kind !== 'none') {
    rewriteTranscriptMessage(parsedBlock.rest);
  }
  clearPendingRubricAgentTaskByTaskId(params.db, params.namespaceId, record.task.id, params.nowIso);
}

export interface ReconcileRunRubricReviewsParams {
  readonly db: Database.Database;
  readonly cognitiveStore: SqliteCognitiveStore | undefined;
  readonly namespaceId: NamespaceId;
  readonly learnerOpaqueId: ActorOpaqueId | undefined;
  readonly runId: string;
  readonly attemptId: string;
  readonly rubricByNodeId: Readonly<Record<string, Rubric>>;
  readonly nowIso: string;
}

export function reconcileRunRubricReviewsFromAiTasks(params: ReconcileRunRubricReviewsParams): void {
  ensureRubricReviewsSchema(params.db);
  if (
    !params.cognitiveStore ||
    !params.learnerOpaqueId ||
    Object.keys(params.rubricByNodeId).length === 0
  ) {
    return;
  }
  const ownerId = params.learnerOpaqueId;
  const transcripts = params.cognitiveStore.listChatTranscriptRecords(
    params.namespaceId,
    ownerId,
    'ai_task_',
  );
  const matching: StoredFormalAiRubricTranscript[] = [];
  for (const row of transcripts) {
    const parsed = storedFormalAiRubricTranscriptSchema.safeParse(row.content);
    if (!parsed.success) continue;
    const rec = parsed.data;
    if (rec.contextSnapshot.purpose !== 'rubric_opinion') continue;
    if (rec.task.attemptId !== params.attemptId && rec.task.attemptId !== params.runId) continue;
    if (!params.rubricByNodeId[rec.task.questionId]) continue;
    matching.push(rec);
  }
  matching.sort(
    (a, b) =>
      a.task.createdAt.localeCompare(b.task.createdAt) ||
      a.task.updatedAt.localeCompare(b.task.updatedAt) ||
      a.task.id.localeCompare(b.task.id),
  );
  for (const rec of matching) {
    syncRubricOpinionFromAiTranscript({
      db: params.db,
      cognitiveStore: params.cognitiveStore,
      namespaceId: params.namespaceId,
      learnerOpaqueId: ownerId,
      taskId: rec.task.id,
      nowIso: params.nowIso,
      runIdHint: params.runId,
      rubricByNodeId: params.rubricByNodeId,
    });
  }

  const pendingRows = z
    .array(z.object({ pending_task_id: z.string().nullable() }))
    .parse(
      params.db
        .prepare(
          `SELECT pending_task_id
           FROM host_question_rubric_reviews
           WHERE namespace_id = ? AND run_id = ? AND pending_task_id IS NOT NULL`,
        )
        .all(params.namespaceId, params.runId),
    );
  for (const row of pendingRows) {
    if (!row.pending_task_id) continue;
    const exists = params.cognitiveStore.getChatTranscript(
      params.namespaceId,
      ownerId,
      `ai_task_${row.pending_task_id}`,
    );
    if (!exists) {
      clearPendingRubricAgentTaskByTaskId(
        params.db,
        params.namespaceId,
        row.pending_task_id,
        params.nowIso,
      );
    }
  }
}
