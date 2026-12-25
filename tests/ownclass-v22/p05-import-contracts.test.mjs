import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempDisposableSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { migrateV3ToV22 } from '../../scripts/migrate-v3-to-v2_2.mjs';
import { snapshotDirectory } from './fixtures/p04-directory-snapshot.mjs';
import { materializeTierAGoldenV3Fixture } from './fixtures/v3-golden-fixtures.mjs';

const main = 'ownclass.db';
const cognitive = 'ownclass.cognitive.db';
const at = '2026-02-02T22:00:01.000Z';
const sha = value => createHash('sha256').update(value).digest('hex');

function fixture(t) {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'oc-p05-import-'));
  t.after(() => tmp.remove());
  const root = realpathSync.native(tmp.path);
  const sourceDir = join(root, 'source');
  const fx = materializeTierAGoldenV3Fixture(sourceDir);
  return { root, sourceDir, fx, source: join(sourceDir, main), cog: join(sourceDir, cognitive) };
}

function edit(file, action) {
  const db = new DatabaseSync(file);
  try {
    return action(db);
  } finally {
    db.close();
  }
}

function rows(file, query, ...params) {
  const db = new DatabaseSync(pathToFileURL(file).href + '?mode=ro&immutable=1', { readOnly: true });
  try {
    return db.prepare(query).all(...params).map(row => ({ ...row }));
  } finally {
    db.close();
  }
}

function one(file, query, ...params) {
  const result = rows(file, query, ...params);
  assert.equal(result.length, 1, query);
  return result[0];
}

function migrate({ root, sourceDir }, name = 'target') {
  const targetDir = join(root, name);
  const tempDir = join(root, name + '-stage');
  const reportPath = join(root, name + '.json');
  const before = snapshotDirectory(sourceDir);
  for (const file of [main, cognitive, 'ownclass.authority.db', 'ownclass.annotation.db']) {
    assert.match(before.get(file).sha256, /^[a-f0-9]{64}$/);
  }
  try {
    const result = migrateV3ToV22({ sourceDir, targetDir, tempDir, reportPath });
    assert.equal(result.ok, true);
    assert.equal(result.dryRun, false);
    assert.equal(existsSync(reportPath), true);
    return join(targetDir, 'workspace.db');
  } finally {
    assert.deepEqual(snapshotDirectory(sourceDir), before);
    assert.equal(existsSync(tempDir), false);
  }
}

function mapping(db, sourceDb, table, key) {
  return one(db, `SELECT target_table, target_pk FROM migration_pk_manifest
    WHERE source_db=? AND source_table=? AND source_pk=?`, sourceDb, table, key.join(':'));
}

function mappedEvent(db, sourceDb, table, key) {
  const link = mapping(db, sourceDb, table, key);
  assert.equal(link.target_table, 'causal_events');
  const row = one(db, 'SELECT * FROM causal_events WHERE seq=?', link.target_pk);
  assert.equal(String(row.seq), link.target_pk);
  return row;
}

function eventId(prefix, db, table, key) {
  return prefix + ':' + sha(JSON.stringify([db, table, ...key]));
}

// 旧 lecture-event-routes.ts 的投递以四项为键。客户端时间与服务端记录时间故意不同。
function addLectures({ source, fx }, count = 1) {
  const lectures = rows(source, 'SELECT id FROM host_library_lectures WHERE namespace_id=? ORDER BY id LIMIT ?',
    fx.classANamespace, count);
  assert.equal(lectures.length, count);
  return edit(source, db => lectures.map(({ id }) => {
    const key = [fx.classANamespace, fx.stuA.id, id, 'w-check'];
    const body = { type: 'lecture_visible', clientTs: 1770069600000, lectureId: id, viewId: 'view-1' };
    db.prepare(`INSERT INTO host_lecture_events
      (namespace_id,student_id,lecture_id,event_id,payload_json,recorded_at) VALUES (?,?,?,?,?,?)`)
      .run(...key, JSON.stringify(body), at);
    return key;
  }));
}

function lecture(s, db, key) {
  const src = one(s.source, `SELECT payload_json,recorded_at FROM host_lecture_events
    WHERE namespace_id=? AND student_id=? AND lecture_id=? AND event_id=?`, ...key);
  const row = mappedEvent(db, main, 'host_lecture_events', key);
  assert.equal(row.payload, src.payload_json);
  assert.equal(row.occurred_at, Date.parse(src.recorded_at));
  assert.equal(row.recorded_at, 1770069601000);
  assert.equal(row.event_space, key[0]);
  assert.equal(row.actor_role, 'student');
  assert.equal(row.bp, null);
  assert.equal(row.concept_ids, '[]');
  const skeleton = JSON.parse(row.skeleton_json);
  assert.equal(skeleton.kind, 'Consume');
  assert.deepEqual(skeleton.parentSeqs, []);
  assert.deepEqual(skeleton.envelope, {
    authority: 'student', authorityWeight: 1, exposure: 0, ai: 0, container: 'lecture',
    outputForm: 'constructed', studentFlag: null,
  });
  return row;
}

test('P05 讲义迁入保留原载荷、双时间、信封和序号映射', t => {
  const s = fixture(t);
  const [key] = addLectures(s);
  lecture(s, migrate(s), key);
});

test('P05 相同旧主键重复迁入两个空目标，事件号稳定且不暴露主体', t => {
  const s = fixture(t);
  const [key] = addLectures(s);
  const a = lecture(s, migrate(s, 'first'), key);
  const b = lecture(s, migrate(s, 'second'), key);
  assert.equal(a.event_id, b.event_id);
  assert.equal(a.event_id, eventId('mig_lec', main, 'host_lecture_events', key));
  assert.ok(!a.event_id.includes(key[1]));
});

test('P05 同一学生在两份讲义复用同一事件号，两个来源各有一行', t => {
  const s = fixture(t);
  const keys = addLectures(s, 2);
  const db = migrate(s);
  const events = keys.map(key => lecture(s, db, key));
  assert.notEqual(events[0].seq, events[1].seq);
  assert.deepEqual(events.map(e => e.event_id), keys.map(key => eventId('mig_lec', main, 'host_lecture_events', key)));
  assert.equal(rows(db, "SELECT seq FROM causal_events WHERE event_id LIKE 'mig_lec:%'").length, 2);
});

