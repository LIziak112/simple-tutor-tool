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

export function createLearnerReadonlyQueryHandler({ db, projections, uuidMapper }) {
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

  function loadStudentRecords(actor) {
    const rows = all(
      `SELECT r.id, r.cohort_id, r.target, r.state, c.entity_id, c.policy_json
       FROM oc_runs r
       LEFT JOIN cohort_sessions c ON c.cohort_id = r.cohort_id AND c.space_id = r.space
       WHERE r.space=? AND r.student=?
       ORDER BY r.id`,
      actor.space,
      actor.id,
    );
    return rows.map((r) => {
      const st = safeJsonParse(r.state, { phase: 'NOT_STARTED', slots: [] });
      const target = safeJsonParse(r.target, []);
      const released = st.phase === 'RELEASED';
      const status = released ? 'graded' : st.phase === 'SUBMITTED_FROZEN' ? 'submitted' : 'draft';
      const earnedBp = released
        ? st.slots.reduce((sum, s) => sum + (Number.isInteger(s.bp) ? s.bp : 0), 0)
        : 0;
      const score = released && st.slots.length > 0 ? Math.round(earnedBp / (st.slots.length * 100)) : null;
      const pendingCount = released ? 0 : status === 'draft' ? 0 : null;
      const pendingSelfReviewCount = released ? 0 : null;
      const entTitle = resolveEntityOrCohortTitle(db, actor.space, r.entity_id || target[2], r.policy_json, r.id);
      return {
        attemptId: toContractUuid(r.id),
        runId: r.id,
        sourceType: 'assignment',
        courseId: null,
        courseName: null,
        assignmentId: toContractUuid(r.cohort_id || r.id),
        assignmentTitle: entTitle,
        unitId: null,
        unitTitle: null,
        attemptNo: 1,
        status,
        score,
        pendingCount,
        pendingSelfReviewCount,
        answersReleased: status === 'draft' ? true : released,
        startedAt: '2026-01-01T00:00:00.000Z',
        submittedAt: status === 'draft' ? null : '2026-01-01T00:00:00.000Z',
      };
    });
  }

  function loadStudentWrongQuestions(actor, asStudent) {
    let gaps = [];
    try {
      gaps = projections.readMistakeGaps(asStudent, { includeCleared: true })?.gaps ?? [];
    } catch {
      gaps = [];
    }
    const entities = loadSpaceEntities(db, actor.space);
    const entById = new Map(entities.map((e) => [e.id, e]));
    return gaps.map((g, idx) => {
      const ent = entById.get(g.targetKey) ?? null;
      const pub = ent?.publicSlot ?? {};
      const rest = ent?.restrictedSlot ?? {};
      const stem = String(pub.stemMd || pub.title || g.targetKey || '错题记录');
      const asgId = toContractUuid(`gap_asg_${g.targetKey || idx}`);
      return {
        questionId: String(g.targetKey || `q_${idx}`),
        sourceType: 'assignment',
        courseId: null,
        courseName: null,
        assignmentId: asgId,
        assignmentTitle: String(pub.title || g.targetKey || '练习'),
        unitId: null,
        unitTitle: null,
        attemptNo: 1,
        type: 'short',
        difficulty: Number.isInteger(rest.difficulty ?? pub.difficulty) ? (rest.difficulty ?? pub.difficulty) : 1,
        knowledge: Array.isArray(rest.knowledge ?? pub.knowledge) ? (rest.knowledge ?? pub.knowledge) : [],
        stemMd: stem,
        answers: null,
        solutionMd: null,
        answerText: null,
        firstCorrect: false,
        resolved: Boolean(g.cleared),
        firstAt: '2026-01-01T00:00:00.000Z',
        lastAt: '2026-01-01T00:00:00.000Z',
        wrongCount: Number.isInteger(g.wrongCount) ? g.wrongCount : 1,
        correctCount: Number.isInteger(g.correctCount) ? g.correctCount : 0,
        pendingCount: 0,
        originUnitId: null,
        originUnitTitle: null,
        rounds: [],
      };
    });
  }

  return function handleLearnerReadonlyOp(actor, op, params = {}) {
    if (!op.startsWith('student.') && !op.startsWith('common.')) return null;
    const asStudent = actor.role === 'personal' ? { ...actor, role: 'student' } : actor;
    const prefRow = get('SELECT * FROM principal_prefs_v22 WHERE principal_id=?', actor.id);

    switch (op) {
      case 'common.inkProfiles':
        return { ok: true, data: { profiles: safeJsonParse(prefRow?.ink_profiles_json, []) } };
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
            enabledCapabilities: {},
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
      case 'student.records': {
        const records = loadStudentRecords(actor);
        return { ok: true, data: { records, total: records.length } };
      }
      case 'student.wrongQuestions':
        return { ok: true, data: { questions: loadStudentWrongQuestions(actor, asStudent) } };
      case 'student.attemptContext':
        return { ok: true, data: { attempts: [] } };
      case 'student.notebook':
        return { ok: true, data: { notes: [], total: 0 } };
      case 'student.memos': {
        const personalSpace = String(actor.space).startsWith('personal_') ? actor.space : `personal_${actor.id}`;
        const entities = loadSpaceEntities(db, personalSpace);
        const memos = entities
          .filter((e) => e.type === 'memo')
          .map((e, idx) => {
            const rest = e.restrictedSlot ?? {};
            const pub = e.publicSlot ?? {};
            const ts = resolveIsoTimestamp(rest.createdAt ?? pub.createdAt);
            const rawTags = Array.isArray(rest.tags ?? pub.tags) ? (rest.tags ?? pub.tags) : [];
            return {
              id: toContractUuid(e.id),
              seq: idx + 1,
              kind: 'text',
              text: String(rest.content ?? pub.content ?? pub.stemMd ?? e.title ?? ''),
              media: null,
              anchor: { kind: 'none' },
              tags: rawTags.map((t) => String(t).trim()).filter(Boolean).slice(0, 5),
              source: 'web',
              device: 'desktop',
              createdAt: ts,
              recordedAt: resolveIsoTimestamp(rest.recordedAt ?? pub.recordedAt ?? ts, ts),
            };
          });
        return { ok: true, data: { memos, nextCursor: null } };
      }
      case 'student.memoTags':
        return { ok: true, data: { tags: [] } };
      case 'student.memoShareState':
        return { ok: true, data: { shared: false, shareId: null } };
      case 'student.memoSourceTarget':
        return { ok: true, data: { kind: 'unavailable' } };
      case 'student.memoSourceQuestion':
        return { ok: true, data: null };
      case 'student.reports': {
        const rows = all(
          "SELECT record_id, body_json, created_at FROM cognitive_records_v22 WHERE space_id=? AND principal_id=? AND category='learning_report' ORDER BY record_id",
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
      case 'student.aiConnections': {
        const rows = all(
          'SELECT conn_id, label, base_url, model_name, updated_at FROM ai_connections_v22 WHERE principal_id=? AND space_id=? ORDER BY conn_id',
          actor.id,
          actor.space,
        );
        const connections = rows.map((r, idx) => {
          const ts = resolveIsoTimestamp(r.updated_at);
          const isMcp = String(r.base_url || '').startsWith('channel://mcp') || r.model_name === 'mcp';
          if (isMcp) {
            return {
              id: toContractUuid(r.conn_id),
              channel: 'mcp',
              tokenFingerprint: String(r.conn_id).slice(0, 8).padEnd(8, '0'),
              isDefault: idx === 0,
              verifyStatus: 'verified',
              verifiedAt: ts,
              createdAt: ts,
              updatedAt: ts,
            };
          }
          return {
            id: toContractUuid(r.conn_id),
            channel: 'inapp',
            baseUrl: /^https?:\/\//i.test(String(r.base_url || '')) ? r.base_url : 'https://api.example.com/v1',
            model: String(r.model_name || 'gpt-4o-mini'),
            keyFingerprint: String(r.conn_id).slice(0, 8).padEnd(8, '0'),
            imageCapability: 'unknown',
            isDefault: idx === 0,
            verifyStatus: 'unverified',
            verifiedAt: null,
            createdAt: ts,
            updatedAt: ts,
          };
        });
        return { ok: true, data: { connections } };
      }
      case 'student.aiStatus':
        return {
          ok: true,
          data: {
            resolution: { effectiveMode: 'disabled', reason: 'teacher_disabled' },
            completed: false,
            channelDefault: null,
            connectionReady: false,
            firstUseRequired: false,
            taskSummary: { pendingCount: 0, processingCount: 0, completedCount: 0 },
          },
        };
      case 'student.aiQueueSummary':
        return { ok: true, data: { pendingCount: 0, processingCount: 0, unreadReplyCount: 0 } };
      case 'student.aiTasks':
        return { ok: true, data: { tasks: [], nextCursor: null } };
      case 'student.aiTaskDetail':
        return { ok: false, status: 404, error: 'NOT_FOUND', message: '任务不存在' };
      case 'student.aiAttemptReviews':
        return { ok: true, data: { reviews: [] } };
      case 'student.aiAttemptReviewDetail':
      case 'student.aiAttemptReviewPreview':
        return { ok: false, status: 404, error: 'NOT_FOUND', message: '复盘记录不存在' };
      default:
        return null;
    }
  };
}
