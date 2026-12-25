import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { compileSlots as compileDsl, publicQuestionFields, SlotCompilationError, stemMdLeaksAnswers, studentStemMd } from '@tutor/md-dsl';
import { z } from 'zod';
import { fieldRegistry } from '../ownclass-l0/registry.js';
import { materializeMedia } from './lock-media.mjs';
import { transactionScope } from './transaction.mjs';
import { assertPaperChild, assertWeights, ensureBranchColumns, lockItemsSchema, paperManifest } from './lock-paper.mjs';
import { appendRevision, legacyLockOwner, readRevisionPaper } from './locked-revisions.mjs';

const LIFECYCLES = new Set(['incubating', 'active', 'deprecated']);
const EDGE_KINDS = new Set(['Contains', 'Derives', 'Explains', 'Assesses', 'Contrasts', 'Anchors']);
const FORBIDDEN_PUBLIC_KEY_RE =
  /^(answers?|analysis(?:Md)?|rubric|hints?|solution(?:Md)?|correct|isCorrect|answerKey|secret|hiddenTestCases|variants?Md|referenceMd|sourceMd|distractor|pairs|sequence)$/i;
const SEMANTIC_LEAK_MARKER_RE = /\[\[[^\]]*[^\s\]][^\]]*\]\]|&(?:lbrack|#91|#x5b);\s*&(?:lbrack|#91|#x5b);|^\s*(?:[-*+]|\d+\.)\s+\[[xX]\]|:::[\s\u00a0]*(?:answer|analysis|explain|rubric|hint|solution)\b/im;
const ABSOLUTE_RUBRIC_POINT_KEY_RE = /^(points|absolute_?score|full_?marks|max_?score|score)$/i;

// 直接执行 SQL 也必须拦住嵌套原稿和未知键。新增题面字段沿用 L0 的同一份白名单。
function invalidPublicValue(schema, node) {
  const type = node + '.type';
  const value = node + '.value';
  if (schema.anyOf) return '(' + schema.anyOf.map((s) => invalidPublicValue(s, node)).join(' AND ') + ')';
  if (schema.enum) return `(${type} != 'text' OR ${value} NOT IN ('${schema.enum.join("','")}'))`;
  const inner = node + 'x';
  switch (schema.type) {
    case 'integer': return `(${type} != 'integer' OR ${value} NOT BETWEEN ${schema.minimum} AND ${schema.maximum})`;
    case 'string': return `(${type} != 'text' OR length(${value}) < ${schema.minLength ?? 0})`;
    case 'boolean': return `${type} NOT IN ('true','false')`;
    case 'null': return `${type} != 'null'`;
    case 'array': return `CASE WHEN ${type} != 'array' THEN 1 ELSE json_array_length(${value}) < ${schema.minItems ?? 0}
      OR EXISTS(SELECT 1 FROM json_each(${value}) ${inner} WHERE ${invalidPublicValue(schema.items, inner)}) END`;
    case 'object': {
      const missing = schema.required.map((k) => `json_type(${value},'$.${k}') IS NULL`);
      const fields = Object.entries(schema.properties).map(([k, v]) => `WHEN '${k}' THEN ${invalidPublicValue(v, inner)}`);
      return `CASE WHEN ${type} != 'object' THEN 1 ELSE ${missing.join(' OR ')}
        OR EXISTS(SELECT 1 FROM json_each(${value}) ${inner} WHERE CASE ${inner}.key ${fields.join(' ')} ELSE 1 END) END`;
    }
    default: throw new Error('COMPONENT_SHAPE');
  }
}

const publicRules = componentVariants(fieldRegistry.components.public.versions[2].body);
const extendedKeys = ['matchingOptions', 'orderingItems', 'materialRefs', 'materials', 'groups', 'wordMin', 'wordMax'];
const invalidExtension = extendedKeys.map((key) => {
  const variants = publicRules.filter((rule) => Object.hasOwn(rule.properties, key));
  const types = variants.flatMap(({ properties: { type } }) => type.enum ?? [type.const]);
  return `WHEN '${key}' THEN json_extract(NEW.body,'$.type') NOT IN ('${types.join("','")}')
    OR ${invalidPublicValue(variants[0].properties[key], 'field')}`;
}).join('\n');

const projectionOrigin = `CREATE TABLE IF NOT EXISTS entity_projection_origin(
  space_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  rev TEXT NOT NULL,
  PRIMARY KEY(space_id,entity_id),
  FOREIGN KEY(space_id,entity_id) REFERENCES entities(space_id,id) ON DELETE CASCADE
) STRICT;`;

export const assets = `
CREATE TABLE IF NOT EXISTS entities(
  space_id TEXT,
  id TEXT,
  rev TEXT NOT NULL,
  lifecycle TEXT NOT NULL DEFAULT 'active' CHECK(lifecycle IN ('incubating','active','deprecated')),
  superseded_by TEXT,
  component_schema_version INTEGER NOT NULL DEFAULT 2 CHECK(component_schema_version = 2),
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
${projectionOrigin}
CREATE TRIGGER IF NOT EXISTS protect_projection_insert BEFORE INSERT ON entity_projection_origin
BEGIN SELECT RAISE(ABORT,'IMMUTABLE');END;
CREATE TRIGGER IF NOT EXISTS protect_projection_update BEFORE UPDATE ON entity_projection_origin
BEGIN SELECT RAISE(ABORT,'IMMUTABLE');END;
CREATE TRIGGER IF NOT EXISTS retire_projection AFTER UPDATE OF rev ON entities
BEGIN DELETE FROM entity_projection_origin WHERE space_id=OLD.space_id AND entity_id=OLD.id;END;
CREATE TRIGGER IF NOT EXISTS component_version_insert BEFORE INSERT ON entities
WHEN NEW.component_schema_version IS NOT 2 BEGIN SELECT RAISE(ABORT,'SCHEMA_VERSION'); END;
CREATE TRIGGER IF NOT EXISTS component_version_update BEFORE UPDATE ON entities
WHEN NEW.component_schema_version IS NOT 2 AND (
  NEW.component_schema_version IS NOT 0 OR OLD.component_schema_version IS NOT 0
  OR OLD.space_id IS NOT NEW.space_id OR OLD.id IS NOT NEW.id OR OLD.rev IS NOT NEW.rev
) BEGIN SELECT RAISE(ABORT,'SCHEMA_VERSION'); END;
${['INSERT', 'UPDATE']
  .map(
    (op) => `
DROP TRIGGER IF EXISTS public_shape_${op};
CREATE TRIGGER public_shape_${op} BEFORE ${op} ON entity_components
WHEN NEW.slot='public' BEGIN
  SELECT RAISE(ABORT,'PUBLIC_SLOT') WHERE instr(NEW.body,char(0))>0 OR NOT json_valid(NEW.body)
    OR json_type(NEW.body) IS NOT 'object';
  SELECT RAISE(ABORT,'PUBLIC_SLOT') WHERE
    json_type(NEW.body,'$.type') IS NOT 'text'
    OR json_type(NEW.body,'$.stemMd') IS NOT 'text'
    OR EXISTS(
      SELECT 1 FROM json_each(NEW.body)
      GROUP BY key
      HAVING count(*) > 1
        OR key NOT IN ('type','stemMd','options','prompts','items','blankCount','slotDefs','title','blocks','lifecycle',
                       '${extendedKeys.join("','")}')
    )
    OR COALESCE(json_type(NEW.body,'$.options'),'array') != 'array'
    OR COALESCE(json_type(NEW.body,'$.prompts'),'array') != 'array'
    OR COALESCE(json_type(NEW.body,'$.items'),'array') != 'array'
    OR COALESCE(json_type(NEW.body,'$.blocks'),'array') != 'array'
    OR COALESCE(json_type(NEW.body,'$.slotDefs'),'array') != 'array';
  SELECT RAISE(ABORT,'PUBLIC_SLOT') WHERE EXISTS(
    SELECT 1 FROM json_each(NEW.body) field WHERE CASE field.key ${invalidExtension} ELSE 0 END
  ) OR EXISTS(
    SELECT 1 FROM json_tree(NEW.body) WHERE typeof(key)='text' GROUP BY parent,key HAVING count(*)>1
  );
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
      'secret','hiddentests','hiddentestcases','distractor','sourcemd','variantsmd','referencemd','pairs','sequence'
    )
  );
  SELECT RAISE(ABORT,'PUBLIC_SLOT') WHERE EXISTS(
    SELECT 1 FROM json_tree(NEW.body) AS t
    WHERE t.type = 'text' AND (
      (instr(t.value,'[[') > 0 AND instr(t.value,']]') > instr(t.value,'[[') AND trim(substr(t.value, instr(t.value,'[[')+2, instr(t.value,']]')-instr(t.value,'[[')-2)) != '')
      OR instr(lower(t.value),'artifacts_principal/') > 0
      OR replace(replace(replace(replace(lower(t.value), char(10), ''), char(13), ''), char(9), ''), ' ', '') GLOB '*:::variant*'
      OR replace(replace(replace(replace(lower(t.value), char(10), ''), char(13), ''), char(9), ''), ' ', '') GLOB '*distractor=*'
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
${lockItemsSchema}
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

// 只忽略 SQL 的书写差异，原表的列、约束和字符串常量必须完整匹配。
function ddlTokens(sql) {
  return sql.match(/'(?:[^']|'')*'|\w+|[^\s]/g).map((t) => t.startsWith("'") ? t : t.toLowerCase()).join(' ');
}

// 24ffa5c1 只存两槽。95461de0 新建三槽，但对旧表只补实体列，不扩展槽位。
const componentTable = (slots) => ddlTokens(`CREATE TABLE entity_components(
  space_id TEXT,id TEXT,slot TEXT CHECK(slot IN (${slots})),body TEXT NOT NULL,
  PRIMARY KEY(space_id,id,slot),FOREIGN KEY(space_id,id) REFERENCES entities ON DELETE CASCADE) STRICT`);
const dualSlots = componentTable("'public','restricted'");
const tripleSlots = componentTable("'public','restricted','manifest'");
const projectionTable = ddlTokens(projectionOrigin.replace('IF NOT EXISTS ', '').slice(0, -1));
const entityTable = (extra) => ddlTokens(`CREATE TABLE entities(
  space_id TEXT,id TEXT,rev TEXT NOT NULL,${extra} PRIMARY KEY(space_id,id)) STRICT`);
const lifecycleFields = "lifecycle TEXT NOT NULL DEFAULT 'active' CHECK(lifecycle IN ('incubating','active','deprecated')),superseded_by TEXT,";
const originalEntities = entityTable('');
const legacyEntities = entityTable(lifecycleFields);
const upgradedEntities = entityTable(lifecycleFields + 'component_schema_version INTEGER NOT NULL DEFAULT 0 CHECK(component_schema_version IN (0,2)),');
const currentEntities = entityTable(lifecycleFields + 'component_schema_version INTEGER NOT NULL DEFAULT 2 CHECK(component_schema_version = 2),');

// 仅复用本连接的固定查询语句。每次都重读表定义和正文，包括事务内的变更。
const componentReads = new WeakMap();

function prepareComponentRead(db, sql) {
  if (!componentReads.has(db)) componentReads.set(db, new Map());
  const statements = componentReads.get(db);
  if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
  return statements.get(sql);
}

function componentLayout(db) {
  const tables = prepareComponentRead(db, `SELECT name,sql FROM sqlite_schema WHERE type='table'
    AND name IN ('entities','entity_components','entity_projection_origin','snapshot_lock_items')`).all();
  if (!tables.length) return null;
  const ddl = Object.fromEntries(tables.map(({ name, sql }) => [name, ddlTokens(sql)]));
  const origin = Boolean(ddl.entity_projection_origin);
  if (origin && ddl.entity_projection_origin !== projectionTable) throw new Error('LEGACY_SOURCE');
  const bound = Boolean(ddl.snapshot_lock_items);
  const dual = ddl.entity_components === dualSlots;
  if (!dual && ddl.entity_components !== tripleSlots) throw new Error('LEGACY_SOURCE');
  if (!dual && ddl.entities === currentEntities) return { dual, origin, bound, versioned: true, legacy: false };
  if (ddl.entities === upgradedEntities) return { dual, origin, bound, versioned: true, legacy: true };
  if (ddl.entities === legacyEntities || (dual && ddl.entities === originalEntities)) {
    return { dual, versioned: false, legacy: true };
  }
  throw new Error('LEGACY_SOURCE');
}

export function prepareComponentSchema(db) {
  const layout = componentLayout(db);
  if (layout?.versioned && !layout.origin && !layout.bound) rememberOriginalProjections(db);
  if (!layout || layout.versioned) return;
  ensureL1Columns(db);
  db.exec('ALTER TABLE entities ADD COLUMN component_schema_version INTEGER NOT NULL DEFAULT 0 CHECK(component_schema_version IN (0,2))');
}

// 旧 v2 已有字数、排序和材料等受限字段，但当时的公开投影没有它们。
// 只在首次安装锁卷表的事务内核对原文并登记来源，之后只能随实体重存或删除而撤销。
function rememberOriginalProjections(db) {
  db.exec(projectionOrigin);
  const insert = db.prepare('INSERT INTO entity_projection_origin(space_id,entity_id,rev) VALUES(?,?,?)');
  const candidates = db.prepare(`SELECT e.space_id,e.id,e.rev,p.body AS pub,r.body AS raw
    FROM entities e JOIN entity_revisions r USING(space_id,id,rev)
    JOIN entity_components p ON p.space_id=e.space_id AND p.id=e.id AND p.slot='public'
    JOIN entity_components s ON s.space_id=e.space_id AND s.id=e.id AND s.slot='restricted'
    WHERE e.component_schema_version=2 AND r.body=s.body
      AND (${extendedKeys.map((key) => `instr(s.body,'"${key}":')>0`).join(' OR ')})`);
  for (const row of candidates.iterate()) {
    try {
      const q = assertComponent('restricted', JSON.parse(row.raw));
      if (!extendedKeys.some((key) => Object.hasOwn(q, key)) || JSON.stringify(q) !== row.raw ||
          createHash('sha256').update(row.raw).digest('hex') !== row.rev ||
          JSON.stringify(projectPublic(q, false, undefined, true)) !== row.pub) continue;
    } catch {
      // 损坏的旧行不取得兼容资格，继续由读取端逐行拒绝。
      continue;
    }
    insert.run(row.space_id, row.id, row.rev);
  }
}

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
  ensureBranchColumns(db);
}

