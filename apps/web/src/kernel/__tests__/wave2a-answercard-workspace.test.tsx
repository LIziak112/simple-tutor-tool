// @vitest-environment jsdom
import type {
  ActorOpaqueId, AttemptId, DeliveryFact, DeliveryId, ItemId, ItemVersion,
  NamespaceId, NodeId, OperationId, PrincipalId, ProjectedNodeView, ProjectedView, RunId, SlotId,
} from '@learning-kernel/core';
import { OwnClassKernelClient, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';
import type { StudentUnitLandingData } from '@tutor/contract';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAttemptReadingPositionMemory } from '@/features/practice-prefs/attempt-reading-position-store';
import {
  bindPracticePreferenceAccount,
  clearOneTimeLaunchLayoutIntents,
  consumeOneTimeLaunchLayoutIntent,
  getExtendedPracticePreference,
  stageOneTimeLaunchLayoutIntent,
  updateWorkspacePracticePreference,
} from '@/features/practice-prefs/practice-preference-store';
import {
  resetScratchpadLayoutStoreForTest,
  resolveScratchpadAccountScope,
} from '@/features/practice-prefs/scratchpad-layout-store';
import { StudentPracticePreferenceSection } from '@/features/practice-prefs/StudentPracticePreferenceSection';
import {
  resetAnnotationSyncRegistryForTest,
  setNodeActiveAnnotationFlag,
} from '../annotation-sync-registry.js';
import { inkDraftVault } from '../ink-vault/ink-draft-vault.js';
import {
  type AnswerCardDraftSnapshot,
  buildQuestionStatusItems,
  resolveNodeCompletion,
} from '../KernelAttemptAnswerCard.js';
import { KernelAttemptWorkspace, resolveValidatedLocalScope } from '../KernelAttemptWorkspace.js';
import { KernelCourseUnitLandingView } from '../KernelCourseUnitLandingView.js';
import type { KernelInkDoc } from '../KernelInkPad.js';

const RUN_ID = 'run_w2a_suite' as RunId;
const NS_ID = 'ns_w2a' as NamespaceId;
const STU_ID = 'stu_w2a' as PrincipalId;
const SLOT_ID = 'response' as SlotId;
const V1 = '1.0.0' as ItemVersion;
const DIGEST = `sha256:jcs-v1:${'a'.repeat(64)}` as DeliveryFact['payloadHash'];
const Q1 = 'q_1' as NodeId;
const Q2 = 'q_2' as NodeId;
const Q3 = 'q_3' as NodeId;
const Q4 = 'q_4' as NodeId;
const asItemId = (id: string) => id as ItemId;

function emptyDraftSnapshot(overrides?: Partial<AnswerCardDraftSnapshot>): AnswerCardDraftSnapshot {
  return { scalarDrafts: {}, inkDrafts: {}, frozenInk: {}, dirtyInkKeys: new Set<string>(), ...overrides };
}

function makeNonEmptyInkDoc(): KernelInkDoc {
  return {
    engine: 'ink-kit', logicalWidth: 1000,
    strokes: [{
      strokeId: 'st-1', tool: 'pen', color: '#111111', width: 2.4,
      points: [{ x: 100, y: 120, pressure: 0.5, timestampMs: 1 }, { x: 220, y: 180, pressure: 0.6, timestampMs: 12 }],
    }],
  };
}

function makeStoredScratchRecordJson(): string {
  return JSON.stringify({
    revision: 1,
    document: {
      version: 1, background: 'grid', paperHeightLogical: 800,
      ink: {
        width: 1000,
        strokes: [{
          id: 'stroke-scratch-1', tool: 'pen', color: '#111111', weight: 2.2,
          points: [{ x: 10, y: 12, p: 0.5, t: 0 }, { x: 40, y: 50, p: 0.5, t: 10 }],
        }],
      },
    },
  });
}

function mockMatchMedia(predicate: (query: string) => boolean): () => void {
  const orig = window.matchMedia;
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (q: string) => ({
      matches: predicate(q), media: q, onchange: null,
      addListener: () => {}, removeListener: () => {},
      addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
    }),
  });
  return () => { Object.defineProperty(window, 'matchMedia', { configurable: true, value: orig }); };
}

