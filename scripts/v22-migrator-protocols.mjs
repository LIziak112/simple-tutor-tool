import { createHash } from 'node:crypto';
import { closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { parseDocument, studentStemMd } from '@tutor/md-dsl';
import { computeLegacyOwnerKeyHash } from '../packages/authority-store/v22/storage.mjs';

export const CANONICAL_16_KV_PREF_KEYS = Object.freeze([
  'course_item_parents',
  'course_item_publish_at',
  'course_meta',
  'student_meta',
  'login_name',
  'api_token',
  'ai_settings',
  'ai_policy_override',
  'practice_feedback',
  'capability_profile',
  'account_kind',
  'settings',
  'ink_profiles',
  'student_ink_profiles',
  'registered_devices',
  'ai_prompts_slots',
]);

const CANONICAL_16_KV_SET = new Set(CANONICAL_16_KV_PREF_KEYS);
export const LEGACY_V2_COMPAT_KV_MAP = Object.freeze({
  student_self_review_enabled: 'practice_feedback',
  practice_feedback_policy: 'practice_feedback',
  personal_student_id: 'settings',
});

export function failMigration(code, detail = '') {
  const msg = detail ? `${code}: ${detail}` : code;
  throw Object.assign(new Error(msg), { code, detail });
}

export const sha256Hex = (input) => createHash('sha256').update(input).digest('hex');

export function canonicalizeJcs(value) {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) failMigration('INVALID_JCS_NUMBER');
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalizeJcs(item)).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJcs(value[k])}`).join(',')}}`;
  }
  failMigration('INVALID_JCS_TYPE', typeof value);
}

export function computeCanonicalJcsDigest(value) {
  return `sha256:jcs-v1:${sha256Hex(canonicalizeJcs(value))}`;
}

/**
 * True PK-cursor streaming iterator over a read-only SQLite table (supports WITHOUT ROWID tables).
 */
export function* paginateByPk(roDb, tableName, pkCols, pageSize = 256) {
  const quotedTable = `"${tableName.replaceAll('"', '""')}"`;
  const hasRow = roDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tableName);
  if (!hasRow) return;
  const quotedCols = pkCols.map((c) => `"${c.replaceAll('"', '""')}"`);
  const orderClause = quotedCols.map((c) => `${c} ASC`).join(', ');
  const firstSql = `SELECT * FROM ${quotedTable} ORDER BY ${orderClause} LIMIT ?`;
  const nextWhere =
    quotedCols.length === 1
      ? `${quotedCols[0]} > ?`
      : `(${quotedCols.join(', ')}) > (${quotedCols.map(() => '?').join(', ')})`;
  const nextSql = `SELECT * FROM ${quotedTable} WHERE ${nextWhere} ORDER BY ${orderClause} LIMIT ?`;
  const firstStmt = roDb.prepare(firstSql);
  const nextStmt = roDb.prepare(nextSql);

  let page = firstStmt.all(pageSize);
  while (page.length > 0) {
    for (const row of page) yield row;
    if (page.length < pageSize) break;
    const last = page[page.length - 1];
    const cursorArgs = pkCols.map((c) => last[c]);
    page = nextStmt.all(...cursorArgs, pageSize);
  }
}

const STREAM_COPY_SLAB = Buffer.allocUnsafe(64 * 1024);

