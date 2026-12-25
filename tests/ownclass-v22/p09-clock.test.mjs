import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { assertDelivery, events, kinds, student, teacher, portalCommands } from './fixtures/p05-service-bench.mjs';
import { evidence, owner, portal, snapshot, write } from './fixtures/p07-ledger-room.mjs';
import { peer, release } from './fixtures/p08-settlement.mjs';
import { draft, openDraftRoom, student as draftStudent } from './fixtures/p07-draft-room.mjs';
import { assignment, author, begin, exam, instant, kernel, phase, query, runStatus } from './fixtures/p09-exam.mjs';

const deadline = instant + 1000;
const later = deadline + 60_000;
const questions = [
  { type: 'response', stemMd: '解释等式的第一步。' },
  { type: 'response', stemMd: '解释等式的第二步。' },
];
const paper = (room, name, students = [student]) => author(room, name, {
  type: 'lecture', questions, kinds: ['manual', 'manual'], deadlineMs: deadline, students,
});
const target = (run, i = 0) => ({ runId: run.runId, nodeId: 'node_' + i, slotId: 'slot_0' });
const commands = run => '/api/kernel/runs/' + run.runId + '/commands';
const drafts = run => '/api/kernel/runs/' + run.runId + '/answer-drafts/node_0/slot_0';
const extend = (room, run, nonce, newDeadlineMs = later) => room.request(teacher, '/teacher/reopen-expired', {
  run: run.runId, nonce, newDeadlineMs,
}).then(reply => reply.data);

function amendment(run, view, value) {
  const node = view.nodes.node_0;
  const { runId, nodeId, slotId } = target(run);
  assert.ok(node.currentOpenAttemptId);
  const amendsDeliveryId = node.activeAmendTargetsBySlot[slotId];
  assert.ok(amendsDeliveryId);
  return {
    kind: 'submit_delivery', operationId: 'amend_' + value, runId, nodeId,
    attemptIntent: { mode: 'continue', attemptId: node.currentOpenAttemptId },
    entries: [{ slotId, amendsDeliveryId, payload: { kind: 'scalar', value } }],
  };
}

function changes(db, before) {
  const after = snapshot(db);
  return Object.keys(before).filter(table => !isDeepStrictEqual(before[table], after[table]));
}

async function unchanged(room, action) {
  const before = snapshot(room.db);
  const result = await action();
  assert.deepEqual(changes(room.db, before), []);
  return result;
}

async function requestStatus(room, id, path, body) {
  try {
    await room.request(id, path, body);
    return 200;
  } catch (error) {
    // 共享服务夹具会对 HTTP 状态断言，解析失败和其他异常必须原样抛出。
    if (!(error instanceof assert.AssertionError) || error.expected !== 200 || !Number.isInteger(error.actual)) throw error;
    return error.actual;
  }
}

async function denied(room, id, path, body, expected = [403, 409]) {
  const before = snapshot(room.db);
  const status = await requestStatus(room, id, path, body);
  assert.deepEqual({ status: expected.includes(status) ? '拒绝' : status, changed: changes(room.db, before) },
    { status: '拒绝', changed: [] });
}

const session = (room, run) => room.request(student, assignment(run, 'session')).then(r => r.data.data);
const start = (room, run) => room.request(student, assignment(run, 'attempt'), {
  workflowVersion: 1, feedbackMode: 'after_attempt', redo: false,
}).then(r => r.data.data);

function opening(room, run, at) {
  assert.deepEqual(evidence(room.db, run.runId, 'Govern').map(row => JSON.parse(row.payload).body.cmd.type), ['begin']);
  const meta = room.db.prepare("SELECT content FROM oc_pages WHERE run=? AND slot=-1 AND layer='meta'").get(run.runId);
  assert.ok(meta, '显式开始必须保存本场的开始时间和反馈模式');
  assert.equal(JSON.parse(meta.content).startedAt, new Date(at).toISOString());
  assert.equal(JSON.parse(meta.content).feedbackMode, 'after_attempt');
  assert.equal(runStatus(room, run).phase, 'IN_PROGRESS');
  assert.deepEqual(kinds(events(room.db, run.runId)), ['Govern']);
}

