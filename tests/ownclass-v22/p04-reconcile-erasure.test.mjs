import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempDisposableSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { snapshotDirectory } from './fixtures/p04-directory-snapshot.mjs';
import { materializeTierAGoldenV3Fixture } from './fixtures/v3-golden-fixtures.mjs';

const sha256 = data => createHash('sha256').update(data).digest('hex');
const memoFile = 'memo_sketch_1.png';
const memoPath = 'memos/' + memoFile;
const extraMemo = 'r2-aged';

function edit(file, sql, ...params) {
  using db = new DatabaseSync(file);
  assert.equal(db.prepare(sql).run(...params).changes, 1);
}

function read(file, sql, ...params) {
  using db = new DatabaseSync(pathToFileURL(file).href + '?mode=ro&immutable=1', { readOnly: true });
  return db.prepare(sql).all(...params).map(row => ({ ...row }));
}

function sample(t) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'oc-p04-erasure-'));
  t.after(() => temp.remove());
  const root = realpathSync.native(temp.path);
  const source = join(root, 'source');
  const fixture = materializeTierAGoldenV3Fixture(source);
  const main = join(source, 'ownclass.db');
  const authority = join(source, 'ownclass.authority.db');
  const cognitive = join(source, 'ownclass.cognitive.db');
  const [active] = read(main, `SELECT namespace_id,owner_principal_id,memo_id FROM host_memos
    WHERE instr(content,?)>0`, memoPath);
  const ns = active.namespace_id;
  const [other] = read(main, `SELECT principal_id,actor_opaque_id FROM principal_bindings
    WHERE namespace_id=? AND actor_opaque_id='opq_106'`, ns);
  assert.notEqual(active.owner_principal_id, other.principal_id);
  assert.notEqual(ns, fixture.classBNamespace);
  return {
    root, source, main, authority, cognitive, ns, otherNs: fixture.classBNamespace,
    alive: active.memo_id, owner: active.owner_principal_id, second: other.principal_id, opaque: other.actor_opaque_id,
  };
}

function addMemo(f, origin) {
  edit(f.main, `INSERT INTO host_memos
    (memo_id,namespace_id,owner_principal_id,run_id,node_id,content,tags_json,created_at,memo_seq,origin_erasure_seq)
    SELECT ?,namespace_id,?,NULL,NULL,content,tags_json,created_at,100,? FROM host_memos WHERE memo_id=?`,
  extraMemo, f.second, origin, f.alive);
}

function eraseSubject(f, through, actor = f.opaque, namespace = f.ns) {
  edit(f.authority, `INSERT INTO erasure_ledger
    (erase_op_id,namespace_id,scope_kind,learner_opaque_id,erased_through_seq,required_participants_json,accepted_at_ms)
    VALUES(?,?,'subject',?,?,'[]',1796895000001)`, 'p04-subject-' + through, namespace, actor, through);
}

