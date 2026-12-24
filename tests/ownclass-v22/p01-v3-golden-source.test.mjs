import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { assertFrozenV3Source } from './fixtures/verify-source-v3.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const INPUTS = {
  'samples/qm/valid-04-七选五.md': '43c17d1070d5bc4760173278058407d0cd9b98a3bbddb9f5fcbec8429d7ff8c9',
  'samples/qm/valid-05-固定项排序.md': '691b3d5e2167b4bcc958c90d1fc0a2e3220afa0cda4ded67188b5f5cee307633',
  'samples/v2/练习样例.md': 'b8eacbaa2dd475e961601844c7a3d17ef2ea0e41d74324bb4e70f1ceaf34daf9',
  'samples/v2/讲义样例.md': '4332cca82e75f859f716d3c4af985639a1b54266a090c46058c0abe445630a56',
};

function sha256(file) {
  const text = readFileSync(path.join(ROOT, file), 'utf8').replaceAll('\r\n', '\n');
  return createHash('sha256').update(text).digest('hex');
}

function verifySnapshot(snapshot) {
  // 纯旧版 d8655f2e 两次生成的归一化读数。只核业务快照，生成脚本另按本次源文件复核。
  const actual = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  assert.equal(actual, '90df90e727ab25a05f1a7ed2ddcecbe212c71788b8d5268dcb133c881f9420c1',
    '纯旧版快照摘要');
}

function verifyNoCredentials(value) {
  const secret = /(?:cookie|authorization|session(?:id|key)?|password(?:hash|salt)?|secret(?:key)?|invitecode|token|apikey|credential)$/i;
  JSON.stringify(value, (name, item) => {
    assert.doesNotMatch(name.replaceAll('_', ''), secret, '快照含凭证字段');
    return item;
  });
}

function verifyDisclosure(exam) {
  const controlled = /^(?:answers?|correctAnswer|solution(?:Md)?|hints|distractor|autoCorrect|finalCorrect|verdictFields|assets)$/;
  for (const [name, { student }] of Object.entries(exam)) {
    if (name === 'unopened') continue;
    JSON.stringify(student.publicItems, (key, item) => {
      assert.doesNotMatch(key, controlled, '公开题面不得夹带受控字段');
      return item;
    });
    if (['unsure', 'answered', 'changed', 'sealed'].includes(name)) {
      assert.equal(student.record.answersReleased, false);
      assert.equal(student.record.resultCounts, null, '未放榜结果统计为空');
      assert.equal(student.record.score, null);
      assert.equal(Object.hasOwn(student.view, 'summary'), false, '未放榜不发总评');
      for (const node of Object.values(student.view.nodes)) {
        assert.equal(Object.hasOwn(node, 'feedback'), false, '未放榜不发逐题反馈');
      }
      assert.equal(Object.hasOwn(student, 'orderingReferences'), false, '未放榜时无排序参考答案');
      assert.equal(Object.hasOwn(student, 'historicalReview'), false);
    }
  }
  const { record } = exam.sealed.student;
  assert.deepEqual([record.wrongCount, record.unansweredCount], [null, null]);
  assert.deepEqual(exam.released.student.record.resultCounts, {
    correctCount: 0, totalCount: 2, pendingCount: 0, pendingSelfReviewCount: 2, wrongCount: 0, unansweredCount: 0,
  });
}

function deliveryAt(student, index) {
  const { nodeId } = student.questionFacts[index];
  return student.view.nodes[nodeId].attempts[0].deliveries[0];
}

