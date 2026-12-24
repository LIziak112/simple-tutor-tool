import assert from 'node:assert/strict';
import {
  existsSync, lstatSync, mkdirSync, mkdtempDisposableSync, readdirSync,
  readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import {
  claimMigrationDirectory, preflightMigrationPaths, withMigrationWorkspace,
} from '../../scripts/v22-migrator-paths.mjs';

function fixture(t, { withFiles = false } = {}) {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'oc-p04-paths-'));
  const root = realpathSync(tmp.path);
  const paths = {
    sourceDir: join(root, 'Source'),
    targetDir: join(root, 'Source-new'),
    reportPath: join(root, 'reports', 'check.json'),
    backupDir: join(root, 'backup'),
    tempDir: join(root, 'staging'),
  };
  let source;
  t.after(() => {
    try {
      if (source) assert.deepEqual(snapshot(paths.sourceDir), source, '源目录和哨兵不变');
    } finally {
      tmp.remove();
    }
  });
  mkdirSync(paths.sourceDir);
  if (withFiles) {
    writeFileSync(join(paths.sourceDir, 'keep.txt'), '源文件');
    mkdirSync(dirname(paths.reportPath));
    source = snapshot(paths.sourceDir);
  }
  return { root, paths };
}

function snapshot(path) {
  const stat = lstatSync(path, { bigint: true });
  const id = [stat.ino, stat.birthtimeNs, stat.mtimeNs];
  if (stat.isSymbolicLink()) return [...id, 'link', readlinkSync(path)];
  if (stat.isFile()) return [...id, 'file', readFileSync(path)];
  return [...id, 'dir', readdirSync(path).sort().map(name => [name, snapshot(join(path, name))])];
}

function check(root, input, expectedCode) {
  const before = snapshot(root);
  try {
    if (expectedCode) {
      assert.throws(() => preflightMigrationPaths(input), { code: expectedCode });
    } else {
      const result = preflightMigrationPaths(input);
      for (const field of ['sourceDir', 'targetDir']) {
        assert.ok(isAbsolute(result[field]), field);
        assert.equal(relative(input[field], result[field]), '', field);
      }
    }
  } finally {
    assert.deepEqual(snapshot(root), before, '预检不得创建、改写、替换或删除任何原有目录和文件');
  }
}

function alias(root, target, link = join(root, 'alias')) {
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(realpathSync(link), realpathSync(target));
  return link;
}

function observeRejection(root, run) {
  const before = snapshot(root);
  let code;
  let callbackRan = false;
  try {
    run(() => {
      callbackRan = true;
      assert.fail('源目录含联接时禁止启动回调');
    });
  } catch (error) {
    code = error.code;
  }
  return { code, callbackRan, unchanged: isDeepStrictEqual(snapshot(root), before) };
}

const sourceLinks = [
  ['shared', 'targetDir', 'new'],
  ['blobs', 'reportPath', 'check.json'],
  ['blobs/media', 'tempDir', 'staging'],
  ['blobs/attachments', 'backupDir', 'backup'],
  ['blobs/memos', 'targetDir', 'new'],
  ['archive/2025/term/assets', 'reportPath', 'check.json'],
  ['archive/loop', null, '循环'],
  ['archive/broken', null, '悬空'],
];

for (const [name, field, destination] of sourceLinks) {
  for (const dryRun of [false, true]) {
    test(`M16 ${dryRun ? '演练' : '正式'}拒绝源内联接 Source/${name}（${field ?? destination}），回调前保持原状`, t => {
      const { root, paths } = fixture(t);
      const assets = join(root, 'old-assets');
      mkdirSync(assets);
      writeFileSync(join(assets, 'keep.txt'), '旧资源');
      writeFileSync(join(paths.sourceDir, 'keep.txt'), '源文件');
      const link = join(paths.sourceDir, name);
      mkdirSync(dirname(link), { recursive: true });
      if (field) {
        alias(root, assets, link);
        paths[field] = join(assets, destination);
      } else if (destination === '循环') {
        alias(root, paths.sourceDir, link);
      } else {
        symlinkSync(join(root, 'missing'), link, process.platform === 'win32' ? 'junction' : 'dir');
        assert.ok(lstatSync(link).isSymbolicLink());
        assert.equal(existsSync(link), false);
      }
      const expected = { code: 'SOURCE_LINK_NOT_ALLOWED', callbackRan: false, unchanged: true };
      const preflight = observeRejection(root, () => preflightMigrationPaths({ ...paths, dryRun }));
      const workspace = observeRejection(root, build => withMigrationWorkspace({ ...paths, dryRun }, build));
      assert.deepEqual({ preflight, workspace }, { preflight: expected, workspace: expected });
    });
  }
}

