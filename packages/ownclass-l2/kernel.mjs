import { randomUUID } from 'node:crypto';
import { assertValidatorCoverage, grade, isUnanswered } from '@tutor/grading';
import { fieldRegistry } from '../ownclass-l0/registry.js';
import { assertSubmissionAnswer, buildSkeleton, eventView, prepareWrite, storedFields } from './event-contracts.mjs';
import { assets, ensureL1Columns, prepareComponentSchema, readLockedComponent, readLockedPaper, transaction } from '../ownclass-l1/assets.mjs';

export { assertDeliveryEntries, assertSubmissionAnswer, buildSkeleton, decodeEventJson } from './event-contracts.mjs';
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

function choiceTokenToIndex(val) {
  if (Number.isInteger(val) && val >= 0) return val;
  if (typeof val === 'string' && /^[A-Za-z]$/.test(val.trim())) {
    return val.trim().toUpperCase().charCodeAt(0) - 65;
  }
  return -1;
}

export function evaluateSlotOrShorthand(qDesc, rawAns) {
  if (!qDesc || typeof qDesc !== 'object' || typeof qDesc.type === 'string') {
    return evaluateDeterministicSlot(qDesc, rawAns);
  }
  if (typeof qDesc.kind === 'string' && Object.hasOwn(qDesc, 'answer')) {
    if (qDesc.kind === 'choice') {
      const expIdx = choiceTokenToIndex(qDesc.answer);
      const stuIdx = rawAns && typeof rawAns === 'object' && Number.isInteger(rawAns.index) ? rawAns.index : choiceTokenToIndex(rawAns);
      if (expIdx >= 0) {
        return evaluateDeterministicSlot(
          { type: 'choice', answers: { kind: 'choice', index: expIdx } },
          stuIdx >= 0 ? { kind: 'choice', index: stuIdx } : undefined,
        );
      }
    }
    if (qDesc.kind === 'multi' && Array.isArray(qDesc.answer)) {
      const expIdxs = qDesc.answer.map(choiceTokenToIndex).filter((n) => n >= 0);
      const rawArr = Array.isArray(rawAns) ? rawAns : Array.isArray(rawAns?.indexes) ? rawAns.indexes : [];
      return evaluateDeterministicSlot(
        { type: 'multi', answers: { kind: 'multi', indexes: expIdxs } },
        { kind: 'multi', indexes: rawArr.map(choiceTokenToIndex) },
      );
    }
    if (qDesc.kind === 'judge') {
      return evaluateDeterministicSlot(
        { type: 'judge', answers: { kind: 'judge', value: Boolean(qDesc.answer) } },
        rawAns && typeof rawAns === 'object' && rawAns.kind === 'judge' ? rawAns : { kind: 'judge', value: rawAns },
      );
    }
    if (qDesc.kind === 'numeric') {
      const tol = Number(qDesc.tolerance ?? 0);
      if (tol > 0) {
        const expNum = Number(qDesc.answer);
        const stuNum = Number(rawAns);
        if (Number.isFinite(expNum) && Number.isFinite(stuNum) && String(rawAns ?? '').trim() !== '') {
          const hit = Math.abs(stuNum - expNum) <= tol;
          return {
            bp: hit ? 10000 : 0,
            verdict: hit ? 'correct' : 'incorrect',
            diagnostics: [hit ? 'deterministic_match' : 'deterministic_mismatch'],
            graderId: DETERMINISTIC_GRADER_ID,
            ruleVersion: DETERMINISTIC_RULE_VERSION,
          };
        }
      }
      return evaluateDeterministicSlot(
        { type: 'solve', answers: { kind: 'final', answer: String(qDesc.answer) } },
        rawAns === undefined || rawAns === null ? undefined : { kind: 'final', finalAnswer: String(rawAns) },
      );
    }
  }
  return evaluateDeterministicSlot(qDesc, rawAns);
}

export function score(q, answer) {
  return evaluateDeterministicSlot(q, answer).bp;
}

