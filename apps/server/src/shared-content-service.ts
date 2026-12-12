import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { readCourseItemParentsKv } from './host-stagec-kv.js';
import { z } from 'zod';
import type { ActorContext, Clock } from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import { processor, QUESTION_FENCE_RE, withQuestionId } from '@tutor/md-dsl';
import { cachedLintDocument, cachedParseDocument, extractFrontmatterFast } from './dsl-cache.js';
import {
  IMPORT_MAX_FILE_BYTES, IMPORT_MAX_BATCH_BYTES, IMPORT_MAX_FILES_PER_BATCH,
  importPreviewDataSchema, importCommitDataSchema, importPreviewBatchDataSchema, importBatchDataSchema, sharedFilenameSchema, sharedFileListSchema,
  teacherLoginNameSchema, questionDetailSchema, questionUpdateDataSchema, type ImportAction, type ImportPreviewWarning, type ImportPreviewRequest, type ImportCommitRequest, type SharedFileSummary,
  type ImportPreviewBatchRequest, type ImportBatchConflict,
} from '@tutor/contract';

import { unitQuestions, unitSource, questionRevisions } from './host-library-service.js';
import { registerInitializedSqliteTables } from './host-stagec-kv.js';

const contentImportInitializedDbs = new WeakSet<Database.Database>();

export class SharedContentError extends Error {
  constructor(readonly code: string, message: string, readonly status: 400 | 401 | 403 | 404 | 413 | 415 | 422 = 400) { super(message); }
}
const fail = (code: string, message: string, status: 400 | 403 | 404 | 413 | 422 = 400): never => { throw new SharedContentError(code, message, status); };
const unitRowSchema = z.object({ id: z.string(), folder_id: z.string().nullable(), spec_id: z.string(), spec_version: z.string(), markdown: z.string(), deleted_at: z.string().nullable() });
const lectureRowSchema = z.object({ id: z.string(), folder_id: z.string().nullable(), kind: z.enum(['lecture', 'lesson']), title: z.string(), markdown: z.string(), deleted_at: z.string().nullable() });
const metadataSchema = z.object({ teacherId: z.string().min(1), loginName: teacherLoginNameSchema, publishedAt: z.iso.datetime() });
const librarySourceSchema = z.object({ markdown: z.string(), title: z.string(), kind: z.enum(['practice', 'lecture', 'lesson']) });
interface ImportTarget {
  readonly folderId: string | null;
  readonly createFolder: { id: string; name: string } | null;
  readonly course: { id: string; visible: boolean | null; parentId: string | null; folderPath: readonly string[] } | null;
}

