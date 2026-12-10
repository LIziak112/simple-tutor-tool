import type Database from 'better-sqlite3';
import { z } from 'zod';
import { studentCorrectionNoteSchema, studentFlagSchema, type StudentFlag } from '@tutor/contract';
import { hasCachedSqliteTable, registerInitializedSqliteTables } from './host-memo-store.js';

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const legacyFocus = count.nullable().transform(activeSec => ({ metric: 'legacy_focus' as const, version: null, activeSec }));
const legacyMetadata = z.object({
  fields: z.record(z.string(), z.union([z.string(), z.number(), z.null()])),
  reflections: z.array(z.object({
    noteId: z.string(), phase: z.enum(['scratch', 'correction', 'supplement']), revision: count,
    sealedAt: z.string().nullable(), stuckAt: z.string().nullable(), errorCause: z.string().nullable(),
  })),
});
const questionRow = z.object({
  source: z.enum(['v2_response', 'answer_draft']),
  active_sec: count.nullable(),
  answered_once: z.union([z.literal(0), z.literal(1)]),
  change_count: count.nullable(),
  student_flag: studentFlagSchema.nullable(),
  metadata_json: z.string().nullable().optional(),
});

interface QuestionScope {
  readonly namespaceId: string;
  readonly runId: string;
  readonly nodeId: string;
}
const key = ({ namespaceId, runId, nodeId }: QuestionScope) => [namespaceId, runId, nodeId] as const;

