import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import Database from 'better-sqlite3';
import { z } from 'zod';
import {
  AI_PROMPT_SLOTS, ATTACHMENT_MAX_UPLOAD_BYTES, aiConnectionPublicSchema,
  aiConnectionVerifyStatusSchema, aiTeacherSettingsPutRequestSchema,
  aiPolicyInheritableModeSchema, aiPromptTemplateBodySchema, attachmentSchema,
  deviceSchema, importBatchFileRecordSchema, inkProfileSchema, lectureEventSchema,
  learningContextSchema, memoAnchorSchema, MEMO_ANCHOR_NONE, reportDetailSchema, studentQuickButtonsDataSchema,
} from '@tutor/contract';
import { withQuestionId } from '@tutor/md-dsl';
import { isAllowedHttpsUrl } from '../apps/server/dist/ai-provider-diagnostics.js';
import { encryptSecret, publicStudentId, runIdToUuid } from '../apps/server/dist/host-crypto-primitives.js';
import { frozenQuestionRevision } from '../apps/server/dist/learning-question-origin.js';
import { detectDocumentFormat } from '../apps/server/dist/host-attachment-content.js';
import { ensureLectureEventSchema } from '../apps/server/dist/lecture-event-routes.js';
import { restoreLegacyAiHistory } from './migrate-v2-ai-history.mjs';

const mappedAssets = new Set([
  'ai_connections', 'ai_policy_overrides', 'ai_prompt_overrides', 'ai_quick_buttons', 'ai_teacher_settings',
  'ai_tasks', 'ai_messages', 'ai_facts', 'ai_task_materials', 'ai_share_tickets',
  'ai_attempt_review_tasks', 'ai_attempt_review_results', 'ai_attempt_review_facts',
  'ai_review_v2_runs', 'ai_review_v2_tasks', 'ai_review_v2_audit', 'reports', 'ink_profiles', 'attachments', 'events',
  'devices', 'imports',
]);
const existingMappings = new Set([
  'teachers', 'students', 'app_settings', 'library_folders', 'courses', 'course_students', 'lectures',
  'units', 'course_items', 'questions', 'materials', 'material_refs', 'question_groups', 'question_group_members',
  'assignments', 'assignment_units', 'assignment_students', 'attempts', 'responses', 'ink', 'notes', 'note_versions',
  'submission_evidence', 'annotation_bases', 'annotations', 'memos', 'memo_shares',
]);
const deprecated = new Set([
  'note_images', 'question_process_recordings', 'question_process_batches', 'response_edit_audits', 'response_time_ledger',
  'attempt_time_profiles', 'attempt_time_spans', 'attempt_settlements', 'attempt_context_snapshots', 'attempt_context_freezes',
]);
const transient = new Set(['sessions', 'login_failures', 'data_migrations', '__drizzle_migrations', 'attempt_event_receipts',
  'attempt_batch_submissions', 'attempt_submission_batches', 'create_receipts']);
const prefs = ['ai_settings', 'ai_policy_override', 'ai_prompts_slots', 'student_ai_quick_buttons', 'ink_profiles', 'student_ink_profiles', 'registered_devices'];
const contentPrefixes = ['learning-report:', 'ai_task_', 'attempt_review_', 'v2-history:'];
const nonempty = z.string().min(1);
const iso = z.iso.datetime({ offset: true });
const text = z.object({}).passthrough();
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const identifier = (name) => `"${name.replaceAll('"', '""')}"`;
const hasTable = (db, name) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));

export function preflightLegacyAssets(db) {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name").all();
  return tables.filter(({ name }) => !existingMappings.has(name)).flatMap(({ name: table }) => {
    const { count } = db.prepare(`SELECT COUNT(*) AS count FROM ${identifier(table)}`).get();
    const disposition = mappedAssets.has(table) ? 'will_inspect' : deprecated.has(table) ? 'deprecated'
      : transient.has(table) ? 'transient' : 'unsupported';
    return count ? [{ table, count, disposition }] : [];
  });
}

