import { createHash } from 'node:crypto';
import { parseDocument, stemMdLeaksAnswers, studentStemMd } from '@tutor/md-dsl';

const LIFECYCLES = new Set(['incubating', 'active', 'deprecated']);
const EDGE_KINDS = new Set(['Contains', 'Derives', 'Explains', 'Assesses', 'Contrasts', 'Anchors']);
const FORBIDDEN_PUBLIC_KEY_RE =
  /^(answers?|analysis(?:Md)?|rubric|hints?|solution|correct|isCorrect|answerKey|secret|hiddenTestCases)$/i;
const SEMANTIC_LEAK_MARKER_RE = /\[\[[^\]]*[^\s\]][^\]]*\]\]|&(?:lbrack|#91|#x5b);\s*&(?:lbrack|#91|#x5b);|^\s*(?:[-*+]|\d+\.)\s+\[[xX]\]|:::[\s\u00a0]*(?:answer|analysis|explain|rubric|hint|solution)\b/im;
const ABSOLUTE_RUBRIC_POINT_KEY_RE = /^(points|absolute_?score|full_?marks|max_?score|score)$/i;

export const assets = `
CREATE TABLE IF NOT EXISTS entities(
  space_id TEXT,
  id TEXT,
  rev TEXT NOT NULL,
  lifecycle TEXT NOT NULL DEFAULT 'active' CHECK(lifecycle IN ('incubating','active','deprecated')),
  superseded_by TEXT,
  PRIMARY KEY(space_id, id)
) STRICT;
CREATE TABLE IF NOT EXISTS entity_components(
  space_id TEXT,
  id TEXT,
  slot TEXT CHECK(slot IN ('public','restricted','manifest')),
  body TEXT NOT NULL,
  PRIMARY KEY(space_id, id, slot),
  FOREIGN KEY(space_id, id) REFERENCES entities ON DELETE CASCADE
) STRICT;
${['INSERT', 'UPDATE']
  .map(
    (op) => `
DROP TRIGGER IF EXISTS public_shape_${op};
CREATE TRIGGER public_shape_${op} BEFORE ${op} ON entity_components
WHEN NEW.slot='public' BEGIN
  SELECT RAISE(ABORT,'PUBLIC_SLOT') WHERE NOT json_valid(NEW.body) OR json_type(NEW.body) IS NOT 'object';
  SELECT RAISE(ABORT,'PUBLIC_SLOT') WHERE
    json_type(NEW.body,'$.type') IS NOT 'text'
    OR json_type(NEW.body,'$.stemMd') IS NOT 'text'
    OR EXISTS(
      SELECT 1 FROM json_each(NEW.body)
      GROUP BY key
      HAVING count(*) > 1
        OR key NOT IN ('type','stemMd','options','prompts','items','blankCount','slotDefs','title','blocks','lifecycle')
    )
    OR COALESCE(json_type(NEW.body,'$.options'),'array') != 'array'
    OR COALESCE(json_type(NEW.body,'$.prompts'),'array') != 'array'
    OR COALESCE(json_type(NEW.body,'$.items'),'array') != 'array'
    OR COALESCE(json_type(NEW.body,'$.blocks'),'array') != 'array'
    OR COALESCE(json_type(NEW.body,'$.slotDefs'),'array') != 'array';
  SELECT RAISE(ABORT,'PUBLIC_SLOT') WHERE EXISTS(
    SELECT 1 FROM json_each(NEW.body,'$.slotDefs') AS sd
    WHERE CASE WHEN sd.type != 'object' THEN 1
    ELSE (SELECT count(*) FROM json_each(sd.value)) = 0
      OR EXISTS(
        SELECT 1 FROM json_each(sd.value)
        WHERE key NOT IN ('id','index','kind','label','placeholder','inputMode')
          OR type NOT IN ('text','integer')
      )
    END
  );
  SELECT RAISE(ABORT,'PUBLIC_SLOT') WHERE EXISTS(
    SELECT 1 FROM json_each(NEW.body,'$.options') AS o
    WHERE CASE WHEN o.type != 'object' THEN 1
    ELSE json_type(o.value,'$.text') IS NOT 'text' OR (SELECT count(*) FROM json_each(o.value)) != 1 END
  );
  SELECT RAISE(ABORT,'PUBLIC_SLOT') WHERE EXISTS(
    SELECT 1 FROM json_each(NEW.body,'$.prompts') AS p
    WHERE CASE WHEN p.type != 'object' THEN 1
    ELSE json_type(p.value,'$.text') IS NOT 'text' OR (SELECT count(*) FROM json_each(p.value)) != 1 END
  );
  SELECT RAISE(ABORT,'PUBLIC_SLOT') WHERE EXISTS(
    SELECT 1 FROM json_each(NEW.body,'$.items') AS it
    WHERE CASE WHEN it.type != 'object' THEN 1
    ELSE json_type(it.value,'$.text') IS NOT 'text' OR (SELECT count(*) FROM json_each(it.value)) != 1 END
  );
  SELECT RAISE(ABORT,'PUBLIC_SLOT') WHERE EXISTS(
    SELECT 1 FROM json_each(NEW.body,'$.blocks') AS b
    WHERE CASE WHEN b.type != 'object' THEN 1
    ELSE json_type(b.value,'$.id') IS NOT 'text'
      OR json_type(b.value,'$.kind') IS NOT 'text'
      OR json_type(b.value,'$.md') IS NOT 'text'
      OR EXISTS(SELECT 1 FROM json_each(b.value) WHERE key NOT IN ('id','kind','md'))
    END
  );
  SELECT RAISE(ABORT,'PUBLIC_SLOT') WHERE EXISTS(
    SELECT 1 FROM json_tree(NEW.body) AS t
    WHERE t.key IS NOT NULL AND replace(replace(lower(CAST(t.key AS TEXT)),'_',''),'-','') IN (
      'answer','answers','answerkey','analysis','analysismd','rubric','rubricmd',
      'hint','hints','hintmd','solution','solutionmd','correct','iscorrect',
      'secret','hiddentests','hiddentestcases'
    )
  );
  SELECT RAISE(ABORT,'PUBLIC_SLOT') WHERE EXISTS(
    SELECT 1 FROM json_tree(NEW.body) AS t
    WHERE t.type = 'text' AND (
      (instr(t.value,'[[') > 0 AND instr(t.value,']]') > instr(t.value,'[[') AND trim(substr(t.value, instr(t.value,'[[')+2, instr(t.value,']]')-instr(t.value,'[[')-2)) != '')
      OR instr(lower(t.value),'artifacts_principal/') > 0
      OR replace(replace(replace(replace(lower(t.value), char(10), ''), char(13), ''), char(9), ''), ' ', '') GLOB '*:::answer*'
      OR replace(replace(replace(replace(lower(t.value), char(10), ''), char(13), ''), char(9), ''), ' ', '') GLOB '*:::analysis*'
      OR replace(replace(replace(replace(lower(t.value), char(10), ''), char(13), ''), char(9), ''), ' ', '') GLOB '*:::rubric*'
      OR replace(replace(replace(replace(lower(t.value), char(10), ''), char(13), ''), char(9), ''), ' ', '') GLOB '*:::explain*'
      OR replace(replace(replace(replace(lower(t.value), char(10), ''), char(13), ''), char(9), ''), ' ', '') GLOB '*:::hint*'
      OR replace(replace(replace(replace(lower(t.value), char(10), ''), char(13), ''), char(9), ''), ' ', '') GLOB '*:::solution*'
      OR instr(lower(t.value),'&lbrack;&lbrack;') > 0
      OR instr(t.value,'&#91;&#91;') > 0
      OR instr(lower(t.value),'&#x5b;&#x5b;') > 0
      OR instr(replace(replace(replace(char(10) || lower(replace(t.value, char(13), '')), char(10) || char(9), char(10)), char(10) || '  ', char(10)), char(10) || ' ', char(10)), char(10) || '- [x]') > 0
      OR instr(replace(replace(replace(char(10) || lower(replace(t.value, char(13), '')), char(10) || char(9), char(10)), char(10) || '  ', char(10)), char(10) || ' ', char(10)), char(10) || '* [x]') > 0
      OR instr(replace(replace(replace(char(10) || lower(replace(t.value, char(13), '')), char(10) || char(9), char(10)), char(10) || '  ', char(10)), char(10) || ' ', char(10)), char(10) || '+ [x]') > 0
      OR replace(replace(replace(char(10) || lower(replace(t.value, char(13), '')), char(10) || char(9), char(10)), char(10) || '  ', char(10)), char(10) || ' ', char(10)) GLOB '*' || char(10) || '[0-9]*. [[]x[]]*'
    )
  );
END;`,
  )
  .join('\n')}
CREATE TABLE IF NOT EXISTS knowledge_edges(
  space_id TEXT,
  src TEXT,
  dst TEXT,
  kind TEXT CHECK(kind IN ('Contains','Derives','Explains','Assesses','Contrasts','Anchors')),
  PRIMARY KEY(space_id, src, dst, kind),
  FOREIGN KEY(space_id, src) REFERENCES entities ON DELETE CASCADE,
  FOREIGN KEY(space_id, dst) REFERENCES entities ON DELETE CASCADE
) STRICT;
DROP TRIGGER IF EXISTS dag;
CREATE TRIGGER dag BEFORE INSERT ON knowledge_edges
WHEN NEW.kind IN ('Contains','Derives','Assesses') BEGIN
  SELECT RAISE(ABORT,'CYCLE') WHERE NEW.src = NEW.dst OR EXISTS(
    WITH RECURSIVE reachable(id) AS (
      SELECT NEW.dst
      UNION
      SELECT e.dst FROM knowledge_edges e JOIN reachable r ON e.src = r.id
      WHERE e.space_id = NEW.space_id AND e.kind IN ('Contains','Derives','Assesses')
    )
    SELECT 1 FROM reachable WHERE id = NEW.src
  );
END;
DROP TRIGGER IF EXISTS immutable_edge;
CREATE TRIGGER immutable_edge BEFORE UPDATE ON knowledge_edges BEGIN
  SELECT RAISE(ABORT,'REINSERT_EDGE');
END;
CREATE TABLE IF NOT EXISTS entity_revisions(
  space_id TEXT,
  id TEXT,
  rev TEXT,
  body TEXT NOT NULL,
  parent_rev TEXT,
  PRIMARY KEY(space_id, id, rev)
) STRICT;
CREATE TABLE IF NOT EXISTS snapshot_locks(
  lock_id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  rev TEXT NOT NULL,
  errata_epoch INTEGER NOT NULL DEFAULT 0,
  weights TEXT NOT NULL,
  public TEXT NOT NULL,
  restricted TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS lock_concepts(
  lock_id TEXT REFERENCES snapshot_locks(lock_id),
  concept TEXT,
  PRIMARY KEY(lock_id, concept)
) STRICT;
DROP TRIGGER IF EXISTS locked_delete;
CREATE TRIGGER locked_delete BEFORE DELETE ON snapshot_locks BEGIN SELECT RAISE(ABORT,'LOCKED');END;
DROP TRIGGER IF EXISTS locked_replace;
CREATE TRIGGER locked_replace BEFORE INSERT ON snapshot_locks
WHEN EXISTS(SELECT 1 FROM snapshot_locks WHERE lock_id = NEW.lock_id) BEGIN SELECT RAISE(ABORT,'LOCKED');END;
DROP TRIGGER IF EXISTS immutable_lock;
CREATE TRIGGER immutable_lock BEFORE UPDATE ON snapshot_locks BEGIN SELECT RAISE(ABORT,'LOCKED');END;`;

export function ensureL1Columns(db) {
  const entCols = new Set(db.prepare('PRAGMA table_info(entities)').all().map((c) => c.name));
  if (entCols.size > 0 && !entCols.has('lifecycle')) {
    db.exec("ALTER TABLE entities ADD COLUMN lifecycle TEXT NOT NULL DEFAULT 'active' CHECK(lifecycle IN ('incubating','active','deprecated'))");
  }
  if (entCols.size > 0 && !entCols.has('superseded_by')) {
    db.exec('ALTER TABLE entities ADD COLUMN superseded_by TEXT');
  }
  const revCols = new Set(db.prepare('PRAGMA table_info(entity_revisions)').all().map((c) => c.name));
  if (revCols.size > 0 && !revCols.has('parent_rev')) {
    db.exec('ALTER TABLE entity_revisions ADD COLUMN parent_rev TEXT');
  }
}

let savepointSeq = 0;
export function transaction(db, f) {
  const nested = Boolean(db.inTransaction);
  const sp = nested ? `oc_sp_${++savepointSeq}` : null;
  db.exec(nested ? `SAVEPOINT ${sp}` : 'BEGIN IMMEDIATE');
  try {
    const r = f();
    db.exec(nested ? `RELEASE SAVEPOINT ${sp}` : 'COMMIT');
    return r;
  } catch (e) {
    db.exec(nested ? `ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}` : 'ROLLBACK');
    throw e;
  }
}

function assertCleanPublicString(text, label = 'ANSWER_LEAK') {
  if (
    typeof text !== 'string' ||
    /artifacts_principal\//i.test(text) ||
    stemMdLeaksAnswers(text) ||
    SEMANTIC_LEAK_MARKER_RE.test(text) ||
    /:::[\s\u00a0]*(?:answer|analysis|explain|rubric|hint|solution)\b/i.test(text)
  ) {
    throw new Error(label);
  }
}

function sanitizeTextList(items, label) {
  return items.map((item) => {
    const text = typeof item === 'string' ? item : item?.text;
    assertCleanPublicString(text, label);
    return { text };
  });
}

function assertNoForbiddenPublicKeys(node) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) assertNoForbiddenPublicKeys(item);
    return;
  }
  for (const [k, v] of Object.entries(node)) {
    if (FORBIDDEN_PUBLIC_KEY_RE.test(k)) throw new Error('ANSWER_LEAK');
    if (typeof v === 'string') assertCleanPublicString(v, 'ANSWER_LEAK');
    else assertNoForbiddenPublicKeys(v);
  }
}

