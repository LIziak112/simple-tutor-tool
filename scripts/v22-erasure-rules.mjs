const eventKinds = [
  'Event', 'Attempt', 'ObserveAid', 'Govern', 'Evaluate', 'EvaluateSelf', 'Synthesize', 'Calibrate', 'Consume',
  'Govern.RunReleased', 'Govern.RunUnpublished', 'Govern.VerdictRevoked', 'Govern.Errata',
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
const scoped = /(?:^|_)(?:student|learner|actor|principal|owner|participant|teacher|user|subject|account|run|rid|entity|space|namespace|ns)(?:_?opaque)?(?:_?ids?)?$/;
const roleId = /(?:^|_)(?:member|admin|author|creator|editor|reviewer|assignee|submitter|operator|recipient|sender)(?:_?opaque)?_?ids?$/;

// SQLite 的标识符只折叠 ASCII 大小写。保留建表时的拼写用于登记和报错。
const fold = (name) => name.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
const key = (tbl, col) => fold(tbl) + '\0' + fold(col);

export function isErasureColumn(table, column) {
  // L3 的 target 为 [空间, 主体, 实体]，L4 的 target_key 是拆出的投影目标。
  const matches = (name) => scoped.test(name) || roleId.test(name) || name === 'target' ||
    name === 'target_key' || aliases.has(fold(table) + '.' + name);
  return matches(fold(column)) || matches(fold(column.replace(/([a-z])([A-Z])/g, '$1_$2')));
}

export function findErasureColumns(label, { fields, refs }) {
  const names = new Map();
  const primary = new Map();
  const scopedKeys = new Set();
  for (const { tbl, col, pk } of fields) {
    const id = key(tbl, col);
    names.set(id, [label, tbl, col].join('.'));
    if (pk) primary.set(key(tbl, String(pk - 1)), id);
    if (isErasureColumn(tbl, col)) scopedKeys.add(id);
  }
  const children = new Map();
  for (const { tbl, col, parent, target, seq } of refs) {
    // REFERENCES 未写目标列时，按复合主键声明的顺序一一对应。
    const from = target == null ? primary.get(key(parent, String(seq))) : key(parent, target);
    if (!from) continue;
    if (!children.has(from)) children.set(from, []);
    children.get(from).push(key(tbl, col));
  }
  // Set 遍历会访问新加入的列，每列只展开一次，即使存在循环外键。
  for (const id of scopedKeys) {
    for (const child of children.get(id) ?? []) {
      if (names.has(child)) scopedKeys.add(child);
    }
  }
  return [...scopedKeys].map((id) => names.get(id));
}

// 静态检查只读源码中的简单标识符。运行期另按 SQLite 的实际建表结果核对。
function collectSchema(src, { fields, refs }) {
  src = src.replace(/["`\[]([\w]+)["`\]]/g, '$1');
  const renames = new Map([...src.matchAll(/\bALTER\s+TABLE\s+(\w+)\s+RENAME\s+TO\s+(\w+)/gi)]
    .map(([, from, to]) => [fold(from), to]));
  const renamed = (name) => renames.get(fold(name)) ?? name;
  const names = (list) => list?.split(',').map((part) => fold(part.trim().split(/\s+/)[0])) ?? [];
  const column = (tbl, col, tail, pk = 0) => {
    fields.push({ tbl, col, pk: /\bPRIMARY\s+KEY\b/i.test(tail) ? 1 : pk });
    for (const [, parent, target] of tail.matchAll(/\bREFERENCES\s+(\w+)(?:\s*\(\s*(\w+)\s*\))?/gi)) {
      refs.push({ tbl, col, parent: renamed(parent), target, seq: 0 });
    }
  };
  for (const [, table, raw] of src.matchAll(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)\s*\(([^;]+?)\)\s*(?:STRICT\s*)?;/gi)) {
    const tbl = renamed(table);
    const body = raw.replace(/'(?:''|[^'])*'/g, "''");
    const primary = names(body.match(/\bPRIMARY\s+KEY\s*\(([^)]+)\)/i)?.[1]);
    for (const [, col, tail] of body.matchAll(/(?:^|,)\s*(\w+)\s+(?:TEXT|INTEGER|REAL|NUMERIC|BLOB|ANY)\b([^,]*)/gi)) {
      column(tbl, col, tail, primary.indexOf(fold(col)) + 1);
    }
    for (const [, source, parent, dest] of body.matchAll(/\bFOREIGN\s+KEY\s*\(([^)]+)\)\s+REFERENCES\s+(\w+)(?:\s*\(([^)]+)\))?/gi)) {
      const targets = names(dest);
      names(source).forEach((col, seq) => refs.push({ tbl, col, parent: renamed(parent), target: targets[seq], seq }));
    }
  }
  for (const [, table, col, tail] of src.matchAll(/\bALTER\s+TABLE\s+(\w+)\s+ADD\s+(?:COLUMN\s+)?(\w+)([^;'"\x60]*)/gi)) {
    column(renamed(table), col, tail);
  }
}

export function collectErasureTargets(file, src, targets) {
  const db = file.startsWith('packages/authority-store/v22/') ? 'authority' : 'workspace';
  const schemas = targets.schemas ??= new Map();
  if (!schemas.has(db)) schemas.set(db, { fields: [], refs: [] });
  collectSchema(src, schemas.get(db));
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
export function validateErasurePolicy(policy, { columns = [], events = [], pools = [], schemas = [] } = {}) {
  const errors = [];
  const required = {
    columns: new Set(columns),
    events: new Set([...eventKinds, ...events]),
    pools: new Set([...Object.keys(poolActions), ...pools]),
  };
  for (const [db, schema] of schemas) {
    for (const col of findErasureColumns(db, schema)) required.columns.add(col);
  }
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
