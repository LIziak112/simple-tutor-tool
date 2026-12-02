import fs from 'node:fs';
import type Database from 'better-sqlite3';
import type { McpServer } from '@modelcontextprotocol/server';
import type { ActorContext, Clock } from '@learning-kernel/core';
import type { RestartableOwnClassKernel } from '@ownclass/plugins';
import {
  IMPORT_MAX_FILE_BYTES, learningPackExportRequestSchema, learningPackSchema, learningPackV2Schema,
  listDirectives, parsedDocumentSchema, specFileNameSchema, type SpecFileName,
} from '@tutor/contract';
import {
  lintDocument, parseDocument, LINT_RULES, renderSpecMarkdown,
  renderPromptTemplateMarkdown, renderCapabilitiesManifest,
} from '@tutor/md-dsl';
import { z } from 'zod';
import { principalIdSchema, type McpIdentity } from './mcp-auth.js';
import { publicStudentId } from './contract-dto-builders.js';
import { prepareLearningPack } from './learning-pack-export.js';
import { McpTeacherLearningError, McpTeacherLearningReads, teacherQuestionRecordInputSchema, teacherQuestionStatsInputSchema } from './mcp-teacher-learning-tools.js';

export class McpContentError extends Error {}
const readAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const pageSchema = { limit: z.number().int().min(1).max(100).default(30), offset: z.number().int().min(0).max(100000).default(0) };
const unitSchema = z.object({ id: z.string(), title: z.string(), topic: z.string(), folder_id: z.string().nullable(), spec_id: z.string(), spec_version: z.string(), question_count: z.number().int(), updated_at: z.string() });
const lectureSchema = z.object({ id: z.string(), title: z.string(), kind: z.enum(['lecture', 'lesson']), folder_id: z.string().nullable(), updated_at: z.string() });
const courseSchema = z.object({ course_id: z.string(), title: z.string(), description: z.string(), created_at: z.string() });
const preferenceSchema = z.object({ value_json: z.string() });
const courseItemSchema = z.object({ id: z.string(), item_type: z.enum(['section', 'lecture', 'unit']), ref_id: z.string(), title: z.string(), sort_order: z.number(), visible: z.number().int().min(0).max(1), created_at: z.string() });
const unitColumns = 'id,title,topic,folder_id,spec_id,spec_version,question_count,updated_at';
const lectureColumns = 'id,title,kind,folder_id,updated_at';

export interface McpContentDeps {
  readonly getDb: () => Database.Database;
  readonly handle: RestartableOwnClassKernel;
  readonly clock: Clock;
  readonly blobDir: string;
}

export type Guard = (operation: () => Record<string, unknown> | Promise<Record<string, unknown>>) => Promise<{
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}>;

export function ownerActor(identity: McpIdentity): ActorContext {
  if (identity.endpoint === 'teacher') return identity.actor;
  if (identity.endpoint !== 'personal') throw new McpContentError('FORBIDDEN');
  const owner = principalIdSchema.parse(identity.actor.hostMeta?.['teacherId']);
  return { ...identity.actor, principalId: owner, hostMeta: { role: 'teacher' } };
}

function specContent(file: SpecFileName): string {
  const directives = listDirectives();
  switch (file) {
    case 'rules.md': return renderSpecMarkdown({ directives, rules: LINT_RULES });
    case 'prompt.md': return renderPromptTemplateMarkdown(directives);
    case 'capabilities.json': return renderCapabilitiesManifest(directives);
    case 'schema.json': return JSON.stringify(z.toJSONSchema(parsedDocumentSchema));
    case 'example.md': return fs.readFileSync(new URL('../../../docs/dsl/完整样例.md', import.meta.url), 'utf8');
    default: { const exhaustive: never = file; return exhaustive; }
  }
}

/** The host library stores authoring source; learning truth still comes from Kernel/export services. */
export class McpContentReads {
  constructor(private readonly getDb: () => Database.Database) {}