// 同一批场次会反复读取相同公开原文。只在本连接最外层事务内复用通过的文本检查。
const checkedLockTexts = new WeakMap();
const MAX_CHECKED_TEXTS = 64;
const MAX_CHECKED_LENGTH = 2048;

let savepointSeq = 0;
export function transaction(db, f) {
  return transactionScope(db, () => sqlTransaction(db, f));
}

function sqlTransaction(db, f) {
  const nested = Boolean(db.inTransaction ?? db.isTransaction);
  const sp = nested ? `oc_sp_${++savepointSeq}` : null;
  db.exec(nested ? `SAVEPOINT ${sp}` : 'BEGIN IMMEDIATE');
  const ownsChecks = !checkedLockTexts.has(db);
  if (ownsChecks) checkedLockTexts.set(db, new Set());
  try {
    const r = f();
    db.exec(nested ? `RELEASE SAVEPOINT ${sp}` : 'COMMIT');
    return r;
  } catch (e) {
    db.exec(nested ? `ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}` : 'ROLLBACK');
    throw e;
  } finally {
    if (ownsChecks) checkedLockTexts.delete(db);
  }
}

function assertCleanPublicString(text, label = 'ANSWER_LEAK', checked) {
  if (
    typeof text !== 'string' ||
    /artifacts_principal\//i.test(text) ||
    (!checked?.has(text) && stemMdLeaksAnswers(text)) ||
    SEMANTIC_LEAK_MARKER_RE.test(text) ||
    /:::[\s\u00a0]*(?:answer|analysis|explain|rubric|hint|solution|variant)\b|\bdistractor\s*=/i.test(text)
  ) {
    throw new Error(label);
  }
  // 只保留需要解析 Markdown 的短文本。超过上限仍逐次验证。
  if (checked && checked.size < MAX_CHECKED_TEXTS && text.length <= MAX_CHECKED_LENGTH && /[\[&]/.test(text)) {
    checked.add(text);
  }
}

function sanitizeTextList(items, label, checked) {
  return items.map((item) => {
    const text = typeof item === 'string' ? item : item?.text;
    assertCleanPublicString(text, label, checked);
    return { text };
  });
}

function assertNoForbiddenPublicKeys(node, checked) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) assertNoForbiddenPublicKeys(item, checked);
    return;
  }
  for (const [k, v] of Object.entries(node)) {
    if (FORBIDDEN_PUBLIC_KEY_RE.test(k)) throw new Error('ANSWER_LEAK');
    if (typeof v === 'string') assertCleanPublicString(v, 'ANSWER_LEAK', checked);
    else assertNoForbiddenPublicKeys(v, checked);
  }
}