test('K07 新卷单独打开并重复读取，任何 GET 都不能开始作答或写入', async t => {
  const room = await exam(t);
  for (const key of ['session', 'draft', 'view', 'bootstrap']) {
    const [run] = await paper(room, 'read_' + key);
    await t.test(key + ' 首次及重复读取', async () => {
      const read = () => {
        if (key === 'session') return session(room, run);
        if (key === 'draft') return room.request(student, drafts(run)).then(r => r.data.data);
        return kernel(room, run, key);
      };
      const before = snapshot(room.db);
      const first = await read();
      const firstWrites = changes(room.db, before);
      const second = await unchanged(room, read);
      assert.deepEqual(second, first);
      assert.deepEqual({ phase: runStatus(room, run).phase, firstWrites }, { phase: 'NOT_STARTED', firstWrites: [] });
      assert.equal((await session(room, run)).attempt, null);
      assert.deepEqual((await phase(room, run)).allowedCommands, ['begin']);
      if (key === 'draft') assert.deepEqual(first, { revision: 0, value: null });
    });
  }
});

test('K07 作业页面读取会话、点开始、初始化和首笔提交，每一步只写本次事实', async t => {
  const room = await exam(t);
  const [run] = await paper(room, 'click_start');
  const { runId } = run;
  assert.equal((await unchanged(room, () => session(room, run))).attempt, null);
  t.mock.timers.setTime(instant + 20);
  const [first, repeated] = await Promise.all([start(room, run), start(room, run)]);
  assert.deepEqual(first, repeated);
  assert.equal(first.runId, runId);
  assert.equal(first.allowedActions.submit, true);
  opening(room, run, instant + 20);
  t.mock.timers.setTime(instant + 40);
  const current = await unchanged(room, async () => {
    assert.deepEqual(await start(room, run), first);
    assert.equal((await session(room, run)).attempt.attemptId, first.attemptId);
    const boot = await kernel(room, run, 'bootstrap');
    assert.equal(boot.runId, runId);
    assert.deepEqual(boot.initialView, await kernel(room, run, 'view'));
    return boot.initialView.nodes.node_0;
  });
  assert.ok(current.allowedCommands.includes('submit_delivery'));
  const [, delivery] = portalCommands(target(run), '第一步是等式两侧同时减一。');
  const answer = await portal(room, delivery);
  assertDelivery(answer.view, delivery, answer.fact.factId);
  assert.deepEqual(kinds(events(room.db, runId)), ['Govern', 'Attempt']);
  assert.deepEqual((await unchanged(room, () => portal(room, delivery))).fact, answer.fact);
  await room.restart();
  await unchanged(room, async () => {
    const reopened = await start(room, run);
    assert.equal(reopened.attemptId, first.attemptId);
    assertDelivery(reopened.view, delivery, answer.fact.factId);
  });
});

test('K07 先从直接链接打开，再点开始，仍按点击时间记录唯一开场', async t => {
  const room = await exam(t);
  const [run] = await paper(room, 'link_then_start');
  await kernel(room, run, 'bootstrap');
  await kernel(room, run, 'view');
  t.mock.timers.setTime(instant + 250);
  await start(room, run);
  opening(room, run, instant + 250);
  const context = await query(room, 'student.attemptContext', { attemptId: run.runId });
  assert.equal(context.startedAt, new Date(instant + 250).toISOString());
});

