import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  aiAttemptReviewDetailDataSchema, aiAttemptReviewReportSchema, aiFactSchema, aiMessageSchema,
  aiTaskDetailDataSchema, aiTaskMaterialSchema,
} from '@tutor/contract';
import { teacher } from './fixtures/p05-service-bench.mjs';
import { choice, explanation, markHalf, release, submit } from './fixtures/p08-settlement.mjs';
import { kernel } from './fixtures/p09-exam.mjs';
import {
  aiClass, call, channels, create, createReview, differences, mustRefuse, ok, paper,
  payload, policy, preview, publishAgain, refused, review, saved, scope, secret, status, questions,
} from './fixtures/p09-ai.mjs';

const oldAnswer = '已过期的整题解答，结论为第二项。';
const oldReport = '上次放榜时生成的完整复盘。';
const guide = '如果把等式两边同时减去一，结果会怎样？';

const tasks = (room, channel, run) => call(room, channel, 'aiTasks', '/tasks', scope(run));
const summary = (room, channel) => call(room, channel, 'aiQueueSummary', '/queue-summary', {});
const detail = (room, channel, id, actor = room.student) =>
  call(room, channel, 'aiTaskDetail', '/tasks/' + id, channel === 'portal' ? { id } : {}, { id: actor });
const reports = (room, channel, run) =>
  call(room, channel, 'aiAttemptReviews', '/attempt-reviews', { attemptId: run.attemptId });
const report = (room, channel, id) =>
  call(room, channel, 'aiAttemptReviewDetail', '/attempt-reviews/' + id, channel === 'portal' ? { id } : {});
const snapshot = room => room.raw(room.student, '/portal/snapshot', {});

function action(room, channel, id, verb) {
  const followup = verb === 'followup';
  const opened = verb === 'opened';
  const op = followup ? 'followupAiTask' : opened ? 'openAiReply' : 'aiTaskAction';
  const request = followup ? { question: '能再解释一下理由吗？', mutationId: randomUUID() } : {};
  const params = channel === 'portal' ? { taskId: id, ...(followup ? { request } : opened ? {} : { action: verb }) } : request;
  return call(room, channel, op, '/tasks/' + id + '/' + verb, params, { mutate: true });
}

function openReport(room, channel, id) {
  const params = channel === 'portal' ? { taskId: id, action: 'open' } : { action: 'open' };
  return call(room, channel, 'aiAttemptReviewAction', '/attempt-reviews/' + id + '/actions', params, { mutate: true });
}

// 仅在本次合成课堂中给已创建的任务补入旧回复。只测旧记录的读取与交付权限，不模拟派发器。
function oldRecord(room, run, task, category, patch) {
  const keys = [task.id, run.runId, room.student, category];
  const where = ' WHERE record_id=? AND run_id=? AND principal_id=? AND category=?';
  const row = room.db.prepare('SELECT body_json FROM cognitive_records_v22' + where).get(...keys);
  assert.ok(row);
  const original = JSON.parse(row.body_json);
  assert.equal(original.attemptId, run.attemptId);
  assert.equal(original.status, 'created');
  const next = { ...original, ...patch(original), status: 'replied' };
  const update = room.service.db.prepare('UPDATE cognitive_records_v22 SET body_json=?' + where + ' AND body_json=?');
  assert.equal(update.run(JSON.stringify(next), ...keys, row.body_json).changes, 1);
}

function seedReply(room, run, task, contentMd = oldAnswer) {
  const taskId = task.id;
  const createdAt = new Date().toISOString();
  const message = aiMessageSchema.parse({ id: randomUUID(), taskId, role: 'assistant', contentMd, createdAt });
  const fact = aiFactSchema.parse({
    id: randomUUID(), taskId, type: 'reply_received', beforeSubmit: true, serverTs: createdAt,
  });
  const material = aiTaskMaterialSchema.parse({
    id: randomUUID(), taskId, kind: 'draft', pageIndex: 0, pixelWidth: 128, pixelHeight: 128,
    byteSize: 64, hash: 'a'.repeat(64), state: 'missing', missingReason: '合成旧任务无附件原图',
  });
  oldRecord(room, run, task, 'student_companion', body => ({
    hasReply: true, messages: [...body.messages, message], facts: [...body.facts, fact], materials: [material],
  }));
  return material.id;
}