export function split(q) {
  const stemMd = typeof q.stemMd === 'string' && (q.type === 'lecture' || q.type === 'memo' || q.type === 'course')
    ? q.stemMd
    : studentStemMd(q);
  assertCleanPublicString(stemMd, 'ANSWER_LEAK');
  const pub = { type: q.type, stemMd };
  if (q.title !== undefined) {
    assertCleanPublicString(q.title, 'ANSWER_LEAK');
    pub.title = q.title;
  }
  if (q.options) pub.options = sanitizeTextList(q.options, 'OPTION');
  if (q.prompts) pub.prompts = sanitizeTextList(q.prompts, 'PROMPT');
  if (q.items) pub.items = sanitizeTextList(q.items, 'ITEM');
  if (Number.isInteger(q.blankCount) && q.blankCount > 0) pub.blankCount = q.blankCount;
  if (Array.isArray(q.blocks)) {
    pub.blocks = q.blocks.map((b, idx) => {
      assertCleanPublicString(b?.md ?? '', 'ANSWER_LEAK');
      return { id: String(b?.id ?? `b${idx}`), kind: String(b?.kind ?? 'paragraph'), md: b.md };
    });
  }
  assertNoForbiddenPublicKeys(pub);
  return [JSON.stringify(pub), JSON.stringify(q)];
}