function projectPublic(q, originalPair = false, checked, legacy = false) {
  let stemMd = !originalPair && (q.type === 'lecture' || q.type === 'memo' || q.type === 'course')
    ? q.stemMd
    : studentStemMd(q);
  // 旧讲义的正文可能带有说明干扰项的作者注释。全文留在受限槽，公开正文不传出这类注释。
  if (q.type === 'lecture' && (q.fullUnitMarkdown || q.fullMarkdown || q.rawSharedMarkdown)) {
    stemMd = stemMd.replace(/<!--[\s\S]*?-->/g, (note) => /\bdistractor\s*=|:::\s*variant\b/i.test(note) ? '' : note);
  }
  assertCleanPublicString(stemMd, 'ANSWER_LEAK', checked);
  const pub = { type: q.type, stemMd };
  if (!originalPair && q.title !== undefined) {
    assertCleanPublicString(q.title, 'ANSWER_LEAK', checked);
    pub.title = q.title;
  }
  if (q.options) pub.options = sanitizeTextList(q.options, 'OPTION', checked);
  if (originalPair) return pub;
  if (q.prompts) pub.prompts = sanitizeTextList(q.prompts, 'PROMPT', checked);
  if (q.items) pub.items = sanitizeTextList(q.items, 'ITEM', checked);
  if (Number.isInteger(q.blankCount) && q.blankCount > 0) pub.blankCount = q.blankCount;
  if (Array.isArray(q.blocks)) {
    pub.blocks = q.blocks.map((b, idx) => {
      assertCleanPublicString(b?.md ?? '', 'ANSWER_LEAK', checked);
      return { id: b.id ?? `b${idx}`, kind: b.kind ?? 'paragraph', md: b.md };
    });
  }
  if (!legacy && (q.materialRefs || q.materials || q.groups || q.orderingItems || q.matchingOptions ||
    q.wordMin !== undefined || q.wordMax !== undefined)) Object.assign(pub, publicQuestionFields(q));
  return pub;
}

