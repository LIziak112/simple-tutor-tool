import { createHash, randomUUID } from 'node:crypto';

// 取自正式写端和旧端公开结构。期望值不从待测注册表读取。
export const kinds = [
  'Event', 'Attempt', 'ObserveAid', 'Govern', 'Evaluate', 'EvaluateSelf',
  'Synthesize', 'Calibrate', 'Consume', 'Govern.RunReleased', 'Govern.RunUnpublished',
];

// 旧十一类事件及其写入样本不变。以下两类只有第 2 版能证明目标。
export const governanceKinds = ['Govern.VerdictRevoked', 'Govern.Errata'];

export function governanceInput({ parent, version, slot = 0, lockId = 'lock1', spaceId = 'space1', epoch = 1 }) {
  const envelope = { authority: 'teacher', exposure: 0, ai: 0, container: 'assignment' };
  const kind = version ? 'Govern.Errata' : 'Govern.VerdictRevoked';
  const errataEpoch = version?.errataEpoch ?? epoch;
  const body = { type: kind, i: slot, epoch: errataEpoch };
  if (version) body.revision = version.revision;
  return {
    eventId: version ? 'errata:' + version.versionId + ':' + randomUUID() : 'evt:' + randomUUID(),
    lockId, spaceId, actorRole: 'teacher', occurred: 1700000000123, conceptIds: [], bp: null, errataEpoch,
    skeleton: {
      kind, spaceId, slot, errataEpoch, schemaVersion: 2, graderId: null, ruleVersion: null,
      parentSeqs: version ? [] : [parent],
      envelope: { ...envelope, authorityWeight: 9, outputForm: 'constructed', studentFlag: null },
    },
    payload: JSON.stringify({ body, envelope }),
  };
}

export const immutableColumns = [
  'seq', 'event_id', 'lock_id', 'event_space', 'actor_role', 'errata_epoch', 'grader_id',
  'rule_version', 'concept_ids', 'occurred_at', 'recorded_at', 'bp', 'skeleton_json',
];

export const question = {
  type: 'fill', stemMd: '2+2=?', blankCount: 1, answers: { kind: 'fill', blanks: [['4']] },
};

// v3 讲义事件的 payload_json 存整条 lecture_visible。探索轨迹存的是校验后的 trail_json。
export const lecture = {
  type: 'lecture_visible', clientTs: 1700000000100, lectureId: 'lesson1', viewId: 'view1',
};
export const trail = {
  trailId: 'tr_1', state: 'RUNNING', maxLoopVisitsPerNode: 3,
  entries: [{ runId: 'run1', nodeId: 'n1', skillVersion: '1.0.0', checkpointDigest: 'sha' }],
};

