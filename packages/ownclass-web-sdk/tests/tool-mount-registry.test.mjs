import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolActivationController, ToolMountRegistry } from '../dist/index.js';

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
