// @vitest-environment jsdom
import type {
  ArtifactRef, NamespaceId, NodeId, PrincipalId, ProjectedNodeView, ProjectedView, RunId, SlotId,
} from '@learning-kernel/core';
import {
  OwnClassKernelClient, type PublicRunSpec, type RunBootstrapData, ToolActivationController,
} from '@ownclass/web-sdk';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeAutoGrownLogicalHeight } from '@/features/ink/PaperEditor';
import { KernelAttemptWorkspace } from '../KernelAttemptWorkspace.js';
import { configureLocalMathfield, KernelFinalAnswerInput } from '../KernelFinalAnswerInput.js';
import { encodeKernelInkDraftString } from '../KernelInkPad.js';
import { clampMaterialSplitRatio, KernelMaterialSegmentSection, readMaterialScrollPosition } from '../KernelMaterialSplitSection.js';
import { KernelQuestionNodeCard, type KernelWorkspaceSharedProps, SHARED_TOOL_REGISTRY } from '../KernelQuestionNodeCard.js';
import { questionInkAnchor } from '../question-ink-anchors.js';
import { type AnswerDraftSlot, useAnswerDrafts } from '../use-answer-drafts.js';

const RUN_ID = 'run_track3_contract' as RunId;
const NS_ID = 'ns_track3' as NamespaceId;
const STU_ID = 'stu_track3' as PrincipalId;
const SLOT_RESP = 'response' as SlotId;

function makeOpenNode(nodeId: NodeId): ProjectedNodeView {
  return {
    nodeId, active: true, unlocked: true, completed: false, hasPendingEval: false,
    attemptCount: 0, canStartNewAttempt: true, allowedCommands: ['submit_delivery'], attempts: [],
  };
}
function makeView(nodeIds: readonly NodeId[]): ProjectedView {
  return {
    runId: RUN_ID, policyRevision: 1, deadlineRevision: 1, runCompleted: false, deadlinePassed: false,
    nodes: Object.fromEntries(nodeIds.map((id) => [id, makeOpenNode(id)])),
  };
}
function makeQuestionItem(nodeId: NodeId, type: 'solve' | 'fill', stemMd: string): RunBootstrapData['publicItems'][number] {
  return {
    schemaVersion: 1, namespaceId: NS_ID, itemId: nodeId as never, version: '1.0.0' as never,
    kind: `ownclass.question.${type}`, visibility: 'public',
    publicPayload: { id: String(nodeId), type, difficulty: 2, knowledge: ['函数'], stemMd, hintCount: 0 },
    createdAt: '2026-12-09T00:00:00.000Z',
  };
}
function mockBox(el: Element, width = 1000, height = 600) {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, right: width, bottom: height, width, height, toJSON: () => ({}),
  });
}
function drawPenStroke(canvas: Element, pointerId: number, x1: number, y1: number, x2: number, y2: number) {
  const base = { pointerId, pointerType: 'pen', isPrimary: true, button: 0 };
  fireEvent.pointerDown(canvas, { ...base, clientX: x1, clientY: y1, pressure: 0.6 });
  fireEvent.pointerMove(canvas, { ...base, clientX: x2, clientY: y2, pressure: 0.7 });
  fireEvent.pointerUp(canvas, { ...base, clientX: x2, clientY: y2, pressure: 0.7 });
}

