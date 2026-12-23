import { randomUUID } from 'node:crypto';
import { assertValidatorCoverage, grade, isUnanswered } from '@tutor/grading';
import { assets, ensureL1Columns, transaction } from '../ownclass-l1/assets.mjs';

export { compileSlots, deprecateEntity, linkEdge, lock, save, validateManifest } from '../ownclass-l1/assets.mjs';

assertValidatorCoverage();
const _STMT_CACHE = new WeakMap();
function _prep(db, sql) {
  let m = _STMT_CACHE.get(db);
  if (!m) { m = new Map(); _STMT_CACHE.set(db, m); }
  let st = m.get(sql);
  if (!st) { st = db.prepare(sql); m.set(sql, st); }
  return st;
}


export const DETERMINISTIC_GRADER_ID = 'ownclass.deterministic-v22';
export const DETERMINISTIC_RULE_VERSION = '2.2.0';

const AUTHORITY_WEIGHT_BY_ROLE = Object.freeze({
  teacher: 9,
  sandbox: 7,
  deterministic: 5,
  ai: 3,
  peer: 2,
  student: 1,
  system: 5,
});

const ALLOWED_SKELETON_TOP_KEYS = new Set([
  'schemaVersion',
  'kind',
  'spaceId',
  'slot',
  'errataEpoch',
  'graderId',
  'ruleVersion',
  'parentSeqs',
  'envelope',
]);

const ALLOWED_SKELETON_ENVELOPE_KEYS = new Set([
  'authority',
  'authorityWeight',
  'exposure',
  'ai',
  'container',
  'outputForm',
  'studentFlag',
]);

const SKELETON_FORBIDDEN_PII_NORMALIZED = new Set([
  'answer',
  'answers',
  'answerkey',
  'stem',
  'stemmd',
  'analysis',
  'analysismd',
  'suggestion',
  'text',
  'remark',
  'comment',
  'password',
  'credential',
  'ink',
  'snapshot',
  'student',
  'studentid',
  'teacher',
  'teacherid',
  'actor',
  'actorid',
  'principal',
  'principalid',
  'learneropaqueid',
  'email',
  'name',
]);

function assertZeroPiiSkeleton(obj, depth = 'top') {
  if (obj === null || obj === undefined) return;
  if (typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (const item of obj) assertZeroPiiSkeleton(item, 'array');
    return;
  }
  for (const [key, val] of Object.entries(obj)) {
    const norm = key.toLowerCase().replace(/[_-]/g, '');
    if (SKELETON_FORBIDDEN_PII_NORMALIZED.has(norm)) {
      throw new Error(`SKELETON_PII_FORBIDDEN:${key}`);
    }
    if (depth === 'top' && !ALLOWED_SKELETON_TOP_KEYS.has(key)) {
      throw new Error(`SKELETON_PII_FORBIDDEN:${key}`);
    }
    if (depth === 'envelope' && !ALLOWED_SKELETON_ENVELOPE_KEYS.has(key)) {
      throw new Error(`SKELETON_PII_FORBIDDEN:${key}`);
    }
    assertZeroPiiSkeleton(val, key === 'envelope' ? 'envelope' : 'nested');
  }
}

export function evaluateDeterministicSlot(q, answer) {
  const diagnostics = [];
  if (!q || typeof q !== 'object' || typeof q.type !== 'string') {
    return {
      bp: null,
      verdict: 'pending_review',
      diagnostics: ['invalid_question_descriptor'],
      graderId: DETERMINISTIC_GRADER_ID,
      ruleVersion: DETERMINISTIC_RULE_VERSION,
    };
  }
  if (q.answers === undefined) {
    diagnostics.push('missing_reference_answer');
  }
  if (['fill', 'response', 'matching', 'ordering'].includes(q.type)) {
    diagnostics.push('deferred_to_manual_or_self_review');
  } else if (answer === undefined || isUnanswered(answer)) {
    diagnostics.push(
      ['judge', 'choice', 'multi'].includes(q.type) ? 'unanswered_objective_zero' : 'unanswered_handwritten_pending',
    );
  }
  const verdictBool = grade(q, answer);
  if (verdictBool === null) {
    if (diagnostics.length === 0) diagnostics.push('unrecognized_or_pending_review');
    return {
      bp: null,
      verdict: 'pending_review',
      diagnostics,
      graderId: DETERMINISTIC_GRADER_ID,
      ruleVersion: DETERMINISTIC_RULE_VERSION,
    };
  }
  if (verdictBool) {
    diagnostics.push('deterministic_match');
    return {
      bp: 10000,
      verdict: 'correct',
      diagnostics,
      graderId: DETERMINISTIC_GRADER_ID,
      ruleVersion: DETERMINISTIC_RULE_VERSION,
    };
  }
  if (diagnostics.length === 0) diagnostics.push('deterministic_mismatch');
  return {
    bp: 0,
    verdict: 'incorrect',
    diagnostics,
    graderId: DETERMINISTIC_GRADER_ID,
    ruleVersion: DETERMINISTIC_RULE_VERSION,
  };
}

