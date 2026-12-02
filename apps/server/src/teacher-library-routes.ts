import type { Context, Hono, Handler } from 'hono';
import type { ActorContext, Clock } from '@learning-kernel/core';
import {
  lectureDetailSchema, lectureMetaUpdateSchema, lectureUpdateDataSchema, lectureUpdateRequestSchema,
  libraryBatchDataSchema, libraryBatchRequestSchema, libraryFolderCreateSchema, libraryFolderReorderSchema,
  libraryListQuerySchema, listDirectives, questionAuthoringQuerySchema, questionUpdateRequestSchema,
  reorderRequestSchema, unitMetaUpdateSchema,
} from '@tutor/contract';
import { lintDocument, processor, renderCapabilitiesManifest } from '@tutor/md-dsl';
import { z } from 'zod';
import { HostLibraryService, LibraryError, type LibraryKind } from './host-library-service.js';
import { CourseCatalogError, type HostCourseCatalogService } from './host-course-catalog-service.js';
import { SharedContentError, type ContentImportService, type SharedContentService } from './shared-content-service.js';
import type { HostMediaService } from './host-media-service.js';
import { createLearningPackZip, type LearningPackZipEntry } from './learning-pack-zip.js';

type ReadJson = (request: Request) => Promise<
  { ok: true; data: Record<string, unknown> } | { ok: false; status: 400 | 413 | 415; message: string }
>;