// 首次安装前只核表结构和最后一个序号。已升级的十四列表不能替原八列表补发来源证明。
const columnAdditions = [
  ['event_space', "TEXT NOT NULL DEFAULT ''"],
  ['actor_role', "TEXT NOT NULL DEFAULT 'system'"],
  ['errata_epoch', 'INTEGER NOT NULL DEFAULT 0'],
  ['grader_id', 'TEXT'],
  ['rule_version', 'TEXT'],
  ['skeleton_json', "TEXT NOT NULL DEFAULT '{}'"],
];
const identifying = 'seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE NOT NULL, lock_id TEXT NOT NULL REFERENCES snapshot_locks(lock_id)';
const facts = 'concept_ids TEXT NOT NULL, occurred_at INTEGER NOT NULL, recorded_at INTEGER NOT NULL, bp INTEGER CHECK(bp BETWEEN 0 AND 10000)';
const added = columnAdditions.map(([key, value]) => key + ' ' + value);
const oldColumns = [identifying, facts, 'payload TEXT'];
const currentColumns = [identifying, ...added.slice(0, -1), facts, added.at(-1), 'payload TEXT'];

function tokens(sql) {
  return sql?.match(/'(?:[^']|'')*'|\w+|[^\s]/g)?.map((t) => t.startsWith("'") ? t : t.toLowerCase()).join(' ');
}

function definition(columns) {
  return tokens('CREATE TABLE causal_events(' + columns.join(',') + ') STRICT');
}

const legacyEventTable = definition(oldColumns);
const extendedEventTable = definition([...oldColumns, ...added]);
const currentEventTable = definition(currentColumns);
const lockTable = tokens(`CREATE TABLE snapshot_locks(
  lock_id TEXT PRIMARY KEY,space_id TEXT NOT NULL,rev TEXT NOT NULL,errata_epoch INTEGER NOT NULL DEFAULT 0,
  weights TEXT NOT NULL,public TEXT NOT NULL,restricted TEXT NOT NULL) STRICT`);
const ownersTable = tokens(`CREATE TABLE submission_owner(
  event_id TEXT PRIMARY KEY REFERENCES causal_events(event_id),principal TEXT NOT NULL) STRICT`);
const firstEntities = tokens('CREATE TABLE entities(space_id TEXT,id TEXT,rev TEXT NOT NULL, PRIMARY KEY(space_id,id)) STRICT');
const firstSlots = tokens(`CREATE TABLE entity_components(
  space_id TEXT,id TEXT,slot TEXT CHECK(slot IN ('public','restricted')),body TEXT NOT NULL,
  PRIMARY KEY(space_id,id,slot),FOREIGN KEY(space_id,id) REFERENCES entities ON DELETE CASCADE) STRICT`);
const versionOneEntities = tokens(`CREATE TABLE entities(
  space_id TEXT,id TEXT,rev TEXT NOT NULL,
  lifecycle TEXT NOT NULL DEFAULT 'active' CHECK(lifecycle IN ('incubating','active','deprecated')),
  superseded_by TEXT,PRIMARY KEY(space_id,id)) STRICT`);
const versionOneSlots = tokens(`CREATE TABLE entity_components(
  space_id TEXT,id TEXT,slot TEXT CHECK(slot IN ('public','restricted','manifest')),body TEXT NOT NULL,
  PRIMARY KEY(space_id,id,slot),FOREIGN KEY(space_id,id) REFERENCES entities ON DELETE CASCADE) STRICT`);
const originTable = `CREATE TABLE causal_event_origin(
  generation INTEGER NOT NULL CHECK(generation IN (0,1,2)),
  upper_seq INTEGER NOT NULL CHECK(upper_seq>=0 AND (generation<>2 OR upper_seq=0))
) STRICT`;

function inspectTables(db) {
  const definitions = _prep(db, `SELECT name,sql FROM sqlite_schema WHERE type='table' AND name IN
    ('causal_events','entities','entity_components','snapshot_locks','submission_owner','causal_event_origin')`).all();
  return Object.fromEntries(definitions.map(({ name, sql }) => [name, tokens(sql)]));
}

function originalGeneration(ddl) {
  if (!ddl.causal_events) return 2;
  if (ddl.snapshot_locks !== lockTable || ddl.submission_owner !== ownersTable) throw new Error('LEGACY_SOURCE');
  if (ddl.causal_events === legacyEventTable && ddl.entities === firstEntities && ddl.entity_components === firstSlots) return 0;
  if (ddl.entities === versionOneEntities && (
    (ddl.causal_events === currentEventTable && ddl.entity_components === versionOneSlots) ||
    (ddl.causal_events === extendedEventTable && ddl.entity_components === firstSlots)
  )) return 1;
  throw new Error('LEGACY_SOURCE');
}

