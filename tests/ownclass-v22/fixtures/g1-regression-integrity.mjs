import assert from 'node:assert/strict';
import { hash } from 'node:crypto';

// 15e84ca3 的执行稿只允许以下三处夹具差异，逆向还原后仍须命中 9bbd9290 的原稿摘要。
const EXECUTION_DIGESTS = new Map([
  ['g1/extra.mjs', 'ab618221f810a5a6321057a4f6ad5b3bb041409f3b983a76b57dd34784e15be5'],
  ['g1/relative.mjs', 'cdc1ffaabfa9b08c44dc2832c664fe8f8012a45dc24d51a571df353972d21288'],
]);

const importAnchor = "import {spawnSync,execFileSync} from 'node:child_process'\n";
const setupAnchor = "const cwd=resolve(process.argv[2]), dir=mkdtempSync(join(tmpdir(),'g1-check-'))\ntry{\n";
const FIXTURE_EDITS = [
  [importAnchor, importAnchor + "import {createV22Project} from '../../gates/fixtures/p02-v22-project.mjs'\n"],
  [setupAnchor, setupAnchor + 'createV22Project(dir)\n'],
  [
    "const bin=join(dir,'guard'),src=join(dir,'packages/ownclass-l2/src')\n",
    "const bin=join(dir,process.platform==='win32'?'guard.exe':'guard'),src=join(dir,'packages/ownclass-l2/src')\n",
  ],
].map(([original, adapted]) => [Buffer.from(original), Buffer.from(adapted)]);

function replaceOnce(bytes, from, to, relPath) {
  const offset = bytes.indexOf(from);
  assert.ok(offset >= 0 && offset === bytes.lastIndexOf(from), `Expected one fixture match in ${relPath}: ${from}`);
  return Buffer.concat([bytes.subarray(0, offset), to, bytes.subarray(offset + from.length)]);
}

export function assertRegressionDigest(relPath, bytes, { expectedHex, manifest }) {
  const executionHex = EXECUTION_DIGESTS.get(relPath);
  let original = bytes;
  if (executionHex) {
    assert.equal(hash('sha256', bytes), executionHex, `Execution digest mismatch for ${relPath}`);
    for (const [before, after] of FIXTURE_EDITS) original = replaceOnce(original, after, before, relPath);
  }
  assert.equal(hash('sha256', original), expectedHex, `Digest mismatch for ${relPath} in ${manifest}`);
  if (executionHex) {
    let rebuilt = original;
    for (const [before, after] of FIXTURE_EDITS) rebuilt = replaceOnce(rebuilt, before, after, relPath);
    assert.ok(rebuilt.equals(bytes), `Fixture round trip mismatch for ${relPath}`);
  }
}
