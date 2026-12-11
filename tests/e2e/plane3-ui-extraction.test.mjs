import test from 'node:test';
import assert from 'node:assert/strict';
import { InkCanvasEngine } from '@ownclass/ink-kit';

test('packages/kits/ink-kit: stroke capture, palm rejection, tombstone erasing (deleted=true), undo/redo, and zero-tear dual-segment split', () => {
  const engine = new InkCanvasEngine();

  // Pen input enables palm rejection for subsequent touch events
  assert.equal(engine.onPointerDown({ pointerId: 1, pointerType: 'pen', x: 10, y: 10, pressure: 0.5, timestampMs: 1 }, 0).accepted, true);
  assert.equal(engine.onPointerMove({ pointerId: 1, pointerType: 'pen', x: 20, y: 20, pressure: 0.6, timestampMs: 2 }).accepted, true);
  const stroke1 = engine.onPointerUp(1);
  assert.ok(stroke1);
  assert.equal(engine.getVisibleStrokes().length, 1);

  // Touch rejected as palm after pen seen
  assert.equal(engine.onPointerDown({ pointerId: 2, pointerType: 'touch', x: 50, y: 50, pressure: 0.2, timestampMs: 3 }, 0).accepted, false);

  // Eraser marks stroke1 with tombstone deleted=true (historical record preserved!)
  engine.setToolbar({ activeTool: 'eraser', eraserRadiusPx: 15 });
  // P1-8 hover eraser MUST NOT erase when pointer is not down
  assert.equal(engine.onPointerMove({ pointerId: 3, pointerType: 'pen', x: 15, y: 15, pressure: 0, timestampMs: 3 }).accepted, false);
  assert.equal(engine.getVisibleStrokes().length, 1);
  const eraseRes = engine.onPointerDown({ pointerId: 3, pointerType: 'pen', x: 15, y: 15, pressure: 0.5, timestampMs: 4 }, 0);
  assert.deepEqual(eraseRes.erasedIds, [stroke1.strokeId]);
  assert.equal(engine.getVisibleStrokes().length, 0);
  assert.equal(engine.getStrokes().length, 1);
  assert.equal(engine.getStrokes()[0].deleted, true);

  // Undo restores visible stroke; Redo re-applies tombstone
  assert.equal(engine.undo(), true);
  assert.equal(engine.getVisibleStrokes().length, 1);
  assert.equal(engine.redo(), true);
  assert.equal(engine.getVisibleStrokes().length, 0);

  // Active stroke split on layout shift (zero-tear dual-segment closure)
  engine.setToolbar({ activeTool: 'pen' });
  engine.onPointerDown({ pointerId: 4, pointerType: 'pen', x: 100, y: 100, pressure: 0.5, timestampMs: 10 }, 1);
  engine.onPointerMove({ pointerId: 4, pointerType: 'pen', x: 110, y: 105, pressure: 0.5, timestampMs: 11 });
  const sealed = engine.splitActiveStrokeOnLayoutShift(2);
  assert.ok(sealed);
  assert.equal(sealed.layoutRevision, 1);
  engine.onPointerMove({ pointerId: 4, pointerType: 'pen', x: 120, y: 115, pressure: 0.5, timestampMs: 12 });
  const seg2 = engine.onPointerUp(4);
  assert.ok(seg2);
  assert.equal(seg2.layoutRevision, 2);
  // P1-8 single Undo reverts BOTH segments of the continuous split stroke
  const countBeforeUndo = engine.getVisibleStrokes().length;
  assert.equal(countBeforeUndo, 2);
  assert.equal(engine.undo(), true);
  assert.equal(engine.getVisibleStrokes().length, 0);
});
