import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { questionTypeSchema } from '@tutor/contract';

const versionKey = /^errata_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function requireMatch(valid) {
  if (!valid) throw new Error('MANIFEST_REVISION');
}

// 无绑定的早期单题锁只能从同空间且原文、修订均相符的唯一存档确认归属。
export function legacyLockOwner(db, spaceId, parent) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='entity_revisions'").get()) return null;
  const candidates = db.prepare(`SELECT id FROM entity_revisions WHERE space_id=? AND rev=? AND body=? LIMIT 2`)
    .all(spaceId, parent.revision, JSON.stringify(parent.restricted));
  return candidates.length === 1 ? candidates[0].id : null;
}

function media(value, path = [], refs = []) {
  if (typeof value === 'string') {
    const urls = value.match(/!\[[^\]]*\]\([^)]*\)|<img\b[^>]*>|::image\{[^}]*\}|(?:blobs\/media|media_public|artifacts_principal)\/[\w./-]*/gi);
    if (urls) refs.push([path, urls]);
  } else if (value && typeof value === 'object') {
    for (const key of Object.keys(value).sort()) media(value[key], [...path, key], refs);
  }
  return refs;
}

// 勘误只改这道题，不转移题号、材料、媒体可见性或题组归属。
function checkQuestion(before, after) {
  const original = before.restricted;
  const revised = after.restricted;
  requireMatch(original.kind || questionTypeSchema.safeParse(original.type).success || original.type === 'short');
  for (const key of ['type', 'kind', 'id', 'questionLocalId', 'unitId', 'idExplicit', 'order', 'materialRefs', 'materials', 'groups']) {
    requireMatch(isDeepStrictEqual(original[key], revised[key]));
  }
  for (const scope of ['public', 'restricted']) {
    if (!isDeepStrictEqual(media(before[scope]), media(after[scope]))) throw new Error('INVALID_MEDIA');
  }
}

function parentWithChange(paper, slot, replacement) {
  const body = paper.restricted;
  if (!body.questions && !body.manifest) {
    requireMatch(paper.items.length === 1);
    return replacement;
  }
  // 只有清单的父卷从锁定的子修订展开。原来附在题上的单元和局部题号仍在原位。
  const questions = body.questions?.slice() ?? paper.items.map(item => item.restricted);
  const saved = questions[slot];
  if (body.manifest && !isDeepStrictEqual(saved, paper.items[slot].restricted)) {
    const extra = Object.fromEntries(['id', 'unitId'].filter(key => Object.hasOwn(saved, key)).map(key => [key, saved[key]]));
    questions[slot] = { ...extra, ...replacement };
  } else {
    questions[slot] = replacement;
  }
  return { ...body, questions };
}

function checkStep(current, prior, slot) {
  const prev = prior.paper;
  const next = current.paper;
  requireMatch(current.owner && current.owner === prior.owner && current.rawWeights === prior.rawWeights &&
    next.errataEpoch === prev.errataEpoch + 1 && next.items.length === prev.items.length);
  for (const [position, item] of next.items.entries()) {
    const old = prev.items[position];
    requireMatch(item.slotId === old.slotId && item.weightBp === old.weightBp && item.entityId === old.entityId);
    if (position === slot) {
      checkQuestion(old, item);
    } else {
      requireMatch(isDeepStrictEqual(old.public, item.public) && isDeepStrictEqual(old.restricted, item.restricted));
      if (prev.restricted.manifest) requireMatch(item.revision === old.revision);
    }
  }
  requireMatch(isDeepStrictEqual(next.restricted, parentWithChange(prev, slot, next.items[slot].restricted)));
}

// 每次读取独立核对整个上代链。纪元必须逐步递减到同一原锁，不能按母题最新修订跳转。
function verifyBranch(load, source, slot, versionId) {
  requireMatch(Number.isSafeInteger(slot) && slot >= 0 && slot < source.paper.items.length);
  let next = source;
  let key = versionId;
  while (key !== source.lockId) {
    requireMatch(typeof key === 'string' && versionKey.test(key));
    const current = load(key);
    requireMatch(current && current.sourceVersion === 2 && current.originLockId === source.lockId &&
      current.correctedSlot === slot && typeof current.priorLockId === 'string');
    const previous = load(current.priorLockId);
    requireMatch(previous);
    checkStep(current, previous, slot);
    if (key === versionId) next = current;
    key = current.priorLockId;
  }
  requireMatch(next !== source);
  return next;
}

function original(source) {
  requireMatch(source && source.originLockId === null && source.priorLockId === null &&
    source.correctedSlot === null && source.paper.errataEpoch === 1);
  return source;
}

function loader(db, spaceId, loadPhysicalPaper) {
  const cache = new Map();
  return lockId => {
    if (!cache.has(lockId)) cache.set(lockId, loadPhysicalPaper(db, spaceId, lockId));
    return cache.get(lockId);
  };
}

function selectedItem(source, branch, index) {
  const row = branch ?? source;
  return {
    ...row.paper.items[index], errataEpoch: row.paper.errataEpoch, versionId: branch?.lockId ?? null,
    originLockId: source.lockId, priorLockId: row.priorLockId,
  };
}