export function split(q) {
  assertComponent('restricted', q);
  const pub = assertComponent('public', projectPublic(q));
  return [JSON.stringify(pub), JSON.stringify(q)];
}

function checkRubric(q) {
  if (!q || typeof q !== 'object') return;
  for (const [key, value] of Object.entries(q)) {
    if (ABSOLUTE_RUBRIC_POINT_KEY_RE.test(key)) throw new Error('ABSOLUTE_POINTS');
    checkRubric(value);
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

const validators = new WeakMap();

function componentVariants(schema) {
  return schema.anyOf && Object.keys(schema).length === 1 ? schema.anyOf.flatMap(componentVariants) : [schema];
}

function compileComponent(schema) {
  const groups = new Map();
  if (schema.anyOf) {
    // 只按声明中必填的 type 分组。同一类型的所有分支仍共同校验，不能丢掉任何外层约束。
    for (const variant of componentVariants(schema)) {
      const tag = variant.properties?.type;
      const types = tag?.enum ?? [tag?.const];
      if (variant.type !== 'object' || !variant.required?.includes('type') ||
          !types.every((type) => typeof type === 'string')) {
        groups.clear();
        break;
      }
      for (const type of types) {
        if (!groups.has(type)) groups.set(type, []);
        groups.get(type).push(variant);
      }
    }
  }
  if (!groups.size) {
    const validator = z.fromJSONSchema(schema);
    return (body) => validator.safeParse(body).success;
  }
  // 按声明对象复用校验器。一个枚举可以对应多个题型，同一题型也可能有多个合法分支。
  const compiled = new WeakMap();
  return (body) => {
    const variants = groups.get(body?.type);
    if (!variants) return false;
    for (const variant of variants) {
      // 缺少必填键的分支不可能匹配。普通讲义无需为带 questions 的试卷展开全部题型。
      if (variants.length > 1 && variant.required.some((key) => !Object.hasOwn(body, key))) continue;
      if (!compiled.has(variant)) compiled.set(variant, z.fromJSONSchema(variant));
      if (compiled.get(variant).safeParse(body).success) return true;
    }
    return false;
  };
}

function componentVersions(slot) {
  if (typeof slot !== 'string' || !Object.hasOwn(fieldRegistry.components, slot)) throw new Error('COMPONENT_SLOT');
  return fieldRegistry.components[slot].versions;
}

// 先检查原对象。JSON.stringify 会跳过隐藏属性、数组上的附加键和 undefined，也会调用自定义序列化方法。
function assertJsonData(value, parents = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return;
  if (typeof value !== 'object' || parents.has(value)) throw new Error('COMPONENT_SHAPE');
  const array = Array.isArray(value);
  const proto = Object.getPrototypeOf(value);
  if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) throw new Error('COMPONENT_SHAPE');
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1) throw new Error('COMPONENT_SHAPE');
  parents.add(value);
  for (const key of keys) {
    if (array && key === 'length') continue;
    const prop = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !prop.enumerable || !Object.hasOwn(prop, 'value')) throw new Error('COMPONENT_SHAPE');
    assertJsonData(prop.value, parents);
  }
  parents.delete(value);
}

