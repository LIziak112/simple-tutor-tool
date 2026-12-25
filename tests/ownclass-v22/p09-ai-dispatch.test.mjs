import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { aiAttemptReviewDetailDataSchema, aiTaskDetailDataSchema } from '@tutor/contract';
import { teacher } from './fixtures/p05-service-bench.mjs';
import { choice, explanation, markHalf, release, submit } from './fixtures/p08-settlement.mjs';
import { kernel } from './fixtures/p09-exam.mjs';
import {
  aiClass, call, channels, create, createReview, differences, mustRefuse, ok, paper, payload,
  policy, preview, publishAgain, questions, refused, review, saved, secret,
} from './fixtures/p09-ai.mjs';

const answerText = '我算出的第一步是移项。';
const answers = [
  { slot: 0, answer: { kind: 'choice', index: 0 } },
  { slot: 1, answer: { kind: 'response', body: answerText } },
];
const openText = '你可以逐项代回等式，分别检查两边的结果。';
const lateText = '旧权限产生的内容不能交付。';
const proposal = run => ({ run: run.runId, suggestion: '请依据本次答卷提供批阅建议。', purpose: 'rubric_opinion' });

const current = (room, channel, id) => call(room, channel, 'aiTaskDetail', '/tasks/' + id,
  channel === 'portal' ? { id } : {});
const report = (room, channel, id) => call(room, channel, 'aiAttemptReviewDetail', '/attempt-reviews/' + id,
  channel === 'portal' ? { id } : {});
const snapshot = async (room, actor) => (await room.request(actor, '/portal/snapshot', {})).data;

function queue(room) {
  const scheduler = room.service.aiTasks;
  assert.equal(typeof scheduler?.enqueue, 'function', '服务没有提供 aiTasks.enqueue');
  assert.equal(typeof scheduler?.run, 'function', '服务没有提供 aiTasks.run');
  return scheduler;
}

function noAuthorityChanges(room, before) {
  const changes = differences(room, before);
  assert.deepEqual(changes.filter(table => !['staging_proposals_v22', 'cognitive_records_v22'].includes(table)), []);
}

function excludes(value, ...tokens) {
  const text = JSON.stringify(value);
  for (const token of tokens) assert.equal(text.includes(token), false, '发现不应交付的内容');
}

async function send(room, id, reply) {
  const scheduler = queue(room);
  assert.equal(scheduler.enqueue(id), true);
  const inputs = [];
  const delivered = await scheduler.run(id, async input => {
    inputs.push(structuredClone(input));
    return reply;
  });
  assert.equal(inputs.length, 1);
  assert.equal(delivered, true);
  return inputs[0];
}

async function rejectBeforeReading(room, id) {
  let calls = 0;
  const delivered = await queue(room).run(id, async () => {
    ++calls;
    return lateText;
  });
  assert.deepEqual({ calls, delivered }, { calls: 0, delivered: false });
}

// 以回调取到材料为确定的分界点。完成撤权或勘误后才允许回调返回。
async function interrupt(room, id, change) {
  const scheduler = queue(room);
  assert.equal(scheduler.enqueue(id), true);
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let calls = 0;
  const delivery = scheduler.run(id, async input => {
    ++calls;
    entered.resolve(structuredClone(input));
    return finish.promise;
  });
  let input;
  let delivered;
  try {
    input = await Promise.race([entered.promise, delivery.then(() => null)]);
    assert.ok(input, '任务未进入本机回调');
    await change();
  } finally {
    finish.resolve(lateText);
    delivered = await delivery;
  }
  assert.deepEqual({ calls, delivered }, { calls: 1, delivered: false });
  return input;
}

async function archive(room) {
  const actor = ok(await room.raw(teacher, '/portal/mutate', {
    op: 'teacher.updateStudent', params: { id: room.student, request: { archived: true } },
  }));
  assert.equal(actor.archived, true);
  assert.equal((await room.raw(room.student, '/portal/snapshot', {})).status, 401);
}

