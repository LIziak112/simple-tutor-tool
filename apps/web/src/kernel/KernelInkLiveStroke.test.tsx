import fs from 'node:fs';
import path from 'node:path';
import type { ActorOpaqueId, AttemptId, DeliveryId, NamespaceId, NodeId, OperationId, PrincipalId, ProjectedView, RunId, SlotId, VersionedDigest } from '@learning-kernel/core';
import { OwnClassKernelClient, ToolActivationController, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';
import type { TeacherAttemptDetailData } from '@tutor/contract';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KernelEvidenceCanvas, type EvidenceStroke } from '@/features/ink/components/ink-evidence-canvas';
import { bindInkProfileAccount, clearInkProfileSelection, selectInkProfile } from '@/features/ink/ink-profile-store';
import { setSessionInputPreference } from '@/features/ink/input-preference';
import { preparePwaUpdate } from '@/lib/pwa-update-safety';
import { BrowserIndexedDbOfflineStore, getBrowserOfflineStore } from './indexeddb-offline-adapter';
import { KernelAnnotationPanel } from './KernelAnnotationPanel';
import { KernelAttemptWorkspace } from './KernelAttemptWorkspace';
import { KernelInkPad, type KernelInkDoc } from './KernelInkPad';
import { KernelMaterialInkOverlay, KernelMaterialInkToolbar, MaterialInkController } from './KernelMaterialInkPanel';
import { useMaterialInkControllers } from './KernelMaterialSplitSection';
import { SHARED_TOOL_REGISTRY } from './KernelQuestionNodeCard';
import { KernelScratchpadPanel } from './KernelScratchpadPanel';
import { KernelTeacherGradingWorkspace } from './KernelTeacherGradingWorkspace';

