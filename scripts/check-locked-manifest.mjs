#!/usr/bin/env node
/**
 * Machine-Enforced Contract, Core, Spec & Test Lock Gate (LOCKED_MANIFEST.sha256)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const MANIFEST_PATH = path.join(ROOT, 'LOCKED_MANIFEST.sha256');

const LOCKED_FILES = [
  'packages/kernel-core/src/contracts.ts',
  'packages/kernel-core/src/jcs.ts',
  'packages/kernel-core/src/spec-compiler.ts',
  'packages/kernel-core/src/blind-sanitize.ts',
  'packages/kernel-core/src/rollup-policy.ts',
  'packages/kernel-core/src/transition-policy.ts',
  'packages/kernel-core/src/projection-policy.ts',
  'packages/kernel-core/tests/type-isolation.test-d.ts',
  'packages/kernel-core/tests/spec-compiler.test.mjs',
  'packages/kernel-core/tests/naive-reference.mjs',
  'packages/kernel-core/tests/layer0-core.test.mjs',
  'packages/kernel-runtime/src/schema.sql',
  'packages/kernel-runtime/tests/runtime-engine.test.mjs',
  'tests/shadow/shadow-fixtures.json',
  'tests/shadow/shadow-diff.test.mjs',
  'packages/kernel-runtime/tests/v2a-async-lifecycle.test.mjs',
  'tests/dst/dst-and-metamorphic.test.mjs',
  'tests/redteam/redteam-attack-tree.test.mjs',
  'tests/tck/driver-plugin-tck.test.mjs',
  'examples/cleanroom-chemistry-lab/chemistry-lab.test.mjs',
  'scripts/run-mutant-audit.mjs',
  'packages/kernel-runtime/src/sqlite-store.ts',
  'packages/kernel-runtime/tests/sqlite-persistence.test.mjs',
  'baselines/diff-adjudication.json',
  'docs/ccr/CCR-001-denominator-and-grace-period.md',
  'specs/inv1_blind_noninterference.qnt',
  'specs/inv2_attempt_joint_watermark.qnt',
  'specs/verify-models.mjs',
  'specs/refinement-mapping.mjs',
  'specs/tests/refinement-mapping.test.mjs',
  'scripts/check-purity.mjs',
  'scripts/check-locked-manifest.mjs',
];

function sha256File(relPath) {
  const abs = path.join(ROOT, relPath);
  if (!fs.existsSync(abs)) return null;
  const content = fs.readFileSync(abs);
  return crypto.createHash('sha256').update(content).digest('hex');
}

if (process.argv.includes('--update')) {
  const lines = [];
  for (const rel of LOCKED_FILES) {
    const hash = sha256File(rel);
    if (!hash) {
      console.error(`Cannot lock missing file: ${rel}`);
      process.exit(1);
    }
    lines.push(`${hash}  ${rel}`);
  }
  fs.writeFileSync(MANIFEST_PATH, lines.join('\n') + '\n', 'utf8');
  console.log(`Updated ${path.relative(ROOT, MANIFEST_PATH)} (${lines.length} locked files).`);
  process.exit(0);
}

if (!fs.existsSync(MANIFEST_PATH)) {
  console.error('LOCK GATE FAILED: LOCKED_MANIFEST.sha256 is missing.');
  process.exit(1);
}

const manifestLines = fs
  .readFileSync(MANIFEST_PATH, 'utf8')
  .split('\n')
  .map((l) => l.trim())
  .filter(Boolean);

const mismatches = [];
for (const line of manifestLines) {
  const match = line.match(/^([a-f0-9]{64})\s+(.+)$/);
  if (!match) {
    mismatches.push(`Malformed manifest line: ${line}`);
    continue;
  }
  const [, expectedHash, relPath] = match;
  const actualHash = sha256File(relPath);
  if (!actualHash) {
    mismatches.push(`Missing locked file: ${relPath}`);
  } else if (actualHash !== expectedHash) {
    mismatches.push(`Modified locked file: ${relPath} (expected ${expectedHash.slice(0, 12)}, got ${actualHash.slice(0, 12)})`);
  }
}

if (mismatches.length > 0) {
  if (process.env.CCR_APPROVED === 'true') {
    console.warn('LOCK GATE BYPASSED via CCR_APPROVED=true (human-approved CCR). Remember to run --update.');
    process.exit(0);
  }
  console.error(
    'LOCK GATE FAILED: Protected baseline files were modified without an approved CCR!\n' +
      mismatches.map((m) => '  - ' + m).join('\n') +
      '\nSubmit docs/CCR_TEMPLATE.md for human approval instead of editing locked contracts/core/specs/tests.'
  );
  process.exit(1);
}

console.log(`LOCK GATE PASSED (${manifestLines.length} locked files verified intact).`);