function rejectThenRestore(s, restore, validate, expected = 'EVENT_SHAPE') {
  const before = readdirSync(s.root).sort();
  let thrown;
  try {
    migrate(s, 'invalid');
  } catch (error) {
    thrown = error;
  }
  const after = readdirSync(s.root).sort();
  restore();
  validate(migrate(s, 'restored'));
  assert.ok(thrown instanceof Error, '坏载荷被写入正式目标');
  assert.equal(thrown.message.split(':')[0], expected);
  assert.ok(!thrown.message.includes('P05-W-PRIVATE'));
  assert.deepEqual(after, before, '失败不能发布目录、报告或留下暂存文件');
}

test('P05 讲义载荷多一个未登记字段须拒绝，去掉该字段后可原样迁入', t => {
  const s = fixture(t);
  const [key] = addLectures(s);
  const { payload_json: raw } = one(s.source, 'SELECT payload_json FROM host_lecture_events');
  const write = value => edit(s.source, db => {
    assert.equal(db.prepare('UPDATE host_lecture_events SET payload_json=?').run(value).changes, 1);
  });
  write(JSON.stringify({ ...JSON.parse(raw), unexpectedPrivateText: 'P05-W-PRIVATE' }));
  rejectThenRestore(s, () => write(raw), db => lecture(s, db, key));
});

function subject(s, student = s.fx.stuA.id) {
  const { actor_opaque_id: opaque } = one(s.source,
    'SELECT actor_opaque_id FROM principal_bindings WHERE namespace_id=? AND principal_id=?',
    s.fx.classANamespace, student);
  return [s.fx.classANamespace, opaque];
}

function addChat(s, id, content) {
  const key = [...subject(s), id];
  edit(s.cog, db => db.prepare(`INSERT INTO chat_session_transcripts
    (namespace_id,learner_opaque_id,transcript_id,origin_erasure_seq,content_json,created_at)
    VALUES(?,?,?,0,?,?)`).run(...key, JSON.stringify(content), at));
  return key;
}

function chat(s, db, key, category) {
  const table = 'chat_session_transcripts';
  const src = one(s.cog, `SELECT content_json,created_at FROM chat_session_transcripts
    WHERE namespace_id=? AND learner_opaque_id=? AND transcript_id=?`, ...key);
  const link = mapping(db, cognitive, table, key);
  assert.equal(link.target_table, 'cognitive_records_v22');
  const record = one(db, 'SELECT * FROM cognitive_records_v22 WHERE record_id=?', link.target_pk);
  assert.equal(record.space_id, key[0]);
  assert.equal(record.principal_id, s.fx.stuA.id);
  assert.equal(record.category, category);
  assert.equal(record.body_json, src.content_json);
  assert.equal(record.created_at, src.created_at);
  const report = category === 'learning_report';
  const prefix = report ? 'mig_rep' : 'mig_comp';
  const row = one(db, 'SELECT * FROM causal_events WHERE event_id LIKE ? AND payload=?',
    prefix + ':%', src.content_json);
  const skeleton = JSON.parse(row.skeleton_json);
  assert.equal(row.occurred_at, Date.parse(src.created_at));
  assert.equal(row.recorded_at, Date.parse(src.created_at));
  assert.equal(row.event_space, key[0]);
  assert.equal(row.actor_role, report ? 'teacher' : 'student');
  assert.equal(row.bp, null);
  assert.equal(skeleton.kind, report ? 'Synthesize' : 'ObserveAid');
  assert.equal(skeleton.envelope.container, report ? 'report' : 'ai_companion');
  assert.equal(skeleton.envelope.authorityWeight, report ? 9 : 1);
  assert.equal(skeleton.envelope.ai, report ? 0 : 1);
  assert.equal(skeleton.envelope.exposure, report ? 0 : 1);
  return row;
}

// G6 的历史样本与旧版正式报告、伴学任务分开核对。
function historicalChats(s) {
  const owner = subject(s);
  const minimal = one(s.cog, "SELECT * FROM chat_session_transcripts WHERE transcript_id LIKE 'learning-report:%'");
  const companion = one(s.cog, "SELECT * FROM chat_session_transcripts WHERE json_extract(content_json,'$.purpose')='socratic_companion'");
  assert.deepEqual(Object.keys(JSON.parse(minimal.content_json)).sort(), ['markdown', 'title']);
  assert.deepEqual(JSON.parse(companion.content_json), {
    purpose: 'socratic_companion', runId: s.fx.runs.prac,
    materials: [{ filename: 'handwritten-step.png' }], turns: ['请先观察等号左边'],
  });
  const copy = addChat(s, 'v2-history:scale_tr_000001', JSON.parse(minimal.content_json));
  return [[...owner, minimal.transcript_id], [...owner, companion.transcript_id], copy];
}

test('P05 原 G6 极简报告、伴学及按原报告复制的历史伴学保留原文字节和用途', t => {
  const s = fixture(t);
  const [report, companion, copy] = historicalChats(s);
  const db = migrate(s);
  const a = chat(s, db, report, 'learning_report');
  const b = chat(s, db, companion, 'student_companion');
  const c = chat(s, db, copy, 'student_companion');
  assert.equal(a.payload, c.payload);
  assert.equal(new Set([a.seq, b.seq, c.seq]).size, 3);
});

function task(id) {
  return {
    id, attemptId: '22222222-2222-4222-8222-222222222222', questionId: 'q-formal',
    questionRevisionId: 'revision-formal', channel: 'inapp', status: 'created', modeAtSend: 'open_study',
    question: '请说明依据', beforeSubmit: true, contextVersion: 'context-formal', snapshotAt: at,
    hasReply: false, replyDeliveredAt: null, errorText: null, retryCount: 0, archivedAt: null,
    allowedActions: [], materials: [], createdAt: at, updatedAt: at,
  };
}

