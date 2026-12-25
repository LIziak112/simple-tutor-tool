import assert from 'node:assert/strict';
import test from 'node:test';
import { practice, questionIds, rubricDraft } from './fixtures/p06-corpus.mjs';
import { classroom, space, student, teacher } from './fixtures/p06-server.mjs';
import { checkPublic } from './fixtures/p06-storage.mjs';

async function importUnit(room, markdown) {
  const { data } = await room.json(teacher, '/portal/mutate', {
    op: 'teacher.commitImport', params: { filename: 'p06.md', markdown },
  });
  assert.equal(data.ok, true);
  assert.equal(data.data.units.length, 1);
  return data.data;
}

function assignment(unitId) {
  return {
    op: 'teacher.createAssignment',
    params: {
      title: '随堂练习', studentIds: [student], unitIds: [unitId], answerRelease: 'after_due',
      allowPerQuestionFeedback: false, allowRedo: false,
    },
  };
}

async function publish(room, unitId, count) {
  const { data } = await room.json(teacher, '/portal/mutate', assignment(unitId));
  assert.equal(data.ok, true);
  assert.equal(data.data.assignments.length, 1);
  const [exam] = data.data.assignments;
  assert.equal(exam.totalQuestionCount, count);
  const attempt = await room.json(student, '/api/student/assignments/' + exam.id + '/attempt', {
    feedbackMode: 'after_attempt', redo: false,
  });
  assert.ok(attempt.data.data.runId);
  return attempt.data.data.runId;
}

test('P06 教师导入再发布十种题，学生逐题打开，教师读参考答案，改题重启不改变原卷', async t => {
  const room = await classroom(t);
  const report = await importUnit(room, practice);
  assert.deepEqual(report.questions, { inserted: 10, updated: 0 });
  const run = await publish(room, report.units[0].id, 10);
  const readPaper = async () => {
    const learner = await room.bootstrap(student, run);
    const grader = await room.bootstrap(teacher, run);
    checkPublic(learner.raw);
    assert.equal(learner.spec.nodes.length, 10);
    assert.equal(learner.initialView.progress.totalRequiredNodes, 10);
    for (const view of [learner, grader]) {
      assert.deepEqual(view.publicItems.map(item => item.publicPayload.id), questionIds);
      assert.deepEqual(view.publicItems.map(item => item.publicPayload.type), questionIds.map(id => id.slice(2)));
      assert.equal(view.publicItems[1].publicPayload.stemMd, '北门中午比清晨升高几摄氏度？');
    }
    const answers = grader.spec.nodes.map(node => grader.initialView.nodes[node.nodeId].feedback.assets.referenceAnswer);
    assert.deepEqual(answers.map(a => a.kind), ['judge', 'choice', 'multi', 'fill', 'final', 'final', 'final', 'response', 'matching', 'ordering']);
    assert.deepEqual(answers[7].variantsMd, ['由早到午，北门气温逐渐回升。']);
    assert.deepEqual(answers[8].pairs, { 'slot-1': 'shade', 'slot-2': 'sun' });
    assert.deepEqual(answers[9].sequence, ['place', 'wait', 'record']);
    return { questions: learner.publicItems.map(item => item.publicPayload), answers };
  };
  const before = await readPaper();
  const updated = await importUnit(room, practice.replace('北门中午比清晨升高几摄氏度？', '请问北门中午比清晨升高几摄氏度？'));
  assert.equal(updated.questions.updated, 10);
  const teacherView = await room.json(teacher, '/portal/snapshot', {});
  assert.ok(teacherView.data.entities.some(e => e.restrictedSlot?.questionLocalId === 'q-choice'
    && e.restrictedSlot.stemMd === '请问北门中午比清晨升高几摄氏度？'));
  await room.restart();
  assert.deepEqual(await readPaper(), before);
});