export function sample(kind, attemptSeq) {
  const student = { authority: 'student', exposure: 0, ai: 0, container: 'assignment' };
  const teacher = { ...student, authority: 'teacher' };
  const body = (data, envelope = student) => ({ body: data, envelope });
  switch (kind) {
    case 'Event':
      return { payload: 'private' };
    case 'Attempt':
      return {
        slot: 0, envelope: student,
        payload: body({
          cmd: { type: 'attempt', i: 0, answer: '学生原答' }, dispatch: [],
          snapshot: { rev: 2, text: '私有笔迹' }, round: { rev: 0, text: '' },
        }),
      };
    case 'ObserveAid':
      return {
        envelope: { ...student, exposure: 2 },
        payload: body({ cmd: { type: 'hint' }, dispatch: [] }, { ...student, exposure: 2 }),
      };
    case 'Govern':
      return { envelope: student, payload: body({ cmd: { type: 'begin' }, dispatch: [] }) };
    case 'Evaluate':
      return {
        slot: 0, envelope: teacher, graderId: 'ownclass.teacher-rubric', ruleVersion: '2.2.0',
        parentSeqs: [attemptSeq], bp: 0,
        payload: body({ type: 'Evaluate', attempt: attemptSeq, epoch: 0, i: 0 }, teacher),
      };
    case 'EvaluateSelf':
      return {
        slot: 0, envelope: { ...student, exposure: 2 },
        graderId: 'ownclass.student-self-review', ruleVersion: 'v2.2.0',
        parentSeqs: [attemptSeq], bp: 6100, payload: { selfReviewBp: 6100, slot: 0 },
      };
    case 'Synthesize':
      return {
        slot: 0, envelope: { ...student, exposure: 2, container: 'reflection' },
        payload: { stuckAt: '移项', errorCause: '漏写负号', noteText: '复查第二步' },
      };
    case 'Calibrate':
      return {
        envelope: { ...student, container: 'calibration' },
        payload: { targetKey: 'q1', action: 'shelved', targetEventSeq: null },
      };
    case 'Consume':
      return { envelope: { ...student, container: 'lecture' }, payload: structuredClone(lecture) };
    case 'Govern.RunReleased':
      return {
        envelope: teacher, bp: 0, graderId: 'ownclass.deterministic-v22', ruleVersion: '2.2.0',
        payload: body({ type: kind, id: 'run1' }, teacher),
      };
    case 'Govern.RunUnpublished':
      return { slot: 0, envelope: teacher, payload: body({ type: kind, id: 'run1' }, teacher) };
    default:
      throw new Error('没有该种类的独立样本');
  }
}

export function writeInput(buildSkeleton, kind, data) {
  const { payload, bp = null, graderId = null, ruleVersion = null, envelope, ...fields } = data;
  return {
    eventId: 'probe-' + kind, lockId: 'lock1', spaceId: 'space1', actorRole: envelope?.authority ?? 'system',
    occurred: 1700000000123, conceptIds: [], bp, errataEpoch: 0, graderId, ruleVersion,
    skeleton: buildSkeleton({ kind, spaceId: 'space1', graderId, ruleVersion, ...fields, ...(envelope ? { envelope } : {}) }),
    payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
  };
}

