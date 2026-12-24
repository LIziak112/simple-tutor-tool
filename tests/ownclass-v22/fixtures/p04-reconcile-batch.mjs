import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempDisposableSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { reconcileMigration } from '../../../scripts/v22-migrator-reconcile.mjs';

// 每道题两版，各自生成一份作答，并共同指向同一道题。每次单独启动进程，使用全新的两端。
const questions = 10_000;
const images = 64;
const fileSize = 128 * 1024;
const source = { db: 'old.db', table: 'drafts' };
const answer = { db: 'new.db', table: 'answers' };
const question = { db: 'new.db', table: 'questions' };

function build(dir, table, sql) {
  mkdirSync(dir);
  using db = new DatabaseSync(join(dir, table.db));
  db.exec(sql);
}

function buildPool(dir, pool) {
  const folder = join(dir, pool);
  mkdirSync(folder, { recursive: true });
  for (let id = 1; id <= images; id++) writeFileSync(join(folder, id + '.bin'), Buffer.alloc(fileSize, id));
  const files = readdirSync(folder);
  return {
    count: files.length,
    bytes: files.reduce((sum, name) => sum + statSync(join(folder, name)).size, 0),
  };
}

function run(root) {
  const sourceDir = join(root, 'source');
  const targetDir = join(root, 'target');
  build(sourceDir, source, `
    CREATE TABLE drafts(rev INTEGER, id INTEGER, text TEXT, PRIMARY KEY(id,rev)) STRICT, WITHOUT ROWID;
    WITH RECURSIVE sequence(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM sequence WHERE n<${questions * 2})
    INSERT INTO drafts SELECT 1+(n-1)%2, (n+1)/2, '  作答 ' || n || ' ' FROM sequence;
  `);
  build(targetDir, question, `
    CREATE TABLE questions(id INTEGER PRIMARY KEY, title TEXT) STRICT;
    CREATE TABLE answers(id INTEGER, rev INTEGER, body TEXT, PRIMARY KEY(id,rev)) STRICT, WITHOUT ROWID;
    WITH RECURSIVE sequence(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM sequence WHERE n<${questions})
    INSERT INTO questions SELECT n, '题目 ' || n FROM sequence;
    INSERT INTO answers SELECT id, 1, '作答 ' || (2*id-1) FROM questions;
    INSERT INTO answers SELECT id, 2, '作答 ' || (2*id) FROM questions;
  `);
  const files = buildPool(sourceDir, 'blobs/media');
  assert.deepEqual(files, { count: images, bytes: images * fileSize });
  assert.deepEqual(buildPool(targetDir, 'media_public'), files);
  let sourceRows = 0;
  let relationships = 0;
  function* manifest() {
    for (let id = 1; id <= questions; id++) {
      for (const rev of [1, 2]) {
        const targets = [{ ...answer, pk: [id, rev] }, { ...question, pk: [id] }];
        relationships += targets.length;
        yield { source: { ...source, pk: [id, rev] }, action: 'map', targets };
      }
    }
    for (let id = 1; id <= images; id++) {
      const path = id + '.bin';
      relationships++;
      yield { source: { pool: 'blobs/media', path }, action: 'map', targets: [{ pool: 'media_public', path }] };
    }
  }
  const policy = {
    sources: [{
      ...source,
      expect({ id, rev, text }) {
        sourceRows++;
        return { action: 'map', targets: [
          { key: { ...answer, pk: [id, rev] }, content: { id, rev, body: text.trim() } },
          { key: { ...question, pk: [id] }, content: { id, title: '题目 ' + id } },
        ] };
      },
    }],
    targets: [answer, question],
    files: [{ sourcePool: 'blobs/media', targetPool: 'media_public' }],
  };
  const cpuStart = process.cpuUsage();
  const start = performance.now();
  const result = reconcileMigration({ sourceDir, targetDir, manifest: manifest(), policy });
  const elapsedMs = performance.now() - start;
  const cpu = process.cpuUsage(cpuStart);
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  assert.equal(result.differenceCount, 0);
  assert.equal(sourceRows, questions * 2);
  assert.equal(relationships, questions * 4 + files.count);
  assert.equal(result.checkedSources, sourceRows + files.count);
  assert.equal(result.checkedTargets, questions * 3 + files.count);
  return {
    sourceRows, sourceKeys: result.checkedSources, relationships,
    targetRows: result.checkedTargets - files.count, targetKeys: result.checkedTargets,
    mediaFilesPerSide: files.count, mediaBytesPerSide: files.bytes,
    differenceCount: result.differenceCount,
    elapsedMs, cpuUserMs: cpu.user / 1000, cpuSystemMs: cpu.system / 1000,
  };
}

function main() {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'oc-p04-batch-'));
  let result;
  try {
    result = run(tmp.path);
  } catch (error) {
    result = { error: error.message };
  } finally {
    tmp.remove();
  }
  const cleaned = !existsSync(tmp.path);
  const { maxRSS } = process.resourceUsage();
  const ok = !result.error && cleaned && maxRSS > 0 && maxRSS < 512 * 1024;
  console.log(JSON.stringify({ ok, node: process.version, platform: process.platform, ...result, maxRSS, rssUnit: 'KiB', cleaned }));
  if (!ok) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) main();