export function score(q, answer) {
  return evaluateDeterministicSlot(q, answer).bp;
}

function ensureL2Columns(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(causal_events)').all().map((c) => c.name));
  if (cols.size === 0) return;
  const additions = [
    ["event_space", "TEXT NOT NULL DEFAULT ''"],
    ["actor_role", "TEXT NOT NULL DEFAULT 'system'"],
    ["errata_epoch", "INTEGER NOT NULL DEFAULT 0"],
    ["grader_id", "TEXT"],
    ["rule_version", "TEXT"],
    ["skeleton_json", "TEXT NOT NULL DEFAULT '{}'"],
  ];
  for (const [name, def] of additions) {
    if (!cols.has(name)) {
      db.exec(`ALTER TABLE causal_events ADD COLUMN ${name} ${def}`);
    }
  }
}

export function install(db) {
  transaction(db, () => {
    db.exec(assets);
    ensureL1Columns(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS causal_events(
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT UNIQUE NOT NULL,
        lock_id TEXT NOT NULL REFERENCES snapshot_locks(lock_id),
        event_space TEXT NOT NULL DEFAULT '',
        actor_role TEXT NOT NULL DEFAULT 'system',
        errata_epoch INTEGER NOT NULL DEFAULT 0,
        grader_id TEXT,
        rule_version TEXT,
        concept_ids TEXT NOT NULL,
        occurred_at INTEGER NOT NULL,
        recorded_at INTEGER NOT NULL,
        bp INTEGER CHECK(bp BETWEEN 0 AND 10000),
        skeleton_json TEXT NOT NULL DEFAULT '{}',
        payload TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS submission_owner(
        event_id TEXT PRIMARY KEY REFERENCES causal_events(event_id),
        principal TEXT NOT NULL
      ) STRICT;
    `);
    ensureL2Columns(db);
    db.exec(`
      CREATE INDEX IF NOT EXISTS pending_lock ON causal_events(lock_id, seq) WHERE bp IS NULL;
      DROP TRIGGER IF EXISTS no_remove;
      CREATE TRIGGER no_remove BEFORE DELETE ON causal_events BEGIN
        SELECT RAISE(ABORT,'APPEND_ONLY');
      END;
      DROP TRIGGER IF EXISTS no_replace;
      CREATE TRIGGER no_replace BEFORE INSERT ON causal_events
      WHEN EXISTS(SELECT 1 FROM causal_events WHERE event_id=NEW.event_id OR seq=NEW.seq) BEGIN
        SELECT RAISE(ABORT,'APPEND_ONLY');
      END;
      DROP TRIGGER IF EXISTS no_rewrite;
      CREATE TRIGGER no_rewrite BEFORE UPDATE ON causal_events WHEN
        COALESCE((SELECT opened FROM _erasure_gate WHERE id=1),0)<>1
        OR (SELECT active_erase_op_id FROM _erasure_gate WHERE id=1) IS NULL
        OR NEW.payload IS NOT NULL
        OR NEW.seq IS NOT OLD.seq
        OR NEW.event_id IS NOT OLD.event_id
        OR NEW.lock_id IS NOT OLD.lock_id
        OR NEW.event_space IS NOT OLD.event_space
        OR NEW.actor_role IS NOT OLD.actor_role
        OR NEW.errata_epoch IS NOT OLD.errata_epoch
        OR NEW.grader_id IS NOT OLD.grader_id
        OR NEW.rule_version IS NOT OLD.rule_version
        OR NEW.concept_ids IS NOT OLD.concept_ids
        OR NEW.occurred_at IS NOT OLD.occurred_at
        OR NEW.recorded_at IS NOT OLD.recorded_at
        OR NEW.bp IS NOT OLD.bp
        OR NEW.skeleton_json IS NOT OLD.skeleton_json
      BEGIN
        SELECT RAISE(ABORT,'IMMUTABLE');
      END;
    `);
  });
}

export function buildSkeleton({
  kind = 'Event',
  spaceId = '',
  slot = null,
  errataEpoch = 0,
  graderId = null,
  ruleVersion = null,
  parentSeqs = [],
  envelope = null,
} = {}) {
  assertZeroPiiSkeleton(envelope, 'envelope');
  const normalizedEnvelope = envelope
    ? {
        authority: String(envelope.authority ?? 'system'),
        authorityWeight: Number.isFinite(envelope.authorityWeight)
          ? envelope.authorityWeight
          : (AUTHORITY_WEIGHT_BY_ROLE[envelope.authority] ?? 5),
        exposure: Number.isInteger(envelope.exposure) ? envelope.exposure : 0,
        ai: Number.isInteger(envelope.ai) ? envelope.ai : 0,
        container: String(envelope.container ?? 'assignment'),
        outputForm: String(envelope.outputForm ?? 'constructed'),
        studentFlag: envelope.studentFlag === 'unsure' || envelope.studentFlag === 'confident' ? envelope.studentFlag : null,
      }
    : null;
  const skel = {
    schemaVersion: 1,
    kind,
    spaceId,
    slot,
    errataEpoch,
    graderId,
    ruleVersion,
    parentSeqs: Array.isArray(parentSeqs) ? parentSeqs.filter((n) => Number.isSafeInteger(n) && n > 0) : [],
    ...(normalizedEnvelope ? { envelope: normalizedEnvelope } : {}),
  };
  assertZeroPiiSkeleton(skel);
  return skel;
}

export function append(
  db,
  {
    eventId,
    lockId,
    conceptIds,
    occurred,
    bp,
    payload,
    spaceId = '',
    actorRole = 'system',
    errataEpoch = 0,
    graderId = null,
    ruleVersion = null,
    skeleton = null,
  },
) {
  if (!conceptIds.every((id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id))) {
    throw new Error('CONCEPT');
  }
  const normalizedConcepts = JSON.stringify([...new Set(conceptIds)].sort());
  const skelObj =
    skeleton ??
    buildSkeleton({
      kind: 'Event',
      spaceId,
      errataEpoch,
      graderId,
      ruleVersion,
    });
  assertZeroPiiSkeleton(skelObj);
  const skeletonJson = JSON.stringify(skelObj);
  return _prep(
    db,
    `INSERT INTO causal_events(
        event_id, lock_id, event_space, actor_role, errata_epoch, grader_id, rule_version,
        concept_ids, occurred_at, recorded_at, bp, skeleton_json, payload
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      eventId,
      lockId,
      spaceId,
      actorRole,
      errataEpoch,
      graderId,
      ruleVersion,
      normalizedConcepts,
      occurred,
      Date.now(),
      bp,
      skeletonJson,
      payload,
    ).lastInsertRowid;
}

export function redact(db, id, after) {
  transaction(db, () => {
    db.prepare('UPDATE _erasure_gate SET opened=1,active_erase_op_id=? WHERE id=1').run(randomUUID());
    db.prepare('UPDATE causal_events SET payload=NULL WHERE event_id=?').run(id);
    after?.();
    db.exec('UPDATE _erasure_gate SET opened=0,active_erase_op_id=NULL WHERE id=1');
  });
}

function requireActor(actor, role) {
  if (actor?.role !== role || ![actor.space, actor.id].every((x) => typeof x === 'string' && x.trim())) {
    throw new Error('DENIED');
  }
}

function submission(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('INVALID_SUBMISSION');
  return 'submit:' + id;
}

export function submit(db, actor, id, lockId, answer) {
  requireActor(actor, 'student');
  return transaction(db, () => {
    const row = db
      .prepare('SELECT restricted, errata_epoch FROM snapshot_locks WHERE lock_id=? AND space_id=?')
      .get(lockId, actor.space);
    if (!row) throw new Error('DENIED');
    const eventId = submission(id);
    const evalRes = evaluateDeterministicSlot(JSON.parse(row.restricted), answer);
    const skel = buildSkeleton({
      kind: 'Attempt',
      spaceId: actor.space,
      errataEpoch: row.errata_epoch,
      graderId: evalRes.bp !== null ? evalRes.graderId : null,
      ruleVersion: evalRes.bp !== null ? evalRes.ruleVersion : null,
      envelope: { authority: 'student', exposure: 0, ai: 0, container: 'assignment' },
    });
    append(db, {
      eventId,
      lockId,
      spaceId: actor.space,
      actorRole: 'student',
      errataEpoch: row.errata_epoch,
      graderId: evalRes.bp !== null ? evalRes.graderId : null,
      ruleVersion: evalRes.bp !== null ? evalRes.ruleVersion : null,
      conceptIds: [],
      occurred: Date.now(),
      bp: evalRes.bp,
      skeleton: skel,
      payload: JSON.stringify({ answer }),
    });
    db.prepare('INSERT INTO submission_owner VALUES(?,?)').run(eventId, actor.id);
    return evalRes.bp;
  });
}

const attempts = `FROM causal_events s JOIN submission_owner o USING(event_id)
 JOIN snapshot_locks l ON l.lock_id=s.lock_id
 LEFT JOIN causal_events r ON r.event_id='review:'||s.event_id AND r.lock_id=s.lock_id
 WHERE l.space_id=?`;
const awaiting = ` AND s.bp IS NULL AND r.event_id IS NULL AND s.payload IS NOT NULL`;

export function pending(db, actor) {
  requireActor(actor, 'teacher');
  return db
    .prepare(`SELECT s.event_id,s.payload,s.lock_id,l.weights ${attempts}${awaiting} ORDER BY s.seq`)
    .all(actor.space)
    .map((row) => ({
      id: row.event_id.slice(7),
      lockId: row.lock_id,
      weights: JSON.parse(row.weights),
      answer: JSON.parse(row.payload).answer,
    }));
}

export function review(db, actor, id, points) {
  requireActor(actor, 'teacher');
  return transaction(db, () => {
    const key = submission(id);
    const row = db
      .prepare(`SELECT s.seq,s.lock_id,l.weights,l.errata_epoch ${attempts}${awaiting} AND s.event_id=?`)
      .get(actor.space, key);
    if (!row) throw new Error('NOT_PENDING');
    const weights = JSON.parse(row.weights);
    if (
      !Array.isArray(points) ||
      points.length !== weights.length ||
      !weights.every((max, i) => Number.isInteger(points[i]) && points[i] >= 0 && points[i] <= max)
    ) {
      throw new Error('RUBRIC');
    }
    const bp = points.reduce((sum, p) => sum + p, 0);
    const skel = buildSkeleton({
      kind: 'Evaluate',
      spaceId: actor.space,
      errataEpoch: row.errata_epoch,
      graderId: 'ownclass.teacher-rubric',
      ruleVersion: DETERMINISTIC_RULE_VERSION,
      parentSeqs: [row.seq],
      envelope: { authority: 'teacher', authorityWeight: 9, exposure: 0, ai: 0, container: 'assignment' },
    });
    append(db, {
      eventId: 'review:' + key,
      lockId: row.lock_id,
      spaceId: actor.space,
      actorRole: 'teacher',
      errataEpoch: row.errata_epoch,
      graderId: 'ownclass.teacher-rubric',
      ruleVersion: DETERMINISTIC_RULE_VERSION,
      conceptIds: [],
      occurred: Date.now(),
      bp,
      skeleton: skel,
      payload: JSON.stringify({ points, teacher: actor.id }),
    });
    return bp;
  });
}

export function result(db, actor, id) {
  requireActor(actor, 'student');
  const row = db
    .prepare(`SELECT coalesce(s.bp,r.bp) AS bp ${attempts} AND s.event_id=? AND o.principal=?`)
    .get(actor.space, submission(id), actor.id);
  if (!row) throw new Error('DENIED');
  return row.bp;
}
