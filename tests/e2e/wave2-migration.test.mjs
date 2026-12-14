import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { serializeKernelInkDoc } from '@tutor/contract';
import { createV3TestServer } from '../harness/in-process-v3-server.mjs';
import {
  WAVE2_LEARNER_ID as learnerId,
  WAVE2_LOGIN_TOKEN as loginToken,
  WAVE2_PASSWORD as password,
  prepareMigratedWorkspace,
  seedWave2LegacySource,
  wave2At as at,
  wave2CourseId as courseId,
  wave2PaperId as paperId,
} from '../harness/legacy-migration-fixture.mjs';

async function fixture(t, onlyPapers) {
  let currentIso = at('10:20');
  const tick = (date) => {
    currentIso = date;
  };
  const ws = await prepareMigratedWorkspace({
    prefix: 'ownclass-wave2-',
    templateKey: 'wave2-default',
    useGolden: onlyPapers == null,
    inProcess: true,
    seedSource: (src) => seedWave2LegacySource(src, onlyPapers?.map(paperId)),
  });
  const srv = createV3TestServer({
    initialDataDir: ws.target,
    clock: { nowIso: () => currentIso, monotonicMs: () => Date.parse(currentIso) },
    accounts: [
      { role: 'student', portal: 'student', loginPath: '/api/public/s/' + encodeURIComponent(loginToken) },
      { role: 'teacher', portal: 'teacher', loginPath: '/api/public/teacher/login', body: { loginName: 'wave2_teacher', password } },
    ],
  });
  t.after(async () => {
    try {
      await srv.stop();
    } finally {
      ws.cleanup();
    }
  });
  await srv.restart();

  const { http, student, teacher, restart } = srv;
  const records = async () => (await student('/api/student/records')).records;
  const record = async (n) => (await records()).find((r) => r.assignmentId === paperId(n));
  const detail = (row) => teacher(`/api/teacher/attempts/${row.attemptId}`);
  const boot = async (runId) => student(`/api/kernel/runs/${runId}/bootstrap`);
  const view = (runId) => student(`/api/kernel/runs/${runId}/view`);
  const verdict = async (role, runId, projected, value, options = {}) => {
    const delivery = projected.attempts.flatMap((a) => a.deliveries).at(-1);
    const { slotId } = delivery.entries[0];
    return http(role, `/api/kernel/runs/${runId}/commands`, {
      kind: 'record_verdict', action: 'assert', lane: 'manual', expectedRevision: 'append_only',
      runId, operationId: randomUUID(), target: { scope: 'slot', deliveryId: delivery.factId, slotId, unitId: `auto_${slotId}` },
      outcome: value, ...options.details,
    }, { status: options.status ?? 200 });
  };
  const assignment = (n) => student(`/api/student/assignments/${paperId(n)}/session`);
  const open = (n, options) => student(`/api/student/assignments/${paperId(n)}/attempt`, options);
  const submit = (n, runId) => student(`/api/student/assignments/${paperId(n)}/submit`, { runId });
  const delivery = (runId, node, data = 'A', options) => student(`/api/kernel/runs/${runId}/commands`, {
    kind: 'submit_delivery', operationId: randomUUID(), runId, nodeId: node.nodeId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: node.slots[0].slotId, payload: { kind: 'scalar', value: data } }],
  }, options);

  return {
    tick, restart, repeat: ws.repeat, report: ws.report, migrationExit: ws.result.status,
    http, student, teacher, records, record, detail, view, boot, assignment, open, submit, delivery, verdict,
  };
}

function nodesByQuestion(boot) {
  return Object.fromEntries(boot.spec.nodes.flatMap((node) => {
    const ref = node.slots.find((slot) => slot.itemRef)?.itemRef;
    const item = boot.publicItems.find((candidate) => ref && candidate.itemId === ref.itemId && candidate.version === ref.version);
    return item?.publicPayload?.id ? [[item.publicPayload.id, { node, item }]] : [];
  }));
}

