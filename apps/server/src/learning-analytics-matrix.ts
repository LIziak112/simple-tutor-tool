import type Database from 'better-sqlite3';
import { z } from 'zod';
import { analyticsMatrixSchema, type AnalyticsMatrix } from '@tutor/contract';
import type { ProjectedAttemptRow } from './kernel-read-projections.js';
import { publicStudentId, runIdToUuid } from './host-crypto-primitives.js';

const preferenceRow = z.object({ scope_id: z.string(), pref_key: z.string(), value_json: z.string() });
const courseMeta = z.object({ archivedAt: z.string().nullable().optional() });
const studentMeta = z.object({ archived: z.boolean().optional() });

export function orderLearningAttempts(rows: readonly ProjectedAttemptRow[]) {
  return [...rows].sort((a, b) =>
    a.source.attemptNo - b.source.attemptNo || a.createdAt.localeCompare(b.createdAt) || a.runId.localeCompare(b.runId));
}

export function summarizeCourseAttempts(rows: readonly ProjectedAttemptRow[]) {
  const ordered = orderLearningAttempts(rows);
  const submitted = ordered.filter(a => a.submittedAt !== null);
  const first = submitted[0];
  const latest = submitted.at(-1);
  const draft = ordered.filter(a => a.status === 'draft').at(-1);
  return { submitted, latest, draft, attemptCount: ordered.length, redoCount: Math.max(0, ordered.length - 1),
    firstScore: first?.status === 'graded' ? first.score ?? first.scoreAuto : first?.scoreAuto ?? null,
    firstResultCounts: first ? { correctCount: first.correctCount, totalCount: first.totalQuestions,
      pendingCount: first.pendingCount, pendingSelfReviewCount: first.selfReviewPendingCount } : null,
    latestSubmittedAt: latest?.submittedAt ?? null };
}

export function buildLearningMatrix(db: Database.Database, namespaceId: string,
  students: readonly { student_id: string; display_name: string }[], attempts: readonly ProjectedAttemptRow[], courseId?: string): AnalyticsMatrix {
  const preferences = z.array(preferenceRow).parse(db.prepare("SELECT scope_id,pref_key,value_json FROM host_kv_prefs WHERE namespace_id=? AND pref_key IN ('course_meta','student_meta')").all(namespaceId));
  const archivedCourses = new Set(preferences.filter(p => p.pref_key === 'course_meta' && courseMeta.parse(JSON.parse(p.value_json)).archivedAt).map(p => p.scope_id));
  const archivedStudents = new Set(preferences.filter(p => p.pref_key === 'student_meta' && studentMeta.parse(JSON.parse(p.value_json)).archived === true).map(p => p.scope_id));
  const assignments = z.array(z.object({ id: z.string(), title: z.string(), due_at: z.string().nullable(), course_id: z.string().nullable(), course_name: z.string().nullable() })).parse(
    db.prepare(`SELECT a.id,a.title,a.due_at,a.course_id,c.title AS course_name FROM host_assignments a
      LEFT JOIN host_courses c ON c.namespace_id=a.namespace_id AND c.course_id=a.course_id
      WHERE a.namespace_id=? AND a.deleted_at IS NULL ORDER BY a.created_at,a.id`).all(namespaceId)).filter(a => !courseId || a.course_id === courseId);
  const units = z.array(z.object({ course_id: z.string(), course_name: z.string(), unit_id: z.string(), unit_title: z.string(), sort_order: z.number().int().nonnegative() })).parse(
    db.prepare(`SELECT c.course_id,c.title AS course_name,u.id AS unit_id,u.title AS unit_title,MIN(i.sort_order) AS sort_order
      FROM host_course_items i JOIN host_courses c ON c.namespace_id=i.namespace_id AND c.course_id=i.course_id
      JOIN host_library_units u ON u.namespace_id=i.namespace_id AND u.id=i.ref_id
      WHERE i.namespace_id=? AND i.item_type='unit' AND i.visible=1 AND u.deleted_at IS NULL AND u.question_count>0
      GROUP BY c.course_id,u.id ORDER BY c.created_at,c.course_id,sort_order,u.id`).all(namespaceId))
    .filter(u => !archivedCourses.has(u.course_id) && (!courseId || u.course_id === courseId));
  const rosters = z.array(z.object({ assignment_id: z.string(), student_id: z.string() })).parse(
    db.prepare('SELECT assignment_id,student_id FROM host_assignment_students WHERE namespace_id=? AND removed_at IS NULL').all(namespaceId));
  const members = z.array(z.object({ course_id: z.string(), student_id: z.string() })).parse(
    db.prepare('SELECT course_id,student_id FROM host_course_members WHERE namespace_id=?').all(namespaceId));
  const assigned = new Set(rosters.map(r => JSON.stringify([r.student_id, r.assignment_id])));
  const enrolled = new Set(members.map(r => JSON.stringify([r.student_id, r.course_id])));
  const cells: AnalyticsMatrix['cells'] = [];
  for (const student of students) {
    const studentId = publicStudentId(student.student_id); const own = attempts.filter(a => a.studentId === student.student_id);
    for (const assignment of assignments) {
      const rows = orderLearningAttempts(own.filter(a => a.source.sourceType === 'assignment' && a.source.assignmentId === assignment.id));
      const draft = rows.filter(a => a.status === 'draft').at(-1); const latest = rows.filter(a => a.submittedAt !== null).at(-1);
      const selected = draft ?? latest;
      cells.push({ kind: 'assignment', studentId, assignmentId: publicStudentId(assignment.id),
        status: !assigned.has(JSON.stringify([student.student_id, assignment.id])) ? 'not-assigned' : draft ? 'in-progress' : latest ? latest.status === 'graded' ? 'graded' : 'submitted' : 'not-started',
        attemptId: selected ? runIdToUuid(selected.runId) : null, submittedAt: latest?.submittedAt ?? null });
    }
    for (const unit of units) {
      const rows = own.filter(a => a.source.sourceType === 'course' && a.source.courseId === unit.course_id && a.source.unitId === unit.unit_id);
      const { submitted, latest, draft, ...rounds } = summarizeCourseAttempts(rows);
      cells.push({ kind: 'course-unit', studentId, courseId: publicStudentId(unit.course_id), unitId: unit.unit_id,
        status: !enrolled.has(JSON.stringify([student.student_id, unit.course_id])) ? 'not-assigned' : draft ? 'in-progress' : latest ? latest.status === 'graded' ? 'graded' : 'submitted' : 'not-started',
        ...rounds,
        pendingCount: submitted.reduce((sum, a) => sum + a.pendingCount, 0),
        ...(draft ? { practiceSubmittedCount: draft.answeredCount, practiceQuestionCount: draft.totalQuestions } : {}) });
    }
  }
  return analyticsMatrixSchema.parse({
    students: students.map(s => ({ studentId: publicStudentId(s.student_id), displayName: s.display_name, archived: archivedStudents.has(s.student_id) || archivedStudents.has(publicStudentId(s.student_id)) })),
    assignmentColumns: assignments.map(a => ({ assignmentId: publicStudentId(a.id), title: a.title, dueAt: a.due_at, courseId: a.course_id ? publicStudentId(a.course_id) : null, courseName: a.course_name })),
    unitColumns: units.map(u => ({ courseId: publicStudentId(u.course_id), courseName: u.course_name, unitId: u.unit_id, unitTitle: u.unit_title, order: u.sort_order })), cells,
  });
}
