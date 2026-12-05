import assert from 'node:assert/strict';
import { createCipheriv, createHash, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { cloneBlankV3DataDir, openFastV3Server } from '../harness/in-process-v3-server.mjs';
import { captureEnvKey } from './fixtures/expect-compat.mjs';
import { decryptSecret, runIdToUuid } from '../../apps/server/dist/host-crypto-primitives.js';
import { resolveMcpIdentity } from '../../apps/server/dist/mcp-auth.js';
import { preflightLegacyAssets, restoreLegacyAssets, verifyLegacyAssets } from '../../scripts/migrate-v2-assets.mjs';

const at = '2026-11-27T16:00:00.000Z';
const digest = value => createHash('sha256').update(value).digest('hex');
function legacyPdf() {
  let body = '%PDF-1.4\n';
  const offsets = [];
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R >>', '<< /Length 0 >>\nstream\n\nendstream'];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(body));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body);
  return Buffer.from(body + `xref\n0 5\n0000000000 65535 f \n${offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

test('legacy settings and history reach v3 readers and reconciliation detects edits', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-assets-'));
  const source = path.join(root, 'v2');
  const target = path.join(root, 'v3');
  fs.mkdirSync(source);
  fs.mkdirSync(target);
  const legacySecret = randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(source, 'secret.key'), legacySecret);
  const restoreSecret = captureEnvKey('OWNCLASS_SECRET_KEY');
  process.env['OWNCLASS_SECRET_KEY'] = 'synthetic-migration-test-instance-key';
  cloneBlankV3DataDir(target, { dbFileName: 'ownclass.db', writeSecretFile: false });
  const sourceDb = new Database(path.join(source, 'tutor.db'));
  const server = openFastV3Server({ databasePath: path.join(target, 'ownclass.db'), blobDir: path.join(target, 'blobs'),
    backupDir: path.join(target, 'backups'), clock: { nowIso: () => at, monotonicMs: () => Date.parse(at) } });
  t.after(() => { server.close(); sourceDb.close(); fs.rmSync(root, { recursive: true, force: true }); restoreSecret(); });
  const db = server.handle.app.kernel.store.db;
  function raw(cookie, route, data) {
    return server.app.request('http://localhost' + route, { method: data ? 'POST' : 'GET',
      headers: { Cookie: cookie, 'Content-Type': 'application/json', 'x-portal': cookie.includes('student') ? 'student' : 'teacher' },
      ...(data ? { body: JSON.stringify(data) } : {}) });
  }
  async function request(cookie, route, data, status = 200) {
    const response = await raw(cookie, route, data);
    const value = await response.json();
    assert.equal(response.status, status, `${route} ${JSON.stringify(value)}`);
    return value.data ?? value.value;
  }
  const registered = await raw('', '/api/public/teacher/setup', { loginName: 'migration_assets', password: 'Synthetic-only-123!' });
  assert.equal(registered.status, 201);
  const teacherCookie = registered.headers.get('set-cookie').split(';')[0];
  const { subjectId: teacherId, namespaceId } = server.sessionStore.findByToken(teacherCookie.split('=')[1]);
  const created = await request(teacherCookie, '/api/teacher/students', { displayName: 'Asset student' }, 201);
  const studentId = created.student.id;
  const login = await raw('', '/api/public/s/' + encodeURIComponent(created.linkToken));
  assert.equal(login.status, 200);
  const studentCookie = login.headers.get('set-cookie').split(';')[0];
  const unit = await request(teacherCookie, '/api/teacher/import/commit', { markdown: `---
kind: practice
unit: migrated_ai_source
title: Migrated AI source
---

::::question{id=q1 type=choice difficulty=1}
What is 1 + 1?
- [x] 2
- [ ] 3
::::
` });
  const assignment = (await request(teacherCookie, '/api/teacher/assignments', { operationId: randomUUID(), unitIds: [unit.unitId],
    studentIds: [studentId], unitGrouping: 'merged', allowPerQuestionFeedback: false, allowRedo: false }, 201)).assignments[0];
  const { runId } = await request(studentCookie, `/api/student/assignments/${assignment.id}/attempt`, {});
  const { spec } = await request(studentCookie, `/api/kernel/runs/${runId}/bootstrap`);
  const { nodeId, slots } = spec.nodes[0];
  await request(studentCookie, `/api/kernel/runs/${runId}/commands`, { kind: 'submit_delivery', operationId: randomUUID(), runId, nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: slots[0].slotId, payload: { kind: 'scalar', value: 'A' } }] });
  await request(studentCookie, `/api/student/assignments/${assignment.id}/submit`, { runId });

  const attachmentId = randomUUID();
  const connectionId = randomUUID();
  const mcpId = randomUUID();
  const reportId = randomUUID();
  const inkId = randomUUID();
  const eventId = randomUUID();
  const lectureId = randomUUID();
  const attemptId = randomUUID();
  const taskId = randomUUID();
  const reviewId = randomUUID();
  const batchId = randomUUID();
  const importId = randomUUID();
  const deviceId = randomUUID();
  const legacyRevision = randomUUID();
  const pdf = legacyPdf();
  const sha256 = digest(pdf);
  fs.writeFileSync(path.join(target, 'blobs', 'attachments', `${sha256}.pdf`), pdf);
  const insert = (table, columns, ...values) => {
    db.prepare(`INSERT INTO ${table} (${columns}) VALUES (${values.map(() => '?').join(',')})`).run(...values);
  };
  insert('host_library_lectures', 'id,namespace_id,title,markdown,updated_at', lectureId, namespaceId, 'Lecture', '# Lecture', at);
  const key = Buffer.from(hkdfSync('sha256', Buffer.from(legacySecret, 'hex'), Buffer.alloc(0), 'ai-connection-key', 32));
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const apiKey = 'synthetic-provider-key';
  const inApp = { baseUrl: 'https://api.example.com/v1', model: 'legacy-model', cipherVersion: 1, keyFingerprint: digest(apiKey).slice(0, 8),
    keyCiphertext: Buffer.concat([cipher.update(apiKey), cipher.final()]).toString('base64'), keyIv: iv.toString('base64'),
    keyTag: cipher.getAuthTag().toString('base64'), imageCapability: 'supported' };
  const mcpToken = 'synthetic-existing-mcp-token';
  const mcp = { tokenHash: digest(`ai-mcp-token:${mcpToken}`), tokenFingerprint: digest(mcpToken).slice(0, 8), liveContextEnabled: false };
  const question = { questionRevisionId: legacyRevision, questionId: 'q1', questionType: 'choice', stemMd: 'What is 1 + 1?',
    knowledgePoints: [], difficulty: 1, studentAnswerText: null, referenceAnswerMd: null, solutionMd: null, missingNote: 'neither' };
  const counts = { correctCount: 0, incorrectCount: 0, unansweredCount: 1, pendingCount: 0, total: 1,
    unknownAnswerCount: 0, hasAnswerCount: 0, missingAnswerCount: 1, gradedCount: 0, accuracyAmongGraded: null };
  const reviewSnapshot = { schemaVersion: 1, attemptId, capturedAt: at, snapshotVersion: 'legacy-snapshot', purpose: 'Check my practice', questionCount: 1,
    counts, notes: [], questions: [{ ...question, questionNo: 1, answerState: 'unanswered', gradingState: 'pending',
      displayStatus: 'unanswered', hasFormalInk: false, activeSec: null, notes: [] }] };
  const review = { schemaVersion: 1, overview: 'Review of the original paper', knowledgeFindings: [], errorPatterns: [], performanceNotes: [],
    trainingPlan: [], limitations: [] };
  sourceDb.exec(`
    CREATE TABLE teachers (id TEXT PRIMARY KEY, login_name TEXT, password_hash TEXT, created_at TEXT NOT NULL);
    CREATE TABLE students (id TEXT PRIMARY KEY, teacher_id TEXT, display_name TEXT NOT NULL, login_name TEXT NOT NULL UNIQUE,
      link_token TEXT NOT NULL UNIQUE, link_enabled INTEGER NOT NULL DEFAULT 1, password_enabled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL);
    CREATE TABLE ai_connections (id TEXT PRIMARY KEY, student_id, channel, is_default, config_json, verify_status, verified_at, created_at, updated_at, archived_at);
    CREATE TABLE ai_teacher_settings (teacher_id TEXT PRIMARY KEY, default_mode, prompts_open, prompts_guided, prompts_review, updated_at);
    CREATE TABLE ai_policy_overrides (subject_type, subject_id, mode, updated_at);
    CREATE TABLE ai_prompt_overrides (owner_type, owner_id, slot_key, body, updated_at);
    CREATE TABLE ai_quick_buttons (id TEXT PRIMARY KEY, student_id, name, prompt, order_index, enabled, attachment_pref, updated_at);
    CREATE TABLE reports (id TEXT PRIMARY KEY, teacher_id, student_id, title, markdown, source, created_at);
    CREATE TABLE ink_profiles (id TEXT PRIMARY KEY, subject_type, subject_id, name, config_json, revision, updated_at);
    CREATE TABLE devices (device_id, subject_type, subject_id, type, os, browser, standalone, automatic_name, name, first_seen_at, last_seen_at, merged_into_id);
    CREATE TABLE imports (id TEXT PRIMARY KEY, teacher_id, filename, kind, raw_md, report_json, source_path, batch_id, folder_id, created_at);
    CREATE TABLE attachments (id TEXT PRIMARY KEY, teacher_id, course_id, file_name, format, bytes, sha256, page_count, visibility, created_at, updated_at, deleted_at, upload_id);
    CREATE TABLE events (id TEXT PRIMARY KEY, student_id, lecture_id, attempt_id, type, payload_json, client_ts, server_ts);
    CREATE TABLE attempts (id TEXT PRIMARY KEY, student_id);
    CREATE TABLE ai_tasks (id TEXT PRIMARY KEY, student_id, attempt_id, question_revision_id, channel, status, mode_at_send, before_submit,
      context_snapshot_json, mutation_id, lease_token, reply_delivered_at, retry_count, archived_at, created_at, updated_at);
    CREATE TABLE ai_messages (id TEXT PRIMARY KEY, task_id, role, content_md, created_at);
    CREATE TABLE ai_attempt_review_tasks (id TEXT PRIMARY KEY, student_id, attempt_id, context_snapshot_json, status, mutation_id, request_digest,
      purpose, question_count, counts_json, snapshot_version, generation, retry_count, created_at, updated_at);
    CREATE TABLE ai_attempt_review_results (id TEXT PRIMARY KEY, task_id, generation, report_json, received_at);
    CREATE TABLE ai_review_v2_runs (id TEXT PRIMARY KEY, student_id, created_at);
    CREATE TABLE response_edit_audits (id);
    CREATE TABLE sessions (id);
    CREATE TABLE unrelated_table (id);
  `);
  function legacy(table, ...values) {
    sourceDb.prepare(`INSERT INTO ${table} VALUES (${values.map(() => '?').join(',')})`).run(...values);
  }
  legacy('teachers', teacherId, 'migration_assets', null, at);
  legacy('students', studentId, teacherId, 'Asset student', 'migration_asset_learner', created.linkToken, 1, 0, at);
  legacy('ai_connections', connectionId, studentId, 'inapp', 1, JSON.stringify(inApp), 'verified', at, at, at, null);
  legacy('ai_connections', mcpId, studentId, 'mcp', 0, JSON.stringify(mcp), 'verified', at, at, at, null);
  legacy('ai_teacher_settings', teacherId, 'guided_only', 'Open legacy wording', 'Guided legacy wording', null, at);
  legacy('ai_policy_overrides', 'student', studentId, 'open_study', at);
  legacy('ai_prompt_overrides', 'teacher', teacherId, 'content-ai-instruction', 'Custom teacher prompt', at);
  legacy('ai_quick_buttons', 'legacy-next', studentId, 'Next step', 'Check the next step', 0, 1,
    JSON.stringify({ annotation: false, draft: true, formalInk: false }), at);
  legacy('reports', reportId, teacherId, studentId, 'Legacy report', 'Original **Markdown**', 'manual', at);
  legacy('ink_profiles', inkId, 'student', studentId, 'Pressure curve', JSON.stringify({ thinning: 0.5 }), 4, at);
  legacy('devices', deviceId, 'student', studentId, 'tablet', 'iPadOS', 'Safari', 0, 'iPadOS · Safari', 'Study device', at, at, null);
  legacy('imports', importId, teacherId, 'legacy.md', 'practice', '# Imported source', JSON.stringify({ importId, courseId: null, folderId: null,
    units: [], lectures: [], questions: { inserted: 0, updated: 0 } }), 'lesson/legacy.md', batchId, null, at);
  legacy('attachments', attachmentId, teacherId, null, 'legacy.pdf', 'pdf', pdf.length, sha256, 7, 'teacher_only', at, at, null, null);
  const event = { type: 'lecture_visible', viewId: 'reading-instance', clientTs: Date.parse(at), lectureId };
  legacy('events', eventId, studentId, lectureId, null, event.type, JSON.stringify(event), event.clientTs, at);
  legacy('attempts', attemptId, studentId);
  legacy('ai_tasks', taskId, studentId, attemptId, legacyRevision, 'mcp', 'claimed', 'open_study', 1,
    JSON.stringify({ ...question, promptSnapshotMd: 'Original prompt', capturedAt: at }), 'legacy-mutation', 'do-not-restore-old-lease', null, 0, null, at, at);
  legacy('ai_messages', randomUUID(), taskId, 'student', 'How can I check this?', at);
  legacy('ai_attempt_review_tasks', reviewId, studentId, attemptId, JSON.stringify(reviewSnapshot), 'replied', 'legacy-review',
    'request-digest', reviewSnapshot.purpose, 1, JSON.stringify(counts), reviewSnapshot.snapshotVersion, 2, 0, at, at);
  legacy('ai_attempt_review_results', randomUUID(), reviewId, 2, JSON.stringify(review), at);
  legacy('ai_review_v2_runs', randomUUID(), studentId, at);
  legacy('response_edit_audits', 'retired-edit');
  legacy('sessions', 'expired-session');
  legacy('unrelated_table', 'unknown-source-schema');

  const preflight = preflightLegacyAssets(sourceDb);
  assert.ok(preflight.some(row => row.table === 'response_edit_audits' && row.count === 1 && row.disposition === 'deprecated'));
  assert.ok(preflight.some(row => row.table === 'sessions' && row.count === 1 && row.disposition === 'transient'));
  assert.ok(preflight.some(row => row.table === 'unrelated_table' && row.count === 1 && row.disposition === 'unsupported'));
  const assets = await restoreLegacyAssets({ sourceDb, db, server, source, target, preflight,
    teacherNs: new Map([[teacherId, namespaceId]]), studentNs: new Map([[studentId, { teacherId, namespaceId }]]),
    coordinates: { [attemptId]: { namespaceId, runId, nodes: { [legacyRevision]: nodeId } } } });
  assert.equal((await request(teacherCookie, '/api/teacher/ai/settings')).defaultMode, 'guided_only');
  assert.equal((await request(teacherCookie, `/api/teacher/students/${studentId}/ai-policy`)).mode, 'open_study');
  assert.equal((await request(teacherCookie, '/api/teacher/ai/prompts')).slots.find(slot => slot.key === 'content-ai-instruction').body, 'Custom teacher prompt');
  assert.equal(JSON.parse(db.prepare("SELECT value_json FROM host_kv_prefs WHERE namespace_id=? AND scope_id=? AND pref_key='student_ai_quick_buttons'").get(namespaceId, studentId).value_json)[0].id, 'legacy-next');
  assert.equal((await request(studentCookie, '/api/student/ink-profiles')).profiles[0].revision, 4);
  assert.equal((await request(studentCookie, '/api/student/devices')).devices[0].displayName, 'Study device');
  assert.equal((await request(teacherCookie, `/api/teacher/import/batches/${batchId}`)).files[0].sourcePath, 'lesson/legacy.md');
  assert.equal((await request(teacherCookie, `/api/teacher/reports/${reportId}`)).markdown, 'Original **Markdown**');
  assert.equal((await request(studentCookie, `/api/student/reports/${reportId}`)).source, 'manual');
  assert.equal((await request(teacherCookie, '/api/teacher/attachments')).attachments[0].pageCount, 7);
  const attachment = await raw(teacherCookie, `/api/teacher/attachments/${attachmentId}/file`);
  assert.equal(attachment.status, 200);
  assert.deepEqual(Buffer.from(await attachment.arrayBuffer()), pdf);
  assert.deepEqual(JSON.parse(db.prepare('SELECT payload_json FROM host_lecture_events WHERE event_id=?').get(eventId).payload_json), event);
  const connections = (await request(studentCookie, '/api/student/ai/connections')).connections;
  assert.equal(connections.find(value => value.id === connectionId).model, 'legacy-model');
  const encrypted = db.prepare('SELECT api_key_ciphertext FROM host_student_ai_connections WHERE id=?').get(connectionId).api_key_ciphertext;
  assert.notEqual(encrypted, apiKey);
  assert.equal(decryptSecret(encrypted), apiKey);
  assert.equal(resolveMcpIdentity(db, `Bearer ${mcpToken}`, 'student').connectionId, mcpId);
  const tasks = await request(studentCookie, '/api/student/ai/tasks');
  assert.equal(tasks.tasks.find(task => task.id === taskId).attemptId, runIdToUuid(runId));
  assert.equal(tasks.tasks.find(task => task.id === taskId).status, 'paused');
  assert.equal((await request(studentCookie, `/api/student/ai/tasks/${taskId}`)).messages[0].contentMd, 'How can I check this?');
  const importedReview = await request(studentCookie, `/api/student/ai/attempt-reviews/${reviewId}`);
  assert.deepEqual(importedReview.result, review);
  assert.deepEqual(importedReview.questionIds, [nodeId]);
  for (const id of [`attempt_review_${reviewId}`, `v2-history:ai_tasks:${taskId}`]) {
    const url = `/api/v3/cognitive/chats/${encodeURIComponent(id)}`;
    assert.equal((await raw(studentCookie, url)).status, 404);
    assert.equal((await raw(studentCookie, url, { content: 'forged' })).status, 400);
  }
  assert.equal(assets.tables.find(row => row.table === 'ai_review_v2_runs').archived, 1);
  assert.equal(JSON.stringify(assets).includes(apiKey), false);
  assert.ok(assets.fingerprints.principals.count > 0);
  assert.equal(verifyLegacyAssets(sourceDb, db, target, assets).verification.complete, true);
  db.prepare("UPDATE host_lecture_events SET payload_json='{}' WHERE event_id=?").run(eventId);
  assert.deepEqual(verifyLegacyAssets(sourceDb, db, target, assets).verification.mismatches, ['lectureEvents']);
  server.cognitiveStore.db.prepare('DELETE FROM chat_session_transcripts WHERE transcript_id=?').run(`learning-report:${reportId}`);
  assert.deepEqual(verifyLegacyAssets(sourceDb, db, target, assets).verification.mismatches, ['lectureEvents', 'cognitive']);
});
