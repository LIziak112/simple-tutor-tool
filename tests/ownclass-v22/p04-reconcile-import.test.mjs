import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, {
  constants, copyFileSync, existsSync, mkdtempDisposableSync, readFileSync, readdirSync,
  realpathSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { migrateV3ToV22 } from '../../scripts/migrate-v3-to-v2_2.mjs';
import { reconcileImport } from '../../scripts/v22-migrator-reconcile-import.mjs';
import { snapshotDirectory } from './fixtures/p04-directory-snapshot.mjs';
import { materializeTierAGoldenV3Fixture } from './fixtures/v3-golden-fixtures.mjs';

function rows(file, sql, ...parameters) {
  const read = new DatabaseSync(pathToFileURL(file).href + '?mode=ro&immutable=1', { readOnly: true });
  try {
    return read.prepare(sql).all(...parameters).map(row => ({ ...row }));
  } finally {
    read.close();
  }
}

function sample(t, { wal = false, ghost = false } = {}) {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'oc-p04-import-'));
  t.after(() => tmp.remove());
  const root = realpathSync.native(tmp.path);
  const sourceDir = join(root, 'source');
  const fx = materializeTierAGoldenV3Fixture(sourceDir);
  const file = join(sourceDir, 'ownclass.db');
  const disabled = [
    { principal_id: fx.teacherLin.id, disabled_at: '2026-12-01' },
    { principal_id: fx.teacherWang.id, disabled_at: '2026-12-02' },
  ].sort((a, b) => a.principal_id < b.principal_id ? -1 : 1);
  const admins = rows(file, 'SELECT account_id AS principal_id FROM host_admin_accounts ORDER BY account_id');
  assert.ok(admins.length > 0);
  const [image] = rows(file, 'SELECT filename FROM host_media_namespaces WHERE namespace_id=?', fx.classANamespace);
  const media = readFileSync(join(sourceDir, 'blobs', 'media', image.filename));
  const digest = createHash('sha256').update(media).digest('hex');
  const writer = wal ? join(root, 'writer.db') : file;
  if (wal) copyFileSync(file, writer, constants.COPYFILE_EXCL);
  const db = new DatabaseSync(writer);
  try {
    if (wal) db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
    const insert = db.prepare('INSERT INTO host_disabled_accounts(account_id,disabled_at) VALUES(?,?)');
    for (const row of disabled) insert.run(row.principal_id, row.disabled_at);
    if (ghost) insert.run('ghost-p04', '2026-12-03');
    db.prepare('INSERT INTO host_media_namespaces(namespace_id,filename,created_at) VALUES(?,?,?)')
      .run(fx.classBNamespace, image.filename, '2026-12-04');
    if (wal) {
      // 只封存已提交的主文件和日志。两条禁用记录只在日志中，不复制共享内存。
      copyFileSync(writer, file);
      copyFileSync(writer + '-wal', file + '-wal', constants.COPYFILE_EXCL);
    }
  } finally {
    db.close();
  }
  if (wal) {
    assert.equal(existsSync(file + '-shm'), false);
    assert.deepEqual(rows(file, 'SELECT account_id FROM host_disabled_accounts'), []);
  }
  const before = snapshotDirectory(sourceDir);
  for (const name of ['ownclass.db', 'ownclass.authority.db', 'ownclass.cognitive.db', 'ownclass.annotation.db']) {
    assert.ok(before.get(name)?.sha256, name);
  }
  for (const dir of ['shared/', 'blobs/']) {
    assert.ok([...before].some(([name, info]) => name.startsWith(dir) && info.sha256), dir);
  }
  return {
    root, sourceDir, admins, disabled, before, media, digest, filename: image.filename,
    spaces: [fx.classANamespace, fx.classBNamespace].sort(),
  };
}

function paths(source, name, dryRun = false) {
  return {
    sourceDir: source.sourceDir,
    targetDir: join(source.root, name),
    tempDir: join(source.root, name + '-stage'),
    reportPath: join(source.root, name + '.json'),
    dryRun,
  };
}

