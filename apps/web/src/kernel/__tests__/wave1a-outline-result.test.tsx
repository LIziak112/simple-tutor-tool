// @vitest-environment jsdom
import type {
  DeliveryFact,
  ProjectedNodeView,
  ProjectedView,
  RunId,
} from '@learning-kernel/core';
import { OwnClassKernelClient, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';
import { aggregateSealedTime } from '@tutor/contract';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildLessonReadingStorageKey,
  loadLessonReadingPosition,
} from '@/features/student/lesson-reading-position-store';
import { runIdToUuid } from '@/lib/uuid';
import { buildQuestionStatusItems } from '../KernelAttemptAnswerCard.js';
import {
  type AttemptResultSummaryFilterKey,
  type AttemptReviewSupplementalState,
  KernelAttemptResultSummary,
} from '../KernelAttemptResultSummary.js';
import { KernelAttemptWorkspace } from '../KernelAttemptWorkspace.js';
import { KernelLessonOutlineFrame } from '../KernelLessonOutlineFrame.js';
import { KernelRunPage } from '../KernelRunPage.js';

type NodeIdBrand = PublicRunSpec['nodes'][number]['nodeId'];
type SlotIdBrand = PublicRunSpec['nodes'][number]['slots'][number]['slotId'];
type ItemRefType = NonNullable<PublicRunSpec['nodes'][number]['slots'][number]['itemRef']>;
type ItemIdBrand = ItemRefType['itemId'];
type SemVerBrand = ItemRefType['version'];
type PublicItem = RunBootstrapData['publicItems'][number];
type PrincipalIdBrand = NonNullable<RunBootstrapData['principalId']>;
type OpaqueIdBrand = NonNullable<RunBootstrapData['learnerOpaqueId']>;

const NS_FIXTURE = 'ns_wave1a' as PublicItem['namespaceId'];

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makePublicItem(
  itemId: string,
  kind: string,
  publicPayload: Record<string, unknown>,
): PublicItem {
  return {
    schemaVersion: 1,
    namespaceId: NS_FIXTURE,
    itemId: itemId as ItemIdBrand,
    version: '1.0.0' as SemVerBrand,
    kind,
    visibility: 'public',
    createdAt: '2026-12-13T08:00:00.000Z',
    publicPayload,
  };
}

function makeNodesMap(
  entries: Readonly<Record<string, ProjectedNodeView>>,
): NonNullable<ProjectedView['nodes']> {
  return entries as NonNullable<ProjectedView['nodes']>;
}

