import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

export const browserEnabled = process.env.W3_MEMO_BROWSER === '1';

export function checkMemoSourceInBrowser(input) {
  const processResult = spawnSync('python3', ['e2e/memo_source_navigation.py'], {
    encoding: 'utf8',
    timeout: 45_000,
    input: JSON.stringify({ chromium: process.env.W3_CHROMIUM ?? '/usr/bin/chromium', ...input }),
  });
  if (processResult.stdout) process.stdout.write(processResult.stdout);
  assert.equal(processResult.status, 0, processResult.error?.message ?? processResult.stderr);
}