function verifyImport(source, options) {
  const report = migrateV3ToV22(options);
  assert.equal(report.ok, true);
  assert.equal(report.dryRun, options.dryRun);
  assert.deepEqual(snapshotDirectory(source.sourceDir), source.before);
  assert.equal(existsSync(options.tempDir), false);
  const checked = report.integrity.reconciliation;
  assert.ok(checked, '演练和正式导入必须报告已核与待核范围');
  assert.deepEqual(JSON.parse(readFileSync(options.reportPath, 'utf8')).integrity.reconciliation, checked);
  assert.equal(checked.complete, false, '仍有业务表待核，不能宣称全量通过');
  assert.ok(checked.pending.includes('ownclass.db.host_accounts'));
  assert.ok(!checked.covered.includes('ownclass.db.host_accounts'));
  for (const table of [
    'ownclass.db.host_admin_accounts', 'ownclass.db.host_disabled_accounts',
    'workspace.db.admin_principals', 'workspace.db.disabled_principals',
  ]) {
    assert.ok(checked.covered.includes(table), table);
    assert.ok(!checked.pending.includes(table), table);
  }
  assert.ok(checked.checkedSources >= source.admins.length + source.disabled.length);
  assert.ok(checked.checkedTargets >= source.admins.length + source.disabled.length);
  if (options.dryRun) {
    assert.equal(existsSync(options.targetDir), false);
    assert.ok(checked.pending.includes('media_public'));
    assert.ok(!checked.covered.includes('media_public'));
    return checked;
  }
  for (const pool of ['blobs/media', 'media_public']) {
    assert.ok(checked.covered.includes(pool), pool);
    assert.ok(!checked.pending.includes(pool), pool);
  }
  const workspace = join(options.targetDir, 'workspace.db');
  assert.deepEqual(rows(workspace, 'SELECT principal_id FROM admin_principals ORDER BY principal_id'), source.admins);
  assert.deepEqual(rows(workspace, 'SELECT * FROM disabled_principals ORDER BY principal_id'), source.disabled);
  const publicMedia = rows(workspace, `
    SELECT space_id, media_key, filename, mime_type, size_bytes, sha256, visibility_slot, entity_id
    FROM media_public_assets WHERE filename=? ORDER BY space_id
  `, source.filename);
  assert.deepEqual(publicMedia, source.spaces.map(space => ({
    space_id: space, media_key: source.digest, filename: source.filename, mime_type: 'image/png',
    size_bytes: source.media.length, sha256: source.digest, visibility_slot: 'public', entity_id: null,
  })));
  const links = rows(workspace, `
    SELECT m.source_pk, a.asset_id, a.space_id, a.filename FROM migration_pk_manifest m
    LEFT JOIN media_public_assets a ON m.target_pk=a.asset_id
    WHERE m.source_db='ownclass.db' AND m.source_table='host_media_namespaces'
      AND m.target_table='media_public_assets'
    ORDER BY a.space_id
  `);
  assert.deepEqual(links.map(link => [JSON.parse(link.source_pk), link.space_id, link.filename]),
    source.spaces.map(space => [[space, source.filename], space, source.filename]),
    '两个班的复合键应各自反查到本班的资产行');
  const targets = rows(workspace, `
    SELECT target_key FROM migration_file_manifest JOIN migration_file_targets USING(source_path)
    WHERE source_path=? AND action='map'
  `, 'media/' + source.filename);
  assert.equal(targets.length, 3);
  assert.deepEqual(new Set(targets.map(row => JSON.parse(row.target_key))), new Set([
    { pool: 'media_public', path: source.digest },
    ...links.map(link => ({ db: 'workspace.db', table: 'media_public_assets', pk: [link.asset_id] })),
  ]), '一个原文件对应两个班级的业务引用和一份物理副本');
  assert.deepEqual(readFileSync(join(options.targetDir, 'media_public', source.digest)), source.media);
  return checked;
}

function rejectsImport(source, options, code, location) {
  const previous = readdirSync(source.root).sort();
  assert.throws(() => migrateV3ToV22(options), error => {
    assert.equal(error.code, 'BIDIRECTIONAL_MANIFEST_DIFF');
    assert.ok(error.issues.some(issue => issue.code === code && location(issue)), JSON.stringify(error.issues));
    return true;
  });
  assert.deepEqual(snapshotDirectory(source.sourceDir), source.before);
  assert.deepEqual(readdirSync(source.root).sort(), previous, '失败不应发布目标、报告或留下暂存目录');
}

for (const wal of [false, true]) {
  test(`M01 四库${wal ? '带已提交 WAL 的快照' : '冷快照'}演练区分未落盘文件，正式导入反查两班共用一张图`, t => {
    const source = sample(t, { wal });
    const trial = verifyImport(source, paths(source, 'trial', true));
    const actual = verifyImport(source, paths(source, 'import'));
    assert.ok(actual.checkedTargets > trial.checkedTargets, '演练不应统计尚未落盘的媒体目标');
  });
}

test('M01 无主体的禁用记录在旧版会被静默漏登，演练和正式导入都要阻止发布', t => {
  const source = sample(t, { ghost: true });
  for (const dryRun of [true, false]) {
    rejectsImport(source, paths(source, dryRun ? 'trial' : 'import', dryRun), 'SOURCE_MISSING', issue =>
      issue.source?.db === 'ownclass.db' && issue.source.table === 'host_disabled_accounts' &&
      issue.source.pk.length === 1 && issue.source.pk[0] === 'ghost-p04');
  }
});

