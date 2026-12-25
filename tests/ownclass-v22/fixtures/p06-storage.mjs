import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStores } from '../../../packages/authority-store/v22/storage.mjs';
import { install } from '../../../packages/ownclass-l2/kernel.mjs';

export function openPaper(t) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-p06-lock-'));
  let stores;
  let reader;
  t.after(() => {
    reader?.close();
    stores?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  stores = openStores(dir);
  install(stores.workspace);
  reader = new DatabaseSync(join(dir, 'workspace.db'), { readOnly: true });
  return { db: stores.workspace, reader, stores, dir };
}

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function checkPublic(text) {
  assert.doesNotMatch(text, /"(?:answers?|referenceAnswer|sourceMd|solutionMd|analysisMd|hints?|rubric|distractor|pairs|sequence|referenceMd|variantsMd)"\s*:/i);
  assert.doesNotMatch(text, /私有提示|私有解析|隐藏评分|未公开|\[x\]|\[\[[^\]]+\]\]|负五|正五|x = -2|零下四摄氏度|减负数等于加正数|从冰点以下升至冰点以上|由早到午/);
}
