import { randomUUID } from 'node:crypto';
import { lock, readLockedPaper, save, transaction } from '../../../packages/ownclass-l1/assets.mjs';
import {
  countEntityQuestions,
  isRealCourseEntity,
  loadSpaceEntities,
  resolveEntityOrCohortTitle,
  resolveIsoTimestamp,
  safeJsonParse,
  sanitizePublicText,
} from './portal-readonly-util.mjs';

function err(status, error, message) {
  return { ok: false, status, error, message };
}

function distributeEqualWeights(slotCount) {
  const n = Math.max(1, slotCount);
  const base = Math.floor(10000 / n);
  const rem = 10000 - base * n;
  return Array.from({ length: n }, (_, idx) => (idx < rem ? base + 1 : base));
}

function slotKindForQuestion(qDesc) {
  const t = String(qDesc?.type || 'short');
  if (['choice', 'multi', 'judge', 'fill'].includes(t) && qDesc?.answers !== undefined && qDesc?.answers !== null) {
    return 'auto';
  }
  return 'manual';
}

export function createCourseAssignmentWriteHandler({ db, stores, core, projections, uuidMapper }) {
  const { toContractUuid, fromContractUuid } = uuidMapper;
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  function buildCourseItemView(spaceId, it, idx, entitiesById) {
    const kind = it.itemType === 'section' || it.kind === 'section' ? 'section' : (it.itemType === 'unit' || it.kind === 'unit' ? 'unit' : 'lecture');
    const refRaw = it.entityId ?? (it.refId ? fromContractUuid(it.refId) : null);
    const refEnt = refRaw ? entitiesById.get(refRaw) : null;
    const deleted = kind !== 'section' && (!refEnt || refEnt.lifecycle === 'deprecated');
    const qCount = kind === 'unit' ? (refEnt ? countEntityQuestions(refEnt) : 0) : null;
    const publishIso = it.publishAtMs ? resolveIsoTimestamp(it.publishAtMs) : null;
    const visible = it.visible !== false;
    const status = deleted
      ? 'deleted'
      : kind === 'unit' && qCount === 0
        ? 'no-questions'
        : !visible
          ? 'hidden'
          : it.publishAtMs && it.publishAtMs > Date.now()
            ? 'scheduled'
            : 'visible';
    return {
      id: toContractUuid(it.id),
      parentId: it.parentId ? toContractUuid(it.parentId) : null,
      kind,
      refId: kind === 'section' ? null : (kind === 'unit' ? String(refRaw || it.refId || '') : toContractUuid(refRaw || it.refId || '')),
      title: String(kind === 'section' ? (it.title || '新分节') : (refEnt?.title || it.title || refRaw || '资源')),
      order: Number.isInteger(it.order) ? it.order : idx,
      visible,
      publishAt: publishIso,
      status,
      questionCount: qCount,
      resourceUpdatedAt: kind === 'section' ? null : resolveIsoTimestamp(refEnt?.restrictedSlot?.updatedAt),
      createdAt: resolveIsoTimestamp(it.createdAt),
    };
  }

  function buildAssignmentSummary(spaceId, cohortRow) {
    const runs = all('SELECT id, student, state FROM oc_runs WHERE space=? AND cohort_id=? ORDER BY id', spaceId, cohortRow.cohort_id);
    const pol = safeJsonParse(cohortRow.policy_json, {});
    const entitiesById = new Map(loadSpaceEntities(db, spaceId, { includeDeprecated: true }).map((e) => [e.id, e]));
    const unitIds = Array.isArray(pol?.unitIds) && pol.unitIds.length > 0 ? pol.unitIds : [String(cohortRow.entity_id)];
    const units = unitIds.map((uid) => {
      const ent = entitiesById.get(String(uid));
      return {
        unitId: String(uid),
        title: ent ? String(ent.title) : resolveEntityOrCohortTitle(db, spaceId, uid, null, String(uid)),
        questionCount: ent ? countEntityQuestions(ent) : (runs[0] ? (safeJsonParse(runs[0].state, {})?.slots?.length ?? 0) : 0),
        deleted: ent ? ent.lifecycle === 'deprecated' : false,
      };
    });
    const totalQ = units.reduce((s, u) => s + u.questionCount, 0);
    const stats = { notStarted: 0, inProgress: 0, submitted: 0, graded: 0 };
    let startedCount = 0;
    for (const r of runs) {
      const ph = safeJsonParse(r.state, {})?.phase;
      if (ph && ph !== 'NOT_STARTED') startedCount += 1;
      if (ph === 'RELEASED') stats.graded += 1;
      else if (ph === 'SUBMITTED_FROZEN') stats.submitted += 1;
      else if (ph === 'IN_PROGRESS' || ph === 'LOCKED_EXPIRED') stats.inProgress += 1;
      else stats.notStarted += 1;
    }
    const courseRaw = pol?.courseId ? fromContractUuid(pol.courseId) : null;
    const courseEnt = courseRaw ? entitiesById.get(courseRaw) : null;
    return {
      id: toContractUuid(cohortRow.cohort_id),
      courseId: pol?.courseId ? toContractUuid(courseRaw) : null,
      courseName: courseEnt ? String(courseEnt.title) : null,
      title: resolveEntityOrCohortTitle(db, spaceId, cohortRow.entity_id, cohortRow.policy_json, units[0]?.title || '练习作业'),
      dueAt: cohortRow.deadline_ms ? resolveIsoTimestamp(cohortRow.deadline_ms) : null,
      answerRelease: pol?.disclosure === 'on_cohort_release' ? 'after_due' : 'on_submit',
      allowPerQuestionFeedback: Boolean(pol?.allowPerQuestionFeedback),
      allowRedo: pol?.allowRedo !== false,
      units,
      totalQuestionCount: totalQ,
      containsDeletedUnit: units.some((u) => u.deleted),
      locked: startedCount > 0,
      studentCount: runs.length,
      rosterStats: stats,
      deleted: Boolean(pol?.deletedAt),
      deletedAt: pol?.deletedAt ? resolveIsoTimestamp(pol.deletedAt) : null,
      createdAt: resolveIsoTimestamp(pol?.createdAt),
    };
  }


  return function handleCourseAssignmentMutateOp(actor, op, params = {}) {
    if (!op.startsWith('teacher.')) return null;
    if (actor.role !== 'teacher' && actor.role !== 'personal') {
      return err(403, 'FORBIDDEN', '无权执行课程与作业写操作');
    }
    const asTeacher = actor.role === 'personal' ? { ...actor, role: 'teacher' } : actor;
    const now = new Date().toISOString();

    switch (op) {
      case 'teacher.createCourse': {
        const title = String(params?.title ?? '').trim();
        if (!title) return err(400, 'VALIDATION_ERROR', '课程名不能为空');
        const cid = randomUUID();
        const desc = params?.description ? String(params.description).trim() : null;
        const order = Number.isInteger(params?.order) ? params.order : loadSpaceEntities(db, actor.space, { includeDeprecated: true }).filter(isRealCourseEntity).length;
        const activeStudentIds = all(
          "SELECT mp.principal_id FROM space_member_profiles mp JOIN memberships m ON m.id=mp.principal_id AND m.space=mp.space_id WHERE mp.space_id=? AND m.role='student' AND mp.archived=0",
          actor.space,
        ).map((r) => r.principal_id);
        save(db, actor.space, cid, {
          type: 'course',
          title: sanitizePublicText(title, '新课程'),
          stemMd: sanitizePublicText(desc || title, title),
          description: desc,
          examType: params?.examType ?? null,
          reviewTemplateId: params?.reviewTemplateId ?? null,
          order,
          memberIds: activeStudentIds,
          createdAt: now,
          manifest: { items: [] },
        });
        return {
          ok: true,
          data: { id: toContractUuid(cid), title, order, description: desc, archived: false, archivedAt: null, examType: params?.examType ?? null, reviewTemplateId: params?.reviewTemplateId ?? null },
        };
      }
      case 'teacher.updateCourse': {
        const rawId = fromContractUuid(params?.id);
        const crs = loadSpaceEntities(db, actor.space, { includeDeprecated: true }).find((e) => e.id === rawId && isRealCourseEntity(e));
        if (!crs) return err(404, 'COURSE_NOT_FOUND', '课程不存在');
        const req = params?.request ?? {};
        const nextTitle = String(req.name ?? req.title ?? crs.title).trim();
        const nextDesc = req.description !== undefined ? req.description : (crs.restrictedSlot?.description ?? null);
        const nextArchived = req.archived !== undefined ? Boolean(req.archived) : crs.lifecycle === 'deprecated';
        const nextOrder = Number.isInteger(req.order) ? req.order : (crs.restrictedSlot?.order ?? 0);
        const archivedAt = nextArchived ? (crs.restrictedSlot?.archivedAt ?? now) : null;
        save(
          db,
          actor.space,
          crs.id,
          {
            ...(crs.restrictedSlot ?? {}),
            type: 'course',
            title: sanitizePublicText(nextTitle, '课程'),
            stemMd: sanitizePublicText(nextDesc || nextTitle, nextTitle),
            description: nextDesc,
            order: nextOrder,
            archivedAt,
            ...(req.examType !== undefined ? { examType: req.examType } : {}),
            ...(req.reviewTemplateId !== undefined ? { reviewTemplateId: req.reviewTemplateId } : {}),
            manifest: crs.manifestSlot ?? { items: [] },
          },
          { lifecycle: nextArchived ? 'deprecated' : 'active' },
        );
        return {
          ok: true,
          data: { id: toContractUuid(crs.id), title: nextTitle, order: nextOrder, description: nextDesc, archived: nextArchived, archivedAt },
        };
      }
      case 'teacher.deleteCourse': {
        const rawId = fromContractUuid(params?.id);
        run('DELETE FROM entities WHERE space_id=? AND id=?', actor.space, rawId);
        return { ok: true, data: null };
      }
      case 'teacher.addCourseItems': {
        const rawCourseId = fromContractUuid(params?.courseId);
        const entities = loadSpaceEntities(db, actor.space, { includeDeprecated: true });
        const entitiesById = new Map(entities.map((e) => [e.id, e]));
        const crs = entitiesById.get(rawCourseId);
        if (!crs) return err(404, 'COURSE_NOT_FOUND', '课程不存在');
        const req = params?.request ?? {};
        const curItems = Array.isArray(crs.manifestSlot?.items) ? [...crs.manifestSlot.items] : [];
        const visible = req.visible !== false;
        const parentRaw = req.parentId ? fromContractUuid(req.parentId) : null;
        const added = [];
        const skipped = [];
        for (const input of req.items ?? []) {
          if (input.kind === 'section') {
            const itemId = randomUUID();
            const entry = { id: itemId, itemType: 'section', entityId: null, title: String(input.title || '新分节'), parentId: parentRaw, order: curItems.length, visible, createdAt: now };
            curItems.push(entry);
            added.push({ id: toContractUuid(itemId), kind: 'section', refId: null, title: entry.title, order: entry.order, visible, companion: false });
            continue;
          }
          const refRaw = input.kind === 'unit' ? String(input.refId ?? '') : fromContractUuid(input.refId);
          const refEnt = entitiesById.get(refRaw);
          if (!refEnt) continue;
          if (curItems.some((it) => it.entityId === refRaw)) {
            skipped.push({ kind: input.kind, refId: input.refId ?? null, title: String(refEnt.title), reason: '已在本课程' });
            continue;
          }
          const itemId = randomUUID();
          const entry = { id: itemId, itemType: input.kind, entityId: refRaw, title: String(refEnt.title), parentId: parentRaw, order: curItems.length, visible, createdAt: now };
          curItems.push(entry);
          added.push({
            id: toContractUuid(itemId),
            kind: input.kind,
            refId: input.kind === 'unit' ? refRaw : toContractUuid(refRaw),
            title: entry.title,
            order: entry.order,
            visible,
            companion: false,
          });
        }
        save(db, actor.space, crs.id, { ...(crs.restrictedSlot ?? crs.publicSlot), manifest: { items: curItems } }, { lifecycle: crs.lifecycle });
        return { ok: true, data: { added, skipped } };
      }
      case 'teacher.reorderCourseItems': {
        const rawCourseId = fromContractUuid(params?.courseId);
        const crs = loadSpaceEntities(db, actor.space, { includeDeprecated: true }).find((e) => e.id === rawCourseId);
        if (!crs) return err(404, 'COURSE_NOT_FOUND', '课程不存在');
        const orderRawIds = (params?.request?.ids ?? params?.request?.itemIds ?? []).map((x) => fromContractUuid(x));
        const curItems = Array.isArray(crs.manifestSlot?.items) ? [...crs.manifestSlot.items] : [];
        curItems.sort((a, b) => {
          const ia = orderRawIds.indexOf(a.id);
          const ib = orderRawIds.indexOf(b.id);
          return (ia < 0 ? 9999 : ia) - (ib < 0 ? 9999 : ib);
        });
        curItems.forEach((it, idx) => { it.order = idx; });
        save(db, actor.space, crs.id, { ...(crs.restrictedSlot ?? crs.publicSlot), manifest: { items: curItems } }, { lifecycle: crs.lifecycle });
        return { ok: true, data: null };
      }
      case 'teacher.updateCourseItem':
      case 'teacher.deleteCourseItem': {
        const targetItemRaw = fromContractUuid(params?.id);
        const entities = loadSpaceEntities(db, actor.space, { includeDeprecated: true });
        const entitiesById = new Map(entities.map((e) => [e.id, e]));
        const crs = entities.find((e) => isRealCourseEntity(e) && (e.manifestSlot?.items ?? []).some((it) => it.id === targetItemRaw));
        if (!crs) return err(404, 'NOT_FOUND', '课程目录项不存在');
        let items = [...(crs.manifestSlot?.items ?? [])];
        if (op === 'teacher.deleteCourseItem') {
          items = items.filter((it) => it.id !== targetItemRaw && it.parentId !== targetItemRaw);
          save(db, actor.space, crs.id, { ...(crs.restrictedSlot ?? crs.publicSlot), manifest: { items } }, { lifecycle: crs.lifecycle });
          return { ok: true, data: null };
        }
        const req = params?.request ?? {};
        const idx = items.findIndex((it) => it.id === targetItemRaw);
        const updated = {
          ...items[idx],
          ...(req.visible !== undefined ? { visible: Boolean(req.visible) } : {}),
          ...(req.publishAt !== undefined ? { publishAtMs: req.publishAt ? Date.parse(req.publishAt) : null } : {}),
          ...(req.title !== undefined ? { title: String(req.title).trim() } : {}),
        };
        items[idx] = updated;
        save(db, actor.space, crs.id, { ...(crs.restrictedSlot ?? crs.publicSlot), manifest: { items } }, { lifecycle: crs.lifecycle });
        return { ok: true, data: buildCourseItemView(actor.space, updated, idx, entitiesById) };
      }
      case 'teacher.addCourseMembers':
      case 'teacher.removeCourseMembers': {
        const rawCourseId = fromContractUuid(params?.courseId);
        const crs = loadSpaceEntities(db, actor.space, { includeDeprecated: true }).find((e) => e.id === rawCourseId && isRealCourseEntity(e));
        if (!crs) return err(404, 'COURSE_NOT_FOUND', '课程不存在');
        const allStus = all(
          "SELECT mp.principal_id FROM space_member_profiles mp JOIN memberships m ON m.id=mp.principal_id AND m.space=mp.space_id WHERE mp.space_id=? AND m.role='student'",
          actor.space,
        ).map((r) => r.principal_id);
        const curSet = new Set(Array.isArray(crs.restrictedSlot?.memberIds) ? crs.restrictedSlot.memberIds : allStus);
        for (const sidUuid of params?.request?.studentIds ?? []) {
          const rawSid = fromContractUuid(sidUuid);
          if (op === 'teacher.addCourseMembers') curSet.add(rawSid);
          else curSet.delete(rawSid);
        }
        save(db, actor.space, crs.id, { ...(crs.restrictedSlot ?? crs.publicSlot), memberIds: [...curSet], manifest: crs.manifestSlot ?? { items: [] } }, { lifecycle: crs.lifecycle });
        return { ok: true, data: null };
      }
      case 'teacher.manageCourseCatalog': {
        const rawCourseId = fromContractUuid(params?.courseId);
        const entities = loadSpaceEntities(db, actor.space, { includeDeprecated: true });
        const entitiesById = new Map(entities.map((e) => [e.id, e]));
        const crs = entitiesById.get(rawCourseId);
        if (!crs) return err(404, 'COURSE_NOT_FOUND', '课程不存在');
        const cmd = params?.request ?? {};
        let items = [...(crs.manifestSlot?.items ?? [])];
        if (cmd.action === 'createFolder') {
          const id = randomUUID();
          const folder = { id, itemType: 'section', entityId: null, title: String(cmd.title).trim(), parentId: cmd.parentId ? fromContractUuid(cmd.parentId) : null, order: items.length, visible: true, createdAt: now };
          items.push(folder);
          save(db, actor.space, crs.id, { ...(crs.restrictedSlot ?? crs.publicSlot), manifest: { items } }, { lifecycle: crs.lifecycle });
          return { ok: true, data: buildCourseItemView(actor.space, folder, items.length - 1, entitiesById) };
        }
        if (cmd.action === 'rename') {
          const tid = fromContractUuid(cmd.id);
          const idx = items.findIndex((x) => x.id === tid);
          if (idx < 0) return err(404, 'NOT_FOUND', '目录项不存在');
          items[idx] = { ...items[idx], title: String(cmd.title).trim() };
          save(db, actor.space, crs.id, { ...(crs.restrictedSlot ?? crs.publicSlot), manifest: { items } }, { lifecycle: crs.lifecycle });
          return { ok: true, data: buildCourseItemView(actor.space, items[idx], idx, entitiesById) };
        }
        if (cmd.action === 'setVisibility') {
          const idSet = new Set((cmd.ids ?? []).map(fromContractUuid));
          items = items.map((it) => (idSet.has(it.id) ? { ...it, visible: Boolean(cmd.visible) } : it));
        } else if (cmd.action === 'move') {
          const idSet = new Set((cmd.ids ?? []).map(fromContractUuid));
          const pRaw = cmd.parentId ? fromContractUuid(cmd.parentId) : null;
          items = items.map((it) => (idSet.has(it.id) ? { ...it, parentId: pRaw } : it));
        } else if (cmd.action === 'reorder') {
          const ordered = (cmd.ids ?? []).map(fromContractUuid);
          items.sort((a, b) => (ordered.indexOf(a.id) < 0 ? 9999 : ordered.indexOf(a.id)) - (ordered.indexOf(b.id) < 0 ? 9999 : ordered.indexOf(b.id)));
          items.forEach((it, i) => { it.order = i; });
        } else if (cmd.action === 'remove') {
          const idSet = new Set((cmd.ids ?? []).map(fromContractUuid));
          items = items
            .filter((it) => !idSet.has(it.id) && (cmd.keepChildren || !idSet.has(it.parentId)))
            .map((it) => (idSet.has(it.parentId) ? { ...it, parentId: null } : it));
        }
        save(db, actor.space, crs.id, { ...(crs.restrictedSlot ?? crs.publicSlot), manifest: { items } }, { lifecycle: crs.lifecycle });
        return { ok: true, data: { ok: true } };
      }
      case 'teacher.checkAssignment':
        return { ok: true, data: { hints: [] } };
      case 'teacher.createAssignment': {
        const unitIds = Array.isArray(params?.unitIds) ? params.unitIds.map(String) : [];
        const studentIds = [...new Set((params?.studentIds ?? []).map(fromContractUuid))];
        if (unitIds.length === 0 || studentIds.length === 0) return err(400, 'VALIDATION_ERROR', '缺少练习单元或指派学生');
        const entities = loadSpaceEntities(db, actor.space, { includeDeprecated: true });
        const entitiesById = new Map(entities.map((e) => [e.id, e]));
        for (const uid of unitIds) {
          if (!entitiesById.get(uid)) return err(404, 'UNIT_NOT_FOUND', `单元 ${uid} 不存在`);
        }
        const grouping = params?.unitGrouping === 'separate' ? 'separate' : 'merged';
        const groups = grouping === 'separate' ? unitIds.map((u) => [u]) : [unitIds];
        const dueMs = params?.dueAt ? Date.parse(params.dueAt) : null;
        const createdAssignments = [];

        transaction(db, () => {
          for (const gUnits of groups) {
            const cohortId = randomUUID();
            const lockId = `lock_${cohortId.replaceAll('-', '')}`;
            const unitTitles = gUnits.map((u) => String(entitiesById.get(u)?.title || u));
            const title = params?.title && groups.length === 1
              ? String(params.title).trim()
              : (unitTitles.length <= 1 ? unitTitles[0] : `${unitTitles[0]} 等 ${unitTitles.length} 个单元`);
            const qEnts = [];
            for (const uid of gUnits) {
              const uEnt = entitiesById.get(uid);
              for (const it of uEnt?.manifestSlot?.items ?? []) {
                if (!it.entityId && uEnt.type === 'course') continue;
                const qe = entitiesById.get(it.entityId);
                if (!qe || qe.lifecycle === 'deprecated') throw new Error('ENTITY_NOT_FOUND');
                qEnts.push(qe);
              }
            }
            const questions = qEnts.length > 0
              ? qEnts.map((qe) => ({ id: qe.restrictedSlot?.questionLocalId ?? qe.id, unitId: qe.restrictedSlot?.unitId ?? gUnits[0], ...(qe.restrictedSlot ?? qe.publicSlot) }))
              : [{ type: 'short', stemMd: sanitizePublicText(title, '练习题'), difficulty: 1, knowledge: [] }];
            const kinds = questions.map(slotKindForQuestion);
            const weights = distributeEqualWeights(questions.length);
            const paperEntityId = gUnits.length === 1 && qEnts.length > 0 ? `asg_paper_${cohortId.slice(0, 12)}` : `asg_paper_${cohortId.slice(0, 12)}`;
            save(db, actor.space, paperEntityId, {
              type: 'lecture',
              title: sanitizePublicText(title, '作业'),
              stemMd: sanitizePublicText(title, '作业'),
              questions,
              unitIds: gUnits,
              ...(qEnts.length > 0
                ? { manifest: { items: qEnts.map((qe, idx) => ({ id: `slot_${idx}`, entityId: qe.id, order: idx, weightBp: weights[idx] })) } }
                : {}),
            });
            lock(db, actor.space, paperEntityId, actor.space, lockId, weights, stores);
            const policy = {
              title,
              unitIds: gUnits,
              courseId: params?.courseId ?? null,
              disclosure: params?.answerRelease === 'after_due' ? 'on_cohort_release' : 'immediate_after_seal',
              allowPerQuestionFeedback: Boolean(params?.allowPerQuestionFeedback),
              allowRedo: params?.allowRedo !== false,
              createdAt: now,
            };
            core.createCohort(asTeacher, cohortId, lockId, paperEntityId, policy, Number.isFinite(dueMs) ? dueMs : null);
            for (const stuId of studentIds) {
              const runId = `run_${cohortId.slice(0, 8)}_${String(stuId).replace(/[^\w-]/g, '').slice(0, 12)}_${randomUUID().slice(0, 6)}`;
              core.create(asTeacher, runId, stuId, lockId, paperEntityId, kinds, { cohortId });
              run(
                'INSERT OR REPLACE INTO run_lineage(run_id,space_id,principal_id,parent_entity_id,source_run_id,attempt_ordinal,rollup_policy) VALUES(?,?,?,?,NULL,1,?)',
                runId,
                actor.space,
                stuId,
                gUnits[0],
                'latest_attempt',
              );
            }
            const cRow = get('SELECT cohort_id, entity_id, deadline_ms, policy_json FROM cohort_sessions WHERE space_id=? AND cohort_id=?', actor.space, cohortId);
            createdAssignments.push(buildAssignmentSummary(actor.space, cRow));
          }
        });
        projections.drainFacets();
        return { ok: true, data: { assignments: createdAssignments } };
      }
      case 'teacher.updateAssignment': {
        const cohortId = fromContractUuid(params?.id);
        const cRow = get('SELECT * FROM cohort_sessions WHERE space_id=? AND cohort_id=?', actor.space, cohortId);
        if (!cRow) return err(404, 'ASSIGNMENT_NOT_FOUND', '作业不存在');
        const req = params?.request ?? {};
        const curRuns = all('SELECT id, student, state FROM oc_runs WHERE space=? AND cohort_id=?', actor.space, cohortId);
        if (req.unitIds !== undefined && curRuns.some((r) => safeJsonParse(r.state, {})?.phase !== 'NOT_STARTED')) {
          return err(409, 'ASSIGNMENT_CONTENT_LOCKED', '已有学生开始作答，作业内容已锁定');
        }
        const pol = safeJsonParse(cRow.policy_json, {});
        const nextPol = {
          ...pol,
          ...(req.title !== undefined ? { title: String(req.title).trim() } : {}),
          ...(req.answerRelease !== undefined ? { disclosure: req.answerRelease === 'after_due' ? 'on_cohort_release' : 'immediate_after_seal' } : {}),
          ...(req.allowPerQuestionFeedback !== undefined ? { allowPerQuestionFeedback: Boolean(req.allowPerQuestionFeedback) } : {}),
          ...(req.allowRedo !== undefined ? { allowRedo: Boolean(req.allowRedo) } : {}),
        };
        const nextDue = req.dueAt === undefined ? cRow.deadline_ms : (req.dueAt === null ? null : Date.parse(req.dueAt));
        transaction(db, () => {
          run('UPDATE cohort_sessions SET policy_json=?, deadline_ms=? WHERE space_id=? AND cohort_id=?', JSON.stringify(nextPol), nextDue, actor.space, cohortId);
          for (const addUuid of req.addStudentIds ?? []) {
            const stuId = fromContractUuid(addUuid);
            if (!curRuns.some((r) => r.student === stuId)) {
              const paper = readLockedPaper(db, actor.space, cRow.lock_id);
              if (!paper) throw new Error('EVENT_CONFLICT');
              const kinds = paper.items.map(({ restricted }) => slotKindForQuestion(restricted));
              const runId = `run_${cohortId.slice(0, 8)}_${randomUUID().slice(0, 8)}`;
              core.create(asTeacher, runId, stuId, cRow.lock_id, cRow.entity_id, kinds, { cohortId });
            }
          }
          for (const remUuid of req.removeStudentIds ?? []) {
            const stuId = fromContractUuid(remUuid);
            const targetRuns = curRuns.filter((r) => r.student === stuId);
            if (targetRuns.some((r) => safeJsonParse(r.state, {})?.phase !== 'NOT_STARTED') && !req.confirmStarted) {
              throw Object.assign(new Error('CONFIRM_REQUIRED'), { status: 409, code: 'CONFIRM_REQUIRED' });
            }
            for (const tr of targetRuns) {
              run('DELETE FROM participant_draft_meta WHERE run=?', tr.id);
              run('DELETE FROM oc_deps WHERE run=?', tr.id);
              run('DELETE FROM run_lineage WHERE run_id=?', tr.id);
              run('DELETE FROM oc_runs WHERE id=? AND space=?', tr.id, actor.space);
            }
          }
        });
        const updatedRow = get('SELECT cohort_id, entity_id, deadline_ms, policy_json FROM cohort_sessions WHERE space_id=? AND cohort_id=?', actor.space, cohortId);
        return { ok: true, data: buildAssignmentSummary(actor.space, updatedRow) };
      }
      case 'teacher.deleteAssignment': {
        const cohortId = fromContractUuid(params?.id);
        const cRow = get('SELECT * FROM cohort_sessions WHERE space_id=? AND cohort_id=?', actor.space, cohortId);
        if (!cRow) return err(404, 'ASSIGNMENT_NOT_FOUND', '作业不存在');
        const nextPol = { ...safeJsonParse(cRow.policy_json, {}), deletedAt: now };
        run('UPDATE cohort_sessions SET policy_json=? WHERE space_id=? AND cohort_id=?', JSON.stringify(nextPol), actor.space, cohortId);
        return { ok: true, data: null };
      }
      default:
        return null;
    }
  };
}
