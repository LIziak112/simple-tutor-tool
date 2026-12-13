// @vitest-environment jsdom
import type {
  DeliveryFact, NamespaceId, NodeId, PrincipalId, ProjectedNodeView, ProjectedView, RunId, SlotId,
} from '@learning-kernel/core';
import {
  OwnClassKernelClient, type PublicRunSpec, parseQuestionSlotMeta, type RunBootstrapData,
} from '@ownclass/web-sdk';
import { equivalent, grade } from '@tutor/grading';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RichMarkdown } from '@/features/markdown/RichMarkdown';
import { runIdToUuid } from '@/lib/uuid';
import { KernelAttemptWorkspace } from '../KernelAttemptWorkspace.js';
import { KernelReviewWorkspaceContext } from '../KernelCorrectionWorkspace.js';
import { KernelFinalAnswerInput } from '../KernelFinalAnswerInput.js';
import {
  formatOrderingReferenceMarkdown, KernelNodeFeedbackSection, KernelOrderingSelfReviewSection,
} from '../KernelNodeFeedbackSection.js';
import { parseFillDraftValues as cardParseFillDraftValues } from '../KernelQuestionNodeCard.js';
import {
  buildStructuredFillComparison, classifySettledNodeOutcome, extractScalarDraftsFromView,
  extractStructuredFillBlanks, formatFeedbackAssetMarkdown, mathifyAnswerText,
  parseFillDraftValues, REFERENCE_ANSWER_DISCLAIMER, resolveSettledOutcomeBadge, unwrapLegacyAnswerValue,
} from '../kernel-attempt-formatters.js';
import { summarizePlainPreview } from '../MatchingSlotInput.js';
import { OrderingSlotInput } from '../OrderingSlotInput.js';
import {
  createReactSlotInputRegistry, type OwnClassSlotInputContext, readMatchingInput,
} from '../slot-input-renderers.js';

type SpecNode = PublicRunSpec['nodes'][number];
type PublicItem = RunBootstrapData['publicItems'][number];
type ItemIdBrand = PublicItem['itemId'];
type SemVerBrand = PublicItem['version'];

const RUN_ID = 'run_w1b' as RunId;
const NS_ID = 'ns_w1b' as NamespaceId;
const LEARNER = 'stu_1' as PrincipalId;
const SLOT_ID = 'response' as SlotId;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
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
    nodeId: nodeId as NodeId,
    materialRefs: [],
    slots: [{
      slotId: SLOT_ID, acceptKinds: ['scalar', 'explicit_blank'],
      itemRef: { itemId: itemId as ItemIdBrand, version: '1.0.0' as SemVerBrand },
    }],
  };
}

function makeDelivery(
  factId: string, payload: DeliveryFact['entries'][number]['payload'],
  nodeId = 'n1', runId: RunId = RUN_ID,
): DeliveryFact {
  return {
    envelopeVersion: 1, payloadVersion: 1, kind: 'delivery',
    factId: factId as DeliveryFact['factId'], runId, runSeq: 1,
    nodeId: nodeId as NodeId, attemptId: 'att_w1b' as DeliveryFact['attemptId'],
    operationId: `op_${factId}` as DeliveryFact['operationId'],
    payloadHash: `sha256:${'a'.repeat(64)}` as DeliveryFact['payloadHash'],
    actorOpaqueId: 'actor_w1b' as DeliveryFact['actorOpaqueId'],
    actorKind: 'human', isPostReveal: false, recordedAt: '2026-12-13T01:00:00.000Z',
    entries: [{ slotId: SLOT_ID, payload }],
  };
}

function makeSettledNodeView(
  nodeId: string, deliveries: readonly DeliveryFact[],
  feedback?: ProjectedNodeView['feedback'],
  allowedCommands: ProjectedNodeView['allowedCommands'] = [],
): ProjectedNodeView {
  return {
    nodeId: nodeId as NodeId, active: false, unlocked: true, completed: true,
    hasPendingEval: false, attemptCount: deliveries.length > 0 ? 1 : 0,
    canStartNewAttempt: false, allowedCommands,
    attempts: deliveries.length > 0
      ? [{ attemptId: 'att_w1b' as DeliveryFact['attemptId'], sequence: 1, deliveries }]
      : [],
    ...(feedback !== undefined ? { feedback } : {}),
  };
}