function parseJson(raw) {
  try { return JSON.parse(raw); } catch { return undefined; }
}

function groupByOwner(rows, idColumn) {
  const groups = new Map();
  for (const row of rows) {
    const id = row[idColumn];
    const group = groups.get(id) ?? [];
    group.push(row);
    groups.set(id, group);
  }
  return groups;
}

function legacyRoot(source) {
  const file = path.join(source, 'secret.key');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 4096) return null;
  const key = fs.readFileSync(file, 'utf8').trim();
  return /^[a-f0-9]{64}$/i.test(key) ? key : null;
}

function decryptLegacy(root, sealed) {
  if (!root || sealed?.cipherVersion !== 1) return null;
  try {
    const key = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(root, 'hex'), Buffer.alloc(0), 'ai-connection-key', 32));
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, 'base64')), decipher.final()]).toString('utf8') || null;
  } catch { return null; }
}

function restoreConnections(ctx, source) {
  const table = 'ai_connections';
  const root = legacyRoot(source);
  const insert = ctx.db.prepare(`INSERT INTO host_student_ai_connections
    (id, namespace_id, student_id, label, base_url, model_name, api_key_ciphertext, mcp_token_hash, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const row of ctx.rows(table)) {
    const ns = ctx.student(row.student_id);
    const config = text.safeParse(parseJson(row.config_json)).data;
    if (!ns || !config || !z.uuid().safeParse(row.id).success) {
      ctx.skip(table, 'owner or configuration unavailable');
      continue;
    }
    const common = { id: row.id, channel: row.channel, isDefault: row.is_default === 1,
      createdAt: row.created_at, updatedAt: row.updated_at };
    const verification = { verifyStatus: aiConnectionVerifyStatusSchema.safeParse(row.verify_status).data ?? 'unverified',
      verifiedAt: row.verified_at ?? null };
    if (row.archived_at) {
      ctx.transcript(ns, row.student_id, `v2-history:${table}:${row.id}`, { kind: 'legacy-ai-history-v2', table,
        content: { ...common, ...verification, archivedAt: row.archived_at, baseUrl: config.baseUrl, model: config.model,
          keyFingerprint: config.keyFingerprint, imageCapability: config.imageCapability, tokenFingerprint: config.tokenFingerprint,
          liveContextEnabled: config.liveContextEnabled, defaultValidHours: config.defaultValidHours } }, row.created_at);
      ctx.archived(table);
      continue;
    }
    let view;
    let secret = '';
    let mcpTokenHash = null;
    let needsKey = false;
    switch (row.channel) {
      case 'inapp': {
        const key = decryptLegacy(root, { cipherVersion: config.cipherVersion, iv: config.keyIv, tag: config.keyTag, ciphertext: config.keyCiphertext });
        const allowed = typeof config.baseUrl === 'string' && isAllowedHttpsUrl(config.baseUrl);
        if (!allowed) { ctx.skip(table, 'provider URL fails v3 policy'); continue; }
        needsKey = !key;
        if (key) secret = encryptSecret(key);
        view = { ...common, ...verification, baseUrl: config.baseUrl, model: config.model,
          keyFingerprint: config.keyFingerprint ?? (key ? sha256(key).slice(0, 8) : '********'),
          imageCapability: config.imageCapability ?? 'unknown',
          ...(needsKey ? { verifyStatus: 'needs_rekey', verifiedAt: null } : {}) };
        break;
      }
      case 'mcp': {
        const token = decryptLegacy(root, config.tokenSealed);
        const hash = typeof config.tokenHash === 'string' && /^[a-f0-9]{64}$/.test(config.tokenHash) ? config.tokenHash : null;
        if (token && hash === sha256(`ai-mcp-token:${token}`)) { secret = encryptSecret(token); mcpTokenHash = hash; }
        else if (hash) { secret = `v2-mcp-sha256:${hash}`; mcpTokenHash = hash; }
        else { needsKey = true; mcpTokenHash = ''; }
        view = { ...common, ...verification, tokenFingerprint: config.tokenFingerprint ?? '********',
          liveContextEnabled: config.liveContextEnabled === true,
          ...(needsKey ? { verifyStatus: 'needs_rekey', verifiedAt: null } : {}) };
        break;
      }
      case 'link':
        view = { ...common, defaultValidHours: config.defaultValidHours ?? 24 };
        break;
      default:
        ctx.skip(table, 'unsupported connection channel');
        continue;
    }
    const checked = aiConnectionPublicSchema.safeParse(view);
    if (!checked.success) { ctx.skip(table, 'invalid connection configuration'); continue; }
    const { id, channel, createdAt, updatedAt, ...meta } = checked.data;
    const label = channel === 'inapp' ? JSON.stringify({ channel, isDefault: meta.isDefault,
      keyFingerprint: meta.keyFingerprint, imageCapability: meta.imageCapability,
      verifyStatus: meta.verifyStatus, verifiedAt: meta.verifiedAt }) : channel;
    insert.run(id, ns, row.student_id, label, channel === 'inapp' ? view.baseUrl : `channel://${channel}`,
      channel === 'inapp' ? view.model : JSON.stringify({ channel, ...meta }), secret, mcpTokenHash, createdAt, updatedAt);
    ctx.mapped(table);
    if (needsKey) ctx.notice(table, 'credentials must be re-entered');
  }
}