function formalTask() {
  const body = task('44444444-4444-4444-8444-444444444444');
  return {
    kind: 'formal_ai_task', schemaVersion: 1, mutationId: 'mutation-w', task: body,
    contextSnapshot: {
      questionRevisionId: body.questionRevisionId, questionId: body.questionId, questionType: 'fill',
      stemMd: '三加四是多少', knowledgePoints: ['加法'], difficulty: 1,
      studentAnswerText: '六', referenceAnswerMd: '七', solutionMd: '三加四为七', missingNote: null,
      promptSnapshotMd: '先给提示', capturedAt: at,
    },
    messages: [], facts: [],
  };
}

test('P05 旧写端的签发报告、删除标记、普通对话、公开任务和两种伴学记录逐条读回', t => {
  const s = fixture(t);
  const published = 'aaaaaaaa-bbbb-4888-9ddd-ffffffffffff';
  const standalone = task('33333333-3333-4333-8333-333333333333');
  const queued = {
    kind: 'student_ai_task', id: '55555555-5555-4555-8555-555555555555',
    connectionId: null, prompt: '请检查这一步', status: 'queued', resultText: '',
    openedAt: null, createdAt: at, updatedAt: at,
  };
  const formal = formalTask();
  const reports = [
    addChat(s, 'learning-report:' + published, {
      kind: 'learning-report-v1', state: 'published', author: s.fx.teacherLin.id,
      report: { id: published, studentId: s.fx.stuA.id, title: '本周复盘', source: 'mcp', createdAt: at, markdown: '先核对符号。' },
    }),
    addChat(s, 'learning-report:bbbbbbbb-bbbb-4888-9ddd-eeeeeeeeeeee', { kind: 'learning-report-v1', state: 'deleted' }),
  ];
  const companions = [
    addChat(s, 'sdk_chat_2', { turns: [{ role: 'student', text: '看一下第一步' }] }),
    addChat(s, 'ai_task_' + standalone.id, standalone),
    addChat(s, 'ai_task_' + queued.id, queued),
    addChat(s, 'ai_task_' + formal.task.id, formal),
  ];
  const db = migrate(s);
  for (const key of reports) chat(s, db, key, 'learning_report');
  for (const key of companions) chat(s, db, key, 'student_companion');
});

for (const [name, id, valid, bad] of [
  ['普通聊天冒用极简报告', 'sdk_chat_2', { turns: [{ role: 'student', text: '一次求助' }] },
    { title: '伪报告', markdown: 'P05-W-PRIVATE' }],
  ['历史聊天只有未登记字段', 'v2-history:scale_tr_000002', { title: '周报', markdown: '复盘' },
    { unknown: 'P05-W-PRIVATE' }],
  ['正式任务多出私有字段', 'ai_task_' + formalTask().task.id, formalTask(),
    { ...formalTask(), contextSnapshot: { ...formalTask().contextSnapshot, teacherComment: 'P05-W-PRIVATE' } }],
]) {
  test('P05 ' + name + '须拒绝并能恢复', t => {
    const s = fixture(t);
    const key = addChat(s, id, bad);
    rejectThenRestore(s, () => edit(s.cog, db => {
      assert.equal(db.prepare(`UPDATE chat_session_transcripts SET content_json=?
        WHERE namespace_id=? AND learner_opaque_id=? AND transcript_id=?`).run(JSON.stringify(valid), ...key).changes, 1);
    }), db => chat(s, db, key, 'student_companion'));
  });
}

test('P05 原 G6 伴学材料嵌套未知键须拒绝，恢复后文件名与对话均保留', t => {
  const s = fixture(t);
  const [, key] = historicalChats(s);
  const raw = one(s.cog, 'SELECT content_json FROM chat_session_transcripts WHERE transcript_id=?', key[2]).content_json;
  const body = JSON.parse(raw);
  body.materials[0].unexpectedPrivateText = 'P05-W-PRIVATE';
  const write = value => edit(s.cog, db => {
    assert.equal(db.prepare('UPDATE chat_session_transcripts SET content_json=? WHERE transcript_id=?').run(value, key[2]).changes, 1);
  });
  write(JSON.stringify(body));
  rejectThenRestore(s, () => write(raw), db => chat(s, db, key, 'student_companion'));
});

function runFact(s, db, run, sequence) {
  const fact = one(s.source, 'SELECT * FROM facts WHERE run_id=? AND run_seq=?', run, sequence);
  const event = mappedEvent(db, main, 'facts', [fact.fact_id]);
  assert.equal(event.occurred_at, Date.parse(fact.recorded_at));
  assert.equal(event.recorded_at, Date.parse(fact.recorded_at));
  assert.equal(event.event_space, s.fx.classANamespace);
  assert.equal(event.lock_id, 'lock_' + run);
  assert.deepEqual(one(db, 'SELECT run,actor FROM event_links WHERE seq=?', event.seq), { run, actor: s.fx.stuA.id });
  return { event, body: JSON.parse(fact.fact_json), skeleton: JSON.parse(event.skeleton_json) };
}

