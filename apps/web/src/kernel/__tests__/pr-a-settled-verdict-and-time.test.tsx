import type { DeliveryFact, ProjectedNodeView, ProjectedView, RunId } from '@learning-kernel/core';
import {
  OwnClassKernelClient,
  parseQuestionSlotMeta,
  type PublicRunSpec,
  type RunBootstrapData,
} from '@ownclass/web-sdk';
import { aggregateSealedTime } from '@tutor/contract';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RecordCard } from '@/features/student/records-views';
import {
  buildQuestionStatusItems,
  hasNonBlankNodeDelivery,
} from '@/kernel/KernelAttemptAnswerCard';
import {
  type AttemptReviewSupplementalState,
  KernelAttemptResultSummary,
} from '@/kernel/KernelAttemptResultSummary';
import {
  KernelCorrectionWorkspace,
  KernelReviewWorkspaceContext,
} from '@/kernel/KernelCorrectionWorkspace';
import { KernelNodeFeedbackSection } from '@/kernel/KernelNodeFeedbackSection';
import { KernelTeacherGradingWorkspace } from '@/kernel/KernelTeacherGradingWorkspace';
import {
  classifySettledNodeOutcome,
  extractScalarDraftsFromView,
  formatOutcomeBadge,
} from '@/kernel/kernel-attempt-formatters';
import { TestPortalProvider } from '@/test/portal-fixture';