function restorePreferences(ctx) {
  for (const row of ctx.rows('ai_teacher_settings')) {
    const ns = ctx.teacher(row.teacher_id);
    const settings = aiTeacherSettingsPutRequestSchema.safeParse({ defaultMode: row.default_mode, promptsOpen: row.prompts_open,
      promptsGuided: row.prompts_guided, promptsReview: row.prompts_review });
    if (!ns || !settings.success || !iso.safeParse(row.updated_at).success) {
      ctx.skip('ai_teacher_settings', 'owner or settings unavailable'); continue;
    }
    ctx.pref(ns, '__ns__', 'ai_settings', settings.data, row.updated_at);
    ctx.mapped('ai_teacher_settings');
  }
  for (const row of ctx.rows('ai_policy_overrides')) {
    const ns = row.subject_type === 'student' && ctx.student(row.subject_id);
    const mode = aiPolicyInheritableModeSchema.safeParse(row.mode);
    if (!ns || !mode.success || !iso.safeParse(row.updated_at).success) {
      ctx.skip('ai_policy_overrides', row.subject_type === 'assignment' ? 'v3 has no assignment AI policy override' : 'invalid student override'); continue;
    }
    ctx.pref(ns, row.subject_id, 'ai_policy_override', mode.data, row.updated_at);
    ctx.mapped('ai_policy_overrides');
  }
  const prompts = new Map();
  for (const row of ctx.rows('ai_prompt_overrides')) {
    const owner = ctx.owner(row.owner_type, row.owner_id);
    const body = aiPromptTemplateBodySchema.safeParse(row.body);
    if (!owner || !body.success || !iso.safeParse(row.updated_at).success ||
        !AI_PROMPT_SLOTS.some(slot => slot.key === row.slot_key && slot.audience === row.owner_type)) {
      ctx.skip('ai_prompt_overrides', 'owner or prompt slot unavailable'); continue;
    }
    const scope = row.owner_type === 'teacher' ? '__ns__' : row.owner_id;
    const key = JSON.stringify([owner, scope]);
    const group = prompts.get(key) ?? { ns: owner, scope, value: {}, at: '' };
    group.value[row.slot_key] = { body: body.data, updatedAt: row.updated_at };
    if (row.updated_at > group.at) group.at = row.updated_at;
    prompts.set(key, group);
    ctx.mapped('ai_prompt_overrides');
  }
  for (const { ns, scope, value, at } of prompts.values()) ctx.pref(ns, scope, 'ai_prompts_slots', value, at);

  for (const [id, rows] of groupByOwner(ctx.rows('ai_quick_buttons'), 'student_id')) {
    const ns = ctx.student(id);
    const updatedAt = rows.map(row => row.updated_at).sort().at(-1);
    const config = studentQuickButtonsDataSchema.safeParse({ updatedAt,
      buttons: rows.map(row => ({ id: row.id, name: row.name, prompt: row.prompt, orderIndex: row.order_index,
        enabled: row.enabled === 1, attachmentPref: parseJson(row.attachment_pref) })).sort((a, b) => a.orderIndex - b.orderIndex) });
    if (!ns || !config.success) { ctx.skip('ai_quick_buttons', 'owner or button group unavailable', rows.length); continue; }
    ctx.pref(ns, id, 'student_ai_quick_buttons', config.data.buttons, config.data.updatedAt);
    ctx.mapped('ai_quick_buttons', rows.length);
  }

  const profiles = new Map();
  for (const row of ctx.rows('ink_profiles')) {
    const ns = ctx.owner(row.subject_type, row.subject_id);
    const profile = inkProfileSchema.safeParse({ id: row.id, name: row.name, config: parseJson(row.config_json),
      updatedAt: row.updated_at, revision: row.revision });
    if (!ns || !profile.success) { ctx.skip('ink_profiles', 'owner or profile unavailable'); continue; }
    const key = JSON.stringify([ns, row.subject_id, row.subject_type]);
    const group = profiles.get(key) ?? [];
    group.push(profile.data);
    profiles.set(key, group);
    ctx.mapped('ink_profiles');
  }
  for (const [key, group] of profiles) {
    const [ns, id, role] = JSON.parse(key);
    group.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    ctx.pref(ns, id, role === 'teacher' ? 'ink_profiles' : 'student_ink_profiles',
      role === 'teacher' ? { profiles: group } : group, group[0].updatedAt);
  }
}