// 按 24ffa5c1 和 95461de0 的 assets.mjs、kernel.mjs 分别造表，不能从新版删列模拟旧来源。
export function createHistory(db, version, { omitScoreCheck = false } = {}) {
  const oldest = version === 0;
  if (!oldest && version !== 1) throw new Error('历史样本仅有两代存储结构');
  const entityColumns = oldest ? '' :
    "lifecycle TEXT NOT NULL DEFAULT 'active' CHECK(lifecycle IN ('incubating','active','deprecated')), superseded_by TEXT,";
  const slots = oldest ? "'public','restricted'" : "'public','restricted','manifest'";
  const edges = oldest ? "'Derives','Assesses'" : "'Contains','Derives','Explains','Assesses','Contrasts','Anchors'";
  const eventColumns = oldest ? '' :
    "event_space TEXT NOT NULL DEFAULT '', actor_role TEXT NOT NULL DEFAULT 'system', errata_epoch INTEGER NOT NULL DEFAULT 0, grader_id TEXT, rule_version TEXT,";
  db.exec(`
    CREATE TABLE entities(space_id TEXT,id TEXT,rev TEXT NOT NULL, ${entityColumns} PRIMARY KEY(space_id,id)) STRICT;
    CREATE TABLE entity_components(space_id TEXT,id TEXT,slot TEXT CHECK(slot IN (${slots})),body TEXT NOT NULL,
      PRIMARY KEY(space_id,id,slot),FOREIGN KEY(space_id,id) REFERENCES entities ON DELETE CASCADE) STRICT;
    CREATE TABLE knowledge_edges(space_id TEXT,src TEXT,dst TEXT,kind TEXT CHECK(kind IN (${edges})),
      PRIMARY KEY(space_id,src,dst,kind),FOREIGN KEY(space_id,src) REFERENCES entities ON DELETE CASCADE,
      FOREIGN KEY(space_id,dst) REFERENCES entities ON DELETE CASCADE) STRICT;
    CREATE TABLE entity_revisions(space_id TEXT,id TEXT,rev TEXT,body TEXT NOT NULL,
      ${oldest ? '' : 'parent_rev TEXT,'} PRIMARY KEY(space_id,id,rev)) STRICT;
    CREATE TABLE snapshot_locks(lock_id TEXT PRIMARY KEY,space_id TEXT NOT NULL,rev TEXT NOT NULL,
      errata_epoch INTEGER NOT NULL DEFAULT 0,weights TEXT NOT NULL,public TEXT NOT NULL,restricted TEXT NOT NULL) STRICT;
    CREATE TABLE lock_concepts(lock_id TEXT REFERENCES snapshot_locks(lock_id),concept TEXT,PRIMARY KEY(lock_id,concept)) STRICT;
    CREATE TABLE causal_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,event_id TEXT UNIQUE NOT NULL,
      lock_id TEXT NOT NULL REFERENCES snapshot_locks(lock_id),${eventColumns}
      concept_ids TEXT NOT NULL,occurred_at INTEGER NOT NULL,recorded_at INTEGER NOT NULL,
      bp INTEGER ${omitScoreCheck ? '' : 'CHECK(bp BETWEEN 0 AND 10000)'},
      ${oldest ? '' : "skeleton_json TEXT NOT NULL DEFAULT '{}',"} payload TEXT) STRICT;
    CREATE TABLE submission_owner(event_id TEXT PRIMARY KEY REFERENCES causal_events(event_id),principal TEXT NOT NULL) STRICT;
    CREATE INDEX pending_lock ON causal_events(lock_id,seq) WHERE bp IS NULL;
  `);
  const pub = { type: 'fill', stemMd: '2+2=?', ...(oldest ? {} : { blankCount: 1 }) };
  const raw = JSON.stringify(question);
  const revision = createHash('sha256').update(raw).digest('hex');
  db.prepare("INSERT INTO entities(space_id,id,rev) VALUES('space1','q1',?)").run(revision);
  db.prepare("INSERT INTO entity_revisions(space_id,id,rev,body) VALUES('space1','q1',?,?)").run(revision, raw);
  db.prepare("INSERT INTO entity_components VALUES('space1','q1','public',?),('space1','q1','restricted',?)")
    .run(JSON.stringify(pub), raw);
  db.prepare("INSERT INTO snapshot_locks VALUES('lock1','space1',?,0,'[10000]',?,?)").run(revision, JSON.stringify(pub), raw);
  return { revision, pub };
}

// 95461de0 的 L3 调通用 append。直到 cab93b1b 才把具体动作写入骨架，评分的前驱仍在正文和评分表。
export function oldSkeleton(fields = {}) {
  return {
    schemaVersion: 1, kind: 'Event', spaceId: '', slot: null, errataEpoch: 0,
    graderId: null, ruleVersion: null, parentSeqs: [], ...fields,
  };
}

export function insertOldEvent(db, eventId, payload, fields = {}) {
  const { skeleton, bp = null, actorRole = 'system', graderId = null, ruleVersion = null, spaceId = '' } = fields;
  const encoded = typeof payload === 'string' || payload === null ? payload : JSON.stringify(payload);
  const base = [eventId, 'lock1', '[]', 1700000000000, fields.recordedAt ?? 1700000000037, bp, encoded];
  const columns = 'event_id,lock_id,concept_ids,occurred_at,recorded_at,bp,payload';
  if (!skeleton) {
    return db.prepare('INSERT INTO causal_events(' + columns + ') VALUES(?,?,?,?,?,?,?)').run(...base).lastInsertRowid;
  }
  return db.prepare('INSERT INTO causal_events(' + columns +
    ',skeleton_json,event_space,actor_role,grader_id,rule_version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(...base, JSON.stringify(skeleton), spaceId, actorRole, graderId, ruleVersion).lastInsertRowid;
}
