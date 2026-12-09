import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  rubricFinalRequestSchema,
  rubricRatingsProblem,
  rubricReviewSchema,
  rubricSchema,
  rubricSelfRequestSchema,
  type Rubric,
  type RubricReview,
} from '@tutor/contract';

/**
 * 宿主开放题量表评定持久化与存量旧卷公开量表只读回填底座：
 * - `host_question_rubric_reviews` 按 `(namespace_id, run_id, node_id)` 存储本人自评、AI 意见、最终裁定与在途任务；
 * - 对升级前已编译落库、缺失 `publicPayload.rubric` 的存量题目，从 `content_items.payload_json`
 *   只读提取 `restrictedAssets.question.rubric` 并经 `rubricSchema` 白名单校验回填，绝不混入答案或解析。
 */

export interface RubricReviewScope {
  readonly namespaceId: string;
  readonly runId: string;
  readonly nodeId: string;
}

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

export function ensureRubricReviewsSchema(db: Database.Database): void {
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
  const hasContentItemsTable = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'content_items'")
    .get();
  if (!hasContentItemsTable) return item.publicPayload;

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
