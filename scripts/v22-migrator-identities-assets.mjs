import { existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { computeLegacyOwnerKeyHash } from '../packages/authority-store/v22/storage.mjs';
import { linkEdge, save, transaction } from '../packages/ownclass-l1/assets.mjs';
import {
  CANONICAL_16_KV_PREF_KEYS,
  failMigration,
  mergePersonalDualPreferences,
  paginateByPk,
  parseUnitQuestionsSafe,
  readOnlyCopyFileVerified,
  rewriteMarkdownMediaRefs,
  sanitizePublicMarkdown,
  sha256Hex,
} from './v22-migrator-protocols.mjs';

function encodeLegacyPassword(salt, hashStr) {
  if (typeof hashStr !== 'string' || !hashStr.length) return null;
  return hashStr.startsWith('scrypt$') ? hashStr : `${salt ?? ''}:${hashStr}`;
}

function toSafeFileKey(prefix, rawName) {
  return sha256Hex(`${prefix}\0${rawName}`);
}

export function migrateIdentitiesAndKvPrefs(ctx) {
  const { mainRo, wsDb, tombstones, kvByKey, pageSize, recordMapped, recordTombstoned, recordQuarantined } = ctx;

  const personalNsSet = new Set(
    kvByKey
      .get('account_kind')
      .filter((r) => r.value === 'personal')
      .map((r) => r.namespaceId),
  );

  const accountsByNs = new Map();
  for (const acc of paginateByPk(mainRo, 'host_accounts', ['account_id'], pageSize)) {
    if (!accountsByNs.has(acc.namespace_id)) accountsByNs.set(acc.namespace_id, []);
    accountsByNs.get(acc.namespace_id).push(acc);
  }
  const studentsByNs = new Map();
  const allStudentsById = new Map();
  for (const stu of paginateByPk(mainRo, 'host_students', ['student_id'], pageSize)) {
    allStudentsById.set(`${stu.namespace_id}\0${stu.student_id}`, stu);
    if (!studentsByNs.has(stu.namespace_id)) studentsByNs.set(stu.namespace_id, []);
    studentsByNs.get(stu.namespace_id).push(stu);
  }
  const stuPasswords = new Map();
  for (const pw of paginateByPk(mainRo, 'host_student_passwords', ['student_id'], pageSize)) {
    stuPasswords.set(`${pw.namespace_id}\0${pw.student_id}`, pw);
  }

  const nsToSpaceId = new Map();
  const legacySubjectToPrincipal = new Map();
  const personalMerges = [];
  const kvLookup = (prefKey, ns, scope) =>
    kvByKey.get(prefKey).find((r) => r.namespaceId === ns && r.scopeId === scope);

  transaction(wsDb, () => {
    const insPrincipal = wsDb.prepare('INSERT OR REPLACE INTO principals(id, password) VALUES(?,?)');
    const insSpace = wsDb.prepare('INSERT OR REPLACE INTO spaces_v22(space_id, kind, owner_principal_id, title) VALUES(?,?,?,?)');
    const insMember = wsDb.prepare('INSERT OR REPLACE INTO memberships(id, space, role, credential) VALUES(?,?,?,?)');
    const insCred = wsDb.prepare(
      'INSERT OR REPLACE INTO principal_credentials(cred_id, principal_id, space_id, kind, secret_hash) VALUES(?,?,?,?,?)',
    );
    const insProfile = wsDb.prepare(
      `INSERT OR REPLACE INTO space_member_profiles(
        space_id, principal_id, display_name, local_login_name, archived, link_enabled, password_enabled, note, ai_policy_override
      ) VALUES(?,?,?,?,?,?,?,?,?)`,
    );
    const insTombIdx = wsDb.prepare('INSERT OR REPLACE INTO tombstone_key_index(ns, key_hash, principal_id) VALUES(?,?,?)');
    const insPrefs = wsDb.prepare(
      'INSERT OR REPLACE INTO principal_prefs_v22(principal_id, ink_profiles_json, registered_devices_json, ai_prompts_json, updated_at) VALUES(?,?,?,?,?)',
    );

    const bindTombstone = (legacyNs, targetSpace, legacyId, principalId) => {
      insTombIdx.run(legacyNs, computeLegacyOwnerKeyHash(legacyNs, legacyId), principalId);
      if (targetSpace !== legacyNs) {
        insTombIdx.run(targetSpace, computeLegacyOwnerKeyHash(targetSpace, legacyId), principalId);
      }
      for (const opq of tombstones.studentToOpaques.get(`${legacyNs}\0${legacyId}`) ?? []) {
        insTombIdx.run(legacyNs, computeLegacyOwnerKeyHash(legacyNs, opq), principalId);
        if (targetSpace !== legacyNs) {
          insTombIdx.run(targetSpace, computeLegacyOwnerKeyHash(targetSpace, opq), principalId);
        }
        legacySubjectToPrincipal.set(`${legacyNs}\0${opq}`, principalId);
      }
    };

    for (const pNs of personalNsSet) {
      const accs = accountsByNs.get(pNs) ?? [];
      const stus = studentsByNs.get(pNs) ?? [];
      if (accs.length !== 1 || stus.length !== 1) {
        failMigration(
          'PERSONAL_CARDINALITY_VIOLATION',
          `Personal namespace ${pNs} requires 1:1 account:student, got ${accs.length}:${stus.length}`,
        );
      }
      const acc = accs[0];
      const stu = stus[0];
      if (tombstones.isSubjectRecordTombstoned(pNs, acc.account_id, 0) || tombstones.isSubjectRecordTombstoned(pNs, stu.student_id, 0)) {
        recordTombstoned('ownclass.db', 'host_accounts', acc.account_id);
        recordTombstoned('ownclass.db', 'host_students', stu.student_id);
        continue;
      }
      const principalId = acc.account_id;
      const spaceId = `personal_${principalId}`;
      const pwDigest = encodeLegacyPassword(acc.password_salt, acc.password_hash);
      nsToSpaceId.set(pNs, spaceId);
      legacySubjectToPrincipal.set(`${pNs}\0${acc.account_id}`, principalId);
      legacySubjectToPrincipal.set(`${pNs}\0${stu.student_id}`, principalId);

      insPrincipal.run(principalId, pwDigest);
      insSpace.run(spaceId, 'personal', principalId, `${acc.display_name} 的个人书房`);
      insMember.run(principalId, spaceId, 'personal', pwDigest);
      if (pwDigest) insCred.run(`global:${principalId}`, principalId, null, 'global_password', pwDigest);
      insProfile.run(spaceId, principalId, acc.display_name, acc.username, 0, 1, 1, '', null);

      bindTombstone(pNs, spaceId, acc.account_id, principalId);
      bindTombstone(pNs, spaceId, stu.student_id, principalId);

      const mergedPrefs = mergePersonalDualPreferences({
        teacherInkVal: kvLookup('ink_profiles', pNs, acc.account_id)?.value,
        studentInkVal: kvLookup('student_ink_profiles', pNs, stu.student_id)?.value,
        teacherDevicesVal: kvLookup('registered_devices', pNs, acc.account_id)?.value,
        studentDevicesVal: kvLookup('registered_devices', pNs, stu.student_id)?.value,
        teacherPromptsVal: kvLookup('ai_prompts_slots', pNs, acc.account_id)?.value,
        studentPromptsVal: kvLookup('ai_prompts_slots', pNs, stu.student_id)?.value,
      });
      insPrefs.run(
        principalId,
        JSON.stringify(mergedPrefs.inkProfiles),
        JSON.stringify(mergedPrefs.registeredDevices),
        JSON.stringify(mergedPrefs.aiPrompts),
        acc.created_at,
      );
      personalMerges.push({
        legacyNamespace: pNs,
        principalId,
        mergedShadowStudentId: stu.student_id,
        spaceId,
        inkProfileCount: mergedPrefs.inkProfiles.length,
        deviceCount: mergedPrefs.registeredDevices.length,
        promptSlotCount: Object.keys(mergedPrefs.aiPrompts).length,
      });
      recordMapped('ownclass.db', 'host_accounts', acc.account_id, 'principals', principalId, 'PERSONAL_1_TO_1_MERGE');
      recordMapped('ownclass.db', 'host_students', stu.student_id, 'principals', principalId, 'PERSONAL_1_TO_1_MERGE');
    }

    const allClassNs = new Set([...accountsByNs.keys(), ...studentsByNs.keys()].filter((ns) => !personalNsSet.has(ns)));
    for (const ns of allClassNs) {
      const accs = accountsByNs.get(ns) ?? [];
      const stus = studentsByNs.get(ns) ?? [];
      nsToSpaceId.set(ns, ns);
      const ownerTeacher = accs.find((a) => a.role === 'teacher') ?? accs[0] ?? null;

      for (const acc of accs) {
        if (tombstones.isSubjectRecordTombstoned(ns, acc.account_id, 0)) {
          recordTombstoned('ownclass.db', 'host_accounts', acc.account_id);
          continue;
        }
        const pwDigest = encodeLegacyPassword(acc.password_salt, acc.password_hash);
        legacySubjectToPrincipal.set(`${ns}\0${acc.account_id}`, acc.account_id);
        insPrincipal.run(acc.account_id, pwDigest);
        if (acc === ownerTeacher) insSpace.run(ns, 'class', acc.account_id, `${acc.display_name} 的班级空间`);
        insMember.run(acc.account_id, ns, acc.role, pwDigest);
        if (pwDigest) {
          insCred.run(`global:${acc.account_id}`, acc.account_id, null, 'global_password', pwDigest);
          insCred.run(`space_pw:${ns}:${acc.account_id}`, acc.account_id, ns, 'space_password', pwDigest);
        }
        insProfile.run(ns, acc.account_id, acc.display_name, acc.username, 0, 1, 1, '', null);
        bindTombstone(ns, ns, acc.account_id, acc.account_id);

        const tInk = kvLookup('ink_profiles', ns, acc.account_id)?.value;
        const tDev = kvLookup('registered_devices', ns, acc.account_id)?.value;
        const tPrm = kvLookup('ai_prompts_slots', ns, acc.account_id)?.value;
        insPrefs.run(
          acc.account_id,
          JSON.stringify(Array.isArray(tInk?.profiles) ? tInk.profiles : []),
          JSON.stringify(Array.isArray(tDev) ? tDev : []),
          JSON.stringify(tPrm && typeof tPrm === 'object' ? tPrm : {}),
          acc.created_at,
        );
        recordMapped('ownclass.db', 'host_accounts', acc.account_id, 'principals', acc.account_id, 'CLASS_ACCOUNT');
      }
      if (!wsDb.prepare('SELECT 1 FROM spaces_v22 WHERE space_id=?').get(ns)) {
        insSpace.run(ns, 'class', null, `班级空间 ${ns}`);
      }

      for (const stu of stus) {
        if (tombstones.isSubjectRecordTombstoned(ns, stu.student_id, 0)) {
          recordTombstoned('ownclass.db', 'host_students', stu.student_id);
          continue;
        }
        const pid = stu.student_id;
        legacySubjectToPrincipal.set(`${ns}\0${stu.student_id}`, pid);
        const pwRow = stuPasswords.get(`${ns}\0${stu.student_id}`);
        const spacePwDigest = pwRow ? encodeLegacyPassword(pwRow.password_salt, pwRow.password_hash) : null;
        const metaKv = kvLookup('student_meta', ns, stu.student_id)?.value ?? {};
        const loginNameKv = kvLookup('login_name', ns, stu.student_id)?.value;
        const aiOverrideKv = kvLookup('ai_policy_override', ns, stu.student_id)?.value;
        const localLoginName =
          pwRow?.login_name ??
          (typeof loginNameKv === 'string' ? loginNameKv : null) ??
          (typeof metaKv?.loginName === 'string' ? metaKv.loginName : null);

        insPrincipal.run(pid, null);
        insMember.run(pid, ns, 'student', spacePwDigest);
        insCred.run(`space_tok:${ns}:${pid}`, pid, ns, 'space_token', stu.login_token_hash);
        if (spacePwDigest) {
          insCred.run(`space_pw:${ns}:${pid}`, pid, ns, 'space_password', spacePwDigest);
          recordMapped('ownclass.db', 'host_student_passwords', stu.student_id, 'principal_credentials', `space_pw:${ns}:${pid}`, 'SPACE_PASSWORD');
        }
        insProfile.run(
          ns,
          pid,
          stu.display_name,
          localLoginName,
          metaKv?.archived === true ? 1 : 0,
          metaKv?.linkEnabled === false ? 0 : 1,
          metaKv?.passwordEnabled === false ? 0 : 1,
          typeof metaKv?.note === 'string' ? metaKv.note : '',
          aiOverrideKv !== undefined ? JSON.stringify(aiOverrideKv) : null,
        );
        bindTombstone(ns, ns, stu.student_id, pid);

        const sInk = kvLookup('student_ink_profiles', ns, stu.student_id)?.value;
        const sDev = kvLookup('registered_devices', ns, stu.student_id)?.value;
        const sPrm = kvLookup('ai_prompts_slots', ns, stu.student_id)?.value;
        insPrefs.run(
          pid,
          JSON.stringify(Array.isArray(sInk) ? sInk : []),
          JSON.stringify(Array.isArray(sDev) ? sDev : []),
          JSON.stringify(sPrm && typeof sPrm === 'object' ? sPrm : {}),
          stu.created_at,
        );
        recordMapped('ownclass.db', 'host_students', stu.student_id, 'principals', pid, 'CLASS_STUDENT_UUID');
      }
    }

    for (const b of paginateByPk(mainRo, 'principal_bindings', ['namespace_id', 'actor_opaque_id'], pageSize)) {
      const mappedPid = b.principal_id ? legacySubjectToPrincipal.get(`${b.namespace_id}\0${b.principal_id}`) : null;
      if (mappedPid) {
        const targetSp = nsToSpaceId.get(b.namespace_id) ?? b.namespace_id;
        insTombIdx.run(b.namespace_id, computeLegacyOwnerKeyHash(b.namespace_id, b.actor_opaque_id), mappedPid);
        if (targetSp !== b.namespace_id) {
          insTombIdx.run(targetSp, computeLegacyOwnerKeyHash(targetSp, b.actor_opaque_id), mappedPid);
        }
        recordMapped('ownclass.db', 'principal_bindings', `${b.namespace_id}:${b.actor_opaque_id}`, 'tombstone_key_index', mappedPid, 'TOMBSTONE_KEY_HASH');
      } else {
        recordTombstoned('ownclass.db', 'principal_bindings', `${b.namespace_id}:${b.actor_opaque_id}`);
      }
    }

    for (const adm of paginateByPk(mainRo, 'host_admin_accounts', ['account_id'], pageSize)) {
      if (wsDb.prepare('SELECT 1 FROM principals WHERE id=?').get(adm.account_id)) {
        wsDb.prepare('INSERT OR IGNORE INTO admin_principals(principal_id) VALUES(?)').run(adm.account_id);
        recordMapped('ownclass.db', 'host_admin_accounts', adm.account_id, 'admin_principals', adm.account_id);
      }
    }
    for (const dis of paginateByPk(mainRo, 'host_disabled_accounts', ['account_id'], pageSize)) {
      if (wsDb.prepare('SELECT 1 FROM principals WHERE id=?').get(dis.account_id)) {
        wsDb.prepare('INSERT OR REPLACE INTO disabled_principals(principal_id, disabled_at) VALUES(?,?)').run(dis.account_id, dis.disabled_at);
        recordMapped('ownclass.db', 'host_disabled_accounts', dis.account_id, 'disabled_principals', dis.account_id);
      }
    }

    for (const tokRow of kvByKey.get('api_token')) {
      const pid = legacySubjectToPrincipal.get(`${tokRow.namespaceId}\0${tokRow.scopeId}`);
      const spaceId = nsToSpaceId.get(tokRow.namespaceId) ?? tokRow.namespaceId;
      const digest = tokRow.value?.mcpTokenHash ?? tokRow.value?.hash;
      if (pid && typeof digest === 'string' && digest.length > 0) {
        insCred.run(`mcp:${spaceId}:${pid}:${digest.slice(0, 12)}`, pid, spaceId, 'mcp_api_token', digest);
      }
    }

    for (const sysRow of kvByKey.get('settings')) {
      const settingKey =
        sysRow.prefKey === 'settings'
          ? `${sysRow.namespaceId}:${sysRow.scopeId}`
          : `${sysRow.namespaceId}:${sysRow.scopeId}:${sysRow.prefKey}`;
      wsDb
        .prepare('INSERT OR REPLACE INTO system_settings_v22(setting_key, value_json, updated_at) VALUES(?,?,?)')
        .run(settingKey, JSON.stringify(sysRow.value), sysRow.updatedAt);
    }

    const spaceSettingsAcc = new Map();
    const ensureSpAcc = (sp) => {
      if (!spaceSettingsAcc.has(sp)) spaceSettingsAcc.set(sp, { ai: null, pf: null, cp: null, cm: {} });
      return spaceSettingsAcc.get(sp);
    };
    for (const r of kvByKey.get('ai_settings')) ensureSpAcc(nsToSpaceId.get(r.namespaceId) ?? r.namespaceId).ai = JSON.stringify(r.value);
    for (const r of kvByKey.get('practice_feedback')) {
      const acc = ensureSpAcc(nsToSpaceId.get(r.namespaceId) ?? r.namespaceId);
      const prevParsed = acc.pf ? JSON.parse(acc.pf) : null;
      const prevIsPlain = prevParsed !== null && typeof prevParsed === 'object' && !Array.isArray(prevParsed);
      const curIsPlain = r.value !== null && typeof r.value === 'object' && !Array.isArray(r.value);
      let nextVal;
      if (curIsPlain) {
        nextVal = prevIsPlain ? { ...prevParsed, ...r.value } : r.value;
      } else if (r.value === null || r.value === undefined) {
        nextVal = prevIsPlain && Object.keys(prevParsed).length > 0 ? prevParsed : null;
      } else {
        nextVal = prevIsPlain && Object.keys(prevParsed).length > 0 ? { ...prevParsed, value: r.value } : r.value;
      }
      acc.pf = JSON.stringify(nextVal);
    }
    for (const r of kvByKey.get('capability_profile')) ensureSpAcc(nsToSpaceId.get(r.namespaceId) ?? r.namespaceId).cp = JSON.stringify(r.value);
    for (const r of kvByKey.get('course_meta')) ensureSpAcc(nsToSpaceId.get(r.namespaceId) ?? r.namespaceId).cm[r.scopeId] = r.value;
    for (const [spId, v] of spaceSettingsAcc.entries()) {
      wsDb
        .prepare('INSERT OR REPLACE INTO space_settings_v22(space_id, ai_settings_json, practice_feedback_json, capability_profile_json, course_meta_json) VALUES(?,?,?,?,?)')
        .run(spId, v.ai, v.pf, v.cp, JSON.stringify(v.cm));
    }

    for (const kvKey of CANONICAL_16_KV_PREF_KEYS) {
      for (const r of kvByKey.get(kvKey)) {
        recordMapped(
          'ownclass.db',
          'host_kv_prefs',
          `${r.namespaceId}:${r.scopeId}:${r.prefKey}`,
          'v22_kv_decomposed',
          `${nsToSpaceId.get(r.namespaceId) ?? r.namespaceId}:${r.prefKey}`,
          `KV_${kvKey.toUpperCase()}`,
        );
      }
    }

    for (const conn of paginateByPk(mainRo, 'host_student_ai_connections', ['id'], pageSize)) {
      const pid = legacySubjectToPrincipal.get(`${conn.namespace_id}\0${conn.student_id}`);
      const spaceId = nsToSpaceId.get(conn.namespace_id) ?? conn.namespace_id;
      if (!pid) {
        if (tombstones.isSubjectRecordTombstoned(conn.namespace_id, conn.student_id, 0)) {
          recordTombstoned('ownclass.db', 'host_student_ai_connections', conn.id);
        } else {
          recordQuarantined('ownclass.db', 'host_student_ai_connections', conn.id, 'ORPHAN_AI_CONNECTION_SUBJECT', conn);
        }
        continue;
      }
      if (conn.base_url === 'channel://mcp') {
        const legacyHex = /^sha256:([0-9a-f]{64})$/i.exec(conn.api_key_ciphertext)?.[1];
        const digest = conn.mcp_token_hash || legacyHex;
        if (digest) insCred.run(`mcp:${spaceId}:${pid}:${digest.slice(0, 12)}`, pid, spaceId, 'mcp_api_token', digest);
        recordMapped('ownclass.db', 'host_student_ai_connections', conn.id, 'principal_credentials', `mcp:${spaceId}:${pid}`, 'STUDENT_MCP_TOKEN');
      } else {
        wsDb
          .prepare('INSERT OR REPLACE INTO ai_connections_v22(conn_id,space_id,principal_id,label,base_url,model_name,api_key_ciphertext,updated_at) VALUES(?,?,?,?,?,?,?,?)')
          .run(conn.id, spaceId, pid, conn.label, conn.base_url, conn.model_name, conn.api_key_ciphertext, conn.updated_at);
        recordMapped('ownclass.db', 'host_student_ai_connections', conn.id, 'ai_connections_v22', conn.id, 'LLM_CONNECTION');
      }
    }
  });

  return { personalNsSet, allStudentsById, nsToSpaceId, legacySubjectToPrincipal, personalMerges };
}

export function migrateAssetsCoursesAndMemos(ctx, idState) {
  const { resolvedSource, workDir, dryRun, mainRo, wsDb, tombstones, kvByKey, pageSize, recordMapped, recordTombstoned, recordQuarantined, recordFile } = ctx;
  const { personalNsSet, allStudentsById, nsToSpaceId, legacySubjectToPrincipal } = idState;

  const mediaMap = new Map();
  mediaMap.__quarantinedMissing = new Set();
  const inferImageMime = (fname) => {
    const ext = extname(String(fname)).toLowerCase();
    if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
    if (ext === '.webp') return 'image/webp';
    if (ext === '.gif') return 'image/gif';
    if (ext === '.svg') return 'image/svg+xml';
    return 'image/png';
  };
  let mediaPublicCount = 0;
  let artifactsPrincipalCount = 0;
  let sharedLibraryCount = 0;

  const putPublicMedia = (spaceId, filename, srcBlobPath, visibilitySlot = 'public', entityId = null, mimeType = 'image/png', expectedSha = null) => {
    const copied = readOnlyCopyFileVerified(srcBlobPath, null, expectedSha, { returnBytes: false });
    const mediaKey = copied.sha256;
    if (!dryRun) {
      const dstFile = join(workDir, 'media_public', mediaKey);
      if (!existsSync(dstFile)) readOnlyCopyFileVerified(srcBlobPath, dstFile, mediaKey, { returnBytes: false });
    }
    mediaPublicCount += 1;
    const assetId = `${spaceId}:${filename}:${mediaKey.slice(0, 12)}`;
    wsDb
      .prepare('INSERT OR REPLACE INTO media_public_assets(asset_id,space_id,media_key,filename,mime_type,size_bytes,sha256,visibility_slot,entity_id) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(assetId, spaceId, mediaKey, filename, mimeType, copied.sizeBytes, copied.sha256, visibilitySlot, entityId);
    mediaMap.set(filename, mediaKey);
    recordFile(srcBlobPath, 'media_public', mediaKey, 'media_public_assets', assetId);
    return { assetId, mediaKey, sizeBytes: copied.sizeBytes, sha256: copied.sha256 };
  };

  const putPrincipalArtifact = (principalId, spaceId, logicalRef, srcBlobPath) => {
    const copied = readOnlyCopyFileVerified(srcBlobPath, null, null, { returnBytes: false });
    const fileKey = toSafeFileKey(`${spaceId}:${principalId}:${logicalRef}`, copied.sha256);
    if (!dryRun) {
      const dirP = join(workDir, 'artifacts_principal', principalId);
      mkdirSync(dirP, { recursive: true, mode: 0o700 });
      const dst = join(dirP, fileKey);
      if (!existsSync(dst)) readOnlyCopyFileVerified(srcBlobPath, dst, copied.sha256, { returnBytes: false });
    }
    artifactsPrincipalCount += 1;
    wsDb.prepare('INSERT OR REPLACE INTO private_files(key, id, space, content) VALUES(?,?,?,NULL)').run(fileKey, principalId, spaceId);
    recordFile(srcBlobPath, 'artifacts_principal', principalId + '/' + fileKey, 'private_files', fileKey);
    return { fileKey, sha256: copied.sha256 };
  };

  for (const mRow of paginateByPk(mainRo, 'host_media_namespaces', ['namespace_id', 'filename'], pageSize)) {
    const spId = nsToSpaceId.get(mRow.namespace_id) ?? mRow.namespace_id;
    const srcMediaFile = join(resolvedSource, 'blobs', 'media', mRow.filename);
    if (!existsSync(srcMediaFile)) {
      mediaMap.__quarantinedMissing.add(mRow.filename);
      recordQuarantined('ownclass.db', 'host_media_namespaces', [mRow.namespace_id, mRow.filename], 'MISSING_LEGACY_MEDIA_FILE_ON_DISK');
      continue;
    }
    const res = putPublicMedia(spId, mRow.filename, srcMediaFile, 'public', null, inferImageMime(mRow.filename));
    recordMapped('ownclass.db', 'host_media_namespaces', [mRow.namespace_id, mRow.filename], 'media_public_assets', res.assetId, 'PUBLIC_MEDIA');
  }

  const srcMediaDir = join(resolvedSource, 'blobs', 'media');
  if (existsSync(srcMediaDir)) {
    for (const fname of readdirSync(srcMediaDir).sort()) {
      const full = join(srcMediaDir, fname);
      if (!mediaMap.has(fname) && lstatSync(full).isFile()) putPublicMedia('shared_library', fname, full, 'public', null, inferImageMime(fname));
    }
  }

  const sharedSrcDir = join(resolvedSource, 'shared');
  if (existsSync(sharedSrcDir)) {
    wsDb.prepare("INSERT OR IGNORE INTO spaces_v22(space_id,kind,owner_principal_id,title) VALUES('shared_library','shared_library',NULL,'共享讲义题库')").run();
    const walkShared = (curDir, prefix = '') => {
      for (const entry of readdirSync(curDir, { withFileTypes: true })) {
        const full = join(curDir, entry.name);
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walkShared(full, rel);
        else if (entry.isFile() && /\.(?:md|txt)$/i.test(entry.name)) {
          const raw = readOnlyCopyFileVerified(full, null).bytes.toString('utf8');
          const entId = `shared_${sha256Hex(rel).slice(0, 16)}`;
          save(wsDb, 'shared_library', entId, {
            type: 'lecture',
            title: basename(entry.name, extname(entry.name)),
            stemMd: sanitizePublicMarkdown(raw, mediaMap),
            rawSharedMarkdown: rewriteMarkdownMediaRefs(raw, mediaMap),
          });
          sharedLibraryCount += 1;
        }
      }
    };
    walkShared(sharedSrcDir);
  }

  transaction(wsDb, () => {
    for (const fld of paginateByPk(mainRo, 'host_library_folders', ['id'], pageSize)) {
      const spId = nsToSpaceId.get(fld.namespace_id) ?? fld.namespace_id;
      const fid = `folder_${fld.id}`;
      save(wsDb, spId, fid, { type: 'course', title: sanitizePublicMarkdown(fld.name, mediaMap), stemMd: sanitizePublicMarkdown(fld.name, mediaMap) });
      recordMapped('ownclass.db', 'host_library_folders', fld.id, 'entities', `${spId}:${fid}`, 'LIBRARY_FOLDER');
    }

    for (const lec of paginateByPk(mainRo, 'host_library_lectures', ['id'], pageSize)) {
      const spId = nsToSpaceId.get(lec.namespace_id) ?? lec.namespace_id;
      save(
        wsDb,
        spId,
        lec.id,
        {
          type: 'lecture',
          title: sanitizePublicMarkdown(lec.title, mediaMap),
          stemMd: sanitizePublicMarkdown(lec.markdown, mediaMap),
          fullMarkdown: rewriteMarkdownMediaRefs(lec.markdown, mediaMap),
        },
        { lifecycle: lec.deleted_at ? 'deprecated' : 'active' },
      );
      recordMapped('ownclass.db', 'host_library_lectures', lec.id, 'entities', `${spId}:${lec.id}`, 'LIBRARY_LECTURE');
    }

    for (const unit of paginateByPk(mainRo, 'host_library_units', ['id'], pageSize)) {
      const spId = nsToSpaceId.get(unit.namespace_id) ?? unit.namespace_id;
      const lifecycle = unit.deleted_at ? 'deprecated' : 'active';
      const qList = parseUnitQuestionsSafe(unit.markdown, mediaMap);
      const manifestItems = [];
      for (const [idx, qEntry] of qList.entries()) {
        const qEntityId = `q_${unit.id}_${qEntry.questionId}`;
        save(wsDb, spId, qEntityId, qEntry.questionObj, { lifecycle });
        manifestItems.push({ id: `item_${qEntry.questionId}`, entityId: qEntityId, order: idx + 1 });
      }
      save(
        wsDb,
        spId,
        unit.id,
        {
          type: 'lecture',
          title: sanitizePublicMarkdown(unit.title, mediaMap),
          stemMd: sanitizePublicMarkdown(unit.markdown, mediaMap),
          fullUnitMarkdown: rewriteMarkdownMediaRefs(unit.markdown, mediaMap),
          ...(manifestItems.length > 0 ? { manifest: { items: manifestItems } } : {}),
        },
        { lifecycle },
      );
      recordMapped('ownclass.db', 'host_library_units', unit.id, 'entities', `${spId}:${unit.id}`, 'LIBRARY_UNIT');
    }

    for (const comp of paginateByPk(mainRo, 'host_library_unit_companions', ['namespace_id', 'unit_id'], pageSize)) {
      const spId = nsToSpaceId.get(comp.namespace_id) ?? comp.namespace_id;
      if (
        comp.lecture_id &&
        wsDb.prepare('SELECT 1 FROM entities WHERE space_id=? AND id=?').get(spId, comp.lecture_id) &&
        wsDb.prepare('SELECT 1 FROM entities WHERE space_id=? AND id=?').get(spId, comp.unit_id)
      ) {
        wsDb.prepare('INSERT OR IGNORE INTO knowledge_edges(space_id,src,dst,kind) VALUES(?,?,?,?)').run(spId, comp.lecture_id, comp.unit_id, 'Explains');
        recordMapped('ownclass.db', 'host_library_unit_companions', `${comp.namespace_id}:${comp.unit_id}`, 'knowledge_edges', `${spId}:${comp.lecture_id}->${comp.unit_id}:Explains`, 'EXPLAINS_EDGE');
      } else {
        recordQuarantined('ownclass.db', 'host_library_unit_companions', `${comp.namespace_id}:${comp.unit_id}`, 'ORPHAN_COMPANION_EDGE', comp);
      }
    }

    for (const lu of paginateByPk(mainRo, 'host_content_lesson_units', ['namespace_id', 'lecture_id', 'unit_id'], pageSize)) {
      const spId = nsToSpaceId.get(lu.namespace_id) ?? lu.namespace_id;
      if (
        wsDb.prepare('SELECT 1 FROM entities WHERE space_id=? AND id=?').get(spId, lu.lecture_id) &&
        wsDb.prepare('SELECT 1 FROM entities WHERE space_id=? AND id=?').get(spId, lu.unit_id)
      ) {
        wsDb.prepare('INSERT OR IGNORE INTO knowledge_edges(space_id,src,dst,kind) VALUES(?,?,?,?)').run(spId, lu.lecture_id, lu.unit_id, 'Explains');
        recordMapped('ownclass.db', 'host_content_lesson_units', `${lu.namespace_id}:${lu.lecture_id}:${lu.unit_id}`, 'knowledge_edges', `${spId}:${lu.lecture_id}->${lu.unit_id}`, 'EXPLAINS_EDGE');
      }
    }

    for (const sup of paginateByPk(mainRo, 'host_content_lesson_supersessions', ['id'], pageSize)) {
      const spId = nsToSpaceId.get(sup.namespace_id) ?? sup.namespace_id;
      if (sup.new_unit_id && wsDb.prepare('SELECT 1 FROM entities WHERE space_id=? AND id=?').get(spId, sup.old_unit_id)) {
        wsDb.prepare("UPDATE entities SET lifecycle='deprecated', superseded_by=? WHERE space_id=? AND id=?").run(sup.new_unit_id, spId, sup.old_unit_id);
        if (wsDb.prepare('SELECT 1 FROM entities WHERE space_id=? AND id=?').get(spId, sup.new_unit_id)) {
          wsDb.prepare('INSERT OR IGNORE INTO knowledge_edges(space_id,src,dst,kind) VALUES(?,?,?,?)').run(spId, sup.new_unit_id, sup.old_unit_id, 'Derives');
        }
      }
      recordMapped('ownclass.db', 'host_content_lesson_supersessions', sup.id, 'entities', `${spId}:${sup.old_unit_id}`, 'SUPERSESSION_DERIVES');
    }

    for (const att of paginateByPk(mainRo, 'host_attachments', ['id'], pageSize)) {
      if (att.deleted_at) {
        recordTombstoned('ownclass.db', 'host_attachments', att.id);
        continue;
      }
      const spId = nsToSpaceId.get(att.namespace_id) ?? att.namespace_id;
      const srcAttPath = join(resolvedSource, 'blobs', 'attachments', att.storage_rel_path);
      const entId = `att_${att.id}`;
      if (personalNsSet.has(att.namespace_id)) {
        const ownerRow = wsDb.prepare('SELECT owner_principal_id FROM spaces_v22 WHERE space_id=?').get(spId);
        if (ownerRow?.owner_principal_id) {
          const pArt = putPrincipalArtifact(ownerRow.owner_principal_id, spId, `attachment:${att.id}`, srcAttPath);
          save(wsDb, spId, entId, { type: 'memo', title: sanitizePublicMarkdown(att.filename, mediaMap), stemMd: sanitizePublicMarkdown(att.filename, mediaMap) });
          recordMapped('ownclass.db', 'host_attachments', att.id, 'private_files', pArt.fileKey, 'PERSONAL_ATTACHMENT');
        }
      } else {
        const visSlot = att.visibility === 'students' ? 'public' : 'restricted';
        const pubRes = putPublicMedia(spId, att.filename, srcAttPath, visSlot, entId, att.mime_type, att.sha256 ?? null);
        const doc =
          visSlot === 'public'
            ? { type: 'lecture', title: sanitizePublicMarkdown(att.filename, mediaMap), stemMd: `${sanitizePublicMarkdown(att.filename, mediaMap)}\n\n![${att.filename}](media_public/${pubRes.mediaKey})` }
            : { type: 'lecture', title: sanitizePublicMarkdown(att.filename, mediaMap), stemMd: '教师内部教学资料', teacherAttachmentMediaKey: pubRes.mediaKey };
        save(wsDb, spId, entId, doc);
        recordMapped('ownclass.db', 'host_attachments', att.id, 'media_public_assets', pubRes.assetId, 'CLASS_ATTACHMENT');
      }
    }

    const parentsByCourse = new Map(kvByKey.get('course_item_parents').map((r) => [`${r.namespaceId}\0${r.scopeId}`, r.value ?? {}]));
    const publishByItem = new Map(kvByKey.get('course_item_publish_at').map((r) => [`${r.namespaceId}\0${r.scopeId}`, r.value]));
    const courseMetaByCourse = new Map(kvByKey.get('course_meta').map((r) => [`${r.namespaceId}\0${r.scopeId}`, r.value]));
    const allCourses = new Map();
    for (const crs of paginateByPk(mainRo, 'host_courses', ['course_id'], pageSize)) allCourses.set(`${crs.namespace_id}\0${crs.course_id}`, crs);

    const itemsByCourse = new Map();
    for (const ci of paginateByPk(mainRo, 'host_course_items', ['id'], pageSize)) {
      const ck = `${ci.namespace_id}\0${ci.course_id}`;
      if (!allCourses.has(ck)) failMigration('BROKEN_CORE_FOREIGN_KEY', `host_course_items ${ci.id} -> missing course ${ci.course_id}`);
      if (!itemsByCourse.has(ck)) itemsByCourse.set(ck, []);
      itemsByCourse.get(ck).push(ci);
      recordMapped('ownclass.db', 'host_course_items', ci.id, 'entity_components', `${ci.course_id}:manifest:${ci.id}`, 'COURSE_MANIFEST_ITEM');
    }

    for (const cm of paginateByPk(mainRo, 'host_course_members', ['namespace_id', 'course_id', 'student_id'], pageSize)) {
      const ck = `${cm.namespace_id}\0${cm.course_id}`;
      if (!allCourses.has(ck)) failMigration('BROKEN_CORE_FOREIGN_KEY', `host_course_members -> missing course ${cm.course_id}`);
      if (tombstones.isSubjectRecordTombstoned(cm.namespace_id, cm.student_id, 0)) {
        recordTombstoned('ownclass.db', 'host_course_members', `${cm.namespace_id}:${cm.course_id}:${cm.student_id}`);
        continue;
      }
      if (!allStudentsById.has(`${cm.namespace_id}\0${cm.student_id}`)) {
        failMigration('BROKEN_CORE_FOREIGN_KEY', `host_course_members -> missing student ${cm.student_id}`);
      }
      recordMapped('ownclass.db', 'host_course_members', `${cm.namespace_id}:${cm.course_id}:${cm.student_id}`, 'memberships', `${cm.student_id}:${cm.namespace_id}`, 'COURSE_MEMBER');
    }

    for (const [ck, crs] of allCourses.entries()) {
      const spId = nsToSpaceId.get(crs.namespace_id) ?? crs.namespace_id;
      const lifecycle = courseMetaByCourse.get(ck)?.archivedAt ? 'deprecated' : 'active';
      const rawItems = itemsByCourse.get(ck) ?? [];
      const itemIdSet = new Set(rawItems.map((x) => x.id));
      const pMap = parentsByCourse.get(ck) ?? {};
      const manifestItems = rawItems.map((ci) => {
        const rawParent = pMap[ci.id] ?? null;
        const parentId = rawParent && itemIdSet.has(rawParent) && rawParent !== ci.id ? rawParent : null;
        const pubIso = publishByItem.get(`${crs.namespace_id}\0${ci.id}`) ?? null;
        const publishAtMs = typeof pubIso === 'string' && Number.isFinite(Date.parse(pubIso)) ? Date.parse(pubIso) : null;
        const mappedEntityId =
          ci.item_type === 'attachment' ? `att_${ci.ref_id}` : ci.item_type === 'chapter' || ci.item_type === 'section' ? null : ci.ref_id;
        const existsEnt =
          mappedEntityId && wsDb.prepare('SELECT 1 FROM entities WHERE space_id=? AND id=?').get(spId, mappedEntityId) ? mappedEntityId : null;
        return {
          id: ci.id,
          title: sanitizePublicMarkdown(ci.title, mediaMap),
          itemType: ci.item_type,
          entityId: existsEnt,
          parentId,
          order: ci.sort_order,
          visible: ci.visible === 1,
          publishAtMs,
        };
      });
      save(wsDb, spId, crs.course_id, { type: 'course', title: sanitizePublicMarkdown(crs.title, mediaMap), stemMd: sanitizePublicMarkdown(crs.description || crs.title, mediaMap), manifest: { items: manifestItems } }, { lifecycle });
      recordMapped('ownclass.db', 'host_courses', crs.course_id, 'entities', `${spId}:${crs.course_id}`, 'COURSE_MANIFEST_TREE');
    }

    const memoSharesByKey = new Map();
    for (const sh of paginateByPk(mainRo, 'host_memo_shares', ['namespace_id', 'owner_principal_id', 'memo_id'], pageSize)) {
      memoSharesByKey.set(`${sh.namespace_id}\0${sh.owner_principal_id}\0${sh.memo_id}`, sh);
    }

    for (const memo of paginateByPk(mainRo, 'host_memos', ['memo_id'], pageSize)) {
      if (tombstones.isMemoTombstoned(memo)) {
        recordTombstoned('ownclass.db', 'host_memos', memo.memo_id);
        continue;
      }
      const ownerPid = legacySubjectToPrincipal.get(`${memo.namespace_id}\0${memo.owner_principal_id}`);
      if (!ownerPid) {
        recordQuarantined('ownclass.db', 'host_memos', memo.memo_id, 'ORPHAN_MEMO_OWNER', memo);
        continue;
      }
      const personalSpace = `personal_${ownerPid}`;
      if (!wsDb.prepare('SELECT 1 FROM spaces_v22 WHERE space_id=?').get(personalSpace)) {
        wsDb.prepare('INSERT INTO spaces_v22(space_id,kind,owner_principal_id,title) VALUES(?,?,?,?)').run(personalSpace, 'personal', ownerPid, `${ownerPid} 的个人书房`);
        wsDb.prepare('INSERT OR IGNORE INTO memberships(id,space,role,credential) VALUES(?,?,?,NULL)').run(ownerPid, personalSpace, 'personal');
      }
      const parsedTagsRaw = JSON.parse(memo.tags_json || '[]');
      const structuredMemoMedia =
        parsedTagsRaw && typeof parsedTagsRaw === 'object' && !Array.isArray(parsedTagsRaw) && parsedTagsRaw.memoMedia
          ? parsedTagsRaw.memoMedia
          : null;
      const structuredMediaFile =
        structuredMemoMedia &&
        /^[0-9a-f]{64}$/i.test(String(structuredMemoMedia.sha256 ?? '')) &&
        /^[a-z0-9]{1,12}$/i.test(String(structuredMemoMedia.format ?? ''))
          ? `${String(structuredMemoMedia.sha256).toLowerCase()}.${String(structuredMemoMedia.format).toLowerCase()}`
          : null;
      const memoMediaRefs = [
        ...new Set([
          ...[...String(memo.content).matchAll(/blobs\/memos\/([A-Za-z0-9._-]+)/g)].map((m) => m[1]),
          ...(structuredMediaFile ? [structuredMediaFile] : []),
        ]),
      ];
      const srcMemosDir = join(resolvedSource, 'blobs', 'memos');
      const memoArtifactKeys = [];
      for (const mFile of memoMediaRefs) {
        const art = putPrincipalArtifact(ownerPid, personalSpace, `memo:${memo.memo_id}:${mFile}`, join(srcMemosDir, mFile));
        memoArtifactKeys.push(art.fileKey);
      }

      const memoEntId = `memo_${memo.memo_id}`;
      save(wsDb, personalSpace, memoEntId, {
        type: 'memo',
        title: `随手记 ${memo.memo_id}`,
        stemMd: sanitizePublicMarkdown(memo.content, mediaMap),
        tags: Array.isArray(parsedTagsRaw) ? parsedTagsRaw : (Array.isArray(parsedTagsRaw?.tags) ? parsedTagsRaw.tags : []),
        memoMeta: Array.isArray(parsedTagsRaw) ? null : parsedTagsRaw,
        memoArtifactKeys,
        anchoredRunId: memo.run_id ?? null,
        anchoredNodeId: memo.node_id ?? null,
      });
      recordMapped('ownclass.db', 'host_memos', memo.memo_id, 'entities', `${personalSpace}:${memoEntId}`, 'PERSONAL_MEMO');

      const share = memoSharesByKey.get(`${memo.namespace_id}\0${memo.owner_principal_id}\0${memo.memo_id}`);
      if (share) {
        const classSp = nsToSpaceId.get(memo.namespace_id) ?? memo.namespace_id;
        const sharedEntId = `shared_memo_${memo.memo_id}`;
        for (const mFile of memoMediaRefs) putPublicMedia(classSp, `shared_${mFile}`, join(srcMemosDir, mFile), 'public', sharedEntId, 'application/octet-stream');
        save(wsDb, classSp, sharedEntId, { type: 'memo', title: '班级分享脱敏随手记', stemMd: sanitizePublicMarkdown(memo.content, mediaMap) });
        if (memo.node_id && wsDb.prepare('SELECT 1 FROM entities WHERE space_id=? AND id=?').get(classSp, memo.node_id)) {
          linkEdge(wsDb, classSp, sharedEntId, memo.node_id, 'Anchors');
        }
        recordMapped('ownclass.db', 'host_memo_shares', `${share.namespace_id}:${share.owner_principal_id}:${share.memo_id}`, 'entities', `${classSp}:${sharedEntId}`, 'DESENSITIZED_SHARED_MEMO');
      }
    }
  });

  return {
    mediaMap,
    putPublicMedia,
    putPrincipalArtifact,
    getPoolCounts: () => ({ mediaPublicCount, artifactsPrincipalCount, sharedLibraryCount }),
  };
}