test('M16 源内同名真实目录与独立旧资源目录可共存，允许在独立目录下新建目标', t => {
  const { root, paths } = fixture(t);
  for (const [name] of sourceLinks) {
    const dir = join(paths.sourceDir, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'keep.txt'), name);
  }
  const assets = join(root, 'old-assets');
  mkdirSync(assets);
  const keep = join(assets, 'keep.txt');
  writeFileSync(keep, '旧资源');
  paths.targetDir = join(assets, 'new');
  const before = snapshot(paths.sourceDir);
  const original = snapshot(keep);
  check(root, paths);
  assert.equal(withMigrationWorkspace(paths, stage).ok, true);
  assert.equal(readFileSync(join(paths.targetDir, 'result.txt'), 'utf8'), '完整结果');
  assert.deepEqual(snapshot(paths.sourceDir), before);
  assert.deepEqual(snapshot(keep), original);
});

test('M16 空源目录与相邻同前缀新目标可用，默认临时目录不干扰同级路径', t => {
  const { root, paths: { sourceDir, targetDir } } = fixture(t);
  check(root, { sourceDir, targetDir });
  check(root, { sourceDir, targetDir, dryRun: true });
});

test('M16 独立的预建空目标保留原目录，预检不创建报告、备份或暂存', t => {
  const { root, paths } = fixture(t);
  mkdirSync(paths.targetDir);
  check(root, paths);
  check(root, { ...paths, sourceDir: paths.targetDir, targetDir: paths.sourceDir });
});

test('M16 源与目标相同，包含折返路径时也须拒绝', t => {
  const { root, paths } = fixture(t);
  check(root, { ...paths, targetDir: paths.sourceDir }, 'TARGET_OVERLAPS_SOURCE');
  check(root, { ...paths, targetDir: paths.sourceDir + sep + 'new' + sep + '..' }, 'TARGET_OVERLAPS_SOURCE');
});

test('M16 两个方向的父子目录均按重叠拒绝，预建父目录不能被清理', t => {
  const { root, paths } = fixture(t);
  const child = join(paths.sourceDir, 'child');
  check(root, { ...paths, targetDir: join(child, 'new') }, 'TARGET_OVERLAPS_SOURCE');
  mkdirSync(child);
  check(root, { ...paths, targetDir: child }, 'TARGET_OVERLAPS_SOURCE');
  check(root, { ...paths, sourceDir: child, targetDir: paths.sourceDir }, 'TARGET_OVERLAPS_SOURCE');
});

test('M16 真实文件系统若区分大小写则允许独立目录，否则拒绝源的大小写别名', t => {
  const { root, paths } = fixture(t);
  const other = join(root, 'source');
  const code = existsSync(other) ? 'TARGET_OVERLAPS_SOURCE' : undefined;
  check(root, { ...paths, targetDir: join(other, 'new') }, code);
});

test('M16 目录别名与尚不存在的多级后缀要按最近的真实父目录判断', t => {
  const { root, paths } = fixture(t);
  const link = alias(root, paths.sourceDir);
  check(root, { ...paths, targetDir: link }, 'TARGET_OVERLAPS_SOURCE');
  check(root, { ...paths, targetDir: join(link, 'new', 'out') }, 'TARGET_OVERLAPS_SOURCE');
  check(root, { ...paths, sourceDir: link, targetDir: join(paths.sourceDir, 'out') }, 'TARGET_OVERLAPS_SOURCE');
  const child = join(paths.sourceDir, 'child');
  mkdirSync(child);
  check(root, { ...paths, sourceDir: child, targetDir: link }, 'TARGET_OVERLAPS_SOURCE');
});

