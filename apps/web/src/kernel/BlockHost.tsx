import { type ReactNode, useEffect, useRef, useState } from 'react';
import {
  AnchorIdSchema,
  DomBlockHostSurface,
  type BlockHostSurface,
  type DomAnchorElementPort,
  type ItemId,
  type ItemVersion,
} from '@ownclass/workspace-shell';

export interface BlockHostProps {
  readonly itemId: ItemId;
  readonly itemVersion: ItemVersion;
  readonly className?: string;
  readonly children: ReactNode;
  readonly renderOverlay?: (surface: BlockHostSurface) => ReactNode;
}

/**
 * Plane 3 Layer 1 React `<BlockHost>` component (W-A4 / W-5 / W-6):
 * Funnels ResizeObserver, capture-phase scroll, and visualViewport events into a single
 * rAF dirty queue backed by `DomBlockHostSurface`, never mutating historical AnnotationDocs.
 */
export function BlockHost({ itemId, itemVersion, className, children, renderOverlay }: BlockHostProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [surface, setSurface] = useState<DomBlockHostSurface | null>(null);
  const [, setRevTick] = useState(0);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const domSurface = new DomBlockHostSurface({
      itemId,
      itemVersion,
      container: {
        getBoundingClientRect: () => el.getBoundingClientRect(),
        queryAnchors: (): readonly DomAnchorElementPort[] => {
          const nodes = el.querySelectorAll<HTMLElement>('[data-anchor-id]');
          const out: DomAnchorElementPort[] = [];
          nodes.forEach((node) => {
            const rawId = node.dataset['anchorId'];
            if (!rawId) return;
            const parsedId = AnchorIdSchema.safeParse(rawId);
            if (!parsedId.success) return;
            const depth = Number(node.dataset['anchorDepth'] ?? '1');
            out.push({
              anchorId: parsedId.data,
              depth: Number.isInteger(depth) && depth >= 0 ? depth : 1,
              getBoundingClientRect: () => node.getBoundingClientRect(),
            });
          });
          return out;
        },
      },
    });
    setSurface(domSurface);

    let rafId: number | null = null;
    const scheduleMeasure = () => {
      domSurface.markDirty();
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        if (domSurface.flushPendingMeasurement()) {
          setRevTick((t) => t + 1);
        }
      });
    };

    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleMeasure) : null;
    ro?.observe(el);
    el.addEventListener('scroll', scheduleMeasure, { capture: true, passive: true });
    window.addEventListener('scroll', scheduleMeasure, { capture: true, passive: true });
    window.visualViewport?.addEventListener('resize', scheduleMeasure);
    window.visualViewport?.addEventListener('scroll', scheduleMeasure);

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      ro?.disconnect();
      el.removeEventListener('scroll', scheduleMeasure, { capture: true });
      window.removeEventListener('scroll', scheduleMeasure, { capture: true });
      window.visualViewport?.removeEventListener('resize', scheduleMeasure);
      window.visualViewport?.removeEventListener('scroll', scheduleMeasure);
    };
  }, [itemId, itemVersion]);

  return (
    <div ref={containerRef} className={className ?? 'relative'} data-block-host={itemId}>
      {children}
      {surface && renderOverlay ? renderOverlay(surface) : null}
    </div>
  );
}
