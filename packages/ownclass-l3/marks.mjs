import { authorityWeights } from '../ownclass-l0/contracts-ledger.ts';
import { readLockedPaper } from '../ownclass-l1/assets.mjs';
import { DETERMINISTIC_GRADER_ID, readEvent } from '../ownclass-l2/kernel.mjs';

export function assertEventMatch(condition) {
  if (!condition) throw new Error('EVENT_CONFLICT');
}

export function bindRuleEpochs(db, row) {
  if (row.state.slots.every(s => s.errataEpoch !== undefined)) return;
  const source = db.prepare('SELECT errata_epoch FROM snapshot_locks WHERE lock_id=? AND space_id=?').get(row.lock, row.space);
  assertEventMatch(Number.isSafeInteger(source?.errata_epoch) && source.errata_epoch >= 0);
  const firstEpoch = Math.max(1, source.errata_epoch);
  const { boundary } = db.prepare('SELECT coalesce(max(seq),0) AS boundary FROM event_links WHERE run=?').get(row.id);
  const attempts = db.prepare('SELECT slot,count(*) AS n FROM oc_marks WHERE run=? AND attempt IS NULL GROUP BY slot').all(row.id);
  for (const [i, s] of row.state.slots.entries()) {
    if (s.errataEpoch !== undefined) continue;
    const prior = attempts.find(a => a.slot === i)?.n ?? 0;
    const count = s.submitted ? prior : 0;
    const offset = s.epoch - Math.max(0, count - 1);
    assertEventMatch(!s.submitted || count > 0);
    assertEventMatch(Number.isSafeInteger(offset) && offset >= 0);
    Object.assign(s, {
      errataEpoch: firstEpoch, attemptCount: count, legacyThroughSeq: boundary, legacyFirstEpoch: firstEpoch,
      protocolOffset: offset - (prior - count),
    });
  }
  db.prepare('UPDATE oc_runs SET state=? WHERE id=? AND space=?').run(JSON.stringify(row.state), row.id, row.space);
}

export function reviewProtocolEpoch(parent, event, slotState) {
  assertEventMatch(parent && event?.kind === 'EvaluateSelf' && event.parentSeqs?.length === 1 &&
    event.parentSeqs[0] === parent.seq && Number.isSafeInteger(parent.epoch) && Number.isSafeInteger(parent.errataEpoch) &&
    Number.isSafeInteger(event.errataEpoch));
  const legacy = slotState.errataEpoch === undefined || event.seq <= (slotState.legacyThroughSeq ?? 0);
  const first = !legacy && parent.seq <= slotState.legacyThroughSeq ? slotState.legacyFirstEpoch : parent.errataEpoch;
  assertEventMatch(event.errataEpoch >= first);
  const protocol = legacy ? event.errataEpoch : parent.epoch + event.errataEpoch - first;
  assertEventMatch(protocol >= parent.epoch && protocol <= slotState.epoch);
  return protocol;
}

function resolveMark(event, mark, run, parent) {
  assertEventMatch(event);
  const { sourceVersion, skeleton, payload } = event;
  const { slot, epoch, attempt, human } = mark;
  const kind = attempt === null ? 'Attempt' : 'Evaluate';
  const unknownKind = sourceVersion < 2 && skeleton.kind === 'Event' && payload === null;
  assertEventMatch(unknownKind || skeleton.kind === kind);
  assertEventMatch(Number.isSafeInteger(slot) && slot >= 0 && (skeleton.slot === slot || (sourceVersion < 2 && skeleton.slot === null)));
  assertEventMatch(Number.isSafeInteger(epoch) && epoch >= 0 && (skeleton.errataEpoch === epoch || (sourceVersion < 2 && skeleton.errataEpoch === null)));
  if (Object.hasOwn(mark, 'run')) {
    assertEventMatch(typeof mark.run === 'string' && mark.run.length > 0);
    if (run) {
      assertEventMatch(run.lock === skeleton.lockId && run.space === run.lockSpace);
      assertEventMatch(run.space === skeleton.spaceId || (sourceVersion < 2 && !skeleton.spaceId));
      assertEventMatch(mark.linkedRun === mark.run || (payload === null && mark.linkedRun === null));
    } else {
      // 旧账本可能只有评分表与事件链接。必须由两处同序号的记录确证场次。
      assertEventMatch(sourceVersion < 2 && mark.linkedRun === mark.run);
    }
  } else {
    assertEventMatch(payload === null);
  }
  let parentSeqs = skeleton.parentSeqs;
  if (attempt === null) {
    assertEventMatch(human === 0 && !parentSeqs?.length);
  } else {
    assertEventMatch((human === 0 || human === 1) && skeleton.bp !== null);
    if (skeleton.graderId !== null) {
      assertEventMatch(skeleton.graderId === (human ? 'ownclass.teacher-rubric' : DETERMINISTIC_GRADER_ID));
    }
    assertEventMatch(parent && parent.kind === 'Attempt' && parent.seq === attempt && attempt < mark.seq);
    assertEventMatch(parent.lockId === skeleton.lockId && parent.slot === slot);
    const binding = run?.state && parent.errataEpoch > epoch ? JSON.parse(run.state).slots?.[slot] : null;
    const crosses = parent.seq <= binding?.legacyThroughSeq && mark.seq > binding.legacyThroughSeq;
    assertEventMatch((crosses ? binding.legacyFirstEpoch : parent.errataEpoch) <= epoch);
    if (parentSeqs === null || (unknownKind && parentSeqs.length === 0)) {
      assertEventMatch(sourceVersion < 2);
      parentSeqs = [attempt];
    }
    assertEventMatch(parentSeqs.length === 1 && parentSeqs[0] === attempt);
  }
  return { sourceVersion, skeleton: { ...skeleton, kind, slot, errataEpoch: epoch, parentSeqs }, payload };
}

