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
import { readLinkedEvent, readRunSettlement } from '../../../packages/ownclass-l3/flow.mjs';
import { readQuestionGaps } from '../../../packages/ownclass-l4/projections.mjs';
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

function percent(bp) {
  return bp == null ? null : Math.round(bp / 100);
}

function attemptResult({ phase, slots, evaluationStatus, score, scoreAuto, pendingCount }) {
  const sealed = phase === 'SUBMITTED_FROZEN' || phase === 'RELEASED';
  const status = !sealed ? 'draft' : evaluationStatus === 'EVALUATED' ? 'graded' : 'submitted';
  let resultCounts = null;
  if (sealed && pendingCount !== undefined) {
    let correctCount = 0, wrongCount = 0, unansweredCount = 0;
    for (const slot of slots) {
      if (!slot.submitted) unansweredCount += 1;
      else if (slot.bp === 10000) correctCount += 1;
      else if (slot.bp !== null) {
        if (slot.explicitBlank && slot.scoreManual === null) unansweredCount += 1;
        else wrongCount += 1;
      }
    }
    resultCounts = { totalCount: slots.length, correctCount, wrongCount, unansweredCount, pendingCount, pendingSelfReviewCount: 0 };
  }
  return {
    status,
    scoreAuto: sealed ? percent(scoreAuto) : null,
    scoreFinal: status === 'graded' ? percent(score) : null,
    pendingCount: sealed ? pendingCount ?? null : 0,
    resultCounts,
  };
}

export function readTeacherResult(db, actor, runId) {
  const reader = actor.role === 'personal' ? { ...actor, role: 'teacher' } : actor;
  const settlement = readRunSettlement(db, reader, runId);
  return { settlement, result: attemptResult(settlement) };
}

