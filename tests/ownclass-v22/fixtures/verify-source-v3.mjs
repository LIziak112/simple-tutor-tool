import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const HARNESS = 'tests/harness/in-process-v3-server.mjs';
const SOURCE_TREES = {
  'apps/server/src': 'c174f95f80686b4314fa476bfdf3cbe1e30e52f5cce81c68053631b750d29364',
  'packages/kernel-core/src': '8a5a37bb69beb8cb9dbddceefd82a289a3e860e60d8185390df63e3023ad7517',
  'packages/kernel-runtime/src': 'bf6fc37c9bc59af2daa1ab4beb80042ba1a6976ddf4b978166ef1b046fd832ed',
  'packages/ownclass-plugins/src': 'fa462598fac8a41393728e6b9b81eca40454f4d89af7bc6e764dea0b09f97edb',
};

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function fileDigest(file) {
  return digest(readFileSync(path.join(ROOT, file), 'utf8').replaceAll('\r\n', '\n'));
}

function treeDigest(directory) {
  const files = [];
  for (const entry of readdirSync(path.join(ROOT, directory), { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    assert.ok(entry.isFile(), `旧服务源码目录出现非普通文件 ${entry.name}`);
    files.push(path.relative(ROOT, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
  }
  const manifest = files.sort().map(file => `${fileDigest(file)}  ${file}\n`).join('');
  return digest(manifest);
}

// 取自 d8655f2eff4b322d7e663d9f9f852a7f3472c551 的 Git 文件内容。按路径排序并统一换行，浅克隆也能离线复核。
export function assertFrozenV3Source() {
  assert.equal(fileDigest(HARNESS), 'afebf18fe839a22da1d0035c8ec5c4fc5ee6268805fd756badd6b7b15517d2f5',
    '旧版同进程测试入口与 d8655f2e 不一致');
  for (const [directory, expected] of Object.entries(SOURCE_TREES)) {
    assert.equal(treeDigest(directory), expected, `旧版 ${directory} 文件清单或内容与 d8655f2e 不一致`);
  }
}