function buildFourQuestionWorkspaceFixture() {
  const spec: PublicRunSpec = {
    specId: 'spec_w2a', version: '1.0.0',
    nodes: [Q1, Q2, Q3, Q4].map((id) => ({
      nodeId: id, materialRefs: [],
      slots: [{ slotId: SLOT_ID, itemRef: { itemId: asItemId(id), version: V1 }, acceptKinds: ['scalar'] }],
    })),
  };
  const mkItem = (id: string, kind: string, payload: Record<string, unknown>): RunBootstrapData['publicItems'][number] => ({
    schemaVersion: 1, namespaceId: NS_ID, itemId: asItemId(id), version: V1, kind,
    visibility: 'public', publicPayload: payload, createdAt: '2026-12-13T00:00:00.000Z',
  });
  const list: RunBootstrapData['publicItems'] = [
    mkItem(Q1, 'ownclass.question.choice', { id: 'q-1', type: 'choice', stemMd: '第 1 题（单选）：选出斜率为正的直线。', options: ['y = -2x', 'y = 3x + 1', 'y = -x - 4'], hintCount: 0 }),
    mkItem(Q2, 'ownclass.question.multi', { id: 'q-2', type: 'multi', stemMd: '第 2 题（多选）：选出所有偶函数。', options: ['f(x) = x^2', 'f(x) = x^3', 'f(x) = |x|'], hintCount: 0 }),
    mkItem(Q3, 'ownclass.question.fill', { id: 'q-3', type: 'fill', stemMd: '第 3 题（双空）：横截距为 [[]]，纵截距为 [[]]。', hintCount: 0 }),
    mkItem(Q4, 'ownclass.question.choice', { id: 'q-4', type: 'choice', stemMd: '第 4 题（已交单选）：判断奇偶性。', options: ['奇函数', '偶函数'], hintCount: 0 }),
  ];
  const publicItems = new Map(list.map((it) => [`${it.itemId}@${it.version}`, it]));
  const att4 = 'att_q4' as AttemptId;
  const del4: DeliveryFact = {
    envelopeVersion: 1, payloadVersion: 1, kind: 'delivery', factId: 'del_q4_1' as DeliveryId,
    runSeq: 2, runId: RUN_ID, operationId: 'op_q4_1' as OperationId, payloadHash: DIGEST,
    actorOpaqueId: 'opq_stu' as ActorOpaqueId, actorKind: 'human', recordedAt: '2026-12-13T01:00:00.000Z',
    nodeId: Q4, attemptId: att4, isPostReveal: false,
    entries: [{ slotId: SLOT_ID, payload: { kind: 'scalar', value: 'A' } }],
  };
  const mkOpen = (nodeId: NodeId): ProjectedNodeView => ({
    nodeId, active: true, unlocked: true, completed: false, hasPendingEval: false,
    attemptCount: 0, canStartNewAttempt: true, allowedCommands: ['submit_delivery'], attempts: [],
  });
  const nodesState: Record<string, ProjectedNodeView> = {
    [Q1]: mkOpen(Q1), [Q2]: mkOpen(Q2), [Q3]: mkOpen(Q3),
    [Q4]: {
      nodeId: Q4, active: true, unlocked: true, completed: true, hasPendingEval: false,
      attemptCount: 1, canStartNewAttempt: true, allowedCommands: ['submit_delivery', 'amend_delivery'],
      attempts: [{ attemptId: att4, sequence: 1, deliveries: [del4] }],
    },
  };
  const buildView = (runId: RunId = RUN_ID): ProjectedView => ({
    runId, policyRevision: 1, deadlineRevision: 1, runCompleted: false, deadlinePassed: false,
    projectionVersion: { restoreIncarnation: 1, runSeq: 2, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 },
    nodes: { ...nodesState },
  });
  return { spec, publicItems, nodesState, buildView };
}