/** Shared and ordinary single-file imports use one domain-isolated compiler/persistence path. */
export class ContentImportService {
  private readonly locks = new Map<string, Promise<void>>();
  constructor(private readonly getDb: () => Database.Database, private readonly handle: RestartableOwnClassKernel, private readonly clock: Clock) {
    this.ensureSchema();
  }
  ensureSchema(): void {
    const db = this.getDb();
    if (contentImportInitializedDbs.has(db)) {
      return;
    }
    db.exec(`CREATE TABLE IF NOT EXISTS host_content_import_keys (
      namespace_id TEXT NOT NULL, dsl_unit_id TEXT NOT NULL, library_unit_id TEXT NOT NULL,
      PRIMARY KEY(namespace_id, dsl_unit_id));
      CREATE TABLE IF NOT EXISTS host_content_imports (id TEXT PRIMARY KEY, namespace_id TEXT NOT NULL,
      filename TEXT NOT NULL, markdown TEXT NOT NULL, report_json TEXT NOT NULL, created_at TEXT NOT NULL,
      batch_id TEXT, source_path TEXT);
      CREATE TABLE IF NOT EXISTS host_content_lesson_units (namespace_id TEXT NOT NULL, lecture_id TEXT NOT NULL,
        unit_id TEXT NOT NULL, PRIMARY KEY(namespace_id, lecture_id, unit_id));
      CREATE TABLE IF NOT EXISTS host_content_lesson_supersessions (id TEXT PRIMARY KEY, namespace_id TEXT NOT NULL,
        lecture_id TEXT NOT NULL, old_unit_id TEXT NOT NULL, new_unit_id TEXT, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_hcls_origin ON host_content_lesson_supersessions(namespace_id,lecture_id,old_unit_id);`);
    const columns = z.array(z.object({ name: z.string() })).parse(db.prepare('PRAGMA table_info(host_content_imports)').all());
    if (!columns.some(column => column.name === 'batch_id')) db.exec('ALTER TABLE host_content_imports ADD COLUMN batch_id TEXT');
    if (!columns.some(column => column.name === 'source_path')) db.exec('ALTER TABLE host_content_imports ADD COLUMN source_path TEXT');
    contentImportInitializedDbs.add(db);
    registerInitializedSqliteTables(db, [
      'host_content_import_keys',
      'host_content_imports',
      'host_content_lesson_units',
      'host_content_lesson_supersessions',
    ]);
  }
  private folder(actor: ActorContext, folderId: string | null | undefined) {
    if (!folderId) return null;
    const row = z.object({ name: z.string() }).optional().parse(this.getDb().prepare('SELECT name FROM host_library_folders WHERE namespace_id=? AND id=?').get(actor.namespaceId, folderId));
    return row ?? fail('FOLDER_NOT_FOUND', '目标文件夹不存在。', 404);
  }
  private target(actor: ActorContext, input: ImportCommitRequest): ImportTarget {
    const db = this.getDb();
    if (input.courseId && input.addToCourse && input.courseId !== input.addToCourse.courseId) fail('VALIDATION_ERROR', '课程参数冲突。');
    const courseId = input.addToCourse?.courseId ?? input.courseId;
    const course = courseId ? z.object({ title: z.string() }).optional().parse(db.prepare('SELECT title FROM host_courses WHERE namespace_id=? AND course_id=?').get(actor.namespaceId, courseId)) : null;
    if (courseId && !course) fail('COURSE_NOT_FOUND', '课程不存在。', 404);
    const parentId = input.addToCourse?.parentId ?? null;
    if (parentId && !db.prepare("SELECT 1 FROM host_course_items WHERE namespace_id=? AND course_id=? AND id=? AND item_type='section'").get(actor.namespaceId, courseId, parentId)) fail('COURSE_FOLDER_NOT_FOUND', '课程目标分节不存在。', 404);
    let folderId = input.folderId ?? null;
    let createFolder: ImportTarget['createFolder'] = null;
    if (input.folderId !== undefined) this.folder(actor, input.folderId);
    else {
      const name = input.folderName ?? (input.courseId ? course?.title : undefined);
      if (name) {
        const existing = z.object({ id: z.string() }).optional().parse(db.prepare('SELECT id FROM host_library_folders WHERE namespace_id=? AND name=?').get(actor.namespaceId, name));
        folderId = existing?.id ?? crypto.randomUUID();
        if (!existing) createFolder = { id: folderId, name };
      }
    }
    return { folderId, createFolder, course: courseId ? { id: courseId, visible: input.addToCourse?.visible ?? null, parentId, folderPath: input.addToCourse?.folderPath ?? [] } : null };
  }
  private appendCourse(actor: ActorContext, target: ImportTarget, resources: readonly { id: string; title: string; kind: 'unit' | 'lecture' }[], now: string) {
    const course = target.course;
    if (!course) return;
    const db = this.getDb();
    if (!db.prepare('SELECT 1 FROM host_courses WHERE namespace_id=? AND course_id=?').get(actor.namespaceId, course.id)) fail('COURSE_NOT_FOUND', '课程不存在。', 404);
    const parents = { ...readCourseItemParentsKv(db, actor.namespaceId, course.id).teacherParents };
    let parentId = course.parentId;
    if (parentId && !db.prepare("SELECT 1 FROM host_course_items WHERE namespace_id=? AND course_id=? AND id=? AND item_type='section'").get(actor.namespaceId, course.id, parentId)) fail('COURSE_FOLDER_NOT_FOUND', '课程目标分节不存在。', 404);
    let order = z.object({ next: z.number() }).parse(db.prepare('SELECT COALESCE(MAX(sort_order),-1)+1 AS next FROM host_course_items WHERE namespace_id=? AND course_id=?').get(actor.namespaceId, course.id)).next;
    const insert = db.prepare('INSERT INTO host_course_items(id,course_id,namespace_id,item_type,ref_id,title,sort_order,visible,created_at) VALUES (?,?,?,?,?,?,?,?,?)');
    for (const title of course.folderPath) {
      const sections = z.array(z.object({ id: z.string() })).parse(db.prepare("SELECT id FROM host_course_items WHERE namespace_id=? AND course_id=? AND item_type='section' AND title=? ORDER BY sort_order").all(actor.namespaceId, course.id, title));
      const existing = sections.find(section => (parents[section.id] ?? null) === parentId);
      const id = existing?.id ?? crypto.randomUUID();
      if (!existing) { insert.run(id, course.id, actor.namespaceId, 'section', '', title, order++, 1, now); parents[id] = parentId; }
      parentId = id;
    }
    for (const resource of resources) {
      if (db.prepare('SELECT 1 FROM host_course_items WHERE namespace_id=? AND course_id=? AND item_type=? AND ref_id=?').get(actor.namespaceId, course.id, resource.kind, resource.id)) continue;
      const id = crypto.randomUUID();
      const visible = course.visible ?? resource.kind === 'lecture';
      insert.run(id, course.id, actor.namespaceId, resource.kind, resource.id, resource.title, order++, visible ? 1 : 0, now);
      parents[id] = parentId;
    }
    db.prepare("INSERT INTO host_kv_prefs(namespace_id,scope_id,pref_key,value_json,updated_at) VALUES (?,?,'course_item_parents',?,?) ON CONFLICT(namespace_id,scope_id,pref_key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at").run(actor.namespaceId, course.id, JSON.stringify(parents), now);
  }
  private existingUnit(actor: ActorContext, dslId: string) {
    const db = this.getDb();
    const mapped = unitRowSchema.optional().parse(db.prepare(`SELECT u.* FROM host_library_units u INNER JOIN host_content_import_keys k
      ON k.namespace_id=u.namespace_id AND k.library_unit_id=u.id WHERE k.namespace_id=? AND k.dsl_unit_id=?`).get(actor.namespaceId, dslId));
    if (mapped) return mapped;
    // Older host imports predate the mapping table. Only an explicit source unit
    // declaration proves identity; titles and question IDs are not provenance.
    const candidates = z.array(unitRowSchema).parse(db.prepare('SELECT * FROM host_library_units WHERE namespace_id=?').all(actor.namespaceId))
      .filter(row => extractFrontmatterFast(row.markdown)?.unit === dslId);
    if (candidates.length > 1) fail('IMPORT_SOURCE_AMBIGUOUS', '多个历史单元声明了相同单元标识，请先消除重复，不能猜测替换目标。', 422);
    return candidates[0];
  }
  private embeddedUnits(actor: ActorContext, lecture: z.infer<typeof lectureRowSchema>) {
    if (lecture.kind !== 'lesson') return [];
    const mapped = z.array(unitRowSchema).parse(this.getDb().prepare(`SELECT u.* FROM host_library_units u
      INNER JOIN host_content_lesson_units l ON l.namespace_id=u.namespace_id AND l.unit_id=u.id
      WHERE l.namespace_id=? AND l.lecture_id=? AND u.deleted_at IS NULL`).all(actor.namespaceId, lecture.id));
    if (mapped.length) return mapped;
    // Recover only the exact old imported lesson document, not unrelated units
    // with an equal title. Unknown historical links are never guessed.
    return cachedParseDocument(lecture.markdown).units.flatMap(unit => {
      const old = this.existingUnit(actor, unit.id);
      return old && old.deleted_at === null && old.markdown === lecture.markdown ? [old] : [];
    });
  }
  private plan(actor: ActorContext, input: ImportPreviewRequest, destination?: { folderId: string | null; folderName: string | null; virtual: boolean }) {
    if (Buffer.byteLength(input.markdown, 'utf8') > IMPORT_MAX_FILE_BYTES) fail('IMPORT_TOO_LARGE', '单文件不能超过 1MB。', 413);
    this.folder(actor, input.folderId);
    const filename = path.posix.basename(input.filename.replaceAll('\\', '/'));
    const fallbackUnitId = filename.replace(/\.md$/i, '') || filename || 'pasted';
    const linted = cachedLintDocument(input.markdown, { fallbackUnitId });
    let normalizedSource = input.markdown;
    if (linted.parsed.frontmatter && linted.parsed.frontmatter.unit === undefined && linted.parsed.units[0]) {
      const yaml = processor.parse(input.markdown).children.find(node => node.type === 'yaml');
      const closingLine = yaml?.position?.end.line;
      if (closingLine !== undefined) {
        const lines = input.markdown.split(/\r?\n/);
        lines.splice(closingLine - 1, 0, `unit: ${JSON.stringify(linted.parsed.units[0].id)}`);
        normalizedSource = lines.join('\n');
      }
    }
    const replacement = input.replaceLectureId ? lectureRowSchema.optional().parse(this.getDb().prepare('SELECT * FROM host_library_lectures WHERE namespace_id=? AND id=?').get(actor.namespaceId, input.replaceLectureId)) : undefined;
    if (input.replaceLectureId && !replacement) fail('REPLACE_LECTURE_NOT_FOUND', '替换目标不存在。', 404);
    if (replacement && linted.parsed.lectures.length !== 1) fail('REPLACE_REQUIRES_SINGLE_LECTURE', '替换文档必须恰好包含一篇讲义或讲练页。', 422);
    const folderId = replacement ? replacement.folder_id : destination?.folderId ?? input.folderId ?? null;
    const folderName = replacement ? this.folder(actor, replacement.folder_id)?.name ?? null : destination?.folderName ?? this.folder(actor, folderId)?.name ?? null;
    const actions: ImportAction[] = []; const warnings: ImportPreviewWarning[] = [];
    const lesson = linted.parsed.frontmatter?.kind === 'lesson';
    for (const unit of linted.parsed.units) {
      const old = this.existingUnit(actor, unit.id);
      const oldQuestions = old ? cachedParseDocument(old.markdown).units.flatMap(u => u.questions) : [];
      const oldIds = new Set(oldQuestions.map(q => q.id)); const newIds = new Set(unit.questions.map(q => q.id));
      const omitted = oldQuestions.filter(q => !newIds.has(q.id)).length;
      if (lesson && omitted) warnings.push({ code: 'LESSON_EMBEDDED_QUESTIONS_SUPERSEDED', message: `讲练页中未再出现的 ${omitted} 道旧题将退出当前练习，历史作答快照保留。` });
      actions.push({ kind: old ? 'updateUnit' : 'createUnit', title: unit.title, unitId: unit.id, folderName: old ? this.folder(actor, old.folder_id)?.name ?? null : folderName, restore: !!old?.deleted_at,
        ...(old ? { questions: { inserted: unit.questions.filter(q => !oldIds.has(q.id)).length, updated: unit.questions.filter(q => oldIds.has(q.id)).length, kept: lesson ? 0 : omitted } } : {}) });
    }
    const lectures = linted.parsed.lectures.map(lecture => {
      if (replacement && this.getDb().prepare('SELECT 1 FROM host_library_lectures WHERE namespace_id=? AND folder_id IS ? AND title=? AND id<>? AND deleted_at IS NULL').get(actor.namespaceId, folderId, lecture.title, replacement.id)) fail('REPLACE_TITLE_CONFLICT', '目标文件夹已有另一篇同名讲义或讲练页。', 422);
      const old = replacement ?? (destination?.virtual ? undefined : lectureRowSchema.optional().parse(this.getDb().prepare('SELECT * FROM host_library_lectures WHERE namespace_id=? AND folder_id IS ? AND title=? ORDER BY deleted_at IS NULL DESC, updated_at DESC LIMIT 1').get(actor.namespaceId, folderId, lecture.title)));
      const embedded = old ? this.embeddedUnits(actor, old) : [];
      const incoming = new Set(lesson ? linted.parsed.units.filter(unit => unit.lectureTitle === lecture.title).map(unit => this.existingUnit(actor, unit.id)?.id).filter(id => id !== undefined) : []);
      const superseded = embedded.filter(unit => !incoming.has(unit.id));
      if (superseded.length) warnings.push({ code: 'LESSON_EMBEDDED_UNIT_SUPERSEDED', message: `将接管 ${superseded.length} 个旧随堂练习单元并移入回收站，历史作答快照保留。` });
      actions.push({ kind: old ? 'updateLecture' : 'createLecture', title: lecture.title, unitId: null, folderName, restore: !!old?.deleted_at });
      return { lecture, old, superseded };
    });
    const typeDistribution: Record<string, number> = {};
    for (const q of linted.parsed.units.flatMap(u => u.questions)) typeDistribution[q.type] = (typeDistribution[q.type] ?? 0) + 1;
    const preview = importPreviewDataSchema.parse({ summary: { kind: linted.parsed.frontmatter?.kind ?? 'practice', unitCount: linted.parsed.units.length,
      lectureCount: linted.parsed.lectures.length, questionCount: Object.values(typeDistribution).reduce((n, c) => n + c, 0), typeDistribution }, issues: linted.issues, actions, warnings });
    return { linted, preview, lectures, folderId, normalizedSource };
  }
  preview(actor: ActorContext, input: ImportPreviewRequest) {
    const planned = this.plan(actor, input);
    return { ...planned.preview, valid: !planned.linted.issues.some(issue => issue.level === 'error') };
  }
  previewBatch(actor: ActorContext, input: ImportPreviewBatchRequest) {
    if (input.files.length > IMPORT_MAX_FILES_PER_BATCH || input.files.some(file => Buffer.byteLength(file.markdown, 'utf8') > IMPORT_MAX_FILE_BYTES)
      || input.files.reduce((total, file) => total + Buffer.byteLength(file.markdown, 'utf8'), 0) > IMPORT_MAX_BATCH_BYTES) fail('IMPORT_TOO_LARGE', '批次限50个文件、单文件1MB、合计10MB。', 413);
    const defaultFolder = this.folder(actor, input.folderId);
    const seen = new Set<string>();
    const plans = input.files.map(file => {
      const relative = file.path.replaceAll('\\', '/');
      const segments = relative.split('/');
      if (relative.startsWith('/') || /[:\u0000-\u001f]/.test(relative) || segments.some(segment => !segment || segment === '.' || segment === '..') || seen.has(relative)) fail('VALIDATION_ERROR', '批次文件路径必须唯一且为安全相对路径。');
      seen.add(relative);
      const subdir = input.autoFolderBySubdir && segments.length > 1 ? segments.at(-2) : undefined;
      if (subdir && subdir.trim().length > 100) fail('VALIDATION_ERROR', '子目录名不能超过100字。');
      const found = subdir ? z.object({ id: z.string() }).optional().parse(this.getDb().prepare('SELECT id FROM host_library_folders WHERE namespace_id=? AND name=?').get(actor.namespaceId, subdir.trim())) : undefined;
      const folderId = subdir ? found?.id ?? null : input.folderId ?? null;
      const folderName = subdir ? subdir.trim() : defaultFolder?.name ?? null;
      if (subdir !== undefined && !folderName) fail('VALIDATION_ERROR', '子目录名不能为空。');
      const folderToCreate = !!subdir && !found;
      const planned = this.plan(actor, { markdown: file.markdown, filename: segments.at(-1) ?? file.path, folderId }, { folderId, folderName, virtual: folderToCreate });
      const conflicts: ImportBatchConflict[] = [];
      return { path: file.path, folderId, folderName, folderToCreate, preview: planned.preview, conflicts,
        folderKey: folderToCreate ? `new:${folderName}` : `id:${folderId ?? ''}` };
    });
    for (let i = 0; i < plans.length; i++) for (let j = i + 1; j < plans.length; j++) {
      const left = plans[i]; const right = plans[j]; if (!left || !right) continue;
      const sameUnit = left.preview.actions.some(a => a.unitId !== null && right.preview.actions.some(b => b.unitId === a.unitId));
      const sameLecture = left.folderKey === right.folderKey && left.preview.actions.some(a => a.unitId === null && right.preview.actions.some(b => b.unitId === null && b.title === a.title));
      for (const code of [...(sameUnit ? ['DUPLICATE_UNIT_ID'] as const : []), ...(sameLecture ? ['DUPLICATE_LECTURE_TITLE'] as const : [])]) {
        const message = code === 'DUPLICATE_UNIT_ID' ? '批内多个文件声明相同单元标识。' : '批内多个文件在同一目标文件夹声明同名讲义。';
        left.conflicts.push({ code, message, otherPath: right.path }); right.conflicts.push({ code, message, otherPath: left.path });
      }
    }
    return importPreviewBatchDataSchema.parse({ files: plans.map(plan => ({ ...plan, hasError: plan.conflicts.length > 0 || plan.preview.issues.some(issue => issue.level === 'error') })) });
  }
  batch(actor: ActorContext, rawId: string) {
    const parsed = z.uuid().safeParse(rawId); if (!parsed.success) return fail('VALIDATION_ERROR', '批次标识无效。');
    const rows = z.array(z.object({ id: z.string(), filename: z.string(), source_path: z.string().nullable(), created_at: z.string(), report_json: z.string() })).parse(this.getDb().prepare('SELECT id,filename,source_path,created_at,report_json FROM host_content_imports WHERE namespace_id=? AND batch_id=? ORDER BY created_at,rowid').all(actor.namespaceId, parsed.data));
    return importBatchDataSchema.parse({ batchId: parsed.data, files: rows.map(row => {
      let raw: unknown; try { raw = JSON.parse(row.report_json); } catch { return fail('IMPORT_REPORT_INVALID', '历史导入报告损坏。', 422); }
      const report = importCommitDataSchema.safeParse(raw);
      if (!report.success || report.data.importId !== row.id) return fail('IMPORT_REPORT_INVALID', '历史导入报告不符合契约。', 422);
      return { importId: row.id, filename: row.filename, sourcePath: row.source_path, folderId: report.data.folderId, createdAt: row.created_at, report: report.data };
    }) });
  }
  private async withAuthoringLock<T>(actor: ActorContext, action: () => Promise<T>): Promise<T> {
    const prior = this.locks.get(actor.namespaceId) ?? Promise.resolve();
    let unlock = () => {};
    const current = new Promise<void>(resolve => { unlock = resolve; });
    this.locks.set(actor.namespaceId, current);
    await prior;
    try { return await action(); }
    finally { unlock(); if (this.locks.get(actor.namespaceId) === current) this.locks.delete(actor.namespaceId); }
  }

