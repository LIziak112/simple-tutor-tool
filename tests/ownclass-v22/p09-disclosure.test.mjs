import assert from 'node:assert/strict';
import test from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { events, kinds, student, teacher, portalCommands } from './fixtures/p05-service-bench.mjs';
import { learner, portal } from './fixtures/p07-ledger-room.mjs';
import { pendingPair, choice, explanation, release, submit, markHalf, issue, classroom } from './fixtures/p08-settlement.mjs';
import { assignment, author, begin, exam, instant, kernel, phase, query, runStatus } from './fixtures/p09-exam.mjs';

const my = (room, path, body) => room.request(student, path, body).then(response => response.data);
async function surfaces(room, run) {
  const { runId, entityId } = run;
  const context = '/api/student/attempts/' + runId;
  return {
    native: await my(room, '/view', { run: runId }),
    interaction: await phase(room, run),
    view: await kernel(room, run, 'view'),
    bootstrap: await kernel(room, run, 'bootstrap'),
    session: await my(room, assignment(run, 'session')),
    history: await query(room, 'student.records'),
    context: await query(room, 'student.attemptContext', { attemptId: runId }),
    detail: await my(room, context + '/context'),
    review: await my(room, context + '/review-facts'),
    assignments: await query(room, 'student.assignments'),
    wrong: await query(room, 'student.wrongQuestions'),
    gaps: await my(room, '/facets/gaps', {}),
    snapshot: await my(room, '/portal/snapshot', {}),
    scores: await my(room, '/scores', { entity: entityId }),
  };
}
async function pairedClassroom(room, index) {
  const [run] = await issue(room, 'same', { index, referenceMd: '手批参考仅教师可见' + index });
  const [anchor] = await issue(room, 'anchor');
  await begin(room, anchor);
  const before = {
    interaction: await phase(room, run),
    session: await my(room, assignment(run, 'session')),
    snapshot: await my(room, '/portal/snapshot', {}),
    records: await query(room, 'student.records'),
  };
  const open = await begin(room, run);
  const commands = [];
  for (const [i, value] of ['1', explanation.answer.body].entries()) {
    const [, delivery] = portalCommands({ runId: run.runId, nodeId: 'node_' + i, slotId: 'slot_0' }, value);
    commands.push(await portal(room, { ...delivery, operationId: 'deliver_' + i }));
  }
  const active = await surfaces(room, run);
  const sealed = await my(room, assignment(run, 'submit'), { runId: run.runId });
  const waiting = await surfaces(room, run);
  await release(room, run);
  const pending = await surfaces(room, run);
  const management = await kernel(room, run, 'bootstrap', teacher);
  await room.restart();
  const restarted = await surfaces(room, run);
  await markHalf(room, run);
  const released = await surfaces(room, run);
  return { before, open, commands, active, sealed, waiting, pending, management, restarted, released };
}

// 两个独立课堂共用相同的公开题面、编号、操作号和服务器时钟。保留正文内所有版本号和数组顺序。
function changed(a, b, path = '') {
  if (a === b) return [];
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return [path];
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].flatMap(key => changed(a[key], b[key], path + '.' + key));
}

function hidden(view) {
  assert.equal(view.summary ?? null, null, '不能提前显示汇总');
  for (const node of Object.values(view.nodes)) {
    assert.deepEqual(node.feedback?.verdictFields ?? {}, {});
    assert.deepEqual(node.feedback?.unitVerdicts ?? [], []);
    assert.deepEqual(node.feedback?.assets ?? {}, {});
  }
}

function privateHistory(row) {
  assert.equal(row.answersReleased, false);
  assert.equal(row.score ?? null, null);
  assert.equal(row.resultCounts ?? null, null);
  assert.equal(row.wrongCount ?? null, null);
}

