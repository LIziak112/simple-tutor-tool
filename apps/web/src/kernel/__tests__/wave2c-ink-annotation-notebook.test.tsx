import type { ActorOpaqueId, NamespaceId, NodeId, PrincipalId, RunId } from '@learning-kernel/core';
import {
  OwnClassKernelClient,
  type PublicRunSpec,
  type RunBootstrapData,
  ToolActivationController,
} from '@ownclass/web-sdk';
import type { ItemId, ItemVersion, StoredDraftRecord } from '@ownclass/workspace-shell';
import type { KernelInkDoc, NoteDoc, NotebookRound, StudentNotebookData } from '@tutor/contract';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getSharedAnnotationBrushPreset,
  resetSharedAnnotationBrushPreset,
  updateSharedAnnotationBrushPreset,
} from '@/features/ink/annotation-brush-preset-store';
import { KernelEvidenceCanvas, type EvidenceStroke } from '@/features/ink/components/ink-evidence-canvas';
import { bindInkProfileAccount } from '@/features/ink/ink-profile-store';
import { bindPracticePreferenceAccount } from '@/features/practice-prefs/practice-preference-store';
import {
  readMaterialScrollPosition,
  readStoredMaterialLayoutArrangement,
  readStoredMaterialSplitRatio,
  rememberMaterialScrollPosition,
  writeStoredMaterialLayoutArrangement,
  writeStoredMaterialSplitRatio,
} from '@/features/student/material-split-storage';
import { useRoundCorrectionPadPreview } from '@/features/student/NotebookHistoricalInkPreview';
import StudentQuestionNotebookPage from '@/pages/student/StudentQuestionNotebookPage';
import { renderWithStudentRoutes } from '@/test/student-routes';
import {
  ANNOTATION_SYNC_DEBOUNCE_MS,
  computeAnnotationRetryDelayMs,
  getAnnotationSyncStatus,
  hasUnsyncedRunAnnotations,
  resetAnnotationSyncRegistryForTest,
} from '../annotation-sync-registry.js';
import { inkDraftVault, resetInkDraftVaultForTest } from '../ink-vault/ink-draft-vault.js';
import {
  choosePlacement,
  compactConfirmedNativeStrokes,
  mergeStrokes,
  type NativeDraft,
  type NativeStroke,
} from '../kernel-annotation-model.js';
import { KernelAnnotationPanel } from '../KernelAnnotationPanel.js';
import {
  correctionPadStorageKey,
  KernelCorrectionWorkspace,
  mergeCorrectionPadNoteDocs,
  parseStoredCorrectionPadRecord,
} from '../KernelCorrectionWorkspace.js';
import { KernelFormalInkWorkspace } from '../KernelFormalInkWorkspace.js';
import {
  KernelMaterialInkOverlay,
  KernelMaterialInkToolbar,
  MaterialInkController,
} from '../KernelMaterialInkPanel.js';
import { KernelMaterialSegmentSection } from '../KernelMaterialSplitSection.js';
import type { MaterialInkStore } from '../material-ink-controller.js';
import { questionInkAnchor } from '../question-ink-anchors.js';
import { createReactToolMountRegistry, type KernelToolExtra } from '../react-registries.js';

const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII=';

function mockBox(el: Element, width: number, height: number, left = 0, top = 0): void {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    x: left, y: top, left, top, right: left + width, bottom: top + height, width, height, toJSON: () => ({}),
  });
}

function createStemTarget(id: string, width = 1000, height = 400): HTMLDivElement {
  const el = document.createElement('div');
  el.id = id;
  mockBox(el, width, height);
  document.body.appendChild(el);
  return el;
}

function drawPenStroke(canvas: Element, pointerId: number, from: [number, number], to: [number, number]): void {
  const midX = Math.round((from[0] + to[0]) / 2);
  const midY = Math.round((from[1] + to[1]) / 2);
  fireEvent.pointerDown(canvas, { pointerId, pointerType: 'pen', isPrimary: true, button: 0, clientX: from[0], clientY: from[1], pressure: 0.6 });
  fireEvent.pointerMove(canvas, { pointerId, pointerType: 'pen', isPrimary: true, button: 0, clientX: midX, clientY: midY, pressure: 0.6 });
  fireEvent.pointerUp(canvas, { pointerId, pointerType: 'pen', isPrimary: true, button: 0, clientX: to[0], clientY: to[1], pressure: 0.6 });
}

function createInMemoryMaterialStore(): { store: MaterialInkStore; saved: Map<string, StoredDraftRecord> } {
  const saved = new Map<string, StoredDraftRecord>();
  const store: MaterialInkStore = {
    async loadDraft(scopeKey) { return saved.get(String(scopeKey)); },
    async saveDraft(record) { saved.set(String(record.scopeKey), record); return { status: 'saved' as const }; },
    onTombstone: () => () => {},
  };
  return { store, saved };
}

function makeNativeStroke(
  strokeId: string,
  opts?: { deleted?: boolean; pointsCount?: number; targetId?: string; height?: number },
): NativeStroke {
  const count = opts?.pointsCount ?? 2;
  const points = Array.from({ length: count }, (_, idx) => {
    const t = count <= 1 ? 0 : idx / (count - 1);
    return { x: Math.round(120 + 100 * t), y: Math.round(120 + 40 * t), pressure: 0.6, timestampMs: idx * 16 };
  });
  const height = opts?.height ?? 400;
  return {
    strokeId, tool: 'pen', color: '#1D4ED8', width: 4, points,
    ...(opts?.deleted !== undefined ? { deleted: opts.deleted } : {}),
    ...(opts?.targetId
      ? {
          coordinateHeight: height,
          placement: { key: questionInkAnchor({ itemId: opts.targetId }, 'root', ''), x: 0, y: 0, width: 1000, height },
        }
      : {}),
  };
}

