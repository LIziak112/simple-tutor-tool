import Database from 'better-sqlite3';
import { describe, it } from 'node:test';
import { expect } from './fixtures/expect-compat.mjs';
import { ensureAssignmentSchema } from '../../apps/server/dist/assignment-schema.js';
describe('learning attempt schema migration', () => {
    it('preserves old attempts and indexes, permits wrong attempts, and is repeatable', () => {
        const db = new Database(':memory:');
        try {
            db.exec(`CREATE TABLE host_learning_attempts (
        namespace_id TEXT NOT NULL, run_id TEXT PRIMARY KEY, student_id TEXT NOT NULL,
        source_type TEXT NOT NULL CHECK(source_type IN ('assignment','course')),
        assignment_id TEXT, course_id TEXT, unit_id TEXT, started_at TEXT NOT NULL, submitted_at TEXT,
        attempt_no INTEGER NOT NULL, feedback_mode TEXT NOT NULL CHECK(feedback_mode IN ('per_question','after_attempt')),
        UNIQUE(namespace_id,student_id,assignment_id,attempt_no));
        CREATE INDEX idx_hla_assignment_student ON host_learning_attempts(namespace_id,assignment_id,student_id,attempt_no DESC);
        CREATE INDEX idx_hla_course_history ON host_learning_attempts(namespace_id,course_id,student_id);
        INSERT INTO host_learning_attempts VALUES ('ns','old-run','student','assignment','assignment',NULL,'unit','2026-01-01',NULL,1,'after_attempt');`);
            const before = db.prepare('SELECT * FROM host_learning_attempts').all();
            ensureAssignmentSchema(db);
            ensureAssignmentSchema(db);
            expect(db.prepare('SELECT * FROM host_learning_attempts').all()).toEqual(before);
            expect(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_hla_course_history'").get()).toEqual({ name: 'idx_hla_course_history' });
            expect(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_hla_assignment_student'").get()).toEqual({ name: 'idx_hla_assignment_student' });
            expect(() => db.prepare('INSERT INTO host_learning_attempts VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('ns', 'wrong-run', 'student', 'wrong', null, null, null, '2026-01-02', null, 1, 'after_attempt')).not.toThrow();
            expect(() => db.prepare('INSERT INTO host_learning_attempts VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('ns', 'invalid', 'student', 'invalid', null, null, null, '2026-01-02', null, 1, 'after_attempt')).toThrow();
            expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
        }
        finally {
            db.close();
        }
    });
});
