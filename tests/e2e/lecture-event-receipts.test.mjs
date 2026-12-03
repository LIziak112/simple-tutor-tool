import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { learningEventBatchDataSchema, lectureEventBatchRequestSchema } from '@tutor/contract';

const deliveryPath = '/api/student/events/deliver';

async function launch(dataDir, productionWeb) {
  const env = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: '0',
    NODE_ENV: productionWeb ? 'production' : 'development',
    OWNCLASS_DATA_DIR: dataDir,
    OWNCLASS_SECRET_KEY: 'lecture-test-secret-' + randomUUID(),
    OWNCLASS_ADMIN_IDS: '',
  };
  delete env.PUBLIC_URL;
  const server = spawn(process.execPath, ['apps/server/dist/start.js'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(server, 'close');
  let stderr = '';
  server.stderr.on('data', (chunk) => { stderr += chunk; });
  async function stop() {
    if (server.exitCode === null && server.signalCode === null) server.kill('SIGTERM');
    await closed;
  }
  try {
    const origin = await new Promise((resolve, reject) => {
      let stdout = '';
      const timer = setTimeout(() => reject(new Error('Lecture fixture startup timed out: ' + stderr)), 15_000);
      server.stdout.on('data', (chunk) => {
        stdout += chunk;
        const match = stdout.match(/http:\/\/127\.0\.0\.1:\d+/);
        if (!match) return;
        clearTimeout(timer);
        resolve(match[0]);
      });
      server.once('close', (code) => {
        clearTimeout(timer);
        reject(new Error('Lecture fixture stopped: ' + code + '\n' + stderr));
      });
      server.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    return { origin, stop, pid: server.pid };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function makeFixture(t, productionWeb = false) {
  const dir = await mkdtemp(join(tmpdir(), 'ownclass-lecture-receipts-'));
  let server;
  t.after(async () => {
    await server?.stop();
    await rm(dir, { recursive: true, force: true });
  });
  server = await launch(dir, productionWeb);
  async function request(route, cookie, method = 'GET', body) {
    return fetch(server.origin + route, {
      method,
      headers: { cookie: cookie ?? '', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  async function data(route, cookie, method, body) {
    const response = await request(route, cookie, method, body);
    assert(response.ok, `${method ?? 'GET'} ${route} returned ${response.status}`);
    const dto = await response.json();
    assert.equal(dto.ok, true);
    return dto.data ?? dto.value;
  }
  async function login(route, credentials) {
    const response = await request(route, undefined, 'POST', credentials);
    assert(response.ok, `Synthetic login ${route} returned ${response.status}`);
    const cookie = response.headers.get('set-cookie')?.split(';')[0];
    assert(cookie);
    return cookie;
  }
  const teacher = await login('/api/public/teacher/setup', {
    loginName: 'receipt_teacher', password: 'Receipt-' + randomUUID(),
  });
  const instruct = (route, method, body) => data('/api/teacher' + route, teacher, method, body);
  const student = async (displayName) => {
    const { student, linkToken } = await instruct('/students', 'POST', { displayName });
    const cookie = await login('/api/auth/student-link-login', { loginToken: linkToken });
    return { id: student.id, linkToken, cookie };
  };
  const alpha = await student('回执学生甲');
  const beta = await student('回执学生乙');
  const outsider = await student('未入课程的学生');
  const lecture = async (title) => {
    const { lectures: [{ id }] } = await instruct('/import/commit', 'POST', {
      markdown: `---\nkind: lecture\n---\n\n# ${title}\n\n## 第一节\n\n合成回执正文。\n`,
    });
    return { id, title };
  };
  const first = await lecture('回执讲义甲');
  const second = await lecture('回执讲义乙');
  const hidden = await lecture('未公开讲义');
  const course = await instruct('/courses', 'POST', { name: '回执试验课' });
  const coursePath = '/courses/' + course.id;
  await instruct(coursePath + '/members', 'POST', { studentIds: [alpha.id, beta.id] });
  const add = (lectures, visible) => instruct(coursePath + '/items', 'POST', {
    visible, items: lectures.map(({ id }) => ({ kind: 'lecture', refId: id })),
  });
  const { added: [firstItem] } = await add([first, second], true);
  await add([hidden], false);

  return {
    teacher, alpha, beta, outsider, first, second, hidden, firstItem, coursePath, request, data, instruct,
    get origin() { return server.origin; },
    async restart() {
      const pid = server.pid;
      await server.stop();
      server = await launch(dir, productionWeb);
      assert.notEqual(server.pid, pid);
    },
    events() {
      const db = new Database(join(dir, 'ownclass.db'), { readonly: true });
      try {
        return db.prepare(`
          SELECT student_id AS studentId, lecture_id AS lectureId, event_id AS id,
            payload_json AS payload, device_id AS deviceId, recorded_at AS recordedAt
          FROM host_lecture_events ORDER BY student_id, lecture_id, event_id
        `).all().map(({ payload, ...row }) => ({ ...row, event: JSON.parse(payload) }));
      } finally {
        db.close();
      }
    },
  };
}

function batch(studentId, lectureId, ...ids) {
  return lectureEventBatchRequestSchema.parse({
    events: ids.map(() => ({
      type: 'lecture_visible', clientTs: Date.now(), lectureId, viewId: randomUUID(),
    })),
    deviceId: randomUUID(),
    delivery: { ownerId: studentId, lectureId, eventIds: ids },
  });
}

test('lecture receipts are durable per account and lecture and only issued after a full commit', { timeout: 45_000 }, async (t) => {
  const f = await makeFixture(t);
  const { alpha, beta, outsider, first, second, hidden } = f;
  const firstId = randomUUID();
  const firstBatch = batch(alpha.id, first.id, firstId);
  const readCourse = () => f.data('/api/student' + f.coursePath, alpha.cookie);
  const courseBefore = await readCourse();
  const deliver = async (input, cookie = alpha.cookie) =>
    learningEventBatchDataSchema.parse(await f.data(deliveryPath, cookie, 'POST', input));
  const deny = async (input, cookie, status, code) => {
    const response = await f.request(deliveryPath, cookie, 'POST', input);
    assert.equal(response.status, status);
    const error = await response.json();
    assert.equal(error.ok, false);
    assert.equal(error.error, code);
    assert.equal(error.data, undefined);
  };
  assert.match((await f.data('/api/student/lectures/' + first.id, alpha.cookie)).markdown, /合成回执正文/);
  assert.deepEqual(await deliver(firstBatch), { accepted: 1, acknowledgedIds: [firstId] });
  const [firstEvent] = f.events();
  assert.deepEqual(firstEvent, {
    studentId: alpha.id, lectureId: first.id, id: firstId, event: firstBatch.events[0],
    deviceId: firstBatch.deviceId, recordedAt: firstEvent.recordedAt,
  });
  assert(Number.isFinite(Date.parse(firstEvent.recordedAt)));
  assert.deepEqual(f.events(), [firstEvent]);

  await f.restart();
  assert.deepEqual(await deliver(firstBatch), { accepted: 0, acknowledgedIds: [firstId] });
  assert.deepEqual(f.events(), [firstEvent]);

  const secondId = randomUUID();
  const secondBatch = batch(alpha.id, first.id, secondId);
  const concurrent = await Promise.all([deliver(secondBatch), deliver(secondBatch)]);
  assert.deepEqual(concurrent.map((receipt) => receipt.accepted).sort(), [0, 1]);
  assert(concurrent.every((receipt) => receipt.acknowledgedIds[0] === secondId));
  assert.equal(f.events().length, 2);
  assert.deepEqual(await readCourse(), courseBefore);

  const room = batch(alpha.id, first.id, randomUUID(), firstId);
  await deny(room, alpha.cookie, 409, 'EVENT_ID_CONFLICT');
  await deny(firstBatch, undefined, 401, 'UNAUTHORIZED');
  await deny(firstBatch, f.teacher, 401, 'UNAUTHORIZED');
  await deny(firstBatch, beta.cookie, 403, 'EVENT_ACCOUNT_CHANGED');
  await deny(batch(outsider.id, first.id, firstId), outsider.cookie, 404, 'NOT_FOUND');
  await deny(batch(alpha.id, hidden.id, firstId), alpha.cookie, 404, 'NOT_FOUND');
  await deny(batch(alpha.id, randomUUID(), firstId), alpha.cookie, 404, 'NOT_FOUND');
  await deny({ events: firstBatch.events }, alpha.cookie, 400, 'VALIDATION_ERROR');
  await deny({ ...room, events: firstBatch.events }, alpha.cookie, 400, 'VALIDATION_ERROR');
  await deny({ ...room, delivery: { ...room.delivery, eventIds: [firstId, firstId] } }, alpha.cookie, 400, 'VALIDATION_ERROR');
  await deny({ ...firstBatch, delivery: { ...firstBatch.delivery, lectureId: second.id } }, alpha.cookie, 400, 'VALIDATION_ERROR');
  assert.equal(f.events().length, 2, 'denial and a mid-batch ID collision must save nothing');

  assert.deepEqual(await deliver(batch(beta.id, first.id, firstId), beta.cookie), { accepted: 1, acknowledgedIds: [firstId] });
  assert.deepEqual(await deliver(batch(alpha.id, second.id, firstId)), { accepted: 1, acknowledgedIds: [firstId] });
  await f.instruct('/course-items/' + f.firstItem.id, 'PATCH', { visible: false });
  await deny(firstBatch, alpha.cookie, 404, 'NOT_FOUND');
  await f.instruct('/course-items/' + f.firstItem.id, 'PATCH', { visible: true });
  assert.deepEqual(await deliver(firstBatch), { accepted: 0, acknowledgedIds: [firstId] });
  assert.equal(f.events().length, 4);
});

test('the reading page retires confirmed batches and keeps offline events with their account and lecture', {
  timeout: 90_000, skip: process.env.OWNCLASS_LECTURE_EVENTS_BROWSER !== '1',
}, async (t) => {
  const f = await makeFixture(t, true);
  const account = ({ id, linkToken }) => ({ id, linkToken });
  const result = spawnSync('python3', ['e2e/lecture_event_outbox.py'], {
    input: JSON.stringify({
      origin: f.origin, chromium: process.env.OWNCLASS_CHROMIUM ?? '/usr/bin/chromium',
      alpha: account(f.alpha), beta: account(f.beta), first: f.first, second: f.second,
    }),
    encoding: 'utf8',
    timeout: 75_000,
  });
  if (result.stdout) process.stdout.write(result.stdout);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
});
