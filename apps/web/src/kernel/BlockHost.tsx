import { type ReactNode, useEffect, useRef, useState } from 'react';
import {
  AnchorIdSchema,
  DomBlockHostSurface,
  type BlockHostSurface,
  type DomAnchorElementPort,
  type ItemId,
  type ItemVersion,
} from '@ownclass/workspace-shell';
import { blockHostViewportScheduler } from './block-host-scheduler.js';

export interface BlockHostProps {
  readonly itemId: ItemId;
  readonly itemVersion: ItemVersion;
  readonly className?: string;
  readonly children: ReactNode;
  readonly renderOverlay?: (surface: BlockHostSurface) => ReactNode;
}

/**
 * Layer 1 React `<BlockHost>` component (W-A4 / W-5 / W-6 / PR-8 single scheduler):
 * Funnels per-element ResizeObserver and shared global viewport scroll/resize events through
 * `blockHostViewportScheduler` into a single rAF batch flush backed by `DomBlockHostSurface`.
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

    const subscription = blockHostViewportScheduler.subscribe(() => {
      domSurface.markDirty();
      if (domSurface.flushPendingMeasurement()) {
        setRevTick((t) => t + 1);
      }
    });

    const scheduleLocalMeasure = () => {
      domSurface.markDirty();
      subscription.markDirty();
    };

    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleLocalMeasure) : null;
    ro?.observe(el);
    el.addEventListener('scroll', scheduleLocalMeasure, { capture: true, passive: true });

    return () => {
      subscription.unsubscribe();
      ro?.disconnect();
      el.removeEventListener('scroll', scheduleLocalMeasure, { capture: true });
    };
  }, [itemId, itemVersion]);

  return (
    <div ref={containerRef} className={className ?? 'relative'} data-block-host={itemId}>
      {children}
      {surface && renderOverlay ? renderOverlay(surface) : null}
    </div>
  );
}
