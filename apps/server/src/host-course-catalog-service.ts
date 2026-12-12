import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ActorContext, Clock } from '@learning-kernel/core';
import { courseCatalogCommandSchema, courseItemDataSchema, courseItemsAddDataSchema, courseItemsAddRequestSchema } from '@tutor/contract';
import { z } from 'zod';
import { cachedParseDocument } from './dsl-cache.js';
import { readCourseItemParentsKv } from './host-stagec-kv.js';

export class CourseCatalogError extends Error {
  constructor(readonly code: string, message: string, readonly status: 400 | 404 | 409 = 400) { super(message); }
}
const fail = (code: string, message: string, status: 400 | 404 | 409 = 400): never => { throw new CourseCatalogError(code, message, status); };
const rowSchema = z.object({ id: z.uuid(), item_type: z.enum(['section', 'lecture', 'unit']), ref_id: z.string(), title: z.string(), sort_order: z.number().int(), visible: z.number().int().min(0).max(1), created_at: z.string() });
const prefSchema = z.object({ value_json: z.string() });
type Row = z.infer<typeof rowSchema>;

export class HostCourseCatalogService {
  constructor(private readonly getDb: () => Database.Database, private readonly clock: Clock) {}

  private course(actor: ActorContext, courseId: string) {
    if (!this.getDb().prepare('SELECT 1 FROM host_courses WHERE namespace_id=? AND course_id=?').get(actor.namespaceId, courseId)) fail('COURSE_NOT_FOUND', '课程不存在。', 404);
  }
  private rows(actor: ActorContext, courseId: string) {
    return z.array(rowSchema).parse(this.getDb().prepare('SELECT id,item_type,ref_id,title,sort_order,visible,created_at FROM host_course_items WHERE namespace_id=? AND course_id=? ORDER BY sort_order,id').all(actor.namespaceId, courseId));
  }
  private parents(actor: ActorContext, courseId: string, rows?: readonly Row[]) {
    const validSections = rows
      ? new Set(rows.filter(row => row.item_type === 'section').map(row => row.id))
      : undefined;
    return readCourseItemParentsKv(this.getDb(), actor.namespaceId, courseId, validSections).teacherParents;
  }
  private saveParents(actor: ActorContext, courseId: string, parents: Record<string, string | null>) {
    this.getDb().prepare("INSERT INTO host_kv_prefs(namespace_id,scope_id,pref_key,value_json,updated_at) VALUES (?,?,'course_item_parents',?,?) ON CONFLICT(namespace_id,scope_id,pref_key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at").run(actor.namespaceId, courseId, JSON.stringify(parents), this.clock.nowIso());
  }
  private folder(rows: readonly Row[], id: string | null) {
    if (id !== null && !rows.some(row => row.id === id && row.item_type === 'section')) fail('COURSE_FOLDER_NOT_FOUND', '课程目标分节不存在。', 404);
  }
  private validateTree(rows: readonly Row[], parents: Readonly<Record<string, string | null>>) {
    for (const row of rows) {
      const seen = new Set([row.id]);
      let parent = parents[row.id] ?? null;
      while (parent !== null) {
        this.folder(rows, parent);
        if (seen.has(parent)) fail('COURSE_CYCLE', '目录不能形成循环。', 409);
        seen.add(parent); parent = parents[parent] ?? null;
      }
    }
  }
  private insert(actor: ActorContext, courseId: string, row: Row) {
    this.getDb().prepare('INSERT INTO host_course_items(id,course_id,namespace_id,item_type,ref_id,title,sort_order,visible,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(row.id, courseId, actor.namespaceId, row.item_type, row.ref_id, row.title, row.sort_order, row.visible, row.created_at);
  }

  private companions(actor: ActorContext, lectureId: string) {
    const db = this.getDb();
    const lecture = z.object({ title: z.string(), folder_id: z.string().nullable() }).optional().parse(db.prepare('SELECT title,folder_id FROM host_library_lectures WHERE namespace_id=? AND id=? AND deleted_at IS NULL').get(actor.namespaceId, lectureId));
    if (!lecture) return fail('RESOURCE_NOT_FOUND', '讲义不存在。', 404);
    const linked = z.array(z.object({ unit_id: z.string() })).parse(db.prepare(`SELECT l.unit_id FROM host_content_lesson_units l JOIN host_library_units u ON u.namespace_id=l.namespace_id AND u.id=l.unit_id WHERE l.namespace_id=? AND l.lecture_id=? AND u.deleted_at IS NULL ORDER BY l.unit_id`).all(actor.namespaceId, lectureId));
    const ids = new Set(linked.map(row => row.unit_id));
    const candidates = z.array(z.object({ id: z.string(), markdown: z.string() })).parse(db.prepare('SELECT id,markdown FROM host_library_units WHERE namespace_id=? AND folder_id IS ? AND deleted_at IS NULL ORDER BY id').all(actor.namespaceId, lecture.folder_id));
    const titleMatches = z.object({ count: z.number().int() }).parse(db.prepare('SELECT COUNT(*) AS count FROM host_library_lectures WHERE namespace_id=? AND folder_id IS ? AND title=? AND deleted_at IS NULL').get(actor.namespaceId, lecture.folder_id, lecture.title));
    for (const candidate of candidates) {
      if (ids.has(candidate.id)) continue;
      if (!cachedParseDocument(candidate.markdown).units.some(unit => unit.lectureTitle === lecture.title)) continue;
      if (titleMatches.count !== 1) fail('COMPANION_AMBIGUOUS', '存在同名讲义，无法可靠判定配套单元，请显式选择单元。', 409);
      ids.add(candidate.id);
    }
    return [...ids];
  }

  add(actor: ActorContext, courseId: string, raw: unknown) {
    const input = courseItemsAddRequestSchema.parse(raw);
    if (input.items.length > 500) fail('VALIDATION_ERROR', '一次最多添加 500 项。');
    const db = this.getDb();
    return db.transaction(() => {
      this.course(actor, courseId);
      const rows = this.rows(actor, courseId); const parents = this.parents(actor, courseId, rows);
      this.validateTree(rows, parents); this.folder(rows, input.parentId ?? null);
      const added = []; const skipped = [];
      const existing = new Set(rows.filter(row => row.item_type !== 'section').map(row => `${row.item_type}:${row.ref_id}`));
      const expanded: { item: (typeof input.items)[number]; companion: boolean }[] = [];
      for (const item of input.items) {
        expanded.push({ item, companion: false });
        if (input.withCompanionUnits && item.kind === 'lecture' && item.refId) {
          for (const refId of this.companions(actor, item.refId)) expanded.push({ item: { kind: 'unit', refId }, companion: true });
        }
        if (expanded.length > 500) fail('VALIDATION_ERROR', '包含配套单元后一次最多添加 500 项。');
      }
      let order = Math.max(-1, ...rows.map(row => row.sort_order)) + 1;
      for (const { item, companion } of expanded) {
        let title: string;
        if (item.kind === 'section') {
          if (!item.title || item.refId) return fail('VALIDATION_ERROR', '分节必须填写标题，不能引用资源。');
          title = item.title;
        } else {
          if (!item.refId || item.title) fail('VALIDATION_ERROR', '资源条目必须引用资源，标题由资源提供。');
          const table = item.kind === 'unit' ? 'host_library_units' : 'host_library_lectures';
          const resource = z.object({ title: z.string() }).optional().parse(db.prepare(`SELECT title FROM ${table} WHERE namespace_id=? AND id=? AND deleted_at IS NULL`).get(actor.namespaceId, item.refId));
          if (!resource) return fail('RESOURCE_NOT_FOUND', '资源不存在或不属于当前账号。', 404);
          title = resource.title;
        }
        const key = `${item.kind}:${item.refId ?? ''}`;
        if (item.kind !== 'section' && existing.has(key)) {
          skipped.push({ kind: item.kind, refId: item.refId ?? null, title, reason: '已在本课程或同一次添加中重复' });
          continue;
        }
        const row: Row = { id: crypto.randomUUID(), item_type: item.kind, ref_id: item.refId ?? '', title, sort_order: order++, visible: input.visible === false ? 0 : 1, created_at: this.clock.nowIso() };
        this.insert(actor, courseId, row); parents[row.id] = input.parentId ?? null;
        existing.add(key);
        added.push({ id: row.id, kind: row.item_type, refId: row.ref_id || null, title, order: row.sort_order, visible: row.visible === 1, companion });
      }
      this.saveParents(actor, courseId, parents);
      return courseItemsAddDataSchema.parse({ added, skipped });
    })();
  }

  command(actor: ActorContext, courseId: string, raw: unknown) {
    const command = courseCatalogCommandSchema.parse(raw);
    const db = this.getDb();
    return db.transaction(() => {
      this.course(actor, courseId);
      const rows = this.rows(actor, courseId); const parents = this.parents(actor, courseId, rows);
      this.validateTree(rows, parents);
      const item = (id: string) => rows.find(row => row.id === id) ?? fail('COURSE_ITEM_NOT_FOUND', '课程条目不存在。', 404);
      if ('ids' in command) {
        if (new Set(command.ids).size !== command.ids.length) fail('VALIDATION_ERROR', '条目不能重复。');
        command.ids.forEach(item);
      }
      switch (command.action) {
        case 'createFolder': {
          this.folder(rows, command.parentId);
          const row: Row = { id: crypto.randomUUID(), item_type: 'section', ref_id: '', title: command.title, sort_order: Math.max(-1, ...rows.map(row => row.sort_order)) + 1, visible: 1, created_at: this.clock.nowIso() };
          this.insert(actor, courseId, row); parents[row.id] = command.parentId;
          this.saveParents(actor, courseId, parents);
          return courseItemDataSchema.parse({ id: row.id, kind: 'section', parentId: command.parentId, refId: null, title: row.title, order: row.sort_order, visible: true, publishAt: null, status: 'visible', questionCount: null, resourceUpdatedAt: null, createdAt: row.created_at });
        }
        case 'rename':
          item(command.id);
          db.prepare('UPDATE host_course_items SET title=? WHERE namespace_id=? AND course_id=? AND id=?').run(command.title, actor.namespaceId, courseId, command.id);
          break;
        case 'move':
          this.folder(rows, command.parentId);
          for (const id of command.ids) parents[id] = command.parentId;
          this.validateTree(rows, parents);
          break;
        case 'reorder': {
          this.folder(rows, command.parentId);
          const siblings = rows.filter(row => (parents[row.id] ?? null) === command.parentId);
          if (siblings.length !== command.ids.length || siblings.some(row => !command.ids.includes(row.id))) fail('CATALOG_CHANGED', '目录已变化，请刷新后重排完整同级条目。', 409);
          const update = db.prepare('UPDATE host_course_items SET sort_order=? WHERE namespace_id=? AND course_id=? AND id=?');
          command.ids.forEach((id, order) => update.run(order, actor.namespaceId, courseId, id));
          break;
        }
        case 'setVisibility': {
          const update = db.prepare('UPDATE host_course_items SET visible=? WHERE namespace_id=? AND course_id=? AND id=?');
          for (const id of command.ids) update.run(command.visible ? 1 : 0, actor.namespaceId, courseId, id);
          break;
        }
        case 'remove': {
          const removed = new Set(command.ids);
          const retainedParent = (id: string) => {
            let parent = parents[id] ?? null;
            while (parent !== null && removed.has(parent)) parent = parents[parent] ?? null;
            return parent;
          };
          if (command.keepChildren) {
            const next = Object.fromEntries(rows.filter(row => !removed.has(row.id)).map(row => [row.id, retainedParent(row.id)]));
            for (const row of rows) if (!removed.has(row.id)) parents[row.id] = next[row.id] ?? null;
          } else {
            let added = true;
            while (added) {
              added = false;
              for (const row of rows) if (!removed.has(row.id) && removed.has(parents[row.id] ?? '')) { removed.add(row.id); added = true; }
            }
          }
          const remove = db.prepare('DELETE FROM host_course_items WHERE namespace_id=? AND course_id=? AND id=?');
          for (const id of removed) { remove.run(actor.namespaceId, courseId, id); delete parents[id]; }
          break;
        }
        default: { const exhaustive: never = command; return exhaustive; }
      }
      this.saveParents(actor, courseId, parents);
      return { ok: true };
    })();
  }
}
