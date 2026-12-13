// @vitest-environment jsdom
import type {
  DeliveryFact,
  ProjectedNodeView,
  ProjectedView,
  RunId,
} from '@learning-kernel/core';
import type { PublicRunSpec, RunBootstrapData } from '@ownclass/web-sdk';
import { aggregateSealedTime } from '@tutor/contract';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildLessonReadingStorageKey,
  loadLessonReadingPosition,
} from '@/features/student/lesson-reading-position-store';
import {
  type AttemptResultSummaryFilterKey,
  type AttemptReviewSupplementalState,
  KernelAttemptResultSummary,
} from '../KernelAttemptResultSummary.js';
import { KernelLessonOutlineFrame } from '../KernelLessonOutlineFrame.js';

type NodeIdBrand = PublicRunSpec['nodes'][number]['nodeId'];
type SlotIdBrand = PublicRunSpec['nodes'][number]['slots'][number]['slotId'];
type ItemRefType = NonNullable<PublicRunSpec['nodes'][number]['slots'][number]['itemRef']>;
type ItemIdBrand = ItemRefType['itemId'];
type SemVerBrand = ItemRefType['version'];
type PublicItem = RunBootstrapData['publicItems'][number];

const NS_FIXTURE = 'ns_wave1a' as PublicItem['namespaceId'];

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
        ? [
            {
              attemptId: `att_${nodeId}` as DeliveryFact['attemptId'],
              sequence: 1,
              deliveries,
            },
          ]
        : [],
    ...(outcome !== undefined
      ? {
          feedback: {
            verdictFields: { outcome },
            assets: {},
            unitVerdicts: [],
          },
        }
      : {}),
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
    n1: makeNodeView(
      'n1',
      [makeDelivery('d1', { kind: 'scalar', value: 'B' })],
      options.answersReleased ? 'incorrect' : undefined,
      false,
    ),
    n2: makeNodeView(
      'n2',
      [makeDelivery('d2', { kind: 'scalar', value: '手写步骤' })],
      options.answersReleased ? 'pending' : undefined,
      options.answersReleased,
    ),
    n3: makeNodeView(
      'n3',
      [makeDelivery('d3', { kind: 'explicit_blank' })],
      undefined,
      false,
    ),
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
    reviewFactByNodeId: new Map(),
    questionKeyByNodeId: new Map(),
    rubricByNodeId: new Map(),
    correctedNodeIds: new Set(),
    unsureFromFacts: new Set(),
    resolveQuestionKeys: async () => new Map(),
    updateCorrectionNote: () => {},
    updateRubricReview: () => {},
  };

  return { spec, publicItems, view, supplemental };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe('Wave 1A — KernelLessonOutlineFrame (X-05 & D-D2)', () => {
  it('X-05: 桌面端支持收起与重新展开讲练目录（>=44x44px 触控安全热区），aside 具备 lg:sticky lg:top-20 lg:self-start 吸顶结构且零手写坐标污染', () => {
    mockDesktopMatchMedia(true);
    const { runId, spec, publicItems } = buildLessonFixture();

    const { container } = render(
      <KernelLessonOutlineFrame
        runId={runId}
        spec={spec}
        publicItems={publicItems}
        accountId="stu_01"
      >
        <div data-block-kind="ownclass.lecture">
          <h2>第一讲 二次函数图像</h2>
          <div data-lesson-md>
            <div className="rich-markdown">
              <h2>顶点式推导</h2>
            </div>
          </div>
        </div>
        <div data-question-id="node_q1">题目 1</div>
        <div data-question-id="node_q2">题目 2</div>
      </KernelLessonOutlineFrame>,
    );

    const aside = container.querySelector('[data-slot="lesson-outline-desktop-aside"]');
    expect(aside).not.toBeNull();
    expect(aside?.className).toContain('lg:sticky');
    expect(aside?.className).toContain('lg:top-20');
    expect(aside?.className).toContain('lg:self-start');

    const collapseBtn = screen.getByRole('button', { name: '收起目录' });
    expect(collapseBtn).toHaveAttribute('aria-expanded', 'true');
    expect(collapseBtn.className).toContain('min-h-11');
    expect(collapseBtn.className).toContain('min-w-11');
    expect(screen.getByRole('navigation', { name: '讲练目录' })).toBeInTheDocument();

    // 点击收起目录
    fireEvent.click(collapseBtn);
    expect(screen.queryByRole('navigation', { name: '讲练目录' })).toBeNull();
    expect(aside).toHaveAttribute('data-open', 'false');

    const expandBtn = screen.getByRole('button', { name: '展开目录' });
    expect(expandBtn).toHaveAttribute('aria-expanded', 'false');
    expect(expandBtn.className).toContain('min-h-11');
    expect(expandBtn.className).toContain('min-w-11');

    // 点击重新展开目录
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
        const nextTop =
          typeof xOrOpts === 'object' && xOrOpts !== null
            ? xOrOpts.top
            : typeof yArg === 'number'
              ? yArg
              : undefined;
        if (typeof nextTop === 'number') {
          Object.defineProperty(window, 'scrollY', {
            value: nextTop,
            writable: true,
            configurable: true,
          });
        }
      }) as typeof window.scrollTo,
    );
    Object.defineProperty(window, 'scrollY', { value: 0, writable: true, configurable: true });

    const renderLesson = (q1AbsTop: number) =>
      render(
        <KernelLessonOutlineFrame
          runId={runId}
          spec={spec}
          publicItems={publicItems}
          accountId="stu_account_77"
          unitId="unit_quadratic_01"
        >
          <div data-block-kind="ownclass.lecture">
            <h2 id="lec-h2">第一讲 二次函数图像</h2>
            <div data-lesson-md>
              <div className="rich-markdown">
                <h2 id="sec-vertex">顶点式推导</h2>
              </div>
            </div>
          </div>
          <div
            data-question-id="node_q1"
            ref={(el) => {
              if (el) {
                el.getBoundingClientRect = () =>
                  ({
                    top: q1AbsTop - window.scrollY,
                    bottom: q1AbsTop - window.scrollY + 180,
                    left: 0,
                    right: 600,
                    width: 600,
                    height: 180,
                    x: 0,
                    y: q1AbsTop - window.scrollY,
                    toJSON: () => ({}),
                  }) as DOMRect;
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
                  ({
                    top: q1AbsTop + 400 - window.scrollY,
                    bottom: q1AbsTop + 580 - window.scrollY,
                    left: 0,
                    right: 600,
                    width: 600,
                    height: 180,
                    x: 0,
                    y: q1AbsTop + 400 - window.scrollY,
                    toJSON: () => ({}),
                  }) as DOMRect;
              }
            }}
          >
            题目 2
          </div>
        </KernelLessonOutlineFrame>,
      );

    // 初次阅读：题目 1 原始文档绝对高度 600px，用户滚到 scrollY = 640（相对视口偏移 offsetPx = -40）
    const firstMount = renderLesson(600);
    for (const id of ['lec-h2', 'sec-vertex']) {
      const h = document.getElementById(id);
      if (h) {
        const docTop = id === 'lec-h2' ? 80 : 280;
        h.getBoundingClientRect = () =>
          ({
            top: docTop - window.scrollY,
            bottom: docTop + 40 - window.scrollY,
            left: 0,
            right: 600,
            width: 600,
            height: 40,
            x: 0,
            y: docTop - window.scrollY,
            toJSON: () => ({}),
          }) as DOMRect;
      }
    }

    Object.defineProperty(window, 'scrollY', { value: 640, writable: true, configurable: true });
    fireEvent.scroll(window);
    act(() => {
      vi.advanceTimersByTime(32);
    });

    const storageKey = buildLessonReadingStorageKey({
      accountId: 'stu_account_77',
      unitId: 'unit_quadratic_01',
    });
    expect(window.sessionStorage.length).toBe(0);
    const saved = loadLessonReadingPosition(storageKey);
    expect(saved).not.toBeNull();
    expect(saved?.anchorId).toBe('q-node_q1');
    expect(saved?.offsetPx).toBe(-40);
    expect(saved?.scrollTop).toBe(640);

    firstMount.unmount();

    // 模拟刷新后上方讲义公式撑高了 220px（题目 1 新绝对高度变为 820px），应按锚点+相对偏移恢复至 820 - (-40) = 860px
    scrollToSpy.mockClear();
    Object.defineProperty(window, 'scrollY', { value: 0, writable: true, configurable: true });
    const refreshedMount = renderLesson(820);
    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 860, behavior: 'instant' });
    refreshedMount.unmount();

    // 用户在恢复结算前主动滚轮/按键时，立即取消自动恢复，绝不劫持滚动位置
    scrollToSpy.mockClear();
    Object.defineProperty(window, 'scrollY', { value: 0, writable: true, configurable: true });
    const cancelledMount = renderLesson(820);
    fireEvent.wheel(window);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(scrollToSpy).not.toHaveBeenCalled();
    cancelledMount.unmount();
  });
});