  commit(actor: ActorContext, input: ImportCommitRequest, options?: { activeLectureOnly?: boolean }) {
    return this.withAuthoringLock(actor, async () => {
      if (options?.activeLectureOnly && !this.getDb().prepare(
        'SELECT 1 FROM host_library_lectures WHERE namespace_id=? AND id=? AND deleted_at IS NULL',
      ).get(actor.namespaceId, input.replaceLectureId)) fail('LECTURE_NOT_FOUND', '讲义不存在。', 404);
      return this.commitLocked(actor, input);
    });
  }

  private findQuestion(actor: ActorContext, id: string, unitId?: string) {
    const db = this.getDb();
    const activeUnits = 'SELECT * FROM host_library_units WHERE namespace_id=? AND deleted_at IS NULL';
    const rows = z.array(unitSource).parse(unitId === undefined
      ? db.prepare(`${activeUnits} ORDER BY id`).all(actor.namespaceId)
      : db.prepare(`${activeUnits} AND id=?`).all(actor.namespaceId, unitId));
    const hits = rows.flatMap(row => {
      const questions = unitQuestions(row);
      const order = questions.findIndex(question => question.id === id);
      const question = questions[order];
      return question ? [{ row, questions, question, order }] : [];
    });
    if (hits.length > 1) return fail('QUESTION_AMBIGUOUS', '当前资源库内有重名题目。', 422);
    return hits[0] ?? fail('QUESTION_NOT_FOUND', '题目不存在。', 404);
  }