describe('Track 3 Contract — Single-Canvas Mutual Exclusion, Persistent Annotation, Inline Blanks, Local MathLive & Material Split', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  });
  afterEach(() => {
    cleanup();
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('① exposes both 手写 and 草稿 on handwritten solve cards (default-collapsed formal ink when empty & auto-expanded with strokes; fill=草稿 side-by-side), hides spoilers until menu toggle, keeps inactive stem ink pointer-events:none, and freezes dirty slotId__ink drafts', async () => {
    const qSolve = 'q_solve_1' as NodeId;
    const qFill = 'q_fill_scratch' as NodeId;
    const stemMd = '已知函数 $f(x) = x^2 - 2x$，求最小值并写出推导过程。';
    const itemDto = makeQuestionItem(qSolve, 'solve', stemMd);
    const fillDto = makeQuestionItem(qFill, 'fill', '计算：$1 + 2 = $ [[]]。');
    const stemAnchorKey = questionInkAnchor(itemDto, 'stem', stemMd);
    const spec: PublicRunSpec = {
      specId: 'spec_track3_ink', version: '1.0.0',
      nodes: [
        {
          nodeId: qSolve, materialRefs: [],
          slots: [{
            slotId: SLOT_RESP, itemRef: { itemId: qSolve as never, version: '1.0.0' as never },
            acceptKinds: ['scalar', 'artifact_ref'], artifactDriverId: 'ownclass.ink',
          }],
        },
        {
          nodeId: qFill, materialRefs: [],
          slots: [{
            slotId: SLOT_RESP, itemRef: { itemId: qFill as never, version: '1.0.0' as never },
            acceptKinds: ['scalar'],
          }],
        },
      ],
    };
    const fetchSpy = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      if (url.pathname.includes('/api/v3/annotations/')) {
        if (init?.method === 'PUT') return Response.json({ ok: true, value: { status: 'saved', newRevision: 2 } });
        if (!url.pathname.endsWith(`/${qSolve}`)) {
          return Response.json({ ok: true, value: { revision: 0, draft: null } });
        }
        return Response.json({
          ok: true,
          value: {
            revision: 1,
            draft: {
              anchorTargetId: qSolve, logicalWidth: 1000,
              strokes: [{
                strokeId: 'preexisting_stem_circle_01', tool: 'pen', color: '#dc2626', width: 4, coordinateHeight: 600,
                placement: { key: stemAnchorKey, x: 0, y: 0, width: 1000, height: 200 },
                points: [{ x: 60, y: 40, pressure: 0.6, timestampMs: 0 }, { x: 180, y: 50, pressure: 0.6, timestampMs: 16 }],
              }],
            },
          },
        });
      }
      if (url.pathname.includes('/api/v3/scratch-drafts/')) {
        return init?.method === 'PUT'
          ? Response.json({ ok: true, value: { status: 'saved', newRevision: 1 } })
          : Response.json({ ok: true, value: { revision: 0, document: null } });
      }
      if (url.pathname.includes('/answer-drafts/')) {
        if (init?.method === 'PUT') {
          const parsed = JSON.parse(String(init.body)) as { expectedRevision: number; value: unknown };
          return Response.json({ ok: true, data: { revision: parsed.expectedRevision + 1, value: parsed.value } });
        }
        return Response.json({ ok: true, data: { revision: 0, value: null } });
      }
      return Response.json({ ok: true, value: { acceptedCount: 0 } });
    });
    vi.stubGlobal('fetch', fetchSpy);
    const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl: fetchSpy });

    render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID} spec={spec}
          publicItems={new Map([[`${qSolve}@1.0.0`, itemDto], [`${qFill}@1.0.0`, fillDto]])}
          client={client} initialView={makeView([qSolve, qFill])}
        />
      </MemoryRouter>,
    );

    const solveCard = await waitFor(() => document.getElementById(`node-${qSolve}`)!);
    const fillCard = document.getElementById(`node-${qFill}`)!;

    // Anti-spoiler: difficulty & knowledge tags hidden by default in !readOnly
    expect(within(solveCard).queryByText('函数')).toBeNull();
    expect(within(solveCard).queryByLabelText(/难度 2 星/)).toBeNull();

    // B-D2: handwritten solve exposes both 手写 and independent 草稿; objective fill exposes 草稿 without 手写
    expect(within(solveCard).getByRole('button', { name: '手写' })).toBeVisible();
    expect(within(solveCard).getByRole('button', { name: '草稿' })).toBeVisible();
    expect(within(fillCard).getByRole('button', { name: '草稿' })).toBeVisible();
    expect(within(fillCard).queryByRole('button', { name: '手写' })).toBeNull();

    // Empty formal ink starts collapsed (hidden) by default
    const collapsedSection = solveCard.querySelector('[data-formal-ink-workspace]')!;
    expect(collapsedSection).toHaveAttribute('data-expanded', 'false');
    expect(collapsedSection).toHaveAttribute('hidden');
    fireEvent.click(within(solveCard).getByRole('button', { name: '手写' }));
    const formalSection = within(solveCard).getByRole('region', { name: '正式手写答题区' });
    expect(formalSection).toHaveAttribute('data-expanded', 'true');
    const formalCanvas = within(formalSection).getByRole('img', { name: '正式手写答题纸' });
    expect(formalCanvas).toBeVisible();

    const stemTarget = document.getElementById(`question-annotation-target-${qSolve}`)!;
    mockBox(stemTarget, 1000, 600);
    mockBox(stemTarget.querySelector('[data-question-ink-anchor]')!, 1000, 200);
    window.dispatchEvent(new Event('resize'));

    const stemCanvas = (await within(stemTarget).findByRole('img', { name: '题干圈画画布' })) as HTMLCanvasElement;
    expect(stemCanvas.getAttribute('data-stroke-count')).toBe('1');
    expect(stemCanvas.style.pointerEvents).toBe('none');

    fireEvent.click(within(solveCard).getByRole('button', { name: '圈画' }));
    expect(screen.getByRole('toolbar', { name: '题干圈画工具栏' })).toBeVisible();
    expect(stemCanvas.style.pointerEvents).toBe('auto');
    expect(formalSection).toHaveAttribute('data-expanded', 'true');

    mockBox(formalCanvas, 800, 500);
    drawPenStroke(formalCanvas, 12, 80, 90, 220, 190);
    await waitFor(() => expect(formalCanvas.getAttribute('data-stroke-count')).toBe('1'));

    fireEvent.click(screen.getByRole('button', { name: '完成标画' }));
    expect(screen.queryByRole('toolbar', { name: '题干圈画工具栏' })).toBeNull();
    const persistentStemCanvas = within(stemTarget).getByRole('img', { name: '题干圈画画布' }) as HTMLCanvasElement;
    expect(persistentStemCanvas.style.pointerEvents).toBe('none');

    // Fill card supports side-by-side scratchpad layout
    fireEvent.click(within(fillCard).getByRole('button', { name: '草稿' }));
    const scratchSection = await within(fillCard).findByRole('region', { name: '本题独立演算纸' });
    fireEvent.click(within(scratchSection).getByRole('button', { name: '右侧并排' }));
    expect(scratchSection.closest('[data-three-canvas-layout]')).toHaveAttribute('data-three-canvas-layout', 'side');

    const scratchCanvas = within(scratchSection).getByRole('img', { name: '独立演算纸画布' });
    mockBox(scratchCanvas, 800, 500);
    drawPenStroke(scratchCanvas, 11, 50, 60, 160, 120);
    await waitFor(() => expect(scratchCanvas.getAttribute('data-stroke-count')).toBe('1'));

    const frozenRef: ArtifactRef = {
      schemaVersion: 1, artifactId: 'frozen_ink_track3' as ArtifactRef['artifactId'], revision: 1,
      driverId: 'ownclass.ink', driverVersion: '1.0.0',
      contentHash: ('sha256:jcs-v1:' + 'b'.repeat(64)) as ArtifactRef['contentHash'],
      mimeType: 'application/vnd.ownclass.ink+json+gzip',
    };
    let freezeCalled = 0;
    const freezeClient = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async (input, init) => {
        const url = new URL(String(input), 'http://kernel.test');
        if (url.pathname === '/api/kernel/artifacts/freeze') {
          freezeCalled += 1;
          expect((JSON.parse(String(init?.body)) as { driverKey: string }).driverKey).toBe('ownclass.ink@1.0.0');
          return Response.json({ ok: true, value: frozenRef });
        }
        if (init?.method === 'PUT') {
          const parsed = JSON.parse(String(init.body)) as { expectedRevision: number; value: unknown };
          return Response.json({ ok: true, data: { revision: parsed.expectedRevision + 1, value: parsed.value } });
        }
        return Response.json({ ok: true, data: { revision: 0, value: null } });
      },
    });
    let appliedFrozen: unknown;
    const dirtyInkJson = encodeKernelInkDraftString({
      engine: 'ink-kit', logicalWidth: 1000,
      strokes: [{
        strokeId: 'dirty_stroke_0001', tool: 'pen', color: '#1f2328', width: 4,
        points: [{ x: 10, y: 20, pressure: 0.5, timestampMs: 0 }, { x: 60, y: 90, pressure: 0.6, timestampMs: 12 }],
      }],
    });
    const inkSlot: AnswerDraftSlot = {
      nodeId: qSolve, slotId: 'response__ink', key: `ink:${qSolve}:response`, canSave: true,
      readLocal: () => dirtyInkJson, normalize: (v) => v, apply: (v) => { appliedFrozen = v; },
    };
    const { result, unmount } = renderHook(() => useAnswerDrafts(freezeClient, RUN_ID));
    await act(async () => {
      result.current.register(inkSlot);
      const res = await result.current.flushDrafts({ freezeDirtyInk: true });
      expect([res.conflicted, res.unsettled]).toEqual([false, false]);
      expect(res.frozenRefs[inkSlot.key]).toEqual(frozenRef);
    });
    expect(freezeCalled).toBe(1);
    expect(appliedFrozen).toBe(JSON.stringify({ kind: 'frozen_ink_draft_v1', ref: frozenRef }));
    unmount();
  });

  it('② enforces two-step clear confirmation before erasing strokes and caps near-bottom auto-grow at 4000', async () => {
    const qInk = 'q_clear_confirm' as NodeId;
    const spec: PublicRunSpec = {
      specId: 'spec_clear', version: '1.0.0',
      nodes: [{ nodeId: qInk, materialRefs: [], slots: [{ slotId: SLOT_RESP, acceptKinds: ['artifact_ref'], artifactDriverId: 'ownclass.ink' }] }],
    };
    const client = new OwnClassKernelClient({
      baseUrl: '', fetchImpl: async () => Response.json({ ok: true, data: { revision: 0, value: null } }),
    });
    render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID} spec={spec}
          publicItems={new Map()} client={client} initialView={makeView([qInk])}
        />
      </MemoryRouter>,
    );

    const card = await waitFor(() => document.getElementById(`node-${qInk}`)!);
    fireEvent.click(within(card).getByRole('button', { name: '手写' }));
    const formalSection = await screen.findByRole('region', { name: '正式手写答题区' });
    const canvas = within(formalSection).getByRole('img', { name: '正式手写答题纸' });
    mockBox(canvas, 1000, 640);
    drawPenStroke(canvas, 1, 100, 590, 280, 615);

    await waitFor(() => expect(canvas.getAttribute('data-stroke-count')).toBe('1'));
    expect(Number(formalSection.querySelector('[data-slot="paper-editor"]')!.getAttribute('data-paper-height-logical'))).toBeGreaterThan(640);

    const openMoreAndClickClear = async () => {
      const moreBtn = within(formalSection).getByRole('button', { name: '更多操作（正式手写答题纸）' });
      fireEvent.pointerDown(moreBtn, { button: 0, ctrlKey: false });
      const addPageItem = await screen.findByRole('menuitem', { name: '加一页' });
      expect(addPageItem.textContent).toBe('加一页');
      fireEvent.click(screen.getByRole('menuitem', { name: '清空作答纸' }));
    };

    await openMoreAndClickClear();
    expect(canvas.getAttribute('data-stroke-count')).toBe('1');
    expect(await screen.findByRole('button', { name: '确认清空？' })).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(canvas.getAttribute('data-stroke-count')).toBe('1');

    await openMoreAndClickClear();
    fireEvent.click(await screen.findByRole('button', { name: '确认清空？' }));
    await waitFor(() => expect(canvas.getAttribute('data-stroke-count')).toBe('0'));

    expect(
      computeAutoGrownLogicalHeight(
        { engine: 'atrament', version: 1, data: { width: 1000, strokes: [{ tool: 'pen', color: '#000', weight: 4, points: [{ x: 50, y: 3960, p: 0.5, t: 0 }] }] }, updatedAt: 1 },
        3800, 4000,
      ),
    ).toBe(4000);
  });

  it('③ renders inline [[...]] fill inputs in stem sentence (ignoring math $[[1,2]]$), syncs bidirectionally with draft values, and hides duplicate bottom fill box', async () => {
    const qInline = 'q_fill_inline' as NodeId;
    const qBottom = 'q_fill_bottom' as NodeId;
    const spec: PublicRunSpec = {
      specId: 'spec_fill', version: '1.0.0',
      nodes: [qInline, qBottom].map((nodeId) => ({
        nodeId, materialRefs: [],
        slots: [{ slotId: SLOT_RESP, itemRef: { itemId: nodeId as never, version: '1.0.0' as never }, acceptKinds: ['scalar'] }],
      })),
    };
    const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>([
      [`${qInline}@1.0.0`, makeQuestionItem(qInline, 'fill', '闭区间 $[[1,2]]$ 的左端点是 [[]]，右端点是 [[]]。')],
      [`${qBottom}@1.0.0`, makeQuestionItem(qBottom, 'fill', '写出区间 $[[1,2]]$ 的总长度。')],
    ]);
    const putValues: unknown[] = [];
    const client = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async (input, init) => {
        if (String(input).includes('/answer-drafts/') && init?.method === 'PUT') {
          const parsed = JSON.parse(String(init.body)) as { expectedRevision: number; value: unknown };
          putValues.push(parsed.value);
          return Response.json({ ok: true, data: { revision: parsed.expectedRevision + 1, value: parsed.value } });
        }
        return Response.json({ ok: true, data: { revision: 0, value: null }, value: { revision: 0, draft: null } });
      },
    });
    render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID} spec={spec}
          publicItems={publicItems} client={client} initialView={makeView([qInline, qBottom])}
        />
      </MemoryRouter>,
    );

    const cardInline = await waitFor(() => document.getElementById(`node-${qInline}`)!);
    const blank1 = within(cardInline).getByTestId('blank-1') as HTMLInputElement;
    const blank2 = within(cardInline).getByTestId('blank-2') as HTMLInputElement;
    expect(within(cardInline).queryByTestId('blank-3')).toBeNull();
    expect(within(cardInline).queryByLabelText('填空答案')).toBeNull();

    fireEvent.change(blank1, { target: { value: '1' } });
    fireEvent.change(blank2, { target: { value: '2' } });
    expect([blank1.value, blank2.value]).toEqual(['1', '2']);

    fireEvent.blur(blank2);
    await waitFor(() => expect(putValues).toContain(JSON.stringify({ kind: 'fill', values: ['1', '2'] })));

    const cardBottom = document.getElementById(`node-${qBottom}`)!;
    expect(within(cardBottom).getByLabelText('填空答案')).toBeVisible();
    expect(within(cardBottom).getByRole('button', { name: '数学键盘' })).toBeVisible();
  });

  it('④ switches KernelFinalAnswerInput into local MathLive formula mode with zero external CDN URLs and bidirectional LaTeX sync', async () => {
    const fakeCtor = { fontsDirectory: 'https://cdn.example/fonts' as string | null, soundsDirectory: 'https://cdn.example/sounds' as string | null };
    configureLocalMathfield(fakeCtor);
    expect([fakeCtor.fontsDirectory, fakeCtor.soundsDirectory]).toEqual([null, null]);

    const networkSpy = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', networkSpy);
    const onChange = vi.fn();
    const { rerender } = render(
      <KernelFinalAnswerInput id="final-ans-1" label="最终答案" value={'\\frac{1}{2}'} disabled={false} onChange={onChange} />,
    );
    expect((screen.getByLabelText('最终答案') as HTMLInputElement).value).toBe('\\frac{1}{2}');

    fireEvent.click(screen.getByRole('button', { name: '数学键盘' }));
    await waitFor(() => {
      const lockedEl = document.querySelector('[data-slot="mathlive-field-container"] [data-fonts-directory]');
      expect([lockedEl?.getAttribute('data-fonts-directory'), lockedEl?.getAttribute('data-sounds-directory')]).toEqual(['null', 'null']);
    });
    const externalTags = Array.from(document.querySelectorAll('link[href], script[src]')).filter((el) =>
      /^https?:\/\//i.test(el.getAttribute('href') ?? el.getAttribute('src') ?? ''),
    );
    expect(externalTags).toHaveLength(0);
    expect(networkSpy).not.toHaveBeenCalled();

    rerender(<KernelFinalAnswerInput id="final-ans-1" label="最终答案" value={'x = \\sqrt{3}'} disabled={false} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: '普通输入' }));
    expect((screen.getByLabelText('最终答案') as HTMLInputElement).value).toBe('x = \\sqrt{3}');
  });

  it('④b auto-focuses <math-field> and opens mathVirtualKeyboard immediately on first click of 数学键盘', async () => {
    const showSpy = vi.fn();
    const hideSpy = vi.fn();
    const focusSpy = vi.fn();

    class MockMathfieldElement extends HTMLElement {
      static fontsDirectory: string | null = 'https://cdn.example/fonts';
      static soundsDirectory: string | null = 'https://cdn.example/sounds';
      value = '';
      readOnly = false;
      override focus() {
        focusSpy();
      }
    }

    const prevVk = (window as unknown as { mathVirtualKeyboard?: unknown }).mathVirtualKeyboard;
    (window as unknown as { mathVirtualKeyboard?: unknown }).mathVirtualKeyboard = {
      show: showSpy,
      hide: hideSpy,
    };

    try {
      render(
        <KernelFinalAnswerInput
          id="final-ans-kb"
          label="最终答案"
          value=""
          disabled={false}
          onChange={vi.fn()}
          loadMathLive={async () => ({ MathfieldElement: MockMathfieldElement })}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: '数学键盘' }));
      await waitFor(() => {
        expect(focusSpy).toHaveBeenCalledTimes(1);
        expect(showSpy).toHaveBeenCalledTimes(1);
      });

      fireEvent.click(screen.getByRole('button', { name: '数学键盘' }));
      expect(focusSpy).toHaveBeenCalledTimes(2);
      expect(showSpy).toHaveBeenCalledTimes(2);

      fireEvent.click(screen.getByRole('button', { name: '普通输入' }));
      expect(hideSpy).toHaveBeenCalledTimes(1);
    } finally {
      (window as unknown as { mathVirtualKeyboard?: unknown }).mathVirtualKeyboard = prevVk;
    }
  });

  it('⑤ clamps KernelMaterialSplitSection drag handle to 35%–65%, toggles split/stack arrangement, remembers scroll position, and supports flag/unsure via question more menu', async () => {
    expect([clampMaterialSplitRatio(12), clampMaterialSplitRatio(88), clampMaterialSplitRatio(50)]).toEqual([35, 65, 50]);
    const matId = 'mat_split_1' as never;
    const q1 = 'q_mat_sub_1' as NodeId;
    const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>([[
      'mat_split_1@1.0.0',
      {
        schemaVersion: 1, namespaceId: NS_ID, itemId: matId, version: '1.0.0' as never, kind: 'ownclass.material', visibility: 'public',
        publicPayload: { id: 'mat_split_1', title: '实验背景材料', contentMd: '长篇阅读材料内容。' }, createdAt: '2026-12-09T00:00:00.000Z',
      },
    ]]);
    const nodeSpec: PublicRunSpec['nodes'][number] = {
      nodeId: q1, materialRefs: [{ itemId: matId, version: '1.0.0' as never }], slots: [{ slotId: SLOT_RESP, acceptKinds: ['scalar'] }],
    };
    const toolController = new ToolActivationController(SHARED_TOOL_REGISTRY);
    const onToggleFlagged = vi.fn();
    const onToggleUnsure = vi.fn();
    const sharedStub: KernelWorkspaceSharedProps = {
      runId: RUN_ID, localScope: 'scope_mat', readOnly: false, showCardSubmitBar: false, view: makeView([q1]), publicItems,
      client: new OwnClassKernelClient({ baseUrl: '', fetchImpl: async () => Response.json({ ok: true, value: { revision: 0, draft: null } }) }),
      focusedNodeId: q1, onSelectNode: () => {}, toolController, effectivePlacement: {}, companionDrafts: {},
      drafts: {
        scalarDrafts: {}, setScalarDrafts: () => {}, inkDrafts: {}, frozenInk: {},
        dirtyInkKeys: new Set(), dirtyInkKeysRef: { current: new Set() }, clearNodeDirtyInk: () => {},
        draftReceipt: 'ready', retryDraftRead: () => {}, retryLocalDraftWrites: () => {},
        failedDraftWrites: { current: new Map() }, frozenInMemory: { current: new Map() },
        cloudDrafts: {
          register: (slot: AnswerDraftSlot) => ({ slot }), process: async () => {}, queue: () => {},
          flush: async () => ({ conflicted: false, unsettled: false }),
          flushDrafts: async () => ({ conflicted: false, unsettled: false, frozenRefs: {} }),
          resolve: () => {}, valueAt: () => undefined, rows: [],
        },
        prepareForPwaUpdate: async () => {}, changeInkDraft: () => {}, changeScalarDraft: () => {},
      },
      pendingKeys: new Set(), scratchFlushers: { current: new Map() },
      submittedEvidence: { evidence: undefined, error: false }, orderingMap: undefined, reviewMap: undefined,
      onSaveOrderingReview: async () => {}, onSubmitOrAmendNode: async () => {}, onRequestHint: async () => {},
    };

    const { container } = render(
      <MemoryRouter>
        <KernelMaterialSegmentSection
          seg={{ materialKey: 'mat_split_1@1.0.0', materialRefs: nodeSpec.materialRefs, items: [{ nodeSpec, idx: 0 }] }}
          publicItems={publicItems} readOnly={false}
          materialInkControllers={new Map()} toolController={toolController}
          renderQuestionCard={(entry, inSplit) => (
            <KernelQuestionNodeCard
              entry={entry} inMaterialSplit={inSplit} shared={sharedStub}
              isFlagged={true} isUnsure={false} onToggleFlagged={onToggleFlagged} onToggleUnsure={onToggleUnsure}
            />
          )}
        />
      </MemoryRouter>,
    );

    expect(screen.getByLabelText('待检查')).toBeInTheDocument();
    const moreBtn = screen.getByRole('button', { name: '第 1 题更多' });
    fireEvent.pointerDown(moreBtn, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: '取消待检查' }));
    fireEvent.pointerDown(moreBtn, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: '标记不会（进错题本）' }));
    expect(onToggleFlagged).toHaveBeenCalledOnce();
    expect(onToggleUnsure).toHaveBeenCalledOnce();

    const section = container.querySelector('[data-material-group-key="mat_split_1@1.0.0"]')!;
    mockBox(section, 1000, 700);
    expect(section).toHaveAttribute('data-material-layout', 'split');

    const handle = screen.getByRole('separator', { name: '拖拽调整材料分栏宽度' });
    fireEvent.pointerDown(handle, { button: 0, clientX: 420 });
    fireEvent(window, new PointerEvent('pointermove', { clientX: 120 }));
    expect(section).toHaveAttribute('data-split-ratio', '35');
    fireEvent(window, new PointerEvent('pointermove', { clientX: 890 }));
    expect(section).toHaveAttribute('data-split-ratio', '65');
    fireEvent(window, new PointerEvent('pointermove', { clientX: 540 }));
    expect(section).toHaveAttribute('data-split-ratio', '54');
    fireEvent(window, new PointerEvent('pointerup', { clientX: 540 }));

    const aside = screen.getByLabelText('第 1 题阅读材料');
    Object.defineProperty(aside, 'scrollTop', { value: 185, writable: true, configurable: true });
    fireEvent.scroll(aside);
    expect(readMaterialScrollPosition('mat_split_1@1.0.0')).toBe(185);

    fireEvent.click(screen.getByRole('button', { name: '上下排布' }));
    expect(section).toHaveAttribute('data-material-layout', 'stack');
    fireEvent.click(screen.getByRole('button', { name: '左右分栏' }));
    expect(section).toHaveAttribute('data-material-layout', 'split');
  });
});
