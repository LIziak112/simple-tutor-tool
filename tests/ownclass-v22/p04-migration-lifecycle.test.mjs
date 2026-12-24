import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  constants, copyFileSync, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync,
  renameSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { migrateV3ToV22 } from '../../scripts/migrate-v3-to-v2_2.mjs';
import { snapshotDirectory } from './fixtures/p04-directory-snapshot.mjs';
import { materializeTierAGoldenV3Fixture } from './fixtures/v3-golden-fixtures.mjs';

function fixture(t) {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'oc-p04-lifecycle-'));
  t.after(() => tmp.remove());
  const root = realpathSync.native(tmp.path);
  const paths = {
    sourceDir: join(root, 'source'),
    targetDir: join(root, 'target'),
    reportPath: join(root, 'report.json'),
    tempDir: join(root, 'staging'),
    backupDir: join(root, 'cold'),
  };
  mkdirSync(paths.sourceDir);
  writeFileSync(join(root, 'keep.txt'), '用户预存文件');
  return { root, paths };
}

// 暂存目录的创建和清理会改变临时根本身的修改时间。除此之外只排除这次允许发布的产物。
function contents(root, ...published) {
  const entries = snapshotDirectory(root);
  entries.delete('');
  for (const name of entries.keys()) {
    if (published.some(item => name === item || name.startsWith(item + '/'))) entries.delete(name);
  }
  return entries;
}

function verifySource(root) {
  const initial = contents(root);
  for (const db of ['ownclass.db', 'ownclass.annotation.db', 'ownclass.cognitive.db', 'ownclass.authority.db']) {
    assert.ok(initial.get('source/' + db)?.sha256, db);
  }
  for (const pool of ['blobs', 'shared']) {
    assert.ok([...initial].some(([name, info]) => name.startsWith('source/' + pool + '/') && info.sha256), pool);
  }
  return initial;
}

test('M16 迁移函数在读库前先拦截冲突，命令行演练也不能把报告写回源', t => {
  const { root, paths } = fixture(t);
  const { sourceDir, targetDir, reportPath } = paths;
  writeFileSync(join(sourceDir, 'keep.txt'), '源内原件');
  const inside = join(sourceDir, 'report.json');
  const before = snapshotDirectory(root);
  for (const [change, code] of [
    [{ targetDir: join(sourceDir, 'child') }, 'TARGET_OVERLAPS_SOURCE'],
    [{ reportPath: inside }, 'MIGRATION_PATH_OVERLAP'],
    [{ tempDir: join(sourceDir, 'temp') }, 'MIGRATION_PATH_OVERLAP'],
    [{ backupDir: join(sourceDir, 'backup') }, 'MIGRATION_PATH_OVERLAP'],
    [{}, 'MISSING_SOURCE_DB'],
  ]) {
    for (const dryRun of [true, false]) {
      assert.throws(() => migrateV3ToV22({ ...paths, ...change, dryRun }), { code });
      assert.deepEqual(snapshotDirectory(root), before);
    }
  }
  const cli = spawnSync(process.execPath, [
    '--disable-warning=ExperimentalWarning', join(import.meta.dirname, '../../scripts/migrate-v3-to-v2_2.mjs'),
    '--source', sourceDir, '--target', targetDir, '--report', inside, '--dry-run',
  ], { encoding: 'utf8' });
  assert.equal(cli.status, 1, cli.stderr);
  assert.equal(JSON.parse(cli.stderr.trim().split('\n').at(-1)).code, 'MIGRATION_PATH_OVERLAP');
  assert.deepEqual(snapshotDirectory(root), before);

  writeFileSync(reportPath, '预存报告');
  mkdirSync(targetDir);
  writeFileSync(join(targetDir, 'keep.txt'), '预存目标');
  const occupied = snapshotDirectory(root);
  assert.throws(() => migrateV3ToV22(paths), { code: 'TARGET_DIR_NOT_EMPTY' });
  assert.throws(() => migrateV3ToV22({ ...paths, targetDir: join(root, 'fresh') }), { code: 'REPORT_ALREADY_EXISTS' });
  assert.deepEqual(snapshotDirectory(root), occupied);
});

