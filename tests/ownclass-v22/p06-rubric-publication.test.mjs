import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseDocument } from '@tutor/md-dsl';
import { rubricDraft } from './fixtures/p06-corpus.mjs';
import { classroom, space, student, teacher } from './fixtures/p06-server.mjs';

const expected = {
  levels: 4,
  items: [
    { id: 'r1', title: '结论', desc: '私密批注甲', weightBp: 6000 },
    { id: 'r2', title: '说明', desc: '私密批注乙', weightBp: 4000 },
  ],
};

function marked(first, second) {
  return rubricDraft
    .replace('结论：准确描述位置关系', '结论{weightBp=' + first + '}：私密批注甲')
    .replace('说明：给出论证过程', '说明' + (second === null ? '' : '{weightBp=' + second + '}') + '：私密批注乙');
}

const valid = marked(6000, 4000);
const ordering = readFileSync(new URL('../../samples/qm/valid-05-固定项排序.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');

function upload(markdown) {
  return { op: 'teacher.commitImport', params: { filename: 'rubric.md', markdown } };
}

function publish(unitId) {
  return {
    op: 'teacher.createAssignment',
    params: {
      title: '课堂练习', studentIds: [student], unitIds: [unitId], answerRelease: 'after_due',
      allowPerQuestionFeedback: false, allowRedo: false,
    },
  };
}

async function create(room, markdown) {
  const imported = await room.json(teacher, '/portal/mutate', upload(markdown));
  const [unit] = imported.data.data.units;
  const created = await room.json(teacher, '/portal/mutate', publish(unit.id));
  const [assignment] = created.data.data.assignments;
  const attempt = await room.json(student, '/api/student/assignments/' + assignment.id + '/attempt', {
    feedbackMode: 'after_attempt', redo: false,
  });
  const run = attempt.data.data.runId;
  const learner = await room.bootstrap(student, run);
  const snapshot = await room.json(student, '/portal/snapshot', {});
  assert.ok(snapshot.data.runs.some(r => r.runId === run));
  const teacherView = await room.json(teacher, '/portal/snapshot', {});
  const unitSource = teacherView.data.entities.find(e => e.id === unit.id).restrictedSlot.fullUnitMarkdown;
  assert.equal(unitSource, markdown);
  const published = room.reader.prepare(`SELECT l.public,l.restricted,l.weights FROM snapshot_locks l
    JOIN oc_runs r ON r.lock=l.lock_id AND r.space=l.space_id WHERE r.space=? AND r.id=?`).get(space, run);
  const rows = room.reader.prepare("SELECT id,body FROM entity_components WHERE space_id=? AND slot='public'").all(space);
  assert.ok(rows.some(row => row.id === unit.id));
  return {
    unit, learner, run, teacherView, published,
    visible: [
      ['学生答题', learner.raw], ['学生快照', snapshot.raw], ['开始作答', attempt.raw], ['公开锁卷', published.public],
      ...rows.map(row => ['公开槽 ' + row.id, row.body]),
    ],
  };
}

function checkHidden(visible, pattern) {
  const leaks = visible.flatMap(([entry, raw]) => (raw.match(pattern) ?? []).map(mark => [entry, mark]));
  assert.deepEqual(leaks, []);
}

function counts(room) {
  return ['snapshot_locks', 'cohort_sessions', 'oc_runs'].map(table =>
    room.reader.prepare('SELECT count(*) AS n FROM ' + table).get().n);
}

test('P06 题内 6000 和 4000 随原稿锁定，教师可读，学生未获披露时只见题面', async t => {
  const room = await classroom(t);
  const { unit, learner, run, teacherView, published, visible } = await create(room, valid);
  const source = valid.slice(valid.indexOf('::::question')).trimEnd();
  const detail = await room.json(teacher, '/portal/query', {
    op: 'teacher.questionDetail', params: { unitId: unit.id, id: 'proof' },
  });
  assert.equal(detail.data.data.sourceMd, source);
  const grader = await room.bootstrap(teacher, run);
  const node = grader.spec.nodes[0].nodeId;
  assert.equal(grader.initialView.nodes[node].feedback.assets.referenceAnswer.referenceMd, '两条对角线互相平分。');
  assert.equal(learner.publicItems[0].publicPayload.stemMd, '说说平行四边形两条对角线的位置关系。');
  checkHidden(visible, /私密批注|两条对角线互相平分|:::rubric|"rubric"\s*:|weightBp\s*=|"weightBp"\s*:\s*(?:6000|4000)/gi);
  const teacherQuestion = teacherView.data.entities.find(e => e.restrictedSlot?.questionLocalId === 'proof').restrictedSlot;
  const saved = room.reader.prepare(`SELECT body FROM entity_components WHERE space_id=? AND slot='restricted'
    AND json_extract(body,'$.questionLocalId')='proof'`).get(space);
  const locked = JSON.parse(published.restricted).questions[0];
  assert.deepEqual(JSON.parse(published.weights), [10000]);
  const copies = [teacherQuestion, JSON.parse(saved.body), locked];
  for (const q of copies) assert.equal(q.sourceMd, source);
  assert.deepEqual(copies.map(q => q.rubric), [expected, expected, expected]);
});

for (const [name, first, second] of [
  ['缺一项', 6000, null],
  ['含零值', 10000, 0],
  ['超过上限', 10001, 1],
  ['小数合计满分', 6000.5, 3999.5],
  ['合计 9999', 6000, 3999],
  ['合计 10001', 6000, 4001],
]) {
  test('P06 原稿权重' + name + '不能正式发布，改回 6000 和 4000 后同一单元只发一份', async t => {
    const room = await classroom(t);
    const raw = await room.request(teacher, '/portal/mutate', upload(marked(first, second)));
    const text = await raw.text();
    let status = raw.status;
    if (second === null) assert.equal(status, 200, '未填完整的量表仍可存草稿');
    if (status === 200) {
      const [unit] = JSON.parse(text).data.units;
      assert.equal(unit.id, '平行四边形');
      const response = await room.request(teacher, '/portal/mutate', publish(unit.id));
      status = response.status;
      await response.text();
    }
    assert.deepEqual({ rejected: [400, 403, 409, 422].includes(status), counts: counts(room) },
      { rejected: true, counts: [0, 0, 0] });
    const { unit, published } = await create(room, valid);
    assert.equal(unit.id, '平行四边形');
    assert.deepEqual(counts(room), [1, 1, 1]);
    assert.deepEqual(JSON.parse(published.restricted).questions[0].rubric, expected);
  });
}

test('P06 旧式量表标题与说明中的普通花括号保留为原文', async t => {
  const markdown = rubricDraft.replace('结论：准确描述位置关系', '结论{甲组}：保留 {示例A}');
  const parsed = parseDocument(markdown);
  assert.deepEqual(parsed.issues, []);
  assert.deepEqual(parsed.units[0].questions[0].rubric.items[0], { id: 'r1', title: '结论{甲组}', desc: '保留 {示例A}' });
  const room = await classroom(t);
  const imported = await room.json(teacher, '/portal/mutate', upload(markdown));
  const detail = await room.json(teacher, '/portal/query', {
    op: 'teacher.questionDetail', params: { id: 'proof', unitId: imported.data.data.units[0].id },
  });
  assert.equal(detail.data.data.sourceMd, markdown.slice(markdown.indexOf('::::question')).trimEnd());
});

test('P06 已发布的排序题可含教师 HTML 注释，原稿不变，公开题面不显示注释中的干扰项标记', async t => {
  const room = await classroom(t);
  assert.match(ordering, /<!--[^>]*distractor=true[^>]*-->/);
  const { learner, visible } = await create(room, ordering);
  assert.deepEqual(learner.publicItems.map(q => q.publicPayload.id), ['px-1', 'px-2']);
  assert.match(learner.publicItems[0].publicPayload.stemMd, /将下列段落排成一段语意连贯的文字/);
  assert.match(learner.publicItems[1].publicPayload.stemMd, /Arrange the steps of a titration/);
  checkHidden(visible, /distractor\s*=\s*true|验证结构点|正确顺序：设问|Standard order: prepare burette/gi);
});

test('P06 公开正文夹带答案块时，开头的 HTML 注释不能使其通过写入校验', async t => {
  const room = await classroom(t);
  const id = 'check_body';
  const stem = '将下列段落排成一段语意连贯的文字。';
  const body = stemMd => ({ entities: [{ id, descriptor: { type: 'lecture', stemMd } }] });
  const query = room.reader.prepare('SELECT slot,body FROM entity_components WHERE space_id=? AND id=?');
  const text = '<!-- 本页为排序练习 -->\n' + stem;
  const withAnswer = text + '\n:::answer\nit-2\nit-4\nit-5\nit-1\nit-3\n:::';
  const rejected = await room.request(teacher, '/teacher/author', body(withAnswer));
  await rejected.text();
  assert.ok([400, 403, 409, 422].includes(rejected.status));
  assert.deepEqual(query.all(space, id), []);
  await room.json(teacher, '/teacher/author', body(text));
  const saved = query.all(space, id).find(row => row.slot === 'public');
  assert.ok(JSON.parse(saved.body).stemMd.includes(stem));
});