test('#204 restored deadline, unlimited and native timed control', async (t) => {
  const f = await fixture(t);
  const old = (await f.assignment(8)).attempt;
  const unlimited = (await f.assignment(9)).attempt;
  assert.deepEqual([old.view.effectiveDeadline, old.view.deadlinePassed], [at('10:05'), true]);
  assert.deepEqual([unlimited.view.effectiveDeadline ?? null, unlimited.view.deadlinePassed], [null, false]);
  const next = await f.open(2, { redo: true, timeLimitMinutes: 5 });
  assert.equal(next.view.effectiveDeadline, at('10:25'));
  const timedNode = nodesByQuestion(await f.boot(old.runId)).stable.node;
  const canDeliver = async () => (await f.assignment(8)).attempt.view.nodes[timedNode.nodeId].allowedCommands.includes('submit_delivery');
  const draftUrl = `/api/kernel/runs/${old.runId}/answer-drafts/${timedNode.nodeId}/${timedNode.slots[0].slotId}`;
  f.tick(at('10:04'));
  assert.equal((await f.assignment(8)).attempt.view.deadlinePassed, false);
  assert.equal(await canDeliver(), true);
  assert.deepEqual(await f.student(draftUrl), { revision: 1, value: JSON.stringify({ kind: 'choice', index: 0 }) });
  assert.deepEqual(await f.student(draftUrl, { expectedRevision: 1, value: JSON.stringify({ kind: 'choice', index: 1 }) }, { method: 'PUT' }), { revision: 2, value: JSON.stringify({ kind: 'choice', index: 1 }) });
  f.tick(at('10:05'));
  assert.equal((await f.assignment(8)).attempt.view.deadlinePassed, true);
  assert.equal(await canDeliver(), true);
  await f.student(draftUrl, { expectedRevision: 2, value: 'A' }, { method: 'PUT', status: 409 });
  await f.delivery(old.runId, timedNode, 'A', { status: 409 });
  f.tick(at('10:14'));
  assert.equal(await canDeliver(), true);
  await f.delivery(old.runId, timedNode, 'B');
  f.tick(at('10:15'));
  assert.equal(await canDeliver(), false);
  await f.delivery(old.runId, timedNode, 'B', { status: 400 });
  await f.submit(8, old.runId);
  await f.delivery(old.runId, timedNode, 'B', { status: 409 });
  await f.restart();
  assert.equal((await f.assignment(8)).attempt.view.effectiveDeadline, at('10:05'));
  await f.restart(await f.repeat());
  const untouched = (await f.assignment(8)).attempt;
  assert.equal(untouched.view.effectiveDeadline, at('10:05'));
  const untouchedNode = nodesByQuestion(await f.boot(untouched.runId)).stable.node;
  const untouchedView = untouched.view.nodes[untouchedNode.nodeId];
  assert.equal(untouchedView.completed, false);
  assert.equal(untouchedView.allowedCommands.includes('submit_delivery'), false);
  await f.delivery(untouched.runId, untouchedNode, 'A', { status: 400 });
  assert.equal((await f.view(untouched.runId)).nodes[untouchedNode.nodeId].attempts?.length ?? 0, 0);
});

test('#224 migrated native course order, ties, archives and membership', async (t) => {
  const f = await fixture(t);
  const visible = async () => (await f.student('/api/student/courses')).courses.map((c) => c.name);
  const expected = ['第一门', '第二门', 'Alpha', 'Zeta'];
  assert.deepEqual(await visible(), expected);
  const first = await f.teacher(`/api/teacher/courses/${courseId(1)}`);
  assert.deepEqual(first.items.map((item) => [item.title, item.order]), [['Unit 2', 0], ['Unit 1', 1]]);
  const visibleItems = (await f.student(`/api/student/courses/${courseId(1)}`)).items;
  assert.deepEqual(visibleItems.map((item) => item.order), [0, 1]);
  const checkTeacher = async () => {
    const { courses } = await f.teacher('/api/teacher/courses');
    assert.deepEqual(courses.filter((c) => c.memberIds.includes(learnerId)).map((c) => c.name), await visible());
    assert.equal(courses.find((c) => c.name === '第一门').order, 1);
  };
  await checkTeacher();
  const second = await f.teacher('/api/teacher/courses', { title: 'Native Second', order: 9 }, { status: 201 });
  const native = await f.teacher('/api/teacher/courses', { title: 'Native First', order: 8 }, { status: 201 });
  for (const c of [second, native]) {
    await f.teacher(`/api/teacher/courses/${c.id}/members`, { studentIds: [learnerId] });
  }
  assert.deepEqual(await visible(), [...expected, 'Native First', 'Native Second']);
  await f.teacher(`/api/teacher/courses/${second.id}`, { order: 7 }, { method: 'PATCH' });
  await f.teacher(`/api/teacher/courses/${second.id}`, { order: -1 }, { method: 'PATCH', status: 400 });
  await f.restart();
  assert.deepEqual(await visible(), [...expected, 'Native Second', 'Native First']);
  await checkTeacher();
});

