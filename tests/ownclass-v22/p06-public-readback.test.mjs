import assert from 'node:assert/strict';
import test from 'node:test';
import { lintDocument, slotNumberedContentOf } from '@tutor/md-dsl';
import { practice } from './fixtures/p06-corpus.mjs';
import { classroom, student, teacher } from './fixtures/p06-server.mjs';
import { checkPublic } from './fixtures/p06-storage.mjs';

async function publishPractice(t, markdown) {
  const room = await classroom(t);
  const imported = await room.json(teacher, '/portal/mutate', {
    op: 'teacher.commitImport', params: { filename: 'p06.md', markdown },
  });
  assert.deepEqual(imported.data.data.questions, { inserted: 10, updated: 0 });
  const unitId = imported.data.data.units[0].id;
  const published = await room.json(teacher, '/portal/mutate', {
    op: 'teacher.createAssignment',
    params: {
      title: '随堂练习', studentIds: [student], unitIds: [unitId], answerRelease: 'after_due',
      allowPerQuestionFeedback: false, allowRedo: false,
    },
  });
  const [exam] = published.data.data.assignments;
  assert.equal(exam.totalQuestionCount, 10);
  const opened = await room.json(student, '/api/student/assignments/' + exam.id + '/attempt', {
    feedbackMode: 'after_attempt', redo: false,
  });
  return { room, unitId, runId: opened.data.data.runId };
}

for (const [name, first, second] of [
  ['具名', '{{slot-1}}', '{{slot-2}}'],
  ['匿名', '{{}}', '{{}}'],
  ['两侧留空格的具名', '{{ slot-1 }}', '{{ slot-2 }}'],
]) {
  test('P06 题组和匹配题分段引用同一材料，' + name + '槽位在学生题面保留原编号', async t => {
    const markdown = practice
      .replace('::ref{material=weather}', '::ref{material=weather segs=morning}')
      .replace('::ref{material=weather slots=slot-1..slot-2}', '::ref{material=weather segs=afternoon slots=slot-1..slot-2}')
      .replace('{{slot-1}}', first).replace('{{slot-2}}', second);
    assert.deepEqual(lintDocument(markdown).issues.filter(i => i.level === 'error'), []);
    const { room, runId } = await publishPractice(t, markdown);
    const learner = await room.bootstrap(student, runId);
    checkPublic(learner.raw);
    const items = new Map(learner.publicItems.map(({ publicPayload: q }) => [q.id, q]));
    const morning = items.get('q-choice').materials[0];
    assert.match(morning.contentMd, /清晨北门的温度为负二摄氏度/);
    assert.doesNotMatch(morning.contentMd, /午后|树荫|跑道/);
    assert.deepEqual(morning.slots, []);
    const matching = items.get('q-matching');
    assert.deepEqual(matching.materialRefs, [{ material: 'weather', segs: 'afternoon', slots: 'slot-1..slot-2' }]);
    const [material] = matching.materials;
    assert.equal(material.id, 'weather');
    assert.deepEqual(material.anchors.map(a => a.id), ['morning', 'afternoon']);
    assert.deepEqual(material.slots, [
      { id: 'slot-1', order: 0, slotKind: 'match' }, { id: 'slot-2', order: 1, slotKind: 'match' },
    ]);
    assert.match(slotNumberedContentOf(material.contentMd, material.slots), /树荫对应 \*\*（1）\*\*，跑道对应 \*\*（2）\*\*/);
  });
}

test('P06 教师从原稿只改题组中的单选题，重启后题库显示新稿，师生原卷保持不变', async t => {
  const { room, unitId, runId } = await publishPractice(t, practice);
  const stem = '北门中午比清晨升高几摄氏度？';
  const revised = '请问北门中午比清晨升高几摄氏度？';

  async function choice() {
    const snapshot = await room.json(teacher, '/portal/snapshot', {});
    const entity = snapshot.data.entities.find(e => e.restrictedSlot?.unitId === unitId
      && e.restrictedSlot.questionLocalId === 'q-choice');
    assert.ok(entity);
    return entity.restrictedSlot;
  }

  async function lockedPaper() {
    const learner = await room.bootstrap(student, runId);
    const grader = await room.bootstrap(teacher, runId);
    checkPublic(learner.raw);
    const questions = learner.publicItems.map(item => item.publicPayload);
    assert.deepEqual(grader.publicItems.map(item => item.publicPayload), questions);
    assert.equal(questions[1].id, 'q-choice');
    assert.equal(questions[1].stemMd, stem);
    const answers = grader.spec.nodes.map(node => grader.initialView.nodes[node.nodeId].feedback.assets.referenceAnswer);
    assert.deepEqual(answers[1], { kind: 'choice', index: 1 });
    return { questions, answers };
  }

  const before = await lockedPaper();
  const original = await choice();
  assert.equal(original.stemMd, stem);
  assert.ok(original.sourceMd.includes(stem));
  const sourceMd = original.sourceMd.replace(stem, revised);
  const response = await room.request(teacher, '/portal/mutate', {
    op: 'teacher.updateQuestion', params: { id: 'q-choice', unitId, request: { sourceMd } },
  });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(result.ok, true);
  assert.equal(result.data.id, 'q-choice');
  assert.deepEqual(result.data.issues.filter(i => i.level === 'error'), []);
  await room.restart();
  const updated = await choice();
  assert.equal(updated.sourceMd, sourceMd);
  assert.equal(updated.stemMd, revised);
  assert.equal(updated.groups[0].id, 'readings');
  assert.equal(updated.materials[0].id, 'weather');
  assert.deepEqual(updated.answers, { kind: 'choice', index: 1 });
  assert.deepEqual(await lockedPaper(), before);
});

test('P06 同班简写练习按题显示甲题和乙题，学生看不到参考答案', async t => {
  const room = await classroom(t);
  const descriptor = {
    type: 'practice', stemMd: '题组',
    questions: [{ kind: 'choice', stemMd: '甲题', answer: 'A' }, { kind: 'judge', stemMd: '乙题', answer: false }],
  };
  const { data } = await room.json(teacher, '/teacher/author', {
    entities: [{ id: 'pair', descriptor }],
    locks: [{ entityId: 'pair', lockId: 'lock_pair', weights: [6000, 4000] }],
    runs: [{ runId: 'run_pair', studentId: student, lockId: 'lock_pair', entityId: 'pair', kinds: ['auto', 'auto'] }],
  });
  assert.deepEqual(data.createdRuns, ['run_pair']);
  const learner = await room.bootstrap(student, 'run_pair');
  const grader = await room.bootstrap(teacher, 'run_pair');
  checkPublic(learner.raw);
  checkPublic((await room.json(student, '/portal/snapshot', {})).raw);
  const questions = view => view.publicItems.map(({ publicPayload: q }) => [q.type, q.stemMd]);
  const expected = [['choice', '甲题'], ['judge', '乙题']];
  assert.deepEqual({ student: questions(learner), teacher: questions(grader) }, { student: expected, teacher: expected });
});