function verifyDeliveries(exam) {
  const ids = new Set();
  for (const [name, { student, teacher }] of Object.entries(exam)) {
    if (name === 'unopened') continue;
    const { view, record } = student;
    assert.equal(student.originErasureSeq, 1, '试卷删除水位');
    assert.equal(view.runId, record.runId);
    assert.equal(teacher.assignment.roster[0].runId, record.runId);
    assert.equal(view.runCompleted, record.submittedAt !== null);
    for (const [i, { nodeId, slots }] of student.spec.nodes.entries()) {
      const node = view.nodes[nodeId];
      assert.equal(node.nodeId, nodeId);
      assert.equal(node.attempts.length, view.runCompleted ? 1 : 0);
      if (!view.runCompleted) continue;
      const [attempt] = node.attempts;
      assert.equal(attempt.deliveries.length, 1);
      const delivery = deliveryAt(student, i);
      assert.equal(delivery.runId, record.runId, '交付所属试卷');
      assert.equal(delivery.nodeId, nodeId, '交付所属题目');
      assert.equal(delivery.attemptId, attempt.attemptId, '交付所属尝试');
      assert.equal(delivery.actorOpaqueId, student.learnerOpaqueId, '交付所属学生');
      assert.equal(delivery.isPostReveal, false);
      assert.ok(delivery.factId && !ids.has(delivery.factId), '交付标识唯一');
      ids.add(delivery.factId);
      assert.deepEqual(slots.map(slot => slot.slotId), ['response']);
      assert.deepEqual(delivery.entries.map(entry => [entry.slotId, entry.payload.kind]),
        [['response', 'scalar']], '原卷交付槽位');
    }
  }
}

function verifyProvenance({ baseline, v3, source, sourceSha256, inputs, generator, normalization }) {
  assert.equal(baseline, '6f0ccd0ddaa17cf8d3a337ab58d087722f150e34');
  assert.equal(v3, 'd8655f2eff4b322d7e663d9f9f852a7f3472c551');
  assert.equal(source, 'tests/harness/in-process-v3-server.mjs');
  assert.equal(sourceSha256, sha256(source), '旧版入口摘要');
  assert.match(normalization.text, /UTF-8.*CRLF.*LF.*SHA-256/);
  assert.match(normalization.identities, /标识/);
  assert.match(normalization.order, /顺序/);
  assert.deepEqual(inputs.map(input => input.path).sort(), Object.keys(INPUTS).sort(), '旧版语料清单');
  for (const input of inputs) {
    assert.equal(input.sha256, INPUTS[input.path], `旧版语料摘要 ${input.path}`);
    assert.equal(sha256(input.path), input.sha256, `本地语料 ${input.path}`);
  }
  const scripts = ['source-v3.mjs', 'source-v3-exam.mjs', 'source-v3-http.mjs', 'source-v3-ids.mjs']
    .map(name => `tests/ownclass-v22/fixtures/${name}`);
  assert.deepEqual(generator.map(file => file.path).sort(), scripts.sort(), '旧版生成器清单');
  for (const file of generator) assert.equal(file.sha256, sha256(file.path), `生成器摘要 ${file.path}`);
}

const PRACTICE_IDS = ['练习四-1', '练习四-2', '练习四-3', '练习四-4', '练习四-5', 'p4-q7', '练习四-7', '练习四-8'];