export function readRevisionPaper(db, spaceId, lockId, { versions } = {}, loadPhysicalPaper) {
  const load = loader(db, spaceId, loadPhysicalPaper);
  const current = load(lockId);
  if (!current) return null;
  const { originLockId, correctedSlot, priorLockId, paper } = current;
  if (originLockId !== null) {
    requireMatch(versions === undefined);
    const source = original(load(originLockId));
    verifyBranch(load, source, correctedSlot, lockId);
    const items = source.paper.items.map((_, i) => selectedItem(source, i === correctedSlot ? current : null, i));
    return { ...paper, originLockId, correctedSlot, priorLockId, items };
  }
  original(current);
  if (versions === undefined) return paper;
  requireMatch(Array.isArray(versions) && versions.length === paper.items.length);
  const merged = { ...paper };
  merged.items = paper.items.map((_, i) => {
    if (versions[i] === null) return selectedItem(current, null, i);
    const branch = verifyBranch(load, current, i, versions[i]);
    merged.errataEpoch = Math.max(merged.errataEpoch, branch.paper.errataEpoch);
    merged.public = branch.paper.public;
    if (branch.paper.restricted.questions) {
      const questions = merged.restricted.questions?.slice() ?? paper.items.map(item => item.restricted);
      questions[i] = branch.paper.restricted.questions[i];
      merged.restricted = { ...merged.restricted, questions };
    } else {
      merged.restricted = branch.paper.restricted;
    }
    return selectedItem(current, branch, i);
  });
  // 不为多个独立分支伪造整卷修订号。原作答依旧锚定母锁，每槽另带真实版本。
  return merged;
}

function saveRevision(db, spaceId, entityId, previous, descriptor, split) {
  const [visible, body] = split(descriptor);
  const revision = createHash('sha256').update(body).digest('hex');
  db.prepare(`INSERT INTO entity_revisions(space_id,id,rev,body,parent_rev) VALUES(?,?,?,?,?)
    ON CONFLICT(space_id,id,rev) DO NOTHING`).run(spaceId, entityId, revision, body, previous);
  const existing = db.prepare('SELECT body FROM entity_revisions WHERE space_id=? AND id=? AND rev=?')
    .get(spaceId, entityId, revision);
  if (existing?.body !== body) throw new Error('REVISION_COLLISION');
  return { revision, visible, body };
}

export function appendRevision(db, request, loadPhysicalPaper, split) {
  const { spaceId, lockId, slot, entityId, previousVersionId, descriptor } = request;
  const load = loader(db, spaceId, loadPhysicalPaper);
  const source = original(load(lockId));
  const prior = previousVersionId === null ? source : verifyBranch(load, source, slot, previousVersionId);
  const { owner, paper } = prior;
  requireMatch(Number.isSafeInteger(slot) && slot >= 0 && slot < paper.items.length && owner);
  const item = paper.items[slot];
  const manifest = paper.restricted.manifest;
  requireMatch(entityId === (manifest ? item.entityId : owner) && paper.restricted.type !== 'course');
  const child = manifest && saveRevision(db, spaceId, entityId, item.revision, descriptor, split);
  const parent = manifest ? parentWithChange(paper, slot, descriptor) : descriptor;
  const root = saveRevision(db, spaceId, owner, paper.revision, parent, split);
  const versionId = 'errata_' + randomUUID();
  const errataEpoch = paper.errataEpoch + 1;
  db.prepare(`INSERT INTO snapshot_locks(lock_id,space_id,rev,errata_epoch,weights,public,restricted)
    VALUES(?,?,?,?,?,?,?)`).run(versionId, spaceId, root.revision, errataEpoch, prior.rawWeights, root.visible, root.body);
  db.prepare(`INSERT INTO snapshot_lock_items
    (lock_id,position,slot_id,entity_id,rev,source_version,public,origin_lock_id,prior_lock_id,correction_slot)
    VALUES(?,-1,NULL,?,?,2,?,?,?,?)`).run(versionId, owner, root.revision, root.visible, lockId, prior.lockId, slot);
  if (manifest) {
    db.prepare(`INSERT INTO snapshot_lock_items(lock_id,position,slot_id,entity_id,rev,source_version,public)
      SELECT ?,position,slot_id,entity_id,rev,source_version,public FROM snapshot_lock_items
      WHERE lock_id=? AND position>=0 AND position!=?`).run(versionId, prior.lockId, slot);
    db.prepare(`INSERT INTO snapshot_lock_items(lock_id,position,slot_id,entity_id,rev,source_version,public)
      VALUES(?,?,?,?,?,2,?)`).run(versionId, slot, item.slotId, entityId, child.revision, child.visible);
  }
  db.prepare('INSERT INTO lock_concepts(lock_id,concept) SELECT ?,concept FROM lock_concepts WHERE lock_id=?')
    .run(versionId, prior.lockId);
  // 校验实际写入的原文、公开视图、父子绑定和上代关系，任何一项不符由外层事务整体撤销。
  checkStep(load(versionId), prior, slot);
  return { versionId, revision: root.revision, errataEpoch };
}