function checkRubric(q) {
  if (!q || typeof q !== 'object') return;
  for (const [key, value] of Object.entries(q)) {
    if (ABSOLUTE_RUBRIC_POINT_KEY_RE.test(key)) throw new Error('ABSOLUTE_POINTS');
    checkRubric(value);
  }
  if (Array.isArray(q.criteria) && q.criteria.length > 0) {
    const bps = q.criteria.map((c) => c?.weightBp);
    if (bps.some((bp) => bp !== undefined)) {
      if (!bps.every((w) => Number.isInteger(w) && w > 0 && w <= 10000) || bps.reduce((a, b) => a + b, 0) !== 10000) {
        throw new Error('RUBRIC_WEIGHTS');
      }
    }
  }
}

export function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.items)) {
    throw new Error('INVALID_MANIFEST');
  }
  const ids = new Set();
  for (const item of manifest.items) {
    if (!item || typeof item.id !== 'string' || !item.id.trim() || ids.has(item.id)) {
      throw new Error('INVALID_MANIFEST');
    }
    ids.add(item.id);
    if (item.weightBp !== undefined && (!Number.isInteger(item.weightBp) || item.weightBp < 0)) {
      throw new Error('INVALID_MANIFEST');
    }
    if (item.publishAtMs !== undefined && item.publishAtMs !== null && !Number.isSafeInteger(item.publishAtMs)) {
      throw new Error('INVALID_MANIFEST');
    }
  }
  for (const item of manifest.items) {
    if (item.parentId !== undefined && item.parentId !== null) {
      if (!ids.has(item.parentId) || item.parentId === item.id) throw new Error('INVALID_MANIFEST_TREE');
      let cur = item.parentId;
      const seen = new Set([item.id]);
      while (cur) {
        if (seen.has(cur)) throw new Error('MANIFEST_CYCLE');
        seen.add(cur);
        cur = manifest.items.find((x) => x.id === cur)?.parentId ?? null;
      }
    }
  }
  return manifest;
}

