import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  parseCourseArchivedJson,
  parseCourseItemParentsRawRow,
  warnInvalidKvPref,
  type ValidatedCourseItemParents,
} from './host-stagec-kv.js';

const BATCH_SIZE = 400;
const rawKvRowSchema = z.object({ scope_id: z.string(), value_json: z.unknown() });

function forEachIdChunk(
  ids: readonly string[],
  fn: (slice: readonly string[], placeholders: string) => void,
): void {
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += BATCH_SIZE) {
    const slice = unique.slice(i, i + BATCH_SIZE);
    fn(slice, slice.map(() => '?').join(','));
  }
}

function batchLoadRawKvRows(
  db: Database.Database,
  namespaceId: string,
  scopeIds: readonly string[],
  prefKey: string,
): Map<string, unknown> {
  const out = new Map<string, unknown>();
  forEachIdChunk(scopeIds, (slice, placeholders) => {
    const rows = z
      .array(rawKvRowSchema)
      .parse(
        db
          .prepare(
            `SELECT scope_id, value_json FROM host_kv_prefs
             WHERE namespace_id = ? AND pref_key = ? AND scope_id IN (${placeholders})`,
          )
          .all(namespaceId, prefKey, ...slice),
      );
    for (const r of rows) {
      out.set(r.scope_id, r.value_json);
    }
  });
  return out;
}

export function parsePublishAtRawValue(
  rawValue: unknown,
  hasRow: boolean,
  context: { readonly namespaceId: string; readonly itemId: string },
): { readonly publishAt: string | null; readonly corruptUnreleased: boolean } {
  if (!hasRow) {
    return { publishAt: null, corruptUnreleased: false };
  }
  if (typeof rawValue !== 'string') {
    warnInvalidKvPref({
      namespaceId: context.namespaceId,
      scopeId: context.itemId,
      prefKey: 'course_item_publish_at',
      reason: 'invalid_row',
    });
    return { publishAt: null, corruptUnreleased: true };
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawValue);
  } catch {
    warnInvalidKvPref({
      namespaceId: context.namespaceId,
      scopeId: context.itemId,
      prefKey: 'course_item_publish_at',
      reason: 'invalid_json',
    });
    return { publishAt: null, corruptUnreleased: true };
  }
  const parsed = z.iso.datetime().nullable().safeParse(decoded);
  if (!parsed.success) {
    warnInvalidKvPref({
      namespaceId: context.namespaceId,
      scopeId: context.itemId,
      prefKey: 'course_item_publish_at',
      reason: 'schema_mismatch',
    });
    return { publishAt: null, corruptUnreleased: true };
  }
  return { publishAt: parsed.data, corruptUnreleased: false };
}

export function batchLoadCoursePublishAtStates(
  db: Database.Database,
  namespaceId: string,
  itemIds: readonly string[],
): Map<string, { readonly publishAt: string | null; readonly corruptUnreleased: boolean }> {
  const rawMap = batchLoadRawKvRows(db, namespaceId, itemIds, 'course_item_publish_at');
  const out = new Map<string, { readonly publishAt: string | null; readonly corruptUnreleased: boolean }>();
  for (const itemId of itemIds) {
    out.set(
      itemId,
      parsePublishAtRawValue(rawMap.get(itemId), rawMap.has(itemId), { namespaceId, itemId }),
    );
  }
  return out;
}

export function batchLoadCourseArchivedStates(
  db: Database.Database,
  namespaceId: string,
  courseIds: readonly string[],
): Map<string, boolean> {
  const rawMap = batchLoadRawKvRows(db, namespaceId, courseIds, 'course_meta');
  const out = new Map<string, boolean>();
  for (const courseId of courseIds) {
    if (!rawMap.has(courseId)) {
      out.set(courseId, false);
      continue;
    }
    const rawVal = rawMap.get(courseId);
    if (typeof rawVal !== 'string') {
      warnInvalidKvPref({
        namespaceId,
        scopeId: courseId,
        prefKey: 'course_meta',
        reason: 'invalid_row',
      });
      out.set(courseId, true);
      continue;
    }
    out.set(courseId, parseCourseArchivedJson(rawVal, { namespaceId, courseId }));
  }
  return out;
}

