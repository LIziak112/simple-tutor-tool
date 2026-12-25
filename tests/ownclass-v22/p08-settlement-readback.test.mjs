import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { openClass, portalCommands, readView, space, student, teacher } from './fixtures/p05-service-bench.mjs';
import { portal } from './fixtures/p07-ledger-room.mjs';
import { choice, explanation, issue, markHalf, peer, release, submit } from './fixtures/p08-settlement.mjs';

async function submitInPortal(room, { studentId, runId, cohortId }) {
  const { data } = await room.request(studentId, '/api/kernel/runs/' + runId + '/bootstrap');
  assert.equal(data.ok, true);
  const { nodes } = data.value.spec;
  assert.equal(nodes.length, 2);
  for (const [i, { nodeId, slots }] of nodes.entries()) {
    const [, request] = portalCommands({ runId, nodeId, slotId: slots[0].slotId }, ['1', explanation.answer.body][i]);
    await portal(room, request, studentId);
  }
  const response = await room.request(studentId, '/api/student/assignments/' + cohortId + '/submit', { runId });
  assert.equal(response.data.data.runId, runId);
}

// 百分制只在展示时取整。自动分只统计确有自动评价的题，人工卷即使得零也没有自动分。
async function papers(room) {
  const students = [student, peer];
  const [weighted, blank] = await issue(room, 'weighted', { students });
  await submitInPortal(room, weighted);
  await submit(room, blank, []);
  await release(room, weighted);
  await markHalf(room, weighted);

  const [equal, missing] = await issue(room, 'equal', { students, weights: [5000, 5000] });
  await submit(room, equal, [choice, explanation]);
  await submit(room, missing, [choice]);
  await markHalf(room, equal);
  await release(room, equal);

  const [fraction, pending] = await issue(room, 'fraction', { students, weights: [3333, 6667] });
  await submit(room, fraction, [choice, explanation]);
  await submit(room, pending, [choice, explanation]);
  await release(room, fraction);
  await markHalf(room, fraction);

  const [white, zero] = await issue(room, 'manual', { students, manualOnly: true });
  await submit(room, white, []);
  await submit(room, zero, [{ slot: 0, answer: { kind: 'response', body: '不清楚。' } }, explanation]);
  await room.request(teacher, '/teacher/grade-and-release', {
    run: zero.runId, grades: [{ slot: 0, bp: 0 }, { slot: 1, bp: 0 }], release: false, nonce: 'both_zero',
  });
  await release(room, white);

  return [
    { ...weighted, auto: 100, final: 80 }, { ...blank, auto: null, final: 0 },
    { ...equal, auto: 100, final: 75 }, { ...missing, auto: 100, final: 50 },
    { ...fraction, auto: 100, final: 67 }, { ...pending, auto: 100, final: null },
    { ...white, auto: null, final: 0 }, { ...zero, auto: null, final: 0 },
  ];
}

async function query(room, actor, op, params = {}) {
  const { data } = await room.request(actor, '/portal/query', { op, params });
  assert.equal(data.ok, true, op);
  return data.data;
}

// 现有课堂夹具只接收 JSON。另一位合成教师直接读取正式导出的 CSV。
async function exportGrades(room, account) {
  const headers = { 'content-type': 'application/json' };
  const session = await fetch(room.svc.url + '/session', { method: 'POST', headers, body: JSON.stringify(account) });
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), { space, id: account.id });
  const cookie = session.headers.get('set-cookie').split(';')[0];
  const response = await fetch(room.svc.url + '/portal/export-csv', {
    method: 'POST', headers: { ...headers, cookie, 'x-portal': 'teacher' }, body: '{}',
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/csv/);
  const [header, ...lines] = (await response.text()).trim().split(/\r?\n/);
  assert.equal(header, 'runId,studentId,assignmentId,phase,slotCount,score');
  return lines.map(line => line.split(',')).sort(([a], [b]) => a.localeCompare(b));
}

function pick(rows, runId) {
  const matched = rows.filter(row => row.runId === runId);
  assert.equal(matched.length, 1, runId + ' 应恰有一条记录');
  return matched[0];
}