test('#200 saved/turned in/blank and a whole submitted paper', async (t) => {
  const f = await fixture(t);
  const wrong = (await f.records()).find((r) => r.sourceType === 'wrong');
  assert.ok(wrong);
  const getDraftUrl = async (runId) => {
    const { node } = nodesByQuestion(await f.boot(runId)).draft_only;
    return `/api/kernel/runs/${runId}/answer-drafts/${node.nodeId}/${node.slots[0].slotId}`;
  };
  async function compare(runId, expectedDraft) {
    const nodes = nodesByQuestion(await f.boot(runId));
    const view = await f.view(runId);
    const states = ['draft_only', 'submitted_only', 'blank_only'].map((id) => view.nodes[nodes[id].node.nodeId]);
    assert.deepEqual(states.map((n) => [n.attempts?.flatMap((a) => a.deliveries).length ?? 0, n.completed]), [[0, false], [1, true], [0, false]]);
    assert.equal(states[0].feedback?.verdictFields?.outcome, undefined);
    assert.equal(states[1].feedback?.verdictFields?.outcome, 'correct');
    assert.deepEqual(await f.student(await getDraftUrl(runId)), expectedDraft);
    const whole = await f.record(2);
    const wholeNode = nodesByQuestion(await f.boot(whole.runId)).stable.node;
    assert.equal(whole.score, 100);
    assert.equal((await f.view(whole.runId)).nodes[wholeNode.nodeId].attempts.flatMap((a) => a.deliveries).length, 1);
  }
  await compare(wrong.runId, { revision: 4, value: JSON.stringify({ kind: 'choice', index: 0 }) });
  const draftUrl = await getDraftUrl(wrong.runId);
  await f.teacher(draftUrl, undefined, { status: 403 });
  assert.deepEqual(await f.student(draftUrl, { expectedRevision: 4, value: 'B' }, { method: 'PUT' }), { revision: 5, value: 'B' });
  assert.deepEqual(await f.student(draftUrl, { expectedRevision: 4, value: 'A' }, { method: 'PUT', status: 409 }), { revision: 5, value: 'B' });
  await f.restart();
  await compare(wrong.runId, { revision: 5, value: 'B' });
  await f.restart(await f.repeat());
  const replayed = (await f.records()).find((r) => r.sourceType === 'wrong');
  await compare(replayed.runId, { revision: 4, value: JSON.stringify({ kind: 'choice', index: 0 }) });
  await f.restart();
  await compare(wrong.runId, { revision: 5, value: 'B' });
});

test('#202 same ID retains original frozen version and score; current version stays current', async (t) => {
  const f = await fixture(t);
  const changed = await f.record(1);
  const control = await f.record(2);
  const original = (await f.detail(changed)).questions[0];
  assert.deepEqual([original.publicQuestion.stemMd, original.publicQuestion.options, changed.score, control.score],
    ['一加一', ['二', '三'], 100, 100]);
  assert.equal(original.answer.index, 0);
  assert.equal(original.autoCorrect, true);
  const unchanged = (await f.detail(control)).questions[0];
  assert.deepEqual([unchanged.publicQuestion.stemMd, unchanged.answer.index, unchanged.autoCorrect], ['没改题', 0, true]);
  const studentOld = nodesByQuestion(await f.boot(changed.runId)).same_id;
  assert.equal(studentOld.item.publicPayload.stemMd, '一加一');
  const next = await f.open(1, { redo: true });
  const current = nodesByQuestion(await f.boot(next.runId)).same_id;
  assert.equal(current.item.publicPayload.stemMd, '一加二');
  assert.notEqual(current.item.itemId, studentOld.item.itemId);
  await f.delivery(next.runId, current.node, 'B');
  assert.equal((await f.submit(1, next.runId)).view.summary.numerator, 1);
  for (const n of [5, 6]) {
    assert.ok(f.report.needsReview.some((e) => e.attemptId === paperId(n) && e.responseId), `missing/invalid snapshot must be reconciled for ${paperId(n)}`);
    assert.equal((await f.record(n))?.score ?? null, null);
  }
});

test('#203 retired identities, inserted/reordered replacements, collision and repeat', async (t) => {
  const f = await fixture(t);
  for (const [n, ids] of [[3, ['retired_only']], [4, ['retired_only', 'stable']]]) {
    const row = await f.record(n);
    const boot = await f.boot(row.runId);
    assert.deepEqual(Object.keys(nodesByQuestion(boot)), ids);
    assert.equal(row.score, 100);
    const detail = await f.detail(row);
    assert.equal(detail.questions[0].publicQuestion.stemMd, '退役原题');
    assert.equal(detail.questions[0].answer.index, 0);
    const next = await f.open(n, { redo: true });
    const nodes = nodesByQuestion(await f.boot(next.runId));
    assert.ok(nodes.new_only);
    assert.equal((await f.view(next.runId)).nodes[nodes.new_only.node.nodeId].attempts?.length ?? 0, 0);
  }
  assert.equal(f.report.status, 'NEEDS_REVIEW');
  assert.ok(f.report.needsReview.some((e) => e.attemptId === paperId(7) && /colliding normalized/.test(e.reason)), 'collision has an explicit reconciliation entry');
  assert.equal((await f.record(7))?.score ?? null, null);
  await f.restart(await f.repeat());
  assert.equal((await f.record(3)).score, 100);
  const r = await f.record(3);
  assert.equal(Object.values((await f.view(r.runId)).nodes)[0].attempts.flatMap((a) => a.deliveries).length, 1);
});