export function save(db, space, id, q, opts = {}) {
  checkRubric(q.rubric);
  const lifecycle = opts.lifecycle ?? q.lifecycle ?? 'active';
  if (!LIFECYCLES.has(lifecycle)) throw new Error('INVALID_LIFECYCLE');
  const [pub, body] = split(q);
  const rev = createHash('sha256').update(body).digest('hex');
  return transaction(db, () => {
    ensureL1Columns(db);
    const prev = db.prepare('SELECT rev FROM entities WHERE space_id=? AND id=?').get(space, id)?.rev ?? null;
    db.prepare(
      'INSERT INTO entities(space_id,id,rev,lifecycle,superseded_by) VALUES(?,?,?,?,?) ON CONFLICT(space_id,id) DO UPDATE SET rev=excluded.rev,lifecycle=excluded.lifecycle,superseded_by=excluded.superseded_by',
    ).run(space, id, rev, lifecycle, opts.supersededBy ?? null);
    db.prepare('INSERT OR IGNORE INTO entity_revisions(space_id,id,rev,body,parent_rev) VALUES(?,?,?,?,?)').run(
      space,
      id,
      rev,
      body,
      prev && prev !== rev ? prev : null,
    );
    const stmt = db.prepare('INSERT OR REPLACE INTO entity_components(space_id,id,slot,body) VALUES(?,?,?,?)');
    stmt.run(space, id, 'public', pub);
    stmt.run(space, id, 'restricted', body);
    if (q.manifest !== undefined) {
      validateManifest(q.manifest);
      stmt.run(space, id, 'manifest', JSON.stringify(q.manifest));
      db.prepare("DELETE FROM knowledge_edges WHERE space_id=? AND src=? AND kind='Contains'").run(space, id);
      const edgeStmt = db.prepare('INSERT OR IGNORE INTO knowledge_edges(space_id,src,dst,kind) VALUES(?,?,?,?)');
      for (const item of q.manifest.items) {
        if (item.entityId && item.entityId !== id) {
          const targetExists = db
            .prepare('SELECT 1 FROM entities WHERE space_id=? AND id=?')
            .get(space, item.entityId);
          if (targetExists) edgeStmt.run(space, id, item.entityId, 'Contains');
        }
      }
    }
    return rev;
  });
}