test('K07 封卷后从历史记录重开、刷新、重启再看，保留场次和提交且不写账', async t => {
  const room = await exam(t);
  const [run] = await paper(room, 'history');
  const { runId, attemptId } = await start(room, run);
  const [, delivery] = portalCommands(target(run), '原答');
  const { fact } = await portal(room, delivery);
  const sealed = (await room.request(student, assignment(run, 'submit'), { runId })).data.data;
  assert.ok(sealed.submittedAt);
  for (const restart of [false, true]) {
    if (restart) await room.restart();
    await unchanged(room, async () => {
      for (let i = 0; i < 2; i += 1) {
        const attempt = (await session(room, run)).attempt;
        assert.deepEqual([attempt.runId, attempt.attemptId, attempt.submittedAt], [runId, attemptId, sealed.submittedAt]);
        const context = await room.request(student, '/api/student/attempts/' + attemptId + '/context');
        assert.equal(context.data.data.runId, runId);
        await room.request(student, '/api/student/attempts/' + attemptId + '/review-facts');
        await room.request(student, drafts(run));
        const boot = await kernel(room, run, 'bootstrap');
        assert.equal(boot.initialView.nodes.node_0.attempts[0].deliveries[0].factId, fact.factId);
        assert.deepEqual(boot.initialView, await kernel(room, run, 'view'));
      }
    });
  }
});

test('K07 实际请求提示和修改命令按能力命中本题与原交付，重发回原收据', async t => {
  const room = await exam(t);
  const [run] = await paper(room, 'edit_hint');
  const initial = await begin(room, run);
  const [hint, first] = portalCommands(target(run), '最初作答');
  assert.ok(initial.view.nodes.node_0.allowedCommands.includes('request_hint'));
  const observation = await portal(room, hint);
  assert.equal(observation.fact.observationType, 'hint');
  assert.deepEqual((await unchanged(room, () => portal(room, hint))).fact, observation.fact);
  const delivery = await portal(room, first);
  assert.ok(delivery.view.nodes.node_0.allowedCommands.includes('amend_delivery'));
  const amend = amendment(run, delivery.view, 'second');
  assert.equal(amend.entries[0].amendsDeliveryId, delivery.fact.factId);
  const revised = await portal(room, amend);
  assert.notEqual(revised.fact.factId, delivery.fact.factId);
  assert.equal(revised.fact.attemptId, amend.attemptIntent.attemptId);
  assert.deepEqual(revised.fact.entries, amend.entries);
  assert.equal(revised.view.nodes.node_0.activeAmendTargetsBySlot.slot_0, revised.fact.factId);
  assert.deepEqual(revised.view.nodes.node_1.attempts, []);
  assert.deepEqual(kinds(events(room.db, run.runId)), ['Govern', 'ObserveAid', 'Attempt', 'Attempt']);
  await room.restart();
  await unchanged(room, async () => {
    assert.deepEqual((await portal(room, hint)).fact, observation.fact);
    assert.deepEqual((await portal(room, amend)).fact, revised.fact);
  });
  await t.test('旧窗口不能再改写已经被替换的作答', () =>
    denied(room, student, commands(run), amendment(run, delivery.view, 'stale')));
});

function lockedView(view) {
  assert.equal(view.deadlinePassed, true);
  for (const node of Object.values(view.nodes)) {
    assert.deepEqual(node.allowedCommands.filter(action =>
      ['submit_delivery', 'amend_delivery', 'request_hint'].includes(action)), []);
  }
}

