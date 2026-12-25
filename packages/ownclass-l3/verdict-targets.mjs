import { readPage, writePage } from './delivery.mjs';
import { conflict } from './receipts.mjs';
import { bindRuleEpochs } from './marks.mjs';

const missing = () => { throw new Error('MISSING_VERDICT'); };
const invalid = () => { throw new Error('INVALID_OR_DENIED'); };

export function verdictId(runId, slot, revision) {
  return ('vrd_' + runId + '_' + slot + '_' + revision).replace(/[^A-Za-z0-9_.:-]/g, '_');
}

export function checkRevision(expected, previous, first) {
  if (first && (expected === undefined || expected === 'append_only')) return;
  if (!Number.isSafeInteger(expected) || expected < 0) invalid();
  if (expected !== previous) conflict();
}

export function targetSlot(get, row, target) {
  if (target?.scope !== 'slot' || !target.deliveryId || !target.slotId ||
      !Object.keys(target).every(k => ['scope', 'deliveryId', 'slotId', 'nodeId', 'unitId'].includes(k))) invalid();
  let slot;
  for (const i of row.state.slots.keys()) {
    const { deliveries = [] } = readPage(get, row.id, i).data;
    for (const delivery of deliveries) {
      if (delivery.factId !== target.deliveryId) continue;
      if (slot !== undefined || delivery.runId !== row.id || delivery.nodeId !== 'node_' + i ||
          delivery.entries?.length !== 1 || delivery.entries[0].slotId !== target.slotId ||
          (target.nodeId !== undefined && target.nodeId !== delivery.nodeId) ||
          (target.unitId !== undefined && target.unitId !== 'auto_' + target.slotId)) missing();
      slot = i;
    }
  }
  return slot ?? missing();
}

export function checkDelivery(item, previous, intent) {
  if (item.entries.length !== 1 || item.entries[0].slotId !== 'slot_0') invalid();
  const { amendsDeliveryId } = item.entries[0];
  const current = previous.at(-1);
  if (amendsDeliveryId !== undefined || intent?.mode === 'continue') {
    if (!current || amendsDeliveryId !== current.factId || intent?.mode !== 'continue' ||
        intent.attemptId !== current.attemptId) conflict();
  } else if (intent?.mode === 'start_new' && intent.expectedAttemptCount !== (current ? 1 : 0)) {
    conflict();
  }
}

export function resolveRevocation(get, row, revokedFactId, expectedRevision, target) {
  const matches = [];
  for (const i of row.state.slots.keys()) {
    const page = readPage(get, row.id, i);
    const manual = page.data.manualVerdict;
    if (manual && !manual.revoked && manual.factId === revokedFactId) matches.push({ i, page, manual });
  }
  if (matches.length !== 1) missing();
  const { i, page, manual } = matches[0];
  const delivery = page.data.deliveries?.at(-1);
  if (!delivery || delivery.entries?.length !== 1 || delivery.runId !== row.id || delivery.nodeId !== 'node_' + i ||
      (manual.deliveryId !== undefined && manual.deliveryId !== delivery.factId)) missing();
  if (target !== undefined && (targetSlot(get, row, target) !== i || delivery.factId !== target.deliveryId)) missing();
  if (expectedRevision === undefined) {
    if (!Number.isSafeInteger(manual.casRevision) || manual.casRevision < 1 ||
        verdictId(row.id, i, manual.casRevision) !== revokedFactId) missing();
  } else checkRevision(expectedRevision, manual.casRevision, false);
  return { i, page, manual };
}

function anonymousId(get, id, i, event) {
  const { eventId, seq, parentSeqs, actorRole, graderId } = event;
  const row = get(`SELECT 1 FROM event_links l JOIN oc_marks m ON m.run=l.run AND m.seq=l.seq
    WHERE l.run=? AND l.seq=? AND l.actor IS NULL AND m.slot=? AND m.human=1 AND m.attempt=?`,
    id, seq, i, parentSeqs?.[0] ?? null);
  if (!row || actorRole !== 'teacher' || graderId !== 'ownclass.teacher-rubric' ||
      !/^evt:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(eventId)) missing();
  return eventId;
}

function priorIdentity(get, id, i, manual, prior) {
  if (prior.payload === null) return { factId: anonymousId(get, id, i, prior.skeleton) };
  if (prior.payload?.factId) return { factId: prior.payload.factId };
  const { seq, spaceId } = prior.skeleton;
  const saved = get(`SELECT json_extract(k,'$[4]') AS token, receipt
    FROM oc_commands WHERE json_extract(k,'$[0]')=? AND json_extract(k,'$[1]')='teacher'
    AND json_extract(k,'$[2]')=(SELECT actor FROM event_links WHERE seq=? AND run=?)
    AND json_extract(k,'$[3]')=? AND json_extract(receipt,'$.data.evaluationSeq')=?
    GROUP BY json_extract(receipt,'$.data.evaluationSeq') HAVING count(*)=1`, spaceId, seq, id, id, seq);
  if (!saved) missing();
  const { fact, basis, initial } = JSON.parse(saved.receipt).data;
  const deliveryId = manual.deliveryId ?? basis?.deliveryId;
  if (!fact || !deliveryId || basis?.deliveryId !== deliveryId || basis?.nodeId !== 'node_' + i ||
      fact.factId !== verdictId(id, i, fact.casRevision)) missing();
  return { factId: fact.factId, operationId: saved.token, source: 'write', ...(initial ? { initial } : {}) };
}

