import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { score, count } from './score.mjs';

const [when, fault] = readFileSync('scenario.txt', 'utf8').split(':');
const phase = score !== 2 || count !== 5 ? 'mutant' : existsSync('history') ? 'recovery' : 'baseline';
appendFileSync('history', JSON.stringify([score, count]) + '\n');
const mode = phase === when || when === 'always' ? fault : 'normal';

if (mode === 'load') await import('./missing.mjs');
if (mode === 'exit') process.exit(19);
if (mode === 'signal') process.kill(process.pid, 'SIGTERM');
if (mode === 'timeout') await new Promise(resolve => setTimeout(resolve, 20_000));

function check(t) {
  if (mode === 'no-proof' || mode === 'borrowed-proof') {
    console.log('score-case Q03-score ERR_ASSERTION');
    return;
  }
  if (mode === 'other-assertion') assert.equal(score, 2, 'Q03-score-other');
  if (mode === 'other-error') throw new Error('Q03-score');
  if (mode === 'extra-line') assert.ok(false, 'Q03-score\nother failure');
  if (mode === 'blank-line') assert.ok(false, 'Q03-score\n\nother failure');
  if (mode === 'fake-diff') assert.ok(false, 'Q03-score\n\n3 !== 2\n');
  if (mode === 'extra-line-with-diff') assert.equal(score, 7, 'Q03-score\n\nother failure');
  if (mode === 'exact') assert.ok(score === 2, 'Q03-score');
  else if (mode === 'native-diff') assert.equal(`数学\n\n${score}`, '数学\n\n2', 'Q03-score');
  else assert.equal(score, mode === 'wrong' ? 7 : 2, 'Q03-score');
  t.diagnostic('Q03-score');
  if (mode === 'after-proof') assert.equal(count, 7, 'Q03-score');
}

if (mode === 'moved') {
  test('score-case', check);
} else if (mode !== 'zero') {
  test(mode === 'other-name' ? 'score-case-extra' : 'score-case', { skip: mode === 'skip' }, check);
}
if (mode === 'duplicate') test('score-case', check);
if (mode === 'other-case') test('other-case', () => assert.equal(count, 5, 'Q03-score'));
if (mode === 'borrowed-proof') {
  test('other-case', t => {
    assert.equal(count, 5, 'Q03-score');
    t.diagnostic('Q03-score');
  });
}