function runCli(options, trigger) {
  const preload = trigger && `
    import { DatabaseSync } from 'node:sqlite';
    import { sep } from 'node:path';
    const prefix = ${JSON.stringify(join(dirname(options.targetDir), '.oc-v22-'))};
    DatabaseSync.prototype.exec = (${faultingExec})(DatabaseSync.prototype.exec, prefix,
      ${JSON.stringify(trigger)}, (...proof) => { process.stderr.write(JSON.stringify({ proof }) + '\\n'); });
  `;
  const result = spawnSync(process.execPath, [
    ...(preload ? ['--import', 'data:text/javascript,' + encodeURIComponent(preload)] : []),
    '--disable-warning=ExperimentalWarning', join(import.meta.dirname, '../../scripts/migrate-v3-to-v2_2.mjs'),
    '--source', options.sourceDir, '--target', options.targetDir, '--report', options.reportPath,
    ...(options.dryRun ? ['--dry-run'] : []),
  ], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test('M01 命令行演练摘要披露待核范围且与报告一致', t => {
  const source = sample(t);
  const options = paths(source, 'cli', true);
  const result = runCli(options);
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  const checked = JSON.parse(readFileSync(options.reportPath, 'utf8')).integrity.reconciliation;
  assert.equal(summary.ok, true);
  assert.equal(summary.dryRun, true);
  assert.equal(summary.reconciliationComplete, false);
  assert.equal(summary.checkedSources, checked.checkedSources);
  assert.equal(summary.checkedTargets, checked.checkedTargets);
  assert.equal(summary.pendingCount, checked.pending.length);
  assert.ok(summary.pendingCount > 0);
  assert.equal(existsSync(options.targetDir), false);
  assert.deepEqual(snapshotDirectory(source.sourceDir), source.before);
});

function changeSource(source, sql, ...parameters) {
  const file = join(source.sourceDir, 'ownclass.db');
  {
    using db = new DatabaseSync(file);
    assert.equal(db.prepare(sql).run(...parameters).changes, 1);
  }
  source.before = snapshotDirectory(source.sourceDir);
}

for (const dryRun of [true, false]) {
  test(`M01 命令行${dryRun ? '演练' : '正式导入'}拒绝坏字节，合法替换字符及内嵌 NUL 可无损恢复`, t => {
    const source = sample(t);
    const id = source.admins[0].principal_id;
    const file = join(source.sourceDir, 'ownclass.db');
    const valid = 'E4B8AD00E5AD97EFBFBD';
    const damaged = '323032362D31322D3138FF';
    const physical = hex => assert.deepEqual(rows(file, `
      SELECT typeof(disabled_at) kind, hex(CAST(disabled_at AS BLOB)) bytes FROM host_disabled_accounts WHERE account_id=?
    `, id), [{ kind: 'text', bytes: hex }]);
    function accepts(name, hex) {
      physical(hex);
      const options = paths(source, name, dryRun);
      const result = runCli(options);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).dryRun, dryRun);
      const { reconciliation } = JSON.parse(readFileSync(options.reportPath, 'utf8')).integrity;
      assert.equal(reconciliation.differenceCount, 0);
      assert.ok(reconciliation.covered.includes('ownclass.db.host_disabled_accounts'));
      assert.equal(existsSync(options.targetDir), !dryRun);
      if (!dryRun) {
        assert.deepEqual(rows(join(options.targetDir, 'workspace.db'), `
          SELECT typeof(disabled_at) kind, hex(CAST(disabled_at AS BLOB)) bytes FROM disabled_principals WHERE principal_id=?
        `, id), [{ kind: 'text', bytes: hex }]);
      }
      assert.deepEqual(snapshotDirectory(source.sourceDir), source.before);
    }
    const restore = () => changeSource(source,
      "UPDATE host_disabled_accounts SET disabled_at='中'||char(0)||'字'||char(65533) WHERE account_id=?", id);
    restore();
    accepts('valid', valid);
    changeSource(source, `UPDATE host_disabled_accounts SET disabled_at=CAST(X'${damaged}' AS TEXT) WHERE account_id=?`, id);
    physical(damaged);
    const previous = readdirSync(source.root).sort();
    try {
      const result = runCli(paths(source, 'damaged', dryRun));
      assert.deepEqual(snapshotDirectory(source.sourceDir), source.before);
      assert.equal(result.status, 1, result.stdout);
      assert.equal(result.stdout, '');
      const error = JSON.parse(result.stderr);
      assert.equal(error.code, 'BIDIRECTIONAL_MANIFEST_DIFF');
      assert.doesNotMatch(result.stderr, /2026-12-18|323032362D31322D3138|�/i);
      const detail = JSON.parse(error.message.slice(error.code.length + 2));
      const key = { db: 'ownclass.db', table: 'host_disabled_accounts', pk: [id] };
      assert.ok(detail.issues.some(issue => issue.code === 'TEXT_NOT_LOSSLESS' && issue.column === 'disabled_at' &&
        isDeepStrictEqual(issue.source, key)), error.message);
      assert.deepEqual(readdirSync(source.root).sort(), previous, '坏字节不得发布目标、报告或留下暂存目录');
    } finally {
      restore();
      accepts('restored', valid);
    }
  });
}

function rejectReplacement(t, source, target, original) {
  const options = paths(source, 'damaged');
  let changed = 0;
  const copy = fs.copyFileSync;
  const replacement = t.mock.method(fs, 'copyFileSync', (from, to, ...args) => {
    const result = copy(from, to, ...args);
    if (to.startsWith(options.tempDir + sep) && to.endsWith(join(target.pool, target.path))) {
      const bytes = readFileSync(to);
      assert.deepEqual(bytes, original);
      bytes[0] ^= 1;
      writeFileSync(to, bytes);
      changed++;
    }
    return result;
  });
  syncBuiltinESMExports();
  try {
    rejectsImport(source, options, 'FILE_MISMATCH', issue => isDeepStrictEqual(issue.target, target));
    assert.equal(changed, 1, '须实际替换已复制的暂存文件');
  } finally {
    replacement.mock.restore();
    syncBuiltinESMExports();
  }
}