function verifyAccounts({ classes, personal, ink }) {
  assert.equal(classes.length, 2, '两班样本齐全');
  const [first, second] = classes;
  assert.deepEqual(classes.map(c => [c.teacher.loginName, c.teacher.accountKind, c.student.displayName, c.student.accountKind]),
    [['t_lin', 'class', '张小明', 'class'], ['t_wang', 'class', '张小明', 'class']]);
  assert.deepEqual(classes.map(c => c.roster.map(student => student.displayName)),
    [['张小明', '李华'], ['张小明']], '旧班级名册');
  assert.notEqual(first.student.id, second.student.id, '同名跨班的学生必须可区分');
  assert.equal(personal.teacher.loginName, 'p_self');
  for (const role of ['teacher', 'student']) {
    assert.equal(personal[role].accountKind, 'personal');
    assert.equal(personal.pair[role].id, personal[role].id, '个人双侧会话与本人信息一致');
  }
  const ids = new Set();
  const namespaces = new Set();
  for (const [scope, name, score] of [[first, '一班数学', 80], [second, '二班数学', null], [personal, '个人自学', 83]]) {
    for (const id of [scope.teacher.id, scope.student.id]) {
      assert.ok(id);
      ids.add(id);
    }
    assert.ok(scope.bootstrap.namespaceId);
    namespaces.add(scope.bootstrap.namespaceId);
    assert.equal(scope.bootstrap.principalId, scope.student.id, '开卷主体与学生身份一致');
    assert.equal(scope.bootstrap.originErasureSeq, 1, '旧服务签发的初始删除水位');
    assert.equal(scope.course.teacher.name, name);
    assert.equal(scope.course.student.name, name);
    assert.equal(scope.course.teacher.id, scope.course.student.id);
    const { course, library, attempt, student } = scope;
    const [record] = scope.records;
    const unit = library.units.find(row => row.title === '练习四');
    assert.equal(scope.roster[0].id, student.id);
    const roster = scope.roster.map(row => [row.id, row.displayName, row.archived]);
    assert.deepEqual(course.teacher.members.map(row => [row.studentId, row.displayName, row.archived]),
      roster, '同名学生课程成员归属');
    assert.deepEqual(course.progress.members.map(row => [row.studentId, row.displayName, row.archived]),
      roster, '课程进度成员归属');
    assert.equal(course.progress.courseId, course.teacher.id);
    assert.deepEqual(course.student.items.map(item => [item.id, item.refId]),
      course.teacher.items.filter(item => item.visible).map(item => [item.id, item.refId]));
    assert.deepEqual(library.folders.map(folder => folder.name), [name + '题库']);
    assert.equal(unit.folderId, library.folders[0].id);
    assert.deepEqual(unit.questions.map(row => row.detail.id), PRACTICE_IDS, '练习原题次序');
    assert.deepEqual([attempt.studentId, attempt.unitId, attempt.courseId, attempt.scoreAuto],
      [student.id, unit.id, course.teacher.id, score], '课程作答归属与旧端分数');
    assert.deepEqual([record.attemptId, record.runId, record.courseId, record.unitId, record.status],
      [attempt.attemptId, attempt.runId, attempt.courseId, attempt.unitId, attempt.status], '师生课程记录一致');
    assert.deepEqual(course.progress.cells.map(cell => [cell.studentId, cell.unitId, cell.firstScore]),
      [[student.id, unit.id, score]], '课程进度只计入实际作答学生');
  }
  assert.equal(ids.size, 6, '两班和个人的学管主体独立');
  assert.equal(namespaces.size, 3, '两班和个人空间独立');
  assert.deepEqual(first.course.teacher.items.map(item => item.title), ['第1讲 有理数', '练习四', '语句排序专项']);
  assert.deepEqual(first.course.student.items.map(item => item.title), ['第1讲 有理数', '练习四'], '隐藏排序单元不出现在学生端');
  assert.deepEqual(personal.course.student.items.map(item => item.title), ['练习四']);
  assert.deepEqual(first.library.lectures.map(doc => doc.title), ['第1讲 有理数', '第2讲 数轴']);
  assert.deepEqual(first.library.units.map(unit => unit.questions.length), [2, 8]);
  const lecture = first.course.studentLecture;
  assert.equal(lecture.id, first.library.lectures[0].id);
  assert.equal(lecture.courseId, first.course.teacher.id);
  assert.match(lecture.markdown, /收入 \$500\$ 元与支出 \$300\$ 元/);
  assert.doesNotMatch(lecture.markdown, /第2讲 数轴/);
  assert.equal(second.course.studentLecture, null);
  assert.equal(personal.course.studentLecture, null);
  assert.deepEqual(first.records.map(row => [row.status, row.score, row.pendingCount]), [['submitted', null, 3]]);
  assert.deepEqual(second.records.map(row => row.status), ['draft']);
  assert.deepEqual(personal.records.map(row => row.status), ['submitted']);
  const questions = first.attempt.questions;
  assert.deepEqual(questions[3].answer, { kind: 'fill', values: ['4', '-7', '1/2'] });
  assert.deepEqual([questions[5].questionId, questions[5].inkState], ['p4-q7', 'frozen']);
  assert.deepEqual([ink.studentId, ink.attemptId, ink.questionId],
    [first.student.id, first.attempt.attemptId, 'p4-q7'], '笔迹归属');
  assert.equal(ink.annotation.revision, 1);
  assert.deepEqual(ink.annotation.draft.strokes, [{
    id: 'p01-mark-01', tool: 'highlighter', color: '#ffd966', weight: 8,
    points: [{ x: 81, y: 29, p: 0.4, t: 0 }, { x: 145, y: 31, p: 0.7, t: 18 }],
  }], '题干圈画和正式笔迹分开');
  for (const doc of [ink.teacher, ink.student]) {
    assert.equal(doc.inkId, questions[5].ink.inkId);
    assert.deepEqual(doc.strokes, [{
      id: 'p01-ink-01', tool: 'pen', color: '#102030', weight: 6,
      points: [{ x: 12, y: 34, p: 0.5, t: 0 }, { x: 56, y: 78, p: 0.8, t: 25 }],
    }], '课程笔迹点序和压力');
    assert.deepEqual(doc.pngSize, { width: 1000, height: 400 });
    assert.match(doc.pngSha256, /^[0-9a-f]{64}$/);
    assert.equal(doc.downloadedSha256, doc.pngSha256);
  }
  assert.equal(ink.teacher.pngSha256, ink.student.pngSha256, '师生实际下载同一幅笔迹');
}

