import { randomUUID } from 'node:crypto';
import {
  closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, opendirSync, openSync, readdirSync, realpathSync,
  renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

function reject(code, detail) {
  throw Object.assign(new Error(code + ': ' + detail), { code, detail });
}

function inspectPath(field, input) {
  if (typeof input !== 'string' || !input) reject('INVALID_ARGS', field);
  const requested = resolve(input);
  if (process.platform === 'win32') {
    const segments = requested.slice(parse(requested).root.length).split(sep);
    if (/^\\\\[?.]\\/.test(requested) || segments.some(s => /[. ]$|[:*?"<>|]/.test(s) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s))) {
      reject('INVALID_MIGRATION_PATH', requested);
    }
  }

  // 先找最近的已有父目录。悬空链接也算占用，不能按一段尚未创建的路径处理。
  let ancestor = requested;
  const suffix = [];
  try {
    while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
      if (dirname(ancestor) === ancestor) reject('INVALID_MIGRATION_PATH', requested);
      suffix.unshift(basename(ancestor));
      ancestor = dirname(ancestor);
    }
    const real = realpathSync.native(ancestor);
    const stat = statSync(real, { bigint: true });
    if (suffix.length && !stat.isDirectory()) reject('INVALID_MIGRATION_PATH', requested);
    return { requested, path: join(real, ...suffix), parent: suffix.length ? real : dirname(real), stat: suffix.length ? null : stat };
  } catch (error) {
    if (ancestor === requested && ['ENOENT', 'ELOOP'].includes(error.code)) {
      const occupied = { reportPath: 'REPORT_ALREADY_EXISTS', backupDir: 'BACKUP_ALREADY_EXISTS', tempDir: 'TEMP_ALREADY_EXISTS' };
      if (occupied[field]) reject(occupied[field], requested);
    }
    if (['ENOTDIR', 'ENOENT', 'ELOOP', 'ERR_INVALID_ARG_VALUE'].includes(error.code)) {
      reject('INVALID_MIGRATION_PATH', requested);
    }
    throw error;
  }
}

function contains(parent, path) {
  const tail = relative(parent, path);
  return !isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep);
}

function overlaps(a, b) {
  return [a.requested, a.path].some(left =>
    [b.requested, b.path].some(right => contains(left, right) || contains(right, left)));
}

function rejectSourceLinks(sourceDir) {
  // 源内链接可能让同级输出落到旧资源中。逐批读目录项，只保留待查子目录。
  const pending = [sourceDir];
  while (pending.length) {
    const path = pending.pop();
    if (lstatSync(path).isSymbolicLink()) reject('SOURCE_LINK_NOT_ALLOWED', path);
    const dir = opendirSync(path);
    try {
      for (let child = dir.readSync(); child; child = dir.readSync()) {
        if (child.isSymbolicLink()) reject('SOURCE_LINK_NOT_ALLOWED', join(path, child.name));
        if (child.isDirectory()) pending.push(join(path, child.name));
      }
    } finally {
      dir.closeSync();
    }
  }
}

export function preflightMigrationPaths({
  sourceDir, targetDir, reportPath = null, backupDir = null, tempDir = null, dryRun = false,
} = {}) {
  if (typeof dryRun !== 'boolean') reject('INVALID_ARGS', 'dryRun');
  const source = inspectPath('sourceDir', sourceDir);
  const target = inspectPath('targetDir', targetDir);
  if (!source.stat) reject('MISSING_SOURCE_DIR', source.path);
  if (!source.stat.isDirectory()) reject('INVALID_MIGRATION_PATH', source.path);
  if (overlaps(source, target)) reject('TARGET_OVERLAPS_SOURCE', source.path + ' <-> ' + target.path);

  const paths = [source, target];
  function add(field, value) {
    if (value === null) return null;
    const entry = inspectPath(field, value);
    for (const existing of paths) {
      if (overlaps(existing, entry)) reject('MIGRATION_PATH_OVERLAP', existing.path + ' <-> ' + entry.path);
    }
    paths.push(entry);
    return entry;
  }

  const report = add('reportPath', reportPath);
  const backup = add('backupDir', backupDir);
  const temp = add('tempDir', tempDir ?? join(dryRun ? tmpdir() : target.parent, '.oc-v22-' + randomUUID()));
  if (target.stat && !target.stat.isDirectory()) reject('INVALID_MIGRATION_PATH', target.path);
  if (target.stat && readdirSync(target.path).length) reject('TARGET_DIR_NOT_EMPTY', target.path);
  if (report?.stat) reject('REPORT_ALREADY_EXISTS', report.path);
  if (backup?.stat) reject('BACKUP_ALREADY_EXISTS', backup.path);
  if (temp.stat) reject('TEMP_ALREADY_EXISTS', temp.path);
  rejectSourceLinks(source.path);
  return Object.freeze({
    sourceDir: source.path,
    targetDir: target.path,
    reportPath: report?.path ?? null,
    backupDir: backup?.path ?? null,
    tempDir: temp.path,
    dryRun,
  });
}

function entry(path) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function sameEntry(path, before) {
  const now = entry(path);
  return before?.dev === now?.dev && before?.ino === now?.ino && before?.birthtimeNs === now?.birthtimeNs;
}

function prepareParent(path) {
  const parent = dirname(path);
  if (inspectPath('parent', parent).path !== parent) reject('MIGRATION_PATH_CHANGED', parent);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (realpathSync.native(parent) !== parent) reject('MIGRATION_PATH_CHANGED', parent);
}

export function claimMigrationDirectory(path, occupiedCode) {
  prepareParent(path);
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') reject(occupiedCode, path);
    throw error;
  }
  const created = entry(path);
  if (!created?.isDirectory() || realpathSync.native(path) !== path) reject('MIGRATION_PATH_CHANGED', path);
  return created;
}