  catalog(actor: ActorContext, limit: number, offset: number) {
    const db = this.getDb();
    const units = z.array(unitSchema).parse(db.prepare(`SELECT ${unitColumns} FROM host_library_units WHERE namespace_id=? AND deleted_at IS NULL ORDER BY updated_at DESC,id LIMIT ? OFFSET ?`).all(actor.namespaceId, limit + 1, offset));
    const lectures = z.array(lectureSchema).parse(db.prepare(`SELECT ${lectureColumns} FROM host_library_lectures WHERE namespace_id=? AND deleted_at IS NULL ORDER BY updated_at DESC,id LIMIT ? OFFSET ?`).all(actor.namespaceId, limit + 1, offset));
    const folders = z.array(z.object({ id: z.string(), name: z.string(), sort_order: z.number() })).parse(db.prepare('SELECT id,name,sort_order FROM host_library_folders WHERE namespace_id=? ORDER BY sort_order,id LIMIT ? OFFSET ?').all(actor.namespaceId, limit + 1, offset));
    return {
      units: units.slice(0, limit).map(row => ({ id: row.id, title: row.title, topic: row.topic || null, folderId: row.folder_id, questionCount: row.question_count, updatedAt: row.updated_at })),
      lectures: lectures.slice(0, limit).map(row => ({ id: row.id, title: row.title, kind: row.kind, folderId: row.folder_id, updatedAt: row.updated_at })),
      folders: folders.slice(0, limit).map(row => ({ id: row.id, name: row.name, order: row.sort_order })),
      nextOffset: Math.max(units.length, lectures.length, folders.length) > limit ? offset + limit : null,
    };
  }

  unit(actor: ActorContext, unitId: string) {
    const row = unitSchema.extend({ markdown: z.string() }).optional().parse(this.getDb().prepare(`SELECT ${unitColumns},markdown FROM host_library_units WHERE namespace_id=? AND id=? AND deleted_at IS NULL`).get(actor.namespaceId, unitId));
    if (!row) throw new McpContentError('UNIT_NOT_FOUND');
    return { id: row.id, title: row.title, folderId: row.folder_id, specId: row.spec_id, specVersion: row.spec_version, markdown: row.markdown, units: parseDocument(row.markdown).units };
  }

  lecture(actor: ActorContext, lectureId: string) {
    const row = lectureSchema.extend({ markdown: z.string() }).optional().parse(this.getDb().prepare(`SELECT ${lectureColumns},markdown FROM host_library_lectures WHERE namespace_id=? AND id=? AND deleted_at IS NULL`).get(actor.namespaceId, lectureId));
    if (!row) throw new McpContentError('LECTURE_NOT_FOUND');
    return { id: row.id, title: row.title, kind: row.kind, folderId: row.folder_id, markdown: row.markdown, updatedAt: row.updated_at };
  }

  search(actor: ActorContext, q: string, unitId: string | undefined, limit: number, offset: number) {
    const ids = z.array(z.object({ id: z.string() })).parse(this.getDb().prepare('SELECT id FROM host_library_units WHERE namespace_id=? AND deleted_at IS NULL ORDER BY id').all(actor.namespaceId));
    const selected = unitId === undefined ? ids : [{ id: unitId }];
    const questions = [];
    const query = q.toLocaleLowerCase();
    let matched = 0;
    for (const row of selected) {
      const unit = this.unit(actor, row.id);
      for (const question of unit.units.flatMap(item => item.questions)) {
        if (!`${question.id}\n${question.stemMd}\n${question.knowledge.join(' ')}`.toLocaleLowerCase().includes(query)) continue;
        if (matched++ < offset) continue;
        if (questions.length === limit) return { questions, nextOffset: offset + limit };
        questions.push({ unitId: row.id, unitTitle: unit.title, question });
      }
    }
    return { questions, nextOffset: null };
  }