async function released(room, name) {
  const run = await paper(room, name, { assistance: 'closed_book_disabled' });
  await submit(room, run, [choice, explanation]);
  await release(room, run);
  await markHalf(room, run);
  assert.equal(room.access(run).phase, 'RELEASED');
  return run;
}

async function newReport(room, run, channel) {
  const version = ok(await preview(room, channel, run)).opaquePreviewVersion;
  assert.ok(version);
  return ok(await createReview(room, channel, review(run, version))).task;
}

async function withheld(room, id, read = current) {
  for (const channel of channels) {
    const response = await read(room, channel, id);
    assert.ok(refused(response) || response.status === 200);
    excludes(response.data, lateText);
  }
  excludes(await snapshot(room, room.student), lateText);
}

test('A02 作答中两题分别取材，开放任务只拿到本题公开内容和本人的实际作答', async t => {
  const room = await aiClass(t);
  const run = await paper(room, 'open_delivery');
  await room.request(room.student, '/exam/submit', {
    run: run.runId, nonce: 'partial_submit', answers, seal: false,
  });
  assert.equal(room.access(run).phase, 'IN_PROGRESS');
  const boot = await kernel(room, run, 'bootstrap', room.student);
  const before = saved(room);
  for (const [index, channel] of channels.entries()) {
    const questionId = boot.publicItems[index].publicPayload.id;
    const input = { ...payload(run), questionId };
    const task = ok(await create(room, channel, input));
    const packet = await send(room, task.id, openText);
    const item = questions[index];
    const expected = {
      type: item.type, questionId, stemMd: item.stemMd, ...(item.options ? { options: item.options } : {}),
      answer: answers[index].answer,
    };
    assert.deepEqual(packet, {
      purpose: 'companion', mode: 'open_study', question: input.question, materials: [expected],
    });
    for (const outlet of channels) {
      const detail = aiTaskDetailDataSchema.parse(ok(await current(room, outlet, task.id)));
      assert.equal(detail.task.status, 'replied');
      assert.equal(detail.messages.filter(m => m.role === 'assistant').length, 1);
      assert.equal(detail.messages.at(-1).contentMd, openText);
      excludes(detail, secret);
    }
    assert.equal(queue(room).enqueue(task.id), false);
    await rejectBeforeReading(room, task.id);
  }
  noAuthorityChanges(room, before);
});

test('A02 仅引导时不向学生交付本机回调中的解答，即使结尾带反问', async t => {
  const room = await aiClass(t);
  const run = await paper(room, 'guided_delivery');
  await policy(room, run, 'student', 'guided_only');
  const input = payload(run);
  const task = ok(await create(room, 'portal', input));
  const verdict = '正确结论为第二项';
  const packet = await send(room, task.id, verdict + '，理由是' + secret + '，理解了吗？');
  assert.equal(packet.purpose, 'companion');
  assert.equal(packet.mode, 'guided_only');
  assert.equal(packet.materials.length, 1);
  assert.equal(packet.materials[0].questionId, run.questionId);
  excludes(packet, secret, 'answers', 'solutionMd', 'score', questions[1].stemMd);
  const detail = aiTaskDetailDataSchema.parse(ok(await current(room, 'rest', task.id)));
  const reply = detail.messages.at(-1);
  assert.equal(reply.role, 'assistant');
  assert.match(reply.contentMd, /[?？]/u);
  excludes(detail, '第二项', secret);
  excludes(await snapshot(room, room.student), '第二项', secret);
});

test('A02 本机回调失败不交付，原任务经真实重试后只收到一条回复', async t => {
  const room = await aiClass(t);
  const run = await paper(room, 'retry_task');
  const task = ok(await create(room, 'rest', payload(run)));
  const scheduler = queue(room);
  assert.equal(scheduler.enqueue(task.id), true);
  let calls = 0;
  const delivered = await scheduler.run(task.id, async () => {
    ++calls;
    throw new Error('本机合成的任务失败');
  });
  assert.deepEqual({ calls, delivered }, { calls: 1, delivered: false });
  const failed = aiTaskDetailDataSchema.parse(ok(await current(room, 'portal', task.id)));
  assert.equal(failed.task.status, 'failed');
  assert.equal(failed.messages.filter(m => m.role === 'assistant').length, 0);
  const retry = ok(await call(room, 'rest', 'aiTaskAction', '/tasks/' + task.id + '/retry', {}, { mutate: true }));
  assert.equal(retry.id, task.id);
  assert.equal(retry.status, 'created');
  await send(room, task.id, openText);
  const answer = ok(await current(room, 'rest', task.id));
  assert.deepEqual(answer.messages.filter(m => m.role === 'assistant').map(m => m.contentMd), [openText]);
});

