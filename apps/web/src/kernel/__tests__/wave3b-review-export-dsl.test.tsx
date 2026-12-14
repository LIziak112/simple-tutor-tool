// @vitest-environment jsdom
import type {
  DeliveryFact, NamespaceId, NodeId, PrincipalId, ProjectedNodeView, ProjectedView, RunId, SlotId,
} from '@learning-kernel/core';
import type { PublicRunSpec, RunBootstrapData } from '@ownclass/web-sdk';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { QuestionDslContext } from '@/features/question-display/question-render-context';
import {
  buildResultReviewStorageKey, clearResultReviewLocationMemory, loadResultReviewLocation,
  ResultReviewLocationContext, writeResultReviewLocation,
} from '@/features/student/result-review-location-store';
import { stripDuplicateChoiceOptionsFromStem as stripDuplicateTrailingChoiceOptions } from '@tutor/md-dsl';
import {
  copyQuestionReviewCardPngToClipboard, formatMathMarkdownForReviewCard,
  REVIEW_CARD_MAX_CANVAS_HEIGHT_PX, renderQuestionReviewCardPagesWithPlan, stripMarkdownForReviewCard,
} from '../export-question-review-card.js';
import { inkDraftVault, resetInkDraftVaultForTest } from '../ink-vault/ink-draft-vault.js';
import { KernelReviewWorkspaceContext } from '../KernelCorrectionWorkspace.js';
import { KernelNodeFeedbackSection } from '../KernelNodeFeedbackSection.js';
import { KernelRunPage } from '../KernelRunPage.js';
import { createReactBlockRegistry } from '../react-registries.js';
import { REVIEW_PAPER_SURFACE_HEX } from '../review-card-canvas-renderer.js';
import { scratchDraftKey } from '../scratchpad-doc-repair.js';

type SpecNode = PublicRunSpec['nodes'][number];
type PublicItem = RunBootstrapData['publicItems'][number];
type ItemIdBrand = PublicItem['itemId'];
type SemVerBrand = PublicItem['version'];

const RUN_ID = 'run_w3b' as RunId;
const ATTEMPT_ID = '33333333-3333-4333-8333-333333333333';
const NS_ID = 'ns_w3b' as NamespaceId;
const SLOT_ID = 'response' as SlotId;

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="w3b-loc-probe">{`${loc.pathname}${loc.search}`}</div>;
}

function makePublicItem(itemId: string, kind: string, publicPayload: Record<string, unknown>): PublicItem {
  return {
    schemaVersion: 1, namespaceId: NS_ID, itemId: itemId as ItemIdBrand,
    version: '1.0.0' as SemVerBrand, kind, visibility: 'public',
    createdAt: '2026-12-13T00:00:00.000Z', publicPayload,
  };
}

function makeNodeSpec(nodeId: string, itemId: string): SpecNode {
  return {
    nodeId: nodeId as NodeId, materialRefs: [],
    slots: [{
      slotId: SLOT_ID, acceptKinds: ['scalar', 'explicit_blank'],
      itemRef: { itemId: itemId as ItemIdBrand, version: '1.0.0' as SemVerBrand },
    }],
  };
}

function makeDelivery(
  factId: string, payload: DeliveryFact['entries'][number]['payload'], nodeId: string, runId: RunId = RUN_ID,
): DeliveryFact {
  return {
    envelopeVersion: 1, payloadVersion: 1, kind: 'delivery',
    factId: factId as DeliveryFact['factId'], runId, runSeq: 1, nodeId: nodeId as NodeId,
    attemptId: 'att_w3b' as DeliveryFact['attemptId'],
    operationId: `op_${factId}` as DeliveryFact['operationId'],
    payloadHash: `sha256:${'b'.repeat(64)}` as DeliveryFact['payloadHash'],
    actorOpaqueId: 'actor_w3b' as DeliveryFact['actorOpaqueId'],
    actorKind: 'human', isPostReveal: false, recordedAt: '2026-12-13T01:00:00.000Z',
    entries: [{ slotId: SLOT_ID, payload }],
  };
}

function makeSettledNodeView(
  nodeId: string, deliveries: readonly DeliveryFact[], feedback?: ProjectedNodeView['feedback'],
): ProjectedNodeView {
  return {
    nodeId: nodeId as NodeId, active: false, unlocked: true, completed: true, hasPendingEval: false,
    attemptCount: 1, canStartNewAttempt: false, allowedCommands: [],
    attempts: [{
      sequence: 1, attemptId: 'att_w3b' as DeliveryFact['attemptId'], deliveries,
    }],
    ...(feedback ? { feedback } : {}),
  };
}

