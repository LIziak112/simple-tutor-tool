import { act, createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@/test/render-with-portal';
import type { InkChangeReason, InkDoc, InkEngine } from '../engine/ink-engine';
import {
  computeAutoGrownLogicalHeight,
  MAX_PAPER_HEIGHT_LOGICAL,
  PaperEditor,
} from '../PaperEditor';

afterEach(() => {
  cleanup();
});

function makeInitialDoc(): InkDoc {
  return {
    engine: 'atrament',
    version: 1,
    data: {
      width: 1000,
      strokes: [
        {
          id: 'seed-stroke-1',
          tool: 'pen',
          color: '#1f2328',
          weight: 4,
          points: [
            { x: 120, y: 140, p: 0.6, t: 0 },
            { x: 260, y: 210, p: 0.7, t: 16 },
          ],
        },
      ],
    },
    updatedAt: 1700000000000,
  };
}

describe('PaperEditor behavior contract pin (@pstack refactoring step 1)', () => {
  it('mounts with initial InkDoc, exposes imperative InkEngine ref, and preserves logical width 1000 across load/clear/undo/redo', () => {
    const engineRef = createRef<InkEngine>();
    const changes: Array<{ doc: InkDoc; reason: InkChangeReason }> = [];
    const onClearRequest = vi.fn(() => {
      engineRef.current?.clear();
    });

    const { container } = render(
      <PaperEditor
        label="随手记契约钉死画布"
        initial={makeInitialDoc()}
        engineRef={engineRef}
        inputEnabled
        allowFingerWriting
        background="grid"
        paperHeightLogical={600}
        clearLabel="清空纸面"
        onClearRequest={onClearRequest}
        onDocChange={(doc, reason) => {
          changes.push({ doc, reason });
        }}
      />,
    );

    const root = container.querySelector('[data-slot="paper-editor"]');
    expect(root).not.toBeNull();
    expect(root?.getAttribute('data-paper-height-logical')).toBe('600');
    expect(engineRef.current).not.toBeNull();
    expect(screen.getByRole('button', { name: /更多操作/ })).toBeInTheDocument();

    const initialData = engineRef.current!.getData();
    expect(initialData.engine).toBe('atrament');
    if (initialData.engine === 'atrament') {
      expect(initialData.data.width).toBe(1000);
      expect(initialData.data.strokes).toHaveLength(1);
      expect(initialData.data.strokes[0]?.points[0]?.x).toBe(120);
    }

    // Imperative clear + undo + redo cycle
    act(() => {
      engineRef.current!.clear();
    });
    expect(changes.at(-1)?.reason).toBe('clear');
    const cleared = engineRef.current!.getData();
    if (cleared.engine === 'atrament') {
      expect(cleared.data.strokes).toHaveLength(0);
      expect(cleared.data.deleted?.length ?? 0).toBeGreaterThanOrEqual(1);
    }
    expect(engineRef.current!.canUndo()).toBe(true);

    act(() => {
      engineRef.current!.undo();
    });
    expect(changes.at(-1)?.reason).toBe('undo');
    const restored = engineRef.current!.getData();
    if (restored.engine === 'atrament') {
      expect(restored.data.strokes).toHaveLength(1);
    }
    expect(engineRef.current!.canRedo()).toBe(true);

    act(() => {
      engineRef.current!.redo();
    });
    expect(changes.at(-1)?.reason).toBe('redo');
    const redone = engineRef.current!.getData();
    if (redone.engine === 'atrament') {
      expect(redone.data.strokes).toHaveLength(0);
    }
  });

  it('auto-grows logical height smoothly when strokes approach bottom and clamps at MAX_PAPER_HEIGHT_LOGICAL', () => {
    const lowStrokeDoc: InkDoc = {
      engine: 'atrament',
      version: 1,
      data: {
        width: 1000,
        strokes: [
          {
            id: 'low-1',
            tool: 'pen',
            color: '#1f2328',
            weight: 4,
            points: [{ x: 300, y: 520, p: 0.5, t: 0 }],
          },
        ],
      },
      updatedAt: 1,
    };

    const grown = computeAutoGrownLogicalHeight(lowStrokeDoc, 600, MAX_PAPER_HEIGHT_LOGICAL);
    expect(grown).toBeGreaterThan(600);
    expect(grown).toBeLessThanOrEqual(MAX_PAPER_HEIGHT_LOGICAL);

    const cappedDoc: InkDoc = {
      engine: 'atrament',
      version: 1,
      data: {
        width: 1000,
        strokes: [
          {
            id: 'bottom-1',
            tool: 'pen',
            color: '#1f2328',
            weight: 4,
            points: [{ x: 300, y: 3980, p: 0.5, t: 0 }],
          },
        ],
      },
      updatedAt: 2,
    };
    expect(computeAutoGrownLogicalHeight(cappedDoc, 3800, MAX_PAPER_HEIGHT_LOGICAL)).toBe(
      MAX_PAPER_HEIGHT_LOGICAL,
    );
  });

  it('enforces maxDeletedPoints FIFO tombstone eviction across repeated load/clear cycles', () => {
    const engineRef = createRef<InkEngine>();
    render(
      <PaperEditor
        label="墓碑预算画布"
        engineRef={engineRef}
        inputEnabled
        maxDeletedPoints={5}
        clearLabel="清空"
        onClearRequest={() => engineRef.current?.clear()}
        onDocChange={() => undefined}
      />,
    );

    const makeFourPointDoc = (id: string, y: number): InkDoc => ({
      engine: 'atrament',
      version: 1,
      data: {
        width: 1000,
        strokes: [
          {
            id,
            tool: 'pen',
            color: '#1f2328',
            weight: 4,
            points: [
              { x: 10, y, p: 0.5, t: 0 },
              { x: 20, y, p: 0.5, t: 8 },
              { x: 30, y, p: 0.5, t: 16 },
              { x: 40, y, p: 0.5, t: 24 },
            ],
          },
        ],
      },
      updatedAt: y,
    });

    act(() => {
      engineRef.current!.load(makeFourPointDoc('s-old', 100));
      engineRef.current!.clear();
    });
    const afterFirstClear = engineRef.current!.getData();
    const prevDeleted =
      afterFirstClear.engine === 'atrament' ? (afterFirstClear.data.deleted ?? []) : [];
    expect(prevDeleted).toHaveLength(1);

    act(() => {
      engineRef.current!.load({
        engine: 'atrament',
        version: 1,
        data: {
          width: 1000,
          strokes: (makeFourPointDoc('s-new', 200) as Extract<InkDoc, { engine: 'atrament' }>).data
            .strokes,
          deleted: prevDeleted,
        },
        updatedAt: 201,
      });
      engineRef.current!.clear();
    });

    const afterSecondClear = engineRef.current!.getData();
    if (afterSecondClear.engine === 'atrament') {
      const deleted = afterSecondClear.data.deleted ?? [];
      const deletedPointTotal = deleted.reduce((acc, s) => acc + s.points.length, 0);
      expect(deletedPointTotal).toBeLessThanOrEqual(5);
      expect(deleted.map((d) => d.id)).toEqual(['s-new']);
    }
  });
});
