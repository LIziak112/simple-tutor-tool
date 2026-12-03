import { execFileSync, spawnSync } from 'node:child_process';

const usage = 'Usage: npm run gate:repowise -- [base [head]] (defaults: v3 HEAD)';
const args = process.argv.slice(2);
if (args.includes('--help')) {
  process.stdout.write(usage + '\n');
  process.exit(0);
}
if (args.length > 2 || args.some(ref => !ref || ref.startsWith('-'))) {
  process.stderr.write(usage + '\n');
  process.exit(2);
}

const [baseRef = 'v3', headRef = 'HEAD'] = args;
function gitRef(...args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
}
const commit = ref => gitRef('rev-parse', '--verify', '--end-of-options', ref + '^{commit}');
const base = commit(baseRef);
const head = commit(headRef);
const mergeBase = gitRef('merge-base', base, head);
const range = mergeBase + '..' + head;

process.stdout.write(`Requested: ${baseRef}...${headRef}\nBase: ${base}\nHead: ${head}\nEffective range (merge base..head): ${range}\n`);
process.stdout.write('Commits (oldest first):\n');
execFileSync('git', ['--no-pager', 'log', '--reverse', '--format=%h %s', range, '--'], { stdio: 'inherit' });
process.stdout.write('Changed files (net diff, Git name-status):\n');
execFileSync('git', ['--no-pager', '-c', 'core.quotePath=false', 'diff', '--name-status', '--find-renames', mergeBase, head, '--'], { stdio: 'inherit' });
if (mergeBase === head) process.stdout.write('(empty commit range and file list)\n');
process.stdout.write([
  'Security also scans the commit history. Health and change-policy checks use the committed range.',
  'Staged, unstaged and untracked edits are outside the commit diff.',
  'Standalone doc-drift checks the whole current working tree against .doc-drift-baseline.json.',
  'The doc-drift policy reads current documentation using the committed range to determine relevance.',
  '',
].join('\n'));

for (const command of [
  ['security', 'check', range],
  ['health', 'check', range],
  ['doc-drift', '--check', '--baseline', '.doc-drift-baseline.json'],
  ['check', range],
]) {
  const result = spawnSync('repowise', command, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
