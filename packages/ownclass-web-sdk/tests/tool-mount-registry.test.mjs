import test from 'node:test';
import assert from 'node:assert/strict';
import { OwnClassKernelClient, ToolActivationController, ToolMountRegistry } from '../dist/index.js';

test('ToolMountRegistry: dynamic icon relocation, opt-out, keepAlive canvas preservation & scoped subscriptions (C-1, M-1, M-2)', () => {
  const reg = new ToolMountRegistry();

  reg.register({
    toolId: 'ownclass.ink',
    displayName: '手写',
    iconKey: 'pen',
    allowedMounts: ['block-header', 'page-header'],
    defaultMount: 'block-header',
    surfaceMount: 'slot-inline',
    activationMode: 'toggle',
    keepAlive: true,
    exclusiveGroup: 'pointer-capture',
    defaultOrder: 10,
    isAvailable: (ctx) => Boolean(ctx.slotDriverIds?.includes('ownclass.ink')),
    renderTrigger: (ctx) => `BTN:ink:${ctx.isActive}`,
    renderSurface: (ctx) => `SURFACE:ink:${ctx.mount}:active=${ctx.isActive}`,
  });

  reg.register({
    toolId: 'ownclass.annotation',
    displayName: '批注',
    iconKey: 'highlighter',
    allowedMounts: ['block-header', 'page-header'],
    defaultMount: 'block-header',
    surfaceMount: 'block-overlay',
    activationMode: 'toggle',
    exclusiveGroup: 'pointer-capture',
    defaultOrder: 20,
    isAvailable: (ctx) => Boolean(ctx.nodeId),
    renderTrigger: (ctx) => `BTN:ann:${ctx.isActive}`,
    renderSurface: (ctx) => `SURFACE:ann:${ctx.mount}`,
  });

  // C-1 & C-2: When page-header binds to focused nodeId ('q1'), annotation & ink both appear & activate q1's surfaces!
  const pageHeaderCtx = { scopeKey: 'q1', nodeId: 'q1', slotDriverIds: ['ownclass.ink'], readOnly: false, role: 'student' };
  const customPlacement = {
    'ownclass.annotation': { mount: 'page-header', order: 1 },
    'ownclass.ink': { mount: 'page-header', order: 2 },
  };
  assert.deepEqual(
    reg.resolveTriggersForMount('page-header', pageHeaderCtx, customPlacement).map((p) => p.toolId),
    ['ownclass.annotation', 'ownclass.ink']
  );

  // M-1 & M-2: Scoped subscriptions notify ONLY the affected scope, and keepAlive keeps ink mounted while hidden!
  const ctrl = new ToolActivationController(reg);
  let q1Notifications = 0;
  let q2Notifications = 0;
  ctrl.subscribeScope('q1', () => { q1Notifications++; });
  ctrl.subscribeScope('q2', () => { q2Notifications++; });

  assert.equal(ctrl.shouldMountSurface('q1', 'ownclass.ink'), false);
  ctrl.toggle('q1', 'ownclass.ink');
  assert.equal(ctrl.isActive('q1', 'ownclass.ink'), true);
  assert.equal(ctrl.shouldMountSurface('q1', 'ownclass.ink'), true);
  assert.equal(q1Notifications, 1);
  assert.equal(q2Notifications, 0, 'Toggling q1 must NEVER notify q2 subscribers');

  // Switch to annotation in same exclusiveGroup -> ink becomes inactive, STILL mounted (keepAlive=true) so Undo stack survives!
  ctrl.toggle('q1', 'ownclass.annotation');
  assert.equal(ctrl.isActive('q1', 'ownclass.annotation'), true);
  assert.equal(ctrl.isActive('q1', 'ownclass.ink'), false);
  assert.equal(ctrl.shouldMountSurface('q1', 'ownclass.ink'), true, 'keepAlive keeps InkPad mounted (hidden) to preserve Undo stack');

  // Resetting controller clears both active & mounted sets (e.g. on runId change)
  ctrl.resetAll();
  assert.equal(ctrl.shouldMountSurface('q1', 'ownclass.ink'), false);
});