test('K06 同一作答仅私有答案变化，学生所有未授权输出必须一致', async t => {
  const left = await pairedClassroom(await exam(t), 0);
  const right = await pairedClassroom(await classroom(t), 1);
  await t.test('未开、进行中、封卷各阶段的门户快照不因私有答案改变内容修订', () => {
    assert.deepEqual(['before', 'active', 'waiting', 'pending', 'restarted'].flatMap(stage =>
      changed(left[stage].snapshot, right[stage].snapshot, stage)), []);
  });
  await t.test('初始读取、开场回执、逐题提交和封卷响应没有受控结果', () => {
    assert.equal(left.before.interaction.phase, 'NOT_STARTED');
    assert.equal(left.before.session.data.attempt, null);
    for (const name of ['session', 'interaction', 'records']) assert.deepEqual(left.before[name], right.before[name]);
    for (const name of ['open', 'commands', 'sealed']) assert.deepEqual(changed(left[name], right[name], name), []);
    for (const world of [left, right]) {
      hidden(world.open.view);
      world.commands.forEach(command => hidden(command.view));
      hidden(world.sealed.data.view);
      assert.equal(world.active.interaction.phase, 'IN_PROGRESS');
      assert.equal(world.waiting.interaction.phase, 'SUBMITTED_FROZEN');
    }
  });
  for (const [label, keys] of [
    ['原生视图、互动工作区及错题刻面', ['native', 'interaction', 'gaps', 'scores']],
    ['初始化、刷新与作业会话', ['bootstrap', 'view', 'session']],
    ['历史顺序与作业列表', ['history', 'assignments']],
    ['门户详情、专用详情与复盘材料', ['context', 'detail', 'review']],
    ['错题列表的成员、次序和正文', ['wrong']],
  ]) {
    await t.test(label + '在作答、封卷、班级放榜和重启后均不泄露待判卷', () => {
      const paths = ['active', 'waiting', 'pending', 'restarted'].flatMap(stage =>
        keys.flatMap(key => changed(left[stage][key], right[stage][key], stage + '.' + key)));
      assert.deepEqual(paths, []);
    });
  }
  await t.test('班级放榜不替代本卷 RELEASED，原答与公开题面仍可重读', () => {
    for (const world of [left, right]) {
      for (const snapshot of [world.waiting, world.pending, world.restarted]) {
        assert.equal(snapshot.interaction.phase, 'SUBMITTED_FROZEN');
        assert.equal(snapshot.interaction.effectiveReleased, false);
        assert.deepEqual(snapshot.bootstrap.publicItems.map(item => item.publicPayload.stemMd),
          ['哪一个数满足等式？', '请说明移项的理由。']);
        assert.equal(snapshot.view.nodes.node_1.attempts[0].deliveries[0].entries[0].payload.value, explanation.answer.body);
        assert.equal(snapshot.history.records.length, 2);
        hidden(snapshot.view);
        hidden(snapshot.bootstrap.initialView);
        hidden(snapshot.session.data.attempt.view);
        privateHistory(snapshot.context);
        privateHistory(snapshot.detail.data);
        assert.deepEqual(snapshot.wrong.questions, []);
      }
    }
  });
  await t.test('教师管理可核两份不同裁决，末笔放榜后学生本人能看见对应原答案', () => {
    for (const [index, world] of [left, right].entries()) {
      assert.equal(world.released.interaction.phase, 'RELEASED');
      assert.equal(world.released.context.answersReleased, true);
      for (const view of [world.management.initialView, world.released.view, world.released.bootstrap.initialView]) {
        const { node_0: first, node_1: second } = view.nodes;
        assert.equal(first.feedback.assets.referenceAnswer.index, index);
        assert.equal(first.feedback.verdictFields.score, index);
        assert.equal(second.feedback.assets.referenceAnswer.referenceMd, '手批参考仅教师可见' + index);
        assert.equal(view.summary.numerator, index);
      }
    }
  });
});

test('K06 原生交卷保持原始答案私有，带班和无班级的两套答案分开比对', async t => {
  const room = await exam(t);
  for (const withCohort of [true, false]) {
    const pair = await pendingPair(room, { withCohort });
    for (const [index, { run, receipt }] of pair.entries()) {
      assert.deepEqual(receipt.autoGraded, [{ slot: 0 }]);
      assert.equal(receipt.view.phase, 'SUBMITTED_FROZEN');
      assert.equal(receipt.view.effectiveReleased, false);
      assert.equal(receipt.view.slots.every(slot => slot.bp == null), true);
      assert.doesNotMatch(JSON.stringify(receipt), /仅教师可见的参照答案|referenceAnswer|verdictFields/);
      const initial = await kernel(room, run, 'bootstrap', teacher);
      assert.equal(initial.initialView.nodes.node_0.feedback.verdictFields.score, index);
      if (withCohort) await release(room, run);
      await t.test(run.runId + ' 交卷待判刷新', async () => hidden((await kernel(room, run, 'bootstrap')).initialView));
    }
  }
});

