import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import test, { after, before } from 'node:test';
import Database from 'better-sqlite3';
import { createV3TestServer } from '../harness/in-process-v3-server.mjs';
import {
  WAVE3_MATERIAL_SOURCE as materialSource,
  WAVE3_NOW as now,
  WAVE3_PASSWORD as password,
  WAVE3_QUESTIONS as questions,
  WAVE3_TEXT_OF_MATERIAL as textOfMaterial,
  prepareMigratedWorkspace,
  seedWave3LegacySource,
  wave3OldId as oldId,
} from '../harness/legacy-migration-fixture.mjs';

async function createMigratedFixture(t, modifySource) {
  const ws = prepareMigratedWorkspace({
    prefix: 'ownclass-ink-canvas-',
    templateKey: 'wave3-ink-canvas',
    seedSource: (src) => seedWave3LegacySource(src, { includeMemos: false }),
    mutateSource: modifySource ?? null,
    requireZeroExit: true,
  });
  const srv = createV3TestServer({
    initialDataDir: ws.target,
    listen: true,
    webRoot: path.resolve('apps/web/dist'),
    clock: { nowIso: () => now, monotonicMs: () => Date.parse(now) },
    accounts: [
      { role: 'student', portal: 'student', loginPath: '/api/auth/student-link-login', body: { loginToken: 'wave3-synthetic-student' } },
      { role: 'other', portal: 'student', loginPath: '/api/auth/student-link-login', body: { loginToken: 'wave3-synthetic-other' } },
      { role: 'teacher', portal: 'teacher', loginPath: '/api/public/teacher/login', body: { loginName: 'wave3_teacher', password } },
    ],
  });
  t.after(async () => {
    try {
      await srv.stop();
    } finally {
      ws.cleanup();
    }
  });
  await srv.restart();

  const { student, teacher, http, restart, origin } = srv;
  return {
    student,
    teacher,
    http,
    restart,
    origin,
    boot: (runId) => student(`/api/kernel/runs/${runId}/bootstrap`),
    view: (runId) => student(`/api/kernel/runs/${runId}/view`),
    detail: (row) => teacher(`/api/teacher/attempts/${row.attemptId}`),
  };
}

function findQuestion(boot, id) {
  const item = boot.publicItems.find((i) => i.publicPayload?.id === id && i.kind.startsWith('ownclass.question.'));
  const nodes = boot.spec.nodes.filter((n) => n.slots.some((s) => s.itemRef?.itemId === item?.itemId && s.itemRef?.version === item?.version));
  assert.equal(nodes.length, 1, id);
  return nodes[0];
}

async function createStageQuestionInkFixture(t) {
  const f = await createMigratedFixture(t, (source) => {
    const db = new Database(path.join(source, 'tutor.db'));
    db.prepare('UPDATE materials SET source_md = ? WHERE id = ?')
      .run(materialSource.replace(textOfMaterial, textOfMaterial + ' {{slot-1}}。'), 'books');
    const update = db.prepare('UPDATE questions SET source_md = ? WHERE id = ?');
    for (const { id, stemMd } of questions) {
      const binding = id === 'q1' ? '\n::ref{material=books slot=slot-1}' : '';
      update.run(`::::question{id=${id} type=choice difficulty=1}\n${stemMd}${binding}\n\n- [x] 第一个选项\n- [ ] 第二个选项\n::::`, id);
    }
    db.close();
  });
  const assignmentId = oldId(2);
  const { runId } = await f.student(`/api/student/assignments/${assignmentId}/attempt`, {
    redo: true, workflowVersion: 1, feedbackMode: 'per_question',
  });
  const boot = await f.boot(runId);
  const nodes = questions.map(({ id }) => findQuestion(boot, id));
  return { f, assignmentId, runId, nodes };
}

function startInkDaemon() {
  const python = process.platform === 'win32' ? 'py.exe' : 'python3';
  const proc = spawn(python, ['tests/e2e/ink-browser-daemon.py'], {
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  proc.stderr.setEncoding('utf8').on('data', (chunk) => process.stderr.write(chunk));
  const rl = readline.createInterface({ input: proc.stdout });
  const pending = new Map();
  let nextId = 1;
  let readyResolve;
  let readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });

  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.ready) {
      readyResolve(msg);
      return;
    }
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(new Error(msg.error || 'Daemon case failed'));
  });

  proc.once('exit', (code, signal) => {
    const err = new Error(`ink-browser-daemon exited early (code=${code}, signal=${signal})`);
    readyReject(err);
    for (const entry of pending.values()) entry.reject(err);
    pending.clear();
  });

  return {
    ready,
    run(suite, payload) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        proc.stdin.write(JSON.stringify({ id, suite, payload }) + '\n');
      });
    },
    async close() {
      rl.close();
      if (proc.exitCode === null && proc.signalCode === null) {
        const exited = once(proc, 'exit');
        proc.stdin.end();
        await exited;
      }
    },
  };
}

let daemon;

before(async () => {
  assert.ok(fs.existsSync(path.resolve('apps/web/dist/index.html')), 'Missing apps/web/dist/index.html');
  daemon = startInkDaemon();
  await daemon.ready;
});

after(async () => {
  await daemon?.close();
});

