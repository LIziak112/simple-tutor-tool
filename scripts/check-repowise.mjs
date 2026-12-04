import { execFileSync, spawnSync } from 'node:child_process';

const MAX_WINDOW_FILES = 250;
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
const nonEmptyLines = raw => (raw ? raw.split('\n').filter(Boolean) : []);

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

function parseCommitFileLog(rawLog, ancestry) {
  const steps = [];
  let current = null;
  for (const line of rawLog.split('\n')) {
    if (line.startsWith('COMMIT:')) {
      const sha = line.slice(7).trim();
      current = ancestry.has(sha) ? { sha, files: [] } : null;
      if (current) steps.push(current);
    } else if (current && line.trim()) {
      current.files.push(line.trim());
    }
  }
  return steps;
}

function loadMonotonicSteps(fromSha, toSha) {
  const ancestry = new Set(nonEmptyLines(gitRef('rev-list', '--ancestry-path', `${fromSha}..${toSha}`)));
  const rawLog = gitRef('log', '-m', '--first-parent', '--reverse', '--no-renames', '--name-only', '--format=COMMIT:%H', `${fromSha}..${toSha}`, '--');
  const steps = parseCommitFileLog(rawLog, ancestry);
  if (steps.length > 0) {
    steps[0].files = nonEmptyLines(gitRef('diff', '--name-only', '--no-renames', fromSha, steps[0].sha, '--'));
  }
  return steps;
}

function groupStepsIntoWindows(fromSha, toSha, steps) {
  const windows = [];
  let winStart = fromSha;
  let winEnd = fromSha;
  let winFiles = new Set();
  for (const step of steps) {
    const combined = new Set([...winFiles, ...step.files]);
    if (winEnd !== winStart && combined.size > MAX_WINDOW_FILES) {
      windows.push(`${winStart}..${winEnd}`);
      winStart = winEnd;
      winFiles = new Set(step.files);
    } else {
      winFiles = combined;
    }
    winEnd = step.sha;
  }
  windows.push(`${winStart}..${toSha}`);
  return windows;
}

function partitionHealthRanges(fromSha, toSha) {
  const netFiles = nonEmptyLines(gitRef('diff', '--name-only', '--no-renames', fromSha, toSha, '--'));
  if (fromSha === toSha || netFiles.length <= MAX_WINDOW_FILES) return [`${fromSha}..${toSha}`];
  return groupStepsIntoWindows(fromSha, toSha, loadMonotonicSteps(fromSha, toSha));
}

const head = commit(headRef);
const { base, mergeBase, fallback } = resolveDirectBase(baseRef, head) ?? resolveFallbackBase(baseRef, head);
const range = mergeBase + '..' + head;
const boundedRanges = partitionHealthRanges(mergeBase, head);

if (fallback) process.stdout.write(`Fallback base resolution: ${fallback}\n`);
process.stdout.write(`Requested: ${baseRef}...${headRef}\nBase: ${base}\nHead: ${head}\nEffective range (merge base..head): ${range}\n`);
process.stdout.write('Commits (oldest first):\n');
execFileSync('git', ['--no-pager', 'log', '--reverse', '--format=%h %s', range, '--'], { stdio: 'inherit' });
process.stdout.write('Changed files (net diff, Git name-status):\n');
execFileSync('git', ['--no-pager', '-c', 'core.quotePath=false', 'diff', '--name-status', '--find-renames', mergeBase, head, '--'], { stdio: 'inherit' });
if (mergeBase === head) process.stdout.write('(empty commit range and file list)\n');
if (boundedRanges.length > 1) {
  process.stdout.write(`Bounded two-sided health windows (${boundedRanges.length}, <= ${MAX_WINDOW_FILES} files/window): ${boundedRanges.join(', ')}\n`);
}
process.stdout.write([
  'Components checks .repowise/components.yaml across the current working tree.',
  'Security also scans the commit history. Health and change-policy checks use the committed range.',
  'Staged, unstaged and untracked edits are outside the commit diff.',
  'Standalone doc-drift checks the whole current working tree against .doc-drift-baseline.json.',
  '',
].join('\n'));

const commands = [
  ['components', 'check'],
  ['security', 'check', range],
  ...boundedRanges.map(subRange => ['health', 'check', subRange]),
  ['doc-drift', '--check', '--baseline', '.doc-drift-baseline.json'],
  ...boundedRanges.map(subRange => ['check', subRange]),
];

for (const command of commands) {
  const result = spawnSync('repowise', command, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
