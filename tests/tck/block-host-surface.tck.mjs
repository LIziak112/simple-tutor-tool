import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AnchorIdSchema,
  ItemIdSchema,
  ItemVersionSchema,
  LayoutRevisionSchema,
  FakeBlockHostSurface,
  DomBlockHostSurface,
} from '@ownclass/workspace-shell';

/**
 * Shared Dual-Implementation TCK (W-VG-3 / W-5 / W-6):
 * Runs identical assertions against BOTH FakeBlockHostSurface and DomBlockHostSurface.
 */
function runSharedBlockHostTck(label, factory) {
  test(`BlockHostSurface TCK [${label}]: overlap tie-break (depth > area > anchorId) & scroll invalidation + dual-segment stroke closure`, () => {
    const { surface, triggerScroll } = factory();

    // 1. Overlapping root (depth=0) and para (depth=1) -> must hit para
    const rev0 = surface.currentLayoutRevision;
    const hit0 = surface.resolveTransientHitAt({ point: { x: 40, y: 40 }, expectedRevision: rev0 });
    assert.equal(hit0.hit, 'matched');
    assert.equal(hit0.anchorId, 'para_1');

    // 2. Stale expectedRevision rejected
    const stale = surface.resolveTransientHitAt({
      point: { x: 40, y: 40 },
      expectedRevision: LayoutRevisionSchema.parse(rev0 + 99),
    });
    assert.equal(stale.hit, 'missed');

    // 3. Internal scroll (container size unchanged) increments LayoutRevision and fires callback for dual-segment stroke closure
    const observedRevs = [];
    const unsub = surface.onLayoutRevisionChange((next) => observedRevs.push(next));
    const beforeSnap = surface.getLayoutSnapshot();
    triggerScroll(20); // scrolls para_1 up by 20px
    const afterSnap = surface.getLayoutSnapshot();
    unsub();

    assert.equal(observedRevs.length, 1);
    assert.equal(afterSnap.layoutRevision, rev0 + 1);
    const paraBefore = beforeSnap.anchors.find((a) => a.anchorId === 'para_1');
    const paraAfter = afterSnap.anchors.find((a) => a.anchorId === 'para_1');
    assert.equal(paraBefore?.status, 'visible');
    assert.equal(paraAfter?.status, 'visible');
    assert.equal(paraBefore.rect.y - paraAfter.rect.y, 20);
  });
}

runSharedBlockHostTck('FakeBlockHostSurface', () => {
  const itemId = ItemIdSchema.parse('item_1');
  const itemVersion = ItemVersionSchema.parse('1.0.0');
  let scrollY = 0;
  let rev = 0;
  const makeSnap = () => ({
    itemId,
    itemVersion,
    layoutRevision: LayoutRevisionSchema.parse(rev),
    surfaceSize: { width: 800, height: 600 },
    anchors: [
      {
        status: 'visible',
        anchorId: AnchorIdSchema.parse('root'),
        depth: 0,
        rect: { x: 0, y: 0, width: 500, height: 500 },
        layoutRevision: LayoutRevisionSchema.parse(rev),
      },
      {
        status: 'visible',
        anchorId: AnchorIdSchema.parse('para_1'),
        depth: 1,
        rect: { x: 20, y: 30 - scrollY, width: 200, height: 100 },
        layoutRevision: LayoutRevisionSchema.parse(rev),
      },
    ],
  });
  const surface = new FakeBlockHostSurface(makeSnap());
  return {
    surface,
    triggerScroll(delta) {
      scrollY += delta;
      rev += 1;
      surface.updateSnapshot(makeSnap());
    },
  };
});

runSharedBlockHostTck('DomBlockHostSurface', () => {
  let scrollY = 0;
  const container = {
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 800, height: 600 }),
    queryAnchors: () => [
      {
        anchorId: AnchorIdSchema.parse('root'),
        depth: 0,
        getBoundingClientRect: () => ({ left: 10, top: 10, width: 500, height: 500 }),
      },
      {
        anchorId: AnchorIdSchema.parse('para_1'),
        depth: 1,
        getBoundingClientRect: () => ({ left: 30, top: 40 - scrollY, width: 200, height: 100 }),
      },
      {
        // Zero-area anchor MUST be ignored as offscreen/non-hittable
        anchorId: AnchorIdSchema.parse('zero_el'),
        depth: 5,
        getBoundingClientRect: () => ({ left: 30, top: 40, width: 0, height: 10 }),
      },
    ],
  };
  const surface = new DomBlockHostSurface({
    itemId: ItemIdSchema.parse('item_1'),
    itemVersion: ItemVersionSchema.parse('1.0.0'),
    container,
  });
  return {
    surface,
    triggerScroll(delta) {
      scrollY += delta;
      surface.markDirty();
      surface.flushPendingMeasurement();
    },
  };
});