for (const field of ['reportPath', 'backupDir', 'tempDir']) {
  test(`M16 ${field} 经别名落进源目录时拒绝，演练也不能写源`, t => {
    const { root, paths } = fixture(t);
    const link = alias(root, paths.sourceDir);
    const input = { ...paths, [field]: join(link, 'missing', 'out') };
    check(root, input, 'MIGRATION_PATH_OVERLAP');
    check(root, { ...input, dryRun: true }, 'MIGRATION_PATH_OVERLAP');
  });
}

for (const parent of ['targetDir', 'backupDir', 'tempDir']) {
  for (const field of ['targetDir', 'backupDir', 'tempDir', 'reportPath']) {
    if (field === parent) continue;
    test(`M16 预定的 ${field} 不能落进尚未创建的 ${parent}`, t => {
      const { root, paths } = fixture(t);
      check(root, { ...paths, [field]: join(paths[parent], 'nested', 'out') }, 'MIGRATION_PATH_OVERLAP');
    });
  }
}

test('M16 暂存或备份目录不能包含源目录', t => {
  const { root, paths } = fixture(t);
  const child = join(paths.sourceDir, 'child');
  mkdirSync(child);
  for (const field of ['tempDir', 'backupDir']) {
    check(root, { ...paths, sourceDir: child, [field]: paths.sourceDir }, 'MIGRATION_PATH_OVERLAP');
  }
});

test('M16 源内报告和外部已存在的报告都必须拒绝，保留原文件', t => {
  const { root, paths } = fixture(t);
  check(root, { ...paths, reportPath: join(paths.sourceDir, 'report.json') }, 'MIGRATION_PATH_OVERLAP');
  const reportPath = join(root, 'keep.json');
  writeFileSync(reportPath, '保留原报告');
  check(root, { ...paths, reportPath }, 'REPORT_ALREADY_EXISTS');
});

test('M16 非空目标即使只含隐藏文件也拒绝，演练和正式参数都保留原文件', t => {
  const { root, paths } = fixture(t);
  mkdirSync(paths.targetDir);
  writeFileSync(join(paths.targetDir, '.keep'), '保留原件');
  check(root, paths, 'TARGET_DIR_NOT_EMPTY');
  check(root, { ...paths, dryRun: true }, 'TARGET_DIR_NOT_EMPTY');
  mkdirSync(paths.backupDir);
  check(root, paths, 'TARGET_DIR_NOT_EMPTY');
});

function stage(workDir, inputDir) {
  writeFileSync(join(inputDir, 'input.txt'), '只供暂存');
  writeFileSync(join(workDir, 'result.txt'), '完整结果');
  return { ok: true, value: '独立报告' };
}