async function restoreAttachments(ctx, target) {
  const insert = ctx.db.prepare(`INSERT INTO host_attachments
    (id, namespace_id, course_id, filename, mime_type, size_bytes, storage_rel_path, created_at, updated_at,
     visibility, format, sha256, upload_id, deleted_at, page_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const row of ctx.rows('attachments')) {
    const ns = ctx.teacher(row.teacher_id);
    const attachment = attachmentSchema.safeParse({ id: row.id, courseId: row.course_id, courseTitle: null,
      fileName: row.file_name, format: row.format, bytes: row.bytes, sha256: row.sha256, visibility: row.visibility,
      pageCount: row.page_count ?? null, createdAt: row.created_at, updatedAt: row.updated_at });
    if (!ns || !attachment.success || (row.format !== 'pdf' && row.format !== 'docx') || !z.uuid().nullable().safeParse(row.upload_id ?? null).success ||
        typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256)) {
      ctx.skip('attachments', 'owner or attachment metadata unavailable'); continue;
    }
    const relative = `${row.sha256}.${row.format}`;
    if (!row.deleted_at) {
      const file = path.join(target, 'blobs', 'attachments', relative);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      let format;
      if (stat?.isFile() && stat.size === row.bytes && stat.size <= ATTACHMENT_MAX_UPLOAD_BYTES) {
        const bytes = fs.readFileSync(file);
        if (sha256(bytes) === row.sha256) {
          try { format = await detectDocumentFormat(bytes); } catch { /* preserve the discrepancy in preflight totals */ }
        }
      }
      if (format !== row.format) { ctx.skip('attachments', 'missing, damaged or unsupported attachment bytes'); continue; }
    }
    const mime = row.format === 'pdf' ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    insert.run(row.id, ns, row.course_id, row.file_name, mime, row.bytes, relative, row.created_at, row.updated_at,
      row.visibility, row.format, row.sha256, row.upload_id ?? null, row.deleted_at ?? null, row.page_count ?? null);
    ctx.mapped('attachments');
  }
}

function restoreLectureEvents(ctx) {
  ensureLectureEventSchema(ctx.db);
  const findLecture = ctx.db.prepare('SELECT 1 FROM host_library_lectures WHERE namespace_id=? AND id=?');
  const insert = ctx.db.prepare(`INSERT INTO host_lecture_events
    (namespace_id, student_id, lecture_id, event_id, payload_json, device_id, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const row of ctx.rows('events')) {
    if (row.attempt_id != null) { ctx.skip('events', 'deprecated attempt events'); continue; }
    const ns = ctx.student(row.student_id);
    const payload = parseJson(row.payload_json);
    const event = lectureEventSchema.safeParse({ ...payload, type: row.type, clientTs: row.client_ts });
    const payloadLecture = event.success ? event.data.lectureId : undefined;
    const lectureId = row.lecture_id ?? payloadLecture;
    if (!ns || !event.success || !lectureId || (payloadLecture && payloadLecture !== lectureId) ||
        !findLecture.get(ns, lectureId) || !nonempty.safeParse(row.id).success || !iso.safeParse(row.server_ts).success) {
      ctx.skip('events', 'event has no verifiable lecture scope or usable payload'); continue;
    }
    const deviceId = z.uuid().safeParse(row.device_id ?? payload?.deviceId).data ?? null;
    insert.run(ns, row.student_id, lectureId, row.id, JSON.stringify(event.data), deviceId, row.server_ts);
    ctx.mapped('events');
  }
}

function restoreDeviceAndImportHistory(ctx) {
  const devices = new Map();
  for (const row of ctx.rows('devices')) {
    const ns = ctx.owner(row.subject_type, row.subject_id);
    const device = deviceSchema.safeParse({ deviceId: row.device_id, type: row.type, os: row.os, browser: row.browser,
      standalone: row.standalone === 1, automaticName: row.automatic_name, name: row.name,
      displayName: row.name ?? row.automatic_name, firstSeenAt: row.first_seen_at, lastSeenAt: row.last_seen_at, activeSessionCount: 0 });
    if (!ns || !device.success || row.merged_into_id) {
      ctx.skip('devices', row.merged_into_id ? 'v3 has no persistent merged device aliases' : 'invalid device or owner'); continue;
    }
    const key = JSON.stringify([ns, row.subject_id]);
    const group = devices.get(key) ?? [];
    group.push(device.data);
    devices.set(key, group);
    ctx.mapped('devices');
  }
  for (const [key, group] of devices) {
    const [ns, id] = JSON.parse(key);
    group.sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt) || a.deviceId.localeCompare(b.deviceId));
    ctx.pref(ns, id, 'registered_devices', group, group[0].lastSeenAt);
  }

  const insert = ctx.db.prepare(`INSERT INTO host_content_imports
    (id,namespace_id,filename,markdown,report_json,created_at,batch_id,source_path) VALUES (?,?,?,?,?,?,?,?)`);
  for (const row of ctx.rows('imports')) {
    const ns = ctx.teacher(row.teacher_id);
    const raw = text.safeParse(parseJson(row.report_json)).data;
    const file = importBatchFileRecordSchema.safeParse({ importId: row.id, filename: row.filename,
      sourcePath: row.source_path ?? null, folderId: row.folder_id ?? null, createdAt: row.created_at,
      report: raw && { ...raw, kind: raw.kind ?? row.kind, folderId: raw.folderId ?? row.folder_id ?? null } });
    if (!ns || !file.success || file.data.report.importId !== row.id || typeof row.raw_md !== 'string' ||
        !z.uuid().nullable().safeParse(row.batch_id ?? null).success) {
      ctx.skip('imports', 'invalid import history or owner'); continue;
    }
    insert.run(row.id, ns, row.filename, row.raw_md, JSON.stringify(file.data.report), row.created_at, row.batch_id ?? null, row.source_path ?? null);
    ctx.mapped('imports');
  }
}

