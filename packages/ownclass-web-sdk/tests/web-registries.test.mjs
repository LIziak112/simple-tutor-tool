import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BlockRendererRegistry, OwnClassKernelClient, SlotToolRegistry } from '../dist/index.js';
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