function originRow(db) {
  const rows = _prep(db, 'SELECT generation, upper_seq FROM causal_event_origin LIMIT 2').all();
  if (rows.length !== 1) throw new Error('LEGACY_SOURCE');
  const { generation, upper_seq: upper } = rows[0];
  if (![0, 1, 2].includes(generation) || !Number.isSafeInteger(upper) || upper < 0 || (generation === 2 && upper !== 0)) {
    throw new Error('LEGACY_SOURCE');
  }
  return { generation, upper };
}

function prepareOrigin(db) {
  const ddl = inspectTables(db);
  if (ddl.causal_event_origin) {
    if (ddl.causal_event_origin !== tokens(originTable) ||
        ![currentEventTable, extendedEventTable].includes(ddl.causal_events)) throw new Error('LEGACY_SOURCE');
    const { generation } = originRow(db);
    if ((generation === 0 && ddl.causal_events !== extendedEventTable) ||
        (generation === 2 && ddl.causal_events !== currentEventTable)) throw new Error('LEGACY_SOURCE');
    return;
  }
  const generation = originalGeneration(ddl);
  const upper = generation === 2 ? 0 : db.prepare('SELECT seq FROM causal_events ORDER BY seq DESC LIMIT 1').get()?.seq ?? 0;
  db.exec(originTable);
  db.prepare('INSERT INTO causal_event_origin(generation,upper_seq) VALUES(?,?)').run(generation, upper);
  for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
    db.exec(`CREATE TRIGGER causal_origin_${op} BEFORE ${op} ON causal_event_origin
      BEGIN SELECT RAISE(ABORT,'IMMUTABLE'); END`);
  }
  if (generation === 0) {
    for (const column of added) db.exec('ALTER TABLE causal_events ADD COLUMN ' + column);
  }
}