test('M01 复制后同字节数的图片被替换，禁止发布目标和报告，正常复制后恢复', t => {
  const source = sample(t);
  rejectReplacement(t, source, { pool: 'media_public', path: source.digest }, source.media);
  verifyImport(source, paths(source, 'restored'));
});

function sharedMemoSample(t) {
  const source = sample(t);
  const file = join(source.sourceDir, 'ownclass.db');
  const image = 'memo_sketch_1.png';
  const memo = rows(file, 'SELECT memo_id,owner_principal_id FROM host_memos WHERE instr(content,?)>0', image);
  assert.equal(memo.length, 1);
  const [{ memo_id: active, owner_principal_id: owner }] = memo;
  const deleted = 'review-deleted';
  changeSource(source, `INSERT INTO host_memos
    (memo_id, namespace_id, owner_principal_id, run_id, node_id, content, tags_json, created_at, memo_seq, origin_erasure_seq)
    SELECT ?, namespace_id, owner_principal_id, run_id, node_id, content, tags_json, created_at, 9001, origin_erasure_seq
    FROM host_memos WHERE memo_id=?`, deleted, active);
  changeSource(source, `INSERT INTO host_memo_client_keys
    (client_id_hash,owner_key_hash,memo_id,memo_seq,origin_erasure_seq,state)
    VALUES ('review-client','review-owner',?,9001,0,'deleted')`, deleted);
  assert.deepEqual(rows(file, `SELECT m.memo_id,k.state FROM host_memos m
    LEFT JOIN host_memo_client_keys k USING(memo_id) WHERE instr(m.content,?)>0 ORDER BY m.memo_id`, image),
  [{ memo_id: active, state: null }, { memo_id: deleted, state: 'deleted' }]);
  const bytes = readFileSync(join(source.sourceDir, 'blobs', 'memos', image));
  const digest = createHash('sha256').update(bytes).digest('hex');
  const space = 'personal_' + owner;
  const privateKey = id => createHash('sha256').update(`${space}:${owner}:memo:${id}:${image}\0${digest}`).digest('hex');
  return { source, image, deleted, bytes, owner, space, keep: privateKey(active), remove: privateKey(deleted) };
}

test('M01 已删随手记和活跃记录共用图片，只为活跃记录保留私有文件', t => {
  const { source, image, deleted, bytes, owner, space, keep, remove } = sharedMemoSample(t);
  const trial = paths(source, 'trial', true);
  verifyImport(source, trial);
  const tombstone = {
    source_db: 'ownclass.db', source_table: 'host_memos', source_pk: deleted,
    target_table: '__tombstoned__', target_pk: deleted, transform_kind: 'TOMBSTONED_BY_AUTHORITY',
  };
  assert.deepEqual(JSON.parse(readFileSync(trial.reportPath, 'utf8')).pkMappings.filter(row =>
    row.source_table === 'host_memos' && row.source_pk === deleted), [tombstone]);
  const actual = paths(source, 'actual');
  verifyImport(source, actual);
  const db = join(actual.targetDir, 'workspace.db');
  assert.deepEqual(rows(db, "SELECT * FROM migration_pk_manifest WHERE source_table='host_memos' AND source_pk=?", deleted),
    [tombstone]);
  assert.deepEqual(rows(db, 'SELECT key,id,space FROM private_files WHERE key IN (?,?)', keep, remove),
    [{ key: keep, id: owner, space }]);
  const pool = join(actual.targetDir, 'artifacts_principal', owner);
  assert.deepEqual(readFileSync(join(pool, keep)), bytes);
  assert.equal(existsSync(join(pool, remove)), false);
  const targets = rows(db, 'SELECT target_key FROM migration_file_targets WHERE source_path=?', 'memos/' + image)
    .map(row => JSON.parse(row.target_key)).filter(key => key.pool === 'artifacts_principal' || key.table === 'private_files');
  assert.deepEqual(new Set(targets), new Set([
    { pool: 'artifacts_principal', path: owner + '/' + keep },
    { db: 'workspace.db', table: 'private_files', pk: [keep] },
  ]));
});

test('M01 同图的随手记已有删除记录，仍须拒绝活跃私有文件被等长替换', t => {
  const { source, owner, keep, bytes } = sharedMemoSample(t);
  verifyImport(source, paths(source, 'control'));
  rejectReplacement(t, source, { pool: 'artifacts_principal', path: owner + '/' + keep }, bytes);
  verifyImport(source, paths(source, 'restored'));
});

