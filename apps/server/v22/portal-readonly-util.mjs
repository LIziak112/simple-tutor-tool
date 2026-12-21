import { createHash } from 'node:crypto';

const RFC_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function createContractUuidMapper() {
  const reverse = new Map();

  function toContractUuid(rawId) {
    const str = String(rawId ?? '').trim();
    if (!str) return '00000000-0000-4000-8000-000000000000';
    if (RFC_UUID_RE.test(str)) return str;
    const h = createHash('sha256').update(`ownclass-v22:${str}`, 'utf8').digest('hex');
    const uuid = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
    reverse.set(uuid, str);
    return uuid;
  }

  function fromContractUuid(maybeUuid) {
    const str = String(maybeUuid ?? '').trim();
    return reverse.get(str) ?? str;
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

export function isRealCourseEntity(e) {
  return e.type === 'course' && !String(e.id).startsWith('folder_') && !String(e.id).startsWith('exam_');
}

export function isUnitEntity(e) {
  if (e.type === 'practice' || e.type === 'unit') return true;
  if (e.type !== 'lecture') return false;
  const idStr = String(e.id);
  if (idStr.startsWith('att_') || idStr.startsWith('q_')) return false;
  return (
    Boolean(e.restrictedSlot?.fullUnitMarkdown || e.publicSlot?.fullUnitMarkdown) ||
    Array.isArray(e.manifestSlot?.items)
  );
}

export function isLectureEntity(e) {
  if (e.type !== 'lecture' && e.type !== 'lesson') return false;
  const idStr = String(e.id);
  if (idStr.startsWith('att_') || idStr.startsWith('q_')) return false;
  return !isUnitEntity(e);
}

export function countEntityQuestions(e) {
  if (Array.isArray(e.manifestSlot?.items)) return e.manifestSlot.items.length;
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
      title: pub?.title ?? r.id,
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
