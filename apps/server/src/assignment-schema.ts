import type Database from 'better-sqlite3';
import { z } from 'zod';
import { ensureSubmittedEvidenceSchema } from './host-submitted-evidence.js';
import { ensureQuestionLearningSchema } from './host-question-learning.js';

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
  attempt_no INTEGER NOT NULL,
  feedback_mode TEXT NOT NULL CHECK(feedback_mode IN ('per_question', 'after_attempt')),
  UNIQUE(namespace_id, student_id, assignment_id, attempt_no)
`;

export function ensureAssignmentSchema(db: Database.Database): void {
  const existing = z.object({ sql: z.string() }).optional().parse(
    db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='host_learning_attempts'").get(),
  );
  if (existing && !existing.sql.includes("'wrong'")) {
    db.transaction(() => {
      const dependentSql = z.array(z.object({ sql: z.string() })).parse(db.prepare(
        "SELECT sql FROM sqlite_master WHERE tbl_name='host_learning_attempts' AND type IN ('index','trigger') AND sql IS NOT NULL",
      ).all());
      db.exec(`CREATE TABLE host_learning_attempts_with_wrong (${learningAttemptColumns});
        INSERT INTO host_learning_attempts_with_wrong SELECT * FROM host_learning_attempts;
        DROP TABLE host_learning_attempts;
        ALTER TABLE host_learning_attempts_with_wrong RENAME TO host_learning_attempts;`);
      for (const dependency of dependentSql) db.exec(dependency.sql);
    }).immediate();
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
    CREATE TABLE IF NOT EXISTS host_assignment_batches (
      namespace_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      assignment_ids_json TEXT NOT NULL,
      PRIMARY KEY(namespace_id, operation_id)
    );
    CREATE TABLE IF NOT EXISTS host_learning_attempts (${learningAttemptColumns});
    CREATE TABLE IF NOT EXISTS host_learning_answer_drafts (
      namespace_id TEXT NOT NULL,
      run_id TEXT NOT NULL REFERENCES host_learning_attempts(run_id) ON DELETE CASCADE,
      node_id TEXT NOT NULL,
      slot_id TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK(revision > 0),
      value_json TEXT NOT NULL,
      saved_at TEXT NOT NULL,
      PRIMARY KEY(namespace_id, run_id, node_id, slot_id)
    );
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
    CREATE INDEX IF NOT EXISTS idx_hla_assignment_student ON host_learning_attempts(namespace_id, assignment_id, student_id, attempt_no DESC);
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
  ensureQuestionLearningSchema(db);
  ensureSubmittedEvidenceSchema(db);
}