const FIRST_ORDER = { kind: 'ordering', sequence: ['it-2', 'it-4', 'it-5', 'it-1', 'it-3'] };
const PARTIAL_ORDER = { kind: 'ordering', sequence: ['it-2', 'it-4'] };
const SECOND_ORDER = { kind: 'ordering', sequence: ['it-3', 'it-2', 'it-1', 'it-4'] };
const WRONG_ORDER = { kind: 'ordering', sequence: ['it-3', 'it-2', 'it-1', 'it-5'] };

function verifyScenes(exam) {
  const expected = {
    unopened: ['未开卷', 'not_started'],
    unsure: ['仅标存疑', 'in_progress'],
    answered: ['首答待续', 'in_progress'],
    changed: ['改答待续', 'in_progress'],
    sealed: ['已交未放', 'submitted'],
    released: ['截止已放', 'submitted'],
    selfReviewed: ['学生自评', 'submitted'],
    manualGraded: ['教师批改', 'graded'],
    multiSlot: ['配对与填空', 'submitted'],
  };
  assert.deepEqual(Object.keys(exam).sort(), Object.keys(expected).sort(), '旧卷样本清单');
  const assignments = new Set();
  const runs = new Set();
  for (const [name, [title, status]] of Object.entries(expected)) {
    const { student, teacher } = exam[name];
    const { assignment, record, questionFacts } = student;
    const [member] = teacher.assignment.roster;
    assert.ok(assignment.id);
    assignments.add(assignment.id);
    assert.deepEqual([assignment.title, assignment.status], [title, status], `${name} 学生作业卡`);
    assert.deepEqual([teacher.assignment.id, teacher.assignment.title, member.status], [assignment.id, title, status]);
    if (name === 'unopened') {
      assert.equal(member.attemptId, null);
      assert.equal(Object.hasOwn(student, 'record'), false);
      assert.equal(Object.hasOwn(teacher, 'paper'), false);
      continue;
    }
    assert.ok(record.runId && record.attemptId);
    runs.add(record.runId);
    assert.equal(record.assignmentId, assignment.id);
    assert.equal(student.principalId, member.studentId);
    assert.equal(student.assignment.questionCount, questionFacts.length);
    assert.equal(record.attemptId, member.attemptId);
    assert.equal(record.runId, student.runId);
    assert.deepEqual([teacher.paper.attemptId, teacher.paper.runId, teacher.paper.studentId],
      [record.attemptId, record.runId, member.studentId], `${name} 师生读到同一份卷`);
    const ids = name === 'multiSlot' ? ['qx-1', ...PRACTICE_IDS] : ['px-1', 'px-2'];
    assert.deepEqual(questionFacts.map(q => q.questionId), ids, `${name} 原题与题序`);
    const nodes = questionFacts.map(q => q.nodeId);
    assert.equal(new Set(nodes).size, ids.length);
    assert.deepEqual(student.spec.nodes.map(n => n.nodeId), nodes, `${name} 原卷节点`);
    assert.deepEqual(teacher.paper.questions.map(q => q.questionId), nodes, `${name} 教师题序`);
    assert.deepEqual(student.reviewFacts.map(q => q.nodeId), nodes, `${name} 学生复习题序`);
    assert.deepEqual(teacher.paper.questions.map(q => q.publicQuestion.id), ids, `${name} 教师原题`);
    for (const [i, fact] of questionFacts.entries()) {
      const { itemId, version } = student.spec.nodes[i].slots[0].itemRef;
      assert.equal(student.publicItems.find(item => item.itemId === itemId)?.publicPayload.id, ids[i]);
      assert.equal(version, '1.0.0');
      assert.equal(fact.questionRevisionId, `${record.runId}:${fact.nodeId}:${itemId}@1.0.0`, '题目版本归属');
      assert.equal(fact.questionKey, student.reviewFacts[i].questionKey);
    }
  }
  assert.equal(assignments.size, 9);
  assert.equal(runs.size, 8);
}