export function assertComponent(slot, body, sourceVersion = 2) {
  return validateComponent(slot, body, sourceVersion);
}

function validateComponent(slot, body, sourceVersion, checked) {
  const versions = componentVersions(slot);
  if (!Number.isInteger(sourceVersion) || !Object.hasOwn(versions, sourceVersion)) throw new Error('SCHEMA_VERSION');
  const schema = versions[sourceVersion].body;
  if (!validators.has(schema)) validators.set(schema, compileComponent(schema));
  assertJsonData(body);
  if (slot === 'restricted') {
    checkRubric(body?.rubric);
    if (body?.manifest !== undefined) validateManifest(body.manifest);
  }
  if (slot === 'manifest') validateManifest(body);
  if (!validators.get(schema)(body)) throw new Error('COMPONENT_SHAPE');
  if (slot === 'public') assertNoForbiddenPublicKeys(body, checked);
  return body;
}

// JSON.parse 会吞掉重复键，先按每个对象的父节点检查。
const validBody = `CASE WHEN json_valid(body) THEN NOT EXISTS (
  SELECT 1 FROM json_tree(body) WHERE typeof(key)='text' GROUP BY parent,key HAVING count(*)>1
) END AS valid`;

function decodeSlots(rows, sourceVersion, checked) {
  const slots = new Map();
  for (const { slot, body, valid } of rows) {
    if (!valid || typeof body !== 'string') throw new Error('COMPONENT_SHAPE');
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new Error('COMPONENT_SHAPE');
    }
    slots.set(slot, { raw: body, body: validateComponent(slot, parsed, sourceVersion, checked) });
  }
  if (!slots.has('public') || !slots.has('restricted')) throw new Error('COMPONENT_SHAPE');
  return slots;
}

function verifyRevision(revision, slots, allowOriginalPair, checked, legacy = false) {
  const pub = slots.get('public');
  const restricted = slots.get('restricted');
  // 95461de0 扩展了公开投影，却保留了旧库的双槽表。两代原文都要逐字节匹配。
  const matches = (original) => JSON.stringify(projectPublic(restricted.body, original, checked, legacy)) === pub.raw;
  if (createHash('sha256').update(restricted.raw).digest('hex') !== revision ||
      !((allowOriginalPair && matches(true)) || matches(false))) {
    throw new Error('REVISION_MISMATCH');
  }
}

function componentColumns(layout) {
  const old = layout.origin ? `EXISTS(SELECT 1 FROM entity_projection_origin o
    WHERE o.space_id=e.space_id AND o.entity_id=e.id AND o.rev=e.rev)` : '0';
  return `e.rev, ${layout.versioned ? 'e.component_schema_version' : '0'} AS sourceVersion,
    ${old} AS oldProjection,c.slot,c.body,${validBody}`;
}

function decodeEntity(rows, layout, checked) {
  const { rev: revision, sourceVersion } = rows[0];
  if (revision === null || rows[0].slot === null) throw new Error('COMPONENT_SHAPE');
  if (sourceVersion !== 2 && !(sourceVersion === 0 && layout.legacy)) throw new Error('SCHEMA_VERSION');
  const slots = decodeSlots(rows, sourceVersion, checked);
  if (layout.dual && slots.has('manifest')) throw new Error('COMPONENT_SLOT');
  if (!isDeepStrictEqual(slots.get('restricted').body.manifest, slots.get('manifest')?.body)) {
    throw new Error('COMPONENT_SHAPE');
  }
  const oldProjection = Boolean(rows[0].oldProjection);
  verifyRevision(revision, slots, sourceVersion === 0 && layout.dual, checked, sourceVersion === 0 || oldProjection);
  return { revision, sourceVersion, slots, oldProjection };
}

function readComponents(db, space, id, layout = componentLayout(db), checked) {
  if (!layout) return null;
  const rows = prepareComponentRead(db, `
    WITH target(space_id,id) AS (VALUES (?,?))
    SELECT ${componentColumns(layout)}
    FROM target LEFT JOIN entities e USING(space_id,id) LEFT JOIN entity_components c USING(space_id,id)
  `).all(space, id);
  if (rows[0].rev === null && rows[0].slot === null) return null;
  return decodeEntity(rows, layout, checked);
}

export function readComponent(db, space, id, slot) {
  componentVersions(slot);
  const entity = readComponents(db, space, id);
  const component = entity?.slots.get(slot);
  if (!component) return null;
  return {
    sourceVersion: entity.sourceVersion, schemaVersion: fieldRegistry.version,
    slot, revision: entity.revision, body: component.body,
  };
}