export async function restoreLegacyAssets({ sourceDb, db, server, source, target, teacherNs, studentNs, coordinates, preflight }) {
  const totals = preflight.map(entry => ({ ...entry, mapped: 0, archived: 0, omitted: 0, notices: {} }));
  const result = (table) => totals.find(entry => entry.table === table);
  const notices = (table, reason, n) => {
    const entry = result(table);
    entry.notices[reason] = (entry.notices[reason] ?? 0) + n;
  };
  const teacher = (id) => teacherNs.get(id);
  const student = (id) => studentNs.get(id)?.namespaceId;
  const pref = db.prepare('INSERT INTO host_kv_prefs (namespace_id,scope_id,pref_key,value_json,updated_at) VALUES (?,?,?,?,?)');
  const originErasureSeq = server.authorityStore.getLatestErasureSeq() + 1;
  const { engine } = server.handle.app.kernel;
  const opaqueIds = new Map();
  const ctx = { db, sourceDb, coordinates, originErasureSeq, incarnation: server.authorityStore.getCurrentIncarnation(),
    rows: (table) => hasTable(sourceDb, table) ? sourceDb.prepare(`SELECT * FROM ${identifier(table)}`).iterate() : [],
    teacher, student, owner: (role, id) => role === 'teacher' ? teacher(id) : role === 'student' ? student(id) : undefined,
    pref: (ns, scope, key, value, at) => pref.run(ns, scope, key, JSON.stringify(value), at),
    mapped: (table, n = 1) => { result(table).mapped += n; },
    archived: (table, n = 1) => { result(table).archived += n; },
    notice: (table, reason) => notices(table, reason, 1),
    skip: (table, reason, n = 1) => { result(table).omitted += n; notices(table, reason, n); },
    transcript: (ns, studentId, transcriptId, content, createdAt) => {
      let opaque = opaqueIds.get(studentId);
      if (!opaque) {
        opaque = engine.getPrincipalOpaqueId(ns, studentId) ?? server.handle.app.kernel.withSynchronousPersistence(
          () => engine.ensurePrincipalOpaqueId(ns, studentId).actorOpaqueId,
        );
        opaqueIds.set(studentId, opaque);
      }
      server.cognitiveStore.saveChatTranscript({ namespaceId: ns, learnerOpaqueId: opaque, transcriptId, originErasureSeq, content, createdAt });
    },
  };
  restoreConnections(ctx, source);
  restorePreferences(ctx);
  await restoreAttachments(ctx, target);
  restoreLectureEvents(ctx);
  restoreDeviceAndImportHistory(ctx);
  for (const row of ctx.rows('reports')) {
    const ns = student(row.student_id);
    const author = row.teacher_id ?? studentNs.get(row.student_id)?.teacherId;
    const report = ns && reportDetailSchema.safeParse({ id: row.id, studentId: publicStudentId(row.student_id),
      title: row.title, markdown: row.markdown, source: row.source, createdAt: row.created_at });
    if (!ns || teacher(author) !== ns || !report?.success) { ctx.skip('reports', 'owner or report unavailable'); continue; }
    ctx.transcript(ns, row.student_id, `learning-report:${row.id}`, { kind: 'learning-report-v1', state: 'published', author, report: report.data }, row.created_at);
    ctx.mapped('reports');
  }
  restoreLegacyAiHistory(ctx);
  for (const entry of totals) {
    if (entry.disposition !== 'will_inspect') entry.omitted = entry.count;
    if (entry.mapped + entry.archived + entry.omitted !== entry.count) throw new Error(`Asset count differs for ${entry.table}`);
  }
  const review = totals.flatMap(entry => entry.disposition === 'unsupported' || entry.disposition === 'deprecated'
    ? [{ table: entry.table, reason: entry.disposition, count: entry.count }]
    : Object.entries(entry.notices).map(([reason, count]) => ({ table: entry.table, reason, count })));
  const cognitiveDb = new Database(server.cognitiveStore.dbPath, { readonly: true, fileMustExist: true });
  try { return { preflight, tables: totals, review, principalScope: 'source-accounts', fingerprints: assetFingerprints(sourceDb, db, cognitiveDb, true) }; }
  finally { cognitiveDb.close(); }
}

