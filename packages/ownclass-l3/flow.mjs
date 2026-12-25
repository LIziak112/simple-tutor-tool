import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readComponent, readLockedComponent, transaction } from '../ownclass-l1/assets.mjs';
import { createDeterministicZipAsync } from '../ownclass-l1/zip.mjs';
import { append, buildSkeleton, DETERMINISTIC_GRADER_ID, DETERMINISTIC_RULE_VERSION, readEvent } from '../ownclass-l2/kernel.mjs';
import { start, step } from './run.mjs';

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

export function reduce(weights, epochs, events, sealed) {
  ok(weights.every((w) => Number.isInteger(w) && w >= 0) && weights.reduce((a, b) => a + b, 0) === 10000);
  const all = new Map();
  for (const e of events) {
    ok(Number.isSafeInteger(e.seq) && e.seq > 0 && Number.isInteger(e.i) && e.i >= 0 && e.i < weights.length);
    ok(!all.has(e.seq) || isDeepStrictEqual(all.get(e.seq), e));
    all.set(e.seq, e);
  }
  const sorted = [...all.values()].sort((a, b) => a.seq - b.seq);
  let count = 0;
  let total = 0;
  let pending = false;
  let needs_human_recheck = false;
  for (const [i, w] of weights.entries()) {
    const list = sorted.filter((e) => e.i === i);
    const attempt = list.findLast((e) => e.attempt === undefined);
    if (!attempt) continue;
    count += 1;
    const frontier = new Map();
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
      for (const id of e.overrides ?? []) {
        const old = all.get(id);
        ok(id < e.seq && old?.attempt === attempt.seq && old.i === i);
        if (e.weight >= old.weight) frontier.delete(id);
      }
      frontier.set(e.seq, e);
    }
    const win = [...frontier.values()].sort((a, b) => b.weight - a.weight || b.seq - a.seq)[0];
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
  return { status, score: status === 'EVALUATED' ? Math.round(total / 10000) : null, needs_human_recheck };
}

function requireMatch(condition) {
  if (!condition) throw new Error('EVENT_CONFLICT');
}

