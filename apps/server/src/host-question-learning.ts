import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  normalizeCorrectionReflectionWrite,
  parseComposedCorrectionText,
  splitCorrectionReflectionText,
  studentCorrectionNoteSchema,
  studentFlagSchema,
  type StudentFlag,
} from '@tutor/contract';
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
const focusRow = z.object({
  run_id: z.string(),
  active_sec: count.nullable(),
});
const questionBatchRow = questionRow.extend({
  run_id: z.string(),
  node_id: z.string(),
});

interface QuestionScope {
  readonly namespaceId: string;
  readonly runId: string;
  readonly nodeId: string;
}
const key = ({ namespaceId, runId, nodeId }: QuestionScope) => [namespaceId, runId, nodeId] as const;

function warnInvalidQuestionLearning(details: {
  readonly table: string;
  readonly reason: 'invalid_row' | 'invalid_json' | 'schema_mismatch';
  readonly namespaceId: string;
  readonly runId?: string | undefined;
  readonly nodeId?: string | undefined;
}): void {
  console.warn(
    JSON.stringify({
      level: 'warn',
      event: 'question_learning_deserialization_failed',
      ...details,
    }),
  );
}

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
      text TEXT NOT NULL, stuck_at TEXT NOT NULL DEFAULT '', error_cause TEXT NOT NULL DEFAULT '',
      note_body TEXT DEFAULT NULL,
      revision INTEGER NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY(namespace_id, run_id, node_id)
    );
    CREATE TABLE IF NOT EXISTS host_legacy_response_metadata (
      namespace_id TEXT NOT NULL, run_id TEXT NOT NULL, node_id TEXT NOT NULL, metadata_json TEXT NOT NULL,
      PRIMARY KEY(namespace_id, run_id, node_id)
    );
  `);
  const correctionCols = new Set(
    z
      .array(z.object({ name: z.string() }))
      .parse(db.pragma('table_info(host_question_corrections)'))
      .map((col) => col.name),
  );
  if (!correctionCols.has('stuck_at')) {
    db.exec("ALTER TABLE host_question_corrections ADD COLUMN stuck_at TEXT NOT NULL DEFAULT ''");
  }
  if (!correctionCols.has('error_cause')) {
    db.exec("ALTER TABLE host_question_corrections ADD COLUMN error_cause TEXT NOT NULL DEFAULT ''");
  }
  if (!correctionCols.has('note_body')) {
    db.exec('ALTER TABLE host_question_corrections ADD COLUMN note_body TEXT DEFAULT NULL');
  }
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
  const raw = db
    .prepare(
      `SELECT source, active_sec, change_count, student_flag, answered_once, m.metadata_json
       FROM host_question_learning q LEFT JOIN host_legacy_response_metadata m USING (namespace_id, run_id, node_id)
       WHERE q.namespace_id=? AND q.run_id=? AND q.node_id=?`,
    )
    .get(...key(scope));
  if (raw === undefined) return undefined;
  const parsed = questionRow.safeParse(raw);
  if (!parsed.success) {
    warnInvalidQuestionLearning({
      table: 'host_question_learning',
      reason: 'invalid_row',
      namespaceId: scope.namespaceId,
      runId: scope.runId,
      nodeId: scope.nodeId,
    });
    return undefined;
  }
  return parsed.data;
}

function parseLegacyMetadataSafe(
  rawJson: string | null | undefined,
  context: { readonly namespaceId: string; readonly runId?: string | undefined; readonly nodeId?: string | undefined },
): z.infer<typeof legacyMetadata> | undefined {
  if (rawJson == null) return undefined;
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawJson);
  } catch {
    warnInvalidQuestionLearning({
      table: 'host_legacy_response_metadata',
      reason: 'invalid_json',
      ...context,
    });
    return undefined;
  }
  const parsed = legacyMetadata.safeParse(decoded);
  if (!parsed.success) {
    warnInvalidQuestionLearning({
      table: 'host_legacy_response_metadata',
      reason: 'schema_mismatch',
      ...context,
    });
    return undefined;
  }
  return parsed.data;
}

export function readQuestionLearning(db: Database.Database, scope: QuestionScope) {
  return projectQuestionLearning(questionFacts(db, scope), scope);
}

function projectQuestionLearning(
  row: z.infer<typeof questionRow> | undefined,
  context: { readonly namespaceId: string; readonly runId?: string | undefined; readonly nodeId?: string | undefined },
) {
  const metadata = parseLegacyMetadataSafe(row?.metadata_json, context);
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
  const rawFocusRows = db
    .prepare(
      'SELECT run_id,active_sec FROM host_legacy_run_focus WHERE namespace_id=? AND run_id IN (SELECT value FROM json_each(?))',
    )
    .all(namespaceId, runs);
  const runFocus = new Map<string, z.infer<typeof legacyFocus>>();
  for (const rawRow of rawFocusRows) {
    const parsed = focusRow.safeParse(rawRow);
    if (!parsed.success) {
      warnInvalidQuestionLearning({ table: 'host_legacy_run_focus', reason: 'invalid_row', namespaceId });
      continue;
    }
    runFocus.set(parsed.data.run_id, legacyFocus.parse(parsed.data.active_sec));
  }

  const rawQuestionRows = db
    .prepare(
      `SELECT q.run_id,q.node_id,source,active_sec,change_count,student_flag,answered_once,m.metadata_json
       FROM host_question_learning q LEFT JOIN host_legacy_response_metadata m USING (namespace_id, run_id, node_id)
       WHERE q.namespace_id=? AND q.run_id IN (SELECT value FROM json_each(?))`,
    )
    .all(namespaceId, runs);
  const byRun = new Map<string, Map<string, z.infer<typeof questionRow>>>();
  for (const rawRow of rawQuestionRows) {
    const parsed = questionBatchRow.safeParse(rawRow);
    if (!parsed.success) {
      const fallbackIds = z
        .object({ run_id: z.string().optional(), node_id: z.string().optional() })
        .safeParse(rawRow).data;
      warnInvalidQuestionLearning({
        table: 'host_question_learning',
        reason: 'invalid_row',
        namespaceId,
        runId: fallbackIds?.run_id,
        nodeId: fallbackIds?.node_id,
      });
      continue;
    }
    const nodes = byRun.get(parsed.data.run_id) ?? new Map<string, z.infer<typeof questionRow>>();
    nodes.set(parsed.data.node_id, parsed.data);
    byRun.set(parsed.data.run_id, nodes);
  }

  return {
    runFocus,
    questionLearning: (runId: string, nodeId: string) =>
      projectQuestionLearning(byRun.get(runId)?.get(nodeId), { namespaceId, runId, nodeId }),
  };
}

export function readLegacyRunFocus(db: Database.Database, namespaceId: string, runId: string) {
  const raw = db
    .prepare('SELECT active_sec FROM host_legacy_run_focus WHERE namespace_id=? AND run_id=?')
    .get(namespaceId, runId);
  if (raw === undefined) return undefined;
  const parsed = z.object({ active_sec: count.nullable() }).safeParse(raw);
  if (!parsed.success) {
    warnInvalidQuestionLearning({ table: 'host_legacy_run_focus', reason: 'invalid_row', namespaceId, runId });
    return undefined;
  }
  return legacyFocus.parse(parsed.data.active_sec);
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

const rawCorrectionRowSchema = z.object({
  text: z.string(),
  stuckAt: z.string().optional(),
  errorCause: z.string().optional(),
  noteBody: z.string().nullable().optional(),
  revision: z.number(),
  updatedAt: z.string(),
});

export function readQuestionCorrection(db: Database.Database, scope: QuestionScope) {
  const raw = db
    .prepare(
      'SELECT text, stuck_at AS stuckAt, error_cause AS errorCause, note_body AS noteBody, revision, updated_at AS updatedAt FROM host_question_corrections WHERE namespace_id=? AND run_id=? AND node_id=?',
    )
    .get(...key(scope));
  if (raw === undefined) return null;
  const rowParsed = rawCorrectionRowSchema.safeParse(raw);
  const candidate = rowParsed.success
    ? rowParsed.data.noteBody !== null && rowParsed.data.noteBody !== undefined
      ? {
          text: rowParsed.data.text,
          stuckAt: rowParsed.data.stuckAt ?? '',
          errorCause: rowParsed.data.errorCause ?? '',
          note: rowParsed.data.noteBody,
          revision: rowParsed.data.revision,
          updatedAt: rowParsed.data.updatedAt,
        }
      : {
          text: rowParsed.data.text,
          ...(rowParsed.data.stuckAt && rowParsed.data.stuckAt.trim().length > 0
            ? { stuckAt: rowParsed.data.stuckAt }
            : {}),
          ...(rowParsed.data.errorCause && rowParsed.data.errorCause.trim().length > 0
            ? { errorCause: rowParsed.data.errorCause }
            : {}),
          revision: rowParsed.data.revision,
          updatedAt: rowParsed.data.updatedAt,
        }
    : raw;
  const parsed = studentCorrectionNoteSchema.safeParse(candidate);
  if (!parsed.success) {
    warnInvalidQuestionLearning({
      table: 'host_question_corrections',
      reason: 'invalid_row',
      namespaceId: scope.namespaceId,
      runId: scope.runId,
      nodeId: scope.nodeId,
    });
    return null;
  }
  return parsed.data;
}

export interface SaveQuestionCorrectionInput {
  readonly text: string;
  readonly stuckAt?: string | undefined;
  readonly errorCause?: string | undefined;
  readonly note?: string | undefined;
}

export function saveQuestionCorrection(
  db: Database.Database,
  scope: QuestionScope,
  input: string | SaveQuestionCorrectionInput,
  expectedRevision: number,
  updatedAt: string,
) {
  const rawInput: SaveQuestionCorrectionInput = typeof input === 'string' ? { text: input } : input;
  const hasExplicitStructuredFields =
    rawInput.note !== undefined ||
    rawInput.stuckAt !== undefined ||
    rawInput.errorCause !== undefined;
  const isStructured =
    hasExplicitStructuredFields ||
    parseComposedCorrectionText(rawInput.text).hasStructuredHeaders;

  return db.transaction(() => {
    const current = readQuestionCorrection(db, scope);
    const currentRev = current?.revision ?? 0;
    const effectiveInput: SaveQuestionCorrectionInput =
      typeof input === 'object' &&
      hasExplicitStructuredFields &&
      rawInput.note === undefined &&
      current !== null &&
      rawInput.text.replace(/\r\n?/g, '\n').trim() === current.text.replace(/\r\n?/g, '\n').trim()
        ? {
            ...rawInput,
            note: current.note ?? splitCorrectionReflectionText(current).note,
          }
        : rawInput;
    const normalized = normalizeCorrectionReflectionWrite(effectiveInput);
    const noteBody = isStructured ? normalized.note : null;

    const curParts = current ? splitCorrectionReflectionText(current) : null;
    const sameContent =
      current !== null &&
      curParts !== null &&
      current.text === normalized.text &&
      curParts.stuckAt === normalized.stuckAt &&
      curParts.errorCause === normalized.errorCause &&
      curParts.note === normalized.note;
    if (currentRev !== expectedRevision) {
      return sameContent && currentRev > expectedRevision;
    }
    if (!hasExplicitStructuredFields && sameContent) {
      return true;
    }

    studentCorrectionNoteSchema.parse({
      text: normalized.text,
      stuckAt: normalized.stuckAt,
      errorCause: normalized.errorCause,
      note: normalized.note,
      revision: expectedRevision + 1,
      updatedAt,
    });

    db.prepare(`INSERT INTO host_question_corrections(namespace_id,run_id,node_id,text,stuck_at,error_cause,note_body,revision,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(namespace_id,run_id,node_id) DO UPDATE SET
      text=excluded.text,stuck_at=excluded.stuck_at,error_cause=excluded.error_cause,note_body=excluded.note_body,revision=excluded.revision,updated_at=excluded.updated_at`)
      .run(...key(scope), normalized.text, normalized.stuckAt, normalized.errorCause, noteBody, expectedRevision + 1, updatedAt);
    return true;
  })();
}

export function eraseQuestionLearning(db: Database.Database, namespaceId: string, runId: string) {
  for (const table of ['host_question_learning', 'host_legacy_run_focus', 'host_question_corrections', 'host_legacy_response_metadata']) {
    if (hasCachedSqliteTable(db, table)) db.prepare(`DELETE FROM ${table} WHERE namespace_id=? AND run_id=?`).run(namespaceId, runId);
  }
}
