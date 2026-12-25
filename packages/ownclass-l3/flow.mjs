import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readComponent, transaction } from '../ownclass-l1/assets.mjs';
import { createDeterministicZipAsync } from '../ownclass-l1/zip.mjs';
import { afterCommit } from '../ownclass-l1/transaction.mjs';
import { assertEventMatch, bindRuleEpochs, createMarkReader } from './marks.mjs';
import { conflict, createReceipts, digest, installReceipts } from './receipts.mjs';
import { evidenceWriter, exposureFor, lockedQuestions, questionKeys, recordObservation, runPaper } from './evidence.mjs';
import { createErrata } from './errata.mjs';
export { reviewProtocolEpoch } from './marks.mjs';
import { deliveryFact, frozenDrafts, gradeDelivery, prepareDelivery, readPage, writePage } from './delivery.mjs';
import { createGradeBatch, createVerdictWriter } from './grading.mjs';
import { releaseIfReady, start, step } from './run.mjs';
import { createSettlementReader } from './settlement.mjs';
import { createReviews } from './reviews.mjs';
import { createAccessReader, canExtend, publicationAllowed } from './access.mjs';
import { createAssignmentSealing } from './assignment-sealing.mjs';
import { checkDelivery, createRevoker, targetSlot, writeVerdictComment } from './verdict-targets.mjs';

const ok = (x) => {
  if (!x) throw new Error('INVALID_OR_DENIED');
};
const _STMT_CACHE = new WeakMap();
function _prep(db, sql) {
  let m = _STMT_CACHE.get(db);
  if (!m) { m = new Map(); _STMT_CACHE.set(db, m); }
  let st = m.get(sql);
  if (!st) { st = db.prepare(sql); m.set(sql, st); }
  return st;
}


export const DEFAULT_COHORT_POLICY = Object.freeze({
  versionBinding: 'snapshot_lock',
  disclosure: 'on_cohort_release',
  aiAssistance: 'closed_book_disabled',
  attemptLimit: null,
  workspaceFreeze: 'freeze_exam_on_seal',
});

export function reduce(weights, epochs, events, sealed, includeSlots = false) {
  ok(weights.every((w) => Number.isInteger(w) && w >= 0) && weights.reduce((a, b) => a + b, 0) === 10000);
  const all = new Map();
  for (const e of events) {
    ok(Number.isSafeInteger(e.seq) && e.seq > 0 && Number.isInteger(e.i) && e.i >= 0 && e.i < weights.length);
    ok(!all.has(e.seq) || isDeepStrictEqual(all.get(e.seq), e));
    all.set(e.seq, e);
  }
  const bySlot = weights.map(() => []);
  for (const e of [...all.values()].sort((a, b) => a.seq - b.seq)) bySlot[e.i].push(e);
  const decisions = includeSlots ? weights.map(() => null) : null;
  let count = 0;
  let total = 0;
  let pending = false;
  let needs_human_recheck = false;
  for (const [i, w] of weights.entries()) {
    const list = bySlot[i];
    const attempt = list.findLast((e) => e.attempt === undefined);
    if (!attempt) continue;
    count += 1;
    const frontier = new Map();
    const channels = {};
    for (const e of list) {
      if (e.attempt !== attempt.seq) continue;
      ok(
        e.seq > attempt.seq &&
          Number.isInteger(e.bp) &&
          e.bp >= 0 &&
          e.bp <= 10000 &&
          Number.isFinite(e.weight) &&
          e.epoch <= epochs[i],
      );
      if (!e.human && e.epoch < epochs[i]) continue;
      if (includeSlots) {
        const lane = e.human ? 'human' : 'auto';
        if (!channels[lane] || e.weight >= channels[lane].weight) channels[lane] = e;
      }
      for (const id of e.overrides ?? []) {
        const old = all.get(id);
        ok(id < e.seq && old?.attempt === attempt.seq && old.i === i);
        if (e.weight >= old.weight) frontier.delete(id);
      }
      frontier.set(e.seq, e);
    }
    const win = [...frontier.values()].sort((a, b) => b.weight - a.weight || b.seq - a.seq)[0];
    if (includeSlots) decisions[i] = { attempt, win, ...channels };
    if (!win) {
      pending = true;
      continue;
    }
    total += win.bp * w;
    needs_human_recheck ||= win.epoch < epochs[i];
  }
  const status =
    !sealed && count < weights.length
      ? count
        ? 'PARTIAL_IN_PROGRESS'
        : 'UNATTEMPTED'
      : pending
        ? 'PENDING_EVAL'
        : 'EVALUATED';
  const result = { status, score: status === 'EVALUATED' ? Math.round(total / 10000) : null, needs_human_recheck };
  return includeSlots ? { ...result, decisions } : result;
}

const marks = createMarkReader(_prep);
const { readLinkedEvent, readRunMarks, latestAttempt } = marks;
const { readRunRow, readRunAccess } = createAccessReader(_prep);
export const { readRunSettlement, computeRunArbitration } = createSettlementReader(readRunRow, marks, reduce);
export { readLinkedEvent, readRunMarks, readRunAccess };