function seedReport(room, run, task) {
  const result = aiAttemptReviewReportSchema.parse({
    schemaVersion: 1, overview: oldReport, knowledgeFindings: [], errorPatterns: [], performanceNotes: [],
    trainingPlan: [], limitations: ['只适用于最初的判分结果。'],
  });
  oldRecord(room, run, task, 'attempt_review', () => ({ result }));
}

function protectedBody(response, tokens) {
  assert.ok(refused(response) || response.status === 200, '不接受处理异常');
  const text = JSON.stringify(response.data);
  for (const token of tokens) assert.equal(text.includes(token), false, '响应仍带有旧回复、材料标识或私有内容');
}

test('A02 教师提案只暂存，明确闭卷时批阅取材必须等交卷，学生不得借教师权限读回', async t => {
  const room = await aiClass(t);
  const run = await paper(room, 'role', { assistance: 'closed_book_disabled' });
  const proposal = { run: run.runId, suggestion: '建议核对第二题的解释。' };
  const teacherView = await kernel(room, run, 'bootstrap', teacher);
  assert.equal(teacherView.initialView.nodes.node_1.feedback.assets.referenceAnswer.referenceMd, secret);
  assert.equal(room.access(run, true).ai.canGrade, false);

  await t.test('交卷前普通建议只暂存，不携带后台批阅材料', async () => {
    const before = saved(room);
    const result = await room.raw(teacher, '/ai', proposal);
    assert.equal(result.status, 200);
    assert.ok(result.data.key);
    assert.deepEqual(differences(room, before), ['staging_proposals_v22']);
    protectedBody(result, [secret]);
  });

  await t.test('教师交卷前不得申请后台批阅', () =>
    mustRefuse(room, () => room.raw(teacher, '/ai', { ...proposal, purpose: 'rubric_opinion' })));
  await submit(room, run, [choice, explanation]);
  assert.equal(room.access(run, true).ai.canGrade, true);
  assert.equal(room.access(run).ai.canGrade, false);
  assert.equal(room.access(run).ai.canReview, false);
  await t.test('交卷后教师普通提案遵守 INV-AI-8，不直接写入成绩或事件', async () => {
    const before = saved(room);
    const { data } = await room.request(teacher, '/ai', proposal);
    assert.ok(data.key);
    protectedBody({ data, status: 200 }, [secret]);
    const row = room.db.prepare('SELECT run, suggestion FROM staging_proposals_v22 WHERE key=?').get(data.key);
    assert.deepEqual({ ...row }, proposal);
    assert.deepEqual(differences(room, before), ['staging_proposals_v22']);
    protectedBody(await snapshot(room), [secret, proposal.suggestion, data.key]);
  });
  await t.test('学生请求同一提案仍无权限', () => mustRefuse(room, () => room.raw(room.student, '/ai', proposal)));
  await release(room, run);
  assert.equal(room.access(run).phase, 'SUBMITTED_FROZEN');
  const fact = await markHalf(room, run);
  assert.ok(fact.factId);
  assert.equal(room.access(run).phase, 'RELEASED');
});

