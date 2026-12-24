import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('.', import.meta.url));
const runner = 'v22-regression.test.mjs';
const helper = 'fixtures/g1-regression-integrity.mjs';
const dirs = ['g1', 'g2', 'g3', 'g4', 'supplemental', 'checks'];

// 从 9bbd9290 的三份清单和 15e84ca3 的两份执行稿分别读取 Git 原始字节计算。
const manifests = new Map([
  ['regression29.sha256', '9c95860650a4daf45a2586047207fb919c07c3d2a97c7bc963c477e1254fa411'],
  ['authority.sha256', 'edd83c202f429a2a482eaa4f0659dea70aa3c1cabbd923cc1eb4a3a1da591e26'],
  ['stores.sha256', 'e6f72c971a839ccda5acda26d92a544d62a6d200de1ebc9b4f2b99167358901d'],
]);
const executions = new Map([
  ['g1/extra.mjs', 'ab618221f810a5a6321057a4f6ad5b3bb041409f3b983a76b57dd34784e15be5'],
  ['g1/relative.mjs', 'cdc1ffaabfa9b08c44dc2832c664fe8f8012a45dc24d51a571df353972d21288'],
]);
function scriptFiles(cwd) {
  return dirs.flatMap((dir) => readdirSync(join(cwd, dir))
    .filter((file) => file.endsWith('.mjs')).map((file) => `${dir}/${file}`)).sort();
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

test('P02 逐字节核对三份原清单、29 份原脚本及两份 G1 执行稿', () => {
  const scripts = scriptFiles(source);
  assert.equal(scripts.length, 31);
  const listed = [];
  for (const [manifest, expected] of manifests) {
    const raw = readFileSync(join(source, manifest));
    assert.equal(digest(raw), expected, manifest);
    for (const line of raw.toString().split('\n').filter(Boolean)) {
      const [original, file] = line.split('  ');
      listed.push(file);
      const actual = digest(readFileSync(join(source, file)));
      assert.equal(actual, executions.get(file) ?? original, file);
    }
  }
  assert.deepEqual(listed.sort(), scripts);
});

function runManifest(cwd, error) {
  const snapshot = () => [...scriptFiles(cwd), ...manifests.keys()]
    .map((file) => [file, digest(readFileSync(join(cwd, file)))]);
  const before = snapshot();
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [
    '--test', '--test-reporter=tap', '--test-name-pattern=^v2\\.2 G1-G4 regression manifests', runner,
  ], { cwd, encoding: 'utf8', env });
  assert.ifError(result.error);
  const output = result.stdout + result.stderr;
  const lines = result.stdout.split(/\r?\n/);
  assert.equal(result.signal, null, output);
  assert.deepEqual(snapshot(), before, '校验不能改写待验脚本或清单');
  assert.equal(result.status, error ? 1 : 0, output);
  const status = error ? 'not ok' : 'ok';
  assert.ok(lines.some((line) => line.startsWith(`${status} 1 - v2.2 G1-G4 regression manifests`)), output);
  for (const summary of ['tests 1', 'cancelled 0', 'skipped 0', 'todo 0', `pass ${error ? 0 : 1}`, `fail ${error ? 1 : 0}`]) {
    assert.ok(lines.includes('# ' + summary), output);
  }
  if (error) {
    assert.ok(lines.includes("  code: 'ERR_ASSERTION'"), output);
    const message = /^  error: (?:\|[-+]?\r?\n    )?(.+)$/m.exec(result.stdout)?.[1];
    assert.equal(message?.replace(/^['"]|['"]$/g, ''), error, output);
  }
}

test('P02 真实回归入口逐项拒绝脚本或清单变动，恢复原字节后通过', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'oc-p02-integrity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'tests/ownclass-v22');
  const files = [...scriptFiles(source), ...manifests.keys(), runner, '../gates/fixtures/p02-v22-project.mjs'];
  // 父版的入口尚未拆出辅助文件，两个版本都运行各自原有的入口。
  if (existsSync(join(source, helper))) files.push(helper);
  const originals = new Map();
  for (const file of files) {
    const bytes = readFileSync(join(source, file));
    originals.set(file, bytes);
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), bytes);
  }
  runManifest(cwd);

  function replace(file, before, after) {
    const raw = originals.get(file);
    const at = raw.indexOf(before);
    assert.ok(at >= 0 && at === raw.lastIndexOf(before), `${file} 中应恰有一处 ${before}`);
    return Buffer.concat([raw.subarray(0, at), Buffer.from(after), raw.subarray(at + Buffer.byteLength(before))]);
  }
  function append(file, text) {
    return Buffer.concat([originals.get(file), Buffer.from(text)]);
  }
  const main = 'regression29.sha256';
  const exam = 'g1/exam.mjs';
  const extra = 'g1/extra.mjs';
  const relative = 'g1/relative.mjs';
  const row = (file) => originals.get(main).toString().split('\n').find((line) => line.endsWith('  ' + file)) + '\n';
  const cases = [
    ['修改正文期望', `Execution digest mismatch for ${extra}`, {
      [extra]: replace(extra, "'@ownclass/workspace-shell','REVERSE'", "'@ownclass/workspace-shell','LEGACY'"),
    }],
    ['更改夹具导入', `Execution digest mismatch for ${relative}`, {
      [relative]: replace(relative, '{createV22Project}', '{ createV22Project }'),
    }],
    ['缺少建树调用', `Execution digest mismatch for ${extra}`, {
      [extra]: replace(extra, 'createV22Project(dir)\n', ''),
    }],
    ['重复建树调用', `Execution digest mismatch for ${relative}`, {
      [relative]: replace(relative, 'createV22Project(dir)', 'createV22Project(dir)\ncreateV22Project(dir)'),
    }],
    ['改变 Windows 工具名', `Execution digest mismatch for ${relative}`, {
      [relative]: replace(relative, "'guard.exe'", "'other.exe'"),
    }],
    ['执行稿末尾追加注释', `Execution digest mismatch for ${extra}`, {
      [extra]: append(extra, '// 额外一行\n'),
    }],
    ['执行稿只增加一个回车', `Execution digest mismatch for ${relative}`, {
      [relative]: replace(relative, 'createV22Project(dir)\n', 'createV22Project(dir)\r\n'),
    }],
    ['原脚本只增加一个回车', `Digest mismatch for ${exam} in ${main}`, {
      [exam]: replace(exam, "import test from 'node:test'\n", "import test from 'node:test'\r\n"),
    }],
    ...[extra, relative].map((file) => ['用执行稿摘要替换原稿 ' + file, `Digest mismatch for ${file} in ${main}`, {
      [main]: replace(main, row(file), `${executions.get(file)}  ${file}\n`),
    }]),
    ['重复一项且漏另一项，总数仍为 31', `Duplicate manifest entry for ${exam} in ${main}`, {
      [main]: replace(main, row(extra), row(exam)),
    }],
    ['跨清单重登', `Duplicate manifest entry for ${exam} in authority.sha256`, {
      'authority.sha256': Buffer.from(row(exam)),
    }],
    ['漏登现有脚本', `Missing manifest entry for ${exam}`, {
      [main]: replace(main, row(exam), ''),
    }],
    ['登记不存在的路径', `Unknown manifest entry for g1/unknown.mjs in ${main}`, {
      [main]: replace(main, exam, 'g1/unknown.mjs'),
    }],
    ['缺少脚本', 'Expected 31 v2.2 regression scripts, found 30', { [exam]: null }],
    ['新增脚本', 'Expected 31 v2.2 regression scripts, found 32', { 'g1/another.mjs': originals.get(exam) }],
    ['新增点开头脚本', 'Expected 31 v2.2 regression scripts, found 32', { 'g1/.hidden.mjs': originals.get(exam) }],
    ['同数改名', `Unknown manifest entry for ${exam} in ${main}`, { [exam]: null, 'g1/another.mjs': originals.get(exam) }],
    ['整份清单多一个换行', 'Manifest digest mismatch for authority.sha256', {
      'authority.sha256': append('authority.sha256', '\n'),
    }],
    ['将普通脚本和对应摘要一同换成另一项', 'Manifest digest mismatch for stores.sha256', {
      'checks/stores.mjs': originals.get('checks/authority.mjs'),
      'stores.sha256': replace('authority.sha256', 'checks/authority.mjs', 'checks/stores.mjs'),
    }],
  ];
  for (const [title, message, changes] of cases) {
    await t.test(title, () => {
      try {
        for (const [file, bytes] of Object.entries(changes)) {
          if (bytes === null) unlinkSync(join(cwd, file));
          else writeFileSync(join(cwd, file), bytes);
        }
        runManifest(cwd, message);
      } finally {
        for (const file of Object.keys(changes)) {
          if (originals.has(file)) writeFileSync(join(cwd, file), originals.get(file));
          else unlinkSync(join(cwd, file));
        }
        runManifest(cwd);
      }
    });
  }
  for (const [file, bytes] of originals) assert.deepEqual(readFileSync(join(cwd, file)), bytes, file);
});