function needsRunMark(event) {
  const s = event?.skeleton;
  return s?.slot != null && (s.kind === 'Attempt' || (s.kind === 'Evaluate' && s.parentSeqs?.length === 1));
}

function checkRuleChain(db, run, slots, corrections) {
  const heads = new Map();
  for (const event of corrections) {
    const { slot, spaceId, lockId, eventId, errataEpoch } = event;
    assertEventMatch(run?.lock === lockId && run.space === spaceId && slots[slot]);
    const versionId = eventId.split(':')[1];
    const branch = readLockedPaper(db, spaceId, versionId);
    const prior = heads.get(slot);
    assertEventMatch(branch?.originLockId === lockId && branch.correctedSlot === slot &&
      branch.priorLockId === (prior?.versionId ?? lockId) && branch.errataEpoch === errataEpoch &&
      errataEpoch === (prior?.errataEpoch ?? Math.max(1, run.firstEpoch)) + 1);
    heads.set(slot, { versionId, errataEpoch });
  }
  for (const [i, slot] of slots.entries()) {
    const last = heads.get(i);
    assertEventMatch((slot.versionId ?? null) === (last?.versionId ?? null));
    if (last) assertEventMatch(slot.errataEpoch === last.errataEpoch);
  }
}

function checkRevocations(run, marks, revocations) {
  const current = new Map();
  let index = 0;
  for (const [seq, event] of revocations) {
    while (index < marks.length && marks[index].seq < event.seq) {
      const mark = marks[index++];
      if (mark.attempt === undefined) current.set(mark.i, { attempt: mark.seq, manual: [] });
      else if (mark.human && current.get(mark.i)?.attempt === mark.attempt) current.get(mark.i).manual.push(mark.seq);
    }
    assertEventMatch(run?.lock === event.lockId && run.space === event.spaceId &&
      current.get(event.slot)?.manual.pop() === seq);
  }
}

