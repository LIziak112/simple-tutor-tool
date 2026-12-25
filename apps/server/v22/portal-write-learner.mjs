import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { lock, save } from '../../../packages/ownclass-l1/assets.mjs';
import {
  countEntityQuestions,
  isRealCourseEntity,
  loadSpaceEntities,
  resolveEntityOrCohortTitle,
  resolveIsoTimestamp,
  safeJsonParse,
  sanitizePublicText,
} from './portal-readonly-util.mjs';
import { createLearnerProjectionEngine } from './portal-learner-projections.mjs';
import { parseSlotIndex } from './portal-kernel-projection.mjs';

const submitRequest = z.strictObject({
  runId: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/).optional(),
});

function distributeEqualWeights(count) {
  const n = Math.max(1, count);
  const base = Math.floor(10000 / n);
  const rem = 10000 - base * n;
  return Array.from({ length: n }, (_, idx) => (idx < rem ? base + 1 : base));
}

function slotKindForQuestion(q) {
  return ['choice', 'multi', 'judge'].includes(String(q?.type ?? '')) && q?.answers !== undefined && q?.answers !== null
    ? 'auto'
    : 'manual';
}

export function createLearnerWriteHandler({ db, stores, core, projections, uuidMapper, kernelGateway }) {
  const { toContractUuid, fromContractUuid } = uuidMapper;
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const lp = createLearnerProjectionEngine({ db, uuidMapper, kernelGateway });
  const {
    describeRunOrigin,
    inspectSlotState,
    resolveRunTimestamps,
    readRunMetaJson,
    writeRunMetaJson,
    buildTeacherAttemptDetail,
    buildPendingMarks,
    buildStudentContext,
    buildStudentRecords,
    buildStudentWrongQuestions,
    buildStudentNotebook,
  } = lp;

  function latestRun(actor, cohortId, directRunId = null) {
    const hit = get(
      `SELECT r.id FROM oc_runs r LEFT JOIN run_order o ON o.rid=r.id
       WHERE r.space=? AND r.student=? AND (r.cohort_id=? OR r.id=?)
       ORDER BY o.seq DESC, r.id DESC LIMIT 1`,
      actor.space, actor.id, cohortId, directRunId,
    );
    return hit ? kernelGateway.resolveRunRow(actor.space, hit.id) : null;
  }

  function matchesPractice(policy, source) {
    return policy?.sourceType === source.sourceType
      && fromContractUuid(policy.courseId) === fromContractUuid(source.courseId)
      && fromContractUuid(policy.lectureId) === fromContractUuid(source.lectureId)
      && Array.isArray(policy.unitIds) && policy.unitIds.length === 1 && policy.unitIds[0] === source.unitId;
  }

  function practiceCohortKey(space, source) {
    const course = fromContractUuid(source.courseId);
    const lecture = fromContractUuid(source.lectureId);
    const key = source.sourceType === 'course'
      ? `prac_crs_${course}_${source.unitId}`
      : `prac_les_${lecture}_${source.unitId || 'main'}`;
    const previous = get('SELECT CASE WHEN space_id=? THEN policy_json END AS policy FROM cohort_sessions WHERE cohort_id=?', space, key);
    if (!previous || matchesPractice(safeJsonParse(previous.policy), source)) return key;
    // 旧讲义键不含课程。保留已发卷的归属，其他课程另用独立的键。
    const identity = JSON.stringify([space, source.sourceType, course, lecture, source.unitId]);
    return 'prac_ctx_' + createHash('sha256').update(identity).digest('hex');
  }

  function resolveSubmission(actor, source, runId) {
    if (!['student', 'personal'].includes(actor.role) || (runId !== undefined && typeof runId !== 'string')) return null;
    const assignment = source.sourceType === 'assignment';
    const cohortId = assignment ? source.assignmentId : practiceCohortKey(actor.space, source);
    const row = runId === undefined
      ? latestRun(actor, cohortId, assignment ? cohortId : null)
      : kernelGateway.resolveRunRow(actor.space, runId);
    if (!row || row.student !== actor.id) return null;
    const policy = safeJsonParse(row.cohort_policy_json);
    if (assignment) {
      if (row.cohort_id !== cohortId && row.id !== cohortId) return null;
      if (row.cohort_id && (!policy || (policy.sourceType ?? 'assignment') !== 'assignment')) return null;
      return row;
    }
    if (row.cohort_id !== cohortId || !matchesPractice(policy, source)) return null;
    const lineage = get('SELECT parent_entity_id FROM run_lineage WHERE run_id=? AND space_id=? AND principal_id=?',
      row.id, actor.space, actor.id);
    return lineage?.parent_entity_id === source.unitId ? row : null;
  }

  function sealStudentRun(actor, runRow) {
    const asStudent = { space: actor.space, id: actor.id, role: 'student' };
    const stBefore = safeJsonParse(runRow.state, { phase: 'NOT_STARTED', slots: [] });
    const nowIso = new Date().toISOString();
    if (!['SUBMITTED_FROZEN', 'RELEASED'].includes(stBefore.phase)) {
      core.atomically(() => {
        if (stBefore.phase === 'NOT_STARTED') {
          core.write(asStudent, runRow.id, `begin:${runRow.id}`, { type: 'begin' });
        }
        core.write(asStudent, runRow.id, `seal:${runRow.id}`, { type: 'seal' });
        writeRunMetaJson(runRow.id, { submittedAt: nowIso });

        const pol = safeJsonParse(runRow.cohort_policy_json, {});
        if (pol.disclosure !== 'on_cohort_release' || runRow.cohort_released === 1) {
          core.write(
            { space: actor.space, id: 'system_publisher', role: 'teacher' },
            runRow.id,
            `pub:${runRow.id}`,
            { type: 'publish' },
          );
        }
      });
    }
    return kernelGateway.resolveRunRow(actor.space, runRow.id);
  }

  function buildAttemptPayload(actor, runRow) {
    const st = safeJsonParse(runRow.state, { phase: 'NOT_STARTED', slots: [] });
    const pol = safeJsonParse(runRow.cohort_policy_json, {});
    const ledgers = kernelGateway.readLedgerMeta(runRow.id, st.slots.length);
    const { submittedAt } = resolveRunTimestamps(runRow, ledgers);
    const sealed = ['SUBMITTED_FROZEN', 'RELEASED'].includes(st.phase);
    const lineage = get('SELECT attempt_ordinal FROM run_lineage WHERE run_id=?', runRow.id);
    const built = kernelGateway.buildRunSpecAndView(actor, runRow, 'student');
    const runMeta = safeJsonParse(readRunMetaJson(runRow.id), {});
    const allowPerQ = Boolean(pol.allowPerQuestionFeedback || pol.isLesson);
    return {
      attemptId: toContractUuid(runRow.id),
      runId: runRow.id,
      attemptNo: Number.isInteger(lineage?.attempt_ordinal) ? lineage.attempt_ordinal : 1,
      submittedAt: sealed ? submittedAt : null,
      feedbackMode: runMeta.feedbackMode || (allowPerQ ? 'per_question' : 'after_attempt'),
      allowPerQuestionFeedback: allowPerQ,
      allowedActions: {
        submit: built.canSeal,
        redo: sealed && pol.allowRedo !== false,
      },
      view: built.view,
    };
  }

  function ensurePracticeRun(actor, { sourceType, courseId = null, unitId, lectureId = null, forceNew = false, feedbackMode = 'after_attempt', questionIds = null }) {
    const entities = loadSpaceEntities(db, actor.space, { includeDeprecated: true });
    const entById = new Map(entities.map((e) => [e.id, e]));
    const source = { sourceType, courseId, unitId, lectureId };
    const cohortKey = sourceType === 'wrong'
      ? `prac_wrong_${randomUUID().slice(0, 12)}`
      : practiceCohortKey(actor.space, source);

    if (!forceNew && sourceType !== 'wrong') {
      const latest = latestRun(actor, cohortKey);
      if (latest) {
        const st = safeJsonParse(latest.state, {});
        if (st.phase === 'IN_PROGRESS' || st.phase === 'NOT_STARTED' || sourceType === 'lesson') {
          return kernelGateway.ensureRunStarted(latest);
        }
      }
    }

    const qEnts = [];
    if (Array.isArray(questionIds) && questionIds.length > 0) {
      for (const qid of questionIds) {
        const hit = entById.get(qid) ?? entities.find((e) => e.id === qid || e.restrictedSlot?.questionLocalId === qid || e.restrictedSlot?.id === qid);
        if (hit) qEnts.push(hit);
      }
    } else if (unitId) {
      const uEnt = entById.get(unitId);
      for (const it of uEnt?.manifestSlot?.items ?? []) {
        const qe = entById.get(it.entityId);
        if (qe && qe.lifecycle !== 'deprecated') qEnts.push(qe);
      }
      if (qEnts.length === 0 && uEnt) qEnts.push(uEnt);
    }

    const title = unitId ? String(entById.get(unitId)?.title || unitId) : '错题专项重练';
    const questions = qEnts.length > 0
      ? qEnts.map((qe) => ({ id: qe.restrictedSlot?.questionLocalId ?? qe.id, unitId: unitId || 'wrong', ...(qe.restrictedSlot ?? qe.publicSlot) }))
      : [{ id: `q_${randomUUID().slice(0, 8)}`, unitId: unitId || 'wrong', type: 'solve', stemMd: sanitizePublicText(title, '练习题'), difficulty: 1, knowledge: [] }];
    const kinds = questions.map(slotKindForQuestion);
    const weights = distributeEqualWeights(questions.length);
    const runId = `run_p_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const lockId = `lock_${runId}`;
    const paperId = `paper_${runId}`;
    const nowIso = new Date().toISOString();

    core.atomically(() => {
      save(db, actor.space, paperId, {
        type: 'lecture',
        title: sanitizePublicText(title, '练习'),
        stemMd: sanitizePublicText(title, '练习'),
        questions,
        unitIds: unitId ? [unitId] : [],
      });
      lock(db, actor.space, paperId, actor.space, lockId, weights, stores);
      const hasCohort = get('SELECT 1 FROM cohort_sessions WHERE space_id=? AND cohort_id=?', actor.space, cohortKey);
      const policy = {
        sourceType,
        title,
        courseId,
        unitIds: unitId ? [unitId] : [],
        lectureId,
        disclosure: 'immediate_after_seal',
        allowPerQuestionFeedback: true,
        isLesson: sourceType === 'lesson',
        allowRedo: true,
        createdAt: nowIso,
      };
      if (!hasCohort) {
        core.createCohort({ space: actor.space, id: 'system_practice', role: 'teacher' }, cohortKey, lockId, paperId, policy, null);
      } else {
        run('UPDATE cohort_sessions SET lock_id=?, entity_id=?, policy_json=? WHERE space_id=? AND cohort_id=?', lockId, paperId, JSON.stringify(policy), actor.space, cohortKey);
      }
      const prevOrd = get('SELECT COUNT(*) AS c FROM oc_runs WHERE space=? AND student=? AND cohort_id=?', actor.space, actor.id, cohortKey)?.c ?? 0;
      const originEntityIds = qEnts.map(qe => (
        !qe.restrictedSlot || qe.restrictedSlot.questions?.length || qe.manifestSlot?.items?.length ? null : qe.id
      ));
      core.create({ space: actor.space, id: 'system_practice', role: 'teacher' }, runId, actor.id, lockId, paperId, kinds, {
        cohortId: cohortKey,
        ...(originEntityIds.length ? { originEntityIds } : {}),
      });
      run(
        'INSERT OR REPLACE INTO run_lineage(run_id,space_id,principal_id,parent_entity_id,source_run_id,attempt_ordinal,rollup_policy) VALUES(?,?,?,?,NULL,?,?)',
        runId,
        actor.space,
        actor.id,
        unitId || paperId,
        prevOrd + 1,
        'latest_attempt',
      );
      core.write({ space: actor.space, id: actor.id, role: 'student' }, runId, `begin:${runId}`, { type: 'begin' });
      writeRunMetaJson(runId, { startedAt: nowIso, feedbackMode });
    });
    return kernelGateway.resolveRunRow(actor.space, runId);
  }

  function handleLearnerMutateOp(actor, op, params = {}) {
    if (op === 'student.startWrongPractice') {
      const qIds = Array.isArray(params?.questionIds) ? params.questionIds.map(String) : [];
      const runRow = ensurePracticeRun(actor, {
        sourceType: 'wrong',
        unitId: null,
        forceNew: true,
        feedbackMode: params?.feedbackMode || 'per_question',
        questionIds: qIds,
      });
      const lineage = get('SELECT attempt_ordinal FROM run_lineage WHERE run_id=?', runRow.id);
      return {
        ok: true,
        data: {
          id: toContractUuid(runRow.id),
          runId: runRow.id,
          sourceType: 'wrong',
          assignmentId: null,
          courseId: null,
          unitId: null,
          lectureId: null,
          attemptNo: lineage?.attempt_ordinal || 1,
          status: 'draft',
          startedAt: new Date().toISOString(),
          submittedAt: null,
          scoreAuto: null,
        },
      };
    }
    return null;
  }

  async function handleRestRoute(req, res, actor) {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    if (!pathname.startsWith('/api/student/') && !pathname.startsWith('/api/teacher/')) return false;

    const sendOk = (data) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, data }));
    };
    const sendErr = (status, error, message) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error, message }));
    };
    const readJson = async () => {
      const chunks = [];
      for await (const b of req) chunks.push(b);
      return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    };
    const submit = async (source) => {
      if (!['student', 'personal'].includes(actor.role)) {
        sendErr(403, 'FORBIDDEN', '只能提交自己的作答');
        return true;
      }
      const body = submitRequest.safeParse(await readJson());
      const target = body.success && resolveSubmission(actor, source, body.data.runId);
      if (!target) {
        sendErr(404, 'NOT_FOUND', '作答记录不存在');
        return true;
      }
      try {
        sendOk(buildAttemptPayload(actor, sealStudentRun(actor, target)));
      } catch (error) {
        if (error.message !== 'NOT_OPEN') throw error;
        sendErr(409, 'STATE_NOT_ALLOWED', '当前场次不能交卷，请刷新作答状态');
      }
      return true;
    };

    const asgMatch = /^\/api\/student\/assignments\/([^/]+)\/(session|attempt|submit)$/.exec(pathname);
    if (asgMatch) {
      if (!actor) { sendErr(401, 'UNAUTHORIZED', '请先登录'); return true; }
      const rawCohortOrRun = fromContractUuid(decodeURIComponent(asgMatch[1]));
      const action = asgMatch[2];
      if (req.method === 'POST' && action === 'submit') {
        return submit({ sourceType: 'assignment', assignmentId: rawCohortOrRun });
      }
      const body = req.method === 'POST' && action === 'attempt' ? await readJson() : undefined;
      const source = { sourceType: 'assignment', assignmentId: rawCohortOrRun };
      let runRow = resolveSubmission(actor, source, body?.runId);
      if (!runRow) {
        sendErr(404, 'ASSIGNMENT_NOT_FOUND', '作业不存在或未指派给你');
        return true;
      }
      const pol = safeJsonParse(runRow.cohort_policy_json, {});
      const allowedFeedbackModes = pol.allowPerQuestionFeedback ? ['per_question', 'after_attempt'] : ['after_attempt'];
      const origin = describeRunOrigin(actor.space, runRow);

      if (req.method === 'GET' && action === 'session') {
        const st = safeJsonParse(runRow.state, { phase: 'NOT_STARTED' });
        const attempt = st.phase === 'NOT_STARTED' ? null : buildAttemptPayload(actor, runRow);
        sendOk({ title: origin.assignmentTitle || '课程作业', allowedFeedbackModes, attempt });
        return true;
      }
      if (req.method === 'POST' && action === 'attempt') {
        const st = safeJsonParse(runRow.state, { phase: 'NOT_STARTED', slots: [] });
        if (body?.redo && ['SUBMITTED_FROZEN', 'RELEASED'].includes(st.phase) && pol.allowRedo !== false) {
          if (runRow.cohort_id && latestRun(actor, runRow.cohort_id)?.id !== runRow.id) {
            sendErr(409, 'STATE_NOT_ALLOWED', '本次作答之后已有新记录，请刷新后重试');
            return true;
          }
          const newRunId = `run_${String(runRow.cohort_id || 'asg').slice(0, 8)}_${randomUUID().slice(0, 8)}`;
          const kinds = st.slots.map((s) => s.kind || 'manual');
          const targetEntity = safeJsonParse(runRow.target, [])[2] || runRow.cohort_entity_id;
          core.atomically(() => {
            core.create({ space: actor.space, id: 'system_redo', role: 'teacher' }, newRunId, actor.id, runRow.lock, targetEntity, kinds, {
              ...(runRow.cohort_id ? { cohortId: runRow.cohort_id } : {}),
            });
            run(
              'INSERT OR REPLACE INTO run_lineage(run_id,space_id,principal_id,parent_entity_id,source_run_id,attempt_ordinal,rollup_policy) VALUES(?,?,?,?,?,?,?)',
              newRunId, actor.space, actor.id, targetEntity, runRow.id, origin.attemptNo + 1, 'latest_attempt',
            );
            core.write({ space: actor.space, id: actor.id, role: 'student' }, newRunId, `begin:${newRunId}`, { type: 'begin' });
            writeRunMetaJson(newRunId, { startedAt: new Date().toISOString(), feedbackMode: body?.feedbackMode || 'after_attempt' });
          });
          runRow = kernelGateway.resolveRunRow(actor.space, newRunId);
        } else if (st.phase === 'NOT_STARTED') {
          try {
            runRow = core.atomically(() => {
              const started = kernelGateway.ensureRunStarted(runRow);
              writeRunMetaJson(started.id, { startedAt: new Date().toISOString(), feedbackMode: body?.feedbackMode || 'after_attempt' });
              return started;
            });
          } catch (error) {
            if (error.message !== 'NOT_OPEN') throw error;
            sendErr(409, 'STATE_NOT_ALLOWED', '当前作业已过截止时间');
            return true;
          }
        }
        sendOk(buildAttemptPayload(actor, runRow));
        return true;
      }
    }

    if (req.method === 'GET' && pathname === '/api/student/assignments') {
      if (!actor) { sendErr(401, 'UNAUTHORIZED', '请先登录'); return true; }
      const rows = all('SELECT id, cohort_id FROM oc_runs WHERE space=? AND student=? ORDER BY id', actor.space, actor.id);
      const assignments = rows.map((r) => {
        const full = kernelGateway.resolveRunRow(actor.space, r.id);
        const st = safeJsonParse(full?.state, { phase: 'NOT_STARTED', slots: [] });
        const origin = describeRunOrigin(actor.space, full);
        return {
          id: toContractUuid(r.cohort_id || r.id),
          title: origin.assignmentTitle || '作业',
          units: [{ id: 'u1', title: origin.assignmentTitle || '作业' }],
          unitCount: 1,
          questionCount: st.slots.length,
          dueAt: full?.cohort_deadline_ms ? resolveIsoTimestamp(full.cohort_deadline_ms) : null,
          createdAt: '2026-01-01T00:00:00.000Z',
          status: st.phase === 'RELEASED' ? 'graded' : st.phase === 'SUBMITTED_FROZEN' ? 'submitted' : st.phase === 'IN_PROGRESS' ? 'in_progress' : 'not_started',
        };
      });
      sendOk({ assignments });
      return true;
    }

    const unitMatch = /^\/api\/student\/courses\/([^/]+)\/units\/([^/]+)\/(landing|attempt|submit|redo)$/.exec(pathname);
    if (unitMatch) {
      if (!actor) { sendErr(401, 'UNAUTHORIZED', '请先登录'); return true; }
      const courseId = decodeURIComponent(unitMatch[1]);
      const unitId = decodeURIComponent(unitMatch[2]);
      const action = unitMatch[3];
      if (req.method === 'GET' && action === 'landing') {
        const ent = loadSpaceEntities(db, actor.space).find((e) => e.id === unitId);
        if (!ent) { sendErr(404, 'UNIT_NOT_FOUND', '练习单元不存在'); return true; }
        const crsEnt = loadSpaceEntities(db, actor.space).find((e) => e.id === fromContractUuid(courseId) && isRealCourseEntity(e));
        sendOk({
          courseId: toContractUuid(fromContractUuid(courseId)),
          courseName: crsEnt ? String(crsEnt.title) : '我的课程',
          unitId: ent.id,
          title: String(ent.title),
          topic: ent.restrictedSlot?.topic ? String(ent.restrictedSlot.topic) : null,
          questionCount: countEntityQuestions(ent),
          typeDistribution: {},
          practiceRecommendation: null,
          attempts: [],
          summary: null,
        });
        return true;
      }
      if (req.method === 'POST' && (action === 'attempt' || action === 'redo')) {
        const body = await readJson();
        const runRow = ensurePracticeRun(actor, {
          sourceType: 'course',
          courseId,
          unitId,
          forceNew: action === 'redo',
          feedbackMode: body?.feedbackMode || 'per_question',
        });
        sendOk(buildAttemptPayload(actor, runRow));
        return true;
      }
      if (req.method === 'POST' && action === 'submit') {
        return submit({ sourceType: 'course', courseId, unitId });
      }
    }

    const lessonMatch = /^\/api\/student\/lectures\/([^/]+)\/lesson\/(landing|attempt|submit|redo)$/.exec(pathname);
    if (lessonMatch) {
      if (!actor) { sendErr(401, 'UNAUTHORIZED', '请先登录'); return true; }
      const lectureId = decodeURIComponent(lessonMatch[1]);
      const action = lessonMatch[2];
      const unitId = parsedUrl.searchParams.get('unitId') || fromContractUuid(lectureId);
      const source = { sourceType: 'lesson', courseId: parsedUrl.searchParams.get('courseId'), unitId, lectureId };
      if (req.method === 'POST' && (action === 'attempt' || action === 'redo')) {
        const runRow = ensurePracticeRun(actor, {
          ...source,
          forceNew: action === 'redo',
          feedbackMode: 'per_question',
        });
        sendOk(buildAttemptPayload(actor, runRow));
        return true;
      }
      if (req.method === 'POST' && action === 'submit') {
        return submit(source);
      }
    }

    if (req.method === 'POST' && pathname === '/api/student/wrong-practice') {
      if (!actor) { sendErr(401, 'UNAUTHORIZED', '请先登录'); return true; }
      const body = await readJson();
      const out = handleLearnerMutateOp(actor, 'student.startWrongPractice', body);
      sendOk(out.data);
      return true;
    }

    const ctxMatch = /^\/api\/student\/attempts\/([^/]+)\/(context|review-facts|rubric-reviews)$/.exec(pathname);
    if (req.method === 'GET' && ctxMatch) {
      if (!actor) { sendErr(401, 'UNAUTHORIZED', '请先登录'); return true; }
      const attemptId = decodeURIComponent(ctxMatch[1]);
      const subResource = ctxMatch[2];
      if (subResource === 'context') {
        const context = buildStudentContext(actor, attemptId, { includeQuestionFacts: true });
        if (!context) { sendErr(404, 'NOT_FOUND', '作答记录不存在'); return true; }
        sendOk(context);
        return true;
      }
      const runRow = kernelGateway.resolveRunRow(actor.space, attemptId);
      if (!runRow || runRow.student !== actor.id) { sendErr(404, 'NOT_FOUND', '作答记录不存在'); return true; }
      if (subResource === 'rubric-reviews') {
        sendOk({});
        return true;
      }
      const questions = kernelGateway.extractRunQuestions(runRow);
      const ledgers = kernelGateway.readLedgerMeta(runRow.id, questions.length);
      if (subResource === 'review-facts') {
        const st = safeJsonParse(runRow.state, { phase: 'NOT_STARTED' });
        const sealed = ['SUBMITTED_FROZEN', 'RELEASED'].includes(st.phase);
        const reflRows = all('SELECT slot, stuck_at, error_cause, note_text FROM slot_reflections WHERE run_id=? ORDER BY reflection_seq ASC', runRow.id);
        const reflBySlot = new Map();
        for (const rf of reflRows) {
          reflBySlot.set(rf.slot, {
            revision: (reflBySlot.get(rf.slot)?.revision || 0) + 1,
            text: [rf.stuck_at, rf.error_cause, rf.note_text].filter(Boolean).join('\n'),
            stuckAt: rf.stuck_at,
            errorCause: rf.error_cause,
            note: rf.note_text,
            updatedAt: new Date().toISOString(),
          });
        }
        sendOk({
          questions: questions.map((q, idx) => {
            const info = inspectSlotState(runRow, idx, q, ledgers[idx]);
            return {
              nodeId: `node_${idx}`,
              questionKey: q.id,
              questionNo: idx + 1,
              stemMd: q.publicStemMd,
              studentFlag: info.studentFlag,
              canFlag: true,
              canCorrect: sealed,
              correction: reflBySlot.get(idx) ?? null,
            };
          }),
        });
        return true;
      }
    }

    const revFactPut = /^\/api\/student\/attempts\/([^/]+)\/review-facts\/([^/]+)$/.exec(pathname);
    if (req.method === 'PUT' && revFactPut) {
      if (!actor) { sendErr(401, 'UNAUTHORIZED', '请先登录'); return true; }
      const runRow = kernelGateway.resolveRunRow(actor.space, decodeURIComponent(revFactPut[1]));
      if (!runRow || runRow.student !== actor.id) { sendErr(404, 'NOT_FOUND', '作答记录不存在'); return true; }
      const nodeId = decodeURIComponent(revFactPut[2]);
      const slotIdx = parseSlotIndex(nodeId);
      if (!JSON.parse(runRow.state).slots[slotIdx]) {
        sendErr(404, 'STATE_NOT_ALLOWED', '作答节点不存在');
        return true;
      }
      const body = await readJson();
      if (body?.kind === 'flag') {
        const flagVal = body.flag === 'unsure' || body.flag === 'confident' ? body.flag : null;
        run(
          `INSERT INTO participant_draft_meta(run,slot,answered_once,change_count,student_flag,active_sec,last_answer_hash)
           VALUES(?,?,0,0,?,0,NULL)
           ON CONFLICT(run,slot) DO UPDATE SET student_flag=excluded.student_flag`,
          runRow.id, slotIdx, flagVal,
        );
        sendOk({ nodeId, studentFlag: flagVal });
        return true;
      }
      if (body?.kind === 'correction') {
        const { expectedRevision } = body;
        if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) {
          sendErr(400, 'VALIDATION_FAILED', '订正版本无效');
          return true;
        }
        const stuckAt = String(body.stuckAt || '');
        const errorCause = String(body.errorCause || '');
        const noteText = String(body.note ?? body.text ?? '');
        const student = { space: actor.space, id: actor.id, role: 'student' };
        try {
          const { correction } = core.reflect(student, runRow.id, body.operationId ?? randomUUID(), slotIdx, {
            stuckAt, errorCause, noteText, text: body.text, expectedRevision,
          });
          sendOk({ nodeId, correction });
        } catch (error) {
          if (error.code !== 'WORKFLOW_MUTATION_CONFLICT') throw error;
          sendErr(409, { code: error.code, message: '订正内容已变更，请刷新后重试' });
        }
        return true;
      }
    }

    const nbMatch = /^\/api\/student\/notebook\/questions\/([^/]+)$/.exec(pathname);
    if (req.method === 'GET' && nbMatch) {
      if (!actor) { sendErr(401, 'UNAUTHORIZED', '请先登录'); return true; }
      sendOk(buildStudentNotebook(actor, decodeURIComponent(nbMatch[1])));
      return true;
    }

    const tAttMatch = /^\/api\/teacher\/attempts\/([^/]+)$/.exec(pathname);
    if (req.method === 'GET' && tAttMatch) {
      if (!actor || !['teacher', 'personal'].includes(actor.role)) { sendErr(401, 'UNAUTHORIZED', '请先登录教师账号'); return true; }
      const out = buildTeacherAttemptDetail(actor, decodeURIComponent(tAttMatch[1]));
      if (!out.ok) { sendErr(out.status, out.error, out.message); return true; }
      sendOk(out.data);
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/teacher/pending-marks') {
      if (!actor || !['teacher', 'personal'].includes(actor.role)) { sendErr(401, 'UNAUTHORIZED', '请先登录教师账号'); return true; }
      sendOk({
        marks: buildPendingMarks(actor, {
          courseId: parsedUrl.searchParams.get('courseId') || undefined,
          assignmentId: parsedUrl.searchParams.get('assignmentId') || undefined,
          studentId: parsedUrl.searchParams.get('studentId') || undefined,
        }),
      });
      return true;
    }

    return false;
  }

  return {
    handleRestRoute,
    handleLearnerMutateOp,
    buildTeacherAttemptDetail,
    buildPendingMarks,
    buildStudentContext,
    buildStudentRecords,
    buildStudentWrongQuestions,
    buildStudentNotebook,
  };
}