test('M16 四库已打开后遇到缺失附件，演练和正式导入均应保留原目标及全部预存文件', t => {
  const { root, paths } = fixture(t);
  materializeTierAGoldenV3Fixture(paths.sourceDir);
  const missing = join(paths.sourceDir, 'blobs', 'attachments', 'teacher-key.pdf');
  assert.ok(realpathSync.native(missing).startsWith(root + sep));
  renameSync(missing, join(root, 'saved.pdf'));
  mkdirSync(paths.targetDir);
  const before = verifySource(root);
  for (const dryRun of [true, false]) {
    assert.throws(() => migrateV3ToV22({ ...paths, dryRun }), { code: 'MISSING_SOURCE_BLOB', detail: missing });
    assert.deepEqual(contents(root), before, '源、预存文件、预建空目录身份不变，暂存和报告均不残留');
  }
});

function stoppedWal(root, sourceDir, teacherId) {
  const source = join(sourceDir, 'ownclass.db');
  const writer = join(root, 'fixture-writer.db');
  copyFileSync(source, writer, constants.COPYFILE_EXCL);
  const db = new DatabaseSync(writer);
  const marker = '仅存于停写日志的教师显示名';
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
    const base = readFileSync(writer);
    const original = db.prepare('SELECT display_name FROM host_accounts WHERE account_id=?').get(teacherId);
    assert.notEqual(original.display_name, marker);
    const update = db.prepare('UPDATE host_accounts SET display_name=? WHERE account_id=?').run(marker, teacherId);
    assert.equal(update.changes, 1);
    assert.deepEqual(readFileSync(writer), base, '新显示名不能已经进主库');
    assert.ok(statSync(writer + '-wal').size > 32, 'WAL 应有已提交的数据帧');
    // 单连接已提交且不再写入。封存库文件与 WAL，源快照不带共享内存文件。
    copyFileSync(writer, source);
    copyFileSync(writer + '-wal', source + '-wal', constants.COPYFILE_EXCL);
  } finally {
    db.close();
  }
  assert.equal(existsSync(source + '-shm'), false);
  return marker;
}

function checkReport(report, file, dryRun) {
  assert.equal(report.ok, true);
  assert.equal(report.dryRun, dryRun);
  assert.equal(report.integrity.pragmaIntegrityCheck, 'ok');
  assert.equal(report.integrity.pragmaForeignKeyCheckCount, 0);
  assert.ok(report.integrity.totalManifestRows > 0);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), JSON.parse(JSON.stringify(report)));
}

for (const withWal of [false, true]) {
  test(`M16 ${withWal ? '带非空 WAL 的停写快照' : '冷快照'}演练不发布目标，正式导入保留四库、双目录和旧报告`, t => {
    const { root, paths } = fixture(t);
    const fx = materializeTierAGoldenV3Fixture(paths.sourceDir);
    const marker = withWal ? stoppedWal(root, paths.sourceDir, fx.teacherLin.id) : null;
    const before = verifySource(root);
    const dryReport = join(root, 'dry.json');
    const dry = migrateV3ToV22({ ...paths, dryRun: true, reportPath: dryReport });
    checkReport(dry, dryReport, true);
    assert.equal(existsSync(paths.targetDir), false);
    assert.deepEqual(contents(root, 'dry.json'), before);

    const beforePublish = contents(root);
    const result = migrateV3ToV22(paths);
    checkReport(result, paths.reportPath, false);
    assert.deepEqual(contents(root, 'target', 'report.json'), beforePublish);
    assert.equal(existsSync(paths.tempDir), false);
    const authority = join(paths.targetDir, 'authority.db');
    assert.ok(statSync(authority).size > 0);
    const ws = new DatabaseSync(join(paths.targetDir, 'workspace.db'), { readOnly: true });
    try {
      const record = ws.prepare(
        'SELECT display_name FROM space_member_profiles WHERE space_id=? AND principal_id=?',
      ).get(fx.classANamespace, fx.teacherLin.id);
      assert.ok(record?.display_name);
      if (withWal) assert.equal(record.display_name, marker, '须实际读取 WAL 内的变更');
      assert.equal(ws.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally {
      ws.close();
    }
  });
}
