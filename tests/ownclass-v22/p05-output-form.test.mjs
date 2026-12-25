import assert from 'node:assert/strict';
import test from 'node:test';
import { fieldRegistry } from '@ownclass/l0';
import { z } from 'zod';
import { buildSkeleton } from '../../packages/ownclass-l2/kernel.mjs';

const attempt = z.fromJSONSchema(fieldRegistry.events.Attempt.versions[2].immutable);
const revision = 'a'.repeat(64);

function sample(outputForm) {
  return {
    schemaVersion: 2, kind: 'Attempt', spaceId: 'class1', slot: 0, errataEpoch: 0,
    graderId: null, ruleVersion: null, parentSeqs: [],
    envelope: {
      authority: 'student', authorityWeight: 1, exposure: 2, ai: 1, container: 'inline_lecture',
      outputForm, studentFlag: 'unsure',
    },
  };
}

for (const [name, form] of [['自由构造', 'constructed'], ['选项识别', 'recognition'], ['线索填空', 'cued']]) {
  test('P05 作答骨架保留' + name + '及同一份现场签章', () => {
    const input = sample(form);
    const stored = { ...input, revision };
    assert.deepEqual(attempt.parse(stored), stored);
    assert.deepEqual(buildSkeleton(input), sample(form));
  });
}

test('P05 历史自由构造可读，原有构造入口仍按构造型补缺省值', () => {
  const old = { ...sample('constructed'), schemaVersion: 1 };
  const previous = z.fromJSONSchema(fieldRegistry.events.Attempt.versions[1].immutable);
  assert.deepEqual(previous.parse(old), old);
  const input = sample('constructed');
  delete input.envelope.outputForm;
  assert.deepEqual(buildSkeleton(input), sample('constructed'));
});

test('P05 新形态仍拒绝未知值、篡改签章类型及夹带私密正文', () => {
  for (const change of [
    { outputForm: '' }, { outputForm: 'other' }, { outputForm: null }, { outputForm: 1 },
    { outputForm: { value: 'constructed' } }, { authority: 'learner' }, { authorityWeight: '9' },
    { authorityWeight: -1 }, { exposure: 4 }, { ai: -1 }, { container: 'unregistered' },
    { studentFlag: true }, { answer: '不应进入骨架' },
  ]) {
    const input = sample('constructed');
    Object.assign(input.envelope, change);
    assert.equal(attempt.safeParse({ ...input, revision }).success, false, JSON.stringify(change));
    assert.throws(() => buildSkeleton(input), { message: /^(EVENT_SHAPE|SKELETON_PII_FORBIDDEN)$/ });
    assert.deepEqual(buildSkeleton(sample('constructed')), sample('constructed'));
  }
});
