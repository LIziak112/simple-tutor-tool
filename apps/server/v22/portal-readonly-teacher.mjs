import { existsSync, readdirSync, readFileSync } from 'node:fs';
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
  resolveEntityOrCohortTitle,
  resolveIsoTimestamp,
  safeJsonParse,
} from './portal-readonly-util.mjs';

export function createTeacherReadonlyQueryHandler({ dir, db, projections }) {
  const { toContractUuid, fromContractUuid } = createContractUuidMapper();
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);

  function loadRoster(spaceId, includeArchived = false) {
    const rows = all(
      `SELECT mp.principal_id AS id, mp.display_name AS displayName, mp.local_login_name AS localLoginName,
              mp.archived, mp.link_enabled AS linkEnabled, mp.password_enabled AS passwordEnabled,
              mp.note, mp.ai_policy_override AS aiPolicyOverride
       FROM space_member_profiles mp
       JOIN memberships m ON m.id = mp.principal_id AND m.space = mp.space_id
       WHERE mp.space_id = ? AND m.role = 'student' ${includeArchived ? '' : 'AND mp.archived = 0'}
       ORDER BY mp.principal_id`,
      spaceId,
    );
    return rows.map((r) => ({
      id: toContractUuid(r.id),
      displayName: String(r.displayName || r.localLoginName || r.id).trim() || r.id,
      loginName: normalizeLoginName(r.localLoginName || r.displayName || r.id, r.id),
      archived: r.archived === 1,
      linkEnabled: r.linkEnabled === 1,
      passwordEnabled: r.passwordEnabled !== 0,
      hasPassword: true,
      linkToken: null,
      note: r.note ? String(r.note) : null,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastActivityAt: null,
      pendingCount: 0,
      inProgressLessonCount: 0,
    }));
  }

  function loadCourses(actor) {
    const entities = loadSpaceEntities(db, actor.space, { includeDeprecated: true });
    const roster = loadRoster(actor.space, false);
    const memberIds = roster.map((s) => s.id);
    const hasAnyRuns = Boolean(get('SELECT 1 FROM oc_runs WHERE space=? LIMIT 1', actor.space));
    return entities
      .filter(isRealCourseEntity)
      .map((e, idx) => {
        const pub = e.publicSlot ?? {};
        const manifestItems = Array.isArray(e.manifestSlot?.items)
          ? e.manifestSlot.items
          : Array.isArray(pub.items)
            ? pub.items
            : [];
        const visibleCount = manifestItems.filter((it) => it?.visible !== false).length;
        const archived = e.lifecycle === 'deprecated';
        const createdAt = resolveIsoTimestamp(pub.createdAt);
        return {
          id: toContractUuid(e.id),
          name: String(pub.name || pub.title || e.id).trim() || e.id,
          description: pub.description ? String(pub.description) : null,
          archived,
          archivedAt: archived ? createdAt : null,
          order: idx,
          memberCount: memberIds.length,
          itemCount: manifestItems.length,
          visibleItemCount: visibleCount,
          memberIds,
          hasAttempts: hasAnyRuns,
          createdAt,
        };
      });
  }

  function listSharedFiles() {
    return all(
      `SELECT e.id, cp.body AS publicBody
       FROM entities e
       JOIN entity_components cp ON cp.space_id=e.space_id AND cp.id=e.id AND cp.slot='public'
       WHERE e.space_id='shared_library' AND e.lifecycle != 'deprecated'
       ORDER BY e.id`,
    ).map((r) => {
      const pub = safeJsonParse(r.publicBody, {});
      const baseTitle = String(pub?.title || r.id).trim() || r.id;
      const filename = pub?.filename
        ? String(pub.filename)
        : /\.[a-z0-9]+$/i.test(baseTitle)
          ? baseTitle
          : `${baseTitle}.md`;
      return {
        filename,
        kind: pub?.kind === 'unit' ? 'unit' : 'lecture',
        title: baseTitle,
        publisher: normalizeLoginName(pub?.publisher || 'admin', 'admin'),
        questionCount: Number.isInteger(pub?.questionCount) ? pub.questionCount : 0,
        publishedAt: resolveIsoTimestamp(pub?.publishedAt),
        sizeBytes: Number.isInteger(pub?.sizeBytes) ? pub.sizeBytes : Buffer.byteLength(String(pub?.stemMd || ''), 'utf8'),
      };
    });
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
    const unitTitle = resolveEntityOrCohortTitle(db, spaceId, c.entity_id, null, c.entity_id);
    const title = resolveEntityOrCohortTitle(db, spaceId, c.entity_id, c.policy_json, unitTitle);
    const ent = loadSpaceEntities(db, spaceId, { includeDeprecated: true }).find((e) => e.id === c.entity_id);
    const qCount = ent ? countEntityQuestions(ent) : (runs[0] ? (safeJsonParse(runs[0].state, {})?.slots?.length ?? 0) : 0);
    const stats = { notStarted: 0, inProgress: 0, submitted: 0, graded: 0 };
    for (const r of runs) {
      const ph = safeJsonParse(r.state, {})?.phase;
      if (ph === 'RELEASED') stats.graded += 1;
      else if (ph === 'SUBMITTED_FROZEN') stats.submitted += 1;
      else if (ph === 'IN_PROGRESS') stats.inProgress += 1;
      else stats.notStarted += 1;
    }
    return {
      summary: {
        id: toContractUuid(c.cohort_id),
        courseId: null,
        courseName: null,
        title,
        dueAt: c.deadline_ms ? resolveIsoTimestamp(c.deadline_ms) : null,
        answerRelease: pol?.disclosure === 'on_cohort_release' ? 'after_due' : 'on_submit',
        units: [
          {
            id: String(c.entity_id),
            title: unitTitle,
            questionCount: qCount,
            deleted: ent?.lifecycle === 'deprecated',
          },
        ],
        totalQuestionCount: qCount,
        containsDeletedUnit: ent?.lifecycle === 'deprecated',
        locked: runs.length > 0,
        studentCount: runs.length,
        rosterStats: stats,
        deleted: false,
        deletedAt: null,
        createdAt: '2026-01-01T00:00:00.000Z',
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
        const prof = get('SELECT display_name, local_login_name FROM space_member_profiles WHERE principal_id=? AND archived=0 LIMIT 1', r.id);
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
      return { ok: true, data: { files: listSharedFiles() } };
    }
    return null;
  }

  return function handleTeacherReadonlyOp(actor, op, params = {}) {
    if (op.startsWith('admin.')) return handleAdminOp(actor, op, params);
    if (!op.startsWith('teacher.')) return null;
    if (actor.role !== 'teacher' && actor.role !== 'personal') {
      return { ok: false, status: 403, error: 'FORBIDDEN', message: '无权访问教师管理数据' };
    }
    const spSetRow = get('SELECT * FROM space_settings_v22 WHERE space_id=?', actor.space);
    const prefRow = get('SELECT * FROM principal_prefs_v22 WHERE principal_id=?', actor.id);

    switch (op) {
      case 'teacher.contentTree': {
        const entities = loadSpaceEntities(db, actor.space);
        const lectures = entities.filter(isLectureEntity).map((e) => ({
          id: toContractUuid(e.id),
          kind: e.publicSlot?.kind === 'lesson' ? 'lesson' : 'lecture',
          title: String(e.title),
          topic: e.publicSlot?.topic ? String(e.publicSlot.topic) : null,
          updatedAt: resolveIsoTimestamp(e.publicSlot?.updatedAt),
        }));
        const units = entities.filter(isUnitEntity).map((e) => ({
          id: e.id,
          title: String(e.title),
          topic: e.publicSlot?.topic ? String(e.publicSlot.topic) : null,
          updatedAt: resolveIsoTimestamp(e.publicSlot?.updatedAt),
          questions: [],
        }));
        const realCourses = loadCourses(actor);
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
        const meta = safeJsonParse(spSetRow?.course_meta_json, {});
        const metaFolders = Array.isArray(meta?.libraryFolders) ? meta.libraryFolders : [];
        const entFolders = loadSpaceEntities(db, actor.space)
          .filter((e) => String(e.id).startsWith('folder_'))
          .map((e, idx) => ({
            id: toContractUuid(String(e.id).slice('folder_'.length) || e.id),
            name: String(e.title),
            order: idx,
            lectureCount: 0,
            unitCount: 0,
            createdAt: '2026-01-01T00:00:00.000Z',
          }));
        const seen = new Set();
        const folders = [...metaFolders, ...entFolders].filter((f) => {
          if (!f?.id || seen.has(f.id)) return false;
          seen.add(f.id);
          return true;
        });
        return { ok: true, data: { folders } };
      }
      case 'teacher.libraryLectures': {
        const wantDeleted = params?.deleted === true || params?.deleted === '1';
        const entities = loadSpaceEntities(db, actor.space, { includeDeprecated: wantDeleted });
        const lectures = entities
          .filter((e) => isLectureEntity(e) && (wantDeleted ? e.lifecycle === 'deprecated' : e.lifecycle !== 'deprecated'))
          .map((e) => ({
            id: toContractUuid(e.id),
            kind: e.publicSlot?.kind === 'lesson' ? 'lesson' : 'lecture',
            title: String(e.title),
            topic: e.publicSlot?.topic ? String(e.publicSlot.topic) : null,
            folderId: null,
            order: 0,
            deletedAt: e.lifecycle === 'deprecated' ? '2026-01-01T00:00:00.000Z' : null,
            updatedAt: resolveIsoTimestamp(e.publicSlot?.updatedAt),
            courseCount: 0,
          }));
        return { ok: true, data: { lectures } };
      }
      case 'teacher.libraryUnits': {
        const wantDeleted = params?.deleted === true || params?.deleted === '1';
        const entities = loadSpaceEntities(db, actor.space, { includeDeprecated: wantDeleted });
        const units = entities
          .filter((e) => isUnitEntity(e) && (wantDeleted ? e.lifecycle === 'deprecated' : e.lifecycle !== 'deprecated'))
          .map((e) => ({
            id: e.id,
            title: String(e.title),
            topic: e.publicSlot?.topic ? String(e.publicSlot.topic) : null,
            folderId: null,
            lectureId: null,
            lectureTitle: null,
            updatedAt: resolveIsoTimestamp(e.publicSlot?.updatedAt),
            deletedAt: e.lifecycle === 'deprecated' ? '2026-01-01T00:00:00.000Z' : null,
            questionCount: countEntityQuestions(e),
            typeDistribution: {},
            knowledge: [],
            courseCount: 0,
            assignmentCount: 0,
            questions: [],
          }));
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
            kind: ent.publicSlot?.kind === 'lesson' ? 'lesson' : 'lecture',
            title: String(ent.title),
            topic: ent.publicSlot?.topic ? String(ent.publicSlot.topic) : null,
            markdown: String(ent.restrictedSlot?.fullMarkdown ?? ent.publicSlot?.stemMd ?? ent.publicSlot?.markdown ?? '# 讲义'),
            updatedAt: resolveIsoTimestamp(ent.publicSlot?.updatedAt),
          },
        };
      }
      case 'teacher.questionDetail': {
        const targetId = String(params?.id ?? '');
        const ent = loadSpaceEntities(db, actor.space, { includeDeprecated: true }).find((e) => e.id === targetId);
        if (!ent) return { ok: false, status: 404, error: 'NOT_FOUND', message: '题目不存在' };
        const pub = ent.publicSlot ?? {};
        return {
          ok: true,
          data: {
            id: ent.id,
            unitId: String(pub.unitId || ent.id),
            type: pub.kind || pub.type || 'short',
            difficulty: Number.isInteger(pub.difficulty) ? pub.difficulty : 1,
            knowledge: Array.isArray(pub.knowledge) ? pub.knowledge : [],
            stemMd: String(pub.stemMd || ent.title || ''),
            answers: ent.restrictedSlot?.answers ?? null,
            solutionMd: ent.restrictedSlot?.solutionMd ? String(ent.restrictedSlot.solutionMd) : null,
            updatedAt: resolveIsoTimestamp(pub.updatedAt),
          },
        };
      }
      case 'teacher.courses':
        return { ok: true, data: { courses: loadCourses(actor) } };
      case 'teacher.courseDetail': {
        const targetId = fromContractUuid(params?.id);
        const courses = loadCourses(actor);
        const course = courses.find((c) => c.id === toContractUuid(targetId) || c.id === params?.id);
        if (!course) return { ok: false, status: 404, error: 'NOT_FOUND', message: '课程不存在' };
        const roster = loadRoster(actor.space, false);
        return {
          ok: true,
          data: {
            id: course.id,
            name: course.name,
            description: course.description,
            archived: course.archived,
            archivedAt: course.archivedAt,
            order: course.order,
            hasAttempts: course.hasAttempts,
            items: [],
            members: roster.map((s) => ({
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
        return { ok: true, data: { id: course.id, name: course.name, description: course.description, items: [] } };
      }
      case 'teacher.courseProgress': {
        const targetId = fromContractUuid(params?.id);
        return { ok: true, data: { courseId: toContractUuid(targetId), students: [], units: [], cells: [] } };
      }
      case 'teacher.students':
        return { ok: true, data: { students: loadRoster(actor.space, params?.includeArchived === true) } };
      case 'teacher.assignments': {
        const cohorts = all('SELECT cohort_id, entity_id, deadline_ms, policy_json FROM cohort_sessions WHERE space_id=? ORDER BY cohort_id', actor.space);
        const assignments = cohorts.map((c) => buildTeacherAssignmentSummary(actor.space, c).summary);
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
            status: ph === 'RELEASED' ? 'graded' : ph === 'SUBMITTED_FROZEN' ? 'submitted' : ph === 'IN_PROGRESS' ? 'in_progress' : 'not_started',
            attemptId: toContractUuid(r.id),
            addedAt: '2026-01-01T00:00:00.000Z',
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
          const prof = get('SELECT display_name, local_login_name FROM space_member_profiles WHERE space_id=? AND principal_id=?', actor.space, r.student);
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
      case 'teacher.pendingMarks': {
        const marks = loadPendingMarks(actor.space);
        return { ok: true, data: { marks } };
      }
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
              students: roster.map((s) => ({
                studentId: s.id,
                displayName: s.displayName,
                archived: s.archived,
              })),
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
        const roster = loadRoster(actor.space, true);
        const stu = roster.find((s) => s.id === toContractUuid(sid) || s.id === params?.studentId);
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
          'SELECT asset_id, media_key, filename, mime_type, size_bytes, visibility_slot FROM media_public_assets WHERE space_id=? ORDER BY asset_id',
          actor.space,
        );
        return {
          ok: true,
          data: {
            attachments: rows.map((r) => ({
              id: toContractUuid(r.asset_id),
              filename: r.filename,
              mimeType: r.mime_type,
              sizeBytes: r.size_bytes,
              url: `/media_public/${encodeURIComponent(r.media_key)}`,
              createdAt: '2026-01-01T00:00:00.000Z',
            })),
          },
        };
      }
      case 'teacher.sharedFiles':
        return { ok: true, data: { files: listSharedFiles() } };
      case 'teacher.backupSnapshots': {
        const bkpDir = join(dir, 'backups_v22');
        const snapshots = [];
        if (existsSync(bkpDir)) {
          for (const entry of readdirSync(bkpDir)) {
            const mfPath = join(bkpDir, entry, 'manifest.json');
            if (!existsSync(mfPath)) continue;
            const mf = safeJsonParse(readFileSync(mfPath, 'utf8'), null);
            if (!mf?.backupId) continue;
            snapshots.push({
              id: mf.backupId,
              label: String(mf.label || ''),
              createdAt: new Date().toISOString(),
              sizeBytes: 0,
            });
          }
        }
        return { ok: true, data: { snapshots } };
      }
      case 'teacher.apiToken': {
        const row = get("SELECT cred_id FROM principal_credentials WHERE principal_id=? AND space_id=? AND kind='mcp_api_token' LIMIT 1", actor.id, actor.space);
        const profile = buildActorProfile(db, actor);
        return {
          ok: true,
          data: {
            exists: Boolean(row),
            maskedToken: row ? `oc_${String(row.cred_id).slice(-8)}••••` : null,
            loginName: profile.loginName,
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
        const category = op === 'teacher.studentReports' ? 'learning_report' : null;
        if (category) {
          const rows = all('SELECT record_id, principal_id, body_json, created_at FROM cognitive_records_v22 WHERE space_id=? AND category=? ORDER BY record_id', actor.space, category);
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
            text: String(e.publicSlot?.content ?? e.publicSlot?.stemMd ?? e.title ?? ''),
            media: null,
            tags: Array.isArray(e.publicSlot?.tags) ? e.publicSlot.tags : [],
            recordedAt: resolveIsoTimestamp(e.publicSlot?.createdAt),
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