test('M01 同图的随手记已有删除记录，仍须拒绝活跃私有文件缺少库行', t => {
  const { source, keep, image } = sharedMemoSample(t);
  verifyImport(source, paths(source, 'control'));
  const options = paths(source, 'damaged');
  const injected = [];
  const hook = injectFault(t, options, `private_files WHEN NEW.key='${keep}'
    BEGIN
      DELETE FROM private_files WHERE key=NEW.key;
      SELECT mark_p04_fault(changes());
    END;`, changed => injected.push(changed));
  try {
    rejectsImport(source, options, 'TARGET_MISSING', issue =>
      isDeepStrictEqual(issue.source, { pool: 'blobs', path: 'memos/' + image }) &&
      isDeepStrictEqual(issue.target, { db: 'workspace.db', table: 'private_files', pk: [keep] }));
  } finally {
    hook.mock.restore();
    assert.deepEqual(injected, [1]);
    verifyImport(source, paths(source, 'restored'));
  }
});

// 仅在新建暂存库内注入写入故障。触发器随连接销毁，不依赖导入器的映射函数。
function injectFault(t, options, trigger, mark) {
  const exec = faultingExec(DatabaseSync.prototype.exec, options.tempDir + sep, trigger, mark);
  return t.mock.method(DatabaseSync.prototype, 'exec', exec);
}

function faultingExec(exec, prefix, trigger, mark) {
  let armed = false;
  return function (statement) {
    const result = exec.call(this, statement);
    const file = this.location();
    if (!armed && file?.startsWith(prefix) && file.endsWith(sep + 'workspace.db') &&
        this.prepare("SELECT 1 FROM sqlite_schema WHERE name='migration_pk_manifest'").get()) {
      this.function('mark_p04_fault', { varargs: true }, mark);
      exec.call(this, `CREATE TEMP TRIGGER p04_fault AFTER INSERT ON ${trigger}`);
      armed = true;
    }
    return result;
  };
}

for (const [name, code, sql] of [
  ['重复登记', 'SOURCE_DUPLICATE', `
    INSERT INTO migration_pk_manifest VALUES
      ('ownclass.db','host_disabled_accounts',NEW.principal_id,'disabled_principals',NEW.principal_id,'MIGRATED');
  `],
  ['丢失禁用记录', 'TARGET_MISSING', `
    DELETE FROM disabled_principals WHERE principal_id=NEW.principal_id;
  `],
  ['行数相同但互换禁用日期', 'CONTENT_MISMATCH', `
    UPDATE disabled_principals SET disabled_at=CASE disabled_at
      WHEN '2026-12-01' THEN '2026-12-02' ELSE '2026-12-01' END;
  `],
  ['多出无来源禁用记录', 'TARGET_ORPHAN', `
    INSERT INTO principals(id) VALUES('orphan-p04');
    INSERT INTO disabled_principals VALUES('orphan-p04','2026-12-03');
  `],
]) {
  test(`M01 真实导入${name}要定位并阻止发布，撤销故障后成功`, t => {
    const source = sample(t);
    const options = paths(source, 'damaged');
    const injected = [];
    const hook = injectFault(t, options, `disabled_principals
      WHEN (SELECT count(*) FROM disabled_principals)=2
      BEGIN
        SELECT mark_p04_fault(NEW.principal_id);
        ${sql}
      END;
    `, id => injected.push(id));
    try {
      rejectsImport(source, options, code, issue => {
        const isDuplicate = code === 'SOURCE_DUPLICATE';
        const key = isDuplicate ? issue.source : issue.target;
        const expected = code === 'TARGET_ORPHAN' ? 'orphan-p04' : injected[0];
        return key?.db === (isDuplicate ? 'ownclass.db' : 'workspace.db') &&
          key.table === (isDuplicate ? 'host_disabled_accounts' : 'disabled_principals') &&
          key.pk.length === 1 && key.pk[0] === expected;
      });
      assert.equal(injected.length, 1, '临时故障须实际触发一次');
      assert.ok(source.disabled.some(row => row.principal_id === injected[0]));
    } finally {
      hook.mock.restore();
    }
    verifyImport(source, paths(source, 'restored'));
  });
}

const missingImage = 'review-missing.png';
const missingReason = 'MISSING_LEGACY_MEDIA_FILE_ON_DISK';

function dispositionSample(t, kind) {
  const source = sample(t);
  const space = source.spaces[0];
  if (kind === 'missing') {
    assert.equal(existsSync(join(source.sourceDir, 'blobs', 'media', missingImage)), false);
    changeSource(source, `INSERT INTO host_media_namespaces(namespace_id,filename,created_at)
      VALUES(?,?,'2026-12-05')`, space, missingImage);
  }
  const [table, pk, targetTable, action] = {
    admin: ['host_admin_accounts', [source.admins[0].principal_id], 'admin_principals', 'MIGRATED'],
    disabled: ['host_disabled_accounts', [source.disabled[0].principal_id], 'disabled_principals', 'MIGRATED'],
    media: ['host_media_namespaces', [space, source.filename], 'media_public_assets', 'PUBLIC_MEDIA'],
    missing: ['host_media_namespaces', [space, missingImage], '__quarantined__', 'QUARANTINED:' + missingReason],
  }[kind];
  const sourceKey = { db: 'ownclass.db', table, pk };
  const sourcePk = pk.length === 1 ? pk[0] : JSON.stringify(pk);
  const targetPk = kind === 'media' ? [space, source.filename, source.digest.slice(0, 12)].join(':') : sourcePk;
  function verify(name) {
    const options = paths(source, name);
    const checked = verifyImport(source, options);
    assert.ok(checked.covered.includes('ownclass.db.' + table));
    const db = join(options.targetDir, 'workspace.db');
    const where = "WHERE source_db='ownclass.db' AND source_table=? AND source_pk=?";
    assert.deepEqual(rows(db, `SELECT target_table,target_pk,transform_kind FROM migration_pk_manifest ${where}`,
      table, sourcePk), [{ target_table: targetTable, target_pk: targetPk, transform_kind: action }]);
    assert.deepEqual(rows(db, `SELECT reason FROM migration_quarantine_audit ${where}`, table, sourcePk),
      kind === 'missing' ? [{ reason: missingReason }] : []);
  }
  return { source, sourceKey, sourcePk, verify };
}