// 红层只有这三项跟随当前评语。独立笔迹和批注的版本、时间保持原样。
export function writeVerdictComment(get, run, id, i, verdict) {
  const red = readPage(get, id, i, 'red');
  if (!verdict?.rationale && !['teacherComment', 'teacherBp', 'updatedAt'].some(key => Object.hasOwn(red.data, key))) return;
  writePage(run, id, i, 'red', red, verdict?.rationale
    ? { teacherComment: verdict.rationale, teacherBp: verdict.bp, updatedAt: verdict.gradedAt }
    : { teacherComment: undefined, teacherBp: undefined, updatedAt: undefined });
}

function refreshManual(get, run, id, i, page, manual, casRevision, winner, prior) {
  const next = prior ? {
    ...priorIdentity(get, id, i, manual, prior), casRevision, evaluationSeq: winner.seq, deliveryId: manual.deliveryId,
    bp: winner.bp, outcome: winner.bp === 10000 ? 'correct' : winner.bp ? 'partial' : 'incorrect',
    revoked: false,
    ...(prior.payload === null ? {} : {
      rationale: prior.payload.rationale ?? null,
      gradedBy: get('SELECT actor FROM event_links WHERE seq=?', winner.seq)?.actor,
      gradedAt: new Date(prior.skeleton.occurredAt).toISOString(),
    }),
  } : { factId: manual.factId, casRevision, revoked: true, revokedAt: new Date().toISOString() };
  writePage(run, id, i, 'exam', page, { manualVerdict: next });
  writeVerdictComment(get, run, id, i, next);
}

export function createRevoker(db, {
  atomically, get, run, runFor, once, record, readLinkedEvent, readRunMarks, latestAttempt, reduce, saveState, notify,
}) {
  return function revoke(actor, id, token, revokedFactId, expectedRevision, target) {
    return atomically(() => {
      const row = runFor(actor, id, 'teacher');
      const request = { type: 'revoke', revokedFactId, expectedRevision, target };
      return once(actor, id, request.type, token, request, () => {
        const { i, page, manual } = resolveRevocation(get, row, revokedFactId, expectedRevision, target);
        bindRuleEpochs(db, row);
        const state = structuredClone(row.state);
        const slot = state.slots[i];
        const attempt = latestAttempt(db, row, i);
        const active = readRunMarks(db, id, i).findLast(m => m.human && m.attempt === attempt.seq);
        if (!active || active.bp !== manual.bp) missing();
        const { skeleton: parent, payload } = readLinkedEvent(db, active.seq);
        if (parent.actorRole !== 'teacher' || parent.graderId !== 'ownclass.teacher-rubric' ||
            (manual.evaluationSeq !== undefined && manual.evaluationSeq !== active.seq)) missing();
        if (payload === null && expectedRevision === undefined) missing();
        if (priorIdentity(get, id, i, manual, { payload, skeleton: parent }).factId !== revokedFactId) missing();
        const epoch = slot.errataEpoch ?? Math.max(1, slot.epoch);
        const type = 'Govern.VerdictRevoked';
        record(actor, row, state, type, { parent, slot: i, epoch, body: { type, i, epoch } });
        const marks = readRunMarks(db, id);
        const result = reduce(JSON.parse(row.weights), state.slots.map(s => s.epoch), marks, true, true);
        const winner = result.decisions[i]?.win;
        const casRevision = manual.casRevision + 1;
        const prior = winner?.human ? readLinkedEvent(db, winner.seq) : null;
        refreshManual(get, run, id, i, page, manual, casRevision, winner, prior);
        slot.bp = winner?.bp ?? null;
        slot.needs_human_recheck = Boolean(winner && winner.epoch < slot.epoch);
        const events = [];
        if (state.phase === 'RELEASED' && slot.bp === null) {
          state.phase = 'SUBMITTED_FROZEN';
          events.push('Govern.RunUnpublished');
        }
        saveState(actor, row, { state, events }, marks);
        notify(row, 'confirm', state, events);
        const factId = ('rev_' + id + '_' + i + '_' + casRevision).replace(/[^A-Za-z0-9_.:-]/g, '_');
        const fact = { factId, casRevision, runSeq: casRevision };
        return { ack: fact, fact };
      });
    });
  };
}
