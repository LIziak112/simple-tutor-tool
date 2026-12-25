import { studentAnswerFromScalar } from '@tutor/contract';
import { createHash, randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { evaluateDeterministicSlot, append, buildSkeleton } from '../../../packages/ownclass-l2/kernel.mjs';
import { transaction } from '../../../packages/ownclass-l1/assets.mjs';
import { resolveIsoTimestamp, safeJsonParse } from './portal-readonly-util.mjs';
import { lockedQuestions } from './portal-locked-questions.mjs';

const sha256Hex = (val) => createHash('sha256').update(val).digest('hex');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function renderMinimalInkPng(hasStrokes = true) {
  const w = 16;
  const h = 16;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y += 1) {
    const rowOff = y * (1 + w * 3);
    raw[rowOff] = 0;
    for (let x = 0; x < w; x += 1) {
      const px = rowOff + 1 + x * 3;
      const isStrokePixel = hasStrokes && x === y && x >= 3 && x <= 12;
      raw[px] = isStrokePixel ? 0x14 : 0xf1;
      raw[px + 1] = isStrokePixel ? 0x17 : 0xef;
      raw[px + 2] = isStrokePixel ? 0x1f : 0xe9;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}


function parseSlotIndex(nodeId) {
  if (typeof nodeId !== 'string') return -1;
  const m = /^node_(\d+)$/.exec(nodeId);
  if (m) return Number(m[1]);
  const n = Number(nodeId);
  return Number.isInteger(n) && n >= 0 ? n : -1;
}

export { parseSlotIndex, renderMinimalInkPng, sha256Hex };
export function createKernelProjectionEngine({ db, stores, core, projections, uuidMapper }) {
  const { toContractUuid, fromContractUuid } = uuidMapper;
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  // 语句只属于当前连接。每次读取仍重新绑定参数并执行，能看到事务内的写入和回滚。
  function fixedRead(sql) {
    let statement;
    return (...args) => {
      statement ??= db.prepare(sql);
      return statement.get(...args);
    };
  }
  const pageByKey = fixedRead('SELECT rev, content FROM oc_pages WHERE run=? AND slot=? AND layer=?');
  const draftBySlot = fixedRead('SELECT * FROM participant_draft_meta WHERE run=? AND slot=?');

  function readJsonPage(runId, slot, layer) {
    const row = pageByKey(runId, slot, layer);
    return {
      rev: row ? Number(row.rev) || 0 : 0,
      raw: row?.content ?? '',
      data: safeJsonParse(row?.content, null),
    };
  }

  function writeJsonPage(runId, slot, layer, nextRev, obj) {
    const text = typeof obj === 'string' ? obj : JSON.stringify(obj);
    run(
      `INSERT INTO oc_pages(run, slot, layer, rev, content) VALUES(?,?,?,?,?)
       ON CONFLICT(run, slot, layer) DO UPDATE SET rev=excluded.rev, content=excluded.content`,
      runId,
      slot,
      layer,
      nextRev,
      text,
    );
  }

  function checkErasureTombstone(spaceId, runId, studentId) {
    let erasures = [];
    try {
      erasures = stores.store.listAllErasures();
    } catch {
      erasures = [];
    }
    let maxSubjectSeq = 0;
    for (const e of erasures) {
      if (e.scope?.kind === 'run' && e.scope.runId === runId) {
        return { erased: true, tombstone: { kind: 'run_erased', runId }, originErasureSeq: maxSubjectSeq };
      }
      if (e.scope?.kind === 'space' && e.scope.spaceId === spaceId) {
        return { erased: true, tombstone: { kind: 'run_erased', runId }, originErasureSeq: maxSubjectSeq };
      }
      if (e.scope?.kind === 'subject' && e.scope.learnerOpaqueId === studentId) {
        maxSubjectSeq = Math.max(maxSubjectSeq, Number(e.scope.erasedThroughSeq || e.erasureSeq || 0));
      }
    }
    return { erased: false, tombstone: null, originErasureSeq: maxSubjectSeq };
  }

  const runById = fixedRead(
    `SELECT r.*, l.weights AS lock_weights,
            c.policy_json AS cohort_policy_json, c.released AS cohort_released, c.deadline_ms AS cohort_deadline_ms, c.entity_id AS cohort_entity_id
     FROM oc_runs r
     JOIN snapshot_locks l ON l.lock_id = r.lock AND l.space_id = r.space
     LEFT JOIN cohort_sessions c ON c.cohort_id = r.cohort_id AND c.space_id = r.space
     WHERE r.space = ? AND r.id = ?`,
  );

  function resolveRunRow(spaceId, rawOrUuid) {
    const raw = String(rawOrUuid || '');
    const direct = runById(spaceId, raw);
    if (direct) return direct;
    const mapped = fromContractUuid(raw);
    if (!mapped || mapped === rawOrUuid) return null;
    return runById(spaceId, mapped) ?? null;
  }

  function extractRunQuestions(runRow) {
    return lockedQuestions(db, runRow);
  }

  function readLedgerMeta(runId, slotCount) {
    const out = [];
    for (let i = 0; i < slotCount; i += 1) {
      const exam = readJsonPage(runId, i, 'exam');
      const round = readJsonPage(runId, i, 'round');
      const red = readJsonPage(runId, i, 'red');
      const book = readJsonPage(runId, i, 'book');
      const draftMeta = draftBySlot(runId, i);
      out.push({ exam, round, red, book, draftMeta });
    }
    return out;
  }

  function buildRunSpecAndView(actor, runRow, portalRole = 'student', questions = extractRunQuestions(runRow)) {
    const st = safeJsonParse(runRow.state, { phase: 'NOT_STARTED', slots: [] });
    const pol = safeJsonParse(runRow.cohort_policy_json, {});
    const ledgers = readLedgerMeta(runRow.id, questions.length);
    const isTeacherView = portalRole === 'teacher' && (actor.role === 'teacher' || actor.role === 'personal');
    const sealed = st.phase === 'SUBMITTED_FROZEN' || st.phase === 'RELEASED';
    const deadlineMs = runRow.deadline_override_ms ?? runRow.cohort_deadline_ms ?? null;
    const deadlinePassed = Number.isFinite(deadlineMs) && deadlineMs !== null ? Date.now() > deadlineMs : false;
    const answersReleased =
      isTeacherView ||
      st.phase === 'RELEASED' ||
      (sealed && pol.disclosure !== 'on_cohort_release') ||
      (pol.disclosure === 'on_cohort_release' && (runRow.cohort_released === 1 || deadlinePassed));

    const nodesSpec = [];
    const publicItems = [];
    const nodesView = {};
    const teacherReview = {};
    const historicalReview = {};
    let submittedNodes = 0;
    let explicitBlankNodes = 0;
    let objectiveCorrect = 0;
    let pendingEval = 0;
    let totalRunSeq = 1;

    questions.forEach((q, idx) => {
      const nodeId = `node_${idx}`;
      const slotId = 'slot_0';
      const itemId = `item_${runRow.id}_${idx}`.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 96);
      const itemVersion = 'v1';
      const slotState = st.slots[idx] ?? { kind: q.slotKind, epoch: 0, bp: null, submitted: false };
      const ledger = ledgers[idx];
      const examObj = ledger.exam.data && typeof ledger.exam.data === 'object' ? ledger.exam.data : {};
      totalRunSeq += ledger.exam.rev + ledger.round.rev + ledger.red.rev + ledger.book.rev;

      const acceptKinds = ['scalar', 'explicit_blank', 'artifact_ref'];
      nodesSpec.push({
        nodeId,
        materialRefs: [],
        slots: [
          {
            slotId,
            itemRef: { itemId, version: itemVersion },
            acceptKinds,
            artifactDriverId: 'ownclass.ink',
          },
        ],
      });

      publicItems.push({
        itemId,
        version: itemVersion,
        kind: `ownclass.question.${q.type}`,
        visibility: 'public',
        contentHash: `sha256:jcs-v1:${sha256Hex(`${itemId}:${q.publicStemMd}`)}`,
        publicPayload: {
          id: q.id,
          questionType: q.type,
          type: q.type,
          stemMd: q.publicStemMd,
          ...q.publicFields,
          ...(q.options ? { options: q.options } : {}),
          difficulty: q.difficulty,
          knowledge: q.knowledge,
        },
      });

      const deliveries = Array.isArray(examObj.deliveries) ? [...examObj.deliveries] : [];
      if (deliveries.length === 0 && (slotState.submitted || sealed)) {
        const fallbackDeliveryId = `del_${runRow.id}_${idx}_1`.replace(/[^A-Za-z0-9_.:-]/g, '_');
        const draftVal = examObj.draftValue;
        const payload =
          draftVal !== undefined && draftVal !== null && String(draftVal).trim() !== ''
            ? { kind: 'scalar', value: draftVal }
            : { kind: 'explicit_blank' };
        deliveries.push({
          envelopeVersion: 1,
          payloadVersion: 1,
          factId: fallbackDeliveryId,
          runSeq: idx + 1,
          runId: runRow.id,
          operationId: `op_${fallbackDeliveryId}`,
          payloadHash: `sha256:jcs-v1:${sha256Hex(JSON.stringify(payload))}`,
          actorOpaqueId: runRow.student,
          actorKind: 'learner',
          recordedAt: resolveIsoTimestamp(examObj.submittedAt || pol.createdAt),
          kind: 'delivery',
          nodeId,
          attemptId: `att_${nodeId}_1`,
          entries: [{ slotId, payload }],
          isPostReveal: false,
        });
      }
      totalRunSeq += deliveries.length;

      const latestDel = deliveries.at(-1) ?? null;
      const latestPayload = latestDel?.entries?.[0]?.payload ?? null;
      const hasDelivery = Boolean(latestDel);
      const isBlank = latestPayload?.kind === 'explicit_blank';
      if (hasDelivery && !isBlank) submittedNodes += 1;
      else if (hasDelivery && isBlank) explicitBlankNodes += 1;

      const manualVerdict = examObj.manualVerdict ?? null;
      const effectiveBp =
        manualVerdict && !manualVerdict.revoked
          ? manualVerdict.bp
          : Number.isInteger(slotState.bp)
            ? slotState.bp
            : null;
      const effectiveOutcome =
        effectiveBp === null ? undefined : effectiveBp >= 10000 ? 'correct' : effectiveBp > 0 ? 'partial' : 'incorrect';

      if (effectiveOutcome === 'correct') objectiveCorrect += 1;
      else if (hasDelivery && !isBlank && effectiveOutcome === undefined) pendingEval += 1;

      const canDiscloseNode =
        isTeacherView ||
        answersReleased ||
        (Boolean(pol.allowPerQuestionFeedback || pol.isLesson) && hasDelivery);

      let feedback;
      if (canDiscloseNode && (hasDelivery || sealed || isTeacherView)) {
        const deliveryIdForTarget = latestDel?.factId || `del_${runRow.id}_${idx}_1`.replace(/[^A-Za-z0-9_.:-]/g, '_');
        const unitTargetId = `auto_${slotId}`;
        const hasManual = Boolean(manualVerdict && !manualVerdict.revoked);
        if (hasManual) totalRunSeq += Number(manualVerdict.casRevision || 1);
        const unitVerdict = {
          target: { scope: 'slot', deliveryId: deliveryIdForTarget, slotId, unitId: unitTargetId },
          status: effectiveOutcome ? 'resolved' : 'pending',
          ...(effectiveOutcome ? { outcome: effectiveOutcome, score: effectiveBp === 10000 ? 1 : 0 } : {}),
          diagnosticTags: [],
          ...(hasManual && manualVerdict.rationale ? { rationale: manualVerdict.rationale } : {}),
          ...(hasManual
            ? {
                winningLane: 'manual',
                winningFactId: manualVerdict.factId,
                latestCasRevision: manualVerdict.casRevision || 1,
              }
            : {
                ...(effectiveOutcome ? { winningLane: 'auto' } : {}),
                latestCasRevision: manualVerdict?.casRevision || 0,
              }),
        };
        feedback = {
          verdictFields: {
            ...(effectiveOutcome ? { outcome: effectiveOutcome, score: effectiveBp === 10000 ? 1 : 0 } : {}),
            ...(hasManual && manualVerdict.rationale ? { rationale: manualVerdict.rationale } : {}),
          },
          assets: {
            ...(q.answers !== null ? { referenceAnswer: q.answers } : {}),
            ...(q.solutionMd ? { solutionMd: q.solutionMd } : {}),
          },
          unitVerdicts: [unitVerdict],
        };
        const slotKey = `${deliveryIdForTarget}:${slotId}`;
        teacherReview[slotKey] = {
          defaultUnitId: unitTargetId,
          defaultUnitLatestCasRevision: manualVerdict?.casRevision || 0,
          manualTargets: hasManual
            ? [
                {
                  unitId: unitTargetId,
                  latestCasRevision: manualVerdict.casRevision || 1,
                  activeManualFactIds: [manualVerdict.factId],
                },
              ]
            : [],
          outcome: effectiveOutcome ?? null,
          rationale: hasManual ? (manualVerdict.rationale ?? null) : null,
          hasAutoVerdict: q.slotKind === 'auto',
        };
        historicalReview[nodeId] = {
          teacherMark: hasManual ? (manualVerdict.bp >= 10000 ? 'correct' : 'wrong') : null,
          teacherComment: hasManual ? (manualVerdict.rationale ?? null) : null,
          selfReview: null,
          selfReviewAllowed: false,
        };
      }

      const allowedCommands = [];
      if (!sealed && !isTeacherView) {
        if (!hasDelivery) allowedCommands.push('submit_delivery');
        else allowedCommands.push('amend_delivery');
        allowedCommands.push('request_hint');
      }
      if (isTeacherView && (hasDelivery || sealed)) {
        allowedCommands.push('record_verdict');
      }

      const activeAmendTargetsBySlot =
        !sealed && latestDel ? { [slotId]: latestDel.factId } : undefined;

      nodesView[nodeId] = {
        nodeId,
        active: !sealed,
        unlocked: true,
        completed: hasDelivery || sealed,
        hasPendingEval: hasDelivery && !isBlank && effectiveOutcome === undefined,
        attemptCount: deliveries.length > 0 ? 1 : 0,
        ...(deliveries.length > 0 ? { currentOpenAttemptId: `att_${nodeId}_1` } : {}),
        canStartNewAttempt: deliveries.length === 0 && !sealed,
        ...(activeAmendTargetsBySlot ? { activeAmendTargetsBySlot } : {}),
        allowedCommands,
        attempts:
          deliveries.length > 0
            ? [{ attemptId: `att_${nodeId}_1`, sequence: 1, deliveries }]
            : [],
        ...(feedback ? { feedback } : {}),
      };
    });

    const unansweredNodes = Math.max(0, questions.length - submittedNodes - explicitBlankNodes);
    const policyRevision = (runRow.cohort_released === 1 ? 2 : 1) + (st.phase === 'RELEASED' ? 2 : sealed ? 1 : 0);
    const view = {
      runId: runRow.id,
      runCompleted: sealed,
      deadlinePassed,
      ...(deadlineMs ? { effectiveDeadline: resolveIsoTimestamp(deadlineMs) } : {}),
      policyRevision,
      deadlineRevision: 1,
      projectionVersion: {
        restoreIncarnation: 1,
        runSeq: totalRunSeq,
        policyRevision,
        deadlineRevision: 1,
        authContextEpoch: 1,
      },
      progress: {
        totalRequiredNodes: questions.length,
        submittedNodes,
        explicitBlankNodes,
        unansweredNodes,
      },
      ...((isTeacherView || (sealed && answersReleased))
        ? {
            summary: {
              summaryBasis: 'all_nodes',
              numerator: objectiveCorrect,
              denominator: questions.length,
              breakdown: {
                objectiveCorrect,
                selfAuthoredPassed: 0,
                pendingEval,
                postRevealOnly: 0,
                explicitBlank: explicitBlankNodes,
                unanswered: unansweredNodes,
              },
            },
          }
        : {}),
      nodes: nodesView,
    };

    return {
      spec: {
        specId: `spec_${runRow.lock}`.replace(/[^A-Za-z0-9_.:-]/g, '_'),
        version: '1.0.0',
        nodes: nodesSpec,
      },
      publicItems,
      view,
      teacherReview,
      historicalReview,
      questions,
      ledgers,
      answersReleased,
      sealed,
    };
  }

  function applyTeacherSlotVerdict({ runRow, asTeacher, slotIdx, bp, rationale, opId, questions }) {
    const curPage = readJsonPage(runRow.id, slotIdx, 'exam');
    const curObj = curPage.data && typeof curPage.data === 'object' ? curPage.data : {};
    if (curObj.manualVerdict?.operationId === opId && !curObj.manualVerdict.revoked) {
      return {
        factId: curObj.manualVerdict.factId,
        casRevision: curObj.manualVerdict.casRevision,
        runSeq: curObj.manualVerdict.casRevision,
      };
    }
    const nextCas = (Number(curObj.manualVerdict?.casRevision) || 0) + 1;
    const factId = `vrd_${runRow.id}_${slotIdx}_${nextCas}`.replace(/[^A-Za-z0-9_.:-]/g, '_');

    transaction(db, () => {
      writeJsonPage(runRow.id, slotIdx, 'exam', curPage.rev + 1, {
        ...curObj,
        manualVerdict: {
          factId,
          operationId: opId,
          casRevision: nextCas,
          bp,
          outcome: bp >= 10000 ? 'correct' : 'incorrect',
          rationale,
          revoked: false,
          gradedBy: asTeacher.id,
          gradedAt: new Date().toISOString(),
        },
      });
      if (rationale) {
        const redCur = readJsonPage(runRow.id, slotIdx, 'red');
        const redObj = redCur.data && typeof redCur.data === 'object' ? redCur.data : {};
        writeJsonPage(runRow.id, slotIdx, 'red', redCur.rev + 1, {
          ...redObj,
          teacherComment: rationale,
          teacherBp: bp,
          updatedAt: new Date().toISOString(),
        });
      }

      const freshRun = resolveRunRow(runRow.space, runRow.id);
      const st = safeJsonParse(freshRun.state, { phase: 'SUBMITTED_FROZEN', published: false, slots: [] });
      if (st.slots[slotIdx]) {
        const epoch = st.slots[slotIdx].epoch ?? 0;
        let attemptSeq = get(
          'SELECT seq FROM oc_marks WHERE run=? AND slot=? AND attempt IS NULL ORDER BY seq DESC LIMIT 1',
          runRow.id,
          slotIdx,
        )?.seq;
        if (!attemptSeq) {
          const attSkel = buildSkeleton({
            kind: 'Attempt',
            spaceId: runRow.space,
            slot: slotIdx,
            errataEpoch: epoch,
            envelope: { authority: 'student', exposure: 0, ai: 0, container: 'assignment' },
          });
          attemptSeq = append(db, {
            eventId: `evt:att:${runRow.id}:${slotIdx}:${randomUUID()}`,
            lockId: runRow.lock,
            spaceId: runRow.space,
            actorRole: 'student',
            errataEpoch: epoch,
            conceptIds: [],
            occurred: Date.now(),
            bp: null,
            skeleton: attSkel,
            payload: JSON.stringify({ synthesizedOnGrade: true, slot: slotIdx }),
          });
          run('INSERT INTO event_links VALUES(?,?,?)', attemptSeq, runRow.id, runRow.student);
          run('INSERT INTO oc_marks VALUES(?,?,?,NULL,?,0)', runRow.id, attemptSeq, slotIdx, epoch);
        }

        const evalSkel = buildSkeleton({
          kind: 'Evaluate',
          spaceId: runRow.space,
          slot: slotIdx,
          errataEpoch: epoch,
          graderId: 'ownclass.teacher-rubric',
          ruleVersion: '2.2.0',
          parentSeqs: [attemptSeq],
          envelope: { authority: 'teacher', authorityWeight: 9, exposure: 0, ai: 0, container: 'assignment' },
        });
        const evalSeq = append(db, {
          eventId: `evt:grade:${factId}:${randomUUID().slice(0, 8)}`,
          lockId: runRow.lock,
          spaceId: runRow.space,
          actorRole: 'teacher',
          errataEpoch: epoch,
          graderId: 'ownclass.teacher-rubric',
          ruleVersion: '2.2.0',
          conceptIds: [],
          occurred: Date.now(),
          bp,
          skeleton: evalSkel,
          payload: JSON.stringify({ factId, rationale, bp }),
        });
        run('INSERT INTO event_links VALUES(?,?,?)', evalSeq, runRow.id, asTeacher.id);
        run('INSERT INTO oc_marks VALUES(?,?,?,?,?,1)', runRow.id, evalSeq, slotIdx, attemptSeq, epoch);

        st.slots[slotIdx].bp = bp;
        st.slots[slotIdx].submitted = true;
        st.slots[slotIdx].needs_human_recheck = false;
      }

      const pol = safeJsonParse(freshRun.cohort_policy_json, {});
      const shouldAutoPublish = pol.disclosure !== 'on_cohort_release' || freshRun.cohort_released === 1;
      if (shouldAutoPublish) st.published = true;
      const allGraded = st.slots.length > 0 && st.slots.every((s) => Number.isInteger(s.bp));
      if (['SUBMITTED_FROZEN', 'RELEASED'].includes(st.phase) && st.published && allGraded) {
        st.phase = 'RELEASED';
      }
      const weights = safeJsonParse(freshRun.lock_weights, []);
      const finalScore =
        st.phase === 'RELEASED' && weights.length === st.slots.length
          ? Math.round(st.slots.reduce((acc, s, idx) => acc + (s.bp ?? 0) * weights[idx], 0) / 10000)
          : null;
      run('UPDATE oc_runs SET state=?, score=? WHERE id=?', JSON.stringify(st), finalScore, runRow.id);

      const targetKey = safeJsonParse(freshRun.target, [])[2];
      const qIds = questions.map((q) => q.id).filter(Boolean);
      for (const qid of qIds) {
        const dep = JSON.stringify([runRow.space, runRow.student, qid]);
        run('INSERT OR IGNORE INTO oc_deps VALUES(?,?)', runRow.id, dep);
      }
      projections.bumpGapTargets(runRow.space, runRow.student, [targetKey, ...qIds].filter(Boolean));
    });
    projections.drainFacets();
    return { factId, casRevision: nextCas, runSeq: nextCas };
  }

  function revokeTeacherSlotVerdict({ runRow, hitSlot, questions }) {
    const curPage = readJsonPage(runRow.id, hitSlot, 'exam');
    const curObj = curPage.data && typeof curPage.data === 'object' ? curPage.data : {};
    const nextCas = (Number(curObj.manualVerdict?.casRevision) || 0) + 1;
    const factId = `rev_${runRow.id}_${hitSlot}_${nextCas}`.replace(/[^A-Za-z0-9_.:-]/g, '_');

    transaction(db, () => {
      writeJsonPage(runRow.id, hitSlot, 'exam', curPage.rev + 1, {
        ...curObj,
        manualVerdict: {
          ...(curObj.manualVerdict ?? {}),
          casRevision: nextCas,
          revoked: true,
          revokedAt: new Date().toISOString(),
        },
      });
      const freshRun = resolveRunRow(runRow.space, runRow.id);
      const st = safeJsonParse(freshRun.state, { phase: 'SUBMITTED_FROZEN', published: false, slots: [] });
      if (st.slots[hitSlot]) {
        const q = questions[hitSlot];
        let fallbackBp = null;
        if (q?.slotKind === 'auto' && q.answers !== null) {
          const latestAns = curObj.deliveries?.at(-1)?.entries?.[0]?.payload?.value ?? curObj.draftValue ?? null;
          fallbackBp = evaluateDeterministicSlot(q, studentAnswerFromScalar(q.type, latestAns) ?? undefined).bp;
        }
        st.slots[hitSlot].bp = fallbackBp;
        if (fallbackBp === null && st.phase === 'RELEASED') {
          st.phase = 'SUBMITTED_FROZEN';
        }
      }
      const weights = safeJsonParse(freshRun.lock_weights, []);
      const finalScore =
        st.phase === 'RELEASED' && weights.length === st.slots.length
          ? Math.round(st.slots.reduce((acc, s, idx) => acc + (s.bp ?? 0) * weights[idx], 0) / 10000)
          : null;
      run('UPDATE oc_runs SET state=?, score=? WHERE id=?', JSON.stringify(st), finalScore, runRow.id);
    });
    projections.drainFacets();
    return { factId, casRevision: nextCas, runSeq: nextCas };
  }

  return {
    readJsonPage,
    writeJsonPage,
    checkErasureTombstone,
    resolveRunRow,
    extractRunQuestions,
    readLedgerMeta,
    buildRunSpecAndView,
    applyTeacherSlotVerdict,
    revokeTeacherSlotVerdict,
    toContractUuid,
  };
}