export function connect(db, { deferDrain = false } = {}) {
  const run = (sql, ...p) => _prep(db, sql).run(...p);
  const get = (sql, ...p) => _prep(db, sql).get(...p);
  const all = (sql, ...p) => _prep(db, sql).all(...p);
  const json = JSON.stringify;
  const key = (a, id) => json([a.space, a.id, id]);
  const check = (a) => ok([a?.space, a?.id].every((x) => typeof x === 'string' && x.length));

  db.exec(`
    CREATE TABLE IF NOT EXISTS cohort_sessions(
      cohort_id TEXT PRIMARY KEY,
      space_id TEXT NOT NULL,
      lock_id TEXT NOT NULL REFERENCES snapshot_locks(lock_id),
      entity_id TEXT NOT NULL,
      policy_json TEXT NOT NULL,
      released INTEGER NOT NULL DEFAULT 0 CHECK(released IN (0,1)),
      deadline_ms INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS run_order(seq INTEGER PRIMARY KEY AUTOINCREMENT, rid TEXT UNIQUE) STRICT;
    CREATE TABLE IF NOT EXISTS event_links(seq INTEGER PRIMARY KEY, run TEXT, actor TEXT) STRICT;
    CREATE INDEX IF NOT EXISTS oc_event_links_run ON event_links(run,seq);
    CREATE TABLE IF NOT EXISTS oc_runs(
      id TEXT PRIMARY KEY,
      space TEXT,
      student TEXT,
      lock TEXT,
      target TEXT,
      state TEXT,
      score INTEGER,
      cohort_id TEXT,
      deadline_override_ms INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS participant_draft_meta(
      run TEXT REFERENCES oc_runs(id),
      slot INTEGER,
      answered_once INTEGER NOT NULL DEFAULT 0 CHECK(answered_once IN (0,1)),
      change_count INTEGER,
      student_flag TEXT CHECK(student_flag IS NULL OR student_flag IN ('unsure','confident')),
      active_sec INTEGER NOT NULL DEFAULT 0,
      last_answer_hash TEXT,
      PRIMARY KEY(run, slot)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS oc_pages(
      run TEXT REFERENCES oc_runs(id),
      slot INTEGER,
      layer TEXT,
      rev INTEGER NOT NULL,
      content TEXT NOT NULL,
      PRIMARY KEY(run, slot, layer)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS oc_deps(run TEXT REFERENCES oc_runs(id), target TEXT, PRIMARY KEY(run, target)) STRICT;
    CREATE INDEX IF NOT EXISTS oc_by_target ON oc_deps(target, run);
    INSERT OR IGNORE INTO oc_deps SELECT id, target FROM oc_runs;
    CREATE INDEX IF NOT EXISTS oc_target ON oc_runs(target, id);
    CREATE INDEX IF NOT EXISTS oc_pending_regrade ON oc_runs(id) WHERE instr(state,'"pendingRegrade"')>0;
    CREATE TABLE IF NOT EXISTS oc_views(target TEXT PRIMARY KEY, v INTEGER, applied INTEGER, body TEXT) STRICT;
    CREATE TABLE IF NOT EXISTS oc_marks(
      run TEXT,
      seq INTEGER PRIMARY KEY REFERENCES causal_events(seq),
      slot INTEGER,
      attempt INTEGER REFERENCES causal_events(seq),
      epoch INTEGER,
      human INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS oc_marks_run ON oc_marks(run, slot, seq);
    CREATE TABLE IF NOT EXISTS oc_commands(k TEXT PRIMARY KEY, body TEXT, ack TEXT) STRICT;
    CREATE TABLE IF NOT EXISTS oc_outbox(target TEXT, v INTEGER, PRIMARY KEY(target, v)) STRICT;
  `);

  const runCols = new Set(db.prepare('PRAGMA table_info(oc_runs)').all().map((c) => c.name));
  if (!runCols.has('cohort_id')) db.exec('ALTER TABLE oc_runs ADD COLUMN cohort_id TEXT');
  if (!runCols.has('deadline_override_ms')) db.exec('ALTER TABLE oc_runs ADD COLUMN deadline_override_ms INTEGER');

  let paused = false;
  const txCommitHooks = [];
  const drainHooks = [];

  const concepts = (lockId) =>
    all('SELECT concept FROM lock_concepts WHERE lock_id=? ORDER BY concept', lockId)
      .map((x) => x.concept);

  installReceipts(db);
  const once = createReceipts(db);
  const { record, updateAi } = evidenceWriter(db, { get, all, run, concepts });

  function view(a, id) {
    check(a);
    const teacher = a.role === 'teacher';
    ok(teacher || a.role === 'student');
    const row = get(
      `SELECT r.student, r.score, r.lock, r.space, r.state, json_extract(r.state,'$.phase') phase
       FROM oc_runs r JOIN snapshot_locks l
       ON r.lock=l.lock_id AND r.space=l.space_id WHERE r.space=? AND r.id=?`,
      a.space,
      id,
    );
    ok(row && (teacher || (row.student === a.id && row.phase !== 'NOT_STARTED')));
    const locked = runPaper(db, { ...row, state: JSON.parse(row.state) });
    const res = { question: teacher ? locked.restricted : locked.public };
    if (teacher || row.phase === 'RELEASED') {
      Object.assign(res, { score: row.score, concepts: concepts(row.lock) });
    }
    return res;
  }

  function search(a, q, kind = 'public') {
    check(a);
    ok(typeof q === 'string' && q.trim().length && q.length <= 256);
    ok(a.role === 'teacher' || a.role === 'student');
    ok(kind === 'public' || (kind === 'restricted' && a.role === 'teacher'));
    const hasLifecycle = db
      .prepare("SELECT 1 FROM pragma_table_info('entities') WHERE name='lifecycle'")
      .get();
    const lifecycleClause = hasLifecycle ? "AND e.lifecycle != 'deprecated'" : '';
    return db
      .prepare(
        `SELECT c.id FROM entity_components c
         JOIN entities e ON e.space_id=c.space_id AND e.id=c.id
         WHERE c.space_id=? AND c.slot=? ${lifecycleClause}
           AND instr(lower(c.body), lower(?)) > 0
           AND (?='teacher' OR NOT EXISTS(
             SELECT 1 FROM oc_runs WHERE space=? AND student=?
             AND json_extract(state,'$.phase') IN ('IN_PROGRESS','LOCKED_EXPIRED')
           ))
         ORDER BY c.id LIMIT 100`,
      )
      .all(a.space, kind, q, a.role, a.space, a.id)
      .map(({ id }) => {
        readComponent(db, a.space, id, kind);
        return id;
      });
  }

  function drainProjections() {
    if (db.inTransaction ?? db.isTransaction) return;
    transaction(db, () => {
      for (const { target, v } of all('SELECT target, v FROM oc_views WHERE applied < v')) {
        const body = all(
          "SELECT score FROM oc_runs r JOIN oc_deps d ON d.run=r.id WHERE d.target=? AND json_extract(state,'$.phase')='RELEASED' ORDER BY id",
          target,
        )
          .map((x) => x.score);
        run('UPDATE oc_views SET applied=?, body=? WHERE target=? AND v=?', v, json(body), target, v);
        run('INSERT INTO oc_outbox VALUES(?,?)', target, v);
      }
      for (const hook of drainHooks) hook();
    });
  }

  function createCohort(t, cohortId, lockId, entityId, policy = {}, deadlineMs = null) {
    check(t);
    ok(t.role === 'teacher' && typeof cohortId === 'string' && cohortId.length > 0);
    const mergedPolicy = { ...DEFAULT_COHORT_POLICY, ...policy };
    transaction(db, () => {
      const row = get('SELECT weights FROM snapshot_locks WHERE lock_id=? AND space_id=?', lockId, t.space);
      ok(row);
      run(
        'INSERT INTO cohort_sessions(cohort_id,space_id,lock_id,entity_id,policy_json,released,deadline_ms) VALUES(?,?,?,?,?,0,?)',
        cohortId,
        t.space,
        lockId,
        entityId,
        json(mergedPolicy),
        deadlineMs,
      );
    });
  }

  function create(t, id, student, lockId, entity, kinds, opts = {}) {
    check(t);
    ok(t.role === 'teacher');
    const target = key({ space: t.space, id: student }, entity);
    transaction(db, () => {
      const row = get('SELECT weights,errata_epoch FROM snapshot_locks WHERE lock_id=? AND space_id=?', lockId, t.space);
      ok(row && JSON.parse(row.weights).length === kinds.length);
      if (opts.cohortId) {
        const cohort = get('SELECT * FROM cohort_sessions WHERE cohort_id=? AND space_id=?', opts.cohortId, t.space);
        ok(cohort && cohort.lock_id === lockId && cohort.entity_id === entity);
      }
      const state = start(kinds, Math.max(1, row.errata_epoch));
      if (opts.originEntityIds !== undefined) {
        ok(Array.isArray(opts.originEntityIds) && opts.originEntityIds.length === kinds.length);
        const questions = lockedQuestions(db, { space: t.space, lock: lockId, state });
        for (const [i, source] of opts.originEntityIds.entries()) {
          if (source === null) continue;
          ok(typeof source === 'string' && source.length);
          const original = readComponent(db, t.space, source, 'restricted')?.body;
          ok(original && !original.questions?.length && !original.manifest?.items?.length &&
            Object.entries(original).every(([k, v]) => isDeepStrictEqual(questions[i][k], v)));
          state.slots[i].originEntityId = source;
        }
      }
      run('INSERT INTO run_order(rid) VALUES(?)', id);
      run(
        'INSERT INTO oc_runs(id,space,student,lock,target,state,score,cohort_id,deadline_override_ms) VALUES(?,?,?,?,?,?,NULL,?,?)',
        id,
        t.space,
        student,
        lockId,
        target,
        json(state),
        opts.cohortId ?? null,
        opts.deadlineOverrideMs ?? null,
      );
      for (let slot = 0; slot < kinds.length; slot += 1) {
        run(
          'INSERT INTO participant_draft_meta(run,slot,answered_once,change_count,student_flag,active_sec,last_answer_hash) VALUES(?,?,0,0,NULL,0,NULL)',
          id,
          slot,
        );
      }
      for (const name of new Set([entity, ...concepts(lockId)])) {
        const dep = key({ space: t.space, id: student }, name);
        run('INSERT INTO oc_deps VALUES(?,?)', id, dep);
        run("INSERT OR IGNORE INTO oc_views VALUES(?,0,0,'[]')", dep);
      }
    });
  }

  function seedDraftMeta(t, runId, slot, { answeredOnce = 0, changeCount = 0, studentFlag = null, activeSec = 0, lastAnswerText = null } = {}) {
    check(t);
    ok(t.role === 'teacher' && (answeredOnce === 0 || answeredOnce === 1));
    ok(changeCount === null || (Number.isInteger(changeCount) && changeCount >= 0));
    ok(studentFlag === null || studentFlag === 'unsure' || studentFlag === 'confident');
    const row = get('SELECT state FROM oc_runs WHERE id=? AND space=?', runId, t.space);
    ok(row && JSON.parse(row.state).slots[slot]);
    const ansHash = typeof lastAnswerText === 'string' ? createHash('sha256').update(lastAnswerText).digest('hex') : null;
    run(
      `INSERT INTO participant_draft_meta(run,slot,answered_once,change_count,student_flag,active_sec,last_answer_hash)
       VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(run,slot) DO UPDATE SET
         answered_once=excluded.answered_once,
         change_count=excluded.change_count,
         student_flag=excluded.student_flag,
         active_sec=excluded.active_sec,
         last_answer_hash=excluded.last_answer_hash`,
      runId,
      slot,
      answeredOnce,
      changeCount,
      studentFlag,
      activeSec,
      ansHash,
    );
  }

  function readDraftMeta(a, runId, slot) {
    check(a);
    const row = get('SELECT student, state FROM oc_runs WHERE id=? AND space=?', runId, a.space);
    ok(row && (a.role === 'teacher' || row.student === a.id));
    ok(JSON.parse(row.state).slots[slot]);
    const meta = get('SELECT * FROM participant_draft_meta WHERE run=? AND slot=?', runId, slot);
    return meta
      ? {
          answeredOnce: meta.answered_once,
          changeCount: meta.change_count,
          studentFlag: meta.student_flag,
          activeSec: meta.active_sec,
        }
      : { answeredOnce: 0, changeCount: 0, studentFlag: null, activeSec: 0 };
  }

  function recordDraftProgress(a, runId, slot, { answerText, studentFlag, activeDeltaSec = 0 } = {}) {
    check(a);
    ok(a.role === 'student' && Number.isInteger(slot) && Number.isInteger(activeDeltaSec) && activeDeltaSec >= 0);
    if (studentFlag !== undefined) {
      ok(studentFlag === null || studentFlag === 'unsure' || studentFlag === 'confident');
    }
    return transaction(db, () => {
      const { state: st } = runFor(a, runId, 'student');
      ok(st.phase === 'IN_PROGRESS' && st.slots[slot] && !st.slots[slot].submitted);
      const cur = get('SELECT * FROM participant_draft_meta WHERE run=? AND slot=?', runId, slot) ?? {
        answered_once: 0,
        change_count: 0,
        student_flag: null,
        active_sec: 0,
        last_answer_hash: null,
      };
      let nextAnsweredOnce = cur.answered_once;
      let nextChangeCount = cur.change_count;
      let nextHash = cur.last_answer_hash;
      if (typeof answerText === 'string' && answerText.trim().length > 0) {
        const incomingHash = createHash('sha256').update(answerText).digest('hex');
        if (cur.answered_once === 0) {
          nextAnsweredOnce = 1;
          nextHash = incomingHash;
        } else if (incomingHash !== cur.last_answer_hash) {
          nextHash = incomingHash;
          if (cur.change_count !== null) {
            nextChangeCount = cur.change_count + 1;
          }
        }
      }
      const nextFlag = studentFlag !== undefined ? studentFlag : cur.student_flag;
      const nextActiveSec = cur.active_sec + activeDeltaSec;
      run(
        `INSERT INTO participant_draft_meta(run,slot,answered_once,change_count,student_flag,active_sec,last_answer_hash)
         VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(run,slot) DO UPDATE SET
           answered_once=excluded.answered_once,
           change_count=excluded.change_count,
           student_flag=excluded.student_flag,
           active_sec=excluded.active_sec,
           last_answer_hash=excluded.last_answer_hash`,
        runId,
        slot,
        nextAnsweredOnce,
        nextChangeCount,
        nextFlag,
        nextActiveSec,
        nextHash,
      );
      return {
        answeredOnce: nextAnsweredOnce,
        changeCount: nextChangeCount,
        studentFlag: nextFlag,
        activeSec: nextActiveSec,
      };
    });
  }

  function page(a, id, i, layer) {
    check(a);
    ok(a.role === 'student' && Number.isSafeInteger(i) && ['exam', 'red', 'book', 'round'].includes(layer));
    const row = get('SELECT state FROM oc_runs WHERE id=? AND space=? AND student=?', id, a.space, a.id);
    ok(row && JSON.parse(row.state).slots[i]);
    const current = get('SELECT rev, content AS text FROM oc_pages WHERE run=? AND slot=? AND layer=?', id, i, layer);
    if (!current) return { rev: 0, text: '' };
    if (layer === 'exam' || layer === 'red') {
      const { data } = readPage(get, id, i, layer);
      const disclosed = JSON.parse(row.state).phase === 'RELEASED';
      if (!disclosed && (data.manualVerdict || data.lastManualRevision || data.teacherComment || data.annotation?.authorRole === 'teacher')) {
        delete data.manualVerdict;
        delete data.lastManualRevision;
        delete data.teacherComment;
        delete data.teacherBp;
        if (data.annotation?.authorRole === 'teacher') delete data.annotation;
        if (layer === 'red') delete data.updatedAt;
        return Object.keys(data).length ? { rev: current.rev, text: json(data) } : { rev: 0, text: '' };
      }
    }
    return { ...current };
  }

  function atomically(work) {
    return transaction(db, work);
  }

  function afterWrite() {
    if (!paused) drainProjections();
  }

  const runFor = (actor, id, role) => readRunRow(db, actor, id, role);

  function notify(row, type, state, events, extraEntities = []) {
    const previous = all('SELECT target FROM oc_deps WHERE run=? AND json_array_length(target)=3', row.id).map(x => x.target);
    const current = new Set([row.target]);
    const student = { space: row.space, id: row.student };
    for (const name of [...concepts(row.lock), ...extraEntities]) current.add(key(student, name));
    const affectedTargets = [...new Set([...previous, ...current])];
    if (events.length || (state.phase === 'RELEASED' && type === 'confirm')) {
      for (const target of affectedTargets) {
        run("INSERT INTO oc_views VALUES(?,1,0,'[]') ON CONFLICT(target) DO UPDATE SET v=v+1", target);
        if (current.has(target)) run('INSERT OR IGNORE INTO oc_deps VALUES(?,?)', row.id, target);
        else run('DELETE FROM oc_deps WHERE run=? AND target=?', row.id, target);
      }
    }
    const questions = state.slots.map(s => s.questionKey).filter(Boolean);
    for (const hook of txCommitHooks) {
      hook({
        runId: row.id, spaceId: row.space, studentId: row.student, cmdType: type,
        prevPhase: row.state.phase, nextPhase: state.phase, events, affectedTargets, questions,
      });
    }
    afterCommit(db, afterWrite);
  }

  function saveState(actor, row, { state, events, authority = actor.role }, evaluations) {
    const released = state.phase === 'RELEASED';
    if (released && state.slots.some(s => !s.questionKey)) {
      const keys = questionKeys(db, { ...row, state });
      for (const [i, name] of keys.entries()) {
        state.slots[i].questionKey = name;
        if (name !== JSON.parse(row.target)[2]) {
          run('INSERT OR IGNORE INTO oc_deps VALUES(?,?)', row.id, json([row.space, row.student, name, 'question']));
        }
      }
    }
    if (state.phase !== row.state.phase || state.published !== row.state.published) {
      state.policyRevision = (row.state.policyRevision ?? 1) + 1;
    }
    const score = released ? reduce(JSON.parse(row.weights), state.slots.map(s => s.epoch), evaluations, true).score : null;
    if (released) ok(score !== null);
    run('UPDATE oc_runs SET state=?, score=? WHERE id=?', json(state), score, row.id);
    for (const event of events) {
      record(actor, row, state, event, { bp: score, body: { type: event, id: row.id }, authority });
    }
  }

  function addMark(actor, row, state, cmd, human, { payload, occurred } = {}) {
    const { i, bp } = cmd;
    const epoch = state.slots[i].errataEpoch ?? Math.max(1, cmd.epoch);
    const parent = latestAttempt(db, row, i);
    const mark = record(actor, row, state, 'Evaluate', {
      authority: human ? 'teacher' : 'deterministic',
      slot: i, epoch, bp, parent, payload, occurred,
      body: { type: 'Evaluate', attempt: parent.seq, epoch, i },
    });
    run('INSERT INTO oc_marks VALUES(?,?,?,?,?,?)', row.id, mark, i, parent.seq, epoch, Number(human));
    return mark;
  }

  function apply(actor, row, cmd, options = {}) {
    const { type, i, epoch, bp } = cmd;
    if (['attempt', 'confirm', 'grade', 'errata'].includes(type)) bindRuleEpochs(db, row);
    const { id, state: prev } = row;
    if (i !== undefined) ok(Number.isInteger(i) && prev.slots[i]);
    if (type === 'begin' && prev.phase === 'LOCKED_EXPIRED') throw new Error('NOT_OPEN');
    // 只校验新命令。已经交卷的同号重试由 once 返回当时的回执。
    if (type === 'seal' && prev.phase !== (actor.role === 'system' ? 'LOCKED_EXPIRED' : 'IN_PROGRESS')) {
      throw Object.assign(new Error('NOT_OPEN'), { code: 'SEAL_NOT_OPEN' });
    }
    if (type === 'extend') {
      if (!canExtend(row)) throw new Error('NOT_OPEN');
      if (cmd.newDeadlineMs !== undefined || row.deadlineMs !== null) {
        ok(Number.isSafeInteger(cmd.newDeadlineMs) && cmd.newDeadlineMs > row.now);
        run('UPDATE oc_runs SET deadline_override_ms=? WHERE id=? AND space=?', cmd.newDeadlineMs, id, row.space);
      }
    }
    if (type === 'draft') {
      const { layer, rev, text } = cmd;
      const current = page(actor, id, i, layer);
      ok(current.rev === rev && typeof text === 'string' && Buffer.byteLength(text) <= 1048576);
      const sealed = ['SUBMITTED_FROZEN', 'RELEASED'].includes(prev.phase);
      ok(layer === 'book' || (layer === 'red' ? sealed : prev.phase === 'IN_PROGRESS' && !prev.slots[i].submitted));
      run(`INSERT INTO oc_pages VALUES(?,?,?,?,?) ON CONFLICT(run,slot,layer)
           DO UPDATE SET rev=excluded.rev, content=excluded.content`, id, i, layer, rev + 1, text);
      return { rev: rev + 1 };
    }
    // 自动封存由系统签章，原有草稿仍归这张卷的作答人。
    const owner = actor.role === 'system' ? { space: row.space, id: row.student, role: 'student' } : actor;
    const freeze = slot => ({ snapshot: page(owner, id, slot, 'exam'), round: page(owner, id, slot, 'round') });
    const { state, events, dispatch } = step(prev, cmd);
    if (type === 'extend') state.deadlineRevision = (prev.deadlineRevision ?? 1) + 1;
    if (type === 'seal' && state.phase === 'SUBMITTED_FROZEN' && publicationAllowed(row)) {
      state.published = true;
      releaseIfReady(state, events);
    }
    if (type === 'hint') recordObservation(prev, state, options.observedSlot, options.observationType);
    if (prev.phase === 'IN_PROGRESS') updateAi(row, state);
    const human = options.human ?? (state.slots[i]?.kind === 'manual');
    const automatic = type === 'grade' && !human;
    const kind = type === 'attempt' ? 'Attempt' : type === 'hint' ? 'ObserveAid' : 'Govern';
    const seq = record(actor, row, state, kind, {
      authority: automatic ? 'deterministic' : actor.role,
      slot: i ?? options.observedSlot ?? null, epoch: type === 'attempt' ? state.slots[i].errataEpoch ?? 1 : epoch ?? 0,
      body: { cmd, dispatch, ...(type === 'attempt' ? freeze(i) : {}) },
      payload: options.observationType === 'reveal' ? { observationType: 'reveal' } : undefined,
      question: options.question,
    });
    if (type === 'attempt') {
      run('INSERT INTO oc_marks VALUES(?,?,?,NULL,?,0)', id, seq, i, state.slots[i].errataEpoch ?? 1);
    }
    if (type === 'seal' && prev.phase !== state.phase) {
      const questions = lockedQuestions(db, row);
      for (const draft of frozenDrafts(state.slots, freeze)) {
        record(owner, row, state, 'Govern', { ...draft, question: questions[draft.slot] });
      }
    }
    const evaluated = type === 'confirm' || (type === 'grade' && prev.slots[i].bp === null && state.slots[i].bp !== null);
    if (evaluated) {
      const occurred = human ? Date.now() : undefined;
      const evaluationSeq = addMark(actor, row, state, cmd, human, { occurred });
      options.onEvaluated?.(evaluationSeq, occurred);
    }
    const evaluations = readRunMarks(db, id);
    if (evaluated) {
      const slot = state.slots[i];
      const verdict = reduce([10000], [slot.epoch], evaluations.filter(m => m.i === i).map(m => ({ ...m, i: 0 })), true);
      slot.bp = verdict.score;
      slot.needs_human_recheck = verdict.needs_human_recheck;
    }
    saveState(actor, row, { state, events, authority: automatic ? 'deterministic' : actor.role }, evaluations);
    notify(row, type, state, events, options.extraEntities);
    return { seq, phase: state.phase };
  }

  function write(actor, id, token, cmd) {
    const { type, i, answer } = cmd;
    const allowed =
      type === 'draft' ? ['type', 'i', 'layer', 'rev', 'text']
        : type === 'attempt' ? ['type', 'i', 'answer']
          : ['grade', 'confirm'].includes(type) ? ['type', 'i', 'epoch', 'bp']
            : type === 'extend' && Object.hasOwn(cmd, 'newDeadlineMs') ? ['type', 'newDeadlineMs']
              : type === 'errata' ? ['type', 'i'] : ['type'];
    ok(Object.keys(cmd).every(k => allowed.includes(k)) && allowed.every(k => Object.hasOwn(cmd, k)));
    if (type === 'attempt') return submit(actor, id, token, [{ slot: i, answer }], { source: 'write' }).ack;
    if (type === 'hint') return observe(actor, id, token).ack;
    return atomically(() => {
      const row = runFor(actor, id, ['begin', 'seal', 'draft'].includes(type) ? 'student' : 'teacher');
      if (type === 'grade' && row.state.slots[i]?.kind === 'manual') {
        const grades = [{ slot: i, epoch: cmd.epoch, bp: cmd.bp }];
        return gradeBatch(actor, row, token, { grades, release: false, origin: 'write' }).ack;
      }
      if (type === 'confirm') return once(actor, id, type, token, cmd, () => commitNativeVerdict(actor, row, token, cmd)).ack;
      return once(actor, id, type, token, cmd, () => ({ ack: apply(actor, row, cmd) })).ack;
    });
  }

  const { sealExpired, previewAssignmentSeal, sealExpiredAssignment } = createAssignmentSealing({
    get, all, run, atomically, once, runFor, apply,
  });

  function beginIfNeeded(actor, row, token) {
    if (row.state.phase !== 'NOT_STARTED') return row;
    write(actor, row.id, token, { type: 'begin' });
    return runFor(actor, row.id, 'student');
  }

  function observe(actor, id, token, input) {
    return atomically(() => {
      const row = runFor(actor, id, 'student');
      const observationType = input?.observationType ?? 'hint';
      ok(['hint', 'reveal'].includes(observationType));
      const body = { type: 'hint' };
      const slot = input?.slot ?? null;
      if (slot !== null) ok(Number.isInteger(slot) && row.state.slots[slot]);
      const observedSlot = row.state.slots.length === 1 ? null : slot;
      const request = observedSlot === null ? { observationType } : { observationType, slot: observedSlot };
      const result = once(actor, id, 'hint', token, request, () => {
        const active = input ? beginIfNeeded(actor, row, 'auto_begin:' + id) : row;
        const ack = apply(actor, active, body, { observationType, observedSlot });
        return { ack, fact: {
          factId: 'obs_' + randomUUID().replaceAll('-', '').slice(0, 16),
          kind: 'observation', observationType, recordedAt: new Date().toISOString(),
        } };
      }, { body, token: input ? 'obs:' + token : token, detail: input });
      if (result.historical) {
        const event = readLinkedEvent(db, result.ack.seq)?.skeleton;
        assertEventMatch(event?.kind === 'ObserveAid');
        result.fact = { factId: event.eventId, kind: 'observation', observationType: 'hint', recordedAt: new Date(event.recordedAt).toISOString() };
      }
      return result;
    });
  }

  function submit(actor, id, token, answers, { source, seal = false, detail } = {}) {
    return atomically(() => {
      const row = runFor(actor, id, 'student');
      const questions = lockedQuestions(db, row);
      const seen = new Set();
      const deliveries = answers.map(item => {
        ok(Number.isInteger(item.slot) && row.state.slots[item.slot] && !seen.has(item.slot));
        seen.add(item.slot);
        return prepareDelivery(questions[item.slot], item);
      });
      const command = item => ({ type: 'attempt', i: item.slot, answer: item.answer });
      const first = deliveries[0];
      const body = first ? command(first) : { type: 'seal' };
      const request = first ? { answers: deliveries.map(d => d.intent), seal } : body;
      const stepToken = source === 'portal' ? 'sub:' + token : source === 'write' ? token
        : first ? token + ':att:' + first.slot : token + ':seal';
      ok(first || seal);
      const result = once(actor, id, body.type, token, request, () => {
        let active = source === 'write' ? row : beginIfNeeded(actor, row, source === 'exam' ? token + ':begin' : 'auto_begin:' + id);
        if (['SUBMITTED_FROZEN', 'RELEASED'].includes(active.state.phase)) throw new Error('RUN_FROZEN');
        if (first && active.state.phase !== 'IN_PROGRESS') throw new Error('NOT_OPEN');
        const facts = [];
        let ack;
        for (const item of deliveries) {
          const { slot, companionInk, question } = item;
          const current = readPage(get, id, slot);
          const previous = current.data.deliveries ?? [];
          if (source === 'portal') checkDelivery(item, previous, detail?.attemptIntent);
          const fact = deliveryFact(active, item, token, previous.length + 1, exposureFor(active.state, slot));
          const verdict = current.data.manualVerdict;
          if (verdict) writeVerdictComment(get, run, id, slot, null);
          writePage(run, id, slot, 'exam', current, {
            deliveries: [...previous, fact], submittedAt: fact.recordedAt,
            // 重答后不再展示上次手批，保留版本号以免下一笔复用旧事实号。
            ...(verdict ? { manualVerdict: null, lastManualRevision: verdict.casRevision } : {}),
            ...(companionInk ? { companionInk } : {}),
          });
          const cmd = command(item);
          const execute = () => apply(actor, active, cmd, { question });
          if (!ack) ack = execute();
          else once(actor, id, 'attempt:' + slot, token, cmd, () => ({ ack: execute() }), { token: token + ':att:' + slot });
          facts.push(fact);
          active = runFor(actor, id, 'student');
        }
        if (seal) {
          if (first) write(actor, id, token + ':seal', { type: 'seal' });
          else ack = apply(actor, active, body);
          active = runFor(actor, id, 'student');
        }
        const autoGraded = [];
        const grader = { space: actor.space, id: source === 'exam' ? 'auto_grader_' + actor.space : 'system_auto_grader', role: 'teacher' };
        for (const item of deliveries) {
          const state = active.state.slots[item.slot];
          if (state.kind !== 'auto' || state.bp !== null) continue;
          const grade = gradeDelivery(item);
          if (!grade) continue;
          const subToken = source === 'exam' ? token + ':autograde:' + item.slot + ':e' + state.epoch : 'autograde:' + token;
          const cmd = { type: 'grade', i: item.slot, epoch: state.epoch, bp: grade.bp };
          once(grader, id, 'autograde:' + item.slot, token, cmd, () => ({
            ack: apply(grader, active, cmd, { human: false }),
          }), { token: subToken });
          autoGraded.push({ slot: item.slot, bp: grade.bp, verdict: grade.verdict });
          active = runFor(actor, id, 'student');
        }
        return { ack, fact: facts[0], autoGraded };
      }, {
        body, token: stepToken, detail,
        ...(source === 'exam' ? { group: 'exam-submit', alternateKind: first ? 'seal' : 'attempt' } : {}),
      });
      if (result.historical && first) {
        const old = readPage(get, id, first.slot).data.deliveries?.find(d => d.operationId === token);
        if (old) {
          if (digest(old.entries) !== digest(first.entries)) conflict();
          result.fact = old;
        }
      }
      return result;
    });
  }

  function saveDraft(actor, id, slot, slotId, input) {
    const { expectedRevision, value, studentFlag, clientMutationId } = input;
    return atomically(() => {
      const row = runFor(actor, id, 'student');
      ok(Number.isInteger(slot) && row.state.slots[slot]);
      const current = readPage(get, id, slot);
      const previous = { revision: current.data.draftRevision ?? 0, value: current.data.draftValue ?? null };
      const request = { type: 'answer_draft', slot, slotId, expectedRevision, value, studentFlag };
      const persist = () => {
        const active = beginIfNeeded(actor, row, 'auto_begin:' + id);
        if (active.state.phase !== 'IN_PROGRESS' || active.state.slots[slot].submitted) throw new Error('DRAFT_LOCKED');
        if (expectedRevision !== previous.revision) conflict();
        const revision = previous.revision + 1;
        writePage(run, id, slot, 'exam', current, {
          draftRevision: revision, draftValue: value, lastDraftMutationId: clientMutationId ?? null, updatedAt: new Date().toISOString(),
        });
        recordDraftProgress(actor, id, slot, {
          answerText: typeof value === 'string' ? value : value !== null ? json(value) : '', studentFlag, activeDeltaSec: 1,
        });
        return { ack: { revision, value } };
      };
      try {
        return clientMutationId ? once(actor, id, request.type, clientMutationId, request, persist).ack : persist().ack;
      } catch (error) {
        if (error.code === 'WORKFLOW_MUTATION_CONFLICT') error.current = previous;
        throw error;
      }
    });
  }

  const { selfReview, reflect } = createReviews(db, {
    get, run, ok, atomically, runFor, once, latestAttempt, record, afterWrite, readRunSettlement, page, write,
  });

  function recordCalibration(actor, { targetKey, action, targetEventSeq = null, occurredAtMs, nonce = randomUUID() }) {
    principal(actor);
    ok(typeof targetKey === 'string' && targetKey.trim() && ['slip_exempt', 'shelved', 'reactivate'].includes(action));
    return atomically(() => {
      const target = key(actor, targetKey);
      const question = json([actor.space, actor.id, targetKey, 'question']);
      const ref = targetEventSeq === null
        ? get('SELECT run FROM oc_deps WHERE target IN (?,?) ORDER BY run LIMIT 1', target, question)
        : get('SELECT run FROM event_links WHERE seq=?', targetEventSeq);
      ok(ref);
      const row = runFor(actor, ref.run, 'student');
      const request = { type: 'calibrate', targetKey, action, targetEventSeq, occurredAtMs };
      return once(actor, row.id, request.type, nonce, request, () => {
        const parent = targetEventSeq === null ? null : readLinkedEvent(db, targetEventSeq)?.skeleton;
        if (targetEventSeq !== null) {
          assertEventMatch(parent && parent.lockId === row.lock);
          ok(get('SELECT 1 FROM oc_deps WHERE run=? AND target IN (?,?)', row.id, target, question));
          if (row.state.slots.some(s => s.questionKey === targetKey)) ok(row.state.slots[parent.slot]?.questionKey === targetKey);
        }
        const occurred = occurredAtMs ?? Date.now();
        const effectiveOccurredAt = parent?.occurredAt ?? occurred;
        const eventSeq = record(actor, row, row.state, 'Calibrate', {
          slot: parent?.slot ?? null, epoch: parent?.errataEpoch ?? 0, parent, occurred,
          payload: { targetKey, action, targetEventSeq },
        });
        run(`INSERT INTO learner_calibrations(event_seq, space_id, principal_id, target_key, target_event_seq, effective_occurred_at, action)
          VALUES(?,?,?,?,?,?,?)`, eventSeq, actor.space, actor.id, targetKey, targetEventSeq, effectiveOccurredAt, action);
        for (const hook of txCommitHooks) {
          hook({ runId: row.id, spaceId: row.space, studentId: row.student, cmdType: 'calibrate',
            prevPhase: row.state.phase, nextPhase: row.state.phase, events: [], affectedTargets: [target] });
        }
        afterCommit(db, afterWrite);
        return { ack: { eventSeq, effectiveOccurredAt } };
      }).ack;
    });
  }

  const writeVerdict = createVerdictWriter(get, run);

  // 原生回执指向批改命令，评价仍用原生载荷。只在确实产生评价时把它和门户事实绑定。
  function commitNativeVerdict(actor, row, token, cmd) {
    let receipt;
    const ack = apply(actor, row, cmd, {
      onEvaluated(evaluationSeq, occurred) {
        const input = { slot: cmd.i, bp: cmd.bp, epoch: cmd.epoch, evaluationSeq };
        const origin = cmd.type === 'confirm' ? 'confirm' : 'write';
        receipt = writeVerdict(actor, row, token, input, origin, occurred)?.receipt;
      },
    });
    return { ack, epoch: cmd.epoch, ...receipt };
  }

  function commitVerdict(actor, id, token, input, origin) {
    const row = runFor(actor, id, 'teacher');
    const { slot: i, target, bp, epoch } = input;
    const cmd = { type: 'grade', i, epoch, bp };
    if (origin === 'write') return commitNativeVerdict(actor, row, token, cmd);
    ok(row.state.slots[i].submitted);
    bindRuleEpochs(db, row);
    const occurred = Date.now();
    const verdict = writeVerdict(actor, row, token, input, origin, occurred);
    const state = structuredClone(row.state);
    const slot = state.slots[i];
    const seq = addMark(actor, row, state, cmd, true, { payload: verdict.payload, occurred });
    delete slot.pendingRegrade;
    Object.assign(slot, { bp, needs_human_recheck: false });
    if (state.phase === 'SUBMITTED_FROZEN' && publicationAllowed(row)) state.published = true;
    const events = [];
    releaseIfReady(state, events);
    saveState(actor, row, { state, events }, readRunMarks(db, id));
    notify(row, 'confirm', state, events);
    return { ack: { seq, phase: state.phase }, epoch, ...verdict.receipt };
  }

  const gradeBatch = createGradeBatch(once, commitVerdict, (actor, id) =>
    apply(actor, runFor(actor, id, 'teacher'), { type: 'publish' }));

  function verdict(actor, id, token, input) {
    return atomically(() => {
      const row = runFor(actor, id, 'teacher');
      const slot = targetSlot(get, row, input.target);
      return gradeBatch(actor, row, token, { grades: [{ ...input, slot }], release: false, origin: 'portal' });
    });
  }

  function gradeAndRelease(actor, id, token, batch) {
    return atomically(() => {
      const row = runFor(actor, id, 'teacher');
      const result = gradeBatch(actor, row, token, batch);
      return { ok: true, runId: id, phase: result.phase ?? result.ack.phase };
    });
  }

  const revoke = createRevoker(db, {
    atomically, get, run, runFor, once, record, readLinkedEvent, readRunMarks, latestAttempt, reduce, saveState, notify,
  });

  const { errata, drainErrata, onPendingRegrade, hasPendingRegrade } = createErrata(db, {
    all, get, atomically, once, runFor, record, readLinkedEvent, latestAttempt, readRunMarks, addMark, saveState, notify, ok,
  });

  function drain() {
    drainErrata();
    drainProjections();
  }
  if (!deferDrain) drain();

  function publishCohort(actor, cohortId, token, detail) {
    check(actor);
    ok(actor.role === 'teacher' && typeof token === 'string' && token.length > 0);
    return atomically(() => {
      const cohort = get('SELECT * FROM cohort_sessions WHERE cohort_id=? AND space_id=?', cohortId, actor.space);
      ok(cohort);
      if (!cohort.released) run('UPDATE cohort_sessions SET released=1 WHERE cohort_id=?', cohortId);
      const runs = all('SELECT id FROM oc_runs WHERE cohort_id=? AND space=? ORDER BY id', cohortId, actor.space);
      return runs.map(({ id }) => {
        const row = runFor(actor, id, 'teacher');
        const cmd = { type: 'publish' };
        return once(actor, id, cmd.type, token, cmd, () => ({ ack: apply(actor, row, cmd) }), {
          token: token + ':' + id, detail,
        }).ack;
      });
    });
  }

  function prepare(a, entity) {
    check(a);
    ok(a.role === 'student');
    const target = key(a, entity);
    const fetch = () => get('SELECT v, body FROM oc_views WHERE target=? AND applied=v', target);
    const before = fetch();
    ok(before);
    return () => {
      ok(fetch()?.v === before.v);
      return JSON.parse(before.body);
    };
  }

  function principal(a) {
    check(a);
    ok(a.role === 'student');
  }

  function next(a) {
    principal(a);
    const row = get(
      `SELECT json_extract(o.target,'$[2]') entity, o.v version
       FROM oc_outbox o JOIN oc_views w USING(target)
       WHERE o.v=w.v AND w.v=w.applied AND json_extract(o.target,'$[0]')=? AND json_extract(o.target,'$[1]')=?
       ORDER BY o.rowid LIMIT 1`,
      a.space,
      a.id,
    );
    return row ? { ...row } : null;
  }

  function ack(a, { entity, version }) {
    principal(a);
    ok(typeof entity === 'string' && Number.isSafeInteger(version) && version > 0);
    const target = key(a, entity);
    transaction(db, () => {
      ok(get('SELECT 1 FROM oc_views WHERE target=? AND v=? AND applied=v', target, version));
      run('DELETE FROM oc_outbox WHERE target=? AND v<=?', target, version);
    });
  }

  function inspect(a, id) {
    check(a);
    ok(a.role === 'teacher');
    const row = get('SELECT state FROM oc_runs WHERE id=? AND space=?', id, a.space);
    ok(row);
    return JSON.parse(row.state);
  }

  function output(a, entity, route) {
    ok(['api', 'zip', 'mcp', 'ai', 'cache'].includes(route));
    const current = prepare(a, entity);
    const snapshot = Buffer.from(json(current()));
    return async (send) => {
      await Promise.resolve();
      let bytes = Buffer.from(snapshot);
      if (route === 'zip') {
        bytes = await createDeterministicZipAsync([{ path: 'scores.json', bytes }], '2026-01-01T00:00:00.000Z');
      }
      current();
      return send(bytes);
    };
  }

  return {
    view,
    runAccess: (actor, runId) => readRunAccess(db, actor, runId),
    search,
    output,
    page,
    next,
    ack,
    create,
    createCohort,
    publishCohort,
    seedDraftMeta,
    readDraftMeta,
    recordDraftProgress,
    inspect,
    write,
    sealExpired,
    previewAssignmentSeal,
    sealExpiredAssignment,
    atomically,
    saveDraft,
    submit,
    observe,
    selfReview,
    reflect,
    recordCalibration,
    verdict,
    gradeAndRelease,
    revoke,
    errata,
    drainErrata,
    onPendingRegrade,
    hasPendingRegrade,
    prepare,
    read: (a, e) => prepare(a, e)(),
    drain,
    pause: (value) => {
      paused = value;
    },
    isPaused: () => paused,
    onTxCommit: (fn) => {
      txCommitHooks.push(fn);
    },
    onDrain: (fn) => {
      drainHooks.push(fn);
    },
  };
}