async function readAll(room, cases, account) {
  const { attempts } = await query(room, teacher, 'teacher.attempts');
  const { marks } = await query(room, teacher, 'teacher.pendingMarks');
  const assignments = new Map();
  const histories = new Map();
  for (const { cohortId, studentId } of cases) {
    if (!assignments.has(cohortId)) {
      assignments.set(cohortId, await query(room, teacher, 'teacher.assignmentDetail', { id: cohortId }));
    }
    if (!histories.has(studentId)) histories.set(studentId, (await query(room, studentId, 'student.records')).records);
  }

  const rows = {};
  const partial = [];
  for (const { runId, studentId, cohortId, final } of cases) {
    const list = pick(attempts, runId);
    const roster = pick(assignments.get(cohortId).roster, runId);
    const history = pick(histories.get(studentId), runId);
    const detail = await query(room, teacher, 'teacher.attemptDetail', { id: roster.attemptId });
    const path = '/api/teacher/attempts/' + roster.attemptId;
    const direct = (await room.request(teacher, path)).data.data;
    const context = (await room.request(studentId, '/api/student/attempts/' + history.attemptId + '/context')).data.data;
    for (const row of [list, history, detail, direct, context]) {
      assert.deepEqual([row.runId, row.attemptId], [runId, roster.attemptId]);
    }
    if ([80, 75, 67].includes(final)) {
      for (const actor of [teacher, studentId]) {
        const { nodes } = await readView(room, runId, actor);
        const { feedback } = nodes.node_1;
        const [unit] = feedback.unitVerdicts;
        partial.push([runId, actor, feedback.verdictFields.outcome, feedback.verdictFields.score, unit.outcome, unit.score]);
      }
    }
    rows[runId] = {
      roster: roster.status, list: [list.scoreAuto, list.scoreFinal, list.pendingCount],
      detail: [detail.scoreAuto, detail.scoreFinal, detail.pendingCount],
      direct: [direct.scoreAuto, direct.scoreFinal, direct.pendingCount],
      records: [history.status, history.score], context: [context.status, context.score],
    };
  }
  return {
    rows, partial, pending: marks.map(m => [m.runId, m.nodeId]), csv: await exportGrades(room, account),
  };
}

let cases, first, restored;
before(async () => {
  const room = await openClass({ students: [student, peer] });
  try {
    const account = { id: 'csv_teacher', space, password: randomUUID(), credential: randomUUID() };
    await room.svc.enroll(account.id, space, 'teacher', account.password, account.credential);
    cases = await papers(room);
    first = await readAll(room, cases, account);
    await room.restart();
    restored = await readAll(room, cases, account);
  } finally {
    await room.close();
  }
});

for (const [key, label] of [
  ['roster', '教师名册的已批和待批状态'], ['list', '教师作答列表'], ['detail', '教师门户详情'],
  ['direct', '教师专用详情'], ['records', '学生历史记录'], ['context', '学生作答详情'],
]) {
  test('P08 ' + label + '逐人逐卷与手算一致，重启后不变', () => {
    const actual = report => Object.fromEntries(cases.map(({ runId }) => [runId, report.rows[runId][key]]));
    const expected = Object.fromEntries(cases.map(({ runId, auto, final }) => {
      const status = final === null ? 'submitted' : 'graded';
      const value = key === 'roster' ? status : ['records', 'context'].includes(key)
        ? [status, final] : [auto, final, final === null ? 1 : 0];
      return [runId, value];
    }));
    assert.deepEqual(actual(restored), actual(first));
    assert.deepEqual(actual(first), expected);
  });
}

test('P08 教师待批队列只列出真实提交且尚无裁定的简答', () => {
  assert.deepEqual(restored.pending, first.pending);
  assert.deepEqual(first.pending, [['fraction_student_b', 'node_1']]);
});

test('P08 师生门户同时保留手工半分和部分正确的判定', () => {
  const expected = ['weighted', 'equal', 'fraction'].flatMap(name =>
    [teacher, student].map(actor => [name + '_' + student, actor, 'partial', 0.5, 'partial', 0.5]));
  assert.deepEqual(restored.partial, first.partial);
  assert.deepEqual(first.partial, expected);
});

test('P08 CSV 按场次和学生分行，未判留空，白卷与实判零分均为 0', () => {
  const expected = cases.map(({ runId, studentId, cohortId, final }) =>
    [runId, studentId, cohortId, final === null ? 'SUBMITTED_FROZEN' : 'RELEASED', '2', final === null ? '' : String(final)]);
  assert.deepEqual(restored.csv, first.csv);
  assert.deepEqual(first.csv, expected.sort(([a], [b]) => a.localeCompare(b)));
});