function mockDesktopMatchMedia(matches: boolean): void {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('1024px') ? matches : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

function buildLessonFixture(): {
  readonly runId: RunId;
  readonly spec: PublicRunSpec;
  readonly publicItems: ReadonlyMap<string, PublicItem>;
} {
  const lecId = 'item_lec_1' as ItemIdBrand;
  const q1Id = 'item_q_1' as ItemIdBrand;
  const q2Id = 'item_q_2' as ItemIdBrand;
  const itemVer = '1.0.0' as SemVerBrand;
  const specVer = '1.0.0' as PublicRunSpec['version'];
  const spec: PublicRunSpec = {
    specId: 'lesson_unit_algebra_01' as PublicRunSpec['specId'],
    version: specVer,
    nodes: [
      {
        nodeId: 'node_q1' as NodeIdBrand,
        materialRefs: [{ itemId: lecId, version: itemVer }],
        slots: [{ slotId: 'response' as SlotIdBrand, acceptKinds: ['scalar'], itemRef: { itemId: q1Id, version: itemVer } }],
      },
      {
        nodeId: 'node_q2' as NodeIdBrand,
        materialRefs: [],
        slots: [{ slotId: 'response' as SlotIdBrand, acceptKinds: ['scalar'], itemRef: { itemId: q2Id, version: itemVer } }],
      },
    ],
  };
  const publicItems = new Map<string, PublicItem>([
    [
      `${lecId}@${itemVer}`,
      makePublicItem(lecId, 'ownclass.lecture', {
        title: '第一讲 二次函数图像',
        markdown: '## 顶点式推导\n\n配方法核心步骤。',
      }),
    ],
    [
      `${q1Id}@${itemVer}`,
      makePublicItem(q1Id, 'ownclass.question.choice', {
        id: 'q1',
        type: 'choice',
        stemMd: '开口方向？',
        options: ['向上', '向下'],
      }),
    ],
    [
      `${q2Id}@${itemVer}`,
      makePublicItem(q2Id, 'ownclass.question.fill', {
        id: 'q2',
        type: 'fill',
        stemMd: '对称轴 x = [[1]]',
      }),
    ],
  ]);
  return {
    runId: 'run_lesson_w1a_1' as RunId,
    spec,
    publicItems,
  };
}

function makeDelivery(
  factId: string,
  payload: DeliveryFact['entries'][number]['payload'],
): DeliveryFact {
  return {
    envelopeVersion: 1,
    payloadVersion: 1,
    kind: 'delivery',
    factId: factId as DeliveryFact['factId'],
    runId: 'run_result_w1a' as RunId,
    runSeq: 1,
    nodeId: 'n1' as DeliveryFact['nodeId'],
    attemptId: 'att_1' as DeliveryFact['attemptId'],
    operationId: `op_${factId}` as DeliveryFact['operationId'],
    payloadHash: 'sha256:0000000000000000000000000000000000000000000000000000000000000000' as DeliveryFact['payloadHash'],
    actorOpaqueId: 'actor_1' as DeliveryFact['actorOpaqueId'],
    actorKind: 'human',
    isPostReveal: false,
    recordedAt: '2026-12-13T09:00:00.000Z',
    entries: [{ slotId: 'response' as SlotIdBrand, payload }],
  };
}

function makeNodeView(
  nodeId: string,
  deliveries: readonly DeliveryFact[],
  outcome?: string,
  hasPendingEval = false,
): ProjectedNodeView {
  return {
    nodeId: nodeId as NodeIdBrand,
    active: true,
    unlocked: true,
    completed: true,
    hasPendingEval,
    attemptCount: deliveries.length > 0 ? 1 : 0,
    canStartNewAttempt: false,
    allowedCommands: [],
    attempts:
      deliveries.length > 0
        ? [{ attemptId: `att_${nodeId}` as DeliveryFact['attemptId'], sequence: 1, deliveries }]
        : [],
    ...(outcome !== undefined
      ? { feedback: { verdictFields: { outcome }, assets: {}, unitVerdicts: [] } }
      : {}),
  };
}

function makeEmptySupplemental(): AttemptReviewSupplementalState {
  return {
    contextMeta: null,
    reviewFactByNodeId: new Map(),
    questionKeyByNodeId: new Map(),
    rubricByNodeId: new Map(),
    correctedNodeIds: new Set(),
    unsureFromFacts: new Set(),
    resolveQuestionKeys: async () => new Map(),
    updateCorrectionNote: () => {},
    updateRubricReview: () => {},
  };
}

function buildResultFixture(options: {
  readonly answersReleased: boolean;
  readonly summaryReleased: boolean;
}): {
  readonly spec: PublicRunSpec;
  readonly publicItems: ReadonlyMap<string, PublicItem>;
  readonly view: ProjectedView;
  readonly supplemental: AttemptReviewSupplementalState;
} {
  const itemVer = '1.0.0' as SemVerBrand;
  const specVer = '1.0.0' as PublicRunSpec['version'];
  const spec: PublicRunSpec = {
    specId: 'spec_asgn_w1a' as PublicRunSpec['specId'],
    version: specVer,
    nodes: [
      {
        nodeId: 'n1' as NodeIdBrand,
        materialRefs: [],
        slots: [{ slotId: 'response' as SlotIdBrand, acceptKinds: ['scalar', 'explicit_blank'], itemRef: { itemId: 'i1' as ItemIdBrand, version: itemVer } }],
      },
      {
        nodeId: 'n2' as NodeIdBrand,
        materialRefs: [],
        slots: [{ slotId: 'response' as SlotIdBrand, acceptKinds: ['scalar', 'explicit_blank'], itemRef: { itemId: 'i2' as ItemIdBrand, version: itemVer } }],
      },
      {
        nodeId: 'n3' as NodeIdBrand,
        materialRefs: [],
        slots: [{ slotId: 'response' as SlotIdBrand, acceptKinds: ['scalar', 'explicit_blank'], itemRef: { itemId: 'i3' as ItemIdBrand, version: itemVer } }],
      },
    ],
  };
  const publicItems = new Map<string, PublicItem>([
    [`i1@${itemVer}`, makePublicItem('i1', 'ownclass.question.choice', { id: 'q1', type: 'choice', stemMd: 'Q1', options: ['A', 'B'] })],
    [`i2@${itemVer}`, makePublicItem('i2', 'ownclass.question.solve', { id: 'q2', type: 'solve', stemMd: 'Q2' })],
    [`i3@${itemVer}`, makePublicItem('i3', 'ownclass.question.fill', { id: 'q3', type: 'fill', stemMd: 'Q3 [[1]]' })],
  ]);

  const nodes = makeNodesMap({
    n1: makeNodeView('n1', [makeDelivery('d1', { kind: 'scalar', value: 'B' })], options.answersReleased ? 'incorrect' : undefined, false),
    n2: makeNodeView('n2', [makeDelivery('d2', { kind: 'scalar', value: '手写步骤' })], options.answersReleased ? 'pending' : undefined, options.answersReleased),
    n3: makeNodeView('n3', [makeDelivery('d3', { kind: 'explicit_blank' })], undefined, false),
  });

  const view: ProjectedView = {
    runId: 'run_result_w1a' as RunId,
    runCompleted: true,
    deadlinePassed: false,
    policyRevision: 1,
    deadlineRevision: 0,
    ...(options.summaryReleased
      ? {
          summary: {
            summaryBasis: 'objective_only',
            numerator: 0,
            denominator: 3,
            breakdown: {
              objectiveCorrect: 0,
              selfAuthoredPassed: 0,
              pendingEval: 1,
              postRevealOnly: 0,
              explicitBlank: 1,
              unanswered: 0,
            },
          },
        }
      : {}),
    nodes,
  };

  const sealedTime = aggregateSealedTime([
    { state: 'available', activeSec: 45, observedSec: 50, actions: 2, viewed: true },
    { state: 'available', activeSec: 75, observedSec: 80, actions: 3, viewed: true },
    { state: 'unknown', reason: 'no_client_evidence', activeSec: null, observedSec: null },
  ]);

  const supplemental: AttemptReviewSupplementalState = {
    ...makeEmptySupplemental(),
    contextMeta: {
      sourceType: 'assignment',
      courseId: null,
      courseName: null,
      assignmentId: '00000000-0000-4000-8000-000000000099',
      assignmentTitle: '期末截止后公布作业',
      unitId: null,
      unitTitle: null,
      attemptNo: 2,
      attemptId: 'abcd1234-0000-4000-8000-000000000088',
      runId: 'run_result_w1a',
      status: options.answersReleased ? 'graded' : 'submitted',
      score: options.summaryReleased ? 0 : null,
      resultCounts: options.summaryReleased
        ? {
            correctCount: 0,
            totalCount: 3,
            pendingCount: 1,
            pendingSelfReviewCount: 0,
            ...(options.answersReleased ? { wrongCount: 1, unansweredCount: 1 } : {}),
          }
        : null,
      pendingCount: options.summaryReleased ? 1 : 0,
      answersReleased: options.answersReleased,
      startedAt: '2026-12-13T08:40:00.000Z',
      submittedAt: '2026-12-13T09:05:30.000Z',
      time: sealedTime,
    },
  };

  return { spec, publicItems, view, supplemental };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
  document.body.innerHTML = '';
});

