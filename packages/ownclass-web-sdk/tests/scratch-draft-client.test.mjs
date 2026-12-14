import test from 'node:test';
import assert from 'node:assert/strict';
import { OwnClassKernelClient } from '../dist/index.js';

const SAMPLE_NOTE_DOC = {
  version: 1,
  ink: {
    width: 1000,
    strokes: [
      {
        id: '11111111-1111-4111-8111-111111111111',
        tool: 'pen',
        color: '#1f2328',
        weight: 2.5,
        points: [
          { x: 10, y: 20, p: 0.5, t: 0 },
          { x: 40, y: 60, p: 0.6, t: 16 },
        ],
      },
    ],
  },
  paperHeightLogical: 420,
  background: 'grid',
};

test('PR-3 OwnClassKernelClient: getScratchDraft & putScratchDraft handle attempt/correction phases, 409 conflicts, 413 denial, 503 retryable errors, and 404 onTombstone propagation', async () => {
  const seenRequests = [];
  const tombstones = [];

  const client = new OwnClassKernelClient({
    baseUrl: 'http://kernel.test',
    onTombstone: (signal) => tombstones.push(signal),
    fetchImpl: async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      seenRequests.push({
        url,
        method,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });

      if (url.endsWith('/api/v3/scratch-drafts/run_1/q_1') && method === 'GET') {
        return Response.json({
          ok: true,
          value: { revision: 3, document: SAMPLE_NOTE_DOC },
        });
      }
      if (url.endsWith('/api/v3/scratch-drafts/run_1/q_1?phase=correction') && method === 'PUT') {
        return Response.json({
          ok: true,
          value: { status: 'saved', newRevision: 4, replayed: false },
        });
      }
      if (url.endsWith('/api/v3/scratch-drafts/run_1/q_conflict') && method === 'PUT') {
        return Response.json(
          { ok: false, value: { status: 'revision_conflict', latestRevision: 9 } },
          { status: 409 },
        );
      }
      if (url.endsWith('/api/v3/scratch-drafts/run_erased_99/q_1') && method === 'GET') {
        return Response.json(
          {
            ok: false,
            error: {
              code: 'STATE_NOT_ALLOWED',
              message: 'Run has been erased',
              retryable: false,
            },
            tombstone: { kind: 'run_erased', runId: 'run_erased_99' },
          },
          { status: 404 },
        );
      }
      if (url.endsWith('/api/v3/scratch-drafts/run_1/q_503') && method === 'PUT') {
        return new Response('Service Unavailable', { status: 503 });
      }
      return Response.json(
        { ok: false, error: { code: 'PAYLOAD_TOO_LARGE', message: 'too big', retryable: false } },
        { status: 413 },
      );
    },
  });

  // 1. Attempt phase GET (omits ?phase= query, sends default x-portal: student)
  const getRes = await client.getScratchDraft('run_1', 'q_1');
  assert.equal(getRes.ok, true);
  assert.equal(getRes.value.revision, 3);
  assert.equal(getRes.value.document?.ink.strokes.length, 1);
  assert.equal(seenRequests[0].headers['x-portal'], 'student');

  // 2. Correction phase PUT (appends ?phase=correction)
  const putRes = await client.putScratchDraft('run_1', 'q_1', {
    phase: 'correction',
    expectedRevision: 3,
    mutationId: '22222222-2222-4222-8222-222222222222',
    document: SAMPLE_NOTE_DOC,
  });
  assert.equal(putRes.ok, true);
  assert.equal(putRes.value.status, 'saved');
  assert.equal(putRes.value.newRevision, 4);
  assert.equal(seenRequests[1].body.expectedRevision, 3);
  assert.equal(seenRequests[1].body.mutationId, '22222222-2222-4222-8222-222222222222');

  // 3. 409 revision_conflict normalizes to { status: 'conflict', conflictKind: 'revision_conflict', latestRevision }
  const conflictRes = await client.putScratchDraft('run_1', 'q_conflict', {
    expectedRevision: 1,
    document: SAMPLE_NOTE_DOC,
  });
  assert.equal(conflictRes.ok, true);
  assert.deepEqual(conflictRes.value, {
    status: 'conflict',
    conflictKind: 'revision_conflict',
    latestRevision: 9,
  });

  // 4. 413 payload denial maps cleanly to structured non-retryable denied_content outcome
  const tooLargeRes = await client.putScratchDraft('run_1', 'q_oversized', {
    expectedRevision: 0,
    document: SAMPLE_NOTE_DOC,
  });
  assert.equal(tooLargeRes.ok, true);
  assert.deepEqual(tooLargeRes.value, {
    status: 'denied',
    deniedKind: 'denied_content',
    httpStatus: 413,
    errorCode: 'PAYLOAD_TOO_LARGE',
  });

  // 5. 503 transient failure maps to retryable Result failure
  const transientRes = await client.putScratchDraft('run_1', 'q_503', {
    expectedRevision: 0,
    document: SAMPLE_NOTE_DOC,
  });
  assert.equal(transientRes.ok, false);
  assert.equal(transientRes.error.retryable, true);

  // 6. 404 STATE_NOT_ALLOWED triggers onTombstone synchronously before returning failure
  const erasedRes = await client.getScratchDraft('run_erased_99', 'q_1');
  assert.equal(erasedRes.ok, false);
  assert.deepEqual(tombstones, [{ kind: 'run_erased', runId: 'run_erased_99' }]);
});
