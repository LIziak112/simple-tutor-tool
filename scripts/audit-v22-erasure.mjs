import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import policy from './v22-erasure-policy.json' with { type: 'json' };
import { findErasureColumns, validateErasurePolicy } from './v22-erasure-rules.mjs';

export const V22_ERASURE_POLICY = policy;

function discoverColumns(db, label) {
  const fields = db.prepare(`
    SELECT m.name AS tbl, c.name AS col, c.pk
    FROM sqlite_schema m JOIN pragma_table_xinfo(m.name) c
    WHERE m.type = 'table' AND m.name NOT GLOB 'sqlite_*'
  `).all();
  const refs = db.prepare(`
    SELECT m.name AS tbl, f."from" AS col, f."table" AS parent, f."to" AS target, f.seq
    FROM sqlite_schema m JOIN pragma_foreign_key_list(m.name) f
    WHERE m.type = 'table' AND m.name NOT GLOB 'sqlite_*'
  `).all();
  return findErasureColumns(label, { fields, refs });
}

// 单独运行列、池或已标种类的审计时，不加载业务运行时。
const require = createRequire(import.meta.url);
function originalKind(db, seq) {
  const { readEvent } = require('../packages/ownclass-l2/kernel.mjs');
  try {
    const event = readEvent(db, seq);
    return event?.sourceVersion === 0 ? event.skeleton.kind : null;
  } catch (error) {
    if (!/^(LEGACY_SOURCE|SCHEMA_VERSION|EVENT_KIND|EVENT_SHAPE|EVENT_CONFLICT|CONCEPT|SKELETON_PII_FORBIDDEN)\b/.test(error.message)) {
      throw error;
    }
    return null;
  }
}

function discoverEvents(db) {
  const columns = new Set(db.prepare('PRAGMA table_info(causal_events)').all().map((c) => c.name));
  const seq = columns.has('seq') ? 'seq' : 'NULL';
  // 只给未标种类的原八列候选逐行取证。显式未知种类仍须让登记审计独立报告。
  const rows = columns.has('skeleton_json') ? db.prepare(`
    SELECT DISTINCT CASE WHEN json_valid(skeleton_json) AND instr(skeleton_json, char(0))=0
      AND json_type(skeleton_json, '$.kind') = 'text'
      THEN json_extract(skeleton_json, '$.kind') END AS kind,
      CASE WHEN skeleton_json='{}' THEN ${seq} END AS candidate
    FROM causal_events
  `).all() : db.prepare(`SELECT ${seq} AS candidate FROM causal_events`).all();
  const kinds = new Set();
  let invalid = false;
  for (const { kind, candidate } of rows) {
    const name = candidate == null ? kind : originalKind(db, candidate);
    if (name?.trim()) kinds.add(name);
    else invalid = true;
  }
  return { events: [...kinds].sort(), invalid };
}

// 只读检查当前两个连接。此处只验处置登记，不执行或推断删除和恢复结果。
export function auditErasure({ workspace, authority, root, policy = V22_ERASURE_POLICY }) {
  const columns = [...discoverColumns(workspace, 'workspace'), ...discoverColumns(authority, 'authority')].sort();
  const { events, invalid } = discoverEvents(workspace);
  const entries = readdirSync(root, { withFileTypes: true });
  const pools = entries.filter((entry) => entry.isDirectory()).map(({ name }) => name).sort();
  const errors = validateErasurePolicy(policy, { columns, events, pools });
  const actual = new Set(columns);
  for (const target of Object.keys(policy?.columns ?? {})) {
    if (!actual.has(target)) errors.push({ code: 'STALE_ERASURE_COLUMN', target });
  }
  for (const target of ['artifacts_principal', 'media_public']) {
    if (!pools.includes(target)) errors.push({ code: 'MISSING_ERASURE_POOL', target });
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) errors.push({ code: 'UNSAFE_ERASURE_POOL', target: entry.name });
  }
  if (invalid) errors.push({ code: 'INVALID_ERASURE_EVENT', target: 'causal_events.skeleton_json' });
  return { columns, events, pools, errors };
}
