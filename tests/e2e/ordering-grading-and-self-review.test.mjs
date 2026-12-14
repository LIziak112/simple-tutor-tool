import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { loopback, practice, upload } from './fixtures/loopback-portal.mjs';

const fullOrderingMarkdown = readFileSync('samples/qm/valid-05-固定项排序.md', 'utf8');
const singleOrderingSource = fullOrderingMarkdown.split('::::question{id=px-2')[0];
const partialOrder = { kind: 'ordering', sequence: ['it-2', 'it-4'] };

async function submitNodeScalar(student, runId, nodeId, slotId, value) {
  await student.data('/api/kernel/runs/' + runId + '/commands', 'POST', {
    kind: 'submit_delivery',
    operationId: randomUUID(),
    runId,
    nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId, payload: { kind: 'scalar', value } }],
  });
}

async function paper(admin, runId) {
  const { attempts } = await admin.data('/api/teacher/attempts');
  const { attemptId } = attempts.find((a) => a.runId === runId);
  return { attemptId, ...(await admin.data('/api/teacher/attempts/' + attemptId)) };
}

async function record(student, runId) {
  const { records } = await student.data('/api/student/records');
  return records.find((r) => r.runId === runId);
}

const boot = (student, runId) => student.data('/api/kernel/runs/' + runId + '/bootstrap');
const setSelfReview = (admin, enabled) =>
  admin.data('/api/teacher/settings/practice-feedback', 'PUT', { studentSelfReviewEnabled: enabled });

async function drive(actor, data) {
  const run = '/api/kernel/runs/' + data.runId;
  if (data.submitOne) {
    const initial = await actor.data(run + '/bootstrap');
    const node = initial.spec.nodes.find((entry) => entry.nodeId === data.nodeId);
    const slotId = node.slots[0].slotId;
    const value = data.submitOne === 'order' ? JSON.stringify(partialOrder) : 'B';
    await actor.data(run + '/commands', 'POST', {
      kind: 'submit_delivery',
      operationId: randomUUID(),
      runId: data.runId,
      nodeId: data.nodeId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId, payload: { kind: 'scalar', value } }],
    });
    if (data.path.startsWith('/s/attempts/')) {
      const submitted = await actor.data('/api/student/wrong-practice/' + data.runId + '/submit', 'POST', {});
      if ('expectScoreAuto' in data) assert.equal(submitted.scoreAuto, data.expectScoreAuto);
      return;
    }
    const hostSubmit = '/api/student' + data.path.slice(2) + '/submit';
    await actor.data(hostSubmit, 'POST', { runId: data.runId });
    return;
  }
  if (data.teacherGrade) {
    const view = await actor.data(run + '/view');
    const nodeView = view.nodes[data.nodeId];
    const delivery = nodeView.attempts.at(-1).deliveries.at(-1);
    const slotId = delivery.entries[0].slotId;
    const target =
      nodeView.feedback?.unitVerdicts?.[0]?.target ?? {
        scope: 'slot',
        deliveryId: delivery.factId,
        slotId,
        unitId: 'teacher_manual',
      };
    await actor.data(run + '/commands', 'POST', {
      kind: 'record_verdict',
      action: 'assert',
      operationId: randomUUID(),
      runId: data.runId,
      target,
      lane: 'manual',
      expectedRevision: 'append_only',
      outcome: data.outcome,
      score: data.outcome === 'correct' ? 1 : 0,
    });
    return;
  }
  if (data.selfGrade) {
    const view = await actor.data(run + '/view');
    const delivery = view.nodes[data.nodeId].attempts.at(-1).deliveries.at(-1);
    const slotId = delivery.entries[0].slotId;
    await actor.data(run + '/commands', 'POST', {
      kind: 'record_verdict',
      action: 'assert',
      operationId: randomUUID(),
      runId: data.runId,
      target: { scope: 'slot', deliveryId: delivery.factId, slotId, unitId: 'auto_' + slotId },
      lane: 'self',
      expectedRevision: 0,
      outcome: data.outcome,
    });
    return;
  }
  if (data.readCourseMark) {
    const refreshed = await boot(actor, data.runId);
    assert.equal(refreshed.orderingReferences, undefined);
    const view = await actor.data(run + '/view');
    assert.equal(view.nodes[data.nodeId].feedback?.verdictFields?.outcome, 'incorrect');
    return;
  }
  if (data.readSelfGrade) {
    const refreshed = await boot(actor, data.runId);
    assert.equal(refreshed.historicalReview?.[data.nodeId]?.selfReview?.verdict, 'wrong');
  }
}