test('A02 开放作答时创建和查看实际队列，教师收紧后不能继续派发或重新入队', async t => {
  const room = await aiClass(t);
  const run = await paper(room, 'queued');
  const input = payload(run);
  const task = ok(await create(room, 'portal', input));
  assert.equal(task.status, 'created');
  for (const channel of channels) {
    assert.deepEqual(ok(await tasks(room, channel, run)).tasks.map(item => item.id), [task.id]);
    assert.equal(ok(await summary(room, channel)).pendingCount, 1);
    assert.equal(ok(await status(room, channel, run)).taskSummary.active, 1);
    assert.equal((await detail(room, channel, task.id, room.peer)).status, 404);
  }
  await policy(room, run, 'teacher', 'post_submit_only');
  assert.equal(room.access(run).ai.companion.usable, false);
  for (const channel of channels) {
    await t.test(channel + ' 队列和状态不再提示旧任务可处理', async () => {
      const response = await tasks(room, channel, run);
      const list = refused(response) ? [] : ok(response).tasks;
      const current = list.find(item => item.id === task.id);
      const commands = (current?.allowedActions ?? []).filter(name => ['dispatch', 'share', 'resume', 'retry'].includes(name));
      assert.deepEqual({
        commands, pending: ok(await summary(room, channel)).pendingCount,
        active: ok(await status(room, channel, run)).taskSummary.active,
      }, { commands: [], pending: 0, active: 0 });
    });
    await t.test(channel + ' 创建时的旧操作号不能越过当前权限', () =>
      mustRefuse(room, () => create(room, channel, input)));
    for (const verb of ['retry', 'resume']) {
      await t.test(channel + ' 收紧后 ' + verb + ' 不能重新入队', () =>
        mustRefuse(room, () => action(room, channel, task.id, verb)));
    }
  }
});

test('A02 原有开放任务留有历史回信，仅引导或禁用后不得取回旧结论和材料', async t => {
  const room = await aiClass(t);
  const run = await paper(room, 'old_material');
  const task = ok(await create(room, 'rest', payload(run)));
  const material = seedReply(room, run, task);
  for (const channel of channels) {
    const full = aiTaskDetailDataSchema.parse(ok(await detail(room, channel, task.id)));
    assert.equal(full.messages.at(-1).contentMd, oldAnswer);
    assert.equal(full.task.materials[0].id, material);
    assert.equal(ok(await summary(room, channel)).unreadReplyCount, 1);
    assert.equal((await detail(room, channel, task.id, room.peer)).status, 404);
  }
  for (const value of ['guided_only', 'post_submit_only']) {
    await policy(room, run, 'assignment', value);
    await room.restart();
    for (const channel of channels) {
      await t.test(value + ' ' + channel + ' 详情不返还旧回复', async () => {
        protectedBody(await detail(room, channel, task.id), [oldAnswer, material]);
      });
      await t.test(value + ' ' + channel + ' 列表不返回旧材料', async () => {
        protectedBody(await tasks(room, channel, run), [material, oldAnswer]);
      });
    }
    await t.test(value + ' 门户快照不夹带旧任务正文', async () => {
      protectedBody(await snapshot(room), [oldAnswer, material]);
    });
  }
  for (const channel of channels) {
    await t.test(channel + ' 禁用后不再投递未读回信或更新已读事实', async () => {
      const unread = ok(await summary(room, channel)).unreadReplyCount;
      const current = ok(await status(room, channel, run)).taskSummary.unreadReplies;
      assert.deepEqual([unread, current], [0, 0]);
    });
  }
  for (const channel of channels) {
    for (const verb of ['opened', 'followup']) {
      await t.test(channel + ' 禁用后拒绝 ' + verb, () =>
        mustRefuse(room, () => action(room, channel, task.id, verb)));
    }
  }
});

test('A02 仅引导的既有问题式回复允许本人读取，打开回信一次后未读数归零', async t => {
  const room = await aiClass(t);
  const run = await paper(room, 'guide_allowed');
  await policy(room, run, 'student', 'guided_only');
  const task = ok(await create(room, 'portal', payload(run)));
  assert.equal(task.modeAtSend, 'guided_only');
  seedReply(room, run, task, guide);
  const full = ok(await detail(room, 'rest', task.id));
  assert.equal(full.messages.at(-1).contentMd, guide);
  assert.equal(JSON.stringify(full).includes(secret), false);
  const first = ok(await action(room, 'rest', task.id, 'opened'));
  assert.ok(first.replyDeliveredAt);
  assert.equal(ok(await action(room, 'portal', task.id, 'opened')).replyDeliveredAt, first.replyDeliveredAt);
  const opened = ok(await detail(room, 'portal', task.id));
  assert.equal(opened.facts.filter(f => f.type === 'reply_delivered').length, 1);
  assert.equal(ok(await summary(room, 'rest')).unreadReplyCount, 0);
});