function questionScore(slot, sealed) {
  if (!sealed) return { earned: null, max: 10000, verdictLabel: '未交卷' };
  if (!slot.submitted) return { earned: 0, max: 10000, verdictLabel: '未作答' };
  const earned = slot.bp;
  const verdictLabel = earned == null ? '待人工批改' : earned === 10000 ? '已判对'
    : earned > 0 ? '部分得分' : slot.explicitBlank && slot.scoreManual === null ? '未作答' : '已判错';
  return { earned, max: 10000, verdictLabel };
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

    if ((pol.sourceType === 'course' && courseId) || pol.sourceType === 'lesson') {
      const unitId = String(pol.unitIds?.[0] || lineage?.parent_entity_id || runRow.cohort_entity_id || 'unit_1');
      const unitTitle = String(entById.get(unitId)?.title || pol.title || unitId);
      return {
        sourceType: pol.sourceType,
        courseId,
        courseName: courseName || (courseId ? '课程练习' : null),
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

  function inspectSlotState(runRow, idx, q, ledger, slot) {
    const st = safeJsonParse(runRow.state, { phase: 'NOT_STARTED', slots: [] });
    const sealed = ['SUBMITTED_FROZEN', 'RELEASED'].includes(st.phase);
    const examObj = ledger.exam.data && typeof ledger.exam.data === 'object' ? ledger.exam.data : {};
    const roundObj = ledger.round.data && typeof ledger.round.data === 'object' ? ledger.round.data : {};
    const submitted = slot?.submitted ?? st.slots[idx].submitted;
    const deliveries = submitted && Array.isArray(examObj.deliveries) ? examObj.deliveries : [];
    const latestDel = deliveries.at(-1) ?? null;
    const latestEntry = latestDel?.entries?.[0] ?? null;
    const payload = latestEntry?.payload ?? null;

    let rawScalar = null;
    let inkRef = submitted && payload?.kind !== 'explicit_blank' ? examObj.companionInk : null;
    if (payload?.kind === 'scalar') rawScalar = payload.value;
    else if (payload?.kind === 'artifact_ref') inkRef = payload.ref;
    else if (!payload && !sealed) rawScalar = examObj.draftValue ?? null;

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
          sealed,
        )
      : { state: 'none' };

    const manual = slot?.winningChannel === 'human' && !examObj.manualVerdict?.revoked ? examObj.manualVerdict : null;
    const autoCorrect = slot?.scoreAuto == null ? null : slot.scoreAuto === 10000;
    const teacherMark = slot?.scoreManual === 10000 ? 'correct' : slot?.scoreManual === 0 ? 'wrong' : null;
    const teacherComment = manual?.rationale ?? null;
    const finalCorrect = slot?.bp == null ? null : slot.bp === 10000;
    const answered = Boolean((rawScalar !== null && String(rawScalar).trim() !== '') || ink !== null);

    return {
      deliveryId: latestDel?.factId,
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
    const { settlement, result } = readTeacherResult(db, actor, runRow.id);
    const sealed = result.status !== 'draft';
    const questions = kernelGateway.extractRunQuestions(runRow);
    const ledgers = kernelGateway.readLedgerMeta(runRow.id, questions.length);
    const prof = get('SELECT display_name FROM space_member_profiles WHERE space_id=? AND principal_id=?', actor.space, runRow.student);
    const origin = describeRunOrigin(actor.space, runRow);
    const { startedAt, submittedAt } = resolveRunTimestamps(runRow, ledgers);

    let totalActiveSec = 0;

    const detailQuestions = questions.map((q, idx) => {
      const slot = settlement.slots[idx];
      const info = inspectSlotState(runRow, idx, q, ledgers[idx], slot);
      totalActiveSec += info.activeSec;
      return {
        questionId: q.id,
        responseId: sealed && slot.submitted ? info.responseId : null,
        authoritativeScore: questionScore(slot, sealed),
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

    return {
      ok: true,
      data: {
        ...origin,
        runId: runRow.id,
        attemptId: toContractUuid(runRow.id),
        studentId: toContractUuid(runRow.student),
        studentName: String(prof?.display_name || runRow.student),
        ...result,
        correctCount: result.resultCounts?.correctCount ?? 0,
        wrongCount: result.resultCounts?.wrongCount ?? 0,
        notDoneCount: result.resultCounts?.unansweredCount ?? 0,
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

      const { settlement } = readTeacherResult(db, actor, runRow.id);
      if (!settlement.pendingCount) continue;
      const prof = get('SELECT display_name FROM space_member_profiles WHERE space_id=? AND principal_id=?', actor.space, runRow.student);
      const questions = kernelGateway.extractRunQuestions(runRow);
      const ledgers = kernelGateway.readLedgerMeta(runRow.id, questions.length);
      const { submittedAt, startedAt } = resolveRunTimestamps(runRow, ledgers);

      questions.forEach((q, idx) => {
        const slot = settlement.slots[idx];
        if (!slot.submitted || slot.kind !== 'manual' || slot.bp !== null) return;
        const info = inspectSlotState(runRow, idx, q, ledgers[idx], slot);
        const page = ledgers[idx].exam.data;
        const delivery = page?.deliveries?.at(-1);
        const nodeId = `node_${idx}`;
        if (!delivery || delivery.runId !== runRow.id || delivery.nodeId !== nodeId ||
            delivery.entries?.length !== 1 || !delivery.entries[0].slotId) return;
        const { slotId } = delivery.entries[0];
        const latestCasRevision = page.manualVerdict == null ? 0 : page.manualVerdict.casRevision;
        marks.push({
          ...origin,
          id: `${delivery.factId}:${slotId}`,
          responseId: info.responseId,
          attemptId: toContractUuid(runRow.id),
          runId: runRow.id,
          questionId: q.id,
          nodeId,
          deliveryId: delivery.factId,
          slotId,
          targetUnitId: `auto_${slotId}`,
          latestCasRevision,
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

  function studentRecord(actor, runRow, origin, ledgers) {
    const settlement = readRunSettlement(db, actor, runRow.id);
    const { status, scoreFinal, pendingCount, resultCounts } = attemptResult(settlement);
    const { startedAt, submittedAt } = resolveRunTimestamps(runRow, ledgers);
    const answersReleased = status === 'draft' || settlement.effectiveReleased;
    return {
      ...origin,
      attemptId: toContractUuid(runRow.id),
      runId: runRow.id,
      status,
      score: scoreFinal,
      pendingCount,
      pendingSelfReviewCount: answersReleased ? 0 : null,
      wrongCount: resultCounts?.wrongCount ?? null,
      unansweredCount: resultCounts?.unansweredCount ?? null,
      resultCounts,
      answersReleased,
      startedAt,
      submittedAt,
      lastActivityAt: submittedAt || startedAt,
    };
  }

  function buildStudentContext(actor, attemptId, { includeQuestionFacts = false } = {}) {
    if (!['student', 'personal'].includes(actor.role) || typeof attemptId !== 'string') return null;
    const runRow = kernelGateway.resolveRunRow(actor.space, attemptId);
    if (!runRow || runRow.student !== actor.id) return null;
    const state = JSON.parse(runRow.state);
    if (state.phase === 'NOT_STARTED') return null;
    const reader = actor.role === 'personal' ? { ...actor, role: 'student' } : actor;
    const ledgers = kernelGateway.readLedgerMeta(runRow.id, state.slots.length);
    const record = studentRecord(reader, runRow, describeRunOrigin(actor.space, runRow), ledgers);
    if (!includeQuestionFacts) return record;
    const questionFacts = kernelGateway.extractRunQuestions(runRow).map((q, idx) => {
      const info = inspectSlotState(runRow, idx, q, ledgers[idx]);
      return {
        nodeId: `node_${idx}`,
        questionId: q.id,
        questionKey: q.id,
        questionRevisionId: info.responseId,
        studentFlag: info.studentFlag,
        changeCount: info.changeCount,
        ink: info.ink,
        ...(info.scratchEvidence ? { scratchEvidence: info.scratchEvidence } : {}),
      };
    });
    return { ...record, questionFacts };
  }

  function buildStudentRecords(actor, params = {}) {
    const rows = all(
      `SELECT r.*, c.policy_json AS cohort_policy_json, c.entity_id AS cohort_entity_id
       FROM oc_runs r
       LEFT JOIN cohort_sessions c ON c.cohort_id = r.cohort_id AND c.space_id = r.space
       WHERE r.space = ? AND r.student = ?
       ORDER BY r.id DESC`,
      actor.space,
      actor.id,
    );
    const records = [];
    for (const runRow of rows) {
      const st = JSON.parse(runRow.state);
      if (st.phase === 'NOT_STARTED') continue;
      const origin = describeRunOrigin(actor.space, runRow);
      if (params?.sourceType && params.sourceType !== origin.sourceType) continue;
      if (params?.courseId && params.courseId !== origin.courseId) continue;
      if (params?.assignmentId && params.assignmentId !== origin.assignmentId) continue;
      const ledgers = kernelGateway.readLedgerMeta(runRow.id, st.slots.length);
      const record = studentRecord(actor, runRow, origin, ledgers);
      if (!params?.status || params.status === record.status) records.push(record);
    }
    const offset = Math.max(0, Number(params?.offset) || 0);
    const limit = Math.min(200, Math.max(1, Number(params?.limit) || 50));
    return { records: records.slice(offset, offset + limit), total: records.length };
  }

  function buildStudentWrongQuestions(actor, params = {}) {
    const includeCleared = params?.includeResolved !== false && params?.includeResolved !== 'false';
    const gaps = readQuestionGaps(db, actor, { includeCleared });
    const runs = new Map();

    function releasedRun(id) {
      if (runs.has(id)) return runs.get(id);
      const row = kernelGateway.resolveRunRow(actor.space, id);
      if (!row || row.id !== id || row.student !== actor.id) throw new Error('INVALID_OR_DENIED');
      const state = JSON.parse(row.state);
      if (state.phase !== 'RELEASED') throw new Error('PROJECTION_CATCHUP_PENDING');
      const origin = describeRunOrigin(actor.space, row);
      const sourceTitle = origin.sourceType === 'assignment'
        ? origin.assignmentTitle || '练习作业'
        : `${origin.unitTitle || '错题重练'} · 第 ${origin.attemptNo} 次`;
      const run = { row, state, origin, sourceTitle, questions: kernelGateway.extractRunQuestions(row) };
      runs.set(id, run);
      return run;
    }

    function readRound(targetKey, { runId, slot, attemptSeq, bp, seq }) {
      const { row, state, questions, origin, sourceTitle } = releasedRun(runId);
      const q = questions[slot];
      const target = state.slots[slot]?.questionKey ?? JSON.parse(row.target)[2];
      if (!q || target !== targetKey || !get('SELECT 1 FROM event_links WHERE run=? AND seq=?', runId, attemptSeq)) {
        throw new Error('EVENT_CONFLICT');
      }
      // 归约策略可能选中较早的一次作答，题目、作答和时间必须指向同一条证据。
      const { skeleton, payload } = readLinkedEvent(db, attemptSeq);
      if (skeleton.kind !== 'Attempt' || skeleton.slot !== slot || skeleton.lockId !== row.lock) {
        throw new Error('EVENT_CONFLICT');
      }
      const entry = payload?.entries?.[0]?.payload;
      const answer = entry ? entry.value : payload?.body?.cmd?.answer;
      const answerText = formatAnswerDisplayText(answer);
      return {
        seq, q, origin, answerText,
        round: {
          attemptId: toContractUuid(runId),
          sourceType: origin.sourceType,
          correct: bp === 10000,
          answered: entry?.kind === 'artifact_ref' || answerText !== null,
          studentFlag: skeleton.envelope.studentFlag ?? null,
          submittedAt: new Date(skeleton.occurredAt).toISOString(),
          sourceTitle,
          courseId: origin.courseId,
          courseName: origin.courseName,
        },
      };
    }

    const cards = [];
    for (const gap of gaps) {
      const entries = gap.whyTrace.filter(item => item.type !== 'calibrate').map(item => readRound(gap.targetKey, item));
      if (!entries.length) continue;
      const { q, origin, answerText, seq } = entries.at(-1);
      if (params?.knowledge && !q.knowledge.includes(String(params.knowledge))) continue;
      const rounds = entries.map(item => item.round);
      const card = {
        ...origin,
        questionId: q.id,
        type: q.type,
        difficulty: q.difficulty,
        knowledge: q.knowledge,
        stemMd: q.stemMd,
        ...(q.options ? { options: q.options } : {}),
        answers: q.answers,
        solutionMd: q.solutionMd,
        answerText,
        firstCorrect: rounds[0].correct,
        resolved: ['cleared', 'slip_exempt', 'shelved'].includes(gap.status),
        firstAt: rounds[0].submittedAt,
        lastAt: rounds.at(-1).submittedAt,
        rounds,
        wrongCount: rounds.filter(r => !r.correct && r.answered).length,
        correctCount: rounds.filter(r => r.correct).length,
        pendingCount: 0,
        originUnitId: q.unitId,
        originUnitTitle: origin.unitTitle || origin.assignmentTitle || null,
      };
      cards.push({ seq, card });
    }
    return cards.sort((a, b) => b.seq - a.seq).map(item => item.card);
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
    buildStudentContext,
    buildStudentRecords,
    buildStudentWrongQuestions,
    buildStudentNotebook,
  };
}