function buildResultBootstrap(opts: { readonly principalId: string; readonly released: boolean }) {
  const q1Node = makeSettledNodeView(
    'n_q1', [makeDelivery('d_q1', { kind: 'scalar', value: 'A' }, 'n_q1')],
    opts.released ? { verdictFields: { outcome: 'correct' }, assets: { answer: 'A', solution: '第一题详解' }, unitVerdicts: [] } : undefined,
  );
  const q2Node = makeSettledNodeView(
    'n_q2', [makeDelivery('d_q2', { kind: 'scalar', value: 'B' }, 'n_q2')],
    opts.released ? { verdictFields: { outcome: 'incorrect' }, assets: { answer: 'C', solution: '第二题详解' }, unitVerdicts: [] } : undefined,
  );
  const initialView: ProjectedView = {
    runId: RUN_ID, runCompleted: true, deadlinePassed: opts.released,
    ...(opts.released ? {} : { effectiveDeadline: '2026-12-30T00:00:00.000Z' }),
    policyRevision: opts.released ? 2 : 1, deadlineRevision: 1,
    projectionVersion: {
      restoreIncarnation: 1, runSeq: 2, policyRevision: opts.released ? 2 : 1, deadlineRevision: 1, authContextEpoch: 1,
    },
    ...(opts.released ? {
      summary: {
        summaryBasis: 'objective_only', numerator: 1, denominator: 2,
        breakdown: {
          objectiveCorrect: 1, selfAuthoredPassed: 0, pendingEval: 0,
          postRevealOnly: 0, explicitBlank: 0, unanswered: 0,
        },
      },
    } : {}),
    nodes: { ['n_q1' as NodeId]: q1Node, ['n_q2' as NodeId]: q2Node },
  };
  return {
    runId: RUN_ID, namespaceId: NS_ID, principalId: opts.principalId as PrincipalId,
    publicItems: [
      makePublicItem('item_q1', 'ownclass.question.choice', {
        id: 'q-src-1', type: 'choice', stemMd: '第一题题干', options: ['甲', '乙', '丙'], hintCount: 0,
      }),
      makePublicItem('item_q2', 'ownclass.question.choice', {
        id: 'q-src-2', type: 'choice', stemMd: '第二题错题题干', options: ['一', '二', '三'], hintCount: 0,
      }),
    ],
    spec: { specId: 'spec_w3b', version: '1.0.0', nodes: [makeNodeSpec('n_q1', 'item_q1'), makeNodeSpec('n_q2', 'item_q2')] },
    initialView,
  };
}

interface CanvasTrace {
  readonly filledTexts: string[];
  readonly filledRectColors: string[];
  readonly strokePaths: { readonly strokeStyle: string; readonly alpha: number; readonly pointCount: number }[];
  readonly canvasHeights: number[];
}