async function assign(admin, student, unitId, extra = {}) {
  const {
    assignments: [assignment],
  } = await admin.data('/api/teacher/assignments', 'POST', {
    operationId: randomUUID(),
    unitIds: [unitId],
    studentIds: [student.id],
    unitGrouping: 'merged',
    allowPerQuestionFeedback: true,
    allowRedo: true,
    answerRelease: 'on_submit',
    ...extra,
  });
  return assignment;
}

test('assignment ordering freezes self-review policy, CAS drafts, after-due release, and zero-movable items', async (t) => {
  const app = await loopback(t);

  {
    const student = await app.student(app.admin);
    const allFixedSource = singleOrderingSource.replace(/:::item\{id=(it-[1345])\}/g, ':::item{id=$1 fixed=true}');
    const { unitId } = await upload(app.admin, allFixedSource);
    const assignment = await assign(app.admin, student, unitId);
    const { runId } = await student.data('/api/student/assignments/' + assignment.id + '/attempt', 'POST', {});
    const initialBoot = await boot(student, runId);
    const {
      nodeId,
      slots: [{ slotId, itemRef }],
    } = initialBoot.spec.nodes[0];
    const publicPayload = initialBoot.publicItems.find((item) => item.itemId === itemRef.itemId).publicPayload;
    assert.equal(publicPayload.sortableCount, 0);
    const sequence = ['it-2', 'it-4', 'it-5', 'it-1', 'it-3'];
    await submitNodeScalar(student, runId, nodeId, slotId, JSON.stringify({ kind: 'ordering', sequence }));
    await student.data('/api/student/assignments/' + assignment.id + '/submit', 'POST', { runId });
    const view = await student.data('/api/kernel/runs/' + runId + '/view');
    const submission = view.nodes[nodeId].attempts.at(-1).deliveries.at(-1).entries[0];
    const detail = await paper(app.admin, runId);
    assert.deepEqual(JSON.parse(submission.payload.value), { kind: 'ordering', sequence });
    assert.deepEqual(detail.questions[0].answer, { kind: 'ordering', sequence });
  }

  {
    const { unitId } = await upload(app.admin, fullOrderingMarkdown);
    const cases = [
      { question: 0, sequence: ['it-2', 'it-4', 'it-5', 'it-1', 'it-3'], outcome: 'correct' },
      { question: 1, sequence: ['it-3', 'it-2', 'it-1', 'it-5'], outcome: 'incorrect' },
      { question: 0, sequence: ['it-2', 'it-4'], outcome: 'incorrect' },
    ];

    const seededBeforeRestart = new Map();
    for (const enabled of [false, true]) {
      const student = await app.student(app.admin);
      const assignment = await assign(app.admin, student, unitId);
      await setSelfReview(app.admin, enabled);
      const { runId } = await student.data('/api/student/assignments/' + assignment.id + '/attempt', 'POST', {});
      await setSelfReview(app.admin, !enabled);
      seededBeforeRestart.set(enabled, { student, assignment, runId });
    }
    await app.restart();

    for (const enabled of [false, true]) {
      for (const [index, c] of cases.entries()) {
        const delayed = enabled && index === 2;
        let student;
        let assignment;
        let runId;
        if (index === 0) {
          ({ student, assignment, runId } = seededBeforeRestart.get(enabled));
          await setSelfReview(app.admin, !enabled);
        } else {
          student = await app.student(app.admin);
          assignment = await assign(app.admin, student, unitId, {
            allowPerQuestionFeedback: !delayed,
            answerRelease: delayed ? 'after_due' : 'on_submit',
            ...(delayed ? { dueAt: new Date(Date.now() + 120_000).toISOString() } : {}),
          });
          await setSelfReview(app.admin, enabled);
          ({ runId } = await student.data('/api/student/assignments/' + assignment.id + '/attempt', 'POST', {}));
          await setSelfReview(app.admin, !enabled);
        }

        const run = '/api/kernel/runs/' + runId;
        const initialBoot = await student.data(run + '/bootstrap');
        const {
          nodeId,
          slots: [{ slotId }],
        } = initialBoot.spec.nodes[c.question];
        const item = initialBoot.publicItems.find(
          (entry) => entry.itemId === initialBoot.spec.nodes[c.question].slots[0].itemRef.itemId,
        );
        assert.ok(item);
        assert.equal(item.publicPayload.orderingItems.length, c.question === 0 ? 6 : 5);
        assert.equal(item.publicPayload.sortableCount, c.question === 0 ? 4 : 3);
        assert.ok(item.publicPayload.orderingItems.every((candidate) => !Object.hasOwn(candidate, 'distractor')));
        assert.ok(!Object.hasOwn(item.publicPayload, 'answers'));
        assert.equal(item.publicPayload.gradingPolicy, enabled ? 'reference_self' : 'manual_only');
        assert.equal(initialBoot.orderingReferences, undefined);

        const expected = { kind: 'ordering', sequence: c.sequence };
        const draftPath = `${run}/answer-drafts/${nodeId}/${slotId}`;
        const scalar = JSON.stringify(expected);
        assert.deepEqual(
          await student.data(draftPath, 'PUT', { expectedRevision: 0, value: scalar }),
          { revision: 1, value: scalar },
        );
        assert.deepEqual(await student.data(draftPath), { revision: 1, value: scalar });
        await submitNodeScalar(student, runId, nodeId, slotId, scalar);

        const otherNode = initialBoot.spec.nodes[1 - c.question];
        const otherScalar =
          index === 2
            ? ''
            : JSON.stringify({ kind: 'ordering', sequence: c.question === 0 ? ['it-3', 'it-1'] : ['it-2', 'it-1'] });
        await submitNodeScalar(student, runId, otherNode.nodeId, otherNode.slots[0].slotId, otherScalar);
        await student.data('/api/student/assignments/' + assignment.id + '/submit', 'POST', { runId });

        const view = await student.data(run + '/view');
        const node = view.nodes[nodeId];
        assert.equal(node.feedback?.verdictFields?.outcome, undefined, 'the frozen rubric is pending teacher review');
        const delivery = node.attempts.at(-1).deliveries.at(-1);
        assert.deepEqual(JSON.parse(delivery.entries[0].payload.value), expected);
        const attemptPaper = await paper(app.admin, runId);
        const readQuestion = async () =>
          (await app.admin.data('/api/teacher/attempts/' + attemptPaper.attemptId)).questions.find(
            (question) => question.questionId === nodeId,
          );
        const row = attemptPaper.questions.find((question) => question.questionId === nodeId);
        assert.deepEqual(row.answer, expected);
        if (index === 2) {
          assert.equal(attemptPaper.questions.find((question) => question.questionId !== nodeId).answer, null);
        }
        assert.equal(row.autoCorrect, null);
        assert.equal(row.finalCorrect, null);
        assert.equal(row.gradingPolicy, enabled ? 'reference_self' : 'manual_only');
        const expectedAnsweredPending = index === 2 ? 1 : 2;
        assert.deepEqual(
          [attemptPaper.pendingCount, attemptPaper.selfReviewPendingCount],
          enabled ? [0, expectedAnsweredPending] : [expectedAnsweredPending, 0],
        );

        if (delayed) {
          const sealed = await student.data(run + '/bootstrap');
          assert.equal(sealed.historicalReview, undefined);
          assert.equal(sealed.orderingReferences, undefined);
          await app.tick(180);
        }

        const released = await student.data(run + '/bootstrap');
        const studentRow = await record(student, runId);
        assert.equal(studentRow?.score, null);
        assert.deepEqual(
          [
            studentRow?.resultCounts?.pendingCount,
            studentRow?.resultCounts?.pendingSelfReviewCount,
            studentRow?.resultCounts?.unansweredCount,
          ],
          enabled ? [0, expectedAnsweredPending, index === 2 ? 1 : 0] : [expectedAnsweredPending, 0, index === 2 ? 1 : 0],
        );
        assert.equal(released.historicalReview?.[nodeId]?.selfReviewAllowed ?? false, enabled);
        const reference = released.orderingReferences?.[nodeId];
        if (enabled) {
          const expectedReference =
            c.question === 0 ? ['it-2', 'it-4', 'it-5', 'it-1', 'it-3'] : ['it-3', 'it-2', 'it-1', 'it-4'];
          assert.deepEqual(reference, { kind: 'ordering', sequence: expectedReference });
          await student.data(run + '/commands', 'POST', {
            kind: 'record_verdict',
            action: 'assert',
            operationId: randomUUID(),
            runId,
            target: { scope: 'slot', deliveryId: delivery.factId, slotId, unitId: 'auto_' + slotId },
            lane: 'self',
            expectedRevision: 0,
            outcome: c.outcome,
          });
          const self = await readQuestion();
          assert.deepEqual(
            [self.selfReview?.verdict, self.selfReview?.revision, self.finalCorrect],
            [c.outcome === 'correct' ? 'correct' : 'wrong', 1, null],
          );
          assert.equal((await app.admin.data('/api/teacher/attempts/' + attemptPaper.attemptId)).selfReviewPendingCount, expectedAnsweredPending - 1);
          continue;
        }

        assert.equal(reference, undefined);
        const disallowed = await student.raw(run + '/commands', 'POST', {
          kind: 'record_verdict',
          action: 'assert',
          operationId: randomUUID(),
          runId,
          target: { scope: 'slot', deliveryId: delivery.factId, slotId, unitId: 'auto_' + slotId },
          lane: 'self',
          expectedRevision: 0,
          outcome: c.outcome,
        });
        assert.equal(disallowed.status, 409);
        assert.equal((await disallowed.json()).error, 'SELF_REVIEW_NOT_ALLOWED');
        const teacherNode = (await app.admin.data(run + '/view')).nodes[nodeId];
        const target =
          teacherNode.feedback?.unitVerdicts?.[0]?.target ?? {
            scope: 'slot',
            deliveryId: delivery.factId,
            slotId,
            unitId: 'teacher_manual',
          };
        await app.admin.data(run + '/commands', 'POST', {
          kind: 'record_verdict',
          action: 'assert',
          operationId: randomUUID(),
          runId,
          target,
          lane: 'manual',
          expectedRevision: 'append_only',
          outcome: c.outcome,
          score: c.outcome === 'correct' ? 1 : 0,
        });
        const teacher = await readQuestion();
        assert.deepEqual(teacher.answer, expected);
        assert.equal(teacher.finalCorrect, c.outcome === 'correct');
        const feedback = (await student.data(run + '/view')).nodes[nodeId].feedback;
        assert.equal(feedback?.verdictFields?.outcome, c.outcome);
      }
    }
  }
});