const mixed = [
  { type: 'choice', stemMd: '选择一项', options: ['甲', '乙'], answers: { kind: 'choice', index: 1 } },
  { type: 'response', stemMd: '写出理由', answers: { kind: 'response', referenceMd: '仅供教师参考的例子' } },
];

test('K06 只在获准的练习槽反馈，不披露其他槽和整卷', async t => {
  const room = await exam(t);
  const [run] = await author(room, 'per_slot', {
    questions: mixed, type: 'lecture', kinds: ['auto', 'manual'],
    policy: { disclosure: 'on_cohort_release', allowPerQuestionFeedback: true },
  });
  const started = await begin(room, run, 'per_question');
  assert.equal(started.feedbackMode, 'per_question');
  hidden(started.view);
  const [, input] = portalCommands({ runId: run.runId, nodeId: 'node_0', slotId: 'slot_0' }, '1');
  const response = await portal(room, input);
  for (const view of [response.view, await kernel(room, run, 'view'), (await kernel(room, run, 'bootstrap')).initialView]) {
    assert.equal(view.nodes.node_0.feedback.verdictFields.score, 1);
    assert.equal(view.nodes.node_0.feedback.assets.referenceAnswer.index, 1);
    assert.equal(view.nodes.node_1.feedback ?? null, null);
    assert.equal(view.summary ?? null, null);
    assert.doesNotMatch(JSON.stringify(view), /仅供教师参考的例子/);
  }
});

test('K06 到点和交卷即公开不能越过未决手批题', async t => {
  const room = await exam(t);
  const runs = [];
  for (const disclosure of ['on_cohort_release', 'immediate_after_seal']) {
    const [run] = await author(room, disclosure, {
      questions: mixed, type: 'lecture', kinds: ['auto', 'manual'], policy: { disclosure }, deadlineMs: instant + 1000,
    });
    await submit(room, run, [choice, explanation]);
    runs.push(run);
  }
  for (const elapsed of [999, 1000, 1001]) {
    t.mock.timers.setTime(instant + elapsed);
    for (const run of runs) await t.test(run.cohortId + ' 截止差值 ' + (elapsed - 1000) + ' 毫秒', async () => {
      assert.equal(runStatus(room, run).phase, 'SUBMITTED_FROZEN');
      hidden(await kernel(room, run, 'view'));
      privateHistory(await query(room, 'student.attemptContext', { attemptId: run.runId }));
    });
  }
});


async function grade(room, run, nonce, grades, publish = false) {
  const { data } = await room.request(teacher, '/teacher/grade-and-release', {
    run: run.runId, nonce, grades, release: publish,
  });
  assert.equal(data.ok, true);
  return data;
}

const transitions = (room, run) => kinds(events(room.db, run.runId)).filter(kind => kind.startsWith('Govern.Run'));

test('K06 教师已发起放榜时两道手批各有一笔在途，末笔前不得显示第一笔', async t => {
  const room = await exam(t);
  for (const first of [0, 1]) {
    const [run] = await issue(room, 'double_' + first, { manualOnly: true });
    await submit(room, run, [{ slot: 0, answer: { kind: 'response', body: '等式左右相等。' } }, explanation]);
    await release(room, run);
    const apply = slot => grade(room, run, 'manual_' + slot, [{ slot, bp: slot === 0 ? 10000 : 5000 }]);
    const firstAck = await apply(first);
    assert.equal(firstAck.phase, 'SUBMITTED_FROZEN');
    assert.equal((await phase(room, run, teacher)).slots[first].bp, first === 0 ? 10000 : 5000);
    assert.deepEqual(transitions(room, run), []);
    await t.test('第 ' + (first + 1) + ' 题先判，另一笔仍待评', async () => {
      hidden(await kernel(room, run, 'view'));
      privateHistory(await query(room, 'student.attemptContext', { attemptId: run.runId }));
    });
    await t.test('第 ' + (2 - first) + ' 题末笔到账后只放榜一次', async () => {
      const lastAck = await apply(1 - first);
      assert.equal(lastAck.phase, 'RELEASED');
      assert.deepEqual(await apply(1 - first), lastAck);
      assert.deepEqual(transitions(room, run), ['Govern.RunReleased']);
      assert.deepEqual((await phase(room, run)).slots.map(slot => slot.bp), [10000, 5000]);
      assert.equal((await kernel(room, run, 'view')).summary.numerator, 1);
    });
  }
});

