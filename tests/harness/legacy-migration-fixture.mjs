import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync, gzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { computeJcsDigest } from '@learning-kernel/core';
import { toKernelSafeId } from '@ownclass/plugins';
import { questionSchema } from '@tutor/contract';
import { migrateV2ToV3InProcess } from '../../scripts/migrate-v2-to-v3.mjs';
import {
  HARNESS_CACHE_ROOT,
  SERVER_RUNTIME_DEP_DIRS,
  checkpointAndCleanSqliteDir,
  discoverPackageSqlFiles,
  evictCorruptHarnessCacheDir,
  pruneHarnessCacheEntries,
  touchHarnessCacheDir,
} from './in-process-v3-server.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIGRATE_SCRIPT = 'scripts/migrate-v2-to-v3.mjs';
const CORE_MIGRATION_SCRIPTS = [
  'scripts/migrate-v2-to-v3.mjs',
  'scripts/migrate-v2-staging.mjs',
  'scripts/migrate-v2-catalog.mjs',
  'scripts/migrate-v2-attempts.mjs',
  'scripts/migrate-v2-assets.mjs',
  'scripts/migrate-v2-semantic.mjs',
];
export const MIGRATION_CACHE_DEP_DIRS = SERVER_RUNTIME_DEP_DIRS;
export const V22_MIGRATION_DEP_DIRS = [
  'apps/server/v22',
  'packages/authority-store/v22',
  'packages/ownclass-l1',
  'packages/ownclass-l2',
  'packages/ownclass-l3',
  'packages/ownclass-l4',
];

// 预计算的确定性测试口令哈希 (scrypt$16384$8$1, salt = 00112233445566778899aabbccddeeff)
export const WAVE2_PASSWORD = 'Synthetic-only-123!';
export const WAVE2_TEACHER_PASSWORD_HASH =
  'scrypt$16384$8$1$00112233445566778899aabbccddeeff$' +
  '2dd1cb677a30ded1ffd48866fc2f094ec422547df04eccac0557c676b9c5bb7e22fd9edf29079939f2483f0c8088284959e16b6a85049b4747b398b512e4bad0';

export const WAVE3_PASSWORD = 'Wave3-synthetic-only!';
export const WAVE3_TEACHER_PASSWORD_HASH =
  'scrypt$16384$8$1$00112233445566778899aabbccddeeff$' +
  'bb9012f3f83c70962be66071c27dc858ada4b8c48f4883b05b0b6513d9aef1885aea5ff6f1f23aa6426e7b3fd8fc490be70bfe8ece5132e022f6db27782ca252';

// Wave 2 迁移测试常量与构造器
export const WAVE2_TEACHER_ID = '20000000-0000-4000-8000-000000000001';
export const WAVE2_LEARNER_ID = '20000000-0000-4000-8000-000000000002';
export const WAVE2_LOGIN_TOKEN = 'wave2-synthetic-student-token';
export const wave2At = (time) => `2026-11-28T${time}:00.000Z`;
export const WAVE2_STARTED_AT = wave2At('10:00');
export const WAVE2_SUBMITTED_AT = wave2At('10:08');
export const wave2CourseId = (n) => `22400000-0000-4000-8000-00000000000${n}`;
export const wave2PaperId = (n) => `20200000-0000-4000-8000-000000000${String(n).padStart(3, '0')}`;

const w2Choice = (id, stem, right = 'A', options = ['甲', '乙']) => ({
  id, stemMd: stem, type: 'choice', difficulty: 1, hintCount: 0, knowledge: [], options: options.map((text) => ({ text })),
  sourceMd: `::::question{id="${id}" type=choice difficulty=1}\n${stem}\n- [${right === 'A' ? 'x' : ' '}] ${options[0]}\n- [${right === 'B' ? 'x' : ' '}] ${options[1]}\n::::`,
});
const w2OpenQuestion = (id) => ({
  id, stemMd: `作答 ${id}`, type: 'solve', difficulty: 1, hintCount: 0, knowledge: [],
  sourceMd: `::::question{id="${id}" type=solve difficulty=1}\n作答 ${id}\n\n:::answer\n4\n:::\n::::`,
});
const W2_CORRECT = { auto_correct: 1, final_correct: 1 };
const w2Response = (question, answer = 'A', fields = {}) => ({ question, answer, ...fields });