export function linkEdge(db, space, src, dst, kind) {
  if (!EDGE_KINDS.has(kind)) throw new Error('INVALID_EDGE_KIND');
  db.prepare('INSERT INTO knowledge_edges(space_id,src,dst,kind) VALUES(?,?,?,?)').run(space, src, dst, kind);
}

export function deprecateEntity(db, space, id, supersededBy = null) {
  return transaction(db, () => {
    ensureL1Columns(db);
    const info = db
      .prepare("UPDATE entities SET lifecycle='deprecated', superseded_by=? WHERE space_id=? AND id=?")
      .run(supersededBy, space, id);
    if (info.changes !== 1) throw new Error('ENTITY_NOT_FOUND');
    if (supersededBy) {
      db.prepare('INSERT OR IGNORE INTO knowledge_edges(space_id,src,dst,kind) VALUES(?,?,?,?)').run(
        space,
        supersededBy,
        id,
        'Derives',
      );
    }
  });
}

export function lock(db, from, id, to, key, weights, pool) {
  if (!weights.every((w) => Number.isInteger(w) && w > 0 && w <= 10000) || weights.reduce((a, b) => a + b, 0) !== 10000) {
    throw new Error('WEIGHTS');
  }
  return transaction(db, () => {
    ensureL1Columns(db);
    const entityRow = db.prepare('SELECT rev FROM entities WHERE space_id=? AND id=?').get(from, id);
    if (!entityRow) throw new Error('ENTITY_NOT_FOUND');
    const { rev } = entityRow;
    const get = (slot) =>
      db.prepare('SELECT body FROM entity_components WHERE space_id=? AND id=? AND slot=?').get(from, id, slot).body;
    const body = get('restricted');
    const pub = get('public');
    if (createHash('sha256').update(body).digest('hex') !== rev || split(JSON.parse(body))[0] !== pub) {
      throw new Error('REVISION_MISMATCH');
    }
    checkRubric(JSON.parse(body).rubric);
    const assertNoPrivatePoolRef = (value) => {
      if (typeof value === 'string') {
        if (/artifacts_principal\//i.test(value)) throw new Error('INVALID_MEDIA');
      } else if (value && typeof value === 'object') {
        Object.values(value).forEach(assertNoPrivatePoolRef);
      }
    };
    assertNoPrivatePoolRef(JSON.parse(body));
    if (from !== to) {
      const inspect = (value) => {
        if (typeof value === 'string') {
          const rest = value.replace(/!\[[^\]]*\]\(media_public\/([a-f0-9]{64})\)/g, (_, mediaKey) => {
            if (
              !pool ||
              pool.workspace !== db ||
              createHash('sha256').update(pool.get(null, { actor: null, key: mediaKey })).digest('hex') !== mediaKey
            ) {
              throw new Error('UNMATERIALIZED_MEDIA');
            }
            return '';
          });
          if (/!\[|<img\b|artifacts_principal\/|media_public\//i.test(rest)) throw new Error('INVALID_MEDIA');
        } else if (value && typeof value === 'object') {
          Object.values(value).forEach(inspect);
        }
      };
      inspect(JSON.parse(body));
      db.prepare('INSERT OR IGNORE INTO entity_revisions(space_id,id,rev,body,parent_rev) VALUES(?,?,?,?,NULL)').run(
        to,
        id,
        rev,
        body,
      );
      if (db.prepare('SELECT body FROM entity_revisions WHERE space_id=? AND id=? AND rev=?').get(to, id, rev)?.body !== body) {
        throw new Error('REVISION_COLLISION');
      }
    }
    db.prepare(
      'INSERT INTO snapshot_locks(lock_id,space_id,rev,errata_epoch,weights,public,restricted) VALUES(?,?,?,0,?,?,?)',
    ).run(key, to, rev, JSON.stringify(weights), pub, body);
    db.prepare(
      `WITH RECURSIVE deps(id) AS (
        SELECT dst FROM knowledge_edges WHERE space_id=? AND src=? AND kind='Assesses'
        UNION
        SELECT e.dst FROM knowledge_edges e JOIN deps d ON e.src=d.id WHERE e.space_id=? AND e.kind='Derives'
      )
      INSERT INTO lock_concepts(lock_id,concept) SELECT ?,id FROM deps`,
    ).run(from, id, from, key);
  });
}

export function compileSlots(md) {
  const { units, issues } = parseDocument(md);
  if (issues.some((x) => x.severity === 'error')) throw new Error('INVALID_DSL');
  return units.flatMap((unit) =>
    unit.questions.map((q) => {
      const [student, teacher] = split(q);
      return { id: q.id, unit: unit.id, public: JSON.parse(student), restricted: JSON.parse(teacher) };
    }),
  );
}
