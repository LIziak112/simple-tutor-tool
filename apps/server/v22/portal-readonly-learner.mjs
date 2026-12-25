import { ALL_ENABLED_CAPABILITIES } from '@tutor/contract';
import {
  countEntityQuestions,
  createContractUuidMapper,
  isLectureEntity,
  isRealCourseEntity,
  loadSpaceEntities,
  readSpaceMeta,
  resolveEntityOrCohortTitle,
  resolveIsoTimestamp,
  safeJsonParse,
} from './portal-readonly-util.mjs';

export function createLearnerReadonlyQueryHandler({
  db,
  projections,
  uuidMapper,
  learnerWriter,
  memosWriter,
  aiWriter,
}) {
  const { toContractUuid, fromContractUuid } = uuidMapper ?? createContractUuidMapper(db);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);

  function projectStudentCourses(actor, asStudent) {
    const entities = loadSpaceEntities(db, actor.space);
    return entities
      .filter((e) => {
        if (!isRealCourseEntity(e)) return false;
        if (actor.role === 'personal') return true;
        const members = e.restrictedSlot?.memberIds;
        return !Array.isArray(members) || members.includes(actor.id);
      })
      .map((e) => {
        const pub = e.publicSlot ?? {};
        const rest = e.restrictedSlot ?? {};
        const manifestItems = Array.isArray(e.manifestSlot?.items)
          ? e.manifestSlot.items
          : Array.isArray(pub.items)
            ? pub.items
            : [];
        let catalog = null;
        try {
          catalog = projections.projectCourseCatalog(asStudent, e.id, Date.now());
        } catch {
          catalog = null;
        }
        return {
          id: toContractUuid(e.id),
          name: String(rest.name || rest.title || pub.name || pub.title || e.id).trim() || e.id,
          description: (rest.description ?? pub.description) ? String(rest.description ?? pub.description) : null,
          visibleLectureCount:
            manifestItems.filter((it) => (it?.kind ?? it?.itemType) === 'lecture' && it?.visible !== false).length ||
            (catalog?.entries?.filter((x) => x.kind === 'lecture').length ?? 0),
          visibleUnitCount:
            manifestItems.filter((it) => (it?.kind ?? it?.itemType) === 'unit' && it?.visible !== false).length ||
            (catalog?.entries?.filter((x) => x.kind === 'unit').length ?? 0),
          completedUnitCount: 0,
        };
      });
  }

  return function handleLearnerReadonlyOp(actor, op, params = {}) {
    if (!op.startsWith('student.') && !op.startsWith('common.')) return null;
    const asStudent = actor.role === 'personal' ? { ...actor, role: 'student' } : actor;
    const prefRow = get('SELECT * FROM principal_prefs_v22 WHERE principal_id=?', actor.id);

    switch (op) {
      case 'common.inkProfiles':
        return { ok: true, data: { profiles: memosWriter ? memosWriter.readInkProfiles(actor) : safeJsonParse(prefRow?.ink_profiles_json, []) } };
      case 'common.devices':
        return { ok: true, data: { devices: safeJsonParse(prefRow?.registered_devices_json, []), unassignedSessionCount: 0, currentDeviceId: null } };
      case 'common.resolveLearningContext':
        return { ok: true, data: { contexts: [] } };
      case 'student.courses':
        return { ok: true, data: { courses: projectStudentCourses(actor, asStudent) } };
      case 'student.courseDetail': {
        const targetId = fromContractUuid(params?.id);
        const entities = loadSpaceEntities(db, actor.space);
        const entitiesById = new Map(entities.map((e) => [e.id, e]));
        const course = projectStudentCourses(actor, asStudent).find(
          (c) => c.id === toContractUuid(targetId) || c.id === params?.id,
        );
        if (!course) return { ok: false, status: 404, error: 'NOT_FOUND', message: '课程不存在' };
        const crsEnt = entitiesById.get(fromContractUuid(course.id));
        const items = (crsEnt?.manifestSlot?.items ?? [])
          .filter((it) => it.visible !== false && (!it.publishAtMs || it.publishAtMs <= Date.now()))
          .map((it, idx) => {
            const kind = it.itemType === 'section' || it.kind === 'section' ? 'section' : (it.itemType === 'unit' || it.kind === 'unit' ? 'unit' : 'lecture');
            const refEnt = it.entityId ? entitiesById.get(it.entityId) : null;
            return {
              id: toContractUuid(it.id),
              parentId: it.parentId ? toContractUuid(it.parentId) : null,
              kind,
              refId: kind === 'section' ? null : (kind === 'unit' ? String(it.entityId || '') : toContractUuid(it.entityId || '')),
              title: String(kind === 'section' ? (it.title || '分节') : (refEnt?.title || it.title || '内容')),
              order: Number.isInteger(it.order) ? it.order : idx,
            };
          });
        return { ok: true, data: { id: course.id, name: course.name, description: course.description, items } };
      }
      case 'student.courseAttachments': {
        const spaceMeta = readSpaceMeta(db, actor.space);
        const targetCourseUuid = params?.courseId ? String(params.courseId) : null;
        const targetCourseRaw = targetCourseUuid ? fromContractUuid(targetCourseUuid) : null;
        const rows = all(
          "SELECT asset_id, filename, size_bytes, entity_id FROM media_public_assets WHERE space_id=? AND visibility_slot='public' ORDER BY asset_id DESC",
          actor.space,
        ).filter((r) => !String(r.asset_id).includes(':media:'));
        const attachments = rows
          .filter((r) => {
            if (!targetCourseUuid) return true;
            const am = spaceMeta?.attachmentsMeta?.[r.asset_id] ?? {};
            return am.courseId === targetCourseUuid || r.entity_id === targetCourseRaw;
          })
          .map((r) => {
            const am = spaceMeta?.attachmentsMeta?.[r.asset_id] ?? {};
            const ext = (String(r.filename).split('.').pop() || '').toLowerCase();
            const format = ['pdf', 'docx', 'txt', 'md'].includes(ext) ? ext : (am.format || 'pdf');
            return {
              id: toContractUuid(r.asset_id),
              fileName: String(r.filename || 'document.pdf').slice(0, 200),
              format,
              bytes: Math.max(1, Number(r.size_bytes) || 1),
              pageCount: null,
              createdAt: resolveIsoTimestamp(am.createdAt),
            };
          });
        return { ok: true, data: { attachments } };
      }
      case 'student.lectures': {
        const entities = loadSpaceEntities(db, actor.space);
        const lectures = entities
          .filter(isLectureEntity)
          .map((e) => ({
            id: toContractUuid(e.id),
            kind: (e.restrictedSlot?.kind ?? e.publicSlot?.kind) === 'lesson' ? 'lesson' : 'lecture',
            title: String(e.title),
            topic: (e.restrictedSlot?.topic ?? e.publicSlot?.topic) ? String(e.restrictedSlot?.topic ?? e.publicSlot?.topic) : null,
            updatedAt: resolveIsoTimestamp(e.restrictedSlot?.updatedAt ?? e.publicSlot?.updatedAt),
          }));
        return { ok: true, data: { lectures, courses: [] } };
      }
      case 'student.lectureDetail': {
        const targetId = fromContractUuid(params?.id);
        const ent = loadSpaceEntities(db, actor.space).find((e) => e.id === targetId);
        if (!ent) return { ok: false, status: 404, error: 'NOT_FOUND', message: '讲义不存在' };
        const isLesson = (ent.restrictedSlot?.kind ?? ent.publicSlot?.kind) === 'lesson';
        const caps = aiWriter ? aiWriter.readCapabilityProfile(actor.space).enabledCapabilities : [...ALL_ENABLED_CAPABILITIES];
        return {
          ok: true,
          data: {
            id: toContractUuid(ent.id),
            title: String(ent.title),
            kind: isLesson ? 'lesson' : 'lecture',
            markdown: isLesson ? null : (String(ent.publicSlot?.stemMd ?? ent.title ?? '') || '# 讲义'),
            updatedAt: resolveIsoTimestamp(ent.restrictedSlot?.updatedAt ?? ent.publicSlot?.updatedAt),
            courseId: toContractUuid(params?.courseId || actor.space),
            courseName: '我的课程',
            companionUnits: [],
            enabledCapabilities: caps,
          },
        };
      }
      case 'student.lessonLanding': {
        const courseId = toContractUuid(params?.courseId || actor.space);
        const unitId = String(params?.unitId || '');
        const ent = loadSpaceEntities(db, actor.space).find((e) => e.id === unitId);
        if (!ent) return { ok: false, status: 404, error: 'NOT_FOUND', message: '练习单元不存在' };
        return {
          ok: true,
          data: {
            courseId,
            courseName: '我的课程',
            unitId: ent.id,
            title: String(ent.title),
            topic: (ent.restrictedSlot?.topic ?? ent.publicSlot?.topic) ? String(ent.restrictedSlot?.topic ?? ent.publicSlot?.topic) : null,
            questionCount: countEntityQuestions(ent),
            typeDistribution: {},
            practiceRecommendation: null,
            attempts: [],
            summary: null,
          },
        };
      }
      case 'student.assignments': {
        const rows = all(
          `SELECT r.id, r.cohort_id, r.target, r.state, c.deadline_ms, c.entity_id, c.policy_json
           FROM oc_runs r
           LEFT JOIN cohort_sessions c ON c.cohort_id = r.cohort_id AND c.space_id = r.space
           WHERE r.space=? AND r.student=?
           ORDER BY r.id`,
          actor.space,
          actor.id,
        );
        const assignments = rows
          .filter((r) => !safeJsonParse(r.policy_json, {})?.deletedAt)
          .map((r) => {
            const st = safeJsonParse(r.state, { phase: 'NOT_STARTED', slots: [] });
            const target = safeJsonParse(r.target, []);
            const pol = safeJsonParse(r.policy_json, {});
            const released = st.phase === 'RELEASED';
            const status = released ? 'graded' : st.phase === 'SUBMITTED_FROZEN' ? 'submitted' : st.phase === 'IN_PROGRESS' ? 'in_progress' : 'not_started';
            const unitIds = Array.isArray(pol?.unitIds) && pol.unitIds.length > 0 ? pol.unitIds : [String(r.entity_id || target[2] || r.id)];
            const units = unitIds.map((uid) => ({
              id: String(uid),
              title: resolveEntityOrCohortTitle(db, actor.space, uid, null, String(uid)),
            }));
            const title = resolveEntityOrCohortTitle(db, actor.space, r.entity_id || unitIds[0], r.policy_json, units[0]?.title || '练习作业');
            return {
              id: toContractUuid(r.cohort_id || r.id),
              title,
              units,
              unitCount: units.length,
              questionCount: st.slots.length,
              dueAt: r.deadline_ms ? resolveIsoTimestamp(r.deadline_ms) : null,
              createdAt: resolveIsoTimestamp(pol?.createdAt),
              status,
            };
          });
        return { ok: true, data: { assignments } };
      }
      case 'student.records':
        return { ok: true, data: learnerWriter.buildStudentRecords(asStudent, params) };
      case 'student.wrongQuestions':
        return { ok: true, data: { questions: learnerWriter.buildStudentWrongQuestions(asStudent, params) } };
      case 'student.attemptContext': {
        const recs = learnerWriter.buildStudentRecords(asStudent).records;
        const hit = recs.find((r) => r.attemptId === params?.attemptId || r.runId === params?.attemptId);
        if (!hit) return { ok: false, status: 404, error: 'NOT_FOUND', message: '作答记录不存在' };
        return { ok: true, data: hit };
      }
      case 'student.notebook':
        return { ok: true, data: learnerWriter.buildStudentNotebook(actor, params?.id ?? params?.questionId) };
      case 'student.memos':
        return { ok: true, data: memosWriter.listMemos(actor, params) };
      case 'student.memoTags':
        return { ok: true, data: memosWriter.listMemoTags(actor) };
      case 'student.memoShareState':
        return memosWriter.getMemoShareState(actor, params?.memoId);
      case 'student.memoSourceTarget':
        return { ok: true, data: { kind: 'unavailable' } };
      case 'student.memoSourceQuestion':
        return { ok: true, data: { kind: 'unavailable' } };
      case 'student.reports': {
        const rows = all(
          "SELECT record_id, body_json, created_at FROM cognitive_records_v22 WHERE space_id=? AND principal_id=? AND category='learning_report' ORDER BY record_id DESC",
          actor.space,
          actor.id,
        );
        return {
          ok: true,
          data: {
            reports: rows.map((r) => ({
              id: toContractUuid(r.record_id),
              studentId: toContractUuid(actor.id),
              title: String(safeJsonParse(r.body_json, {})?.title || '学习报告'),
              source: 'mcp',
              createdAt: resolveIsoTimestamp(r.created_at),
            })),
          },
        };
      }
      case 'student.reportDetail': {
        const targetId = fromContractUuid(params?.id);
        const row = get(
          "SELECT record_id, body_json, created_at FROM cognitive_records_v22 WHERE space_id=? AND principal_id=? AND record_id=? AND category='learning_report'",
          actor.space,
          actor.id,
          targetId,
        );
        if (!row) return { ok: false, status: 404, error: 'NOT_FOUND', message: '报告不存在' };
        const body = safeJsonParse(row.body_json, {});
        return {
          ok: true,
          data: {
            id: toContractUuid(row.record_id),
            studentId: toContractUuid(actor.id),
            title: String(body?.title || '学习报告'),
            source: 'mcp',
            markdown: String(body?.markdown || body?.content || '# 学习报告'),
            createdAt: resolveIsoTimestamp(row.created_at),
          },
        };
      }
      case 'student.aiConnections':
        return { ok: true, data: aiWriter.listAiConnections(actor) };
      case 'student.aiStatus':
        return { ok: true, data: aiWriter.getStudentAiStatus(actor, params) };
      case 'student.aiQueueSummary':
        return { ok: true, data: aiWriter.getQueueSummary(actor) };
      case 'student.aiTasks': {
        let tasks = aiWriter.loadAllStudentAiTasks(actor).map(aiWriter.toPublicAiTask);
        if (params?.archived === 'exclude') tasks = tasks.filter((t) => !t.archivedAt);
        if (params?.archived === 'only') tasks = tasks.filter((t) => Boolean(t.archivedAt));
        if (params?.attemptId) tasks = tasks.filter((t) => t.attemptId === params.attemptId);
        if (params?.questionId) tasks = tasks.filter((t) => t.questionId === params.questionId);
        return { ok: true, data: { tasks, nextCursor: null } };
      }
      case 'student.aiTaskDetail': {
        const tid = params?.id;
        const hit = aiWriter.loadAllStudentAiTasks(actor).find((e) => e.row.record_id === fromContractUuid(tid) || toContractUuid(e.row.record_id) === tid);
        if (!hit) return { ok: false, status: 404, error: 'NOT_FOUND', message: '任务不存在' };
        return { ok: true, data: { task: aiWriter.toPublicAiTask(hit), messages: hit.body.messages ?? [], facts: hit.body.facts ?? [] } };
      }
      case 'student.aiAttemptReviews': {
        let tasks = aiWriter.loadAttemptReviews(actor).map(aiWriter.toPublicAttemptReview);
        if (params?.archived === 'exclude') tasks = tasks.filter((t) => !t.archivedAt);
        if (params?.archived === 'only') tasks = tasks.filter((t) => Boolean(t.archivedAt));
        if (params?.attemptId) tasks = tasks.filter((t) => t.attemptId === params.attemptId);
        return { ok: true, data: { tasks, nextCursor: null } };
      }
      case 'student.aiAttemptReviewDetail': {
        const rid = params?.id;
        const hit = aiWriter.loadAttemptReviews(actor).find((e) => e.row.record_id === fromContractUuid(rid) || toContractUuid(e.row.record_id) === rid);
        if (!hit) return { ok: false, status: 404, error: 'NOT_FOUND', message: '复盘记录不存在' };
        return { ok: true, data: { task: aiWriter.toPublicAttemptReview(hit), result: hit.body.result ?? null, questionIds: hit.body.questionIds ?? ['q_1'] } };
      }
      case 'student.aiAttemptReviewPreview':
        return { ok: true, data: aiWriter.previewAttemptReview(actor, params?.attemptId || params?.id || toContractUuid(actor.id)) };
      default:
        return null;
    }
  };
}