test('P1-Track 5: cross-scope exclusiveGroup preemption across questions & materials with selective 2-scope notification and AI companion coexistence', () => {
  const reg = new ToolMountRegistry();
  for (const [toolId, keepAlive] of [
    ['ownclass.ink', true],
    ['ownclass.annotation', true],
    ['ownclass.scratchpad', true],
    ['ownclass.material_ink', true],
  ]) {
    reg.register({
      toolId,
      displayName: toolId,
      iconKey: 'pen',
      allowedMounts: ['block-header'],
      defaultMount: 'block-header',
      surfaceMount: 'slot-inline',
      activationMode: 'toggle',
      keepAlive,
      exclusiveGroup: 'pointer-capture',
      renderSurface: () => toolId,
    });
  }
  reg.register({
    toolId: 'ownclass.ai_companion',
    displayName: 'AI 伴学',
    iconKey: 'sparkles',
    allowedMounts: ['block-header'],
    defaultMount: 'block-header',
    surfaceMount: 'floating-panel',
    activationMode: 'toggle',
    renderSurface: () => 'ai',
  });

  const ctrl = new ToolActivationController(reg);
  const notifyCounts = new Map();
  for (let i = 1; i <= 20; i += 1) {
    const scope = `q${i}`;
    notifyCounts.set(scope, 0);
    ctrl.subscribeScope(scope, () => notifyCounts.set(scope, (notifyCounts.get(scope) ?? 0) + 1));
  }
  notifyCounts.set('material:m1', 0);
  ctrl.subscribeScope('material:m1', () => notifyCounts.set('material:m1', (notifyCounts.get('material:m1') ?? 0) + 1));

  // Open AI companion & ink on q1
  ctrl.activate('q1', 'ownclass.ai_companion');
  ctrl.activate('q1', 'ownclass.ink');
  assert.equal(ctrl.isActive('q1', 'ownclass.ai_companion'), true);
  assert.equal(ctrl.isActive('q1', 'ownclass.ink'), true);
  assert.equal(notifyCounts.get('q1'), 2);
  assert.equal(notifyCounts.get('q2'), 0);

  // Activating annotation on q2 preempts q1's ink (keeps q1 InkPad mounted via keepAlive & keeps q1 AI companion active!)
  // and notifies ONLY q1 and q2 among 21 scopes!
  ctrl.activate('q2', 'ownclass.annotation');
  assert.equal(ctrl.isActive('q2', 'ownclass.annotation'), true);
  assert.equal(ctrl.isActive('q1', 'ownclass.ink'), false);
  assert.equal(ctrl.shouldMountSurface('q1', 'ownclass.ink'), true, 'preempted q1 InkPad stays mounted via keepAlive');
  assert.equal(ctrl.isActive('q1', 'ownclass.ai_companion'), true, 'non-exclusive AI companion stays active');
  assert.equal(notifyCounts.get('q1'), 3);
  assert.equal(notifyCounts.get('q2'), 1);
  for (let i = 3; i <= 20; i += 1) {
    assert.equal(notifyCounts.get(`q${i}`), 0, `idle scope q${i} must receive 0 notifications`);
  }
  assert.equal(notifyCounts.get('material:m1'), 0);

  // Activating shared material ink preempts q2 annotation; then scratchpad on q3 preempts material ink
  ctrl.toggle('material:m1', 'ownclass.material_ink');
  assert.equal(ctrl.isActive('material:m1', 'ownclass.material_ink'), true);
  assert.equal(ctrl.isActive('q2', 'ownclass.annotation'), false);
  assert.equal(notifyCounts.get('q2'), 2);
  assert.equal(notifyCounts.get('material:m1'), 1);

  ctrl.toggle('q3', 'ownclass.scratchpad');
  assert.equal(ctrl.isActive('q3', 'ownclass.scratchpad'), true);
  assert.equal(ctrl.isActive('material:m1', 'ownclass.material_ink'), false);
  assert.equal(notifyCounts.get('material:m1'), 2);
  assert.equal(notifyCounts.get('q3'), 1);
});

test('P1-Track 5: OwnClassKernelClient.getNodeAnnotation appends ?phase=correction only for correction phase', async () => {
  const urls = [];
  const client = new OwnClassKernelClient({
    baseUrl: '',
    fetchImpl: async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ ok: true, value: { revision: 0, draft: null } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  await client.getNodeAnnotation('run_1', 'node_1');
  await client.getNodeAnnotation('run_1', 'node_1', undefined, { phase: 'scratch' });
  await client.getNodeAnnotation('run_1', 'node_1', undefined, { phase: 'correction' });

  assert.deepEqual(urls, [
    '/api/v3/annotations/run_1/node_1',
    '/api/v3/annotations/run_1/node_1',
    '/api/v3/annotations/run_1/node_1?phase=correction',
  ]);
});