describe('PR #214 — Live Stroke Rendering Before pointerup & Touch Scroll Guard', () => {
  afterEach(() => {
    cleanup();
    clearInkProfileSelection();
    setSessionInputPreference('pen');
    delete document.documentElement.dataset['theme'];
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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

describe('Four-Canvas Ink Profile Sync, Evidence Canvas Hardening, 44px Coarse Targets & Correction Phase', () => {
  afterEach(() => {
    cleanup();
    bindInkProfileAccount(null);
    clearInkProfileSelection();
    setSessionInputPreference('pen');
    delete document.documentElement.dataset['theme'];
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('preserves native canvas defaults when profileId is null, syncs custom profile & finger mode across canvases, and retains manual color picks', async () => {
    bindInkProfileAccount({ role: 'student', id: 'stu-pref-1' });
    const docs: KernelInkDoc[] = [];
    const { container, getByRole } = render(<KernelInkPad inputEnabled onDocChange={(d) => docs.push(d)} />);
    const padCanvas = container.querySelector('canvas')!;
    vi.spyOn(padCanvas, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 400, width: 1000, height: 400, toJSON: () => ({}),
    });

    // Default profileId === null keeps native #0F172A / 2.5 and touch-pan-y (use mouse so seenPen stays false for finger mode test)
    expect(padCanvas.className).toContain('touch-pan-y');
    fireEvent.pointerDown(padCanvas, { pointerId: 1, pointerType: 'mouse', clientX: 50, clientY: 50, pressure: 0.5, buttons: 1 });
    fireEvent.pointerUp(padCanvas, { pointerId: 1, pointerType: 'mouse', clientX: 80, clientY: 80, pressure: 0.5 });
    expect(docs.at(-1)?.strokes.at(-1)?.color).toBe('#0F172A');
    expect(docs.at(-1)?.strokes.at(-1)?.width).toBe(2.5);

    // Selecting a custom profile ('finger' + 'blue' + 'thick') updates KernelInkPad dynamically before manual toolbar clicks
    act(() => {
      selectInkProfile({
        id: 'prof-blue-thick',
        name: '平板手指粗蓝',
        revision: 1,
        updatedAt: '2026-12-05T00:00:00.000Z',
        config: {
          renderer: 'atrament',
          smoothing: 0.35,
          thinning: 0.35,
          streamline: 0.15,
          sizeScale: 1,
          simulatePressure: false,
          prediction: false,
          inputMode: 'finger',
          color: 'blue',
          size: 'thick',
        },
      });
    });

    expect(padCanvas.className).toContain('touch-none');
    // Finger touch now draws in blue (#1D4ED8) with thick width (4.5)
    fireEvent.pointerDown(padCanvas, { pointerId: 2, pointerType: 'touch', clientX: 120, clientY: 120, pressure: 0.5, buttons: 1 });
    fireEvent.pointerMove(padCanvas, { pointerId: 2, pointerType: 'touch', clientX: 200, clientY: 160, pressure: 0.5, buttons: 1 });
    fireEvent.pointerUp(padCanvas, { pointerId: 2, pointerType: 'touch', clientX: 200, clientY: 160, pressure: 0.5 });
    expect(docs.at(-1)?.strokes.at(-1)?.color).toBe('#1D4ED8');
    expect(docs.at(-1)?.strokes.at(-1)?.width).toBe(4.5);

    // Manual swatch click sets userCustomizedToolbar = true so later profile color change won't clobber manual choice
    fireEvent.click(getByRole('button', { name: '朱红' }));
    act(() => {
      selectInkProfile({
        id: 'prof-black-thin',
        name: '黑细笔',
        revision: 2,
        updatedAt: '2026-12-05T00:01:00.000Z',
        config: {
          renderer: 'atrament',
          smoothing: 0.35,
          thinning: 0.35,
          streamline: 0.15,
          sizeScale: 1,
          simulatePressure: false,
          prediction: false,
          inputMode: 'pen',
          color: 'black',
          size: 'thin',
        },
      });
    });
    expect(padCanvas.className).toContain('touch-pan-y');
    fireEvent.pointerDown(padCanvas, { pointerId: 3, pointerType: 'pen', clientX: 220, clientY: 120, pressure: 0.5, buttons: 1 });
    fireEvent.pointerUp(padCanvas, { pointerId: 3, pointerType: 'pen', clientX: 240, clientY: 140, pressure: 0.5 });
    expect(docs.at(-1)?.strokes.at(-1)?.color).toBe('#B91C1C');
  });

  it('wires MaterialInkController & KernelScratchpadPanel to ink preferences and preserves custom pen width across material swatch clicks', async () => {
    bindInkProfileAccount({ role: 'student', id: 'stu-pref-mat' });
    selectInkProfile({
      id: 'prof-red-thick-finger',
      name: '手指朱红粗笔',
      revision: 1,
      updatedAt: '2026-12-05T00:00:00.000Z',
      config: {
        renderer: 'atrament',
        smoothing: 0.35,
        thinning: 0.35,
        streamline: 0.15,
        sizeScale: 1,
        simulatePressure: false,
        prediction: false,
        inputMode: 'finger',
        color: 'blue',
        size: 'thick',
      },
    });

    const ctrl = new MaterialInkController({
      namespaceId: 'ns_t5' as NamespaceId,
      principalId: 'stu_t5' as PrincipalId,
      origin: { runId: 'run_t5' as RunId, learnerOpaqueId: 'op_t5' as never, originErasureSeq: 0 },
      frozenMaterialKey: 'mat-1@1.0.0',
      offlineStore: {
        loadDraft: async () => undefined,
        saveDraft: async () => ({ status: 'saved' as const }),
        onTombstone: () => () => {},
      },
    });
    await ctrl.hydrate();
    ctrl.applyInkPreferences({
      profileKey: 'prof-red-thick-finger:blue:thick',
      allowTouchDraw: true,
      materialInk: { color: '#2563EB', width: 4.0 },
    });

    const matView = render(
      <div>
        <KernelMaterialInkToolbar controller={ctrl} captureActive={true} onToggleCapture={() => {}} readOnly={false} />
        <KernelMaterialInkOverlay controller={ctrl} captureActive={true} readOnly={false} />
      </div>,
    );
    const matCanvas = matView.getByTestId('material-ink-canvas-mat-1@1.0.0') as HTMLCanvasElement;
    expect(matCanvas.className).toContain('touch-none');
    vi.spyOn(matCanvas, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 500, bottom: 500, width: 500, height: 500, toJSON: () => ({}),
    });

    // Clicking another pen swatch ('墨黑') preserves configured pen width (4.0) instead of resetting to 2.5
    fireEvent.click(matView.getByRole('button', { name: '墨黑' }));
    expect(ctrl.getSnapshot().toolbar.width).toBe(4.0);

    // Finger touch draws on material overlay when allowTouchDraw is true
    fireEvent.pointerDown(matCanvas, { pointerId: 7, pointerType: 'touch', clientX: 50, clientY: 50, pressure: 0.5, buttons: 1 });
    fireEvent.pointerUp(matCanvas, { pointerId: 7, pointerType: 'touch', clientX: 120, clientY: 120, pressure: 0.5 });
    expect(ctrl.getSnapshot().visibleStrokeCount).toBe(1);
    expect(ctrl.getSnapshot().strokes[0]?.color).toBe('#1C1B1A');
    expect(ctrl.getSnapshot().strokes[0]?.width).toBe(4.0);

    // Scratchpad inherits blue (#1d4ed8) & thick (8.5) and touchAction: 'none' in finger mode
    const savedBodies: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_input, init) => {
      if (init?.method === 'PUT') {
        savedBodies.push(JSON.parse(String(init.body)));
        return Response.json({ ok: true, value: { status: 'saved', newRevision: 1 } });
      }
      return Response.json({ ok: true, value: { revision: 0, document: null } });
    }));
    const scratchView = render(
      <KernelScratchpadPanel runId={'run_t5' as RunId} nodeId="q1" scope="stu-pref-mat" inputEnabled={true} onSettling={undefined} />,
    );
    const scratchCanvas = (await scratchView.findByRole('img', { name: '独立演算纸画布' })) as HTMLCanvasElement;
    expect(scratchCanvas.style.touchAction).toBe('none');
    vi.spyOn(scratchCanvas, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 500, bottom: 200, width: 500, height: 200, toJSON: () => ({}),
    });
    fireEvent.pointerDown(scratchCanvas, { pointerId: 8, pointerType: 'touch', isPrimary: true, button: 0, clientX: 40, clientY: 40, pressure: 0.5 });
    fireEvent.pointerUp(scratchCanvas, { pointerId: 8, pointerType: 'touch', isPrimary: true, button: 0, clientX: 90, clientY: 90, pressure: 0.5 });
    await waitFor(() => expect(scratchCanvas.getAttribute('data-stroke-count')).toBe('1'));
  });

  it('hardens KernelEvidenceCanvas capture errors, palm rejection, coalesced sampling, and dark-mode contrast', () => {
    const strokes: EvidenceStroke[] = [
      { tool: 'pen', color: '#1f2328', weight: 4, points: [{ x: 10, y: 10, p: 0.5, t: 0 }, { x: 20, y: 20, p: 0.5, t: 8 }] },
      { tool: 'pen', color: '#dc2626', weight: 4, points: [{ x: 30, y: 30, p: 0.5, t: 0 }, { x: 40, y: 40, p: 0.5, t: 8 }] },
    ];
    const drawn: EvidenceStroke[] = [];
    document.documentElement.dataset['theme'] = 'dark';

    const strokeStyles: string[] = [];
    const fakeCtx = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      set strokeStyle(v: string) { strokeStyles.push(v); },
      set fillStyle(v: string) { strokeStyles.push(v); },
      lineWidth: 1,
      lineCap: 'round',
      lineJoin: 'round',
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(fakeCtx as never);

    const { getByRole, rerender } = render(
      <KernelEvidenceCanvas
        width={1000}
        height={400}
        strokes={strokes}
        label="加固画布"
        className="block"
        adaptToTheme
        color="#dc2626"
        weight={8.5}
        allowTouchDraw={false}
        onStroke={(s) => drawn.push(s)}
      />,
    );
    const canvas = getByRole('img', { name: '加固画布' }) as HTMLCanvasElement;
    expect(strokeStyles).toContain('#e5e7eb');
    expect(strokeStyles).toContain('#fca5a5');
    expect(canvas.style.touchAction).toBe('pan-y');

    canvas.setPointerCapture = () => { throw new DOMException('InvalidPointerId'); };
    canvas.hasPointerCapture = () => true;
    canvas.releasePointerCapture = () => { throw new DOMException('InvalidPointerId'); };
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 400, width: 1000, height: 400, toJSON: () => ({}),
    });

    // Unauthorized touch rejected when allowTouchDraw === false
    fireEvent.pointerDown(canvas, { pointerId: 1, pointerType: 'touch', isPrimary: true, button: 0, clientX: 50, clientY: 50 });
    fireEvent.pointerUp(canvas, { pointerId: 1, pointerType: 'touch', isPrimary: true, button: 0, clientX: 80, clientY: 80 });
    expect(drawn.length).toBe(0);

    // Enable allowTouchDraw -> oversized palm (>28px) still rejected, coalesced pen stroke succeeds despite capture throw, then touch after pen is rejected
    rerender(
      <KernelEvidenceCanvas
        width={1000}
        height={400}
        strokes={strokes}
        label="加固画布"
        className="block"
        adaptToTheme
        color="#dc2626"
        weight={8.5}
        allowTouchDraw={true}
        onStroke={(s) => drawn.push(s)}
      />,
    );
    expect(canvas.style.touchAction).toBe('none');

    const palmDown = new Event('pointerdown', { bubbles: true }) as Event & Record<string, unknown>;
    Object.assign(palmDown, { pointerId: 2, pointerType: 'touch', isPrimary: true, button: 0, clientX: 60, clientY: 60, width: 34, height: 34 });
    fireEvent(canvas, palmDown);
    expect(drawn.length).toBe(0);

    fireEvent.pointerDown(canvas, { pointerId: 3, pointerType: 'pen', isPrimary: true, button: 0, clientX: 100, clientY: 100, pressure: 0.6 });
    const coalescedMove = new Event('pointermove', { bubbles: true }) as Event & Record<string, unknown>;
    Object.assign(coalescedMove, {
      pointerId: 3,
      pointerType: 'pen',
      isPrimary: true,
      button: 0,
      clientX: 180,
      clientY: 180,
      pressure: 0.7,
      getCoalescedEvents: () => [
        { clientX: 140, clientY: 140, pressure: 0.65, timeStamp: 12 },
        { clientX: 180, clientY: 180, pressure: 0.7, timeStamp: 20 },
      ],
    });
    fireEvent(canvas, coalescedMove);
    fireEvent.pointerUp(canvas, { pointerId: 3, pointerType: 'pen', isPrimary: true, button: 0, clientX: 200, clientY: 200, pressure: 0.7 });
    expect(drawn.length).toBe(1);
    expect(drawn[0]?.color).toBe('#dc2626');
    expect(drawn[0]?.weight).toBe(8.5);
    expect(drawn[0]?.points.length).toBeGreaterThanOrEqual(4);

    // Subsequent touch after pen is rejected by seenPen guard
    fireEvent.pointerDown(canvas, { pointerId: 4, pointerType: 'touch', isPrimary: true, button: 0, clientX: 220, clientY: 220 });
    fireEvent.pointerUp(canvas, { pointerId: 4, pointerType: 'touch', isPrimary: true, button: 0, clientX: 250, clientY: 250 });
    expect(drawn.length).toBe(1);
  });

  it('declares @custom-variant pointer-coarse in index.css and applies >=44px coarse-pointer classes to all ink toolbar controls', async () => {
    const cssCandidateA = path.resolve(process.cwd(), 'src/index.css');
    const cssCandidateB = path.resolve(process.cwd(), 'apps/web/src/index.css');
    const indexCss = fs.readFileSync(fs.existsSync(cssCandidateA) ? cssCandidateA : cssCandidateB, 'utf8');
    expect(indexCss).toContain('@custom-variant pointer-coarse (@media (pointer: coarse));');

    const pad = render(<KernelInkPad inputEnabled />);
    for (const name of ['墨黑', '靛蓝', '朱红']) {
      expect(pad.getByRole('button', { name }).className).toContain('pointer-coarse:size-11');
    }
    for (const name of ['钢笔', '荧光笔', '橡皮擦', '撤销', '重做']) {
      expect(pad.getByRole('button', { name }).className).toContain('pointer-coarse:min-h-11');
    }

    const ctrl = new MaterialInkController({
      namespaceId: 'ns_44' as NamespaceId,
      principalId: 'stu_44' as PrincipalId,
      origin: { runId: 'run_44' as RunId, learnerOpaqueId: 'op_44' as never, originErasureSeq: 0 },
      frozenMaterialKey: 'mat-44@1.0.0',
      offlineStore: {
        loadDraft: async (scopeKey) =>
          String(scopeKey).startsWith('mat_local_ink:v1|')
            ? {
                scopeKey,
                meta: { runId: 'run_44' as RunId, learnerOpaqueId: 'op_44' as never, originErasureSeq: 0 },
                updatedAt: '2026-12-05T00:00:00.000Z',
                draft: {
                  kind: 'shared_material_ink_local_v2',
                  frozenMaterialKey: 'mat-44@1.0.0',
                  cssWidth: 420,
                  strokes: [{ strokeId: 's1', tool: 'pen', color: '#C83E37', width: 2.5, points: [{ x: 10, y: 10, p: 0.5, t: 0 }] }],
                },
              }
            : undefined,
        saveDraft: async () => ({ status: 'saved' as const }),
        onTombstone: () => () => {},
      },
    });
    await ctrl.hydrate();
    const mat = render(
      <KernelMaterialInkToolbar controller={ctrl} captureActive={true} onToggleCapture={() => {}} readOnly={false} />,
    );
    expect(mat.getByRole('button', { name: '预览旧稿' }).className).toContain('pointer-coarse:min-h-11');
    expect(mat.getByRole('button', { name: '完成圈画' }).className).toContain('pointer-coarse:min-h-11');
    for (const name of ['朱砂', '墨黑', '靛蓝', '荧光黄', '橡皮擦', '撤销', '重做', '清空']) {
      const btn = mat.getAllByRole('button', { name }).at(-1)!;
      expect(btn.className).toContain('pointer-coarse:min-h-11');
      expect(btn.className).toContain('pointer-coarse:min-w-11');
    }
  });

  it('probes ?phase=correction only in readOnly mode without resetting writable keepAlive state and switches between scratch & correction', async () => {
    const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
    const corrDoc = {
      version: 1 as const,
      baseWidth: 1,
      baseHeight: 1,
      strokes: [{ id: crypto.randomUUID(), tool: 'pen' as const, color: '#dc2626', weight: 4, points: [{ x: 0, y: 0, p: 0.5, t: 0 }] }],
    };
    const writableCalls: string[] = [];
    const writableClient = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async (input) => {
        writableCalls.push(String(input));
        return Response.json({ ok: true, value: { revision: 0, draft: null } });
      },
    });

    const w = render(
      <KernelAnnotationPanel runId={'run_ann' as RunId} nodeId="q1" client={writableClient} readOnly={false} active={true} onClose={() => {}} />,
    );
    await waitFor(() => expect(writableCalls).toEqual(['/api/v3/annotations/run_ann/q1']));
    // Toggling active true -> false -> true (keepAlive preemption) must NOT re-fetch!
    w.rerender(
      <KernelAnnotationPanel runId={'run_ann' as RunId} nodeId="q1" client={writableClient} readOnly={false} active={false} onClose={() => {}} />,
    );
    w.rerender(
      <KernelAnnotationPanel runId={'run_ann' as RunId} nodeId="q1" client={writableClient} readOnly={false} active={true} onClose={() => {}} />,
    );
    expect(writableCalls).toEqual(['/api/v3/annotations/run_ann/q1']);
    cleanup();

    // ReadOnly mode probes both scratch and ?phase=correction once and renders phase switcher
    const roCalls: string[] = [];
    const roClient = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async (input) => {
        const url = String(input);
        roCalls.push(url);
        if (url.includes('phase=correction')) {
          return Response.json({
            ok: true,
            value: {
              revision: 2,
              draft: corrDoc,
              historical: {
                phase: 'correction',
                access: 'view_only',
                sourceRevision: 2,
                sourceResponseId: 'resp_v2_corr_1',
                sealedAt: '2026-12-01T00:00:00.000Z',
                layout: null,
                document: corrDoc,
                bodySha256: 'b'.repeat(64),
                base: { width: 1, height: 1, sha256: 'a'.repeat(64), pngBase64: png1x1 },
              },
            },
          });
        }
        return Response.json({
          ok: true,
          value: { revision: 1, draft: { anchorTargetId: 'q1', marks: [{ id: 'm1', kind: 'callout', range: [0, 4], note: '审题批注' }], strokes: [] } },
        });
      },
    });

    render(
      <KernelAnnotationPanel runId={'run_ann' as RunId} nodeId="q1" client={roClient} readOnly={true} active={true} onClose={() => {}} />,
    );
    await screen.findByText('本题没有保存题干圈画。');
    expect(screen.queryByText(/重点批注|题干批注记录/)).toBeNull();
    const corrBtn = await screen.findByRole('button', { name: '订正期圈画' });
    expect(corrBtn.className).toContain('pointer-coarse:min-h-11');
    expect(roCalls).toEqual([
      '/api/v3/annotations/run_ann/q1',
      '/api/v3/annotations/run_ann/q1?phase=correction',
    ]);

    fireEvent.click(corrBtn);
    await screen.findByAltText('旧稿题干原底图');
    fireEvent.click(screen.getByRole('button', { name: '作答期圈画' }));
    await screen.findByText('本题没有保存题干圈画。');
    expect(screen.queryByText(/重点批注|题干批注记录/)).toBeNull();
  });

  it('renders 正式手写作答 · 历史原稿待核验 in both student review and teacher grading views when inkState is legacy_unverified without ink', async () => {
    const runId = 'run_legacy_ink' as RunId;
    const ns = 'ns_leg' as NamespaceId;
    const qId = 'q-leg-1' as NodeId;
    const slotId = 'response' as SlotId;

    const spec: PublicRunSpec = {
      specId: 'spec_leg',
      version: '1.0.0',
      nodes: [
        {
          nodeId: qId,
          materialRefs: [],
          slots: [{ slotId, itemRef: { itemId: qId as never, version: '1.0.0' as never }, acceptKinds: ['scalar'] }],
        },
      ],
    };

    const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>([
      [
        `${qId}@1.0.0`,
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: qId as never,
          version: '1.0.0' as never,
          kind: 'ownclass.question.response',
          visibility: 'public',
          publicPayload: { id: 'q-leg-1', type: 'solve', difficulty: 2, knowledge: ['代数'], stemMd: '求 x 的值。', hintCount: 0 },
          createdAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    ]);

    const initialView: ProjectedView = {
      runId,
      policyRevision: 1,
      deadlineRevision: 1,
      runCompleted: true,
      deadlinePassed: false,
      nodes: {
        [qId]: {
          nodeId: qId,
          active: false,
          unlocked: true,
          completed: true,
          hasPendingEval: false,
          attemptCount: 1,
          canStartNewAttempt: false,
          allowedCommands: [],
          attempts: [
            {
              attemptId: 'att_1' as AttemptId,
              sequence: 1,
              deliveries: [
                {
                  envelopeVersion: 1,
                  payloadVersion: 1,
                  factId: 'deliv_1' as DeliveryId,
                  runSeq: 1,
                  runId,
                  operationId: 'op_deliv_1' as OperationId,
                  payloadHash: 'sha256:v1:0000' as VersionedDigest,
                  actorOpaqueId: 'actor_1' as ActorOpaqueId,
                  actorKind: 'human',
                  recordedAt: '2026-12-01T00:05:00.000Z',
                  kind: 'delivery',
                  nodeId: qId,
                  attemptId: 'att_1' as AttemptId,
                  entries: [{ slotId, payload: { kind: 'scalar', value: 'x = 5' } }],
                  isPostReveal: false,
                },
              ],
            },
          ],
        },
      },
    };

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('/api/student/attempts/') && url.endsWith('/context')) {
        return Response.json({
          ok: true,
          data: {
            runId,
            questionFacts: [{ nodeId: qId, inkState: 'legacy_unverified', ink: null }],
          },
        });
      }
      return Response.json({ ok: true, value: { revision: 0, draft: null } });
    }));

    const client = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async () => Response.json({ ok: true, value: { revision: 0, draft: null } }),
    });

    render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={runId}
          namespaceId={ns}
          principalId={'stu_leg' as PrincipalId}
          readOnly={true}
          spec={spec}
          publicItems={publicItems}
          client={client}
          initialView={initialView}
        />
      </MemoryRouter>,
    );
    await screen.findByText('正式手写作答 · 历史原稿待核验');
    cleanup();

    const attemptMeta: TeacherAttemptDetailData = {
      sourceType: 'course',
      courseId: crypto.randomUUID(),
      courseName: '初二数学',
      assignmentId: null,
      assignmentTitle: null,
      unitId: 'u-1',
      unitTitle: '一次函数',
      attemptNo: 1,
      runId,
      attemptId: crypto.randomUUID(),
      studentId: crypto.randomUUID(),
      studentName: '王同学',
      status: 'submitted',
      scoreAuto: null,
      scoreFinal: null,
      correctCount: 0,
      wrongCount: 0,
      notDoneCount: 0,
      pendingCount: 1,
      startedAt: '2026-12-01T00:00:00.000Z',
      submittedAt: '2026-12-01T00:05:00.000Z',
      activeSec: 120,
      questions: [
        {
          questionId: qId,
          responseId: crypto.randomUUID(),
          no: 1,
          unitId: 'u-1',
          unitTitle: '一次函数',
          type: 'solve',
          difficulty: 2,
          knowledge: ['代数'],
          stemMd: '求 x 的值。',
          answer: { kind: 'final', finalAnswer: 'x = 5' },
          autoCorrect: null,
          finalCorrect: null,
          answered: true,
          studentFlag: null,
          teacherMark: null,
          teacherComment: null,
          activeSec: 120,
          hintsUsed: 0,
          changeCount: 0,
          ink: null,
          inkState: 'legacy_unverified',
          hasScratch: false,
          materialIds: [],
          memoSequences: [],
          answers: null,
          solutionMd: null,
        },
      ],
    };

    render(
      <MemoryRouter>
        <KernelTeacherGradingWorkspace
          runId={runId}
          spec={spec}
          publicItems={publicItems}
          client={client}
          initialView={initialView}
          attemptMeta={attemptMeta}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText('正式手写作答 · 历史原稿待核验')).toBeInTheDocument();
  });
});

