import assert from 'node:assert/strict';
import { events, openClass, space, student, teacher } from './p05-service-bench.mjs';

export const owner = { space, id: teacher, role: 'teacher' };
export const learner = { space, id: student, role: 'student' };

export async function classroom(t) {
  const room = await openClass();
  t.after(() => room.close());
  return room;
}

export function evidence(db, run, kind) {
  return events(db, run)
    .map(row => ({ ...row, skeleton: JSON.parse(row.skeleton_json) }))
    .filter(row => row.skeleton.kind === kind);
}

export function one(db, run, kind) {
  const rows = evidence(db, run, kind);
  assert.equal(rows.length, 1, run + ' 应有且仅有一条 ' + kind);
  return rows[0];
}

// 使用独立只读连接记录整场测试产生的业务变更，排除登录和访问时间。
export function snapshot(db) {
  const tables = [
    'causal_events', 'event_links', 'oc_marks', 'oc_commands', 'oc_runs', 'oc_pages', 'participant_draft_meta',
    'oc_views', 'oc_outbox', 'pending_release_keys', 'entity_facets', 'facet_outbox',
    'slot_reflections', 'slot_self_reviews', 'learner_calibrations', 'cohort_sessions',
  ];
  return Object.fromEntries(tables.map(table => [table, db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()]));
}

export async function write(room, run, nonce, command, id = student, status = 200) {
  return (await room.request(id, '/write', { run, nonce, command }, status)).data;
}

export async function portal(room, input, id = student, status = 200) {
  const { data } = await room.request(id, '/api/kernel/runs/' + input.runId + '/commands', input, status);
  if (status !== 200) return data;
  assert.equal(data.ok, true);
  return data.value;
}

export async function sealed(room, run, bp = 6400) {
  room.create(run);
  await write(room, run, 'open', { type: 'begin' });
  const attempt = await write(room, run, 'attempt', { type: 'attempt', i: 0, answer: '两边同减一' });
  await write(room, run, 'seal', { type: 'seal' });
  if (bp !== null) await write(room, run, 'mark', { type: 'grade', i: 0, epoch: 0, bp }, teacher);
  return attempt.seq;
}