describe('Wave 1B — Formatters, Feedback Section & Slot Input Parity', () => {
  it('[C-D2] preserves Chinese commas and semicolons inside multi-blank fill answers and renders numbered per-blank feedback rows', () => {
    const rawStudent = { kind: 'fill', values: ['x = 1，y = 2', 'k = -\\frac{3}{2}；b = 4'] };
    const serialized = unwrapLegacyAnswerValue(rawStudent);
    expect(JSON.parse(serialized)).toEqual(rawStudent);
    expect(extractStructuredFillBlanks(serialized)).toEqual(['x = 1，y = 2', 'k = -\\frac{3}{2}；b = 4']);
    expect(parseFillDraftValues(serialized, 2)).toEqual(['x = 1，y = 2', 'k = -\\frac{3}{2}；b = 4']);

    const nodeView = makeSettledNodeView(
      'n_fill',
      [makeDelivery('d_fill', { kind: 'scalar', value: serialized }, 'n_fill')],
      {
        verdictFields: { outcome: 'partial' },
        assets: { answer: { kind: 'fill', blanks: [['x = 1，y = 2'], ['k = -\\frac{1}{2}；b = 4', '-0.5；4']] } },
        unitVerdicts: [],
      },
    );
    const view: ProjectedView = {
      runId: RUN_ID, runCompleted: true, deadlinePassed: false,
      policyRevision: 1, deadlineRevision: 0, nodes: { ['n_fill' as NodeId]: nodeView },
    };
    expect(parseFillDraftValues(extractScalarDraftsFromView(view)['n_fill:response'] ?? '', 2)).toEqual([
      'x = 1，y = 2', 'k = -\\frac{3}{2}；b = 4',
    ]);

    const comparison = buildStructuredFillComparison(serialized, nodeView.feedback?.assets?.['answer']);
    expect(comparison).toHaveLength(2);
    expect(comparison?.[0]?.label).toBe('第 1 空');
    expect(comparison?.[0]?.rawStudentValue).toBe('x = 1，y = 2');
    expect(comparison?.[1]?.label).toBe('第 2 空');

    const item = makePublicItem('item_fill', 'ownclass.question.fill', {
      id: 'q-fill-2', type: 'fill', stemMd: '第一空 [[]]，第二空 [[]]。',
    });
    const nodeSpec = makeNodeSpec('n_fill', 'item_fill');
    const { container } = render(
      <MemoryRouter initialEntries={['/s/attempts/att_1']}>
        <KernelNodeFeedbackSection
          nodeSpec={nodeSpec} nodeView={nodeView} primarySlot={nodeSpec.slots[0]!}
          primaryItem={item} publicItems={new Map([['item_fill@1.0.0', item]])} outcomeBadge={null}
        />
      </MemoryRouter>,
    );

    const blank1Row = container.querySelector('[data-blank-no="1"]') as HTMLElement;
    const blank2Row = container.querySelector('[data-blank-no="2"]') as HTMLElement;
    expect(blank1Row).not.toBeNull();
    expect(blank2Row).not.toBeNull();
    expect(within(blank1Row).getByText('第 1 空')).toBeInTheDocument();
    expect(blank1Row.textContent).toContain('x = 1，y = 2');
    expect(within(blank2Row).getByText('第 2 空')).toBeInTheDocument();
    expect(blank2Row.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(REFERENCE_ANSWER_DISCLAIMER)).toBeInTheDocument();
  });

  it('[C-D3] mathifyAnswerText idempotently wraps bare LaTeX while leaving existing $...$, backticks, currency $19.99, and prose untouched', () => {
    const bareCases: ReadonlyArray<readonly [string, string]> = [
      ['\\frac{1}{2}', '$\\frac{1}{2}$'],
      ['-\\frac{5}{4}', '$-\\frac{5}{4}$'],
      ['\\sqrt{3}', '$\\sqrt{3}$'],
      ['x^2 + y_1', '$x^2 + y_1$'],
      ['\\alpha', '$\\alpha$'],
      ['x \\le 3', '$x \\le 3$'],
    ];
    for (const [raw, expected] of bareCases) {
      const once = mathifyAnswerText(raw);
      expect(once).toBe(expected);
      expect(mathifyAnswerText(once)).toBe(expected);
    }

    for (const sample of [
      '$\\frac{1}{2}$', '$$\\int_0^1 x^2 dx$$', '$x$ 与 $y$',
      'Use `\\frac{1}{2}` and `x^2 + y_1` in code', '$19.99',
      'Price range is $19.99 to $49.99', 'Reading furnishes the mind',
      '-5/4', 'x>0 且 x≠2', 'user_id and max_value',
    ]) {
      expect(mathifyAnswerText(sample)).toBe(sample);
    }

    expect(mathifyAnswerText('Cost is $19.99 and slope is \\frac{1}{2}')).toBe(
      'Cost is $19.99 and slope is $\\frac{1}{2}$',
    );

    const solveItem = makePublicItem('item_solve', 'ownclass.question.solve', {
      id: 'q-solve-1', type: 'solve', stemMd: '解方程',
    });
    const nodeSpec = makeNodeSpec('n_solve', 'item_solve');
    const solveView = makeSettledNodeView(
      'n_solve',
      [makeDelivery('d_s', { kind: 'scalar', value: '\\frac{\\sqrt{3}}{2}' }, 'n_solve')],
      {
        verdictFields: { outcome: 'incorrect' },
        assets: { answer: { kind: 'final', answer: 'x^2 + y_1 = \\alpha' } },
        unitVerdicts: [],
      },
    );
    const { container } = render(
      <KernelNodeFeedbackSection
        nodeSpec={nodeSpec} nodeView={solveView} primarySlot={nodeSpec.slots[0]!}
        primaryItem={solveItem} publicItems={new Map([['item_solve@1.0.0', solveItem]])} outcomeBadge={null}
      />,
    );
    expect(container.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(2);
  });

  it('H8 [1B C-D3]: preserves valid "$10 \\text{ cm}$" / "$5 \\text{ 元}$" math and wraps bare "\\sqrt[3]{2}", "x^{\\frac{1}{2}}", and "\\frac{1}{\\sqrt{x^{2}+1}}" intact', () => {
    const existingCm = mathifyAnswerText('$10 \\text{ cm}$');
    const existingYuan = mathifyAnswerText('$5 \\text{ 元}$');
    const bareCubeRoot = mathifyAnswerText('答案为 \\sqrt[3]{2}');
    const bareFracExp = mathifyAnswerText('答案为 x^{\\frac{1}{2}}');
    const bareNestedSqrt = mathifyAnswerText('答案为 \\frac{1}{\\sqrt{x^{2}+1}}');
    const matchingOptionPreviewCm = summarizePlainPreview('$10 \\text{ cm}$');

    const { container } = render(
      <div>
        <div data-testid="cm"><RichMarkdown source={existingCm} /></div>
        <div data-testid="cuberoot"><RichMarkdown source={bareCubeRoot} /></div>
      </div>,
    );

    expect(existingCm).toBe('$10 \\text{ cm}$');
    expect(existingYuan).toBe('$5 \\text{ 元}$');
    expect(bareCubeRoot).toBe('答案为 $\\sqrt[3]{2}$');
    expect(bareFracExp).toBe('答案为 $x^{\\frac{1}{2}}$');
    expect(bareNestedSqrt).toBe('答案为 $\\frac{1}{\\sqrt{x^{2}+1}}$');
    expect(matchingOptionPreviewCm).toBe('10 cm');
    expect(container.querySelector('[data-testid="cm"] .katex')).not.toBeNull();
    expect(container.querySelector('[data-testid="cuberoot"] .katex')).not.toBeNull();
  });

  it('H9 [1B C-D2]: KernelQuestionNodeCard uses single-source parseFillDraftValues preserving Chinese "，" / "；" on JSON-array and legacy fill drafts', () => {
    expect(cardParseFillDraftValues('["(1，2)", "3"]', 2)).toEqual(['(1，2)', '3']);
    expect(cardParseFillDraftValues('(1，2)', 2)).toEqual(['(1，2)', '']);
  });

  it('[C-D5 & C-D6] preserves explicit teacher/self-review marks on blank deliveries and unwraps legacy response { body, title } payloads', () => {
    const blankAutoWrong = makeSettledNodeView(
      'n_auto',
      [makeDelivery('d_blk', { kind: 'explicit_blank' }, 'n_auto')],
      { verdictFields: { outcome: 'incorrect' }, unitVerdicts: [] },
    );
    expect(classifySettledNodeOutcome({ nodeView: blankAutoWrong, readOnly: true, answersReleased: true })).toBe('unanswered');
    expect(
      classifySettledNodeOutcome({
        nodeView: blankAutoWrong, readOnly: true, answersReleased: true,
        reviewEntry: { teacherMark: 'wrong', selfReview: null },
      }),
    ).toBe('wrong');

    const blankManualUnit = makeSettledNodeView(
      'n_manual',
      [makeDelivery('d_blk_m', { kind: 'explicit_blank' }, 'n_manual')],
      {
        verdictFields: { outcome: 'incorrect' },
        unitVerdicts: [{
          target: { scope: 'slot', deliveryId: 'd_blk_m' as DeliveryFact['factId'], slotId: SLOT_ID, unitId: 'auto_response' },
          status: 'resolved', outcome: 'incorrect', diagnosticTags: [], winningLane: 'manual', latestCasRevision: 1,
        }],
      },
    );
    expect(classifySettledNodeOutcome({ nodeView: blankManualUnit, readOnly: true, answersReleased: true })).toBe('wrong');

    const selfWrongInput = {
      nodeView: makeSettledNodeView(
        'n_self',
        [makeDelivery('d_self', { kind: 'explicit_blank' }, 'n_self')],
        { assets: { answer: '参考步骤' }, unitVerdicts: [] },
      ),
      readOnly: true, answersReleased: true, gradingPolicy: 'reference_self',
      reviewEntry: { teacherMark: null, selfReview: { verdict: 'wrong' as const } },
    };
    expect(classifySettledNodeOutcome(selfWrongInput)).toBe('wrong');
    expect(resolveSettledOutcomeBadge(selfWrongInput)?.label).toBe('自评需订正');
    expect(
      resolveSettledOutcomeBadge({
        ...selfWrongInput, reviewEntry: { teacherMark: null, selfReview: { verdict: 'correct' } },
      })?.label,
    ).toBe('自评正确');

    const legacyWithTitle = JSON.stringify({
      kind: 'response', title: '核心论点', body: '老旧小区改造需要兼顾民生与可持续性。',
    });
    expect(unwrapLegacyAnswerValue(legacyWithTitle)).toBe('核心论点\n\n老旧小区改造需要兼顾民生与可持续性。');
    expect(formatFeedbackAssetMarkdown({ kind: 'response', body: '仅正文内容' })).toBe('仅正文内容');
    expect(unwrapLegacyAnswerValue({ kind: 'response', body: '无标题论述' })).not.toContain('{');
  });

  it('H10 [Card Badge / 1B C-D5]: KernelQuestionNodeCard renders "需要订正" on teacher-marked empty answers and "自评需订正" on self-reviewed wrong answers', () => {
    const runId = 'run_c_d5' as RunId;
    const nodeEmptyMarkedWrong = 'node_empty_wrong' as NodeId;
    const nodeSelfWrong = 'node_self_wrong' as NodeId;
    const item1 = makePublicItem('item_1', 'ownclass.question.solve', {
      id: 'q_solve', type: 'solve', stemMd: '求函数极值。', gradingPolicy: 'manual_only',
    });
    const item2 = makePublicItem('item_2', 'ownclass.question.ordering', {
      id: 'q_order', type: 'ordering', stemMd: '排列步骤。', gradingPolicy: 'reference_self',
      orderingItems: [
        { id: 's1', text: '第一步', fixedPosition: null },
        { id: 's2', text: '第二步', fixedPosition: null },
      ],
    });
    const spec: PublicRunSpec = {
      specId: 'spec_c_d5' as PublicRunSpec['specId'], version: '1.0.0' as PublicRunSpec['version'],
      nodes: [makeNodeSpec(nodeEmptyMarkedWrong, 'item_1'), makeNodeSpec(nodeSelfWrong, 'item_2')],
    };
    const publicItems = new Map<string, PublicItem>([['item_1@1.0.0', item1], ['item_2@1.0.0', item2]]);
    const view: ProjectedView = {
      runId, runCompleted: true, deadlinePassed: false, policyRevision: 1, deadlineRevision: 0,
      summary: {
        summaryBasis: 'objective_only', numerator: 0, denominator: 2,
        breakdown: { objectiveCorrect: 0, selfAuthoredPassed: 0, pendingEval: 0, postRevealOnly: 0, explicitBlank: 1, unanswered: 0 },
      },
      nodes: {
        [nodeEmptyMarkedWrong]: makeSettledNodeView(
          nodeEmptyMarkedWrong,
          [makeDelivery('del_b1', { kind: 'explicit_blank' }, nodeEmptyMarkedWrong, runId)],
          { verdictFields: { outcome: 'incorrect', score: 0 }, assets: {} },
        ),
        [nodeSelfWrong]: makeSettledNodeView(
          nodeSelfWrong,
          [makeDelivery('del_s1', { kind: 'scalar', value: JSON.stringify({ kind: 'ordering', sequence: ['s2', 's1'] }) }, nodeSelfWrong, runId)],
          { verdictFields: { outcome: 'incorrect', score: 0 }, assets: { answer: JSON.stringify({ kind: 'ordering', sequence: ['s1', 's2'] }) } },
          ['record_verdict'],
        ),
      },
    };

    vi.stubGlobal('fetch', vi.fn(async () => jsonRes({ ok: true, data: { questions: [] } })));
    render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={runId} namespaceId={NS_ID} principalId={LEARNER}
          learnerOpaqueId={'op_10' as never} originErasureSeq={1}
          spec={spec} publicItems={publicItems} client={new OwnClassKernelClient({ baseUrl: '' })}
          initialView={view} readOnly
          releasedReviews={{
            [nodeEmptyMarkedWrong]: {
              teacherMark: 'wrong' as const, teacherComment: '未写过程，判 0 分',
              selfReviewAllowed: false, selfReview: null,
            },
            [nodeSelfWrong]: {
              teacherMark: null, teacherComment: null, selfReviewAllowed: true,
              selfReview: { verdict: 'wrong' as const, at: '2026-12-13T09:10:00.000Z', revision: 1 },
            },
          }}
          releasedOrderingReferences={{ [nodeSelfWrong]: { kind: 'ordering', sequence: ['s1', 's2'] } }}
        />
      </MemoryRouter>,
    );

    const card1Header = document.getElementById(`node-${nodeEmptyMarkedWrong}`)!.querySelector('[data-slot="question-header"]')!.textContent;
    const card2Header = document.getElementById(`node-${nodeSelfWrong}`)!.querySelector('[data-slot="question-header"]')!.textContent;
    expect(card1Header).toContain('需要订正');
    expect(card2Header).toContain('自评需订正');
  });

  it('H11 [1B C-M2/C-D7/C-D11]: KernelQuestionNodeCard forwards view deadline ("after_due"), wires "暂不判断" reset, and hides ordering 参考顺序 during anti-spoiler redo', () => {
    const runId = 'run_h11' as RunId;
    const nodeUnreleased = 'node_after_due' as NodeId;
    const nodeOrdering = 'node_ordering_redo' as NodeId;
    const item1 = makePublicItem('item_ad', 'ownclass.question.choice', {
      id: 'q_ad', type: 'choice', stemMd: '截止后公布题', options: ['A', 'B'],
    });
    const item2 = makePublicItem('item_ord', 'ownclass.question.ordering', {
      id: 'q_ord', type: 'ordering', stemMd: '排序题重做防剧透测试', gradingPolicy: 'reference_self',
      orderingItems: [
        { id: 'ord_a', text: '甲_SECRET_STEP_1', fixedPosition: null },
        { id: 'ord_b', text: '乙_SECRET_STEP_2', fixedPosition: null },
      ],
    });
    const spec: PublicRunSpec = {
      specId: 'spec_h11' as PublicRunSpec['specId'], version: '1.0.0' as PublicRunSpec['version'],
      nodes: [makeNodeSpec(nodeUnreleased, 'item_ad'), makeNodeSpec(nodeOrdering, 'item_ord')],
    };
    const publicItems = new Map<string, PublicItem>([['item_ad@1.0.0', item1], ['item_ord@1.0.0', item2]]);
    const view: ProjectedView = {
      runId, runCompleted: true, deadlinePassed: false, policyRevision: 1, deadlineRevision: 0, effectiveDeadline: '2026-12-20T18:00:00.000Z',
      nodes: {
        [nodeUnreleased]: makeSettledNodeView(
          nodeUnreleased,
          [makeDelivery('d_ad', { kind: 'scalar', value: 'A' }, nodeUnreleased, runId)],
        ),
        [nodeOrdering]: makeSettledNodeView(
          nodeOrdering,
          [makeDelivery('d_ord', { kind: 'scalar', value: JSON.stringify({ kind: 'ordering', sequence: ['ord_b', 'ord_a'] }) }, nodeOrdering, runId)],
          { verdictFields: { outcome: 'incorrect', score: 0 }, assets: { answer: JSON.stringify({ kind: 'ordering', sequence: ['ord_a', 'ord_b'] }) } },
          ['record_verdict'],
        ),
      },
    };

    vi.stubGlobal('fetch', vi.fn(async () => jsonRes({ ok: true, data: { questions: [] } })));
    render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={runId} namespaceId={NS_ID} principalId={LEARNER}
          learnerOpaqueId={'op_11' as never} originErasureSeq={1}
          spec={spec} publicItems={publicItems} client={new OwnClassKernelClient({ baseUrl: '' })}
          initialView={view} readOnly reviewAttemptId={runIdToUuid(runId)}
          releasedOrderingReferences={{ [nodeOrdering]: { kind: 'ordering', sequence: ['ord_a', 'ord_b'] } }}
          releasedReviews={{
            [nodeOrdering]: {
              teacherMark: null, teacherComment: null, selfReviewAllowed: true,
              selfReview: { verdict: 'wrong', at: '2026-12-13T09:10:00.000Z', revision: 1 },
            },
          }}
        />
      </MemoryRouter>,
    );

    const card1 = document.getElementById(`node-${nodeUnreleased}`)!;
    const noticeEl = card1.querySelector('[data-slot="feedback-release-notice"]');
    expect(noticeEl?.getAttribute('data-notice-kind')).toBe('after_due');

    const card2 = document.getElementById(`node-${nodeOrdering}`)!;
    const resetBtn = Array.from(card2.querySelectorAll('button')).find((b) => b.textContent?.includes('暂不判断'));
    expect(resetBtn).toBeDefined();
    fireEvent.click(resetBtn!);
    expect(resetBtn).toHaveAttribute('aria-pressed', 'true');
    expect(card2.querySelector('[data-slot="question-header"]')!.textContent).toContain('待自评');

    const redoBtn = Array.from(card2.querySelectorAll('button')).find((b) => b.textContent?.includes('原题重做订正'))!;
    fireEvent.click(redoBtn);
    const selfReviewSectionTextDuringRedo = card2.querySelector('section[aria-label="排序自评"]')?.textContent ?? '';
    expect(
      selfReviewSectionTextDuringRedo.includes('参考顺序') &&
        selfReviewSectionTextDuringRedo.includes('甲_SECRET_STEP_1'),
    ).toBe(false);
  });

  it('[C-M1, C-M2, C-D7, B-D8] renders live countResponseWords during answering, review word count, variantsMd, 3-state non-leaking notices, and notebook link', () => {
    const registry = createReactSlotInputRegistry();
    const respItem = makePublicItem('item_resp', 'ownclass.question.response', {
      id: 'q-resp-99', type: 'response', stemMd: '概括材料主要特点。', wordMin: 4, wordMax: 10,
    });
    const slotMeta = parseQuestionSlotMeta(respItem);

    function LiveResponseHarness() {
      const [val, setVal] = useState('');
      const ctx: OwnClassSlotInputContext = {
        nodeId: 'n_resp' as NodeId, slot: { slotId: SLOT_ID, acceptKinds: ['scalar'] },
        item: respItem, meta: slotMeta, value: val, disabled: false, onChange: setVal,
      };
      return <>{registry.render(ctx)}</>;
    }

    render(<LiveResponseHarness />);
    expect(screen.getByText('当前 0 字 · 建议 4–10 字')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('作答内容'), { target: { value: '老旧小区改造' } });
    expect(screen.getByText('当前 6 字 · 建议 4–10 字')).toBeInTheDocument();
    cleanup();

    const nodeSpec = makeNodeSpec('n_resp', 'item_resp');
    const unreleasedAfterDueView = makeSettledNodeView('n_resp', [
      makeDelivery('d_r1', { kind: 'scalar', value: '老旧小区改造' }, 'n_resp'),
    ]);
    render(
      <MemoryRouter initialEntries={['/s/attempts/att_99?layout=list']}>
        <KernelReviewWorkspaceContext.Provider
          value={{
            runId: RUN_ID, reviewAttemptId: '00000000-0000-4000-8000-000000000099',
            baseUrl: '', readOnly: true, answersReleased: false,
            questionNoByNodeId: new Map([['n_resp', 1]]),
            reviewFactByNodeId: new Map(), rubricByNodeId: new Map(),
            onCorrectionSaved: () => {}, onRubricUpdated: () => {},
          }}
        >
          <KernelNodeFeedbackSection
            nodeSpec={nodeSpec} nodeView={unreleasedAfterDueView} primarySlot={nodeSpec.slots[0]!}
            primaryItem={respItem} publicItems={new Map([['item_resp@1.0.0', respItem]])}
            outcomeBadge={null} effectiveDeadline="2026-12-20T00:00:00.000Z" deadlinePassed={false}
            reviewEntry={{
              teacherMark: null, teacherComment: '未公布前绝不能泄露的评语',
              selfReview: null, selfReviewAllowed: false,
            }}
          />
        </KernelReviewWorkspaceContext.Provider>
      </MemoryRouter>,
    );
    expect(screen.getByText(/截止后公布/)).toBeInTheDocument();
    expect(screen.queryByText(/未公布前绝不能泄露的评语/)).toBeNull();
    const nbLink1 = screen.getByRole('link', { name: '题目笔记本' });
    expect(nbLink1.getAttribute('href')).toBe(
      `/s/notebook/${encodeURIComponent('q-resp-99')}?returnTo=${encodeURIComponent('/s/attempts/att_99?layout=list')}`,
    );
    expect(nbLink1.className).toContain('min-h-11');
    cleanup();

    render(
      <MemoryRouter>
        <KernelNodeFeedbackSection
          nodeSpec={nodeSpec} nodeView={unreleasedAfterDueView} primarySlot={nodeSpec.slots[0]!}
          primaryItem={respItem} publicItems={new Map([['item_resp@1.0.0', respItem]])} outcomeBadge={null}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText(/受限暂不展示/)).toBeInTheDocument();
    cleanup();

    const manualOnlyItem = makePublicItem('item_manual', 'ownclass.question.response', {
      id: 'q-manual-1', type: 'response', stemMd: '开放探究题', gradingPolicy: 'manual_only',
    });
    const manualReleasedNoRef = makeSettledNodeView(
      'n_resp',
      [makeDelivery('d_r2', { kind: 'scalar', value: '老旧小区改造' }, 'n_resp')],
      { assets: {}, unitVerdicts: [] },
    );
    render(
      <MemoryRouter>
        <KernelNodeFeedbackSection
          nodeSpec={nodeSpec} nodeView={manualReleasedNoRef} primarySlot={nodeSpec.slots[0]!}
          primaryItem={manualOnlyItem} publicItems={new Map([['item_manual@1.0.0', manualOnlyItem]])} outcomeBadge={null}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText('本题暂无参考答案，等待老师批改')).toBeInTheDocument();
    expect(screen.getByText('共 6 字')).toBeInTheDocument();
    cleanup();

    const releasedWithVariants = makeSettledNodeView(
      'n_resp',
      [makeDelivery('d_r3', { kind: 'scalar', value: JSON.stringify({ kind: 'response', body: 'Reading furnishes the mind' }) }, 'n_resp')],
      {
        assets: {
          answer: {
            kind: 'response', referenceMd: '主参考表达：读书充实头脑。',
            variantsMd: ['备选表达一：阅读丰盈思想。', '备选表达二：以书养心。'],
          },
        },
        unitVerdicts: [],
      },
    );
    render(
      <MemoryRouter initialEntries={['/s/runs/run_w1b']}>
        <KernelNodeFeedbackSection
          nodeSpec={nodeSpec} nodeView={releasedWithVariants} primarySlot={nodeSpec.slots[0]!}
          primaryItem={respItem} publicItems={new Map([['item_resp@1.0.0', respItem]])} outcomeBadge={null}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText('共 4 字')).toBeInTheDocument();
    expect(screen.getByText('主参考表达：读书充实头脑。')).toBeInTheDocument();
    expect(screen.getByText('备选表达一：阅读丰盈思想。')).toBeInTheDocument();
    expect(screen.getByText('备选表达二：以书养心。')).toBeInTheDocument();
    expect(screen.getByText(REFERENCE_ANSWER_DISCLAIMER)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '题目笔记本' }).getAttribute('href')).toBe(
      '/s/notebook/q-resp-99?returnTo=%2Fs%2Fruns%2Frun_w1b',
    );
  });

  it('[C-M3 & C-D9] self-review controls set aria-pressed, surface inline submission errors, and annotate fixed ordering items with （已固定）', async () => {
    const orderingItems = [
      { id: 's1', text: '第一步准备', fixedPosition: 1 },
      { id: 's2', text: '第二步加热', fixedPosition: null },
      { id: 's3', text: '第三步记录', fixedPosition: 3 },
    ];
    const ordRef = { kind: 'ordering' as const, sequence: ['s1', 's2', 's3'] };
    expect(formatOrderingReferenceMarkdown(ordRef, orderingItems)).toBe(
      '第一步准备（已固定） → 第二步加热 → 第三步记录（已固定）',
    );

    const ordItem = makePublicItem('item_ord', 'ownclass.question.ordering', {
      id: 'q-ord-1', type: 'ordering', stemMd: '按实验顺序排列',
      orderingItems, sortableCount: 1, gradingPolicy: 'reference_self',
    });
    const ordNodeView = makeSettledNodeView(
      'n_ord',
      [makeDelivery('d_ord', { kind: 'scalar', value: JSON.stringify({ kind: 'ordering', sequence: ['s1', 's2', 's3'] }) }, 'n_ord')],
      undefined, ['record_verdict'],
    );
    const failingSave = vi.fn().mockRejectedValueOnce(new Error('网络连接中断，自评未保存'));
    render(
      <KernelOrderingSelfReviewSection
        nodeId={'n_ord' as NodeId} primarySlotId={SLOT_ID} primaryItem={ordItem}
        nodeView={ordNodeView} reference={ordRef}
        selfReview={{
          teacherMark: null, teacherComment: null, selfReviewAllowed: true,
          selfReview: { verdict: 'wrong', at: '2026-12-13T01:05:00.000Z', revision: 1 },
        }}
        pendingKeys={new Set()} onSaveOrderingReview={failingSave}
      />,
    );

    expect(screen.getByText('第一步准备（已固定） → 第二步加热 → 第三步记录（已固定）')).toBeInTheDocument();
    const btnCorrect = screen.getByRole('button', { name: '自评正确' });
    const btnWrong = screen.getByRole('button', { name: '自评错误' });
    expect(btnWrong).toHaveAttribute('aria-pressed', 'true');
    expect(btnCorrect).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(btnCorrect);
    expect(await screen.findByRole('alert')).toHaveTextContent('网络连接中断，自评未保存');
  });

  it('[C-D8] renders Chinese role="alert" notice on empty-slot matching questions and cleans <option> preview while keeping currency $ and full-width spaces', () => {
    expect(
      summarizePlainPreview('**加粗**与*斜体*及`code_1`，公式 $x + 1$，价格 $19.99 to $49.99，间隔　　保留'),
    ).toBe('加粗与斜体及code_1，公式 x + 1，价格 $19.99 to $49.99，间隔　　保留');

    const registry = createReactSlotInputRegistry();
    const emptyMatchItem = makePublicItem('item_m_empty', 'ownclass.question.matching', {
      id: 'q-match-empty', type: 'matching', stemMd: '配对题空槽异常',
      matchingOptions: { allowRepeat: false, options: [{ id: 'opt-a', text: '**选项A**' }] },
      materialRefs: [],
    });
    const publicItems = new Map([['item_m_empty@1.0.0', emptyMatchItem]]);
    const matching = readMatchingInput(emptyMatchItem, [], publicItems);
    expect(matching?.slots).toEqual([]);

    const ctx: OwnClassSlotInputContext = {
      nodeId: 'n_match_empty' as NodeId, slot: { slotId: SLOT_ID, acceptKinds: ['scalar'] },
      item: emptyMatchItem, meta: { ...parseQuestionSlotMeta(emptyMatchItem), matching },
      value: '', disabled: false, onChange: () => {},
    };
    render(<>{registry.render(ctx)}</>);
    expect(screen.getByRole('alert')).toHaveTextContent('当前配对题缺少可用的空位配置');
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('[C-D9] OrderingSlotInput places and moves movable items across fixed anchors and clears movable items without wiping fixed anchors', () => {
    const midFixedItem = makePublicItem('item_ord_mid', 'ownclass.question.ordering', {
      id: 'q-ord-mid', type: 'ordering', stemMd: '把步骤放到固定锚点前后', sortableCount: 2,
      orderingItems: [
        { id: 'm1', text: '可排项甲', fixedPosition: null },
        { id: 'f2', text: '固定锚点乙', fixedPosition: 2 },
        { id: 'm3', text: '可排项丙', fixedPosition: null },
      ],
    });
    const changes: string[] = [];
    function OrderingHarness() {
      const [val, setVal] = useState('');
      return (
        <OrderingSlotInput
          nodeId={'n_ord_mid' as NodeId} slot={{ slotId: SLOT_ID, acceptKinds: ['scalar'] }}
          item={midFixedItem} meta={parseQuestionSlotMeta(midFixedItem)} value={val} disabled={false}
          onChange={(next) => { changes.push(next); setVal(next); }}
        />
      );
    }

    render(<OrderingHarness />);
    const board = screen.getByRole('region', { name: '目标排序序列' });
    expect(within(board).getByText('固定锚点乙')).toBeInTheDocument();

    fireEvent.click(within(board).getByRole('button', { name: '选择第 3 位作为填入位置' }));
    fireEvent.click(screen.getByRole('button', { name: '选择候选项 1' }));
    expect(JSON.parse(changes.at(-1) ?? '{}')).toEqual({ kind: 'ordering', sequence: ['f2', 'm1'] });

    fireEvent.click(within(board).getByRole('button', { name: '上移第 3 项' }));
    expect(JSON.parse(changes.at(-1) ?? '{}')).toEqual({ kind: 'ordering', sequence: ['m1', 'f2'] });

    fireEvent.click(within(board).getByRole('button', { name: '清空已排项' }));
    expect(changes.at(-1)).toBe('');
    expect(within(board).getByText('固定锚点乙')).toBeInTheDocument();
    expect(within(board).getByText('固定项')).toBeInTheDocument();
  });

  it('H12b [1B C-D9]: OrderingSlotInput non-destructive slot clearing preserves empty slot positions across remount', () => {
    const item = makePublicItem('item_ord_12b', 'ownclass.question.ordering', {
      id: 'q_ord_12b', type: 'ordering', stemMd: '三可移项非破坏清空测试',
      orderingItems: [
        { id: 'm1', text: '段落一', fixedPosition: null },
        { id: 'm2', text: '段落二', fixedPosition: null },
        { id: 'm3', text: '段落三', fixedPosition: null },
      ],
    });
    let value = JSON.stringify({ kind: 'ordering', sequence: ['m1', 'm2', 'm3'] });
    const onChange = vi.fn((next: string) => { value = next; });
    const emptyMeta = { questionType: 'ordering', options: [], hintCount: 0, knowledge: [] };

    const { unmount } = render(
      <OrderingSlotInput
        nodeId={'node_ord_b' as NodeId} slot={{ slotId: SLOT_ID, acceptKinds: ['scalar'] }}
        item={item} meta={emptyMeta} value={value} disabled={false} onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '移除第 1 项' }));
    const serialized = value;
    unmount();

    render(
      <OrderingSlotInput
        nodeId={'node_ord_b' as NodeId} slot={{ slotId: SLOT_ID, acceptKinds: ['scalar'] }}
        item={item} meta={emptyMeta} value={serialized} disabled={false} onChange={onChange}
      />,
    );

    const listItems = Array.from(
      document.querySelectorAll('section[aria-label="目标排序序列"] ol > li'),
    ).map((li) => li.textContent);
    expect(listItems[0]).toContain('待选择');
    expect(listItems[1]).toContain('段落二');
    expect(listItems[2]).toContain('段落三');
  });

  it('[C-D10] aligns KernelFinalAnswerInput output with @tutor/grading and surfaces MathLive load-failure retry UI with plain-text fallback', async () => {
    expect(equivalent('\\frac{1}{2}', '1/2')).toBe(true);
    expect(equivalent('\\frac{1}{2}', '0.5')).toBe(true);
    const solveQuestion = {
      id: 'q_grade_check', type: 'solve' as const, difficulty: 2, knowledge: ['有理数'],
      stemMd: '计算 $1 \\div 2$', answers: { kind: 'final' as const, answer: '\\frac{1}{2}' },
      hints: [], sourceMd: '',
    };
    expect(grade(solveQuestion, { kind: 'final', finalAnswer: '\\frac{1}{2}' })).toBe(true);
    expect(grade(solveQuestion, { kind: 'final', finalAnswer: '1/2' })).toBe(true);
    expect(grade(solveQuestion, { kind: 'final', finalAnswer: '0.5' })).toBe(true);

    let attempts = 0;
    const flakyLoader = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('ChunkLoadError: mathlive chunk offline');
      return import('mathlive');
    });

    function FinalInputHarness() {
      const [val, setVal] = useState('');
      return (
        <KernelFinalAnswerInput
          id="final-retry-1" label="最终答案" value={val} disabled={false}
          onChange={setVal} loadMathLive={flakyLoader}
        />
      );
    }

    render(<FinalInputHarness />);
    fireEvent.click(screen.getByRole('button', { name: '数学键盘' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('公式键盘加载失败，已切换为纯文本备用输入');
    const retryBtn = screen.getByRole('button', { name: '重试加载公式键盘' });
    expect(retryBtn).toBeVisible();

    const fallbackInput = screen.getByLabelText('最终答案（LaTeX 公式模式）') as HTMLInputElement;
    fireEvent.change(fallbackInput, { target: { value: '\\frac{1}{2}' } });
    expect(fallbackInput.value).toBe('\\frac{1}{2}');

    fireEvent.click(retryBtn);
    await waitFor(() => expect(flakyLoader).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});
