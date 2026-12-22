import { createHash } from 'node:crypto';
import { noteDocSchema, studentAnswerFromScalar } from '@tutor/contract';

function normalizeNotePoints(pts) {
  if (!Array.isArray(pts)) return [];
  const out = [];
  for (let i = 0; i < pts.length; i += 1) {
    const pt = pts[i];
    if (Array.isArray(pt) && pt.length >= 2) {
      const x = Math.min(1000, Math.max(0, Number(pt[0]) || 0));
      const y = Math.min(3000, Math.max(0, Number(pt[1]) || 0));
      const p = Math.min(1, Math.max(0, Number.isFinite(Number(pt[2])) ? Number(pt[2]) : 0.5));
      out.push({ x, y, p, t: i * 16 });
    } else if (pt && typeof pt === 'object') {
      const x = Math.min(1000, Math.max(0, Number(pt.x) || 0));
      const y = Math.min(3000, Math.max(0, Number(pt.y) || 0));
      const pRaw = pt.p ?? pt.pressure;
      const tRaw = pt.t ?? pt.timestampMs;
      const p = Math.min(1, Math.max(0, Number.isFinite(Number(pRaw)) ? Number(pRaw) : 0.5));
      const t = Math.max(0, Number.isFinite(Number(tRaw)) ? Math.round(Number(tRaw)) : i * 16);
      out.push({ x, y, p, t });
    }
  }
  return out;
}

function normalizeNoteStrokeId(rawId, prefix, idx, used) {
  const s = typeof rawId === 'string' ? rawId.replace(/[^A-Za-z0-9_-]/g, '_') : '';
  let cand = s.length >= 8 && s.length <= 40 ? s : `${prefix}_${String(idx).padStart(4, '0')}_v22`;
  while (used.has(cand)) cand = `${cand.slice(0, 35)}_${used.size}`;
  used.add(cand);
  return cand;
}

function buildScratchEvidence(runId, idx, scratchDoc, rawRev, sealed) {
  if (!sealed || !scratchDoc || typeof scratchDoc !== 'object') return { state: 'none' };
  const rawStrokes = Array.isArray(scratchDoc.ink?.strokes) ? scratchDoc.ink.strokes : [];
  const hasMd = typeof scratchDoc.markdown === 'string' && scratchDoc.markdown.trim().length > 0;
  if (rawStrokes.length === 0 && !hasMd) return { state: 'none' };

  const usedIds = new Set();
  const strokes = rawStrokes
    .map((st, si) => {
      if (!st || typeof st !== 'object') return null;
      const points = normalizeNotePoints(st.points);
      if (points.length === 0) return null;
      return {
        id: normalizeNoteStrokeId(st.id ?? st.strokeId, 'scr_stk', si, usedIds),
        tool: st.tool === 'highlighter' ? 'highlighter' : 'pen',
        color: typeof st.color === 'string' && st.color.trim() ? st.color.trim() : '#1f2328',
        weight: Number.isFinite(Number(st.weight ?? st.width)) && Number(st.weight ?? st.width) > 0 ? Number(st.weight ?? st.width) : 2.5,
        points,
      };
    })
    .filter(Boolean);

  const rawDeleted = Array.isArray(scratchDoc.ink?.deleted) ? scratchDoc.ink.deleted : [];
  const deleted = rawDeleted
    .map((st, di) => {
      if (!st || typeof st !== 'object') return null;
      const points = normalizeNotePoints(st.points);
      if (points.length === 0) return null;
      return {
        id: normalizeNoteStrokeId(st.id ?? st.strokeId, 'scr_del', di, usedIds),
        tool: st.tool === 'highlighter' ? 'highlighter' : 'pen',
        color: typeof st.color === 'string' && st.color.trim() ? st.color.trim() : '#1f2328',
        weight: Number.isFinite(Number(st.weight ?? st.width)) && Number(st.weight ?? st.width) > 0 ? Number(st.weight ?? st.width) : 2.5,
        points,
        deletedAt: Number.isInteger(st.deletedAt) && st.deletedAt > 0 ? st.deletedAt : 1,
        deletedBy: st.deletedBy === 'clear' || st.deletedBy === 'undo' ? st.deletedBy : 'eraser',
      };
    })
    .filter(Boolean);

  const bg = scratchDoc.background === 'white' || scratchDoc.background === 'line' ? scratchDoc.background : 'grid';
  const phRaw = Number(scratchDoc.paperHeightLogical);
  const paperHeightLogical = Number.isFinite(phRaw) ? Math.min(3000, Math.max(200, Math.round(phRaw))) : 800;

  const candidateDoc = {
    version: 1,
    paperHeightLogical,
    background: bg,
    ink: {
      width: 1000,
      strokes,
      ...(deleted.length > 0 ? { deleted } : {}),
    },
  };
  const parsed = noteDocSchema.safeParse(candidateDoc);
  if (!parsed.success) return { state: 'legacy_unverified' };
  const rev = Math.max(1, Number(rawRev) || 1);
  const bodySha256 = createHash('sha256').update(JSON.stringify(parsed.data)).digest('hex');
  return {
    state: 'frozen',
    versionId: `scr_${runId}_${idx}_v${rev}`,
    revision: rev,
    bodySha256,
    document: parsed.data,
  };
}
import { evaluateDeterministicSlot } from '../../../packages/ownclass-l2/kernel.mjs';
import {
  loadSpaceEntities,
  resolveEntityOrCohortTitle,
  resolveIsoTimestamp,
  safeJsonParse,
} from './portal-readonly-util.mjs';