const samples = [
  {
    questions: [{ kind: 'choice', stemMd: 'Q1', answer: 'B' }, { kind: 'numeric', stemMd: 'Q2', answer: 5, tolerance: 0 }],
    answers: ['A', 5], revised: 'A',
  },
  {
    questions: [
      { kind: 'choice', stemMd: 'Q1', answer: 0 }, { kind: 'multi', stemMd: 'Q2', answer: ['A', 'C'] },
      { kind: 'judge', stemMd: 'Q3', answer: false }, { kind: 'numeric', stemMd: 'Q4', answer: -14.625, tolerance: 0.125 },
    ],
    answers: ['B', ['A', 'C'], false, -14.5], revised: 1,
  },
];

const routes = ['cache', 'mcp', 'zip'];
async function outputs(room, run, scores) {
  assert.deepEqual(await my(room, '/scores', { entity: run.entityId }), scores);
  for (const route of routes) {
    const chunks = [];
    await room.svc.core.output(learner, run.entityId, route)(bytes => chunks.push(bytes));
    const data = Buffer.concat(chunks);
    if (route !== 'zip') {
      assert.deepEqual(JSON.parse(data.toString()), scores);
      continue;
    }
    // 与 G3 读取同一份导出，直接解开唯一 scores.json 文件，避免依赖外部 Python。
    assert.equal(data.readUInt32LE(0), 0x04034b50);
    assert.equal(data.readUInt16LE(8), 8);
    const end = 30 + data.readUInt16LE(26);
    assert.equal(data.toString('utf8', 30, end), 'scores.json');
    const start = end + data.readUInt16LE(28);
    const raw = inflateRawSync(data.subarray(start, start + data.readUInt32LE(18)));
    assert.deepEqual(JSON.parse(raw.toString()), scores);
  }
}

async function amend(room, run, questions, revised) {
  const { data } = await room.request(teacher, '/teacher/errata', {
    runs: [run.runId], entityId: run.entityId, nonce: 'revise_' + run.runId, slot: 0,
    newDescriptor: {
      type: 'practice', title: '测验', stemMd: '题干',
      questions: questions.map((q, i) => i === 0 ? { ...q, answer: revised } : q),
    },
  });
  assert.equal(data.ok, true);
  assert.deepEqual(data.results, [{
    runId: run.runId, phaseAfterErrata: 'SUBMITTED_FROZEN', immediateAckPhase: 'SUBMITTED_FROZEN',
  }]);
}

test('K06 两题与四题卷各自覆盖未放榜、正式放榜、勘误撤榜和再放榜', async t => {
  const room = await exam(t);
  for (const { questions, answers, revised } of samples) {
    for (const grouped of [false, true]) {
      const count = questions.length;
      const label = count + ' 题' + (grouped ? '有班级' : '无班级');
      const [run] = await author(room, 'paper_' + count + '_' + grouped, {
        questions, policy: grouped ? { disclosure: 'on_cohort_release' } : null,
      });
      const receipt = await submit(room, run, answers.map((answer, slot) => ({ slot, answer })));
      assert.equal(receipt.view.phase, 'SUBMITTED_FROZEN');
      assert.deepEqual(receipt.autoGraded, answers.map((_, slot) => ({ slot })));
      const bp = answers.map((_, slot) => slot === 0 ? 0 : 10000);
      assert.deepEqual((await phase(room, run, teacher)).slots.map(s => s.bp), bp);
      await outputs(room, run, []);
      await t.test(label + ' 未放榜初始化', async () => hidden((await kernel(room, run, 'bootstrap')).initialView));
      await grade(room, run, 'publish', [], true);
      assert.equal((await phase(room, run)).phase, 'RELEASED');
      assert.equal((await kernel(room, run, 'view')).summary.numerator, count - 1);
      await outputs(room, run, [count === 2 ? 5000 : 7500]);
      const queued = routes.map(route => room.svc.core.output(learner, run.entityId, route));
      room.svc.pauseRegrades();
      try {
        await amend(room, run, questions, revised);
        await t.test(label + ' 撤榜前排队的旧输出不得发送，最新分数及导出为空', async () => {
          assert.equal(runStatus(room, run).phase, 'SUBMITTED_FROZEN');
          const sent = [];
          for (const output of queued) await assert.rejects(output(bytes => sent.push(bytes)));
          assert.deepEqual(sent, []);
          await outputs(room, run, []);
        });
        await t.test(label + ' 撤榜后学生刷新及历史读回', async () => {
          const view = await phase(room, run);
          assert.equal(view.effectiveReleased, false);
          assert.equal(view.slots.every(slot => slot.bp == null), true);
          hidden((await kernel(room, run, 'bootstrap')).initialView);
          privateHistory(await query(room, 'student.attemptContext', { attemptId: run.runId }));
        });
        await t.test(label + ' 末笔重评后公布新分，撤榜一次、放榜两次', async () => {
          await grade(room, run, 'regrade', [{ slot: 0, bp: 10000 }], true);
          assert.deepEqual(transitions(room, run), ['Govern.RunReleased', 'Govern.RunUnpublished', 'Govern.RunReleased']);
          assert.equal((await kernel(room, run, 'view')).summary.numerator, count);
          await outputs(room, run, [10000]);
        });
      } finally {
        room.svc.resumeRegrades();
      }
    }
  }
});