function componentBodies(entity) {
  return {
    public: entity.slots.get('public').body,
    restricted: entity.slots.get('restricted').body,
    manifest: entity.slots.get('manifest')?.body ?? null,
  };
}

export function readEntityComponents(db, space, id) {
  const entity = readComponents(db, space, id);
  return entity ? componentBodies(entity) : null;
}

export function readSpaceComponents(db, space, { includeDeprecated = false, ids } = {}) {
  const params = [space];
  if (ids !== undefined) {
    if (!Array.isArray(ids)) throw new TypeError('INVALID_ENTITY_IDS');
    const selected = new Set();
    for (const id of ids) {
      if (typeof id !== 'string') throw new TypeError('INVALID_ENTITY_IDS');
      selected.add(id);
    }
    if (!selected.size) return [];
    params.push(JSON.stringify([...selected]));
  }
  const layout = componentLayout(db);
  if (!layout) throw new Error('LEGACY_SOURCE');
  // 左连接保留缺槽的实体，目录和单条读取走同一套校验。
  const rows = prepareComponentRead(db, `
    SELECT e.id, e.lifecycle, e.superseded_by AS supersededBy, ${componentColumns(layout)}
    FROM entities e LEFT JOIN entity_components c USING(space_id,id)
    WHERE e.space_id=? ${includeDeprecated ? '' : "AND e.lifecycle != 'deprecated'"}
      ${ids === undefined ? '' : 'AND e.id IN (SELECT value FROM json_each(?))'}
    ORDER BY e.id
  `).all(...params);
  const grouped = Map.groupBy(rows, (row) => row.id);
  return Array.from(grouped.values(), (group) => {
    const { id, rev, lifecycle, supersededBy } = group[0];
    const components = componentBodies(decodeEntity(group, layout));
    return { id, rev, lifecycle, supersededBy, components };
  });
}

export function readLockSource(db, space, id) {
  const entity = readComponents(db, space, id, componentLayout(db), checkedLockTexts.get(db));
  if (!entity) throw new Error('ENTITY_NOT_FOUND');
  const restricted = entity.slots.get('restricted');
  assertNoPrivatePoolRef(restricted.body);
  return { revision: entity.revision, public: entity.slots.get('public').raw, restricted: restricted.raw };
}

export function readLockedComponent(db, lockId) {
  const layout = componentLayout(db);
  const version = layout?.bound ? `(SELECT source_version FROM snapshot_lock_items i
    WHERE i.lock_id=l.lock_id AND i.position=-1)` : 'NULL';
  const rows = prepareComponentRead(db, `
    WITH locked AS (SELECT rev,errata_epoch,public,restricted,${version} AS sourceVersion
      FROM snapshot_locks l WHERE lock_id=?),
    slots AS (
      SELECT rev,errata_epoch,sourceVersion,'public' AS slot,public AS body FROM locked
      UNION ALL SELECT rev,errata_epoch,sourceVersion,'restricted',restricted FROM locked
    )
    SELECT rev,errata_epoch,sourceVersion,slot,body,${validBody} FROM slots
  `).all(lockId);
  if (!rows.length) return null;
  const { rev: revision, sourceVersion, errata_epoch: epoch } = rows[0];
  const slots = decodeSlots(rows, sourceVersion ?? fieldRegistry.version);
  // 只有发布绑定出现之前的旧锁没有记录组件版本。
  const old = sourceVersion === 0 || (sourceVersion === null && epoch === 0);
  verifyRevision(revision, slots, old && layout?.dual, undefined, old);
  return { revision, public: slots.get('public').body, restricted: slots.get('restricted').body };
}