for (const [name, kind, table, mutation] of [
  ['管理员错记为媒体', 'admin', 'migration_pk_manifest', "transform_kind='PUBLIC_MEDIA'"],
  ['禁用账号保留目标却标记墓碑', 'disabled', 'migration_pk_manifest', "transform_kind='TOMBSTONED_BY_AUTHORITY'"],
  ['媒体错记为普通迁移', 'media', 'migration_pk_manifest', "transform_kind='MIGRATED'"],
  ['缺图隔离理由前缀被同长替换', 'missing', 'migration_pk_manifest',
    "transform_kind='NOT_APPROVEDMISSING_LEGACY_MEDIA_FILE_ON_DISK'"],
  ['缺图隔离占位键错配', 'missing', 'migration_pk_manifest', "target_pk='not-source-metadata'"],
  ['缺图隔离审计丢失', 'missing', 'migration_quarantine_audit', null],
  ['缺图隔离审计理由冲突', 'missing', 'migration_quarantine_audit', "reason='OTHER_REASON'"],
  ['缺图隔离审计复合键错配', 'missing', 'migration_quarantine_audit',
    "source_pk=json_set(NEW.source_pk,'$[1]','review-other.png')"],
]) {
  test(`M01 真实处置${name}时阻止发布，定位完整源键，恢复后通过`, t => {
    const { source, sourceKey, sourcePk, verify } = dispositionSample(t, kind);
    verify('valid');
    const options = paths(source, 'damaged');
    const injected = [];
    const change = mutation ? `UPDATE ${table} SET ${mutation}` : `DELETE FROM ${table}`;
    const hook = injectFault(t, options, `${table}
      WHEN NEW.source_db='ownclass.db' AND NEW.source_table='${sourceKey.table}'
        AND NEW.source_pk='${sourcePk.replaceAll("'", "''")}'
      BEGIN
        ${change} WHERE source_db=NEW.source_db AND source_table=NEW.source_table AND source_pk=NEW.source_pk;
        SELECT mark_p04_fault(NEW.source_pk,changes());
      END;
    `, (key, changes) => injected.push([key, changes]));
    try {
      rejectsImport(source, options, 'DISPOSITION_INVALID', issue => isDeepStrictEqual(issue.source, sourceKey));
    } finally {
      hook.mock.restore();
      assert.deepEqual(injected, [[sourcePk, 1]], '仅修改指定来源的一条真实记录');
      verify('restored');
    }
  });
}

const approvedMissing = 'absent-\uFFFD.png';
const mappedImage = '插图-\uFFFD.png';
const mappedPath = 'media/' + mappedImage;
const privateMarker = 'p04-private-payload';

