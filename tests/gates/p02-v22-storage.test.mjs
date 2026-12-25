import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { listen } from '../../apps/server/v22/server.mjs';
import { append, buildSkeleton, lock, save } from '../../packages/ownclass-l2/kernel.mjs';
import { auditErasure, V22_ERASURE_POLICY } from '../../scripts/audit-v22-erasure.mjs';
import { sample, writeInput } from '../ownclass-v22/fixtures/p05-contracts.mjs';

async function openService(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'oc-p02-disposition-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const server = await listen(root, { trustProxy: false });
  const { stores } = server;
  const { workspace, authority } = stores;
  return {
    root, stores, workspace, authority, core: server.core, projections: server.projections,
    close: () => server.close(),
    audit: (policy) => auditErasure({ workspace, authority, root, policy }).errors.map(({ code, target }) => [code, target]),
  };
}

function changePolicy(section, target, replacement) {
  const entries = { ...V22_ERASURE_POLICY[section] };
  assert.ok(Object.hasOwn(entries, target), `${section} 漏登 ${target}`);
  if (replacement === undefined) delete entries[target];
  else entries[target] = replacement;
  return { ...V22_ERASURE_POLICY, [section]: entries };
}

function checkRule(audit, section, target, actions, missingCode) {
  const rule = V22_ERASURE_POLICY[section][target];
  assert.ok(actions.includes(rule?.action), `${target} 处置不符 ${JSON.stringify(rule)}`);
  assert.ok(rule.reason?.trim(), `${target} 缺少处置依据`);
  assert.deepEqual(audit(changePolicy(section, target)), [[missingCode, target]]);
  assert.deepEqual(audit(), []);
}

