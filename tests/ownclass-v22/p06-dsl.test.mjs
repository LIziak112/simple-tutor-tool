import assert from 'node:assert/strict';
import test from 'node:test';
import { lintDocument, parseDocument } from '@tutor/md-dsl';
import { compileSlots, lock, save } from '../../packages/ownclass-l1/assets.mjs';
import { paper, practice, questionIds, rubricDraft } from './fixtures/p06-corpus.mjs';
import { checkPublic, openPaper, sha256 } from './fixtures/p06-storage.mjs';

const expected = {
  judge: ['零下三度比零下一度高。', { kind: 'judge', value: false }],
  choice: ['北门中午比清晨升高几摄氏度？', { kind: 'choice', index: 1 }],
  multi: ['选出低于冰点的读数。', { kind: 'multi', indexes: [0, 2] }],
  fill: ['零下五度记为', { kind: 'fill', blanks: [['-5', '负五'], ['+5', '正五']] }],
  solve: ['解方程 3x + 6 = 0', { kind: 'final', answer: 'x = -2' }],
  apply: ['水温从五度开始', { kind: 'final', answer: '零下四摄氏度' }],
  'find-error': ['同学写道 2 - (-3) = -1', { kind: 'final', answer: '减负数等于加正数，结果为五。' }],
  response: ['概括北门半天内的气温变化。', {
    kind: 'response', referenceMd: '气温从冰点以下升至冰点以上。', variantsMd: ['由早到午，北门气温逐渐回升。'],
  }],
  matching: ['把测量环境与温度计位置配对。', { kind: 'matching', pairs: { 'slot-1': 'shade', 'slot-2': 'sun' } }],
  ordering: ['排列测温步骤', { kind: 'ordering', sequence: ['place', 'wait', 'record'] }],
};

test('P06 真实 v2 文档十题逐题分槽入库，独立查公开题面、教师原稿和卷面清单', t => {
  const { db, reader, stores } = openPaper(t);
  assert.deepEqual(lintDocument(practice).issues, []);
  const parsed = parseDocument(practice);
  assert.deepEqual(parsed.issues, []);
  assert.deepEqual(parsed.units.flatMap(unit => unit.questions.map(q => q.type)), Object.keys(expected));
  const questions = compileSlots(practice);
  assert.deepEqual(questions.map(q => q.id), questionIds);
  for (const { id, public: visible, restricted } of questions) {
    const type = id.slice(2);
    const [stem, answer] = expected[type];
    assert.equal(visible.type, type);
    assert.ok(visible.stemMd.includes(stem), id);
    assert.equal(restricted.type, type);
    assert.deepEqual(restricted.answers, answer);
    assert.ok(restricted.sourceMd.includes('question{id=' + id + ' '), id);
    checkPublic(JSON.stringify(visible));
    save(db, 'teacher', id, restricted);
    const rows = reader.prepare("SELECT slot,body FROM entity_components WHERE space_id='teacher' AND id=? ORDER BY slot").all(id);
    assert.deepEqual(rows.map(row => row.slot), ['public', 'restricted']);
    checkPublic(rows[0].body);
    assert.deepEqual(JSON.parse(rows[0].body), visible);
    const stored = JSON.parse(rows[1].body);
    assert.deepEqual(stored.answers, answer);
    assert.equal(stored.sourceMd, restricted.sourceMd);
    const revision = reader.prepare("SELECT rev,body FROM entity_revisions WHERE space_id='teacher' AND id=?").get(id);
    assert.equal(revision.body, rows[1].body);
    assert.equal(revision.rev, sha256(rows[1].body));
  }
  save(db, 'teacher', 'weather-paper', paper);
  lock(db, 'teacher', 'weather-paper', 'teacher', 'weather-lock', Array(10).fill(1000), stores);
  const frozen = reader.prepare("SELECT * FROM snapshot_locks WHERE lock_id='weather-lock'").get();
  checkPublic(frozen.public);
  assert.deepEqual(JSON.parse(frozen.weights), Array(10).fill(1000));
  assert.deepEqual(JSON.parse(frozen.restricted).manifest.items.map(i => i.entityId), questionIds);
});

test('P06 单选、多选、填空和判断保留选项与空位，提示、答案和解析只进受限槽', () => {
  const [judge, choice, multi, fill] = compileSlots(practice);
  assert.deepEqual(choice.public.options, [{ text: '两度' }, { text: '六度' }, { text: '四度' }]);
  assert.deepEqual(multi.public.options, [{ text: '零下一度' }, { text: '零度' }, { text: '零下五度' }]);
  assert.equal(judge.public.stemMd, '零下三度比零下一度高。[[]]');
  assert.equal(fill.public.stemMd, '零下五度记为 [[]]，其相反数为 [[]]。');
  assert.deepEqual(judge.restricted.hints, ['私有提示甲，先在数轴上定位两个数。']);
  assert.equal(judge.restricted.solutionMd, '私有解析甲，较小的数在左边。');
  assert.deepEqual(choice.restricted.hints, ['私有提示乙，温度的变化跨过了零点。']);
  assert.match(multi.restricted.solutionMd, /私有解析丙/);
  assert.deepEqual(fill.restricted.hints, ['私有提示丁，交换数的符号。']);
  const [proof] = compileSlots(rubricDraft);
  assert.deepEqual(proof.restricted.rubric.items.map(i => i.id), ['r1', 'r2']);
  checkPublic(JSON.stringify(proof.public));
  assert.doesNotMatch(JSON.stringify(proof.public), /准确描述位置关系|给出论证过程/);
});