test('#225 and #205 manual-only written replies remain pending with no historical automatic grade', async (t) => {
  const f = await fixture(t);
  const row = await f.record(10);
  const detail = await f.detail(row);
  assert.deepEqual([row.status, row.score, detail.status, detail.pendingCount], ['submitted', null, 'submitted', 2]);
  assert.deepEqual(detail.questions.map((q) => [q.answer.finalAnswer, q.autoCorrect, q.finalCorrect, q.teacherMark]), [
    ['4', null, null, null], ['5', null, null, null],
  ]);
  assert.deepEqual(row.resultCounts, { correctCount: 0, totalCount: 2, pendingCount: 2, pendingSelfReviewCount: 0, wrongCount: 0, unansweredCount: 0 });
  const boot = await f.boot(row.runId);
  const first = boot.initialView.nodes[nodesByQuestion(boot).m1.node.nodeId];
  await f.verdict('student', row.runId, first, 'correct', { status: 409 });
  assert.equal((await f.detail(row)).pendingCount, 2);
  await f.verdict('teacher', row.runId, first, 'correct');
  const partial = await f.detail(row);
  assert.deepEqual([partial.correctCount, partial.pendingCount, partial.scoreFinal], [1, 1, null]);
  assert.deepEqual(partial.questions.map((q) => [q.autoCorrect, q.finalCorrect, q.teacherMark]), [
    [null, true, 'correct'], [null, null, null],
  ]);
  assert.equal((await f.record(10)).score, null);
  assert.equal((await f.record(2)).score, 100);
  const next = await f.open(10, { redo: true });
  const fresh = nodesByQuestion(await f.boot(next.runId));
  await f.delivery(next.runId, fresh.m1.node, '4');
  await f.delivery(next.runId, fresh.m2.node, '5');
  assert.equal((await f.submit(10, next.runId)).view.summary.numerator, 1);
});

test('#205 preserves self, teacher and pending self-review independently', async (t) => {
  const f = await fixture(t);
  const row = await f.record(11);
  const detail = await f.detail(row);
  assert.deepEqual([detail.correctCount, detail.pendingCount, detail.selfReviewPendingCount], [2, 0, 1]);
  assert.deepEqual(detail.questions.map((q) => [q.gradingPolicy, q.selfReview, q.finalCorrect, q.teacherMark]), [
    ['reference_self', { verdict: 'correct', at: at('10:09'), revision: 2 }, null, null],
    ['reference_self', null, null, null],
    ['manual_only', null, true, 'correct'],
  ]);
  assert.deepEqual(row.resultCounts, { correctCount: 2, totalCount: 3, pendingCount: 0, pendingSelfReviewCount: 1, wrongCount: 0, unansweredCount: 0 });
  assert.equal(row.score, null);
  const blind = await f.record(12);
  assert.equal(blind.answersReleased, false);
  assert.equal(blind.score, null);
  assert.equal(blind.resultCounts, null);
  const blindTeacher = await f.detail(blind);
  assert.deepEqual(blindTeacher.questions.map((q) => [q.selfReview?.revision ?? null, q.finalCorrect, q.teacherMark]), [[2, false, 'wrong'], [null, null, null]]);
  assert.equal(blindTeacher.selfReviewPendingCount, 1);
  const blindBoot = await f.boot(blind.runId);
  assert.doesNotMatch(JSON.stringify(blindBoot), /legacy-self|暂不公布/);
  assert.equal(blindBoot.historicalReview, undefined);
  const pendingNode = nodesByQuestion(blindBoot).s5.node;
  const pendingView = blindBoot.initialView.nodes[pendingNode.nodeId];
  const selfDetails = { lane: 'self', expectedRevision: 0, operationId: randomUUID() };
  await f.verdict('student', blind.runId, pendingView, 'correct', { status: 409, details: selfDetails });
  f.tick(at('11:01'));
  const published = await f.record(12);
  assert.equal(published.resultCounts.correctCount, 0);
  assert.equal(published.resultCounts.pendingSelfReviewCount, 1);
  const nodes = nodesByQuestion(await f.boot(blind.runId));
  assert.equal((await f.view(blind.runId)).nodes[nodes.s4.node.nodeId].feedback.verdictFields.outcome, 'incorrect');
  const publishedBoot = await f.boot(blind.runId);
  assert.equal(publishedBoot.historicalReview[nodes.s4.node.nodeId].selfReviewAllowed, false);
  assert.equal(publishedBoot.historicalReview[nodes.s5.node.nodeId].selfReviewAllowed, true);
  await f.verdict('student', blind.runId, publishedBoot.initialView.nodes[nodes.s4.node.nodeId], 'correct', { status: 409, details: selfDetails });
  await f.verdict('student', blind.runId, pendingView, 'correct', { details: selfDetails });
  await f.verdict('student', blind.runId, pendingView, 'correct', { details: selfDetails });
  const updated = await f.detail(blind);
  assert.equal(updated.questions[1].selfReview.revision, 1);
  assert.equal(updated.selfReviewPendingCount, 0);
  assert.equal(updated.correctCount, 1);
  assert.equal(updated.scoreFinal, null);
  const initial = await f.boot(row.runId);
  const priorSelf = initial.initialView.nodes[nodesByQuestion(initial).s1.node.nodeId];
  await f.verdict('teacher', row.runId, priorSelf, 'incorrect', { details: { rationale: '复核改判' } });
  const overridden = await f.detail(row);
  assert.deepEqual([overridden.questions[0].selfReview.revision, overridden.questions[0].teacherMark, overridden.correctCount], [2, 'wrong', 1]);
  assert.equal((await f.record(11)).resultCounts.correctCount, 1);
});