function makeSilentClient(onCommand?: (nodeId: NodeId, body: unknown) => ProjectedView | null) {
  return new OwnClassKernelClient({
    baseUrl: '',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      if (url.pathname.endsWith('/commands') && init?.method === 'POST' && onCommand) {
        const parsed = JSON.parse(String(init.body)) as { nodeId: NodeId };
        const nextView = onCommand(parsed.nodeId, parsed);
        if (nextView) return Response.json({ ok: true, value: { fact: null, view: nextView } });
      }
      return Response.json({ ok: true, data: { revision: 0, value: null }, value: { acceptedCount: 0 } });
    },
  });
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  inkDraftVault.resetForTest();
  resetAnnotationSyncRegistryForTest();
  resetScratchpadLayoutStoreForTest();
  clearAttemptReadingPositionMemory();
  clearOneTimeLaunchLayoutIntents();
  bindPracticePreferenceAccount(null);
  updateWorkspacePracticePreference({ layout: null, keyboardShortcuts: true, autoNextOnChoice: false });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, data: { questions: [], tasks: [] } })));
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  inkDraftVault.resetForTest();
  resetAnnotationSyncRegistryForTest();
  resetScratchpadLayoutStoreForTest();
  clearAttemptReadingPositionMemory();
  clearOneTimeLaunchLayoutIntents();
  bindPracticePreferenceAccount(null);
  updateWorkspacePracticePreference({ layout: null, keyboardShortcuts: true, autoNextOnChoice: false });
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Wave 2A: Answer Card Modal, Completion Accuracy, Reading Restore, Lazy Guard & Shortcuts', () => {
  it('D-D1 & F5(a/c): 桌面端按需弹出 10 列居中模态答题卡，支持部分作答筛选、双进度摘要，且题干圈画活跃标记与演草纸布局作用域按账号严格隔离', async () => {
    const restoreMedia = mockMatchMedia((q) => q.includes('1024px'));
    try {
      const fixture = buildFourQuestionWorkspaceFixture();
      const localScope = resolveValidatedLocalScope({
        namespaceId: NS_ID, principalId: STU_ID, authContextEpoch: 1, runId: RUN_ID, restoreIncarnation: 1,
      });
      const foreignScope = resolveValidatedLocalScope({
        namespaceId: NS_ID, principalId: 'stu_other_account' as PrincipalId, authContextEpoch: 1, runId: RUN_ID, restoreIncarnation: 1,
      });

      // F5(a/c): foreign or unscoped live annotation flag must NOT leak into STU_ID's scoped answer card,
      // and explicit localScope tuple must take precedence over global practicePreference accountId
      setNodeActiveAnnotationFlag(RUN_ID, Q3, true);
      setNodeActiveAnnotationFlag(RUN_ID, Q4, true, foreignScope);
      bindPracticePreferenceAccount('stu_global_other');
      expect(resolveScratchpadAccountScope(localScope)).toBe(`${NS_ID}:${STU_ID}`);
      bindPracticePreferenceAccount(null);

      const isolatedStatus = buildQuestionStatusItems(
        fixture.spec, fixture.buildView(), fixture.publicItems, emptyDraftSnapshot(),
        Q1, false, new Set(), new Set(), 'list', false, undefined, undefined,
        { localScope, runId: RUN_ID },
      );
      expect(isolatedStatus.cards[2]?.hasAnnotation).toBe(false);
      expect(isolatedStatus.cards[3]?.hasAnnotation).toBe(false);

      inkDraftVault.write(`ownclass:scratchpad:v1:${JSON.stringify([localScope, Q1])}`, makeStoredScratchRecordJson());
      inkDraftVault.write(
        `ownclass:question-ink:v1:${JSON.stringify([localScope, RUN_ID, Q2])}`,
        JSON.stringify({ pending: { draft: { strokes: [{ id: 'a1', deleted: false, points: [[12, 16, 0.5, 1], [40, 20, 0.5, 8]] }], marks: [] } } }),
      );
      inkDraftVault.write(`ownclass:scratchpad:v1:${JSON.stringify([foreignScope, Q3])}`, makeStoredScratchRecordJson());

      render(
        <MemoryRouter>
          <KernelAttemptWorkspace
            runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID}
            spec={fixture.spec} publicItems={fixture.publicItems}
            client={makeSilentClient()} initialView={fixture.buildView()}
            onSubmitAttempt={async () => undefined}
          />
        </MemoryRouter>,
      );

      await screen.findByText(/第 1 题（单选）/);
      expect(screen.queryByRole('complementary', { name: '答题定位' })).toBeNull();
      expect(screen.queryByRole('dialog', { name: '答题卡' })).toBeNull();

      const card3 = document.getElementById(`node-${Q3}`)!;
      const q3Inputs = within(card3).getAllByRole('textbox');
      expect(q3Inputs).toHaveLength(2);
      fireEvent.change(q3Inputs[0]!, { target: { value: '2' } });

      const topTrigger = screen.getByRole('button', { name: '打开答题卡' });
      topTrigger.focus();
      fireEvent.click(topTrigger);

      const dialog = screen.getByRole('dialog', { name: '答题卡' });
      expect(dialog).toHaveAttribute('aria-modal', 'true');

      const progressEl = dialog.querySelector('[data-slot="answer-card-dual-progress"]')!;
      expect(progressEl).toHaveTextContent('已作答 2/4');
      expect(progressEl).toHaveTextContent('部分作答 1');
      expect(progressEl).toHaveTextContent('已提交 1/4 · 待交 1');

      const grid = within(dialog).getByRole('group', { name: '答题卡题号网格' });
      expect(grid.className).toContain('md:grid-cols-10');
      const allCells = within(grid).getAllByRole('button');
      expect(allCells).toHaveLength(4);
      expect(allCells[0]!.className).toContain('min-h-11');
      expect(allCells[0]!.className).toContain('min-w-11');

      expect(allCells[0]!.getAttribute('aria-label')).toContain('含演算草稿');
      expect(allCells[0]!.querySelector('[data-has-scratch="true"]')).not.toBeNull();
      expect(allCells[1]!.getAttribute('aria-label')).toContain('含题干圈画');
      expect(allCells[1]!.querySelector('[data-has-annotation="true"]')).not.toBeNull();
      expect(allCells[2]!.querySelector('[data-slot="answer-card-ink-badge"]')).toBeNull();
      expect(allCells[3]!.querySelector('[data-slot="answer-card-ink-badge"]')).toBeNull();

      const filterGroup = within(dialog).getByRole('group', { name: '答题卡状态筛选' });
      fireEvent.click(within(filterGroup).getByRole('button', { name: /^部分作答/ }));
      expect(within(grid).getAllByRole('button').map((b) => b.textContent?.trim())).toEqual(['3']);

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByRole('dialog', { name: '答题卡' })).toBeNull();
      expect(document.activeElement).toBe(topTrigger);
    } finally {
      restoreMedia();
    }
  });

  it('C-D4: resolveNodeCompletion 修复 ordering 可移动项计数、final 纯手写满答判定与 matching 引用材料槽位计数三处回归', () => {
    const orderingId = 'item_ord' as ItemId;
    const orderingNode: PublicRunSpec['nodes'][number] = {
      nodeId: 'n_ord' as NodeId, materialRefs: [],
      slots: [{ slotId: SLOT_ID, itemRef: { itemId: orderingId, version: V1 }, acceptKinds: ['scalar'] }],
    };
    const orderingItemsMap = new Map<string, RunBootstrapData['publicItems'][number]>([[
      `${orderingId}@${V1}`,
      {
        schemaVersion: 1, namespaceId: NS_ID, itemId: orderingId, version: V1,
        kind: 'ownclass.question.ordering', visibility: 'public', createdAt: '2026-12-13T00:00:00.000Z',
        publicPayload: {
          id: 'ord-1', type: 'ordering', stemMd: '按步骤排列证明过程', sortableCount: 3,
          orderingItems: [
            { id: 'step_fixed', text: '已知条件', fixedPosition: 1 },
            { id: 'step_a', text: '移项整理', fixedPosition: null },
            { id: 'step_b', text: '配方化简', fixedPosition: null },
            { id: 'step_c', text: '得出结论', fixedPosition: null },
          ],
        },
      },
    ]]);

    expect(resolveNodeCompletion(orderingNode, undefined, {}, orderingItemsMap, emptyDraftSnapshot({
      scalarDrafts: { [`n_ord:${SLOT_ID}`]: JSON.stringify({ kind: 'ordering', sequence: ['step_fixed'] }) },
    }))).toEqual({ state: 'empty', label: '未填写' });
    expect(resolveNodeCompletion(orderingNode, undefined, {}, orderingItemsMap, emptyDraftSnapshot({
      scalarDrafts: { [`n_ord:${SLOT_ID}`]: JSON.stringify({ kind: 'ordering', sequence: ['step_fixed', 'step_b'] }) },
    }))).toEqual({ state: 'partial', label: '已排 1/3 项' });
    expect(resolveNodeCompletion(orderingNode, undefined, {}, orderingItemsMap, emptyDraftSnapshot({
      scalarDrafts: { [`n_ord:${SLOT_ID}`]: JSON.stringify({ kind: 'ordering', sequence: ['step_fixed', 'step_b', 'step_a', 'step_c'] }) },
    }))).toEqual({ state: 'filled', label: '已填写' });

    const finalId = 'item_final' as ItemId;
    const finalNode: PublicRunSpec['nodes'][number] = {
      nodeId: 'n_final' as NodeId, materialRefs: [],
      slots: [
        { slotId: 'text_ans' as SlotId, itemRef: { itemId: finalId, version: V1 }, acceptKinds: ['scalar'] },
        { slotId: 'ink_ans' as SlotId, itemRef: { itemId: finalId, version: V1 }, acceptKinds: ['artifact_ref'], artifactDriverId: 'ownclass.ink' },
      ],
    };
    const finalItemsMap = new Map<string, RunBootstrapData['publicItems'][number]>([[
      `${finalId}@${V1}`,
      {
        schemaVersion: 1, namespaceId: NS_ID, itemId: finalId, version: V1,
        kind: 'ownclass.question.solve', visibility: 'public', createdAt: '2026-12-13T00:00:00.000Z',
        publicPayload: { id: 'fin-1', type: 'final', stemMd: '写出完整手写解答步骤' },
      },
    ]]);

    expect(resolveNodeCompletion(finalNode, undefined, {}, finalItemsMap, emptyDraftSnapshot({
      scalarDrafts: { 'n_final:text_ans': '' },
      inkDrafts: { 'n_final:ink_ans': makeNonEmptyInkDoc() },
    }))).toEqual({ state: 'filled', label: '已填写' });

    const matItemId = 'mat_shared' as ItemId;
    const matchItemId = 'item_match' as ItemId;
    const matchingNode: PublicRunSpec['nodes'][number] = {
      nodeId: 'n_match' as NodeId, materialRefs: [{ itemId: matItemId, version: V1 }],
      slots: [{ slotId: SLOT_ID, itemRef: { itemId: matchItemId, version: V1 }, acceptKinds: ['scalar'] }],
    };
    const matchingItemsMap = new Map<string, RunBootstrapData['publicItems'][number]>([
      [
        `${matItemId}@${V1}`,
        {
          schemaVersion: 1, namespaceId: NS_ID, itemId: matItemId, version: V1,
          kind: 'ownclass.material', visibility: 'public', createdAt: '2026-12-13T00:00:00.000Z',
          publicPayload: {
            id: 'passage_1', contentMd: '阅读段落：（1） 接着 （2） 最后 （3）。', anchors: [], mediaPaths: [],
            slots: [{ id: 'slot-1', slotKind: 'match', order: 0 }, { id: 'slot-2', slotKind: 'match', order: 1 }, { id: 'slot-3', slotKind: 'match', order: 2 }],
          },
        },
      ],
      [
        `${matchItemId}@${V1}`,
        {
          schemaVersion: 1, namespaceId: NS_ID, itemId: matchItemId, version: V1,
          kind: 'ownclass.question.matching', visibility: 'public', createdAt: '2026-12-13T00:00:00.000Z',
          publicPayload: {
            id: 'm-1', type: 'matching', stemMd: '将选项填入阅读材料对应空位。',
            materialRefs: [{ material: 'passage_1', slots: 'slot-1..slot-3' }],
            matchingOptions: { allowRepeat: false, options: [{ id: 'opt-a', text: '第一句' }, { id: 'opt-b', text: '第二句' }, { id: 'opt-c', text: '第三句' }] },
          },
        },
      ],
    ]);

    expect(resolveNodeCompletion(matchingNode, undefined, {}, matchingItemsMap, emptyDraftSnapshot({
      scalarDrafts: { [`n_match:${SLOT_ID}`]: JSON.stringify({ kind: 'matching', pairs: { 'slot-1': 'opt-a' } }) },
    }))).toEqual({ state: 'partial', label: '已填 1/3 空' });
    expect(resolveNodeCompletion(matchingNode, undefined, {}, matchingItemsMap, emptyDraftSnapshot({
      scalarDrafts: { [`n_match:${SLOT_ID}`]: JSON.stringify({ kind: 'matching', pairs: { 'slot-1': 'opt-a', 'slot-2': 'opt-b', 'slot-3': 'opt-c' } }) },
    }))).toEqual({ state: 'filled', label: '已填写' });
  });

  it('D-M5: 练习/作业重挂载恢复账号+run 作用域聚焦题号与滚动偏移，显式跳转参数优先，且用户滚轮输入立即取消自动滚动', async () => {
    const fixture = buildFourQuestionWorkspaceFixture();
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    updateWorkspacePracticePreference({ layout: 'single', keyboardShortcuts: true });

    const firstMount = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID}
          spec={fixture.spec} publicItems={fixture.publicItems}
          client={makeSilentClient()} initialView={fixture.buildView()}
        />
      </MemoryRouter>,
    );
    await screen.findByText(/第 1 题（单选）/);
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(await screen.findByText(/第 3 题（双空）/)).toBeInTheDocument();
    firstMount.unmount();

    const secondMount = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID}
          spec={fixture.spec} publicItems={fixture.publicItems}
          client={makeSilentClient()} initialView={fixture.buildView()}
        />
      </MemoryRouter>,
    );
    expect(await screen.findByText(/第 3 题（双空）/)).toBeInTheDocument();
    expect(screen.queryByText(/第 1 题（单选）/)).toBeNull();
    secondMount.unmount();

    const otherAccountMount = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID} namespaceId={NS_ID} principalId={'stu_another' as PrincipalId}
          spec={fixture.spec} publicItems={fixture.publicItems}
          client={makeSilentClient()} initialView={fixture.buildView()}
        />
      </MemoryRouter>,
    );
    expect(await screen.findByText(/第 1 题（单选）/)).toBeInTheDocument();
    otherAccountMount.unmount();

    const explicitJumpMount = render(
      <MemoryRouter initialEntries={['/s/runs/run_w2a_suite?question=2']}>
        <KernelAttemptWorkspace
          runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID}
          spec={fixture.spec} publicItems={fixture.publicItems}
          client={makeSilentClient()} initialView={fixture.buildView()}
        />
      </MemoryRouter>,
    );
    expect(await screen.findByText(/第 2 题（多选）/)).toBeInTheDocument();
    explicitJumpMount.unmount();

    updateWorkspacePracticePreference({ layout: 'list' });
    Object.defineProperty(window, 'scrollY', { configurable: true, writable: true, value: 640 });
    const listSaveMount = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID}
          spec={fixture.spec} publicItems={fixture.publicItems}
          client={makeSilentClient()} initialView={fixture.buildView()}
        />
      </MemoryRouter>,
    );
    await screen.findByText(/第 1 题（单选）/);
    await new Promise((r) => setTimeout(r, 340));
    fireEvent.scroll(window);
    await new Promise((r) => setTimeout(r, 40));
    listSaveMount.unmount();

    scrollToSpy.mockClear();
    Object.defineProperty(window, 'scrollY', { configurable: true, writable: true, value: 0 });
    let pendingRaf: FrameRequestCallback | null = null;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => { pendingRaf = cb; return 77; });

    const listRestoreMount = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID}
          spec={fixture.spec} publicItems={fixture.publicItems}
          client={makeSilentClient()} initialView={fixture.buildView()}
        />
      </MemoryRouter>,
    );
    await screen.findByText(/第 1 题（单选）/);
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 640, behavior: 'auto' });

    scrollToSpy.mockClear();
    fireEvent.wheel(window);
    if (pendingRaf) act(() => { pendingRaf!(16); });
    expect(scrollToSpy).not.toHaveBeenCalled();
    listRestoreMount.unmount();
  });

  it('D-D4 & F6: >20 题长卷懒挂载通过 ResizeObserver 缓存真实测量高度，且聚焦、展开手写或处于 45s 演草纸保活窗口的题卡离屏绝不卸载', async () => {
    const ioInstances: Array<{ readonly rootMargin: string; readonly callback: IntersectionObserverCallback }> = [];
    class ControllableIntersectionObserver implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin: string;
      readonly thresholds = [0];
      constructor(cb: IntersectionObserverCallback, init?: IntersectionObserverInit) {
        this.rootMargin = init?.rootMargin ?? '';
        ioInstances.push({ rootMargin: this.rootMargin, callback: cb });
      }
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords(): IntersectionObserverEntry[] { return []; }
    }

    const roInstances: Array<{ readonly callback: ResizeObserverCallback; readonly observed: Set<Element> }> = [];
    class ControllableResizeObserver implements ResizeObserver {
      private readonly observed = new Set<Element>();
      constructor(cb: ResizeObserverCallback) { roInstances.push({ callback: cb, observed: this.observed }); }
      observe(target: Element) { this.observed.add(target); }
      unobserve(target: Element) { this.observed.delete(target); }
      disconnect() { this.observed.clear(); }
    }

    vi.stubGlobal('IntersectionObserver', ControllableIntersectionObserver);
    vi.stubGlobal('ResizeObserver', ControllableResizeObserver);

    const longNodes = Array.from({ length: 24 }, (_, idx) => {
      const nid = `lq_${idx + 1}` as NodeId;
      return {
        nodeId: nid, materialRefs: [],
        slots: [{ slotId: SLOT_ID, itemRef: { itemId: asItemId(nid), version: V1 }, acceptKinds: ['scalar'] as const }],
      };
    });
    const longSpec: PublicRunSpec = { specId: 'spec_long_24', version: '1.0.0', nodes: longNodes };
    const longItems = new Map<string, RunBootstrapData['publicItems'][number]>(
      longNodes.map((n, idx) => [
        `${n.nodeId}@${V1}`,
        {
          schemaVersion: 1, namespaceId: NS_ID, itemId: asItemId(n.nodeId), version: V1,
          kind: 'ownclass.question.fill', visibility: 'public', createdAt: '2026-12-13T00:00:00.000Z',
          publicPayload: { id: n.nodeId, type: 'fill', stemMd: `长卷测高第 ${idx + 1} 题`, hintCount: 0 },
        },
      ]),
    );
    const longView: ProjectedView = {
      runId: RUN_ID, policyRevision: 1, deadlineRevision: 1, runCompleted: false, deadlinePassed: false,
      nodes: Object.fromEntries(longNodes.map((n) => [n.nodeId, {
        nodeId: n.nodeId, active: true, unlocked: true, completed: false, hasPendingEval: false,
        attemptCount: 0, canStartNewAttempt: true, allowedCommands: ['submit_delivery'], attempts: [],
      }])),
    };

    const { container } = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID}
          spec={longSpec} publicItems={longItems} client={makeSilentClient()} initialView={longView}
        />
      </MemoryRouter>,
    );

    await screen.findByText('长卷测高第 1 题');
    const mountIo = ioInstances.find((i) => i.rootMargin === '600px 0px')!;
    const unmountIo = ioInstances.find((i) => i.rootMargin === '1200px 0px')!;
    expect(mountIo).toBeDefined();
    expect(unmountIo).toBeDefined();

    const card3El = document.getElementById('node-lq_3')!.parentElement as HTMLElement;
    const card3Ro = roInstances.find((inst) => inst.observed.has(card3El))!;
    act(() => {
      card3Ro.callback(
        [{ target: card3El, contentRect: { height: 486 } as DOMRectReadOnly, borderBoxSize: [{ blockSize: 486, inlineSize: 720 }] } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      unmountIo.callback([{ target: card3El, isIntersecting: false } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
    });

    const placeholder3 = container.querySelector('[data-lazy-placeholder="lq_3"]') as HTMLElement;
    expect(placeholder3).not.toBeNull();
    expect(placeholder3.style.height).toBe('486px');

    const card4Article = document.getElementById('node-lq_4')!;
    const card4Wrapper = card4Article.parentElement as HTMLElement;
    const card4Input = within(card4Article).getByRole('textbox');
    act(() => {
      card4Input.focus();
      fireEvent.focusIn(card4Input);
      unmountIo.callback([{ target: card4Wrapper, isIntersecting: false } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    expect(container.querySelector('[data-lazy-placeholder="lq_4"]')).toBeNull();

    act(() => { card4Input.blur(); });
    const card5Article = document.getElementById('node-lq_5')!;
    const card5Wrapper = card5Article.parentElement as HTMLElement;
    const card5ScratchBtn = within(card5Article).getByRole('button', { name: '草稿' });
    fireEvent.click(card5ScratchBtn);
    expect(card5Wrapper).toHaveAttribute('data-active-ink-editor', 'true');

    // F6: collapse scratchpad (entering 45s keep-alive), jump away to lq_15, and trigger IO exit
    fireEvent.click(card5ScratchBtn);
    fireEvent.click(screen.getAllByRole('button', { name: /答题卡/ })[0]!);
    fireEvent.click(await screen.findByRole('button', { name: /第 15 题/ }));
    (document.activeElement as HTMLElement | null)?.blur?.();

    act(() => {
      mountIo.callback([{ target: card5Wrapper, isIntersecting: false } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
      unmountIo.callback([{ target: card5Wrapper, isIntersecting: false } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    expect(container.querySelector('[data-lazy-placeholder="lq_5"]')).toBeNull();
    expect(card5Article.querySelector('[aria-label="本题独立演算纸"]')).not.toBeNull();
  });

  it('D-D3 & F7 & X-11 & D-M2: 支持 1–9/Shift+Arrow/Enter/? 快捷键、Shadow DOM <math-field> 与聚焦判断题 radio 免劫持，且纯触屏隐藏快捷键菜单', async () => {
    const fixture = buildFourQuestionWorkspaceFixture();
    const submittedNodeIds: string[] = [];
    const client = makeSilentClient((nodeId) => {
      submittedNodeIds.push(nodeId);
      const attId = `att_${nodeId}` as AttemptId;
      fixture.nodesState[nodeId] = {
        nodeId, active: true, unlocked: true, completed: true, hasPendingEval: false,
        attemptCount: 1, canStartNewAttempt: true, allowedCommands: ['submit_delivery', 'amend_delivery'],
        attempts: [{
          attemptId: attId, sequence: 1,
          deliveries: [{
            envelopeVersion: 1, payloadVersion: 1, kind: 'delivery', factId: `del_${nodeId}` as DeliveryId,
            runSeq: 5, runId: RUN_ID, operationId: `op_${nodeId}` as OperationId, payloadHash: DIGEST,
            actorOpaqueId: 'opq_stu' as ActorOpaqueId, actorKind: 'human', recordedAt: '2026-12-13T02:00:00.000Z',
            nodeId, attemptId: attId, isPostReveal: false,
            entries: [{ slotId: SLOT_ID, payload: { kind: 'scalar', value: 'B' } }],
          }],
        }],
      };
      return fixture.buildView();
    });

    updateWorkspacePracticePreference({ layout: 'single', keyboardShortcuts: true, autoNextOnChoice: false });

    const mounted = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID} feedbackMode="per_question"
          spec={fixture.spec} publicItems={fixture.publicItems} client={client} initialView={fixture.buildView()}
        />
      </MemoryRouter>,
    );

    await screen.findByText(/第 1 题（单选）/);

    const mathHost = document.createElement('math-field');
    const shadow = mathHost.attachShadow({ mode: 'open' });
    const innerSpan = document.createElement('span');
    innerSpan.className = 'ML__fieldcontainer';
    shadow.appendChild(innerSpan);
    document.body.appendChild(mathHost);

    for (const key of ['2', 'ArrowRight', 'Enter', '?']) {
      const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, composed: true });
      Object.defineProperty(ev, 'composedPath', { value: () => [innerSpan, shadow, mathHost, document.body, window] });
      window.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(screen.getByText(/第 1 题（单选）/)).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /y = 3x \+ 1/ })).not.toBeChecked();
    mathHost.remove();

    // F7: focused radio input (choice or Judge [对]/[错]) must NOT have ArrowLeft/ArrowRight hijacked into question jump
    const radioOpt = screen.getByRole('radio', { name: /y = 3x \+ 1/ });
    radioOpt.focus();
    const focusedRadioArrow = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
    radioOpt.dispatchEvent(focusedRadioArrow);
    expect(focusedRadioArrow.defaultPrevented).toBe(false);
    expect(screen.getByText(/第 1 题（单选）/)).toBeInTheDocument();
    expect(screen.queryByText(/第 2 题（多选）/)).toBeNull();
    radioOpt.blur();

    fireEvent.keyDown(window, { key: '2' });
    expect(screen.getByRole('radio', { name: /y = 3x \+ 1/ })).toBeChecked();

    fireEvent.keyDown(window, { key: 'Enter' });
    await waitFor(() => expect(submittedNodeIds).toEqual([Q1]));

    fireEvent.keyDown(window, { key: 'Enter' });
    expect(await screen.findByText(/第 2 题（多选）/)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: '1' });
    fireEvent.keyDown(window, { key: '3' });
    expect(screen.getByRole('checkbox', { name: /f\(x\) = x\^2/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /f\(x\) = \|x\|/ })).toBeChecked();
    fireEvent.keyDown(window, { key: '1' });
    expect(screen.getByRole('checkbox', { name: /f\(x\) = x\^2/ })).not.toBeChecked();

    fireEvent.keyDown(window, { key: 'ArrowLeft', shiftKey: true });
    expect(await screen.findByText(/第 1 题（单选）/)).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'ArrowRight', shiftKey: true });
    expect(await screen.findByText(/第 2 题（多选）/)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: '?', shiftKey: true });
    const cheatDialog = await screen.findByRole('dialog');
    expect(cheatDialog).toHaveTextContent('快捷键速查');
    expect(cheatDialog).toHaveTextContent('← / → / 1–9 / ↵');
    fireEvent.keyDown(cheatDialog, { key: 'Escape' });

    act(() => { updateWorkspacePracticePreference({ keyboardShortcuts: false }); });
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(screen.getByText(/第 2 题（多选）/)).toBeInTheDocument();
    mounted.unmount();

    // F7 dedicated Judge [对]/[错] radio group verification
    const judgeId = 'q_judge_1' as NodeId;
    const judgeSpec: PublicRunSpec = {
      specId: 'spec_judge_f7', version: '1.0.0',
      nodes: [
        { nodeId: judgeId, materialRefs: [], slots: [{ slotId: SLOT_ID, itemRef: { itemId: asItemId(judgeId), version: V1 }, acceptKinds: ['scalar'] }] },
        fixture.spec.nodes[1]!,
      ],
    };
    const judgeItems = new Map(fixture.publicItems);
    judgeItems.set(`${judgeId}@${V1}`, {
      schemaVersion: 1, namespaceId: NS_ID, itemId: asItemId(judgeId), version: V1,
      kind: 'ownclass.question.judge', visibility: 'public', createdAt: '2026-12-13T00:00:00.000Z',
      publicPayload: { id: 'j-1', type: 'judge', stemMd: '第 1 题判断对错 [[]]', hintCount: 0 },
    });
    const judgeView: ProjectedView = {
      runId: 'run_judge_f7' as RunId, policyRevision: 1, deadlineRevision: 0, runCompleted: false, deadlinePassed: false,
      nodes: {
        [judgeId]: { nodeId: judgeId, active: true, unlocked: true, completed: false, hasPendingEval: false, attemptCount: 0, canStartNewAttempt: true, allowedCommands: ['submit_delivery'], attempts: [] },
        [Q2]: fixture.nodesState[Q2]!,
      },
    };
    updateWorkspacePracticePreference({ keyboardShortcuts: true });
    const judgeMount = render(
      <MemoryRouter initialEntries={['/?layout=single']}>
        <KernelAttemptWorkspace
          runId={'run_judge_f7' as RunId} namespaceId={NS_ID} principalId={STU_ID}
          spec={judgeSpec} publicItems={judgeItems} client={makeSilentClient()} initialView={judgeView}
        />
      </MemoryRouter>,
    );
    const trueRadio = await screen.findByRole('radio', { name: '对' });
    trueRadio.focus();
    const judgeArrowEv = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
    trueRadio.dispatchEvent(judgeArrowEv);
    expect(judgeArrowEv.defaultPrevented).toBe(false);
    expect(screen.queryByText(/第 1 题判断对错/)).not.toBeNull();
    expect(screen.queryByText(/第 2 题（多选）/)).toBeNull();
    judgeMount.unmount();

    const restoreTouchMedia = mockMatchMedia((q) => q === '(pointer: coarse) and (hover: none)');
    try {
      const touchRunId = 'run_w2a_touch_m2' as RunId;
      const touchMount = render(
        <MemoryRouter>
          <KernelAttemptWorkspace
            runId={touchRunId} namespaceId={NS_ID} principalId={STU_ID}
            spec={fixture.spec} publicItems={fixture.publicItems}
            client={makeSilentClient()} initialView={fixture.buildView(touchRunId)}
          />
        </MemoryRouter>,
      );
      await screen.findByText(/第 1 题（单选）/);

      const moreBtn = screen.getByRole('button', { name: '练习更多' });
      fireEvent.pointerDown(moreBtn, { button: 0, ctrlKey: false });
      expect(await screen.findByRole('menuitemcheckbox', { name: '单选自动下一题' })).toBeInTheDocument();
      expect(screen.queryByRole('menuitemcheckbox', { name: '键盘快捷键' })).toBeNull();

      fireEvent.keyDown(window, { key: 'Shift', code: 'ShiftLeft' });
      expect(await screen.findByRole('menuitemcheckbox', { name: '键盘快捷键' })).toBeInTheDocument();
      expect(screen.getByRole('menuitem', { name: '快捷键' })).toBeInTheDocument();
      touchMount.unmount();
    } finally {
      restoreTouchMedia();
    }
  });

  it('D-D6 & D-M7 & F8: 单元开卷一次性布局意图严格校验 courseId/unitId 不串单元或作业，且通过练习更多菜单切换布局后刷新保留显式选择', async () => {
    bindPracticePreferenceAccount('stu_w2a');

    const settingsView = render(<StudentPracticePreferenceSection />);
    fireEvent.click(screen.getByRole('button', { name: /整卷浏览/ }));
    fireEvent.click(screen.getByRole('radio', { name: /交卷后查看/ }));
    const shortcutSwitch = screen.getByRole('switch', { name: '键盘快捷键开关' });
    expect(shortcutSwitch).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('button', { name: '保存学习偏好' }));

    expect(getExtendedPracticePreference()).toMatchObject({
      accountId: 'stu_w2a', layout: 'list', feedback: 'after_attempt', keyboardShortcuts: true,
    });
    settingsView.unmount();

    // F8(a): Staged intent for course_A/unit_A must NOT leak onto an unrelated assignment or another unit
    stageOneTimeLaunchLayoutIntent({ layout: 'single', accountId: 'stu_w2a', courseId: 'course_A', unitId: 'unit_A' });
    expect(consumeOneTimeLaunchLayoutIntent({ runId: 'run_unrelated_assignment', accountId: 'stu_w2a' })).toBeNull();
    expect(
      consumeOneTimeLaunchLayoutIntent({ runId: 'run_other_unit', accountId: 'stu_w2a', courseId: 'course_A', unitId: 'unit_B' }),
    ).toBeNull();

    const landingData: StudentUnitLandingData = {
      courseId: 'course-1', courseName: '初二数学', unitId: 'unit-1',
      title: '一次函数图像与性质', topic: '一次函数', questionCount: 4,
      typeDistribution: { choice: 3, fill: 1 },
      practiceRecommendation: { layout: 'list', feedback: 'after_attempt' },
      summary: null, attempts: [],
    };
    const onStart = vi.fn();
    const landingMount = render(
      <MemoryRouter initialEntries={['/s/courses/course-1/units/unit-1']}>
        <KernelCourseUnitLandingView
          landing={landingData} backTo="/s/courses/course-1" backLabel="返回课程"
          onStartOrContinue={onStart} onRedo={() => {}} onViewSubmittedAttempt={() => {}}
        />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: /单题专注/ }));
    fireEvent.click(screen.getByRole('button', { name: /开始练习/ }));
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(getExtendedPracticePreference().layout).toBe('list');
    landingMount.unmount();

    const fixture = buildFourQuestionWorkspaceFixture();
    const launchedRunId = 'run_unit_launch_1' as RunId;
    const launchedWorkspace = render(
      <MemoryRouter initialEntries={['/s/courses/course-1/units/unit-1']}>
        <KernelAttemptWorkspace
          runId={launchedRunId} namespaceId={NS_ID} principalId={STU_ID}
          spec={fixture.spec} publicItems={fixture.publicItems}
          client={makeSilentClient()} initialView={fixture.buildView(launchedRunId)}
        />
      </MemoryRouter>,
    );
    expect(await screen.findByText(/第 1 题（单选）/)).toBeInTheDocument();
    expect(screen.queryByText(/第 2 题（多选）/)).toBeNull();

    // F8(b): Explicitly switch back to 'list' via MoreMenu and verify page refresh (remount) preserves 'list'
    const moreTrigger = await screen.findByRole('button', { name: '练习更多' });
    fireEvent.keyDown(moreTrigger, { key: 'Enter', code: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitemradio', { name: '列表模式' }));
    await waitFor(() => expect(screen.queryByText(/第 2 题（多选）/)).toBeInTheDocument());
    launchedWorkspace.unmount();

    const refreshedWorkspace = render(
      <MemoryRouter initialEntries={['/s/courses/course-1/units/unit-1']}>
        <KernelAttemptWorkspace
          runId={launchedRunId} namespaceId={NS_ID} principalId={STU_ID}
          spec={fixture.spec} publicItems={fixture.publicItems}
          client={makeSilentClient()} initialView={fixture.buildView(launchedRunId)}
        />
      </MemoryRouter>,
    );
    expect(await screen.findByText(/第 1 题（单选）/)).toBeInTheDocument();
    expect(screen.getByText(/第 2 题（多选）/)).toBeInTheDocument();
    expect(screen.getByText(/第 3 题（双空）/)).toBeInTheDocument();
    refreshedWorkspace.unmount();

    const nextRunId = 'run_other_assignment_2' as RunId;
    const nextWorkspace = render(
      <MemoryRouter initialEntries={['/s/assignments/asg-2']}>
        <KernelAttemptWorkspace
          runId={nextRunId} namespaceId={NS_ID} principalId={STU_ID}
          spec={fixture.spec} publicItems={fixture.publicItems}
          client={makeSilentClient()} initialView={fixture.buildView(nextRunId)}
        />
      </MemoryRouter>,
    );
    expect(await screen.findByText(/第 1 题（单选）/)).toBeInTheDocument();
    expect(screen.getByText(/第 2 题（多选）/)).toBeInTheDocument();
    nextWorkspace.unmount();
  });
});