export function readOnlyCopyFileVerified(srcAssetFile, dstAssetFile, expectedSha256 = null, { returnBytes = true } = {}) {
  const resolvedSrc = resolve(srcAssetFile);
  if (!existsSync(resolvedSrc)) {
    failMigration('MISSING_SOURCE_BLOB', resolvedSrc);
  }
  const st = lstatSync(resolvedSrc);
  if (!st.isFile() || st.isSymbolicLink()) {
    failMigration('INVALID_SOURCE_BLOB', resolvedSrc);
  }
  const fd = openSync(resolvedSrc, constants.O_RDONLY | constants.O_NOFOLLOW);
  const hasher = createHash('sha256');
  let sizeBytes = 0;
  let chunks = returnBytes ? [] : null;
  try {
    while (true) {
      const n = readSync(fd, STREAM_COPY_SLAB, 0, STREAM_COPY_SLAB.length, null);
      if (n <= 0) break;
      const slice = STREAM_COPY_SLAB.subarray(0, n);
      hasher.update(slice);
      sizeBytes += n;
      if (chunks) chunks.push(Buffer.from(slice));
    }
  } finally {
    closeSync(fd);
  }
  const actualSha = hasher.digest('hex');
  if (expectedSha256 && actualSha.toLowerCase() !== expectedSha256.toLowerCase()) {
    failMigration('BLOB_CHECKSUM_MISMATCH', `${resolvedSrc} expected ${expectedSha256}, got ${actualSha}`);
  }
  const bytes = chunks ? Buffer.concat(chunks, sizeBytes) : null;
  if (dstAssetFile) {
    mkdirSync(dirname(dstAssetFile), { recursive: true, mode: 0o700 });
    if (bytes) {
      writeFileSync(dstAssetFile, bytes, { mode: 0o600 });
    } else {
      copyFileSync(resolvedSrc, dstAssetFile);
    }
  }
  return { bytes, sha256: actualSha, sizeBytes };
}