test('course ordering freezes grading policy across teacher manual mark and student redo self-review', async (t) => {
  const app = await loopback(t);
  const { admin } = app;
  const student = await app.student(admin);
  const { unitId } = await upload(admin, singleOrderingSource);
  const course = await admin.data('/api/teacher/courses', 'POST', { name: '合成排序讲练' });
  const route = '/api/teacher/courses/' + course.id;
  await admin.data(route + '/members', 'POST', { studentIds: [student.id] });
  await admin.data(route + '/items', 'POST', { items: [{ kind: 'unit', refId: unitId }], visible: true });
  const suffix = '/courses/' + course.id + '/units/' + unitId;
  const courseApi = '/api/student' + suffix;

  await setSelfReview(admin, false);
  const { runId } = await student.data(courseApi + '/attempt', 'POST', {});
  await setSelfReview(admin, true);
  const initial = await boot(student, runId);
  const {
    nodeId,
    slots: [{ itemRef }],
  } = initial.spec.nodes[0];
  assert.equal(initial.publicItems.find((i) => i.itemId === itemRef.itemId).publicPayload.gradingPolicy, 'manual_only');
  assert.equal(initial.orderingReferences, undefined);

  const args = { runId, nodeId, path: '/s' + suffix };
  await drive(student, { ...args, submitOne: 'order' });
  const draft = await boot(student, runId);
  assert.equal(draft.orderingReferences, undefined);
  const result = await paper(admin, runId);
  assert.deepEqual([result.pendingCount, result.selfReviewPendingCount], [1, 0]);
  assert.equal(result.questions[0].gradingPolicy, 'manual_only');
  assert.deepEqual(result.questions[0].answer, partialOrder);
  assert.equal(result.questions[0].finalCorrect, null);
  const pending = await record(student, runId);
  assert.deepEqual([pending.resultCounts.pendingCount, pending.resultCounts.pendingSelfReviewCount, pending.score], [1, 0, null]);
  assert.equal((await student.data('/api/kernel/runs/' + runId + '/view')).nodes[nodeId].feedback?.assets?.answer, undefined);

  await drive(admin, { ...args, teacherGrade: true, attemptId: result.attemptId, outcome: 'incorrect' });
  const teacher = await paper(admin, runId);
  assert.deepEqual([teacher.questions[0].finalCorrect, teacher.pendingCount, teacher.selfReviewPendingCount], [false, 0, 0]);
  const graded = await record(student, runId);
  assert.deepEqual([graded.status, graded.score, graded.submittedAt], ['graded', 0, pending.submittedAt]);
  const marked = await student.data('/api/kernel/runs/' + runId + '/view');
  assert.equal(marked.nodes[nodeId].feedback?.verdictFields?.outcome, 'incorrect');
  assert.deepEqual(marked.nodes[nodeId].feedback?.assets?.answer, {
    kind: 'ordering',
    sequence: ['it-2', 'it-4', 'it-5', 'it-1', 'it-3'],
  });
  await drive(student, { ...args, readCourseMark: true });

  await setSelfReview(admin, true);
  const redo = await student.data(courseApi + '/redo', 'POST', { runId });
  await setSelfReview(admin, false);
  assert.notEqual(redo.runId, runId);
  assert.equal(redo.attemptNo, 2);
  assert.equal((await paper(admin, runId)).questions[0].finalCorrect, false);
  const redoBoot = await boot(student, redo.runId);
  assert.equal(redoBoot.publicItems.find((i) => i.itemId === itemRef.itemId).publicPayload.gradingPolicy, 'reference_self');
  const redoArgs = { runId: redo.runId, nodeId, path: '/s' + suffix };
  await drive(student, { ...redoArgs, submitOne: 'order' });
  const redoReleased = await boot(student, redo.runId);
  assert.deepEqual(redoReleased.orderingReferences?.[nodeId], {
    kind: 'ordering',
    sequence: ['it-2', 'it-4', 'it-5', 'it-1', 'it-3'],
  });
  assert.equal(redoReleased.historicalReview?.[nodeId]?.selfReviewAllowed, true);
  const redoPending = await record(student, redo.runId);
  assert.deepEqual([redoPending.resultCounts.pendingCount, redoPending.resultCounts.pendingSelfReviewCount, redoPending.score], [0, 1, null]);
  await drive(student, { ...redoArgs, selfGrade: true, outcome: 'incorrect' });

  await app.restart();
  const persistedFirst = await paper(admin, runId);
  assert.deepEqual([persistedFirst.questions[0].finalCorrect, persistedFirst.pendingCount, persistedFirst.selfReviewPendingCount], [false, 0, 0]);
  const persistedGraded = await record(student, runId);
  assert.deepEqual([persistedGraded.status, persistedGraded.score, persistedGraded.submittedAt], ['graded', 0, pending.submittedAt]);
  await drive(student, { ...args, readCourseMark: true });
  assert.equal((await paper(admin, redo.runId)).questions[0].selfReview?.verdict, 'wrong');
  await drive(student, { ...redoArgs, readSelfGrade: true });
});

