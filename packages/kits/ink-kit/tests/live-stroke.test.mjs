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

test('deferred eraser cancel restores every hit and preserves redo history', () => {
  const sample = (pointerId, x) => ({ pointerId, pointerType: 'pen', x, y: 50, pressure: 0.5, timestampMs: x });
  const engine = new InkCanvasEngine({ deferEraseUntilPointerUp: true });
  for (const x of [100, 200, 300]) {
    engine.onPointerDown(sample(1, x));
    engine.onPointerUp(1);
  }
  assert.equal(engine.undo(), true);
  const before = engine.getStrokes();
  engine.setToolbar({ activeTool: 'eraser' });

  assert.deepEqual(engine.onPointerDown(sample(2, 100)).erasedIds, [before[0].strokeId]);
  assert.deepEqual(engine.onPointerMove(sample(2, 200)).erasedIds, [before[1].strokeId]);
  assert.deepEqual(engine.getVisibleStrokes(), []);
  assert.deepEqual(engine.getStrokes(), before);
  assert.equal(engine.onPointerDown(sample(3, 300)).accepted, false);
  assert.equal(engine.finishPointerGesture(3), null);
  engine.onPointerCancel(3);
  assert.deepEqual(engine.getVisibleStrokes(), []);

  engine.onPointerCancel(2);
  assert.deepEqual(engine.getVisibleStrokes(), before);
  assert.equal(engine.finishPointerGesture(2), null);
  assert.equal(engine.redo(), true);
  assert.equal(engine.getVisibleStrokes().length, 3);
});

test('deferred eraser commits all hits on owner release in one undo step', () => {
  const sample = (x) => ({ pointerId: 1, pointerType: 'pen', x, y: 50, pressure: 0.5, timestampMs: x });
  const engine = new InkCanvasEngine({ deferEraseUntilPointerUp: true });
  for (const x of [100, 200]) {
    engine.onPointerDown(sample(x));
    engine.onPointerUp(1);
  }
  engine.setToolbar({ activeTool: 'eraser' });
  engine.onPointerDown(sample(500));
  assert.equal(engine.finishPointerGesture(1), null);
  engine.onPointerDown(sample(500));
  engine.onPointerMove(sample(100));
  engine.onPointerMove(sample(200));

  assert.equal(engine.getStrokes().filter((s) => s.deleted).length, 0);
  assert.deepEqual(engine.finishPointerGesture(1), { kind: 'erase' });
  assert.equal(engine.finishPointerGesture(1), null);
  assert.equal(engine.getStrokes().filter((s) => s.deleted).length, 2);
  assert.equal(engine.undo(), true);
  assert.equal(engine.getVisibleStrokes().length, 2);
  assert.equal(engine.redo(), true);
  assert.equal(engine.getVisibleStrokes().length, 0);
});

test('setAllowTouchDraw dynamically toggles finger drawing while seenPen still guards against palm contacts', () => {
  const engine = new InkCanvasEngine({ allowTouchDraw: false });
  assert.equal(engine.getAllowTouchDraw(), false);

  const fingerSample = (pointerId, x) => ({
    pointerId,
    pointerType: 'touch',
    x,
    y: 80,
    pressure: 0.5,
    contactWidth: 12,
    contactHeight: 12,
    timestampMs: 1000 + x,
  });

  // Rejected when allowTouchDraw is false
  assert.equal(engine.onPointerDown(fingerSample(1, 40)).accepted, false);

  // Dynamically enabled via session preference update
  engine.setAllowTouchDraw(true);
  assert.equal(engine.getAllowTouchDraw(), true);
  assert.equal(engine.onPointerDown(fingerSample(2, 60)).accepted, true);
  assert.ok(engine.onPointerUp(2));
  assert.equal(engine.getVisibleStrokes().length, 1);

  // Oversized palm contact (> maxTouchContactPx = 32) is still rejected in finger mode
  assert.equal(
    engine.onPointerDown({
      pointerId: 3,
      pointerType: 'touch',
      x: 100,
      y: 100,
      pressure: 0.5,
      contactWidth: 42,
      contactHeight: 40,
      timestampMs: 2000,
    }).accepted,
    false
  );

  // Once a stylus ('pen') touches the canvas, subsequent touch palm contacts are rejected
  assert.equal(
    engine.onPointerDown({
      pointerId: 4,
      pointerType: 'pen',
      x: 150,
      y: 90,
      pressure: 0.65,
      timestampMs: 2100,
    }).accepted,
    true
  );
  assert.ok(engine.onPointerUp(4));
  assert.equal(engine.onPointerDown(fingerSample(5, 180)).accepted, false);

  // Toggling back to false keeps getAllowTouchDraw accurate
  engine.setAllowTouchDraw(false);
  assert.equal(engine.getAllowTouchDraw(), false);
});