export function ensureQuestionLearningSchema(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS host_legacy_run_focus (
      namespace_id TEXT NOT NULL, run_id TEXT NOT NULL, active_sec INTEGER,
      PRIMARY KEY(namespace_id, run_id)
    );
    CREATE TABLE IF NOT EXISTS host_question_learning (
      namespace_id TEXT NOT NULL, run_id TEXT NOT NULL, node_id TEXT NOT NULL,
      source TEXT NOT NULL CHECK(source IN ('v2_response','answer_draft')),
      active_sec INTEGER, change_count INTEGER, student_flag TEXT, answered_once INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(namespace_id, run_id, node_id)
    );
    CREATE TABLE IF NOT EXISTS host_question_corrections (
      namespace_id TEXT NOT NULL, run_id TEXT NOT NULL, node_id TEXT NOT NULL,
      text TEXT NOT NULL, revision INTEGER NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY(namespace_id, run_id, node_id)
    );
    CREATE TABLE IF NOT EXISTS host_legacy_response_metadata (
      namespace_id TEXT NOT NULL, run_id TEXT NOT NULL, node_id TEXT NOT NULL, metadata_json TEXT NOT NULL,
      PRIMARY KEY(namespace_id, run_id, node_id)
    );
  `);
  registerInitializedSqliteTables(db, [
    'host_legacy_run_focus',
    'host_question_learning',
    'host_question_corrections',
    'host_legacy_response_metadata',
  ]);
}

export function restoreLegacyRunFocus(db: Database.Database, namespaceId: string, runId: string, activeSec: unknown) {
  db.prepare('INSERT OR IGNORE INTO host_legacy_run_focus (namespace_id, run_id, active_sec) VALUES (?,?,?)')
    .run(namespaceId, runId, count.safeParse(activeSec).data ?? null);
}

export function restoreLegacyQuestionLearning(
  db: Database.Database, scope: QuestionScope, facts: { activeSec: unknown; changeCount: unknown; studentFlag: unknown; legacyMetadata?: unknown },
) {
  db.prepare(`INSERT OR IGNORE INTO host_question_learning
    (namespace_id, run_id, node_id, source, active_sec, change_count, student_flag) VALUES (?,?,?,'v2_response',?,?,?)`)
    .run(...key(scope), count.safeParse(facts.activeSec).data ?? null, count.safeParse(facts.changeCount).data ?? null,
      studentFlagSchema.safeParse(facts.studentFlag).data ?? null);
  if (facts.legacyMetadata !== undefined) {
    const metadata = legacyMetadata.parse(facts.legacyMetadata);
    db.prepare('INSERT OR IGNORE INTO host_legacy_response_metadata VALUES (?,?,?,?)').run(...key(scope), JSON.stringify(metadata));
  }
}

function questionFacts(db: Database.Database, scope: QuestionScope) {
  return questionRow.optional().parse(db.prepare(`SELECT source, active_sec, change_count, student_flag, answered_once, m.metadata_json
    FROM host_question_learning q LEFT JOIN host_legacy_response_metadata m USING (namespace_id, run_id, node_id)
    WHERE q.namespace_id=? AND q.run_id=? AND q.node_id=?`).get(...key(scope)));
}

export function readQuestionLearning(db: Database.Database, scope: QuestionScope) {
  return projectQuestionLearning(questionFacts(db, scope));
}

function projectQuestionLearning(row: z.infer<typeof questionRow> | undefined) {
  const metadata = row?.metadata_json == null ? undefined : legacyMetadata.parse(JSON.parse(row.metadata_json));
  return {
    time: row?.source === 'v2_response' ? legacyFocus.parse(row.active_sec) : undefined,
    changeCount: row?.change_count ?? null,
    studentFlag: row?.student_flag ?? null,
    legacyHintsUsed: count.safeParse(metadata?.fields['hints_used']).data,
    legacyMetadata: metadata,
  };
}

export function readLearningFactsForRuns(db: Database.Database, namespaceId: string, runIds: readonly string[]) {
  const runs = JSON.stringify(runIds);
  const focus = z.array(z.object({ run_id: z.string(), active_sec: count.nullable() })).parse(db.prepare(`
    SELECT run_id,active_sec FROM host_legacy_run_focus WHERE namespace_id=? AND run_id IN (SELECT value FROM json_each(?))`)
    .all(namespaceId, runs));
  const questionFacts = questionRow.extend({ run_id: z.string(), node_id: z.string() }).array().parse(db.prepare(`
    SELECT q.run_id,q.node_id,source,active_sec,change_count,student_flag,answered_once,m.metadata_json
    FROM host_question_learning q LEFT JOIN host_legacy_response_metadata m USING (namespace_id, run_id, node_id)
    WHERE q.namespace_id=? AND q.run_id IN (SELECT value FROM json_each(?))`).all(namespaceId, runs));
  const byRun = new Map<string, Map<string, z.infer<typeof questionRow>>>();
  for (const row of questionFacts) {
    const nodes = byRun.get(row.run_id) ?? new Map();
    nodes.set(row.node_id, row);
    byRun.set(row.run_id, nodes);
  }
  const runFocus = new Map(focus.map(row => [row.run_id, legacyFocus.parse(row.active_sec)]));
  return { runFocus, questionLearning: (runId: string, nodeId: string) => projectQuestionLearning(byRun.get(runId)?.get(nodeId)) };
}

export function readLegacyRunFocus(db: Database.Database, namespaceId: string, runId: string) {
  const row = z.object({ active_sec: count.nullable() }).optional().parse(db.prepare(
    'SELECT active_sec FROM host_legacy_run_focus WHERE namespace_id=? AND run_id=?',
  ).get(namespaceId, runId));
  return row ? legacyFocus.parse(row.active_sec) : undefined;
}

/** Called within the answer draft CAS transaction, after the expected revision matches. */
export function recordDraftLearning(
  db: Database.Database, scope: QuestionScope, previousRevision: number, changed: boolean, hasAnswer: boolean, flag: StudentFlag | null | undefined,
) {
  const row = questionFacts(db, scope);
  if (row?.source === 'v2_response' || (!changed && flag === undefined)) return;
  // An existing draft predating collection does not prove the number of past edits.
  const edits = row ? row.change_count : previousRevision === 0 ? 0 : null;
  const changeCount = edits === null ? null : edits + Number(changed && row?.answered_once === 1);
  db.prepare(`INSERT INTO host_question_learning (namespace_id, run_id, node_id, source, active_sec, change_count, student_flag, answered_once)
    VALUES (?,?,?,'answer_draft',NULL,?,?,?) ON CONFLICT(namespace_id, run_id, node_id) DO UPDATE SET
    change_count=excluded.change_count, student_flag=excluded.student_flag, answered_once=excluded.answered_once`)
    .run(...key(scope), changeCount, flag === undefined ? row?.student_flag ?? null : flag, Number(hasAnswer || row?.answered_once === 1));
}

export function setQuestionFlag(db: Database.Database, scope: QuestionScope, flag: StudentFlag | null) {
  const hasPriorDraft = db.prepare(`SELECT 1 FROM host_learning_answer_drafts
    WHERE namespace_id=? AND run_id=? AND node_id=? LIMIT 1`).get(...key(scope));
  db.prepare(`INSERT INTO host_question_learning(namespace_id,run_id,node_id,source,student_flag,change_count)
    VALUES (?,?,?,'answer_draft',?,?)
    ON CONFLICT(namespace_id,run_id,node_id) DO UPDATE SET student_flag=excluded.student_flag`)
    .run(...key(scope), flag, hasPriorDraft ? null : 0);
}

export function hasQuestionCorrection(db: Database.Database, scope: QuestionScope): boolean {
  return Boolean(db.prepare(
    "SELECT 1 FROM host_question_corrections WHERE namespace_id=? AND run_id=? AND node_id=? AND text <> ''",
  ).get(...key(scope)));
}

export function readQuestionCorrection(db: Database.Database, scope: QuestionScope) {
  return studentCorrectionNoteSchema.optional().parse(db.prepare(
    'SELECT text,revision,updated_at AS updatedAt FROM host_question_corrections WHERE namespace_id=? AND run_id=? AND node_id=?',
  ).get(...key(scope))) ?? null;
}

export function saveQuestionCorrection(db: Database.Database, scope: QuestionScope, text: string, expectedRevision: number, updatedAt: string) {
  return db.transaction(() => {
    const current = readQuestionCorrection(db, scope);
    if ((current?.text ?? '') === text) return true;
    if ((current?.revision ?? 0) !== expectedRevision) return false;
    db.prepare(`INSERT INTO host_question_corrections(namespace_id,run_id,node_id,text,revision,updated_at)
      VALUES (?,?,?,?,?,?) ON CONFLICT(namespace_id,run_id,node_id) DO UPDATE SET
      text=excluded.text,revision=excluded.revision,updated_at=excluded.updated_at`)
      .run(...key(scope), text, expectedRevision + 1, updatedAt);
    return true;
  })();
}

export function eraseQuestionLearning(db: Database.Database, namespaceId: string, runId: string) {
  for (const table of ['host_question_learning', 'host_legacy_run_focus', 'host_question_corrections', 'host_legacy_response_metadata']) {
    if (hasCachedSqliteTable(db, table)) db.prepare(`DELETE FROM ${table} WHERE namespace_id=? AND run_id=?`).run(namespaceId, runId);
  }
}