export function seedWave2LegacySource(source, onlyPapers) {
  fs.mkdirSync(source, { recursive: true });
  const db = new Database(path.join(source, 'tutor.db'));
  db.exec(`
    CREATE TABLE teachers (id, login_name, password_hash, created_at);
    CREATE TABLE students (id, teacher_id, display_name, link_token, link_enabled, password_enabled, created_at);
    CREATE TABLE library_folders (id, teacher_id, name, "order", created_at);
    CREATE TABLE courses (id, teacher_id, title, description, "order", created_at, archived_at);
    CREATE TABLE course_students (course_id, student_id, joined_at);
    CREATE TABLE lectures (id, teacher_id, title, "order", markdown);
    CREATE TABLE units (id, teacher_id, title, "order", updated_at, deleted_at, lecture_id);
    CREATE TABLE questions (id, teacher_id, unit_id, "order", source_md, deleted_at);
    CREATE TABLE course_items (id, course_id, item_type, ref_id, title, "order", visible, created_at, parent_id);
    CREATE TABLE assignments (id, teacher_id, course_id, unit_id, title, created_at, answer_release, due_at, allow_per_question_feedback, allow_redo);
    CREATE TABLE assignment_units (assignment_id, unit_id, "order");
    CREATE TABLE assignment_students (assignment_id, student_id, added_at, removed_at);
    CREATE TABLE attempts (id, student_id, source_type, assignment_id, course_id, unit_id, started_at, submitted_at, last_activity_at,
      status, feedback_mode, attempt_no, deadline_at, time_limit_sec, grace_period_sec);
    CREATE TABLE responses (id, attempt_id, question_id, unit_id, question_snapshot_json, answer_json, answered, submitted_at,
      grading_policy, auto_correct, final_correct, teacher_mark, teacher_comment, self_review_verdict, self_review_revision, self_review_at, answer_revision, question_version);
    CREATE TABLE memos (id, deleted_at, student_id, seq);
  `);
  const insert = (table, fields) => {
    const keys = Object.keys(fields);
    db.prepare(`INSERT INTO ${table} (${keys.map((k) => `"${k}"`).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...Object.values(fields));
  };
  insert('teachers', { id: WAVE2_TEACHER_ID, login_name: 'wave2_teacher', password_hash: WAVE2_TEACHER_PASSWORD_HASH, created_at: WAVE2_STARTED_AT });
  insert('students', { id: WAVE2_LEARNER_ID, teacher_id: WAVE2_TEACHER_ID, display_name: 'Wave 2 learner', link_token: WAVE2_LOGIN_TOKEN, link_enabled: 1, password_enabled: 0, created_at: WAVE2_STARTED_AT });
  for (const [n, title, order, archived] of [[2, '第二门', 2, false], [1, '第一门', 1, false], [3, '归档课', 0, true], [4, 'Zeta', 3, false], [5, 'Alpha', 3, false], [6, '非成员课程', 0, false]]) {
    insert('courses', { id: wave2CourseId(n), teacher_id: WAVE2_TEACHER_ID, title, description: '', order, archived_at: archived ? WAVE2_STARTED_AT : null, created_at: wave2At(`09:0${n === 2 ? 0 : n + 1}`) });
    if (n !== 6) insert('course_students', { course_id: wave2CourseId(n), student_id: WAVE2_LEARNER_ID, joined_at: WAVE2_STARTED_AT });
  }
  function attempt(id, unitId, responses, fields = {}) {
    if (onlyPapers && !onlyPapers.includes(id)) return;
    insert('attempts', { id, student_id: WAVE2_LEARNER_ID, source_type: 'assignment', assignment_id: id, course_id: null, unit_id: unitId,
      started_at: WAVE2_STARTED_AT, submitted_at: WAVE2_SUBMITTED_AT, last_activity_at: WAVE2_SUBMITTED_AT, status: 'submitted', feedback_mode: 'after_attempt', attempt_no: 1, ...fields });
    responses.forEach(({ question, answer, ...facts }, row) => {
      const typedAnswer = answer === null ? null : question.type === 'choice'
        ? { kind: 'choice', index: answer.charCodeAt(0) - 65 } : { kind: 'final', finalAnswer: answer };
      insert('responses', { id: `${id}-${row}`, attempt_id: id, question_id: question.id, unit_id: unitId,
        question_snapshot_json: JSON.stringify(question), answer_json: typedAnswer === null ? null : JSON.stringify(typedAnswer), answered: Number(answer !== null),
        submitted_at: null, grading_policy: 'auto', auto_correct: null, final_correct: null, teacher_mark: null,
        teacher_comment: null, self_review_verdict: null, self_review_revision: 0, self_review_at: null, answer_revision: 1, question_version: 3, ...facts });
    });
  }
  function assignment(n, name, current, historical, { attemptFields, retired = [], release = 'on_submit' } = {}) {
    const id = wave2PaperId(n);
    const unitId = `wave2_u${n}`;
    insert('units', { id: unitId, teacher_id: WAVE2_TEACHER_ID, title: `Wave2 unit ${n}`, order: n, updated_at: wave2At('10:15'), deleted_at: null });
    [...current, ...retired].forEach((q, order) => insert('questions', { id: q.id, teacher_id: WAVE2_TEACHER_ID, unit_id: unitId, order,
      source_md: q.sourceMd, deleted_at: order < current.length ? null : wave2At('10:15') }));
    insert('assignments', { id, teacher_id: WAVE2_TEACHER_ID, unit_id: unitId, title: name, created_at: WAVE2_STARTED_AT,
      answer_release: release, due_at: release === 'after_due' ? wave2At('11:00') : null, allow_per_question_feedback: 1, allow_redo: 1 });
    insert('assignment_units', { assignment_id: id, unit_id: unitId, order: 0 });
    insert('assignment_students', { assignment_id: id, student_id: WAVE2_LEARNER_ID, added_at: WAVE2_STARTED_AT });
    attempt(id, unitId, historical, attemptFields);
  }
  const old = w2Choice('same_id', '一加一', 'A', ['二', '三']);
  old.sourceMd = old.sourceMd.replace('id="same_id" ', '');
  const newer = w2Choice('same_id', '一加二', 'B', ['二', '三']);
  const stable = w2Choice('stable', '没改题', 'A');
  const retired = w2Choice('retired_only', '退役原题', 'A');
  const replacement = w2Choice('new_only', '未作答的新题', 'B');
  assignment(1, '同号改题', [newer], [w2Response(old, 'A', W2_CORRECT)]);
  assignment(2, '未改对照', [stable], [w2Response(stable, 'A', W2_CORRECT)]);
  assignment(3, '同位换题', [replacement], [w2Response(retired, 'A', W2_CORRECT)], { retired: [retired] });
  assignment(4, '首插调序', [w2Choice('inserted', '首插题', 'B'), replacement, stable], [
    w2Response(retired, 'A', W2_CORRECT), w2Response(stable, 'A', W2_CORRECT),
  ], { retired: [retired] });
  assignment(5, '缺快照', [newer], [w2Response(old, 'A', { ...W2_CORRECT, question_snapshot_json: null })]);
  assignment(6, '坏快照', [newer], [w2Response(old, 'A', { ...W2_CORRECT, question_snapshot_json: '{}' })]);
  const collisionA = w2Choice('故意冲突', '冲突的原始号');
  const collisionB = w2Choice(toKernelSafeId(collisionA.id, 'q'), '冲突的规范化号');
  assignment(7, 'ID 规范化碰撞', [collisionB], [w2Response(collisionA, 'A', W2_CORRECT), w2Response(collisionB, 'A', W2_CORRECT)]);
  const inFlight = { status: 'draft', submitted_at: null, last_activity_at: wave2At('10:03') };
  assignment(8, '限时旧卷', [stable], [w2Response(stable, 'A')], { attemptFields: { ...inFlight, deadline_at: wave2At('10:05'), time_limit_sec: 300 } });
  assignment(9, '不限时对照', [stable], [w2Response(stable, null)], { attemptFields: inFlight });
  assignment(10, '须教师批改', [w2OpenQuestion('m1'), w2OpenQuestion('m2')], [
    w2Response(w2OpenQuestion('m1'), '4', { grading_policy: 'manual_only' }),
    w2Response(w2OpenQuestion('m2'), '5', { grading_policy: 'manual_only' }),
  ]);
  const self = { grading_policy: 'reference_self' };
  const selfCorrect = { ...self, self_review_verdict: 'correct', self_review_at: wave2At('10:09'), self_review_revision: 2 };
  const teacherCorrect = { grading_policy: 'manual_only', teacher_mark: 'correct', teacher_comment: '论据充分', final_correct: 1 };
  assignment(11, '自评', ['s1', 's2', 's3'].map(w2OpenQuestion), [
    w2Response(w2OpenQuestion('s1'), '已自评', selfCorrect), w2Response(w2OpenQuestion('s2'), '待自评', self), w2Response(w2OpenQuestion('s3'), '已批', teacherCorrect),
  ]);
  assignment(12, '晚公布自评', ['s4', 's5'].map(w2OpenQuestion), [
    w2Response(w2OpenQuestion('s4'), '覆盖', { ...selfCorrect, teacher_mark: 'wrong', teacher_comment: '暂不公布', final_correct: 0 }),
    w2Response(w2OpenQuestion('s5'), '从未自评', self),
  ], { release: 'after_due' });
  assignment(13, '待公布教师意见', [stable, w2OpenQuestion('m3')], [
    w2Response(stable, 'B', { auto_correct: 0, ...teacherCorrect, grading_policy: 'auto', teacher_comment: '暂不公布的论据' }),
    w2Response(w2OpenQuestion('m3'), '未批', { grading_policy: 'manual_only' }),
  ], { release: 'after_due' });
  const conflicted = w2Choice('conflict', '冲突题干甲');
  const conflictingDsl = w2Choice('conflict', '冲突题干乙');
  assignment(14, '同号题干快照冲突', [conflictingDsl], [w2Response({ ...conflicted, sourceMd: conflictingDsl.sourceMd }, 'A', W2_CORRECT)]);
  assignment(15, '整个卷都缺少冻结行', [newer], []);
  const shortGrace = { ...inFlight, time_limit_sec: 300, grace_period_sec: 20 };
  assignment(16, '截止前未保存的题', [stable], [w2Response(stable, null, { answer_revision: 0 })], { attemptFields: shortGrace });
  const legacyStem = `${stable.stemMd}\r\n- [x] 甲\r\n- [ ] 乙`;
  assignment(17, '冻结判定和参考项不同', [stable], [w2Response({ ...stable, stemMd: legacyStem }, 'B', W2_CORRECT)]);
  const otherCollision = w2Choice('第二组碰撞', '另一组原始号');
  const otherNormalized = w2Choice(toKernelSafeId(otherCollision.id, 'q'), '另一组规范化号');
  assignment(20, '两个独立冲突组', [stable], [collisionA, collisionB, otherCollision, otherNormalized].map((q) => w2Response(q, 'A', W2_CORRECT)));
  assignment(21, '二十秒宽限', [stable], [w2Response(stable)], { attemptFields: shortGrace });
  assignment(22, '零秒宽限', [stable], [w2Response(stable)], { attemptFields: { ...shortGrace, grace_period_sec: 0 } });
  assignment(23, '无旧响应且未保存', [stable], [], { attemptFields: shortGrace });
  assignment(24, '无旧响应但截止前保存', [stable], [], { attemptFields: shortGrace });
  assignment(25, '截止前保存手写', [w2OpenQuestion('timed_ink')], [], { attemptFields: shortGrace });
  attempt('old-wrong-practice', null, [
    w2Response(w2Choice('draft_only', '仅草稿'), 'A', { answer_revision: 4 }),
    w2Response(w2Choice('submitted_only', '已交题'), 'A', { ...W2_CORRECT, submitted_at: wave2At('10:02') }),
    w2Response(w2Choice('blank_only', '空白题'), null, { answer_revision: 0 }),
  ], { ...inFlight, source_type: 'wrong', assignment_id: null, feedback_mode: 'per_question' });
  for (const [index, ref] of [2, 1].entries()) {
    insert('course_items', { id: `22400000-0000-4000-8000-00000000001${index}`, course_id: wave2CourseId(1), item_type: 'unit',
      ref_id: `wave2_u${ref}`, title: `Unit ${ref}`, order: index, visible: 1, created_at: WAVE2_STARTED_AT });
  }
  db.close();
}

// Wave 3 与浏览器手写画布测试常量与构造器
export const WAVE3_TEACHER_ID = '30100000-0000-4000-8000-000000000001';
export const WAVE3_STUDENT_ID = '30100000-0000-4000-8000-000000000002';
export const WAVE3_OTHER_ID = '30100000-0000-4000-8000-000000000003';
export const WAVE3_COURSE_ID = '30100000-0000-4000-8000-000000000004';
export const wave3OldId = (n) => `30100000-0000-4000-8000-${String(n + 100).padStart(12, '0')}`;
export const wave3ResponseId = (n, q) => wave3OldId(1000 + 10 * n + q);
export const WAVE3_UNIT_ID = 'w3-unit';
export const WAVE3_STARTED = '2026-12-01T08:00:00.000Z';
export const WAVE3_SUBMITTED = '2026-12-01T08:06:00.000Z';
export const WAVE3_NOW = '2026-12-01T08:10:00.000Z';
export const WAVE3_TEXT_OF_MATERIAL = '甲班收到了二十八本书';
export const WAVE3_MATERIAL_SOURCE = `::::material{id=books title="图书统计"}\n${WAVE3_TEXT_OF_MATERIAL}\n\n第二段原文。\n::::`;
export const WAVE3_GROUP_SOURCE = '::::group{id=group_a title="第一组"}\n::ref{material=books}\n::ref{question=q1}\n::ref{question=q2}\n::::';
export const WAVE3_OTHER_GROUP = '::::group{id=group_b title="第二组"}\n::ref{material=books}\n::ref{question=q3}\n::::';
export const WAVE3_QUESTIONS = [1, 2, 3, 4].map((n) => ({
  id: `q${n}`, stemMd: `作答第 ${n} 题`, type: 'solve', difficulty: 1, hintCount: 0, knowledge: [],
  sourceMd: `::::question{id=q${n} type=solve difficulty=1}\n作答第 ${n} 题\n\n:::answer\n4\n:::\n::::`,
}));
export const WAVE3_STROKE = { tool: 'pen', color: '#102030', weight: 6, points: [{ x: 12, y: 34, p: 0.5, t: 0 }, { x: 56, y: 78, p: 0.8, t: 25 }] };
export const WAVE3_LATER_STROKE = { ...WAVE3_STROKE, points: [{ x: 21, y: 43, p: 0.6, t: 0 }] };
export const wave3Annotation = (strokes = [WAVE3_STROKE]) => ({ version: 1, baseWidth: 600, baseHeight: 400, strokes });
export const wave3Note = (strokes) => ({ version: 1, ink: { width: 1000, strokes }, paperHeightLogical: 900, background: 'grid' });
export const sha256Digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

const uint32BE = (n) => { const data = Buffer.alloc(4); data.writeUInt32BE(n); return data; };
export function makeTestPng(width, height, scanlines = Buffer.alloc((width + 1) * height)) {
  const chunk = (type, data) => {
    const fields = Buffer.concat([Buffer.from(type), data]);
    return Buffer.concat([uint32BE(data.length), fields, uint32BE(crc32(fields))]);
  };
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', Buffer.concat([uint32BE(width), uint32BE(height), Buffer.from([8, 0, 0, 0, 0])])),
    chunk('IDAT', deflateSync(scanlines)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
export const WAVE3_IMAGE = makeTestPng(600, 400);

export function seedWave3LegacySource(dir, { includeMemos = true } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(path.join(dir, 'tutor.db'));
  db.exec(`
    CREATE TABLE teachers (id, login_name, password_hash, created_at);
    CREATE TABLE students (id, teacher_id, display_name, link_token, link_enabled, password_enabled, created_at);
    CREATE TABLE library_folders (id, teacher_id, name, "order", created_at);
    CREATE TABLE courses (id, teacher_id, title, description, "order", created_at, archived_at);
    CREATE TABLE course_students (course_id, student_id, joined_at);
    CREATE TABLE lectures (id, teacher_id, title, "order", markdown);
    CREATE TABLE units (id, teacher_id, title, "order", updated_at, deleted_at, lecture_id);
    CREATE TABLE questions (id, teacher_id, unit_id, "order", source_md, deleted_at);
    CREATE TABLE materials (id, teacher_id, unit_id, title, source_md, content_md, "order", deleted_at);
    CREATE TABLE question_groups (id, teacher_id, unit_id, title, source_md, "order", deleted_at);
    CREATE TABLE course_items (id, course_id, item_type, ref_id, title, "order", visible, created_at, parent_id);
    CREATE TABLE assignments (id, teacher_id, course_id, unit_id, title, created_at, answer_release, due_at, allow_per_question_feedback, allow_redo);
    CREATE TABLE assignment_units (assignment_id, unit_id, "order");
    CREATE TABLE assignment_students (assignment_id, student_id, added_at, removed_at);
    CREATE TABLE attempts (id, student_id, source_type, assignment_id, course_id, unit_id, started_at, submitted_at, last_activity_at,
      status, feedback_mode, attempt_no, deadline_at, time_limit_sec, grace_period_sec, active_sec);
    CREATE TABLE responses (id, attempt_id, question_id, unit_id, question_snapshot_json, answer_json, answered, submitted_at,
      grading_policy, auto_correct, final_correct, answer_revision, question_version, active_sec, student_flag, change_count, ink_id);
    CREATE TABLE annotation_bases (id, attempt_id, question_id, question_revision_id, phase, snapshot_hash,
      base_render_version, layout_json, image_path, image_hash, pixel_width, pixel_height, state);
    CREATE TABLE annotations (id, attempt_id, question_id, phase, base_id, revision, body_path, hash, stroke_count, point_count, sealed_at, updated_at);
    CREATE TABLE notes (id, attempt_id, question_id, question_revision_id, phase, current_revision, current_version_id);
    CREATE TABLE note_versions (id, note_id, revision, body_path, hash, stroke_count, point_count, paper_width, paper_height, server_saved_at, render_version);
    CREATE TABLE submission_evidence (id, attempt_id, question_id, state, version_id, recorded_at);
    CREATE TABLE ink (id, attempt_id, question_id, strokes_path, png_path, width, height, stroke_count, updated_at);
    CREATE TABLE memos (id, client_id, deleted_at, student_id, seq, anchor_json, anchor_attempt_id, context_json, text, created_at);
  `);
  const add = (table, fields) => {
    const keys = Object.keys(fields);
    db.prepare(`INSERT INTO ${table} (${keys.map((k) => `"${k}"`).join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...Object.values(fields));
  };
  const save = (relative, bytes) => {
    const file = path.join(dir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    return relative;
  };
  const saveDoc = (directory, doc) => {
    const bytes = Buffer.from(JSON.stringify(doc));
    const hash = sha256Digest(bytes);
    return { hash, file: save(`blobs/${directory}/${hash}.json.gz`, gzipSync(bytes)) };
  };
  add('teachers', { id: WAVE3_TEACHER_ID, login_name: 'wave3_teacher', password_hash: WAVE3_TEACHER_PASSWORD_HASH, created_at: WAVE3_STARTED });
  for (const [id, token] of [[WAVE3_STUDENT_ID, 'wave3-synthetic-student'], [WAVE3_OTHER_ID, 'wave3-synthetic-other']]) {
    add('students', { id, teacher_id: WAVE3_TEACHER_ID, display_name: token, link_token: token, link_enabled: 1, password_enabled: 0, created_at: WAVE3_STARTED });
    add('course_students', { course_id: WAVE3_COURSE_ID, student_id: id, joined_at: WAVE3_STARTED });
  }
  add('courses', { id: WAVE3_COURSE_ID, teacher_id: WAVE3_TEACHER_ID, title: 'Wave 3', description: '', order: 0, created_at: WAVE3_STARTED });
  add('units', { id: WAVE3_UNIT_ID, teacher_id: WAVE3_TEACHER_ID, title: '图书单元', order: 0, updated_at: WAVE3_STARTED });
  WAVE3_QUESTIONS.forEach((q, i) => add('questions', { id: q.id, teacher_id: WAVE3_TEACHER_ID, unit_id: WAVE3_UNIT_ID, order: 3 + i,
    source_md: q.id === 'q3' ? q.sourceMd.replace(q.stemMd, q.stemMd + '\n::ref{material=books}') : q.sourceMd }));
  add('materials', { id: 'books', teacher_id: WAVE3_TEACHER_ID, unit_id: WAVE3_UNIT_ID, source_md: WAVE3_MATERIAL_SOURCE, order: 0 });
  add('question_groups', { id: 'group_a', teacher_id: WAVE3_TEACHER_ID, unit_id: WAVE3_UNIT_ID, source_md: WAVE3_GROUP_SOURCE, order: 1 });
  add('question_groups', { id: 'group_b', teacher_id: WAVE3_TEACHER_ID, unit_id: WAVE3_UNIT_ID, source_md: WAVE3_OTHER_GROUP, order: 2 });
  for (const [n, owner, closedAt, active] of [[1, WAVE3_STUDENT_ID, null, null], [2, WAVE3_STUDENT_ID, WAVE3_SUBMITTED, 37], [3, WAVE3_STUDENT_ID, WAVE3_SUBMITTED, 0], [4, WAVE3_OTHER_ID, null, null]]) {
    const id = wave3OldId(n);
    add('assignments', { id, teacher_id: WAVE3_TEACHER_ID, course_id: WAVE3_COURSE_ID, unit_id: WAVE3_UNIT_ID, title: `Wave3 #${n}`, created_at: WAVE3_STARTED,
      answer_release: 'on_submit', allow_per_question_feedback: 1, allow_redo: 1 });
    add('assignment_units', { assignment_id: id, unit_id: WAVE3_UNIT_ID, order: 0 });
    for (const learner of [WAVE3_STUDENT_ID, WAVE3_OTHER_ID]) add('assignment_students', { assignment_id: id, student_id: learner, added_at: WAVE3_STARTED });
    add('attempts', { id, student_id: owner, source_type: 'assignment', assignment_id: id, course_id: WAVE3_COURSE_ID, unit_id: WAVE3_UNIT_ID,
      started_at: WAVE3_STARTED, submitted_at: closedAt, last_activity_at: WAVE3_SUBMITTED, status: closedAt ? 'submitted' : 'draft',
      active_sec: active, feedback_mode: closedAt ? 'after_attempt' : 'per_question', attempt_no: 1 });
    WAVE3_QUESTIONS.forEach((q, i) => {
      const answer = n === 1 && i > 1 ? null : JSON.stringify({ kind: 'final', finalAnswer: '4' });
      const didSubmit = closedAt || (n === 1 && i === 1);
      add('responses', { id: wave3ResponseId(n, i + 1), attempt_id: id, question_id: q.id, unit_id: WAVE3_UNIT_ID, question_snapshot_json: JSON.stringify(q),
        answer_json: answer, answered: Number(answer !== null), submitted_at: didSubmit ? WAVE3_SUBMITTED : null,
        grading_policy: 'auto', auto_correct: didSubmit ? 1 : null, final_correct: didSubmit ? 1 : null,
        answer_revision: answer === null ? 0 : 1, question_version: 3, active_sec: i === 0 ? active : null,
        change_count: i === 0 ? (n === 2 ? 4 : n === 3 ? 0 : null) : null, student_flag: n === 2 && i === 0 ? 'unsure' : null,
        ink_id: n === 2 && i === 0 ? wave3OldId(840) : null });
    });
  }
  const sig = 'a'.repeat(64);
  const layoutFor = (questionRevisionId) => ({
    renderVersion: 4, renderProfile: 'whole-question-v1', questionRevisionId, cssWidth: 300, cssHeight: 200,
    pixelRatio: 2, styleVersion: 1, contentSignature: sig, geometrySignature: sig, fontSignature: sig,
    compatibility: { version: 1, contentSignature: sig, blocks: [{ tag: 'div', x: 0, y: 0, width: 300, height: 200 }], fonts: [['font', '16px', '400', 'normal', '20px']], textRects: [] },
  });
  for (const [n, q, strokes, withLayout, sealed] of [[1, 1, [WAVE3_STROKE], true, null], [1, 2, [WAVE3_STROKE], false, null], [2, 1, [WAVE3_STROKE], true, WAVE3_SUBMITTED], [4, 1, [WAVE3_LATER_STROKE], true, null]]) {
    const id = wave3ResponseId(n, q);
    const doc = saveDoc('annotation-bodies', wave3Annotation(strokes));
    const imgHash = sha256Digest(WAVE3_IMAGE);
    add('annotation_bases', { id, attempt_id: wave3OldId(n), question_id: `q${q}`, question_revision_id: id, phase: 'scratch',
      snapshot_hash: computeJcsDigest(questionSchema.parse(WAVE3_QUESTIONS[q - 1])).split(':').at(-1), base_render_version: withLayout ? 4 : 1, layout_json: withLayout ? JSON.stringify(layoutFor(id)) : null,
      image_path: save(`blobs/annotations/${imgHash}.png`, WAVE3_IMAGE), image_hash: imgHash, pixel_width: 600, pixel_height: 400, state: 'ready' });
    add('annotations', { id, attempt_id: wave3OldId(n), question_id: `q${q}`, phase: 'scratch', base_id: id, revision: 1,
      body_path: doc.file, hash: doc.hash, stroke_count: 1, point_count: strokes[0].points.length, sealed_at: sealed, updated_at: WAVE3_STARTED });
  }
  const oldNote = wave3OldId(850), v1 = wave3OldId(851), v2 = wave3OldId(852);
  add('notes', { id: oldNote, attempt_id: wave3OldId(2), question_id: 'q1', question_revision_id: wave3ResponseId(2, 1), phase: 'scratch', current_revision: 2, current_version_id: v2 });
  for (const [id, revision, strokes] of [[v1, 1, [WAVE3_STROKE]], [v2, 2, [WAVE3_LATER_STROKE]]]) {
    const doc = saveDoc(`notes/${oldNote}`, wave3Note(strokes));
    add('note_versions', { id, note_id: oldNote, revision, body_path: doc.file, hash: doc.hash, stroke_count: 1,
      point_count: strokes[0].points.length, paper_width: 1000, paper_height: 900, server_saved_at: WAVE3_STARTED, render_version: 1 });
  }
  for (const [q, state] of [[1, 'frozen'], [2, 'none'], [3, 'missing'], [4, 'legacy_unverified']]) {
    add('submission_evidence', { id: wave3OldId(860 + q), attempt_id: wave3OldId(2), question_id: `q${q}`, state, version_id: q === 1 ? v1 : null, recorded_at: WAVE3_SUBMITTED });
  }
  const ink = saveDoc(`ink/${wave3OldId(2)}`, { engine: 'atrament', version: 1, data: { width: 1000, strokes: [WAVE3_STROKE] }, updatedAt: Date.parse(WAVE3_STARTED) });
  add('ink', { id: wave3OldId(840), attempt_id: wave3OldId(2), question_id: 'q1', strokes_path: ink.file,
    png_path: save(`blobs/ink/${wave3OldId(2)}/q1.png`, WAVE3_IMAGE), width: 600, height: 400, stroke_count: 1, updated_at: WAVE3_STARTED });
  if (includeMemos) {
    for (const [i, attemptId, owner, text] of [[1, wave3OldId(2), WAVE3_STUDENT_ID, '有题目来源'], [2, null, WAVE3_STUDENT_ID, '无锚正文'],
      [3, wave3OldId(90), WAVE3_STUDENT_ID, '来源缺失'], [4, wave3OldId(4), WAVE3_STUDENT_ID, '他人的来源']]) {
      const anchor = attemptId ? { kind: 'question', attemptId, questionId: 'q2', label: '题目 2' } : { kind: 'none' };
      const context = attemptId ? { schemaVersion: 1,
        content: { courseId: WAVE3_COURSE_ID, unitId: WAVE3_UNIT_ID, lectureId: null, sectionId: null, questionId: 'q2', titles: { course: 'Wave 3', unit: '图书单元', lecture: null } },
        session: { attemptId, questionRevisionId: attemptId === wave3OldId(2) ? wave3ResponseId(2, 2) : wave3ResponseId(4, 2),
          questionNo: 2, questionCount: 4, settlementSeq: null }, view: null, deviceId: null } : null;
      add('memos', { id: wave3OldId(900 + i), client_id: wave3OldId(900 + i), student_id: owner, seq: i,
        anchor_json: JSON.stringify(anchor), anchor_attempt_id: attemptId, context_json: JSON.stringify(context), text, created_at: WAVE3_STARTED });
    }
  }
  db.close();
}

// 跨进程内容寻址迁移母版缓存 + 进程内与 CLI 执行入口
let cachedMigrationCodeDigest = null;

function computeMigrationCodeDigest(rootDir = REPO_ROOT) {
  if (rootDir === REPO_ROOT && cachedMigrationCodeDigest) return cachedMigrationCodeDigest;
  const h = createHash('sha256');
  h.update(`migration-golden:v2\0node:${process.version}\0`);
  const migrateScripts = [
    ...new Set([
      ...CORE_MIGRATION_SCRIPTS,
      ...fs.globSync('scripts/migrate-*.mjs', { cwd: rootDir }).map((f) => f.replace(/\\/g, '/')),
      ...fs.globSync('scripts/v22-migrator-*.mjs', { cwd: rootDir }).map((f) => f.replace(/\\/g, '/')),
    ]),
  ].sort();
  const scriptFiles = [
    'tests/harness/legacy-migration-fixture.mjs',
    // L0 入口直接加载这两份契约。仅供类型检查的声明不参与迁移。
    'packages/ownclass-l0/package.json',
    'packages/ownclass-l0/registry.js',
    'packages/ownclass-l0/contracts-ledger.ts',
    'packages/ownclass-l0/contracts-components.ts',
    ...discoverPackageSqlFiles(rootDir),
    ...migrateScripts,
  ];
  for (const rel of scriptFiles) {
    const abs = path.join(rootDir, rel);
    if (fs.existsSync(abs)) {
      h.update(`file:${rel}\0`);
      h.update(fs.readFileSync(abs));
      h.update('\0');
    }
  }
  for (const relDir of MIGRATION_CACHE_DEP_DIRS) {
    const absDir = path.join(rootDir, relDir);
    if (!fs.existsSync(absDir)) continue;
    for (const rel of fs.globSync('**/*.js', { cwd: absDir }).map((f) => f.replace(/\\/g, '/')).sort()) {
      h.update(`${relDir}/${rel}\0`);
      h.update(fs.readFileSync(path.join(absDir, rel)));
      h.update('\0');
    }
  }
  for (const relDir of V22_MIGRATION_DEP_DIRS) {
    const absDir = path.join(rootDir, relDir);
    if (!fs.existsSync(absDir)) continue;
    for (const rel of fs.globSync('**/*.mjs', { cwd: absDir }).map((f) => f.replace(/\\/g, '/')).sort()) {
      h.update(`${relDir}/${rel}\0`);
      h.update(fs.readFileSync(path.join(absDir, rel)));
      h.update('\0');
    }
  }
  const digest = h.digest('hex').slice(0, 16);
  if (rootDir === REPO_ROOT) cachedMigrationCodeDigest = digest;
  return digest;
}

export function resolveGoldenMigrationCacheDir(mode, templateKey, seedSource, rootDir = REPO_ROOT) {
  const codeDigest = computeMigrationCodeDigest(rootDir);
  const seedDigest = createHash('sha256').update(`${mode}\0${templateKey}\0${String(seedSource)}`).digest('hex').slice(0, 12);
  const safeKey = String(templateKey).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 32);
  return path.join(HARNESS_CACHE_ROOT, `mig-${mode}-${codeDigest}-${seedDigest}-${safeKey}`);
}

function readReadyGoldenCache(cacheDir) {
  const readyFile = path.join(cacheDir, '.ready.json');
  const offline = path.join(cacheDir, 'offline');
  const target = path.join(cacheDir, 'target');
  if (
    !fs.existsSync(readyFile) ||
    !fs.existsSync(offline) ||
    !fs.existsSync(path.join(target, 'ownclass.db')) ||
    !fs.existsSync(path.join(target, 'migration-reconciliation.json'))
  ) {
    return null;
  }
  try {
    const result = JSON.parse(fs.readFileSync(readyFile, 'utf8'));
    touchHarnessCacheDir(cacheDir);
    return { offline, target, result };
  } catch {
    return null;
  }
}

export function runMigrateV2ToV3Cli({ source, target, force = false, verifyTarget = false, cwd = REPO_ROOT, timeout = 60_000 }) {
  const args = [MIGRATE_SCRIPT, '--source', source, '--target', target];
  if (force) args.push('--force');
  if (verifyTarget) args.push('--verify-target');
  const env = { ...process.env, OWNCLASS_DATA_DIR: target };
  delete env.OWNCLASS_SECRET_KEY;
  return spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env, timeout });
}