function makeNoteStroke(id: string, color = '#1D4ED8', offset = 0): NoteDoc['ink']['strokes'][number] {
  return {
    id, tool: 'pen', color, weight: 4,
    points: [
      { x: 90 + offset, y: 100 + offset, p: 0.5, t: 0 },
      { x: 250 + offset, y: 160 + offset, p: 0.6, t: 16 },
    ],
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
}

function extractReqInfo(input: RequestInfo | URL, init?: RequestInit): { method: string; url: string } {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  return { method, url };
}

async function extractReqBody(input: RequestInfo | URL, init?: RequestInit): Promise<string> {
  if (typeof init?.body === 'string') return init.body;
  if (input instanceof Request) return await input.clone().text();
  return '{}';
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  bindInkProfileAccount(null);
  bindPracticePreferenceAccount(null);
  resetSharedAnnotationBrushPreset();
  resetAnnotationSyncRegistryForTest();
  resetInkDraftVaultForTest();
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  bindInkProfileAccount(null);
  bindPracticePreferenceAccount(null);
  resetSharedAnnotationBrushPreset();
  resetAnnotationSyncRegistryForTest();
  resetInkDraftVaultForTest();
  vi.restoreAllMocks();
});

describe('Wave 2C — Unit 1: Ink Anti-Drop, Safari Stylus Guard, Clear Width Unlock & Split Handle Polish', () => {
  it('A-D4: commits collected multi-point drawing strokes on pointercancel, lostpointercapture, and window.blur without committing unfinished eraser drags', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const completed: EvidenceStroke[] = [];

    const { rerender } = render(
      <KernelEvidenceCanvas
        label="防丢笔画布" width={1000} height={500} className="block h-full w-full"
        strokes={[]} allowTouchDraw tool="pen" color="#1D4ED8" weight={4}
        onStroke={(stroke) => completed.push(stroke)}
      />,
    );
    const canvas = screen.getByRole('img', { name: '防丢笔画布' });
    mockBox(canvas, 1000, 500);

    fireEvent.pointerDown(canvas, { pointerId: 11, pointerType: 'pen', isPrimary: true, button: 0, clientX: 100, clientY: 100, pressure: 0.5 });
    fireEvent.pointerMove(canvas, { pointerId: 11, pointerType: 'pen', isPrimary: true, button: 0, clientX: 180, clientY: 140, pressure: 0.6 });
    fireEvent.pointerCancel(canvas, { pointerId: 11, pointerType: 'pen' });
    expect(completed).toHaveLength(1);
    expect(completed[0]?.points.length).toBeGreaterThanOrEqual(2);

    fireEvent.pointerDown(canvas, { pointerId: 12, pointerType: 'pen', isPrimary: true, button: 0, clientX: 200, clientY: 150, pressure: 0.5 });
    fireEvent.pointerMove(canvas, { pointerId: 12, pointerType: 'pen', isPrimary: true, button: 0, clientX: 290, clientY: 210, pressure: 0.7 });
    act(() => { window.dispatchEvent(new Event('blur')); });
    expect(completed).toHaveLength(2);

    fireEvent.pointerDown(canvas, { pointerId: 13, pointerType: 'touch', isPrimary: true, button: 0, clientX: 400, clientY: 220, pressure: 0.5 });
    fireEvent.pointerCancel(canvas, { pointerId: 13, pointerType: 'touch' });
    expect(completed).toHaveLength(2);

    rerender(
      <KernelEvidenceCanvas
        label="防丢笔画布" width={1000} height={500} className="block h-full w-full"
        strokes={completed} eraserMode allowTouchDraw tool="pen" color="#1D4ED8" weight={4}
        onStroke={(stroke) => completed.push(stroke)}
      />,
    );
    fireEvent.pointerDown(canvas, { pointerId: 14, pointerType: 'pen', isPrimary: true, button: 0, clientX: 100, clientY: 100, pressure: 0.5 });
    fireEvent.pointerMove(canvas, { pointerId: 14, pointerType: 'pen', isPrimary: true, button: 0, clientX: 180, clientY: 140, pressure: 0.6 });
    fireEvent.pointerCancel(canvas, { pointerId: 14, pointerType: 'pen' });
    expect(completed).toHaveLength(2);
  });

  it('A-D4 & A-D6: guards Safari Apple Pencil touchmove scroll, commits material strokes on cancel/blur, and resets frozen cssWidth in clearAll()', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const { store } = createInMemoryMaterialStore();
    const controller = new MaterialInkController({
      namespaceId: 'ns_w2c' as NamespaceId, principalId: 'stu_w2c' as PrincipalId,
      origin: { runId: 'run_w2c' as RunId, learnerOpaqueId: 'op_w2c' as ActorOpaqueId, originErasureSeq: 0 },
      frozenMaterialKey: 'mat_1@1.0.0', offlineStore: store, readOnly: false,
    });
    await controller.hydrate();

    try {
      render(<KernelMaterialInkOverlay controller={controller} captureActive readOnly={false} />);
      const canvas = screen.getByLabelText('阅读材料自由圈画层');
      mockBox(canvas, 800, 600);

      const stylusMove = new Event('touchmove', { bubbles: true, cancelable: true });
      Object.defineProperty(stylusMove, 'touches', { value: [{ touchType: 'stylus', clientX: 50, clientY: 50 }] });
      canvas.dispatchEvent(stylusMove);
      expect(stylusMove.defaultPrevented).toBe(true);

      const fingerMove = new Event('touchmove', { bubbles: true, cancelable: true });
      Object.defineProperty(fingerMove, 'touches', { value: [{ touchType: 'direct', clientX: 50, clientY: 50 }] });
      canvas.dispatchEvent(fingerMove);
      expect(fingerMove.defaultPrevented).toBe(false);

      fireEvent.pointerDown(canvas, { pointerId: 21, pointerType: 'pen', isPrimary: true, button: 0, clientX: 80, clientY: 90, pressure: 0.6 });
      fireEvent.pointerMove(canvas, { pointerId: 21, pointerType: 'pen', isPrimary: true, button: 0, clientX: 240, clientY: 170, pressure: 0.6 });
      fireEvent.pointerCancel(canvas, { pointerId: 21, pointerType: 'pen' });
      expect(controller.getSnapshot().visibleStrokeCount).toBe(1);
      expect(controller.getSnapshot().cssWidth).toBe(800);

      fireEvent.pointerDown(canvas, { pointerId: 22, pointerType: 'pen', isPrimary: true, button: 0, clientX: 120, clientY: 200, pressure: 0.6 });
      fireEvent.pointerMove(canvas, { pointerId: 22, pointerType: 'pen', isPrimary: true, button: 0, clientX: 300, clientY: 260, pressure: 0.6 });
      act(() => { window.dispatchEvent(new Event('blur')); });
      expect(controller.getSnapshot().visibleStrokeCount).toBe(2);

      act(() => { controller.clearAll(); });
      expect(controller.getSnapshot().visibleStrokeCount).toBe(0);
      expect(controller.getSnapshot().cssWidth).toBeNull();
    } finally {
      controller.dispose();
    }
  });

  it('A-D7 & A-D8: locks/unlocks document.body.style.userSelect during split drag, supports Shift+Arrow ±5%, and namespaces split/scroll storage by accountId + runId', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
    const toolController = new ToolActivationController(createReactToolMountRegistry());
    const materialKey = 'mat_split@1.0.0';
    const matId = 'mat_split' as ItemId;
    const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>([[
      materialKey,
      {
        schemaVersion: 1, namespaceId: 'ns_w2c' as NamespaceId, itemId: matId, version: '1.0.0' as ItemVersion,
        kind: 'ownclass.material', visibility: 'public',
        publicPayload: { id: 'mat_split', title: '阅读材料一', contentMd: '材料正文内容' },
        createdAt: '2026-12-09T00:00:00.000Z',
      },
    ]]);
    const nodeSpec: PublicRunSpec['nodes'][number] = {
      nodeId: 'q_mat_1' as NodeId,
      materialRefs: [{ itemId: matId, version: '1.0.0' as ItemVersion }],
      slots: [{ slotId: 'response' as never, acceptKinds: ['scalar'] }],
    };

    writeStoredMaterialSplitRatio(58, { accountId: 'acct_A', runId: 'run_1' });
    writeStoredMaterialSplitRatio(38, { accountId: 'acct_B', runId: 'run_2' });
    writeStoredMaterialLayoutArrangement('stack', { accountId: 'acct_B', runId: 'run_2' });
    rememberMaterialScrollPosition(materialKey, 240, { accountId: 'acct_A', runId: 'run_1' });
    rememberMaterialScrollPosition(materialKey, 95, { accountId: 'acct_B', runId: 'run_2' });

    expect([
      readStoredMaterialSplitRatio({ accountId: 'acct_A', runId: 'run_1' }),
      readStoredMaterialSplitRatio({ accountId: 'acct_B', runId: 'run_2' }),
      readStoredMaterialLayoutArrangement({ accountId: 'acct_A', runId: 'run_1' }),
      readStoredMaterialLayoutArrangement({ accountId: 'acct_B', runId: 'run_2' }),
      readMaterialScrollPosition(materialKey, { accountId: 'acct_A', runId: 'run_1' }),
      readMaterialScrollPosition(materialKey, { accountId: 'acct_B', runId: 'run_2' }),
    ]).toEqual([58, 38, 'split', 'stack', 240, 95]);

    const { container, unmount } = render(
      <KernelMaterialSegmentSection
        seg={{ materialKey, materialRefs: nodeSpec.materialRefs, items: [{ nodeSpec, idx: 0 }] }}
        publicItems={publicItems} readOnly={false} materialInkControllers={new Map()}
        toolController={toolController} accountId="acct_A" runId="run_1"
        renderQuestionCard={(entry) => <div data-testid={`q-${entry.nodeSpec.nodeId}`}>子题一</div>}
      />,
    );

    const section = container.querySelector(`[data-material-group-key="${materialKey}"]`)!;
    mockBox(section, 1000, 600);

    const separator = screen.getByRole('separator', { name: '拖拽调整材料分栏宽度' });
    expect(separator.getAttribute('aria-valuenow')).toBe('58');
    expect(separator.className).toContain('touch-none');

    fireEvent.keyDown(separator, { key: 'ArrowLeft', shiftKey: true });
    expect(separator.getAttribute('aria-valuenow')).toBe('53');
    fireEvent.keyDown(separator, { key: 'ArrowUp' });
    expect(separator.getAttribute('aria-valuenow')).toBe('52');
    fireEvent.keyDown(separator, { key: 'ArrowDown' });
    expect(separator.getAttribute('aria-valuenow')).toBe('53');

    fireEvent.pointerDown(separator, { button: 0, clientX: 530, pointerId: 1 });
    expect(document.body.style.userSelect).toBe('none');
    expect(document.body.style.cursor).toBe('col-resize');

    fireEvent(window, new PointerEvent('pointermove', { clientX: 460 }));
    expect(separator.getAttribute('aria-valuenow')).toBe('46');

    fireEvent(window, new PointerEvent('pointerup', { clientX: 460 }));
    expect(document.body.style.userSelect).toBe('');
    expect(document.body.style.cursor).toBe('');

    writeStoredMaterialSplitRatio(61, { accountId: 'acct_A', runId: 'run_1' });
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: null })); });
    expect(separator.getAttribute('aria-valuenow')).toBe('61');

    fireEvent.pointerDown(separator, { button: 0, clientX: 610, pointerId: 2 });
    expect(document.body.style.userSelect).toBe('none');
    unmount();
    expect(document.body.style.userSelect).toBe('');
  });
});

