import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, {
  constants, copyFileSync, existsSync, mkdtempDisposableSync, readFileSync, readdirSync,
  realpathSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { migrateV3ToV22 } from '../../scripts/migrate-v3-to-v2_2.mjs';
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

test('M01 命令行演练摘要披露待核范围且与报告一致', t => {
  const source = sample(t);
  const options = paths(source, 'cli', true);
  const result = spawnSync(process.execPath, [
    '--disable-warning=ExperimentalWarning', join(import.meta.dirname, '../../scripts/migrate-v3-to-v2_2.mjs'),
    '--source', source.sourceDir, '--target', options.targetDir, '--report', options.reportPath, '--dry-run',
  ], { encoding: 'utf8' });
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

test('M01 复制后同字节数的图片被替换，禁止发布目标和报告，正常复制后恢复', t => {
  const source = sample(t);
  const options = paths(source, 'damaged');
  let changed = 0;
  const copy = fs.copyFileSync;
  const replacement = t.mock.method(fs, 'copyFileSync', (from, to, ...args) => {
    const result = copy(from, to, ...args);
    if (to.startsWith(options.tempDir + sep) && to.endsWith(join('media_public', source.digest))) {
      const bytes = readFileSync(to);
      assert.deepEqual(bytes, source.media);
      bytes[0] ^= 1;
      writeFileSync(to, bytes);
      changed++;
    }
    return result;
  });
  syncBuiltinESMExports();
  try {
    rejectsImport(source, options, 'FILE_MISMATCH', issue =>
      issue.target?.pool === 'media_public' && issue.target.path === source.digest);
    assert.equal(changed, 1, '须实际替换已复制的暂存文件');
  } finally {
    replacement.mock.restore();
    syncBuiltinESMExports();
  }
  verifyImport(source, paths(source, 'restored'));
});

// 仅在新建暂存库内注入写入故障。触发器随连接销毁，不依赖导入器的映射函数。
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
    const exec = DatabaseSync.prototype.exec;
    let armed = false;
    const injected = [];
    const hook = t.mock.method(DatabaseSync.prototype, 'exec', function (statement) {
      const result = exec.call(this, statement);
      const file = this.location();
      if (!armed && file?.startsWith(options.tempDir + sep) && file.endsWith(sep + 'workspace.db') &&
          this.prepare("SELECT 1 FROM sqlite_schema WHERE name='migration_pk_manifest'").get()) {
        this.function('mark_p04_fault', id => injected.push(id));
        exec.call(this, `
          CREATE TEMP TRIGGER p04_fault AFTER INSERT ON disabled_principals
          WHEN (SELECT count(*) FROM disabled_principals)=2
          BEGIN
            SELECT mark_p04_fault(NEW.principal_id);
            ${sql}
          END;
        `);
        armed = true;
      }
      return result;
    });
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
