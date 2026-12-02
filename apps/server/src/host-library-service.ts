import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ActorContext, Clock } from '@learning-kernel/core';
import {
  contentTreeSchema, lectureMetaDataSchema, libraryFolderListSchema, libraryFolderSchema,
  libraryLectureListSchema, libraryUnitListSchema, libraryUsageSchema, unitMetaDataSchema,
  type LibraryListQuery, type UnitMetaUpdate,
} from '@tutor/contract';
import { parseDocument, processor } from '@tutor/md-dsl';
import { z } from 'zod';

export type LibraryKind = 'unit' | 'lecture';
export class LibraryError extends Error {
  constructor(readonly code: string, message: string, readonly status: 400 | 404 | 409 | 413 | 422 = 404) {
    super(message);
  }
}

export const libraryTables = { unit: 'host_library_units', lecture: 'host_library_lectures' } as const;
const common = z.object({
  id: z.string(), title: z.string(), folder_id: z.string().nullable(), markdown: z.string(),
  deleted_at: z.string().nullable(), updated_at: z.string(),
});
export const unitSource = common.extend({
  topic: z.string(), spec_id: z.string(), spec_version: z.string(), question_count: z.number().int().nonnegative(),
});
export const lectureSource = common.extend({ kind: z.enum(['lecture', 'lesson']) });
const folderRow = z.object({
  id: z.string(), name: z.string(), sort_order: z.number(), created_at: z.string(),
  units: z.number(), lectures: z.number(),
});
const numberRow = z.object({ count: z.number() });
const revisionRow = z.object({ question_id: z.string(), revision: z.number().int().positive() });

