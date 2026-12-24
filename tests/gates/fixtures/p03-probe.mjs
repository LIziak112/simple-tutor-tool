import assert from 'node:assert/strict';
import { AsyncResource } from 'node:async_hooks';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { assertTarget, assertTargetOk } from './mutant-assertion.mjs';
import { score, count } from './score.mjs';

const [when, fault, before, after] = readFileSync(new URL('./scenario.txt', import.meta.url), 'utf8').split(':');
const history = new URL('./history', import.meta.url);
const phase = score !== 2 || count !== 5 ? 'mutant' : existsSync(history) ? 'recovery' : 'baseline';
const record = value => appendFileSync(history, JSON.stringify(value) + '\n');
record([score, count]);
const mode = phase === when || when === 'always' ? fault : 'normal';

if (mode === 'load') await import('./missing.mjs');
if (mode === 'exit') process.exit(19);
if (mode === 'signal') process.kill(process.pid, 'SIGTERM');
if (mode === 'timeout') await new Promise(resolve => setTimeout(resolve, 20_000));

// 在用例外创建的资源触发全局错误，避免 Node 提前结束尚未执行断言的用例。
const outside = mode === 'global' && before ? new AsyncResource('p03') : undefined;

function scheduleError(kind) {
  const cause = new Error('cleanup');
  const event = kind === 'uncaughtException' ? 'uncaughtExceptionMonitor' : 'unhandledRejection';
  const observed = new Promise(resolve => process.once(event, error => {
    if (error === cause) record(kind);
    resolve();
  }));
  setImmediate(() => {
    if (kind === 'uncaughtException') throw cause;
    Promise.reject(cause);
  });
  return observed;
}

async function checkGlobal(t) {
  if (outside) await outside.runInAsyncScope(scheduleError, null, before);
  if (mode === 'global' && after) scheduleError(after);
  try {
    assertTarget(t, 'Q03-score', score, 2);
    record('pass');
  } catch (error) {
    record(error.code);
    throw error;
  }
}

function check(t) {
  if (fault === 'global') return checkGlobal(t);
  if (mode === 'stdout' || mode === 'diagnostic') {
    for (const message of [
      'Error: Test "score-case" at probe.mjs:6:1 generated asynchronous activity after the test ended. ' +
        'This activity created the error "Error: cleanup" and would have caused the test to fail, but instead triggered an uncaughtException event.',
      'Error: A resource generated asynchronous activity after the test ended. ' +
        'This activity created the error "Error: cleanup" which triggered an unhandledRejection event, caught by the test runner.',
    ]) {
      if (mode === 'stdout') console.log(message);
      else t.diagnostic(message);
    }
  }
  if (mode === 'tamper' || mode === 'tamper-other') {
    const file = mode === 'tamper' ? 'score.mjs' : 'other/score.mjs';
    t.after(() => appendFileSync(file, '// 意外写入\n'));
  }
  if (mode === 'diagnostic-only') {
    t.diagnostic('Q03-score');
    return;
  }
  if (mode === 'count-first') assert.equal(count, 5, 'Q03-score');
  if (mode === 'branch-first' && count !== 5) assertTarget(t, 'Q03-score', count, 5);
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
  if (mode === 'exact') return assertTargetOk(t, 'Q03-score', score === 2);
  if (mode === 'native-diff') return assertTarget(t, 'Q03-score', `数学\n\n${score}`, '数学\n\n2');
  if (mode === 'shifted') return assertTarget(t, 'Q03-score', score, 2);
  if (mode === 'operator') {
    const verify = score === 2 ? assertTarget : assertTargetOk;
    return verify(t, 'Q03-score', score === 2 ? score : false, 2);
  }
  if (mode === 'swallowed') {
    try {
      assertTarget(t, 'Q03-score', score, 2);
    } catch {
      assert.equal(score, 2, 'Q03-score');
    }
    return;
  }
  const calls = mode === 'twice' ? 2 : 1;
  for (let i = 0; i < calls; i++) {
    assertTarget(t, 'Q03-score', score, mode === 'wrong' ? 7 : 2);
  }
  if (mode === 'count-last') assert.equal(count, 5, 'Q03-score');
  if (mode === 'after-proof') assert.equal(count, 7, 'Q03-score');
}

if (mode === 'moved') {
  test('score-case', check);
} else if (mode !== 'zero') {
  test(mode === 'other-name' ? 'score-case-extra' : 'score-case', { skip: mode === 'skip' }, check);
}
if (mode === 'duplicate') test('score-case', check);
if (mode === 'other-case') test('other-case', () => assert.equal(count, 5, 'Q03-score'));
if (mode === 'borrowed-proof') test('other-case', t => assertTarget(t, 'Q03-score', count, 5));
