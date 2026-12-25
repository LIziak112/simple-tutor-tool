import { afterCommit } from '../ownclass-l1/transaction.mjs';
import { conflict } from './receipts.mjs';
import { bindRuleEpochs } from './marks.mjs';

export function createReviews(db, {
  get, run, ok, atomically, runFor, once, latestAttempt, record, afterWrite, readRunSettlement, page, write,
}) {
  function selfReview(actor, id, token, slot, bp) {
    return atomically(() => {
      const row = runFor(actor, id, 'student');
      const request = { type: 'self_review', slot, bp };
      return once(actor, id, request.type, token, request, () => {
        const state = row.state;
        ok(['SUBMITTED_FROZEN', 'RELEASED'].includes(state.phase) && state.slots[slot]);
        bindRuleEpochs(db, row);
        const parent = latestAttempt(db, row, slot);
        const eventSeq = record(actor, row, state, 'EvaluateSelf', {
          slot, epoch: state.slots[slot].errataEpoch ?? Math.max(1, parent.errataEpoch), bp, parent, payload: { selfReviewBp: bp, slot },
        });
        run('INSERT INTO slot_self_reviews(event_seq,run_id,slot,attempt_seq,bp) VALUES(?,?,?,?,?)', eventSeq, id, slot, parent.seq, bp);
        afterCommit(db, afterWrite);
        const scoreAuto = readRunSettlement(db, actor, id).slots[slot].scoreAuto ?? null;
        return { ack: { eventSeq, attemptSeq: parent.seq, scoreSelf: bp, scoreAuto } };
      }).ack;
    });
  }

  function reflect(actor, id, token, slot, { stuckAt, errorCause, noteText, redPenInk, text, expectedRevision }) {
    return atomically(() => {
      const row = runFor(actor, id, 'student');
      const payload = { stuckAt, errorCause, noteText };
      const request = { type: 'reflection', slot, ...payload, redPenInk, expectedRevision };
      return once(actor, id, request.type, token, request, () => {
        const state = row.state;
        ok(['SUBMITTED_FROZEN', 'RELEASED'].includes(state.phase) && state.slots[slot]);
        bindRuleEpochs(db, row);
        const parent = latestAttempt(db, row, slot);
        const { revision } = get('SELECT count(*) AS revision FROM slot_reflections WHERE run_id=? AND slot=?', id, slot);
        if (expectedRevision === undefined) ok(revision === 0);
        else {
          ok(Number.isSafeInteger(expectedRevision) && expectedRevision >= 0);
          if (expectedRevision !== revision) conflict();
        }
        if (typeof redPenInk === 'string' && redPenInk.length > 0) {
          const { rev } = page(actor, id, slot, 'red');
          write(actor, id, 'red:' + token, { type: 'draft', i: slot, layer: 'red', rev, text: redPenInk });
        }
        const eventSeq = record(actor, row, state, 'Synthesize', { slot, epoch: state.slots[slot].errataEpoch ?? Math.max(1, parent.errataEpoch), parent, payload });
        run('INSERT INTO slot_reflections(event_seq,run_id,slot,stuck_at,error_cause,note_text) VALUES(?,?,?,?,?,?)',
          eventSeq, id, slot, stuckAt, errorCause, noteText);
        afterCommit(db, afterWrite);
        return {
          ack: { eventSeq, redLayer: page(actor, id, slot, 'red') },
          correction: { revision: revision + 1, text: text ?? noteText, stuckAt, errorCause, note: noteText, updatedAt: new Date().toISOString() },
        };
      }, { detail: text });
    });
  }

  return { selfReview, reflect };
}
