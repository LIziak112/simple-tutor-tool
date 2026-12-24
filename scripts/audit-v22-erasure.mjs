import { readdirSync } from 'node:fs';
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

// 只读检查当前两个连接。此处只验处置登记，不执行或推断删除和恢复结果。
export function auditErasure({ workspace, authority, root, policy = V22_ERASURE_POLICY }) {
  const columns = [...discoverColumns(workspace, 'workspace'), ...discoverColumns(authority, 'authority')].sort();
  const rows = workspace.prepare(`
    SELECT DISTINCT CASE WHEN json_valid(skeleton_json)
      AND json_type(skeleton_json, '$.kind') = 'text'
      THEN json_extract(skeleton_json, '$.kind') END AS kind
    FROM causal_events ORDER BY kind
  `).all();
  const events = rows.map(({ kind }) => kind).filter((kind) => kind?.trim());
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
  if (events.length !== rows.length) errors.push({ code: 'INVALID_ERASURE_EVENT', target: 'causal_events.skeleton_json' });
  return { columns, events, pools, errors };
}