  private questionData(actor: ActorContext, unitId: string, order: number, question: ReturnType<typeof unitQuestions>[number]) {
    return questionDetailSchema.parse({
      ...question, sourceMd: withQuestionId(question.sourceMd, question.id), unitId, order,
      version: questionRevisions(this.getDb(), actor.namespaceId, unitId).get(question.id) ?? 1,
    });
  }

  question(actor: ActorContext, id: string, unitId?: string) {
    const { row, question, order } = this.findQuestion(actor, id, unitId);
    return this.questionData(actor, row.id, order, question);
  }

  editQuestion(actor: ActorContext, id: string, source: string, unitId?: string) {
    return this.withAuthoringLock(actor, async () => {
      const { row, question, order, questions } = this.findQuestion(actor, id, unitId);
      const fragments = questions.map(item => withQuestionId(item.sourceMd, item.id));
      const blocks = processor.parse(source.trim()).children;
      if (blocks.length !== 1 || blocks[0]?.type !== 'containerDirective' || blocks[0].name !== 'question') {
        return fail('VALIDATION_ERROR', '每次只可提交一个完整题块。', 422);
      }
      const proposed = withQuestionId(source.trim(), id);
      if (fragments[order] === proposed) {
        const current = this.questionData(actor, row.id, order, question);
        if (current.version > 1) return questionUpdateDataSchema.parse({ ...current, issues: [] });
      }
      fragments[order] = proposed;
      const revised = await this.reviseUnit(actor, row, fragments, questions.map(item => item.id), { id, deletedSource: null });
      const updated = revised.questions[order];
      if (!updated) throw new Error('Updated question was not found after publication.');
      return questionUpdateDataSchema.parse({
        ...this.questionData(actor, row.id, order, updated), issues: [], lessonSynced: revised.lessonSynced,
      });
    });
  }