function tableFingerprint(db, table, filter = '', params = []) {
  if (!db || !hasTable(db, table)) return null;
  const quoted = identifier(table);
  const order = db.prepare(`PRAGMA table_info(${quoted})`).all().filter(column => column.pk)
    .sort((a, b) => a.pk - b.pk).map(column => identifier(column.name)).join(', ') || 'rowid';
  const digest = crypto.createHash('sha256');
  let count = 0;
  for (const row of db.prepare(`SELECT * FROM ${quoted} ${filter} ORDER BY ${order}`).iterate(...params)) {
    digest.update(JSON.stringify(row)).update('\n');
    count += 1;
  }
  return { count, sha256: digest.digest('hex') };
}

function assetFingerprints(sourceDb, db, cognitiveDb, sourceAccountsOnly) {
  const connections = tableFingerprint(db, 'host_student_ai_connections');
  const attachments = tableFingerprint(db, 'host_attachments');
  const lectureEvents = tableFingerprint(db, 'host_lecture_events');
  const imports = tableFingerprint(db, 'host_content_imports');
  // A later submission may allocate a native evaluator identity. Only source accounts are migrated.
  const principals = sourceAccountsOnly
    ? tableFingerprint(db, 'principal_bindings', `WHERE EXISTS (SELECT 1 FROM host_students s
        WHERE s.namespace_id=principal_bindings.namespace_id AND s.student_id=principal_bindings.principal_id)
      OR EXISTS (SELECT 1 FROM host_accounts a
        WHERE a.namespace_id=principal_bindings.namespace_id AND a.account_id=principal_bindings.principal_id)`)
    : tableFingerprint(db, 'principal_bindings');
  const preferences = tableFingerprint(db, 'host_kv_prefs', 'WHERE pref_key IN (SELECT value FROM json_each(?))', [JSON.stringify(prefs)]);
  const cognitive = tableFingerprint(cognitiveDb, 'chat_session_transcripts',
    'WHERE EXISTS (SELECT 1 FROM json_each(?) WHERE substr(transcript_id, 1, length(value)) = value)', [JSON.stringify(contentPrefixes)]);
  return { connections, attachments, lectureEvents, imports, principals, preferences, cognitive,
    source: Object.fromEntries([...mappedAssets].map(table => [table, tableFingerprint(sourceDb, table)])) };
}

