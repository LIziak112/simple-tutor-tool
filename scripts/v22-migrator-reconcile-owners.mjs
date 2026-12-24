import { createHash } from 'node:crypto';

function ownerHash(namespace, id) {
  return createHash('sha256').update(namespace).update('\0').update(id).digest('hex');
}

function hasTable(db, table) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
}

function withSequences(db, sql) {
  const query = db.prepare(sql);
  query.setReadBigInts(true);
  return query;
}

// 合规库只保留旧主体的摘要。按命名空间合并同一主体的历次水位，不能让旧绑定串到别班。
function indexErasures(index, main, authority) {
  index.exec(`
    CREATE TABLE erased(ns TEXT, hash TEXT, through INTEGER, PRIMARY KEY(ns,hash)) WITHOUT ROWID;
    CREATE TABLE deleted_run(ns TEXT, id TEXT, PRIMARY KEY(ns,id)) WITHOUT ROWID;
    CREATE TABLE deleted_memo(id TEXT PRIMARY KEY) WITHOUT ROWID;
  `);
  const save = index.prepare(`INSERT INTO erased VALUES(?,?,?)
    ON CONFLICT(ns,hash) DO UPDATE SET through=max(through,excluded.through)`);
  const lookup = withSequences(index, 'SELECT through FROM erased WHERE ns=? AND hash=?');
  const through = (ns, id) => id ? lookup.get(ns, ownerHash(ns, id))?.through : undefined;
  const removeRun = index.prepare('INSERT INTO deleted_run VALUES(?,?) ON CONFLICT DO NOTHING');
  const ledger = withSequences(authority, `SELECT namespace_id,scope_kind,run_id,learner_opaque_id,erased_through_seq
    FROM erasure_ledger`);
  for (const row of ledger.iterate()) {
    const ns = row.namespace_id;
    if (row.scope_kind === 'run' && row.run_id) removeRun.run(ns, row.run_id);
    if (row.scope_kind === 'subject' && row.learner_opaque_id) {
      save.run(ns, ownerHash(ns, row.learner_opaque_id), row.erased_through_seq ?? 0);
    }
  }
  const historical = withSequences(authority, `SELECT o.namespace_id,o.owner_key_hash,
      max(CASE WHEN e.scope_kind='subject' THEN coalesce(e.erased_through_seq,0) END) AS through
    FROM erased_subject_owners o LEFT JOIN erasure_ledger e USING(namespace_id,learner_opaque_id)
    GROUP BY o.namespace_id,o.learner_opaque_id`);
  for (const row of historical.iterate()) {
    // 只剩历史所有者摘要时，没有可证明安全的重建序号。
    save.run(row.namespace_id, row.owner_key_hash, row.through ?? 9223372036854775807n);
  }
  const bindings = main.prepare('SELECT namespace_id,actor_opaque_id,principal_id FROM principal_bindings WHERE principal_id IS NOT NULL');
  for (const row of bindings.iterate()) {
    const seq = through(row.namespace_id, row.actor_opaque_id);
    if (seq !== undefined) save.run(row.namespace_id, ownerHash(row.namespace_id, row.principal_id), seq);
  }
  const removeMemo = index.prepare('INSERT INTO deleted_memo VALUES(?) ON CONFLICT DO NOTHING');
  for (const db of [main, authority]) {
    if (!hasTable(db, 'host_memo_client_keys')) continue;
    const deleted = db.prepare("SELECT memo_id FROM host_memo_client_keys WHERE state IN ('deleted','erased')");
    for (const { memo_id } of deleted.iterate()) if (memo_id) removeMemo.run(memo_id);
  }
  return (ns, id, origin) => {
    const seq = through(ns, id);
    return seq !== undefined && seq >= 0 && (origin ?? 0) <= seq;
  };
}

export function sourceOwners(index, main, authority) {
  const erased = indexErasures(index, main, authority);
  index.exec(`
    CREATE TABLE personal(ns TEXT PRIMARY KEY, owner TEXT, removed INTEGER DEFAULT 0) WITHOUT ROWID;
    CREATE TABLE members(ns TEXT, id TEXT, PRIMARY KEY(ns,id)) WITHOUT ROWID;
  `);
  const markPersonal = index.prepare('INSERT INTO personal(ns) VALUES(?) ON CONFLICT DO NOTHING');
  const preferences = main.prepare(`SELECT namespace_id FROM host_kv_prefs
    WHERE pref_key='account_kind' AND json_extract(value_json,'$')='personal'`);
  for (const row of preferences.iterate()) markPersonal.run(row.namespace_id);

  // 个人书房的账号与影子学生合为一人，其中一侧已擦除就不能再用另一侧认领。
  const member = index.prepare('INSERT INTO members VALUES(?,?) ON CONFLICT DO NOTHING');
  const merge = index.prepare('UPDATE personal SET owner=? WHERE ns=?');
  const remove = index.prepare('UPDATE personal SET removed=1 WHERE ns=?');
  const identities = main.prepare(`SELECT namespace_id ns,account_id id,1 account FROM host_accounts
    UNION ALL SELECT namespace_id,student_id,0 FROM host_students`);
  for (const { ns, id, account } of identities.iterate()) {
    if (erased(ns, id, 0)) remove.run(ns);
    else {
      member.run(ns, id);
      if (account) merge.run(id, ns);
    }
  }
  const personal = index.prepare('SELECT CASE WHEN removed=0 THEN owner END AS owner FROM personal WHERE ns=?');
  const known = index.prepare('SELECT 1 FROM members WHERE ns=? AND id=?');
  const binding = main.prepare('SELECT principal_id FROM principal_bindings WHERE namespace_id=? AND actor_opaque_id=?');
  function principal(ns, id, origin) {
    if (erased(ns, id, origin)) return;
    const legacyId = binding.get(ns, id)?.principal_id ?? id;
    if (!known.get(ns, legacyId)) return;
    const home = personal.get(ns);
    return home ? home.owner : legacyId;
  }

  const deleted = index.prepare('SELECT 1 FROM deleted_memo WHERE id=?');
  const lostRun = index.prepare('SELECT 1 FROM deleted_run WHERE ns=? AND id=?');
  const run = main.prepare('SELECT learner_id,learner_opaque_id FROM runs WHERE namespace_id=? AND run_id=?');
  const originSql = table => `SELECT learner_opaque_id,origin_erasure_seq FROM ${table} WHERE namespace_id=? AND run_id=?`;
  const authoritative = withSequences(authority, originSql('run_erasure_origins'));
  const legacy = hasTable(main, 'host_run_origins') ? withSequences(main, originSql('host_run_origins')) : null;
  function runOwner(ns, id) {
    if (lostRun.get(ns, id)) return;
    const actor = run.get(ns, id);
    if (!actor) return;
    // 旧版恢复先查合规库，再对两库各自的来源执行擦除。不能用新水位覆盖另一侧已删除的作答。
    const stamped = authoritative.get(ns, id);
    const local = legacy?.get(ns, id);
    const seq = stamped?.origin_erasure_seq ?? local?.origin_erasure_seq ?? 0;
    if (erased(ns, actor.learner_opaque_id, seq)) return;
    for (const origin of [stamped, local]) {
      if (origin && erased(ns, origin.learner_opaque_id, origin.origin_erasure_seq)) return;
    }
    return principal(ns, actor.learner_id, seq);
  }
  return {
    personal: ns => personal.get(ns),
    principal,
    memoOwner: memo => deleted.get(memo.memo_id) ? undefined :
      principal(memo.namespace_id, memo.owner_principal_id, memo.origin_erasure_seq),
    runOwner,
  };
}
