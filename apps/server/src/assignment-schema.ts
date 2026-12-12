import Database from 'better-sqlite3';
import { z } from 'zod';
import { registerInitializedSqliteTables } from './host-memo-store.js';
import { ensureSubmittedEvidenceSchema } from './host-submitted-evidence.js';
import { ensureQuestionLearningSchema } from './host-question-learning.js';

export function runForeignKeySafeTableRebuild<T>(
  db: Database.Database,
  rebuildFn: (db: Database.Database) => T,
): T {
  return Database.runForeignKeySafeTableRebuild(db, rebuildFn);
}

const learningAttemptColumns = `
  namespace_id TEXT NOT NULL,
  run_id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK(source_type IN ('assignment', 'course', 'wrong')),
  assignment_id TEXT,
  course_id TEXT,
  unit_id TEXT,
  started_at TEXT NOT NULL,
  submitted_at TEXT,
  attempt_no INTEGER NOT NULL CHECK(attempt_no > 0),
  feedback_mode TEXT NOT NULL CHECK(feedback_mode IN ('per_question', 'after_attempt')),
  CHECK(
    (source_type = 'assignment' AND assignment_id IS NOT NULL) OR
    (source_type = 'course' AND assignment_id IS NULL) OR
    (source_type = 'wrong' AND assignment_id IS NULL AND course_id IS NULL AND unit_id IS NULL)
  ),
  UNIQUE(namespace_id, student_id, assignment_id, attempt_no)
`;

const assignmentInitializedDbs = new WeakSet<Database.Database>();