function sourceVersion(db, seq) {
  if (!_prep(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='causal_event_origin'").get()) {
    return originalGeneration(inspectTables(db));
  }
  const { generation, upper } = originRow(db);
  return seq <= upper ? generation : 2;
}

export function install(db) {
  transaction(db, () => {
    prepareOrigin(db);
    prepareComponentSchema(db);
    db.exec(assets);
    ensureL1Columns(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS causal_events(${currentColumns.join(',')}) STRICT;
      CREATE TABLE IF NOT EXISTS submission_owner(
        event_id TEXT PRIMARY KEY REFERENCES causal_events(event_id),
        principal TEXT NOT NULL
      ) STRICT;
    `);
    db.exec(`
      CREATE INDEX IF NOT EXISTS pending_lock ON causal_events(lock_id, seq) WHERE bp IS NULL;
      DROP TRIGGER IF EXISTS no_remove;
      CREATE TRIGGER no_remove BEFORE DELETE ON causal_events BEGIN
        SELECT RAISE(ABORT,'APPEND_ONLY');
      END;
      DROP TRIGGER IF EXISTS no_replace;
      CREATE TRIGGER no_replace BEFORE INSERT ON causal_events
      WHEN EXISTS(SELECT 1 FROM causal_events WHERE event_id=NEW.event_id OR seq=NEW.seq)
        OR NEW.seq BETWEEN 1 AND (SELECT upper_seq FROM causal_event_origin)
      BEGIN
        SELECT RAISE(ABORT,'APPEND_ONLY');
      END;
      DROP TRIGGER IF EXISTS no_rewrite;
      CREATE TRIGGER no_rewrite BEFORE UPDATE ON causal_events WHEN
        COALESCE((SELECT opened FROM _erasure_gate WHERE id=1),0)<>1
        OR (SELECT active_erase_op_id FROM _erasure_gate WHERE id=1) IS NULL
        OR NEW.payload IS NOT NULL
        OR ${fieldRegistry.immutable.map((column) => 'NEW.' + column + ' IS NOT OLD.' + column).join(' OR ')}
      BEGIN
        SELECT RAISE(ABORT,'IMMUTABLE');
      END;
    `);
  });
}

function lockOf(db, lockId) {
  return _prep(db, 'SELECT space_id,rev FROM snapshot_locks WHERE lock_id=?').get(lockId);
}

function pairedSubmission(db, fields) {
  if (!fields.eventId.startsWith('review:submit:')) return undefined;
  const pair = _prep(db, 'SELECT seq FROM causal_events WHERE event_id=?').get(fields.eventId.slice(7));
  if (!pair) throw new Error('EVENT_CONFLICT');
  return pair.seq;
}

const uuidV4 = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const nativeEventId = new RegExp('^evt:' + uuidV4 + '$');
const errataEventId = new RegExp('^errata:(errata_' + uuidV4 + '):' + uuidV4 + '$');

// 原始锁仍承载作答链。事件号只保留无身份的版本标识，清除正文后仍能确认分支。
function checkErrata(db, { skeleton: s, payload }) {
  const versionId = errataEventId.exec(s.eventId)?.[1];
  if (!versionId || versionId === s.lockId) throw new Error('EVENT_CONFLICT');
  // L1 已逐级验证原锁、上一个锁、题目与配分。再把整条链绑定到这笔事件的原锁和槽。
  const branch = readLockedPaper(db, s.spaceId, versionId);
  if (!branch && payload === null && !lockOf(db, s.lockId) && !lockOf(db, versionId)) return;
  if (branch?.originLockId !== s.lockId || branch.correctedSlot !== s.slot ||
      branch.errataEpoch !== s.errataEpoch || (payload && branch.revision !== payload.body.revision)) {
    throw new Error('EVENT_CONFLICT');
  }
  if (branch.priorLockId === s.lockId) return;

  // 相同修订可分属不同分支。只沿上代版本号查先前事实，同一版可由多个参与实例共享。
  const prior = _prep(db, `SELECT * FROM causal_events WHERE event_id GLOB ? AND lock_id=?
      AND seq<? ORDER BY seq LIMIT 1`).get('errata:' + branch.priorLockId + ':*', s.lockId, s.seq ?? Number.MAX_SAFE_INTEGER);
  if (!prior || errataEventId.exec(prior.event_id)?.[1] !== branch.priorLockId) throw new Error('EVENT_CONFLICT');
  const { skeleton: p, payload: previous } = storedEvent(db, prior);
  if (p.kind !== 'Govern.Errata' || p.slot !== s.slot || p.errataEpoch + 1 !== s.errataEpoch ||
      p.occurredAt > s.occurredAt || p.recordedAt > s.recordedAt ||
      (previous && previous.body.revision !== lockOf(db, branch.priorLockId)?.rev)) throw new Error('EVENT_CONFLICT');
}

// 已落盘的评分保留原前驱。旧通用事件擦除后仍是未知动作，不能拿来追加新评分。
function storedGradeOfErasedEvent(event, parent) {
  const { skeleton: s, payload } = event;
  const p = parent.skeleton;
  if (s.seq === null || s.kind !== 'Evaluate' || p.parentSeqs !== null || p.slot !== null || p.bp !== null) return false;
  if (event.sourceVersion < 2) return true;
  if (!s.envelope || s.ruleVersion !== DETERMINISTIC_RULE_VERSION) return false;
  if (s.actorRole !== 'teacher' && !(s.actorRole === 'deterministic' && s.graderId === DETERMINISTIC_GRADER_ID)) return false;
  if (s.slot === null) {
    // eventView 已核对 review 配对查询所得的真实序号和骨架前驱。
    return parent.sourceVersion === 0 && /^submit:[a-zA-Z0-9_-]{1,128}$/.test(p.eventId) &&
      s.eventId === 'review:' + p.eventId && s.graderId === 'ownclass.teacher-rubric' &&
      (payload === null || Array.isArray(payload.points));
  }
  // 原生场次只读保存在骨架中的明确引用，槽和场次仍由 L3 根据同序号评分边核验。
  return nativeEventId.test(p.eventId) && nativeEventId.test(s.eventId) &&
    (s.graderId === 'ownclass.teacher-rubric' || s.graderId === DETERMINISTIC_GRADER_ID) &&
    (payload === null || payload.body?.attempt === p.seq);
}

function checkTeacherVerdict(s, p) {
  if (p.kind !== 'Evaluate' || p.actorRole !== 'teacher' || p.graderId !== 'ownclass.teacher-rubric' ||
      p.spaceId !== s.spaceId || p.slot !== s.slot || p.errataEpoch === null || p.errataEpoch > s.errataEpoch ||
      p.occurredAt > s.occurredAt || p.recordedAt > s.recordedAt || s.occurredAt > s.recordedAt) {
    throw new Error('EVENT_CONFLICT');
  }
}

function checkRevocation(db, s, p) {
  checkTeacherVerdict(s, p);
  const attempt = p.parentSeqs?.[0];
  if (!attempt && s.seq === null) throw new Error('EVENT_CONFLICT');
  // 同一锁和槽可有多人共用。只检查该次作答在撤回之前的人工裁决，保留后续恢复的旧分。
  const later = _prep(db, `SELECT * FROM causal_events
    WHERE seq>? AND seq<? AND lock_id=? AND actor_role='teacher'
      AND CASE WHEN json_valid(skeleton_json) THEN json_extract(skeleton_json,'$.slot')=? AND (
        (grader_id='ownclass.teacher-rubric' AND json_extract(skeleton_json,'$.parentSeqs[0]')=?) OR
        json_extract(skeleton_json,'$.kind')='Govern.VerdictRevoked')
      END ORDER BY seq`).all(p.seq, s.seq ?? Number.MAX_SAFE_INTEGER, s.lockId, s.slot, attempt ?? null);
  const active = [p];
  for (const row of later) {
    const { skeleton: next } = storedEvent(db, row);
    const target = next.parentSeqs?.[0];
    if (next.kind === 'Evaluate' && target === attempt) {
      active.push(next);
    } else if (next.kind === 'Govern.VerdictRevoked' && active.some(mark => mark.seq === target)) {
      if (target === p.seq || target !== active.at(-1).seq) throw new Error('EVENT_CONFLICT');
      checkTeacherVerdict(next, active.pop());
    }
  }
  if (active.length !== 1) throw new Error('EVENT_CONFLICT');
}

function checkParents(db, event) {
  const { skeleton: s } = event;
  if (s.kind === 'Govern.Errata') checkErrata(db, event);
  for (const parentSeq of s.parentSeqs ?? []) {
    if (s.seq !== null && parentSeq >= s.seq) throw new Error('EVENT_CONFLICT');
    const parent = readEvent(db, parentSeq);
    if (!parent || parent.skeleton.lockId !== s.lockId) throw new Error('EVENT_CONFLICT');
    if (s.kind === 'Calibrate') {
      if (s.slot !== null && s.slot !== parent.skeleton.slot) throw new Error('EVENT_CONFLICT');
      continue;
    }
    const p = parent.skeleton;
    if (s.kind === 'Govern.VerdictRevoked') {
      checkRevocation(db, s, p);
      continue;
    }
    const rubric = /^mig_rub_(?:self|final):/.exec(s.eventId);
    if (rubric) {
      const synthetic = /^mig_rub_att:(.+):([0-9]+)$/.exec(p.eventId);
      const linked = synthetic && s.eventId.startsWith(rubric[0] + synthetic[1] + ':') && synthetic[2] === String(s.slot);
      if (p.errataEpoch !== s.errataEpoch || p.actorRole !== 'student' || p.recordedAt !== p.occurredAt ||
          (!linked && !/^mig_att:.+$/.test(p.eventId))) throw new Error('EVENT_CONFLICT');
    }
    const unknown = parent.sourceVersion < 2 && p.kind === 'Event' && parent.payload === null;
    if (unknown && storedGradeOfErasedEvent(event, parent)) continue;
    if (p.kind !== 'Attempt' || p.slot !== s.slot) throw new Error('EVENT_CONFLICT');
  }
}

function storedEvent(db, row) {
  const { seq } = row;
  const version = sourceVersion(db, seq);
  const fields = storedFields(row, version);
  return eventView(fields, {
    version, seq, recordedAt: row.recorded_at, lock: lockOf(db, fields.lockId),
    pairedSeq: pairedSubmission(db, fields), imported: true,
  });
}

export function readEvent(db, seq) {
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error('EVENT_SHAPE');
  const row = _prep(db, 'SELECT * FROM causal_events WHERE seq=?').get(seq);
  if (!row) return null;
  const event = storedEvent(db, row);
  checkParents(db, event);
  return event;
}

function writeEvent(db, input, imported, source) {
  const fields = prepareWrite(input);
  const recordedAt = imported ? fields.occurred : Date.now();
  const event = eventView(fields, {
    version: 2, seq: null, recordedAt, lock: lockOf(db, fields.lockId),
    pairedSeq: pairedSubmission(db, fields), imported, source,
  });
  if (event.skeleton.kind === 'Govern.Errata' || event.skeleton.kind === 'Govern.VerdictRevoked' ||
      event.payload?.body?.cmd?.newDeadlineMs !== undefined) {
    if (imported || !_prep(db, "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='causal_event_origin'").get()) {
      throw new Error('SCHEMA_VERSION');
    }
  }
  checkParents(db, event);
  const skeleton = { ...fields.skeleton, revision: event.skeleton.revision };
  return _prep(db, `INSERT INTO causal_events(
      event_id,lock_id,event_space,actor_role,errata_epoch,grader_id,rule_version,
      concept_ids,occurred_at,recorded_at,bp,skeleton_json,payload
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    fields.eventId, fields.lockId, fields.spaceId, fields.actorRole, fields.errataEpoch,
    fields.graderId, fields.ruleVersion, JSON.stringify(fields.conceptIds), fields.occurred,
    recordedAt, fields.bp, JSON.stringify(skeleton), fields.payload,
  ).lastInsertRowid;
}

export function append(db, input) {
  return writeEvent(db, input, false);
}

export function appendImported(db, input, source) {
  return writeEvent(db, input, true, source);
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
      .prepare('SELECT errata_epoch FROM snapshot_locks WHERE lock_id=? AND space_id=?')
      .get(lockId, actor.space);
    if (!row) throw new Error('DENIED');
    const eventId = submission(id);
    assertSubmissionAnswer(answer);
    const evalRes = evaluateDeterministicSlot(readLockedComponent(db, lockId).restricted, answer);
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

function checkedSubmission(db, seq) {
  const event = readEvent(db, seq);
  if (!event) throw new Error('EVENT_CONFLICT');
  const { skeleton, payload } = event;
  const unknown = event.sourceVersion === 0 && payload === null;
  if (!/^submit:[a-zA-Z0-9_-]{1,128}$/.test(skeleton.eventId) || skeleton.slot !== null ||
      (!unknown && skeleton.kind !== 'Attempt') ||
      (payload !== null && Object.keys(payload).some((key) => key !== 'answer'))) {
    throw new Error('EVENT_CONFLICT');
  }
  return event;
}

const attempts = `FROM causal_events s JOIN submission_owner o USING(event_id)
 JOIN snapshot_locks l ON l.lock_id=s.lock_id
 LEFT JOIN causal_events r ON r.event_id='review:'||s.event_id
 WHERE l.space_id=?`;
const awaiting = ` AND s.bp IS NULL AND r.event_id IS NULL AND s.payload IS NOT NULL`;

export function pending(db, actor) {
  requireActor(actor, 'teacher');
  return db
    .prepare(`SELECT s.seq,s.event_id,s.lock_id,l.weights ${attempts}${awaiting} ORDER BY s.seq`)
    .all(actor.space)
    .map((row) => ({
      id: row.event_id.slice(7),
      lockId: row.lock_id,
      weights: JSON.parse(row.weights),
      answer: checkedSubmission(db, row.seq).payload.answer,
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
    checkedSubmission(db, row.seq);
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
    .prepare(`SELECT s.seq,r.seq AS reviewSeq ${attempts} AND s.event_id=? AND o.principal=?`)
    .get(actor.space, submission(id), actor.id);
  if (!row) throw new Error('DENIED');
  const answer = checkedSubmission(db, row.seq);
  const mark = row.reviewSeq === null ? null : readEvent(db, row.reviewSeq);
  return answer.skeleton.bp ?? mark?.skeleton.bp ?? null;
}