function manifestFixture(t) {
  const source = sample(t);
  const space = source.spaces[0];
  const missingPk = JSON.stringify([space, approvedMissing]);
  const assetId = [space, mappedImage, source.digest.slice(0, 12)].join(':');
  const asset = { db: 'workspace.db', table: 'media_public_assets', pk: [assetId] };
  assert.equal(existsSync(join(source.sourceDir, 'blobs', 'media', approvedMissing)), false);
  writeFileSync(join(source.sourceDir, 'blobs', mappedPath), source.media, { flag: 'wx' });
  for (const filename of [approvedMissing, mappedImage]) {
    changeSource(source, "INSERT INTO host_media_namespaces(namespace_id,filename,created_at) VALUES(?,?,'2026-12-05')",
      space, filename);
  }
  function verify(name) {
    const options = paths(source, name);
    const result = runCli(options);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(snapshotDirectory(source.sourceDir), source.before);
    const report = JSON.parse(readFileSync(options.reportPath, 'utf8'));
    assert.equal(report.integrity.reconciliation.differenceCount, 0);
    assert.equal(report.integrity.reconciliation.complete, false);
    assert.equal(JSON.parse(result.stdout).totalManifestRows, report.pkMappings.length);
    const db = join(options.targetDir, 'workspace.db');
    const where = "WHERE source_db='ownclass.db' AND source_table='host_media_namespaces' AND source_pk=?";
    assert.deepEqual(rows(db, `SELECT target_table,target_pk=source_pk AS same,transform_kind
      FROM migration_pk_manifest ${where}`, missingPk), [{
      target_table: '__quarantined__', same: 1, transform_kind: 'QUARANTINED:' + missingReason,
    }]);
    assert.deepEqual(rows(db, `SELECT reason FROM migration_quarantine_audit ${where}`, missingPk), [{ reason: missingReason }]);
    assert.deepEqual(rows(db, 'SELECT action FROM migration_file_manifest WHERE source_path=?', mappedPath), [{ action: 'map' }]);
    const keys = rows(db, 'SELECT target_key FROM migration_file_targets WHERE source_path=?', mappedPath);
    assert.equal(keys.length, 2);
    assert.deepEqual(new Set(keys.map(row => row.target_key)), new Set([
      JSON.stringify(asset), JSON.stringify({ pool: 'media_public', path: source.digest }),
    ]));
    assert.deepEqual(readFileSync(join(options.targetDir, 'media_public', source.digest)), source.media);
    return options;
  }
  function reject(trigger, proof, ...locations) {
    verify('control');
    const previous = readdirSync(source.root).sort();
    try {
      const result = runCli(paths(source, 'damaged'), trigger);
      assert.deepEqual(snapshotDirectory(source.sourceDir), source.before);
      const [injection, ...diagnostic] = result.stderr.trim().split('\n');
      assert.deepEqual(JSON.parse(injection), { proof }, '临时触发器必须命中指定的物理记录');
      assert.equal(result.status, 1, result.stdout);
      assert.equal(result.stdout, '');
      const error = JSON.parse(diagnostic.join('\n'));
      assert.equal(error.code, 'BIDIRECTIONAL_MANIFEST_DIFF');
      assert.ok(!error.message.includes(privateMarker));
      assert.ok(!error.message.toLowerCase().includes(Buffer.from(privateMarker).toString('hex')));
      const { issues } = JSON.parse(error.message.slice(error.code.length + 2));
      for (const locate of locations) assert.ok(issues.some(locate), error.message);
      assert.deepEqual(readdirSync(source.root).sort(), previous, '失败不发布目标、暂存目录和报告');
    } finally {
      verify('restored');
    }
  }
  return { source, asset, missingPk, verify, reject };
}

for (const [table, column, replace] of [
  ['migration_pk_manifest', 'target_pk', true],
  ['migration_pk_manifest', 'source_pk', true],
  ['migration_pk_manifest', 'source_db', false],
  ['migration_pk_manifest', 'source_table', false],
  ['migration_pk_manifest', 'target_table', false],
  ['migration_pk_manifest', 'transform_kind', false],
  ['migration_quarantine_audit', 'source_pk', true],
  ['migration_quarantine_audit', 'source_db', false],
  ['migration_quarantine_audit', 'source_table', false],
  ['migration_quarantine_audit', 'reason', false],
  ['migration_file_manifest', 'action', false],
  ['migration_file_targets', 'target_key', true],
]) {
  test(`M01 命令行核对 ${table}.${column} 原文，坏字节阻止发布，恢复合法中文和替换字符后成功`, t => {
    const { missingPk, reject } = manifestFixture(t);
    const select = table.startsWith('migration_file_') ? `NEW.source_path='${mappedPath}'` :
      `NEW.source_table='host_media_namespaces' AND NEW.source_pk='${missingPk}'`;
    const value = replace
      ? `CAST(replace(NEW.${column},char(65533),CAST(X'FF' AS TEXT)) AS TEXT)`
      : `CAST('${privateMarker}'||X'FF' AS TEXT)`;
    const check = replace
      ? `hex(${column})=replace(hex(NEW.${column}),'EFBFBD','FF')`
      : `hex(${column})=hex('${privateMarker}')||'FF'`;
    const edge = table === 'migration_file_targets' ? " AND json_extract(NEW.target_key,'$.table')='media_public_assets'" : '';
    reject(`${table} WHEN ${select}${edge}
      BEGIN
        UPDATE ${table} SET ${column}=${value} WHERE rowid=NEW.rowid;
        SELECT mark_p04_fault(changes(), typeof(${column}), ${column}=NEW.${column}, ${check})
          FROM ${table} WHERE rowid=NEW.rowid;
      END;`, [1, 'text', 0, 1], issue => {
      const target = issue.target;
      if (issue.code !== 'TEXT_NOT_LOSSLESS' || issue.column !== column || target?.db !== 'workspace.db' ||
          target.table !== table || !Array.isArray(target.pk) || !target.pk.length) return false;
      if (table === 'migration_quarantine_audit') return Number.isSafeInteger(target.pk[0]) && target.pk[0] > 0;
      if (table.startsWith('migration_file_')) return target.pk[0] === mappedPath &&
        !JSON.stringify(target.pk).includes('media_public_assets');
      return (column === 'source_db' || target.pk[0] === 'ownclass.db') &&
        (column === 'source_table' || target.pk[1] === 'host_media_namespaces') &&
        (column === 'source_pk' || target.pk[2] === missingPk);
    });
  });
}