function verifyDrafts(exam) {
  for (const [key, edits, revision, answer] of [
    ['unsure', 0, 0, null],
    ['answered', 0, 1, PARTIAL_ORDER],
    ['changed', 1, 2, FIRST_ORDER],
  ]) {
    const { student, teacher } = exam[key];
    assert.deepEqual(student.draft, { revision, value: answer && JSON.stringify(answer) }, `${key} 答案草稿`);
    assert.deepEqual([student.record.status, student.record.submittedAt, student.record.score], ['draft', null, null]);
    for (const questions of [student.questionFacts, teacher.paper.questions]) {
      assert.deepEqual(questions.map(q => [q.studentFlag, q.changeCount]),
        [['unsure', edits], [null, null]], `${key} 首答修改数和旧空值`);
    }
    assert.deepEqual(teacher.paper.questions.map(q => q.answer), [null, null], '草稿不算正式交付');
    assert.equal(Object.hasOwn(student, 'orderingReferences'), false);
  }
  const scratch = exam.answered.student.scratch;
  assert.equal(scratch.revision, 1);
  assert.deepEqual(scratch.document.ink.strokes, [{
    id: 'exam_scratch_1', tool: 'pen', color: '#222222', weight: 2,
    points: [{ x: 15, y: 25, p: 0.5, t: 0 }, { x: 45, y: 65, p: 0.75, t: 20 }],
  }], '首答草稿纸保留压力和时间');
}

function verifyRelease({ sealed, released, selfReviewed, manualGraded }) {
  const before = sealed.student;
  const after = released.student;
  assert.deepEqual([before.record.answersReleased, before.record.score, before.record.pendingCount,
    before.record.pendingSelfReviewCount], [false, null, null, null], '未放榜时成绩和待判数为空');
  assert.deepEqual(before.publicItems.map(({ publicPayload }) => [
    publicPayload.sortableCount,
    publicPayload.orderingItems.filter(item => item.fixedPosition).map(item => [item.id, item.fixedPosition]),
  ]), [[4, [['it-2', 1]]], [3, [['it-3', 1]]]], '排序固定项和可移项数');
  assert.deepEqual([after.record.answersReleased, after.record.score, after.record.pendingCount,
    after.record.pendingSelfReviewCount], [true, null, 0, 2], '已放榜的待自评卷');
  for (const { student, teacher } of [sealed, released, selfReviewed]) {
    assert.ok(student.record.submittedAt);
    const scratch = teacher.paper.questions[0].scratchEvidence;
    assert.equal(scratch.state, 'frozen');
    assert.deepEqual(scratch.document, student.scratch.document, '教师读回交付时的草稿纸');
    assert.deepEqual(scratch, student.questionFacts[0].scratchEvidence);
    assert.deepEqual(teacher.paper.questions.map(q => q.answer), [FIRST_ORDER, WRONG_ORDER], '排序交付原序');
    const delivered = student.questionFacts.map(({ nodeId }) =>
      student.view.nodes[nodeId].attempts[0].deliveries[0].entries[0].payload.value);
    assert.deepEqual(delivered.map(value => JSON.parse(value)), [FIRST_ORDER, WRONG_ORDER], '学生可读的原始交付');
  }
  assert.deepEqual(after.questionFacts.map(q => after.orderingReferences[q.nodeId]),
    [FIRST_ORDER, SECOND_ORDER], '已放榜排序参考顺序');
  assert.deepEqual(selfReviewed.teacher.paper.questions.map(q => [q.selfReview.verdict, q.finalCorrect]),
    [['correct', null], ['wrong', null]], '自评和教师判定分开');
  assert.deepEqual([selfReviewed.student.record.pendingSelfReviewCount, selfReviewed.student.record.score], [0, null]);
  const { paper } = manualGraded.teacher;
  assert.deepEqual([paper.scoreAuto, paper.scoreFinal, manualGraded.student.record.score], [null, 0, 0]);
  assert.deepEqual(paper.questions.map(q => [q.answer, q.teacherMark]), [[PARTIAL_ORDER, 'wrong'], [null, null]]);
}