test('Q02 合成双库按外键指向的列追踪主体，保留实际库名和列名', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'oc-p02-foreign-keys-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const pool of ['media_public', 'artifacts_principal']) mkdirSync(join(root, pool));
  const stores = { workspace: new Database(':memory:'), authority: new Database(':memory:') };
  const columns = {};
  for (const [name, db] of Object.entries(stores)) {
    t.after(() => db.close());
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE principals(id TEXT PRIMARY KEY, badge TEXT UNIQUE);
      CREATE TABLE admin_principals(principal_id TEXT PRIMARY KEY REFERENCES principals(id));
      INSERT INTO principals VALUES ('p1', 'blue');
      INSERT INTO admin_principals VALUES ('p1');
    `);
    const action = name === 'workspace' ? 'PURGE_ROWS' : 'RETAIN_AUTHORITY';
    columns[`${name}.principals.id`] = { action, reason: '合成身份表' };
    columns[`${name}.admin_principals.principal_id`] = { action, reason: '合成管理成员表' };
  }
  stores.workspace.exec('CREATE TABLE causal_events(skeleton_json TEXT)');
  const audit = (rules = columns) => auditErasure({ ...stores, root, policy: { ...V22_ERASURE_POLICY, columns: rules } });
  assert.deepEqual(audit().errors, []);
  const probes = [
    ['管理成员的身份外键', `
      CREATE TABLE inbox(recipient TEXT REFERENCES admin_principals(principal_id));
      INSERT INTO inbox VALUES ('p1');
    `, ['inbox.recipient']],
    ['多级引用、隐式主键和列名大小写', `
      CREATE TABLE z_relay(ticket TEXT PRIMARY KEY REFERENCES ADMIN_PRINCIPALS);
      CREATE TABLE inbox(Recipient TEXT, FOREIGN KEY(recipient) REFERENCES z_relay(TICKET));
      INSERT INTO z_relay VALUES ('p1');
      INSERT INTO inbox VALUES ('p1');
    `, ['inbox.Recipient', 'z_relay.ticket']],
    ['复合外键只跟踪主体对应的列', `
      CREATE TABLE pairs(tag TEXT, principal_id TEXT REFERENCES principals(id), PRIMARY KEY(tag, principal_id));
      CREATE TABLE inbox(category TEXT, recipient TEXT, FOREIGN KEY(category, recipient) REFERENCES pairs(tag, principal_id));
      INSERT INTO pairs VALUES ('red', 'p1');
      INSERT INTO inbox VALUES ('red', 'p1');
    `, ['inbox.recipient', 'pairs.principal_id']],
    ['同表普通唯一列不代表主体', `
      CREATE TABLE inbox(recipient TEXT REFERENCES principals(badge));
      INSERT INTO inbox VALUES ('blue');
    `, []],
  ];
  for (const [name, db] of Object.entries(stores)) {
    for (const [title, ddl, refs] of probes) {
      await t.test(`${name} ${title}`, () => {
        db.exec('SAVEPOINT probe');
        try {
          db.exec(ddl);
          assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
          const targets = refs.map((key) => `${name}.${key}`);
          const registered = { ...columns };
          for (const target of targets) registered[target] = columns[`${name}.admin_principals.principal_id`];
          const report = audit();
          assert.deepEqual(report.errors, targets.map((target) => ({ code: 'UNREGISTERED_ERASURE_COLUMN', target })));
          assert.deepEqual(report.columns, Object.keys(registered).sort());
          assert.deepEqual(audit(registered).errors, []);
          for (const target of targets) {
            const missing = { ...registered };
            delete missing[target];
            assert.deepEqual(audit(missing).errors, [{ code: 'UNREGISTERED_ERASURE_COLUMN', target }]);
            assert.deepEqual(audit(registered).errors, []);
          }
        } finally {
          db.exec('ROLLBACK TO probe; RELEASE probe');
        }
        assert.deepEqual(audit().errors, []);
      });
    }
  }
});

test('Q02 两个库逐列核对主体、场次与权威记录，同表加列或新建表均不能漏检', async (t) => {
  const { workspace, authority, root, audit, close } = await openService(t);
  try {
    assert.deepEqual(audit(), []);
    const { columns } = auditErasure({ workspace, authority, root });
    for (const [name, db] of [['workspace', workspace], ['authority', authority]]) {
      const rows = db.prepare(`
        SELECT m.name AS tbl, c.name AS col FROM sqlite_schema m JOIN pragma_table_info(m.name) c
        WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%' ORDER BY m.name, c.cid
      `).all();
      const simple = new Set(['student', 'actor', 'principal', 'run', 'rid', 'student_id', 'run_id',
        'source_run_id', 'learner_opaque_id', 'actor_opaque_id', 'principal_id', 'owner_principal_id',
        'ns', 'namespace_id', 'space', 'space_id', 'event_space', 'entity_id', 'parent_entity_id', 'target', 'target_key']);
      const aliases = new Set(['principals.id', 'memberships.id', 'private_files.id', 'staging_proposals_v22.id',
        'oc_runs.id', 'alias_history.old_id', 'alias_history.current_id', 'entities.id', 'entities.superseded_by',
        'entity_components.id', 'entity_revisions.id', 'knowledge_edges.src', 'knowledge_edges.dst',
        'oc_commands.k', 'login_rate_limits_v22.scope_key', 'causal_events.payload']);
      const targets = rows.filter(({ tbl, col }) => simple.has(col) || aliases.has(`${tbl}.${col}`));
      assert.ok(targets.length > 0, name);
      assert.deepEqual(columns.filter((key) => key.startsWith(name + '.')).sort(),
        targets.map(({ tbl, col }) => `${name}.${tbl}.${col}`).sort());
      t.diagnostic(`${name} 逐列核对 ${targets.length} 个擦除登记目标`);
      for (const { tbl, col } of targets) {
        const redact = tbl === 'causal_events' || (tbl === 'spaces_v22' && col === 'owner_principal_id');
        checkRule(audit, 'columns', `${name}.${tbl}.${col}`, name === 'authority' ? ['RETAIN_AUTHORITY'] :
          [redact ? 'REDACT_PAYLOAD_AND_PSEUDONYMIZE' : 'PURGE_ROWS'], 'UNREGISTERED_ERASURE_COLUMN');
      }
      const table = name === 'workspace' ? 'oc_runs' : 'erasure_ledger';
      const probes = [
        ['CREATE TABLE probe (owner_principal_id TEXT)', `${name}.probe.owner_principal_id`],
        ['CREATE TABLE probe (body TEXT, learnerId TEXT GENERATED ALWAYS AS (body))', `${name}.probe.learnerId`],
        [`ALTER TABLE ${table} ADD COLUMN actor_opaque_id TEXT`, `${name}.${table}.actor_opaque_id`],
      ];
      if (name === 'workspace') {
        probes.push(['CREATE TABLE probe (recipient TEXT REFERENCES principals(id))', 'workspace.probe.recipient']);
        probes.push(['CREATE TABLE probe (recipient TEXT REFERENCES PRINCIPALS(id))', 'workspace.probe.recipient']);
        probes.push(['CREATE TABLE probe (recipient TEXT, FOREIGN KEY(RECIPIENT) REFERENCES principals(id))',
          'workspace.probe.recipient']);
      }
      for (const [ddl, target] of probes) {
        db.exec('SAVEPOINT change_schema');
        try {
          db.exec(ddl);
          assert.deepEqual(audit(), [['UNREGISTERED_ERASURE_COLUMN', target]], ddl);
        } finally {
          db.exec('ROLLBACK TO change_schema; RELEASE change_schema');
        }
        assert.deepEqual(audit(), []);
      }
    }
  } finally {
    await close();
  }
});

test('Q02 从真实因果账本识别事件种类，漏登单类和新增种类有独立诊断', async (t) => {
  const { workspace: db, stores, audit, close } = await openService(t);
  try {
    save(db, 'space1', 'q1', { type: 'fill', stemMd: '2+2=?', blankCount: 1, answers: { kind: 'fill', blanks: [['4']] } });
    lock(db, 'space1', 'q1', 'space1', 'lock1', [10000], stores);
    const kinds = ['Event', 'Attempt', 'ObserveAid', 'Govern', 'Evaluate', 'EvaluateSelf', 'Synthesize', 'Calibrate', 'Consume'];
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM causal_events').get().n, 0);
    for (const kind of [...kinds, 'Govern.RunReleased', 'Govern.RunUnpublished']) {
      checkRule(audit, 'events', kind, ['REDACT_PAYLOAD_AND_PSEUDONYMIZE'], 'UNREGISTERED_ERASURE_EVENT');
    }
    let attemptSeq;
    for (const kind of kinds) {
      const seq = append(db, writeInput(buildSkeleton, kind, sample(kind, attemptSeq)));
      if (kind === 'Attempt') attemptSeq = seq;
    }
    const records = db.prepare("SELECT json_extract(skeleton_json,'$.kind') AS kind, payload FROM causal_events ORDER BY seq").all();
    assert.deepEqual(records.map((r) => r.kind), kinds);
    assert.deepEqual(audit(), []);
    for (const kind of kinds) {
      checkRule(audit, 'events', kind, ['REDACT_PAYLOAD_AND_PSEUDONYMIZE'], 'UNREGISTERED_ERASURE_EVENT');
    }
    const before = db.prepare('SELECT * FROM causal_events ORDER BY seq').all();
    db.exec('SAVEPOINT new_event');
    try {
      // p05-ledger-storage.test.mjs 单测 append 拒绝未知种类。此处注入原 v1 可写的坏行，独立核对擦除审计。
      db.prepare("INSERT INTO causal_events(event_id,lock_id,event_space,concept_ids,occurred_at,recorded_at,skeleton_json,payload) " +
        "VALUES('probe-NewObservation','lock1','space1','[]',123,1700000000000,?,?)").run(JSON.stringify({
        schemaVersion: 1, kind: 'NewObservation', spaceId: 'space1', slot: null, errataEpoch: 0,
        graderId: null, ruleVersion: null, parentSeqs: [],
      }), JSON.stringify({ body: 'draft' }));
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM causal_events').get().n, before.length + 1);
      assert.deepEqual(audit(), [['UNREGISTERED_ERASURE_EVENT', 'NewObservation']]);
    } finally {
      db.exec('ROLLBACK TO new_event; RELEASE new_event');
    }
    assert.deepEqual(audit(), []);
    assert.deepEqual(db.prepare("SELECT json_extract(skeleton_json,'$.kind') AS kind, payload FROM causal_events ORDER BY seq").all(), records);
    assert.deepEqual(db.prepare('SELECT * FROM causal_events ORDER BY seq').all(), before);
  } finally {
    await close();
  }
});

test('Q02 放榜和勘误写入的事件与含学生身份的投影键都要登记', async (t) => {
  const { workspace: db, authority, root, stores, core, projections, audit, close } = await openService(t);
  try {
    const teacher = { role: 'teacher', space: 'room', id: 'teacher1' };
    const student = { role: 'student', space: 'room', id: 'learner1' };
    save(db, 'room', 'q1', { type: 'judge', stemMd: '2+2=4', answers: { kind: 'judge', value: true } });
    lock(db, 'room', 'q1', 'room', 'lock1', [10000], stores);
    core.create(teacher, 'run1', student.id, 'lock1', 'q1', ['auto']);
    core.write(student, 'run1', 'start', { type: 'begin' });
    core.write(student, 'run1', 'help', { type: 'hint' });
    core.write(student, 'run1', 'answer', { type: 'attempt', i: 0, answer: true });
    core.write(student, 'run1', 'submit', { type: 'seal' });
    core.write(teacher, 'run1', 'mark', { type: 'grade', i: 0, epoch: 0, bp: 10000 });
    core.write(teacher, 'run1', 'release', { type: 'publish' });
    core.write(teacher, 'run1', 'correct', { type: 'errata', i: 0 });
    projections.recordCalibration(student, { targetKey: 'q1', action: 'shelved' });
    const report = auditErasure({ workspace: db, authority, root });

    await t.test('因果账本逐类检查放榜与撤榜', () => {
      const kinds = db.prepare("SELECT DISTINCT json_extract(skeleton_json,'$.kind') AS kind FROM causal_events ORDER BY kind")
        .all().map(({ kind }) => kind);
      assert.deepEqual(kinds, ['Attempt', 'Calibrate', 'Evaluate', 'Govern', 'Govern.RunReleased', 'Govern.RunUnpublished', 'ObserveAid']);
      assert.deepEqual(report.events, kinds);
      assert.deepEqual(audit(), []);
      for (const kind of kinds) {
        checkRule(audit, 'events', kind, ['REDACT_PAYLOAD_AND_PSEUDONYMIZE'], 'UNREGISTERED_ERASURE_EVENT');
      }
    });
    await t.test('场次、依赖、视图和待发送记录中的键都含有学生身份', () => {
      const tables = ['oc_runs', 'oc_deps', 'oc_views', 'oc_outbox'];
      for (const table of tables) {
        const rows = db.prepare(`SELECT DISTINCT target FROM ${table}`).all();
        assert.deepEqual(rows.map(({ target }) => JSON.parse(target)), [[student.space, student.id, 'q1']], table);
      }
      const targets = tables.map((table) => `workspace.${table}.target`);
      assert.deepEqual(targets.filter((key) => !report.columns.includes(key)), []);
      for (const key of targets) checkRule(audit, 'columns', key, ['PURGE_ROWS'], 'UNREGISTERED_ERASURE_COLUMN');
    });
    await t.test('待放榜、校准和个人视图均有独立的实体键', () => {
      for (const table of ['pending_release_keys', 'learner_calibrations', 'entity_facets']) {
        const rows = db.prepare(`SELECT space_id, principal_id, target_key FROM ${table}`).all();
        assert.deepEqual(rows.map((r) => [r.space_id, r.principal_id, r.target_key]), [[student.space, student.id, 'q1']], table);
        checkRule(audit, 'columns', `workspace.${table}.target_key`, ['PURGE_ROWS'], 'UNREGISTERED_ERASURE_COLUMN');
      }
    });
  } finally {
    await close();
  }
});

test('Q02 双池以实存文件为准，漏掉一池或出现第三池均失败，审计不改文件', async (t) => {
  const { root, stores, audit, close } = await openService(t);
  try {
    stores.put(null, 'sample', 'shared');
    stores.put('learner1', 'sample', 'private');
    assert.deepEqual(audit(), []);
    checkRule(audit, 'pools', 'media_public', ['RETAIN_SHARED_MEDIA'], 'UNREGISTERED_ERASURE_POOL');
    checkRule(audit, 'pools', 'artifacts_principal', ['PURGE_PRINCIPAL_FILES'], 'UNREGISTERED_ERASURE_POOL');
    const extra = join(root, 'pool_unclassified');
    mkdirSync(extra);
    writeFileSync(join(extra, 'sample'), 'unclassified');
    try {
      assert.deepEqual(audit(), [['UNREGISTERED_ERASURE_POOL', 'pool_unclassified']]);
    } finally {
      rmSync(extra, { recursive: true });
    }
    assert.deepEqual(audit(), []);
    assert.equal(readFileSync(join(root, 'media_public/sample'), 'utf8'), 'shared');
    assert.equal(readFileSync(join(root, 'artifacts_principal/learner1/sample'), 'utf8'), 'private');
  } finally {
    await close();
  }
});

test('Q02 空白依据、未知处置和跨类别错配均拒绝', async (t) => {
  const { audit, close } = await openService(t);
  try {
    assert.deepEqual(audit(), []);
    for (const [section, target, action] of [
      ['columns', 'workspace.oc_runs.student', 'RETAIN_AUTHORITY'],
      ['columns', 'workspace.oc_views.target', 'REDACT_PAYLOAD_AND_PSEUDONYMIZE'],
      ['columns', 'workspace.causal_events.payload', 'PURGE_ROWS'],
      ['columns', 'workspace.spaces_v22.owner_principal_id', 'PURGE_ROWS'],
      ['columns', 'authority.erasure_ledger.learner_opaque_id', 'PURGE_ROWS'],
      ['events', 'Attempt', 'PURGE_ROWS'],
      ['pools', 'artifacts_principal', 'RETAIN_SHARED_MEDIA'],
      ['pools', 'media_public', 'PURGE_PRINCIPAL_FILES'],
    ]) {
      const rule = V22_ERASURE_POLICY[section][target];
      for (const invalid of [{ ...rule, reason: '  ' }, { ...rule, action: 'UNKNOWN' }, { ...rule, action }]) {
        assert.deepEqual(audit(changePolicy(section, target, invalid)), [['INVALID_ERASURE_POLICY', target]]);
        assert.deepEqual(audit(), []);
      }
    }
  } finally {
    await close();
  }
});