test('P06 匹配题保留选项池、稳定标识和材料槽位范围', () => {
  const question = compileSlots(practice).find(q => q.id === 'q-matching');
  assert.deepEqual(question.public.matchingOptions, {
    allowRepeat: false, options: [{ id: 'sun', text: '阳光直射' }, { id: 'shade', text: '树叶遮挡' }],
  });
  assert.deepEqual(question.public.materialRefs, [{ material: 'weather', slots: 'slot-1..slot-2' }]);
  checkPublic(JSON.stringify(question.public));
});

test('P06 排序题公开全部原始选项且不标注干扰项，受限原稿保留身份', () => {
  const question = compileSlots(practice).find(q => q.id === 'q-ordering');
  assert.equal(question.restricted.orderingItems.find(i => i.id === 'heat').distractor, true);
  assert.deepEqual(question.public.orderingItems, [
    { id: 'record', text: '记录读数', fixedPosition: null },
    { id: 'place', text: '放置仪器', fixedPosition: null },
    { id: 'wait', text: '等待读数稳定', fixedPosition: null },
    { id: 'heat', text: '用手加热探头', fixedPosition: null },
  ]);
  checkPublic(JSON.stringify(question.public));
});

test('P06 简答题保留字数范围和段落引用', () => {
  const question = compileSlots(practice).find(q => q.id === 'q-response');
  assert.deepEqual([question.public.wordMin, question.public.wordMax], [10, 60]);
  assert.deepEqual(question.public.materialRefs, [{ material: 'weather', segs: 'morning' }]);
});

test('P06 直接引用和通过题组引用的材料均保留段落、空位和题组说明，其他题不附带材料', () => {
  const md = practice.replace('::ref{material=weather}', '对照两次记录作答。\n::ref{material=weather}');
  const members = ['q-choice', 'q-response', 'q-matching'];
  const questions = compileSlots(md);
  assert.equal(questions.length, 10);
  for (const { id, public: visible, restricted } of questions) {
    if (!members.includes(id)) {
      assert.doesNotMatch(JSON.stringify(visible), /清晨北门的温度|对照两次记录作答/);
      continue;
    }
    checkPublic(JSON.stringify(visible));
    assert.deepEqual(visible.groups, [{
      id: 'readings', title: '阅读记录后作答', introMd: '对照两次记录作答。',
      questionIds: members, materialRefs: [{ material: 'weather' }],
    }], id);
    assert.equal(visible.materials.length, 1);
    const [material] = visible.materials;
    assert.equal(material.id, 'weather');
    assert.equal(material.title, '操场观测记录');
    assert.match(material.contentMd, /:::seg\{id=morning\}\n清晨北门的温度为负二摄氏度/);
    assert.match(material.contentMd, /树荫对应 \{\{slot-1\}\}，跑道对应 \{\{slot-2\}\}/);
    assert.deepEqual(material.anchors, [{ id: 'morning', order: 0 }, { id: 'afternoon', order: 1 }]);
    assert.deepEqual(material.slots, [{ id: 'slot-1', order: 0, slotKind: 'match' }, { id: 'slot-2', order: 1, slotKind: 'match' }]);
    assert.match(restricted.materials[0].sourceMd, /::::material\{id=weather/);
    assert.match(restricted.groups[0].sourceMd, /::ref\{question=q-choice\}/);
  }
});

const nestedHint = practice
  .replace('::::material', ':::::material')
  .replace(':::seg{id=morning}', '::::seg{id=morning}\n:::hint\n隐藏提示\n:::')
  .replace('四摄氏度。\n:::', '四摄氏度。\n::::')
  .replace('::::\n\n::::group', ':::::\n\n::::group');

for (const [name, text, code] of [
  ['嵌套材料段内的隐藏提示', nestedHint, 'MATERIAL_CONTAINS_ANSWER'],
  ['材料中的重复槽', practice.replace('{{slot-2}}', '{{slot-1}}'), 'MATERIAL_DUPLICATE_ID'],
  ['题组说明中的提示', practice.replace('::ref{material=weather}', ':::hint\n隐藏提示\n:::\n::ref{material=weather}'), 'HINT_OUTSIDE_QUESTION'],
]) {
  test('P06 编译时拒绝' + name + '，恢复合法正文后可重编', () => {
    assert.ok(lintDocument(text).issues.some(issue => issue.level === 'error' && issue.code === code), code);
    assert.throws(() => compileSlots(text), /INVALID_DSL|ANSWER_LEAK|PUBLIC_SLOT/);
    assert.deepEqual(compileSlots(practice).map(q => q.id), questionIds);
  });
}

test('P06 题组说明夹带细则时须拒绝或保留干净的公开说明', () => {
  const text = practice.replace('::ref{material=weather}', '对照记录作答。\n:::rubric\n隐藏评分\n:::\n::ref{material=weather}');
  let questions;
  try {
    questions = compileSlots(text);
  } catch (error) {
    assert.match(error.message, /INVALID_DSL|ANSWER_LEAK|PUBLIC_SLOT/);
    return;
  }
  const visible = questions.find(q => q.id === 'q-choice').public;
  assert.ok(visible.groups?.some(g => g.introMd.includes('对照记录作答。')), '不能通过丢弃整组来隐藏评分项');
  checkPublic(JSON.stringify(visible));
});
