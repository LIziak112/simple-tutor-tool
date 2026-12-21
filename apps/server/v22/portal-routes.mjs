import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { linkEdge, lock, save, transaction } from '../../../packages/ownclass-l1/assets.mjs';
import { append, buildSkeleton } from '../../../packages/ownclass-l2/kernel.mjs';
import { evaluateSlotRollupPolicy, SUPPORTED_ROLLUP_POLICIES } from '../../../packages/ownclass-l3/rollup.mjs';
import { renderInkBenchHtml } from './ink-bench-page.mjs';
import { createTeacherAdminRoutes } from './teacher-admin-routes.mjs';
import { createV22WebStaticHandler } from './web-static.mjs';

const ok = (cond) => {
  if (!cond) throw new Error('denied');
};
const validId = (x) => typeof x === 'string' && /^[\w-]{1,96}$/.test(x);

export function ensurePortalV22Schema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tombstone_key_index(
      ns TEXT NOT NULL,
      key_hash TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      PRIMARY KEY(ns, key_hash)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS spaces_v22(
      space_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('personal','class','shared_library')),
      owner_principal_id TEXT REFERENCES principals(id),
      title TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS admin_principals(
      principal_id TEXT PRIMARY KEY REFERENCES principals(id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS disabled_principals(
      principal_id TEXT PRIMARY KEY REFERENCES principals(id),
      disabled_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS space_member_profiles(
      space_id TEXT NOT NULL,
      principal_id TEXT NOT NULL REFERENCES principals(id),
      display_name TEXT NOT NULL,
      local_login_name TEXT,
      archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1)),
      link_enabled INTEGER NOT NULL DEFAULT 1 CHECK(link_enabled IN (0,1)),
      password_enabled INTEGER NOT NULL DEFAULT 1 CHECK(password_enabled IN (0,1)),
      note TEXT NOT NULL DEFAULT '',
      ai_policy_override TEXT,
      PRIMARY KEY(space_id, principal_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS space_settings_v22(
      space_id TEXT PRIMARY KEY,
      ai_settings_json TEXT,
      practice_feedback_json TEXT,
      capability_profile_json TEXT,
      course_meta_json TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS system_settings_v22(
      setting_key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS principal_prefs_v22(
      principal_id TEXT PRIMARY KEY REFERENCES principals(id),
      ink_profiles_json TEXT NOT NULL DEFAULT '[]',
      registered_devices_json TEXT NOT NULL DEFAULT '[]',
      ai_prompts_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ai_connections_v22(
      conn_id TEXT PRIMARY KEY,
      space_id TEXT NOT NULL,
      principal_id TEXT NOT NULL REFERENCES principals(id),
      label TEXT NOT NULL,
      base_url TEXT NOT NULL,
      model_name TEXT NOT NULL,
      api_key_ciphertext TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS media_public_assets(
      asset_id TEXT PRIMARY KEY,
      space_id TEXT NOT NULL,
      media_key TEXT NOT NULL,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      visibility_slot TEXT NOT NULL CHECK(visibility_slot IN ('public','restricted')),
      entity_id TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS cognitive_records_v22(
      record_id TEXT PRIMARY KEY,
      space_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      category TEXT NOT NULL CHECK(category IN ('learning_report','attempt_review','teacher_rubric_proposal','student_companion')),
      run_id TEXT,
      author_role TEXT NOT NULL,
      body_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS run_lineage(
      run_id TEXT PRIMARY KEY,
      space_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      parent_entity_id TEXT NOT NULL,
      source_run_id TEXT,
      attempt_ordinal INTEGER NOT NULL CHECK(attempt_ordinal >= 1),
      rollup_policy TEXT NOT NULL DEFAULT 'latest_attempt'
    ) STRICT;
    CREATE TABLE IF NOT EXISTS slot_self_reviews(
      review_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_seq INTEGER NOT NULL REFERENCES causal_events(seq),
      run_id TEXT NOT NULL,
      slot INTEGER NOT NULL,
      attempt_seq INTEGER NOT NULL REFERENCES causal_events(seq),
      bp INTEGER NOT NULL CHECK(bp >= 0 AND bp <= 10000)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS slot_reflections(
      reflection_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_seq INTEGER NOT NULL REFERENCES causal_events(seq),
      run_id TEXT NOT NULL,
      slot INTEGER NOT NULL,
      stuck_at TEXT NOT NULL,
      error_cause TEXT NOT NULL,
      note_text TEXT NOT NULL
    ) STRICT;
  `);
}

export function mountPortalV22Routes({
  dir,
  enableInkBench = false,
  webRoot,
  db,
  stores,
  core,
  projections,
  sessions,
  hash,
  verify,
  restoreWithAuthority,
  resolveRequestActor,
}) {
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const benchState = { formal: [], memo: [], correction: [], scratch: [] };
  const backupSecret = randomBytes(32).toString('hex');
  const handleWebStatic = createV22WebStaticHandler({ webRoot });
  const handleTeacherAdminPost = createTeacherAdminRoutes({
    dir,
    db,
    stores,
    core,
    projections,
    restoreWithAuthority,
  });

  const isDisabled = (principalId) =>
    Boolean(get('SELECT 1 FROM disabled_principals WHERE principal_id=?', principalId));

  async function provisionPersonal(id, password) {
    ok(validId(id) && typeof password === 'string' && password.length >= 6);
    const spaceId = `personal_${id}`;
    const digest = await hash(password);
    transaction(db, () => {
      run('INSERT OR IGNORE INTO principals VALUES(?,?)', id, digest);
      run('INSERT OR REPLACE INTO spaces_v22 VALUES(?,?,?,?)', spaceId, 'personal', id, `${id} 的个人书房`);
      run('INSERT OR REPLACE INTO memberships VALUES(?,?,?,?)', id, spaceId, 'personal', digest);
      run('INSERT OR REPLACE INTO principal_credentials VALUES(?,?,?,?,?)', `global:${id}`, id, null, 'global_password', digest);
    });
    return { id, space: spaceId };
  }

  function grantAdmin(id) {
    ok(validId(id) && get('SELECT 1 FROM principals WHERE id=?', id));
    run('INSERT OR IGNORE INTO admin_principals VALUES(?)', id);
  }

  function servePublicPoolAsset(req, res, row) {
    if (!row) {
      res.writeHead(404);
      res.end();
      return true;
    }
    const actor = typeof resolveRequestActor === 'function' ? resolveRequestActor(req) : null;
    if (row.visibility_slot === 'restricted') {
      if (!actor || (actor.role !== 'teacher' && actor.role !== 'personal') || actor.space !== row.space_id) {
        res.writeHead(403);
        res.end();
        return true;
      }
    }
    try {
      const bytes = stores.get(null, { actor: null, key: row.media_key });
      res.setHeader('Content-Type', row.mime_type || 'application/octet-stream');
      res.setHeader('Content-Length', String(bytes.length));
      res.end(req.method === 'HEAD' ? undefined : bytes);
    } catch {
      res.writeHead(404);
      res.end();
    }
    return true;
  }

  function handleGet(req, res) {
    const rawUrl = typeof req.url === 'string' ? req.url : '/';
    const pathname = rawUrl.split('?')[0];
    if (pathname === '/api/health' || pathname === '/api/public/health' || pathname === '/api/public/config') {
      return handleWebStatic(req, res);
    }
    if (req.url === '/v22/ink-bench' || req.url === '/v22/bench-state' || req.url === '/v22/cookie-echo') {
      if (!enableInkBench) {
        res.writeHead(404);
        res.end();
        return true;
      }
      if (req.url === '/v22/ink-bench') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(renderInkBenchHtml());
        return true;
      }
      if (req.url === '/v22/bench-state') {
        res.end(JSON.stringify(benchState));
        return true;
      }
      res.end(JSON.stringify({ cookieHeader: req.headers.cookie ?? '' }));
      return true;
    }
    if (pathname.startsWith('/media_public/')) {
      let key;
      try {
        key = decodeURIComponent(pathname.slice('/media_public/'.length));
      } catch {
        res.writeHead(400);
        res.end();
        return true;
      }
      const row = get('SELECT * FROM media_public_assets WHERE media_key=? ORDER BY visibility_slot ASC LIMIT 1', key);
      return servePublicPoolAsset(req, res, row);
    }
    if (pathname.startsWith('/blobs/media/')) {
      let fname;
      try {
        fname = decodeURIComponent(pathname.slice('/blobs/media/'.length));
      } catch {
        res.writeHead(400);
        res.end();
        return true;
      }
      const row = get('SELECT * FROM media_public_assets WHERE filename=? ORDER BY asset_id ASC LIMIT 1', fname);
      return servePublicPoolAsset(req, res, row);
    }
    if (pathname.startsWith('/artifacts_principal/')) {
      const actor = resolveRequestActor(req);
      if (!actor) {
        res.writeHead(401, { 'Cache-Control': 'no-store' });
        res.end();
        return true;
      }
      const parts = pathname.slice('/artifacts_principal/'.length).split('/');
      if (parts.length !== 2 || !validId(parts[0]) || !/^[a-f0-9]{64}$/.test(parts[1])) {
        res.writeHead(403, { 'Cache-Control': 'no-store' });
        res.end();
        return true;
      }
      const [principalId, fileKey] = parts;
      if (actor.id !== principalId) {
        res.writeHead(403, { 'Cache-Control': 'no-store' });
        res.end();
        return true;
      }
      const row = get(
        'SELECT content FROM private_files WHERE key=? AND id=? AND (space=? OR space=?)',
        fileKey,
        principalId,
        actor.space,
        `personal_${actor.id}`,
      );
      if (!row) {
        res.writeHead(403, { 'Cache-Control': 'no-store' });
        res.end();
        return true;
      }
      try {
        const bytes = row.content !== null
          ? Buffer.from(row.content, 'utf8')
          : stores.get(principalId, { actor: principalId, key: fileKey });
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(bytes.length),
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(req.method === 'HEAD' ? undefined : bytes);
      } catch {
        res.writeHead(404, { 'Cache-Control': 'no-store' });
        res.end();
      }
      return true;
    }
    return handleWebStatic(req, res);
  }

  async function handleUnauthenticatedPost(req, res, body, only, transportInfo) {
    if (req.url === '/v22/bench-state') {
      if (!enableInkBench) {
        res.writeHead(404);
        res.end();
        return true;
      }
      for (const k of ['formal', 'memo', 'correction', 'scratch']) {
        if (Array.isArray(body[k])) benchState[k] = body[k];
      }
      res.end(JSON.stringify({ ok: true }));
      return true;
    }
    if (req.url === '/personal/session') {
      only('id', 'loginName', 'password');
      ok(typeof body.password === 'string');
      let principalId = body.id;
      if (!principalId && typeof body.loginName === 'string') {
        const byLogin = get(
          `SELECT mp.principal_id
           FROM space_member_profiles mp
           JOIN spaces_v22 s ON s.space_id = mp.space_id
           WHERE s.kind = 'personal' AND mp.local_login_name = ? LIMIT 1`,
          body.loginName,
        );
        principalId = byLogin?.principal_id;
      }
      ok(validId(principalId) && !isDisabled(principalId));
      const spaceId = `personal_${principalId}`;
      const member = get(
        `SELECT p.password, m.role, s.kind
         FROM principals p
         JOIN memberships m ON m.id = p.id
         JOIN spaces_v22 s ON s.space_id = m.space
         WHERE p.id = ? AND m.space = ? AND s.kind = 'personal'`,
        principalId,
        spaceId,
      );
      ok(member && (await verify(body.password, member.password)));
      const sid = randomBytes(32).toString('hex');
      sessions.set(sid, {
        actor: { id: principalId, space: spaceId, role: 'personal' },
        tls: transportInfo.tls,
        until: Date.now() + 3600000,
      });
      res.setHeader('Set-Cookie', `${transportInfo.name}=${sid}${transportInfo.attrs}; Max-Age=3600`);
      res.end(JSON.stringify({ id: principalId, space: spaceId, role: 'personal', singleSession: true }));
      return true;
    }
    if (req.url === '/space/session') {
      only('space', 'id', 'loginName', 'credential');
      ok(validId(body.space) && typeof body.credential === 'string');
      let targetId = body.id;
      if (!targetId && typeof body.loginName === 'string') {
        const prof = get(
          'SELECT principal_id FROM space_member_profiles WHERE space_id=? AND local_login_name=?',
          body.space,
          body.loginName,
        );
        targetId = prof?.principal_id;
      }
      ok(validId(targetId) && !isDisabled(targetId));
      const prof = get('SELECT archived, password_enabled FROM space_member_profiles WHERE space_id=? AND principal_id=?', body.space, targetId);
      if (prof) ok(prof.archived === 0 && prof.password_enabled === 1);
      const credRow = get(
        `SELECT m.role, COALESCE(c.secret_hash, m.credential) AS hash
         FROM memberships m
         LEFT JOIN principal_credentials c
           ON c.principal_id = m.id AND c.space_id = m.space AND c.kind = 'space_password'
         WHERE m.id = ? AND m.space = ?`,
        targetId,
        body.space,
      );
      ok(credRow && credRow.hash && (await verify(body.credential, credRow.hash)));
      const sid = randomBytes(32).toString('hex');
      sessions.set(sid, {
        actor: { id: targetId, space: body.space, role: credRow.role },
        tls: transportInfo.tls,
        until: Date.now() + 3600000,
      });
      res.setHeader('Set-Cookie', `${transportInfo.name}=${sid}${transportInfo.attrs}; Max-Age=3600`);
      res.end(JSON.stringify({ id: targetId, space: body.space, role: credRow.role, authMode: 'space_password' }));
      return true;
    }
    return false;
  }

  function buildPortalSnapshot(actor, nowMs = Date.now()) {
    const isTeacher = actor.role === 'teacher';
    const isPersonal = actor.role === 'personal';
    const isPrivileged = isTeacher || isPersonal;
    const isAdmin = Boolean(get('SELECT 1 FROM admin_principals WHERE principal_id=?', actor.id));
    const asStudent = isPersonal ? { ...actor, role: 'student' } : actor;
    const asTeacher = isPersonal ? { ...actor, role: 'teacher' } : actor;

    const prefRow = get('SELECT * FROM principal_prefs_v22 WHERE principal_id=?', actor.id);
    const prefs = {
      inkProfiles: prefRow ? JSON.parse(prefRow.ink_profiles_json) : [],
      registeredDevices: prefRow ? JSON.parse(prefRow.registered_devices_json) : [],
      aiPrompts: prefRow ? JSON.parse(prefRow.ai_prompts_json) : {},
      aiConnections: all(
        'SELECT conn_id AS id, label, base_url AS baseUrl, model_name AS modelName, updated_at AS updatedAt FROM ai_connections_v22 WHERE principal_id=? AND space_id=? ORDER BY conn_id',
        actor.id,
        actor.space,
      ),
    };

    const spSetRow = get('SELECT * FROM space_settings_v22 WHERE space_id=?', actor.space);
    const spaceSettings = {
      aiSettings: spSetRow?.ai_settings_json ? JSON.parse(spSetRow.ai_settings_json) : null,
      practiceFeedback: spSetRow?.practice_feedback_json ? JSON.parse(spSetRow.practice_feedback_json) : null,
      capabilityProfile: spSetRow?.capability_profile_json ? JSON.parse(spSetRow.capability_profile_json) : null,
      courseMeta: spSetRow?.course_meta_json ? JSON.parse(spSetRow.course_meta_json) : null,
    };

    const systemSettings = isAdmin
      ? Object.fromEntries(
          all('SELECT setting_key, value_json FROM system_settings_v22 ORDER BY setting_key').map((r) => [
            r.setting_key,
            JSON.parse(r.value_json),
          ]),
        )
      : null;

    const roster = isPrivileged
      ? all(
          `SELECT mp.principal_id AS principalId, mp.display_name AS displayName, mp.local_login_name AS localLoginName,
                  mp.archived, mp.link_enabled AS linkEnabled, mp.password_enabled AS passwordEnabled,
                  mp.note, mp.ai_policy_override AS aiPolicyOverride, m.role
           FROM space_member_profiles mp
           JOIN memberships m ON m.id = mp.principal_id AND m.space = mp.space_id
           WHERE mp.space_id = ?
           ORDER BY mp.principal_id`,
          actor.space,
        ).map((r) => ({
          ...r,
          archived: r.archived === 1,
          linkEnabled: r.linkEnabled === 1,
          passwordEnabled: r.passwordEnabled === 1,
          aiPolicyOverride: r.aiPolicyOverride ? JSON.parse(r.aiPolicyOverride) : null,
        }))
      : [];

    const entities = all(
      `SELECT e.id, e.rev, e.lifecycle, e.superseded_by AS supersededBy,
              cp.body AS publicBody,
              cr.body AS restrictedBody,
              cm.body AS manifestBody
       FROM entities e
       LEFT JOIN entity_components cp ON cp.space_id=e.space_id AND cp.id=e.id AND cp.slot='public'
       LEFT JOIN entity_components cr ON cr.space_id=e.space_id AND cr.id=e.id AND cr.slot='restricted'
       LEFT JOIN entity_components cm ON cm.space_id=e.space_id AND cm.id=e.id AND cm.slot='manifest'
       WHERE e.space_id=? ${isPrivileged ? '' : "AND e.lifecycle != 'deprecated'"}
       ORDER BY e.id`,
      actor.space,
    ).map((r) => {
      const pub = r.publicBody ? JSON.parse(r.publicBody) : null;
      return {
        id: r.id,
        rev: r.rev,
        lifecycle: r.lifecycle,
        supersededBy: r.supersededBy,
        type: pub?.type ?? null,
        title: pub?.title ?? null,
        publicSlot: pub,
        ...(isPrivileged && r.restrictedBody ? { restrictedSlot: JSON.parse(r.restrictedBody) } : {}),
        ...(isPrivileged && r.manifestBody ? { manifestSlot: JSON.parse(r.manifestBody) } : {}),
      };
    });

    const courses = entities
      .filter((e) => e.type === 'course')
      .map((e) => projections.projectCourseCatalog(isPrivileged ? asTeacher : asStudent, e.id, nowMs));

    const hasActiveClosedBookRun =
      !isPrivileged &&
      Boolean(
        get(
          "SELECT 1 FROM oc_runs WHERE space=? AND student=? AND json_extract(state,'$.phase') IN ('IN_PROGRESS','LOCKED_EXPIRED') LIMIT 1",
          actor.space,
          actor.id,
        ),
      );
    const knowledgeEdges = hasActiveClosedBookRun
      ? []
      : all('SELECT src, dst, kind FROM knowledge_edges WHERE space_id=? ORDER BY src, dst, kind', actor.space);

    const attachments = all(
      `SELECT asset_id AS id, media_key AS mediaKey, filename, mime_type AS mimeType,
              size_bytes AS sizeBytes, sha256, visibility_slot AS visibilitySlot, entity_id AS entityId
       FROM media_public_assets
       WHERE space_id=? ${isPrivileged ? '' : "AND visibility_slot='public'"}
       ORDER BY asset_id`,
      actor.space,
    );

    const sharedLibrary = isPrivileged
      ? all(
          `SELECT e.id, e.rev, cp.body AS publicBody
           FROM entities e
           JOIN entity_components cp ON cp.space_id=e.space_id AND cp.id=e.id AND cp.slot='public'
           WHERE e.space_id='shared_library'
           ORDER BY e.id`,
        ).map((r) => ({ id: r.id, rev: r.rev, publicSlot: JSON.parse(r.publicBody) }))
      : [];

    const runRows = isPrivileged
      ? all('SELECT id, student FROM oc_runs WHERE space=? ORDER BY id', actor.space)
      : all('SELECT id, student FROM oc_runs WHERE space=? AND student=? ORDER BY id', actor.space, actor.id);

    const runs = runRows.map((rr) => {
      const viewActor = isTeacher ? actor : asStudent;
      const interaction = projections.assembleInteractionView(viewActor, rr.id);
      const lineage = get('SELECT * FROM run_lineage WHERE run_id=?', rr.id);
      const st = JSON.parse(get('SELECT state FROM oc_runs WHERE id=?', rr.id).state);
      const canSeeEval = isPrivileged || st.phase === 'RELEASED';
      const slotRollups = canSeeEval
        ? st.slots.map((slotState, slotIdx) => {
            const attRows = all(
              `SELECT m.seq, m.epoch, e.skeleton_json
               FROM oc_marks m JOIN causal_events e USING(seq)
               WHERE m.run=? AND m.slot=? AND m.attempt IS NULL
               ORDER BY m.seq ASC`,
              rr.id,
              slotIdx,
            ).map((row) => ({
              seq: row.seq,
              epoch: row.epoch,
              exposureWatermark: JSON.parse(row.skeleton_json).envelope?.exposure ?? 0,
            }));
            const markEvals = all(
              `SELECT m.seq, m.attempt AS attemptSeq, m.epoch, m.human, e.bp
               FROM oc_marks m JOIN causal_events e USING(seq)
               WHERE m.run=? AND m.slot=? AND m.attempt IS NOT NULL
               ORDER BY m.seq ASC`,
              rr.id,
              slotIdx,
            ).map((m) => ({
              seq: m.seq,
              attemptSeq: m.attemptSeq,
              epoch: m.epoch,
              bp: m.bp,
              channel: m.human ? 'human' : 'auto',
            }));
            const selfEvals = all(
              'SELECT event_seq AS seq, attempt_seq AS attemptSeq, bp FROM slot_self_reviews WHERE run_id=? AND slot=? ORDER BY review_seq ASC',
              rr.id,
              slotIdx,
            ).map((sr) => ({
              seq: sr.seq,
              attemptSeq: sr.attemptSeq,
              epoch: slotState.epoch,
              bp: sr.bp,
              channel: 'self',
            }));
            const policy = lineage?.rollup_policy ?? 'latest_attempt';
            return {
              slot: slotIdx,
              rollup: evaluateSlotRollupPolicy({
                policy,
                currentSlotEpoch: slotState.epoch,
                attempts: attRows,
                evaluations: [...markEvals, ...selfEvals],
              }),
              reflections: all(
                'SELECT stuck_at AS stuckAt, error_cause AS errorCause, note_text AS noteText FROM slot_reflections WHERE run_id=? AND slot=? ORDER BY reflection_seq ASC',
                rr.id,
                slotIdx,
              ),
              redPenLayer: get("SELECT rev, content AS text FROM oc_pages WHERE run=? AND slot=? AND layer='red'", rr.id, slotIdx) ?? { rev: 0, text: '' },
            };
          })
        : [];
      return {
        runId: rr.id,
        studentId: rr.student,
        lineage: lineage
          ? {
              parentEntityId: lineage.parent_entity_id,
              sourceRunId: lineage.source_run_id,
              attemptOrdinal: lineage.attempt_ordinal,
              rollupPolicy: lineage.rollup_policy,
            }
          : null,
        exposureWatermark: st.exposure ?? 0,
        interaction,
        slotRollups,
      };
    });

    const releasedRunIds = new Set(
      runRows
        .filter((rr) => JSON.parse(get('SELECT state FROM oc_runs WHERE id=?', rr.id).state).phase === 'RELEASED')
        .map((rr) => rr.id),
    );
    const cogRows = isPrivileged
      ? all('SELECT * FROM cognitive_records_v22 WHERE space_id=? ORDER BY record_id', actor.space)
      : all('SELECT * FROM cognitive_records_v22 WHERE space_id=? AND principal_id=? ORDER BY record_id', actor.space, actor.id);

    const cognitive = {
      learningReports: [],
      attemptReviews: [],
      teacherRubricProposals: [],
      studentCompanions: [],
    };
    for (const cr of cogRows) {
      const parsed = JSON.parse(cr.body_json);
      const item = { id: cr.record_id, principalId: cr.principal_id, runId: cr.run_id, authorRole: cr.author_role, createdAt: cr.created_at, body: parsed };
      if (cr.category === 'learning_report') cognitive.learningReports.push(item);
      else if (cr.category === 'attempt_review') cognitive.attemptReviews.push(item);
      else if (cr.category === 'teacher_rubric_proposal') {
        if (isPrivileged || (cr.run_id && releasedRunIds.has(cr.run_id))) {
          if (isPrivileged) cognitive.teacherRubricProposals.push(item);
        }
      } else if (cr.category === 'student_companion') {
        cognitive.studentCompanions.push(item);
      }
    }

    const calibrations = isPrivileged
      ? all('SELECT target_key AS targetKey, action, effective_occurred_at AS effectiveOccurredAt, principal_id AS principalId FROM learner_calibrations WHERE space_id=? ORDER BY cal_seq', actor.space)
      : all('SELECT target_key AS targetKey, action, effective_occurred_at AS effectiveOccurredAt FROM learner_calibrations WHERE space_id=? AND principal_id=? ORDER BY cal_seq', actor.space, actor.id);

    const privateFiles = all(
      'SELECT key FROM private_files WHERE id=? AND (space=? OR space=?) ORDER BY key',
      actor.id,
      actor.space,
      `personal_${actor.id}`,
    ).map((r) => r.key);

    return {
      actor: { id: actor.id, space: actor.space, role: actor.role, isAdmin },
      prefs,
      spaceSettings,
      systemSettings,
      roster,
      entities,
      courses,
      knowledgeEdges,
      attachments,
      sharedLibrary,
      runs,
      cognitive,
      calibrations,
      privateFiles,
    };
  }

  async function handleAuthenticatedPost(req, res, actor, body, only) {
    ok(!isDisabled(actor.id));
    if (await handleTeacherAdminPost(req, res, actor, body, only)) {
      return true;
    }
    const asStudent = actor.role === 'personal' ? { ...actor, role: 'student' } : actor;
    const asTeacher = actor.role === 'personal' ? { ...actor, role: 'teacher' } : actor;

    if (req.url === '/portal/snapshot') {
      only('nowMs');
      res.end(JSON.stringify(buildPortalSnapshot(actor, body.nowMs ?? Date.now())));
      return true;
    }

    if (req.url === '/personal/self-study') {
      ok(actor.role === 'personal');
      only('action', 'payload');
      const p = body.payload ?? {};
      if (body.action === 'author_and_start') {
        const runId = p.runId ?? `prun_${randomUUID().slice(0, 8)}`;
        for (const cId of p.concepts ?? []) {
          save(db, actor.space, cId, { type: 'lecture', title: cId, stemMd: cId });
        }
        save(db, actor.space, p.entityId, p.question);
        for (const cId of p.concepts ?? []) {
          linkEdge(db, actor.space, p.entityId, cId, 'Assesses');
        }
        lock(db, actor.space, p.entityId, actor.space, runId, p.weights ?? [10000], stores);
        core.create(asTeacher, runId, actor.id, runId, p.entityId, p.kinds ?? ['auto']);
        core.write(asStudent, runId, `begin:${runId}`, { type: 'begin' });
        res.end(JSON.stringify({ runId, view: projections.assembleInteractionView(asStudent, runId) }));
        return true;
      }
      if (body.action === 'submit_and_release') {
        core.write(asStudent, p.runId, p.nonce ?? randomUUID(), { type: 'attempt', i: p.slot ?? 0, answer: p.answer });
        core.write(asStudent, p.runId, `seal:${p.runId}`, { type: 'seal' });
        if (typeof p.bp === 'number') {
          core.write(asTeacher, p.runId, `grade:${p.runId}`, { type: 'grade', i: p.slot ?? 0, epoch: 0, bp: p.bp });
        }
        core.write(asTeacher, p.runId, `pub:${p.runId}`, { type: 'publish' });
        res.end(
          JSON.stringify({
            view: projections.assembleInteractionView(asStudent, p.runId),
            gaps: projections.readMistakeGaps(asStudent, { includeCleared: true }),
          }),
        );
        return true;
      }
      throw new Error('denied');
    }

    if (req.url === '/exam/self-review') {
      only('run', 'slot', 'bp');
      ok(['student', 'personal'].includes(actor.role));
      ok(Number.isInteger(body.slot) && Number.isInteger(body.bp) && body.bp >= 0 && body.bp <= 10000);
      const out = transaction(db, () => {
        const r = get('SELECT * FROM oc_runs WHERE id=? AND space=? AND student=?', body.run, actor.space, actor.id);
        ok(r);
        const st = JSON.parse(r.state);
        ok(['SUBMITTED_FROZEN', 'RELEASED'].includes(st.phase) && st.slots[body.slot]);
        const latestAtt = get(
          'SELECT seq FROM oc_marks WHERE run=? AND slot=? AND attempt IS NULL ORDER BY seq DESC LIMIT 1',
          body.run,
          body.slot,
        );
        ok(latestAtt);
        const skel = buildSkeleton({
          kind: 'EvaluateSelf',
          spaceId: actor.space,
          slot: body.slot,
          errataEpoch: st.slots[body.slot].epoch,
          graderId: 'ownclass.student-self-review',
          ruleVersion: 'v2.2.0',
          parentSeqs: [latestAtt.seq],
          envelope: { authority: 'student', exposure: st.exposure ?? 2, ai: st.ai ?? 0, container: 'assignment' },
        });
        const evSeq = append(db, {
          eventId: `self:${randomUUID()}`,
          lockId: r.lock,
          spaceId: actor.space,
          actorRole: 'student',
          errataEpoch: st.slots[body.slot].epoch,
          graderId: skel.graderId,
          ruleVersion: skel.ruleVersion,
          conceptIds: [],
          occurred: Date.now(),
          bp: body.bp,
          skeleton: skel,
          payload: JSON.stringify({ selfReviewBp: body.bp, slot: body.slot }),
        });
        run('INSERT INTO event_links VALUES(?,?,?)', evSeq, body.run, actor.id);
        run('INSERT INTO slot_self_reviews(event_seq,run_id,slot,attempt_seq,bp) VALUES(?,?,?,?,?)', evSeq, body.run, body.slot, latestAtt.seq, body.bp);
        return { eventSeq: evSeq, attemptSeq: latestAtt.seq, scoreSelf: body.bp, scoreAuto: st.slots[body.slot].kind === 'manual' ? null : st.slots[body.slot].bp };
      });
      res.end(JSON.stringify(out));
      return true;
    }

    if (req.url === '/exam/reflect') {
      only('run', 'slot', 'stuckAt', 'errorCause', 'noteText', 'redPenInk');
      ok(['student', 'personal'].includes(actor.role));
      ok(typeof body.stuckAt === 'string' && typeof body.errorCause === 'string' && typeof body.noteText === 'string');
      const out = transaction(db, () => {
        const r = get('SELECT * FROM oc_runs WHERE id=? AND space=? AND student=?', body.run, actor.space, actor.id);
        ok(r && ['SUBMITTED_FROZEN', 'RELEASED'].includes(JSON.parse(r.state).phase));
        if (typeof body.redPenInk === 'string' && body.redPenInk.length > 0) {
          const curRed = core.page(asStudent, body.run, body.slot, 'red');
          core.write(asStudent, body.run, `red:${randomUUID()}`, {
            type: 'draft',
            i: body.slot,
            layer: 'red',
            rev: curRed.rev,
            text: body.redPenInk,
          });
        }
        const skel = buildSkeleton({
          kind: 'Synthesize',
          spaceId: actor.space,
          slot: body.slot,
          envelope: { authority: 'student', exposure: 2, ai: 0, container: 'reflection' },
        });
        const evSeq = append(db, {
          eventId: `syn:${randomUUID()}`,
          lockId: r.lock,
          spaceId: actor.space,
          actorRole: 'student',
          conceptIds: [],
          occurred: Date.now(),
          bp: null,
          skeleton: skel,
          payload: JSON.stringify({ stuckAt: body.stuckAt, errorCause: body.errorCause, noteText: body.noteText }),
        });
        run('INSERT INTO event_links VALUES(?,?,?)', evSeq, body.run, actor.id);
        run('INSERT INTO slot_reflections(event_seq,run_id,slot,stuck_at,error_cause,note_text) VALUES(?,?,?,?,?,?)', evSeq, body.run, body.slot, body.stuckAt, body.errorCause, body.noteText);
        return { eventSeq: evSeq, redLayer: core.page(asStudent, body.run, body.slot, 'red') };
      });
      res.end(JSON.stringify(out));
      return true;
    }

    if (req.url === '/exam/redo') {
      only('sourceRun', 'newRun', 'useLatestRevision');
      ok(['student', 'personal'].includes(actor.role) && validId(body.newRun));
      const out = transaction(db, () => {
        const src = get('SELECT * FROM oc_runs WHERE id=? AND space=? AND student=?', body.sourceRun, actor.space, actor.id);
        ok(src && JSON.parse(src.state).phase === 'RELEASED');
        const parentEntity = JSON.parse(src.target)[2];
        const srcState = JSON.parse(src.state);
        const kinds = srcState.slots.map((s) => s.kind);
        let lockId = src.lock;
        if (body.useLatestRevision) {
          const lockInfo = get('SELECT weights FROM snapshot_locks WHERE lock_id=? AND space_id=?', src.lock, actor.space);
          ok(lockInfo);
          lockId = `redo_lock_${body.newRun}`;
          lock(db, actor.space, parentEntity, actor.space, lockId, JSON.parse(lockInfo.weights), stores);
        }
        const prevCount = get(
          'SELECT count(*) AS n FROM oc_runs WHERE space=? AND student=? AND target=?',
          actor.space,
          actor.id,
          src.target,
        ).n;
        core.create({ space: actor.space, id: 'system_redo', role: 'teacher' }, body.newRun, actor.id, lockId, parentEntity, kinds);
        run(
          'INSERT OR REPLACE INTO run_lineage(run_id,space_id,principal_id,parent_entity_id,source_run_id,attempt_ordinal,rollup_policy) VALUES(?,?,?,?,?,?,?)',
          body.newRun,
          actor.space,
          actor.id,
          parentEntity,
          body.sourceRun,
          prevCount + 1,
          'latest_attempt',
        );
        core.write(asStudent, body.newRun, `redo_begin:${body.newRun}`, { type: 'begin' });
        return {
          newRunId: body.newRun,
          parentEntityId: parentEntity,
          sourceRunId: body.sourceRun,
          attemptOrdinal: prevCount + 1,
          distinctRunCountForEntity: prevCount + 1,
        };
      });
      res.end(JSON.stringify(out));
      return true;
    }

    if (req.url === '/exam/rollup') {
      only('run', 'slot', 'policy');
      const policy = body.policy ?? 'latest_attempt';
      ok(SUPPORTED_ROLLUP_POLICIES.includes(policy) && Number.isInteger(body.slot));
      const r = get('SELECT * FROM oc_runs WHERE id=? AND space=?', body.run, actor.space);
      ok(r && (actor.role === 'teacher' || actor.role === 'personal' || r.student === actor.id));
      const st = JSON.parse(r.state);
      const slotState = st.slots[body.slot];
      ok(slotState);
      if (actor.role === 'student' && st.phase !== 'RELEASED') throw new Error('denied');

      const attempts = all(
        `SELECT m.seq, m.epoch, e.skeleton_json
         FROM oc_marks m JOIN causal_events e USING(seq)
         WHERE m.run=? AND m.slot=? AND m.attempt IS NULL
         ORDER BY m.seq ASC`,
        body.run,
        body.slot,
      ).map((row) => {
        const skel = JSON.parse(row.skeleton_json);
        return { seq: row.seq, epoch: row.epoch, exposureWatermark: skel.envelope?.exposure ?? 0 };
      });

      const markEvals = all(
        `SELECT m.seq, m.attempt AS attemptSeq, m.epoch, m.human, e.bp
         FROM oc_marks m JOIN causal_events e USING(seq)
         WHERE m.run=? AND m.slot=? AND m.attempt IS NOT NULL
         ORDER BY m.seq ASC`,
        body.run,
        body.slot,
      ).map((m) => ({
        seq: m.seq,
        attemptSeq: m.attemptSeq,
        epoch: m.epoch,
        bp: m.bp,
        channel: m.human ? 'human' : 'auto',
      }));

      const selfEvals = all(
        'SELECT event_seq AS seq, attempt_seq AS attemptSeq, bp FROM slot_self_reviews WHERE run_id=? AND slot=? ORDER BY review_seq ASC',
        body.run,
        body.slot,
      ).map((sr) => ({
        seq: sr.seq,
        attemptSeq: sr.attemptSeq,
        epoch: slotState.epoch,
        bp: sr.bp,
        channel: 'self',
      }));

      const rolled = evaluateSlotRollupPolicy({
        policy,
        currentSlotEpoch: slotState.epoch,
        attempts,
        evaluations: [...markEvals, ...selfEvals],
      });
      const reflections = all(
        'SELECT stuck_at AS stuckAt, error_cause AS errorCause, note_text AS noteText FROM slot_reflections WHERE run_id=? AND slot=? ORDER BY reflection_seq ASC',
        body.run,
        body.slot,
      );
      const draftMeta = core.readDraftMeta(actor.role === 'personal' ? asTeacher : actor, body.run, body.slot);
      res.end(JSON.stringify({ ...rolled, draftMeta, reflections }));
      return true;
    }

    if (req.url === '/admin/backup') {
      only('label');
      ok(get('SELECT 1 FROM admin_principals WHERE principal_id=?', actor.id));
      const backupId = `bkp_${Date.now()}_${randomUUID().slice(0, 8)}`;
      const snapDir = join(dir, 'backups_v22', backupId);
      mkdirSync(snapDir, { recursive: true });
      const snapWsFile = join(snapDir, 'workspace.snapshot.bin');
      const escaped = snapWsFile.replaceAll("'", "''");
      db.exec(`VACUUM INTO '${escaped}'`);
      for (const pool of ['media_public', 'artifacts_principal']) {
        const srcPool = join(dir, pool);
        if (existsSync(srcPool)) cpSync(srcPool, join(snapDir, pool), { recursive: true });
      }
      const wsDigest = createHash('sha256').update(readFileSync(snapWsFile)).digest('hex');
      const sig = createHmac('sha256', backupSecret).update(`${backupId}:${wsDigest}`).digest('hex');
      const manifest = { backupId, label: String(body.label ?? ''), wsDigest, sig };
      writeFileSync(join(snapDir, 'manifest.json'), JSON.stringify(manifest));
      res.end(JSON.stringify(manifest));
      return true;
    }

    if (req.url === '/admin/restore') {
      only('backupId');
      ok(get('SELECT 1 FROM admin_principals WHERE principal_id=?', actor.id));
      ok(typeof body.backupId === 'string' && /^bkp_[\w-]+$/.test(body.backupId));
      const snapDir = join(dir, 'backups_v22', body.backupId);
      const mfPath = join(snapDir, 'manifest.json');
      ok(existsSync(mfPath));
      const mf = JSON.parse(readFileSync(mfPath, 'utf8'));
      const snapWsFile = join(snapDir, 'workspace.snapshot.bin');
      const actualDigest = createHash('sha256').update(readFileSync(snapWsFile)).digest('hex');
      const expectedSig = createHmac('sha256', backupSecret).update(`${mf.backupId}:${actualDigest}`).digest('hex');
      ok(
        actualDigest === mf.wsDigest &&
          mf.sig.length === expectedSig.length &&
          timingSafeEqual(Buffer.from(mf.sig), Buffer.from(expectedSig)),
      );
      const drillDir = join(dir, 'restore_staging_v22');
      rmSync(drillDir, { recursive: true, force: true });
      mkdirSync(drillDir, { recursive: true });
      writeFileSync(join(drillDir, 'workspace.db'), readFileSync(snapWsFile));
      const authSnap = join(drillDir, 'authority.snapshot.bin');
      stores.authority.exec(`VACUUM INTO '${authSnap.replaceAll("'", "''")}'`);
      writeFileSync(join(drillDir, 'authority.db'), readFileSync(authSnap));
      rmSync(authSnap, { force: true });
      for (const pool of ['media_public', 'artifacts_principal']) {
        const srcPool = join(snapDir, pool);
        if (existsSync(srcPool)) cpSync(srcPool, join(drillDir, pool), { recursive: true });
      }
      restoreWithAuthority(drillDir, { allowLegacyReadOnly: stores.legacyReadOnly });
      res.end(JSON.stringify({ restored: true, backupId: mf.backupId, verifiedReplayDir: drillDir }));
      return true;
    }

    return false;
  }

  return {
    provisionPersonal,
    grantAdmin,
    handleGet,
    handleUnauthenticatedPost,
    handleAuthenticatedPost,
  };
}