  deleteQuestion(actor: ActorContext, id: string, unitId?: string) {
    return this.withAuthoringLock(actor, async () => {
      const { row, questions, question } = this.findQuestion(actor, id, unitId);
      const remaining = questions.filter(item => item.id !== id);
      await this.reviseUnit(actor, row, questions.map(item => item.id === id ? '' : withQuestionId(item.sourceMd, item.id)),
        remaining.map(item => item.id), { id, deletedSource: question.sourceMd });
    });
  }

  reorderQuestions(actor: ActorContext, ids: string[], unitId?: string) {
    return this.withAuthoringLock(actor, async () => {
      const first = ids[0];
      if (!first) return fail('VALIDATION_ERROR', '请提供题序。');
      const { row, questions } = this.findQuestion(actor, first, unitId);
      const byId = new Map(questions.map(question => [question.id, question]));
      const ordered = ids.map(id => byId.get(id) ?? fail('VALIDATION_ERROR', '所有题目必须属于同一单元。'));
      if (ordered.length !== questions.length) fail('VALIDATION_ERROR', '请提供单元的完整题序。');
      if (ordered.every((question, index) => question.id === questions[index]?.id)) return;
      await this.reviseUnit(actor, row, ordered.map(question => withQuestionId(question.sourceMd, question.id)), ids);
    });
  }

  private async reviseUnit(
    actor: ActorContext, row: z.infer<typeof unitSource>, fragments: string[], expected: string[],
    changed?: { id: string; deletedSource: string | null },
  ) {
    const db = this.getDb();
    const nodes = processor.parse(row.markdown).children.filter(node => node.type === 'containerDirective' && node.name === 'question');
    if (nodes.length !== fragments.length) return fail('QUESTION_SOURCE_CHANGED', '无法定位原文中的题块。', 422);
    let markdown = row.markdown;
    for (let index = nodes.length - 1; index >= 0; index--) {
      const position = nodes[index]?.position;
      const start = position?.start.offset;
      const end = position?.end.offset;
      if (start === undefined || end === undefined) return fail('QUESTION_SOURCE_CHANGED', '无法定位原文中的题块。', 422);
      markdown = markdown.slice(0, start) + (fragments[index] ?? '') + markdown.slice(end);
    }
    if (Buffer.byteLength(markdown, 'utf8') > IMPORT_MAX_FILE_BYTES) fail('IMPORT_TOO_LARGE', '单文件不能超过 1MB。', 413);
    const linted = cachedLintDocument(markdown, { fallbackUnitId: row.id });
    const questions = linted.parsed.units.flatMap(unit => unit.questions);
    if (questions.length !== expected.length || questions.some((question, index) => question.id !== expected[index])) {
      fail('VALIDATION_ERROR', '编辑必须保留每道现有题的标识，且只能修改指定题块。', 422);
    }
    const errors = linted.issues.filter(issue => issue.level === 'error');
    if (errors.length && expected.length > 0) fail('LINT_ERROR', errors.map(issue => issue.message).join('\n'), 422);
    const linked = z.array(z.object({ id: z.string(), markdown: z.string() })).parse(db.prepare(`
      SELECT l.id,l.markdown FROM host_library_lectures l
      WHERE l.namespace_id=? AND l.kind='lesson' AND EXISTS
        (SELECT 1 FROM host_content_lesson_units r WHERE r.namespace_id=l.namespace_id AND r.lecture_id=l.id AND r.unit_id=?)
    `).all(actor.namespaceId, row.id));
    const sourceWasLesson = extractFrontmatterFast(row.markdown)?.kind === 'lesson';
    const lessons = linked.length || !sourceWasLesson ? linked : z.array(z.object({ id: z.string(), markdown: z.string() })).parse(db.prepare(
      "SELECT id,markdown FROM host_library_lectures WHERE namespace_id=? AND kind='lesson' AND markdown=?",
    ).all(actor.namespaceId, row.markdown));
    if (lessons.length > 1 || lessons.some(lecture => lecture.markdown !== row.markdown)) {
      fail('QUESTION_SOURCE_CHANGED', '讲练页与题库原文已经不一致。', 422);
    }

    let specVersion = row.spec_version;
    if (questions.length) {
      specVersion = this.nextSpecVersion(actor);
      const published = await this.handle.app.compileAndPublish(actor, {
        documentKind: 'ownclass.md-dsl', specId: row.spec_id, specVersion, presetId: 'instant_practice', source: markdown,
      });
      if (!published.ok) fail(published.error.code, published.error.message, 422);
    }
    const now = this.clock.nowIso();
    db.transaction(() => {
      const result = db.prepare(`UPDATE host_library_units SET markdown=?,spec_version=?,question_count=?,updated_at=?
        WHERE namespace_id=? AND id=? AND markdown=? AND deleted_at IS NULL`)
        .run(markdown, specVersion, questions.length, now, actor.namespaceId, row.id, row.markdown);
      if (!result.changes) fail('QUESTION_SOURCE_CHANGED', '原文已被修改，请刷新后重试。', 422);
      for (const lesson of lessons) {
        const saved = db.prepare('UPDATE host_library_lectures SET markdown=?,updated_at=? WHERE namespace_id=? AND id=? AND markdown=?')
          .run(markdown, now, actor.namespaceId, lesson.id, row.markdown);
        if (!saved.changes) fail('QUESTION_SOURCE_CHANGED', '讲练原文已被修改，请刷新后重试。', 422);
        db.prepare('INSERT OR IGNORE INTO host_content_lesson_units(namespace_id,lecture_id,unit_id) VALUES (?,?,?)')
          .run(actor.namespaceId, lesson.id, row.id);
      }
      if (changed) this.writeQuestionRevision(actor, row.id, changed.id, changed.deletedSource);
    }).immediate();
    return { questions, lessonSynced: lessons.length > 0 };
  }