function verifyMultiSlot({ student, teacher }) {
  const { questions, scoreAuto } = teacher.paper;
  assert.deepEqual(questions.map(q => q.type),
    ['matching', 'judge', 'choice', 'multi', 'fill', 'fill', 'solve', 'apply', 'find-error']);
  assert.deepEqual(questions[0].answer, { kind: 'matching', pairs: {
    'slot-1': 'opt-2', 'slot-2': 'opt-1', 'slot-3': 'opt-3', 'slot-4': 'opt-4', 'slot-5': 'opt-6',
  } }, '七选五原答各槽');
  assert.deepEqual(questions[0].answers, { kind: 'matching', pairs: {
    'slot-1': 'opt-1', 'slot-2': 'opt-5', 'slot-3': 'opt-3', 'slot-4': 'opt-4', 'slot-5': 'opt-6',
  } }, '七选五参考答案');
  assert.deepEqual(questions[4].answer, { kind: 'fill', values: ['4', '-7', '1/2'] }, '三空原答顺序');
  assert.deepEqual(questions[4].answers, { kind: 'fill', blanks: [['4'], ['-7'], ['0.5', '1/2']] });
  assert.deepEqual(questions[5].answers, { kind: 'fill', blanks: [['-3']] });
  assert.deepEqual(questions[8].answer, { kind: 'final', finalAnswer: '' }, '交付空字符串保持原状');
  assert.equal(scoreAuto, 80);
  assert.deepEqual([questions[0].finalCorrect, questions[4].finalCorrect, questions[6].finalCorrect], [null, null, true]);
  const [material, matching] = student.publicItems;
  assert.deepEqual(material.publicPayload.slots.map(slot => [slot.id, slot.order]),
    [['slot-1', 0], ['slot-2', 1], ['slot-3', 2], ['slot-4', 3], ['slot-5', 4]], '七选五材料槽序');
  assert.equal(material.publicPayload.id, 'mat-1');
  assert.deepEqual(student.spec.nodes[0].materialRefs, [{ itemId: material.itemId, version: material.version }]);
  assert.deepEqual(matching.publicPayload.materialRefs, [{ material: 'mat-1' }, { material: 'mat-1', slots: 'slot-1..slot-5' }]);
  assert.deepEqual(matching.publicPayload.matchingOptions.options.map(o => o.id),
    ['opt-1', 'opt-2', 'opt-3', 'opt-4', 'opt-5', 'opt-6', 'opt-7']);
  const answers = questions.map((_, i) => deliveryAt(student, i).entries[0].payload.value);
  assert.deepEqual(JSON.parse(answers[0]), questions[0].answer, '学生七选五交付各槽');
  assert.deepEqual(JSON.parse(answers[4]), questions[4].answer, '学生三空交付顺序');
  assert.deepEqual(JSON.parse(answers[5]), { kind: 'fill', values: ['-3'] }, '学生单空交付');
  assert.deepEqual([answers[1], answers[2], answers[3], ...answers.slice(6)], ['正确', 'A', 'A,C', '-3', '1.4', '']);
  const fact = student.questionFacts[6];
  const delivery = deliveryAt(student, 6);
  assert.deepEqual([fact.inkState, questions[6].inkState], ['frozen', 'frozen']);
  assert.equal(fact.ink.inkId, questions[6].ink.inkId, '师生正式墨迹标识');
  assert.deepEqual(fact.ink, questions[6].ink, '师生正式墨迹引用');
  const documentUrl = `/api/kernel/artifacts/ownclass.ink/artifact-1/1?runId=${delivery.runId}&nodeId=${delivery.nodeId}`;
  assert.equal(fact.ink.documentUrl, documentUrl, '墨迹文档所属交付');
  assert.equal(fact.ink.pngUrl, documentUrl + '&format=png');
  assert.deepEqual([fact.ink.inkId, fact.ink.width, fact.ink.height, student.ink.generatedFromRevision],
    ['ink-1', 1000, 400, 1]);
  assert.deepEqual(teacher.ink, student.ink, '师生看到同一份正式笔迹');
  assert.deepEqual(student.ink.representation.strokes, [{
    id: 'exam_formal_1', tool: 'pen', color: '#0f4c81', weight: 3,
    points: [{ x: 100, y: 90, p: 0.5, t: 0 }, { x: 260, y: 210, p: 0.6, t: 30 }],
  }], '正式笔迹保留压力和时间');
}