export function verifyLegacyAssets(sourceDb, db, target, previous) {
  const file = path.join(target, 'ownclass.cognitive.db');
  const currentPreflight = preflightLegacyAssets(sourceDb);
  let cognitive;
  try {
    cognitive = fs.existsSync(file) ? new Database(file, { readonly: true, fileMustExist: true }) : null;
    const integrityOk = cognitive?.pragma('integrity_check', { simple: true }) === 'ok';
    const fingerprints = assetFingerprints(sourceDb, db, cognitive, previous?.principalScope === 'source-accounts');
    const mismatches = Object.keys(fingerprints).filter(key => !isDeepStrictEqual(fingerprints[key], previous?.fingerprints?.[key]));
    if (!isDeepStrictEqual(currentPreflight, previous?.preflight)) mismatches.push('preflight');
    return { ...previous, currentPreflight, verification: { integrityOk, mismatches,
      complete: integrityOk && mismatches.length === 0 } };
  } catch (error) {
    if (!/^(?:SQLITE_|ERR_SQLITE_)/.test(error?.code ?? '')) throw error;
    return { ...previous, currentPreflight, verification: { integrityOk: false, mismatches: ['sqlite'], complete: false } };
  } finally { cognitive?.close(); }
}

export function makeLegacyUnitSourceReader(db, hasTableFn, fallbackQuestion) {
  const query = table => hasTableFn(db, table)
    ? db.prepare(`SELECT id, source_md, "order", deleted_at FROM ${table} WHERE teacher_id=? AND unit_id=? ORDER BY "order", id`)
    : undefined;
  const materials = query('materials');
  const groups = query('question_groups');

  return function buildUnitMarkdown(unit, questions) {
    const key = [unit.teacher_id, unit.id];
    const definitions = [
      ...[materials, groups].flatMap(statement => (statement?.all(...key) ?? [])
        .filter(row => unit.deleted_at || !row.deleted_at)
        .map(row => ({ id: row.id, source: row.source_md?.trim() }))),
      ...questions.map(row => ({
        ...row, source: row.source_md?.trim() ? withQuestionId(row.source_md.trim(), row.id) : fallbackQuestion(row),
      })),
    ];
    const header = ['---', 'kind: practice', `unit: ${JSON.stringify(unit.title || unit.id)}`,
      ...(unit.topic ? [`topic: ${JSON.stringify(unit.topic)}`] : []), '---'];
    const missing = definitions.find(block => !block.source);
    if (missing) throw new Error(`Legacy unit ${unit.id} is missing stored DSL for ${missing.id}`);
    return [header.join('\n'), ...definitions.map(block => block.source), ''].join('\n\n');
  };
}