export function ensureLibrarySchema(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS host_library_question_edits (
    namespace_id TEXT NOT NULL, unit_id TEXT NOT NULL, question_id TEXT NOT NULL,
    revision INTEGER NOT NULL, deleted_source TEXT,
    PRIMARY KEY(namespace_id, unit_id, question_id)
  );
  CREATE TABLE IF NOT EXISTS host_library_unit_companions (
    namespace_id TEXT NOT NULL, unit_id TEXT NOT NULL, lecture_id TEXT,
    PRIMARY KEY(namespace_id, unit_id)
  );`);
}

export function unitQuestions(row: z.infer<typeof unitSource>) {
  return parseDocument(row.markdown, { fallbackUnitId: row.id }).units.flatMap(unit => unit.questions);
}

export function questionRevisions(db: Database.Database, namespaceId: string, unitId: string) {
  return new Map(z.array(revisionRow).parse(db.prepare(
    'SELECT question_id, revision FROM host_library_question_edits WHERE namespace_id=? AND unit_id=?',
  ).all(namespaceId, unitId)).map(row => [row.question_id, row.revision]));
}

function notFound(kind: LibraryKind): never {
  throw new LibraryError(kind === 'unit' ? 'UNIT_NOT_FOUND' : 'LECTURE_NOT_FOUND', '资源不存在或不属于当前账号。');
}

export class HostLibraryService {
  constructor(private readonly getDb: () => Database.Database, private readonly clock: Clock) {}

  private folderRows(actor: ActorContext, id: string | null = null) {
    return z.array(folderRow).parse(this.getDb().prepare(`
      SELECT f.id,f.name,f.sort_order,f.created_at,
        (SELECT COUNT(*) FROM host_library_units WHERE namespace_id=f.namespace_id AND folder_id=f.id AND deleted_at IS NULL) AS units,
        (SELECT COUNT(*) FROM host_library_lectures WHERE namespace_id=f.namespace_id AND folder_id=f.id AND deleted_at IS NULL) AS lectures
      FROM host_library_folders f WHERE f.namespace_id=? AND (? IS NULL OR f.id=?) ORDER BY f.sort_order,f.created_at,f.id
    `).all(actor.namespaceId, id, id));
  }

  private folderData(row: z.infer<typeof folderRow>) {
    return libraryFolderSchema.parse({
      id: row.id, name: row.name, order: row.sort_order, lectureCount: row.lectures, unitCount: row.units, createdAt: row.created_at,
    });
  }

  folders(actor: ActorContext) {
    return libraryFolderListSchema.parse({ folders: this.folderRows(actor).map(row => this.folderData(row)) });
  }

  checkFolder(actor: ActorContext, id: string | null) {
    if (id !== null && !this.getDb().prepare('SELECT 1 FROM host_library_folders WHERE namespace_id=? AND id=?').get(actor.namespaceId, id)) {
      throw new LibraryError('FOLDER_NOT_FOUND', '文件夹不存在或不属于当前账号。');
    }
  }

  saveFolder(actor: ActorContext, name: string, id?: string) {
    const db = this.getDb();
    return db.transaction(() => {
      if (db.prepare('SELECT 1 FROM host_library_folders WHERE namespace_id=? AND name=? AND id IS NOT ?').get(actor.namespaceId, name, id ?? null)) {
        throw new LibraryError('FOLDER_NAME_EXISTS', '文件夹名称已存在。', 409);
      }
      const target = id ?? crypto.randomUUID();
      if (id) {
        this.checkFolder(actor, id);
        db.prepare('UPDATE host_library_folders SET name=? WHERE namespace_id=? AND id=?').run(name, actor.namespaceId, id);
      } else {
        db.prepare(`INSERT INTO host_library_folders(id,namespace_id,name,sort_order,created_at)
          SELECT ?,?,?,COALESCE(MAX(sort_order),-1)+1,? FROM host_library_folders WHERE namespace_id=?`)
          .run(target, actor.namespaceId, name, this.clock.nowIso(), actor.namespaceId);
      }
      return this.folderData(folderRow.parse(this.folderRows(actor, target)[0]));
    })();
  }

  reorderFolders(actor: ActorContext, ids: string[]) {
    const db = this.getDb();
    return db.transaction(() => {
      for (const id of ids) this.checkFolder(actor, id);
      if (this.folderRows(actor).length !== ids.length) throw new LibraryError('VALIDATION_ERROR', '请提供完整文件夹次序。', 400);
      const save = db.prepare('UPDATE host_library_folders SET sort_order=? WHERE namespace_id=? AND id=?');
      ids.forEach((id, order) => save.run(order, actor.namespaceId, id));
      return null;
    })();
  }

  deleteFolder(actor: ActorContext, id: string) {
    const db = this.getDb();
    return db.transaction(() => {
      this.checkFolder(actor, id);
      const release = (kind: LibraryKind) => db.prepare(`UPDATE ${libraryTables[kind]} SET folder_id=NULL WHERE namespace_id=? AND folder_id=?`)
        .run(actor.namespaceId, id).changes;
      const result = { movedUnits: release('unit'), movedLectures: release('lecture') };
      db.prepare('DELETE FROM host_library_folders WHERE namespace_id=? AND id=?').run(actor.namespaceId, id);
      return result;
    })();
  }

  private resourceRows(actor: ActorContext, kind: LibraryKind, query: LibraryListQuery) {
    const folder = query.folderId === 'none' ? null : query.folderId;
    return this.getDb().prepare(`SELECT r.*, f.id AS folder_id FROM ${libraryTables[kind]} r
      LEFT JOIN host_library_folders f ON f.namespace_id=r.namespace_id AND f.id=r.folder_id
      WHERE r.namespace_id=? AND r.deleted_at ${query.deleted === '1' ? 'IS NOT NULL' : 'IS NULL'}
        AND (?=0 OR f.id IS ?) ORDER BY r.updated_at DESC,r.id`).all(actor.namespaceId, folder === undefined ? 0 : 1, folder ?? null);
  }

  requireResource(actor: ActorContext, kind: LibraryKind, id: string, activeOnly = true) {
    const row = common.optional().parse(this.getDb().prepare(
      `SELECT r.*, f.id AS folder_id FROM ${libraryTables[kind]} r
       LEFT JOIN host_library_folders f ON f.namespace_id=r.namespace_id AND f.id=r.folder_id
       WHERE r.namespace_id=? AND r.id=? AND (?=0 OR r.deleted_at IS NULL)`,
    ).get(actor.namespaceId, id, activeOnly ? 1 : 0));
    return row ?? notFound(kind);
  }

  private companion(actor: ActorContext, unitId: string) {
    const db = this.getDb();
    const association = z.object({ lecture_id: z.string().nullable() });
    const row = association.optional().parse(db.prepare(
      'SELECT lecture_id FROM host_library_unit_companions WHERE namespace_id=? AND unit_id=?',
    ).get(actor.namespaceId, unitId)) ?? association.optional().parse(db.prepare(
      'SELECT lecture_id FROM host_content_lesson_units WHERE namespace_id=? AND unit_id=? ORDER BY lecture_id LIMIT 1',
    ).get(actor.namespaceId, unitId));
    if (!row?.lecture_id) return null;
    return z.object({ id: z.string(), title: z.string() }).optional().parse(this.getDb().prepare(
      'SELECT id,title FROM host_library_lectures WHERE namespace_id=? AND id=? AND deleted_at IS NULL',
    ).get(actor.namespaceId, row.lecture_id)) ?? null;
  }

  units(actor: ActorContext, query: LibraryListQuery = {}) {
    const db = this.getDb();
    const q = query.q?.trim().toLowerCase();
    const units = z.array(unitSource).parse(this.resourceRows(actor, 'unit', query)).flatMap(row => {
      const parsed = unitQuestions(row);
      const knowledge = [...new Set(parsed.flatMap(question => question.knowledge))].sort();
      if (q && ![row.id, row.title, row.topic, parseDocument(row.markdown, { fallbackUnitId: row.id }).units[0]?.id ?? '', ...knowledge]
        .some(value => value.toLowerCase().includes(q))) return [];
      const revisions = questionRevisions(db, actor.namespaceId, row.id);
      const questions = parsed.map(question => ({
        id: question.id, type: question.type, difficulty: question.difficulty, knowledge: question.knowledge,
        version: revisions.get(question.id) ?? 1,
      }));
      const typeDistribution = new Map<string, number>();
      for (const question of questions) typeDistribution.set(question.type, (typeDistribution.get(question.type) ?? 0) + 1);
      const companion = this.companion(actor, row.id);
      const refs = this.usage(actor, 'unit', row.id, false);
      return [{
        id: row.id, specId: row.spec_id, specVersion: row.spec_version, title: row.title, topic: row.topic || null,
        folderId: row.folder_id, lectureId: companion?.id ?? null, lectureTitle: companion?.title ?? null,
        questionCount: row.question_count, typeDistribution: Object.fromEntries(typeDistribution), knowledge, questions,
        courseCount: refs.courses.length, assignmentCount: refs.assignments.length, updatedAt: row.updated_at, deletedAt: row.deleted_at,
      }];
    });
    libraryUnitListSchema.parse({ units });
    return { units };
  }

  lectures(actor: ActorContext, query: LibraryListQuery = {}) {
    const q = query.q?.trim().toLowerCase();
    return libraryLectureListSchema.parse({
      lectures: z.array(lectureSource).parse(this.resourceRows(actor, 'lecture', query))
        .filter(row => !q || row.title.toLowerCase().includes(q))
        .map(row => ({
          id: row.id, kind: row.kind, title: row.title, folderId: row.folder_id, updatedAt: row.updated_at,
          deletedAt: row.deleted_at, courseCount: this.usage(actor, 'lecture', row.id, false).courses.length,
        })),
    });
  }

  updateUnit(actor: ActorContext, id: string, input: UnitMetaUpdate) {
    const db = this.getDb();
    return db.transaction(() => {
      this.requireResource(actor, 'unit', id);
      const old = unitSource.parse(db.prepare('SELECT * FROM host_library_units WHERE namespace_id=? AND id=?').get(actor.namespaceId, id));
      if (input.folderId !== undefined) this.checkFolder(actor, input.folderId);
      if (input.lectureId !== undefined) {
        if (input.lectureId !== null) this.requireResource(actor, 'lecture', input.lectureId);
        db.prepare(`INSERT INTO host_library_unit_companions(namespace_id,unit_id,lecture_id) VALUES (?,?,?)
          ON CONFLICT(namespace_id,unit_id) DO UPDATE SET lecture_id=excluded.lecture_id`).run(actor.namespaceId, id, input.lectureId);
      }
      const title = input.title ?? old.title;
      const topic = input.topic === undefined ? old.topic : input.topic ?? '';
      const folderId = input.folderId === undefined ? this.requireResource(actor, 'unit', id).folder_id : input.folderId;
      const updatedAt = this.clock.nowIso();
      db.prepare('UPDATE host_library_units SET title=?,topic=?,folder_id=?,updated_at=? WHERE namespace_id=? AND id=?')
        .run(title, topic, folderId, updatedAt, actor.namespaceId, id);
      if (title !== old.title) {
        db.prepare("UPDATE host_course_items SET title=? WHERE namespace_id=? AND item_type='unit' AND ref_id=? AND title=?")
          .run(title, actor.namespaceId, id, old.title);
      }
      return unitMetaDataSchema.parse({ id, title, topic: topic || null, folderId, lectureId: this.companion(actor, id)?.id ?? null, updatedAt });
    })();
  }

  move(actor: ActorContext, kind: LibraryKind, id: string, folderId: string | null) {
    const row = this.requireResource(actor, kind, id);
    this.checkFolder(actor, folderId);
    this.getDb().prepare(`UPDATE ${libraryTables[kind]} SET folder_id=?,updated_at=? WHERE namespace_id=? AND id=?`)
      .run(folderId, this.clock.nowIso(), actor.namespaceId, id);
    return kind === 'lecture' ? lectureMetaDataSchema.parse({ id, title: row.title, folderId }) : null;
  }

  setDeleted(actor: ActorContext, kind: LibraryKind, id: string, deleted: boolean) {
    this.requireResource(actor, kind, id, false);
    this.getDb().prepare(`UPDATE ${libraryTables[kind]} SET deleted_at=? WHERE namespace_id=? AND id=? AND deleted_at IS ${deleted ? '' : 'NOT '}NULL`)
      .run(deleted ? this.clock.nowIso() : null, actor.namespaceId, id);
    return null;
  }

  purge(actor: ActorContext, kind: LibraryKind, id: string) {
    const db = this.getDb();
    return db.transaction(() => {
      const resource = this.requireResource(actor, kind, id, false);
      const usage = this.usage(actor, kind, id, false);
      if (!resource.deleted_at || usage.courses.length || usage.assignments.length || usage.attemptCount) {
        throw new LibraryError('RESOURCE_IN_USE', '仅能彻底删除没有引用的回收站资源。', 409);
      }
      db.prepare(`DELETE FROM ${libraryTables[kind]} WHERE namespace_id=? AND id=?`).run(actor.namespaceId, id);
      if (kind === 'unit') {
        for (const table of ['host_content_import_keys', 'host_content_lesson_units', 'host_library_question_edits', 'host_library_unit_companions']) {
          const column = table === 'host_content_import_keys' ? 'library_unit_id' : 'unit_id';
          db.prepare(`DELETE FROM ${table} WHERE namespace_id=? AND ${column}=?`).run(actor.namespaceId, id);
        }
      } else {
        for (const table of ['host_content_lesson_units', 'host_library_unit_companions']) {
          db.prepare(`DELETE FROM ${table} WHERE namespace_id=? AND lecture_id=?`).run(actor.namespaceId, id);
        }
      }
      return null;
    })();
  }

  usage(actor: ActorContext, kind: LibraryKind, id: string, check = true) {
    if (check) this.requireResource(actor, kind, id, false);
    const db = this.getDb();
    const courses = z.array(z.object({ id: z.string(), name: z.string(), visible: z.number() })).parse(db.prepare(`
      SELECT c.course_id AS id,c.title AS name,MAX(CASE WHEN i.visible=1 AND
        (json_extract(p.value_json,'$') IS NULL OR json_extract(p.value_json,'$')<=?) THEN 1 ELSE 0 END) AS visible
      FROM host_course_items i JOIN host_courses c ON c.namespace_id=i.namespace_id AND c.course_id=i.course_id
      LEFT JOIN host_kv_prefs p ON p.namespace_id=i.namespace_id AND p.scope_id=i.id AND p.pref_key='course_item_publish_at'
      WHERE i.namespace_id=? AND i.item_type=? AND i.ref_id=? GROUP BY c.course_id,c.title ORDER BY c.title,c.course_id
    `).all(this.clock.nowIso(), actor.namespaceId, kind, id)).map(row => ({ ...row, visible: row.visible === 1 }));
    const units = kind === 'unit' ? [id] : z.array(z.object({ unit_id: z.string() })).parse(db.prepare(`
      SELECT unit_id FROM host_content_lesson_units WHERE namespace_id=? AND lecture_id=?
      UNION SELECT unit_id FROM host_library_unit_companions WHERE namespace_id=? AND lecture_id=?
    `).all(actor.namespaceId, id, actor.namespaceId, id)).map(row => row.unit_id);
    const assignments = z.array(z.object({ id: z.string(), title: z.string(), dueAt: z.string().nullable() })).parse(db.prepare(`
      SELECT DISTINCT a.id,a.title,a.due_at AS dueAt FROM host_assignments a
      LEFT JOIN host_assignment_units u ON u.namespace_id=a.namespace_id AND u.assignment_id=a.id
      WHERE a.namespace_id=? AND a.deleted_at IS NULL AND
        (u.unit_id IN (SELECT value FROM json_each(?)) OR a.unit_id IN (SELECT value FROM json_each(?)))
      ORDER BY a.title,a.id
    `).all(actor.namespaceId, JSON.stringify(units), JSON.stringify(units)));
    const attemptCount = numberRow.parse(db.prepare(
      'SELECT COUNT(*) AS count FROM host_learning_attempts WHERE namespace_id=? AND unit_id IN (SELECT value FROM json_each(?))',
    ).get(actor.namespaceId, JSON.stringify(units))).count;
    return libraryUsageSchema.parse({ courses, assignments, attemptCount });
  }

  lecture(actor: ActorContext, id: string) {
    this.requireResource(actor, 'lecture', id);
    return lectureSource.parse(this.getDb().prepare('SELECT * FROM host_library_lectures WHERE namespace_id=? AND id=?').get(actor.namespaceId, id));
  }

  exportSource(actor: ActorContext, kind: LibraryKind, id: string) {
    const resource = this.requireResource(actor, kind, id);
    if (kind === 'lecture') return resource.markdown;
    const row = unitSource.parse(this.getDb().prepare('SELECT * FROM host_library_units WHERE namespace_id=? AND id=?').get(actor.namespaceId, id));
    const parsed = parseDocument(row.markdown, { fallbackUnitId: row.id });
    const companion = this.companion(actor, row.id);
    const yaml = processor.parse(row.markdown).children.find(node => node.type === 'yaml');
    const head = { ...parsed.frontmatter, unit: parsed.units[0]?.id ?? parsed.frontmatter?.unit ?? row.id,
      kind: parsed.frontmatter?.kind ?? 'practice', title: row.title, topic: row.topic || undefined,
      lecture: companion?.title ?? parsed.frontmatter?.lecture };
    const body = row.markdown.slice(yaml?.position?.end.offset ?? 0).trim();
    return `---\n${JSON.stringify(head)}\n---\n\n${body}\n`;
  }

  tree(actor: ActorContext) {
    const db = this.getDb();
    const units = new Map(this.units(actor).units.map(row => [row.id, row]));
    const lectures = new Map(this.lectures(actor).lectures.map(row => [row.id, row]));
    const courses = z.array(z.object({ id: z.string(), title: z.string() })).parse(db.prepare(`
      SELECT c.course_id AS id,c.title FROM host_courses c LEFT JOIN host_kv_prefs p
      ON p.namespace_id=c.namespace_id AND p.scope_id=c.course_id AND p.pref_key='course_meta'
      WHERE c.namespace_id=? AND json_extract(p.value_json,'$.archivedAt') IS NULL ORDER BY c.sort_order,c.created_at,c.course_id
    `).all(actor.namespaceId));
    const items = z.array(z.object({ course_id: z.string(), item_type: z.enum(['unit', 'lecture']), ref_id: z.string() })).parse(db.prepare(
      "SELECT course_id,item_type,ref_id FROM host_course_items WHERE namespace_id=? AND item_type IN ('unit','lecture') ORDER BY sort_order,id",
    ).all(actor.namespaceId));
    return contentTreeSchema.parse({ courses: courses.map(course => {
      const entries = items.filter(row => row.course_id === course.id);
      return {
        ...course, units: entries.flatMap(row => row.item_type === 'unit' ? units.get(row.ref_id) ?? [] : []),
        lectures: entries.flatMap(row => row.item_type === 'lecture' ? lectures.get(row.ref_id) ?? [] : []),
      };
    }) });
  }
}