export function mountTeacherLibraryRoutes(deps: {
  app: Hono;
  library: HostLibraryService;
  courses: HostCourseCatalogService;
  shared: SharedContentService;
  imports: ContentImportService;
  media: HostMediaService;
  clock: Clock;
  readJsonBounded: ReadJson;
  resolveTeacher: (c: Context) => ActorContext | null;
}) {
  const { app, library, courses, shared, imports, media } = deps;
  const handle = (fn: (actor: ActorContext, c: Context) => Response | Promise<Response>): Handler => async c => {
    const actor = deps.resolveTeacher(c);
    if (!actor) return c.json({ ok: false, error: 'UNAUTHORIZED', message: '未登录教师账号。' }, 401);
    try {
      c.header('Cache-Control', 'private, no-store');
      return await fn(actor, c);
    } catch (error) {
      if (error instanceof LibraryError || error instanceof SharedContentError || error instanceof CourseCatalogError) {
        return c.json({ ok: false, error: error.code, message: error.message }, error.status);
      }
      throw error;
    }
  };
  const body = async <T>(c: Context, schema: z.ZodType<T>) => {
    const result = await deps.readJsonBounded(c.req.raw);
    if (!result.ok) throw new SharedContentError('VALIDATION_ERROR', result.message, result.status);
    const value = schema.safeParse(result.data);
    if (!value.success) throw new LibraryError('VALIDATION_ERROR', value.error.issues[0]?.message ?? '参数无效。', 400);
    return value.data;
  };
  const resourceId = (c: Context) => {
    const id = c.req.param('id');
    if (!id) throw new LibraryError('VALIDATION_ERROR', '缺少资源标识。', 400);
    return id;
  };
  const folderName = libraryFolderCreateSchema.extend({ name: z.string().trim().min(1).max(80) });
  const filters = (c: Context) => {
    const input = c.req.query();
    // Older clients used a boolean spelling before the shared query contract.
    if (input['deleted'] === 'true') input['deleted'] = '1';
    if (input['deleted'] === 'false') input['deleted'] = '0';
    const query = libraryListQuerySchema.safeParse(input);
    if (!query.success) throw new LibraryError('VALIDATION_ERROR', '资源筛选参数无效。', 400);
    return query.data;
  };

  const folders = '/api/teacher/library/folders';
  app.get(folders, handle((actor, c) => c.json({ ok: true, data: library.folders(actor) })));
  app.post(folders, handle(async (actor, c) => c.json({
    ok: true, data: library.saveFolder(actor, (await body(c, folderName)).name),
  }, 201)));
  app.patch(folders + '/:id', handle(async (actor, c) => c.json({
    ok: true, data: library.saveFolder(actor, (await body(c, folderName)).name, resourceId(c)),
  })));
  app.delete(folders + '/:id', handle((actor, c) => c.json({ ok: true, data: library.deleteFolder(actor, resourceId(c)) })));
  app.post(folders + '/reorder', handle(async (actor, c) => c.json({
    ok: true, data: library.reorderFolders(actor, (await body(c, libraryFolderReorderSchema)).ids),
  })));
  app.get('/api/teacher/library/units', handle((actor, c) => c.json({ ok: true, data: library.units(actor, filters(c)) })));
  app.get('/api/teacher/library/lectures', handle((actor, c) => c.json({ ok: true, data: library.lectures(actor, filters(c)) })));
  app.get('/api/teacher/content', handle((actor, c) => c.json({ ok: true, data: library.tree(actor) })));
  app.post('/api/teacher/library/batch', handle(async (actor, c) => {
    const input = await body(c, libraryBatchRequestSchema);
    const { kind, action, folderId, courseId } = input;
    if (action === 'move') {
      if (folderId === undefined) throw new LibraryError('VALIDATION_ERROR', '请选择文件夹。', 400);
      library.checkFolder(actor, folderId);
    }
    if (action === 'addToCourse' && !courseId) throw new LibraryError('VALIDATION_ERROR', '请选择课程。', 400);
    const results = [...new Set(input.ids)].map(id => {
      try {
        if (action === 'move' && folderId !== undefined) library.move(actor, kind, id, folderId);
        if (action === 'delete' || action === 'restore') library.setDeleted(actor, kind, id, action === 'delete');
        if (action === 'publish') return { id, ok: true, ...shared.publish(actor, kind === 'unit' ? 'units' : 'lectures', id) };
        if (action === 'addToCourse' && courseId) {
          const { skipped } = courses.add(actor, courseId, { items: [{ kind, refId: id }], parentId: input.parentId, visible: input.visible ?? true });
          if (skipped.length) return { id, ok: true, skipped: true, message: skipped[0]?.reason };
        }
        return { id, ok: true };
      } catch (error) {
        if (error instanceof LibraryError || error instanceof CourseCatalogError || error instanceof SharedContentError) {
          return { id, ok: false, error: error.code, message: error.message };
        }
        throw error;
      }
    });
    return c.json({ ok: true, data: libraryBatchDataSchema.parse({ results }) });
  }));

  const route = (kind: LibraryKind) => `/api/teacher/${kind === 'unit' ? 'units' : 'lectures'}/:id`;
  for (const kind of ['unit', 'lecture'] as const) {
    const root = route(kind);
    app.delete(root, handle((actor, c) => c.json({ ok: true, data: library.setDeleted(actor, kind, resourceId(c), true) })));
    app.post(root + '/restore', handle((actor, c) => c.json({ ok: true, data: library.setDeleted(actor, kind, resourceId(c), false) })));
    app.delete(root + '/purge', handle((actor, c) => c.json({ ok: true, data: library.purge(actor, kind, resourceId(c)) })));
    app.get(root + '/usage', handle((actor, c) => c.json({ ok: true, data: library.usage(actor, kind, resourceId(c)) })));
    app.get(root + '/export.md', handle((actor, c) => {
      const markdown = library.exportSource(actor, kind, resourceId(c));
      c.header('Content-Disposition', 'attachment; filename="content.md"');
      return c.body(markdown, 200, { 'Content-Type': 'text/markdown; charset=utf-8' });
    }));
    app.get(root + '/export-pack.zip', handle((actor, c) => {
      const markdown = library.exportSource(actor, kind, resourceId(c));
      const issues = lintDocument(markdown).issues.filter(issue => issue.level === 'error');
      if (issues.length) return c.json({ ok: false, error: 'LINT_ERROR', message: '教学包原文校验失败。', _issues: issues }, 422);
      const files: LearningPackZipEntry[] = [
        { path: 'content.md', bytes: Buffer.from(markdown) },
        { path: 'capabilities-snapshot.json', bytes: Buffer.from(renderCapabilitiesManifest(listDirectives())) },
      ];
      const images = new Set([...markdown.matchAll(/(?:src=(?:["'](?:\.\/)?\/?))blobs\/media\/([0-9a-f]{64}\.(?:png|jpe?g|webp|gif))(?=["'])/g)]
        .flatMap(match => match[1] ?? []));
      let size = 0;
      for (const filename of images) {
        const image = media.read(filename);
        if (!image) throw new LibraryError('MEDIA_NOT_FOUND', '教学包引用的图片不存在。');
        size += image.bytes.length;
        if (size > 14 * 1024 * 1024 || files.length >= 200) {
          throw new LibraryError('EXPORT_TOO_LARGE', '教学包超出单次导入上限。', 413);
        }
        files.push({ path: `blobs/media/${filename}`, bytes: image.bytes });
      }
      c.header('Content-Disposition', 'attachment; filename="teaching-pack.zip"');
      return c.body(new Uint8Array(createLearningPackZip(files, deps.clock.nowIso())), 200, { 'Content-Type': 'application/zip' });
    }));
  }
  app.patch(route('unit'), handle(async (actor, c) => c.json({
    ok: true, data: library.updateUnit(actor, resourceId(c), await body(c, unitMetaUpdateSchema)),
  })));
  app.patch(route('lecture'), handle(async (actor, c) => {
    const input = await body(c, lectureMetaUpdateSchema);
    const id = resourceId(c);
    const old = library.requireResource(actor, 'lecture', id);
    return c.json({ ok: true, data: library.move(actor, 'lecture', id, input.folderId === undefined ? old.folder_id : input.folderId) });
  }));
  app.get(route('lecture'), handle((actor, c) => {
    const row = library.lecture(actor, resourceId(c));
    const header = processor.parse(row.markdown).children.find(node => node.type === 'yaml');
    return c.json({ ok: true, data: lectureDetailSchema.parse({
      id: row.id, kind: row.kind, title: row.title,
      markdown: row.markdown.slice(header?.position?.end.offset ?? 0).trim(), updatedAt: row.updated_at,
    }) });
  }));
  app.put(route('lecture'), handle(async (actor, c) => {
    const input = await body(c, lectureUpdateRequestSchema);
    const old = library.lecture(actor, resourceId(c));
    const prev = lintDocument(old.markdown).parsed.frontmatter;
    const inputDoc = lintDocument(input.markdown).parsed.frontmatter;
    const header = processor.parse(input.markdown).children.find(node => node.type === 'yaml');
    if (header && (!inputDoc || inputDoc.kind !== old.kind)) {
      throw new LibraryError('VALIDATION_ERROR', '讲义编辑必须保留文档类型。', 422);
    }
    const markdown = inputDoc ? input.markdown : `---\n${JSON.stringify({ ...prev, kind: old.kind, title: undefined })}\n---\n\n${input.markdown}`;
    await imports.commit(actor, { filename: 'lecture.md', markdown, replaceLectureId: old.id }, { activeLectureOnly: true });
    const row = library.lecture(actor, old.id);
    return c.json({ ok: true, data: lectureUpdateDataSchema.parse({ id: row.id, title: row.title, updatedAt: row.updated_at }) });
  }));

  const question = '/api/teacher/questions/:id';
  const questionUnit = (c: Context) => {
    const query = questionAuthoringQuerySchema.safeParse(c.req.query());
    if (!query.success) throw new LibraryError('VALIDATION_ERROR', '题目所属单元标识无效。', 400);
    return query.data.unitId;
  };
  app.get(question, handle((actor, c) => c.json({
    ok: true, data: imports.question(actor, resourceId(c), questionUnit(c)),
  })));
  app.put(question, handle(async (actor, c) => {
    const unitId = questionUnit(c);
    const { sourceMd } = await body(c, questionUpdateRequestSchema);
    return c.json({ ok: true, data: await imports.editQuestion(actor, resourceId(c), sourceMd, unitId) });
  }));
  app.delete(question, handle(async (actor, c) => {
    await imports.deleteQuestion(actor, resourceId(c), questionUnit(c));
    return c.json({ ok: true, data: null });
  }));
  app.post('/api/teacher/reorder', handle(async (actor, c) => {
    const input = await body(c, reorderRequestSchema);
    if (input.kind !== 'question') throw new LibraryError('VALIDATION_ERROR', '请选择单元内题目次序。', 400);
    await imports.reorderQuestions(actor, input.ids, input.unitId);
    return c.json({ ok: true, data: null });
  }));
}