for (const expected of ['recovered', 'lost']) {
  test(`native #212 browser unsubmitted formal handwriting (${expected}) and explicit delivery control`, { timeout: 60_000 }, async (t) => {
    const f = await createMigratedFixture(t);
    const { runId } = await f.student(`/api/student/assignments/${oldId(2)}/attempt`, { redo: true });
    const node = findQuestion(await f.boot(runId), 'q1');
    const ref = await daemon.run('formal-ink', {
      origin: f.origin(), token: 'wave3-synthetic-student', runId, nodeId: node.nodeId, expected,
    });
    const route = `/api/kernel/artifacts/${ref.driverId}/${ref.artifactId}/${ref.revision}?runId=${runId}&nodeId=${node.nodeId}`;
    const learner = await f.student(route);
    const teacher = await f.teacher(route);
    assert.equal(learner.representation.strokes.length, 1);
    assert.deepEqual(teacher, learner);
    assert.equal((await f.view(runId)).nodes[node.nodeId].attempts.flatMap((a) => a.deliveries).length, 1);
  });
}

test('native #212 browser retries a durable formal submission after storage and transport failures', { timeout: 75_000 }, async (t) => {
  const f = await createMigratedFixture(t);
  const url = `/api/student/assignments/${oldId(2)}/attempt`;
  const { runId } = await f.student(url, { redo: true });
  const { runId: otherRunId } = await f.http('other', url, { redo: true });
  const boot = await f.boot(runId);
  const node = findQuestion(boot, 'q1');
  const { factId, command, ink } = await daemon.run('formal-ink', {
    mode: 'durable-replay', origin: f.origin(),
    token: 'wave3-synthetic-student', otherToken: 'wave3-synthetic-other', runId, otherRunId,
    nodeId: node.nodeId, neighborNodeId: findQuestion(boot, 'q2').nodeId,
    otherNodeId: findQuestion(await f.http('other', `/api/kernel/runs/${otherRunId}/bootstrap`), 'q1').nodeId,
  });
  assert.deepEqual(command.entries, [{ slotId: 'response', payload: { kind: 'scalar', value: '5' } }]);
  const ref = command.companionInk;
  assert.ok(ref, 'expected companionInk on hybrid scalar + ink submission');
  await f.restart();
  const artifactPath = `/api/kernel/artifacts/${ref.driverId}/${ref.artifactId}/${ref.revision}?runId=${runId}&nodeId=${node.nodeId}`;
  const learner = await f.student(artifactPath);
  assert.deepEqual(await f.teacher(artifactPath), learner);
  assert.deepEqual(
    learner.representation.strokes[0].points,
    ink.strokes[0].points.map(({ x, y, pressure, timestampMs }) => ({ x, y, p: pressure, t: timestampMs })),
  );
  const replay = await f.student(`/api/kernel/runs/${runId}/commands`, command);
  assert.equal(replay.fact.factId, factId);
  assert.equal((await f.view(runId)).nodes[node.nodeId].attempts.flatMap((a) => a.deliveries).length, 1);
});

test('native #214 browser eraser cancel restores the exact formal ink snapshot', { timeout: 60_000 }, async (t) => {
  const f = await createMigratedFixture(t);
  const { runId } = await f.student(`/api/student/assignments/${oldId(2)}/attempt`, { redo: true });
  const node = findQuestion(await f.boot(runId), 'q1');
  const out = await daemon.run('formal-ink', {
    mode: 'eraser-cancel', origin: f.origin(), token: 'wave3-synthetic-student', runId, nodeId: node.nodeId,
  });
  assert.equal(out.ok, true);
  assert.ok(out.pixels > 0);
});

test('stage #211/#215 cross-flow preserves grouped material, formal drafts and teacher option alignment', { timeout: 75_000 }, async (t) => {
  const { f, assignmentId, runId, nodes } = await createStageQuestionInkFixture(t);
  assert.equal(nodes[0].materialRefs.length, 1);
  assert.deepEqual(nodes[0].materialRefs, nodes[1].materialRefs);
  await daemon.run('cross-211-215', {
    origin: f.origin(), token: 'wave3-synthetic-student', password, assignmentId, runId,
    nodes: nodes.map((node) => node.nodeId),
  });
  await f.restart();
  const detail = await f.detail({ attemptId: runId });
  assert.ok(detail.questions.every((question) => question.inkState === 'none' && question.ink == null));
  assert.equal(detail.questions.filter((question) => question.scratchEvidence?.state === 'frozen').length, 1);
  const view = await f.view(runId);
  assert.deepEqual(nodes.map(({ nodeId }) => view.nodes[nodeId].attempts.flatMap((a) => a.deliveries).length), [1, 1, 1, 1]);
});

test('stage #211 offline question ink survives both refresh timings, stays scoped and does not submit', { timeout: 80_000 }, async (t) => {
  const { f, assignmentId, runId, nodes } = await createStageQuestionInkFixture(t);
  const other = await f.http('other', `/api/student/assignments/${assignmentId}/attempt`, {
    redo: true, workflowVersion: 1, feedbackMode: 'per_question',
  });
  const otherBoot = await f.http('other', `/api/kernel/runs/${other.runId}/bootstrap`);
  const otherNodeId = findQuestion(otherBoot, 'q1').nodeId;
  await daemon.run('offline-211', {
    origin: f.origin(), token: 'wave3-synthetic-student', password, assignmentId, runId,
    otherRunId: other.runId, otherNodeId, nodes: nodes.map((node) => node.nodeId),
  });
  await f.restart();
  const [first, second] = await Promise.all(nodes.slice(0, 2).map(({ nodeId }) => f.student(`/api/v3/annotations/${runId}/${nodeId}`)));
  assert.equal(first.revision, 3);
  assert.deepEqual(first.draft.strokes, []);
  assert.equal(second.revision, 2);
  assert.equal(second.draft.strokes.length, 2);
  const otherAnnotation = await f.http('other', `/api/v3/annotations/${other.runId}/${otherNodeId}`);
  assert.deepEqual(otherAnnotation, { revision: 0, draft: null });
  const view = await f.view(runId);
  assert.ok(nodes.every(({ nodeId }) => view.nodes[nodeId].attempts.every((a) => a.deliveries.length === 0)));
});