test('A02 缺少原任务或只有教师暂存提案时不派发', async t => {
  const room = await aiClass(t);
  const run = await paper(room, 'not_a_task');
  const { key } = (await room.request(teacher, '/ai', { run: run.runId, suggestion: '一条普通建议。' })).data;
  assert.ok(key);
  const before = saved(room);
  for (const id of [randomUUID(), key]) {
    assert.equal(queue(room).enqueue(id), false);
    await rejectBeforeReading(room, id);
  }
  assert.deepEqual(differences(room, before), []);
});

for (const change of ['收紧策略', '归档学生']) {
  for (const step of ['入队前', '取材前', '交付前']) {
    test('A02 伴学' + step + change + '，旧任务停止', async t => {
      const room = await aiClass(t);
      const run = await paper(room, 'change_at_boundary');
      const task = ok(await create(room, 'portal', payload(run)));
      const revoke = change === '归档学生' ? () => archive(room)
        : () => policy(room, run, 'assignment', 'post_submit_only');
      if (step === '入队前') {
        await revoke();
        assert.equal(queue(room).enqueue(task.id), false);
        await rejectBeforeReading(room, task.id);
      } else if (step === '取材前') {
        assert.equal(queue(room).enqueue(task.id), true);
        await revoke();
        await rejectBeforeReading(room, task.id);
      } else {
        const input = await interrupt(room, task.id, revoke);
        assert.equal(input.purpose, 'companion');
        assert.equal(input.mode, 'open_study');
        assert.equal(input.materials[0].questionId, run.questionId);
      }
      excludes(await snapshot(room, teacher), lateText);
      if (change === '收紧策略') {
        await withheld(room, task.id);
        await policy(room, run, 'assignment', 'open_study');
        await withheld(room, task.id);
        const fresh = ok(await create(room, 'rest', payload(run)));
        assert.notEqual(fresh.id, task.id);
        await send(room, fresh.id, openText);
        assert.equal(ok(await current(room, 'portal', fresh.id)).messages.at(-1).contentMd, openText);
      }
    });
  }
}

test('A02 开放任务已取材而学生改为仅引导，原结论不再交付', async t => {
  const room = await aiClass(t);
  const run = await paper(room, 'downgrade_delivery');
  const task = ok(await create(room, 'rest', payload(run)));
  const input = await interrupt(room, task.id, () => policy(room, run, 'student', 'guided_only'));
  assert.equal(input.mode, 'open_study');
  await withheld(room, task.id);
});

function wholePaper(materials, hasFirstKey) {
  assert.equal(materials.length, 2);
  for (const [index, item] of materials.entries()) {
    assert.equal(item.type, questions[index].type);
    assert.equal(item.stemMd, questions[index].stemMd);
    assert.deepEqual(item.answer, [choice.answer, explanation.answer][index]);
    if (index === 0 && !hasFirstKey) {
      assert.equal(item.answers == null, true);
    } else {
      assert.deepEqual(item.answers, questions[index].answers);
    }
  }
}

