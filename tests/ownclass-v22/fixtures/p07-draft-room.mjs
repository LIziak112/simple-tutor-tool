import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { openClass, space, teacher } from './p05-service-bench.mjs';

export const student = 'draft_a';
export const peer = 'draft_b';

export function ink(x = 64) {
  return JSON.stringify({
    kind: 'ink_draft_v1', engine: 'ink-kit', logicalWidth: 1000,
    strokes: [
      { strokeId: 'keep', tool: 'pen', color: '#123456', width: 2.5, points: [
        { x: 12, y: 24, pressure: 0.3, timestampMs: 1 },
        { x, y: 96, pressure: 0.7, timestampMs: 16 },
      ] },
      { strokeId: 'erased', tool: 'highlighter', color: '#ffee11', width: 5, deleted: true,
        points: [{ x: 25, y: 29, pressure: 0.4, timestampMs: 28 }] },
    ],
  });
}

export function draft(clientMutationId, expectedRevision = 0, value = ink()) {
  return { expectedRevision, value, studentFlag: 'unsure', clientMutationId };
}

export async function openDraftRoom({ root } = {}) {
  const room = await openClass({ root, students: [] });
  const links = new Map([[student, randomUUID()], [peer, randomUUID()]]);
  const sessions = new Map();

  async function login(enroll) {
    for (const [id, linkToken] of links) {
      if (enroll) await room.svc.enrollPasswordlessStudent(id, space, linkToken);
      const response = await fetch(room.svc.url + '/session', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, space, linkToken }),
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).id, id);
      const cookie = response.headers.get('set-cookie')?.split(';')[0];
      assert.ok(cookie?.startsWith('ownclass_v22_sid='));
      sessions.set(id, { cookie, 'x-portal': 'student', 'content-type': 'application/json' });
    }
  }

  try {
    await login(true);
  } catch (error) {
    await room.close();
    throw error;
  }

  async function request({ id, path }, body, method = body === undefined ? 'GET' : 'PUT') {
    const response = await fetch(room.svc.url + path, {
      method, headers: sessions.get(id), body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  async function begin(run, id = student) {
    room.create(run, id);
    const start = await request({ id, path: '/write' }, { run, nonce: 'begin_' + run, command: { type: 'begin' } }, 'POST');
    assert.equal(start.status, 200);
    assert.equal(start.body.phase, 'IN_PROGRESS');
    const base = '/api/kernel/runs/' + run;
    const boot = await request({ id, path: base + '/bootstrap' });
    assert.equal(boot.status, 200);
    assert.equal(boot.body.value.runId, run);
    const [{ nodeId, slots }] = boot.body.value.spec.nodes;
    const [{ slotId, acceptKinds }] = slots;
    const inkSlot = acceptKinds.includes('scalar') ? slotId + '__ink' : slotId;
    return { run, id, path: base + '/answer-drafts/' + nodeId + '/' + inkSlot };
  }

  return {
    begin, request, close: room.close,
    get db() { return room.db; },
    get service() { return room.svc; },
    async loseResponse({ id, path }, input) {
      const status = await new Promise((resolve, reject) => {
        const req = httpRequest(room.svc.url + path, {
          method: 'PUT', headers: sessions.get(id), agent: false,
        }, response => {
          response.destroy();
          resolve(response.statusCode);
        });
        req.on('error', reject);
        req.end(JSON.stringify(input));
      });
      assert.equal(status, 200);
    },
    async restart() {
      await room.restart();
      await login(false);
    },
    async progress({ run }) {
      const result = await room.request(teacher, '/exam/rollup', { run, slot: 0, policy: 'latest_attempt' });
      assert.equal(result.data.attemptCount, 0);
      return result.data.draftMeta;
    },
  };
}

export function readDraft(db, { run }) {
  const page = db.prepare("SELECT rev, content FROM oc_pages WHERE run=? AND slot=0 AND layer='exam'").get(run);
  const meta = db.prepare(`SELECT answered_once AS answeredOnce, change_count AS changeCount,
    student_flag AS studentFlag, active_sec AS activeSec FROM participant_draft_meta WHERE run=? AND slot=0`).get(run);
  assert.ok(meta);
  const content = page ? JSON.parse(page.content) : {};
  return {
    pageRevision: page?.rev ?? 0,
    revision: content.draftRevision ?? 0,
    value: content.draftValue ?? null,
    progress: { ...meta },
  };
}