export async function runMigrateV2ToV3InProcess({ source, target, force = false, verifyTarget = false }) {
  const hadSec = Object.hasOwn(process.env, 'OWNCLASS_SECRET_KEY');
  const prevSec = process.env.OWNCLASS_SECRET_KEY;
  delete process.env.OWNCLASS_SECRET_KEY;
  try {
    return await migrateV2ToV3InProcess({ source, target, force, verifyTarget });
  } finally {
    if (hadSec) process.env.OWNCLASS_SECRET_KEY = prevSec;
    else delete process.env.OWNCLASS_SECRET_KEY;
  }
}

function getOrCreateGoldenTemplate(templateKey, seedSource, cwd) {
  const cacheDir = resolveGoldenMigrationCacheDir('cli', templateKey, seedSource, cwd);
  const readyOnDisk = readReadyGoldenCache(cacheDir);
  if (readyOnDisk) return readyOnDisk;

  fs.mkdirSync(HARNESS_CACHE_ROOT, { recursive: true });
  const staging = `${cacheDir}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  const source = path.join(staging, 'source');
  const target = path.join(staging, 'target');
  const offline = path.join(staging, 'offline');
  let resultRecord;
  try {
    seedSource(source);
    const result = runMigrateV2ToV3Cli({ source, target, cwd });
    assert.equal(result.signal, null);
    assert.ok(fs.existsSync(path.join(target, 'migration-reconciliation.json')), (result.stdout ?? '') + (result.stderr ?? ''));
    fs.renameSync(source, offline);
    checkpointAndCleanSqliteDir(staging);
    resultRecord = { status: result.status, signal: null, stdout: result.stdout, stderr: result.stderr };
    fs.writeFileSync(path.join(staging, '.ready.json'), JSON.stringify(resultRecord), { mode: 0o600 });
    if (!readReadyGoldenCache(cacheDir)) {
      evictCorruptHarnessCacheDir(cacheDir);
    }
    fs.renameSync(staging, cacheDir);
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    const raced = readReadyGoldenCache(cacheDir);
    if (!raced) throw err;
    return raced;
  }
  touchHarnessCacheDir(cacheDir);
  pruneHarnessCacheEntries('mig-');
  return { offline: path.join(cacheDir, 'offline'), target: path.join(cacheDir, 'target'), result: resultRecord };
}

async function getOrCreateGoldenTemplateInProcess(templateKey, seedSource) {
  const cacheDir = resolveGoldenMigrationCacheDir('inproc', templateKey, seedSource, REPO_ROOT);
  const readyOnDisk = readReadyGoldenCache(cacheDir);
  if (readyOnDisk) return readyOnDisk;

  fs.mkdirSync(HARNESS_CACHE_ROOT, { recursive: true });
  const staging = `${cacheDir}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  const source = path.join(staging, 'source');
  const target = path.join(staging, 'target');
  const offline = path.join(staging, 'offline');
  let resultRecord;
  try {
    seedSource(source);
    const result = await runMigrateV2ToV3InProcess({ source, target });
    assert.equal(result.signal, null);
    assert.ok(fs.existsSync(path.join(target, 'migration-reconciliation.json')), (result.stdout ?? '') + (result.stderr ?? ''));
    fs.renameSync(source, offline);
    checkpointAndCleanSqliteDir(staging);
    resultRecord = { status: result.status, signal: null, stdout: result.stdout, stderr: result.stderr };
    fs.writeFileSync(path.join(staging, '.ready.json'), JSON.stringify(resultRecord), { mode: 0o600 });
    if (!readReadyGoldenCache(cacheDir)) {
      evictCorruptHarnessCacheDir(cacheDir);
    }
    fs.renameSync(staging, cacheDir);
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    const raced = readReadyGoldenCache(cacheDir);
    if (!raced) throw err;
    return raced;
  }
  touchHarnessCacheDir(cacheDir);
  pruneHarnessCacheEntries('mig-');
  return { offline: path.join(cacheDir, 'offline'), target: path.join(cacheDir, 'target'), result: resultRecord };
}