// 与写命令共用连接上的预编译语句，不缓存场次数据或校验结果。
export function createMarkReader(prepare) {
  function hasTable(db, name) {
    return Boolean(prepare(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
  }

  const liveMarks = 'SELECT m.*, l.run AS linkedRun FROM oc_marks m LEFT JOIN event_links l ON l.seq=m.seq';

  function markRun(db, id) {
    if (id === undefined || !hasTable(db, 'oc_runs')) return null;
    return prepare(db, `SELECT r.lock, r.space, r.state, l.errata_epoch AS firstEpoch, l.space_id AS lockSpace FROM oc_runs r
      LEFT JOIN snapshot_locks l ON l.lock_id=r.lock WHERE r.id=?`).get(id);
  }

  function markAt(db, seq) {
    const live = hasTable(db, 'oc_marks') && prepare(db, liveMarks + ' WHERE m.seq=?').get(seq);
    const erased = hasTable(db, 'erased_mark_edges') && prepare(db, 'SELECT * FROM erased_mark_edges WHERE seq=?').get(seq);
    assertEventMatch(!live || !erased);
    return live || erased;
  }

  function readLinkedEvent(db, seq) {
    const event = readEvent(db, seq);
    const mark = markAt(db, seq);
    if (!mark) {
      if (event?.skeleton.kind === 'Govern.Errata' || event?.skeleton.kind === 'Govern.VerdictRevoked') {
        const link = hasTable(db, 'event_links') && prepare(db, 'SELECT run FROM event_links WHERE seq=?').get(seq);
        if (link?.run) readRunEvidence(db, link.run, event.skeleton.slot);
        else assertEventMatch(event.payload === null);
      }
      if (event?.sourceVersion < 2 && ['Evaluate', 'EvaluateSelf'].includes(event.skeleton.kind) &&
          event.skeleton.parentSeqs === null) throw new Error('LEGACY_SOURCE');
      if (needsRunMark(event) && hasTable(db, 'event_links')) {
        assertEventMatch(!prepare(db, 'SELECT 1 FROM event_links WHERE seq=? AND run IS NOT NULL').get(seq));
      }
      return event;
    }
    const run = markRun(db, mark.run);
    let parent;
    if (mark.attempt !== null) {
      const attempt = markAt(db, mark.attempt);
      assertEventMatch(attempt && attempt.attempt === null && attempt.run === mark.run);
      parent = resolveMark(readEvent(db, mark.attempt), attempt, run).skeleton;
    }
    return resolveMark(event, mark, run, parent);
  }

  function readRunEvidence(db, runId, slot) {
    // 只沿场次链接核对缺边。命令、自评和单独提交没有正式评分边，不能根据分值推断作答。
    const selfReviews = [];
    const revocations = new Map();
    const corrections = [];
    const run = markRun(db, runId);
    const slots = run?.state ? JSON.parse(run.state).slots ?? [] : [];
    const unmatched = prepare(db, `SELECT l.seq FROM event_links l
      LEFT JOIN oc_marks m ON m.seq=l.seq AND m.run=l.run
      WHERE l.run=? AND m.seq IS NULL ORDER BY l.seq`).all(runId);
    for (const { seq } of unmatched) {
      const event = readEvent(db, seq);
      assertEventMatch(event && (!needsRunMark(event) || (slot !== undefined && event.skeleton.slot !== slot)));
      if (event.skeleton.kind === 'EvaluateSelf') selfReviews.push(event.skeleton);
      if (event.skeleton.kind === 'Govern.Errata') corrections.push(event.skeleton);
      if (event.skeleton.kind === 'Govern.VerdictRevoked') {
        const { parentSeqs, slot: i, actorRole } = event.skeleton;
        if (slot !== undefined && slot !== i) continue;
        assertEventMatch(actorRole === 'teacher' && parentSeqs?.length === 1 && parentSeqs[0] < seq);
        assertEventMatch(!revocations.has(parentSeqs[0]));
        revocations.set(parentSeqs[0], event.skeleton);
      }
    }
    checkRuleChain(db, run, slots, corrections);
    const rows = slot === undefined
      ? prepare(db, liveMarks + ' WHERE m.run=? ORDER BY m.seq').all(runId)
      : prepare(db, liveMarks + ' WHERE m.run=? AND m.slot=? ORDER BY m.seq').all(runId, slot);
    const attempts = new Map();
    if (!rows.length && !revocations.size) return { marks: [], attempts, selfReviews };
    const counts = new Map();
    const ungradedSeals = new Set();
    const hasErased = hasTable(db, 'erased_mark_edges');
    const marks = rows.map((mark) => {
      const { seq, attempt, epoch: errataEpoch, human } = mark;
      if (hasErased) assertEventMatch(!prepare(db, 'SELECT 1 FROM erased_mark_edges WHERE seq=?').get(seq));
      const { skeleton, payload } = resolveMark(readEvent(db, seq), mark, run, attempts.get(attempt));
      const i = skeleton.slot;
      const binding = slots?.[i];
      if (attempt === null) counts.set(i, (counts.get(i) ?? 0) + 1);
      const protocol = binding?.errataEpoch !== undefined && seq > (binding.legacyThroughSeq ?? 0) && errataEpoch > 0;
      const epoch = protocol ? counts.get(i) - 1 + errataEpoch - Math.max(1, run.firstEpoch) + (binding.protocolOffset ?? 0) : errataEpoch;
      assertEventMatch(Number.isSafeInteger(epoch) && epoch >= 0);
      if (attempt === null) {
        attempts.set(seq, skeleton);
        if (payload?.body?.type === 'Attempt') ungradedSeals.add(seq);
        const explicitBlank = payload?.body?.cmd?.answer === null || payload?.entries?.[0]?.payload?.kind === 'explicit_blank';
        return { i, seq, epoch, errataEpoch, occurredAt: skeleton.occurredAt, envelope: skeleton.envelope, explicitBlank };
      }
      ungradedSeals.delete(attempt);
      // 早期规则判分沿用了教师调用身份。旧记录按判分器恢复其真实权重。
      const source = human ? 'teacher' : 'deterministic';
      const weight = skeleton.envelope?.authority === source ? skeleton.envelope.authorityWeight : authorityWeights[source];
      return { i, seq, attempt, epoch, errataEpoch, human: Boolean(human), weight, bp: skeleton.bp };
    });
    checkRevocations(run, marks, revocations);
    const active = ungradedSeals.size || revocations.size
      ? marks.filter(m => !ungradedSeals.has(m.seq) && !revocations.has(m.seq)) : marks;
    return { marks: active, attempts, selfReviews };
  }

  function readRunMarks(db, runId, slot) {
    return readRunEvidence(db, runId, slot).marks;
  }

  function latestAttempt(db, row, i) {
    if (!row.state.slots[i]?.submitted) throw new Error('INVALID_OR_DENIED');
    const mark = prepare(db, 'SELECT seq FROM oc_marks WHERE run=? AND slot=? AND attempt IS NULL ORDER BY seq DESC LIMIT 1').get(row.id, i);
    if (!mark) throw new Error('INVALID_OR_DENIED');
    const parent = readLinkedEvent(db, mark.seq)?.skeleton;
    assertEventMatch(parent?.kind === 'Attempt' && parent.lockId === row.lock && parent.slot === i);
    return parent;
  }

  return { readLinkedEvent, readRunMarks, readRunEvidence, latestAttempt };
}