describe('Wave 2C — Unit 2: Question Annotation Read-Only Unlock, Tombstone Merge, Best-Overlap Anchor, Debounced Sync & Brush Sharing', () => {
  it('X-04, X-18 & A-D3: mergeStrokes honors deleted: true tombstones over undeleted remote strokes, compactConfirmedNativeStrokes respects point threshold, and choosePlacement prefers inner block over outer container', () => {
    const base: NativeDraft = { kind: 'native', revision: 1, anchor: 'question:q1', strokes: [makeNativeStroke('s_erased'), makeNativeStroke('s_kept')] };
    const localErased: NativeDraft = {
      kind: 'native', revision: 1, anchor: 'question:q1',
      strokes: [makeNativeStroke('s_erased', { deleted: true }), makeNativeStroke('s_kept'), makeNativeStroke('s_local_new')],
    };
    const remoteUndeleted: NativeDraft = {
      kind: 'native', revision: 2, anchor: 'question:q1',
      strokes: [makeNativeStroke('s_erased'), makeNativeStroke('s_kept'), makeNativeStroke('s_remote_tombstoned', { deleted: true })],
    };

    const merged1 = mergeStrokes(base, localErased, remoteUndeleted);
    expect(merged1.find((s) => s.strokeId === 's_erased')?.deleted).toBe(true);
    expect(merged1.find((s) => s.strokeId === 's_remote_tombstoned')?.deleted).toBe(true);
    expect(merged1.find((s) => s.strokeId === 's_local_new')?.deleted).toBeUndefined();
    expect(mergeStrokes(base, remoteUndeleted, localErased).find((s) => s.strokeId === 's_erased')?.deleted).toBe(true);

    const compacted = compactConfirmedNativeStrokes(
      [makeNativeStroke('old_del', { deleted: true, pointsCount: 6 }), makeNativeStroke('recent_del', { deleted: true, pointsCount: 4 }), makeNativeStroke('live_1', { pointsCount: 5 })],
      5,
    );
    expect(compacted.map((s) => s.strokeId)).toEqual(['recent_del', 'live_1']);

    const targetEl = createStemTarget('anchor-test-item', 1000, 420);
    const outerKey = questionInkAnchor({ itemId: 'anchor-test-item' }, 'stem', 'outer-wrapper');
    const innerKey = questionInkAnchor({ itemId: 'anchor-test-item' }, 'stem', 'inner-formula');
    const secondKey = questionInkAnchor({ itemId: 'anchor-test-item' }, 'stem', 'second-block');

    const outerBlock = document.createElement('div');
    outerBlock.setAttribute('data-question-ink-anchor', outerKey);
    const innerBlock = document.createElement('div');
    innerBlock.setAttribute('data-question-ink-anchor', innerKey);
    const secondBlock = document.createElement('div');
    secondBlock.setAttribute('data-question-ink-anchor', secondKey);
    outerBlock.appendChild(innerBlock);
    targetEl.append(outerBlock, secondBlock);

    mockBox(outerBlock, 1000, 420, 0, 0);
    mockBox(innerBlock, 220, 70, 180, 110);
    mockBox(secondBlock, 240, 70, 180, 280);

    try {
      const strokeInsideFormula: EvidenceStroke = {
        tool: 'pen', color: '#1D4ED8', weight: 4,
        points: [{ x: 200, y: 130, p: 0.6, t: 0 }, { x: 350, y: 155, p: 0.6, t: 16 }],
      };
      expect(choosePlacement(targetEl, strokeInsideFormula)?.key).toBe(innerKey);
    } finally {
      targetEl.remove();
    }
  });

  it('X-03: readOnly student review passively loads scratch & correction annotations, displays phase switcher and show/hide toggle with zero write mutations', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const target = createStemTarget('ro-stem-target', 1000, 360);

    const requests: { method: string; url: string }[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const info = extractReqInfo(input, init);
      requests.push(info);
      const strokes = info.url.includes('phase=correction')
        ? [makeNativeStroke('corr_1', { targetId: 'ro-stem-target', height: 360 }), makeNativeStroke('corr_2', { targetId: 'ro-stem-target', height: 360 })]
        : [makeNativeStroke('scratch_1', { targetId: 'ro-stem-target', height: 360 })];
      return jsonResponse({ ok: true, value: { revision: 1, draft: { anchorTargetId: 'question:q_ro', logicalWidth: 1000, strokes } } });
    });

    const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl });
    const mount = createReactToolMountRegistry().get('ownclass.annotation');
    expect(mount).toBeDefined();

    function ReadOnlyHarness() {
      const [isActive, setIsActive] = useState(false);
      const [strokeCount, setStrokeCount] = useState(0);
      const extra: KernelToolExtra = {
        runId: 'run_ro' as RunId, client, annotationTargetId: 'ro-stem-target',
        annotationStrokeCount: strokeCount, onAnnotationStrokeCountChange: setStrokeCount,
      };
      const triggerCtx: Parameters<NonNullable<NonNullable<typeof mount>['renderTrigger']>>[0] = {
        scopeKey: 'run_ro:q_ro', nodeId: 'q_ro' as NodeId, role: 'student',
        isActive, readOnly: true, toggle: () => setIsActive((v) => !v), activate: () => setIsActive(true), deactivate: () => setIsActive(false), extra,
      };
      const surfaceCtx: Parameters<NonNullable<typeof mount>['renderSurface']>[0] = { ...triggerCtx, mount: 'block-overlay' };
      return (
        <div>
          <div data-testid="ro-trigger">{mount?.renderTrigger?.(triggerCtx)}</div>
          <div data-testid="ro-surface">{mount?.renderSurface(surfaceCtx)}</div>
        </div>
      );
    }

    try {
      render(<ReadOnlyHarness />);
      await waitFor(() => expect(target.querySelector('canvas[aria-label="题干圈画画布"]')?.getAttribute('data-stroke-count')).toBe('1'));
      expect(await screen.findByRole('group', { name: '历史圈画阶段' })).toBeTruthy();
      expect(screen.queryByRole('toolbar', { name: '题干圈画工具栏' })).toBeNull();
      expect(await screen.findByRole('button', { name: '查看圈画' })).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: '订正期圈画' }));
      await waitFor(() => expect(target.querySelector('canvas[aria-label="题干圈画画布"]')?.getAttribute('data-stroke-count')).toBe('2'));

      fireEvent.click(screen.getByRole('button', { name: '隐藏题面圈画' }));
      await waitFor(() => expect(target.querySelector('canvas[aria-label="题干圈画画布"]')).toBeNull());
      expect(requests.every((r) => r.method === 'GET')).toBe(true);
    } finally {
      target.remove();
    }
  });

  it('X-08, X-18, A-D2, A-M2 & F5(b): renders drawing toolbar in historical editable mode, supports Ctrl+Z/Shift+Z undo/redo, uses 确认清空 tombstone clear, shares brush preset with material ink, and isolates presets on direct stu_a -> stu_b switch', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const target = createStemTarget('edit-stem-target', 1000, 400);

    // F5(b): Direct account switch stu_a -> stu_b without intermediate null must never leak stu_a's customized brush
    bindInkProfileAccount({ role: 'student', id: 'stu_a' });
    updateSharedAnnotationBrushPreset({ tool: 'highlighter', color: 'red', size: 'thick' }, 'run_direct_switch');
    expect(getSharedAnnotationBrushPreset('run_direct_switch').tool).toBe('highlighter');
    bindInkProfileAccount({ role: 'student', id: 'stu_b' });
    expect(getSharedAnnotationBrushPreset('run_direct_switch')).toMatchObject({ tool: 'pen', customized: false });

    bindPracticePreferenceAccount('stu_pref_a');
    updateSharedAnnotationBrushPreset({ tool: 'eraser', color: 'black', size: 'thin' }, 'run_direct_switch');
    bindPracticePreferenceAccount('stu_pref_b');
    expect(getSharedAnnotationBrushPreset('run_direct_switch')).toMatchObject({ tool: 'pen', customized: false });
    bindInkProfileAccount(null);
    bindPracticePreferenceAccount(null);

    const histDoc = { version: 1 as const, baseWidth: 1000, baseHeight: 400, strokes: [makeNoteStroke('00000000-0000-4000-8000-000000000001')] };
    const histClient = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: vi.fn<typeof fetch>(async () =>
        jsonResponse({
          ok: true,
          value: {
            revision: 1, draft: histDoc,
            historical: {
              phase: 'scratch', access: 'editable', sourceRevision: 1, sourceResponseId: 'resp_v2_hist_1', sealedAt: null,
              layout: {
                renderVersion: 2, questionRevisionId: 'qrev-hist-1', cssWidth: 500, cssHeight: 200, pixelRatio: 2, styleVersion: 1,
                contentSignature: 'c'.repeat(64), geometrySignature: 'd'.repeat(64), fontSignature: 'e'.repeat(64),
              },
              document: histDoc, bodySha256: 'b'.repeat(64),
              base: { width: 1000, height: 400, sha256: 'a'.repeat(64), pngBase64: PNG_1X1 },
            },
          },
        }),
      ),
    });

    try {
      const { unmount: unmountHist } = render(
        <KernelAnnotationPanel runId={'run_hist' as RunId} nodeId="q_hist" client={histClient} readOnly={false} targetId="edit-stem-target" onClose={() => {}} />,
      );
      const baseImg = await screen.findByAltText('旧稿题干原底图');
      Object.defineProperty(baseImg, 'naturalWidth', { configurable: true, value: 1000 });
      Object.defineProperty(baseImg, 'naturalHeight', { configurable: true, value: 400 });
      fireEvent.load(baseImg);

      expect(await screen.findByRole('toolbar', { name: '题干圈画工具栏' })).toBeTruthy();
      expect(screen.getByRole('button', { name: '荧光笔' })).toBeTruthy();
      expect(screen.getByRole('button', { name: '橡皮' })).toBeTruthy();
      expect(screen.getByRole('button', { name: '完成标画' })).toBeTruthy();
      fireEvent.pointerDown(screen.getByRole('button', { name: '更多标画操作' }), { button: 0, ctrlKey: false });
      expect(await screen.findByRole('menuitem', { name: '清空标画' })).toBeTruthy();
      unmountHist();

      const savedBodies: Array<Record<string, unknown>> = [];
      const nativeClient = new OwnClassKernelClient({
        baseUrl: '',
        fetchImpl: vi.fn<typeof fetch>(async (input, init) => {
          const info = extractReqInfo(input, init);
          if (info.method === 'POST' || info.method === 'PUT') {
            savedBodies.push(JSON.parse(await extractReqBody(input, init)) as Record<string, unknown>);
            return jsonResponse({ ok: true, value: { status: 'saved', newRevision: savedBodies.length + 1, replayed: false } });
          }
          return jsonResponse({
            ok: true,
            value: { revision: 1, draft: { anchorTargetId: 'question:q_nat', logicalWidth: 1000, strokes: [makeNativeStroke('seed_1', { targetId: 'edit-stem-target', height: 400 })] } },
          });
        }),
      });

      const { store } = createInMemoryMaterialStore();
      const matCtrl = new MaterialInkController({
        namespaceId: 'ns_brush' as NamespaceId, principalId: 'stu_brush' as PrincipalId,
        origin: { runId: 'run_brush' as RunId, learnerOpaqueId: 'op_brush' as ActorOpaqueId, originErasureSeq: 0 },
        frozenMaterialKey: 'mat_brush@1.0.0', offlineStore: store, readOnly: false,
      });
      await matCtrl.hydrate();

      render(
        <div>
          <input aria-label="题面填空输入框" defaultValue="42" />
          <KernelMaterialInkToolbar controller={matCtrl} captureActive={false} onToggleCapture={() => {}} readOnly={false} />
          <KernelAnnotationPanel runId={'run_brush' as RunId} nodeId="q_nat" client={nativeClient} readOnly={false} draftScope="stu_brush" targetId="edit-stem-target" onClose={() => {}} />
        </div>,
      );

      const canvas = await screen.findByRole('img', { name: '题干圈画画布' });
      await waitFor(() => expect(canvas.getAttribute('data-stroke-count')).toBe('1'));
      mockBox(canvas, 1000, 400);

      fireEvent.click(screen.getByRole('button', { name: '荧光笔' }));
      expect(getSharedAnnotationBrushPreset('run_brush').tool).toBe('highlighter');
      await waitFor(() => expect(matCtrl.getSnapshot().toolbar.activeTool).toBe('highlighter'));

      act(() => { updateSharedAnnotationBrushPreset({ tool: 'pen', color: 'red', size: 'thick' }, 'run_brush'); });
      await waitFor(() => expect(matCtrl.getSnapshot().toolbar.color).toBe('#C83E37'));

      drawPenStroke(canvas, 31, [240, 160], [360, 230]);
      expect(canvas.getAttribute('data-stroke-count')).toBe('2');

      fireEvent.keyDown(screen.getByLabelText('题面填空输入框'), { key: 'z', ctrlKey: true });
      expect(canvas.getAttribute('data-stroke-count')).toBe('2');

      fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
      expect(canvas.getAttribute('data-stroke-count')).toBe('1');

      fireEvent.keyDown(window, { key: 'Z', ctrlKey: true, shiftKey: true });
      expect(canvas.getAttribute('data-stroke-count')).toBe('2');

      fireEvent.pointerDown(screen.getByRole('button', { name: '更多标画操作' }), { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByRole('menuitem', { name: '清空标画' }));
      expect(screen.queryByRole('button', { name: '确认清空？' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '确认清空' }));
      expect(canvas.getAttribute('data-stroke-count')).toBe('0');

      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });

      await waitFor(() => expect(savedBodies.length).toBeGreaterThanOrEqual(1));
      const latestDraft = savedBodies.at(-1)?.draft as { strokes: NativeStroke[] };
      expect(latestDraft.strokes).toHaveLength(2);
      expect(latestDraft.strokes.every((s) => s.deleted === true)).toBe(true);
      matCtrl.dispose();
    } finally {
      target.remove();
    }
  });

  it('A-D1: debounces pen-up saves by 1.5s, flushes immediately on ownclass:ai-capture-flush, computes 1s->30s backoff, and marks terminal 403/422 as denied without infinite retries', async () => {
    expect(ANNOTATION_SYNC_DEBOUNCE_MS).toBe(1500);
    expect([computeAnnotationRetryDelayMs(0), computeAnnotationRetryDelayMs(1), computeAnnotationRetryDelayMs(10)]).toEqual([1000, 2000, 30000]);

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const target = createStemTarget('sync-stem-target', 1000, 400);

    let putCalls = 0;
    let rejectWith403 = false;
    const client = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: vi.fn<typeof fetch>(async (input, init) => {
        const info = extractReqInfo(input, init);
        if (info.method === 'POST' || info.method === 'PUT') {
          putCalls += 1;
          if (rejectWith403) return jsonResponse({ ok: false, error: { code: 'FORBIDDEN', message: 'settled', retryable: false } }, 403);
          return jsonResponse({ ok: true, value: { status: 'saved', newRevision: putCalls, replayed: false } });
        }
        return jsonResponse({ ok: true, value: { revision: 0, draft: null } });
      }),
    });

    try {
      render(<KernelAnnotationPanel runId={'run_sync' as RunId} nodeId="q_sync" client={client} readOnly={false} draftScope="stu_sync" targetId="sync-stem-target" onClose={() => {}} />);
      const canvas = await screen.findByRole('img', { name: '题干圈画画布' });
      mockBox(canvas, 1000, 400);

      drawPenStroke(canvas, 41, [110, 120], [230, 170]);
      expect(putCalls).toBe(0);
      expect(getAnnotationSyncStatus('run_sync', 'q_sync')).toBe('pending');
      expect(hasUnsyncedRunAnnotations('run_sync')).toBe(true);

      act(() => { window.dispatchEvent(new CustomEvent('ownclass:ai-capture-flush', { detail: { runId: 'run_sync' } })); });
      await waitFor(() => expect(putCalls).toBe(1));
      await waitFor(() => expect(getAnnotationSyncStatus('run_sync', 'q_sync')).toBe('synced'));
      expect(hasUnsyncedRunAnnotations('run_sync')).toBe(false);

      rejectWith403 = true;
      drawPenStroke(canvas, 42, [260, 180], [360, 230]);
      act(() => { window.dispatchEvent(new CustomEvent('ownclass:ai-capture-flush', { detail: { runId: 'run_sync' } })); });
      await waitFor(() => expect(putCalls).toBe(2));
      await waitFor(() => expect(getAnnotationSyncStatus('run_sync', 'q_sync')).toBe('denied'));

      await inkDraftVault.drainVaultWrites();
      const vaultRaw = inkDraftVault.readSync('ownclass:question-ink:v1:["stu_sync","run_sync","q_sync"]');
      expect(vaultRaw && JSON.parse(vaultRaw).syncStatus).toBe('denied');
    } finally {
      target.remove();
    }
  });
});

