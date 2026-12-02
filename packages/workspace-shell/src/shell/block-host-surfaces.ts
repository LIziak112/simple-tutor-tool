import {
  LayoutRevisionSchema,
  LayoutSnapshotSchema,
  resolveAnchorFromSnapshot,
  type AnchorHitResult,
  type AnchorId,
  type AnchorViewportMeasurement,
  type BlockHostSurface,
  type ItemId,
  type ItemVersion,
  type LayoutRevision,
  type LayoutSnapshot,
  type SurfacePoint,
} from '../core/index.js';

/**
 * FakeBlockHostSurface (for deterministic TCK & pure tests).
 * Shares 100% of BlockHostSurface TCK with DomBlockHostSurface.
 */
export class FakeBlockHostSurface implements BlockHostSurface {
  public readonly itemId: ItemId;
  public readonly itemVersion: ItemVersion;
  private snapshot: LayoutSnapshot;
  private readonly listeners = new Set<(next: LayoutRevision) => void>();

  constructor(initial: LayoutSnapshot) {
    this.snapshot = LayoutSnapshotSchema.parse(initial);
    this.itemId = this.snapshot.itemId;
    this.itemVersion = this.snapshot.itemVersion;
  }

  get currentLayoutRevision(): LayoutRevision {
    return this.snapshot.layoutRevision;
  }

  getLayoutSnapshot(): LayoutSnapshot {
    return this.snapshot;
  }

  updateSnapshot(next: LayoutSnapshot): void {
    this.snapshot = LayoutSnapshotSchema.parse(next);
    for (const cb of this.listeners) cb(this.snapshot.layoutRevision);
  }

  resolveTransientHitAt(input: { readonly point: SurfacePoint; readonly expectedRevision?: LayoutRevision }): AnchorHitResult {
    return resolveAnchorFromSnapshot({
      snapshot: this.snapshot,
      point: input.point,
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
    });
  }

  measureAnchorInViewport(input: { readonly anchorId: AnchorId }): AnchorViewportMeasurement {
    const found = this.snapshot.anchors.find((a) => a.anchorId === input.anchorId);
    if (!found) return { status: 'not_in_content', anchorId: input.anchorId };
    return found;
  }

  onLayoutRevisionChange(cb: (nextRevision: LayoutRevision) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
}

export interface DomAnchorElementPort {
  readonly anchorId: AnchorId;
  readonly depth: number;
  getBoundingClientRect(): { readonly left: number; readonly top: number; readonly width: number; readonly height: number };
}

export interface DomContainerPort {
  getBoundingClientRect(): { readonly left: number; readonly top: number; readonly width: number; readonly height: number };
  queryAnchors(): readonly DomAnchorElementPort[];
}

/**
 * DomBlockHostSurface (Layer 1 runtime shell):
 * Merges ResizeObserver, internal scroll, visualViewport, and content invalidation into a single dirty queue,
 * executing bounded read/write-phased batch measurements per frame and notifying active stroke controllers.
 */
export class DomBlockHostSurface implements BlockHostSurface {
  public readonly itemId: ItemId;
  public readonly itemVersion: ItemVersion;
  private readonly container: DomContainerPort;
  private revision: LayoutRevision;
  private snapshot: LayoutSnapshot;
  private dirty = false;
  private readonly listeners = new Set<(next: LayoutRevision) => void>();

  constructor(input: { readonly itemId: ItemId; readonly itemVersion: ItemVersion; readonly container: DomContainerPort }) {
    this.itemId = input.itemId;
    this.itemVersion = input.itemVersion;
    this.container = input.container;
    this.revision = LayoutRevisionSchema.parse(0);
    this.snapshot = this.measureNow();
  }

  get currentLayoutRevision(): LayoutRevision {
    return this.revision;
  }

  getLayoutSnapshot(): LayoutSnapshot {
    return this.snapshot;
  }

  /** Called by ResizeObserver, capture-phase scroll, visualViewport, or content change listeners. */
  markDirty(): void {
    this.dirty = true;
  }

  /** Invoked at most once per animation frame (bounded read phase -> monotonic revision -> notify). */
  flushPendingMeasurement(): boolean {
    if (!this.dirty) return false;
    this.dirty = false;
    this.revision = LayoutRevisionSchema.parse(this.revision + 1);
    this.snapshot = this.measureNow();
    for (const cb of this.listeners) cb(this.revision);
    return true;
  }

  private measureNow(): LayoutSnapshot {
    const cRect = this.container.getBoundingClientRect();
    const anchors: AnchorViewportMeasurement[] = [];
    for (const el of this.container.queryAnchors()) {
      const r = el.getBoundingClientRect();
      const relX = r.left - cRect.left;
      const relY = r.top - cRect.top;
      if (r.width <= 0 || r.height <= 0) {
        // Zero-area rects are never visible hit targets
        anchors.push({ status: 'offscreen', anchorId: el.anchorId, layoutRevision: this.revision });
        continue;
      }
      const inView = relX + r.width > 0 && relY + r.height > 0 && relX < cRect.width && relY < cRect.height;
      if (!inView) {
        anchors.push({ status: 'offscreen', anchorId: el.anchorId, layoutRevision: this.revision });
      } else {
        anchors.push({
          status: 'visible',
          anchorId: el.anchorId,
          depth: el.depth,
          rect: { x: relX, y: relY, width: r.width, height: r.height },
          layoutRevision: this.revision,
        });
      }
    }
    return LayoutSnapshotSchema.parse({
      itemId: this.itemId,
      itemVersion: this.itemVersion,
      layoutRevision: this.revision,
      surfaceSize: { width: Math.max(0, cRect.width), height: Math.max(0, cRect.height) },
      anchors,
    });
  }

  resolveTransientHitAt(input: { readonly point: SurfacePoint; readonly expectedRevision?: LayoutRevision }): AnchorHitResult {
    return resolveAnchorFromSnapshot({
      snapshot: this.snapshot,
      point: input.point,
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
    });
  }

  measureAnchorInViewport(input: { readonly anchorId: AnchorId }): AnchorViewportMeasurement {
    const found = this.snapshot.anchors.find((a) => a.anchorId === input.anchorId);
    if (!found) return { status: 'not_in_content', anchorId: input.anchorId };
    return found;
  }

  onLayoutRevisionChange(cb: (nextRevision: LayoutRevision) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
}