test('#206 and #205 restore teacher marks and rationale without leaking them before publication', async (t) => {
  const f = await fixture(t);
  const row = await f.record(13);
  const detail = await f.detail(row);
  assert.deepEqual(detail.questions.map((q) => [q.autoCorrect, q.finalCorrect, q.teacherMark, q.teacherComment]), [
    [false, true, 'correct', '暂不公布的论据'], [null, null, null, null],
  ]);
  assert.equal(row.answersReleased, false);
  assert.doesNotMatch(JSON.stringify(await f.boot(row.runId)), /暂不公布的论据/);
  const releasedReview = await f.detail(await f.record(11));
  assert.equal(releasedReview.questions.find((q) => q.teacherMark).teacherComment, '论据充分');
  const native = await f.open(13, { redo: true });
  const initial = nodesByQuestion(await f.boot(native.runId));
  await f.delivery(native.runId, initial.stable.node, 'B');
  await f.delivery(native.runId, initial.m3.node, '4');
  await f.submit(13, native.runId);
  const nativeBefore = await f.view(native.runId);
  await f.verdict('teacher', native.runId, nativeBefore.nodes[initial.stable.node.nodeId], 'correct', {
    details: { rationale: 'v3 原生评语' },
  });
  const nativeRow = (await f.records()).find((r) => r.runId === native.runId);
  assert.deepEqual((await f.detail(nativeRow)).questions.map((q) => [q.autoCorrect, q.finalCorrect, q.teacherMark, q.teacherComment]), [
    [false, true, 'correct', 'v3 原生评语'], [true, true, null, null],
  ]);
  assert.doesNotMatch(JSON.stringify(await f.boot(native.runId)), /v3 原生评语/);
  await f.restart();
  assert.deepEqual(await f.detail(row), detail);
  f.tick(at('11:01'));
  const migrated = await f.boot(row.runId);
  assert.equal(migrated.historicalReview[nodesByQuestion(migrated).stable.node.nodeId].teacherComment, '暂不公布的论据');
  assert.equal((await f.view(native.runId)).summary.numerator, 2);
});

test('#202 contradictory public stems and submitted papers without frozen rows are quarantined', async (t) => {
  const f = await fixture(t, [14, 15, 17]);
  await f.restart();
  assert.equal(f.migrationExit, 1);
  assert.equal(f.report.status, 'NEEDS_REVIEW');
  assert.deepEqual(f.report.needsReview.map(({ attemptId, responseId, questionId, reason }) => [
    attemptId, responseId ?? null, questionId ?? null, reason,
  ]), [
    [paperId(14), `${paperId(14)}-0`, 'conflict', 'Frozen public stemMd did not match its DSL source'],
    [paperId(15), null, null, 'Submitted legacy attempt has no frozen question rows'],
  ]);
  for (const n of [14, 15]) {
    assert.equal(await f.record(n), undefined);
    assert.equal((await f.teacher(`/api/teacher/attempts?assignmentId=${paperId(n)}`)).attempts.length, 0);
    assert.equal((await f.assignment(n)).attempt, null);
  }
  const valid = await f.record(17);
  assert.equal(valid.score, 100);
  const [question] = (await f.detail(valid)).questions;
  assert.deepEqual([question.publicQuestion.stemMd, question.answer.index, question.autoCorrect], ['没改题', 1, true]);
  assert.equal(nodesByQuestion(await f.boot(valid.runId)).stable.item.publicPayload.stemMd, '没改题');
  const reopened = await f.open(15, {});
  assert.equal(nodesByQuestion(await f.boot(reopened.runId)).same_id.item.publicPayload.stemMd, '一加二');
});