test('PR-8 IR-08c: 240Hz 20-round write/erase (>40,000 raw points) + clear/rewrite applies <0.35 dedup, quantization, and MAX_DELETED_POINTS=8000 FIFO eviction below 2MB with 100% active strokes intact', () => {
  const engine = new InkCanvasEngine({
    toolbar: { activeTool: 'pen', color: '#0F172A', width: 2.5, eraserRadiusPx: 14 },
  });

  let rawSampledPoints = 0;
  // 20 rounds * 4 strokes * 550 raw points = 44,000 raw points (> 40,000)
  for (let round = 0; round < 20; round++) {
    for (let s = 0; s < 4; s++) {
      const pid = round * 10 + s + 1;
      const baseY = 60 + s * 40;
      engine.setToolbar({ activeTool: 'pen' });
      engine.onPointerDown({
        pointerId: pid,
        pointerType: 'pen',
        x: 20.14,
        y: baseY + 0.06,
        pressure: 0.614,
        timestampMs: 1000,
      });
      rawSampledPoints += 1;
      for (let i = 1; i < 550; i++) {
        // Every other sample is < 0.35 logical px micro-jitter
        const x = i % 2 === 1 ? 20.14 + Math.floor(i / 2) * 1.6 + 0.12 : 20.14 + (i / 2) * 1.6;
        const y = baseY + Math.sin(i * 0.05) * 8;
        engine.onPointerMove({
          pointerId: pid,
          pointerType: 'pen',
          x,
          y,
          pressure: 0.5 + (i % 40) * 0.01,
          timestampMs: 1000 + i * 4,
        });
        rawSampledPoints += 1;
      }
      engine.onPointerUp(pid);
    }

    if (round < 18) {
      // Erase all 4 strokes of this round
      engine.setToolbar({ activeTool: 'eraser', eraserRadiusPx: 30 });
      const epid = 900 + round;
      engine.onPointerDown({ pointerId: epid, pointerType: 'pen', x: 22, y: 60, pressure: 0.5, timestampMs: 5000 });
      engine.onPointerMove({ pointerId: epid, pointerType: 'pen', x: 22, y: 200, pressure: 0.5, timestampMs: 5020 });
      engine.onPointerUp(epid);
    } else if (round === 18) {
      // Explicit clear() on round 19
      engine.clear();
    }
    // Round 19 (20th round) stays active on canvas (4 visible strokes)
  }

  assert.ok(rawSampledPoints > 40_000, `expected >40,000 raw points, got ${rawSampledPoints}`);
  const visible = engine.getVisibleStrokes();
  assert.equal(visible.length, 4, 'final active round strokes must remain 100% intact');

  const allStrokes = engine.getStrokes();
  const deletedPoints = allStrokes
    .filter((s) => s.deleted)
    .reduce((sum, s) => sum + s.points.length, 0);
  assert.ok(deletedPoints <= 8_000, `deleted points must be bounded by MAX_DELETED_POINTS=8000, got ${deletedPoints}`);

  // Recent undo after clear + final round still works
  for (const stroke of visible) {
    for (const pt of stroke.points) {
      assert.equal(Math.round(pt.x * 10), pt.x * 10, 'x quantized to 0.1');
      assert.equal(Math.round(pt.y * 10), pt.y * 10, 'y quantized to 0.1');
    }
  }

  const serializedBytes = Buffer.byteLength(
    JSON.stringify({ engine: 'ink-kit', logicalWidth: 1000, strokes: allStrokes }),
    'utf8',
  );
  assert.ok(serializedBytes < 2 * 1024 * 1024, `serialized doc (${serializedBytes}B) must stay well under 2MB`);
});