describe('Wave 1A — KernelLessonOutlineFrame (X-05, D-D2 & H7)', () => {
  it('X-05: 桌面端支持收起与重新展开讲练目录（>=44x44px 触控安全热区），aside 具备 lg:sticky lg:top-20 lg:self-start 吸顶结构且零手写坐标污染', () => {
    mockDesktopMatchMedia(true);
    const { runId, spec, publicItems } = buildLessonFixture();

    const { container } = render(
      <KernelLessonOutlineFrame runId={runId} spec={spec} publicItems={publicItems} accountId="stu_01">
        <div data-block-kind="ownclass.lecture">
          <h2>第一讲 二次函数图像</h2>
          <div data-lesson-md><div className="rich-markdown"><h2>顶点式推导</h2></div></div>
        </div>
        <div data-question-id="node_q1">题目 1</div>
        <div data-question-id="node_q2">题目 2</div>
      </KernelLessonOutlineFrame>,
    );

    const aside = container.querySelector('[data-slot="lesson-outline-desktop-aside"]');
    expect(aside?.className).toContain('lg:sticky');
    expect(aside?.className).toContain('lg:top-20');
    expect(aside?.className).toContain('lg:self-start');

    const collapseBtn = screen.getByRole('button', { name: '收起目录' });
    expect(collapseBtn).toHaveAttribute('aria-expanded', 'true');
    expect(collapseBtn.className).toContain('min-h-11');
    expect(collapseBtn.className).toContain('min-w-11');

    fireEvent.click(collapseBtn);
    expect(screen.queryByRole('navigation', { name: '讲练目录' })).toBeNull();
    expect(aside).toHaveAttribute('data-open', 'false');

    const expandBtn = screen.getByRole('button', { name: '展开目录' });
    fireEvent.click(expandBtn);
    expect(screen.getByRole('navigation', { name: '讲练目录' })).toBeInTheDocument();
    expect(aside).toHaveAttribute('data-open', 'true');
  });

  it('D-D2: 按账号+单元在 localStorage 持久化章节/题目锚点 ID + 相对视口偏移，跨刷新排版高度变化仍精准恢复，且用户手动滚动立即取消自动恢复', () => {
    vi.useFakeTimers();
    mockDesktopMatchMedia(true);
    const { runId, spec, publicItems } = buildLessonFixture();
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(
      ((xOrOpts?: ScrollToOptions | number, yArg?: number) => {
        const nextTop = typeof xOrOpts === 'object' && xOrOpts !== null ? xOrOpts.top : typeof yArg === 'number' ? yArg : undefined;
        if (typeof nextTop === 'number') {
          Object.defineProperty(window, 'scrollY', { value: nextTop, writable: true, configurable: true });
        }
      }) as typeof window.scrollTo,
    );
    Object.defineProperty(window, 'scrollY', { value: 0, writable: true, configurable: true });

    const renderLesson = (q1AbsTop: number) =>
      render(
        <KernelLessonOutlineFrame runId={runId} spec={spec} publicItems={publicItems} accountId="stu_account_77" unitId="unit_quadratic_01">
          <div data-block-kind="ownclass.lecture">
            <h2 id="lec-h2">第一讲 二次函数图像</h2>
            <div data-lesson-md><div className="rich-markdown"><h2 id="sec-vertex">顶点式推导</h2></div></div>
          </div>
          <div
            data-question-id="node_q1"
            ref={(el) => {
              if (el) {
                el.getBoundingClientRect = () =>
                  ({ top: q1AbsTop - window.scrollY, bottom: q1AbsTop - window.scrollY + 180, left: 0, right: 600, width: 600, height: 180, x: 0, y: q1AbsTop - window.scrollY, toJSON: () => ({}) }) as DOMRect;
              }
            }}
          >
            题目 1
          </div>
          <div
            data-question-id="node_q2"
            ref={(el) => {
              if (el) {
                el.getBoundingClientRect = () =>
                  ({ top: q1AbsTop + 400 - window.scrollY, bottom: q1AbsTop + 580 - window.scrollY, left: 0, right: 600, width: 600, height: 180, x: 0, y: q1AbsTop + 400 - window.scrollY, toJSON: () => ({}) }) as DOMRect;
              }
            }}
          >
            题目 2
          </div>
        </KernelLessonOutlineFrame>,
      );

    const firstMount = renderLesson(600);
    for (const id of ['lec-h2', 'sec-vertex']) {
      const h = document.getElementById(id);
      if (h) {
        const docTop = id === 'lec-h2' ? 80 : 280;
        h.getBoundingClientRect = () =>
          ({ top: docTop - window.scrollY, bottom: docTop + 40 - window.scrollY, left: 0, right: 600, width: 600, height: 40, x: 0, y: docTop - window.scrollY, toJSON: () => ({}) }) as DOMRect;
      }
    }

    Object.defineProperty(window, 'scrollY', { value: 640, writable: true, configurable: true });
    fireEvent.scroll(window);
    act(() => { vi.advanceTimersByTime(32); });

    const storageKey = buildLessonReadingStorageKey({ accountId: 'stu_account_77', unitId: 'unit_quadratic_01' });
    const saved = loadLessonReadingPosition(storageKey);
    expect(saved?.anchorId).toBe('q-node_q1');
    expect(saved?.offsetPx).toBe(-40);
    expect(saved?.scrollTop).toBe(640);
    firstMount.unmount();

    scrollToSpy.mockClear();
    Object.defineProperty(window, 'scrollY', { value: 0, writable: true, configurable: true });
    const refreshedMount = renderLesson(820);
    act(() => { vi.advanceTimersByTime(50); });
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 860, behavior: 'instant' });
    refreshedMount.unmount();

    scrollToSpy.mockClear();
    Object.defineProperty(window, 'scrollY', { value: 0, writable: true, configurable: true });
    const cancelledMount = renderLesson(820);
    fireEvent.wheel(window);
    act(() => { vi.advanceTimersByTime(500); });
    expect(scrollToSpy).not.toHaveBeenCalled();
    cancelledMount.unmount();
  });

  it('H7: 桌面端与移动端目录点击均直接持久化目标标题/题目锚点（offsetPx=0），且平滑滚动过渡期不被旧 scrollY=0 事件覆盖', () => {
    vi.useFakeTimers();
    mockDesktopMatchMedia(true);
    Object.defineProperty(window, 'scrollY', { value: 0, writable: true, configurable: true });
    const { runId, spec, publicItems } = buildLessonFixture();
    const key = buildLessonReadingStorageKey({ accountId: 'stu_h7', unitId: 'unit_h7' }, runId);

    const mountOutline = () =>
      render(
        <KernelLessonOutlineFrame runId={runId} spec={spec} publicItems={publicItems} accountId="stu_h7" unitId="unit_h7">
          <article data-lesson-md="before">
            <article data-block-kind="ownclass.lecture">
              <h2>第一讲 二次函数图像</h2>
              <div className="rich-markdown"><h2>顶点式推导</h2></div>
            </article>
          </article>
          <div data-question-id="node_q1">题目 1</div>
          <div data-question-id="node_q2">题目 2</div>
        </KernelLessonOutlineFrame>,
      );

    const desktopView = mountOutline();
    const attachRects = () => {
      const targets = Array.from(document.querySelectorAll<HTMLElement>(
        '[data-block-kind="ownclass.lecture"] > h2, [data-lesson-md] .rich-markdown h2, [data-question-id]',
      ));
      const tops = [20, 620, 1240, 1820];
      targets.forEach((el, idx) => {
        el.getBoundingClientRect = () =>
          ({ top: tops[idx]!, bottom: tops[idx]! + 40, left: 0, right: 600, width: 600, height: 40, x: 0, y: tops[idx]!, toJSON: () => ({}) }) as DOMRect;
        el.scrollIntoView = vi.fn();
      });
    };
    attachRects();

    fireEvent.click(screen.getByRole('button', { name: '顶点式推导' }));
    // 模拟平滑滚动尚未到达时触发的旧 scrollY=0 事件
    fireEvent.scroll(window);
    act(() => { vi.advanceTimersByTime(60); });
    expect(loadLessonReadingPosition(key)).toMatchObject({
      anchorId: 'item_lec_1:h-顶点式推导',
      questionId: null,
      offsetPx: 0,
      scrollTop: 620,
    });
    desktopView.unmount();

    // 窄屏移动端弹层展开子目录并点击题目目录项同样持久化目标锚点
    mockDesktopMatchMedia(false);
    const mobileView = mountOutline();
    attachRects();
    fireEvent.click(screen.getByRole('button', { name: '展开目录' }));
    const mobileDialog = screen.getByRole('dialog', { name: '讲练目录' });
    fireEvent.click(within(mobileDialog).getByRole('button', { name: '展开顶点式推导的子目录' }));
    fireEvent.click(within(mobileDialog).getByRole('button', { name: '随堂第 2 题 · 填空' }));
    fireEvent.scroll(window);
    act(() => { vi.advanceTimersByTime(60); });
    expect(loadLessonReadingPosition(key)).toMatchObject({
      anchorId: 'q-node_q2',
      questionId: 'node_q2',
      offsetPx: 0,
      scrollTop: 1820,
    });
    mobileView.unmount();
  });
});