test('#203 review lists every response in both normalized-ID collision groups', async (t) => {
  const f = await fixture(t, [20]);
  await f.restart();
  assert.equal(f.migrationExit, 1);
  assert.equal(f.report.status, 'NEEDS_REVIEW');
  const issues = f.report.needsReview.filter((issue) => issue.attemptId === paperId(20));
  assert.deepEqual(issues.map((issue) => issue.responseId), [0, 1, 2, 3].map((i) => `${paperId(20)}-${i}`));
  assert.ok(issues.every((issue) => /colliding normalized question identity/.test(issue.reason)));
  assert.equal(issues[0].reason, issues[1].reason);
  assert.equal(issues[2].reason, issues[3].reason);
  assert.notEqual(issues[0].reason, issues[2].reason);
  assert.equal(await f.record(20), undefined);
  assert.equal((await f.teacher(`/api/teacher/attempts?assignmentId=${paperId(20)}`)).attempts.length, 0);
});

async function inspectTimedAssignment(f, number, expected, deadline = at('10:05'), questionId = 'stable') {
  const attempt = (await f.assignment(number)).attempt;
  const boot = await f.boot(attempt.runId);
  const { node } = nodesByQuestion(boot)[questionId];
  for (const view of [attempt.view, boot.initialView, await f.view(attempt.runId)]) {
    const projected = view.nodes[node.nodeId];
    assert.equal(view.effectiveDeadline, deadline);
    assert.equal(projected.allowedCommands.includes('submit_delivery'), expected);
    assert.equal(projected.canStartNewAttempt, expected);
  }
  return {
    runId: attempt.runId,
    node,
    draftUrl: `/api/kernel/runs/${attempt.runId}/answer-drafts/${node.nodeId}/${node.slots[0].slotId}`,
  };
}

test('#204 projected delivery and command agree on usable drafts at the deadline and grace boundaries', async (t) => {
  const f = await fixture(t, [16, 21, 22]);
  f.tick('2026-11-28T10:04:59.000Z');
  const onTime = await inspectTimedAssignment(f, 16, true);
  assert.deepEqual(await f.student(onTime.draftUrl), { revision: 0, value: null });
  await f.delivery(onTime.runId, onTime.node);

  await f.restart(await f.repeat());
  f.tick(at('10:05'));
  const noDraft = await inspectTimedAssignment(f, 16, false);
  assert.deepEqual(await f.student(noDraft.draftUrl), { revision: 0, value: null });
  assert.equal((await f.delivery(noDraft.runId, noDraft.node, 'A', { status: 409 })).error.code, 'DRAFT_REQUIRED');
  const noGrace = await inspectTimedAssignment(f, 22, false);
  await f.delivery(noGrace.runId, noGrace.node, 'A', { status: 400 });
  f.tick('2026-11-28T10:05:19.000Z');
  const usableDraft = await inspectTimedAssignment(f, 21, true);
  assert.equal((await f.delivery(usableDraft.runId, usableDraft.node, 'B', { status: 409 })).error.code, 'DRAFT_REQUIRED');
  await f.delivery(usableDraft.runId, usableDraft.node);

  await f.restart();
  f.tick('2026-11-28T10:05:20.000Z');
  const expired = await inspectTimedAssignment(f, 21, false);
  await f.delivery(expired.runId, expired.node, 'A', { status: 400 });
  assert.equal((await f.view(expired.runId)).nodes[expired.node.nodeId].attemptCount, 0);
});

