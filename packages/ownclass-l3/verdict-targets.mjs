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

function refreshManual(get, run, id, i, page, manual, casRevision, winner, prior) {
  const next = prior ? {
    factId: prior.payload?.factId, casRevision, evaluationSeq: winner.seq, deliveryId: manual.deliveryId,
    bp: winner.bp, outcome: winner.bp === 10000 ? 'correct' : winner.bp ? 'partial' : 'incorrect',
    rationale: prior.payload?.rationale ?? null, revoked: false,
    gradedBy: get('SELECT actor FROM event_links WHERE seq=?', winner.seq)?.actor,
    gradedAt: new Date(prior.skeleton.recordedAt).toISOString(),
  } : { factId: manual.factId, casRevision, revoked: true, revokedAt: new Date().toISOString() };
  writePage(run, id, i, 'exam', page, { manualVerdict: next });
  const red = readPage(get, id, i, 'red');
  if (red.data.teacherComment || red.data.teacherBp !== undefined || next.rationale) {
    writePage(run, id, i, 'red', red, {
      teacherComment: next.rationale ?? undefined, teacherBp: next.rationale ? next.bp : undefined,
    });
  }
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
            (manual.evaluationSeq !== undefined ? manual.evaluationSeq !== active.seq : payload?.factId !== revokedFactId)) missing();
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