test('wrong practice preserves ordering null scoreAuto, self-review, and choice auto-grading across restart', async (t) => {
  const app = await loopback(t);
  const { admin } = app;
  const { unitId: orderUnitId } = await upload(admin, singleOrderingSource);
  const { unitId: choiceUnitId } = await upload(admin, practice('合成重练单选', '自动判分题'));
  const combos = [
    ['order', false],
    ['order', true],
    ['choice', true],
  ];
  const sessions = [];

  for (const [kind, enabled] of combos) {
    const student = await app.student(admin);
    const unitId = kind === 'order' ? orderUnitId : choiceUnitId;
    await setSelfReview(admin, false);
    const seedAssignment = await assign(admin, student, unitId);
    const seed = await student.data('/api/student/assignments/' + seedAssignment.id + '/attempt', 'POST', {});
    const initial = await boot(student, seed.runId);
    await drive(student, {
      runId: seed.runId,
      nodeId: initial.spec.nodes[0].nodeId,
      path: '/s/assignments/' + seedAssignment.id,
      submitOne: kind,
    });
    if (kind === 'order') {
      const original = await paper(admin, seed.runId);
      await drive(admin, {
        runId: seed.runId,
        nodeId: initial.spec.nodes[0].nodeId,
        teacherGrade: true,
        attemptId: original.attemptId,
        outcome: 'incorrect',
      });
    }
    const {
      questions: [wrong],
    } = await student.data('/api/student/wrong-questions');
    assert.ok(wrong);
    await setSelfReview(admin, enabled);
    const replay = await student.data('/api/student/wrong-practice', 'POST', {
      questionIds: [wrong.questionId],
      operationId: randomUUID(),
    });
    await setSelfReview(admin, !enabled);
    const {
      spec: {
        nodes: [{ nodeId }],
      },
    } = await boot(student, replay.runId);
    const args = { runId: replay.runId, nodeId, path: '/s/attempts/' + replay.attemptId };
    const expected = kind === 'choice' ? 0 : null;
    await drive(student, { ...args, submitOne: kind, expectScoreAuto: expected });
    const submitted = await student.data('/api/student/wrong-practice/' + replay.runId);
    assert.deepEqual([submitted.scoreAuto, submitted.status], [expected, kind === 'choice' ? 'graded' : 'submitted']);
    const view = await student.data('/api/kernel/runs/' + replay.runId + '/view');
    assert.ok(view.summary);
    const row = (await paper(admin, replay.runId)).questions[0];
    assert.equal(row.autoCorrect, kind === 'choice' ? false : null);
    if (kind === 'order' && enabled) {
      await drive(student, { ...args, selfGrade: true, outcome: 'incorrect' });
    }
    sessions.push({ kind, enabled, student, replay, args, expected });
  }

  await app.restart();

  for (const { kind, enabled, student, replay, args, expected } of sessions) {
    const persisted = await student.data('/api/student/wrong-practice/' + replay.runId);
    assert.deepEqual([persisted.scoreAuto, persisted.status], [expected, kind === 'choice' ? 'graded' : 'submitted']);
    const reread = (await paper(admin, replay.runId)).questions[0];
    assert.deepEqual(
      [reread.autoCorrect, reread.finalCorrect, reread.selfReview?.verdict ?? null],
      kind === 'choice' ? [false, false, null] : [null, null, enabled ? 'wrong' : null],
    );
    if (kind === 'order' && enabled) await drive(student, { ...args, readSelfGrade: true });
  }
});