export function collectTombstoneFilter(authRo, mainRo, pageSize = 256) {
  const erasedRuns = new Set();
  const erasedSubjectSeq = new Map();
  const erasedOwnerHashSeq = new Map();
  const deletedMemoIds = new Set();
  const deletedMemoClientHashes = new Set();

  for (const r of paginateByPk(authRo, 'erasure_ledger', ['erasure_seq'], pageSize)) {
    if (r.scope_kind === 'run' && r.run_id) {
      erasedRuns.add(`${r.namespace_id}\0${r.run_id}`);
    } else if (r.scope_kind === 'subject' && r.learner_opaque_id) {
      const k = `${r.namespace_id}\0${r.learner_opaque_id}`;
      const seq = Number(r.erased_through_seq ?? 0);
      erasedSubjectSeq.set(k, Math.max(erasedSubjectSeq.get(k) ?? -1, seq));
      const ownerHash = computeLegacyOwnerKeyHash(r.namespace_id, r.learner_opaque_id);
      erasedOwnerHashSeq.set(ownerHash, Math.max(erasedOwnerHashSeq.get(ownerHash) ?? -1, seq));
    }
  }

  for (const r of paginateByPk(authRo, 'erased_subject_owners', ['namespace_id', 'learner_opaque_id'], pageSize)) {
    const k = `${r.namespace_id}\0${r.learner_opaque_id}`;
    const seq = erasedSubjectSeq.get(k) ?? Number.MAX_SAFE_INTEGER;
    erasedOwnerHashSeq.set(r.owner_key_hash, Math.max(erasedOwnerHashSeq.get(r.owner_key_hash) ?? -1, seq));
  }

  for (const db of [authRo, mainRo]) {
    const hasMemoKeys = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_memo_client_keys'").get();
    if (!hasMemoKeys) continue;
    const cols = new Set(db.prepare('PRAGMA table_info(host_memo_client_keys)').all().map((c) => c.name));
    const pk = cols.has('client_id_hash') ? ['client_id_hash'] : ['namespace_id', 'owner_account_id', 'client_memo_key'];
    for (const r of paginateByPk(db, 'host_memo_client_keys', pk, pageSize)) {
      if (r.state === 'deleted' || r.state === 'erased') {
        if (r.memo_id) deletedMemoIds.add(r.memo_id);
        if (r.client_id_hash) deletedMemoClientHashes.add(r.client_id_hash);
      }
    }
  }

  const opaqueToStudent = new Map();
  const studentToOpaques = new Map();
  for (const b of paginateByPk(mainRo, 'principal_bindings', ['namespace_id', 'actor_opaque_id'], pageSize)) {
    if (!b.principal_id) continue;
    opaqueToStudent.set(`${b.namespace_id}\0${b.actor_opaque_id}`, b.principal_id);
    const sk = `${b.namespace_id}\0${b.principal_id}`;
    if (!studentToOpaques.has(sk)) studentToOpaques.set(sk, new Set());
    studentToOpaques.get(sk).add(b.actor_opaque_id);
  }

  function maxErasedSeqForSubject(ns, idOrOpaque) {
    let maxSeq = erasedSubjectSeq.get(`${ns}\0${idOrOpaque}`) ?? -1;
    const h = computeLegacyOwnerKeyHash(ns, idOrOpaque);
    maxSeq = Math.max(maxSeq, erasedOwnerHashSeq.get(h) ?? -1);
    const mappedStudent = opaqueToStudent.get(`${ns}\0${idOrOpaque}`);
    if (mappedStudent) {
      maxSeq = Math.max(maxSeq, erasedSubjectSeq.get(`${ns}\0${mappedStudent}`) ?? -1);
      maxSeq = Math.max(maxSeq, erasedOwnerHashSeq.get(computeLegacyOwnerKeyHash(ns, mappedStudent)) ?? -1);
    }
    for (const opq of studentToOpaques.get(`${ns}\0${idOrOpaque}`) ?? []) {
      maxSeq = Math.max(maxSeq, erasedSubjectSeq.get(`${ns}\0${opq}`) ?? -1);
      maxSeq = Math.max(maxSeq, erasedOwnerHashSeq.get(computeLegacyOwnerKeyHash(ns, opq)) ?? -1);
    }
    return maxSeq;
  }

  const runOriginSeq = new Map();
  for (const db of [authRo, mainRo]) {
    const tbl = db === authRo ? 'run_erasure_origins' : 'host_run_origins';
    for (const r of paginateByPk(db, tbl, ['namespace_id', 'run_id'], pageSize)) {
      runOriginSeq.set(`${r.namespace_id}\0${r.run_id}`, {
        learnerOpaqueId: r.learner_opaque_id,
        originErasureSeq: Number(r.origin_erasure_seq ?? 0),
      });
    }
  }

  return {
    erasedRuns,
    deletedMemoIds,
    deletedMemoClientHashes,
    opaqueToStudent,
    studentToOpaques,
    maxErasedSeqForSubject,
    isRunTombstoned(ns, runId, learnerId = null, learnerOpaqueId = null) {
      if (erasedRuns.has(`${ns}\0${runId}`)) return true;
      const origin = runOriginSeq.get(`${ns}\0${runId}`);
      const originSeq = origin?.originErasureSeq ?? 0;
      const candidates = [origin?.learnerOpaqueId, learnerId, learnerOpaqueId].filter(Boolean);
      for (const c of candidates) {
        const erasedThrough = maxErasedSeqForSubject(ns, c);
        if (erasedThrough >= 0 && originSeq <= erasedThrough) return true;
      }
      return false;
    },
    isMemoTombstoned(memoRow) {
      if (deletedMemoIds.has(memoRow.memo_id)) return true;
      const erasedThrough = maxErasedSeqForSubject(memoRow.namespace_id, memoRow.owner_principal_id);
      const originSeq = Number(memoRow.origin_erasure_seq ?? 0);
      return erasedThrough >= 0 && originSeq <= erasedThrough;
    },
    isSubjectRecordTombstoned(ns, subjectOrOpaqueId, originErasureSeq = 0) {
      const erasedThrough = maxErasedSeqForSubject(ns, subjectOrOpaqueId);
      return erasedThrough >= 0 && Number(originErasureSeq ?? 0) <= erasedThrough;
    },
  };
}

