import { randomUUID } from 'node:crypto';
import { appendLockedRevision } from '../ownclass-l1/assets.mjs';
import { afterCommit } from '../ownclass-l1/transaction.mjs';
import { gradeDelivery, prepareDelivery } from './delivery.mjs';
import { runPaper } from './evidence.mjs';
import { bindRuleEpochs } from './marks.mjs';
import { digest } from './receipts.mjs';
import { releaseIfReady, step } from './run.mjs';

function match(condition) {
  if (!condition) throw new Error('EVENT_CONFLICT');
}

function revisedQuestion(paper, row, slot, entityId) {
  const item = paper.items[slot];
  if (!item) return false;
  const source = paper.restricted.manifest?.items?.length ? item.entityId : JSON.parse(row.target)[2];
  return source === entityId;
}

function replayGrade(question, slot, event) {
  const payload = event.payload;
  if (!payload) return null;
  const cmd = payload.body?.cmd;
  if (cmd?.type === 'attempt' && cmd.i === slot && Object.hasOwn(cmd, 'answer')) {
    return gradeDelivery(prepareDelivery(question, { slot, answer: cmd.answer }));
  }
  if (payload.entries?.length === 1) return gradeDelivery(prepareDelivery(question, { slot, entries: payload.entries }));
  return null;
}