function installRecordingCanvas2dMock(): CanvasTrace {
  const filledTexts: string[] = [];
  const filledRectColors: string[] = [];
  const strokePaths: { strokeStyle: string; alpha: number; pointCount: number }[] = [];
  const canvasHeights: number[] = [];

  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, contextId: string) {
    if (contextId !== '2d') return null;
    let fillStyle = '#000000';
    let strokeStyle = '#000000';
    let globalAlpha = 1;
    let currentPts = 0;
    const mockCtx = {
      font: '15px sans-serif', lineWidth: 1, lineCap: 'round', lineJoin: 'round',
      get fillStyle() { return fillStyle; }, set fillStyle(val: string) { fillStyle = String(val); },
      get strokeStyle() { return strokeStyle; }, set strokeStyle(val: string) { strokeStyle = String(val); },
      get globalAlpha() { return globalAlpha; }, set globalAlpha(val: number) { globalAlpha = val; },
      scale: vi.fn(), save: vi.fn(),
      restore: vi.fn(() => { globalAlpha = 1; }),
      beginPath: vi.fn(() => { currentPts = 0; }),
      rect: vi.fn(), clip: vi.fn(),
      moveTo: vi.fn(() => { currentPts += 1; }),
      lineTo: vi.fn(() => { currentPts += 1; }),
      stroke: vi.fn(() => { if (currentPts > 0) strokePaths.push({ strokeStyle, alpha: globalAlpha, pointCount: currentPts }); }),
      fillRect: vi.fn(() => { filledRectColors.push(fillStyle); }),
      strokeRect: vi.fn(), clearRect: vi.fn(),
      fillText: vi.fn((txt: string) => { filledTexts.push(String(txt)); }),
      measureText: (txt: string) => ({
        width: Array.from(String(txt)).reduce((w, c) => w + (c.charCodeAt(0) > 255 ? 15 : 8.5), 0),
      }),
    };
    return mockCtx as unknown as CanvasRenderingContext2D;
  } as unknown as typeof HTMLCanvasElement.prototype.getContext);

  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, cb: BlobCallback) {
    canvasHeights.push(this.height);
    cb(new Blob([`png-page-${canvasHeights.length}-h${this.height}`], { type: 'image/png' }));
  });

  return { filledTexts, filledRectColors, strokePaths, canvasHeights };
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  clearResultReviewLocationMemory();
  resetInkDraftVaultForTest();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.sessionStorage.clear();
  clearResultReviewLocationMemory();
  resetInkDraftVaultForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Wave 3B — B-M6 Result Review Location Persistence, URL Sync & Return-From-Notebook Auto-Locate', () => {
  function stubRunPageFetch(principalId: string, released: boolean) {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
      if (String(input).includes(`/api/kernel/runs/${RUN_ID}/bootstrap`)) {
        return Response.json({ ok: true, value: buildResultBootstrap({ principalId, released }) });
      }
      return new Response(JSON.stringify({ ok: false, error: 'NOT_FOUND' }), { status: 404 });
    }));
  }

  it('syncs reviewScope & reviewQuestion to URL (replace) and account+run sessionStorage, isolating accounts and carrying returnTo in 题目笔记本', async () => {
    stubRunPageFetch('stu_alpha', true);
    const { unmount } = render(
      <MemoryRouter initialEntries={[`/s/attempts/${ATTEMPT_ID}`]}>
        <LocationProbe />
        <KernelRunPage portal="student" runIdOverride={RUN_ID} readOnly reviewAttemptId={ATTEMPT_ID} />
      </MemoryRouter>,
    );

    await screen.findByText('第二题错题题干');
    const filterGroup = screen.getByRole('group', { name: '交卷结果筛选' });
    fireEvent.click(within(filterGroup).getByRole('button', { name: /错题/ }));

    await waitFor(() => {
      expect(screen.getByTestId('w3b-loc-probe').textContent).toContain('reviewScope=wrong');
    });
    expect(screen.queryByText('第一题题干')).toBeNull();
    expect(screen.getByText('第二题错题题干')).toBeInTheDocument();

    const nbLink = screen.getByRole('link', { name: '题目笔记本' });
    const href = nbLink.getAttribute('href') ?? '';
    expect(href).toContain(`/s/notebook/${encodeURIComponent('q-src-2')}?returnTo=`);
    const returnToDecoded = decodeURIComponent(href.split('returnTo=')[1] ?? '');
    expect(returnToDecoded).toContain('reviewScope=wrong');
    expect(returnToDecoded).toContain('reviewQuestion=q-src-2');

    fireEvent.click(screen.getByText('第二题错题题干'));
    const alphaKey = buildResultReviewStorageKey({
      runId: RUN_ID, attemptId: ATTEMPT_ID, accountId: 'stu_alpha', namespaceId: NS_ID,
    });
    expect(loadResultReviewLocation(alphaKey)).toMatchObject({ reviewScope: 'wrong', reviewQuestion: 'q-src-2' });
    unmount();

    // Another account opening the same run MUST NOT inherit stu_alpha's reviewScope / reviewQuestion
    stubRunPageFetch('stu_beta', true);
    render(
      <MemoryRouter initialEntries={[`/s/attempts/${ATTEMPT_ID}`]}>
        <LocationProbe />
        <KernelRunPage portal="student" runIdOverride={RUN_ID} readOnly reviewAttemptId={ATTEMPT_ID} />
      </MemoryRouter>,
    );
    await screen.findByText('第一题题干');
    expect(screen.getByText('第二题错题题干')).toBeInTheDocument();
    expect(screen.getByTestId('w3b-loc-probe').textContent).toBe(`/s/attempts/${ATTEMPT_ID}`);
  });

  it('sanitizes forbidden pre-release filters (wrong / pending / corrected) from URL and sessionStorage when !breakdownReleased', async () => {
    const preKey = buildResultReviewStorageKey({
      runId: RUN_ID, attemptId: ATTEMPT_ID, accountId: 'stu_pre', namespaceId: NS_ID,
    });
    writeResultReviewLocation(preKey, { reviewScope: 'wrong', reviewQuestion: 'q-src-2' });
    stubRunPageFetch('stu_pre', false);

    render(
      <MemoryRouter initialEntries={[`/s/attempts/${ATTEMPT_ID}?reviewScope=wrong&reviewQuestion=q-src-2`]}>
        <LocationProbe />
        <KernelRunPage portal="student" runIdOverride={RUN_ID} readOnly reviewAttemptId={ATTEMPT_ID} />
      </MemoryRouter>,
    );

    await screen.findByText('第一题题干');
    await waitFor(() => {
      const locText = screen.getByTestId('w3b-loc-probe').textContent ?? '';
      expect(locText).toContain('reviewScope=all');
      expect(locText).not.toContain('reviewScope=wrong');
    });
    expect(loadResultReviewLocation(preKey)?.reviewScope).toBe('all');
    const filterGroup = screen.getByRole('group', { name: '交卷结果筛选' });
    expect(within(filterGroup).queryByRole('button', { name: /错题/ })).toBeNull();
  });

  it('auto-locates and smoothly scrolls to target [data-question-id] on return from notebook, widens excluding filter, and cancels on manual wheel scroll', async () => {
    stubRunPageFetch('stu_return', true);
    const scrollCalls: { id: string; opts: unknown }[] = [];
    if (typeof Element.prototype.scrollIntoView !== 'function') {
      Element.prototype.scrollIntoView = () => {};
    }
    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (
      this: Element,
      arg?: boolean | ScrollIntoViewOptions,
    ) {
      scrollCalls.push({ id: this.getAttribute('data-question-id') ?? this.id, opts: arg });
    });

    try {
      // Case 1: URL asks for reviewScope=wrong & reviewQuestion=q-src-1 (q1 is correct -> auto-widens to all and scrolls smoothly!)
      const { unmount } = render(
        <MemoryRouter initialEntries={[`/s/attempts/${ATTEMPT_ID}?reviewScope=wrong&reviewQuestion=q-src-1`]}>
          <LocationProbe />
          <KernelRunPage portal="student" runIdOverride={RUN_ID} readOnly reviewAttemptId={ATTEMPT_ID} />
        </MemoryRouter>,
      );

      await waitFor(() => {
        expect(scrollCalls.some((c) => c.id === 'n_q1')).toBe(true);
      });
      expect(scrollCalls.find((c) => c.id === 'n_q1')?.opts).toMatchObject({ behavior: 'smooth', block: 'center' });
      expect(screen.getByTestId('w3b-loc-probe').textContent).toContain('reviewScope=all');
      unmount();

      // Case 2: User initiates manual wheel scroll right as workspace mounts (before auto-locate timer fires) -> auto-scroll is cancelled!
      scrollCalls.length = 0;
      stubRunPageFetch('stu_wheel', true);
      render(
        <MemoryRouter initialEntries={[`/s/attempts/${ATTEMPT_ID}?reviewScope=wrong&reviewQuestion=q-src-2`]}>
          <KernelRunPage portal="student" runIdOverride={RUN_ID} readOnly reviewAttemptId={ATTEMPT_ID} />
        </MemoryRouter>,
      );

      await waitFor(() => {
        expect(document.querySelector('[data-slot="kernel-attempt-workspace"]')).not.toBeNull();
      });
      window.dispatchEvent(new Event('wheel'));
      await new Promise((r) => setTimeout(r, 90));
      expect(scrollCalls).toHaveLength(0);
    } finally {
      scrollSpy.mockRestore();
    }
  });
});

