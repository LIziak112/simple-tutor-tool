import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { getCallSites } from 'node:util';

// 每次探测独占一个进程。保留原始错误对象，报告时才能分辨同消息的另一次失败。
const calls = [];

function verify(t, message, operator, check) {
  const { scriptName: file, lineNumber: line, columnNumber: column } = getCallSites(3)[2];
  const proof = { message, file, line, column, operator, outcome: 'pass' };
  const call = { t, proof };
  calls.push(call);
  try {
    check();
  } catch (error) {
    proof.outcome = 'fail';
    call.error = error;
    throw error;
  }
  t.diagnostic(message);
}

export function assertTarget(t, message, actual, expected) {
  verify(t, message, 'strictEqual', () => assert.strictEqual(actual, expected, message));
}

export function assertTargetOk(t, message, value) {
  verify(t, message, '==', () => assert.ok(value, message));
}

export function readTargetProof({ name, file, details }, message) {
  const matches = calls.filter(({ t, proof }) =>
    t.name === name && t.filePath === file && proof.message === message);
  if (matches.length !== 1) return;
  const [{ t, proof, error }] = matches;
  if (proof.file !== pathToFileURL(file).href) return;
  if (proof.outcome === 'fail') {
    if (t.error !== details.error || details.error?.cause !== error || error.operator !== proof.operator) return;
  } else if (!t.passed || details.error) return;
  return { ...proof };
}