for (const prebuilt of [false, true]) {
  const name = prebuilt ? '预建空目标' : '全新目标';

  test(`M16 ${name}仅在回调成功后发布结果和报告，暂存输入不随结果发布`, t => {
    const { paths } = fixture(t, { withFiles: true });
    if (prebuilt) mkdirSync(paths.targetDir);
    const report = withMigrationWorkspace(paths, (workDir, inputDir) => {
      const result = stage(workDir, inputDir);
      assert.equal(existsSync(paths.reportPath), false);
      if (prebuilt) assert.deepEqual(readdirSync(paths.targetDir), []);
      else assert.equal(existsSync(paths.targetDir), false);
      return result;
    });
    assert.deepEqual(report, { ok: true, value: '独立报告' });
    assert.deepEqual(JSON.parse(readFileSync(paths.reportPath, 'utf8')), report);
    assert.deepEqual(readdirSync(paths.targetDir), ['result.txt']);
    assert.equal(readFileSync(join(paths.targetDir, 'result.txt'), 'utf8'), '完整结果');
    assert.equal(existsSync(paths.tempDir), false);
  });

  test(`M16 ${name}演练只产出报告，回调失败后也不留暂存或替换原目录`, t => {
    const { paths } = fixture(t, { withFiles: true });
    if (prebuilt) mkdirSync(paths.targetDir);
    const before = prebuilt ? snapshot(paths.targetDir) : null;
    const inspect = () => {
      if (prebuilt) assert.deepEqual(snapshot(paths.targetDir), before);
      else assert.equal(existsSync(paths.targetDir), false);
      assert.equal(existsSync(paths.tempDir), false);
    };
    const failure = new Error('写入暂存后主动中断');
    for (const dryRun of [false, true]) {
      assert.throws(() => withMigrationWorkspace({ ...paths, dryRun }, (workDir, inputDir) => {
        stage(workDir, inputDir);
        throw failure;
      }), error => error === failure);
      inspect();
      assert.equal(existsSync(paths.reportPath), false);
    }
    const report = withMigrationWorkspace({ ...paths, dryRun: true }, stage);
    inspect();
    assert.deepEqual(JSON.parse(readFileSync(paths.reportPath, 'utf8')), report);
  });

  test(`M16 ${name}被他人先写入时，保留对方文件并撤回本次报告`, t => {
    const { paths } = fixture(t, { withFiles: true });
    if (prebuilt) mkdirSync(paths.targetDir);
    let claimed;
    assert.throws(() => withMigrationWorkspace(paths, (workDir, inputDir) => {
      const result = stage(workDir, inputDir);
      if (!prebuilt) mkdirSync(paths.targetDir);
      writeFileSync(join(paths.targetDir, 'keep.txt'), '另一任务的结果');
      claimed = snapshot(paths.targetDir);
      return result;
    }), { code: prebuilt ? 'TARGET_DIR_NOT_EMPTY' : 'MIGRATION_PATH_CHANGED' });
    assert.deepEqual(snapshot(paths.targetDir), claimed);
    assert.equal(existsSync(paths.reportPath), false);
    assert.equal(existsSync(paths.tempDir), false);
  });
}

for (const [field, code] of [
  ['reportPath', 'REPORT_ALREADY_EXISTS'],
  ['backupDir', 'BACKUP_ALREADY_EXISTS'],
  ['tempDir', 'TEMP_ALREADY_EXISTS'],
]) {
  test(`M16 已有 ${field} 拒绝占用，回调不能先执行`, t => {
    const { root, paths } = fixture(t, { withFiles: true });
    if (field !== 'reportPath') {
      mkdirSync(paths[field]);
      check(root, paths, code);
    }
    writeFileSync(field === 'reportPath' ? paths[field] : join(paths[field], 'keep.txt'), '保留');
    const before = snapshot(root);
    assert.throws(() => withMigrationWorkspace(paths, () => assert.fail('预检未能阻止写入')), { code });
    assert.deepEqual(snapshot(root), before);
  });
}

test('M16 预建目标被另一空目录替换时，不能仅凭目录为空就覆盖', t => {
  const { root, paths } = fixture(t, { withFiles: true });
  const saved = join(root, 'original');
  mkdirSync(paths.targetDir);
  const before = snapshot(paths.targetDir);
  let replacement;
  assert.throws(() => withMigrationWorkspace(paths, (workDir, inputDir) => {
    const result = stage(workDir, inputDir);
    assert.ok(realpathSync(paths.targetDir).startsWith(root + sep));
    renameSync(paths.targetDir, saved);
    mkdirSync(paths.targetDir);
    replacement = snapshot(paths.targetDir);
    return result;
  }), { code: 'MIGRATION_PATH_CHANGED' });
  assert.deepEqual(snapshot(saved), before);
  assert.deepEqual(snapshot(paths.targetDir), replacement);
  assert.equal(existsSync(paths.tempDir), false);
  assert.equal(existsSync(paths.reportPath), false);
});

test('M16 冷备目录只能独占一次，后到申请不能清理或替换先到的目录', t => {
  const { root, paths } = fixture(t, { withFiles: true });
  const { backupDir } = preflightMigrationPaths(paths);
  claimMigrationDirectory(backupDir, 'BACKUP_ALREADY_EXISTS');
  assert.deepEqual(readdirSync(backupDir), []);
  writeFileSync(join(backupDir, 'keep.txt'), '首次冷备');
  const before = snapshot(root);
  assert.throws(() => claimMigrationDirectory(backupDir, 'BACKUP_ALREADY_EXISTS'), { code: 'BACKUP_ALREADY_EXISTS' });
  assert.deepEqual(snapshot(root), before);
});

