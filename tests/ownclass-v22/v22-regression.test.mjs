import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const V22_TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(V22_TEST_DIR, '../..');

const CHECKSUM_MANIFESTS = ['regression29.sha256', 'authority.sha256', 'stores.sha256'];

const SCRIPTS = [
  ...fs.globSync('g1/*.mjs', { cwd: V22_TEST_DIR }).sort(),
  ...fs.globSync('g2/*.mjs', { cwd: V22_TEST_DIR }).sort(),
  ...fs.globSync('g3/*.mjs', { cwd: V22_TEST_DIR }).sort(),
  ...fs.globSync('g4/*.mjs', { cwd: V22_TEST_DIR }).sort(),
  ...fs.globSync('supplemental/*.mjs', { cwd: V22_TEST_DIR }).sort(),
  ...fs.globSync('checks/*.mjs', { cwd: V22_TEST_DIR }).sort(),
].map((rel) => rel.replaceAll('\\', '/'));

test('v2.2 G1-G4 regression manifests: all 31 script SHA-256 digests match unaltered', () => {
  assert.equal(SCRIPTS.length, 31, `Expected 31 v2.2 regression scripts, found ${SCRIPTS.length}`);
  let verifiedCount = 0;
  for (const manifest of CHECKSUM_MANIFESTS) {
    const raw = fs.readFileSync(path.join(V22_TEST_DIR, manifest), 'utf8').trim();
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const match = line.match(/^([0-9a-f]{64})\s+(.+)$/);
      assert.ok(match, `Invalid sha256 manifest entry in ${manifest}: ${line}`);
      const [, expectedHex, relPath] = match;
      const bytes = fs.readFileSync(path.join(V22_TEST_DIR, relPath.trim()));
      const actualHex = crypto.createHash('sha256').update(bytes).digest('hex');
      assert.equal(actualHex, expectedHex, `Digest mismatch for ${relPath} in ${manifest}`);
      verifiedCount += 1;
    }
  }
  assert.equal(verifiedCount, 31);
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