test('#204 in-flight imports with zero source response rows use the same grace policy', async (t) => {
  const f = await fixture(t, [23, 24]);
  assert.equal(f.migrationExit, 0);
  assert.deepEqual(f.report.needsReview, []);
  await f.restart();

  const before = '2026-11-28T10:04:59.000Z';
  f.tick(before);
  const saved = await inspectTimedAssignment(f, 24, true);
  const draft = { revision: 1, value: 'A' };
  const save = { expectedRevision: 0, value: draft.value };
  assert.deepEqual(await f.student(saved.draftUrl, save, { method: 'PUT' }), draft);
  const native = await f.open(2, { timeLimitMinutes: 1 });

  f.tick('2026-11-28T10:05:10.000Z');
  const empty = await inspectTimedAssignment(f, 23, false);
  assert.deepEqual(await f.student(empty.draftUrl), { revision: 0, value: null });
  await f.student(empty.draftUrl, save, { method: 'PUT', status: 409 });
  assert.equal((await f.delivery(empty.runId, empty.node, 'A', { status: 409 })).error.code, 'DRAFT_REQUIRED');
  const untouched = (await f.view(empty.runId)).nodes[empty.node.nodeId];
  assert.equal(untouched.attemptCount, 0);
  assert.equal(untouched.feedback?.verdictFields?.outcome, undefined);

  const eligible = await inspectTimedAssignment(f, 24, true);
  assert.deepEqual(await f.student(eligible.draftUrl), draft);
  await f.delivery(eligible.runId, eligible.node, 'B', { status: 409 });
  assert.equal((await f.delivery(eligible.runId, eligible.node)).fact.kind, 'delivery');

  f.tick('2026-11-28T10:06:10.000Z');
  const fresh = await inspectTimedAssignment(f, 2, true, '2026-11-28T10:05:59.000Z');
  assert.equal(fresh.runId, native.runId);
  assert.deepEqual(await f.student(fresh.draftUrl), { revision: 0, value: null });
  await f.delivery(fresh.runId, fresh.node);

  await f.restart(await f.repeat());
  f.tick(before);
  const onTimeEmpty = await inspectTimedAssignment(f, 23, true);
  assert.deepEqual(await f.student(onTimeEmpty.draftUrl), { revision: 0, value: null });
  await f.delivery(onTimeEmpty.runId, onTimeEmpty.node);
  const repeatSaved = await inspectTimedAssignment(f, 24, true);
  assert.deepEqual(await f.student(repeatSaved.draftUrl, save, { method: 'PUT' }), draft);
  f.tick('2026-11-28T10:05:20.000Z');
  const expired = await inspectTimedAssignment(f, 24, false);
  await f.delivery(expired.runId, expired.node, 'A', { status: 400 });
  assert.equal((await f.view(expired.runId)).nodes[expired.node.nodeId].attemptCount, 0);
});

test('#204 a pre-cutoff ink draft can be submitted from its frozen artifact during grace', async (t) => {
  const f = await fixture(t, [25]);
  f.tick('2026-11-28T10:04:59.000Z');
  const { runId, node, draftUrl } = await inspectTimedAssignment(f, 25, true, at('10:05'), 'timed_ink');
  const slot = node.slots.find((candidate) => candidate.artifactDriverId === 'ownclass.ink');
  assert.ok(slot);
  const ink = {
    engine: 'ink-kit', logicalWidth: 1000, strokes: [{
      strokeId: 'answer-stroke', tool: 'pen', color: '#1d4ed8', width: 2.5,
      points: [{ x: 12, y: 40, pressure: 0.5, timestampMs: 1 }],
    }],
  };
  const url = draftUrl + (slot.acceptKinds.includes('scalar') ? '__ink' : '');
  const draft = { expectedRevision: 0, value: JSON.stringify({ kind: 'ink_draft_v1', ...ink }) };
  assert.deepEqual(await f.student(url, draft, { method: 'PUT' }), { revision: 1, value: draft.value });

  f.tick('2026-11-28T10:05:10.000Z');
  await inspectTimedAssignment(f, 25, true, at('10:05'), 'timed_ink');
  const ref = await f.student('/api/kernel/artifacts/freeze', { driverKey: 'ownclass.ink@1.0.0', runId, nodeId: node.nodeId, rawContent: serializeKernelInkDoc(ink) });
  const delivery = await f.student(`/api/kernel/runs/${runId}/commands`, {
    kind: 'submit_delivery', operationId: randomUUID(), runId, nodeId: node.nodeId,
    attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: slot.slotId, payload: { kind: 'artifact_ref', ref } }],
  });
  assert.equal(delivery.fact.entries[0].payload.ref.contentHash, ref.contentHash);
});