function publishTarget({ targetDir, tempDir }, workDir, original) {
  prepareParent(targetDir);
  if (!sameEntry(targetDir, original)) reject('MIGRATION_PATH_CHANGED', targetDir);
  if (original && readdirSync(targetDir).length) reject('TARGET_DIR_NOT_EMPTY', targetDir);

  // Windows 无法直接用目录替换空目录。原目录先独立保管，发布失败时原样放回。
  if (process.platform === 'win32' && original) {
    const saved = join(tempDir, 'original');
    renameSync(targetDir, saved);
    try {
      if (!sameEntry(saved, original) || readdirSync(saved).length) reject('MIGRATION_PATH_CHANGED', saved);
      renameSync(workDir, targetDir);
    } catch (error) {
      if (!entry(targetDir)) renameSync(saved, targetDir);
      throw error;
    }
    return;
  }
  renameSync(workDir, targetDir);
}

function writeReport(reportPath, report) {
  const json = JSON.stringify(report, null, 2) + '\n';
  prepareParent(reportPath);
  let file;
  try {
    const fd = openSync(reportPath, 'wx', 0o600);
    try {
      file = fstatSync(fd, { bigint: true });
      writeFileSync(fd, json);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (!sameEntry(reportPath, file)) reject('MIGRATION_PATH_CHANGED', reportPath);
    return file;
  } catch (error) {
    if (file && sameEntry(reportPath, file)) unlinkSync(reportPath);
    if (error.code === 'EEXIST') reject('REPORT_ALREADY_EXISTS', reportPath);
    throw error;
  }
}

export function withMigrationWorkspace(input, build) {
  const paths = preflightMigrationPaths(input);
  const { tempDir, targetDir, reportPath, dryRun } = paths;
  const original = entry(targetDir);
  const workDir = join(tempDir, 'output');
  const inputDir = join(tempDir, 'input');
  const workspace = claimMigrationDirectory(tempDir, 'TEMP_ALREADY_EXISTS');
  const owned = new Map();
  let reportFile;
  let published = false;
  try {
    for (const path of [inputDir, workDir]) owned.set(path, claimMigrationDirectory(path, 'TEMP_ALREADY_EXISTS'));
    const report = build(workDir, inputDir);
    if (!sameEntry(tempDir, workspace)) reject('MIGRATION_PATH_CHANGED', tempDir);
    for (const [path, stat] of owned) {
      if (!sameEntry(path, stat)) reject('MIGRATION_PATH_CHANGED', path);
      if (path === inputDir || dryRun) {
        rmSync(path, { recursive: true });
        owned.delete(path);
      }
    }
    if (reportPath) reportFile = writeReport(reportPath, report);
    if (!dryRun) publishTarget(paths, workDir, original);
    published = true;
    return report;
  } catch (error) {
    if (reportFile && sameEntry(reportPath, reportFile)) unlinkSync(reportPath);
    throw error;
  } finally {
    try {
      if (sameEntry(tempDir, workspace)) {
        const saved = join(tempDir, 'original');
        if (published && original && sameEntry(saved, original)) rmdirSync(saved);
        for (const [path, stat] of owned) {
          if (sameEntry(path, stat)) rmSync(path, { recursive: true });
        }
        if (readdirSync(tempDir).length === 0) rmdirSync(tempDir);
      }
    } catch (error) {
      if (!published) throw error;
      process.emitWarning('结果已发布，暂存目录未能清理 ' + tempDir + ' ' + error.code);
    }
  }
}
