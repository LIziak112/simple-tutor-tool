import { createHash } from 'node:crypto';
import { studentStemMd } from '@tutor/md-dsl';

const RFC_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function toContractUuidPure(rawId) {
  const str = String(rawId ?? '').trim();
  if (!str) return '00000000-0000-4000-8000-000000000000';
  if (RFC_UUID_RE.test(str)) return str;
  const h = createHash('sha256').update(`ownclass-v22:${str}`, 'utf8').digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function createContractUuidMapper(db = null) {
  const reverse = new Map();

  function toContractUuid(rawId) {
    const str = String(rawId ?? '').trim();
    if (!str) return '00000000-0000-4000-8000-000000000000';
    const uuid = toContractUuidPure(str);
    if (uuid !== str) reverse.set(uuid, str);
    return uuid;
  }

  function warmFromDb() {
    if (!db) return;
    const queries = [
      'SELECT id FROM principals',
      'SELECT space_id AS id FROM spaces_v22',
      'SELECT id FROM entities',
      'SELECT cohort_id AS id FROM cohort_sessions',
      'SELECT id FROM oc_runs',
      'SELECT asset_id AS id FROM media_public_assets',
      'SELECT record_id AS id FROM cognitive_records_v22',
      'SELECT conn_id AS id FROM ai_connections_v22',
    ];
    for (const sql of queries) {
      try {
        for (const row of db.prepare(sql).all()) {
          if (row?.id) toContractUuid(row.id);
        }
      } catch {
        // Table may not exist in partial test fixtures
      }
    }
    try {
      for (const row of db.prepare('SELECT body FROM entity_components WHERE slot=?').all('manifest')) {
        const man = safeJsonParse(row?.body, null);
        if (Array.isArray(man?.items)) {
          for (const it of man.items) {
            if (it?.id) toContractUuid(it.id);
          }
        }
      }
    } catch {
      // ignore
    }
  }

  function fromContractUuid(maybeUuid) {
    const str = String(maybeUuid ?? '').trim();
    if (!str) return '';
    if (reverse.has(str)) return reverse.get(str);
    if (RFC_UUID_RE.test(str) && db) {
      warmFromDb();
      if (reverse.has(str)) return reverse.get(str);
    }
    return str;
  }

  return { toContractUuid, fromContractUuid };
}

export function safeJsonParse(raw, fallback = null) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function normalizeLoginName(raw, fallback = 'user') {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[\s\\/:*?"<>|]+/g, '_')
    .slice(0, 32);
  if (cleaned.length >= 2) return cleaned;
  const fb = String(fallback ?? 'user')
    .trim()
    .replace(/[\s\\/:*?"<>|]+/g, '_')
    .slice(0, 32);
  if (fb.length >= 2) return fb;
  return 'user_01';
}

export function resolveIsoTimestamp(val, fallback = '2026-01-01T00:00:00.000Z') {
  if (typeof val === 'string' && !Number.isNaN(Date.parse(val))) {
    return new Date(Date.parse(val)).toISOString();
  }
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return new Date(val).toISOString();
  }
  return fallback;
}

export function sanitizePublicText(rawMd, fallback = '(无公开正文)') {
  let md = typeof rawMd === 'string' ? rawMd : '';
  md = md.replace(/:::[\s\u00a0]*(?:answer|analysis|explain|rubric|hint|solution)\b[\s\S]*?:::/gi, '');
  md = md.replace(/^(\s*(?:[-*+]|\d+\.)\s+)\[[xX]\]/gm, '$1[ ]');
  md = md.replace(/\[\[[^\]]*\]\]/g, '[   ]');
  md = md.replace(/&(?:lbrack|#91|#x5b);&(?:lbrack|#91|#x5b);[\s\S]*?&(?:rbrack|#93|#x5d);&(?:rbrack|#93|#x5d);/gi, '[   ]');
  md = md.replace(/artifacts_principal\//gi, 'redacted_private_ref/');
  return md.trim() || fallback;
}

export function buildQuestionDescriptorFromDsl(rawQuestion, extraRestricted = {}) {
  const q = rawQuestion && typeof rawQuestion === 'object' ? rawQuestion : {};
  const type = typeof q.type === 'string' ? q.type : 'solve';
  let cleanStem = '';
  try {
    cleanStem = studentStemMd(q);
  } catch {
    cleanStem = String(q.stemMd ?? '');
  }
  cleanStem = sanitizePublicText(cleanStem, String(q.id || '题目'));
  return {
    type,
    ...(typeof q.title === 'string' && q.title.trim() ? { title: sanitizePublicText(q.title, '题目') } : {}),
    stemMd: cleanStem,
    ...(Array.isArray(q.options)
      ? { options: q.options.map((o) => ({ text: sanitizePublicText(typeof o === 'string' ? o : String(o?.text ?? ''), '选项') })) }
      : {}),
    ...(Array.isArray(q.prompts)
      ? { prompts: q.prompts.map((p) => ({ text: sanitizePublicText(typeof p === 'string' ? p : String(p?.text ?? ''), '提示') })) }
      : {}),
    ...(Array.isArray(q.items)
      ? { items: q.items.map((it) => ({ text: sanitizePublicText(typeof it === 'string' ? it : String(it?.text ?? ''), '小题') })) }
      : {}),
    ...(Number.isInteger(q.blankCount) && q.blankCount > 0 ? { blankCount: q.blankCount } : {}),
    ...(q.answers !== undefined ? { answers: q.answers } : {}),
    ...(q.hints !== undefined ? { hints: q.hints } : {}),
    ...(q.explainMd !== undefined ? { analysisMd: q.explainMd, solutionMd: q.explainMd } : {}),
    ...(q.solutionMd !== undefined ? { solutionMd: q.solutionMd } : {}),
    difficulty: Number.isInteger(q.difficulty) && q.difficulty >= 1 && q.difficulty <= 5 ? q.difficulty : 1,
    knowledge: Array.isArray(q.knowledge) ? q.knowledge.map((k) => String(k).trim()).filter(Boolean) : [],
    ...extraRestricted,
  };
}

export function readSpaceMeta(db, spaceId) {
  const row = db.prepare('SELECT course_meta_json FROM space_settings_v22 WHERE space_id=?').get(spaceId);
  const parsed = safeJsonParse(row?.course_meta_json, {});
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

export function writeSpaceMeta(db, spaceId, updater) {
  const prevRow = db.prepare('SELECT * FROM space_settings_v22 WHERE space_id=?').get(spaceId);
  const prevMeta = safeJsonParse(prevRow?.course_meta_json, {});
  const cleanPrev = prevMeta && typeof prevMeta === 'object' && !Array.isArray(prevMeta) ? prevMeta : {};
  const nextMeta = typeof updater === 'function' ? updater(cleanPrev) : { ...cleanPrev, ...updater };
  db.prepare(
    `INSERT INTO space_settings_v22(space_id, ai_settings_json, practice_feedback_json, capability_profile_json, course_meta_json)
     VALUES(?,?,?,?,?)
     ON CONFLICT(space_id) DO UPDATE SET course_meta_json=excluded.course_meta_json`,
  ).run(
    spaceId,
    prevRow?.ai_settings_json ?? null,
    prevRow?.practice_feedback_json ?? null,
    prevRow?.capability_profile_json ?? null,
    JSON.stringify(nextMeta),
  );
  return nextMeta;
}

export function isRealCourseEntity(e) {
  return e.type === 'course' && !String(e.id).startsWith('folder_') && !String(e.id).startsWith('exam_');
}

export function isUnitEntity(e) {
  if (e.type === 'practice' || e.type === 'unit') return true;
  if (e.type !== 'lecture') return false;
  const idStr = String(e.id);
  if (idStr.startsWith('att_') || idStr.startsWith('q_') || idStr.startsWith('asg_paper_')) return false;
  return (
    Boolean(e.restrictedSlot?.fullUnitMarkdown || e.publicSlot?.fullUnitMarkdown) ||
    Array.isArray(e.manifestSlot?.items)
  );
}

export function isLectureEntity(e) {
  if (e.type !== 'lecture' && e.type !== 'lesson') return false;
  const idStr = String(e.id);
  if (idStr.startsWith('att_') || idStr.startsWith('q_') || idStr.startsWith('asg_paper_')) return false;
  return !isUnitEntity(e);
}

export function countEntityQuestions(e) {
  if (Array.isArray(e.manifestSlot?.items)) return e.manifestSlot.items.length;
  if (Array.isArray(e.restrictedSlot?.questions)) return e.restrictedSlot.questions.length;
  if (Array.isArray(e.publicSlot?.questions)) return e.publicSlot.questions.length;
  return 0;
}

export function resolveEntityOrCohortTitle(db, spaceId, entityId, policyJson, fallback = '练习作业') {
  const pol = safeJsonParse(policyJson, null);
  if (typeof pol?.title === 'string' && pol.title.trim().length > 0) {
    return pol.title.trim();
  }
  if (spaceId && entityId) {
    const row = db
      .prepare("SELECT body FROM entity_components WHERE space_id=? AND id=? AND slot='public'")
      .get(spaceId, String(entityId));
    const pub = safeJsonParse(row?.body, null);
    const title = String(pub?.title || pub?.name || '').trim();
    if (title.length > 0) return title;
  }
  return String(fallback || entityId || '练习作业');
}

export function loadSpaceEntities(db, spaceId, { includeDeprecated = false } = {}) {
  const rows = db
    .prepare(
      `SELECT e.id, e.rev, e.lifecycle, e.superseded_by AS supersededBy,
              cp.body AS publicBody,
              cr.body AS restrictedBody,
              cm.body AS manifestBody
       FROM entities e
       LEFT JOIN entity_components cp ON cp.space_id=e.space_id AND cp.id=e.id AND cp.slot='public'
       LEFT JOIN entity_components cr ON cr.space_id=e.space_id AND cr.id=e.id AND cr.slot='restricted'
       LEFT JOIN entity_components cm ON cm.space_id=e.space_id AND cm.id=e.id AND cm.slot='manifest'
       WHERE e.space_id=? ${includeDeprecated ? '' : "AND e.lifecycle != 'deprecated'"}
       ORDER BY e.id`,
    )
    .all(spaceId);
  return rows.map((r) => {
    const pub = safeJsonParse(r.publicBody, null);
    const rest = safeJsonParse(r.restrictedBody, null);
    const man = safeJsonParse(r.manifestBody, null);
    return {
      id: r.id,
      rev: r.rev,
      lifecycle: r.lifecycle,
      supersededBy: r.supersededBy,
      type: pub?.type ?? null,
      title: rest?.title ?? pub?.title ?? r.id,
      publicSlot: pub,
      restrictedSlot: rest,
      manifestSlot: man,
    };
  });
}

export function buildActorProfile(db, actor) {
  const isAdmin = Boolean(
    db.prepare('SELECT 1 FROM admin_principals WHERE principal_id=?').get(actor.id),
  );
  const prof = db
    .prepare(
      'SELECT display_name, local_login_name, link_enabled, password_enabled FROM space_member_profiles WHERE space_id=? AND principal_id=?',
    )
    .get(actor.space, actor.id);
  const fallbackProf = !prof
    ? db
        .prepare(
          'SELECT display_name, local_login_name, link_enabled, password_enabled FROM space_member_profiles WHERE principal_id=? AND archived=0 LIMIT 1',
        )
        .get(actor.id)
    : null;
  const p = prof ?? fallbackProf;
  const loginName = normalizeLoginName(p?.local_login_name || p?.display_name || actor.id, actor.id);
  const displayName = String(p?.display_name || p?.local_login_name || actor.id).trim() || loginName;
  return {
    id: actor.id,
    space: actor.space,
    role: actor.role,
    isAdmin,
    loginName,
    displayName,
    linkEnabled: p ? p.link_enabled === 1 : true,
    passwordEnabled: p ? p.password_enabled !== 0 : true,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}
