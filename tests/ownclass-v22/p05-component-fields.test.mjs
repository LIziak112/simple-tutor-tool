import assert from 'node:assert/strict';
import test from 'node:test';
import { fieldRegistry } from '@ownclass/l0';
import { z } from 'zod';

function component(slot, version = fieldRegistry.version) {
  return z.fromJSONSchema(fieldRegistry.components[slot].versions[version].body);
}

const publicSlot = component('public');
const restrictedSlot = component('restricted');
const material = {
  id: 'weather', title: '气象记录', contentMd: ':::seg{id=noon}\n中午记录为 {{slot-1}}。\n:::',
  anchors: [{ id: 'noon', order: 0 }], slots: [{ id: 'slot-1', order: 0, slotKind: 'match' }], mediaPaths: [],
};
const group = {
  id: 'readings', title: '观察气温', introMd: '根据记录作答。',
  materialRefs: [{ material: 'weather' }], questionIds: ['match'],
};
const matching = {
  type: 'matching', stemMd: '选择相应的读数。', materialRefs: [{ material: 'weather', slots: 'slot-1' }],
  matchingOptions: { allowRepeat: false, options: [{ id: 'warm', text: '四度' }, { id: 'cold', text: '零下二度' }] },
};
const ordering = {
  type: 'ordering', stemMd: '排列操作步骤。',
  orderingItems: [{ id: 'start', text: '放置仪器', fixedPosition: 1 }, { id: 'read', text: '记录读数', fixedPosition: null }],
};
const response = { type: 'response', stemMd: '概括气温变化。' };
const unweighted = {
  ...response, rubric: { levels: 4, items: [{ id: 'r1', title: '结论' }, { id: 'r2', title: '依据', desc: '给出理由' }] },
};
const weighted = structuredClone(unweighted);
weighted.rubric.items[0].weightBp = 6000;
weighted.rubric.items[1].weightBp = 4000;
const shared = {
  ...matching, materials: [material], groups: [group],
};
const original = {
  ...matching,
  materials: [{ ...material, sourceMd: '::::material{id=weather}\n' + material.contentMd + '\n::::' }],
  groups: [{ ...group, sourceMd: '::::group{id=readings}\n根据记录作答。\n::ref{material=weather}\n::ref{question=match}\n::::' }],
  matchingOptions: {
    allowRepeat: false, options: [{ id: 'warm', text: '四度', distractor: false }, { id: 'cold', text: '零下二度', distractor: true }],
  },
  answers: { kind: 'matching', pairs: { 'slot-1': 'warm' } },
};

function accepts(schema, body) {
  const result = schema.safeParse(body);
  assert.equal(result.success, true, '有效组件应通过契约校验');
  assert.deepEqual(result.data, body, '校验不得丢弃已登记的字段');
}

test('P05 原版 0 和当前版均能读取旧题及不带权重的旧量表', () => {
  for (const version of [0, fieldRegistry.version]) {
    accepts(component('public', version), response);
    accepts(component('restricted', version), unweighted);
    accepts(component('restricted', version), {
      type: 'choice', stemMd: '选出偶数。', options: ['一', '二'], answers: { kind: 'choice', index: 1 },
    });
  }
});

for (const [name, schema, value] of [
  ['公开选项池和槽引用', publicSlot, matching],
  ['公开排序项及固定位置', publicSlot, ordering],
  ['公开字数提示', publicSlot, { ...response, wordMin: 10, wordMax: 60 }],
  ['公开分段材料和题组', publicSlot, shared],
  ['受限材料、题组原文及干扰项', restrictedSlot, original],
  ['受限量表分项权重', restrictedSlot, weighted],
  ['受限量表可暂缺第二项权重', restrictedSlot, {
    ...response, rubric: { levels: 4, items: [weighted.rubric.items[0], unweighted.rubric.items[1]] },
  }],
  ['受限量表允许单项占全部权重', restrictedSlot, {
    ...response, rubric: { levels: 4, items: [{ id: 'all', title: '结论', weightBp: 10000 }] },
  }],
]) {
  test('P05 组件保留' + name, () => accepts(schema, value));
}

for (const [name, schema, value, changes] of [
  ['公开匹配题', publicSlot, shared, [
    ['材料原文', x => { x.materials[0].sourceMd = '教师材料'; }],
    ['题组原文', x => { x.groups[0].sourceMd = '教师提示'; }],
    ['标注干扰项', x => { x.matchingOptions.options[0].distractor = false; }],
    ['材料槽夹带未知字段', x => { x.materials[0].slots[0].extra = '未知'; }],
    ['题组引用夹带提示', x => { x.groups[0].materialRefs[0].hint = '隐藏提示'; }],
    ['缺少材料正文', x => { delete x.materials[0].contentMd; }],
    ['缺少选项正文', x => { delete x.matchingOptions.options[0].text; }],
    ['缺少引用目标', x => { delete x.materialRefs[0].material; }],
    ['未知槽类型', x => { x.materials[0].slots[0].slotKind = 'unknown'; }],
    ['段落序号为负数', x => { x.materials[0].anchors[0].order = -1; }],
  ]],
  ['公开排序题', publicSlot, ordering, [
    ['标注非干扰项', x => { x.orderingItems[0].distractor = false; }],
    ['缺少排序项标识', x => { delete x.orderingItems[0].id; }],
    ['固定位置为零', x => { x.orderingItems[0].fixedPosition = 0; }],
  ]],
  ['公开简答题', publicSlot, response, [
    ['题目原文', x => { x.sourceMd = '完整题目'; }],
    ['量表', x => { x.rubric = weighted.rubric; }],
    ['字数为小数', x => { x.wordMin = 0.5; }],
    ['字数为字符串', x => { x.wordMax = '60'; }],
  ]],
  ['受限材料', restrictedSlot, original, [
    ['锚点夹带未知字段', x => { x.materials[0].anchors[0].other = 1; }],
    ['题组夹带未知字段', x => { x.groups[0].other = '未知'; }],
    ['缺少材料原文', x => { delete x.materials[0].sourceMd; }],
    ['缺少题组原文', x => { delete x.groups[0].sourceMd; }],
  ]],
  ['受限量表', restrictedSlot, weighted, [
    ...[0, -1, 1.25, 10001, '5000', null].map(value => [
      '非法权重 ' + JSON.stringify(value), x => { x.rubric.items[0].weightBp = value; },
    ]),
    ['缺少稳定标识', x => { delete x.rubric.items[0].id; }],
    ['未知评分字段', x => { x.rubric.items[0].extra = '未知'; }],
  ]],
]) {
  test('P05 ' + name + '拒绝不完整或越界内容，原值仍可读', () => {
    accepts(schema, value);
    for (const [reason, change] of changes) {
      const invalid = structuredClone(value);
      change(invalid);
      assert.equal(schema.safeParse(invalid).success, false, reason);
      accepts(schema, value);
    }
  });
}
