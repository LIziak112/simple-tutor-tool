import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertRegressionDigest } from './fixtures/g1-regression-integrity.mjs';

const V22_TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(V22_TEST_DIR, '../..');

// 固定 9bbd9290 的三份清单，防止同步改动脚本与对应摘要。
const CHECKSUM_MANIFESTS = {
  'regression29.sha256': '9c95860650a4daf45a2586047207fb919c07c3d2a97c7bc963c477e1254fa411',
  'authority.sha256': 'edd83c202f429a2a482eaa4f0659dea70aa3c1cabbd923cc1eb4a3a1da591e26',
  'stores.sha256': 'e6f72c971a839ccda5acda26d92a544d62a6d200de1ebc9b4f2b99167358901d',
};

const SCRIPTS = ['g1', 'g2', 'g3', 'g4', 'supplemental', 'checks']
  .flatMap((dir) => fs.globSync([`${dir}/*.mjs`, `${dir}/.*.mjs`], { cwd: V22_TEST_DIR }).sort())
  .map((rel) => rel.replaceAll('\\', '/'));

test('v2.2 G1-G4 regression manifests: verify 31 original digests and both adapted G1 execution digests', () => {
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
  for (const relPath of SCRIPTS) {
    const entry = entries.get(relPath);
    assert.ok(entry, `Missing manifest entry for ${relPath}`);
    assertRegressionDigest(relPath, fs.readFileSync(path.join(V22_TEST_DIR, relPath)), entry);
  }
  assert.equal(entries.size, 31);
  for (const [manifest, digest] of manifestDigests) {
    assert.equal(digest, CHECKSUM_MANIFESTS[manifest], `Manifest digest mismatch for ${manifest}`);
  }
});

for (const relScript of SCRIPTS) {
  test(`v2.2 G1-G4 script: ${relScript}`, () => {
    const absScript = path.join(V22_TEST_DIR, relScript);
    const res = spawnSync(process.execPath, [absScript, REPO_ROOT], {
      cwd: V22_TEST_DIR,
      encoding: 'utf8',
      timeout: 120_000,
    });
    assert.equal(
      res.status,
      0,
      `Script ${relScript} exited with ${res.status}:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
    );
  });
}
