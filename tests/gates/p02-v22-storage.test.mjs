import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listen } from '../../apps/server/v22/server.mjs';
import { append, buildSkeleton, lock, save } from '../../packages/ownclass-l2/kernel.mjs';
import { auditErasure, V22_ERASURE_POLICY } from '../../scripts/audit-v22-erasure.mjs';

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
    const writeEvent = (kind) => append(db, {
      eventId: 'probe-' + kind, lockId: 'lock1', spaceId: 'space1', conceptIds: [], occurred: 123,
      bp: null, skeleton: buildSkeleton({ kind, spaceId: 'space1' }), payload: JSON.stringify({ body: 'draft' }),
    });
    const kinds = ['Event', 'Attempt', 'ObserveAid', 'Govern', 'Evaluate', 'EvaluateSelf', 'Synthesize', 'Calibrate', 'Consume'];
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM causal_events').get().n, 0);
    for (const kind of [...kinds, 'Govern.RunReleased', 'Govern.RunUnpublished']) {
      checkRule(audit, 'events', kind, ['REDACT_PAYLOAD_AND_PSEUDONYMIZE'], 'UNREGISTERED_ERASURE_EVENT');
    }
    for (const kind of kinds) writeEvent(kind);
    const records = db.prepare("SELECT json_extract(skeleton_json,'$.kind') AS kind, payload FROM causal_events ORDER BY seq").all();
    assert.deepEqual(records.map((r) => r.kind), kinds);
    assert.deepEqual(audit(), []);
    for (const kind of kinds) {
      checkRule(audit, 'events', kind, ['REDACT_PAYLOAD_AND_PSEUDONYMIZE'], 'UNREGISTERED_ERASURE_EVENT');
    }
    db.exec('SAVEPOINT new_event');
    try {
      writeEvent('NewObservation');
      assert.deepEqual(audit(), [['UNREGISTERED_ERASURE_EVENT', 'NewObservation']]);
    } finally {
      db.exec('ROLLBACK TO new_event; RELEASE new_event');
    }
    assert.deepEqual(audit(), []);
    assert.deepEqual(db.prepare("SELECT json_extract(skeleton_json,'$.kind') AS kind, payload FROM causal_events ORDER BY seq").all(), records);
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
