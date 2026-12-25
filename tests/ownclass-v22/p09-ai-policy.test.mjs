import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { teacher } from './fixtures/p05-service-bench.mjs';
import { choice, explanation, markHalf, release, submit } from './fixtures/p08-settlement.mjs';
import { instant } from './fixtures/p09-exam.mjs';
import {
  aiClass, call, channels, create, createReview, denial, differences, mustRefuse, ok,
  paper, payload, policy, preview, publishAgain, questions, refused, review, saved, secret, status, withdraw,
} from './fixtures/p09-ai.mjs';

const native = (room, run, who = room.student) => room.raw(who, '/ai', {
  run: run.runId, suggestion: '建议先检查等式左边的计算。',
});

const locked = reason => ({ usable: false, reason });
const mode = (value, reason) => ({ usable: true, mode: value, reason });

async function exercise(room, run, channel, expected) {
  const before = saved(room);
  const reported = ok(await status(room, channel, run));
  assert.deepEqual(differences(room, before), []);
  const input = payload(run);
  const response = await create(room, channel, input);
  if (!expected.usable) {
    assert.deepEqual({
      resolution: reported.resolution, ...denial(room, before, response),
    }, { resolution: expected, status: '拒绝', writes: [] });
    return;
  }
  const task = ok(response);
  const detail = ok(await call(room, channel, 'aiTaskDetail', '/tasks/' + task.id,
    channel === 'portal' ? { id: task.id } : {}));
  assert.deepEqual({
    resolution: reported.resolution, mode: task.modeAtSend, status: task.status,
    target: [task.attemptId, task.questionId], beforeSubmit: task.beforeSubmit,
  }, {
    resolution: expected, mode: expected.mode, status: 'created',
    target: [run.attemptId, run.questionId], beforeSubmit: true,
  });
  assert.equal(detail.task.id, task.id);
  assert.equal(detail.messages[0].contentMd, input.question);
  assert.equal(JSON.stringify(detail).includes(secret), false);
  assert.deepEqual(differences(room, before), ['staging_proposals_v22', 'cognitive_records_v22']);
  const committed = saved(room);
  assert.deepEqual(ok(await create(room, channel, input)), task);
  assert.deepEqual(differences(room, committed), []);
}

test('A02 教师默认、学生覆盖、作业覆盖和继承经真实读写生效', async t => {
  const room = await aiClass(t);
  const run = await paper(room, 'inherit');
  const decisions = [
    ['teacher', 'open_study', mode('open_study', 'teacher_default')],
    ['teacher', 'guided_only', mode('guided_only', 'teacher_default')],
    ['teacher', 'post_submit_only', locked('teacher_default_closed')],
    ['teacher', 'open_study', mode('open_study', 'teacher_default')],
    ['student', 'guided_only', mode('guided_only', 'student_override')],
    ['assignment', 'post_submit_only', locked('assignment_closed')],
    ['assignment', 'guided_only', mode('guided_only', 'assignment_override')],
    ['assignment', 'inherit', mode('guided_only', 'student_override')],
    ['student', 'post_submit_only', locked('student_closed')],
    ['student', 'inherit', mode('open_study', 'teacher_default')],
  ];
  for (const [i, [source, value, expected]] of decisions.entries()) {
    await policy(room, run, source, value);
    assert.deepEqual(room.access(run).ai.companion, expected);
    await t.test((i + 1) + ' ' + source + ' ' + value, async () => {
      for (const channel of channels) await exercise(room, run, channel, expected);
    });
    if (!expected.usable) {
      await t.test(source + ' 关闭时原生建议入口不得写提案', () => mustRefuse(room, () => native(room, run)));
    }
  }
});

test('A02 场次上限独立约束伴学，开放配置不能越过引导和闭卷', async t => {
  const room = await aiClass(t);
  for (const [name, assistance, expected] of [
    ['open', 'open', mode('open_study', 'assignment_override')],
    ['guided', 'guided_only', mode('guided_only', 'assignment_override')],
    ['socratic', 'socratic_only', mode('guided_only', 'assignment_override')],
    ['closed', 'closed_book_disabled', locked('assignment_closed')],
    ['default', null, locked('assignment_closed')],
  ]) {
    const run = await paper(room, 'upper_' + name, { assistance });
    await policy(room, run, 'assignment', 'open_study');
    assert.deepEqual(room.access(run).ai.companion, expected);
    for (const channel of channels) await t.test(name + ' ' + channel, () => exercise(room, run, channel, expected));
    if (name === 'open') {
      const permitted = await native(room, run);
      assert.equal(permitted.status, 200);
      assert.ok(permitted.data.key);
      assert.equal(JSON.stringify(permitted.data.context).includes(secret), false);
    }
  }
});

