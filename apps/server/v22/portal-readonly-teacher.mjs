import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildActorProfile,
  countEntityQuestions,
  createContractUuidMapper,
  isLectureEntity,
  isRealCourseEntity,
  isUnitEntity,
  loadSpaceEntities,
  normalizeLoginName,
  readSpaceMeta,
  resolveEntityOrCohortTitle,
  resolveIsoTimestamp,
  safeJsonParse,
} from './portal-readonly-util.mjs';

export function createTeacherReadonlyQueryHandler({ dir, db, projections, uuidMapper }) {
  const { toContractUuid, fromContractUuid } = uuidMapper ?? createContractUuidMapper(db);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);

  function loadRoster(spaceId, includeArchived = false) {
    const meta = readSpaceMeta(db, spaceId);
    const rows = all(
      `SELECT mp.principal_id AS id, mp.display_name AS displayName, mp.local_login_name AS localLoginName,
              mp.archived, mp.link_enabled AS linkEnabled, mp.password_enabled AS passwordEnabled,
              mp.note, mp.ai_policy_override AS aiPolicyOverride, m.credential
       FROM space_member_profiles mp
       JOIN memberships m ON m.id = mp.principal_id AND m.space = mp.space_id
       WHERE mp.space_id = ? AND m.role = 'student' ${includeArchived ? '' : 'AND mp.archived = 0'}
       ORDER BY mp.principal_id`,
      spaceId,
    );
    return rows.map((r) => {
      const hasPw = Boolean(
        r.credential ||
          get("SELECT 1 FROM principal_credentials WHERE principal_id=? AND space_id=? AND kind='space_password'", r.id, spaceId),
      );
      const storedLink = meta?.studentLinks?.[r.id] ?? null;
      const createdAt = meta?.studentCreatedAt?.[r.id] ?? '2026-01-01T00:00:00.000Z';
      return {
        id: toContractUuid(r.id),
        displayName: String(r.displayName || r.localLoginName || r.id).trim() || r.id,
        loginName: String(r.localLoginName || r.displayName || r.id).trim() || r.id,
        archived: r.archived === 1,
        linkEnabled: r.linkEnabled === 1,
        passwordEnabled: r.passwordEnabled !== 0,
        hasPassword: hasPw,
        linkToken: typeof storedLink === 'string' && storedLink.length > 0 ? storedLink : null,
        note: r.note && String(r.note).trim() ? String(r.note) : null,
        createdAt: resolveIsoTimestamp(createdAt),
        lastActivityAt: null,
        pendingCount: 0,
        inProgressLessonCount: 0,
      };
    });
  }

  function buildCourseItemView(it, idx, entitiesById) {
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
      title: String(kind === 'section' ? (it.title || '分节') : (refEnt?.title || it.title || refRaw || '资源')),
      order: Number.isInteger(it.order) ? it.order : idx,
      visible,
      publishAt: publishIso,
      status,
      questionCount: qCount,
      resourceUpdatedAt: kind === 'section' ? null : resolveIsoTimestamp(refEnt?.restrictedSlot?.updatedAt),
      createdAt: resolveIsoTimestamp(it.createdAt),
    };
  }

  function loadCourses(actor) {
    const entities = loadSpaceEntities(db, actor.space, { includeDeprecated: true });
    const entitiesById = new Map(entities.map((e) => [e.id, e]));
    const roster = loadRoster(actor.space, true);
    const activeRosterUuids = roster.filter((s) => !s.archived).map((s) => s.id);
    const cohorts = all('SELECT policy_json FROM cohort_sessions WHERE space_id=?', actor.space);
    return entities
      .filter(isRealCourseEntity)
      .map((e, idx) => {
        const pub = e.publicSlot ?? {};
        const rest = e.restrictedSlot ?? {};
        const rawItems = Array.isArray(e.manifestSlot?.items) ? e.manifestSlot.items : [];
        const items = rawItems.map((it, i) => buildCourseItemView(it, i, entitiesById));
        const visibleCount = items.filter((it) => it.visible && it.status !== 'deleted').length;
        const archived = e.lifecycle === 'deprecated';
        const createdAt = resolveIsoTimestamp(rest.createdAt ?? pub.createdAt);
        const archivedAt = archived ? resolveIsoTimestamp(rest.archivedAt ?? createdAt) : null;
        const explicitMembers = Array.isArray(rest.memberIds)
          ? rest.memberIds.map((sid) => toContractUuid(sid)).filter((uid) => roster.some((r) => r.id === uid))
          : activeRosterUuids;
        const courseUuid = toContractUuid(e.id);
        const hasCourseAssignment = cohorts.some((c) => {
          const pol = safeJsonParse(c.policy_json, {});
          return !pol?.deletedAt && pol?.courseId && (pol.courseId === courseUuid || fromContractUuid(pol.courseId) === e.id);
        });
        return {
          examType: rest.examType ?? null,
          reviewTemplateId: rest.reviewTemplateId ?? null,
          id: courseUuid,
          name: String(rest.name || rest.title || pub.name || pub.title || e.id).trim() || e.id,
          description: (rest.description ?? pub.description) ? String(rest.description ?? pub.description) : null,
          archived,
          archivedAt,
          order: Number.isInteger(rest.order) ? rest.order : idx,
          memberCount: explicitMembers.length,
          itemCount: items.length,
          visibleItemCount: visibleCount,
          memberIds: explicitMembers,
          hasAttempts: hasCourseAssignment,
          createdAt,
          _items: items,
        };
      })
      .sort((a, b) => a.order - b.order);
  }

  function listSharedFiles(actor, isAdminView = false) {
    const isAdmin = Boolean(get('SELECT 1 FROM admin_principals WHERE principal_id=?', actor.id));
    const files = all(
      `SELECT e.id, cp.body AS publicBody, cr.body AS restrictedBody
       FROM entities e
       JOIN entity_components cp ON cp.space_id=e.space_id AND cp.id=e.id AND cp.slot='public'
       LEFT JOIN entity_components cr ON cr.space_id=e.space_id AND cr.id=e.id AND cr.slot='restricted'
       WHERE e.space_id='shared_library' AND e.lifecycle != 'deprecated'
       ORDER BY e.id`,
    ).map((r) => {
      const pub = safeJsonParse(r.publicBody, {});
      const rest = safeJsonParse(r.restrictedBody, {});
      const baseTitle = String(rest?.title || pub?.title || r.id).trim() || r.id;
      const filename = rest?.filename || pub?.filename
        ? String(rest?.filename || pub?.filename)
        : /\.[a-z0-9]+$/i.test(baseTitle)
          ? baseTitle
          : `${baseTitle}.md`;
      const rawKind = rest?.sharedKind || rest?.kind || pub?.kind || 'lecture';
      const kind = rawKind === 'unit' || rawKind === 'practice' ? 'practice' : (rawKind === 'lesson' ? 'lesson' : 'lecture');
      const publisher = normalizeLoginName(rest?.publisher || pub?.publisher || 'admin', 'admin');
      const canDelete = isAdminView || isAdmin || !rest?.publisherPrincipalId || rest.publisherPrincipalId === actor.id;
      return {
        filename,
        kind,
        title: baseTitle,
        publisher,
        questionCount: Number.isInteger(rest?.questionCount ?? pub?.questionCount) ? (rest?.questionCount ?? pub?.questionCount) : 0,
        publishedAt: resolveIsoTimestamp(rest?.publishedAt ?? pub?.publishedAt),
        source: 'published',
        canDelete,
      };
    });
    return { files, truncated: false, oversizeHidden: 0 };
  }

  function resolveRunSourceTitle(spaceId, runRow) {
    if (runRow.cohort_id) {
      const c = get('SELECT entity_id, policy_json FROM cohort_sessions WHERE space_id=? AND cohort_id=?', spaceId, runRow.cohort_id);
      if (c) return resolveEntityOrCohortTitle(db, spaceId, c.entity_id, c.policy_json, runRow.cohort_id);
    }
    const targetEnt = safeJsonParse(runRow.target, [])[2];
    return resolveEntityOrCohortTitle(db, spaceId, targetEnt, null, runRow.id);
  }

  function loadPendingMarks(spaceId) {
    const rows = all('SELECT id, student, cohort_id, target, state FROM oc_runs WHERE space=? ORDER BY id', spaceId);
    const marks = [];
    for (const r of rows) {
      const st = safeJsonParse(r.state, { phase: 'NOT_STARTED', slots: [] });
      if (st.phase !== 'SUBMITTED_FROZEN') continue;
      st.slots.forEach((slot, idx) => {
        if (slot.kind === 'manual' && slot.bp === null) {
          const prof = get('SELECT display_name FROM space_member_profiles WHERE space_id=? AND principal_id=?', spaceId, r.student);
          marks.push({
            responseId: toContractUuid(`${r.id}:${idx}`),
            attemptId: toContractUuid(r.id),
            runId: r.id,
            questionId: `${r.id}_q${idx}`,
            questionOrder: idx,
            studentId: toContractUuid(r.student),
            studentName: String(prof?.display_name || r.student),
            sourceType: 'assignment',
            courseId: null,
            courseName: null,
            assignmentId: toContractUuid(r.cohort_id || r.id),
            assignmentTitle: resolveRunSourceTitle(spaceId, r),
            unitId: null,
            unitTitle: null,
            attemptNo: 1,
            type: 'short',
            difficulty: 1,
            knowledge: [],
            stemMd: '主观作答题',
            answers: null,
            solutionMd: null,
            answerText: null,
            studentFlag: null,
            ink: null,
            submittedAt: '2026-01-01T00:00:00.000Z',
          });
        }
      });
    }
    return marks;
  }

  function buildTeacherAssignmentSummary(spaceId, c) {
    const runs = all('SELECT id, student, state FROM oc_runs WHERE space=? AND cohort_id=? ORDER BY id', spaceId, c.cohort_id);
    const pol = safeJsonParse(c.policy_json, {});
    const entities = loadSpaceEntities(db, spaceId, { includeDeprecated: true });
    const entitiesById = new Map(entities.map((e) => [e.id, e]));
    const unitIds = Array.isArray(pol?.unitIds) && pol.unitIds.length > 0 ? pol.unitIds : [String(c.entity_id)];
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
      summary: {
        id: toContractUuid(c.cohort_id),
        courseId: pol?.courseId ? toContractUuid(courseRaw) : null,
        courseName: courseEnt ? String(courseEnt.title) : null,
        title: resolveEntityOrCohortTitle(db, spaceId, c.entity_id, c.policy_json, units[0]?.title || '练习作业'),
        dueAt: c.deadline_ms ? resolveIsoTimestamp(c.deadline_ms) : null,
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
      },
      runs,
    };
  }

  function buildAnalyticsRange(params) {
    const rawDays = params?.days === 'all' ? 'all' : Number.isInteger(Number(params?.days)) && Number(params.days) >= 1 ? Number(params.days) : 30;
    const nowMs = Date.now();
    const to = new Date(nowMs).toISOString();
    const from = rawDays === 'all' ? null : new Date(nowMs - rawDays * 86400_000).toISOString();
    return { days: rawDays, from, to };
  }

  function handleAdminOp(actor, op, params) {
    const isAdmin = Boolean(get('SELECT 1 FROM admin_principals WHERE principal_id=?', actor.id));
    if (!isAdmin) {
      return { ok: false, status: 403, error: 'ADMIN_ONLY', message: '仅管理员可执行此操作' };
    }
    if (op === 'admin.overview') {
      const teacherRows = all("SELECT DISTINCT id FROM memberships WHERE role IN ('teacher','personal')");
      const disabledSet = new Set(all('SELECT principal_id FROM disabled_principals').map((r) => r.principal_id));
      const studentCount = get("SELECT COUNT(DISTINCT id) AS c FROM memberships WHERE role='student'")?.c ?? 0;
      const attemptCount = get('SELECT COUNT(*) AS c FROM oc_runs')?.c ?? 0;
      const sharedFileCount = get("SELECT COUNT(*) AS c FROM entities WHERE space_id='shared_library' AND lifecycle != 'deprecated'")?.c ?? 0;
      const settingsRow = get("SELECT value_json, updated_at FROM system_settings_v22 WHERE setting_key='settings'");
      const settings = safeJsonParse(settingsRow?.value_json, {});
      return {
        ok: true,
        data: {
          teacherCount: teacherRows.length,
          activeTeacherCount: teacherRows.filter((r) => !disabledSet.has(r.id)).length,
          studentCount,
          attemptCount,
          sharedFileCount,
          registrationOpen: Boolean(settings?.allowRegistration),
          ...(settingsRow?.updated_at ? { settingsUpdatedAt: resolveIsoTimestamp(settingsRow.updated_at) } : {}),
        },
      };
    }
    if (op === 'admin.teachers') {
      const filterStatus = params?.status === 'active' || params?.status === 'disabled' ? params.status : 'all';
      const rows = all(
        `SELECT DISTINCT p.id
         FROM principals p
         JOIN memberships m ON m.id = p.id
         WHERE m.role IN ('teacher', 'personal')
         ORDER BY p.id`,
      );
      const teachers = [];
      for (const r of rows) {
        const disabledRow = get('SELECT disabled_at FROM disabled_principals WHERE principal_id=?', r.id);
        const disabledAt = disabledRow?.disabled_at ? resolveIsoTimestamp(disabledRow.disabled_at) : null;
        if (filterStatus === 'active' && disabledAt !== null) continue;
        if (filterStatus === 'disabled' && disabledAt === null) continue;
        const isTeacherAdmin = Boolean(get('SELECT 1 FROM admin_principals WHERE principal_id=?', r.id));
        const hasClassRole = Boolean(get("SELECT 1 FROM memberships WHERE id=? AND role='teacher' LIMIT 1", r.id));
        const prof = get('SELECT display_name, local_login_name FROM space_member_profiles WHERE principal_id=? ORDER BY archived ASC LIMIT 1', r.id);
        const loginName = normalizeLoginName(prof?.local_login_name || prof?.display_name || r.id, r.id);
        const spaces = all("SELECT space FROM memberships WHERE id=? AND role IN ('teacher','personal')", r.id).map((s) => s.space);
        const studentCount = spaces.length
          ? spaces.reduce((sum, sp) => sum + (get("SELECT COUNT(*) AS c FROM memberships WHERE space=? AND role='student'", sp)?.c ?? 0), 0)
          : 0;
        teachers.push({
          id: toContractUuid(r.id),
          loginName,
          isAdmin: isTeacherAdmin,
          accountKind: hasClassRole ? 'class' : 'personal',
          disabledAt,
          createdAt: '2026-01-01T00:00:00.000Z',
          studentCount,
        });
      }
      return { ok: true, data: { teachers } };
    }
    if (op === 'admin.settings') {
      const row = get("SELECT value_json, updated_at FROM system_settings_v22 WHERE setting_key='settings'");
      const parsed = safeJsonParse(row?.value_json, {});
      return {
        ok: true,
        data: {
          allowRegistration: Boolean(parsed?.allowRegistration),
          personalInviteCode: typeof parsed?.personalInviteCode === 'string' && parsed.personalInviteCode.trim() ? parsed.personalInviteCode.trim() : null,
          ...(row?.updated_at ? { updatedAt: resolveIsoTimestamp(row.updated_at) } : {}),
        },
      };
    }
    if (op === 'admin.sharedFiles') {
      return { ok: true, data: listSharedFiles(actor, true) };
    }
    return null;
  }

  function buildUnitQuestionsSummary(unitEnt, entitiesById) {
    const items = Array.isArray(unitEnt.manifestSlot?.items) ? unitEnt.manifestSlot.items : [];
    const questions = [];
    const typeDistribution = {};
    const knowledgeSet = new Set();
    for (const it of items) {
      const qe = entitiesById.get(it.entityId);
      if (!qe || qe.lifecycle === 'deprecated') continue;
      const rest = qe.restrictedSlot ?? {};
      const pub = qe.publicSlot ?? {};
      const qType = String(rest.type || pub.type || 'solve');
      const diff = Number.isInteger(rest.difficulty) ? rest.difficulty : 1;
      const know = Array.isArray(rest.knowledge) ? rest.knowledge : [];
      typeDistribution[qType] = (typeDistribution[qType] ?? 0) + 1;
      for (const k of know) knowledgeSet.add(String(k));
      questions.push({
        id: String(rest.questionLocalId || qe.id.replace(`q_${unitEnt.id}_`, '')),
        type: qType,
        difficulty: diff,
        knowledge: know,
        version: Number.isInteger(rest.version) && rest.version >= 1 ? rest.version : 1,
      });
    }
    return { questions, typeDistribution, knowledge: [...knowledgeSet].sort() };
  }

  return function handleTeacherReadonlyOp(actor, op, params = {}) {
    if (op.startsWith('admin.')) return handleAdminOp(actor, op, params);
    if (!op.startsWith('teacher.')) return null;
    if (actor.role !== 'teacher' && actor.role !== 'personal') {
      return { ok: false, status: 403, error: 'FORBIDDEN', message: '无权访问教师管理数据' };
    }
    const spSetRow = get('SELECT * FROM space_settings_v22 WHERE space_id=?', actor.space);
    const prefRow = get('SELECT * FROM principal_prefs_v22 WHERE principal_id=?', actor.id);
    const spaceMeta = safeJsonParse(spSetRow?.course_meta_json, {}) ?? {};

    switch (op) {
      case 'teacher.importBatch': {
        const batch = spaceMeta?.importBatches?.[params?.batchId];
        if (!batch) return { ok: false, status: 404, error: 'NOT_FOUND', message: '导入批次不存在' };
        return { ok: true, data: batch };
      }
      case 'teacher.contentTree': {
        const entities = loadSpaceEntities(db, actor.space);
        const entitiesById = new Map(entities.map((e) => [e.id, e]));
        const lectures = entities.filter(isLectureEntity).map((e) => ({
          id: toContractUuid(e.id),
          kind: (e.restrictedSlot?.kind ?? e.publicSlot?.kind) === 'lesson' ? 'lesson' : 'lecture',
          title: String(e.title),
          topic: (e.restrictedSlot?.topic ?? e.publicSlot?.topic) ? String(e.restrictedSlot?.topic ?? e.publicSlot?.topic) : null,
          updatedAt: resolveIsoTimestamp(e.restrictedSlot?.updatedAt ?? e.publicSlot?.updatedAt),
        }));
        const units = entities.filter(isUnitEntity).map((e) => ({
          id: e.id,
          title: String(e.title),
          topic: (e.restrictedSlot?.topic ?? e.publicSlot?.topic) ? String(e.restrictedSlot?.topic ?? e.publicSlot?.topic) : null,
          updatedAt: resolveIsoTimestamp(e.restrictedSlot?.updatedAt ?? e.publicSlot?.updatedAt),
          questions: buildUnitQuestionsSummary(e, entitiesById).questions,
        }));
        const realCourses = loadCourses(actor).filter((c) => !c.archived);
        const courses = realCourses.length > 0
          ? realCourses.map((c, idx) => ({
              id: c.id,
              title: c.name,
              lectures: idx === 0 ? lectures : [],
              units: idx === 0 ? units : [],
            }))
          : (lectures.length > 0 || units.length > 0
              ? [{ id: toContractUuid(actor.space), title: '默认题库', lectures, units }]
              : []);
        return { ok: true, data: { courses } };
      }
      case 'teacher.libraryFolders': {
        const metaFolders = Array.isArray(spaceMeta?.libraryFolders) ? spaceMeta.libraryFolders : [];
        const entities = loadSpaceEntities(db, actor.space);
        const lecs = entities.filter(isLectureEntity);
        const units = entities.filter(isUnitEntity);
        const entFolders = entities
          .filter((e) => String(e.id).startsWith('folder_'))
          .map((e, idx) => ({
            id: toContractUuid(String(e.id).slice('folder_'.length) || e.id),
            name: String(e.title),
            order: idx,
            createdAt: '2026-01-01T00:00:00.000Z',
          }));
        const seen = new Set();
        const folders = [...metaFolders, ...entFolders]
          .filter((f) => {
            if (!f?.id || seen.has(f.id)) return false;
            seen.add(f.id);
            return true;
          })
          .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
          .map((f, idx) => ({
            id: f.id,
            name: String(f.name || '文件夹'),
            order: idx,
            lectureCount: lecs.filter((e) => (e.restrictedSlot?.folderId ?? null) === f.id).length,
            unitCount: units.filter((e) => (e.restrictedSlot?.folderId ?? null) === f.id).length,
            createdAt: resolveIsoTimestamp(f.createdAt),
          }));
        return { ok: true, data: { folders } };
      }
      case 'teacher.libraryLectures': {
        const wantDeleted = params?.deleted === true || params?.deleted === '1';
        const entities = loadSpaceEntities(db, actor.space, { includeDeprecated: true });
        const courses = entities.filter(isRealCourseEntity);
        const qStr = typeof params?.q === 'string' ? params.q.trim().toLowerCase() : '';
        const folderFilter = params?.folderId;
        const lectures = entities
          .filter((e) => isLectureEntity(e) && (wantDeleted ? e.lifecycle === 'deprecated' : e.lifecycle !== 'deprecated'))
          .map((e) => {
            const folderId = e.restrictedSlot?.folderId ?? null;
            const courseCount = courses.filter((c) => (c.manifestSlot?.items ?? []).some((it) => it.entityId === e.id)).length;
            return {
              id: toContractUuid(e.id),
              kind: (e.restrictedSlot?.kind ?? e.publicSlot?.kind) === 'lesson' ? 'lesson' : 'lecture',
              title: String(e.title),
              topic: (e.restrictedSlot?.topic ?? e.publicSlot?.topic) ? String(e.restrictedSlot?.topic ?? e.publicSlot?.topic) : null,
              folderId,
              order: 0,
              deletedAt: e.lifecycle === 'deprecated' ? resolveIsoTimestamp(e.restrictedSlot?.updatedAt) : null,
              updatedAt: resolveIsoTimestamp(e.restrictedSlot?.updatedAt ?? e.publicSlot?.updatedAt),
              courseCount,
            };
          })
          .filter((l) => {
            if (!wantDeleted && folderFilter !== undefined) {
              if (folderFilter === 'none' || folderFilter === null) {
                if (l.folderId !== null) return false;
              } else if (l.folderId !== folderFilter) {
                return false;
              }
            }
            if (qStr && !l.title.toLowerCase().includes(qStr)) return false;
            return true;
          });
        return { ok: true, data: { lectures } };
      }
      case 'teacher.libraryUnits': {
        const wantDeleted = params?.deleted === true || params?.deleted === '1';
        const entities = loadSpaceEntities(db, actor.space, { includeDeprecated: true });
        const entitiesById = new Map(entities.map((e) => [e.id, e]));
        const courses = entities.filter(isRealCourseEntity);
        const cohorts = all('SELECT entity_id, policy_json FROM cohort_sessions WHERE space_id=?', actor.space);
        const qStr = typeof params?.q === 'string' ? params.q.trim().toLowerCase() : '';
        const folderFilter = params?.folderId;
        const units = entities
          .filter((e) => isUnitEntity(e) && (wantDeleted ? e.lifecycle === 'deprecated' : e.lifecycle !== 'deprecated'))
          .map((e) => {
            const folderId = e.restrictedSlot?.folderId ?? null;
            const lectureUuid = e.restrictedSlot?.lectureId ?? null;
            const lecEnt = lectureUuid ? entitiesById.get(fromContractUuid(lectureUuid)) : null;
            const { questions, typeDistribution, knowledge } = buildUnitQuestionsSummary(e, entitiesById);
            const courseCount = courses.filter((c) => (c.manifestSlot?.items ?? []).some((it) => it.entityId === e.id)).length;
            const assignmentCount = cohorts.filter((c) => {
              const pol = safeJsonParse(c.policy_json, {});
              if (pol?.deletedAt) return false;
              const uIds = Array.isArray(pol?.unitIds) ? pol.unitIds : [c.entity_id];
              return uIds.includes(e.id);
            }).length;
            return {
              id: e.id,
              title: String(e.title),
              topic: (e.restrictedSlot?.topic ?? e.publicSlot?.topic) ? String(e.restrictedSlot?.topic ?? e.publicSlot?.topic) : null,
              folderId,
              lectureId: lectureUuid,
              lectureTitle: lecEnt ? String(lecEnt.title) : null,
              updatedAt: resolveIsoTimestamp(e.restrictedSlot?.updatedAt ?? e.publicSlot?.updatedAt),
              deletedAt: e.lifecycle === 'deprecated' ? resolveIsoTimestamp(e.restrictedSlot?.updatedAt) : null,
              questionCount: questions.length || countEntityQuestions(e),
              typeDistribution,
              knowledge,
              courseCount,
              assignmentCount,
              questions,
            };
          })
          .filter((u) => {
            if (!wantDeleted && folderFilter !== undefined) {
              if (folderFilter === 'none' || folderFilter === null) {
                if (u.folderId !== null) return false;
              } else if (u.folderId !== folderFilter) {
                return false;
              }
            }
            if (qStr && !u.title.toLowerCase().includes(qStr) && !u.id.toLowerCase().includes(qStr)) return false;
            return true;
          });
        return { ok: true, data: { units } };
      }
      case 'teacher.unitUsage':
      case 'teacher.lectureUsage':
        return { ok: true, data: { courses: [], assignments: [], attemptCount: 0 } };
      case 'teacher.lectureDetail': {
        const targetId = fromContractUuid(params?.id);
        const ent = loadSpaceEntities(db, actor.space, { includeDeprecated: true }).find((e) => e.id === targetId);
        if (!ent) return { ok: false, status: 404, error: 'NOT_FOUND', message: '讲义不存在' };
        return {
          ok: true,
          data: {
            id: toContractUuid(ent.id),
            kind: (ent.restrictedSlot?.kind ?? ent.publicSlot?.kind) === 'lesson' ? 'lesson' : 'lecture',
            title: String(ent.title),
            topic: (ent.restrictedSlot?.topic ?? ent.publicSlot?.topic) ? String(ent.restrictedSlot?.topic ?? ent.publicSlot?.topic) : null,
            markdown: String(ent.restrictedSlot?.fullMarkdown ?? ent.publicSlot?.stemMd ?? '# 讲义'),
            updatedAt: resolveIsoTimestamp(ent.restrictedSlot?.updatedAt ?? ent.publicSlot?.updatedAt),
          },
        };
      }
      case 'teacher.questionDetail': {
        const qId = String(params?.id ?? '');
        const unitId = params?.unitId ? String(params.unitId) : '';
        const entities = loadSpaceEntities(db, actor.space, { includeDeprecated: true });
        const ent = entities.find((e) => (unitId && e.id === `q_${unitId}_${qId}`) || e.id === qId || e.restrictedSlot?.questionLocalId === qId);
        if (!ent) return { ok: false, status: 404, error: 'NOT_FOUND', message: '题目不存在' };
        const pub = ent.publicSlot ?? {};
        const rest = ent.restrictedSlot ?? {};
        return {
          ok: true,
          data: {
            id: String(rest.questionLocalId || qId),
            unitId: String(rest.unitId || unitId || ent.id),
            order: Number.isInteger(rest.order) ? rest.order : 0,
            type: rest.type || pub.type || 'solve',
            difficulty: Number.isInteger(rest.difficulty) ? rest.difficulty : 1,
            knowledge: Array.isArray(rest.knowledge) ? rest.knowledge : [],
            sourceMd: String(rest.sourceMd || pub.stemMd || ent.title || '# 题目'),
            stemMd: String(pub.stemMd || ent.title || ''),
            answers: rest.answers ?? null,
            solutionMd: rest.solutionMd ? String(rest.solutionMd) : null,
            version: Number.isInteger(rest.version) && rest.version >= 1 ? rest.version : 1,
            updatedAt: resolveIsoTimestamp(rest.updatedAt ?? pub.updatedAt),
          },
        };
      }
      case 'teacher.courses': {
        const wantArchived = params?.archived === true || params?.archived === 'true';
        const courses = loadCourses(actor)
          .filter((c) => (params?.archived === undefined ? !c.archived : c.archived === wantArchived))
          .map(({ _items, ...summary }) => summary);
        return { ok: true, data: { courses } };
      }
      case 'teacher.courseDetail': {
        const targetId = fromContractUuid(params?.id);
        const course = loadCourses(actor).find((c) => c.id === toContractUuid(targetId) || c.id === params?.id);
        if (!course) return { ok: false, status: 404, error: 'NOT_FOUND', message: '课程不存在' };
        const roster = loadRoster(actor.space, true);
        const memberSet = new Set(course.memberIds);
        return {
          ok: true,
          data: {
            examType: course.examType,
            reviewTemplateId: course.reviewTemplateId,
            id: course.id,
            name: course.name,
            description: course.description,
            archived: course.archived,
            archivedAt: course.archivedAt,
            order: course.order,
            hasAttempts: course.hasAttempts,
            items: course._items,
            members: roster
              .filter((s) => memberSet.has(s.id))
              .map((s) => ({
                studentId: s.id,
                displayName: s.displayName,
                archived: s.archived,
                joinedAt: s.createdAt,
              })),
            createdAt: course.createdAt,
          },
        };
      }
      case 'teacher.courseStudentView': {
        const targetId = fromContractUuid(params?.id);
        const course = loadCourses(actor).find((c) => c.id === toContractUuid(targetId) || c.id === params?.id);
        if (!course) return { ok: false, status: 404, error: 'NOT_FOUND', message: '课程不存在' };
        const visibleItems = course._items.filter((it) => it.status === 'visible');
        return { ok: true, data: { id: course.id, name: course.name, description: course.description, items: visibleItems } };
      }
      case 'teacher.courseProgress': {
        const targetId = fromContractUuid(params?.id);
        return { ok: true, data: { courseId: toContractUuid(targetId), students: [], units: [], cells: [] } };
      }
      case 'teacher.students':
        return { ok: true, data: { students: loadRoster(actor.space, params?.includeArchived === true) } };
      case 'teacher.assignments': {
        const includeDeleted = params?.includeDeleted === true || params?.includeDeleted === 'true';
        const courseFilter = params?.courseId;
        const cohorts = all('SELECT cohort_id, entity_id, deadline_ms, policy_json FROM cohort_sessions WHERE space_id=? ORDER BY cohort_id DESC', actor.space);
        const assignments = cohorts
          .map((c) => buildTeacherAssignmentSummary(actor.space, c).summary)
          .filter((a) => {
            if (!includeDeleted && a.deleted) return false;
            if (courseFilter === 'none') return a.courseId === null;
            if (courseFilter && a.courseId !== courseFilter) return false;
            return true;
          });
        return { ok: true, data: { assignments } };
      }
      case 'teacher.assignmentDetail': {
        const targetId = fromContractUuid(params?.id);
        const c = get('SELECT cohort_id, entity_id, deadline_ms, policy_json FROM cohort_sessions WHERE space_id=? AND cohort_id=?', actor.space, targetId);
        if (!c) return { ok: false, status: 404, error: 'NOT_FOUND', message: '作业不存在' };
        const { summary, runs } = buildTeacherAssignmentSummary(actor.space, c);
        const rosterEntries = runs.map((r) => {
          const ph = safeJsonParse(r.state, {})?.phase;
          const prof = get('SELECT display_name FROM space_member_profiles WHERE space_id=? AND principal_id=?', actor.space, r.student);
          return {
            runId: r.id,
            studentId: toContractUuid(r.student),
            displayName: String(prof?.display_name || r.student),
            status: ph === 'RELEASED' ? 'graded' : ph === 'SUBMITTED_FROZEN' ? 'submitted' : (ph === 'IN_PROGRESS' || ph === 'LOCKED_EXPIRED') ? 'in_progress' : 'not_started',
            attemptId: ph === 'NOT_STARTED' ? null : toContractUuid(r.id),
            addedAt: summary.createdAt,
          };
        });
        return {
          ok: true,
          data: {
            ...summary,
            roster: rosterEntries,
            startedCount: rosterEntries.filter((e) => e.status !== 'not_started').length,
            courseNewMembers: [],
          },
        };
      }
      case 'teacher.attempts': {
        const rows = all('SELECT id, student, cohort_id, target, state FROM oc_runs WHERE space=? ORDER BY id', actor.space);
        const attempts = rows.map((r) => {
          const st = safeJsonParse(r.state, { phase: 'NOT_STARTED', slots: [] });
          const prof = get('SELECT display_name FROM space_member_profiles WHERE space_id=? AND principal_id=?', actor.space, r.student);
          const released = st.phase === 'RELEASED';
          const earnedBp = released ? st.slots.reduce((sum, s) => sum + (Number.isInteger(s.bp) ? s.bp : 0), 0) : 0;
          const score = released && st.slots.length > 0 ? Math.round(earnedBp / (st.slots.length * 100)) : null;
          return {
            sourceType: 'assignment',
            courseId: null,
            courseName: null,
            assignmentId: toContractUuid(r.cohort_id || r.id),
            assignmentTitle: resolveRunSourceTitle(actor.space, r),
            unitId: null,
            unitTitle: null,
            attemptNo: 1,
            attemptId: toContractUuid(r.id),
            runId: r.id,
            studentId: toContractUuid(r.student),
            studentName: String(prof?.display_name || r.student),
            unitCount: 1,
            questionCount: st.slots.length,
            status: released ? 'graded' : st.phase === 'SUBMITTED_FROZEN' ? 'submitted' : 'draft',
            scoreAuto: score,
            scoreFinal: score,
            pendingCount: st.slots.filter((s) => s.kind === 'manual' && s.bp === null).length,
            startedAt: '2026-01-01T00:00:00.000Z',
            submittedAt: st.phase === 'NOT_STARTED' || st.phase === 'IN_PROGRESS' ? null : '2026-01-01T00:00:00.000Z',
            activeSec: 0,
          };
        });
        return { ok: true, data: { attempts, total: attempts.length } };
      }
      case 'teacher.pendingMarks':
        return { ok: true, data: { marks: loadPendingMarks(actor.space) } };
      case 'teacher.analyticsOverview': {
        const roster = loadRoster(actor.space, true);
        const pendingMarks = loadPendingMarks(actor.space);
        const range = buildAnalyticsRange(params);
        const focusDays = Number.isInteger(Number(params?.focusDays)) && Number(params.focusDays) >= 1 ? Number(params.focusDays) : 14;
        const focusFrom = new Date(Date.now() - focusDays * 86400_000).toISOString();
        return {
          ok: true,
          data: {
            range,
            focusDays,
            matrix: {
              students: roster.map((s) => ({ studentId: s.id, displayName: s.displayName, archived: s.archived })),
              assignmentColumns: [],
              unitColumns: [],
              cells: [],
            },
            trend: [],
            focus: { focusDays, from: focusFrom, points: [] },
            pendingMarkCount: pendingMarks.length,
            studentCount: roster.length,
            redoCount: 0,
            offline: { offlineShare: 0, activeSecTotal: 0, offlineSecTotal: 0 },
            overall: { judgedCount: 0, correctCount: 0, correctRate: null },
          },
        };
      }
      case 'teacher.analyticsStudent': {
        const sid = fromContractUuid(params?.studentId);
        const stu = loadRoster(actor.space, true).find((s) => s.id === toContractUuid(sid) || s.id === params?.studentId);
        if (!stu) return { ok: false, status: 404, error: 'STUDENT_NOT_FOUND', message: '学生不存在' };
        return {
          ok: true,
          data: {
            studentId: stu.id,
            studentName: stu.displayName,
            archived: stu.archived,
            range: buildAnalyticsRange(params),
            trend: [],
            knowledge: [],
            totals: { judgedCount: 0, correctCount: 0, pendingCount: 0, correctRate: null },
            anomalies: [],
            redo: [],
            wrongQuestions: [],
            offline: { offlineShare: 0, activeSecTotal: 0, offlineSecTotal: 0 },
            lectures: [],
          },
        };
      }
      case 'teacher.analyticsQuestions':
        return { ok: true, data: { range: buildAnalyticsRange(params), questions: [] } };
      case 'teacher.questionReview':
        return { ok: true, data: { total: 0, nextCursor: null, questions: [] } };
      case 'teacher.attachments': {
        const rows = all(
          'SELECT asset_id, media_key, filename, mime_type, size_bytes, visibility_slot, entity_id FROM media_public_assets WHERE space_id=? ORDER BY asset_id DESC',
          actor.space,
        ).filter((r) => !String(r.asset_id).includes(':media:'));
        const entities = loadSpaceEntities(db, actor.space, { includeDeprecated: true });
        const attachments = rows
          .map((r) => {
            const am = spaceMeta?.attachmentsMeta?.[r.asset_id] ?? {};
            const courseRaw = am.courseId ? fromContractUuid(am.courseId) : (r.entity_id && !String(r.entity_id).startsWith('att_') ? r.entity_id : null);
            const courseUuid = courseRaw ? toContractUuid(courseRaw) : null;
            const crs = courseRaw ? entities.find((e) => e.id === courseRaw && isRealCourseEntity(e)) : null;
            const ext = (String(r.filename).split('.').pop() || '').toLowerCase();
            const format = ['pdf', 'docx', 'txt', 'md'].includes(ext) ? ext : (am.format || 'pdf');
            return {
              id: toContractUuid(r.asset_id),
              courseId: crs ? courseUuid : (am.courseId ?? null),
              courseTitle: crs ? String(crs.title) : null,
              fileName: String(r.filename || 'document.pdf').slice(0, 200),
              format,
              bytes: Math.max(1, Number(r.size_bytes) || 1),
              pageCount: null,
              visibility: r.visibility_slot === 'restricted' ? 'teacher_only' : 'students',
              createdAt: resolveIsoTimestamp(am.createdAt),
              updatedAt: resolveIsoTimestamp(am.updatedAt ?? am.createdAt),
            };
          })
          .filter((a) => !params?.courseId || a.courseId === params.courseId);
        return { ok: true, data: { attachments } };
      }
      case 'teacher.sharedFiles':
        return { ok: true, data: listSharedFiles(actor, false) };
      case 'teacher.backupSnapshots': {
        const bkpDir = join(dir, 'backups_v22');
        const snapshots = [];
        if (existsSync(bkpDir)) {
          for (const entry of readdirSync(bkpDir)) {
            const mfPath = join(bkpDir, entry, 'manifest.json');
            if (!existsSync(mfPath)) continue;
            const mf = safeJsonParse(readFileSync(mfPath, 'utf8'), null);
            if (!mf?.backupId) continue;
            const zipFile = join(bkpDir, entry, `${mf.backupId}.zip`);
            const wsFile = join(bkpDir, entry, 'workspace.snapshot.bin');
            const target = existsSync(zipFile) ? zipFile : (existsSync(wsFile) ? wsFile : mfPath);
            const st = statSync(target);
            snapshots.push({
              filename: `${mf.backupId}.zip`,
              createdAt: resolveIsoTimestamp(mf.snapshotTime, st.mtime.toISOString()),
              sizeBytes: st.size,
            });
          }
        }
        return { ok: true, data: { snapshots: snapshots.sort((a, b) => b.createdAt.localeCompare(a.createdAt)) } };
      }
      case 'teacher.apiToken': {
        const row = get("SELECT cred_id FROM principal_credentials WHERE principal_id=? AND space_id=? AND kind='mcp_api_token' LIMIT 1", actor.id, actor.space);
        const storedTok = spaceMeta?.apiTokens?.[actor.id] ?? null;
        return {
          ok: true,
          data: {
            token: storedTok || (row ? `oc_migrated_${String(row.cred_id).slice(-12)}` : null),
          },
        };
      }
      case 'teacher.capabilityProfile':
        return { ok: true, data: safeJsonParse(spSetRow?.capability_profile_json, { enabled: {} }) };
      case 'teacher.practiceFeedbackSettings':
        return { ok: true, data: safeJsonParse(spSetRow?.practice_feedback_json, { studentSelfReviewEnabled: false, practiceFeedbackPolicy: 'immediate' }) };
      case 'teacher.aiSettings':
        return { ok: true, data: safeJsonParse(spSetRow?.ai_settings_json, { enabled: false }) };
      case 'teacher.aiPrompts':
        return { ok: true, data: safeJsonParse(prefRow?.ai_prompts_json, { templates: [] }) };
      case 'teacher.aiPolicyOverride': {
        const sid = fromContractUuid(params?.studentId);
        const row = get('SELECT ai_policy_override FROM space_member_profiles WHERE space_id=? AND principal_id=?', actor.space, sid);
        return { ok: true, data: { override: safeJsonParse(row?.ai_policy_override, null) } };
      }
      case 'teacher.studentReports':
      case 'teacher.sharedMemos': {
        if (op === 'teacher.studentReports') {
          const sidFilter = params?.studentId ? fromContractUuid(params.studentId) : null;
          const rows = all('SELECT record_id, principal_id, body_json, created_at FROM cognitive_records_v22 WHERE space_id=? AND category=? ORDER BY record_id', actor.space, 'learning_report')
            .filter((r) => !sidFilter || r.principal_id === sidFilter);
          return {
            ok: true,
            data: {
              reports: rows.map((r) => ({
                id: toContractUuid(r.record_id),
                studentId: toContractUuid(r.principal_id),
                title: String(safeJsonParse(r.body_json, {})?.title || '学习报告'),
                source: 'mcp',
                createdAt: resolveIsoTimestamp(r.created_at),
              })),
            },
          };
        }
        const sharedMemos = loadSpaceEntities(db, actor.space)
          .filter((e) => e.type === 'memo' && String(e.id).startsWith('shared_memo_'))
          .map((e, idx) => ({
            id: toContractUuid(e.id),
            seq: idx + 1,
            kind: 'text',
            text: String(e.restrictedSlot?.content ?? e.publicSlot?.stemMd ?? e.title ?? ''),
            media: null,
            tags: Array.isArray(e.restrictedSlot?.tags) ? e.restrictedSlot.tags : [],
            recordedAt: resolveIsoTimestamp(e.restrictedSlot?.createdAt),
            sourceLabel: null,
          }));
        return { ok: true, data: { memos: sharedMemos, nextCursor: null } };
      }
      case 'teacher.reportDetail': {
        const targetId = fromContractUuid(params?.id);
        const row = get("SELECT record_id, principal_id, body_json, created_at FROM cognitive_records_v22 WHERE space_id=? AND record_id=? AND category='learning_report'", actor.space, targetId);
        if (!row) return { ok: false, status: 404, error: 'NOT_FOUND', message: '报告不存在' };
        const body = safeJsonParse(row.body_json, {});
        return {
          ok: true,
          data: {
            id: toContractUuid(row.record_id),
            studentId: toContractUuid(row.principal_id),
            title: String(body?.title || '学习报告'),
            source: 'mcp',
            markdown: String(body?.markdown || body?.content || '# 学习报告'),
            createdAt: resolveIsoTimestamp(row.created_at),
          },
        };
      }
      case 'teacher.learningPackPreview':
        return {
          ok: true,
          data: {
            files: [],
            totalEstimatedBytes: 0,
            limitBytes: 50 * 1024 * 1024,
            overLimit: false,
            hint: null,
            asOf: new Date().toISOString(),
            evidenceImages: [],
          },
        };
      default:
        return null;
    }
  };
}