test('K07 服务端恰好到点即软锁，读取不落账，学生会话和工作区禁用同一组动作', async t => {
  const room = await exam(t);
  const [run] = await paper(room, 'boundary');
  await begin(room, run);
  await portal(room, portalCommands(target(run), '原文')[1]);
  t.mock.timers.setTime(deadline - 1);
  const view = await kernel(room, run, 'view');
  assert.equal(view.deadlinePassed, false);
  assert.equal(Date.parse(view.effectiveDeadline), deadline);
  assert.ok(view.nodes.node_0.allowedCommands.includes('amend_delivery'));
  assert.ok(view.nodes.node_1.allowedCommands.includes('submit_delivery'));
  for (const time of [deadline, deadline + 1]) {
    t.mock.timers.setTime(time);
    const values = await unchanged(room, async () => ({
      native: await phase(room, run),
      workspace: await kernel(room, run, 'view'),
      boot: (await kernel(room, run, 'bootstrap')).initialView,
      session: (await session(room, run)).attempt.view,
      snapshot: (await room.request(student, '/portal/snapshot', { nowMs: instant })).data,
    }));
    const when = time === deadline ? '恰好到点' : '超过一毫秒';
    await t.test(when + ' 原生互动与客户端回拨时间的门户快照', () => {
      const snapshot = values.snapshot.runs.find(row => row.runId === run.runId).interaction;
      for (const item of [values.native, snapshot]) {
        assert.equal(item.phase, 'LOCKED_EXPIRED');
        assert.deepEqual(item.allowedCommands.filter(action => ['draft', 'attempt', 'hint'].includes(action)), []);
      }
    });
    await t.test(when + ' 工作区与初始化、作业会话', () => {
      for (const item of [values.workspace, values.boot, values.session]) lockedView(item);
    });
  }
});

async function prepareWrite(room, name, action) {
  const [run] = await paper(room, name);
  const { runId } = run;
  await begin(room, run);
  const [hint, delivery] = portalCommands(target(run), '同一答案');
  if (action === '提示') return [commands(run), hint];
  if (action === '首次作答') return [commands(run), delivery];
  if (action === '修改') {
    const first = await portal(room, delivery);
    return [commands(run), amendment(run, first.view, 'update')];
  }
  if (action === '整卷入口逐题提交') {
    return ['/exam/submit', { run: runId, nonce: 'exam', answers: [{ slot: 0, answer: '同一答案' }], seal: false }];
  }
  if (action === '答题进度') return ['/draft/progress', { run: runId, slot: 0, answerText: '记录草稿', activeDeltaSec: 1 }];
  const command = action === '命令作答' ? { type: 'attempt', i: 0, answer: '同一答案' }
    : { type: 'draft', i: 0, layer: 'exam', rev: 0, text: '记录草稿' };
  return ['/write', { run: runId, nonce: 'first', command }];
}

test('K07 未执行教师过期命令时，真正的学生写入口也按服务端时钟拒绝迟交', async t => {
  const room = await exam(t);
  const actions = ['首次作答', '修改', '提示', '整卷入口逐题提交', '答题进度', '命令作答', '命令草稿'];
  const batches = [];
  for (const offset of [-1, 0, 1]) {
    const prepared = [];
    for (const [i, action] of actions.entries()) {
      prepared.push(await prepareWrite(room, 'at_' + (offset + 1) + '_' + i, action));
    }
    batches.push({ offset, prepared });
  }
  for (const { offset, prepared } of batches) {
    t.mock.timers.setTime(deadline + offset);
    await t.test('距截止 ' + offset + ' 毫秒', async () => {
      const observed = [];
      for (const [i, [path, input]] of prepared.entries()) {
        if (offset < 0) {
          const { data } = await room.request(student, path, input);
          assert.notEqual(data.ok, false, actions[i]);
          continue;
        }
        const before = snapshot(room.db);
        const status = await requestStatus(room, student, path, input);
        const changed = changes(room.db, before);
        if (![403, 409].includes(status) || changed.length) observed.push({ action: actions[i], status, changed });
      }
      assert.deepEqual(observed, []);
    });
  }
});

test('K07 未开卷已过硬截止，点击开始也不能写入开始时间或新增开场事实', async t => {
  const room = await exam(t);
  const [run] = await paper(room, 'after_deadline');
  t.mock.timers.setTime(deadline + 1);
  const status = await requestStatus(room, student, assignment(run, 'attempt'), {
    workflowVersion: 1, feedbackMode: 'after_attempt', redo: false,
  });
  assert.ok([200, 403, 409].includes(status));
  const opened = evidence(room.db, run.runId, 'Govern').filter(row => JSON.parse(row.payload).body.cmd.type === 'begin');
  const meta = room.db.prepare("SELECT content FROM oc_pages WHERE run=? AND layer='meta'").get(run.runId);
  assert.deepEqual({
    phase: (await phase(room, run)).phase, begins: opened.length, startedAt: meta && JSON.parse(meta.content).startedAt,
  }, { phase: 'LOCKED_EXPIRED', begins: 0, startedAt: undefined });
});