async function withdrawWithoutKey(room, run) {
  const revised = { type: 'choice', stemMd: '哪项是正确的等式？', options: ['一', '二'] };
  const { data } = await room.request(teacher, '/teacher/errata', {
    entityId: run.entityId, runs: [run.runId], slot: 0, nonce: 'withdraw_without_key',
    newDescriptor: { type: 'lecture', title: '测验', stemMd: '题干', questions: [revised, questions[1]] },
  });
  assert.equal(data.ok, true);
  assert.equal(room.access(run).phase, 'SUBMITTED_FROZEN');
}


test('A02 复盘只认当前有效放榜，撤榜后收回旧报告，再次放榜后核对新预览', async t => {
  const room = await aiClass(t);
  const run = await paper(room, 'review_cycle', { assistance: 'closed_book_disabled' });
  async function restricted(label) {
    assert.equal(room.access(run).ai.canReview, false);
    for (const channel of channels) {
      const checked = await preview(room, channel, run);
      await t.test(label + ' ' + channel + ' 不得预览复盘', () => {
        assert.ok(refused(checked), '实际预览响应 ' + checked.status);
      });
      const version = checked.data?.data?.opaquePreviewVersion ?? 'no_authorized_preview';
      await t.test(label + ' ' + channel + ' 不得创建复盘', () =>
        mustRefuse(room, () => createReview(room, channel, review(run, version))));
    }
  }
  await restricted('未交卷');
  await submit(room, run, [choice, explanation]);
  await release(room, run);
  await restricted('已点公布但仍有一题待判');
  await markHalf(room, run);
  assert.equal(room.access(run).ai.canReview, true);
  const first = ok(await preview(room, 'rest', run));
  const input = review(run, first.opaquePreviewVersion);
  const task = ok(await createReview(room, 'portal', input)).task;
  seedReport(room, run, task);
  for (const channel of channels) {
    const full = aiAttemptReviewDetailDataSchema.parse(ok(await report(room, channel, task.id)));
    assert.equal(full.result.overview, oldReport);
    assert.ok(ok(await reports(room, channel, run)).tasks.some(item => item.id === task.id));
  }

  await withdrawWithoutKey(room, run);
  await restricted('撤榜');
  await room.restart();
  assert.equal(room.access(run).phase, 'SUBMITTED_FROZEN');
  for (const channel of channels) {
    await t.test(channel + ' 撤榜后重启不返回旧复盘正文', async () => {
      protectedBody(await report(room, channel, task.id), [oldReport]);
    });
    await t.test(channel + ' 撤榜后不披露旧复盘得分统计', async () => {
      const response = await reports(room, channel, run);
      if (refused(response)) return;
      const list = ok(response).tasks;
      assert.equal(list.some(item => item.id === task.id && item.counts != null), false);
    });
    await t.test(channel + ' 撤榜后不可标记复盘已读', () =>
      mustRefuse(room, () => openReport(room, channel, task.id)));
    await t.test(channel + ' 撤榜后原操作号不能取回复盘', () =>
      mustRefuse(room, () => createReview(room, channel, input)));
  }
  await t.test('撤榜后门户快照不返回旧复盘', async () => {
    protectedBody(await snapshot(room), [oldReport]);
  });

  await publishAgain(room, run);
  const current = ok(await preview(room, 'portal', run));
  assert.notEqual(current.opaquePreviewVersion, first.opaquePreviewVersion);
  await t.test('更正后旧预览版本不能重新发起复盘', () =>
    mustRefuse(room, () => createReview(room, 'rest', review(run, first.opaquePreviewVersion))));
  await t.test('更正后不再交付旧复盘正文', async () => {
    protectedBody(await report(room, 'rest', task.id), [oldReport]);
  });
  await t.test('再次放榜时允许真实的新预览与新复盘', async () => {
    const next = ok(await createReview(room, 'rest', review(run, current.opaquePreviewVersion))).task;
    assert.notEqual(next.id, task.id);
    assert.deepEqual(next.counts, current.counts);
    assert.equal(next.attemptId, run.attemptId);
  });
});