test('P05 旧交付、系统判零和放榜观察按实际来源核前驱、时间和关联', t => {
  const s = fixture(t);
  const db = migrate(s);
  const run = s.fx.runs.prac;
  const first = runFact(s, db, run, 1);
  const second = runFact(s, db, run, 2);
  const grade = runFact(s, db, run, 3);
  const released = runFact(s, db, s.fx.runs.ord, 3);
  assert.equal(first.body.kind, 'delivery');
  assert.equal(first.skeleton.kind, 'Attempt');
  assert.equal(first.skeleton.slot, 0);
  assert.equal(first.event.bp, null);
  assert.equal(first.skeleton.envelope.studentFlag, 'unsure');
  assert.equal(first.skeleton.envelope.exposure, 2);
  assert.deepEqual(JSON.parse(first.event.payload), { entries: first.body.entries, activeSec: 45, changeCount: 2 });
  assert.equal(second.skeleton.slot, 1);
  assert.equal(second.event.bp, null);
  assert.deepEqual(JSON.parse(second.event.payload), { entries: second.body.entries, activeSec: null, changeCount: null });
  assert.equal(grade.body.target.deliveryId, second.body.factId);
  assert.equal(grade.body.score, 0);
  assert.equal(grade.skeleton.kind, 'Evaluate');
  assert.equal(grade.skeleton.slot, 1);
  assert.equal(grade.event.bp, 0);
  assert.deepEqual(grade.skeleton.parentSeqs, [second.event.seq]);
  assert.deepEqual(JSON.parse(grade.event.payload), { outcome: 'incorrect', diagnostics: ['wrong_choice'] });
  assert.equal(grade.event.grader_id, 'ownclass.deterministic-v22');
  assert.equal(grade.event.rule_version, '2.2.0');
  assert.deepEqual(one(db, 'SELECT run,slot,attempt,epoch,human FROM oc_marks WHERE seq=?', grade.event.seq),
    { run, slot: 1, attempt: second.event.seq, epoch: 0, human: 0 });
  assert.equal(released.body.observationType, 'review_toggle');
  assert.equal(released.skeleton.kind, 'Govern');
  assert.deepEqual(JSON.parse(released.event.payload), { observationType: 'review_toggle' });
  const corr = one(s.source, 'SELECT * FROM host_question_corrections WHERE run_id=?', run);
  const corrected = one(db, 'SELECT * FROM causal_events WHERE event_id=?', 'mig_corr:' + run + ':' + corr.node_id);
  assert.equal(corrected.occurred_at, Date.parse(corr.updated_at));
  assert.equal(corrected.recorded_at, Date.parse(corr.updated_at));
  assert.deepEqual(JSON.parse(corrected.payload), {
    text: corr.text, stuckAt: corr.stuck_at, errorCause: corr.error_cause, noteBody: corr.note_body,
  });
  const legacy = one(s.source, 'SELECT metadata_json FROM host_legacy_response_metadata WHERE run_id=?', run);
  const reflected = one(db, 'SELECT payload FROM causal_events WHERE event_id=?', 'mig_ref:' + run + ':0:0');
  assert.deepEqual(JSON.parse(reflected.payload), JSON.parse(legacy.metadata_json).reflections[0]);
});

function review(s, db, src, attempt, slot, self) {
  const role = self ? 'student' : 'teacher';
  const name = self ? 'mig_rub_self:' : 'mig_rub_final:';
  const row = one(db, 'SELECT * FROM causal_events WHERE event_id=?', name + src.run_id + ':' + src.node_id);
  const skel = JSON.parse(row.skeleton_json);
  assert.equal(row.payload, self ? src.self_json : src.final_json);
  assert.equal(row.occurred_at, Date.parse(src.updated_at));
  assert.equal(row.recorded_at, Date.parse(src.updated_at));
  assert.equal(row.actor_role, role);
  assert.equal(row.lock_id, attempt.event.lock_id);
  assert.equal(row.event_space, src.namespace_id);
  assert.equal(row.errata_epoch, 0);
  assert.equal(skel.kind, self ? 'EvaluateSelf' : 'Evaluate');
  assert.equal(skel.slot, slot);
  assert.deepEqual(skel.parentSeqs, [attempt.event.seq]);
  assert.equal(skel.graderId, self ? 'ownclass.student-self-review' : 'ownclass.teacher-rubric');
  assert.equal(skel.ruleVersion, '2.2.0');
  assert.deepEqual(one(db, 'SELECT run,actor FROM event_links WHERE seq=?', row.seq),
    { run: src.run_id, actor: s.fx.stuA.id });
  if (self) {
    assert.deepEqual(one(db, 'SELECT run_id,slot,attempt_seq,bp FROM slot_self_reviews WHERE event_seq=?', row.seq),
      { run_id: src.run_id, slot, attempt_seq: attempt.event.seq, bp: row.bp });
  } else {
    assert.deepEqual(one(db, 'SELECT run,slot,attempt,epoch,human FROM oc_marks WHERE seq=?', row.seq),
      { run: src.run_id, slot, attempt: attempt.event.seq, epoch: 0, human: 1 });
  }
  return row;
}

test('P05 旧自评即使后面还有别槽的作答，仍指向原尝试且新行写齐判分两列', t => {
  const s = fixture(t);
  const src = one(s.source, 'SELECT * FROM host_question_rubric_reviews WHERE self_json IS NOT NULL');
  const db = migrate(s);
  const first = runFact(s, db, src.run_id, 1);
  const second = runFact(s, db, src.run_id, 2);
  assert.equal(src.node_id, first.body.nodeId);
  assert.notEqual(src.node_id, second.body.nodeId);
  assert.deepEqual(JSON.parse(src.self_json), { scoreRatio: 1, correct: true });
  const row = review(s, db, src, first, 0, true);
  assert.equal(row.bp, 10000);
  assert.deepEqual([row.grader_id, row.rule_version], ['ownclass.student-self-review', '2.2.0']);
});

test('P05 旧写端逐项量表的自评和终裁保留完整原文和各自判分器', t => {
  const s = fixture(t);
  const run = s.fx.runs.ord;
  const { node_id: node } = one(s.source, 'SELECT node_id FROM facts WHERE run_id=? AND run_seq=2', run);
  const self = { source: 'self', ratings: [{ id: 'reason', level: 2 }], note: '检查根据', at };
  const final = { decision: 'custom', ratings: [{ id: 'reason', level: 3, evidence: '第三步有依据' }], note: '', at };
  edit(s.source, db => db.prepare(`INSERT INTO host_question_rubric_reviews
    (namespace_id,run_id,node_id,self_json,final_json,updated_at) VALUES (?,?,?,?,?,?)`)
    .run(s.fx.classANamespace, run, node, JSON.stringify(self), JSON.stringify(final), at));
  const src = one(s.source, 'SELECT * FROM host_question_rubric_reviews WHERE run_id=? AND node_id=?', run, node);
  const db = migrate(s);
  const attempt = runFact(s, db, run, 2);
  assert.equal(attempt.body.nodeId, node);
  const adjudication = review(s, db, src, attempt, 1, false);
  const assessment = review(s, db, src, attempt, 1, true);
  assert.deepEqual([adjudication.grader_id, adjudication.rule_version], ['ownclass.teacher-rubric', '2.2.0']);
  assert.deepEqual([assessment.grader_id, assessment.rule_version], ['ownclass.student-self-review', '2.2.0']);
});