export function batchLoadCourseItemHierarchies(
  db: Database.Database,
  namespaceId: string,
  courseIds: readonly string[],
  validSectionsByCourse: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, ValidatedCourseItemParents> {
  const rawMap = batchLoadRawKvRows(db, namespaceId, courseIds, 'course_item_parents');
  const out = new Map<string, ValidatedCourseItemParents>();
  for (const courseId of courseIds) {
    const rawRow = rawMap.has(courseId) ? { value_json: rawMap.get(courseId) } : undefined;
    out.set(
      courseId,
      parseCourseItemParentsRawRow(
        rawRow,
        namespaceId,
        courseId,
        validSectionsByCourse.get(courseId),
      ),
    );
  }
  return out;
}

export function batchLoadByIds<T extends { readonly id: string }>(
  db: Database.Database,
  namespaceId: string,
  ids: readonly string[],
  sqlPrefix: string,
  schema: z.ZodType<T>,
): Map<string, T> {
  const out = new Map<string, T>();
  forEachIdChunk(ids, (slice, placeholders) => {
    const rows = z
      .array(schema)
      .parse(db.prepare(`${sqlPrefix} (${placeholders})`).all(namespaceId, ...slice));
    for (const r of rows) out.set(r.id, r);
  });
  return out;
}

export function batchLoadLessonUnitLinks(
  db: Database.Database,
  namespaceId: string,
  lectureIds: readonly string[],
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  forEachIdChunk(lectureIds, (slice, placeholders) => {
    const links = z
      .array(z.object({ lecture_id: z.string(), unit_id: z.string() }))
      .parse(
        db
          .prepare(
            `SELECT lecture_id, unit_id FROM host_content_lesson_units
             WHERE namespace_id = ? AND lecture_id IN (${placeholders})`,
          )
          .all(namespaceId, ...slice),
      );
    for (const link of links) {
      const arr = out.get(link.lecture_id);
      if (arr) arr.push(link.unit_id);
      else out.set(link.lecture_id, [link.unit_id]);
    }
  });
  return out;
}

export function batchLoadCourseItems<T>(
  db: Database.Database,
  namespaceId: string,
  courseIds: readonly string[],
  rowSchema: z.ZodType<T>,
): T[] {
  const allRows: T[] = [];
  forEachIdChunk(courseIds, (slice, placeholders) => {
    const batch = z
      .array(rowSchema)
      .parse(
        db
          .prepare(
            `SELECT course_id,id,item_type,ref_id,title,sort_order,visible,created_at
             FROM host_course_items
             WHERE namespace_id=? AND course_id IN (${placeholders})
             ORDER BY sort_order,created_at,id`,
          )
          .all(namespaceId, ...slice),
      );
    allRows.push(...batch);
  });
  return allRows;
}

export function batchLoadCompletedCourseUnits(
  db: Database.Database,
  namespaceId: string,
  studentId: string,
  courseIds: readonly string[],
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  forEachIdChunk(courseIds, (slice, placeholders) => {
    const rows = z
      .array(z.object({ course_id: z.string(), unit_id: z.string() }))
      .parse(
        db
          .prepare(
            `SELECT DISTINCT h.course_id, h.unit_id
             FROM host_learning_attempts h
             LEFT JOIN host_course_attempt_sources s
               ON s.namespace_id = h.namespace_id AND s.run_id = h.run_id
             WHERE h.namespace_id = ? AND h.student_id = ? AND h.source_type = 'course'
               AND h.assignment_id IS NULL AND h.course_id IN (${placeholders})
               AND h.submitted_at IS NOT NULL AND s.run_id IS NULL`,
          )
          .all(namespaceId, studentId, ...slice),
      );
    for (const r of rows) {
      let set = out.get(r.course_id);
      if (!set) {
        set = new Set();
        out.set(r.course_id, set);
      }
      set.add(r.unit_id);
    }
  });
  return out;
}