export function ensureAssignmentSchema(db: Database.Database): void {
  if (assignmentInitializedDbs.has(db)) {
    return;
  }
  const existing = z.object({ sql: z.string() }).optional().parse(
    db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='host_learning_attempts'").get(),
  );
  if (existing && (!existing.sql.includes("'wrong'") || !existing.sql.includes('attempt_no > 0'))) {
    runForeignKeySafeTableRebuild(db, (tx) => {
      const dependentSql = z.array(z.object({ sql: z.string() })).parse(
        tx.prepare(
          "SELECT sql FROM sqlite_master WHERE tbl_name='host_learning_attempts' AND type IN ('index','trigger') AND sql IS NOT NULL",
        ).all(),
      );
      tx.exec(`CREATE TABLE host_learning_attempts_with_wrong (${learningAttemptColumns});
        INSERT INTO host_learning_attempts_with_wrong SELECT * FROM host_learning_attempts;
        DROP TABLE host_learning_attempts;
        ALTER TABLE host_learning_attempts_with_wrong RENAME TO host_learning_attempts;`);
      for (const dependency of dependentSql) tx.exec(dependency.sql);
    });
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS host_assignment_policies (
      namespace_id TEXT NOT NULL,
      assignment_id TEXT PRIMARY KEY,
      answer_release TEXT NOT NULL CHECK(answer_release IN ('on_submit', 'after_due')),
      allow_per_question_feedback INTEGER NOT NULL CHECK(allow_per_question_feedback IN (0, 1)),
      allow_redo INTEGER NOT NULL CHECK(allow_redo IN (0, 1))
    );
    CREATE TABLE IF NOT EXISTS host_assignment_units (
      namespace_id TEXT NOT NULL,
      assignment_id TEXT NOT NULL,
      unit_id TEXT NOT NULL,
      sort_order INTEGER NOT NULL,
      title TEXT NOT NULL,
      question_count INTEGER NOT NULL,
      markdown TEXT NOT NULL,
      PRIMARY KEY(namespace_id, assignment_id, unit_id),
      UNIQUE(namespace_id, assignment_id, sort_order)
    );
    CREATE TABLE IF NOT EXISTS host_assignment_students (
      namespace_id TEXT NOT NULL,
      assignment_id TEXT NOT NULL,
      student_id TEXT NOT NULL,
      added_at TEXT NOT NULL,
      removed_at TEXT,
      PRIMARY KEY(namespace_id, assignment_id, student_id)
    );
    CREATE INDEX IF NOT EXISTS idx_has_ns_student
      ON host_assignment_students(namespace_id, student_id);
    CREATE TABLE IF NOT EXISTS host_assignment_batches (
      namespace_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      assignment_ids_json TEXT NOT NULL,
      PRIMARY KEY(namespace_id, operation_id)
    );
    CREATE TABLE IF NOT EXISTS host_learning_attempts (${learningAttemptColumns});
    CREATE INDEX IF NOT EXISTS idx_hla_ns_course
      ON host_learning_attempts(namespace_id, course_id);
    CREATE TABLE IF NOT EXISTS host_course_attempt_sources (
      namespace_id TEXT NOT NULL,
      run_id TEXT PRIMARY KEY,
      course_id TEXT NOT NULL,
      unit_id TEXT NOT NULL,
      lecture_id TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_hcas_course_unit
      ON host_course_attempt_sources(namespace_id, course_id, unit_id);
    CREATE INDEX IF NOT EXISTS idx_hcas_course_lecture
      ON host_course_attempt_sources(namespace_id, course_id, lecture_id);
    CREATE TABLE IF NOT EXISTS host_learning_answer_drafts (
      namespace_id TEXT NOT NULL,
      run_id TEXT NOT NULL REFERENCES host_learning_attempts(run_id) ON DELETE CASCADE,
      node_id TEXT NOT NULL,
      slot_id TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK(revision > 0),
      value_json TEXT NOT NULL,
      saved_at TEXT NOT NULL,
      last_client_mutation_id TEXT,
      PRIMARY KEY(namespace_id, run_id, node_id, slot_id)
    );
    CREATE TABLE IF NOT EXISTS host_answer_draft_conflicts (
      conflict_id INTEGER PRIMARY KEY AUTOINCREMENT,
      namespace_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      student_id TEXT,
      node_id TEXT NOT NULL,
      slot_id TEXT NOT NULL,
      stored_revision INTEGER NOT NULL,
      stored_value_json TEXT NOT NULL,
      stored_client_mutation_id TEXT,
      incoming_expected_revision INTEGER NOT NULL,
      incoming_value_json TEXT NOT NULL,
      incoming_client_mutation_id TEXT,
      recorded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_hadc_run
      ON host_answer_draft_conflicts(namespace_id, run_id);
    CREATE INDEX IF NOT EXISTS idx_hadc_student
      ON host_answer_draft_conflicts(namespace_id, student_id);
    CREATE TABLE IF NOT EXISTS host_submission_audit (
      namespace_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      student_id TEXT NOT NULL,
      source_type TEXT NOT NULL CHECK(source_type IN ('assignment', 'course', 'wrong')),
      request_id TEXT NOT NULL,
      submitted_at TEXT NOT NULL,
      answered_count INTEGER NOT NULL CHECK(answered_count >= 0),
      required_count INTEGER NOT NULL CHECK(required_count >= 0),
      release_policy TEXT NOT NULL,
      PRIMARY KEY(namespace_id, run_id)
    );
    CREATE INDEX IF NOT EXISTS idx_hsa_student
      ON host_submission_audit(namespace_id, student_id);
    CREATE TABLE IF NOT EXISTS host_run_origins (
      namespace_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      learner_opaque_id TEXT NOT NULL,
      origin_erasure_seq INTEGER NOT NULL CHECK(origin_erasure_seq >= 0),
      created_at_ms INTEGER NOT NULL,
      PRIMARY KEY(namespace_id, run_id)
    );
    CREATE INDEX IF NOT EXISTS idx_hro_learner
      ON host_run_origins(namespace_id, learner_opaque_id);
    CREATE TABLE IF NOT EXISTS host_frozen_draft_ink (
      namespace_id TEXT NOT NULL, run_id TEXT NOT NULL, node_id TEXT NOT NULL,
      artifact_id TEXT NOT NULL, revision INTEGER NOT NULL, ref_json TEXT NOT NULL,
      PRIMARY KEY(namespace_id, run_id, node_id, artifact_id, revision)
    );
    CREATE TABLE IF NOT EXISTS host_wrong_practice_operations (
      namespace_id TEXT NOT NULL,
      student_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      run_id TEXT NOT NULL,
      scope_json TEXT,
      PRIMARY KEY(namespace_id, student_id, operation_id)
    );
    CREATE TABLE IF NOT EXISTS host_wrong_practice_sources (
      namespace_id TEXT NOT NULL,
      spec_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      question_key TEXT NOT NULL,
      unit_id TEXT,
      unit_title TEXT,
      source_revision TEXT NOT NULL,
      public_digest TEXT NOT NULL,
      PRIMARY KEY(namespace_id, spec_id, node_id)
    );
    CREATE INDEX IF NOT EXISTS idx_hla_assignment_student
      ON host_learning_attempts(namespace_id, assignment_id, student_id, attempt_no DESC);
    CREATE INDEX IF NOT EXISTS idx_hla_ns_course_student
      ON host_learning_attempts(namespace_id, course_id, student_id);
    DROP INDEX IF EXISTS idx_hla_unique_course_attempt;
    CREATE INDEX IF NOT EXISTS idx_hla_course_unit_attempt
      ON host_learning_attempts(namespace_id, student_id, course_id, unit_id, attempt_no)
      WHERE source_type = 'course' AND course_id IS NOT NULL AND unit_id IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS trg_hla_unique_course_attempt
    BEFORE INSERT ON host_learning_attempts
    WHEN NEW.source_type = 'course' AND NEW.course_id IS NOT NULL AND NEW.unit_id IS NOT NULL
    BEGIN
      SELECT CASE
        WHEN EXISTS (
          SELECT 1 FROM host_course_attempt_sources s_new
          WHERE s_new.namespace_id = NEW.namespace_id AND s_new.run_id = NEW.run_id
        ) AND EXISTS (
          SELECT 1 FROM host_learning_attempts h
          INNER JOIN host_course_attempt_sources s
            ON s.namespace_id = h.namespace_id AND s.run_id = h.run_id
          INNER JOIN host_course_attempt_sources s_new
            ON s_new.namespace_id = NEW.namespace_id AND s_new.run_id = NEW.run_id
          WHERE h.namespace_id = NEW.namespace_id
            AND h.student_id = NEW.student_id
            AND h.source_type = 'course'
            AND h.course_id = NEW.course_id
            AND s.lecture_id = s_new.lecture_id
            AND h.attempt_no = NEW.attempt_no
        ) THEN RAISE(ABORT, 'UNIQUE constraint failed: host_learning_attempts.attempt_no')
        WHEN NOT EXISTS (
          SELECT 1 FROM host_course_attempt_sources s_new
          WHERE s_new.namespace_id = NEW.namespace_id AND s_new.run_id = NEW.run_id
        ) AND EXISTS (
          SELECT 1 FROM host_learning_attempts h
          LEFT JOIN host_course_attempt_sources s
            ON s.namespace_id = h.namespace_id AND s.run_id = h.run_id
          WHERE h.namespace_id = NEW.namespace_id
            AND h.student_id = NEW.student_id
            AND h.source_type = 'course'
            AND h.course_id = NEW.course_id
            AND h.unit_id = NEW.unit_id
            AND s.run_id IS NULL
            AND h.attempt_no = NEW.attempt_no
        ) THEN RAISE(ABORT, 'UNIQUE constraint failed: host_learning_attempts.attempt_no')
      END;
    END;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_hla_unique_wrong_attempt
      ON host_learning_attempts(namespace_id, student_id, attempt_no)
      WHERE source_type = 'wrong';
    CREATE TABLE IF NOT EXISTS host_assignment_question_origins (
      namespace_id TEXT NOT NULL,
      spec_id TEXT NOT NULL,
      spec_version TEXT NOT NULL,
      node_id TEXT NOT NULL,
      unit_id TEXT NOT NULL,
      unit_title TEXT NOT NULL,
      question_id TEXT NOT NULL,
      source_spec_id TEXT,
      source_spec_version TEXT,
      source_revision TEXT NOT NULL,
      public_digest TEXT NOT NULL,
      PRIMARY KEY(namespace_id, spec_id, spec_version, node_id)
    );
    CREATE TABLE IF NOT EXISTS host_assignment_specs (
      namespace_id TEXT NOT NULL,
      spec_id TEXT NOT NULL,
      assignment_id TEXT NOT NULL,
      PRIMARY KEY(namespace_id, spec_id)
    );
  `);
  const draftColumns = new Set(
    z
      .array(z.object({ name: z.string() }))
      .parse(db.prepare("PRAGMA table_info('host_learning_answer_drafts')").all())
      .map((col) => col.name),
  );
  if (!draftColumns.has('last_client_mutation_id')) {
    db.exec('ALTER TABLE host_learning_answer_drafts ADD COLUMN last_client_mutation_id TEXT');
  }
  ensureQuestionLearningSchema(db);
  ensureSubmittedEvidenceSchema(db);
  registerInitializedSqliteTables(db, [
    'host_course_attempt_sources',
    'host_answer_draft_conflicts',
    'host_submission_audit',
    'host_run_origins',
  ]);
  assignmentInitializedDbs.add(db);
}