describe('Wave 3B — B-D5 / C-M5 / A-M3 Non-Truncating Multi-Page Review Card PNG Export, Math, Scoped Ink & Clipboard Copy', () => {
  it('renders >15-line stems and >15-line correction notes without truncation, formats LaTeX math legibly, composites account-scoped ink on #F1EFE9, and rejects cross-account strokes', async () => {
    const trace = installRecordingCanvas2dMock();

    expect(formatMathMarkdownForReviewCard('已知 $\\frac{1}{2} + \\sqrt{3} + \\sqrt[3]{x} \\le \\alpha + \\omega + x^2 + a_1 \\neq 0$')).toBe(
      '已知 (1)/(2) + √(3) + ³√(x) ≤ α + ω + x² + a₁ ≠ 0',
    );
    expect(stripMarkdownForReviewCard('求 $x^2+1$ 在 [[3]] 处的值')).toBe('求 x^2+1 在 ____ 处的值');

    const longStem = Array.from({ length: 20 }, (_, i) => `题干第${i + 1}行：化简 $\\frac{${i + 1}}{2} + \\sqrt{3} \\le x^2$`).join('\n');
    const longNote = Array.from({ length: 18 }, (_, i) => `错因反思第${i + 1}行：忽略了判别式 Δ ≥ 0 的边界条件`).join('\n');

    const myScope = JSON.stringify([NS_ID, 'stu_owner', 1, RUN_ID, 1]);
    const otherScope = JSON.stringify([NS_ID, 'stu_other', 1, RUN_ID, 1]);

    await inkDraftVault.write(
      `ownclass:formal-answer:v1:${JSON.stringify([myScope, 'ink', 'n_q2:response'])}`,
      JSON.stringify({
        engine: 'ink-kit', logicalWidth: 1000,
        strokes: [{ tool: 'pen', color: '#112233', weight: 3, points: [{ x: 20, y: 30 }, { x: 140, y: 90 }] }],
      }),
    );
    await inkDraftVault.write(
      `ownclass:question-ink:v1:${JSON.stringify([myScope, RUN_ID, 'n_q2'])}`,
      JSON.stringify({
        confirmed: {
          kind: 'native', revision: 1, anchor: 'question-annotation-target-n_q2',
          strokes: [{
            strokeId: 'ann_owner_1', tool: 'highlighter', color: '#eab308', width: 14,
            points: [{ x: 10, y: 10, pressure: 0.5, timestampMs: 1 }, { x: 120, y: 10, pressure: 0.5, timestampMs: 2 }],
          }],
        },
        syncStatus: 'synced',
      }),
    );
    await inkDraftVault.write(
      scratchDraftKey(myScope, 'n_q2'),
      JSON.stringify({
        revision: 1,
        document: {
          version: 1, paperHeightLogical: 400, background: 'grid',
          ink: {
            width: 1000,
            strokes: [{ tool: 'pen', color: '#224466', weight: 2.5, points: [{ x: 15, y: 25, p: 0.5, t: 1 }, { x: 80, y: 60, p: 0.5, t: 2 }] }],
          },
        },
      }),
    );

    // Attacker/other student's strokes for the SAME runId + nodeId
    await inkDraftVault.write(
      `ownclass:formal-answer:v1:${JSON.stringify([otherScope, 'ink', 'n_q2:response'])}`,
      JSON.stringify({
        engine: 'ink-kit', logicalWidth: 1000,
        strokes: [{ tool: 'pen', color: '#ff00ff', weight: 5, points: [{ x: 1, y: 1 }, { x: 99, y: 99 }] }],
      }),
    );
    await inkDraftVault.write(
      `ownclass:correction-pad:v1:${JSON.stringify([NS_ID, 'stu_other', RUN_ID, 'n_q2'])}`,
      JSON.stringify({
        envelopeVersion: 1, revision: 1, dirty: false,
        document: {
          version: 1, paperHeightLogical: 400, background: 'grid',
          ink: {
            width: 1000,
            strokes: [{ tool: 'pen', color: '#00ffff', weight: 4, points: [{ x: 5, y: 5, p: 0.5, t: 1 }, { x: 50, y: 50, p: 0.5, t: 2 }] }],
          },
        },
      }),
    );

    const res = await renderQuestionReviewCardPagesWithPlan({
      questionNo: 2, typeLabel: '单选', stemMd: longStem,
      structuredOptions: ['A. $\\frac{1}{2}$', 'B. $\\sqrt{3}$'],
      studentAnswerText: 'A', answersReleased: true, outcomeLabel: '需要订正',
      referenceAnswerText: 'B（$\\sqrt{3}$）', solutionText: '由 $\\frac{1}{2} < \\sqrt{3}$ 得选 B。',
      correctionNoteText: longNote, localScope: myScope, runId: RUN_ID, nodeId: 'n_q2', slotIds: ['response'],
    });

    expect(res.blobs.length).toBeGreaterThanOrEqual(1);
    const allRenderedText = trace.filledTexts.join('\n');
    expect(allRenderedText).toContain('题干第1行');
    expect(allRenderedText).toContain('题干第20行');
    expect(allRenderedText).toContain('(20)/(2) + √(3) ≤ x²');
    expect(allRenderedText).not.toContain('frac');
    expect(allRenderedText).toContain('错因反思第1行');
    expect(allRenderedText).toContain('错因反思第18行');
    expect(allRenderedText).not.toContain('…');

    expect(trace.filledRectColors.map((c) => c.toUpperCase())).toContain(REVIEW_PAPER_SURFACE_HEX);
    const renderedStrokeColors = trace.strokePaths.map((s) => s.strokeStyle.toLowerCase());
    expect(renderedStrokeColors).toContain('#112233');
    expect(renderedStrokeColors).toContain('#eab308');
    expect(renderedStrokeColors).toContain('#224466');
    expect(renderedStrokeColors).not.toContain('#ff00ff');
    expect(renderedStrokeColors).not.toContain('#00ffff');
  });

  it('slices cards taller than 4096px into multiple PNG pages (each <= 4096px) and strictly omits unreleased reference answers/solutions/outcomes', async () => {
    const trace = installRecordingCanvas2dMock();
    const hugeStem = Array.from({ length: 190 }, (_, i) => `超长题干第${i + 1}行：二次函数综合压轴推导过程`).join('\n');

    const unreleasedRes = await renderQuestionReviewCardPagesWithPlan({
      questionNo: 5, typeLabel: '解答', stemMd: hugeStem, studentAnswerText: '本人提交步骤',
      answersReleased: false, outcomeLabel: '绝不可泄露的判分结果',
      referenceAnswerText: '绝不可泄露的参考答案 SECRET_REF_999',
      solutionText: '绝不可泄露的详解 SECRET_SOL_999',
      teacherCommentText: '绝不可泄露的评语 SECRET_CMT_999',
      pixelRatio: 1,
    });

    expect(unreleasedRes.blobs.length).toBeGreaterThanOrEqual(2);
    for (const h of trace.canvasHeights) {
      expect(h).toBeGreaterThan(0);
      expect(h).toBeLessThanOrEqual(REVIEW_CARD_MAX_CANVAS_HEIGHT_PX);
    }

    const allText = trace.filledTexts.join('\n');
    expect(allText).toContain('超长题干第1行');
    expect(allText).toContain('超长题干第190行');
    expect(allText).toContain('第 1 /');
    expect(allText).not.toContain('绝不可泄露的判分结果');
    expect(allText).not.toContain('SECRET_REF_999');
    expect(allText).not.toContain('SECRET_SOL_999');
    expect(allText).not.toContain('SECRET_CMT_999');
  });

  it('copies review card PNG via ClipboardItem on clicking「复制复盘图」and degrades gracefully when ClipboardItem is unavailable', async () => {
    installRecordingCanvas2dMock();
    const clipboardWriteSpy = vi.fn<(_items: ClipboardItem[]) => Promise<void>>(async () => {});
    class MockClipboardItem {
      readonly items: Record<string, Blob>;
      constructor(items: Record<string, Blob>) { this.items = items; }
    }
    vi.stubGlobal('ClipboardItem', MockClipboardItem);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write: clipboardWriteSpy } });

    const item = makePublicItem('item_clip', 'ownclass.question.choice', {
      id: 'q-clip-1', type: 'choice', stemMd: '求 $\\frac{1}{2}$ 的倒数', options: ['1', '2'], hintCount: 0,
    });
    const nodeSpec = makeNodeSpec('n_clip', 'item_clip');
    const nodeView = makeSettledNodeView(
      'n_clip', [makeDelivery('d_clip', { kind: 'scalar', value: 'A' }, 'n_clip')],
      { verdictFields: { outcome: 'incorrect' }, assets: { answer: 'B', solution: '倒数为 2' }, unitVerdicts: [] },
    );

    render(
      <MemoryRouter initialEntries={['/s/attempts/att_clip']}>
        <ResultReviewLocationContext.Provider
          value={{
            reviewScope: 'wrong', reviewQuestion: 'q-clip-1', breakdownReleased: true,
            setReviewScope: () => {}, setReviewQuestion: () => {},
          }}
        >
          <KernelReviewWorkspaceContext.Provider
            value={{
              runId: RUN_ID, reviewAttemptId: ATTEMPT_ID, baseUrl: '', readOnly: true, answersReleased: true,
              questionNoByNodeId: new Map([['n_clip', 1]]), reviewFactByNodeId: new Map(), rubricByNodeId: new Map(),
              onCorrectionSaved: () => {}, onRubricUpdated: () => {},
            }}
          >
            <KernelNodeFeedbackSection
              nodeSpec={nodeSpec} nodeView={nodeView} primarySlot={nodeSpec.slots[0]!}
              primaryItem={item} publicItems={new Map([['item_clip@1.0.0', item]])}
              outcomeBadge={{ label: '需要订正', tone: 'danger' }}
            />
          </KernelReviewWorkspaceContext.Provider>
        </ResultReviewLocationContext.Provider>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: '复制复盘图' }));
    await waitFor(() => { expect(clipboardWriteSpy).toHaveBeenCalledTimes(1); });
    const writtenArg = clipboardWriteSpy.mock.calls[0]?.[0]?.[0] as unknown as MockClipboardItem;
    expect(writtenArg.items['image/png']).toBeInstanceOf(Blob);
    expect(await screen.findByText('复盘图已复制到剪贴板')).toBeInTheDocument();

    vi.stubGlobal('ClipboardItem', undefined);
    const degraded = await copyQuestionReviewCardPngToClipboard({
      questionNo: 1, typeLabel: '单选', stemMd: '题干', studentAnswerText: 'A',
    });
    expect(degraded).toEqual({ ok: false, pageCount: 0, reason: 'clipboard_unsupported' });
    fireEvent.click(screen.getByRole('button', { name: '复制复盘图' }));
    expect(await screen.findByText(/暂不支持直接复制图片/)).toBeInTheDocument();
  });
});