test('K06 正常调度重判两题与四题卷，再放榜后仍不能交付旧输出', async t => {
  const room = await exam(t);
  for (const { questions, answers, revised } of samples) {
    for (const grouped of [false, true]) {
      const count = questions.length;
      const label = count + ' 题' + (grouped ? '有班级' : '无班级');
      await t.test(label + ' 自动重判只替换首槽的有效评价并保留旧版本', async sub => {
        const [run] = await author(room, 'scheduled_' + count + '_' + grouped, {
          questions, policy: grouped ? { disclosure: 'on_cohort_release' } : null,
        });
        await submit(room, run, answers.map((answer, slot) => ({ slot, answer })));
        await grade(room, run, 'publish', [], true);
        const before = count === 2 ? 5000 : 7500;
        await outputs(room, run, [before]);
        const queued = routes.map(route => room.svc.core.output(learner, run.entityId, route));
        const original = events(room.db, run.runId);
        const lock = room.db.prepare('SELECT * FROM snapshot_locks WHERE lock_id=?');
        const originalLock = lock.get(run.lockId);
        assert.equal(originalLock.errata_epoch, 1);
        await amend(room, run, questions, revised);
        // 等真实调度完成。读口必须拒绝在首次放榜时取得的权限，即使此刻已重新放榜。
        await sub.waitFor(() => assert.equal(runStatus(room, run).phase, 'RELEASED'), { interval: 25, timeout: 5000 });
        const sent = [];
        for (const output of queued) await assert.rejects(output(bytes => sent.push(bytes)));
        assert.deepEqual(sent, []);
        const status = runStatus(room, run);
        assert.equal(status.slots[0].pendingRegrade, undefined);
        assert.deepEqual(status.slots.map(slot => slot.bp), answers.map(() => 10000));
        assert.deepEqual(lock.get(run.lockId), originalLock);
        const correctedLock = lock.get(status.slots[0].versionId);
        assert.equal(correctedLock.errata_epoch, 2);
        assert.notEqual(correctedLock.rev, originalLock.rev);
        const history = events(room.db, run.runId);
        assert.deepEqual(history.slice(0, original.length), original);
        assert.deepEqual(kinds(history.slice(original.length)), [
          'Govern.Errata', 'Govern.RunUnpublished', 'Evaluate', 'Govern.RunReleased',
        ]);
        assert.deepEqual(transitions(room, run), ['Govern.RunReleased', 'Govern.RunUnpublished', 'Govern.RunReleased']);
        const rows = history.map(row => ({ ...row, skeleton: JSON.parse(row.skeleton_json) }));
        const firstAnswer = rows.find(row => row.skeleton.kind === 'Attempt' && row.skeleton.slot === 0);
        const marks = rows.filter(row => row.skeleton.kind === 'Evaluate' && row.skeleton.slot === 0);
        assert.deepEqual(marks.map(row => [row.errata_epoch, row.skeleton.parentSeqs, row.actor_role, row.bp]), [
          [1, [firstAnswer.seq], 'deterministic', 0], [2, [firstAnswer.seq], 'deterministic', 10000],
        ]);
        assert.deepEqual(rows.filter(row => row.skeleton.kind === 'Govern.RunReleased').map(row => row.bp), [before, 10000]);
        const result = await query(room, 'student.attemptContext', { attemptId: run.runId });
        assert.deepEqual([result.runId, result.answersReleased, result.score], [run.runId, true, 100]);
        assert.equal((await kernel(room, run, 'view')).summary.numerator, count);
        await outputs(room, run, [10000]);
      });
    }
  }
});
