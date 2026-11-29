import test from 'node:test';
import assert from 'node:assert/strict';
import * as contract from '@tutor/contract';

test('central Kernel scalar adapter supports ten question types without inventing unsupported structured answers', () => {
  assert.equal(typeof contract.studentAnswerFromScalar, 'function');
  const cases = [
    ['judge', true, { kind: 'judge', value: true }],
    ['choice', 'B', { kind: 'choice', index: 1 }],
    ['multi', 'A,C', { kind: 'multi', indexes: [0, 2] }],
    ['fill', ['one', 'two'], { kind: 'fill', values: ['one', 'two'] }],
    ['solve', '42', { kind: 'final', finalAnswer: '42' }],
    ['apply', '42', { kind: 'final', finalAnswer: '42' }],
    ['find-error', '42', { kind: 'final', finalAnswer: '42' }],
    ['response', 'Reasoning', { kind: 'response', body: 'Reasoning' }],
    ['matching', 'a=b', null],
    ['ordering', 'a,b', null],
  ];
  for (const [type, raw, expected] of cases) assert.deepEqual(contract.studentAnswerFromScalar(type, raw), expected, type);
  assert.deepEqual(contract.studentAnswerFromScalar('matching', { kind: 'matching', pairs: { a: 'b' } }), { kind: 'matching', pairs: { a: 'b' } });
  assert.deepEqual(contract.studentAnswerFromScalar('ordering', { kind: 'ordering', sequence: ['b', 'a'] }), { kind: 'ordering', sequence: ['b', 'a'] });
  assert.deepEqual(contract.studentAnswerFromScalar('choice', '{"kind":"choice","index":1}'), { kind: 'choice', index: 1 });
  assert.equal(contract.studentAnswerFromScalar('choice', { kind: 'judge', value: true }), null);
  for (const raw of [null, undefined, '', 'invalid', -1, {}]) assert.equal(contract.studentAnswerFromScalar('choice', raw), null);
});