describe('Wave 2C — Unit 3: Lazy-Mount Formal Ink Canvas, Correction Pad 409 Self-Healing & Notebook Historical Ink', () => {
  it('B-D3: collapsed KernelFormalInkWorkspace mounts 0 drawing canvases in DOM while preserving strokes across collapse/expand', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const initialDoc: KernelInkDoc = {
      engine: 'ink-kit', logicalWidth: 1000,
      strokes: [{
        strokeId: 'formal_s1', tool: 'pen', color: '#1E293B', width: 2.8,
        points: [{ x: 100, y: 120, pressure: 0.5, timestampMs: 0 }, { x: 260, y: 190, pressure: 0.6, timestampMs: 24 }],
      }],
    };

    const { container, rerender } = render(
      <KernelFormalInkWorkspace draftKey="ownclass:formal-ink:test-b-d3" inputEnabled initial={initialDoc} expanded={false} />,
    );
    expect(container.querySelectorAll('canvas')).toHaveLength(0);
    expect(screen.getByText('1 笔')).toBeTruthy();

    rerender(<KernelFormalInkWorkspace draftKey="ownclass:formal-ink:test-b-d3" inputEnabled initial={initialDoc} expanded />);
    await waitFor(() => expect(container.querySelectorAll('canvas').length).toBeGreaterThan(0));
    expect(screen.getByText('1 笔')).toBeTruthy();

    rerender(<KernelFormalInkWorkspace draftKey="ownclass:formal-ink:test-b-d3" inputEnabled initial={initialDoc} expanded={false} />);
    expect(container.querySelectorAll('canvas')).toHaveLength(0);
    expect(screen.getByText('1 笔')).toBeTruthy();
  });

  it('X-06: KernelCorrectionWorkspace self-heals HTTP 409 revision_conflict by fetching latest pad state, merging strokes honoring tombstones, and retrying PUT to reach saved', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);

    const erasedId = '00000000-0000-4000-8000-000000000091';
    const localNewId = '00000000-0000-4000-8000-000000000092';
    const remoteKeptId = '00000000-0000-4000-8000-000000000093';

    const localDoc: NoteDoc = {
      version: 1, paperHeightLogical: 800, background: 'grid',
      ink: {
        width: 1000, strokes: [makeNoteStroke(localNewId, '#1E293B', 30)],
        deleted: [{ ...makeNoteStroke(erasedId, '#1E293B', 0), id: erasedId, deletedAt: 100, deletedBy: 'eraser' }],
      },
    };
    const remoteDoc: NoteDoc = {
      version: 1, paperHeightLogical: 960, background: 'grid',
      ink: { width: 1000, strokes: [makeNoteStroke(erasedId, '#1E293B', 0), makeNoteStroke(remoteKeptId, '#DC2626', 120)] },
    };
    const mergedPad = mergeCorrectionPadNoteDocs(localDoc, remoteDoc);
    expect(mergedPad.ink.strokes.map((s) => s.id)).toEqual([remoteKeptId, localNewId]);
    expect(mergedPad.ink.deleted?.some((d) => d.id === erasedId)).toBe(true);

    const putRequests: Array<{ expectedRevision: number; strokeCount: number }> = [];
    let getCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const info = extractReqInfo(input, init);
      if (info.url.includes('/api/v3/scratch-drafts/') && info.method === 'GET') {
        getCount += 1;
        return jsonResponse({ ok: true, value: getCount === 1 ? { revision: 1, document: null } : { revision: 3, document: remoteDoc } });
      }
      if (info.url.includes('/api/v3/scratch-drafts/') && info.method === 'PUT') {
        const body = JSON.parse(await extractReqBody(input, init)) as { expectedRevision: number; document: NoteDoc };
        putRequests.push({ expectedRevision: body.expectedRevision, strokeCount: body.document.ink.strokes.length });
        if (putRequests.length === 1) return jsonResponse({ ok: true, value: { status: 'revision_conflict', currentRevision: 3 } }, 409);
        return jsonResponse({ ok: true, value: { status: 'saved', newRevision: 4, replayed: false } });
      }
      return jsonResponse({ ok: false, error: 'NOT_FOUND' }, 404);
    });

    const { container } = render(
      <KernelCorrectionWorkspace
        runId={'run_corr_409' as RunId} nodeId="q_corr_1" accountId="stu_corr_409" questionNo={1} stemMd="解方程 $2x + 3 = 11$"
        meta={{ questionType: 'solve', options: [], knowledge: [], hintCount: 0 }}
        releasedAnswers={null} fallbackAnswerText="x = 4" studentOriginalDisplay="x = 3"
        solutionMarkdowns={[{ label: '参考解析', content: '移项得 $2x=8$，解得 $x=4$。' }]}
        spoilerVisible={false} onSpoilerVisibleChange={() => {}}
      />,
    );

    await screen.findByText('与原卷封存演草完全隔离');
    const canvas = container.querySelector('canvas')!;
    mockBox(canvas, 1000, 600);

    drawPenStroke(canvas, 51, [150, 140], [300, 220]);

    await waitFor(() => expect(putRequests).toHaveLength(2), { timeout: 2500 });
    expect(putRequests[0]?.expectedRevision).toBe(1);
    expect(putRequests[1]?.expectedRevision).toBe(3);
    expect(putRequests[1]?.strokeCount).toBeGreaterThanOrEqual(2);
    await screen.findByText('订正演算已存云端');

    const storedAfterSave = inkDraftVault.readSync(correctionPadStorageKey('run_corr_409', 'q_corr_1', { accountId: 'stu_corr_409' }));
    expect(storedAfterSave && parseStoredCorrectionPadRecord(storedAfterSave)).toMatchObject({ dirty: false, revision: 4 });
  });

  it('F4 (X-06, B-M3, X-13): scopes correctionPadStorageKey by [namespaceId, accountId, runId, nodeId], keeps cleared cloud pad at 0 strokes in notebook preview, and merges unsynced local_only strokes on remount', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const runId = 'run_corr_f4' as RunId;
    const nodeId = 'q_1';

    bindPracticePreferenceAccount('stu_a');
    const stuAKey = correctionPadStorageKey(runId, nodeId);
    expect(stuAKey).toContain('"stu_a"');

    const strokeAId = '00000000-0000-4000-8000-0000000000a1';
    const strokeBId = '00000000-0000-4000-8000-0000000000a2';
    const oneStrokeDoc: NoteDoc = {
      version: 1, paperHeightLogical: 400, background: 'grid',
      ink: { width: 1000, strokes: [makeNoteStroke(strokeAId, '#1f2328', 0)] },
    };
    await inkDraftVault.write(stuAKey, JSON.stringify({ envelopeVersion: 1, revision: 1, dirty: false, document: oneStrokeDoc }));

    // 1. Cloud explicitly cleared all strokes at revision 3 -> notebook preview must return 0 strokes instead of resurrecting local cache
    const clearedCloudDoc: NoteDoc = {
      version: 1, paperHeightLogical: 400, background: 'grid',
      ink: { width: 1000, strokes: [], deleted: [{ ...oneStrokeDoc.ink.strokes[0]!, id: strokeAId, deletedAt: 100, deletedBy: 'clear' }] },
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ ok: true, value: { revision: 3, document: clearedCloudDoc } }),
    );
    const { result: nbHook, unmount: unmountNb } = renderHook(() => useRoundCorrectionPadPreview({ runId, nodeId, deliveries: [] }));
    await waitFor(() => expect(nbHook.current.revision).toBe(3));
    expect(nbHook.current.preview?.strokes.length ?? 0).toBe(0);
    unmountNb();

    // 2. Different student stu_b with blank cloud pad (revision 0, document: null) must NOT inherit stu_a's cached pad
    bindPracticePreferenceAccount('stu_b');
    bindInkProfileAccount({ role: 'student', id: 'stu_b' });
    const stuBKey = correctionPadStorageKey(runId, nodeId);
    expect(stuBKey).not.toBe(stuAKey);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ ok: true, value: { revision: 0, document: null } }),
    );
    const { unmount: unmountStuB } = render(
      <KernelCorrectionWorkspace
        runId={runId} nodeId={nodeId} questionNo={1} stemMd="求 x"
        meta={{ questionType: 'solve', options: [], knowledge: [], hintCount: 0 }}
        releasedAnswers={null} fallbackAnswerText="5" studentOriginalDisplay="3"
        solutionMarkdowns={[]} spoilerVisible={false} onSpoilerVisibleChange={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getByRole('status').getAttribute('data-correction-pad-status')).toBe('ready'));
    expect(screen.getByText(/独立订正演算纸/).textContent).toBe('独立订正演算纸');
    unmountStuB();

    // 3. Student drew 2nd stroke saved locally while offline (dirty: true), then remounts while cloud still has 1-stroke revision 1 -> merges to 2 strokes and syncs
    const twoStrokeLocal: NoteDoc = {
      ...oneStrokeDoc,
      ink: { width: 1000, strokes: [...oneStrokeDoc.ink.strokes, makeNoteStroke(strokeBId, '#1f2328', 60)] },
    };
    await inkDraftVault.write(stuBKey, JSON.stringify({ envelopeVersion: 1, revision: 1, dirty: true, document: twoStrokeLocal }));
    let remountPutCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      if ((init?.method ?? 'GET').toUpperCase() === 'PUT') {
        remountPutCount += 1;
        return jsonResponse({ ok: true, value: { status: 'saved', newRevision: 2 } });
      }
      return jsonResponse({ ok: true, value: { revision: 1, document: oneStrokeDoc } });
    });

    render(
      <KernelCorrectionWorkspace
        runId={runId} nodeId={nodeId} questionNo={1} stemMd="求 x"
        meta={{ questionType: 'solve', options: [], knowledge: [], hintCount: 0 }}
        releasedAnswers={null} fallbackAnswerText="5" studentOriginalDisplay="3"
        solutionMarkdowns={[]} spoilerVisible={false} onSpoilerVisibleChange={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getByText(/独立订正演算纸/).textContent).toBe('独立订正演算纸 · 2 笔'));
    await waitFor(() => expect(remountPutCount).toBe(1));
    await waitFor(() => {
      const syncedRaw = inkDraftVault.readSync(stuBKey);
      expect(syncedRaw && parseStoredCorrectionPadRecord(syncedRaw)).toMatchObject({ dirty: false, revision: 2 });
    });
  });

  it('B-M3 & X-13: StudentQuestionNotebookPage renders read-only ink previews for v3 correction scratchpad & historical note versions and shows updated v3 result-page guidance copy', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const requestedPaths: string[] = [];

    const attemptUuid = '0199aaaa-0000-4000-8000-000000000077';
    const sealedVerUuid = '0199bbbb-0000-4000-8000-000000000001';
    const openVerUuid = '0199bbbb-0000-4000-8000-000000000002';
    const suppVerUuid = '0199bbbb-0000-4000-8000-000000000003';

    const roundFixture: NotebookRound = {
      roundOrdinal: 1, attemptId: attemptUuid, sourceType: 'assignment', sourceLabel: '一元一次方程周测',
      submittedAt: '2026-11-10T08:00:00.000Z', questionVersion: 1,
      question: {
        id: 'q_nb_ink', type: 'solve', difficulty: 3, knowledge: ['一元一次方程'],
        stemMd: '解方程 $3x - 5 = 10$', options: [], hintCount: 0, questionRevisionId: 'qrev-nb-1',
      },
      release: { answers: null, solutionMd: '移项得 $3x = 15$，故 $x = 5$。' },
      kernelEvidence: { runId: 'run_nb_77', nodeId: 'node_nb_1', deliveries: [] },
      evidence: null, correctionNote: null,
      corrections: [
        {
          noteId: '0199cccc-0000-4000-8000-000000000001', attemptId: attemptUuid, questionId: 'q_nb_ink',
          questionRevisionId: 'qrev-nb-1', phase: 'correction', revision: 1, currentVersionId: sealedVerUuid,
          serverSavedAt: '2026-11-10T09:00:00.000Z', sealedAt: '2026-11-10T09:05:00.000Z',
          stuckAt: '移项变号漏掉了', errorCause: '符号处理失误',
        },
        {
          noteId: '0199cccc-0000-4000-8000-000000000002', attemptId: attemptUuid, questionId: 'q_nb_ink',
          questionRevisionId: 'qrev-nb-1', phase: 'correction', revision: 1, currentVersionId: openVerUuid,
          serverSavedAt: '2026-11-10T09:20:00.000Z', sealedAt: null,
        },
      ],
      supplements: [{
        noteId: '0199cccc-0000-4000-8000-000000000003', attemptId: attemptUuid, questionId: 'q_nb_ink',
        questionRevisionId: 'qrev-nb-1', phase: 'supplement', revision: 1, currentVersionId: suppVerUuid,
        serverSavedAt: '2026-11-10T09:30:00.000Z',
      }],
      context: null,
    };

    const notebookPayload: StudentNotebookData = { questionId: 'q_nb_ink', rounds: [roundFixture] };
    const makeDocPayload = (id: string, color: string): NoteDoc => ({
      version: 1, paperHeightLogical: 560, background: 'grid', ink: { width: 1000, strokes: [makeNoteStroke(id, color)] },
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(rawUrl, 'http://localhost');
      requestedPaths.push(`${url.pathname}${url.search}`);
      if (url.pathname === '/api/student/notebook/questions/q_nb_ink') return jsonResponse({ ok: true, data: notebookPayload });
      if (url.pathname === '/api/v3/scratch-drafts/run_nb_77/node_nb_1' && url.search === '?phase=correction') {
        return jsonResponse({ ok: true, value: { revision: 2, document: makeDocPayload('00000000-0000-4000-8000-000000000081', '#1D4ED8') } });
      }
      if (url.pathname === `/api/student/note-versions/${sealedVerUuid}`) {
        return jsonResponse({ ok: true, data: { document: makeDocPayload('00000000-0000-4000-8000-000000000082', '#DC2626') } });
      }
      if (url.pathname === `/api/student/note-versions/${suppVerUuid}`) {
        return jsonResponse({ ok: true, data: { document: makeDocPayload('00000000-0000-4000-8000-000000000083', '#0F766E') } });
      }
      return jsonResponse({ ok: false, error: 'NOT_FOUND' }, 404);
    });

    renderWithStudentRoutes({ initialPath: '/s/notebook/q_nb_ink', routePath: '/s/notebook/:questionId', element: <StudentQuestionNotebookPage /> });

    await screen.findByRole('img', { name: '订正演算纸历史手写笔迹' });
    expect(requestedPaths.some((p) => p.includes('/note-versions/'))).toBe(false);

    expect(screen.queryByText(/定格/)).toBeNull();
    expect(screen.getByText('该轮历史订正草稿未封存，可前往本轮作答结果页的「原题重做订正台」继续完成订正。')).toBeTruthy();
    expect(screen.getByRole('link', { name: '打开结果页订正台' }).getAttribute('href')).toBe('/s/runs/run_nb_77');

    const loadButtons = screen.getAllByRole('button', { name: '查看历史手写笔迹' });
    fireEvent.click(loadButtons[0]!);
    expect(await screen.findByRole('img', { name: '历史订正第 1 版手写笔迹' })).toBeTruthy();

    fireEvent.click(loadButtons.at(-1)!);
    expect(await screen.findByRole('img', { name: '历史补充稿手写笔迹' })).toBeTruthy();
  });
});