describe('Material ink PWA update guard, clear-save failure protection, and offline store lifecycle', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('awaits in-flight material ink saves during preparePwaUpdate, blocks when clearing persisted ink fails, and releases beforeunload once private-mode memory ink is cleared', async () => {
    const deferredSave = Promise.withResolvers<{ status: 'saved' }>();
    let saveMode: 'deferred' | 'quota' = 'deferred';
    const fakeStore = {
      loadDraft: vi.fn(async () => undefined),
      saveDraft: vi.fn(async () => {
        if (saveMode === 'quota') {
          const err = new Error('Quota full');
          err.name = 'QuotaExceededError';
          throw err;
        }
        return deferredSave.promise;
      }),
      onTombstone: () => () => {},
      close: () => {},
    };
    vi.spyOn(BrowserIndexedDbOfflineStore.prototype, 'loadDraft').mockImplementation(fakeStore.loadDraft as never);
    vi.spyOn(BrowserIndexedDbOfflineStore.prototype, 'saveDraft').mockImplementation(fakeStore.saveDraft as never);
    vi.spyOn(BrowserIndexedDbOfflineStore.prototype, 'onTombstone').mockImplementation(fakeStore.onTombstone);
    vi.stubGlobal('indexedDB', {
      open: () => {
        const req = {} as IDBOpenDBRequest;
        queueMicrotask(() => {
          Object.defineProperty(req, 'result', { value: { close: () => {} } });
          req.onsuccess?.(new Event('success') as never);
        });
        return req;
      },
    });

    const nodes: PublicRunSpec['nodes'] = [
      {
        nodeId: 'q_mat_1' as NodeId,
        materialRefs: [{ itemId: 'mat_pwa' as never, version: '1.0.0' as never }],
        slots: [],
      },
    ];
    const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>([
      [
        'mat_pwa@1.0.0',
        {
          schemaVersion: 1,
          namespaceId: 'ns_pwa' as NamespaceId,
          itemId: 'mat_pwa' as never,
          version: '1.0.0' as never,
          kind: 'ownclass.material',
          visibility: 'public',
          publicPayload: { contentMd: '阅读段落' },
          createdAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    ]);

    let capturedCtrl: MaterialInkController | undefined;
    const toolController = new ToolActivationController(SHARED_TOOL_REGISTRY);
    function Harness() {
      const map = useMaterialInkControllers({
        runId: 'run_pwa' as RunId,
        namespaceId: 'ns_pwa' as NamespaceId,
        principalId: 'stu_pwa' as PrincipalId,
        learnerOpaqueId: 'op_pwa' as ActorOpaqueId,
        originErasureSeq: 0,
        readOnly: false,
        nodes,
        publicItems,
        toolController,
      });
      capturedCtrl = map.get('mat_pwa@1.0.0');
      return null;
    }

    render(<Harness />);
    expect(capturedCtrl).toBeDefined();
    await waitFor(() => expect(capturedCtrl?.getSnapshot().hydrated).toBe(true));

    capturedCtrl!.freezeLayout(480);
    capturedCtrl!.engine.replaceStrokes([
      {
        strokeId: 'stk_1',
        tool: 'pen',
        color: '#C83E37',
        width: 2.5,
        points: [{ x: 20, y: 20, pressure: 0.5, timestampMs: 1 }],
      },
    ]);
    capturedCtrl!.commitStrokesMutation();
    expect(capturedCtrl!.getSnapshot().localSavePending).toBe(true);

    // 1. In-flight normal save must NOT block synthetic beforeunload, and preparePwaUpdate must wait for saveQueue!
    let preparedSettled = false;
    const prepPromise = preparePwaUpdate().then((res) => {
      preparedSettled = true;
      return res;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(preparedSettled).toBe(false);

    deferredSave.resolve({ status: 'saved' });
    const prepared = await prepPromise;
    expect(preparedSettled).toBe(true);
    expect(capturedCtrl!.getSnapshot().localSaved).toBe(true);
    prepared.release();

    // 2. Clearing already-persisted ink when storage quota fails MUST block both beforeunload and preparePwaUpdate!
    saveMode = 'quota';
    capturedCtrl!.clearAll();
    await waitFor(() => expect(capturedCtrl!.getSnapshot().localSaveError).toContain('存储空间已满'));
    const blockedLeave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(blockedLeave);
    expect(blockedLeave.defaultPrevented).toBe(true);
    await expect(preparePwaUpdate()).rejects.toThrow();

    // 3. Private-mode recovery: when NO strokes were ever persisted, clearing memory ink back to 0 releases beforeunload & PWA guard!
    const privateCtrl = new MaterialInkController({
      namespaceId: 'ns_priv' as NamespaceId,
      principalId: 'stu_priv' as PrincipalId,
      origin: { runId: 'run_priv' as RunId, learnerOpaqueId: 'op_priv' as ActorOpaqueId, originErasureSeq: 0 },
      frozenMaterialKey: 'mat_priv@1.0.0',
      offlineStore: {
        loadDraft: async () => { throw new Error('SecurityError'); },
        saveDraft: async () => { throw new Error('SecurityError'); },
        onTombstone: () => () => {},
      },
    });
    await privateCtrl.hydrate();
    privateCtrl.freezeLayout(480);
    privateCtrl.engine.replaceStrokes([
      {
        strokeId: 'stk_priv',
        tool: 'pen',
        color: '#C83E37',
        width: 2.5,
        points: [{ x: 10, y: 10, pressure: 0.5, timestampMs: 1 }],
      },
    ]);
    privateCtrl.commitStrokesMutation();
    await waitFor(() => expect(privateCtrl.getSnapshot().localSaveError).toContain('写入失败'));

    privateCtrl.clearAll();
    await waitFor(() => expect(privateCtrl.getSnapshot().visibleStrokeCount).toBe(0));
    expect(privateCtrl.hasUnsavedMemoryStrokes()).toBe(false);
    await expect(privateCtrl.prepareForPwaUpdate()).resolves.toBeUndefined();

    getBrowserOfflineStore()?.close();
  });

  it('absorbs constructor IndexedDB open rejection without unhandledrejection and recreates singleton after close', async () => {
    getBrowserOfflineStore()?.close();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      vi.stubGlobal('indexedDB', {
        open: () => {
          const req = { error: new Error('IDB blocked in private mode') } as unknown as IDBOpenDBRequest;
          setTimeout(() => req.onerror?.(new Event('error') as never), 0);
          return req;
        },
      });
      const first = getBrowserOfflineStore();
      expect(first).toBeDefined();
      await new Promise((r) => setTimeout(r, 15));
      expect(unhandled).toEqual([]);

      await expect(
        first!.loadDraft('draft:test' as never),
      ).rejects.toThrow('IDB blocked in private mode');

      first!.close();
      const second = getBrowserOfflineStore();
      expect(second).toBeDefined();
      expect(second).not.toBe(first);
      second!.close();
      await new Promise((r) => setTimeout(r, 15));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
