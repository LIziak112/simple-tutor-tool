import assert from 'node:assert/strict';
import { writeSync } from 'node:fs';
import { openClass, student, teacher } from './p05-service-bench.mjs';
import { choice, issue, peer, publish, submit } from './p11-exam.mjs';

export const entityId = 'embedded';

// 旧教材把题直接嵌在正文中，勘误后需要异步重判。
const book = index => ({ type: 'lecture', stemMd: '数的比较', questions: [choice('哪个数更小？', index)] });
export const correction = runs => ({ entityId, runs, slot: 0, descriptor: book(0) });

export async function prepareExam(room, both = false) {
  const roster = [['first', student, 1]];
  if (both) roster.push(['second', peer, 0]);
  await issue(room, entityId, book(1), roster);
  for (const [run, id, index] of roster) {
    await submit(room, run, [index], id);
    await publish(room, run);
  }
}

export async function correct(room, runs = ['first']) {
  const { data } = await room.request(teacher, '/teacher/errata', { nonce: 'repair', ...correction(runs) });
  assert.equal(data.ok, true);
  assert.deepEqual(data.results, runs.map(runId => ({
    runId, phaseAfterErrata: 'SUBMITTED_FROZEN', immediateAckPhase: 'SUBMITTED_FROZEN',
  })));
}

if (import.meta.main) {
  const room = await openClass();
  await prepareExam(room);
  room.svc.pauseRegrades();
  await correct(room);
  writeSync(1, room.dir);
  // 模拟勘误已提交，重判尚未开始时进程退出，不调用服务的正常关闭流程。
  process.exit(73);
}