export function save(db, space, id, q, opts = {}) {
  const lifecycle = opts.lifecycle ?? q?.lifecycle ?? 'active';
  if (!LIFECYCLES.has(lifecycle)) throw new Error('INVALID_LIFECYCLE');
  const [pub, body] = split(q);
  if (q.manifest !== undefined) assertComponent('manifest', q.manifest);
  const rev = createHash('sha256').update(body).digest('hex');
  return transaction(db, () => {
    const layout = componentLayout(db);
    if (layout?.dual && q.manifest !== undefined) throw new Error('COMPONENT_SLOT');
    if (!layout?.versioned) throw new Error('SCHEMA_VERSION');
    const previous = readComponents(db, space, id, layout);
    const prev = previous?.revision;
    db.prepare(
      `INSERT INTO entities(space_id,id,rev,lifecycle,superseded_by,component_schema_version) VALUES(?,?,?,?,?,2)
       ON CONFLICT(space_id,id) DO UPDATE SET rev=excluded.rev,lifecycle=excluded.lifecycle,
         superseded_by=excluded.superseded_by,component_schema_version=excluded.component_schema_version`,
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
    const oldManifest = previous?.slots.get('manifest')?.body;
    const targets = new Set(q.manifest?.items.map((item) => item.entityId));
    if (oldManifest) {
      const drop = db.prepare("DELETE FROM knowledge_edges WHERE space_id=? AND src=? AND dst=? AND kind='Contains'");
      for (const { entityId } of oldManifest.items) {
        if (entityId && !targets.has(entityId)) drop.run(space, id, entityId);
      }
      if (!q.manifest) db.prepare("DELETE FROM entity_components WHERE space_id=? AND id=? AND slot='manifest'").run(space, id);
    }
    if (q.manifest) {
      stmt.run(space, id, 'manifest', JSON.stringify(q.manifest));
      const edge = db.prepare(`INSERT OR IGNORE INTO knowledge_edges(space_id,src,dst,kind)
        SELECT space_id,?,id,'Contains' FROM entities WHERE space_id=? AND id=?`);
      for (const target of targets) if (target && target !== id) edge.run(id, space, target);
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

function assertNoPrivatePoolRef(value) {
  if (typeof value === 'string') {
    if (/artifacts_principal\//i.test(value)) throw new Error('INVALID_MEDIA');
  } else if (value && typeof value === 'object') {
    Object.values(value).forEach(assertNoPrivatePoolRef);
  }
}

function preparePaper(db, space, id, weights) {
  const layout = componentLayout(db);
  const checked = checkedLockTexts.get(db);
  const root = readComponents(db, space, id, layout, checked);
  if (!root) throw new Error('ENTITY_NOT_FOUND');
  const body = root.slots.get('restricted').body;
  const manifest = paperManifest(body, weights);
  const refs = [{ id, position: -1, slot: null, ...root }];
  for (const [position, item] of manifest.entries()) {
    const child = item.entityId && readComponents(db, space, item.entityId, layout, checked);
    if (!child && body.type === 'course') continue;
    if (!child) throw new Error('ENTITY_NOT_FOUND');
    assertPaperChild(body, child.slots.get('restricted').body, position);
    refs.push({ id: item.entityId, position, slot: item.id, ...child });
  }
  for (const ref of refs) {
    if (!ref.oldProjection) continue;
    const visible = assertComponent('public', projectPublic(ref.slots.get('restricted').body));
    ref.slots.set('public', { raw: JSON.stringify(visible), body: visible });
  }
  return refs;
}

export function lock(db, from, id, to, key, weights, pool) {
  return transaction(db, () => {
    const refs = preparePaper(db, from, id, weights);
    const root = refs[0];
    const bodies = refs.map((ref) => ref.slots.get('restricted').body);
    const copyOriginal = root.sourceVersion === 0 && !bodies[0].manifest && !bodies[0].questions;
    bodies.forEach(assertNoPrivatePoolRef);
    const visible = refs.map((ref) => ref.slots.get('public').body);
    if (!bodies[0].manifest && bodies[0].questions) {
      for (const item of bodies[0].questions) visible.push(embeddedPublic(item, bodies[0].type === 'practice'));
    }
    if (from !== to) materializeMedia(db, pool, from, to, bodies, visible);
    const readRevision = db.prepare('SELECT body FROM entity_revisions WHERE space_id=? AND id=? AND rev=?');
    const copy = db.prepare('INSERT OR IGNORE INTO entity_revisions(space_id,id,rev,body,parent_rev) VALUES(?,?,?,?,NULL)');
    for (const ref of refs) {
      const raw = ref.slots.get('restricted').raw;
      if (readRevision.get(from, ref.id, ref.revision)?.body !== raw) throw new Error('REVISION_MISMATCH');
      if (from === to) continue;
      copy.run(to, ref.id, ref.revision, raw);
      if (readRevision.get(to, ref.id, ref.revision)?.body !== raw) throw new Error('REVISION_COLLISION');
    }
    db.prepare(
      'INSERT INTO snapshot_locks(lock_id,space_id,rev,errata_epoch,weights,public,restricted) VALUES(?,?,?,?,?,?,?)',
    ).run(key, to, root.revision, copyOriginal ? 0 : 1, JSON.stringify(weights),
      root.slots.get('public').raw, root.slots.get('restricted').raw);
    const bind = db.prepare(`INSERT INTO snapshot_lock_items
      (lock_id,position,slot_id,entity_id,rev,source_version,public) VALUES(?,?,?,?,?,?,?)`);
    for (const ref of refs) {
      bind.run(key, ref.position, ref.slot, ref.id, ref.revision, ref.sourceVersion, ref.slots.get('public').raw);
    }
    db.prepare(
      `WITH RECURSIVE deps(id) AS (
        SELECT e.dst FROM knowledge_edges e JOIN snapshot_lock_items i ON e.src=i.entity_id
          WHERE e.space_id=? AND i.lock_id=? AND e.kind='Assesses'
        UNION
        SELECT e.dst FROM knowledge_edges e JOIN deps d ON e.src=d.id WHERE e.space_id=? AND e.kind='Derives'
      )
      INSERT INTO lock_concepts(lock_id,concept) SELECT ?,id FROM deps`,
    ).run(from, key, from, key);
  });
}

// 批量读取目标空间的冻结修订。这里只认锁单的修订号，绝不查询当前题库。
function boundRevisions(db, space, lockId) {
  const rows = prepareComponentRead(db, `
    WITH bound AS (
      SELECT i.position,i.slot_id,i.entity_id,i.rev,i.source_version,i.public,
        -- 父修订撤源后可核对锁单自带的原文。子题和仍有修订记录的父题必须校验各自的原件。
        CASE WHEN i.position=-1 AND r.rev IS NULL THEN (
          SELECT l.restricted FROM snapshot_locks l
          WHERE l.space_id=? AND l.lock_id=i.lock_id AND l.rev=i.rev
        ) ELSE r.body END AS restricted
      FROM snapshot_lock_items i LEFT JOIN entity_revisions r
        ON r.space_id=? AND r.id=i.entity_id AND r.rev=i.rev
      WHERE i.lock_id=?
    ), slots AS (
      SELECT position,slot_id,entity_id,rev,source_version,'public' AS slot,public AS body FROM bound
      UNION ALL
      SELECT position,slot_id,entity_id,rev,source_version,'restricted',restricted FROM bound
    )
    SELECT *,${validBody} FROM slots ORDER BY position,slot`).all(space, space, lockId);
  const result = new Map();
  for (let i = 0; i < rows.length; i += 2) {
    const { position, slot_id: slotId, entity_id: entityId, rev: revision, source_version: version } = rows[i];
    const slots = decodeSlots(rows.slice(i, i + 2), version);
    verifyRevision(revision, slots, version === 0 && componentLayout(db).dual, undefined, version === 0);
    const restricted = slots.get('restricted').body;
    assertNoPrivatePoolRef(restricted);
    result.set(position, { slotId, entityId, revision, public: slots.get('public').body, restricted });
  }
  return result;
}

function embeddedPublic(original, practice) {
  const question = practice
    ? { type: original.kind === 'numeric' ? 'solve' : original.kind, stemMd: original.stemMd }
    : original.type === 'short' ? { type: 'response', stemMd: original.stemMd } : original;
  return assertComponent('public', projectPublic(question));
}

function embeddedItem(original, parent, index, entityId) {
  if (!original) return { entityId, ...parent };
  const visible = embeddedPublic(original, parent.restricted.type === 'practice');
  return { entityId: original.id ?? `q_${index + 1}`, revision: parent.revision, public: visible, restricted: original };
}

function loadPhysicalPaper(db, spaceId, lockId) {
  const row = prepareComponentRead(db, 'SELECT weights,errata_epoch FROM snapshot_locks WHERE space_id=? AND lock_id=?')
    .get(spaceId, lockId);
  if (!row) return null;
  const parent = readLockedComponent(db, lockId);
  const weights = JSON.parse(row.weights);
  const errataEpoch = row.errata_epoch;
  if (!Number.isSafeInteger(errataEpoch) || errataEpoch < 0) throw new Error('INVALID_EPOCH');
  const body = parent.restricted;
  assertNoPrivatePoolRef(body);
  assertWeights(weights);
  const bound = componentLayout(db)?.bound ? boundRevisions(db, spaceId, lockId) : new Map();
  const root = bound.get(-1);
  // 旧库的父绑定尚无勘误列，读取时不执行升级或回填。
  const binding = root && prepareComponentRead(db, 'SELECT * FROM snapshot_lock_items WHERE lock_id=? AND position=-1').get(lockId);
  const owner = root?.entityId ?? legacyLockOwner(db, spaceId, parent);
  if (!root && body.type === 'lecture' && body.manifest?.items.length && !body.questions?.length) {
    throw new Error('LOCK_SOURCE_MISSING');
  }
  const manifest = root || errataEpoch ? paperManifest(body, weights) : [];
  if (root && (root.revision !== parent.revision || !isDeepStrictEqual(root.public, parent.public))) {
    throw new Error('REVISION_MISMATCH');
  }
  if ((bound.size || manifest.length) && !root) throw new Error('LOCK_SOURCE_MISSING');
  if (root) bound.delete(-1);
  const items = weights.map((weightBp, index) => {
    const entry = manifest[index];
    const slotId = entry?.id ?? `slot_${index}`;
    const child = bound.get(index);
    if (child) {
      if (!entry || entry.id !== child.slotId || entry.entityId !== child.entityId) throw new Error('MANIFEST_REVISION');
      assertPaperChild(body, child.restricted, index, index === binding.correction_slot);
      bound.delete(index);
      return { ...child, weightBp };
    }
    if (entry && body.type !== 'course') throw new Error('LOCK_SOURCE_MISSING');
    if (entry && !entry.entityId) {
      const chapter = { type: 'lecture', stemMd: `第 ${index + 1} 题` };
      return { slotId, weightBp, revision: parent.revision, entityId: `q_${index + 1}`, public: chapter, restricted: chapter };
    }
    const embedded = embeddedItem(body.questions?.[index], parent, index, owner ?? body.id ?? null);
    return { slotId, weightBp, ...embedded };
  });
  if (bound.size) throw new Error('MANIFEST_REVISION');
  return {
    lockId, owner, rawWeights: row.weights, sourceVersion: binding?.source_version,
    originLockId: binding?.origin_lock_id ?? null, priorLockId: binding?.prior_lock_id ?? null,
    correctedSlot: binding?.correction_slot ?? null,
    paper: { ...parent, errataEpoch: Math.max(1, errataEpoch), weights, items },
  };
}

export function readLockedPaper(db, spaceId, lockId, options) {
  return readRevisionPaper(db, spaceId, lockId, options, loadPhysicalPaper);
}

export function appendLockedRevision(db, request) {
  return transaction(db, () => appendRevision(db, request, loadPhysicalPaper, split));
}

export function compileSlots(md) {
  let slots;
  try {
    slots = compileDsl(md);
  } catch (cause) {
    if (cause instanceof SlotCompilationError) throw new Error('INVALID_DSL', { cause });
    throw cause;
  }
  for (const q of slots) {
    assertComponent('restricted', q.restricted);
    assertComponent('public', q.public);
  }
  return slots;
}