function toStudentAnswerObject(qType, rawVal) {
  if (rawVal === undefined || rawVal === null) return null;
  if (typeof rawVal === 'object' && !Array.isArray(rawVal) && typeof rawVal.type === 'string') return rawVal;
  const str = String(rawVal).trim();
  if (!str) return null;
  if (str.startsWith('{')) {
    const parsed = safeJsonParse(str, null);
    if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') return parsed;
  }
  if (qType === 'choice') {
    const n = Number(str);
    if (Number.isInteger(n) && n >= 0) return { type: 'choice', value: n };
    const idx = 'ABCDEFGH'.indexOf(str.toUpperCase());
    return idx >= 0 ? { type: 'choice', value: idx } : null;
  }
  if (qType === 'multi') {
    const arr = Array.isArray(rawVal) ? rawVal.map(Number).filter(Number.isInteger) : [];
    return arr.length > 0 ? { type: 'multi', value: arr } : null;
  }
  if (qType === 'judge') {
    if (rawVal === true || str === 'true' || str === '正确') return { type: 'judge', value: true };
    if (rawVal === false || str === 'false' || str === '错误') return { type: 'judge', value: false };
    return null;
  }
  if (qType === 'fill') {
    const vals = Array.isArray(rawVal) ? rawVal.map(String) : [str];
    return { type: 'fill', value: vals };
  }
  return { type: ['short', 'solution'].includes(qType) ? qType : 'short', value: str };
}

function formatAnswerDisplayText(rawVal) {
  if (rawVal === undefined || rawVal === null) return null;
  if (typeof rawVal === 'boolean') return rawVal ? '正确' : '错误';
  if (Array.isArray(rawVal)) return rawVal.join(', ') || null;
  if (typeof rawVal === 'object') {
    if ('value' in rawVal) return formatAnswerDisplayText(rawVal.value);
    return JSON.stringify(rawVal);
  }
  const s = String(rawVal).trim();
  return s.length > 0 ? s : null;
}