test('K07 草稿接口以服务器时间锁定，封卷后实际 PUT 也不得覆盖原稿', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: instant });
  const room = await openDraftRoom();
  t.after(() => room.close());
  const { core } = room.service;
  core.createCohort(owner, 'clock_draft', 'lock_manual', 'q_manual', { disclosure: 'on_cohort_release' }, deadline);
  const setup = async run => {
    core.create(owner, run, draftStudent, 'lock_manual', 'q_manual', ['manual'], { cohortId: 'clock_draft' });
    const post = type => room.request({ id: draftStudent, path: '/write' }, { run, nonce: type, command: { type } }, 'POST');
    assert.equal((await post('begin')).status, 200);
    const target = { id: draftStudent, path: drafts({ runId: run }) };
    const saved = await room.request(target, draft('draft_' + run, 0, '原稿不变'));
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.data, { revision: 1, value: '原稿不变' });
    return { post, target };
  };
  const active = await setup('active');
  const sealed = await setup('sealed');
  assert.equal((await sealed.post('seal')).body.phase, 'SUBMITTED_FROZEN');
  for (const [label, entry] of [['封卷', sealed], ['截止', active]]) {
    if (entry === active) t.mock.timers.setTime(deadline);
    await t.test(label + '后续写被拒绝且原文和版本不变', async () => {
      const before = await room.request(entry.target);
      const reply = await unchanged(room, () => room.request(entry.target, draft('update_' + (entry === active ? 'active' : 'sealed'), 1, '不可覆盖')));
      assert.equal(reply.status, 409);
      assert.equal(reply.body.ok, false);
      assert.deepEqual(await room.request(entry.target), before);
    });
  }
});

const expire = (room, run) => write(room, run.runId, 'expired', { type: 'expire' }, teacher);
const mark = (room, run) => room.request(teacher, '/teacher/grade-and-release', {
  run: run.runId, nonce: 'mark_first', grades: [{ slot: 0, bp: 5000 }], release: false,
});

test('K07 软锁期间已判槽不提前解锁，个人延期补齐解锁且只开放本人的这张卷', async t => {
  const room = await exam(t);
  const [mine, other] = await paper(room, 'cohort', [student, peer]);
  const [second] = await paper(room, 'second');
  for (const run of [mine, other, second]) await begin(room, run);
  const [hint, first] = portalCommands(target(mine), '原文');
  const submitted = await portal(room, first);
  const amend = amendment(mine, submitted.view, 'next');
  t.mock.timers.setTime(deadline + 1);
  for (const run of [mine, other, second]) await expire(room, run);
  await mark(room, mine);
  const expired = runStatus(room, mine);
  assert.equal(expired.phase, 'LOCKED_EXPIRED');
  assert.equal(expired.slots[0].bp, 5000);
  assert.equal(expired.slots[0].unlocked, false);
  await t.test('软锁后原号重试仍交付原始回执，绝不重复作答', async () => {
    const replay = await unchanged(room, () => portal(room, first));
    assert.deepEqual(replay.fact, submitted.fact);
  });
  await t.test('软锁时拒绝修改和提示，不能在回执前覆盖原判分', async () => {
    await denied(room, student, commands(mine), hint);
    await denied(room, student, commands(mine), amend);
    assert.deepEqual(runStatus(room, mine), expired);
  });
  await t.test('软锁时工作区不能留下修改和提示按钮的许可', async () => lockedView(await kernel(room, mine, 'view')));
  const untouched = [other, second].map(run => runStatus(room, run));
  const ack = await extend(room, mine, 'only_one');
  assert.equal(ack.phase, 'IN_PROGRESS');
  assert.equal(runStatus(room, mine).slots[0].unlocked, true);
  assert.equal(runStatus(room, mine).slots[1].unlocked, false);
  assert.equal(runStatus(room, mine).deadline, later);
  assert.deepEqual([other, second].map(run => runStatus(room, run)), untouched);
  const reopened = await kernel(room, mine, 'view');
  assert.equal(Date.parse(reopened.effectiveDeadline), later);
  assert.equal(reopened.deadlinePassed, false);
  assert.ok(reopened.nodes.node_1.allowedCommands.includes('submit_delivery'));
  const [, addition] = portalCommands(target(mine, 1), '延期补交');
  const { fact } = await portal(room, addition);
  assert.equal(fact.nodeId, 'node_1');
  assert.equal(runStatus(room, mine).slots[0].bp, 5000);
  for (const run of [other, second]) {
    const [, blocked] = portalCommands(target(run, 1), '未获延期');
    await denied(room, run.studentId, commands(run), blocked);
  }
  await room.restart();
  assert.deepEqual(await unchanged(room, () => extend(room, mine, 'only_one')), ack);
  assert.equal(runStatus(room, mine).deadline, later);
  assert.equal(runStatus(room, mine).slots[0].unlocked, true);
  assert.deepEqual([other, second].map(run => runStatus(room, run)), untouched);
});

