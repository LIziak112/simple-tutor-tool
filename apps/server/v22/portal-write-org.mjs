import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { deprecateEntity, transaction } from '../../../packages/ownclass-l1/assets.mjs';
import {
  buildActorProfile,
  loadSpaceEntities,
  normalizeLoginName,
  readSpaceMeta,
  resolveIsoTimestamp,
  safeJsonParse,
  writeSpaceMeta,
} from './portal-readonly-util.mjs';

const sha256Hex = (val) => createHash('sha256').update(String(val), 'utf8').digest('hex');
const randomPassword = (len = 12) => randomBytes(18).toString('base64url').slice(0, len);
const randomLinkToken = () => randomBytes(24).toString('base64url');
const randomApiToken = () => randomBytes(32).toString('base64url');

function err(status, error, message) {
  return { ok: false, status, error, message };
}

export function createOrgWriteHandler({ db, sessions, hash, verify, uuidMapper }) {
  const { toContractUuid, fromContractUuid } = uuidMapper;
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  function toTeacherContractInfo(actorId, role = 'teacher') {
    const isAdmin = Boolean(get('SELECT 1 FROM admin_principals WHERE principal_id=?', actorId));
    const prof = get('SELECT local_login_name, display_name FROM space_member_profiles WHERE principal_id=? LIMIT 1', actorId);
    const loginName = normalizeLoginName(prof?.local_login_name || prof?.display_name || actorId, actorId);
    return {
      id: toContractUuid(actorId),
      loginName,
      isAdmin,
      canManageInstanceBackup: isAdmin,
      accountKind: role === 'personal' ? 'personal' : 'class',
      createdAt: new Date().toISOString(),
    };
  }

  function toStudentContractMe(actorId, role = 'student') {
    const prof = get('SELECT display_name, local_login_name, link_enabled, password_enabled FROM space_member_profiles WHERE principal_id=? LIMIT 1', actorId);
    const loginName = normalizeLoginName(prof?.local_login_name || prof?.display_name || actorId, actorId);
    return {
      id: toContractUuid(actorId),
      displayName: String(prof?.display_name || loginName),
      loginName,
      linkEnabled: prof ? prof.link_enabled === 1 : true,
      passwordEnabled: prof ? prof.password_enabled !== 0 : true,
      accountKind: role === 'personal' ? 'personal' : 'class',
    };
  }

  function teacherLoginExists(loginName, excludePrincipalId = null) {
    const clean = String(loginName || '').trim();
    if (!clean) return false;
    const hit = get(
      `SELECT p.id
       FROM principals p
       JOIN memberships m ON m.id = p.id
       LEFT JOIN space_member_profiles mp ON mp.principal_id = p.id
       WHERE m.role IN ('teacher','personal')
         AND (p.id = ? OR mp.local_login_name = ?)
         AND (? IS NULL OR p.id != ?)
       LIMIT 1`,
      clean,
      clean,
      excludePrincipalId,
      excludePrincipalId,
    );
    return Boolean(hit);
  }

  function buildStudentSummary(spaceId, principalId) {
    const row = get(
      `SELECT mp.principal_id AS id, mp.display_name AS displayName, mp.local_login_name AS localLoginName,
              mp.archived, mp.link_enabled AS linkEnabled, mp.password_enabled AS passwordEnabled, mp.note,
              m.credential
       FROM space_member_profiles mp
       JOIN memberships m ON m.id = mp.principal_id AND m.space = mp.space_id
       WHERE mp.space_id = ? AND mp.principal_id = ? AND m.role = 'student'`,
      spaceId,
      principalId,
    );
    if (!row) return null;
    const meta = readSpaceMeta(db, spaceId);
    const storedLink = meta?.studentLinks?.[principalId] ?? null;
    const createdAt = meta?.studentCreatedAt?.[principalId] ?? '2026-01-01T00:00:00.000Z';
    const hasPw = Boolean(
      row.credential ||
        get("SELECT 1 FROM principal_credentials WHERE principal_id=? AND space_id=? AND kind='space_password'", principalId, spaceId),
    );
    return {
      id: toContractUuid(row.id),
      displayName: String(row.displayName || row.localLoginName || row.id).trim() || row.id,
      loginName: String(row.localLoginName || row.displayName || row.id).trim() || row.id,
      linkEnabled: row.linkEnabled === 1,
      passwordEnabled: row.passwordEnabled !== 0,
      hasPassword: hasPw,
      linkToken: typeof storedLink === 'string' && storedLink.length > 0 ? storedLink : null,
      note: row.note && String(row.note).trim() ? String(row.note) : null,
      archived: row.archived === 1,
      createdAt: resolveIsoTimestamp(createdAt),
    };
  }

  function buildAdminTeacherSummary(principalId) {
    const exists = get("SELECT 1 FROM memberships WHERE id=? AND role IN ('teacher','personal') LIMIT 1", principalId);
    if (!exists) return null;
    const disabledRow = get('SELECT disabled_at FROM disabled_principals WHERE principal_id=?', principalId);
    const isAdmin = Boolean(get('SELECT 1 FROM admin_principals WHERE principal_id=?', principalId));
    const hasClassRole = Boolean(get("SELECT 1 FROM memberships WHERE id=? AND role='teacher' LIMIT 1", principalId));
    const prof = get('SELECT display_name, local_login_name FROM space_member_profiles WHERE principal_id=? ORDER BY archived ASC LIMIT 1', principalId);
    const loginName = normalizeLoginName(prof?.local_login_name || prof?.display_name || principalId, principalId);
    const spaces = all("SELECT space FROM memberships WHERE id=? AND role IN ('teacher','personal')", principalId).map((s) => s.space);
    const studentCount = spaces.reduce(
      (sum, sp) => sum + (get("SELECT COUNT(*) AS c FROM memberships WHERE space=? AND role='student'", sp)?.c ?? 0),
      0,
    );
    return {
      id: toContractUuid(principalId),
      loginName,
      isAdmin,
      accountKind: hasClassRole ? 'class' : 'personal',
      disabledAt: disabledRow?.disabled_at ? resolveIsoTimestamp(disabledRow.disabled_at) : null,
      createdAt: '2026-01-01T00:00:00.000Z',
      studentCount,
    };
  }

  async function handlePublicMutateOp(op, params = {}, res, transportInfo) {
    if (!op.startsWith('public.')) return null;
    const loginName = String(params?.loginName ?? '').trim();
    const password = String(params?.password ?? '');
    if (!loginName || loginName.length < 2 || password.length < 6) {
      return err(400, 'VALIDATION_ERROR', '登录名或密码不符合要求');
    }

    if (op === 'public.setupTeacher') {
      const hasTeacher = Boolean(get("SELECT 1 FROM memberships WHERE role IN ('teacher','personal') LIMIT 1"));
      if (hasTeacher) return err(409, 'ALREADY_INITIALIZED', '系统已完成初始化');
      const pid = randomUUID();
      const spaceId = `space_${pid.replaceAll('-', '').slice(0, 16)}`;
      const digest = await hash(password);
      transaction(db, () => {
        run('INSERT INTO principals VALUES(?,?)', pid, digest);
        run('INSERT INTO spaces_v22 VALUES(?,?,?,?)', spaceId, 'class', pid, `${loginName} 的班级空间`);
        run('INSERT INTO memberships VALUES(?,?,?,?)', pid, spaceId, 'teacher', digest);
        run('INSERT OR REPLACE INTO principal_credentials VALUES(?,?,?,?,?)', `global:${pid}`, pid, null, 'global_password', digest);
        run('INSERT OR REPLACE INTO principal_credentials VALUES(?,?,?,?,?)', `space_pw:${spaceId}:${pid}`, pid, spaceId, 'space_password', digest);
        run('INSERT OR REPLACE INTO space_member_profiles VALUES(?,?,?,?,0,1,1,?,NULL)', spaceId, pid, loginName, loginName, '');
        run('INSERT OR IGNORE INTO admin_principals VALUES(?)', pid);
      });
      const sid = sessions.issueSession({ actor: { id: pid, space: spaceId, role: 'teacher' }, tls: transportInfo.tls });
      res.setHeader('Set-Cookie', `${transportInfo.name}=${sid}${transportInfo.attrs}; Max-Age=3600`);
      return { ok: true, data: toTeacherContractInfo(pid, 'teacher') };
    }

    if (op === 'public.registerTeacher') {
      const settingsRow = get("SELECT value_json FROM system_settings_v22 WHERE setting_key='settings'");
      const settings = safeJsonParse(settingsRow?.value_json, {});
      if (!settings?.allowRegistration) return err(403, 'REGISTRATION_CLOSED', '当前未开放教师自助注册');
      if (teacherLoginExists(loginName)) return err(409, 'TEACHER_LOGIN_EXISTS', '该登录名已被使用');
      const pid = randomUUID();
      const spaceId = `space_${pid.replaceAll('-', '').slice(0, 16)}`;
      const digest = await hash(password);
      transaction(db, () => {
        run('INSERT INTO principals VALUES(?,?)', pid, digest);
        run('INSERT INTO spaces_v22 VALUES(?,?,?,?)', spaceId, 'class', pid, `${loginName} 的班级空间`);
        run('INSERT INTO memberships VALUES(?,?,?,?)', pid, spaceId, 'teacher', digest);
        run('INSERT OR REPLACE INTO principal_credentials VALUES(?,?,?,?,?)', `global:${pid}`, pid, null, 'global_password', digest);
        run('INSERT OR REPLACE INTO principal_credentials VALUES(?,?,?,?,?)', `space_pw:${spaceId}:${pid}`, pid, spaceId, 'space_password', digest);
        run('INSERT OR REPLACE INTO space_member_profiles VALUES(?,?,?,?,0,1,1,?,NULL)', spaceId, pid, loginName, loginName, '');
      });
      const sid = sessions.issueSession({ actor: { id: pid, space: spaceId, role: 'teacher' }, tls: transportInfo.tls });
      res.setHeader('Set-Cookie', `${transportInfo.name}=${sid}${transportInfo.attrs}; Max-Age=3600`);
      return { ok: true, data: toTeacherContractInfo(pid, 'teacher') };
    }

    if (op === 'public.registerPersonal') {
      const settingsRow = get("SELECT value_json FROM system_settings_v22 WHERE setting_key='settings'");
      const settings = safeJsonParse(settingsRow?.value_json, {});
      const expectedCode = typeof settings?.personalInviteCode === 'string' ? settings.personalInviteCode.trim() : '';
      const providedCode = String(params?.inviteCode ?? '').trim();
      if (!expectedCode || providedCode !== expectedCode) {
        return err(403, 'INVALID_INVITE_CODE', '个人注册邀请码无效或未开启');
      }
      if (teacherLoginExists(loginName)) return err(409, 'TEACHER_LOGIN_EXISTS', '该登录名已被使用');
      const pid = randomUUID();
      const spaceId = `personal_${pid}`;
      const digest = await hash(password);
      transaction(db, () => {
        run('INSERT INTO principals VALUES(?,?)', pid, digest);
        run('INSERT INTO spaces_v22 VALUES(?,?,?,?)', spaceId, 'personal', pid, `${loginName} 的个人书房`);
        run('INSERT INTO memberships VALUES(?,?,?,?)', pid, spaceId, 'personal', digest);
        run('INSERT OR REPLACE INTO principal_credentials VALUES(?,?,?,?,?)', `global:${pid}`, pid, null, 'global_password', digest);
        run('INSERT OR REPLACE INTO space_member_profiles VALUES(?,?,?,?,0,1,1,?,NULL)', spaceId, pid, loginName, loginName, '');
      });
      const sid = sessions.issueSession({ actor: { id: pid, space: spaceId, role: 'personal' }, tls: transportInfo.tls });
      res.setHeader('Set-Cookie', `${transportInfo.name}=${sid}${transportInfo.attrs}; Max-Age=3600`);
      return {
        ok: true,
        data: {
          teacher: toTeacherContractInfo(pid, 'personal'),
          student: toStudentContractMe(pid, 'personal'),
        },
      };
    }
    return null;
  }

  async function handleOrgMutateOp(actor, op, params = {}) {
    const isAdmin = Boolean(get('SELECT 1 FROM admin_principals WHERE principal_id=?', actor.id));
    const isPrivileged = actor.role === 'teacher' || actor.role === 'personal';

    if (op.startsWith('admin.')) {
      if (!isAdmin) return err(403, 'ADMIN_ONLY', '仅管理员可执行此操作');
      if (op === 'admin.createTeacher') {
        const loginName = String(params?.loginName ?? '').trim();
        if (!loginName || loginName.length < 2) return err(400, 'VALIDATION_ERROR', '登录名不合法');
        if (teacherLoginExists(loginName)) return err(409, 'TEACHER_LOGIN_EXISTS', '该教师登录名已存在');
        const rawPw = typeof params?.password === 'string' && params.password.length >= 6 ? params.password : null;
        const finalPw = rawPw ?? randomPassword(12);
        const digest = await hash(finalPw);
        const pid = randomUUID();
        const spaceId = `space_${pid.replaceAll('-', '').slice(0, 16)}`;
        transaction(db, () => {
          run('INSERT INTO principals VALUES(?,?)', pid, digest);
          run('INSERT INTO spaces_v22 VALUES(?,?,?,?)', spaceId, 'class', pid, `${loginName} 的班级空间`);
          run('INSERT INTO memberships VALUES(?,?,?,?)', pid, spaceId, 'teacher', digest);
          run('INSERT OR REPLACE INTO principal_credentials VALUES(?,?,?,?,?)', `global:${pid}`, pid, null, 'global_password', digest);
          run('INSERT OR REPLACE INTO principal_credentials VALUES(?,?,?,?,?)', `space_pw:${spaceId}:${pid}`, pid, spaceId, 'space_password', digest);
          run('INSERT OR REPLACE INTO space_member_profiles VALUES(?,?,?,?,0,1,1,?,NULL)', spaceId, pid, loginName, loginName, '');
        });
        return {
          ok: true,
          data: {
            teacher: buildAdminTeacherSummary(pid),
            initialPassword: rawPw ? null : finalPw,
          },
        };
      }

      if (op === 'admin.updateTeacher') {
        const pid = fromContractUuid(params?.id);
        const summaryBefore = buildAdminTeacherSummary(pid);
        if (!summaryBefore) return err(404, 'TEACHER_NOT_FOUND', '目标教师不存在');
        const req = params?.request ?? {};
        if (req.loginName !== undefined) {
          const nextLogin = String(req.loginName).trim();
          if (teacherLoginExists(nextLogin, pid)) return err(409, 'TEACHER_LOGIN_EXISTS', '该教师登录名已存在');
          run('UPDATE space_member_profiles SET local_login_name=?, display_name=? WHERE principal_id=?', nextLogin, nextLogin, pid);
        }
        if (req.isAdmin === false && summaryBefore.isAdmin) {
          const activeAdmins = get(
            `SELECT COUNT(*) AS c FROM admin_principals ap
             WHERE NOT EXISTS (SELECT 1 FROM disabled_principals dp WHERE dp.principal_id = ap.principal_id)`,
          )?.c ?? 0;
          if (activeAdmins <= 1 && !summaryBefore.disabledAt) {
            return err(409, 'LAST_ADMIN', '不能撤销最后一位活跃管理员');
          }
          run('DELETE FROM admin_principals WHERE principal_id=?', pid);
        } else if (req.isAdmin === true) {
          run('INSERT OR IGNORE INTO admin_principals VALUES(?)', pid);
        }
        return { ok: true, data: buildAdminTeacherSummary(pid) };
      }

      if (op === 'admin.disableTeacher') {
        const pid = fromContractUuid(params?.id);
        const summaryBefore = buildAdminTeacherSummary(pid);
        if (!summaryBefore) return err(404, 'TEACHER_NOT_FOUND', '目标教师不存在');
        if (summaryBefore.isAdmin && !summaryBefore.disabledAt) {
          const activeAdmins = get(
            `SELECT COUNT(*) AS c FROM admin_principals ap
             WHERE NOT EXISTS (SELECT 1 FROM disabled_principals dp WHERE dp.principal_id = ap.principal_id)`,
          )?.c ?? 0;
          if (activeAdmins <= 1) return err(409, 'LAST_ADMIN', '不能停用最后一位活跃管理员');
        }
        run('INSERT OR REPLACE INTO disabled_principals VALUES(?,?)', pid, new Date().toISOString());
        run('DELETE FROM sessions_v22 WHERE principal_id=?', pid);
        return { ok: true, data: buildAdminTeacherSummary(pid) };
      }

      if (op === 'admin.enableTeacher') {
        const pid = fromContractUuid(params?.id);
        if (!buildAdminTeacherSummary(pid)) return err(404, 'TEACHER_NOT_FOUND', '目标教师不存在');
        run('DELETE FROM disabled_principals WHERE principal_id=?', pid);
        return { ok: true, data: buildAdminTeacherSummary(pid) };
      }

      if (op === 'admin.resetTeacherPassword') {
        const pid = fromContractUuid(params?.id);
        if (!buildAdminTeacherSummary(pid)) return err(404, 'TEACHER_NOT_FOUND', '目标教师不存在');
        const rawPw = typeof params?.request?.password === 'string' && params.request.password.length >= 6 ? params.request.password : randomPassword(12);
        const digest = await hash(rawPw);
        transaction(db, () => {
          run('UPDATE principals SET password=? WHERE id=?', digest, pid);
          run("UPDATE memberships SET credential=? WHERE id=? AND role IN ('teacher','personal')", digest, pid);
          run('INSERT OR REPLACE INTO principal_credentials VALUES(?,?,?,?,?)', `global:${pid}`, pid, null, 'global_password', digest);
          for (const m of all("SELECT space FROM memberships WHERE id=? AND role='teacher'", pid)) {
            run('INSERT OR REPLACE INTO principal_credentials VALUES(?,?,?,?,?)', `space_pw:${m.space}:${pid}`, pid, m.space, 'space_password', digest);
          }
          run('DELETE FROM sessions_v22 WHERE principal_id=? AND principal_id!=?', pid, actor.id);
        });
        return { ok: true, data: { password: rawPw } };
      }

      if (op === 'admin.updateSettings') {
        const row = get("SELECT value_json FROM system_settings_v22 WHERE setting_key='settings'");
        const prev = safeJsonParse(row?.value_json, {});
        const next = {
          allowRegistration: params?.allowRegistration !== undefined ? Boolean(params.allowRegistration) : Boolean(prev?.allowRegistration),
          personalInviteCode:
            params?.personalInviteCode !== undefined
              ? (typeof params.personalInviteCode === 'string' && params.personalInviteCode.trim() ? params.personalInviteCode.trim() : null)
              : (typeof prev?.personalInviteCode === 'string' && prev.personalInviteCode.trim() ? prev.personalInviteCode.trim() : null),
        };
        const updatedAt = new Date().toISOString();
        run("INSERT OR REPLACE INTO system_settings_v22(setting_key, value_json, updated_at) VALUES('settings', ?, ?)", JSON.stringify(next), updatedAt);
        return { ok: true, data: { ...next, updatedAt } };
      }

      if (op === 'admin.deleteSharedFile') {
        const fname = String(params?.filename ?? '').trim();
        const shared = loadSpaceEntities(db, 'shared_library');
        const hit = shared.find((e) => (e.restrictedSlot?.filename || e.publicSlot?.filename || `${e.title}.md`) === fname);
        if (!hit) return err(404, 'SHARED_FILE_NOT_FOUND', '共享文件不存在');
        deprecateEntity(db, 'shared_library', hit.id);
        return { ok: true, data: null };
      }
      return null;
    }

    if (op.startsWith('common.')) {
      const prefRow = get('SELECT * FROM principal_prefs_v22 WHERE principal_id=?', actor.id);
      const devices = safeJsonParse(prefRow?.registered_devices_json, []);
      const saveDevices = (nextDevices) => {
        const now = new Date().toISOString();
        run(
          `INSERT INTO principal_prefs_v22(principal_id, ink_profiles_json, registered_devices_json, ai_prompts_json, updated_at)
           VALUES(?,?,?,?,?)
           ON CONFLICT(principal_id) DO UPDATE SET registered_devices_json=excluded.registered_devices_json, updated_at=excluded.updated_at`,
          actor.id,
          prefRow?.ink_profiles_json ?? '[]',
          JSON.stringify(nextDevices),
          prefRow?.ai_prompts_json ?? '{}',
          now,
        );
      };
      if (op === 'common.renameDevice') {
        const id = String(params?.id ?? '');
        const name = params?.name === null || params?.name === undefined ? null : String(params.name).trim() || null;
        const now = new Date().toISOString();
        let target = devices.find((d) => d?.deviceId === id);
        if (!target) {
          target = {
            deviceId: id,
            type: 'desktop',
            os: null,
            browser: null,
            standalone: false,
            automaticName: '当前设备',
            name,
            displayName: name || '当前设备',
            firstSeenAt: now,
            lastSeenAt: now,
            activeSessionCount: 1,
          };
          devices.push(target);
        } else {
          target.name = name;
          target.displayName = name || target.automaticName || '设备';
          target.lastSeenAt = now;
        }
        saveDevices(devices);
        return { ok: true, data: target };
      }
      if (op === 'common.mergeDevices') {
        const sourceId = String(params?.source ?? '');
        const targetId = String(params?.targetDeviceId ?? '');
        const now = new Date().toISOString();
        const next = devices.filter((d) => d?.deviceId !== sourceId);
        let target = next.find((d) => d?.deviceId === targetId);
        if (!target) {
          target = {
            deviceId: targetId,
            type: 'desktop',
            os: null,
            browser: null,
            standalone: false,
            automaticName: '合并后设备',
            name: null,
            displayName: '合并后设备',
            firstSeenAt: now,
            lastSeenAt: now,
            activeSessionCount: 1,
          };
          next.push(target);
        }
        saveDevices(next);
        return { ok: true, data: target };
      }
      if (op === 'common.revokeDeviceSessions' || op === 'common.revokeUnassignedSessions') {
        return { ok: true, data: { revoked: 0 } };
      }
      if (op === 'common.changePassword') {
        const oldPw = String(params?.oldPassword ?? '');
        const newPw = String(params?.newPassword ?? '');
        if (newPw.length < 6) return err(400, 'VALIDATION_ERROR', '新密码长度至少 6 位');
        const mem = get('SELECT credential FROM memberships WHERE id=? AND space=?', actor.id, actor.space);
        const pri = get('SELECT password FROM principals WHERE id=?', actor.id);
        const currentHash = mem?.credential ?? pri?.password;
        if (!currentHash || !(await verify(oldPw, currentHash))) {
          return err(403, 'INVALID_CREDENTIALS', '原密码不正确');
        }
        const digest = await hash(newPw);
        transaction(db, () => {
          if (actor.role !== 'student') {
            run('UPDATE principals SET password=? WHERE id=?', digest, actor.id);
            run('INSERT OR REPLACE INTO principal_credentials VALUES(?,?,?,?,?)', `global:${actor.id}`, actor.id, null, 'global_password', digest);
          }
          run('UPDATE memberships SET credential=? WHERE id=? AND space=?', digest, actor.id, actor.space);
          run('INSERT OR REPLACE INTO principal_credentials VALUES(?,?,?,?,?)', `space_pw:${actor.space}:${actor.id}`, actor.id, actor.space, 'space_password', digest);
        });
        return { ok: true, data: null };
      }
      return null;
    }

    if (!isPrivileged) return null;

    switch (op) {
      case 'teacher.createStudent': {
        const displayName = String(params?.displayName ?? '').trim();
        const loginName = String(params?.loginName ?? displayName).trim();
        if (!displayName || !loginName) return err(400, 'VALIDATION_ERROR', '姓名和登录名不能为空');
        const dup = get(
          `SELECT 1 FROM space_member_profiles mp
           JOIN memberships m ON m.id = mp.principal_id AND m.space = mp.space_id
           WHERE mp.space_id = ? AND m.role = 'student' AND mp.local_login_name = ? LIMIT 1`,
          actor.space,
          loginName,
        );
        if (dup) return err(409, 'LOGIN_NAME_TAKEN', '该学生登录名已被占用');
        const rawPw = typeof params?.password === 'string' && params.password.length >= 6 ? params.password : null;
        const finalPw = rawPw ?? randomPassword(8);
        const pwDigest = await hash(finalPw);
        const linkToken = randomLinkToken();
        const linkHash = sha256Hex(linkToken);
        const pid = randomUUID();
        const note = typeof params?.note === 'string' ? params.note.trim() : '';
        const now = new Date().toISOString();
        transaction(db, () => {
          run('INSERT INTO principals VALUES(?,NULL)', pid);
          run('INSERT INTO memberships VALUES(?,?,?,?)', pid, actor.space, 'student', pwDigest);
          run('INSERT OR REPLACE INTO principal_credentials VALUES(?,?,?,?,?)', `space_pw:${actor.space}:${pid}`, pid, actor.space, 'space_password', pwDigest);
          run('INSERT OR REPLACE INTO principal_credentials VALUES(?,?,?,?,?)', `space_tok:${actor.space}:${pid}`, pid, actor.space, 'space_token', linkHash);
          run('INSERT OR REPLACE INTO space_member_profiles VALUES(?,?,?,?,0,1,1,?,NULL)', actor.space, pid, displayName, loginName, note);
          writeSpaceMeta(db, actor.space, (meta) => ({
            ...meta,
            studentLinks: { ...(meta.studentLinks ?? {}), [pid]: linkToken },
            studentCreatedAt: { ...(meta.studentCreatedAt ?? {}), [pid]: now },
          }));
        });
        return {
          ok: true,
          data: {
            student: buildStudentSummary(actor.space, pid),
            initialPassword: rawPw ? null : finalPw,
          },
        };
      }
      case 'teacher.updateStudent': {
        const pid = fromContractUuid(params?.id);
        const existing = buildStudentSummary(actor.space, pid);
        if (!existing) return err(404, 'STUDENT_NOT_FOUND', '学生不存在');
        const req = params?.request ?? {};
        if (req.loginName !== undefined) {
          const nextLogin = String(req.loginName).trim();
          const dup = get(
            `SELECT 1 FROM space_member_profiles mp
             JOIN memberships m ON m.id = mp.principal_id AND m.space = mp.space_id
             WHERE mp.space_id = ? AND m.role = 'student' AND mp.local_login_name = ? AND mp.principal_id != ? LIMIT 1`,
            actor.space,
            nextLogin,
            pid,
          );
          if (dup) return err(409, 'LOGIN_NAME_TAKEN', '该学生登录名已被占用');
        }
        const prof = get('SELECT * FROM space_member_profiles WHERE space_id=? AND principal_id=?', actor.space, pid);
        run(
          `UPDATE space_member_profiles
           SET display_name=?, local_login_name=?, link_enabled=?, password_enabled=?, archived=?, note=?
           WHERE space_id=? AND principal_id=?`,
          req.displayName !== undefined ? String(req.displayName).trim() : prof.display_name,
          req.loginName !== undefined ? String(req.loginName).trim() : prof.local_login_name,
          req.linkEnabled !== undefined ? (req.linkEnabled ? 1 : 0) : prof.link_enabled,
          req.passwordEnabled !== undefined ? (req.passwordEnabled ? 1 : 0) : prof.password_enabled,
          req.archived !== undefined ? (req.archived ? 1 : 0) : prof.archived,
          req.note !== undefined ? String(req.note).trim() : prof.note,
          actor.space,
          pid,
        );
        if (req.archived === true) {
          run('DELETE FROM sessions_v22 WHERE principal_id=? AND space_id=?', pid, actor.space);
        }
        return { ok: true, data: buildStudentSummary(actor.space, pid) };
      }
      case 'teacher.resetStudentPassword': {
        const pid = fromContractUuid(params?.id);
        if (!buildStudentSummary(actor.space, pid)) return err(404, 'STUDENT_NOT_FOUND', '学生不存在');
        const nextPw = randomPassword(8);
        const digest = await hash(nextPw);
        transaction(db, () => {
          run("UPDATE memberships SET credential=? WHERE id=? AND space=? AND role='student'", digest, pid, actor.space);
          run('INSERT OR REPLACE INTO principal_credentials VALUES(?,?,?,?,?)', `space_pw:${actor.space}:${pid}`, pid, actor.space, 'space_password', digest);
        });
        return { ok: true, data: { password: nextPw } };
      }
      case 'teacher.resetStudentLink': {
        const pid = fromContractUuid(params?.id);
        if (!buildStudentSummary(actor.space, pid)) return err(404, 'STUDENT_NOT_FOUND', '学生不存在');
        const linkToken = randomLinkToken();
        const linkHash = sha256Hex(linkToken);
        transaction(db, () => {
          run('INSERT OR REPLACE INTO principal_credentials VALUES(?,?,?,?,?)', `space_tok:${actor.space}:${pid}`, pid, actor.space, 'space_token', linkHash);
          writeSpaceMeta(db, actor.space, (meta) => ({
            ...meta,
            studentLinks: { ...(meta.studentLinks ?? {}), [pid]: linkToken },
          }));
        });
        return { ok: true, data: { linkToken } };
      }
      case 'teacher.resetApiToken': {
        const rawTok = randomApiToken();
        const digest = sha256Hex(rawTok);
        transaction(db, () => {
          run("DELETE FROM principal_credentials WHERE principal_id=? AND space_id=? AND kind='mcp_api_token'", actor.id, actor.space);
          run(
            'INSERT INTO principal_credentials VALUES(?,?,?,?,?)',
            `mcp:${actor.space}:${actor.id}:${digest.slice(0, 12)}`,
            actor.id,
            actor.space,
            'mcp_api_token',
            digest,
          );
          writeSpaceMeta(db, actor.space, (meta) => ({
            ...meta,
            apiTokens: { ...(meta.apiTokens ?? {}), [actor.id]: rawTok },
          }));
        });
        return { ok: true, data: { token: rawTok } };
      }
      case 'teacher.deleteReport': {
        const rid = fromContractUuid(params?.reportId);
        const info = run(
          "DELETE FROM cognitive_records_v22 WHERE space_id=? AND record_id=? AND category='learning_report'",
          actor.space,
          rid,
        );
        if (info.changes === 0) return err(404, 'REPORT_NOT_FOUND', '报告不存在');
        return { ok: true, data: null };
      }
      case 'teacher.saveCapabilityProfile':
      case 'teacher.savePracticeFeedbackSettings':
      case 'teacher.saveAiSettings': {
        const prev = get('SELECT * FROM space_settings_v22 WHERE space_id=?', actor.space);
        const nextJson = JSON.stringify(params ?? {});
        run(
          `INSERT INTO space_settings_v22(space_id, ai_settings_json, practice_feedback_json, capability_profile_json, course_meta_json)
           VALUES(?,?,?,?,?)
           ON CONFLICT(space_id) DO UPDATE SET
             ai_settings_json=excluded.ai_settings_json,
             practice_feedback_json=excluded.practice_feedback_json,
             capability_profile_json=excluded.capability_profile_json`,
          actor.space,
          op === 'teacher.saveAiSettings' ? nextJson : (prev?.ai_settings_json ?? null),
          op === 'teacher.savePracticeFeedbackSettings' ? nextJson : (prev?.practice_feedback_json ?? null),
          op === 'teacher.saveCapabilityProfile' ? nextJson : (prev?.capability_profile_json ?? null),
          prev?.course_meta_json ?? null,
        );
        return { ok: true, data: params };
      }
      case 'teacher.saveAiPrompts': {
        const prefRow = get('SELECT * FROM principal_prefs_v22 WHERE principal_id=?', actor.id);
        const now = new Date().toISOString();
        run(
          `INSERT INTO principal_prefs_v22(principal_id, ink_profiles_json, registered_devices_json, ai_prompts_json, updated_at)
           VALUES(?,?,?,?,?)
           ON CONFLICT(principal_id) DO UPDATE SET ai_prompts_json=excluded.ai_prompts_json, updated_at=excluded.updated_at`,
          actor.id,
          prefRow?.ink_profiles_json ?? '[]',
          prefRow?.registered_devices_json ?? '[]',
          JSON.stringify(params ?? {}),
          now,
        );
        return { ok: true, data: params };
      }
      case 'teacher.putAiPolicyOverride': {
        const sid = fromContractUuid(params?.studentId);
        const row = get('SELECT 1 FROM space_member_profiles WHERE space_id=? AND principal_id=?', actor.space, sid);
        if (!row) return err(404, 'STUDENT_NOT_FOUND', '学生不存在');
        const overrideVal = params?.override ?? null;
        run(
          'UPDATE space_member_profiles SET ai_policy_override=? WHERE space_id=? AND principal_id=?',
          overrideVal === null ? null : JSON.stringify(overrideVal),
          actor.space,
          sid,
        );
        return { ok: true, data: { override: overrideVal } };
      }
      default:
        return null;
    }
  }

  return {
    handlePublicMutateOp,
    handleOrgMutateOp,
    buildActorProfile: (actor) => buildActorProfile(db, actor),
  };
}
