import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KernelInkPad, type KernelInkDoc } from './KernelInkPad';

describe('PR #214 — Live Stroke Rendering Before pointerup & Touch Scroll Guard', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders accepted stroke sample points live during pointermove before pointerup, commits once on pointerup without transient predicted points, and ignores finger touch scroll', () => {
    const confirmedDocs: KernelInkDoc[] = [];
    const m = render(<KernelInkPad inputEnabled={true} onDocChange={(doc) => confirmedDocs.push(doc)} />);
    const canvas = m.container.querySelector('canvas')!;
    canvas.setPointerCapture = vi.fn();
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 360, width: 1000, height: 360, toJSON: () => ({}),
    });

    // Touch scroll must NOT draw
    fireEvent.pointerDown(canvas, { pointerId: 9, pointerType: 'touch', clientX: 60, clientY: 60, pressure: 0.5, buttons: 1 });
    fireEvent.pointerMove(canvas, { pointerId: 9, pointerType: 'touch', clientX: 200, clientY: 160, pressure: 0.5, buttons: 1 });
    fireEvent.pointerUp(canvas, { pointerId: 9, pointerType: 'touch', clientX: 200, clientY: 160, pressure: 0.5 });
    expect(canvas.getAttribute('data-stroke-count')).toBe('0');
    expect(confirmedDocs.length).toBe(0);

    // Pen drag renders active stroke BEFORE pointerup
    fireEvent.pointerDown(canvas, { pointerId: 1, pointerType: 'pen', clientX: 100, clientY: 80, pressure: 0.55, buttons: 1 });
    fireEvent.pointerMove(canvas, { pointerId: 1, pointerType: 'pen', clientX: 320, clientY: 180, pressure: 0.75, buttons: 1 });
    expect(canvas.getAttribute('data-active-stroke')).toBe('true');
    expect(canvas.getAttribute('data-stroke-count')).toBe('0');
    expect(confirmedDocs.length).toBe(0);

    // pointerup finalizes single clean stroke
    fireEvent.pointerUp(canvas, { pointerId: 1, pointerType: 'pen', clientX: 320, clientY: 180, pressure: 0.75 });
    expect(canvas.getAttribute('data-active-stroke')).toBe('false');
    expect(canvas.getAttribute('data-stroke-count')).toBe('1');
    expect(confirmedDocs.length).toBe(1);
    expect(confirmedDocs[0]?.strokes.length).toBe(1);
    expect(confirmedDocs[0]?.strokes[0]?.points.length).toBe(2);
  });

  it.each(['cancel', 'lost capture'] as const)('restores erased ink on %s without publishing a deletion', (interruption) => {
    const onDocChange = vi.fn();
    const { container, getByRole } = render(<KernelInkPad inputEnabled onDocChange={onDocChange} />);
    const canvas = container.querySelector('canvas')!;
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 400, width: 1000, height: 400, toJSON: () => ({}),
    });
    const pen = { pointerId: 1, pointerType: 'pen', pressure: 0.6, buttons: 1, clientX: 120, clientY: 120 };
    fireEvent.pointerDown(canvas, pen);
    fireEvent.pointerUp(canvas, pen);

    fireEvent.click(getByRole('button', { name: '橡皮擦' }));
    fireEvent.pointerDown(canvas, { ...pen, clientX: 700 });
    fireEvent.pointerMove(canvas, pen);
    expect(canvas).toHaveAttribute('data-stroke-count', '0');
    fireEvent.pointerUp(canvas, { ...pen, pointerId: 2 });
    expect(onDocChange).toHaveBeenCalledTimes(1);

    if (interruption === 'cancel') {
      fireEvent.pointerCancel(canvas, pen);
    } else {
      fireEvent.lostPointerCapture(canvas, pen);
    }
    expect(canvas).toHaveAttribute('data-stroke-count', '1');
    fireEvent.pointerUp(canvas, pen);
    expect(onDocChange).toHaveBeenCalledTimes(1);
    expect(onDocChange.mock.calls[0]?.[0].strokes[0].deleted).toBeUndefined();

    fireEvent.pointerDown(canvas, pen);
    fireEvent.pointerUp(canvas, pen);
    expect(canvas).toHaveAttribute('data-stroke-count', '0');
    expect(onDocChange).toHaveBeenCalledTimes(2);
    expect(onDocChange.mock.calls[1]?.[0].strokes[0].deleted).toBe(true);
  });
});
