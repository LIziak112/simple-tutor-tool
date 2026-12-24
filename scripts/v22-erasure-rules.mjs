const eventKinds = [
  'Event', 'Attempt', 'ObserveAid', 'Govern', 'Evaluate', 'EvaluateSelf', 'Synthesize', 'Calibrate', 'Consume',
  'Govern.RunReleased', 'Govern.RunUnpublished',
];
const poolActions = {
  media_public: 'RETAIN_SHARED_MEDIA',
  artifacts_principal: 'PURGE_PRINCIPAL_FILES',
};
const missingCodes = {
  columns: 'UNREGISTERED_ERASURE_COLUMN',
  events: 'UNREGISTERED_ERASURE_EVENT',
  pools: 'UNREGISTERED_ERASURE_POOL',
};

const aliases = new Set([
  'principals.id', 'memberships.id', 'private_files.id', 'staging_proposals_v22.id',
  'oc_runs.id', 'alias_history.old_id', 'alias_history.current_id',
  'spaces_v22.id', 'entities.id', 'entities.superseded_by', 'entity_components.id',
  'entity_revisions.id', 'knowledge_edges.src', 'knowledge_edges.dst',
  'oc_commands.k', 'login_rate_limits_v22.scope_key', 'causal_events.payload',
]);
const scoped = /(?:^|_)(?:student|learner|actor|principal|owner|participant|teacher|user|subject|account|run|rid|entity|space|namespace|ns)(?:_opaque)?(?:_ids?)?$/;

export function isErasureColumn(table, column) {
  const name = column.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
  // L3 的 target 为 [空间, 主体, 实体]，L4 的 target_key 是拆出的投影目标。
  return scoped.test(name) || name === 'target' || name === 'target_key' || aliases.has(table.toLowerCase() + '.' + name);
}

// 静态检查只提取可读的建表语句和事件字面量。动态 SQL 与外键由运行中双库另行核对。
export function collectErasureTargets(file, src, targets) {
  const db = file.startsWith('packages/authority-store/v22/') ? 'authority' : 'workspace';
  const renames = new Map([...src.matchAll(/\bALTER\s+TABLE\s+(\w+)\s+RENAME\s+TO\s+(\w+)/gi)]
    .map(([, from, to]) => [from, to]));
  const column = (name, col) => {
    const table = renames.get(name) ?? name;
    if (isErasureColumn(table, col)) targets.columns.add([db, table, col].join('.'));
  };
  for (const [, table, body] of src.matchAll(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)\s*\(([^;]+?)\)\s*(?:STRICT\s*)?;/gi)) {
    for (const [, col] of body.matchAll(/(?:^|,)\s*(\w+)\s+(?:TEXT|INTEGER|REAL|NUMERIC|BLOB|ANY)\b/gi)) column(table, col);
  }
  for (const [, table, col] of src.matchAll(/\bALTER\s+TABLE\s+(\w+)\s+ADD\s+(?:COLUMN\s+)?(\w+)/gi)) column(table, col);
  for (const [, kind] of src.matchAll(/\bbuildSkeleton\s*\(\s*\{[^{}]*?\bkind\s*:\s*['"]([^'"]+)['"]/g)) targets.events.add(kind);
  if (file.startsWith('packages/ownclass-l3/')) {
    for (const [, expr] of src.matchAll(/\b(?:record|events\.push)\s*\(([^,)]*)/g)) {
      for (const [, kind] of expr.matchAll(/(?:^|[?:])\s*['"]([^'"]+)['"]/g)) targets.events.add(kind);
    }
  }
  if (db === 'authority') {
    for (const [, pool] of src.matchAll(/\bfolder\(\s*['"]([^'"]+)['"]/g)) targets.pools.add(pool);
  }
}

function requiredAction(section, target) {
  if (section === 'pools') return Object.hasOwn(poolActions, target) ? poolActions[target] : undefined;
  if (section === 'events' || target.startsWith('workspace.causal_events.') ||
      target === 'workspace.spaces_v22.owner_principal_id') return 'REDACT_PAYLOAD_AND_PSEUDONYMIZE';
  if (target.startsWith('authority.')) return 'RETAIN_AUTHORITY';
  if (target.startsWith('workspace.')) return 'PURGE_ROWS';
}

// 生产者允许新增事件。空账本也必须包含已发布种类，实存种类再并入核对。
export function validateErasurePolicy(policy, { columns = [], events = [], pools = [] } = {}) {
  const errors = [];
  const required = {
    columns: new Set(columns),
    events: new Set([...eventKinds, ...events]),
    pools: new Set([...Object.keys(poolActions), ...pools]),
  };
  for (const [section, targets] of Object.entries(required)) {
    const rules = policy?.[section];
    if (section === 'columns' && !targets.size && !Object.keys(rules ?? {}).length) {
      errors.push({ code: 'INVALID_ERASURE_POLICY', target: section });
    }
    for (const target of [...new Set([...targets, ...Object.keys(rules ?? {})])].sort()) {
      if (!rules || !Object.hasOwn(rules, target)) {
        errors.push({ code: missingCodes[section], target });
        continue;
      }
      const rule = rules[target];
      const expected = requiredAction(section, target);
      if (!target.trim() || !expected || rule?.action !== expected ||
          typeof rule.reason !== 'string' || !rule.reason.trim()) {
        errors.push({ code: 'INVALID_ERASURE_POLICY', target });
      }
    }
  }
  return errors;
}
