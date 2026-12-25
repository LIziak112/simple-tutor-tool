import { computeRunArbitration } from '../ownclass-l3/flow.mjs';
import { evaluateSlotRollupPolicy } from '../ownclass-l3/rollup.mjs';

const ok = (value, reason = 'INVALID_OR_DENIED') => {
  if (!value) throw new Error(reason);
};

function selectedDecision(policy, state, marks, slot, latest) {
  if (!policy || policy === 'latest_attempt' || !latest?.win) return latest;
  const source = marks.filter(mark => mark.i === slot);
  const attempts = source.filter(m => m.attempt === undefined).map(m => ({ ...m, exposureWatermark: m.envelope?.exposure }));
  const evaluations = source.filter(m => m.attempt !== undefined).map(m => ({
    ...m, attemptSeq: m.attempt, channel: m.human ? 'human' : 'auto',
  }));
  const selection = evaluateSlotRollupPolicy({ policy, currentSlotEpoch: state.slots[slot].epoch, attempts, evaluations });
  const attempt = attempts.find(m => m.seq === selection.winningAttemptSeq);
  if (!attempt || selection.effectiveBp === null) return null;
  const win = evaluations.findLast(m => m.attemptSeq === attempt.seq && m.channel === selection.winningChannel);
  ok(win && win.bp === selection.effectiveBp, 'EVENT_CONFLICT');
  return { attempt, win };
}

export function gapTimeline(db, releasedRuns, targetKey) {
  const timeline = [];
  const lineage = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='run_lineage'").get()
    && db.prepare('SELECT rollup_policy FROM run_lineage WHERE run_id=? AND space_id=? AND principal_id=?');
  let question = false;
  for (const row of releasedRuns) {
    const { state, summary, decisions, marks } = computeRunArbitration(db, row);
    if (summary.status !== 'EVALUATED') continue;
    const parent = JSON.parse(row.target)[2];
    const isQuestion = state.slots.some(s => (s.questionKey ?? parent) === targetKey);
    if (targetKey === parent && !isQuestion) continue;
    const policy = lineage?.get(row.id, row.space, row.student)?.rollup_policy;
    const sources = [];
    const refs = [];
    for (const [slot, s] of state.slots.entries()) {
      if (isQuestion && (s.questionKey ?? parent) !== targetKey) continue;
      const decision = selectedDecision(policy, state, marks, slot, decisions[slot]);
      if (!decision?.win) continue;
      const { attempt, win } = decision;
      const env = attempt.envelope;
      ok(env?.exposure != null && env.ai != null && env.container != null, 'LEGACY_SOURCE');
      refs.push(attempt.seq, ...marks.filter(mark => mark.attempt === attempt.seq).map(mark => mark.seq));
      sources.push({
        kind: 'verdict', occurredAt: attempt.occurredAt, seq: attempt.seq, slot,
        attemptSeq: attempt.seq, evaluationSeq: win.seq, runId: row.id, bp: win.bp,
        exposureWatermark: env.exposure, aiLevel: env.ai, containerKind: env.container,
      });
    }
    for (const source of sources) timeline.push({ ...source, refs });
    question ||= isQuestion && sources.length > 0;
  }
  return { timeline, question };
}

export function readGapFacets(db, actor, { includeCleared = true, targetKey = null } = {}) {
  const get = (sql, ...params) => db.prepare(sql).get(...params);
  const all = (sql, ...params) => db.prepare(sql).all(...params);
  ok(actor && actor.role === 'student');
  ok(targetKey === null || (typeof targetKey === 'string' && targetKey.length > 0));
  const pending = targetKey
    ? get(
        "SELECT 1 FROM entity_facets WHERE space_id=? AND principal_id=? AND target_key=? AND projector='gap_v22' AND applied_version < target_version LIMIT 1",
        actor.space,
        actor.id,
        targetKey,
      )
    : get(
        "SELECT 1 FROM entity_facets WHERE space_id=? AND principal_id=? AND projector='gap_v22' AND applied_version < target_version LIMIT 1",
        actor.space,
        actor.id,
      );
  if (pending) throw new Error('PROJECTION_CATCHUP_PENDING');

  const rows = targetKey
    ? all(
        "SELECT facet_json, status FROM entity_facets WHERE space_id=? AND principal_id=? AND target_key=? AND projector='gap_v22' ORDER BY target_key",
        actor.space,
        actor.id,
        targetKey,
      )
    : all(
        "SELECT facet_json, status FROM entity_facets WHERE space_id=? AND principal_id=? AND projector='gap_v22' ORDER BY target_key",
        actor.space,
        actor.id,
      );
  return rows
    .filter((r) => r.status !== 'no_gap' && (includeCleared || !['cleared', 'shelved', 'slip_exempt'].includes(r.status)))
    .map((r) => JSON.parse(r.facet_json));
}

export function readQuestionGaps(db, actor, options) {
  return readGapFacets(db, actor, options).filter(facet => facet.question);
}