export function restoreLegacyMemoSource({ owner, anchor: rawAnchor, attemptId, context: rawContext, papers }) {
  const anchorResult = memoAnchorSchema.safeParse(rawAnchor);
  const anchor = anchorResult.success ? anchorResult.data : MEMO_ANCHOR_NONE;
  const contextResult = learningContextSchema.nullable().safeParse(rawContext);
  const context = contextResult.success ? contextResult.data : null;
  const hadQuestionSource = anchor.kind === 'question' || anchor.kind === 'none'
    && (rawAnchor?.kind === 'question' || attemptId != null || context?.session != null);
  const unresolved = { runId: null, nodeId: null,
    anchor: anchor.kind === 'lecture' ? anchor : MEMO_ANCHOR_NONE,
    context: hadQuestionSource || context?.session ? null : context,
    ...(hadQuestionSource ? { sourceUnavailable: true } : {}) };
  if (anchor.kind !== 'question') return unresolved;
  const oldId = anchor.attemptId;
  const paper = papers.get(oldId);
  if (!paper || paper.owner !== owner || (attemptId != null && attemptId !== oldId)) return unresolved;
  const byQuestion = [...paper.bindings.values()].filter(binding => binding.questionId === anchor.questionId);
  const binding = byQuestion.length === 1 ? byQuestion[0] : undefined;
  if (!binding) return unresolved;
  if (context?.session && (context.session.attemptId !== oldId
    || paper.bindings.get(context.session.questionRevisionId) !== binding
    || (context.content.questionId !== null && context.content.questionId !== anchor.questionId))) return unresolved;
  if (!contextResult.success && rawContext != null) return unresolved;

  const mappedAttempt = runIdToUuid(paper.runId);
  return {
    runId: paper.runId,
    nodeId: binding.nodeId,
    anchor: memoAnchorSchema.parse({ ...anchor, attemptId: mappedAttempt }),
    context: context?.session ? learningContextSchema.parse({
      ...context,
      session: { ...context.session, attemptId: mappedAttempt,
        questionRevisionId: frozenQuestionRevision(paper.runId, binding.nodeId, binding.itemId, binding.itemVersion),
        questionNo: binding.questionNo, questionCount: paper.bindings.size },
    }) : context,
  };
}