export function validateAndGroupKvPrefs(mainRo, pageSize = 256) {
  const byKey = new Map(CANONICAL_16_KV_PREF_KEYS.map((k) => [k, []]));
  for (const row of paginateByPk(mainRo, 'host_kv_prefs', ['namespace_id', 'scope_id', 'pref_key'], pageSize)) {
    const mappedCanonicalKey = CANONICAL_16_KV_SET.has(row.pref_key)
      ? row.pref_key
      : LEGACY_V2_COMPAT_KV_MAP[row.pref_key] ?? null;
    if (!mappedCanonicalKey) {
      failMigration('UNKNOWN_KV_PREF_KEY', `${row.namespace_id}/${row.scope_id}/${row.pref_key}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(row.value_json);
    } catch {
      failMigration('CORRUPT_KV_PREF_JSON', `${row.namespace_id}/${row.scope_id}/${row.pref_key}`);
    }
    let normalizedVal = parsed;
    if (row.pref_key === 'student_self_review_enabled') {
      normalizedVal = { studentSelfReviewEnabled: Boolean(parsed) };
    } else if (row.pref_key === 'practice_feedback_policy') {
      normalizedVal = { practiceFeedbackPolicy: parsed ?? null };
    }
    byKey.get(mappedCanonicalKey).push({
      namespaceId: row.namespace_id,
      scopeId: row.scope_id,
      prefKey: row.pref_key,
      canonicalKey: mappedCanonicalKey,
      value: normalizedVal,
      updatedAt: row.updated_at,
    });
  }
  return byKey;
}

export function mergePersonalDualPreferences({
  teacherInkVal,
  studentInkVal,
  teacherDevicesVal,
  studentDevicesVal,
  teacherPromptsVal,
  studentPromptsVal,
}) {
  const tProfiles = Array.isArray(teacherInkVal?.profiles) ? teacherInkVal.profiles : [];
  const sProfiles = Array.isArray(studentInkVal) ? studentInkVal : [];
  const inkById = new Map();
  for (const item of [...tProfiles, ...sProfiles]) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id ?? JSON.stringify(item));
    const prev = inkById.get(id);
    if (!prev) {
      inkById.set(id, item);
    } else {
      const prevRev = Number(prev.revision ?? 0);
      const curRev = Number(item.revision ?? 0);
      const prevTs = String(prev.updatedAt ?? '');
      const curTs = String(item.updatedAt ?? '');
      if (curRev > prevRev || (curRev === prevRev && curTs >= prevTs)) {
        inkById.set(id, item);
      }
    }
  }

  const tDevs = Array.isArray(teacherDevicesVal) ? teacherDevicesVal : [];
  const sDevs = Array.isArray(studentDevicesVal) ? studentDevicesVal : [];
  const devById = new Map();
  for (const dev of [...tDevs, ...sDevs]) {
    if (!dev || typeof dev !== 'object') continue;
    const id = String(dev.deviceId ?? dev.id ?? JSON.stringify(dev));
    const prev = devById.get(id);
    if (!prev || String(dev.lastSeenAt ?? dev.updatedAt ?? '') >= String(prev.lastSeenAt ?? prev.updatedAt ?? '')) {
      devById.set(id, dev);
    }
  }

  const tPrompts = teacherPromptsVal && typeof teacherPromptsVal === 'object' && !Array.isArray(teacherPromptsVal) ? teacherPromptsVal : {};
  const sPrompts = studentPromptsVal && typeof studentPromptsVal === 'object' && !Array.isArray(studentPromptsVal) ? studentPromptsVal : {};
  const mergedPrompts = { ...tPrompts };
  for (const [slotKey, entry] of Object.entries(sPrompts)) {
    const prev = mergedPrompts[slotKey];
    if (!prev || String(entry?.updatedAt ?? '') >= String(prev?.updatedAt ?? '')) {
      mergedPrompts[slotKey] = entry;
    }
  }

  return {
    inkProfiles: [...inkById.values()],
    registeredDevices: [...devById.values()],
    aiPrompts: mergedPrompts,
  };
}

export function sanitizePublicMarkdown(rawMd, mediaMap) {
  let md = typeof rawMd === 'string' ? rawMd : '';
  md = rewriteMarkdownMediaRefs(md, mediaMap);
  md = md.replace(/:::[\s\u00a0]*(?:answer|analysis|explain|rubric|hint|solution)\b[\s\S]*?:::/gi, '');
  md = md.replace(/^(\s*(?:[-*+]|\d+\.)\s+)\[[xX]\]/gm, '$1[ ]');
  md = md.replace(/\[\[[^\]]*\]\]/g, '[   ]');
  md = md.replace(/&(?:lbrack|#91|#x5b);&(?:lbrack|#91|#x5b);[\s\S]*?&(?:rbrack|#93|#x5d);&(?:rbrack|#93|#x5d);/gi, '[   ]');
  md = md.replace(/artifacts_principal\//gi, 'redacted_private_ref/');
  return md.trim() || '(无公开正文)';
}

export function rewriteMarkdownMediaRefs(rawText, mediaMap) {
  if (typeof rawText !== 'string' || !rawText.includes('blobs/media/')) return rawText;
  return rawText.replace(/(?:\.\.?\/|\/)*blobs\/media\/([A-Za-z0-9._-]+\.(?:png|jpe?g|webp|gif))/gi, (full, filename) => {
    const mappedSha = mediaMap?.get(filename);
    if (mappedSha) return `media_public/${mappedSha}`;
    if (mediaMap?.__quarantinedMissing?.has(filename)) {
      return `media_public/quarantined_missing_${filename}`;
    }
    failMigration('MISSING_SOURCE_MEDIA', filename);
  });
}

export function buildQuestionEntityFromDslOrPayload(rawQuestion, mediaMap) {
  const rewritten = JSON.parse(
    JSON.stringify(rawQuestion, (_k, v) => (typeof v === 'string' ? rewriteMarkdownMediaRefs(v, mediaMap) : v)),
  );
  const type = typeof rewritten.type === 'string' ? rewritten.type : 'memo';
  let cleanStem = '';
  try {
    cleanStem = studentStemMd(rewritten);
  } catch {
    cleanStem = rewritten.stemMd ?? '';
  }
  cleanStem = sanitizePublicMarkdown(cleanStem, mediaMap);
  return {
    type,
    ...(typeof rewritten.title === 'string' ? { title: sanitizePublicMarkdown(rewritten.title, mediaMap) } : {}),
    stemMd: cleanStem,
    ...(Array.isArray(rewritten.options)
      ? {
          options: rewritten.options.map((o) => ({
            text: sanitizePublicMarkdown(typeof o === 'string' ? o : String(o?.text ?? ''), mediaMap),
          })),
        }
      : {}),
    ...(Array.isArray(rewritten.prompts)
      ? {
          prompts: rewritten.prompts.map((p) => ({
            text: sanitizePublicMarkdown(typeof p === 'string' ? p : String(p?.text ?? ''), mediaMap),
          })),
        }
      : {}),
    ...(Array.isArray(rewritten.items)
      ? {
          items: rewritten.items.map((it) => ({
            text: sanitizePublicMarkdown(typeof it === 'string' ? it : String(it?.text ?? ''), mediaMap),
          })),
        }
      : {}),
    ...(Number.isInteger(rewritten.blankCount) && rewritten.blankCount > 0 ? { blankCount: rewritten.blankCount } : {}),
    ...(rewritten.answers !== undefined ? { answers: rewritten.answers } : {}),
    ...(rewritten.hints !== undefined ? { hints: rewritten.hints } : {}),
    ...(rewritten.explainMd !== undefined ? { analysisMd: rewritten.explainMd } : {}),
  };
}

export function parseUnitQuestionsSafe(markdown, mediaMap) {
  try {
    const parsed = parseDocument(markdown);
    return parsed.units.flatMap((u) =>
      u.questions.map((q) => ({
        unitDslId: u.id,
        questionId: q.id,
        questionObj: buildQuestionEntityFromDslOrPayload(q, mediaMap),
      })),
    );
  } catch {
    return [];
  }
}

/**
 * Protocol ⑤: Replicates `apps/server/src/learning-question-origin.ts` without legacy runtime imports.
 */
export function resolveRunQuestionOrigin({
  namespaceId,
  runId,
  spec,
  node,
  contentItem,
  hlaRow,
  assignmentOriginsBySpecNode,
  wrongSourcesBySpecNode,
  assignmentUnitsByAssignment,
}) {
  const pubPayload = contentItem?.publicPayload;
  if (!pubPayload || typeof pubPayload !== 'object' || typeof pubPayload.id !== 'string') {
    failMigration('UNRESOLVED_QUESTION_ORIGIN', `${runId}/${node.nodeId}: missing publicPayload`);
  }
  const actualDigest = computeCanonicalJcsDigest(pubPayload);

  if (hlaRow?.source_type === 'wrong') {
    const fw = wrongSourcesBySpecNode.get(`${namespaceId}\0${spec.specId}\0${node.nodeId}`);
    if (!fw || fw.public_digest !== actualDigest) {
      failMigration('UNRESOLVED_QUESTION_ORIGIN', `${runId}/${node.nodeId}: wrong_practice digest mismatch`);
    }
    return {
      parentUnitId: fw.unit_id ?? null,
      questionId: pubPayload.id,
      parentEntityId: fw.unit_id ? `q_${fw.unit_id}_${pubPayload.id}` : `q_${fw.question_key}`,
      questionKey: fw.question_key,
      sourceRevision: fw.source_revision,
    };
  }

  let source = assignmentOriginsBySpecNode.get(`${namespaceId}\0${spec.specId}\0${spec.version}\0${node.nodeId}`);
  if (!source && hlaRow?.source_type === 'assignment' && hlaRow.assignment_id) {
    const units = assignmentUnitsByAssignment.get(`${namespaceId}\0${hlaRow.assignment_id}`) ?? [];
    const revSlugMatch = /_(?:blind|instant|instant_h2)_(\d+_\d+_\d+)$/.exec(spec.specId);
    const revFromSpecId = revSlugMatch?.[1]?.replaceAll('_', '.');
    for (const u of units) {
      const parsed = parseDocument(u.markdown);
      const assignmentRev = u.assignment_spec_version ?? revFromSpecId ?? spec.version;
      for (const du of parsed.units) {
        for (const q of du.questions) {
          const candidates = [
            `an_${sha256Hex(`${hlaRow.assignment_id}:${assignmentRev}:${u.sort_order}:${q.id}`)}`,
            `an_${sha256Hex(`${hlaRow.assignment_id}:${spec.version}:${u.sort_order}:${q.id}`)}`,
            `an_${sha256Hex(`${spec.specId}:${u.sort_order}:${q.id}`)}`,
          ];
          if (candidates.includes(node.nodeId) && q.id === pubPayload.id) {
            source = {
              unit_id: u.unit_id,
              unit_title: u.title,
              question_id: q.id,
              source_revision: sha256Hex(u.markdown),
              public_digest: actualDigest,
            };
            break;
          }
        }
      }
    }
  }

  if (hlaRow?.source_type === 'assignment') {
    if (!source || source.question_id !== pubPayload.id || source.public_digest !== actualDigest) {
      failMigration('UNRESOLVED_QUESTION_ORIGIN', `${runId}/${node.nodeId}: assignment origin unverified`);
    }
    return {
      parentUnitId: source.unit_id,
      questionId: source.question_id,
      parentEntityId: `q_${source.unit_id}_${source.question_id}`,
      questionKey: `source_${sha256Hex(JSON.stringify([namespaceId, 'unit', source.unit_id, source.question_id]))}`,
      sourceRevision: source.source_revision,
    };
  }

  const unitId = source?.unit_id ?? hlaRow?.unit_id ?? null;
  if (!unitId && !spec.specId) {
    failMigration('UNRESOLVED_QUESTION_ORIGIN', `${runId}/${node.nodeId}`);
  }
  return {
    parentUnitId: unitId,
    questionId: pubPayload.id,
    parentEntityId: unitId ? `q_${unitId}_${pubPayload.id}` : `q_${spec.specId}_${pubPayload.id}`,
    questionKey: unitId
      ? `source_${sha256Hex(JSON.stringify([namespaceId, 'unit', unitId, pubPayload.id]))}`
      : `source_${sha256Hex(JSON.stringify([namespaceId, 'spec', spec.specId, node.nodeId]))}`,
    sourceRevision: source?.source_revision ?? `${spec.specId}@${spec.version}`,
  };
}

/**
 * Protocol ⑦: 4-way bijective partition of `chat_session_transcripts`.
 */
export function classifyChatTranscript(transcriptId, parsedContent) {
  if (typeof transcriptId !== 'string' || !transcriptId.length) {
    failMigration('INVALID_TRANSCRIPT_ID');
  }
  if (transcriptId.startsWith('learning-report:')) {
    return 'learning_report';
  }
  if (transcriptId.startsWith('attempt_review_')) {
    return 'attempt_review';
  }
  const purpose =
    parsedContent?.purpose ??
    parsedContent?.task?.purpose ??
    parsedContent?.meta?.purpose ??
    parsedContent?.channel ??
    null;
  if (transcriptId.startsWith('ai_task_') && purpose === 'rubric_opinion') {
    return 'teacher_rubric_proposal';
  }
  return 'student_companion';
}