function hasTable(db, name) {
  return Boolean(_prep(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
}

const liveMarks = 'SELECT m.*, l.run AS linkedRun FROM oc_marks m LEFT JOIN event_links l ON l.seq=m.seq';

function markRun(db, id) {
  if (id === undefined || !hasTable(db, 'oc_runs')) return null;
  return _prep(db, `SELECT r.lock, r.space, l.space_id AS lockSpace FROM oc_runs r
    LEFT JOIN snapshot_locks l ON l.lock_id=r.lock WHERE r.id=?`).get(id);
}

function markAt(db, seq) {
  const live = hasTable(db, 'oc_marks') && _prep(db, liveMarks + ' WHERE m.seq=?').get(seq);
  const erased = hasTable(db, 'erased_mark_edges') && _prep(db, 'SELECT * FROM erased_mark_edges WHERE seq=?').get(seq);
  requireMatch(!live || !erased);
  return live || erased;
}

function resolveMark(event, mark, run, parent) {
  requireMatch(event);
  const { sourceVersion, skeleton, payload } = event;
  const { slot, epoch, attempt, human } = mark;
  const kind = attempt === null ? 'Attempt' : 'Evaluate';
  const unknownKind = sourceVersion < 2 && skeleton.kind === 'Event' && payload === null;
  requireMatch(unknownKind || skeleton.kind === kind);
  requireMatch(Number.isSafeInteger(slot) && slot >= 0 && (skeleton.slot === slot || (sourceVersion < 2 && skeleton.slot === null)));
  requireMatch(Number.isSafeInteger(epoch) && epoch >= 0 && (skeleton.errataEpoch === epoch || (sourceVersion < 2 && skeleton.errataEpoch === null)));
  if (Object.hasOwn(mark, 'run')) {
    requireMatch(typeof mark.run === 'string' && mark.run.length > 0);
    if (run) {
      requireMatch(run.lock === skeleton.lockId && run.space === run.lockSpace);
      requireMatch(run.space === skeleton.spaceId || (sourceVersion < 2 && !skeleton.spaceId));
      requireMatch(mark.linkedRun === mark.run || (payload === null && mark.linkedRun === null));
    } else {
      // 旧账本可能只有评分表与事件链接。必须由两处同序号的记录确证场次。
      requireMatch(sourceVersion < 2 && mark.linkedRun === mark.run);
    }
  } else {
    requireMatch(payload === null);
  }
  let parentSeqs = skeleton.parentSeqs;
  if (attempt === null) {
    requireMatch(human === 0 && !parentSeqs?.length);
  } else {
    requireMatch((human === 0 || human === 1) && skeleton.bp !== null);
    if (skeleton.graderId !== null) {
      requireMatch(skeleton.graderId === (human ? 'ownclass.teacher-rubric' : DETERMINISTIC_GRADER_ID));
    }
    requireMatch(parent && parent.kind === 'Attempt' && parent.seq === attempt && attempt < mark.seq);
    requireMatch(parent.lockId === skeleton.lockId && parent.slot === slot && parent.errataEpoch <= epoch);
    if (parentSeqs === null || (unknownKind && parentSeqs.length === 0)) {
      requireMatch(sourceVersion < 2);
      parentSeqs = [attempt];
    }
    requireMatch(parentSeqs.length === 1 && parentSeqs[0] === attempt);
  }
  return { sourceVersion, skeleton: { ...skeleton, kind, slot, errataEpoch: epoch, parentSeqs }, payload };
}

function needsRunMark(event) {
  const s = event?.skeleton;
  return s?.kind === 'Evaluate' && s.slot !== null && s.parentSeqs?.length === 1;
}

export function readLinkedEvent(db, seq) {
  const event = readEvent(db, seq);
  const mark = markAt(db, seq);
  if (!mark) {
    if (event?.sourceVersion < 2 && ['Evaluate', 'EvaluateSelf'].includes(event.skeleton.kind) &&
        event.skeleton.parentSeqs === null) throw new Error('LEGACY_SOURCE');
    if (needsRunMark(event) && hasTable(db, 'event_links')) {
      requireMatch(!_prep(db, 'SELECT 1 FROM event_links WHERE seq=? AND run IS NOT NULL').get(seq));
    }
    return event;
  }
  const run = markRun(db, mark.run);
  let parent;
  if (mark.attempt !== null) {
    const attempt = markAt(db, mark.attempt);
    requireMatch(attempt && attempt.attempt === null && attempt.run === mark.run);
    parent = resolveMark(readEvent(db, mark.attempt), attempt, run).skeleton;
  }
  return resolveMark(event, mark, run, parent);
}

export function readRunMarks(db, runId, slot) {
  // 只沿场次链接核对缺边。命令、自评和单独提交没有正式评分边，不能根据分值推断作答。
  const unmatched = _prep(db, `SELECT l.seq FROM event_links l
    LEFT JOIN oc_marks m ON m.seq=l.seq AND m.run=l.run
    WHERE l.run=? AND m.seq IS NULL`).all(runId);
  for (const { seq } of unmatched) {
    const event = readEvent(db, seq);
    requireMatch(event && (!needsRunMark(event) || (slot !== undefined && event.skeleton.slot !== slot)));
  }
  const rows = slot === undefined
    ? _prep(db, liveMarks + ' WHERE m.run=? ORDER BY m.seq').all(runId)
    : _prep(db, liveMarks + ' WHERE m.run=? AND m.slot=? ORDER BY m.seq').all(runId, slot);
  if (!rows.length) return [];
  const run = markRun(db, runId);
  const attempts = new Map();
  const hasErased = hasTable(db, 'erased_mark_edges');
  return rows.map((mark) => {
    const { seq, attempt, epoch, human } = mark;
    if (hasErased) requireMatch(!_prep(db, 'SELECT 1 FROM erased_mark_edges WHERE seq=?').get(seq));
    const { skeleton } = resolveMark(readEvent(db, seq), mark, run, attempts.get(attempt));
    const i = skeleton.slot;
    if (attempt === null) {
      attempts.set(seq, skeleton);
      return { i, seq, epoch, occurredAt: skeleton.occurredAt, envelope: skeleton.envelope };
    }
    return { i, seq, attempt, epoch, human: Boolean(human), weight: human ? 9 : 1, bp: skeleton.bp };
  });
}

export function connect(db) {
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

  function view(a, id) {
    check(a);
    const teacher = a.role === 'teacher';
    ok(teacher || a.role === 'student');
    const row = get(
      `SELECT r.student, r.score, r.lock, json_extract(r.state,'$.phase') phase
       FROM oc_runs r JOIN snapshot_locks l
       ON r.lock=l.lock_id AND r.space=l.space_id WHERE r.space=? AND r.id=?`,
      a.space,
      id,
    );
    ok(row && (teacher || (row.student === a.id && row.phase !== 'NOT_STARTED')));
    const locked = readLockedComponent(db, row.lock);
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

  function drain() {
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
  drain();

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
      const row = get('SELECT weights FROM snapshot_locks WHERE lock_id=? AND space_id=?', lockId, t.space);
      ok(row && JSON.parse(row.weights).length === kinds.length);
      if (opts.cohortId) {
        const cohort = get('SELECT * FROM cohort_sessions WHERE cohort_id=? AND space_id=?', opts.cohortId, t.space);
        ok(cohort && cohort.lock_id === lockId && cohort.entity_id === entity);
      }
      run('INSERT INTO run_order(rid) VALUES(?)', id);
      run(
        'INSERT INTO oc_runs(id,space,student,lock,target,state,score,cohort_id,deadline_override_ms) VALUES(?,?,?,?,?,?,NULL,?,?)',
        id,
        t.space,
        student,
        lockId,
        target,
        json(start(kinds)),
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
      const row = get('SELECT state FROM oc_runs WHERE id=? AND space=? AND student=?', runId, a.space, a.id);
      ok(row);
      const st = JSON.parse(row.state);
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
    return current ? { ...current } : { rev: 0, text: '' };
  }

  function write(actor, id, token, cmd) {
    check(actor);
    const { type, i, epoch, bp } = cmd;
    ok(typeof token === 'string' && token.length > 0);
    const allowed =
      type === 'draft'
        ? ['type', 'i', 'layer', 'rev', 'text']
        : type === 'attempt'
          ? ['type', 'i', 'answer']
          : ['grade', 'confirm'].includes(type)
            ? ['type', 'i', 'epoch', 'bp']
            : type === 'errata'
              ? ['type', 'i']
              : ['type'];
    ok(Object.keys(cmd).every((k) => allowed.includes(k)) && allowed.every((k) => Object.hasOwn(cmd, k)));
    const k = json([actor.space, actor.role, actor.id, id, token]);
    const ack = transaction(db, () => {
      const row = get(
        'SELECT r.*, l.weights FROM oc_runs r JOIN snapshot_locks l ON r.lock=l.lock_id WHERE r.id=? AND r.space=?',
        id,
        actor.space,
      );
      ok(
        row &&
          (['begin', 'seal', 'hint', 'attempt', 'draft'].includes(type)
            ? actor.role === 'student' && row.student === actor.id
            : actor.role === 'teacher'),
      );
      const old = get('SELECT * FROM oc_commands WHERE k=?', k);
      if (old) {
        ok(isDeepStrictEqual(JSON.parse(old.body), cmd));
        return JSON.parse(old.ack);
      }
      const prev = JSON.parse(row.state);
      if (i !== undefined) ok(Number.isInteger(i) && prev.slots[i]);
      if (type === 'draft') {
        const { layer, rev, text } = cmd;
        const current = page(actor, id, i, layer);
        ok(current.rev === rev && typeof text === 'string' && Buffer.byteLength(text) <= 1048576);
        const sealed = ['SUBMITTED_FROZEN', 'RELEASED'].includes(prev.phase);
        ok(layer === 'book' || (layer === 'red' ? sealed : prev.phase === 'IN_PROGRESS' && !prev.slots[i].submitted));
        run(
          `INSERT INTO oc_pages VALUES(?,?,?,?,?) ON CONFLICT(run,slot,layer)
           DO UPDATE SET rev=excluded.rev, content=excluded.content`,
          id,
          i,
          layer,
          rev + 1,
          text,
        );
        const res = { rev: rev + 1 };
        run('INSERT INTO oc_commands VALUES(?,?,?)', k, json(cmd), json(res));
        return res;
      }

      const freeze = (slot) => ({ snapshot: page(actor, id, slot, 'exam'), round: page(actor, id, slot, 'round') });
      const { state, events, dispatch } = step(prev, cmd);
      const release = state.phase === 'RELEASED';
      const weights = JSON.parse(row.weights);
      let slotFlag = null;
      if (i !== undefined) {
        slotFlag = get('SELECT student_flag FROM participant_draft_meta WHERE run=? AND slot=?', id, i)?.student_flag ?? null;
      } else {
        const flags = db
          .prepare('SELECT student_flag FROM participant_draft_meta WHERE run=? AND student_flag IS NOT NULL')
          .all(id)
          .map((r) => r.student_flag);
        slotFlag = flags.includes('unsure') ? 'unsure' : flags.includes('confident') ? 'confident' : null;
      }
      if (prev.phase === 'IN_PROGRESS') {
        const hasProposalsTable = Boolean(get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='staging_proposals_v22'"));
        const liveAiCount = hasProposalsTable
          ? (get('SELECT count(*) AS n FROM staging_proposals_v22 WHERE run=? AND space=?', id, row.space)?.n ?? 0)
          : 0;
        if (liveAiCount > 0) state.ai = Math.max(state.ai ?? 0, 1);
      }
      const cohortRow = row.cohort_id
        ? get('SELECT policy_json FROM cohort_sessions WHERE cohort_id=? AND space_id=?', row.cohort_id, row.space)
        : null;
      const containerKind = cohortRow ? JSON.parse(cohortRow.policy_json).containerKind ?? 'assignment' : 'assignment';
      const envelope = {
        authority: actor.role,
        exposure: state.exposure ?? 0,
        ai: state.ai ?? 0,
        container: containerKind,
      };
      const eventConcepts = concepts(row.lock);
      const commandEpoch = type === 'attempt' ? state.slots[i].epoch : epoch ?? 0;
      const record = (kindLabel, body, value = null, slotIdx = i ?? null, ep = commandEpoch, isHumanEval = false) => {
        const skel = buildSkeleton({
          kind: kindLabel,
          spaceId: row.space,
          slot: slotIdx,
          errataEpoch: ep,
          parentSeqs: kindLabel === 'Evaluate' ? [body.attempt] : [],
          graderId: value !== null ? (isHumanEval ? 'ownclass.teacher-rubric' : DETERMINISTIC_GRADER_ID) : null,
          ruleVersion: value !== null ? DETERMINISTIC_RULE_VERSION : null,
          envelope: { ...envelope, studentFlag: slotFlag },
        });
        const n = append(db, {
          eventId: 'evt:' + randomUUID(),
          lockId: row.lock,
          spaceId: row.space,
          actorRole: actor.role,
          errataEpoch: ep,
          graderId: skel.graderId,
          ruleVersion: skel.ruleVersion,
          conceptIds: eventConcepts,
          occurred: Date.now(),
          bp: value,
          skeleton: skel,
          payload: json({ body, envelope }),
        });
        run('INSERT INTO event_links VALUES(?,?,?)', n, id, actor.id);
        return n;
      };

      const seq = record(type === 'attempt' ? 'Attempt' : type === 'hint' ? 'ObserveAid' : 'Govern', {
        cmd,
        dispatch,
        ...(type === 'attempt' ? freeze(i) : {}),
      });
      if (type === 'attempt') {
        ok(cmd.answer !== undefined);
        run('INSERT INTO oc_marks VALUES(?,?,?,NULL,?,0)', id, seq, i, state.slots[i].epoch);
      }
      if (type === 'seal' && prev.phase !== state.phase) {
        for (const [slot, s] of state.slots.entries()) {
          if (s.submitted) continue;
          const attempt = record('Attempt', { type: 'Attempt', slot, ...freeze(slot) }, null, slot, s.epoch);
          run('INSERT INTO oc_marks VALUES(?,?,?,NULL,?,0)', id, attempt, slot, s.epoch);
        }
      }
      if (type === 'confirm' || (type === 'grade' && prev.slots[i].bp === null && state.slots[i].bp !== null)) {
        const attempt = get(
          'SELECT seq FROM oc_marks WHERE run=? AND slot=? AND attempt IS NULL ORDER BY seq DESC LIMIT 1',
          id,
          i,
        )?.seq;
        ok(attempt);
        const isManual = state.slots[i].kind === 'manual';
        const mark = record('Evaluate', { type: 'Evaluate', attempt, epoch, i }, bp, i, epoch, isManual);
        run('INSERT INTO oc_marks VALUES(?,?,?,?,?,?)', id, mark, i, attempt, epoch, Number(isManual));
      }

      const evaluations = readRunMarks(db, id);
      const score = release ? reduce(weights, state.slots.map((s) => s.epoch), evaluations, true).score : null;
      if (release) ok(score !== null);
      run('UPDATE oc_runs SET state=?, score=? WHERE id=?', json(state), score, id);
      for (const event of events) record(event, { type: event, id }, score);

      const previous = db
        .prepare('SELECT target FROM oc_deps WHERE run=?')
        .all(id)
        .map((x) => x.target);
      const current = new Set([row.target, ...eventConcepts.map((name) => key({ space: row.space, id: row.student }, name))]);
      const allAffectedTargets = [...new Set([...previous, ...current])];

      if (events.length || (release && type === 'confirm')) {
        for (const target of allAffectedTargets) {
          run("INSERT INTO oc_views VALUES(?,1,0,'[]') ON CONFLICT(target) DO UPDATE SET v=v+1", target);
          if (current.has(target)) run('INSERT OR IGNORE INTO oc_deps VALUES(?,?)', id, target);
          else run('DELETE FROM oc_deps WHERE run=? AND target=?', id, target);
        }
      }

      for (const hook of txCommitHooks) {
        hook({
          runId: id,
          spaceId: row.space,
          studentId: row.student,
          cmdType: type,
          prevPhase: prev.phase,
          nextPhase: state.phase,
          events,
          affectedTargets: allAffectedTargets,
        });
      }

      const res = { seq, phase: state.phase };
      run('INSERT INTO oc_commands VALUES(?,?,?)', k, json(cmd), json(res));
      return res;
    });
    if (!paused) drain();
    return ack;
  }

  function publishCohort(t, cohortId, token) {
    check(t);
    ok(t.role === 'teacher' && typeof token === 'string' && token.length > 0);
    const results = [];
    transaction(db, () => {
      const cohort = get('SELECT * FROM cohort_sessions WHERE cohort_id=? AND space_id=?', cohortId, t.space);
      ok(cohort);
      run('UPDATE cohort_sessions SET released=1 WHERE cohort_id=?', cohortId);
      const runs = db.prepare('SELECT id FROM oc_runs WHERE cohort_id=? AND space=? ORDER BY id').all(cohortId, t.space);
      for (const r of runs) {
        results.push(write(t, r.id, `${token}:${r.id}`, { type: 'publish' }));
      }
    });
    if (!paused) drain();
    return results;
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