  courses(actor: ActorContext, archived: boolean, limit: number, offset: number) {
    const db = this.getDb();
    const rows = z.array(courseSchema).parse(db.prepare('SELECT course_id,title,description,created_at FROM host_courses WHERE namespace_id=? ORDER BY created_at DESC,course_id').all(actor.namespaceId));
    const courses = rows.map(row => {
      const pref = preferenceSchema.optional().parse(db.prepare("SELECT value_json FROM host_kv_prefs WHERE namespace_id=? AND scope_id=? AND pref_key='course_meta'").get(actor.namespaceId, row.course_id));
      const meta = z.object({ archivedAt: z.string().nullable().optional() }).parse(pref ? JSON.parse(pref.value_json) : {});
      return { id: row.course_id, name: row.title, description: row.description || null, archivedAt: meta.archivedAt ?? null, createdAt: row.created_at };
    }).filter(row => (row.archivedAt !== null) === archived);
    return { courses: courses.slice(offset, offset + limit), total: courses.length, nextOffset: courses.length > offset + limit ? offset + limit : null };
  }

  course(actor: ActorContext, courseId: string) {
    const db = this.getDb();
    const row = courseSchema.optional().parse(db.prepare('SELECT course_id,title,description,created_at FROM host_courses WHERE namespace_id=? AND course_id=?').get(actor.namespaceId, courseId));
    if (!row) throw new McpContentError('COURSE_NOT_FOUND');
    const pref = preferenceSchema.optional().parse(db.prepare("SELECT value_json FROM host_kv_prefs WHERE namespace_id=? AND scope_id=? AND pref_key='course_item_parents'").get(actor.namespaceId, courseId));
    const parents = z.record(z.string(), z.string().nullable()).parse(pref ? JSON.parse(pref.value_json) : {});
    const items = z.array(courseItemSchema).parse(db.prepare('SELECT id,item_type,ref_id,title,sort_order,visible,created_at FROM host_course_items WHERE namespace_id=? AND course_id=? ORDER BY sort_order,id').all(actor.namespaceId, courseId));
    return { courseId: row.course_id, name: row.title, items: items.map(item => ({ id: item.id, kind: item.item_type, refId: item.ref_id || null, title: item.title, parentId: parents[item.id] ?? null, order: item.sort_order, visible: item.visible === 1 })) };
  }
}