function cli(f, name, { dry = false, unclaimed } = {}) {
  const target = join(f.root, name);
  const reportPath = target + '.json';
  const before = snapshotDirectory(f.source);
  const previous = readdirSync(f.root).sort();
  assert.equal(existsSync(target), false);
  const result = spawnSync(process.execPath, [
    '--disable-warning=ExperimentalWarning', join(import.meta.dirname, '../../scripts/migrate-v3-to-v2_2.mjs'),
    '--source', f.source, '--target', target, '--report', reportPath, ...(dry ? ['--dry-run'] : []),
  ], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.deepEqual(snapshotDirectory(f.source), before);
  if (unclaimed) {
    assert.equal(result.status, 1, result.stdout);
    const error = JSON.parse(result.stderr);
    assert.equal(error.code, 'BIDIRECTIONAL_MANIFEST_DIFF');
    const { issues } = JSON.parse(error.message.slice(error.code.length + 2));
    assert.ok(issues.some(issue => issue.code === 'DISPOSITION_INVALID' && issue.source?.pool === 'blobs' &&
      issue.source.path === unclaimed), error.message);
    assert.deepEqual(readdirSync(f.root).sort(), previous);
    return;
  }
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  assert.equal(summary.ok, true);
  assert.equal(summary.dryRun, dry);
  assert.equal(summary.totalManifestRows, report.pkMappings.length);
  assert.equal(report.integrity.reconciliation.differenceCount, 0);
  assert.equal(report.integrity.reconciliation.complete, false);
  assert.equal(report.integrity.reconciliation.covered.includes('artifacts_principal'), !dry);
  assert.equal(existsSync(target), !dry);
  const db = join(target, 'workspace.db');
  if (!dry) {
    assert.deepEqual(read(db, 'SELECT * FROM migration_pk_manifest ORDER BY source_db,source_table,source_pk'),
      report.pkMappings);
  }
  return { db, target, mappings: report.pkMappings };
}

function checkPrivate(f, output, path, claims) {
  const bytes = readFileSync(join(f.source, 'blobs', path));
  const links = read(output.db, 'SELECT target_key FROM migration_file_targets WHERE source_path=?', path)
    .map(row => JSON.parse(row.target_key));
  const expected = [];
  for (const { id, space, ref, keep } of claims) {
    const key = sha256(`${space}:${id}:${ref}\0${sha256(bytes)}`);
    const file = join(output.target, 'artifacts_principal', id, key);
    const rows = read(output.db, 'SELECT * FROM private_files WHERE key=?', key);
    if (keep) {
      expected.push({ db: 'workspace.db', table: 'private_files', pk: [key] },
        { pool: 'artifacts_principal', path: id + '/' + key });
      assert.deepEqual(rows, [{ key, id, space, content: null }]);
      assert.deepEqual(readFileSync(file), bytes);
    } else {
      assert.deepEqual(rows, []);
      assert.equal(existsSync(file), false);
    }
  }
  const actual = links.filter(key => key.table === 'private_files' || key.pool === 'artifacts_principal');
  assert.equal(actual.length, expected.length);
  assert.deepEqual(new Set(actual), new Set(expected));
  assert.equal(links.length, expected.length + (path === memoPath ? 2 : 0), '仅原随手记已有班级分享副本');
}

function checkMemos(f, output, action) {
  const record = output.mappings.filter(row => row.source_table === 'host_memos' && row.source_pk === extraMemo);
  const keep = action === 'PERSONAL_MEMO';
  const quarantine = action === 'QUARANTINED:ORPHAN_MEMO_OWNER';
  assert.deepEqual(record, [{
    source_db: 'ownclass.db', source_table: 'host_memos', source_pk: extraMemo,
    target_table: keep ? 'entities' : quarantine ? '__quarantined__' : '__tombstoned__',
    target_pk: keep ? `personal_${f.second}:memo_${extraMemo}` : extraMemo, transform_kind: action,
  }]);
  if (!existsSync(output.db)) return;
  assert.deepEqual(read(output.db, `SELECT reason FROM migration_quarantine_audit
    WHERE source_table='host_memos' AND source_pk=?`, extraMemo), quarantine ? [{ reason: 'ORPHAN_MEMO_OWNER' }] : []);
  assert.deepEqual(read(output.db, 'SELECT space_id FROM entities WHERE id=?', 'memo_' + extraMemo),
    keep ? [{ space_id: 'personal_' + f.second }] : []);
  checkPrivate(f, output, memoPath, [
    { id: f.owner, space: 'personal_' + f.owner, ref: `memo:${f.alive}:${memoFile}`, keep: true },
    { id: f.second, space: 'personal_' + f.second, ref: `memo:${extraMemo}:${memoFile}`, keep },
  ]);
}

for (const [name, origin, action, mode] of [
  ['绑定主体低于水位', 0, 'TOMBSTONED_BY_AUTHORITY', 'binding'],
  ['主体绑定和所有者摘要同时命中水位', 1, 'TOMBSTONED_BY_AUTHORITY', 'both'],
  ['历史主体的所有者摘要命中最高水位', 3, 'TOMBSTONED_BY_AUTHORITY', 'hash'],
  ['超过水位但旧身份已不存在', 2, 'QUARANTINED:ORPHAN_MEMO_OWNER', 'binding'],
  ['另一命名空间的同名主体', 0, 'PERSONAL_MEMO', 'different'],
]) {
  test(`M01 同图随手记${name}，演练与实存一致，撤销擦除后恢复两份私有引用`, t => {
    const f = sample(t);
    addMemo(f, origin);
    if (origin > 1) edit(f.main, 'UPDATE host_memos SET origin_erasure_seq=? WHERE memo_id=?', origin, f.alive);
    checkMemos(f, cli(f, 'control'), 'PERSONAL_MEMO');
    const actor = mode === 'hash' ? 'previous-opaque' : f.opaque;
    eraseSubject(f, 1, actor, mode === 'different' ? f.otherNs : f.ns);
    if (mode === 'hash') {
      eraseSubject(f, 3, actor);
      eraseSubject(f, 2, actor);
    }
    if (mode === 'hash' || mode === 'both') {
      edit(f.authority, 'INSERT INTO erased_subject_owners VALUES(?,?,?)', f.ns, actor, sha256(f.ns + '\0' + f.second));
    }
    try {
      checkMemos(f, cli(f, 'trial', { dry: true }), action);
      checkMemos(f, cli(f, 'actual'), action);
    } finally {
      if (mode === 'hash' || mode === 'both') {
        edit(f.authority, 'DELETE FROM erased_subject_owners WHERE learner_opaque_id=?', actor);
      }
      if (mode === 'hash') {
        for (const seq of [2, 3]) edit(f.authority, 'DELETE FROM erasure_ledger WHERE erase_op_id=?', 'p04-subject-' + seq);
      }
      edit(f.authority, "DELETE FROM erasure_ledger WHERE erase_op_id='p04-subject-1'");
      checkMemos(f, cli(f, 'restored'), 'PERSONAL_MEMO');
    }
  });
}

test('M01 单条擦除与主体擦除使随手记图片失去全部引用，禁止发布，恢复活跃引用后通过', t => {
  const f = sample(t);
  addMemo(f, 1);
  checkMemos(f, cli(f, 'control'), 'PERSONAL_MEMO');
  eraseSubject(f, 1);
  edit(f.authority, `INSERT INTO host_memo_client_keys VALUES('p04-erased',?,?,1,0,'erased')`,
    sha256(f.ns + '\0' + f.owner), f.alive);
  try {
    const trial = cli(f, 'trial', { dry: true });
    const memos = trial.mappings.filter(row => row.source_table === 'host_memos' && [extraMemo, f.alive].includes(row.source_pk));
    assert.equal(memos.length, 2);
    assert.ok(memos.every(row => row.transform_kind === 'TOMBSTONED_BY_AUTHORITY'));
    cli(f, 'unclaimed', { unclaimed: memoPath });
  } finally {
    edit(f.authority, "DELETE FROM host_memo_client_keys WHERE client_id_hash='p04-erased'");
    edit(f.authority, "DELETE FROM erasure_ledger WHERE erase_op_id='p04-subject-1'");
    checkMemos(f, cli(f, 'restored'), 'PERSONAL_MEMO');
  }
});

for (const [origin, action] of [[1, 'TOMBSTONED_BY_AUTHORITY'], [2, 'QUARANTINED:ORPHAN_TRANSCRIPT_SUBJECT']]) {
  test(`M01 共用任务手写附件，第二条记录为 ${action} 时只留第一名学生的副本`, t => {
    const f = sample(t);
    const [task] = read(f.cognitive, `SELECT transcript_id,learner_opaque_id,
      json_extract(content_json,'$.materials[0].filename') AS filename FROM chat_session_transcripts
      WHERE namespace_id=? AND transcript_id LIKE 'ai_task_%' AND json_array_length(content_json,'$.materials')=1`, f.ns);
    const [{ principal_id: id }] = read(f.main, `SELECT principal_id FROM principal_bindings
      WHERE namespace_id=? AND actor_opaque_id=?`, f.ns, task.learner_opaque_id);
    assert.notEqual(id, f.second);
    edit(f.cognitive, `INSERT INTO chat_session_transcripts
      SELECT transcript_id,namespace_id,?,?,content_json,created_at FROM chat_session_transcripts
      WHERE namespace_id=? AND learner_opaque_id=? AND transcript_id=?`,
    f.opaque, origin, f.ns, task.learner_opaque_id, task.transcript_id);
    const taskId = task.transcript_id.slice('ai_task_'.length);
    const path = `ai-task-materials/${f.ns}/${taskId}/${task.filename}`;
    const ref = `ai_mat:${taskId}:${task.filename}`;
    const claims = keep => [{ id, space: f.ns, ref, keep: true }, { id: f.second, space: f.ns, ref, keep }];
    checkPrivate(f, cli(f, 'control'), path, claims(true));
    eraseSubject(f, 1);
    try {
      const trial = cli(f, 'trial', { dry: true });
      const sourcePk = [f.ns, f.opaque, task.transcript_id].join(':');
      const disposition = output => output.mappings.filter(row =>
        row.source_table === 'chat_session_transcripts' && row.source_pk === sourcePk).map(row => row.transform_kind);
      assert.deepEqual(disposition(trial), [action]);
      const actual = cli(f, 'actual');
      assert.deepEqual(disposition(actual), [action]);
      checkPrivate(f, actual, path, claims(false));
    } finally {
      edit(f.authority, "DELETE FROM erasure_ledger WHERE erase_op_id='p04-subject-1'");
      checkPrivate(f, cli(f, 'restored'), path, claims(true));
    }
  });
}

for (const scope of ['run', 'subject']) {
  test(`M01 冻结、提交和固定的共用笔迹按 ${scope} 擦除，压缩包和预览都只留存活引用`, t => {
    const f = sample(t);
    const ink = 'ink-shared-p04';
    const ref = JSON.stringify({ artifactId: ink, revision: 1 });
    const gz = gzipSync('{"strokes":[]}');
    const png = readFileSync(join(f.source, 'blobs', memoPath));
    writeFileSync(join(f.source, 'blobs', ink + '.r1.json.gz'), gz, { flag: 'wx' });
    writeFileSync(join(f.source, 'blobs', ink + '.r1.png'), png, { flag: 'wx' });
    const runs = [f.owner, f.second].map(id => read(f.main, `SELECT run_id FROM runs
      WHERE namespace_id=? AND learner_id=? ORDER BY run_id LIMIT 1`, f.ns, id)[0].run_id);
    for (const run of runs) {
      edit(f.main, "INSERT INTO host_frozen_draft_ink VALUES(?,?,'slot',?,1,?)", f.ns, run, ink, ref);
      edit(f.main, "INSERT INTO host_submitted_evidence VALUES(?,?,'slot','delivery','{}',?,0)", f.ns, run, ref);
      edit(f.cognitive, 'INSERT INTO asset_pin_ledger VALUES(?,?,1,?,?)', f.ns, ink, run, sha256(gz));
    }
    function verify(output, keep) {
      const claims = kinds => kinds.flatMap(kind => {
        const ref = `${kind}:${ink}:r1`;
        return [{ id: f.owner, space: f.ns, ref, keep: true }, { id: f.second, space: f.ns, ref, keep }];
      });
      checkPrivate(f, output, ink + '.r1.json.gz', claims(['frozen_ink', 'sub_ev', 'pin']));
      checkPrivate(f, output, ink + '.r1.png', claims(['frozen_ink_png', 'sub_ev_png']));
    }
    verify(cli(f, 'control'), true);
    if (scope === 'run') {
      edit(f.authority, `INSERT INTO erasure_ledger
        (erase_op_id,namespace_id,scope_kind,run_id,required_participants_json,accepted_at_ms)
        VALUES('p04-run',?,'run',?,'[]',1796895000001)`, f.ns, runs[1]);
    } else {
      eraseSubject(f, 1);
    }
    try {
      const trial = cli(f, 'trial', { dry: true });
      assert.deepEqual(trial.mappings.filter(row => row.source_table === 'runs' && row.source_pk === runs[1])
        .map(row => row.transform_kind), ['TOMBSTONED_BY_AUTHORITY']);
      const output = cli(f, 'actual');
      assert.deepEqual(read(output.db, 'SELECT id FROM oc_runs WHERE id IN (?,?)', ...runs), [{ id: runs[0] }]);
      verify(output, false);
    } finally {
      edit(f.authority, "DELETE FROM erasure_ledger WHERE erase_op_id IN ('p04-subject-1','p04-run')");
      verify(cli(f, 'restored'), true);
    }
  });
}

function isolatedPin(f) {
  const [{ run_id: run }] = read(f.main, `SELECT run_id FROM runs
    WHERE namespace_id=? AND learner_id=? ORDER BY run_id LIMIT 1`, f.ns, f.owner);
  assert.deepEqual(read(f.main, 'SELECT run_id FROM runs WHERE namespace_id=? AND run_id=?', f.otherNs, run), []);
  const ink = 'p04-isolated-pin';
  const path = ink + '.r1.json.gz';
  const bytes = gzipSync('{"strokes":[[1,2],[3,4]]}');
  writeFileSync(join(f.source, 'blobs', path), bytes, { flag: 'wx' });
  edit(f.cognitive, 'INSERT INTO asset_pin_ledger VALUES(?,?,1,?,?)', f.ns, ink, run, sha256(bytes));
  const claims = [{ id: f.owner, space: f.ns, ref: `pin:${ink}:r1`, keep: true }];
  return { run, ink, path, claims };
}

test('M01 笔迹固定记录误挂另一班的作答时阻止发布，改回原班后私有文件和关系恢复', t => {
  const f = sample(t);
  const { run, ink, path, claims } = isolatedPin(f);
  checkPrivate(f, cli(f, 'control'), path, claims);
  const change = 'UPDATE asset_pin_ledger SET namespace_id=? WHERE artifact_id=? AND revision=1 AND pinned_by_run_id=?';
  edit(f.cognitive, change, f.otherNs, ink, run);
  try {
    cli(f, 'crossed', { unclaimed: path });
  } finally {
    edit(f.cognitive, change, f.ns, ink, run);
    checkPrivate(f, cli(f, 'restored'), path, claims);
  }
});

for (const [side, table] of [['authority', 'run_erasure_origins'], ['main', 'host_run_origins']]) {
  test(`M01 只有 ${table} 命中历史主体的擦除水位也要阻止笔迹发布，恢复后通过`, t => {
    const f = sample(t);
    const { run, path, claims } = isolatedPin(f);
    const actor = 'opq_historical_run';
    assert.deepEqual(read(f.main, 'SELECT principal_id FROM principal_bindings WHERE namespace_id=? AND actor_opaque_id=?',
      f.ns, actor), []);
    edit(f.main, 'UPDATE runs SET learner_opaque_id=? WHERE namespace_id=? AND run_id=?', actor, f.ns, run);
    edit(f.main, `UPDATE host_run_origins SET learner_opaque_id=?,origin_erasure_seq=2
      WHERE namespace_id=? AND run_id=?`, actor, f.ns, run);
    edit(f.authority, `UPDATE run_erasure_origins SET learner_opaque_id=?,origin_erasure_seq=2
      WHERE namespace_id=? AND run_id=?`, actor, f.ns, run);
    eraseSubject(f, 1, actor);
    checkPrivate(f, cli(f, 'control'), path, claims);
    const change = `UPDATE ${table} SET origin_erasure_seq=? WHERE namespace_id=? AND run_id=?`;
    edit(f[side], change, 1, f.ns, run);
    try {
      if (side === 'main') {
        const trial = cli(f, 'trial', { dry: true });
        const records = trial.mappings.filter(row => row.source_table === 'runs' && row.source_pk === run);
        assert.deepEqual(records.map(row => row.transform_kind), ['TOMBSTONED_BY_AUTHORITY']);
      }
      cli(f, 'conflict', { unclaimed: path });
    } finally {
      edit(f[side], change, 2, f.ns, run);
      checkPrivate(f, cli(f, 'restored'), path, claims);
    }
  });
}