  private writeQuestionRevision(actor: ActorContext, unitId: string, id: string, deletedSource: string | null) {
    this.getDb().prepare(`INSERT INTO host_library_question_edits(namespace_id,unit_id,question_id,revision,deleted_source)
      VALUES (?,?,?,2,?) ON CONFLICT(namespace_id,unit_id,question_id) DO UPDATE
      SET revision=revision+1,deleted_source=excluded.deleted_source`).run(actor.namespaceId, unitId, id, deletedSource);
  }
  private nextSpecVersion(actor: ActorContext) {
    // Compiler item versions equal spec versions. Select a fresh revision across
    // all namespace items/specs, not merely this unit, so duplicate public q.ids
    // cannot reuse another unit's immutable content or any historical run snapshot.
    const snapshot = this.handle.app.kernel.engine.exportPersistenceSnapshot();
    const used = new Set<string>([
      ...snapshot.contentItems.filter(item => item.namespaceId === actor.namespaceId).map(item => item.version),
      ...snapshot.compiledSpecs.filter(spec => spec.namespaceId === actor.namespaceId).map(spec => spec.version),
    ]);
    let version: string;
    do {
      // Keep the complete UUID in three numeric components. Each component is
      // at most 44 bits (a safe integer), matching the host's numeric x.y.z grammar.
      const uuid = crypto.randomUUID().replaceAll('-', '');
      version = [uuid.slice(0, 11), uuid.slice(11, 22), uuid.slice(22)].map(part => Number.parseInt(part, 16)).join('.');
    } while (used.has(version));
    return version;
  }
  private redirectLessonItems(actor: ActorContext, lectureId: string, oldUnitIds: readonly string[], units: readonly { id: string; title: string }[], now: string) {
    const db = this.getDb();
    const courses = z.array(z.object({ course_id: z.string(), id: z.string() })).parse(db.prepare("SELECT course_id,id FROM host_course_items WHERE namespace_id=? AND item_type='lecture' AND ref_id=?").all(actor.namespaceId, lectureId));
    const first = units[0];
    for (const course of courses) {
      if (first) for (const oldId of oldUnitIds) db.prepare("UPDATE host_course_items SET ref_id=?,title=? WHERE namespace_id=? AND course_id=? AND item_type='unit' AND ref_id=?").run(first.id, first.title, actor.namespaceId, course.course_id, oldId);
      for (const unit of units) {
        if (db.prepare("SELECT 1 FROM host_course_items WHERE namespace_id=? AND course_id=? AND item_type='unit' AND ref_id=?").get(actor.namespaceId, course.course_id, unit.id)) continue;
        const id = crypto.randomUUID();
        const order = z.object({ n: z.number() }).parse(db.prepare('SELECT COALESCE(MAX(sort_order),-1)+1 AS n FROM host_course_items WHERE namespace_id=? AND course_id=?').get(actor.namespaceId, course.course_id)).n;
        // Hidden catalog support entry: lessonContext resolves this actual unit;
        // the visible entry and its ID/order/visibility remain the lesson itself.
        db.prepare("INSERT INTO host_course_items(id,course_id,namespace_id,item_type,ref_id,title,sort_order,visible,created_at) VALUES (?,?,?,'unit',?,?,?,0,?)").run(id, course.course_id, actor.namespaceId, unit.id, unit.title, order, now);
        const parents = { ...readCourseItemParentsKv(db, actor.namespaceId, course.course_id).teacherParents };
        parents[id] = parents[course.id] ?? null;
        db.prepare("INSERT INTO host_kv_prefs(namespace_id,scope_id,pref_key,value_json,updated_at) VALUES (?,?,'course_item_parents',?,?) ON CONFLICT(namespace_id,scope_id,pref_key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at").run(actor.namespaceId, course.course_id, JSON.stringify(parents), now);
      }
    }
  }
  private async commitLocked(actor: ActorContext, input: ImportCommitRequest) {
    const checked = this.plan(actor, input);
    const target = this.target(actor, input.replaceLectureId ? { ...input, folderId: checked.folderId } : input);
    const { linted, preview, lectures: plannedLectures, normalizedSource } = this.plan(actor, input, { folderId: target.folderId,
      folderName: target.createFolder?.name ?? this.folder(actor, target.folderId)?.name ?? null, virtual: !!target.createFolder });
    if (linted.issues.some(i => i.level === 'error')) fail('LINT_ERROR', linted.issues.filter(i => i.level === 'error').map(i => i.message).join('\n'), 422);
    if (linted.parsed.units.length > 1) fail('VALIDATION_ERROR', '请按单元拆分文件后导入。');
    const db = this.getDb(); const now = this.clock.nowIso();
    const units = []; let inserted = 0; let updated = 0;
    const prepared: { id: string; specId: string; specVersion: string; source: string; unit: (typeof linted.parsed.units)[number]; folderId: string | null; questionCount: number; changedIds: string[] }[] = [];
    for (const unit of linted.parsed.units) {
      const old = this.existingUnit(actor, unit.id);
      const id = old?.id ?? crypto.randomUUID(); const specId = old?.spec_id ?? `unit_${crypto.randomBytes(10).toString('hex')}`;
      // Unique immutable revisions also keep prior runs pinned if publication precedes a failed host transaction.
      const specVersion = this.nextSpecVersion(actor);
      const oldQuestions = old ? cachedParseDocument(old.markdown).units.flatMap(u => u.questions) : [];
      const newIds = new Set(unit.questions.map(q => q.id)); const oldIds = new Set(oldQuestions.map(q => q.id));
      const kept = preview.summary.kind === 'lesson' ? [] : oldQuestions.filter(q => !newIds.has(q.id));
      const source = kept.length ? `${normalizedSource.trimEnd()}\n\n${kept.map(q => q.sourceMd).join('\n\n')}\n` : normalizedSource;
      const pub = await this.handle.app.compileAndPublish(actor, { documentKind: 'ownclass.md-dsl', specId, specVersion, presetId: 'instant_practice', source });
      if (!pub.ok) fail(pub.error.code, pub.error.message, 422);
      inserted += unit.questions.filter(q => !oldIds.has(q.id)).length;
      updated += unit.questions.filter(q => oldIds.has(q.id)).length;
      const priorSource = new Map(oldQuestions.map(question => [question.id, question.sourceMd]));
      const revisions = old ? questionRevisions(db, actor.namespaceId, old.id) : new Map<string, number>();
      const changedIds = unit.questions.filter(question =>
        priorSource.has(question.id) ? priorSource.get(question.id) !== question.sourceMd : revisions.has(question.id),
      ).map(question => question.id);
      prepared.push({ id, specId, specVersion, source, unit, folderId: old ? old.folder_id : target.folderId,
        questionCount: unit.questions.length + kept.length, changedIds });
      units.push({ id, title: unit.title, inserted: !old, updated: !!old });
    }
    const lectures = plannedLectures.map(({ lecture, old, superseded }) => ({
      id: old?.id ?? crypto.randomUUID(), title: lecture.title, inserted: !old, updated: !!old, old, superseded,
      markdown: preview.summary.kind === 'lesson' || (preview.summary.kind === 'lecture' && plannedLectures.length === 1)
        ? normalizedSource : `---\nkind: lecture\n---\n\n${lecture.markdown}`,
    }));
    const report = importCommitDataSchema.parse({ importId: crypto.randomUUID(), kind: preview.summary.kind, courseId: target.course?.id ?? null, folderId: target.folderId, units, lectures, questions: { inserted, updated } });
    db.transaction(() => {
      if (target.createFolder) db.prepare('INSERT INTO host_library_folders(id,namespace_id,name,sort_order,created_at) VALUES (?,?,?,0,?)').run(target.createFolder.id, actor.namespaceId, target.createFolder.name, now);
      else this.folder(actor, target.folderId);
      for (const u of prepared) {
        db.prepare(`INSERT INTO host_library_units(id,namespace_id,folder_id,spec_id,spec_version,title,topic,question_count,markdown,deleted_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,NULL,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title, topic=excluded.topic, spec_version=excluded.spec_version,
          question_count=excluded.question_count, markdown=excluded.markdown, deleted_at=NULL, updated_at=excluded.updated_at`).run(u.id, actor.namespaceId, u.folderId, u.specId, u.specVersion, u.unit.title, u.unit.topic ?? '', u.questionCount, u.source, now);
        db.prepare('INSERT OR REPLACE INTO host_content_import_keys VALUES (?,?,?)').run(actor.namespaceId, u.unit.id, u.id);
        for (const id of u.changedIds) this.writeQuestionRevision(actor, u.id, id, null);
      }
      for (const lecture of lectures) {
        db.prepare(`INSERT INTO host_library_lectures(id,namespace_id,folder_id,kind,title,markdown,deleted_at,updated_at)
          VALUES (?,?,?,?,?,?,NULL,?) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, title=excluded.title, markdown=excluded.markdown, deleted_at=NULL, updated_at=excluded.updated_at`).run(lecture.id, actor.namespaceId, target.folderId, preview.summary.kind === 'lesson' ? 'lesson' : 'lecture', lecture.title, lecture.markdown, now);
        const embedded = preview.summary.kind === 'lesson' ? prepared.filter(unit => unit.unit.lectureTitle === lecture.title).map(unit => ({ id: unit.id, title: unit.unit.title })) : [];
        if (lecture.old && embedded[0] && (lecture.old.kind === 'lecture' || cachedParseDocument(lecture.old.markdown).units.length === 0)) {
          // A prior lesson may have become plain text and now gain new questions.
          // Extend its recorded terminal transitions without rewriting old origins.
          const terminals = z.array(z.object({ old_unit_id: z.string() })).parse(db.prepare('SELECT DISTINCT old_unit_id FROM host_content_lesson_supersessions WHERE namespace_id=? AND lecture_id=? AND new_unit_id IS NULL').all(actor.namespaceId, lecture.id));
          for (const terminal of terminals) db.prepare('INSERT INTO host_content_lesson_supersessions(id,namespace_id,lecture_id,old_unit_id,new_unit_id,created_at) VALUES (?,?,?,?,?,?)').run(crypto.randomUUID(), actor.namespaceId, lecture.id, terminal.old_unit_id, embedded[0].id, now);
        }
        for (const old of lecture.superseded) {
          if (db.prepare('SELECT 1 FROM host_content_lesson_units WHERE namespace_id=? AND unit_id=? AND lecture_id<>?').get(actor.namespaceId, old.id, lecture.id)) fail('IMPORT_SOURCE_AMBIGUOUS', '旧嵌入单元仍由另一讲练页引用，不能自动接管。', 422);
          db.prepare('INSERT INTO host_content_lesson_supersessions(id,namespace_id,lecture_id,old_unit_id,new_unit_id,created_at) VALUES (?,?,?,?,?,?)').run(crypto.randomUUID(), actor.namespaceId, lecture.id, old.id, embedded[0]?.id ?? null, now);
          db.prepare('UPDATE host_library_units SET deleted_at=?,updated_at=? WHERE namespace_id=? AND id=?').run(now, now, actor.namespaceId, old.id);
        }
        db.prepare('DELETE FROM host_content_lesson_units WHERE namespace_id=? AND lecture_id=?').run(actor.namespaceId, lecture.id);
        for (const unit of embedded) db.prepare('INSERT INTO host_content_lesson_units(namespace_id,lecture_id,unit_id) VALUES (?,?,?)').run(actor.namespaceId, lecture.id, unit.id);
        this.redirectLessonItems(actor, lecture.id, lecture.superseded.map(unit => unit.id), embedded, now);
        if (lecture.old) db.prepare("UPDATE host_course_items SET title=? WHERE namespace_id=? AND item_type='lecture' AND ref_id=? AND title=?").run(lecture.title, actor.namespaceId, lecture.id, lecture.old.title);
      }
      this.appendCourse(actor, target, [...prepared.map(u => ({ id: u.id, title: u.unit.title, kind: 'unit' as const })), ...lectures.map(l => ({ id: l.id, title: l.title, kind: 'lecture' as const }))], now);
      db.prepare('INSERT INTO host_content_imports(id,namespace_id,filename,markdown,report_json,created_at,batch_id,source_path) VALUES (?,?,?,?,?,?,?,?)').run(report.importId, actor.namespaceId, input.filename, input.markdown, JSON.stringify(report), now, input.batchId ?? null, input.sourcePath ?? null);
    }).immediate();
    const first = prepared[0];
    return { ...report, ...(first ? { unitId: first.id, specId: first.specId, specVersion: first.specVersion, title: first.unit.title, questionCount: first.questionCount } : {}) };
  }
}