test('K07 个人延期同号重发只取原回执，改截止时间必须冲突且不写', async t => {
  const room = await exam(t);
  const [run] = await paper(room, 'retry_deadline');
  await begin(room, run);
  t.mock.timers.setTime(deadline + 1);
  await expire(room, run);
  const first = await extend(room, run, 'one');
  assert.ok(Number.isSafeInteger(first.seq));
  assert.equal(runStatus(room, run).deadline, later);
  assert.deepEqual(await unchanged(room, () => extend(room, run, 'one')), first);
  await denied(room, teacher, '/teacher/reopen-expired', { run: run.runId, nonce: 'one', newDeadlineMs: later + 5000 }, [409]);
  assert.equal(runStatus(room, run).deadline, later);
});

test('K07 教师不能用延期重开已封卷、班级已放榜或个人已放榜的场次', async t => {
  const room = await exam(t);
  const [frozen] = await paper(room, 'frozen');
  const [published] = await paper(room, 'published');
  const [released] = await paper(room, 'released');
  for (const run of [frozen, published, released]) await begin(room, run);
  for (const run of [frozen, released]) {
    for (const slot of [0, 1]) await portal(room, portalCommands(target(run, slot), '已交答案')[1]);
    await room.request(student, assignment(run, 'submit'), { runId: run.runId });
  }
  await room.request(teacher, '/teacher/grade-and-release', {
    run: released.runId, nonce: 'complete', grades: [{ slot: 0, bp: 0 }, { slot: 1, bp: 10000 }], release: true,
  });
  t.mock.timers.setTime(deadline + 1);
  await expire(room, published);
  await release(room, published);
  for (const [run, expected] of [[frozen, 'SUBMITTED_FROZEN'], [published, 'LOCKED_EXPIRED'], [released, 'RELEASED']]) {
    assert.equal(runStatus(room, run).phase, expected);
    await t.test(expected + ' 不写截止豁免、事件或命令', () =>
      denied(room, teacher, '/teacher/reopen-expired', { run: run.runId, nonce: 'too_late', newDeadlineMs: later }));
    await t.test(expected + ' 不解冻演算区', async () => {
      const rev = room.db.prepare("SELECT rev FROM oc_pages WHERE run=? AND slot=0 AND layer='exam'").get(run.runId)?.rev ?? 0;
      await denied(room, student, '/write', {
        run: run.runId, nonce: 'late_exam', command: { type: 'draft', i: 0, layer: 'exam', rev, text: '迟交' },
      });
      assert.equal(runStatus(room, run).phase, expected);
    });
  }
});