export function registerMcpContentTools(server: McpServer, deps: McpContentDeps, identity: McpIdentity, guarded: Guard): void {
  if (identity.endpoint === 'student') return;
  const actor = ownerActor(identity);
  if (identity.endpoint === 'teacher') {
    const learning = new McpTeacherLearningReads(deps);
    const read = (operation: () => Promise<Record<string, unknown>>) => guarded(async () => {
      try { return await operation(); }
      catch (error) {
        if (error instanceof McpTeacherLearningError) throw new McpContentError(error.message);
        throw error;
      }
    });
    server.registerTool('get_question_learning_record', {
      description: '读取名下指定学生一道题的已提交学习历次记录（含课程重做）。questionId 使用授权查询返回的 source_ 标识或唯一 Kernel nodeId，不能用裸题号猜来源。冻结题面、作答和反馈来自教师授权投影。',
      inputSchema: teacherQuestionRecordInputSchema, annotations: readAnnotations,
    }, input => read(() => learning.record(actor, input)));
    server.registerTool('get_question_stats', {
      description: '分页汇总教师空间内已提交题目统计，可按名下学生及题目筛选。复用网页统计口径：跨作业按已验证源题合并、课程只计首轮；未判定保持 pending，用时未知为 null，不重新判分。',
      inputSchema: teacherQuestionStatsInputSchema, annotations: readAnnotations,
    }, input => read(() => learning.stats(actor, input)));
  }
  const reads = new McpContentReads(deps.getDb);
  server.registerTool('get_dsl_spec', {
    description: '读取当前注册表生成的 DSL 规范、提示模板、JSON schema、能力清单或完整样例。',
    inputSchema: z.object({ file: specFileNameSchema.default('rules.md') }).strict(), annotations: readAnnotations,
  }, ({ file }) => guarded(() => ({ file, content: specContent(file) })));
  server.registerTool('lint_markdown', {
    description: '使用正式 DSL 解析器与规则检查 Markdown，不导入、不发布、不写库。',
    inputSchema: z.object({ markdown: z.string().min(1).max(IMPORT_MAX_FILE_BYTES) }).strict(), annotations: readAnnotations,
  }, ({ markdown }) => guarded(() => {
    if (Buffer.byteLength(markdown) > IMPORT_MAX_FILE_BYTES) throw new McpContentError('IMPORT_TOO_LARGE');
    const linted = lintDocument(markdown);
    return { valid: !linted.issues.some(issue => issue.level === 'error'), issues: linted.issues, unitCount: linted.parsed.units.length, lectureCount: linted.parsed.lectures.length };
  }));
  server.registerTool('get_library_catalog', {
    description: '分页读取当前内容空间的文件夹、未删除题目单元和讲义目录；不包含其他教师内容。', inputSchema: z.object(pageSchema).strict(), annotations: readAnnotations,
  }, ({ limit, offset }) => guarded(() => reads.catalog(actor, limit, offset)));
  server.registerTool('get_unit', {
    description: '读取本人内容空间单元的 DSL 原文与完整题目（含作者参考答案）；普通班级学生不开放。', inputSchema: z.object({ unitId: z.string().min(1).max(256) }).strict(), annotations: readAnnotations,
  }, ({ unitId }) => guarded(() => reads.unit(actor, unitId)));
  server.registerTool('get_lecture', {
    description: '读取本人内容空间未删除讲义的完整 Markdown。', inputSchema: z.object({ lectureId: z.string().min(1).max(256) }).strict(), annotations: readAnnotations,
  }, ({ lectureId }) => guarded(() => reads.lecture(actor, lectureId)));
  server.registerTool('search_questions', {
    description: '搜索本人题库中的题号、题干和考点，返回作者视角完整题目。', inputSchema: z.object({ q: z.string().trim().max(200).default(''), unitId: z.string().min(1).max(256).optional(), ...pageSchema }).strict(), annotations: readAnnotations,
  }, ({ q, unitId, limit, offset }) => guarded(() => reads.search(actor, q, unitId, limit, offset)));
  server.registerTool('list_courses', {
    description: '分页读取本人课程目录，默认不含归档课程。', inputSchema: z.object({ archived: z.boolean().default(false), ...pageSchema }).strict(), annotations: readAnnotations,
  }, ({ archived, limit, offset }) => guarded(() => reads.courses(actor, archived, limit, offset)));
  server.registerTool('get_course_catalog', {
    description: '读取本人课程的目录、父子关系、资源引用和发布状态，不越权读取其他空间。', inputSchema: z.object({ courseId: z.uuid() }).strict(), annotations: readAnnotations,
  }, ({ courseId }) => guarded(() => reads.course(actor, courseId)));
  server.registerTool('get_student_learning_pack', {
    description: '复用正式 Host 学情导出装配器生成 pack.json 与提示词；个人入口只允许本人且必须开启实时上下文。附件二进制不内联，请使用网页导出获取。',
    inputSchema: learningPackExportRequestSchema.strict(), annotations: readAnnotations,
  }, input => guarded(async () => {
    if (input.modules.ink || input.modules.evidence) throw new McpContentError('附件请使用网页学情导出；MCP 不内联二进制。');
    if (identity.endpoint === 'personal') {
      if (!identity.liveContextEnabled) throw new McpContentError('实时学习上下文未开启。');
      const id = publicStudentId(identity.actor.principalId);
      if (input.scope.studentIds?.some(studentId => studentId !== id)) throw new McpContentError('STUDENT_NOT_FOUND');
      input = { ...input, scope: { ...input.scope, studentIds: [id] } };
    }
    const prepared = await prepareLearningPack({ ...deps, db: deps.getDb(), actor, namespaceId: actor.namespaceId, request: input, generatedAt: deps.clock.nowIso() });
    if (!prepared.ok) throw new McpContentError(`${prepared.error.code}: ${prepared.error.message}`);
    const rawPack = prepared.value.files.find(file => file.path === 'pack.json');
    const prompt = prepared.value.files.find(file => file.path === 'prompt.md');
    if (!rawPack || !prompt) throw new McpContentError('EXPORT_INVALID');
    const parsed: unknown = JSON.parse(Buffer.from(rawPack.bytes).toString('utf8'));
    const pack = input.packVersion === 2 ? learningPackV2Schema.parse(parsed) : learningPackSchema.parse(parsed);
    return { pack, prompt: Buffer.from(prompt.bytes).toString('utf8'), preview: prepared.value.preview };
  }));
}
