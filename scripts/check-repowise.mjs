import { execFileSync, spawnSync } from 'node:child_process';

const usage = 'Usage: npm run gate:repowise -- [base [head]] (defaults: v3 HEAD)';
const args = process.argv.slice(2);
if (args.includes('--help')) {
  process.stdout.write(usage + '\n');
  process.exit(0);
}
if (args.length > 2 || args.some(ref => ref.startsWith('-'))) {
  process.stderr.write(usage + '\n');
  process.exit(2);
}

const [rawBaseRef, rawHeadRef] = args;
const baseRef = rawBaseRef || 'v3';
const headRef = rawHeadRef || 'HEAD';

function gitRef(...gitArgs) {
  return execFileSync('git', gitArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
}

function tryGitRef(...gitArgs) {
  try {
    return execFileSync('git', gitArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    return null;
  }
}

const commit = ref => gitRef('rev-parse', '--verify', '--end-of-options', ref + '^{commit}');
const tryCommit = ref => (ref ? tryGitRef('rev-parse', '--verify', '--end-of-options', ref + '^{commit}') : null);
const isZeroSha = ref => /^0+$/.test(ref);

function tryResolveMergeBase(ref, resolvedHead) {
  const candidate = tryCommit(ref);
  if (!candidate) return null;
  const mergeBase = tryGitRef('merge-base', candidate, resolvedHead);
  return mergeBase ? { base: candidate, mergeBase } : null;
}

function resolveDirectBase(requestedBase, resolvedHead) {
  if (!requestedBase || isZeroSha(requestedBase)) return null;
  const hit = tryResolveMergeBase(requestedBase, resolvedHead)
    ?? tryResolveMergeBase(`origin/${requestedBase}`, resolvedHead);
  return hit ? { ...hit, fallback: null } : null;
}

function resolveFallbackBase(requestedBase, resolvedHead) {
  const label = requestedBase || '(empty)';
  for (const candidateRef of ['origin/v3', 'origin/main', 'v3', 'main']) {
    const hit = tryResolveMergeBase(candidateRef, resolvedHead);
    if (hit) {
      return { ...hit, fallback: `${label} -> ${candidateRef} (merge-base ${hit.mergeBase})` };
    }
  }
  const parent = tryCommit(`${resolvedHead}~1`);
  if (parent) {
    return { base: parent, mergeBase: parent, fallback: `${label} -> ${headRef}~1 (${parent})` };
  }
  return { base: resolvedHead, mergeBase: resolvedHead, fallback: `${label} -> ${headRef} (initial commit)` };
}

const head = commit(headRef);
const { base, mergeBase, fallback } = resolveDirectBase(baseRef, head) ?? resolveFallbackBase(baseRef, head);
const range = mergeBase + '..' + head;

if (fallback) {
  process.stdout.write(`Fallback base resolution: ${fallback}\n`);
}
process.stdout.write(`Requested: ${baseRef}...${headRef}\nBase: ${base}\nHead: ${head}\nEffective range (merge base..head): ${range}\n`);
process.stdout.write('Commits (oldest first):\n');
execFileSync('git', ['--no-pager', 'log', '--reverse', '--format=%h %s', range, '--'], { stdio: 'inherit' });
process.stdout.write('Changed files (net diff, Git name-status):\n');
execFileSync('git', ['--no-pager', '-c', 'core.quotePath=false', 'diff', '--name-status', '--find-renames', mergeBase, head, '--'], { stdio: 'inherit' });
if (mergeBase === head) process.stdout.write('(empty commit range and file list)\n');
process.stdout.write([
  'Components checks .repowise/components.yaml across the current working tree.',
  'Security also scans the commit history. Health and change-policy checks use the committed range.',
  'Staged, unstaged and untracked edits are outside the commit diff.',
  'Standalone doc-drift checks the whole current working tree against .doc-drift-baseline.json.',
  'The doc-drift policy reads current documentation using the committed range to determine relevance.',
  '',
].join('\n'));

for (const command of [
  ['components', 'check'],
  ['security', 'check', range],
  ['health', 'check', range],
  ['doc-drift', '--check', '--baseline', '.doc-drift-baseline.json'],
  ['check', range],
]) {
  const result = spawnSync('repowise', command, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