test('P01 · 旧版测试入口与服务源码固定在 d8655f2e，离线浅克隆可验', assertFrozenV3Source);

test('P01 · 从空环境两次采样，独立复核旧版业务读数', async t => {
  const { captureV3Baseline } = await import('./fixtures/source-v3.mjs');
  const first = await captureV3Baseline();
  const { snapshot, provenance } = first;
  const { exam } = snapshot;
  await t.test('输入语料和生成器可追溯', () => verifyProvenance(provenance));
  await t.test('旧快照不保留登录凭证', () => verifyNoCredentials(first));
  await t.test('公开题面和放榜授权', () => verifyDisclosure(exam));
  await t.test('旧卷交付归属和删除水位', () => verifyDeliveries(exam));
  await t.test('整份业务快照与纯旧版读数一致', () => verifySnapshot(snapshot));
  await t.test('同名跨班、双侧个人、正式课程与手写', () => verifyAccounts(snapshot));
  await t.test('逐卷核对原题、主体和节点', () => verifyScenes(exam));
  await t.test('仅存疑、实际首答、首次改答和草稿纸', () => verifyDrafts(exam));
  await t.test('交卷后按截止时间披露，自评与人工不同', () => verifyRelease(exam));
  await t.test('多槽配对、填空、正式手写和混合卷读数', () => verifyMultiSlot(exam.multiSlot));

  const corruptions = [
    ['纯旧版快照摘要', snapshot, verifySnapshot, s => { s.personal.teacher.createdAt = '2000-01-01T00:00:00.000Z'; }],
    ['快照含凭证字段', snapshot, verifyNoCredentials, s => { s.personal.teacher.personalInviteCode = 'synthetic'; }],
    ['同名学生课程成员归属', snapshot, verifyAccounts, s => {
      const [a, b] = s.classes.map(room => room.course.teacher.members[0]);
      [a.studentId, b.studentId] = [b.studentId, a.studentId];
    }],
    ['课程进度成员归属', snapshot, verifyAccounts, s => {
      s.classes[0].course.progress.members[0].studentId = s.classes[1].student.id;
    }],
    ['公开题面不得夹带受控字段', exam, verifyDisclosure, e => {
      e.sealed.student.publicItems[0].publicPayload.answers = FIRST_ORDER;
    }],
    ['未放榜结果统计为空', exam, verifyDisclosure, e => {
      e.sealed.student.record.resultCounts = e.released.student.record.resultCounts;
    }],
    ['未放榜不发总评', exam, verifyDisclosure, e => { e.sealed.student.view.summary = e.released.student.view.summary; }],
    ['未放榜不发逐题反馈', exam, verifyDisclosure, e => {
      const s = e.sealed.student;
      s.view.nodes[s.questionFacts[0].nodeId].feedback = { assets: { answer: FIRST_ORDER } };
    }],
    ['试卷删除水位', exam, verifyDeliveries, e => { e.sealed.student.originErasureSeq = 0; }],
    ['交付所属试卷', exam, verifyDeliveries, e => { deliveryAt(e.multiSlot.student, 0).runId = e.sealed.student.runId; }],
    ['交付所属题目', exam, verifyDeliveries, e => {
      deliveryAt(e.multiSlot.student, 4).nodeId = e.multiSlot.student.questionFacts[5].nodeId;
    }],
    ['交付所属尝试', exam, verifyDeliveries, e => { deliveryAt(e.sealed.student, 0).attemptId = 'wrong'; }],
    ['交付所属学生', exam, verifyDeliveries, e => { deliveryAt(e.released.student, 0).actorOpaqueId = 'wrong'; }],
    ['原卷交付槽位', exam, verifyDeliveries, e => { deliveryAt(e.multiSlot.student, 0).entries[0].slotId = 'wrong'; }],
    ['学生三空交付顺序', exam.multiSlot, verifyMultiSlot, m => {
      const { payload } = deliveryAt(m.student, 4).entries[0];
      const answer = JSON.parse(payload.value);
      answer.values.reverse();
      payload.value = JSON.stringify(answer);
    }],
    ['学生七选五交付各槽', exam.multiSlot, verifyMultiSlot, m => {
      const { payload } = deliveryAt(m.student, 0).entries[0];
      const answer = JSON.parse(payload.value);
      delete answer.pairs['slot-2'];
      payload.value = JSON.stringify(answer);
    }],
    ['师生正式墨迹标识', exam.multiSlot, verifyMultiSlot, m => { m.student.questionFacts[6].ink.inkId = 'missing'; }],
    ['墨迹文档所属交付', exam.multiSlot, verifyMultiSlot, m => {
      for (const row of [m.student.questionFacts[6], m.teacher.paper.questions[6]]) {
        row.ink.documentUrl = row.ink.documentUrl.replace(/nodeId=[^&]+/, 'nodeId=wrong');
      }
    }],
    ['旧版语料摘要', provenance, verifyProvenance, p => { p.inputs[0].sha256 = '0'.repeat(64); }],
    ['生成器摘要', provenance, verifyProvenance, p => { p.generator[1].sha256 = 'f'.repeat(64); }],
    ['两班样本齐全', snapshot, verifyAccounts, s => { s.classes.length = 0; }],
    ['同名跨班', snapshot, verifyAccounts, s => { s.classes[1].student.id = s.classes[0].student.id; }],
    ['个人双侧会话', snapshot, verifyAccounts, s => { s.personal.pair.teacher.id = s.personal.student.id; }],
    ['开卷主体', snapshot, verifyAccounts, s => { s.personal.bootstrap.principalId = s.personal.teacher.id; }],
    ['课程作答归属', snapshot, verifyAccounts, s => { s.classes[0].attempt.studentId = s.classes[1].student.id; }],
    ['笔迹归属', snapshot, verifyAccounts, s => { s.ink.questionId = '练习四-5'; }],
    ['题干圈画', snapshot, verifyAccounts, s => { s.ink.annotation.draft.strokes = s.ink.student.strokes; }],
    ['课程笔迹点序', snapshot, verifyAccounts, s => { s.ink.teacher.strokes[0].points.reverse(); }],
    ['旧卷样本清单', exam, verifyScenes, e => { delete e.answered; }],
    ['原题与题序', exam, verifyScenes, e => { e.answered.student.questionFacts[0].questionId = 'px-2'; }],
    ['题目版本归属', exam, verifyScenes, e => { e.sealed.student.questionFacts[1].questionRevisionId = 'wrong'; }],
    ['首答修改数和旧空值', exam, verifyDrafts, e => { e.unsure.student.questionFacts[1].changeCount = 0; }],
    ['排序交付原序', exam, verifyRelease, e => { e.released.teacher.paper.questions[0].answer.sequence.reverse(); }],
    ['未放榜时无排序参考答案', exam, verifyDisclosure, e => { e.sealed.student.orderingReferences = {}; }],
    ['三空原答顺序', exam.multiSlot, verifyMultiSlot, m => { m.teacher.paper.questions[4].answer.values.reverse(); }],
    ['七选五原答各槽', exam.multiSlot, verifyMultiSlot, m => { delete m.teacher.paper.questions[0].answer.pairs['slot-2']; }],
  ];
  for (const [label, original, check, corrupt] of corruptions) {
    await t.test(`反例只由对应断言拦截 · ${label}`, () => {
      const broken = structuredClone(original);
      corrupt(broken);
      assert.throws(() => check(broken), { code: 'ERR_ASSERTION', message: new RegExp(label) });
      check(original);
    });
  }
  const expected = structuredClone(first);
  const second = await captureV3Baseline();
  assert.notEqual(second.snapshot, first.snapshot, '两次运行不应共用同一结果');
  assert.deepEqual(second, expected, '两次独立采样的来源和字段应完全一致');
  const { verifyRawNormalization } = await import('./fixtures/verify-source-v3-normalization.mjs');
  await verifyRawNormalization(t, snapshot);
});