type NodeIdBrand = PublicRunSpec['nodes'][number]['nodeId'];
type SlotIdBrand = PublicRunSpec['nodes'][number]['slots'][number]['slotId'];
type ItemRefType = NonNullable<PublicRunSpec['nodes'][number]['slots'][number]['itemRef']>;
type ItemIdBrand = ItemRefType['itemId'];
type SemVerBrand = ItemRefType['version'];
type PublicItemFixture = RunBootstrapData['publicItems'][number];
const NS_FIXTURE = 'ns_pra' as PublicItemFixture['namespaceId'];
function makePublicItem(itemId: string, kind: string, publicPayload: Record<string, unknown>): PublicItemFixture {
  return {
    schemaVersion: 1,
    namespaceId: NS_FIXTURE,
    itemId: itemId as ItemIdBrand,
    version: '1.0.0' as SemVerBrand,
    kind,
    visibility: 'public',
    createdAt: '2026-12-11T08:00:00.000Z',
    publicPayload,
  };
}
function makeNodesMap(entries: Readonly<Record<string, ProjectedNodeView>>): NonNullable<ProjectedView['nodes']> {
  return entries as NonNullable<ProjectedView['nodes']>;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeDelivery(factId: string, payload: DeliveryFact['entries'][number]['payload']): DeliveryFact {
  return {
    envelopeVersion: 1,
    payloadVersion: 1,
    kind: 'delivery',
    factId: factId as DeliveryFact['factId'],
    runId: 'run_pra_1' as RunId,
    runSeq: 1,
    nodeId: 'n1' as DeliveryFact['nodeId'],
    attemptId: 'att_1' as DeliveryFact['attemptId'],
    operationId: `op_${factId}` as DeliveryFact['operationId'],
    payloadHash: 'sha256:0000000000000000000000000000000000000000000000000000000000000000' as DeliveryFact['payloadHash'],
    actorOpaqueId: 'actor_1' as DeliveryFact['actorOpaqueId'],
    actorKind: 'human',
    isPostReveal: false,
    recordedAt: '2026-12-11T09:00:10.000Z',
    entries: [{ slotId: 'response' as SlotIdBrand, payload }],
  };
}

function makeNodeView(
  nodeId: string,
  deliveries: readonly DeliveryFact[],
  outcome?: string,
  withFeedback = true,
): ProjectedNodeView {
  return {
    nodeId: nodeId as NodeIdBrand,
    active: true,
    unlocked: true,
    completed: true,
    hasPendingEval: false,
    attemptCount: deliveries.length > 0 ? 1 : 0,
    canStartNewAttempt: false,
    allowedCommands: [],
    attempts: deliveries.length > 0 ? [{ attemptId: 'att_1' as DeliveryFact['attemptId'], sequence: 1, deliveries }] : [],
    ...(withFeedback
      ? {
          feedback: {
            ...(outcome !== undefined ? { verdictFields: { outcome } } : {}),
            assets: { answer: { kind: 'choice', index: 0 }, solution: '标准详解步骤' },
            unitVerdicts: [],
          },
        }
      : {}),
  };
}

const EMPTY_DRAFTS = {
  scalarDrafts: {},
  inkDrafts: {},
  frozenInk: {},
  dirtyInkKeys: new Set<string>(),
};

describe('PR-A web settled verdict, time parity, and blank-item safety contracts', () => {
  it('[A4/A5] aligns hasNonBlankNodeDelivery on [scalar, explicit_blank] & fixed-ordering, localizes badges, and classifies all 7 settled states', () => {
    const amendedToBlank = makeNodeView('n1', [
      makeDelivery('d1', { kind: 'scalar', value: 'A' }),
      makeDelivery('d2', { kind: 'explicit_blank' }),
    ], 'incorrect');
    expect(hasNonBlankNodeDelivery(amendedToBlank)).toBe(false);

    const emptyScalar = makeNodeView('n1', [
      makeDelivery('d1', { kind: 'scalar', value: '   ' }),
    ], 'incorrect');
    expect(hasNonBlankNodeDelivery(emptyScalar)).toBe(false);

    const viewWithAmendedBlank: ProjectedView = {
      runId: 'run_pra_1' as RunId,
      runCompleted: true,
      deadlinePassed: false,
      policyRevision: 1,
      deadlineRevision: 0,
      nodes: makeNodesMap({ n1: amendedToBlank }),
    };
    expect(extractScalarDraftsFromView(viewWithAmendedBlank)['n1:response']).toBe('');

    expect(formatOutcomeBadge('partial')?.label).toBe('部分正确');
    expect(formatOutcomeBadge('incomplete')?.label).toBe('作答不完整');
    expect(formatOutcomeBadge('uncertain')?.label).toBe('待确认');
    expect(formatOutcomeBadge('unscorable')?.label).toBe('无法自动判分');
    expect(formatOutcomeBadge('unanswered')?.label).toBe('未作答');
    expect(formatOutcomeBadge('pending_self_review')?.label).toBe('待自评');

    const answeredWrong = makeNodeView('n1', [makeDelivery('d1', { kind: 'scalar', value: 'B' })], 'partial');
    const answeredPendingSubj = makeNodeView('n2', [makeDelivery('d2', { kind: 'scalar', value: '推导过程' })], undefined);
    const unreleasedNode = makeNodeView('n3', [makeDelivery('d3', { kind: 'scalar', value: 'A' })], undefined, false);

    expect(classifySettledNodeOutcome({ nodeView: unreleasedNode, readOnly: true, answersReleased: false, isBlindNode: false })).toBe('unreleased');
    expect(classifySettledNodeOutcome({ nodeView: unreleasedNode, readOnly: true, answersReleased: false, isBlindNode: true })).toBe('blind_hidden');
    expect(classifySettledNodeOutcome({ nodeView: amendedToBlank, readOnly: true, answersReleased: true })).toBe('unanswered');
    expect(classifySettledNodeOutcome({ nodeView: answeredWrong, readOnly: true, answersReleased: true })).toBe('wrong');
    expect(classifySettledNodeOutcome({ nodeView: answeredPendingSubj, readOnly: true, answersReleased: true })).toBe('pending_teacher');
    expect(classifySettledNodeOutcome({ nodeView: answeredPendingSubj, readOnly: true, answersReleased: true, gradingPolicy: 'reference_self' })).toBe('pending_self_review');

    const fixedOrderingSpec: PublicRunSpec = {
      specId: 'spec_ord' as PublicRunSpec['specId'],
      version: '1.0.0' as PublicRunSpec['version'],
      nodes: [
        {
          nodeId: 'n_ord' as NodeIdBrand,
          materialRefs: [],
          slots: [
            {
              slotId: 'response' as SlotIdBrand,
              acceptKinds: ['scalar', 'explicit_blank'],
                      itemRef: { itemId: 'item_ord' as ItemIdBrand, version: '1.0.0' as SemVerBrand },
            },
          ],
        },
        {
          nodeId: 'n_subj' as NodeIdBrand,
          materialRefs: [],
          slots: [
            {
              slotId: 'response' as SlotIdBrand,
              acceptKinds: ['scalar', 'explicit_blank'],
                      itemRef: { itemId: 'item_subj' as ItemIdBrand, version: '1.0.0' as SemVerBrand },
            },
          ],
        },
      ],
    };
    const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>([
      [
        'item_ord@1.0.0',
        makePublicItem('item_ord', 'ownclass.question.ordering', {
          id: 'q_ord',
          type: 'ordering',
          stemMd: '全固定排序',
          orderingItems: [
            { id: 's1', text: '第一步' },
            { id: 's2', text: '第二步' },
          ],
          orderingFixedPositions: [
            { position: 0, itemId: 's1' },
            { position: 1, itemId: 's2' },
          ],
        }),
      ],
      [
        'item_subj@1.0.0',
        makePublicItem('item_subj', 'ownclass.question.response', { id: 'q_subj', type: 'response', stemMd: '主观题待批' }),
      ],
    ]);
    const settledView: ProjectedView = {
      runId: 'run_pra_1' as RunId,
      runCompleted: true,
      deadlinePassed: false,
      policyRevision: 1,
      deadlineRevision: 0,
      summary: { summaryBasis: 'objective_only', numerator: 0, denominator: 2, breakdown: { objectiveCorrect: 0, selfAuthoredPassed: 0, pendingEval: 0, postRevealOnly: 0, explicitBlank: 1, unanswered: 0 } },
      nodes: makeNodesMap({
        n_ord: makeNodeView('n_ord', [makeDelivery('d_ord', { kind: 'explicit_blank' })], 'incorrect'),
        n_subj: answeredPendingSubj,
      }),
    };
    const { cards } = buildQuestionStatusItems(
      fixedOrderingSpec,
      settledView,
      publicItems,
      EMPTY_DRAFTS,
      undefined,
      true,
      new Set(),
      new Set(),
      'list',
      true,
    );
    expect(cards[0]?.answered).toBe(false);
    expect(cards[0]?.status).toBe('empty');
    expect(cards[0]?.statusLabel).toBe('未作答');
    expect(cards[0]?.outcome).toBeUndefined();
    expect(cards[1]?.outcome).toBe('pending');
    expect(cards[1]?.statusLabel).toBe('待老师批改');
  });

  it('[A1/A5] eliminates wall-clock time fallback, hides draft "用时无可用记录", and suppresses blind run_summary_only breakdown table', () => {
    const spec: PublicRunSpec = {
      specId: 'spec_rso' as PublicRunSpec['specId'],
      version: '1.0.0' as PublicRunSpec['version'],
      nodes: [
        {
          nodeId: 'n1' as NodeIdBrand,
          materialRefs: [],
          slots: [{ slotId: 'response' as SlotIdBrand, acceptKinds: ['scalar', 'explicit_blank'], itemRef: { itemId: 'i1' as ItemIdBrand, version: '1.0.0' as SemVerBrand } }],
        },
        {
          nodeId: 'n2' as NodeIdBrand,
          materialRefs: [],
          slots: [{ slotId: 'response' as SlotIdBrand, acceptKinds: ['scalar', 'explicit_blank'], itemRef: { itemId: 'i2' as ItemIdBrand, version: '1.0.0' as SemVerBrand } }],
        },
      ],
    };
    const items = new Map<string, RunBootstrapData['publicItems'][number]>([
      ['i1@1.0.0', makePublicItem('i1', 'ownclass.question.choice', { id: 'q1', type: 'choice', stemMd: 'Q1', options: ['A', 'B'] })],
      ['i2@1.0.0', makePublicItem('i2', 'ownclass.question.choice', { id: 'q2', type: 'choice', stemMd: 'Q2', options: ['A', 'B'] })],
    ]);

    const sealedUnknownTime = aggregateSealedTime([
      { state: 'unknown', reason: 'no_client_evidence', activeSec: null, observedSec: null },
      { state: 'unknown', reason: 'no_client_evidence', activeSec: null, observedSec: null },
    ]);

    const blindView: ProjectedView = {
      runId: 'run_blind' as RunId,
      runCompleted: true,
      deadlinePassed: false,
      policyRevision: 1,
      deadlineRevision: 0,
      summary: { summaryBasis: 'objective_only', numerator: 1, denominator: 2, breakdown: { objectiveCorrect: 1, selfAuthoredPassed: 0, pendingEval: 0, postRevealOnly: 0, explicitBlank: 0, unanswered: 0 } },
      nodes: makeNodesMap({
        n1: makeNodeView('n1', [makeDelivery('d1', { kind: 'scalar', value: 'A' })], undefined, false),
        n2: makeNodeView('n2', [makeDelivery('d2', { kind: 'scalar', value: 'B' })], undefined, false),
      }),
    };

    const blindSupplemental: AttemptReviewSupplementalState = {
      contextMeta: {
        sourceType: 'assignment',
        courseId: null,
        courseName: null,
        assignmentId: '00000000-0000-4000-8000-000000000001',
        assignmentTitle: '盲评期末卷',
        unitId: null,
        unitTitle: null,
        attemptNo: 1,
        attemptId: '00000000-0000-4000-8000-000000000002',
        runId: 'run_blind',
        status: 'graded',
        score: 50,
        resultCounts: { correctCount: 1, totalCount: 2, pendingCount: 0, pendingSelfReviewCount: 0 },
        pendingCount: 0,
        answersReleased: false,
        startedAt: '2026-12-11T08:00:00.000Z',
        submittedAt: '2026-12-11T08:30:44.000Z',
        time: sealedUnknownTime,
      },
      reviewFactByNodeId: new Map(),
      questionKeyByNodeId: new Map(),
      rubricByNodeId: new Map(),
      correctedNodeIds: new Set(),
      unsureFromFacts: new Set(),
      resolveQuestionKeys: async () => new Map(),
      updateCorrectionNote: () => {},
      updateRubricReview: () => {},
    };

    render(
      <MemoryRouter>
        <KernelAttemptResultSummary
          spec={spec}
          publicItems={items}
          view={blindView}
          supplemental={blindSupplemental}
          activeFilter="all"
          onFilterChange={() => {}}
          startedAt="2026-12-11T08:00:00.000Z"
        />
      </MemoryRouter>,
    );

    const summary = screen.getByLabelText('交卷结果汇总');
    expect(summary).toHaveTextContent('50%');
    expect(summary).toHaveTextContent('答对 1 / 2 题');
    expect(summary).not.toHaveTextContent('30 分 44 秒');
    expect(summary).toHaveTextContent('活动用时未完整记录（0/2 题；已知 0 秒）');
    expect(screen.queryByLabelText('各题型模块得分明细')).toBeNull();
    const preReleaseFilter = screen.getByRole('group', { name: '交卷结果筛选' });
    expect(preReleaseFilter).toHaveTextContent('全部');
    expect(preReleaseFilter).toHaveTextContent('未作答');
    expect(preReleaseFilter).not.toHaveTextContent('错题');
    expect(preReleaseFilter).not.toHaveTextContent('待批');

    cleanup();

    render(
      <MemoryRouter>
        <TestPortalProvider>
          <ul>
            <RecordCard
              row={{
                sourceType: 'assignment',
                courseId: null,
                courseName: null,
                assignmentId: '00000000-0000-4000-8000-000000000001',
                assignmentTitle: '进行中草稿卷',
                unitId: null,
                unitTitle: null,
                attemptNo: 1,
                attemptId: '00000000-0000-4000-8000-000000000003',
                status: 'draft',
                score: null,
                pendingCount: 0,
                answersReleased: true,
                startedAt: '2026-12-11T08:00:00.000Z',
                submittedAt: null,
              }}
            />
          </ul>
        </TestPortalProvider>
      </MemoryRouter>,
    );
    expect(screen.queryByText('用时无可用记录')).toBeNull();
  });

  it('[A2/A3] blocks cloud correction note PUT on unanswered items (zero 409) and excludes explicit_blank in KernelTeacherGradingWorkspace', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ ok: true, value: { revision: 0, document: null } }),
    );

    const blankNodeView = makeNodeView(
      'n_blank',
      [makeDelivery('d_blank', { kind: 'explicit_blank' })],
      'incorrect',
    );
    const nodeSpec: PublicRunSpec['nodes'][number] = {
      nodeId: 'n_blank' as NodeIdBrand,
      materialRefs: [],
      slots: [
        {
          slotId: 'response' as SlotIdBrand,
          acceptKinds: ['scalar', 'explicit_blank'],
              itemRef: { itemId: 'item_b' as ItemIdBrand, version: '1.0.0' as SemVerBrand },
        },
      ],
    };
    const primaryItem = makePublicItem('item_b', 'ownclass.question.choice', {
      id: 'q_b',
      type: 'choice',
      stemMd: '未作答单选题',
      options: ['甲', '乙'],
    });

    render(
      <KernelReviewWorkspaceContext.Provider
        value={{
          runId: 'run_pra_1' as RunId,
          reviewAttemptId: '00000000-0000-4000-8000-000000000099',
          baseUrl: '',
          readOnly: true,
          answersReleased: true,
          questionNoByNodeId: new Map([['n_blank', 1]]),
          reviewFactByNodeId: new Map(),
          rubricByNodeId: new Map(),
          onCorrectionSaved: () => {},
          onRubricUpdated: () => {},
        }}
      >
        <KernelNodeFeedbackSection
          nodeSpec={nodeSpec}
          nodeView={blankNodeView}
          primarySlot={nodeSpec.slots[0]!}
          primaryItem={primaryItem}
          publicItems={new Map([['item_b@1.0.0', primaryItem]])}
          outcomeBadge={formatOutcomeBadge('unanswered')}
        />
      </KernelReviewWorkspaceContext.Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: '原题重做订正' }));
    const workspace = await screen.findByLabelText('第 1 题原题重做订正台');
    expect(within(workspace).queryByRole('button', { name: '保存订正笔记' })).toBeNull();
    expect(
      fetchSpy.mock.calls.some(([url]) => String(url).includes('/review-facts/')),
    ).toBe(false);

    cleanup();

    render(
      <KernelCorrectionWorkspace
        runId={'run_pra_1' as RunId}
        nodeId="n_blank"
        attemptId="00000000-0000-4000-8000-000000000099"
        questionId="q_b"
        questionNo={1}
        stemMd="题干"
        meta={parseQuestionSlotMeta(primaryItem)}
        releasedAnswers={{ kind: 'choice', index: 0 }}
        fallbackAnswerText="A"
        studentOriginalDisplay="未作答"
        solutionMarkdowns={[]}
        canSaveCorrectionNote={false}
        spoilerVisible={false}
        onSpoilerVisibleChange={() => {}}
      />,
    );
    expect(screen.queryByRole('button', { name: '保存订正笔记' })).toBeNull();

    cleanup();

    const tSpec: PublicRunSpec = {
      specId: 'spec_t' as PublicRunSpec['specId'],
      version: '1.0.0' as PublicRunSpec['version'],
      nodes: [
        nodeSpec,
        {
          nodeId: 'n_subj_blank' as NodeIdBrand,
          materialRefs: [],
          slots: [{ slotId: 'response' as SlotIdBrand, acceptKinds: ['scalar', 'explicit_blank'] }],
        },
      ],
    };
    const tView: ProjectedView = {
      runId: 'run_t' as RunId,
      runCompleted: true,
      deadlinePassed: false,
      policyRevision: 1,
      deadlineRevision: 0,
      nodes: makeNodesMap({
        n_blank: blankNodeView,
        n_subj_blank: makeNodeView('n_subj_blank', [makeDelivery('d_sb', { kind: 'explicit_blank' })], undefined),
      }),
    };
    const realClient = new OwnClassKernelClient({ baseUrl: '' });

    render(
      <MemoryRouter>
        <KernelTeacherGradingWorkspace
          runId={'run_t' as RunId}
          spec={tSpec}
          publicItems={new Map([['item_b@1.0.0', primaryItem]])}
          client={realClient}
          initialView={tView}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText(/未做/).textContent).toContain('2');
    expect(screen.getByText(/答错/).textContent).toContain('0');
    expect(screen.getByText((_, el) => el?.tagName === 'SPAN' && el.textContent === '待批 0 题')).toBeTruthy();
  });
});
