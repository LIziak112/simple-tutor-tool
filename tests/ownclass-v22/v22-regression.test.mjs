import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertRegressionDigest } from './fixtures/g1-regression-integrity.mjs';

const V22_TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(V22_TEST_DIR, '../..');
const inputMode = process.env.OWNCLASS_V22_REGRESSION_INPUT ?? 'p08';
assert.ok(['p08', 'original'].includes(inputMode), `Invalid OWNCLASS_V22_REGRESSION_INPUT: ${inputMode}`);

// 固定 9bbd9290 的三份清单，防止同步改动脚本与对应摘要。
const CHECKSUM_MANIFESTS = {
  'regression29.sha256': '9c95860650a4daf45a2586047207fb919c07c3d2a97c7bc963c477e1254fa411',
  'authority.sha256': 'edd83c202f429a2a482eaa4f0659dea70aa3c1cabbd923cc1eb4a3a1da591e26',
  'stores.sha256': 'e6f72c971a839ccda5acda26d92a544d62a6d200de1ebc9b4f2b99167358901d',
};

const SCRIPTS = ['g1', 'g2', 'g3', 'g4', 'supplemental', 'checks']
  .flatMap((dir) => fs.globSync([`${dir}/*.mjs`, `${dir}/.*.mjs`], { cwd: V22_TEST_DIR }).sort())
  .map((rel) => rel.replaceAll('\\', '/'));

function verifySources() {
  assert.equal(SCRIPTS.length, 31, `Expected 31 v2.2 regression scripts, found ${SCRIPTS.length}`);
  const entries = new Map();
  const manifestDigests = new Map();
  for (const manifest of Object.keys(CHECKSUM_MANIFESTS)) {
    const raw = fs.readFileSync(path.join(V22_TEST_DIR, manifest));
    manifestDigests.set(manifest, hash('sha256', raw));
    for (const line of raw.toString('utf8').split('\n')) {
      if (!line) continue;
      const match = line.match(/^([0-9a-f]{64})  (.+)$/);
      assert.ok(match, `Invalid sha256 manifest entry in ${manifest}: ${line}`);
      const [, expectedHex, relPath] = match;
      assert.ok(SCRIPTS.includes(relPath), `Unknown manifest entry for ${relPath} in ${manifest}`);
      assert.ok(!entries.has(relPath), `Duplicate manifest entry for ${relPath} in ${manifest}`);
      entries.set(relPath, { expectedHex, manifest });
    }
  }
  const sources = new Map();
  for (const relPath of SCRIPTS) {
    const entry = entries.get(relPath);
    assert.ok(entry, `Missing manifest entry for ${relPath}`);
    const bytes = fs.readFileSync(path.join(V22_TEST_DIR, relPath));
    assertRegressionDigest(relPath, bytes, entry);
    sources.set(relPath, bytes);
  }
  assert.equal(entries.size, 31);
  for (const [manifest, digest] of manifestDigests) {
    assert.equal(digest, CHECKSUM_MANIFESTS[manifest], `Manifest digest mismatch for ${manifest}`);
  }
  return sources;
}

// 筛选单个脚本或切到原稿模式时，也先验全套原件。
let verified;
test('v2.2 G1-G4 regression manifests: verify 31 original digests and both adapted G1 execution digests', () => {
  verified = verifySources();
});

for (const relScript of SCRIPTS) {
  test(`v2.2 G1-G4 script: ${relScript}`, async (t) => {
    verified ??= verifySources();
    let absScript = path.join(V22_TEST_DIR, relScript);
    const original = fs.readFileSync(absScript);
    assert.ok(original.equals(verified.get(relScript)), `Script changed after verification: ${relScript}`);
    if (inputMode === 'p08') {
      const { P08_SCRIPTS, buildP08Input, assertP08Input } = await import('./fixtures/p08-regression-inputs.mjs');
      if (P08_SCRIPTS.includes(relScript)) {
        const sample = buildP08Input(relScript, original);
        const dir = fs.mkdtempSync(path.join(tmpdir(), 'ownclass-p08-'));
        t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
        absScript = path.join(dir, path.basename(relScript));
        fs.writeFileSync(absScript, sample, { flag: 'wx' });
        const bytes = fs.readFileSync(absScript);
        assertP08Input(relScript, original, bytes);
        t.diagnostic(`P08 对照 ${relScript} ${hash('sha256', original)} -> ${hash('sha256', bytes)}`);
      }
    } else {
      t.diagnostic(`原稿模式 ${relScript} ${hash('sha256', original)}`);
    }
    const res = spawnSync(process.execPath, [absScript, REPO_ROOT], {
      cwd: V22_TEST_DIR,
      encoding: 'utf8',
      timeout: 120_000,
    });
    assert.equal(
      res.status,
      0,
      `Script ${relScript} exited with ${res.status}: ${res.error ?? res.signal ?? ''}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
    );
  });
}
