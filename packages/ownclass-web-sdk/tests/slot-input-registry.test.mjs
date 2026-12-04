import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BlockRendererRegistry,
  SlotInputRegistry,
  optionIndexToLetter,
  parseQuestionSlotMeta,
  toggleMultiChoiceValue,
} from '../dist/index.js';

test('slot metadata preserves blank options and removes only blank knowledge entries', () => {
  const kind = 'ownclass.question.multi';
  const values = [null, '  ', ' A ', 2, ' A ', ''];
  const meta = parseQuestionSlotMeta({ kind, publicPayload: { options: values, knowledge: values } });
  assert.deepEqual(meta.options, ['  ', ' A ', ' A ', '']);
  assert.deepEqual(meta.knowledge, [' A ', ' A ']);

  const malformed = parseQuestionSlotMeta({ kind, publicPayload: { options: 'A', knowledge: {} } });
  assert.deepEqual(malformed.options, []);
  assert.deepEqual(malformed.knowledge, []);
});

test('SlotInputRegistry: priority dispatch, canonical multi/response meta, and case-insensitive toggleMultiChoiceValue', () => {
  const reg = new SlotInputRegistry();
  reg.register({
    id: 'fallback',
    priority: 0,
    matches: () => true,
    render: () => 'fallback-input',
  });
  reg.register({
    id: 'multi',
    priority: 100,
    matches: (ctx) => ctx.meta.questionType === 'multi' && ctx.meta.options.length > 0,
    render: (ctx) => `multi:${ctx.meta.options.length}`,
  });

  const multiItem = {
    schemaVersion: 1,
    namespaceId: 'ns1',
    itemId: 'q_multi',
    version: '1.0.0',
    kind: 'ownclass.question.multi',
    visibility: 'public',
    publicPayload: {
      type: 'multi',
      difficulty: 3,
      knowledge: ['不等式', '集合'],
      hintCount: 1,
      options: ['x > 0', 'x < 1', 'x = 2'],
    },
    createdAt: '2026-01-01T00:00:00Z',
  };

  const multiMeta = parseQuestionSlotMeta(multiItem);
  assert.equal(multiMeta.questionType, 'multi');
  assert.deepEqual(multiMeta.options, ['x > 0', 'x < 1', 'x = 2']);
  assert.equal(
    reg.render({
      nodeId: 'q_multi',
      slot: { slotId: 'response', acceptKinds: ['scalar'] },
      item: multiItem,
      meta: multiMeta,
      value: 'A,C',
      disabled: false,
      onChange: () => {},
    }),
    'multi:3'
  );

  // Response item with wordMin / wordMax
  const responseMeta = parseQuestionSlotMeta({
    schemaVersion: 1,
    namespaceId: 'ns1',
    itemId: 'q_resp',
    version: '1.0.0',
    kind: 'ownclass.question.response',
    visibility: 'public',
    publicPayload: {
      type: 'response',
      wordMin: 50,
      wordMax: 300,
    },
    createdAt: '2026-01-01T00:00:00Z',
  });
  assert.equal(responseMeta.questionType, 'response');
  assert.equal(responseMeta.wordMin, 50);
  assert.equal(responseMeta.wordMax, 300);

  // Fallback when item is undefined
  assert.equal(
    reg.render({
      nodeId: 'q2',
      slot: { slotId: 'response', acceptKinds: ['scalar'] },
      meta: parseQuestionSlotMeta(undefined),
      value: '',
      disabled: false,
      onChange: () => {},
    }),
    'fallback-input'
  );

  // Bounds & case-insensitive multi-choice canonicalization
  assert.equal(optionIndexToLetter(0), 'A');
  assert.equal(optionIndexToLetter(25), 'Z');
  assert.equal(optionIndexToLetter(26), '27');
  assert.equal(toggleMultiChoiceValue('a', 'A'), '');
  assert.equal(toggleMultiChoiceValue('c', 'a'), 'A,C');
  assert.equal(toggleMultiChoiceValue('A,C', 'c'), 'A');
});

test('BlockRendererRegistry: host-injected recursive renderBlock & maxDepth cycle guard', () => {
  const reg = new BlockRendererRegistry();
  reg.register({
    kind: 'container',
    displayName: 'Container',
    render: (ctx) => {
      const child = ctx.item.publicPayload?.child;
      return `container(${child ? ctx.renderBlock(child) : 'empty'})`;
    },
  });
  reg.register({
    kind: 'leaf',
    displayName: 'Leaf',
    render: (ctx) => `leaf:${ctx.item.itemId}@d${ctx.depth}`,
  });

  const out = reg.render({
    item: {
      itemId: 'root',
      kind: 'container',
      publicPayload: {
        child: { itemId: 'c1', kind: 'leaf', publicPayload: {} },
      },
    },
    mode: 'interactive',
  });
  assert.equal(out, 'container(leaf:c1@d1)');

  // Cycle guard throws cleanly when maxDepth is exceeded
  const cyclic = { itemId: 'loop', kind: 'container', publicPayload: {} };
  cyclic.publicPayload.child = cyclic;
  assert.throws(
    () => reg.render({ item: cyclic, mode: 'readonly', maxDepth: 2 }),
    /max nesting depth \(2\) exceeded/
  );
});
