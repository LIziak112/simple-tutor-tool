import assert from 'node:assert/strict';
import test from 'node:test';
import { InkCanvasEngine } from '../dist/index.js';

test('PR #214: InkCanvasEngine exposes live activeStroke during drag, excludes transient predicted points from archive, and rejects touch scroll when configured', () => {
  const engine = new InkCanvasEngine({
    toolbar: { activeTool: 'pen', color: '#1D4ED8', width: 3 },
    allowTouchDraw: false,
  });

  // Finger touch scroll should not start a stroke when allowTouchDraw is false
  const touchRes = engine.onPointerDown({
    pointerId: 10,
    pointerType: 'touch',
    x: 100,
    y: 100,
    pressure: 0.5,
    timestampMs: 1000,
  });
  assert.equal(touchRes.accepted, false);
  assert.equal(engine.getActiveStroke(), null);

  // Pen down + move must expose accepted points + transient predicted points BEFORE pointerUp
  const downRes = engine.onPointerDown({
    pointerId: 1,
    pointerType: 'pen',
    x: 50,
    y: 60,
    pressure: 0.4,
    timestampMs: 1010,
  });
  assert.equal(downRes.accepted, true);
  assert.equal(engine.getStrokes().length, 0);

  const moveRes = engine.onPointerMove(
    {
      pointerId: 1,
      pointerType: 'pen',
      x: 120,
      y: 140,
      pressure: 0.75,
      timestampMs: 1026,
    },
    [
      {
        pointerId: 1,
        pointerType: 'pen',
        x: 135,
        y: 155,
        pressure: 0.75,
        timestampMs: 1034,
      },
    ]
  );
  assert.equal(moveRes.accepted, true);
  assert.equal(engine.getStrokes().length, 0, 'unconfirmed stroke must not enter archive before pointerUp');

  const live = engine.getActiveStroke();
  assert.ok(live, 'getActiveStroke() must be non-null while pointer is down');
  assert.equal(live.color, '#1D4ED8');
  assert.equal(live.width, 3);
  assert.equal(live.points.length, 2);
  assert.equal(live.transientPoints.length, 1);
  assert.equal(live.transientPoints[0]?.x, 135);

  // PointerUp commits exactly 1 stroke without transient predicted points and clears activeStroke
  const finalized = engine.onPointerUp(1);
  assert.ok(finalized);
  assert.equal(engine.getActiveStroke(), null);
  assert.equal(engine.getStrokes().length, 1);
  assert.equal(engine.getStrokes()[0]?.points.length, 2, 'predicted points must never enter archived stroke');
  assert.deepEqual(
    engine.getStrokes()[0]?.points.map((p) => ({ x: p.x, y: p.y, p: p.pressure })),
    [
      { x: 50, y: 60, p: 0.4 },
      { x: 120, y: 140, p: 0.75 },
    ]
  );

  // PointerCancel clears live preview without adding a stroke
  engine.onPointerDown({
    pointerId: 2,
    pointerType: 'pen',
    x: 200,
    y: 210,
    pressure: 0.6,
    timestampMs: 2000,
  });
  assert.ok(engine.getActiveStroke());
  engine.onPointerCancel(2);
  assert.equal(engine.getActiveStroke(), null);
  assert.equal(engine.getStrokes().length, 1);
});
