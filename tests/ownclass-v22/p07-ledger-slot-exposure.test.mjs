import assert from 'node:assert/strict';
import test from 'node:test';
import { portalCommands, readView, student, teacher } from './fixtures/p05-service-bench.mjs';
import { classroom, evidence, portal } from './fixtures/p07-ledger-room.mjs';

const questions = [
  { kind: 'choice', stemMd: '选择第二项。', answer: 'B' },
  { kind: 'numeric', stemMd: '二加三是多少？', answer: 5, tolerance: 0 },
];

for (const [hinted, expected] of [[null, [0, 0]], [0, [2, 0]], [1, [0, 2]]]) {
  const scene = hinted === null ? '未看提示' : '仅看第' + (hinted + 1) + '题提示';
  test('P07 ' + scene + '，重启后倒序交卷的作答、裁定和页面均按本题记录暴露', async t => {
    const room = await classroom(t);
    const run = 'two_items';
    const entityId = 'practice';
    const lockId = 'locked_practice';
    const descriptor = { type: 'practice', title: '两题练习', stemMd: '依次作答。', questions };
    const author = await room.request(teacher, '/teacher/author', {
      entities: [{ id: entityId, descriptor }],
      locks: [{ entityId, lockId, weights: [5000, 5000] }],
      runs: [{ runId: run, studentId: student, lockId, entityId, kinds: ['auto', 'auto'] }],
    });
    assert.deepEqual(author.data.createdRuns, [run]);
    const { data } = await room.request(student, '/api/kernel/runs/' + run + '/bootstrap');
    const nodes = data.value.spec.nodes;
    assert.deepEqual(nodes.map(n => n.nodeId), ['node_0', 'node_1']);
    if (hinted !== null) {
      const { nodeId, slots } = nodes[hinted];
      const [hint] = portalCommands({ runId: run, nodeId, slotId: slots[0].slotId });
      const { fact } = await portal(room, hint);
      assert.equal(fact.observationType, 'hint');
    }
    await room.restart();
    const answers = [{ slot: 1, response: 5 }, { slot: 0, response: 'B' }];
    const { data: submitted } = await room.request(student, '/exam/submit', {
      run, nonce: 'reverse', answers, seal: true,
    });
    assert.equal(submitted.view.phase, 'SUBMITTED_FROZEN');
    const attempts = evidence(room.db, run, 'Attempt');
    const grades = evidence(room.db, run, 'Evaluate');
    assert.deepEqual(attempts.map(e => e.skeleton.slot), [1, 0]);
    assert.equal(grades.length, 2);
    const observations = evidence(room.db, run, 'ObserveAid');
    const view = await readView(room, run);
    const records = [];
    for (const [slot, { nodeId }] of nodes.entries()) {
      const attempt = attempts.find(e => e.skeleton.slot === slot);
      const grade = grades.find(e => e.skeleton.slot === slot);
      assert.deepEqual([grade.bp, grade.skeleton.parentSeqs], [10000, [attempt.seq]]);
      const row = room.db.prepare("SELECT content FROM oc_pages WHERE run=? AND slot=? AND layer='exam'").get(run, slot);
      const { deliveries } = JSON.parse(row.content);
      assert.equal(deliveries.length, 1);
      const shown = view.nodes[nodeId].attempts[0].deliveries[0];
      assert.equal(shown.factId, deliveries[0].factId);
      const rollup = await room.request(teacher, '/exam/rollup', { run, slot });
      records.push({
        attempt: attempt.skeleton.envelope.exposure, grade: grade.skeleton.envelope.exposure,
        page: deliveries[0].isPostReveal, view: shown.isPostReveal, rollup: rollup.data.hadPostRevealOnly,
      });
    }
    assert.deepEqual({
      observations: observations.map(e => [e.skeleton.slot, e.skeleton.envelope.exposure]), records,
    }, {
      observations: hinted === null ? [] : [[hinted, 2]],
      records: expected.map(level => ({
        attempt: level, grade: level, page: level === 2, view: level === 2, rollup: level === 2,
      })),
    });
  });
}