describe('Wave 1A — KernelAttemptResultSummary & KernelRunPage (B-M1, B-D9, H1-UI, H5, H6, H10)', () => {
  it('B-M1: after_due 未公布时展示交卷回执与实时 [天][时][分][秒] 倒计时，到期仅自动触发一次刷新（防死循环），无 dueAt 时绝不渲染 NaN 计时器', () => {
    vi.useFakeTimers();
    const baseNow = Date.parse('2026-12-13T10:00:00.000Z');
    vi.setSystemTime(baseNow);
    const futureDueAt = new Date(baseNow + 93_784 * 1000).toISOString();
    const onRefreshRelease = vi.fn();
    const { spec, publicItems, view, supplemental } = buildResultFixture({ answersReleased: false, summaryReleased: false });

    const { rerender } = render(
      <MemoryRouter>
        <KernelAttemptResultSummary spec={spec} publicItems={publicItems} view={view} supplemental={supplemental} activeFilter="all" onFilterChange={() => {}} dueAt={futureDueAt} onRefreshRelease={onRefreshRelease} />
      </MemoryRouter>,
    );

    const banner = document.querySelector<HTMLElement>('[data-slot="pending-release-banner"]')!;
    expect(banner.textContent).not.toContain('NaN');
    expect(within(banner).getByRole('timer')).toHaveTextContent('01');
    act(() => { vi.advanceTimersByTime(93_785 * 1000); });
    expect(onRefreshRelease).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(onRefreshRelease).toHaveBeenCalledTimes(1);

    rerender(
      <MemoryRouter>
        <KernelAttemptResultSummary spec={spec} publicItems={publicItems} view={view} supplemental={supplemental} activeFilter="all" onFilterChange={() => {}} dueAt={null} onRefreshRelease={onRefreshRelease} />
      </MemoryRouter>,
    );
    const manualBanner = document.querySelector<HTMLElement>('[data-slot="pending-release-banner"]')!;
    expect(manualBanner.textContent).not.toContain('NaN');
    expect(within(manualBanner).queryByRole('timer')).toBeNull();
  });

  it('B-D9: 结果筛选条公布前仅展示「全部 / 未作答」安全子集（零错题/待批泄露），公布后完整包含「全部 / 错题 / 待批 / 未作答 / 不会 / 已订正」', () => {
    const preRelease = buildResultFixture({ answersReleased: false, summaryReleased: false });
    const selectedFilters: AttemptResultSummaryFilterKey[] = [];

    const { rerender } = render(
      <MemoryRouter>
        <KernelAttemptResultSummary spec={preRelease.spec} publicItems={preRelease.publicItems} view={preRelease.view} supplemental={preRelease.supplemental} activeFilter="all" onFilterChange={(next) => selectedFilters.push(next)} />
      </MemoryRouter>,
    );

    const preFilterGroup = screen.getByRole('group', { name: '交卷结果筛选' });
    expect(within(preFilterGroup).queryByRole('button', { name: /错题/ })).toBeNull();
    expect(within(preFilterGroup).queryByRole('button', { name: /待批/ })).toBeNull();
    fireEvent.click(within(preFilterGroup).getByRole('button', { name: /未作答\s*\(1\)/ }));
    expect(selectedFilters).toEqual(['unanswered']);

    const postRelease = buildResultFixture({ answersReleased: true, summaryReleased: true });
    rerender(
      <MemoryRouter>
        <KernelAttemptResultSummary spec={postRelease.spec} publicItems={postRelease.publicItems} view={postRelease.view} supplemental={postRelease.supplemental} activeFilter="unanswered" onFilterChange={(next) => selectedFilters.push(next)} />
      </MemoryRouter>,
    );

    const postFilterGroup = screen.getByRole('group', { name: '交卷结果筛选' });
    expect(within(postFilterGroup).getByRole('button', { name: /错题\s*\(1\)/ })).toBeInTheDocument();
    expect(within(postFilterGroup).getByRole('button', { name: /待批\s*\(1\)/ })).toBeInTheDocument();
  });

  it('H1-UI: KernelRunPage 在逐题提示解锁后收到同 runSeq 宿主刷新视图时保留已解锁 hint_1，不回退清空提示', async () => {
    const runId = 'run_h1_ui_page' as RunId;
    const nodeId = 'node_hint_1' as NodeIdBrand;
    const item = makePublicItem('item_h1', 'ownclass.question.choice', {
      id: 'q_h1', type: 'choice', stemMd: '解方程 $x + 2 = 5$。', options: ['$1$', '$3$'], hintCount: 2,
    });
    const spec: PublicRunSpec = {
      specId: 'spec_h1_ui' as PublicRunSpec['specId'],
      version: '1.0.0' as SemVerBrand,
      nodes: [{ nodeId, materialRefs: [], slots: [{ slotId: 'response' as SlotIdBrand, acceptKinds: ['scalar'], itemRef: { itemId: item.itemId, version: item.version } }] }],
    };
    const baseVersion = { restoreIncarnation: 1, authContextEpoch: 1, runSeq: 0, policyRevision: 0, deadlineRevision: 0 };
    const initialView: ProjectedView = {
      runId, runCompleted: false, deadlinePassed: false, policyRevision: 0, deadlineRevision: 0,
      projectionVersion: baseVersion,
      nodes: makeNodesMap({
        [nodeId]: {
          nodeId, active: true, unlocked: true, completed: false, hasPendingEval: false,
          attemptCount: 0, canStartNewAttempt: true, allowedCommands: ['submit_delivery', 'request_hint'],
        },
      }),
    };
    const hintedView: ProjectedView = {
      ...initialView,
      projectionVersion: { ...baseVersion, runSeq: 1 },
      nodes: makeNodesMap({
        [nodeId]: { ...initialView.nodes![nodeId]!, feedback: { assets: { hint_1: '提示一_PRESERVED_ON_REFRESH' } } },
      }),
    };
    const unhintedSameSeqHostView: ProjectedView = {
      ...initialView,
      projectionVersion: { ...baseVersion, runSeq: 1 },
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/bootstrap')) {
        return jsonRes({ ok: true, value: { runId, namespaceId: NS_FIXTURE, principalId: 'stu_1', learnerOpaqueId: 'op_1', originErasureSeq: 1, spec, publicItems: [item], initialView } });
      }
      if (url.includes('/commands')) {
        return jsonRes({ ok: true, value: { applied: true, view: hintedView } });
      }
      return jsonRes({ ok: true, data: {} });
    }));

    let hostLatestView: ProjectedView | undefined;
    const { rerender } = render(
      <MemoryRouter>
        <KernelRunPage portal="student" runIdOverride={runId} feedbackMode="per_question" latestServerView={hostLatestView} onCommandComplete={() => { hostLatestView = unhintedSameSeqHostView; }} />
      </MemoryRouter>,
    );

    const hintBtn = await screen.findByRole('button', { name: /给我一点提示（剩余 2 条）/ });
    await act(async () => { fireEvent.click(hintBtn); });

    rerender(
      <MemoryRouter>
        <KernelRunPage portal="student" runIdOverride={runId} feedbackMode="per_question" latestServerView={hostLatestView} />
      </MemoryRouter>,
    );

    expect(document.body.textContent).toContain('提示一_PRESERVED_ON_REFRESH');
    expect(screen.getByRole('button', { name: /给我一点提示/ }).textContent).toContain('剩余 1 条');
  });

  it('H1-UI-standalone: 独立挂载 KernelAttemptWorkspace 时，同投影版本未带提示的 latestServerView 刷新不会抹除交卷前已解锁的 hint_1', async () => {
    const runId = 'run_h1_ui_standalone' as RunId;
    const nodeId = 'node_hint_standalone' as NodeIdBrand;
    const item = makePublicItem('item_h1_sa', 'ownclass.question.choice', {
      id: 'q_h1_sa', type: 'choice', stemMd: '解方程 $x + 2 = 5$。', options: ['$1$', '$3$'], hintCount: 2,
    });
    const spec: PublicRunSpec = {
      specId: 'spec_h1_sa' as PublicRunSpec['specId'],
      version: '1.0.0' as SemVerBrand,
      nodes: [{ nodeId, materialRefs: [], slots: [{ slotId: 'response' as SlotIdBrand, acceptKinds: ['scalar'], itemRef: { itemId: item.itemId, version: item.version } }] }],
    };
    const publicItems = new Map([[`${item.itemId}@${item.version}`, item]]);
    const baseVersion = { restoreIncarnation: 1, authContextEpoch: 1, runSeq: 0, policyRevision: 0, deadlineRevision: 0 };
    const initialView: ProjectedView = {
      runId, runCompleted: false, deadlinePassed: false, policyRevision: 0, deadlineRevision: 0,
      projectionVersion: baseVersion,
      nodes: makeNodesMap({
        [nodeId]: {
          nodeId, active: true, unlocked: true, completed: false, hasPendingEval: false,
          attemptCount: 0, canStartNewAttempt: true, allowedCommands: ['submit_delivery', 'request_hint'],
        },
      }),
    };
    const hintedView: ProjectedView = {
      ...initialView,
      projectionVersion: { ...baseVersion, runSeq: 1 },
      nodes: makeNodesMap({
        [nodeId]: { ...initialView.nodes![nodeId]!, feedback: { assets: { hint_1: '提示一_STANDALONE_PRESERVED' } } },
      }),
    };
    const unhintedSameSeqHostView: ProjectedView = {
      ...initialView,
      projectionVersion: { ...baseVersion, runSeq: 1 },
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/commands')) return jsonRes({ ok: true, value: { applied: true, view: hintedView } });
      return jsonRes({ ok: true, value: unhintedSameSeqHostView });
    }));
    const client = new OwnClassKernelClient({ baseUrl: '' });

    let latestServerView: ProjectedView | undefined;
    const { rerender } = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={runId} namespaceId={NS_FIXTURE} principalId={'stu_1' as PrincipalIdBrand}
          learnerOpaqueId={'op_1' as OpaqueIdBrand} originErasureSeq={1}
          spec={spec} publicItems={publicItems} client={client}
          initialView={initialView} latestServerView={latestServerView} feedbackMode="per_question"
          onCommandComplete={() => { latestServerView = unhintedSameSeqHostView; }}
        />
      </MemoryRouter>,
    );

    const hintBtn = await screen.findByRole('button', { name: /给我一点提示（剩余 2 条）/ });
    await act(async () => { fireEvent.click(hintBtn); });
    rerender(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={runId} namespaceId={NS_FIXTURE} principalId={'stu_1' as PrincipalIdBrand}
          learnerOpaqueId={'op_1' as OpaqueIdBrand} originErasureSeq={1}
          spec={spec} publicItems={publicItems} client={client}
          initialView={initialView} latestServerView={latestServerView} feedbackMode="per_question"
        />
      </MemoryRouter>,
    );

    expect(document.body.textContent).toContain('提示一_STANDALONE_PRESERVED');
    expect(screen.getByRole('button', { name: /给我一点提示/ }).textContent).toContain('剩余 1 条');
  });

  it('H5: after_due / 手动公布放榜后点击「立即刷新」同步更新汇总与全部题目卡片（含非作业 /view 回退）及「错题 (1)」筛选', async () => {
    const runId = '01950000-0000-7000-8000-000000000055' as RunId;
    const attemptId = runIdToUuid(runId);
    const nodeId = 'node_1' as NodeIdBrand;
    const item = makePublicItem('item_q5', 'ownclass.question.choice', {
      id: 'q5', type: 'choice', stemMd: '计算 $1 + 1 =$？', options: ['$1$', '$2$'],
    });
    const spec: PublicRunSpec = {
      specId: 'spec_h5' as PublicRunSpec['specId'],
      version: '1.0.0' as SemVerBrand,
      nodes: [{ nodeId, materialRefs: [], slots: [{ slotId: 'response' as SlotIdBrand, acceptKinds: ['scalar'], itemRef: { itemId: item.itemId, version: item.version } }] }],
    };
    const preView: ProjectedView = {
      runId, runCompleted: true, deadlinePassed: false, policyRevision: 0, deadlineRevision: 0,
      projectionVersion: { restoreIncarnation: 1, authContextEpoch: 1, runSeq: 2, policyRevision: 0, deadlineRevision: 0 },
      nodes: makeNodesMap({
        [nodeId]: {
          nodeId, active: true, unlocked: true, completed: true, hasPendingEval: false,
          attemptCount: 1, canStartNewAttempt: false, allowedCommands: [],
          attempts: [{ attemptId: 'att_1' as DeliveryFact['attemptId'], sequence: 1, deliveries: [{ ...makeDelivery('d5', { kind: 'scalar', value: 'A' }), runId, nodeId }] }],
        },
      }),
    };
    const postView: ProjectedView = {
      ...preView,
      deadlinePassed: true,
      policyRevision: 1,
      projectionVersion: { ...preView.projectionVersion!, policyRevision: 1 },
      summary: { summaryBasis: 'objective_only', numerator: 0, denominator: 1, breakdown: { objectiveCorrect: 0, selfAuthoredPassed: 0, pendingEval: 0, postRevealOnly: 0, explicitBlank: 0, unanswered: 0 } },
      nodes: makeNodesMap({
        [nodeId]: {
          ...preView.nodes![nodeId]!,
          feedback: {
            verdictFields: { outcome: 'incorrect', score: 0 },
            assets: { answer: JSON.stringify({ kind: 'choice', index: 1 }), solution: '已公布解析_COURSE_FALLBACK_55' },
          },
        },
      }),
    };

    let released = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/bootstrap')) {
        return jsonRes({ ok: true, value: { runId, namespaceId: NS_FIXTURE, principalId: 'stu_1', learnerOpaqueId: 'op_55', originErasureSeq: 1, spec, publicItems: [item], initialView: released ? postView : preView, orderingReferences: {}, historicalReview: {} } });
      }
      if (url.includes(`/api/kernel/runs/${runId}/view`)) {
        return jsonRes({ ok: true, value: released ? postView : preView });
      }
      if (url.includes('/context')) {
        return jsonRes({
          ok: true,
          data: {
            attemptId, runId, sourceType: 'course', courseId: '33333333-3333-4333-8333-333333333333', courseName: '数学',
            assignmentId: null, assignmentTitle: null, unitId: 'u_55', unitTitle: '手动公布练习', attemptNo: 1,
            status: released ? 'graded' : 'submitted', startedAt: '2026-12-13T09:00:00.000Z', submittedAt: '2026-12-13T09:10:00.000Z',
            answersReleased: released, score: released ? 0 : null, pendingCount: released ? 0 : null, pendingSelfReviewCount: 0,
            resultCounts: released ? { totalCount: 1, correctCount: 0, pendingCount: 0, pendingSelfReviewCount: 0, wrongCount: 1, unansweredCount: 0 } : null,
            time: aggregateSealedTime([]), questionFacts: [],
          },
        });
      }
      if (url.includes('/review-facts')) return jsonRes({ ok: true, data: { questions: [] } });
      return jsonRes({ ok: true, data: {} });
    }));

    render(<MemoryRouter><KernelRunPage portal="student" runIdOverride={runId} reviewAttemptId={attemptId} readOnly /></MemoryRouter>);
    await screen.findByRole('button', { name: '立即刷新' });
    await waitFor(() => expect(document.body.textContent).toContain('第 1 次提交'));

    released = true;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '立即刷新' })); });

    await screen.findByText('答对 0 / 1 题');
    expect(document.body.textContent).not.toContain('参考答案与解析当前受限暂不展示');
    const expandSolBtn = await screen.findByRole('button', { name: '查看详解' });
    fireEvent.click(expandSolBtn);
    expect(document.body.textContent).toContain('已公布解析_COURSE_FALLBACK_55');

    const wrongTab = screen.getByRole('button', { name: /^错题/ });
    expect(wrongTab.textContent).toContain('(1)');
    fireEvent.click(wrongTab);
    expect(document.body.textContent).not.toContain('当前筛选条件下没有对应题目');
  });

  it('H6: 量表题在答案未公布或空白未作答时绝不展示「待自评 N 题」，仅在答案已公布且有效作答未自评时展示', () => {
    const nodeId = 'node_rubric' as NodeIdBrand;
    const item = makePublicItem('item_rubric', 'ownclass.question.response', {
      id: 'q_rubric', type: 'response', stemMd: '简述证明思路。',
      rubric: { items: [{ id: 'c1', title: '逻辑完整性' }], levels: 4 },
    });
    const spec: PublicRunSpec = {
      specId: 'spec_h6' as PublicRunSpec['specId'],
      version: '1.0.0' as SemVerBrand,
      nodes: [{ nodeId, materialRefs: [], slots: [{ slotId: 'response' as SlotIdBrand, acceptKinds: ['scalar'], itemRef: { itemId: item.itemId, version: item.version } }] }],
    };
    const publicItems = new Map([[`${item.itemId}@${item.version}`, item]]);
    const blankNode = makeNodeView(nodeId, [makeDelivery('d_blank', { kind: 'explicit_blank' })]);
    const unreleasedView: ProjectedView = { runId: 'run_h6' as RunId, runCompleted: true, deadlinePassed: false, policyRevision: 0, deadlineRevision: 0, nodes: makeNodesMap({ [nodeId]: blankNode }) };

    const { rerender } = render(
      <MemoryRouter>
        <KernelAttemptResultSummary spec={spec} publicItems={publicItems} view={unreleasedView} supplemental={makeEmptySupplemental()} activeFilter="all" onFilterChange={() => {}} />
      </MemoryRouter>,
    );
    expect(document.body.textContent).not.toContain('待自评');

    // 已公布但学生空白未答：仍为未作答，不得计入待自评
    const releasedBlankView: ProjectedView = {
      ...unreleasedView,
      nodes: makeNodesMap({ [nodeId]: { ...blankNode, feedback: { assets: { answer: '参考思路' } } } }),
    };
    rerender(
      <MemoryRouter>
        <KernelAttemptResultSummary spec={spec} publicItems={publicItems} view={releasedBlankView} supplemental={makeEmptySupplemental()} activeFilter="all" onFilterChange={() => {}} />
      </MemoryRouter>,
    );
    expect(document.body.textContent).not.toContain('待自评');

    // 已公布且学生提交了有效作答但尚未自评：展示「待自评 1 题」
    const answeredNode = makeNodeView(nodeId, [makeDelivery('d_ans', { kind: 'scalar', value: '利用面积割补法证明' })]);
    const releasedAnsweredView: ProjectedView = {
      ...unreleasedView,
      nodes: makeNodesMap({ [nodeId]: { ...answeredNode, feedback: { assets: { answer: '参考思路' } } } }),
    };
    rerender(
      <MemoryRouter>
        <KernelAttemptResultSummary spec={spec} publicItems={publicItems} view={releasedAnsweredView} supplemental={makeEmptySupplemental()} activeFilter="all" onFilterChange={() => {}} />
      </MemoryRouter>,
    );
    expect(document.body.textContent).toContain('待自评 1 题');
  });

  it('H10 (Summary & AnswerCard): 教师判错的空白主观题与自评判错题在汇总与答题卡中均准确归类为错题 (2)', () => {
    const nEmpty = 'node_empty_wrong' as NodeIdBrand;
    const nSelf = 'node_self_wrong' as NodeIdBrand;
    const i1 = makePublicItem('i_solve', 'ownclass.question.solve', { id: 'q_s', type: 'solve', stemMd: '求极值', gradingPolicy: 'manual_only' });
    const i2 = makePublicItem('i_order', 'ownclass.question.ordering', {
      id: 'q_o', type: 'ordering', stemMd: '排序', gradingPolicy: 'reference_self',
      orderingItems: [{ id: 's1', text: 'A', fixedPosition: null }, { id: 's2', text: 'B', fixedPosition: null }],
    });
    const spec: PublicRunSpec = {
      specId: 'spec_h10' as PublicRunSpec['specId'],
      version: '1.0.0' as SemVerBrand,
      nodes: [
        { nodeId: nEmpty, materialRefs: [], slots: [{ slotId: 'response' as SlotIdBrand, acceptKinds: ['scalar'], itemRef: { itemId: i1.itemId, version: i1.version } }] },
        { nodeId: nSelf, materialRefs: [], slots: [{ slotId: 'response' as SlotIdBrand, acceptKinds: ['scalar'], itemRef: { itemId: i2.itemId, version: i2.version } }] },
      ],
    };
    const publicItems = new Map<string, PublicItem>([[`${i1.itemId}@${i1.version}`, i1], [`${i2.itemId}@${i2.version}`, i2]]);
    const view: ProjectedView = {
      runId: 'run_h10' as RunId,
      runCompleted: true,
      deadlinePassed: false,
      policyRevision: 1,
      deadlineRevision: 0,
      summary: { summaryBasis: 'objective_only', numerator: 0, denominator: 2, breakdown: { objectiveCorrect: 0, selfAuthoredPassed: 0, pendingEval: 0, postRevealOnly: 0, explicitBlank: 1, unanswered: 0 } },
      nodes: makeNodesMap({
        [nEmpty]: makeNodeView(nEmpty, [makeDelivery('db1', { kind: 'explicit_blank' })], 'incorrect'),
        [nSelf]: makeNodeView(nSelf, [makeDelivery('ds1', { kind: 'scalar', value: JSON.stringify({ kind: 'ordering', sequence: ['s2', 's1'] }) })], 'incorrect'),
      }),
    };

    render(
      <MemoryRouter>
        <KernelAttemptResultSummary spec={spec} publicItems={publicItems} view={view} supplemental={makeEmptySupplemental()} activeFilter="all" onFilterChange={() => {}} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('button', { name: /^错题/ }).textContent).toContain('(2)');

    const { cards } = buildQuestionStatusItems(
      spec,
      view,
      publicItems,
      { scalarDrafts: {}, inkDrafts: {}, frozenInk: {}, dirtyInkKeys: new Set() },
      nEmpty,
      true,
      new Set(),
      new Set(),
      'list',
      true,
    );
    expect(cards.map((c) => c.outcome)).toEqual(['incorrect', 'incorrect']);
  });
});
