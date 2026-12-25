import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { readRunAccess, readRunSettlement } from '../../../packages/ownclass-l3/flow.mjs';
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
  const match = /^(?:node_)?(0|[1-9]\d*)$/.exec(nodeId);
  return match && Number.isSafeInteger(Number(match[1])) ? Number(match[1]) : -1;
}

export { parseSlotIndex, renderMinimalInkPng, sha256Hex };
export function createKernelProjectionEngine({ db, stores, uuidMapper }) {
  const { toContractUuid, fromContractUuid } = uuidMapper;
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
    const ledgers = readLedgerMeta(runRow.id, questions.length);
    const isTeacherView = portalRole === 'teacher' && (actor.role === 'teacher' || actor.role === 'personal');
    const reader = { space: actor.space, id: actor.id, role: isTeacherView ? 'teacher' : 'student' };
    const settlement = readRunSettlement(db, reader, runRow.id);
    const access = readRunAccess(db, reader, runRow.id);
    const { deadlineMs, deadlinePassed, deadlineRevision, policyRevision } = access;
    const sealed = access.phase === 'SUBMITTED_FROZEN' || access.effectiveReleased;
    const answersReleased = isTeacherView || access.effectiveReleased;

    const nodesSpec = [];
    const publicItems = [];
    const nodesView = {};
    const teacherReview = {};
    const historicalReview = {};
    let submittedNodes = 0;
    let explicitBlankNodes = 0;
    let objectiveCorrect = 0;
    let totalRunSeq = 1;

    questions.forEach((q, idx) => {
      const nodeId = `node_${idx}`;
      const slotId = 'slot_0';
      const itemId = `item_${runRow.id}_${idx}`.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 96);
      const itemVersion = 'v1';
      const slotState = settlement.slots[idx];
      const permission = access.slots[idx];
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

      const deliveries = slotState.submitted && Array.isArray(examObj.deliveries) ? examObj.deliveries : [];
      totalRunSeq += deliveries.length;
      const latestDel = deliveries.at(-1);
      const hasDelivery = Boolean(latestDel);
      if (slotState.explicitBlank) explicitBlankNodes += 1;
      else if (slotState.submitted) submittedNodes += 1;

      const bp = slotState.bp;
      const outcome = bp == null ? undefined : bp === 10000 ? 'correct' : bp > 0 ? 'partial' : 'incorrect';
      if (outcome === 'correct') objectiveCorrect += 1;

      let feedback;
      if (permission.canReadFeedback) {
        const manual = answersReleased ? examObj.manualVerdict : null;
        const hasManual = slotState.winningChannel === 'human' && manual && !manual.revoked;
        const revision = manual?.casRevision ?? 0;
        totalRunSeq += revision;
        const verdictFields = {
          ...(outcome ? { outcome, score: bp / 10000 } : {}),
          ...(hasManual && manual.rationale ? { rationale: manual.rationale } : {}),
        };
        const unitId = `auto_${slotId}`;
        feedback = {
          verdictFields,
          assets: {
            ...(q.answers !== null ? { referenceAnswer: q.answers } : {}),
            ...(q.solutionMd ? { solutionMd: q.solutionMd } : {}),
          },
          unitVerdicts: latestDel ? [{
            target: { scope: 'slot', deliveryId: latestDel.factId, nodeId, slotId, unitId },
            status: outcome ? 'resolved' : 'pending',
            ...verdictFields,
            diagnosticTags: [],
            ...(answersReleased && outcome ? { winningLane: slotState.winningChannel === 'human' ? 'manual' : 'auto' } : {}),
            ...(hasManual ? { winningFactId: manual.factId } : {}),
            latestCasRevision: revision,
          }] : [],
        };
        if (latestDel) {
          teacherReview[`${latestDel.factId}:${slotId}`] = {
            defaultUnitId: unitId,
            defaultUnitLatestCasRevision: revision,
            manualTargets: hasManual ? [{ unitId, latestCasRevision: revision, activeManualFactIds: [manual.factId] }] : [],
            outcome: outcome ?? null,
            rationale: verdictFields.rationale ?? null,
            hasAutoVerdict: slotState.scoreAuto != null,
          };
        }
        historicalReview[nodeId] = {
          teacherMark: hasManual && outcome !== 'partial' ? (bp === 10000 ? 'correct' : 'wrong') : null,
          teacherComment: verdictFields.rationale ?? null,
          selfReview: null,
          selfReviewAllowed: false,
        };
      }

      const allowedCommands = [];
      if (permission.canSubmit) allowedCommands.push('submit_delivery');
      if (permission.canAmend && hasDelivery) allowedCommands.push('amend_delivery');
      if (permission.canHint) allowedCommands.push('request_hint');
      if (isTeacherView && hasDelivery && access.allowedCommands.includes('grade')) {
        allowedCommands.push('record_verdict');
      }

      const activeAmendTargetsBySlot =
        permission.canAmend && latestDel ? { [slotId]: latestDel.factId } : undefined;

      nodesView[nodeId] = {
        nodeId,
        active: access.phase === 'IN_PROGRESS',
        unlocked: true,
        completed: hasDelivery || sealed,
        hasPendingEval: slotState.submitted && bp === null,
        attemptCount: deliveries.length > 0 ? 1 : 0,
        ...(deliveries.length > 0 ? { currentOpenAttemptId: `att_${nodeId}_1` } : {}),
        canStartNewAttempt: permission.canSubmit,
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
    const view = {
      runId: runRow.id,
      runCompleted: sealed,
      deadlinePassed: deadlinePassed || access.phase === 'LOCKED_EXPIRED',
      ...(deadlineMs !== null ? { effectiveDeadline: resolveIsoTimestamp(deadlineMs) } : {}),
      policyRevision,
      deadlineRevision,
      projectionVersion: {
        restoreIncarnation: 1,
        runSeq: totalRunSeq,
        policyRevision,
        deadlineRevision,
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
                pendingEval: settlement.pendingCount,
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
      canSeal: access.allowedCommands.includes('seal'),
      sealed,
    };
  }

  return {
    readJsonPage,
    writeJsonPage,
    checkErasureTombstone,
    resolveRunRow,
    extractRunQuestions,
    readLedgerMeta,
    buildRunSpecAndView,
    toContractUuid,
  };
}
