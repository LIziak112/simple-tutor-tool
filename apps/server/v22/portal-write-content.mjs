import { createHash, randomUUID } from 'node:crypto';
import { compileParsedSlots, lintDocument, publicDocumentBody, wrapSingleQuestionMd } from '@tutor/md-dsl';
import { deprecateEntity, save, transaction } from '../../../packages/ownclass-l1/assets.mjs';
import {
  buildActorProfile,
  buildQuestionDescriptorFromDsl,
  countEntityQuestions,
  isLectureEntity,
  isRealCourseEntity,
  isUnitEntity,
  loadSpaceEntities,
  readSpaceMeta,
  resolveIsoTimestamp,
  safeJsonParse,
  sanitizePublicText,
  writeSpaceMeta,
} from './portal-readonly-util.mjs';

const sha256Hex = (val) => createHash('sha256').update(String(val), 'utf8').digest('hex');
function err(status, error, message, extra = {}) {
  return { ok: false, status, error, message, ...extra };
}
function extractH1Title(md, fallback = '未命名文档') {
  const m = /^\s*#\s+(.+?)\s*$/m.exec(String(md ?? ''));
  return m?.[1]?.trim() || fallback;
}

export function createContentWriteHandler({ db, uuidMapper, handleCourseAssignmentMutateOp }) {
  const { toContractUuid, fromContractUuid } = uuidMapper;
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  function parseMarkdownForImport(markdown, filename = 'import.md') {
    const baseTitle = String(filename || 'import.md').replace(/\.[^.]+$/, '').trim() || '未命名文档';
    const { parsed } = lintDocument(String(markdown ?? ''));
    const kind = parsed?.frontmatter?.kind || (parsed?.units?.length > 0 && !parsed?.lectures?.length ? 'practice' : 'lecture');
    const typeDistribution = {};
    let questionCount = 0;
    for (const u of parsed.units ?? []) {
      for (const q of u.questions ?? []) {
        questionCount += 1;
        const qt = String(q.type || 'solve');
        typeDistribution[qt] = (typeDistribution[qt] ?? 0) + 1;
      }
    }
    const lectures =
      (parsed.lectures ?? []).length > 0
        ? parsed.lectures
        : kind === 'lecture' && (parsed.units ?? []).length === 0
          ? [{ title: parsed?.frontmatter?.title || extractH1Title(markdown, baseTitle), topic: parsed?.frontmatter?.topic ?? null, markdown }]
          : [];
    return { parsed, kind, lectures, units: parsed.units ?? [], questionCount, typeDistribution, issues: parsed.issues ?? [] };
  }

  function buildPreviewPayload(markdown, filename, spaceId, folderName = null) {
    const info = parseMarkdownForImport(markdown, filename);
    const existing = new Map(loadSpaceEntities(db, spaceId, { includeDeprecated: true }).map((e) => [e.id, e]));
    const actions = [];
    for (const u of info.units) {
      const uid = String(u.id || filename.replace(/\.[^.]+$/, '') || `unit_${randomUUID().slice(0, 8)}`);
      const prev = existing.get(uid);
      actions.push({
        kind: prev ? 'updateUnit' : 'createUnit',
        title: String(u.title || uid),
        unitId: uid,
        folderName,
        restore: prev?.lifecycle === 'deprecated',
        questions: { inserted: (u.questions ?? []).length, updated: 0, kept: 0 },
      });
    }
    for (const lec of info.lectures) {
      const title = String(lec.title || extractH1Title(markdown, filename));
      const prev = [...existing.values()].find((e) => isLectureEntity(e) && e.title === title);
      actions.push({
        kind: prev ? 'updateLecture' : 'createLecture',
        title,
        unitId: null,
        folderName,
        restore: prev?.lifecycle === 'deprecated',
      });
    }
    return {
      info,
      preview: {
        summary: {
          kind: ['practice', 'lecture', 'lesson', 'mixed'].includes(info.kind) ? info.kind : 'lecture',
          unitCount: info.units.length,
          lectureCount: info.lectures.length,
          questionCount: info.questionCount,
          typeDistribution: info.typeDistribution,
        },
        issues: info.issues,
        actions,
        warnings: [],
      },
    };
  }

  function buildFoldersList(spaceId) {
    const meta = readSpaceMeta(db, spaceId);
    const folders = Array.isArray(meta.libraryFolders) ? [...meta.libraryFolders] : [];
    const entities = loadSpaceEntities(db, spaceId);
    const lecs = entities.filter(isLectureEntity);
    const units = entities.filter(isUnitEntity);
    return folders
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((f, idx) => ({
        id: f.id,
        name: String(f.name || '文件夹'),
        order: idx,
        lectureCount: lecs.filter((e) => (e.restrictedSlot?.folderId ?? null) === f.id).length,
        unitCount: units.filter((e) => (e.restrictedSlot?.folderId ?? null) === f.id).length,
        createdAt: resolveIsoTimestamp(f.createdAt),
      }));
  }

  function publishEntityToShared(actor, rawId, expectedKind) {
    const ent = loadSpaceEntities(db, actor.space, { includeDeprecated: true }).find((e) => e.id === rawId);
    if (!ent) return err(404, expectedKind === 'unit' ? 'UNIT_NOT_FOUND' : 'LECTURE_NOT_FOUND', '资源不存在');
    const profile = buildActorProfile(db, actor);
    const md = String(ent.restrictedSlot?.fullUnitMarkdown ?? ent.restrictedSlot?.fullMarkdown ?? ent.publicSlot?.stemMd ?? `# ${ent.title}`);
    const safeBase = String(ent.title || rawId).trim().replace(/[\s\\/:*?"<>|]+/g, '_').slice(0, 80) || rawId;
    const filename = `${safeBase}.md`;
    const sharedId = `shared_${sha256Hex(filename).slice(0, 16)}`;
    const now = new Date().toISOString();
    transaction(db, () => {
      run("INSERT OR IGNORE INTO spaces_v22(space_id,kind,owner_principal_id,title) VALUES('shared_library','shared_library',NULL,'共享讲义题库')");
      save(db, 'shared_library', sharedId, {
        type: 'lecture',
        title: sanitizePublicText(ent.title, safeBase),
        stemMd: sanitizePublicText(publicDocumentBody(md), safeBase),
        rawSharedMarkdown: md,
        filename,
        sharedKind: expectedKind === 'unit' ? 'practice' : (ent.restrictedSlot?.kind === 'lesson' ? 'lesson' : 'lecture'),
        publisher: profile.loginName,
        publisherPrincipalId: actor.id,
        questionCount: expectedKind === 'unit' ? countEntityQuestions(ent) : 0,
        publishedAt: now,
        sizeBytes: Buffer.byteLength(md, 'utf8'),
      });
    });
    return { ok: true, data: { filename } };
  }

  function commitImportInternal(actor, params) {
    const markdown = String(params?.markdown ?? '');
    const filename = String(params?.filename ?? 'import.md');
    const { info } = buildPreviewPayload(markdown, filename, actor.space);
    const failure = info.issues.find((issue) => issue.level === 'error');
    if (failure) return err(400, 'LINT_ERROR', failure.message, { _issues: info.issues });
    const slots = compileParsedSlots(info.parsed);
    let cursor = 0;
    const publicBody = publicDocumentBody(markdown);
    let folderId = params?.folderId ?? null;
    if (!folderId && typeof params?.folderName === 'string' && params.folderName.trim()) {
      const fname = params.folderName.trim();
      const existingFolder = buildFoldersList(actor.space).find((f) => f.name === fname);
      if (existingFolder) {
        folderId = existingFolder.id;
      } else {
        const fid = randomUUID();
        writeSpaceMeta(db, actor.space, (meta) => ({
          ...meta,
          libraryFolders: [...(Array.isArray(meta.libraryFolders) ? meta.libraryFolders : []), { id: fid, name: fname, order: 999, createdAt: new Date().toISOString() }],
        }));
        folderId = fid;
      }
    }
    const existing = new Map(loadSpaceEntities(db, actor.space, { includeDeprecated: true }).map((e) => [e.id, e]));
    const now = new Date().toISOString();
    const unitReports = [];
    const lectureReports = [];
    let qInserted = 0;
    let qUpdated = 0;

    transaction(db, () => {
      for (const u of info.units) {
        const rawUnitId = String(u.id && u.id !== 'unit' ? u.id : (filename.replace(/\.[^.]+$/, '').replace(/[^\w\u4e00-\u9fa5-]+/g, '-') || `unit-${randomUUID().slice(0, 8)}`));
        const prevUnit = existing.get(rawUnitId);
        const manifestItems = [];
        for (const [idx, q] of (u.questions ?? []).entries()) {
          const qLocalId = String(q.id || `q${idx + 1}`);
          const qEntId = `q_${rawUnitId}_${qLocalId}`;
          const prevQ = existing.get(qEntId);
          const nextVer = (Number(prevQ?.restrictedSlot?.version) || 0) + 1;
          const qDesc = buildQuestionDescriptorFromDsl(slots[cursor++], {
            unitId: rawUnitId,
            questionLocalId: qLocalId,
            order: idx,
            version: nextVer,
            sourceMd: q.sourceMd || markdown,
            updatedAt: now,
          });
          save(db, actor.space, qEntId, qDesc, { lifecycle: 'active' });
          if (prevQ) qUpdated += 1;
          else qInserted += 1;
          manifestItems.push({ id: `item_${qLocalId}`, entityId: qEntId, order: idx });
        }
        const unitTitle = String(u.title && u.title !== '未命名单元' ? u.title : (info.parsed?.frontmatter?.unit || filename.replace(/\.[^.]+$/, '') || rawUnitId));
        save(
          db,
          actor.space,
          rawUnitId,
          {
            type: 'lecture',
            title: sanitizePublicText(unitTitle, rawUnitId),
            stemMd: sanitizePublicText(publicBody, unitTitle),
            fullUnitMarkdown: markdown,
            topic: u.topic ?? info.parsed?.frontmatter?.topic ?? null,
            folderId,
            lectureId: prevUnit?.restrictedSlot?.lectureId ?? null,
            updatedAt: now,
            ...(manifestItems.length > 0 ? { manifest: { items: manifestItems } } : {}),
          },
          { lifecycle: 'active' },
        );
        unitReports.push({ id: rawUnitId, title: unitTitle, inserted: !prevUnit, updated: Boolean(prevUnit) });
      }

      for (const lec of info.lectures) {
        const title = String(lec.title || extractH1Title(markdown, filename));
        const replaceRaw = params?.replaceLectureId ? fromContractUuid(params.replaceLectureId) : null;
        const prevLec = replaceRaw
          ? existing.get(replaceRaw)
          : [...existing.values()].find((e) => isLectureEntity(e) && e.title === title);
        const lecRawId = prevLec ? prevLec.id : randomUUID();
        const lecMd = String(lec.markdown || markdown);
        save(
          db,
          actor.space,
          lecRawId,
          {
            type: 'lecture',
            title: sanitizePublicText(title, '讲义'),
            stemMd: sanitizePublicText(publicDocumentBody(lecMd), title),
            fullMarkdown: lecMd,
            kind: info.kind === 'lesson' ? 'lesson' : 'lecture',
            topic: lec.topic ?? info.parsed?.frontmatter?.topic ?? null,
            folderId,
            updatedAt: now,
          },
          { lifecycle: 'active' },
        );
        lectureReports.push({ id: toContractUuid(lecRawId), title, inserted: !prevLec, updated: Boolean(prevLec) });
      }

      const targetCourseUuid = params?.addToCourse?.courseId ?? params?.courseId ?? null;
      if (targetCourseUuid) {
        const courseRaw = fromContractUuid(targetCourseUuid);
        const crs = loadSpaceEntities(db, actor.space, { includeDeprecated: true }).find((e) => e.id === courseRaw);
        if (crs) {
          const curItems = Array.isArray(crs.manifestSlot?.items) ? [...crs.manifestSlot.items] : [];
          const vis = params?.addToCourse?.visible !== false;
          for (const lr of lectureReports) {
            const rawL = fromContractUuid(lr.id);
            if (!curItems.some((x) => x.entityId === rawL)) {
              curItems.push({ id: randomUUID(), itemType: 'lecture', entityId: rawL, title: lr.title, order: curItems.length, visible: vis, createdAt: now });
            }
          }
          for (const ur of unitReports) {
            if (!curItems.some((x) => x.entityId === ur.id)) {
              curItems.push({ id: randomUUID(), itemType: 'unit', entityId: ur.id, title: ur.title, order: curItems.length, visible: vis, createdAt: now });
            }
          }
          save(db, actor.space, crs.id, { ...(crs.restrictedSlot ?? crs.publicSlot), manifest: { items: curItems } }, { lifecycle: crs.lifecycle });
        }
      }
    });

    const importId = randomUUID();
    const report = {
      importId,
      kind: ['practice', 'lecture', 'lesson', 'mixed'].includes(info.kind) ? info.kind : 'lecture',
      courseId: params?.addToCourse?.courseId ?? params?.courseId ?? null,
      folderId,
      units: unitReports,
      lectures: lectureReports,
      questions: { inserted: qInserted, updated: qUpdated },
    };
    if (params?.batchId) {
      writeSpaceMeta(db, actor.space, (meta) => {
        const batches = meta.importBatches ?? {};
        const cur = batches[params.batchId] ?? { batchId: params.batchId, files: [] };
        cur.files.push({ importId, filename, sourcePath: params?.sourcePath ?? null, folderId, createdAt: now, report });
        return { ...meta, importBatches: { ...batches, [params.batchId]: cur } };
      });
    }
    return { ok: true, data: report };
  }

  return function handleContentMutateOp(actor, op, params = {}) {
    if (!op.startsWith('teacher.')) return null;
    if (actor.role !== 'teacher' && actor.role !== 'personal') {
      return err(403, 'FORBIDDEN', '无权执行教学内容写操作');
    }
    const asTeacher = actor.role === 'personal' ? { ...actor, role: 'teacher' } : actor;
    const now = new Date().toISOString();

    switch (op) {
      case 'teacher.previewImport': {
        const folderName = params?.folderId
          ? (buildFoldersList(actor.space).find((f) => f.id === params.folderId)?.name ?? null)
          : null;
        return { ok: true, data: buildPreviewPayload(params?.markdown, params?.filename, actor.space, folderName).preview };
      }
      case 'teacher.commitImport':
        return commitImportInternal(actor, params);
      case 'teacher.previewImportBatch': {
        const files = (params?.files ?? []).map((f) => {
          const { preview } = buildPreviewPayload(f.markdown, f.path, actor.space, null);
          return {
            path: f.path,
            folderId: params?.folderId ?? null,
            folderName: null,
            folderToCreate: false,
            preview,
            conflicts: [],
            hasError: preview.issues.some((i) => i.level === 'error'),
          };
        });
        return { ok: true, data: { files } };
      }
      case 'teacher.updateQuestion': {
        const qId = String(params?.id ?? '');
        const unitId = params?.unitId ? String(params.unitId) : '';
        const candidates = [unitId ? `q_${unitId}_${qId}` : null, qId].filter(Boolean);
        const entities = loadSpaceEntities(db, actor.space, { includeDeprecated: true });
        const qEnt = entities.find((e) => candidates.includes(e.id) || e.restrictedSlot?.questionLocalId === qId);
        if (!qEnt) return err(404, 'QUESTION_NOT_FOUND', '题目不存在');
        const srcMd = String(params?.request?.sourceMd ?? '');
        const previous = qEnt.restrictedSlot;
        const nextVer = Math.max(2, (Number(previous.version) || 1) + 1);
        const metadata = { version: nextVer, sourceMd: srcMd, updatedAt: now };
        let desc;
        let issues = [];
        const document = /^---\s*$/m.test(srcMd.split(/\r?\n/, 1)[0]);
        if (document || /:::/u.test(srcMd)) {
          const owner = previous.unitId || unitId || 'unit';
          const context = previous.materials?.map((material) => material.sourceMd) ?? [];
          const md = document ? srcMd : wrapSingleQuestionMd(owner, [...context, srcMd].join('\n\n'));
          const { parsed } = lintDocument(md, { unitId: owner, questionStartNumber: (previous.order ?? 0) + 1 });
          issues = parsed.issues;
          const failure = issues.find((issue) => issue.level === 'error');
          if (failure) return err(400, 'LINT_ERROR', failure.message, { _issues: issues });
          const slots = compileParsedSlots(document ? parsed : { ...parsed, groups: previous.groups });
          const [slot] = slots;
          if (slots.length !== 1 || (previous.questionLocalId && slot.id !== previous.questionLocalId)) {
            return err(400, 'INVALID_DSL', '请只编辑当前题目并保留原题号');
          }
          desc = buildQuestionDescriptorFromDsl(slot, {
            ...(previous.unitId && { unitId: previous.unitId }),
            ...(previous.questionLocalId && { questionLocalId: previous.questionLocalId }),
            ...(previous.order !== undefined && { order: previous.order }),
            ...metadata,
          });
        } else {
          desc = { ...previous, stemMd: sanitizePublicText(srcMd, qId), ...metadata };
        }
        save(db, actor.space, qEnt.id, desc, { lifecycle: qEnt.lifecycle });
        return {
          ok: true,
          data: {
            id: qEnt.restrictedSlot?.questionLocalId || qId,
            version: nextVer,
            type: desc.type || 'solve',
            difficulty: desc.difficulty || 1,
            knowledge: desc.knowledge || [],
            issues,
          },
        };
      }
      case 'teacher.deleteQuestion': {
        const qId = String(params?.id ?? '');
        const unitId = params?.unitId ? String(params.unitId) : '';
        const entities = loadSpaceEntities(db, actor.space, { includeDeprecated: true });
        const qEnt = entities.find((e) => e.id === `q_${unitId}_${qId}` || e.id === qId || e.restrictedSlot?.questionLocalId === qId);
        if (!qEnt) return err(404, 'QUESTION_NOT_FOUND', '题目不存在');
        deprecateEntity(db, actor.space, qEnt.id);
        const pUnitId = unitId || qEnt.restrictedSlot?.unitId;
        const unitEnt = pUnitId ? entities.find((e) => e.id === pUnitId) : null;
        if (unitEnt && Array.isArray(unitEnt.manifestSlot?.items)) {
          const filtered = unitEnt.manifestSlot.items.filter((it) => it.entityId !== qEnt.id);
          save(db, actor.space, unitEnt.id, { ...(unitEnt.restrictedSlot ?? unitEnt.publicSlot), manifest: { items: filtered }, updatedAt: now }, { lifecycle: unitEnt.lifecycle });
        }
        return { ok: true, data: null };
      }
      case 'teacher.updateLecture': {
        const rawId = fromContractUuid(params?.id);
        const ent = loadSpaceEntities(db, actor.space, { includeDeprecated: true }).find((e) => e.id === rawId);
        if (!ent) return err(404, 'LECTURE_NOT_FOUND', '讲义不存在');
        const md = String(params?.request?.markdown ?? '');
        const title = extractH1Title(md, ent.title);
        save(
          db,
          actor.space,
          ent.id,
          {
            ...(ent.restrictedSlot ?? {}),
            type: 'lecture',
            title: sanitizePublicText(title, '讲义'),
            stemMd: sanitizePublicText(publicDocumentBody(md), title),
            fullMarkdown: md,
            updatedAt: now,
          },
          { lifecycle: ent.lifecycle },
        );
        return { ok: true, data: { id: toContractUuid(ent.id), title, updatedAt: now } };
      }
      case 'teacher.deleteLecture':
      case 'teacher.deleteUnit': {
        const rawId = op === 'teacher.deleteUnit' ? String(params?.id ?? '') : fromContractUuid(params?.id);
        const ent = loadSpaceEntities(db, actor.space, { includeDeprecated: true }).find((e) => e.id === rawId);
        if (!ent) return err(404, op === 'teacher.deleteUnit' ? 'UNIT_NOT_FOUND' : 'LECTURE_NOT_FOUND', '资源不存在');
        deprecateEntity(db, actor.space, ent.id);
        return { ok: true, data: null };
      }
      case 'teacher.restoreLecture':
      case 'teacher.restoreUnit': {
        const rawId = op === 'teacher.restoreUnit' ? String(params?.id ?? '') : fromContractUuid(params?.id);
        const ent = loadSpaceEntities(db, actor.space, { includeDeprecated: true }).find((e) => e.id === rawId);
        if (!ent) return err(404, 'NOT_FOUND', '资源不存在');
        run("UPDATE entities SET lifecycle='active', superseded_by=NULL WHERE space_id=? AND id=?", actor.space, ent.id);
        return { ok: true, data: null };
      }
      case 'teacher.purgeLecture':
      case 'teacher.purgeUnit': {
        const rawId = op === 'teacher.purgeUnit' ? String(params?.id ?? '') : fromContractUuid(params?.id);
        transaction(db, () => {
          if (op === 'teacher.purgeUnit') {
            run('DELETE FROM entities WHERE space_id=? AND id LIKE ?', actor.space, `q_${rawId}_%`);
          }
          run('DELETE FROM entities WHERE space_id=? AND id=?', actor.space, rawId);
        });
        return { ok: true, data: null };
      }
      case 'teacher.updateUnitMeta': {
        const rawId = String(params?.id ?? '');
        const ent = loadSpaceEntities(db, actor.space, { includeDeprecated: true }).find((e) => e.id === rawId);
        if (!ent) return err(404, 'UNIT_NOT_FOUND', '单元不存在');
        const req = params?.request ?? {};
        const nextTitle = req.title !== undefined ? String(req.title).trim() : String(ent.title);
        const nextTopic = req.topic !== undefined ? req.topic : (ent.restrictedSlot?.topic ?? null);
        const nextFolder = req.folderId !== undefined ? req.folderId : (ent.restrictedSlot?.folderId ?? null);
        const nextLecture = req.lectureId !== undefined ? req.lectureId : (ent.restrictedSlot?.lectureId ?? null);
        save(
          db,
          actor.space,
          ent.id,
          {
            ...(ent.restrictedSlot ?? ent.publicSlot),
            type: 'lecture',
            title: sanitizePublicText(nextTitle, ent.id),
            stemMd: ent.publicSlot?.stemMd || sanitizePublicText(nextTitle, ent.id),
            fullUnitMarkdown: ent.restrictedSlot?.fullUnitMarkdown || `# ${nextTitle}`,
            topic: nextTopic,
            folderId: nextFolder,
            lectureId: nextLecture,
            updatedAt: now,
            ...(ent.manifestSlot ? { manifest: ent.manifestSlot } : {}),
          },
          { lifecycle: ent.lifecycle },
        );
        return {
          ok: true,
          data: { id: ent.id, title: nextTitle, topic: nextTopic, folderId: nextFolder, lectureId: nextLecture, updatedAt: now },
        };
      }
      case 'teacher.updateLectureFolder': {
        const rawId = fromContractUuid(params?.id);
        const ent = loadSpaceEntities(db, actor.space, { includeDeprecated: true }).find((e) => e.id === rawId);
        if (!ent) return err(404, 'LECTURE_NOT_FOUND', '讲义不存在');
        const nextFolder = params?.request?.folderId !== undefined ? params.request.folderId : (ent.restrictedSlot?.folderId ?? null);
        save(db, actor.space, ent.id, { ...(ent.restrictedSlot ?? ent.publicSlot), folderId: nextFolder, updatedAt: now }, { lifecycle: ent.lifecycle });
        return { ok: true, data: { id: toContractUuid(ent.id), title: String(ent.title), folderId: nextFolder } };
      }
      case 'teacher.reorderContent':
        return { ok: true, data: null };
      case 'teacher.createLibraryFolder': {
        const name = String(params?.name ?? '').trim();
        if (!name) return err(400, 'VALIDATION_ERROR', '文件夹名不能为空');
        const id = randomUUID();
        writeSpaceMeta(db, actor.space, (meta) => {
          const prev = Array.isArray(meta.libraryFolders) ? meta.libraryFolders : [];
          return { ...meta, libraryFolders: [...prev, { id, name, order: prev.length, createdAt: now }] };
        });
        return { ok: true, data: buildFoldersList(actor.space).find((f) => f.id === id) };
      }
      case 'teacher.renameLibraryFolder': {
        const id = String(params?.id ?? '');
        const name = String(params?.request?.name ?? '').trim();
        writeSpaceMeta(db, actor.space, (meta) => ({
          ...meta,
          libraryFolders: (Array.isArray(meta.libraryFolders) ? meta.libraryFolders : []).map((f) => (f.id === id ? { ...f, name } : f)),
        }));
        const updated = buildFoldersList(actor.space).find((f) => f.id === id);
        return updated ? { ok: true, data: updated } : err(404, 'FOLDER_NOT_FOUND', '文件夹不存在');
      }
      case 'teacher.deleteLibraryFolder': {
        const id = String(params?.id ?? '');
        let movedLectures = 0;
        let movedUnits = 0;
        transaction(db, () => {
          for (const e of loadSpaceEntities(db, actor.space, { includeDeprecated: true })) {
            if (e.restrictedSlot?.folderId === id) {
              if (isUnitEntity(e)) movedUnits += 1;
              else if (isLectureEntity(e)) movedLectures += 1;
              save(db, actor.space, e.id, { ...e.restrictedSlot, folderId: null, ...(e.manifestSlot ? { manifest: e.manifestSlot } : {}) }, { lifecycle: e.lifecycle });
            }
          }
          writeSpaceMeta(db, actor.space, (meta) => ({
            ...meta,
            libraryFolders: (Array.isArray(meta.libraryFolders) ? meta.libraryFolders : []).filter((f) => f.id !== id),
          }));
        });
        return { ok: true, data: { movedLectures, movedUnits } };
      }
      case 'teacher.reorderLibraryFolders': {
        const ids = Array.isArray(params?.ids) ? params.ids : [];
        writeSpaceMeta(db, actor.space, (meta) => ({
          ...meta,
          libraryFolders: (Array.isArray(meta.libraryFolders) ? meta.libraryFolders : []).map((f) => ({
            ...f,
            order: ids.indexOf(f.id) >= 0 ? ids.indexOf(f.id) : f.order,
          })),
        }));
        return { ok: true, data: null };
      }
      case 'teacher.batchLibrary': {
        const action = params?.action;
        const kind = params?.kind;
        const ids = Array.isArray(params?.ids) ? params.ids : [];
        const results = ids.map((itemId) => {
          if (action === 'move') {
            const sub = kind === 'unit'
              ? handleContentMutateOp(actor, 'teacher.updateUnitMeta', { id: itemId, request: { folderId: params?.folderId ?? null } })
              : handleContentMutateOp(actor, 'teacher.updateLectureFolder', { id: itemId, request: { folderId: params?.folderId ?? null } });
            return { id: itemId, ok: sub.ok, ...(sub.ok ? {} : { error: sub.error, message: sub.message }) };
          }
          if (action === 'delete') {
            const sub = handleContentMutateOp(actor, kind === 'unit' ? 'teacher.deleteUnit' : 'teacher.deleteLecture', { id: itemId });
            return { id: itemId, ok: sub.ok };
          }
          if (action === 'restore') {
            const sub = handleContentMutateOp(actor, kind === 'unit' ? 'teacher.restoreUnit' : 'teacher.restoreLecture', { id: itemId });
            return { id: itemId, ok: sub.ok };
          }
          if (action === 'publish') {
            const raw = kind === 'unit' ? itemId : fromContractUuid(itemId);
            const sub = publishEntityToShared(actor, raw, kind);
            return { id: itemId, ok: sub.ok, ...(sub.ok ? { filename: sub.data.filename } : { error: sub.error, message: sub.message }) };
          }
          if (action === 'addToCourse' && params?.courseId) {
            const sub = handleCourseAssignmentMutateOp(actor, 'teacher.addCourseItems', {
              courseId: params.courseId,
              request: { items: [{ kind, refId: itemId }], visible: params?.visible !== false, parentId: params?.parentId ?? null },
            });
            return { id: itemId, ok: sub.ok, skipped: sub.ok && sub.data.added.length === 0 };
          }
          return { id: itemId, ok: true };
        });
        return { ok: true, data: { results } };
      }
      case 'teacher.publishUnitToShared':
        return publishEntityToShared(actor, String(params?.id ?? ''), 'unit');
      case 'teacher.publishLectureToShared':
        return publishEntityToShared(actor, fromContractUuid(params?.id), 'lecture');
      case 'teacher.previewSharedFile':
      case 'teacher.importSharedFile': {
        const fname = String(params?.filename ?? '').trim();
        const hit = loadSpaceEntities(db, 'shared_library').find((e) => (e.restrictedSlot?.filename || `${e.title}.md`) === fname);
        if (!hit) return err(404, 'SHARED_FILE_NOT_FOUND', '共享文件不存在');
        const md = String(hit.restrictedSlot?.rawSharedMarkdown || hit.publicSlot?.stemMd || `# ${hit.title}`);
        if (op === 'teacher.previewSharedFile') {
          const { preview } = buildPreviewPayload(md, fname, actor.space, null);
          return { ok: true, data: { ...preview, markdown: md } };
        }
        return commitImportInternal(actor, { markdown: md, filename: fname, folderId: params?.folderId ?? null });
      }
      case 'teacher.deleteSharedFile': {
        const fname = String(params?.filename ?? '').trim();
        const hit = loadSpaceEntities(db, 'shared_library').find((e) => (e.restrictedSlot?.filename || `${e.title}.md`) === fname);
        if (!hit) return err(404, 'SHARED_FILE_NOT_FOUND', '共享文件不存在');
        const isAdmin = Boolean(get('SELECT 1 FROM admin_principals WHERE principal_id=?', actor.id));
        if (!isAdmin && hit.restrictedSlot?.publisherPrincipalId && hit.restrictedSlot.publisherPrincipalId !== actor.id) {
          return err(403, 'FORBIDDEN_SHARED_FILE', '仅发布者或管理员可删除该共享文件');
        }
        deprecateEntity(db, 'shared_library', hit.id);
        return { ok: true, data: null };
      }
      case 'teacher.updateAttachment': {
        const rawAssetId = fromContractUuid(params?.id);
        const row = get('SELECT * FROM media_public_assets WHERE space_id=? AND asset_id=?', actor.space, rawAssetId);
        if (!row) return err(404, 'ATTACHMENT_NOT_FOUND', '资料不存在');
        const patch = params?.patch ?? {};
        const nextFileName = patch.fileName !== undefined ? String(patch.fileName).trim() : row.filename;
        const nextVis = patch.visibility !== undefined ? (patch.visibility === 'teacher_only' ? 'restricted' : 'public') : row.visibility_slot;
        run('UPDATE media_public_assets SET filename=?, visibility_slot=? WHERE space_id=? AND asset_id=?', nextFileName, nextVis, actor.space, rawAssetId);
        const meta = writeSpaceMeta(db, actor.space, (m) => ({
          ...m,
          attachmentsMeta: {
            ...(m.attachmentsMeta ?? {}),
            [rawAssetId]: { ...(m.attachmentsMeta?.[rawAssetId] ?? {}), updatedAt: now },
          },
        }));
        const am = meta.attachmentsMeta?.[rawAssetId] ?? {};
        const courseRaw = am.courseId ? fromContractUuid(am.courseId) : null;
        const crs = courseRaw ? loadSpaceEntities(db, actor.space, { includeDeprecated: true }).find((e) => e.id === courseRaw) : null;
        const ext = (nextFileName.split('.').pop() || '').toLowerCase();
        const format = ['pdf', 'docx', 'txt', 'md'].includes(ext) ? ext : (am.format || 'pdf');
        return {
          ok: true,
          data: {
            id: toContractUuid(rawAssetId),
            courseId: am.courseId ?? null,
            courseTitle: crs ? String(crs.title) : null,
            fileName: nextFileName,
            format,
            bytes: row.size_bytes,
            pageCount: null,
            visibility: nextVis === 'restricted' ? 'teacher_only' : 'students',
            createdAt: resolveIsoTimestamp(am.createdAt, now),
            updatedAt: now,
          },
        };
      }
      case 'teacher.deleteAttachment': {
        const rawAssetId = fromContractUuid(params?.id);
        const info = run('DELETE FROM media_public_assets WHERE space_id=? AND asset_id=?', actor.space, rawAssetId);
        if (info.changes === 0) return err(404, 'ATTACHMENT_NOT_FOUND', '资料不存在');
        return { ok: true, data: null };
      }
      default:
        return null;
    }
  };
}