test('M16 报告位置被抢占时，保留他人报告和预建目标，不发布暂存', t => {
  const { paths } = fixture(t, { withFiles: true });
  mkdirSync(paths.targetDir);
  const target = snapshot(paths.targetDir);
  let other;
  assert.throws(() => withMigrationWorkspace(paths, (workDir, inputDir) => {
    const result = stage(workDir, inputDir);
    writeFileSync(paths.reportPath, '另一任务的报告');
    other = snapshot(paths.reportPath);
    return result;
  }), { code: 'REPORT_ALREADY_EXISTS' });
  assert.deepEqual(snapshot(paths.reportPath), other);
  assert.deepEqual(snapshot(paths.targetDir), target);
  assert.equal(existsSync(paths.tempDir), false);
});

test('M16 失败仅清理本次暂存，旁入的文件原样保留', t => {
  const { paths } = fixture(t, { withFiles: true });
  const other = join(paths.tempDir, 'other.txt');
  const failure = new Error('旁入文件后中断');
  assert.throws(() => withMigrationWorkspace(paths, (workDir, inputDir) => {
    stage(workDir, inputDir);
    writeFileSync(other, '他人的文件');
    throw failure;
  }), error => error === failure);
  assert.deepEqual(readdirSync(paths.tempDir), ['other.txt']);
  assert.equal(readFileSync(other, 'utf8'), '他人的文件');
  assert.equal(existsSync(paths.targetDir), false);
  assert.equal(existsSync(paths.reportPath), false);
});

for (const field of ['targetDir', 'reportPath', 'backupDir']) {
  test(`M16 预检后 ${field} 的父目录改指向源，不能跟随新链接写入`, t => {
    const { root, paths } = fixture(t, { withFiles: true });
    const parent = join(root, 'pending');
    paths[field] = join(parent, 'out');
    const checked = preflightMigrationPaths(paths);
    const redirect = () => alias(root, paths.sourceDir, parent);
    if (field === 'backupDir') {
      redirect();
      assert.throws(() => claimMigrationDirectory(checked.backupDir, 'BACKUP_ALREADY_EXISTS'),
        { code: 'MIGRATION_PATH_CHANGED' });
    } else {
      assert.throws(() => withMigrationWorkspace(paths, (workDir, inputDir) => {
        const result = stage(workDir, inputDir);
        redirect();
        return result;
      }), { code: 'MIGRATION_PATH_CHANGED' });
    }
    assert.equal(realpathSync(parent), paths.sourceDir);
    assert.equal(existsSync(paths.targetDir), false);
    assert.equal(existsSync(paths.reportPath), false);
    assert.equal(existsSync(paths.tempDir), false);
    assert.equal(existsSync(paths.backupDir), false);
  });
}

for (const name of ['暂存根目录', '输入目录', '输出目录']) {
  test(`M16 ${name}被替换时禁止发布，清理不能删除替换进来的目录`, t => {
    const { root, paths } = fixture(t, { withFiles: true });
    let replaced;
    let other;
    const saved = join(root, 'saved');
    assert.throws(() => withMigrationWorkspace(paths, (workDir, inputDir) => {
      const result = stage(workDir, inputDir);
      replaced = { 暂存根目录: paths.tempDir, 输入目录: inputDir, 输出目录: workDir }[name];
      assert.ok(realpathSync(replaced).startsWith(root + sep));
      renameSync(replaced, saved);
      mkdirSync(replaced);
      writeFileSync(join(replaced, 'keep.txt'), '其他任务');
      other = snapshot(replaced);
      return result;
    }), { code: 'MIGRATION_PATH_CHANGED' });
    assert.deepEqual(snapshot(replaced), other);
    assert.equal(existsSync(paths.reportPath), false);
    assert.equal(existsSync(paths.targetDir), false);
  });
}