test('A02 闭卷后台批阅只允许教师在学生交卷后发起，建议只进暂存池并由教师读取', async t => {
  const room = await aiClass(t);
  const run = await paper(room, 'grade_pending', { assistance: 'closed_book_disabled' });
  const input = proposal(run);
  await mustRefuse(room, () => room.raw(teacher, '/ai', input));
  await submit(room, run, [choice, explanation]);
  assert.equal(room.access(run, true).ai.canGrade, true);
  assert.equal(room.access(run).ai.canReview, false);
  await mustRefuse(room, () => room.raw(room.student, '/ai', input));
  const before = saved(room);
  const { data } = await room.request(teacher, '/ai', input);
  assert.ok(data.key);
  const text = '建议先核对学生对等号性质的解释，再决定是否给部分分。';
  const packet = await send(room, data.key, text);
  assert.equal(packet.purpose, 'rubric_opinion');
  wholePaper(packet.materials, true);
  const proposals = (await snapshot(room, teacher)).cognitive.teacherRubricProposals;
  const matches = proposals.filter(p => p.id === data.key);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].runId, run.runId);
  assert.equal(matches[0].body.result, text);
  const row = room.db.prepare('SELECT run FROM staging_proposals_v22 WHERE key=?').get(data.key);
  assert.equal(row.run, run.runId);
  noAuthorityChanges(room, before);
  excludes(await snapshot(room, room.student), text, data.key, secret);
  excludes(await snapshot(room, room.peer), text, data.key, secret);
  assert.equal(room.access(run).phase, 'SUBMITTED_FROZEN');
  await release(room, run);
  assert.equal(room.access(run).phase, 'SUBMITTED_FROZEN');
  const fact = await markHalf(room, run);
  assert.ok(fact.factId);
  assert.equal(room.access(run).phase, 'RELEASED');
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

test('A02 放榜后仅用本次整卷复盘，交付后撤榜与再放榜均收回旧回复', async t => {
  const room = await aiClass(t);
  const run = await released(room, 'old_delivered');
  const task = await newReport(room, run, 'rest');
  const before = saved(room);
  const packet = await send(room, task.id, lateText);
  assert.equal(packet.purpose, 'attempt_review');
  wholePaper(packet.materials, true);
  const first = aiAttemptReviewDetailDataSchema.parse(ok(await report(room, 'portal', task.id)));
  assert.equal(first.result.overview, lateText);
  noAuthorityChanges(room, before);
  await withdrawWithoutKey(room, run);
  await withheld(room, task.id, report);
  await publishAgain(room, run);
  await withheld(room, task.id, report);
  const fresh = await newReport(room, run, 'portal');
  assert.notEqual(fresh.id, task.id);
  const text = '更正后重新梳理了两道题的作答。';
  const updated = await send(room, fresh.id, text);
  assert.equal(updated.purpose, 'attempt_review');
  wholePaper(updated.materials, false);
  const next = aiAttemptReviewDetailDataSchema.parse(ok(await report(room, 'rest', fresh.id)));
  assert.equal(next.result.overview, text);
  excludes(next, lateText);
});

for (const step of ['入队前', '取材前', '交付前', '二次放榜后才返回']) {
  test('A02 复盘' + step + '检查撤榜，防止旧判分结果交付', async t => {
    const room = await aiClass(t);
    const run = await released(room, 'withdraw_running');
    const task = await newReport(room, run, 'portal');
    if (step === '入队前') {
      await withdrawWithoutKey(room, run);
      assert.equal(queue(room).enqueue(task.id), false);
      await rejectBeforeReading(room, task.id);
    } else if (step === '取材前') {
      assert.equal(queue(room).enqueue(task.id), true);
      await withdrawWithoutKey(room, run);
      await rejectBeforeReading(room, task.id);
    } else {
      const packet = await interrupt(room, task.id, async () => {
        await withdrawWithoutKey(room, run);
        if (step === '二次放榜后才返回') await publishAgain(room, run);
      });
      assert.equal(packet.purpose, 'attempt_review');
      wholePaper(packet.materials, true);
    }
    await withheld(room, task.id, report);
    if (step !== '二次放榜后才返回') await publishAgain(room, run);
    assert.equal(queue(room).enqueue(task.id), false);
    await rejectBeforeReading(room, task.id);
    await withheld(room, task.id, report);
    const follow = await newReport(room, run, 'rest');
    const text = '按更正后的判断重新复盘。';
    await send(room, follow.id, text);
    assert.equal(ok(await report(room, 'portal', follow.id)).result.overview, text);
  });
}
