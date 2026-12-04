import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { RunAnchor } from '@learning-kernel/core';

const originSchema = z.object({
  run_id: z.string(), student_id: z.string(),
  source_type: z.enum(['assignment', 'course', 'wrong']), assignment_id: z.string().nullable(), assignment_title: z.string().nullable(),
  assignment_course_id: z.string().nullable(),
  course_id: z.string().nullable(), course_name: z.string().nullable(), unit_id: z.string().nullable(), unit_title: z.string().nullable(),
  attempt_no: z.number().int().positive(), started_at: z.string(), submitted_at: z.string().nullable(), unit_count: z.number().int().nonnegative(),
});

export function readLearningRunOrigins(db: Database.Database, namespaceId: string, anchors: readonly RunAnchor[]) {
  const learnersByRun = new Map<string, string>(anchors.map(anchor => [anchor.runId, anchor.learnerId]));
  const rows = originSchema.array().parse(db.prepare(`SELECT h.*, a.title AS assignment_title, a.course_id AS assignment_course_id,
    c.title AS course_name, u.title AS unit_title,
    (SELECT COUNT(*) FROM host_assignment_units au WHERE au.namespace_id=h.namespace_id AND au.assignment_id=h.assignment_id) AS unit_count
    FROM host_learning_attempts h LEFT JOIN host_assignments a ON a.namespace_id=h.namespace_id AND a.id=h.assignment_id
    LEFT JOIN host_courses c ON c.namespace_id=h.namespace_id AND c.course_id=h.course_id
    LEFT JOIN host_library_units u ON u.namespace_id=h.namespace_id AND u.id=h.unit_id
    WHERE h.namespace_id=? AND h.run_id IN (SELECT value FROM json_each(?))`)
    .all(namespaceId, JSON.stringify([...learnersByRun.keys()])));
  return new Map(rows.filter(row => row.student_id === learnersByRun.get(row.run_id)).map(row => [row.run_id, row]));
}
