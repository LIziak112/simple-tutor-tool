import test from 'node:test';
import assert from 'node:assert/strict';
import { InkCanvasEngine } from '@ownclass/ink-kit';
import { createHandwritingToolDescriptor } from '@ownclass/ext-handwriting';
import { createAnnotationToolDescriptor } from '@ownclass/ext-annotation';
import { createScratchpadToolDescriptor } from '@ownclass/ext-scratchpad';
import { AuthoringStudioSession } from '@ownclass/authoring-studio';
import {
  AnchorIdSchema,
  FakeBlockHostSurface,
  ItemIdSchema,
  ItemVersionSchema,
  LayoutRevisionSchema,
  LeaseEpochSchema,
  NodeIdSchema,
  RunIdSchema,
  ScopeKeySchema,
  SlotIdSchema,
  ActorOpaqueIdSchema,
} from '@ownclass/workspace-shell';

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

test('extensions/* (handwriting / annotation / scratchpad): strict 3-mode paired descriptors & zero horizontal coupling', async () => {
  // 1. Handwriting (slot_delivery)
  let hwHandle;
  const hwDesc = createHandwritingToolDescriptor((h) => {
    hwHandle = h;
  });
  assert.equal(hwDesc.persistenceMode, 'slot_delivery');
  const unmountHw = hwDesc.renderInstance({
    mode: 'slot_delivery_writable',
    scopeKey: ScopeKeySchema.parse('n1'),
    initialDraft: { strokes: [] },
    lease: {
      kind: 'slot_delivery',
      runId: RunIdSchema.parse('i1:run_1'),
      nodeId: NodeIdSchema.parse('n1'),
      slotId: SlotIdSchema.parse('s1'),
      scopeKey: ScopeKeySchema.parse('n1'),
      leaseEpoch: LeaseEpochSchema.parse(1),
      originErasureSeq: 0,
    },
    saveLocalDraft: async () => {},
    commitDelivery: async () => ({ status: 'committed', artifactId: 'art_hw_1' }),
  });
  hwHandle.engine.onPointerDown({ pointerId: 1, pointerType: 'pen', x: 5, y: 5, pressure: 0.5, timestampMs: 1 }, 0);
  hwHandle.engine.onPointerUp(1);
  const committed = await hwHandle.submitCurrent();
  assert.deepEqual(committed, { status: 'committed', artifactId: 'art_hw_1' });
  unmountHw();

  // 2. Annotation (node_annotation) reacts to BlockHostSurface layout shift with zero-tear split
  const surface = new FakeBlockHostSurface({
    itemId: ItemIdSchema.parse('item_1'),
    itemVersion: ItemVersionSchema.parse('1.0.0'),
    layoutRevision: LayoutRevisionSchema.parse(0),
    surfaceSize: { width: 500, height: 400 },
    anchors: [
      {
        status: 'visible',
        anchorId: AnchorIdSchema.parse('root'),
        depth: 0,
        rect: { x: 0, y: 0, width: 500, height: 400 },
        layoutRevision: LayoutRevisionSchema.parse(0),
      },
    ],
  });
  let annHandle;
  const annDesc = createAnnotationToolDescriptor((h) => {
    annHandle = h;
  });
  assert.equal(annDesc.persistenceMode, 'node_annotation');
  const unmountAnn = annDesc.renderInstance({
    mode: 'node_annotation_writable',
    scopeKey: ScopeKeySchema.parse('n1'),
    initialDraft: { anchorTargetId: 'root', marks: [] },
    hostSurface: surface,
    baseRevision: 0,
    lease: {
      kind: 'node_annotation',
      learnerOpaqueId: ActorOpaqueIdSchema.parse('opq_1'),
      runId: RunIdSchema.parse('i1:run_1'),
      nodeId: NodeIdSchema.parse('n1'),
      scopeKey: ScopeKeySchema.parse('n1'),
      leaseEpoch: LeaseEpochSchema.parse(1),
      originErasureSeq: 0,
    },
    saveAnnotation: async () => ({ status: 'saved', newRevision: 1, replayed: false }),
  });
  annHandle.engine.onPointerDown({ pointerId: 1, pointerType: 'pen', x: 20, y: 20, pressure: 0.5, timestampMs: 1 }, 0);
  surface.updateSnapshot({
    itemId: ItemIdSchema.parse('item_1'),
    itemVersion: ItemVersionSchema.parse('1.0.0'),
    layoutRevision: LayoutRevisionSchema.parse(1),
    surfaceSize: { width: 500, height: 400 },
    anchors: [
      {
        status: 'visible',
        anchorId: AnchorIdSchema.parse('root'),
        depth: 0,
        rect: { x: 0, y: -10, width: 500, height: 400 },
        layoutRevision: LayoutRevisionSchema.parse(1),
      },
    ],
  });
  annHandle.engine.onPointerUp(1);
  // Active stroke was automatically split across rev 0 and rev 1!
  assert.equal(annHandle.engine.getStrokes().length, 2);
  assert.equal(annHandle.engine.getStrokes()[0].layoutRevision, 0);
  assert.equal(annHandle.engine.getStrokes()[1].layoutRevision, 1);
  unmountAnn();

  // 3. Scratchpad (local_only)
  let savedLocal = 0;
  let spHandle;
  const spDesc = createScratchpadToolDescriptor((h) => {
    spHandle = h;
  });
  assert.equal(spDesc.persistenceMode, 'local_only');
  const unmountSp = spDesc.renderInstance({
    mode: 'local_only',
    scopeKey: ScopeKeySchema.parse('n1'),
    initialDraft: { strokes: [] },
    saveLocalDraft: async () => {
      savedLocal += 1;
    },
  });
  await spHandle.saveLocal();
  assert.equal(savedLocal, 1);
  unmountSp();
});