export function createErrata(db, {
  all, get, atomically, once, runFor, record, readLinkedEvent, latestAttempt, readRunMarks, addMark, saveState, notify, ok,
}) {
  const pending = new Set();
  const queued = `SELECT id,space FROM oc_runs WHERE instr(state,'"pendingRegrade"')>0
    AND EXISTS (SELECT 1 FROM json_each(state,'$.slots') s WHERE json_type(s.value,'$.pendingRegrade')='object')`;

  function hasPendingRegrade() {
    return Boolean(get(queued + ' LIMIT 1'));
  }

  function onPendingRegrade(fn) {
    ok(typeof fn === 'function');
    pending.add(fn);
    return () => pending.delete(fn);
  }

  function signal() {
    if (pending.size && hasPendingRegrade()) {
      for (const handler of pending) handler();
    }
  }

  function complete(row, i) {
    const state = structuredClone(row.state);
    const slot = state.slots[i];
    const job = slot.pendingRegrade;
    if (!job) return false;
    match(slot.kind === 'auto' && slot.submitted && slot.versionId === job.versionId && slot.epoch === job.epoch);
    const dispatch = readLinkedEvent(db, job.dispatchSeq)?.skeleton;
    match(dispatch?.kind === 'Govern.Errata' && dispatch.slot === i && dispatch.errataEpoch === slot.errataEpoch &&
      dispatch.eventId.startsWith('errata:' + job.versionId + ':') &&
      get('SELECT run FROM event_links WHERE seq=?', job.dispatchSeq)?.run === row.id);
    const attempt = latestAttempt(db, row, i);
    match(attempt.seq === job.attemptSeq && attempt.seq < job.dispatchSeq);
    const { items } = runPaper(db, row);
    const grader = { id: 'system_auto_grader', space: row.space, role: 'teacher' };
    const grade = replayGrade(items[i].restricted, i, readLinkedEvent(db, attempt.seq));
    const events = [];
    delete slot.pendingRegrade;
    if (grade) {
      const { bp } = grade;
      addMark(grader, row, state, { i, bp, epoch: job.epoch }, false);
      if (slot.bp === null) {
        slot.bp = bp;
        if (state.phase === 'IN_PROGRESS') slot.unlocked = true;
      }
      releaseIfReady(state, events);
    }
    saveState(grader, row, { state, events, authority: 'deterministic' }, readRunMarks(db, row.id));
    notify(row, 'regrade', state, events);
    return Boolean(grade);
  }

  function correct(actor, row, i, revision) {
    bindRuleEpochs(db, row);
    const previous = row.state.slots[i];
    const attempt = previous.submitted ? latestAttempt(db, row, i) : null;
    const prior = readRunMarks(db, row.id);
    const retainHuman = attempt && prior.some(m => m.attempt === attempt.seq && m.human);
    const { state, events, dispatch } = step(row.state, { type: 'errata', i, revision, retainHuman });
    const slot = state.slots[i];
    const epoch = slot.errataEpoch;
    const type = 'Govern.Errata';
    const dispatchSeq = record(actor, row, state, type, {
      slot: i, epoch, eventId: 'errata:' + revision.versionId + ':' + randomUUID(),
      body: { type, i, epoch, revision: revision.revision },
    });
    const { restricted, items } = runPaper(db, { ...row, state });
    match(items[i].errataEpoch === epoch);
    const hasAnswer = Boolean(items[i].restricted.answers || Object.hasOwn(items[i].restricted, 'answer'));
    if (dispatch.length && hasAnswer) {
      slot.pendingRegrade = { dispatchSeq, versionId: slot.versionId, attemptSeq: attempt.seq, epoch: slot.epoch };
    }
    saveState(actor, row, { state, events }, prior);
    notify(row, state.phase === 'RELEASED' ? 'confirm' : 'errata', state, events);
    if (slot.pendingRegrade) {
      if (restricted.questions?.[i] && !restricted.manifest?.items?.length) afterCommit(db, signal);
      else complete(runFor(actor, row.id, 'teacher'), i);
    }
    return { phaseAfterErrata: runFor(actor, row.id, 'teacher').state.phase, immediateAckPhase: state.phase };
  }

  function errata(actor, nonce, command) {
    ok(actor?.role === 'teacher' && command && Object.keys(command).every(k => ['entityId', 'descriptor', 'runs', 'slot'].includes(k)));
    const { entityId, descriptor, runs, slot } = command;
    ok(typeof entityId === 'string' && entityId && descriptor && typeof descriptor === 'object' && !Array.isArray(descriptor));
    ok(Array.isArray(runs) && runs.length && new Set(runs).size === runs.length && Number.isSafeInteger(slot) && slot >= 0);
    const request = { type: 'errata', entityId, descriptor, runs, slot };
    return atomically(() => {
      if (get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memberships'")) {
        ok(get("SELECT 1 FROM memberships WHERE space=? AND id=? AND role='teacher'", actor.space, actor.id));
      }
      let targets;
      function resolveTargets() {
        return targets ??= runs.map(id => {
          const row = runFor(actor, id, 'teacher');
          const ordinal = get('SELECT seq FROM run_order WHERE rid=?', id)?.seq;
          ok(ordinal && revisedQuestion(runPaper(db, row), row, slot, entityId));
          return { row, ordinal };
        });
      }
      const binding = () => digest(resolveTargets().map(({ row, ordinal }) =>
        [row.space, row.student, row.id, ordinal, row.lock, row.cohort_id, row.target]));
      const receipt = once(actor, null, 'errata', nonce, request, () => {
        const branches = new Map();
        const ack = resolveTargets().map(({ row }) => {
          const previousVersionId = row.state.slots[slot].versionId ?? null;
          const key = JSON.stringify([row.lock, previousVersionId]);
          if (!branches.has(key)) {
            branches.set(key, appendLockedRevision(db, {
              spaceId: actor.space, lockId: row.lock, slot, entityId, previousVersionId, descriptor,
            }));
          }
          return correct(actor, row, slot, branches.get(key));
        });
        return { ack, binding: binding() };
      }, { body: { type: 'errata' }, token: 'errata:' + digest(nonce) });
      ok(receipt.binding === binding() && receipt.ack.length === targets.length);
      return receipt.ack.map(({ phaseAfterErrata, immediateAckPhase }, i) =>
        ({ runId: targets[i].row.id, phaseAfterErrata, immediateAckPhase }));
    });
  }

  function drainErrata({ onError } = {}) {
    ok(onError === undefined || typeof onError === 'function');
    if (db.inTransaction ?? db.isTransaction) return 0;
    let processed = 0;
    for (const { id, space } of all(queued + ' ORDER BY id')) {
      const grader = { id: 'system_auto_grader', space, role: 'teacher' };
      try {
        processed += atomically(() => {
          const row = runFor(grader, id, 'teacher');
          let finished = 0;
          for (const [i, slot] of row.state.slots.entries()) {
            if (slot.pendingRegrade && complete(runFor(grader, id, 'teacher'), i)) finished += 1;
          }
          return finished;
        });
      } catch (error) {
        if (!onError) throw error;
        onError(error, id);
      }
    }
    return processed;
  }

  return { errata, drainErrata, onPendingRegrade, hasPendingRegrade };
}