describe('Wave 3B — X-12 <QuestionDslContext.Provider> Across Stem, Material, Lecture & Feedback Surfaces', () => {
  it('provides live v4 QuestionDslContext on stem & material blocks (keeping spoilers closed), null on lecture blocks, and settled vs active context on feedback', () => {
    const registry = createReactBlockRegistry();
    const dslSnippet =
      ':::fold{title="公开提示框"}\n公开折叠正文\n:::\n\n::::steps\n:::step\n推导第一步\n:::\n:::step\n推导第二步\n:::\n::::\n\n:::solution\n题面内嵌详解剧透\n:::';

    const stemItem = makePublicItem('item_dsl_q', 'ownclass.question.solve', {
      id: 'q-dsl-1', type: 'solve', stemMd: dslSnippet, hintCount: 0,
    });
    const { unmount: unmountStem } = render(<>{registry.render({ item: stemItem, mode: 'interactive' })}</>);
    expect(screen.getByText('公开折叠正文')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '公开提示框' })).toBeDisabled();
    expect(screen.getByText('推导第二步')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /显示下一步/ })).toBeNull();
    expect(screen.queryByText('题面内嵌详解剧透')).toBeNull();
    expect(screen.getByRole('button', { name: '详解' })).toBeDisabled();
    unmountStem();

    const lectureItem = makePublicItem('item_dsl_lec', 'ownclass.lecture', {
      title: '互动讲义',
      markdown: ':::fold{title="讲义折叠"}\n讲义隐藏内容\n:::\n\n::::steps\n:::step\n讲义步一\n:::\n:::step\n讲义步二\n:::\n::::',
    });
    const { unmount: unmountLec } = render(<>{registry.render({ item: lectureItem, mode: 'interactive' })}</>);
    expect(screen.queryByText('讲义隐藏内容')).toBeNull();
    expect(screen.queryByText('讲义步二')).toBeNull();
    const nextStepBtn = screen.getByRole('button', { name: /显示下一步/ });
    expect(nextStepBtn).not.toBeDisabled();
    fireEvent.click(nextStepBtn);
    expect(screen.getByText('讲义步二')).toBeInTheDocument();
    unmountLec();

    const nodeSpec = makeNodeSpec('n_fb_dsl', 'item_dsl_q');
    const activeHintNodeView: ProjectedNodeView = {
      nodeId: 'n_fb_dsl' as NodeId, active: true, unlocked: true, completed: false, hasPendingEval: false,
      attemptCount: 0, canStartNewAttempt: true, allowedCommands: ['submit_delivery'], attempts: [],
      feedback: { assets: { hint_1: '::::steps\n:::step\n提示第一步\n:::\n:::step\n提示第二步\n:::\n::::' }, unitVerdicts: [] },
    };
    const { unmount: unmountActiveFb } = render(
      <MemoryRouter>
        <KernelNodeFeedbackSection
          nodeSpec={nodeSpec} nodeView={activeHintNodeView} primarySlot={nodeSpec.slots[0]!}
          primaryItem={stemItem} publicItems={new Map([['item_dsl_q@1.0.0', stemItem]])} outcomeBadge={null}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText('提示第一步')).toBeInTheDocument();
    expect(screen.queryByText('提示第二步')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /显示下一步/ }));
    expect(screen.getByText('提示第二步')).toBeInTheDocument();
    unmountActiveFb();

    const settledNodeView = makeSettledNodeView(
      'n_fb_dsl', [makeDelivery('d_fb_dsl', { kind: 'scalar', value: 'x=1' }, 'n_fb_dsl')],
      {
        verdictFields: { outcome: 'correct' },
        assets: {
          answer: 'x=1',
          solution: ':::fold{title="关键变形"}\n配方细节\n:::\n\n::::steps\n:::step\n解步一\n:::\n:::step\n解步二\n:::\n::::',
        },
        unitVerdicts: [],
      },
    );
    render(
      <MemoryRouter>
        <KernelNodeFeedbackSection
          nodeSpec={nodeSpec} nodeView={settledNodeView} primarySlot={nodeSpec.slots[0]!}
          primaryItem={stemItem} publicItems={new Map([['item_dsl_q@1.0.0', stemItem]])}
          outcomeBadge={{ label: '正确', tone: 'success' }}
        />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: /查看详解/ }));
    expect(screen.getByText('配方细节')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '关键变形' })).toBeDisabled();
    expect(screen.getByText('解步二')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /显示下一步/ })).toBeNull();

    cleanup();
    render(
      <QuestionDslContext.Provider value={2}>
        <RichMarkdown source={'::::steps\n:::step\n旧版一\n:::\n:::step\n旧版二\n:::\n::::'} />
      </QuestionDslContext.Provider>,
    );
    expect(screen.getByRole('button', { name: /显示下一步/ })).toBeDisabled();
    expect(screen.queryByText('旧版二')).toBeNull();
  });
});

