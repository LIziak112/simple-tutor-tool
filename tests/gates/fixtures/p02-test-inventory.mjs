import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const toPosix = (file) => file.replaceAll('\\', '/');
const exclude = (name) => /(?:^|[\\/])(?:node_modules|dist|\.git|\.vitest)(?:[\\/]|$)/.test(name);

export function diskTests(cwd) {
  return globSync('**/*.{test,spec,tck}.{js,cjs,mjs,jsx,ts,cts,mts,tsx}', { cwd, exclude }).map(toPosix).sort();
}

// 展开真实命令的参数，保留同一文件被两个参数重复选中的情况。
export function gateTests(cwd) {
  const command = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).scripts['test:gates'];
  assert.match(command, /^node --test\s+/);
  const args = command.match(/"[^"]+"|[^\s"]+/g).slice(2);
  return args.flatMap((arg) => {
    const selector = arg.replace(/^"|"$/g, '');
    assert.match(selector, /^tests\/gates\/.+\.test\.mjs$/);
    return selector.includes('*') ? globSync(selector, { cwd }).map(toPosix) : [selector];
  }).sort();
}

export function testPoolIssues(files, pools) {
  const owners = new Map(files.map((file) => [file, []]));
  const issues = [];
  for (const [pool, entries] of Object.entries(pools)) {
    for (const file of entries) {
      if (owners.has(file)) owners.get(file).push(pool);
      else issues.push({ code: 'MISSING_TEST_FILE', file, pools: [pool] });
    }
  }
  for (const [file, assigned] of owners) {
    if (assigned.length === 0) issues.push({ code: 'ORPHAN_TEST_FILE', file, pools: [] });
    if (assigned.length > 1) issues.push({ code: 'DUPLICATE_TEST_FILE', file, pools: assigned });
  }
  return issues;
}