test('P05 迁入的八类事实全部按 v2 留存原锁修订和重复列，旧样本无概念时保留空集', t => {
  const s = fixture(t);
  addLectures(s);
  const db = migrate(s);
  const events = rows(db, 'SELECT * FROM causal_events ORDER BY seq');
  const counts = {};
  for (const e of events) {
    const kind = JSON.parse(e.skeleton_json).kind;
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  assert.deepEqual(counts, {
    Attempt: 26, Evaluate: 23, EvaluateSelf: 1, Govern: 3, ObserveAid: 1, Synthesize: 3, Calibrate: 2, Consume: 1,
  });
  const locks = new Map(rows(db, 'SELECT * FROM snapshot_locks').map(lock => [lock.lock_id, lock]));
  for (const lock of locks.values()) {
    assert.equal(lock.rev, sha(lock.restricted));
    assert.equal(one(db, 'SELECT body FROM entity_revisions WHERE rev=? AND space_id=?', lock.rev, lock.space_id).body,
      lock.restricted);
  }
  assert.deepEqual(rows(db, 'SELECT concept FROM lock_concepts'), []);
  for (const e of events) {
    const skel = JSON.parse(e.skeleton_json);
    const lock = locks.get(e.lock_id);
    assert.ok(lock);
    assert.equal(e.event_space, lock.space_id);
    assert.equal(e.occurred_at, e.recorded_at);
    assert.equal(e.concept_ids, '[]');
    assert.equal(skel.schemaVersion, 2);
    assert.equal(skel.revision, lock.rev);
    assert.equal(skel.spaceId, e.event_space);
    assert.equal(skel.errataEpoch, e.errata_epoch);
    assert.equal(skel.graderId, e.grader_id);
    assert.equal(skel.ruleVersion, e.rule_version);
    if (skel.envelope) assert.equal(skel.envelope.authority, e.actor_role);
    for (const seq of skel.parentSeqs) {
      const parent = events.find(p => p.seq === seq);
      assert.ok(parent && parent.seq < e.seq);
      assert.equal(parent.lock_id, e.lock_id);
      assert.equal(JSON.parse(parent.skeleton_json).slot, skel.slot);
      assert.equal(JSON.parse(parent.skeleton_json).kind, 'Attempt');
    }
  }
});

function addTrails(s) {
  const learners = [[s.fx.stuA.id, s.fx.runs.prac], [s.fx.stuLi.id, s.fx.runs.liDraft]];
  return learners.map(([id, runId]) => {
    const key = [...subject(s, id), 'trail-one'];
    const { node_id: nodeId } = one(s.source, 'SELECT node_id FROM host_question_learning WHERE run_id=? LIMIT 1', runId);
    const body = {
      trailId: key[2], state: 'PAUSED', maxLoopVisitsPerNode: 3,
      entries: [{ runId, nodeId, skillVersion: '1.0.0', checkpointDigest: sha(runId) }],
    };
    edit(s.cog, db => db.prepare(`INSERT INTO exploration_trails
      (namespace_id,learner_opaque_id,trail_id,origin_erasure_seq,trail_json,updated_at)
      VALUES(?,?,?,0,?,?)`).run(...key, JSON.stringify(body), at));
    return key;
  });
}

function trail(s, db, key) {
  const src = one(s.cog, `SELECT * FROM exploration_trails
    WHERE namespace_id=? AND learner_opaque_id=? AND trail_id=?`, ...key);
  const row = mappedEvent(db, cognitive, 'exploration_trails', key);
  assert.equal(row.payload, src.trail_json);
  assert.equal(row.occurred_at, Date.parse(src.updated_at));
  assert.equal(row.recorded_at, Date.parse(src.updated_at));
  assert.equal(row.actor_role, 'student');
  assert.equal(row.event_space, key[0]);
  const skeleton = JSON.parse(row.skeleton_json);
  assert.equal(skeleton.kind, 'Consume');
  assert.equal(skeleton.envelope.container, 'exploration');
  return row;
}

function calibrations(s, db) {
  const memory = one(s.cog, 'SELECT * FROM memory_user_overrides');
  const schedule = one(s.cog, 'SELECT * FROM study_schedule_records');
  const owner = subject(s);
  const result = [];
  for (const [table, prefix, id, time, target, payload] of [
    ['memory_user_overrides', 'mig_mem_cal', memory.memory_id, Date.parse(memory.updated_at), 'memory:' + memory.memory_id,
      { memoryId: memory.memory_id, kind: memory.kind, editedContent: memory.edited_content }],
    ['study_schedule_records', 'mig_sched_cal', schedule.schedule_id, Date.parse(schedule.study_day_key + 'T00:00:00.000Z'),
      schedule.item_id, { scheduleId: schedule.schedule_id, itemId: schedule.item_id, status: schedule.status, studyDayKey: schedule.study_day_key }],
  ]) {
    const key = [...owner, id];
    const link = mapping(db, cognitive, table, key);
    assert.equal(link.target_table, 'learner_calibrations');
    const cal = one(db, 'SELECT * FROM learner_calibrations WHERE event_seq=?', link.target_pk);
    const event = one(db, 'SELECT * FROM causal_events WHERE seq=?', cal.event_seq);
    assert.equal(cal.space_id, owner[0]);
    assert.equal(cal.principal_id, s.fx.stuA.id);
    assert.equal(cal.action, 'shelved');
    assert.equal(cal.target_key, target);
    assert.equal(cal.target_event_seq, null);
    assert.equal(cal.effective_occurred_at, time);
    assert.equal(event.occurred_at, time);
    assert.equal(event.recorded_at, time);
    assert.equal(JSON.parse(event.skeleton_json).kind, 'Calibrate');
    assert.deepEqual(JSON.parse(event.payload), payload);
    result.push([event, eventId(prefix, cognitive, table, key)]);
  }
  return result;
}

test('P05 原认知库的轨迹、记忆和日程指向真实序号，同名轨迹按主体隔离', t => {
  const s = fixture(t);
  const keys = addTrails(s);
  const db = migrate(s);
  const a = trail(s, db, keys[0]);
  const b = trail(s, db, keys[1]);
  assert.notEqual(a.seq, b.seq);
  assert.notEqual(a.event_id, b.event_id);
  assert.equal(calibrations(s, db).length, 2);
});

test('P05 报告、伴学、轨迹和两种校准事件均按原库、表以及复合键取完整摘要', t => {
  const s = fixture(t);
  const trails = addTrails(s);
  const [report, companion, copy] = historicalChats(s);
  const db = migrate(s);
  const checks = [
    ...calibrations(s, db),
    ...trails.map(key => [trail(s, db, key), eventId('mig_trail', cognitive, 'exploration_trails', key)]),
    [chat(s, db, report, 'learning_report'), eventId('mig_rep', cognitive, 'chat_session_transcripts', report)],
    ...[companion, copy].map(key => [
      chat(s, db, key, 'student_companion'), eventId('mig_comp', cognitive, 'chat_session_transcripts', key),
    ]),
  ];
  assert.deepEqual(checks.map(([row]) => row.event_id), checks.map(([, id]) => id));
  for (const [row] of checks) {
    const { payload, ...immutable } = row;
    assert.ok(payload);
    for (const marker of [s.fx.stuA.id, s.fx.stuLi.id, trails[0][1], trails[1][1], 'handwritten-step.png', '请先观察等号左边']) {
      assert.ok(!JSON.stringify(immutable).includes(marker), '不可擦列含有主体或私密正文');
    }
  }
});

test('P05 伴学的原材料仍指向该学生的私有文件和对应字节', t => {
  const s = fixture(t);
  const db = migrate(s);
  const file = 'ai-task-materials/' + s.fx.classANamespace + '/11111111-2222-4333-8444-555555555555/handwritten-step.png';
  const targets = rows(db, 'SELECT target_key FROM migration_file_targets WHERE source_path=?', file)
    .map(row => JSON.parse(row.target_key));
  const { key } = one(db, 'SELECT key FROM private_files WHERE id=? AND space=?', s.fx.stuA.id, s.fx.classANamespace);
  const path = s.fx.stuA.id + '/' + key;
  assert.deepEqual(new Set(targets), new Set([
    { db: 'workspace.db', table: 'private_files', pk: [key] },
    { pool: 'artifacts_principal', path },
  ]));
  assert.equal(snapshotDirectory(join(s.root, 'target', 'artifacts_principal')).get(path).sha256,
    snapshotDirectory(join(s.sourceDir, 'blobs')).get(file).sha256);
});

test('P05 交付条目内部的未知键不能静默进入作答载荷', t => {
  const s = fixture(t);
  const src = one(s.source, 'SELECT fact_id,fact_json FROM facts WHERE run_id=? AND run_seq=1', s.fx.runs.prac);
  const body = JSON.parse(src.fact_json);
  body.entries[0].payload.unclassified = 'P05-W-PRIVATE';
  const write = value => edit(s.source, db => {
    assert.equal(db.prepare('UPDATE facts SET fact_json=? WHERE fact_id=?').run(value, src.fact_id).changes, 1);
  });
  write(JSON.stringify(body));
  rejectThenRestore(s, () => write(src.fact_json), db => {
    const { event } = runFact(s, db, s.fx.runs.prac, 1);
    assert.deepEqual(JSON.parse(event.payload).entries, JSON.parse(src.fact_json).entries);
  });
});

test('P05 母题已存在时冻结修订也须校验受限答案，恢复后留存原题和新修订', t => {
  const s = fixture(t);
  const { spec_json: spec } = one(s.source, `SELECT c.spec_json FROM compiled_specs c
    JOIN runs r ON c.namespace_id=r.namespace_id AND c.spec_id=r.spec_id AND c.version=r.spec_version
    WHERE r.run_id=?`, s.fx.runs.prac);
  const ref = JSON.parse(spec).nodes[0].slots.find(slot => slot.itemRef).itemRef;
  const key = [s.fx.classANamespace, ref.itemId, ref.version];
  const item = JSON.parse(one(s.source, `SELECT payload_json FROM content_items
    WHERE namespace_id=? AND item_id=? AND version=?`, ...key).payload_json);
  const q = item.restrictedAssets.question;
  assert.deepEqual(q.answers, { kind: 'judge', value: true });
  const write = () => edit(s.source, db => {
    assert.equal(db.prepare(`UPDATE content_items SET payload_json=?
      WHERE namespace_id=? AND item_id=? AND version=?`).run(JSON.stringify(item), ...key).changes, 1);
  });
  q.hints = ['先检查零的含义'];
  q.answers.unclassified = 'P05-W-PRIVATE';
  write();
  rejectThenRestore(s, () => {
    delete q.answers.unclassified;
    write();
  }, db => {
    const id = 'q_' + s.fx.unitPracticeId + '_' + q.id;
    const revisions = rows(db, 'SELECT rev,body FROM entity_revisions WHERE space_id=? AND id=?', key[0], id);
    assert.ok(revisions.some(r => JSON.parse(r.body).hints.length === 0));
    const changed = revisions.filter(r => JSON.parse(r.body).hints[0] === q.hints[0]);
    assert.equal(changed.length, 1);
    assert.equal(changed[0].rev, sha(changed[0].body));
    assert.deepEqual(JSON.parse(changed[0].body).answers, q.answers);
  }, 'COMPONENT_SHAPE');
});

test('P05 极简报告含未归类键时拒绝写入受限组件，恢复后原报告可读', t => {
  const s = fixture(t);
  const [key] = historicalChats(s);
  const raw = one(s.cog, 'SELECT content_json FROM chat_session_transcripts WHERE transcript_id=?', key[2]).content_json;
  const write = value => edit(s.cog, db => {
    assert.equal(db.prepare('UPDATE chat_session_transcripts SET content_json=? WHERE transcript_id=?').run(value, key[2]).changes, 1);
  });
  write(JSON.stringify({ ...JSON.parse(raw), extra: 'P05-W-PRIVATE' }));
  rejectThenRestore(s, () => write(raw), db => chat(s, db, key, 'learning_report'), 'COMPONENT_SHAPE');
});

test('P05 重开目标库后逐条核 v2 事实读视图、原始列和锁，不依赖旧库', async t => {
  const s = fixture(t);
  addLectures(s);
  addTrails(s);
  historicalChats(s);
  const file = migrate(s);
  const events = rows(file, 'SELECT * FROM causal_events ORDER BY seq');
  assert.equal(events.length, 63);
  assert.deepEqual([...new Set(events.map(e => JSON.parse(e.skeleton_json).schemaVersion))], [2]);
  const { readEvent } = await import('../../packages/ownclass-l2/kernel.mjs');
  const { readLockedComponent } = await import('../../packages/ownclass-l1/assets.mjs');
  const before = snapshotDirectory(join(s.root, 'target'));
  const db = new DatabaseSync(pathToFileURL(file).href + '?mode=ro&immutable=1', { readOnly: true });
  try {
    for (const row of rows(file, 'SELECT * FROM snapshot_locks')) {
      assert.deepEqual(readLockedComponent(db, row.lock_id), {
        revision: sha(row.restricted), public: JSON.parse(row.public), restricted: JSON.parse(row.restricted),
      });
    }
    for (const row of events) {
      const view = readEvent(db, row.seq);
      assert.equal(view.sourceVersion, 2);
      assert.deepEqual(view.payload, JSON.parse(row.payload));
      assert.deepEqual(view.skeleton, {
        ...JSON.parse(row.skeleton_json), seq: row.seq, eventId: row.event_id, lockId: row.lock_id,
        spaceId: row.event_space, actorRole: row.actor_role, errataEpoch: row.errata_epoch,
        graderId: row.grader_id, ruleVersion: row.rule_version, conceptIds: JSON.parse(row.concept_ids),
        occurredAt: row.occurred_at, recordedAt: row.recorded_at, bp: row.bp,
      });
    }
  } finally {
    db.close();
    assert.deepEqual(snapshotDirectory(join(s.root, 'target')), before);
  }
});

test('P05 明确判零的槽裁定引用别场交付须拒绝，恢复后仍是本场原尝试的零分', t => {
  const s = fixture(t);
  const run = s.fx.runs.prac;
  const verdict = one(s.source, "SELECT * FROM facts WHERE run_id=? AND run_seq=3 AND kind='verdict'", run);
  const other = one(s.source, "SELECT fact_id FROM facts WHERE run_id=? AND run_seq=1 AND kind='delivery'", s.fx.runs.ord);
  const original = JSON.parse(verdict.fact_json);
  assert.equal(original.target.scope, 'slot');
  assert.equal(original.score, 0);
  assert.notEqual(original.target.deliveryId, other.fact_id);
  const write = value => edit(s.source, db => {
    assert.equal(db.prepare('UPDATE facts SET fact_json=? WHERE fact_id=?').run(value, verdict.fact_id).changes, 1);
  });
  write(JSON.stringify({ ...original, target: { ...original.target, deliveryId: other.fact_id } }));
  const before = readdirSync(s.root).sort();
  try {
    assert.throws(() => migrate(s, 'invalid'), { message: /^EVENT_CONFLICT(?:$|:)/ });
    assert.deepEqual(readdirSync(s.root).sort(), before);
  } finally {
    write(verdict.fact_json);
    const db = migrate(s, 'restored');
    const attempt = runFact(s, db, run, 2);
    const grade = runFact(s, db, run, 3);
    assert.equal(attempt.body.factId, original.target.deliveryId);
    assert.equal(grade.event.bp, 0);
    assert.equal(grade.skeleton.slot, 1);
    assert.deepEqual(grade.skeleton.parentSeqs, [attempt.event.seq]);
    assert.equal(one(db, `SELECT transform_kind FROM migration_pk_manifest
      WHERE source_db=? AND source_table='facts' AND source_pk=?`, main, verdict.fact_id).transform_kind, 'FACT_VERDICT');
  }
});

// 旧写端在同一次保存中用同一份交付事实生成原文和索引列。
for (const [name, expected, corrupt] of [
  ['未知载荷版本', 'SCHEMA_VERSION', body => JSON.stringify({ ...body, payloadVersion: 9001 })],
  ['记录时间与列冲突', 'EVENT_CONFLICT', body => JSON.stringify({ ...body, recordedAt: '1970-01-01T00:00:00.000Z' })],
  ['事实号换成首条交付', 'EVENT_CONFLICT', (body, first) => JSON.stringify({ ...body, factId: first.fact_id })],
  ['节点号换成第一槽', 'EVENT_CONFLICT', (body, first) => JSON.stringify({ ...body, nodeId: first.node_id })],
  ['标量字段同名同值重复出现', 'EVENT_SHAPE', (body, first, raw) => {
    assert.deepEqual(body.entries[0].payload, { kind: 'scalar', value: 'A' });
    const duplicate = raw.replace('"value":"A"', '"value":"A","value":"A"');
    assert.deepEqual(JSON.parse(duplicate), body);
    return duplicate;
  }],
]) {
  test('P05 旧交付原文' + name + '须拒绝，恢复后仍指向第二槽', t => {
    const s = fixture(t);
    const run = s.fx.runs.prac;
    const [first, second] = rows(s.source, `SELECT * FROM facts
      WHERE run_id=? AND kind='delivery' AND run_seq IN (1,2) ORDER BY run_seq`, run);
    assert.deepEqual([first.fact_id, second.fact_id], ['del_110', 'del_112']);
    assert.notEqual(first.node_id, second.node_id);
    const body = JSON.parse(second.fact_json);
    assert.deepEqual([body.envelopeVersion, body.payloadVersion], [1, 1]);
    assert.deepEqual([body.factId, body.nodeId, body.recordedAt], [second.fact_id, second.node_id, second.recorded_at]);
    const changed = corrupt(body, first, second.fact_json);
    assert.notEqual(changed, second.fact_json);
    const write = raw => edit(s.source, db => {
      assert.equal(db.prepare('UPDATE facts SET fact_json=? WHERE fact_id=?').run(raw, second.fact_id).changes, 1);
    });
    write(changed);
    rejectThenRestore(s, () => write(second.fact_json), db => {
      const attempt = runFact(s, db, run, 2);
      const grade = runFact(s, db, run, 3);
      assert.equal(attempt.event.event_id, 'mig_att:' + second.fact_id);
      assert.equal(attempt.skeleton.slot, 1);
      assert.deepEqual(JSON.parse(attempt.event.payload).entries, body.entries);
      assert.equal(attempt.event.occurred_at, Date.parse(body.recordedAt));
      assert.equal(attempt.event.recorded_at, Date.parse(body.recordedAt));
      assert.deepEqual(grade.skeleton.parentSeqs, [attempt.event.seq]);
      assert.equal(grade.skeleton.slot, 1);
      assert.equal(grade.event.bp, 0);
    }, expected);
  });
}

test('P05 旧讲义原文错指同班另一份讲义须拒绝，恢复后仍指向原讲义', t => {
  const s = fixture(t);
  const [key] = addLectures(s);
  const { payload_json: raw } = one(s.source, 'SELECT payload_json FROM host_lecture_events');
  const { id: other } = one(s.source, 'SELECT id FROM host_library_lectures WHERE namespace_id=? AND id<>?', key[0], key[2]);
  assert.equal(JSON.parse(raw).lectureId, key[2]);
  const write = value => edit(s.source, db => {
    assert.equal(db.prepare('UPDATE host_lecture_events SET payload_json=?').run(value).changes, 1);
  });
  write(JSON.stringify({ ...JSON.parse(raw), lectureId: other }));
  rejectThenRestore(s, () => write(raw), db => {
    const row = lecture(s, db, key);
    assert.equal(row.payload, raw);
    assert.equal(row.event_id, eventId('mig_lec', main, 'host_lecture_events', key));
  }, 'EVENT_CONFLICT');
});

test('P05 旧讲义的联网事件只在投递范围内记录讲义号，原文仍可读回', t => {
  const s = fixture(t);
  const [key] = addLectures(s);
  const raw = JSON.stringify({ type: 'net_online', clientTs: 1770069600000 });
  edit(s.source, db => {
    assert.equal(db.prepare('UPDATE host_lecture_events SET payload_json=?').run(raw).changes, 1);
  });
  const row = lecture(s, migrate(s), key);
  assert.equal(row.payload, raw);
  assert.equal(row.event_id, eventId('mig_lec', main, 'host_lecture_events', key));
});

// host-question-learning.ts 的完整反思保留六个原字段，未封存的记录没有历史时间。
function legacyReflection(s) {
  const row = one(s.source, 'SELECT * FROM host_legacy_response_metadata WHERE run_id=?', s.fx.runs.prac);
  const key = [row.namespace_id, row.run_id, row.node_id];
  const write = raw => edit(s.source, db => {
    assert.equal(db.prepare(`UPDATE host_legacy_response_metadata SET metadata_json=?
      WHERE namespace_id=? AND run_id=? AND node_id=?`).run(raw, ...key).changes, 1);
  });
  return { key, write, raw: row.metadata_json, eventId: 'mig_ref:' + row.run_id + ':0:0' };
}

const reflection = { noteId: 'test-r44', phase: 'correction', revision: 1, sealedAt: at, stuckAt: null, errorCause: null };
for (const [name, entry] of [
  ['正常封存', reflection],
  ['纪元零时封存', { ...reflection, sealedAt: '1970-01-01T00:00:00.000Z', stuckAt: '第三步' }],
  ['尚未封存', { ...reflection, sealedAt: null, errorCause: '漏写符号' }],
]) {
  test('P05 完整旧反思' + name + '保留正文和双时间，重开后可读', async t => {
    const s = fixture(t);
    const src = legacyReflection(s);
    src.write(JSON.stringify({ fields: {}, reflections: [entry] }));
    const start = Date.now();
    const file = migrate(s);
    const end = Date.now();
    const row = one(file, 'SELECT * FROM causal_events WHERE event_id=?', src.eventId);
    assert.equal(row.payload, JSON.stringify(entry));
    assert.equal(row.recorded_at, row.occurred_at);
    if (entry.sealedAt === null) assert.ok(row.occurred_at >= start && row.occurred_at <= end);
    else assert.equal(row.occurred_at, Date.parse(entry.sealedAt));
    assert.deepEqual(mapping(file, main, 'host_legacy_response_metadata', src.key),
      { target_table: 'causal_events', target_pk: s.fx.runs.prac + ':slot:0' });
    assert.deepEqual(one(file, 'SELECT run_id,slot,stuck_at,error_cause,note_text FROM slot_reflections WHERE event_seq=?', row.seq),
      { run_id: s.fx.runs.prac, slot: 0, stuck_at: entry.stuckAt ?? '', error_cause: entry.errorCause ?? '', note_text: '' });
    const { readEvent } = await import('../../packages/ownclass-l2/kernel.mjs');
    const db = new DatabaseSync(pathToFileURL(file).href + '?mode=ro&immutable=1', { readOnly: true });
    try {
      const view = readEvent(db, row.seq);
      assert.equal(view.sourceVersion, 2);
      assert.deepEqual(view.payload, entry);
      assert.equal(view.skeleton.kind, 'Synthesize');
      assert.equal(view.skeleton.slot, 0);
      assert.equal(view.skeleton.envelope.container, 'reflection');
      assert.equal(view.skeleton.occurredAt, row.occurred_at);
      assert.equal(view.skeleton.recordedAt, row.recorded_at);
    } finally {
      db.close();
    }
  });
}

for (const [name, bad] of [
  ['非法封存时间', { ...reflection, sealedAt: 'not-a-date' }],
  ['未登记字段', { ...reflection, unknown: 'P05-W-PRIVATE' }],
]) {
  test('P05 完整旧反思含' + name + '须拒绝，恢复原始样本后可迁入', t => {
    const s = fixture(t);
    const src = legacyReflection(s);
    src.write(JSON.stringify({ fields: {}, reflections: [bad] }));
    rejectThenRestore(s, () => src.write(src.raw), file => {
      const row = one(file, 'SELECT payload FROM causal_events WHERE event_id=?', src.eventId);
      assert.deepEqual(JSON.parse(row.payload), JSON.parse(src.raw).reflections[0]);
    });
  });
}