describe('Wave 3B — C-D12 Deduplicate Embedded Choice Option Lists in displayStemMd', () => {
  it('strips duplicate trailing A./B./C. and - [ ] / - [x] option lists when structured options exist while keeping non-duplicate stem lists and code blocks intact', () => {
    const opts = ['$2x + 1$', '$2x - 1$', '$x^2$', '$x - 1$'];
    const withLettered = [
      '已知函数 $f(x) = 2x + 1$，则 $f(x)$ 的表达式为（ ）', '',
      'A. $2x + 1$', 'B. $2x - 1$', 'C. $x^2$', 'D. $x - 1$',
    ].join('\n');
    expect(stripDuplicateTrailingChoiceOptions(withLettered, opts)).toBe(
      '已知函数 $f(x) = 2x + 1$，则 $f(x)$ 的表达式为（ ）',
    );

    const withCheckboxes = [
      '下列哪个是奇函数？', '- [ ] $2x + 1$', '- [x] $2x - 1$', '- [ ] $x^2$', '- [ ] $x - 1$',
    ].join('\n');
    expect(stripDuplicateTrailingChoiceOptions(withCheckboxes, opts)).toBe('下列哪个是奇函数？');

    const nonDuplicateList = ['阅读以下两条线索：', 'A. 图像经过原点', 'B. 在区间上单调递增'].join('\n');
    expect(stripDuplicateTrailingChoiceOptions(nonDuplicateList, opts)).toBe(nonDuplicateList);

    const fencedCodeTrailing = [
      '观察下方伪代码输出：', '```text', 'A. $2x + 1$', 'B. $2x - 1$', 'C. $x^2$', 'D. $x - 1$', '```',
    ].join('\n');
    expect(stripDuplicateTrailingChoiceOptions(fencedCodeTrailing, opts)).toBe(fencedCodeTrailing);

    const registry = createReactBlockRegistry();
    const choiceItem = makePublicItem('item_dedup_choice', 'ownclass.question.choice', {
      id: 'q-dedup-1', type: 'choice', stemMd: withCheckboxes,
      options: ['2x + 1', '2x - 1', 'x^2', 'x - 1'], hintCount: 0,
    });
    const { container } = render(<>{registry.render({ item: choiceItem, mode: 'interactive' })}</>);
    const stemWrapper = container.querySelector('[data-question-ink-anchor]');
    expect(stemWrapper?.textContent).toContain('下列哪个是奇函数？');
    expect(stemWrapper?.textContent).not.toContain('2x - 1');
    expect(within(container).queryByRole('checkbox')).toBeNull();
  });
});
