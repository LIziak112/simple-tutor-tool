import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BlockRendererRegistry,
  DEFAULT_KERNEL_REQUEST_TIMEOUT_MS,
  DEFAULT_KERNEL_TELEMETRY_TIMEOUT_MS,
  OwnClassKernelClient,
  SlotToolRegistry,
  isTransientHttpStatus,
} from '../dist/index.js';
import { OwnClassKernelApp } from '../../ownclass-plugins/dist/index.js';

test('Stage 3: BlockRendererRegistry + SlotToolRegistry + OwnClassKernelClient decouple document blocks & tools', async () => {
  // 1. BlockRendererRegistry supports exact kinds, prefix wildcards, and dynamic new document structures
  const blocks = new BlockRendererRegistry();
  blocks.register({ kind: 'ownclass.material', displayName: '共享材料', supportsAnnotations: true, render: (c) => `MAT:${c.item.itemId}` });
  blocks.register({ kind: 'ownclass.question.*', displayName: '通用题块', render: (c) => `Q:${c.item.kind}` });
  blocks.register({ kind: 'ownclass.question.choice', displayName: '选择题', render: (c) => `CHOICE:${c.item.itemId}` });
  blocks.setFallback((c) => `FALLBACK:${c.item.kind}`);

  assert.equal(blocks.render({ item: { itemId: 'm1', kind: 'ownclass.material' }, mode: 'interactive' }), 'MAT:m1');
  assert.equal(blocks.render({ item: { itemId: 'q1', kind: 'ownclass.question.choice' }, mode: 'interactive' }), 'CHOICE:q1');
  assert.equal(blocks.render({ item: { itemId: 'q2', kind: 'ownclass.question.solve' }, mode: 'interactive' }), 'Q:ownclass.question.solve');

  // Register a brand-new document structure dynamically at runtime (zero shell edits)
  blocks.register({ kind: 'ownclass.lab-protocol', displayName: '实验步骤', render: (c) => `LAB:${c.item.itemId}` });
  assert.equal(blocks.render({ item: { itemId: 'lab1', kind: 'ownclass.lab-protocol' }, mode: 'interactive' }), 'LAB:lab1');

  // 2. SlotToolRegistry routes by artifactDriverId & enforces kernel allowedCommands readOnly lock
  const tools = new SlotToolRegistry();
  tools.register({ toolId: 'scalar-input', displayName: '文本输入', handlesDriverId: 'scalar', supportsReadOnly: true, renderTool: (c) => `SCALAR(ro=${c.readOnly})` });
  tools.register({ toolId: 'ink-canvas', displayName: '手写画布', handlesDriverId: 'ownclass.ink', supportsReadOnly: true, renderTool: (c) => `INK(ro=${c.readOnly})` });
  tools.register({ toolId: 'geo-board', displayName: '几何画板', handlesDriverId: 'ownclass.geometry', supportsReadOnly: true, renderTool: (c) => `GEO(ro=${c.readOnly})` });

  assert.equal(
    tools.renderSlot({ nodeId: 'n1', slot: { slotId: 'r', acceptKinds: ['artifact_ref'], artifactDriverId: 'ownclass.ink' }, nodeView: { allowedCommands: ['submit_delivery'] }, readOnly: false }),
    'INK(ro=false)'
  );
  // When kernel locks the node (no 'submit_delivery' in allowedCommands), tool automatically flips to readOnly=true!
  assert.equal(
    tools.renderSlot({ nodeId: 'n1', slot: { slotId: 'r', acceptKinds: ['artifact_ref'], artifactDriverId: 'ownclass.ink' }, nodeView: { allowedCommands: ['record_verdict'] }, readOnly: false }),
    'INK(ro=true)'
  );
  assert.equal(
    tools.renderSlot({ nodeId: 'n2', slot: { slotId: 'r', acceptKinds: ['artifact_ref'], artifactDriverId: 'ownclass.geometry' }, nodeView: { allowedCommands: ['submit_delivery'] }, readOnly: false }),
    'GEO(ro=false)'
  );

  // 3. OwnClassKernelClient talks cleanly to real HTTP OwnClassKernelApp
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-websdk-'));
  const app = new OwnClassKernelApp({ databasePath: path.join(tmpDir, 'sdk.db'), blobDir: path.join(tmpDir, 'blobs'), allowInsecureDevHeaderAuth: true });
  const server = app.createHttpServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const teacherClient = new OwnClassKernelClient({ baseUrl, headers: { 'x-namespace-id': 't1', 'x-principal-id': 't1', 'x-learner-id': 's1', 'x-role': 'teacher' } });
    const studentClient = new OwnClassKernelClient({ baseUrl, headers: { 'x-namespace-id': 't1', 'x-principal-id': 's1', 'x-learner-id': 's1', 'x-role': 'student' } });

    const pub = await teacherClient.publishDocument({
      documentKind: 'ownclass.md-dsl',
      specId: 'sdk_spec',
      specVersion: '1.0.0',
      presetId: 'instant_practice',
      source: '---\nkind: practice\nunit: u_sdk\ntitle: SDK测试\n---\n\n::::question{id=q1 type=choice difficulty=1}\n$3+3=?$\n- [x] 6\n- [ ] 7\n::::\n',
    });
    assert.equal(pub.ok, true);

    const started = await teacherClient.startRun({ operationId: 'op-sdk-1', spec: { kind: 'registered', specId: 'sdk_spec', specVersion: '1.0.0' } });
    assert.equal(started.ok, true);
    const runId = started.value.run.runId;

    const sub = await studentClient.executeCommand(runId, {
      kind: 'submit_delivery',
      operationId: 'op-sdk-sub',
      runId,
      nodeId: 'q1',
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'A' } }],
    });
    assert.equal(sub.ok, true);
    assert.equal(sub.value.view.runCompleted, true);
    assert.equal(sub.value.view.summary.numerator, 1);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PR-9 SDK hardening: 408/429/502 non-JSON HTML error pages classify as retryable=true, valueSchema blocks malformed responses, and 15s / 2s telemetry timeouts apply', async () => {
  assert.equal(DEFAULT_KERNEL_REQUEST_TIMEOUT_MS, 15_000);
  assert.equal(DEFAULT_KERNEL_TELEMETRY_TIMEOUT_MS, 2_000);
  assert.equal(isTransientHttpStatus(408), true);
  assert.equal(isTransientHttpStatus(429), true);
  assert.equal(isTransientHttpStatus(502), true);
  assert.equal(isTransientHttpStatus(503), true);
  assert.equal(isTransientHttpStatus(504), true);
  assert.equal(isTransientHttpStatus(400), false);
  assert.equal(isTransientHttpStatus(422), false);

  // 1. Reverse-proxy non-JSON HTML error pages on 408 / 429 / 502 MUST return retryable: true
  for (const status of [408, 429, 502, 504]) {
    const client = new OwnClassKernelClient({
      baseUrl: 'http://proxy.test',
      fetchImpl: async () =>
        new Response(`<html><head><title>${status} Gateway Error</title></head><body>nginx</body></html>`, {
          status,
          headers: { 'content-type': 'text/html' },
        }),
    });
    const res = await client.executeCommand('run_1', {
      kind: 'submit_delivery',
      operationId: 'op_1',
      runId: 'run_1',
      nodeId: 'q_1',
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ slotId: 'response', payload: { kind: 'scalar', value: 'A' } }],
    });
    assert.equal(res.ok, false);
    assert.equal(res.error.retryable, true, `HTTP ${status} HTML page must be retryable`);
  }

  // Genuine 400 business validation JSON error stays non-retryable when server says retryable: false
  {
    const client = new OwnClassKernelClient({
      baseUrl: 'http://proxy.test',
      fetchImpl: async () =>
        Response.json(
          { ok: false, error: { code: 'VALIDATION_FAILED', message: '答案格式错误', retryable: false } },
          { status: 400 },
        ),
    });
    const res = await client.getView('run_1');
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'VALIDATION_FAILED');
    assert.equal(res.error.retryable, false);
  }

  // 2. Runtime valueSchema rejects captive-portal HTML 200 OK & malformed JSON shapes (eliminates blind `as T`)
  {
    const html200Client = new OwnClassKernelClient({
      baseUrl: 'http://portal.test',
      fetchImpl: async () => new Response('<!doctype html><html>Login Required</html>', { status: 200 }),
    });
    const r1 = await html200Client.getBootstrap('run_1');
    assert.equal(r1.ok, false);
    assert.equal(r1.error.retryable, true);

    const badShapeClient = new OwnClassKernelClient({
      baseUrl: 'http://portal.test',
      fetchImpl: async () => Response.json({ ok: true, value: { wrongField: 123 } }, { status: 200 }),
    });
    const r2 = await badShapeClient.getBootstrap('run_1');
    assert.equal(r2.ok, false);
    assert.equal(r2.error.code, 'VALIDATION_FAILED');
    assert.equal(r2.error.retryable, false);
  }

  // 3. Bounded request timeout vs shorter non-blocking telemetry timeout
  {
    const hangFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Timed out', 'TimeoutError'));
        });
      });
    const client = new OwnClassKernelClient({
      baseUrl: 'http://slow.test',
      fetchImpl: hangFetch,
      requestTimeoutMs: 60,
      telemetryTimeoutMs: 25,
    });

    const t0 = Date.now();
    const telRes = await client.recordTelemetry([{ kind: 'focus_change', recordedAt: new Date().toISOString(), payload: {} }]);
    const telElapsed = Date.now() - t0;
    assert.equal(telRes.ok, false);
    assert.equal(telRes.error.retryable, true);
    assert.ok(telElapsed < 500, `telemetry timeout must resolve quickly without hanging (${telElapsed}ms)`);

    const apiRes = await client.getView('run_1');
    assert.equal(apiRes.ok, false);
    assert.equal(apiRes.error.retryable, true);
  }
});