export class SharedContentService {
  readonly root: string;
  constructor(private readonly getDb: () => Database.Database, private readonly clock: Clock, directory?: string) {
    this.root = path.resolve(directory ?? path.join(path.dirname(getDb().name), 'shared'));
  }
  private ensureRoot() {
    fs.mkdirSync(this.root, { recursive: true });
    const stat = fs.lstatSync(this.root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('VALIDATION_ERROR', '共享目录不可用。');
    return fs.realpathSync(this.root);
  }
  private validFilename(raw: string) {
    return sharedFilenameSchema.safeParse(raw).success && !/[:\u0000-\u001f]/.test(raw) && !raw.endsWith('.') && !raw.endsWith(' ');
  }
  private filename(raw: string) {
    return this.validFilename(raw) ? raw : fail('VALIDATION_ERROR', '共享文件名不合法。');
  }
  private readRegular(filename: string, limit: number): string | null {
    const root = this.ensureRoot(); const file = path.join(root, filename);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > limit || fs.realpathSync(file) !== file) return null;
      const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const actual = fs.fstatSync(fd);
        if (!actual.isFile() || actual.dev !== stat.dev || actual.ino !== stat.ino || actual.size > limit) return null;
        const bytes = Buffer.alloc(limit + 1); const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
        return count > limit ? null : bytes.subarray(0, count).toString('utf8');
      } finally { fs.closeSync(fd); }
    } catch (error) {
      if (error instanceof Error && 'code' in error && ['ENOENT', 'ELOOP'].includes(String(error.code))) return null;
      throw error;
    }
  }
  private meta(filename: string) {
    const text = this.readRegular(`${filename}.meta.json`, 8192);
    if (!text) return null;
    try { return metadataSchema.safeParse(JSON.parse(text)).data ?? null; } catch { return null; }
  }
  private scan() {
    const root = this.ensureRoot(); let oversizeHidden = 0;
    const files: { filename: string; modified: string; mtimeMs: number; size: number }[] = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink() || !/\.md$/i.test(entry.name) || !this.validFilename(entry.name)) continue;
      const stat = fs.lstatSync(path.join(root, entry.name));
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      if (stat.size > IMPORT_MAX_FILE_BYTES) { oversizeHidden++; continue; }
      files.push({ filename: entry.name, modified: stat.mtime.toISOString(), mtimeMs: stat.mtimeMs, size: stat.size });
    }
    return { files, oversizeHidden };
  }
  read(raw: string) {
    const filename = this.filename(raw);
    if (!/\.md$/i.test(filename)) return fail('SHARED_FILE_NOT_FOUND', '共享文件不存在。', 404);
    const file = this.scan().files.find(f => f.filename === filename);
    const markdown = file ? this.readRegular(filename, IMPORT_MAX_FILE_BYTES) : null;
    return file && markdown !== null ? { ...file, markdown } : fail('SHARED_FILE_NOT_FOUND', '共享文件不存在。', 404);
  }
  private readonly summaryCache = new Map<
    string,
    { mtimeMs: number; size: number; kind: 'lecture' | 'lesson' | 'practice'; title: string; questionCount: number }
  >();

  list(principalId: string, admin: boolean) {
    const scan = this.scan();
    const candidates = scan.files.map(file => ({ ...file, meta: this.meta(file.filename) }))
      .sort((a, b) => (b.meta?.publishedAt ?? b.modified).localeCompare(a.meta?.publishedAt ?? a.modified) || a.filename.localeCompare(b.filename));
    const liveNames = new Set(scan.files.map(f => f.filename));
    for (const cachedName of this.summaryCache.keys()) {
      if (!liveNames.has(cachedName)) this.summaryCache.delete(cachedName);
    }
    const files: SharedFileSummary[] = [];
    for (const file of candidates) {
      if (files.length === 200) break;
      let cached = this.summaryCache.get(file.filename);
      if (!cached || cached.mtimeMs !== file.mtimeMs || cached.size !== file.size) {
        const markdown = this.readRegular(file.filename, IMPORT_MAX_FILE_BYTES);
        if (markdown === null) continue;
        const parsed = cachedParseDocument(markdown);
        const docKind = parsed.frontmatter?.kind;
        cached = {
          mtimeMs: file.mtimeMs,
          size: file.size,
          kind: docKind === 'lecture' || docKind === 'lesson' ? docKind : 'practice',
          title: parsed.lectures[0]?.title || parsed.units[0]?.title || file.filename.replace(/\.md$/i, '') || file.filename,
          questionCount: markdown.split(/\r?\n/).filter(line => QUESTION_FENCE_RE.test(line)).length,
        };
        this.summaryCache.set(file.filename, cached);
      }
      const meta = file.meta;
      files.push({ filename: file.filename, kind: cached.kind, title: cached.title, questionCount: cached.questionCount,
        publisher: meta?.loginName ?? null, publishedAt: meta?.publishedAt ?? file.modified,
        source: meta ? 'published' : 'local', canDelete: admin || meta?.teacherId === principalId });
    }
    return sharedFileListSchema.parse({ files, truncated: candidates.length > 200, oversizeHidden: scan.oversizeHidden });
  }
  publish(actor: ActorContext, resource: 'units' | 'lectures', id: string) {
    const db = this.getDb();
    const sql = resource === 'units' ? "SELECT markdown,title,'practice' AS kind FROM host_library_units WHERE namespace_id=? AND id=? AND deleted_at IS NULL"
      : 'SELECT markdown,title,kind FROM host_library_lectures WHERE namespace_id=? AND id=? AND deleted_at IS NULL';
    const row = librarySourceSchema.optional().parse(db.prepare(sql).get(actor.namespaceId, id));
    if (!row) return fail('RESOURCE_NOT_FOUND', '资源不存在。', 404);
    if (Buffer.byteLength(row.markdown, 'utf8') > IMPORT_MAX_FILE_BYTES) fail('IMPORT_TOO_LARGE', '共享文件不能超过 1MB。', 413);
    const account = z.object({ username: teacherLoginNameSchema }).parse(db.prepare('SELECT username FROM host_accounts WHERE account_id=? AND namespace_id=?').get(actor.principalId, actor.namespaceId));
    const root = this.ensureRoot(); const publishedAt = this.clock.nowIso();
    const base = `${account.username}-${row.kind}-${publishedAt.replace(/[:.]/g, '-')}`;
    let filename = `${base}.md`; let ordinal = 1;
    while (fs.existsSync(path.join(root, filename)) || fs.existsSync(path.join(root, `${filename}.meta.json`))) filename = `${base}-${++ordinal}.md`;
    fs.writeFileSync(path.join(root, filename), row.markdown, { encoding: 'utf8', flag: 'wx' });
    try { fs.writeFileSync(path.join(root, `${filename}.meta.json`), JSON.stringify({ teacherId: actor.principalId, loginName: account.username, publishedAt }), { encoding: 'utf8', flag: 'wx' }); }
    catch (error) { fs.unlinkSync(path.join(root, filename)); throw error; }
    return { filename };
  }
  delete(principalId: string, admin: boolean, raw: string) {
    const { filename } = this.read(raw); const meta = this.meta(filename);
    if (!admin && meta?.teacherId !== principalId) fail('FORBIDDEN_SHARED_FILE', '只能删除本人发布的共享文件。', 403);
    const root = this.ensureRoot(); fs.unlinkSync(path.join(root, filename));
    const metadata = path.join(root, `${filename}.meta.json`);
    if (fs.existsSync(metadata) && !fs.lstatSync(metadata).isSymbolicLink()) fs.unlinkSync(metadata);
    return null;
  }
}