test('Grace submission uses the exact saved ink revision and locks scratch at the deadline', async (t) => {
  const f = await fixture(t, [25]);
  f.tick('2026-11-28T10:04:59.000Z');
  const { runId, node, draftUrl } = await inspectTimedAssignment(f, 25, true, at('10:05'), 'timed_ink');
  const slot = node.slots.find((candidate) => candidate.artifactDriverId === 'ownclass.ink');
  const scope = { runId, nodeId: node.nodeId };
  const ink = { engine: 'atrament', logicalWidth: 1000, strokes: [{ tool: 'pen', color: '#111111', weight: 2,
    points: [{ x: 4, y: 6, p: 0.5, t: 1 }] }] };
  const freeze = () => f.student('/api/kernel/artifacts/freeze', { driverKey: 'ownclass.ink@1.0.0', ...scope, rawContent: ink });
  const original = await freeze();
  const another = await freeze();
  assert.equal(original.contentHash, another.contentHash);
  assert.notEqual(original.revision, another.revision);
  const url = draftUrl + (slot.acceptKinds.includes('scalar') ? '__ink' : '');
  const value = JSON.stringify({ kind: 'frozen_ink_draft_v1', ref: original });
  await f.student(url, { expectedRevision: 0, value }, { method: 'PUT' });
  const scratchUrl = `/api/v3/scratch-drafts/${runId}/${node.nodeId}`;
  const write = { expectedRevision: 0, mutationId: 'before-cutoff', document: {
    version: 1, ink: { width: 1000, strokes: ink.strokes }, paperHeightLogical: 900, background: 'grid',
  } };
  await f.student(scratchUrl, write, { method: 'PUT' });
  f.tick(at('10:05'));
  await f.student(scratchUrl, { ...write, expectedRevision: 1, mutationId: 'at-cutoff' }, { method: 'PUT', status: 409 });
  assert.equal((await f.student(scratchUrl)).revision, 1);
  const operationId = randomUUID();
  const submit = (ref, status) => f.student(`/api/kernel/runs/${runId}/commands`, {
    kind: 'submit_delivery', ...scope, operationId, attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
    entries: [{ slotId: slot.slotId, payload: { kind: 'artifact_ref', ref } }],
  }, { status });
  f.tick('2026-11-28T10:05:10.000Z');
  assert.equal((await submit(another, 409)).error.code, 'DRAFT_REQUIRED');
  assert.deepEqual((await submit(original, 200)).fact.entries[0].payload.ref, original);
});

test('Migrated student linkToken returned by teacher roster preserves V2 token and logs in via /api/public/s/:token', async (t) => {
  const f = await fixture(t);
  const roster = await f.teacher('/api/teacher/students');
  const migrated = roster.students.find((s) => s.id === learnerId);
  assert.ok(migrated, 'migrated learner must appear in teacher roster');
  assert.equal(migrated.linkToken, loginToken);
  const res = await f.http('public', `/api/public/s/${encodeURIComponent(migrated.linkToken)}`);
  assert.equal(res.id, learnerId);
});

test('Migration repairs oversized, non-URL-safe, and duplicate legacy V2 student link_tokens into unique valid tokens', async (t) => {
  let currentIso = at('10:20');
  const ws = await prepareMigratedWorkspace({
    prefix: 'ownclass-wave2-badtokens-',
    useGolden: false,
    inProcess: true,
    seedSource: (src) => {
      seedWave2LegacySource(src, []);
      const v2 = new Database(src + '/tutor.db');
      try {
        const teacherRow = v2.prepare('SELECT id FROM teachers LIMIT 1').get();
        const ins = v2.prepare(
          `INSERT INTO students (id, teacher_id, display_name, link_token, link_enabled, password_enabled, created_at)
           VALUES (?, ?, ?, ?, 1, 0, ?)`,
        );
        ins.run('20000000-0000-4000-8000-000000000091', teacherRow.id, '超长令牌学生', 'stulnk_' + 'x'.repeat(130), currentIso);
        ins.run('20000000-0000-4000-8000-000000000092', teacherRow.id, '斜杠令牌学生', 'AbCdEfGhIjKl/MnOpQrStUvW', currentIso);
        ins.run('20000000-0000-4000-8000-000000000093', teacherRow.id, '碰撞令牌甲', 'shared_legacy_link_token_1234', currentIso);
        ins.run('20000000-0000-4000-8000-000000000094', teacherRow.id, '碰撞令牌乙', 'shared_legacy_link_token_1234 ', currentIso);
      } finally {
        v2.close();
      }
    },
  });
  const srv = createV3TestServer({
    initialDataDir: ws.target,
    clock: { nowIso: () => currentIso, monotonicMs: () => Date.parse(currentIso) },
    accounts: [
      { role: 'teacher', portal: 'teacher', loginPath: '/api/public/teacher/login', body: { loginName: 'wave2_teacher', password } },
    ],
  });
  t.after(async () => {
    try {
      await srv.stop();
    } finally {
      ws.cleanup();
    }
  });
  await srv.restart();
  const roster = await srv.teacher('/api/teacher/students');
  for (const id of [
    '20000000-0000-4000-8000-000000000091',
    '20000000-0000-4000-8000-000000000092',
    '20000000-0000-4000-8000-000000000093',
    '20000000-0000-4000-8000-000000000094',
  ]) {
    const stu = roster.students.find((s) => s.id === id);
    assert.ok(stu && stu.linkToken, `expected valid linkToken for ${id}`);
    assert.match(stu.linkToken, /^[A-Za-z0-9._~-]{16,128}$/);
    const authed = await srv.http('public', `/api/public/s/${encodeURIComponent(stu.linkToken)}`);
    assert.equal(authed.id, id);
  }
});
