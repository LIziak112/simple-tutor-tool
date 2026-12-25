import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { events, kinds } from './p05-service-bench.mjs';
import { draft, openDraftRoom, readDraft } from './p07-draft-room.mjs';

const expectedProgress = { answeredOnce: 1, changeCount: 0, studentFlag: 'unsure', activeSec: 1 };
const inkHash = value => typeof value === 'string' ? createHash('sha256').update(value).digest('hex') : null;

async function timed(request) {
  const start = performance.now();
  try {
    const reply = await request();
    return { start, end: performance.now(), reply };
  } catch (error) {
    return { start, end: performance.now(), reply: { status: null, failure: error.name } };
  }
}

function describe({ status, body, failure }) {
  return {
    status, failure, ok: body?.ok === true, revision: body?.data?.revision ?? null,
    inkSha256: inkHash(body?.data?.value),
  };
}

async function inspect(room, target, receipt, read, initialFacts) {
  const stored = readDraft(room.db, target);
  const teacher = await room.progress(target);
  const facts = events(room.db, target.run);
  return {
    receipt: describe(receipt), read: describe(read),
    pageRevision: stored.pageRevision, revision: stored.revision, inkSha256: inkHash(stored.value),
    progress: stored.progress, teacher, facts: kinds(facts),
    factsUnchanged: isDeepStrictEqual(facts, initialFacts),
  };
}

function checkState(state, input, stage, errors) {
  if (state.pageRevision !== 1) errors.push(stage + '.pageRevision');
  if (state.revision !== 1) errors.push(stage + '.revision');
  if (state.inkSha256 !== inkHash(input.value)) errors.push(stage + '.ink');
  if (!isDeepStrictEqual(state.progress, expectedProgress)) errors.push(stage + '.progress');
  if (!isDeepStrictEqual(state.teacher, expectedProgress)) errors.push(stage + '.teacher');
  if (!state.factsUnchanged) errors.push(stage + '.facts');
}

function validReply({ status, body }, input) {
  return status === 200 && body?.ok === true && isDeepStrictEqual(body.data, { revision: 1, value: input.value });
}

export async function openDraftBench({ root } = {}) {
  if (root !== undefined) assert.ok(isAbsolute(root), '请传入待测服务工作树的绝对路径');
  const room = await openDraftRoom({ root });

  async function measure(index) {
    assert.ok(Number.isSafeInteger(index) && index >= 0);
    const suffix = String(index).padStart(6, '0');
    const runId = 'p07_bench_' + suffix;
    const target = await room.begin(runId);
    const input = draft('p07_save_' + suffix);
    const initialFacts = events(room.db, runId);
    assert.deepEqual(kinds(initialFacts), ['Govern']);
    assert.deepEqual(readDraft(room.db, target), {
      pageRevision: 0, revision: 0, value: null,
      progress: { answeredOnce: 0, changeCount: 0, studentFlag: null, activeSec: 0 },
    });

    const put = () => room.request(target, input);
    const get = () => room.request(target);
    const save = await timed(put);
    const read = await timed(get);
    const first = await inspect(room, target, save.reply, read.reply, initialFacts);
    const retry = await timed(put);
    const again = await timed(get);
    const replay = await inspect(room, target, retry.reply, again.reply, initialFacts);

    const errors = [];
    if (!validReply(save.reply, input)) errors.push('save.receipt');
    checkState(first, input, 'save', errors);
    const saveOk = errors.length === 0;
    if (!validReply(read.reply, input)) errors.push('read.draft');
    const readOk = errors.length === 0;
    if (!isDeepStrictEqual(retry.reply, save.reply) || !validReply(retry.reply, input)) errors.push('retry.receipt');
    if (!validReply(again.reply, input)) errors.push('retry.draft');
    checkState(replay, input, 'retry', errors);
    const retryOk = errors.length === 0;
    return {
      index, runId, path: target.path, clientMutationId: input.clientMutationId,
      requestBytes: Buffer.byteLength(JSON.stringify(input)), inkSha256: inkHash(input.value),
      saveMs: save.end - save.start, readMs: read.end - read.start,
      saveToReadMs: read.end - save.start, retryMs: retry.end - retry.start,
      saveOk, readOk, retryOk, errors, first, replay,
    };
  }

  return { measure, close: room.close };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const bench = await openDraftBench({ root: process.argv[2] });
  try {
    const sample = await bench.measure(0);
    console.log(JSON.stringify(sample));
    if (sample.errors.length) process.exitCode = 1;
  } finally {
    await bench.close();
  }
}