export async function prepareMigratedWorkspaceInProcess({
  prefix = 'ownclass-mig-',
  templateKey,
  useGolden = true,
  seedSource,
  mutateSource = null,
  requireZeroExit = false,
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const source = path.join(dir, 'source');
  const target = path.join(dir, 'target');
  const offline = path.join(dir, 'offline');
  let result;
  let report;

  if (useGolden && mutateSource === null && templateKey) {
    const golden = await getOrCreateGoldenTemplateInProcess(templateKey, seedSource);
    fs.cpSync(golden.offline, offline, { recursive: true });
    fs.cpSync(golden.target, target, { recursive: true });
    const reportPath = path.join(target, 'migration-reconciliation.json');
    report = {
      ...JSON.parse(fs.readFileSync(reportPath, 'utf8')),
      sourceDir: path.resolve(source),
      targetDir: path.resolve(target),
    };
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    result = { ...golden.result };
  } else {
    seedSource(source);
    mutateSource?.(source);
    result = await runMigrateV2ToV3InProcess({ source, target });
    assert.equal(result.signal, null);
    const reportPath = path.join(target, 'migration-reconciliation.json');
    assert.ok(fs.existsSync(reportPath), (result.stdout ?? '') + (result.stderr ?? ''));
    report = result.report ?? JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    fs.renameSync(source, offline);
  }

  if (requireZeroExit) {
    assert.equal(result.status, 0, (result.stdout ?? '') + (result.stderr ?? ''));
  }

  let repeatSeq = 0;
  const repeat = async () => {
    repeatSeq += 1;
    const repeatDir = path.join(dir, repeatSeq === 1 ? 'repeat' : `repeat-${repeatSeq}`);
    fs.renameSync(offline, source);
    try {
      const res = await runMigrateV2ToV3InProcess({ source, target: repeatDir });
      assert.equal(res.signal, null);
      assert.ok(fs.existsSync(path.join(repeatDir, 'migration-reconciliation.json')), (res.stdout ?? '') + (res.stderr ?? ''));
      return repeatDir;
    } finally {
      fs.renameSync(source, offline);
    }
  };

  const verifyTarget = async () => {
    fs.renameSync(offline, source);
    try {
      const proc = await runMigrateV2ToV3InProcess({ source, target, verifyTarget: true });
      assert.equal(proc.signal, null);
      assert.ok(proc.stdout, proc.stderr);
      return { code: proc.status, report: proc.report ?? JSON.parse(proc.stdout) };
    } finally {
      fs.renameSync(source, offline);
    }
  };

  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  return { dir, source, target, offline, result, report, repeat, verifyTarget, cleanup };
}

export function prepareMigratedWorkspace(options = {}) {
  if (options.inProcess) {
    return prepareMigratedWorkspaceInProcess(options);
  }
  const {
    prefix = 'ownclass-mig-',
    templateKey,
    useGolden = true,
    seedSource,
    mutateSource = null,
    requireZeroExit = false,
    cwd = REPO_ROOT,
  } = options;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const source = path.join(dir, 'source');
  const target = path.join(dir, 'target');
  const offline = path.join(dir, 'offline');
  let result;
  let report;

  if (useGolden && mutateSource === null && templateKey) {
    const golden = getOrCreateGoldenTemplate(templateKey, seedSource, cwd);
    fs.cpSync(golden.offline, offline, { recursive: true });
    fs.cpSync(golden.target, target, { recursive: true });
    const reportPath = path.join(target, 'migration-reconciliation.json');
    report = {
      ...JSON.parse(fs.readFileSync(reportPath, 'utf8')),
      sourceDir: path.resolve(source),
      targetDir: path.resolve(target),
    };
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    result = { ...golden.result };
  } else {
    seedSource(source);
    mutateSource?.(source);
    result = runMigrateV2ToV3Cli({ source, target, cwd });
    assert.equal(result.signal, null);
    const reportPath = path.join(target, 'migration-reconciliation.json');
    assert.ok(fs.existsSync(reportPath), (result.stdout ?? '') + (result.stderr ?? ''));
    report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    fs.renameSync(source, offline);
  }

  if (requireZeroExit) {
    assert.equal(result.status, 0, (result.stdout ?? '') + (result.stderr ?? ''));
  }

  let repeatSeq = 0;
  const repeat = () => {
    repeatSeq += 1;
    const repeatDir = path.join(dir, repeatSeq === 1 ? 'repeat' : `repeat-${repeatSeq}`);
    fs.renameSync(offline, source);
    try {
      const res = runMigrateV2ToV3Cli({ source, target: repeatDir, cwd });
      assert.equal(res.signal, null);
      assert.ok(fs.existsSync(path.join(repeatDir, 'migration-reconciliation.json')), (res.stdout ?? '') + (res.stderr ?? ''));
      return repeatDir;
    } finally {
      fs.renameSync(source, offline);
    }
  };

  const verifyTarget = () => {
    fs.renameSync(offline, source);
    try {
      const proc = runMigrateV2ToV3Cli({ source, target, verifyTarget: true, cwd });
      assert.equal(proc.signal, null);
      assert.ok(proc.stdout, proc.stderr);
      return { code: proc.status, report: JSON.parse(proc.stdout) };
    } finally {
      fs.renameSync(source, offline);
    }
  };

  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  return { dir, source, target, offline, result, report, repeat, verifyTarget, cleanup };
}