test('M01 文件清单和关系的同一路径损坏后外键仍成立，命令行分别报告两表的坏文本', t => {
  const { reject } = manifestFixture(t);
  const damaged = "CAST(replace(NEW.source_path,char(65533),CAST(X'FF' AS TEXT)) AS TEXT)";
  const location = table => issue => issue.code === 'TEXT_NOT_LOSSLESS' && issue.column === 'source_path' &&
    issue.target?.db === 'workspace.db' && issue.target.table === table && Array.isArray(issue.target.pk);
  reject(`migration_file_targets WHEN NEW.source_path='${mappedPath}'
      AND json_extract(NEW.target_key,'$.table')='media_public_assets'
    BEGIN
      UPDATE migration_file_manifest SET source_path=${damaged} WHERE source_path=NEW.source_path;
      UPDATE migration_file_targets SET source_path=${damaged} WHERE source_path=NEW.source_path;
      SELECT mark_p04_fault(changes(), (SELECT count(*) FROM migration_file_manifest WHERE source_path=${damaged}),
        hex(${damaged})=replace(hex(NEW.source_path),'EFBFBD','FF'));
    END;`, [2, 1, 1], location('migration_file_manifest'), location('migration_file_targets'));
});

for (const [name, code, statement] of [
  ['漏登业务引用', 'MAPPING_MISMATCH', 'DELETE FROM migration_file_targets WHERE rowid=NEW.rowid;'],
  ['重排字段重复登记同一引用', 'MAPPING_DUPLICATE', `INSERT INTO migration_file_targets
    VALUES(NEW.source_path,json_object('pk',json_extract(NEW.target_key,'$.pk'),'db','workspace.db','table','media_public_assets'));`],
  ['含损坏的 JSON 文本', 'DISPOSITION_INVALID', `UPDATE migration_file_targets
    SET target_key='{${privateMarker}' WHERE rowid=NEW.rowid;`],
  ['键含多余字段', 'DISPOSITION_INVALID', `UPDATE migration_file_targets
    SET target_key=json_set(NEW.target_key,'$.payload','${privateMarker}') WHERE rowid=NEW.rowid;`],
  ['键含重复字段', 'DISPOSITION_INVALID', `UPDATE migration_file_targets
    SET target_key='{"db":"${privateMarker}",'||substr(NEW.target_key,2) WHERE rowid=NEW.rowid;`],
  ['无对应旧文件', 'SOURCE_UNKNOWN', `INSERT INTO migration_file_manifest VALUES('media/no-source.png','map');
    INSERT INTO migration_file_targets VALUES('media/no-source.png',NEW.target_key);`],
]) {
  test(`M01 文件关系${name}时命令行按来源定位并拒绝发布，恢复后成功`, t => {
    const { asset, reject } = manifestFixture(t);
    const path = code === 'SOURCE_UNKNOWN' ? 'media/no-source.png' : mappedPath;
    reject(`migration_file_targets WHEN NEW.source_path='${mappedPath}'
        AND json_extract(NEW.target_key,'$.table')='media_public_assets'
      BEGIN
        ${statement}
        SELECT mark_p04_fault(changes());
      END;`, [1], issue => issue.code === code && isDeepStrictEqual(issue.source, { pool: 'blobs', path }) &&
      (!code.startsWith('MAPPING_') || isDeepStrictEqual(issue.target, asset)));
  });
}

// 正式入口在对账前已做外键检查。这里只改本次合成的成品库，核实独立对账也能发现没有父行的关系。
test('M01 独立核对从文件关系反查不在清单的来源，读后源和目标不变，移除孤立关系后通过', t => {
  const { source, asset, verify } = manifestFixture(t);
  const { targetDir } = verify('control');
  const workspace = join(targetDir, 'workspace.db');
  const path = 'media/unlisted.png';
  function check() {
    const before = snapshotDirectory(targetDir);
    try {
      using stack = new DisposableStack();
      const databases = new Map();
      for (const name of ['ownclass.db', 'ownclass.authority.db', 'ownclass.annotation.db', 'ownclass.cognitive.db']) {
        const uri = pathToFileURL(join(source.sourceDir, name)).href + '?mode=ro&immutable=1';
        databases.set(name, stack.use(new DatabaseSync(uri, { readOnly: true })));
      }
      return reconcileImport({ source: { dir: source.sourceDir, databases }, workDir: targetDir, dryRun: false });
    } finally {
      assert.deepEqual(snapshotDirectory(source.sourceDir), source.before);
      assert.deepEqual(snapshotDirectory(targetDir), before);
    }
  }
  assert.equal(check().differenceCount, 0);
  {
    using db = new DatabaseSync(workspace, { enableForeignKeyConstraints: false });
    assert.equal(db.prepare('INSERT INTO migration_file_targets VALUES(?,?)').run(path, JSON.stringify(asset)).changes, 1);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all().map(row => row.table), ['migration_file_targets']);
  }
  try {
    assert.throws(check, error => {
      assert.equal(error.code, 'BIDIRECTIONAL_MANIFEST_DIFF');
      assert.ok(error.issues.some(issue => issue.code === 'SOURCE_UNKNOWN' &&
        isDeepStrictEqual(issue.source, { pool: 'blobs', path })), error.message);
      return true;
    });
  } finally {
    {
      using db = new DatabaseSync(workspace);
      assert.equal(db.prepare('DELETE FROM migration_file_targets WHERE source_path=?').run(path).changes, 1);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    }
    assert.equal(check().differenceCount, 0);
  }
});