export function createLearnerProjectionEngine({ db, uuidMapper, kernelGateway }) {
  const { toContractUuid, fromContractUuid } = uuidMapper;
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  function describeRunOrigin(spaceId, runRow) {
    const pol = safeJsonParse(runRow.cohort_policy_json, {});
    const entities = loadSpaceEntities(db, spaceId, { includeDeprecated: true });
    const entById = new Map(entities.map((e) => [e.id, e]));
    const courseRaw = pol.courseId ? fromContractUuid(pol.courseId) : null;
    const crsEnt = courseRaw ? entById.get(courseRaw) : null;
    const courseId = crsEnt ? toContractUuid(crsEnt.id) : (pol.courseId ? toContractUuid(courseRaw) : null);
    const courseName = crsEnt ? String(crsEnt.title) : null;
    const lineage = get('SELECT attempt_ordinal, parent_entity_id FROM run_lineage WHERE run_id=?', runRow.id);
    const attemptNo = Number.isInteger(lineage?.attempt_ordinal) ? lineage.attempt_ordinal : 1;

    if (pol.sourceType === 'course' && courseId) {
      const unitId = String(pol.unitIds?.[0] || lineage?.parent_entity_id || runRow.cohort_entity_id || 'unit_1');
      const unitTitle = String(entById.get(unitId)?.title || pol.title || unitId);
      return {
        sourceType: 'course',
        courseId,
        courseName: courseName || '课程练习',
        assignmentId: null,
        assignmentTitle: null,
        unitId,
        unitTitle,
        attemptNo,
      };
    }
    if (pol.sourceType === 'wrong') {
      return {
        sourceType: 'wrong',
        courseId: null,
        courseName: null,
        assignmentId: null,
        assignmentTitle: null,
        unitId: null,
        unitTitle: null,
        attemptNo,
      };
    }
    const target = safeJsonParse(runRow.target, []);
    const title = resolveEntityOrCohortTitle(db, spaceId, runRow.cohort_entity_id || target[2], runRow.cohort_policy_json, runRow.id);
    return {
      sourceType: 'assignment',
      courseId,
      courseName,
      assignmentId: toContractUuid(runRow.cohort_id || runRow.id),
      assignmentTitle: title,
      unitId: null,
      unitTitle: null,
      attemptNo,
    };
  }

  function inspectSlotState(runRow, idx, q, ledger) {
    const st = safeJsonParse(runRow.state, { phase: 'NOT_STARTED', slots: [] });
    const slotState = st.slots[idx] ?? { kind: q.slotKind, epoch: 0, bp: null, submitted: false };
    const examObj = ledger.exam.data && typeof ledger.exam.data === 'object' ? ledger.exam.data : {};
    const roundObj = ledger.round.data && typeof ledger.round.data === 'object' ? ledger.round.data : {};
    const deliveries = Array.isArray(examObj.deliveries) ? examObj.deliveries : [];
    const latestDel = deliveries.at(-1) ?? null;
    const latestEntry = latestDel?.entries?.[0] ?? null;
    const payload = latestEntry?.payload ?? null;

    let rawScalar = null;
    let inkRef = examObj.companionInk ?? null;
    if (payload?.kind === 'scalar') rawScalar = payload.value;
    else if (payload?.kind === 'artifact_ref') inkRef = payload.ref;
    else if (examObj.draftValue !== undefined && examObj.draftValue !== null) rawScalar = examObj.draftValue;

    const ink = inkRef?.artifactId
      ? {
          inkId: toContractUuid(inkRef.artifactId),
          pngUrl: `/api/kernel/artifacts/ownclass.ink/${encodeURIComponent(inkRef.artifactId)}/${inkRef.revision || 1}?runId=${encodeURIComponent(runRow.id)}&nodeId=node_${idx}&format=png`,
          documentUrl: `/api/kernel/artifacts/ownclass.ink/${encodeURIComponent(inkRef.artifactId)}/${inkRef.revision || 1}?runId=${encodeURIComponent(runRow.id)}&nodeId=node_${idx}`,
          hasStrokes: true,
        }
      : null;

    const scratchDoc = roundObj?.scratch?.document ?? null;
    const hasScratchStrokes = Boolean(
      scratchDoc &&
        ((Array.isArray(scratchDoc.ink?.strokes) && scratchDoc.ink.strokes.length > 0) ||
          (typeof scratchDoc.markdown === 'string' && scratchDoc.markdown.trim().length > 0)),
    );
    const scratchEvidence = hasScratchStrokes
      ? buildScratchEvidence(
          runRow.id,
          idx,
          scratchDoc,
          roundObj?.scratch?.revision,
          ['SUBMITTED_FROZEN', 'RELEASED'].includes(st.phase),
        )
      : { state: 'none' };

    const manual = examObj.manualVerdict && !examObj.manualVerdict.revoked ? examObj.manualVerdict : null;
    const autoEval = q.slotKind === 'auto' && q.answers !== null ? evaluateDeterministicSlot(q, studentAnswerFromScalar(q.type, rawScalar) ?? undefined) : { bp: null };
    const autoCorrect = autoEval.bp === null ? null : autoEval.bp >= 10000;
    const teacherMark = manual ? (manual.bp >= 10000 ? 'correct' : 'wrong') : null;
    const teacherComment = manual?.rationale ?? null;
    const effectiveBp = manual ? manual.bp : (Number.isInteger(slotState.bp) ? slotState.bp : null);
    const finalCorrect = effectiveBp === null ? null : effectiveBp >= 10000;
    const answered = Boolean((rawScalar !== null && String(rawScalar).trim() !== '') || ink !== null);

    return {
      deliveryId: latestDel?.factId || `del_${runRow.id}_${idx}_1`.replace(/[^A-Za-z0-9_.:-]/g, '_'),
      responseId: toContractUuid(`resp_${runRow.id}_${idx}`),
      rawScalar,
      answerObj: studentAnswerFromScalar(q.type, rawScalar),
      answerText: formatAnswerDisplayText(rawScalar),
      ink,
      hasScratch: hasScratchStrokes,
      scratchEvidence,
      autoCorrect,
      finalCorrect,
      teacherMark,
      teacherComment,
      effectiveBp,
      answered,
      studentFlag: ledger.draftMeta?.student_flag ?? null,
      changeCount: ledger.draftMeta?.change_count ?? 0,
      activeSec: ledger.draftMeta?.active_sec ?? 0,
      submittedAt: examObj.submittedAt || null,
    };
  }

  function resolveRunTimestamps(runRow, ledgers) {
    const pol = safeJsonParse(runRow.cohort_policy_json, {});
    const runMeta = safeJsonParse(readRunMetaJson(runRow.id), {});
    const startedAt = resolveIsoTimestamp(runMeta.startedAt || pol.createdAt);
    const st = safeJsonParse(runRow.state, { phase: 'NOT_STARTED', slots: [] });
    const sealed = ['SUBMITTED_FROZEN', 'RELEASED'].includes(st.phase);
    let submittedAt = null;
    if (sealed) {
      const slotSub = ledgers.map((l) => l.exam.data?.submittedAt).filter(Boolean).sort().at(-1);
      submittedAt = resolveIsoTimestamp(runMeta.submittedAt || slotSub || startedAt);
    }
    return { startedAt, submittedAt };
  }

  function readRunMetaJson(runId) {
    return get('SELECT content FROM oc_pages WHERE run=? AND slot=-1 AND layer=?', runId, 'meta')?.content ?? null;
  }

  function writeRunMetaJson(runId, patch) {
    const prev = safeJsonParse(readRunMetaJson(runId), {});
    const next = { ...prev, ...patch };
    run(
      `INSERT INTO oc_pages(run, slot, layer, rev, content) VALUES(?,-1,'meta',1,?)
       ON CONFLICT(run, slot, layer) DO UPDATE SET rev=oc_pages.rev+1, content=excluded.content`,
      runId,
      JSON.stringify(next),
    );
    return next;
  }

  function buildTeacherAttemptDetail(actor, attemptOrRunId) {
    const runRow = kernelGateway.resolveRunRow(actor.space, attemptOrRunId);
    if (!runRow) return { ok: false, status: 404, error: 'ATTEMPT_NOT_FOUND', message: '作答记录不存在' };
    const st = safeJsonParse(runRow.state, { phase: 'NOT_STARTED', slots: [] });
    const sealed = ['SUBMITTED_FROZEN', 'RELEASED'].includes(st.phase);
    const questions = kernelGateway.extractRunQuestions(runRow);
    const ledgers = kernelGateway.readLedgerMeta(runRow.id, questions.length);
    const prof = get('SELECT display_name FROM space_member_profiles WHERE space_id=? AND principal_id=?', actor.space, runRow.student);
    const origin = describeRunOrigin(actor.space, runRow);
    const { startedAt, submittedAt } = resolveRunTimestamps(runRow, ledgers);

    let correctCount = 0;
    let wrongCount = 0;
    let notDoneCount = 0;
    let pendingCount = 0;
    let totalActiveSec = 0;

    const detailQuestions = questions.map((q, idx) => {
      const info = inspectSlotState(runRow, idx, q, ledgers[idx]);
      totalActiveSec += info.activeSec;
      if (sealed) {
        if (info.finalCorrect === true) correctCount += 1;
        else if (info.finalCorrect === false) {
          if (info.answered || info.teacherMark !== null) wrongCount += 1;
          else notDoneCount += 1;
        } else {
          pendingCount += 1;
        }
      }
      return {
        questionId: q.id,
        responseId: sealed ? info.responseId : null,
        no: idx + 1,
        unitId: q.unitId,
        unitTitle: origin.unitTitle || origin.assignmentTitle || '练习单元',
        type: q.type,
        difficulty: q.difficulty,
        knowledge: q.knowledge,
        stemMd: sealed ? q.stemMd : q.publicStemMd,
        ...(q.options ? { options: q.options } : {}),
        answer: info.answerObj,
        autoCorrect: sealed ? info.autoCorrect : null,
        finalCorrect: sealed ? info.finalCorrect : null,
        answered: info.answered,
        studentFlag: info.studentFlag,
        teacherMark: sealed ? info.teacherMark : null,
        teacherComment: sealed ? info.teacherComment : null,
        activeSec: info.activeSec,
        hintsUsed: 0,
        changeCount: info.changeCount,
        ink: info.ink,
        hasScratch: info.hasScratch,
        ...(info.scratchEvidence ? { scratchEvidence: info.scratchEvidence } : {}),
        ...(sealed ? { answers: q.answers, solutionMd: q.solutionMd } : {}),
      };
    });

    const status = !sealed ? 'draft' : pendingCount === 0 ? 'graded' : 'submitted';
    const scoreFinal =
      status === 'graded' && questions.length > 0
        ? Math.round((correctCount / questions.length) * 100)
        : null;

    return {
      ok: true,
      data: {
        ...origin,
        runId: runRow.id,
        attemptId: toContractUuid(runRow.id),
        studentId: toContractUuid(runRow.student),
        studentName: String(prof?.display_name || runRow.student),
        status,
        scoreAuto: scoreFinal,
        scoreFinal,
        correctCount,
        wrongCount,
        notDoneCount,
        pendingCount,
        selfReviewPendingCount: 0,
        startedAt,
        submittedAt,
        activeSec: totalActiveSec,
        questions: detailQuestions,
      },
    };
  }

  function buildPendingMarks(actor, filters = {}) {
    const rows = all(
      `SELECT r.*, l.public AS lock_public, l.restricted AS lock_restricted, l.weights AS lock_weights,
              c.policy_json AS cohort_policy_json, c.released AS cohort_released, c.deadline_ms AS cohort_deadline_ms, c.entity_id AS cohort_entity_id
       FROM oc_runs r
       JOIN snapshot_locks l ON l.lock_id = r.lock AND l.space_id = r.space
       LEFT JOIN cohort_sessions c ON c.cohort_id = r.cohort_id AND c.space_id = r.space
       WHERE r.space = ?
       ORDER BY r.id`,
      actor.space,
    );
    const marks = [];
    for (const runRow of rows) {
      const st = safeJsonParse(runRow.state, { phase: 'NOT_STARTED', slots: [] });
      if (st.phase !== 'SUBMITTED_FROZEN') continue;
      const origin = describeRunOrigin(actor.space, runRow);
      const studentUuid = toContractUuid(runRow.student);
      if (filters?.studentId && filters.studentId !== studentUuid) continue;
      if (filters?.assignmentId && filters.assignmentId !== origin.assignmentId) continue;
      if (filters?.courseId && filters.courseId !== origin.courseId) continue;

      const prof = get('SELECT display_name FROM space_member_profiles WHERE space_id=? AND principal_id=?', actor.space, runRow.student);
      const questions = kernelGateway.extractRunQuestions(runRow);
      const ledgers = kernelGateway.readLedgerMeta(runRow.id, questions.length);
      const { submittedAt, startedAt } = resolveRunTimestamps(runRow, ledgers);

      questions.forEach((q, idx) => {
        const info = inspectSlotState(runRow, idx, q, ledgers[idx]);
        if (info.finalCorrect !== null) return;
        marks.push({
          ...origin,
          id: `${info.deliveryId}:slot_0`,
          responseId: info.responseId,
          attemptId: toContractUuid(runRow.id),
          runId: runRow.id,
          questionId: q.id,
          nodeId: `node_${idx}`,
          deliveryId: info.deliveryId,
          slotId: 'slot_0',
          targetUnitId: 'auto_slot_0',
          studentId: studentUuid,
          studentName: String(prof?.display_name || runRow.student),
          type: q.type,
          difficulty: q.difficulty,
          knowledge: q.knowledge,
          stemMd: q.stemMd,
          ...(q.options ? { options: q.options } : {}),
          answers: q.answers,
          answerText: info.answerText,
          ink: info.ink,
          hasScratch: info.hasScratch,
          ...(info.scratchEvidence ? { scratchEvidence: info.scratchEvidence } : {}),
          activeSec: info.activeSec,
          hintsUsed: 0,
          changeCount: info.changeCount,
          submittedAt: submittedAt || startedAt,
        });
      });
    }
    return marks.sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
  }

  function buildStudentRecords(actor, params = {}) {
    const rows = all(
      `SELECT r.*, l.public AS lock_public, l.restricted AS lock_restricted, l.weights AS lock_weights,
              c.policy_json AS cohort_policy_json, c.released AS cohort_released, c.deadline_ms AS cohort_deadline_ms, c.entity_id AS cohort_entity_id
       FROM oc_runs r
       JOIN snapshot_locks l ON l.lock_id = r.lock AND l.space_id = r.space
       LEFT JOIN cohort_sessions c ON c.cohort_id = r.cohort_id AND c.space_id = r.space
       WHERE r.space = ? AND r.student = ?
       ORDER BY r.id DESC`,
      actor.space,
      actor.id,
    );
    const records = [];
    for (const runRow of rows) {
      const st = safeJsonParse(runRow.state, { phase: 'NOT_STARTED', slots: [] });
      if (st.phase === 'NOT_STARTED') continue;
      const pol = safeJsonParse(runRow.cohort_policy_json, {});
      const origin = describeRunOrigin(actor.space, runRow);
      if (params?.sourceType && params.sourceType !== origin.sourceType) continue;
      if (params?.courseId && params.courseId !== origin.courseId) continue;
      if (params?.assignmentId && params.assignmentId !== origin.assignmentId) continue;

      const questions = kernelGateway.extractRunQuestions(runRow);
      const ledgers = kernelGateway.readLedgerMeta(runRow.id, questions.length);
      const { startedAt, submittedAt } = resolveRunTimestamps(runRow, ledgers);
      const sealed = ['SUBMITTED_FROZEN', 'RELEASED'].includes(st.phase);
      const deadlineMs = runRow.deadline_override_ms ?? runRow.cohort_deadline_ms ?? null;
      const deadlinePassed = Number.isFinite(deadlineMs) && deadlineMs !== null ? Date.now() > deadlineMs : false;
      const answersReleased =
        !sealed ||
        st.phase === 'RELEASED' ||
        pol.disclosure !== 'on_cohort_release' ||
        runRow.cohort_released === 1 ||
        deadlinePassed;

      let correctCount = 0;
      let wrongCount = 0;
      let unansweredCount = 0;
      let pendingCount = 0;
      questions.forEach((q, idx) => {
        const info = inspectSlotState(runRow, idx, q, ledgers[idx]);
        if (!sealed) return;
        if (info.finalCorrect === true) correctCount += 1;
        else if (info.finalCorrect === false) {
          if (info.answered || info.teacherMark !== null) wrongCount += 1;
          else unansweredCount += 1;
        } else {
          pendingCount += 1;
        }
      });

      const status = !sealed ? 'draft' : pendingCount === 0 ? 'graded' : 'submitted';
      if (params?.status && params.status !== status) continue;
      const score =
        sealed && answersReleased && pendingCount === 0 && questions.length > 0
          ? Math.round((correctCount / questions.length) * 100)
          : null;

      records.push({
        ...origin,
        attemptId: toContractUuid(runRow.id),
        runId: runRow.id,
        status,
        score,
        pendingCount: !sealed ? 0 : (answersReleased ? pendingCount : null),
        pendingSelfReviewCount: !sealed ? 0 : (answersReleased ? 0 : null),
        wrongCount: sealed && answersReleased ? wrongCount : null,
        unansweredCount: sealed && answersReleased ? unansweredCount : null,
        resultCounts:
          sealed && answersReleased
            ? {
                correctCount,
                totalCount: questions.length,
                pendingCount,
                pendingSelfReviewCount: 0,
                wrongCount,
                unansweredCount,
              }
            : null,
        answersReleased,
        startedAt,
        submittedAt,
        lastActivityAt: submittedAt || startedAt,
      });
    }
    const offset = Math.max(0, Number(params?.offset) || 0);
    const limit = Math.min(200, Math.max(1, Number(params?.limit) || 50));
    return { records: records.slice(offset, offset + limit), total: records.length };
  }

  function buildStudentWrongQuestions(actor, params = {}) {
    const rows = all(
      `SELECT r.*, l.public AS lock_public, l.restricted AS lock_restricted, l.weights AS lock_weights,
              c.policy_json AS cohort_policy_json, c.released AS cohort_released, c.deadline_ms AS cohort_deadline_ms, c.entity_id AS cohort_entity_id
       FROM oc_runs r
       JOIN snapshot_locks l ON l.lock_id = r.lock AND l.space_id = r.space
       LEFT JOIN cohort_sessions c ON c.cohort_id = r.cohort_id AND c.space_id = r.space
       WHERE r.space = ? AND r.student = ?
       ORDER BY r.id ASC`,
      actor.space,
      actor.id,
    );

    const byQid = new Map();
    for (const runRow of rows) {
      const st = safeJsonParse(runRow.state, { phase: 'NOT_STARTED', slots: [] });
      if (!['SUBMITTED_FROZEN', 'RELEASED'].includes(st.phase)) continue;
      const pol = safeJsonParse(runRow.cohort_policy_json, {});
      const deadlineMs = runRow.deadline_override_ms ?? runRow.cohort_deadline_ms ?? null;
      const deadlinePassed = Number.isFinite(deadlineMs) && deadlineMs !== null ? Date.now() > deadlineMs : false;
      const released =
        st.phase === 'RELEASED' ||
        pol.disclosure !== 'on_cohort_release' ||
        runRow.cohort_released === 1 ||
        deadlinePassed;
      if (!released) continue;

      const origin = describeRunOrigin(actor.space, runRow);
      const questions = kernelGateway.extractRunQuestions(runRow);
      const ledgers = kernelGateway.readLedgerMeta(runRow.id, questions.length);
      const { submittedAt, startedAt } = resolveRunTimestamps(runRow, ledgers);
      const subTime = submittedAt || startedAt;
      const sourceTitle =
        origin.sourceType === 'assignment'
          ? String(origin.assignmentTitle || '练习作业')
          : origin.sourceType === 'course'
            ? `${origin.unitTitle || '单元'} · 第 ${origin.attemptNo} 次`
            : `错题重练 · 第 ${origin.attemptNo} 次`;

      questions.forEach((q, idx) => {
        const info = inspectSlotState(runRow, idx, q, ledgers[idx]);
        let bucket = byQid.get(q.id);
        if (!bucket) {
          bucket = { q, origin, rounds: [], pendingCount: 0, latestAnswerText: null, hadWrongOrUnsure: false };
          byQid.set(q.id, bucket);
        }
        if (info.finalCorrect === null) {
          bucket.pendingCount += 1;
          return;
        }
        if (info.finalCorrect === false && (info.answered || info.teacherMark !== null)) {
          bucket.hadWrongOrUnsure = true;
        }
        if (info.studentFlag === 'unsure') {
          bucket.hadWrongOrUnsure = true;
        }
        bucket.q = q;
        bucket.origin = origin;
        bucket.latestAnswerText = info.answerText;
        bucket.rounds.push({
          attemptId: toContractUuid(runRow.id),
          sourceType: origin.sourceType,
          correct: info.finalCorrect,
          answered: info.answered,
          studentFlag: info.studentFlag,
          submittedAt: subTime,
          sourceTitle,
          courseId: origin.courseId,
          courseName: origin.courseName,
        });
      });
    }

    const cards = [];
    const includeResolved = params?.includeResolved !== false && params?.includeResolved !== 'false';
    for (const [qid, b] of byQid.entries()) {
      if (!b.hadWrongOrUnsure || b.rounds.length === 0) continue;
      if (params?.knowledge && !b.q.knowledge.includes(String(params.knowledge))) continue;
      const firstRound = b.rounds[0];
      const lastRound = b.rounds.at(-1);
      const resolved = Boolean(lastRound.correct && lastRound.studentFlag !== 'unsure');
      if (!includeResolved && resolved) continue;
      cards.push({
        ...b.origin,
        questionId: qid,
        type: b.q.type,
        difficulty: b.q.difficulty,
        knowledge: b.q.knowledge,
        stemMd: b.q.stemMd,
        ...(b.q.options ? { options: b.q.options } : {}),
        answers: b.q.answers,
        solutionMd: b.q.solutionMd,
        answerText: b.latestAnswerText,
        firstCorrect: firstRound.correct,
        resolved,
        firstAt: firstRound.submittedAt,
        lastAt: lastRound.submittedAt,
        rounds: b.rounds,
        wrongCount: b.rounds.filter((r) => !r.correct && r.answered).length,
        correctCount: b.rounds.filter((r) => r.correct).length,
        pendingCount: b.pendingCount,
        originUnitId: b.q.unitId || null,
        originUnitTitle: b.origin.unitTitle || b.origin.assignmentTitle || null,
      });
    }
    return cards.sort((a, b) => b.lastAt.localeCompare(a.lastAt) || a.questionId.localeCompare(b.questionId));
  }

  function buildStudentNotebook(actor, questionId) {
    return { questionId: String(questionId || 'q_1'), rounds: [] };
  }

  return {
    describeRunOrigin,
    inspectSlotState,
    resolveRunTimestamps,
    readRunMetaJson,
    writeRunMetaJson,
    buildTeacherAttemptDetail,
    buildPendingMarks,
    buildStudentRecords,
    buildStudentWrongQuestions,
    buildStudentNotebook,
  };
}