test('PR-9 BlockRendererRegistry hardening: catches ancestor itemId cycles, maxDepth overflow, and renderer throws via errorFallback', () => {
  const reg = new BlockRendererRegistry();
  const errors = [];
  reg.setErrorFallback((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    const kind = msg.includes('cycle detected')
      ? 'cycle_detected'
      : msg.includes('max nesting depth')
        ? 'max_depth_exceeded'
        : 'render_exception';
    errors.push(kind);
    return `ERR:${kind}`;
  });

  const itemA = { itemId: 'item_a', version: '1.0.0', kind: 'ownclass.group', publicPayload: {} };
  const itemB = { itemId: 'item_b', version: '1.0.0', kind: 'ownclass.group', publicPayload: {} };
  reg.register({
    kind: 'ownclass.group',
    displayName: 'Group',
    render: (ctx) => {
      const next = ctx.item.itemId === 'item_a' ? itemB : itemA;
      return `${ctx.item.itemId}->${ctx.renderBlock(next)}`;
    },
  });

  // Cycle item_a -> item_b -> item_a detected immediately!
  const cycleOut = reg.render({ item: itemA, mode: 'interactive' });
  assert.equal(cycleOut, 'item_a->item_b->ERR:cycle_detected');

  // Deep non-cyclic chain exceeding maxDepth=3 stops cleanly at depth 4
  reg.register({
    kind: 'ownclass.deep',
    displayName: 'Deep',
    render: (ctx) => {
      const idx = Number(ctx.item.itemId.split('_')[1] ?? '0');
      const child = { itemId: `d_${idx + 1}`, version: '1.0.0', kind: 'ownclass.deep', publicPayload: {} };
      return `${ctx.item.itemId}(${ctx.renderBlock(child)})`;
    },
  });
  const deepOut = reg.render({
    item: { itemId: 'd_0', version: '1.0.0', kind: 'ownclass.deep', publicPayload: {} },
    mode: 'interactive',
    maxDepth: 3,
  });
  assert.equal(deepOut, 'd_0(d_1(d_2(d_3(ERR:max_depth_exceeded))))');

  // Synchronous throw inside block renderer caught cleanly
  reg.register({
    kind: 'ownclass.boom',
    displayName: 'Boom',
    render: () => {
      throw new Error('corrupted markdown AST');
    },
  });
  const boomOut = reg.render({
    item: { itemId: 'b_1', version: '1.0.0', kind: 'ownclass.boom', publicPayload: {} },
    mode: 'interactive',
  });
  assert.equal(boomOut, 'ERR:render_exception');
  assert.deepEqual(errors, ['cycle_detected', 'max_depth_exceeded', 'render_exception']);
});