test('P06 备选答案和干扰项标注留在教师侧，单元公开槽和学生门户响应均不泄露', async t => {
  const room = await classroom(t);
  const report = await importUnit(room, practice);
  const unit = report.units[0].id;
  const run = await publish(room, unit, 10);
  const learner = await room.bootstrap(student, run);
  checkPublic(learner.raw);
  const snapshot = await room.json(student, '/portal/snapshot', {});
  assert.ok(snapshot.data.runs.some(r => r.runId === run));
  const teacherSnapshot = await room.json(teacher, '/portal/snapshot', {});
  assert.match(teacherSnapshot.raw, /由早到午，北门气温逐渐回升/);
  const rows = room.reader.prepare("SELECT id,body FROM entity_components WHERE space_id=? AND slot='public'").all(space);
  assert.ok(rows.some(row => row.id === unit));
  const secret = /由早到午，北门气温逐渐回升。|distractor\s*=\s*true/gi;
  const leaks = rows.flatMap(row => (row.body.match(secret) ?? []).map(mark => [row.id, mark]));
  assert.deepEqual({ leaks, inResponse: snapshot.raw.match(secret) ?? [] }, { leaks: [], inResponse: [] });
  checkPublic(snapshot.raw);
  for (const row of rows) checkPublic(row.body);
});

test('P06 教师门户保留共享材料和作答结构，发布后匹配、排序、简答均有完整题面', async t => {
  const room = await classroom(t);
  const report = await importUnit(room, practice);
  const run = await publish(room, report.units[0].id, 10);
  const view = await room.bootstrap(student, run);
  checkPublic(view.raw);
  const items = new Map(view.publicItems.map(item => [item.publicPayload.id, item.publicPayload]));
  const originals = room.reader.prepare(`SELECT body FROM entity_components WHERE space_id=? AND slot='restricted'
    AND json_extract(body,'$.unitId')=?`).all(space, report.units[0].id).map(r => JSON.parse(r.body));
  assert.equal(originals.length, 10);
  const stored = new Map(originals.map(q => [q.questionLocalId, q]));
  for (const questions of [stored, items]) {
    for (const id of ['q-choice', 'q-matching', 'q-response']) {
      const question = questions.get(id);
      assert.equal(question.materials?.[0]?.id, 'weather', id + ' 应保留共享材料');
      assert.match(question.materials[0].contentMd, /清晨北门的温度为负二摄氏度/);
      assert.equal(question.groups[0].id, 'readings');
    }
    const response = questions.get('q-response');
    assert.deepEqual([response.wordMin, response.wordMax], [10, 60]);
    assert.deepEqual(response.materialRefs, [{ material: 'weather', segs: 'morning' }]);
    assert.deepEqual(questions.get('q-matching').matchingOptions.options.map(o => o.id), ['sun', 'shade']);
    assert.deepEqual(questions.get('q-ordering').orderingItems.map(o => o.text), [
      '记录读数', '放置仪器', '等待读数稳定', '用手加热探头',
    ]);
  }
});

test('P06 旧量表能导入，正式发布前缺权重要拒绝，修正后同一单元仅发布一次', async t => {
  const room = await classroom(t);
  const report = await importUnit(room, rubricDraft);
  const unit = report.units[0].id;
  const original = room.reader.prepare(`SELECT body FROM entity_components WHERE space_id=? AND slot='restricted'
    AND json_extract(body,'$.questionLocalId')='proof'`).get(space);
  const response = await room.request(teacher, '/portal/mutate', assignment(unit));
  await response.text();
  const counts = () => ['snapshot_locks', 'cohort_sessions', 'oc_runs'].map(table =>
    room.reader.prepare('SELECT count(*) AS n FROM ' + table).get().n);
  assert.deepEqual({
    rubric: JSON.parse(original.body).rubric?.items.map(item => item.id),
    rejected: [400, 403, 409, 422].includes(response.status),
    counts: counts(),
  }, { rubric: ['r1', 'r2'], rejected: true, counts: [0, 0, 0] });
  const updated = await importUnit(room, rubricDraft.replace(/:::rubric[\s\S]*?:::\n/, ''));
  assert.equal(updated.units[0].id, unit);
  assert.equal(updated.questions.updated, 1);
  const run = await publish(room, unit, 1);
  const learner = await room.bootstrap(student, run);
  checkPublic(learner.raw);
  assert.equal(learner.publicItems[0].publicPayload.stemMd, '说说平行四边形两条对角线的位置关系。');
  assert.deepEqual(counts(), [1, 1, 1]);
});