test('A02 伴学必须绑定本人的实际场次和题目，不能改取其他人或无场次的材料', async t => {
  const room = await aiClass(t);
  const mine = await paper(room, 'my_task');
  const other = await paper(room, 'peer_task', { id: room.peer });
  for (const [label, run] of [
    ['同班其他学生', other],
    ['不存在的作答', { ...mine, attemptId: randomUUID() }],
    ['无此题', { ...mine, questionId: 'q_not_found' }],
    ['没有作答依据', { questionId: mine.questionId }],
  ]) {
    for (const channel of channels) await t.test(label + ' ' + channel, async () => {
      const reported = await status(room, channel, run);
      const before = saved(room);
      const result = await create(room, channel, payload(run));
      assert.deepEqual({
        closed: refused(reported) || reported.data?.data?.resolution?.usable === false,
        ...denial(room, before, result),
      }, { closed: true, status: '拒绝', writes: [] });
    });
  }
  await t.test('其他学生的单卷复盘拒绝预览和创建', async () => {
    for (const channel of channels) {
      await mustRefuse(room, () => preview(room, channel, other));
      await mustRefuse(room, () => createReview(room, channel, review(other, 'no_preview')));
    }
  });
});

test('A02 硬截止、延期和交卷待判都不能将闭卷变成开放伴学', async t => {
  const room = await aiClass(t);
  const run = await paper(room, 'closed_clock', { assistance: 'closed_book_disabled', deadlineMs: instant + 1000 });
  const check = async (name, phase) => {
    const access = room.access(run);
    assert.equal(access.phase, phase);
    assert.equal(access.ai.companion.usable, false);
    assert.equal(access.ai.canReview, false);
    for (const channel of channels) await t.test(name + ' ' + channel, async () => {
      const response = ok(await status(room, channel, run));
      const before = saved(room);
      const task = await create(room, channel, payload(run));
      assert.deepEqual({
        usable: response.resolution.usable, completed: response.completed, ...denial(room, before, task),
      }, { usable: false, completed: false, status: '拒绝', writes: [] });
    });
  };
  await check('作答中', 'IN_PROGRESS');
  t.mock.timers.setTime(instant + 1000);
  await check('到点', 'LOCKED_EXPIRED');
  await room.request(teacher, '/write', {
    run: run.runId, nonce: 'postpone', command: { type: 'extend', newDeadlineMs: instant + 60_000 },
  });
  await check('个人延期', 'IN_PROGRESS');
  await submit(room, run, [choice, explanation]);
  await check('已封卷待判', 'SUBMITTED_FROZEN');
  await release(room, run);
  await check('班级已发起放榜仍有手批', 'SUBMITTED_FROZEN');
  await t.test('学生不能借量表批阅的目的标记绕过闭卷', async () => {
    const input = { ...payload(run), purpose: 'rubric_opinion' };
    await mustRefuse(room, () => create(room, 'rest', input));
  });
  await t.test('交卷待批时原生学生提案也必须关闭', () => mustRefuse(room, () => native(room, run)));
  await markHalf(room, run);
  assert.equal(room.access(run).ai.canReview, true);
  room.service.pauseRegrades();
  try {
    await withdraw(room, run);
    await check('撤榜待重判', 'SUBMITTED_FROZEN');
    await publishAgain(room, run);
    assert.equal(room.access(run).ai.canReview, true);
  } finally {
    room.service.resumeRegrades();
  }
});

test('A02 闭卷自动重判再放榜后只允许新版复盘，普通伴学仍关闭', async t => {
  const room = await aiClass(t);
  const run = await paper(room, 'closed_regrade', { assistance: 'closed_book_disabled' });
  await submit(room, run, [choice, explanation]);
  await release(room, run);
  await markHalf(room, run);
  assert.equal(room.access(run).ai.canReview, true);
  const first = ok(await preview(room, 'portal', run));
  assert.ok(first.opaquePreviewVersion);
  // 请求回执记录撤榜瞬间。此后按实际放榜状态读，正常调度可能已完成。
  const replacement = { ...questions[0], answers: { kind: 'choice', index: 0 } };
  const { data } = await room.request(teacher, '/teacher/errata', {
    entityId: run.entityId, runs: [run.runId], slot: 0, nonce: 'auto_withdraw',
    newDescriptor: { type: 'lecture', title: '测验', stemMd: '题干', questions: [replacement, questions[1]] },
  });
  assert.equal(data.ok, true);
  assert.deepEqual(data.results, [{
    runId: run.runId, phaseAfterErrata: 'SUBMITTED_FROZEN', immediateAckPhase: 'SUBMITTED_FROZEN',
  }]);
  await t.waitFor(() => assert.equal(room.access(run).phase, 'RELEASED'), { interval: 25, timeout: 5000 });
  assert.equal(room.access(run).ai.canReview, true);
  for (const channel of channels) {
    const reported = ok(await status(room, channel, run));
    assert.deepEqual([reported.completed, reported.resolution.usable], [true, false]);
    await mustRefuse(room, () => create(room, channel, payload(run)));
    await mustRefuse(room, () => createReview(room, channel, review(run, first.opaquePreviewVersion)));
    const latest = ok(await preview(room, channel, run));
    assert.ok(latest.opaquePreviewVersion);
    assert.notEqual(latest.opaquePreviewVersion, first.opaquePreviewVersion);
    const task = ok(await createReview(room, channel, review(run, latest.opaquePreviewVersion))).task;
    assert.equal(task.attemptId, run.attemptId);
  }
});