test('authoring preserves the canonical plain item when an empty diagram overrides session ink', () => {
  const studio = new AuthoringStudioSession();
  studio.diagramEngine.onPointerDown({ pointerId: 1, pointerType: 'pen', x: 1, y: 2, pressure: 0.5, timestampMs: 1 }, 0);
  studio.diagramEngine.onPointerUp(1);

  const result = studio.compileAndLint({
    namespaceId: 'default', ownerPrincipalId: 'author_1', itemId: 'q_plain', version: '1.0.0',
    stemMarkdown: '  Question  ', referenceSolutionMarkdown: '', groundingExcerpt: '', diagramStrokes: [],
    nowIso: '2026-11-26T00:00:00.000Z',
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.item.publicPayload, { stemMd: 'Question', diagramStrokes: [] });
  assert.equal(Object.hasOwn(result.item, 'grounding'), false);
  assert.equal(Object.hasOwn(result.item, 'restrictedAssets'), false);
  assert.equal(result.contentDigest, 'sha256:jcs-v1:b5e6f415fa07c5f94327a6e350e8c0bc39522c76807df918976d111898ec00e7');
});

test('apps/authoring-studio: isolated CMS composes ink-kit and produces linted grounded ContentItem', () => {
  const studio = new AuthoringStudioSession();
  studio.diagramEngine.onPointerDown({ pointerId: 1, pointerType: 'pen', x: 1, y: 2, pressure: 0.5, timestampMs: 1 }, 0);
  studio.diagramEngine.onPointerUp(1);

  // Rejects unsafe <script> in stem
  const bad = studio.compileAndLint({
    namespaceId: 'default',
    ownerPrincipalId: 'author_1',
    itemId: 'q_bad',
    version: '1.0.0',
    stemMarkdown: 'Hello <script>alert(1)</script>',
    nowIso: '2026-11-26T00:00:00.000Z',
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.issues[0].code, 'UNSAFE_RAW_SCRIPT');

  // Produces valid grounded ContentItem with diagram strokes & restricted reference_solution
  const good = studio.compileAndLint({
    namespaceId: 'default',
    ownerPrincipalId: 'author_1',
    itemId: 'q_geo_1',
    version: '1.0.0',
    stemMarkdown: 'Calculate the area of triangle ABC.',
    referenceSolutionMarkdown: 'Area = 1/2 * b * h',
    groundingExcerpt: 'Geometry Chapter 3',
    nowIso: '2026-11-26T00:00:00.000Z',
  });
  assert.equal(good.ok, true);
  assert.equal(good.item?.publicPayload.diagramStrokes.length, 1);
  assert.deepEqual(good.item?.restrictedAssetKeys, ['reference_solution']);
  assert.ok(good.contentDigest?.startsWith('sha256:jcs-v1:'));
});