describe('Wave 1A — KernelAttemptResultSummary (B-M1 & B-D9)', () => {
  it('B-M1: after_due 未公布时展示交卷回执与实时 [天][时][分][秒] 倒计时，到期仅自动触发一次刷新（防死循环），无 dueAt 时绝不渲染 NaN 计时器', () => {
    vi.useFakeTimers();
    const baseNow = Date.parse('2026-12-13T10:00:00.000Z');
    vi.setSystemTime(baseNow);

    // 1 天 02 时 03 分 04 秒 = 86400 + 7200 + 180 + 4 = 93784 秒
    const futureDueAt = new Date(baseNow + 93_784 * 1000).toISOString();
    const onRefreshRelease = vi.fn();
    const { spec, publicItems, view, supplemental } = buildResultFixture({
      answersReleased: false,
      summaryReleased: false,
    });

    const { rerender } = render(
      <MemoryRouter>
        <KernelAttemptResultSummary
          spec={spec}
          publicItems={publicItems}
          view={view}
          supplemental={supplemental}
          activeFilter="all"
          onFilterChange={() => {}}
          dueAt={futureDueAt}
          onRefreshRelease={onRefreshRelease}
        />
      </MemoryRouter>,
    );

    const banner = document.querySelector<HTMLElement>('[data-slot="pending-release-banner"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).not.toContain('NaN');
    expect(banner).toHaveTextContent('第 2 次提交');
    expect(banner).toHaveTextContent('回执 #abcd1234');

    const countdown = within(banner!).getByRole('timer');
    expect(countdown).toHaveTextContent('01');
    expect(countdown).toHaveTextContent('天');
    expect(countdown).toHaveTextContent('02');
    expect(countdown).toHaveTextContent('时');
    expect(countdown).toHaveTextContent('03');
    expect(countdown).toHaveTextContent('分');
    expect(countdown).toHaveTextContent('04');
    expect(countdown).toHaveTextContent('秒');
    expect(onRefreshRelease).toHaveBeenCalledTimes(0);

    // 推进至倒计时结束：自动触发恰好 1 次刷新
    act(() => {
      vi.advanceTimersByTime(93_785 * 1000);
    });
    expect(onRefreshRelease).toHaveBeenCalledTimes(1);

    // 再推进 60 秒且仍未公布：严格单次锁防无限刷新死循环
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(onRefreshRelease).toHaveBeenCalledTimes(1);

    // 手动点击「立即刷新」可按需重新拉取
    const refreshBtn = within(banner!).getByRole('button', { name: '立即刷新' });
    expect(refreshBtn.className).toContain('min-h-11');
    fireEvent.click(refreshBtn);
    expect(onRefreshRelease).toHaveBeenCalledTimes(2);

    // 无 dueAt（老师手动公布）或非法日期：不渲染倒计时且零 NaN
    rerender(
      <MemoryRouter>
        <KernelAttemptResultSummary
          spec={spec}
          publicItems={publicItems}
          view={view}
          supplemental={supplemental}
          activeFilter="all"
          onFilterChange={() => {}}
          dueAt={null}
          onRefreshRelease={onRefreshRelease}
        />
      </MemoryRouter>,
    );
    const manualBanner = document.querySelector<HTMLElement>('[data-slot="pending-release-banner"]');
    expect(manualBanner).not.toBeNull();
    expect(manualBanner).toHaveTextContent('已交卷，等待老师公布成绩与解析');
    expect(manualBanner?.textContent).not.toContain('NaN');
    expect(within(manualBanner!).queryByRole('timer')).toBeNull();
    expect(within(manualBanner!).getByRole('button', { name: '立即刷新' })).toBeInTheDocument();
  });

  it('B-D9: 结果筛选条公布前仅展示「全部 / 未作答」安全子集（零错题/待批泄露），公布后完整包含「全部 / 错题 / 待批 / 未作答 / 不会 / 已订正」', () => {
    const preRelease = buildResultFixture({
      answersReleased: false,
      summaryReleased: false,
    });
    const selectedFilters: AttemptResultSummaryFilterKey[] = [];

    const { rerender } = render(
      <MemoryRouter>
        <KernelAttemptResultSummary
          spec={preRelease.spec}
          publicItems={preRelease.publicItems}
          view={preRelease.view}
          supplemental={preRelease.supplemental}
          activeFilter="all"
          onFilterChange={(next: AttemptResultSummaryFilterKey) => selectedFilters.push(next)}
        />
      </MemoryRouter>,
    );

    const preFilterGroup = screen.getByRole('group', { name: '交卷结果筛选' });
    expect(within(preFilterGroup).getByRole('button', { name: /全部\s*\(3\)/ })).toBeInTheDocument();
    const preUnansweredBtn = within(preFilterGroup).getByRole('button', { name: /未作答\s*\(1\)/ });
    expect(preUnansweredBtn).toBeInTheDocument();

    // 公布前严格防泄露：绝不渲染「错题」「待批」「已订正」
    expect(within(preFilterGroup).queryByRole('button', { name: /错题/ })).toBeNull();
    expect(within(preFilterGroup).queryByRole('button', { name: /待批/ })).toBeNull();
    expect(within(preFilterGroup).queryByRole('button', { name: /已订正/ })).toBeNull();

    fireEvent.click(preUnansweredBtn);
    expect(selectedFilters).toEqual(['unanswered']);

    // 公布后：完整展示全部 6 个筛选项（含未作答）
    const postRelease = buildResultFixture({
      answersReleased: true,
      summaryReleased: true,
    });
    rerender(
      <MemoryRouter>
        <KernelAttemptResultSummary
          spec={postRelease.spec}
          publicItems={postRelease.publicItems}
          view={postRelease.view}
          supplemental={postRelease.supplemental}
          activeFilter="unanswered"
          onFilterChange={(next: AttemptResultSummaryFilterKey) => selectedFilters.push(next)}
        />
      </MemoryRouter>,
    );

    const postFilterGroup = screen.getByRole('group', { name: '交卷结果筛选' });
    expect(within(postFilterGroup).getByRole('button', { name: /全部\s*\(3\)/ })).toBeInTheDocument();
    expect(within(postFilterGroup).getByRole('button', { name: /错题\s*\(1\)/ })).toBeInTheDocument();
    expect(within(postFilterGroup).getByRole('button', { name: /待批\s*\(1\)/ })).toBeInTheDocument();
    const postUnansweredBtn = within(postFilterGroup).getByRole('button', { name: /未作答\s*\(1\)/ });
    expect(postUnansweredBtn).toHaveAttribute('aria-pressed', 'true');
    expect(within(postFilterGroup).getByRole('button', { name: /不会\s*\(0\)/ })).toBeInTheDocument();
    expect(within(postFilterGroup).getByRole('button', { name: /已订正\s*\(0\)/ })).toBeInTheDocument();
  });
});
