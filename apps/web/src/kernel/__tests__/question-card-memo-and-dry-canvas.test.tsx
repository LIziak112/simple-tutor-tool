import type { ProjectedNodeView, ProjectedView, RunId } from '@learning-kernel/core';
import type { ActiveInkStrokeSnapshot, InkKitStroke } from '@ownclass/ink-kit';
import {
  OwnClassKernelClient,
  type PublicRunSpec,
  type RunBootstrapData,
  ToolActivationController,
} from '@ownclass/web-sdk';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDryCanvasCache } from '@/features/ink/engine/canvas-stroke';
import {
  bindPracticePreferenceAccount,
  updateWorkspacePracticePreference,
} from '@/features/practice-prefs/practice-preference-store';
import { KernelAttemptWorkspace } from '@/kernel/KernelAttemptWorkspace';
import {
  KernelQuestionNodeCard,
  type KernelWorkspaceSharedProps,
  SHARED_BLOCK_REGISTRY,
  SHARED_TOOL_REGISTRY,
} from '@/kernel/KernelQuestionNodeCard';
import { buildToolPlacement } from '@/kernel/kernel-attempt-formatters';
import { TestPortalProvider } from '@/test/portal-fixture';

type NodeIdBrand = PublicRunSpec['nodes'][number]['nodeId'];
type SlotIdBrand = PublicRunSpec['nodes'][number]['slots'][number]['slotId'];
type ItemRefType = NonNullable<PublicRunSpec['nodes'][number]['slots'][number]['itemRef']>;
type ItemIdBrand = ItemRefType['itemId'];
type SemVerBrand = ItemRefType['version'];
type PublicItemFixture = RunBootstrapData['publicItems'][number];

const NS_ID = 'ns_unit4' as PublicItemFixture['namespaceId'];
const RUN_ID = 'run_unit4_1' as RunId;

function makeChoiceItem(itemId: string, stemMd: string): PublicItemFixture {
  return {
    schemaVersion: 1,
    namespaceId: NS_ID,
    itemId: itemId as ItemIdBrand,
    version: '1.0.0' as SemVerBrand,
    kind: 'ownclass.question.choice',
    visibility: 'public',
    createdAt: '2026-12-11T08:00:00.000Z',
    publicPayload: {
      id: itemId,
      type: 'choice',
      stemMd,
      hintCount: 1,
      options: ['选项 A', '选项 B'],
    },
  };
}

function makeOpenNodeView(nodeId: string): ProjectedNodeView {
  const attemptId = `att_${nodeId}` as NonNullable<ProjectedNodeView['currentOpenAttemptId']>;
  return {
    nodeId: nodeId as NodeIdBrand,
    active: true,
    unlocked: true,
    completed: false,
    hasPendingEval: false,
    canStartNewAttempt: false,
    attemptCount: 1,
    currentOpenAttemptId: attemptId,
    allowedCommands: ['submit_delivery', 'amend_delivery', 'request_hint'],
    attempts: [
      {
        attemptId,
        sequence: 1,
        deliveries: [],
      },
    ],
  };
}

function buildTwoChoiceFixture(layout: 'list' | 'single' = 'single') {
  const item1 = makeChoiceItem('item_q1', '第一题题干');
  const item2 = makeChoiceItem('item_q2', '第二题题干');
  const publicItems = new Map<string, PublicItemFixture>([
    ['item_q1@1.0.0', item1],
    ['item_q2@1.0.0', item2],
  ]);
  const spec: PublicRunSpec = {
    specId: 'spec_unit4' as PublicRunSpec['specId'],
    version: '1.0.0',
    nodes: [
      {
        nodeId: 'q_1' as NodeIdBrand,
        materialRefs: [],
        slots: [
          {
            slotId: 'response' as SlotIdBrand,
            acceptKinds: ['scalar'],
            itemRef: { itemId: 'item_q1' as ItemIdBrand, version: '1.0.0' as SemVerBrand },
          },
        ],
      },
      {
        nodeId: 'q_2' as NodeIdBrand,
        materialRefs: [],
        slots: [
          {
            slotId: 'response' as SlotIdBrand,
            acceptKinds: ['scalar'],
            itemRef: { itemId: 'item_q2' as ItemIdBrand, version: '1.0.0' as SemVerBrand },
          },
        ],
      },
    ],
  };
  const view: ProjectedView = {
    runId: RUN_ID,
    runCompleted: false,
    deadlinePassed: false,
    policyRevision: 1,
    deadlineRevision: 1,
    nodes: {
      q_1: makeOpenNodeView('q_1'),
      q_2: makeOpenNodeView('q_2'),
    } as NonNullable<ProjectedView['nodes']>,
  };
  return { spec, publicItems, view, initialEntry: `/s/runs/${RUN_ID}?layout=${layout}` };
}

afterEach(() => {
  cleanup();
  bindPracticePreferenceAccount(null);
  vi.restoreAllMocks();
});

describe('Unit 4: KernelQuestionNodeCard re-render isolation & zero-stale-closure guarantees', () => {
  it('mid-session autoNextOnChoice toggle takes effect immediately without stale workspaceDrafts closure', async () => {
    updateWorkspacePracticePreference({ autoNextOnChoice: false });
    const { spec, publicItems, view, initialEntry } = buildTwoChoiceFixture('single');
    const client = new OwnClassKernelClient({
      baseUrl: 'http://localhost',
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: true, data: null }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });

    render(
      <MemoryRouter initialEntries={[initialEntry]}>
        <TestPortalProvider>
          <KernelAttemptWorkspace
            runId={RUN_ID}
            spec={spec}
            publicItems={publicItems}
            client={client}
            initialView={view}
            feedbackMode="per_question"
          />
        </TestPortalProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText('第一题题干')).toBeInTheDocument();
    expect(screen.queryByText('第二题题干')).toBeNull();

    // 会话中途开启「单选自动下一题」，此前 React.memo 因忽略 drafts 函数引用导致旧闭包锁死 autoNextOnChoice=false
    act(() => {
      updateWorkspacePracticePreference({ autoNextOnChoice: true });
    });

    const q1Card = document.getElementById('node-q_1');
    expect(q1Card).not.toBeNull();
    fireEvent.click(within(q1Card!).getByText('选项 A'));

    expect(await screen.findByText('第二题题干')).toBeInTheDocument();
  });

  it('propagates in-flight hint:<nid> and submit:<nid> pending states and cloud draft conflict banners immediately', async () => {
    updateWorkspacePracticePreference({ autoNextOnChoice: false });
    const { spec, publicItems, view, initialEntry } = buildTwoChoiceFixture('list');

    let resolveCommand: ((res: Response) => void) | null = null;
    let triggerConflictOnQ2Put = false;

    const client = new OwnClassKernelClient({
      baseUrl: 'http://localhost',
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/commands')) {
          return new Promise<Response>((resolve) => {
            resolveCommand = resolve;
          });
        }
        if (url.includes('/drafts/q_2/') || url.includes('/answer-drafts/q_2/')) {
          if (init?.method === 'PUT' && triggerConflictOnQ2Put) {
            return Response.json({ ok: false, data: { revision: 3, value: '1' } }, { status: 409 });
          }
          if (triggerConflictOnQ2Put) {
            return Response.json({ ok: true, data: { revision: 3, value: '1' } }, { status: 200 });
          }
          return Response.json({ ok: true, data: { revision: 0, value: '' } }, { status: 200 });
        }
        if (url.includes('/drafts/') || url.includes('/answer-drafts/')) {
          if (init?.method === 'PUT') {
            return Response.json({ ok: true, data: { revision: 1, value: '0' } }, { status: 200 });
          }
          return Response.json({ ok: true, data: { revision: 0, value: '' } }, { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, data: null }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    render(
      <MemoryRouter initialEntries={[initialEntry]}>
        <TestPortalProvider>
          <KernelAttemptWorkspace
            runId={RUN_ID}
            namespaceId={NS_ID}
            principalId={'stu_1' as NonNullable<Parameters<typeof KernelAttemptWorkspace>[0]['principalId']>}
            spec={spec}
            publicItems={publicItems}
            client={client}
            initialView={view}
            feedbackMode="per_question"
          />
        </TestPortalProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText('第一题题干')).toBeInTheDocument();
    const q1Card = document.getElementById('node-q_1')!;
    const q2Card = document.getElementById('node-q_2')!;

    // 1) 点击第一题「给我一点提示」：在途期间 hint:q_1 必须立即使按钮进入 disabled 态
    const hintBtn = within(q1Card).getByRole('button', { name: /给我一点提示/ });
    expect(hintBtn).not.toBeDisabled();
    fireEvent.click(hintBtn);
    await waitFor(() => {
      expect(within(q1Card).getByRole('button', { name: /正在获取提示|给我一点提示/ })).toBeDisabled();
    });

    act(() => {
      resolveCommand?.(
        new Response(
          JSON.stringify({ ok: true, data: { view } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
      resolveCommand = null;
    });
    await waitFor(() => {
      expect(within(q1Card).getByRole('button', { name: /给我一点提示/ })).not.toBeDisabled();
    });

    // 2) 选择第一题选项并点击提交/保存修改按钮：在途期间 submit:q_1 必须立即禁用按钮并切换为「正在保存…」
    fireEvent.click(within(q1Card).getByText('选项 A'));
    const submitBtn = within(q1Card).getByRole('button', { name: /提交本题|保存修改/ });
    expect(submitBtn).not.toBeDisabled();
    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(within(q1Card).getByRole('button', { name: '正在保存…' })).toBeDisabled();
    });

    act(() => {
      resolveCommand?.(
        new Response(
          JSON.stringify({ ok: true, data: { view } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
      resolveCommand = null;
    });

    // 3) 触发第二题云端草稿 409 冲突（原地修改 DraftRow 后 redraw）：第二题必须立即渲染冲突横幅而不被旧引用吞掉
    triggerConflictOnQ2Put = true;
    fireEvent.click(within(q2Card).getByText('选项 A'));
    fireEvent.click(within(q1Card).getByText('第一题题干'));
    expect(
      await within(q2Card).findByText('其他窗口已更新云端草稿，本机改动仍保留。'),
    ).toBeInTheDocument();
  });

  it('skips sibling KernelQuestionNodeCard re-renders on other-node draft edits while immediately propagating answersReleased and cross-scope pointer locks', () => {
    const { spec, publicItems, view } = buildTwoChoiceFixture('list');
    const client = new OwnClassKernelClient({ baseUrl: 'http://localhost', fetchImpl: async () => new Response('{}') });
    const toolController = new ToolActivationController(SHARED_TOOL_REGISTRY);
    const registeredToolIds = SHARED_TOOL_REGISTRY.listAll().map((t) => t.toolId);
    const effectivePlacement = buildToolPlacement(undefined, registeredToolIds);
    const allScopeKeys = ['q_1', 'q_2'] as const;
    const changeScalarDraft = vi.fn();
    const onSelectNode = vi.fn();
    const onSaveOrderingReview = vi.fn(async () => {});
    const onSubmitOrAmendNode = vi.fn(async () => {});
    const onRequestHint = vi.fn(async () => {});
    const submittedEvidence: KernelWorkspaceSharedProps['submittedEvidence'] = { evidence: new Map(), error: false };
    const scratchFlushers = { current: new Map<string, () => Promise<boolean>>() };
    const emptySet = new Set<string>();
    const deliveredScalars: Readonly<Record<string, string>> = {};

    function makeShared(
      scalarDrafts: Readonly<Record<string, string>>,
      answersReleased = false,
    ): KernelWorkspaceSharedProps {
      return {
        runId: RUN_ID,
        localScope: undefined,
        readOnly: false,
        answersReleased,
        showCardSubmitBar: true,
        isLesson: false,
        allScopeKeys,
        deliveredScalars,
        view,
        publicItems,
        client,
        focusedNodeId: 'q_2' as NodeIdBrand,
        onSelectNode,
        toolController,
        effectivePlacement,
        companionDrafts: {},
        drafts: {
          scalarDrafts: { ...scalarDrafts },
          setScalarDrafts: () => {},
          inkDrafts: {},
          frozenInk: {},
          dirtyInkKeys: emptySet,
          dirtyInkKeysRef: { current: new Set() },
          clearNodeDirtyInk: () => {},
          draftReceipt: 'saved',
          retryDraftRead: () => {},
          retryLocalDraftWrites: () => {},
          failedDraftWrites: { current: new Map() },
          frozenInMemory: { current: new Map() },
          changeScalarDraft,
          changeInkDraft: () => {},
          prepareForPwaUpdate: async () => {},
          cloudDrafts: {
            register: () => {
              throw new Error('unused');
            },
            process: () => undefined,
            queue: () => {},
            flush: async () => ({ conflicted: false, unsettled: false }),
            flushDrafts: async () => ({ conflicted: false, unsettled: false, frozenRefs: {} }),
            resolve: () => {},
            valueAt: () => undefined,
            rows: [],
            bannerDigestByNode: {},
          },
        },
        pendingKeys: emptySet,
        scratchFlushers,
        submittedEvidence,
        orderingMap: undefined,
        reviewMap: undefined,
        onSaveOrderingReview,
        onSubmitOrAmendNode,
        onRequestHint,
      };
    }

    let q1Renders = 0;
    let q2Renders = 0;
    const origRenderBlock = SHARED_BLOCK_REGISTRY.render.bind(SHARED_BLOCK_REGISTRY);
    vi.spyOn(SHARED_BLOCK_REGISTRY, 'render').mockImplementation((ctx) => {
      if (ctx.mode === 'interactive') {
        if (ctx.item.itemId === 'item_q1') q1Renders += 1;
        if (ctx.item.itemId === 'item_q2') q2Renders += 1;
      }
      return origRenderBlock(ctx);
    });

    const entry1 = { nodeSpec: spec.nodes[0]!, idx: 0 };
    const entry2 = { nodeSpec: spec.nodes[1]!, idx: 1 };

    const Wrapper = ({ children }: { readonly children: React.ReactNode }) => (
      <MemoryRouter>
        <TestPortalProvider>{children}</TestPortalProvider>
      </MemoryRouter>
    );

    const { rerender } = render(
      <>
        <KernelQuestionNodeCard entry={entry1} inMaterialSplit={false} shared={makeShared({})} />
        <KernelQuestionNodeCard entry={entry2} inMaterialSplit={false} shared={makeShared({})} />
      </>,
      { wrapper: Wrapper },
    );

    expect(q1Renders).toBeGreaterThanOrEqual(1);
    expect(q2Renders).toBeGreaterThanOrEqual(1);

    // 修改 q_2 草稿：q_2 重渲染 1 次，兄弟题卡 q_1 必须 0 次重渲染！
    q1Renders = 0;
    q2Renders = 0;
    rerender(
      <>
        <KernelQuestionNodeCard entry={entry1} inMaterialSplit={false} shared={makeShared({ 'q_2:response': 'A' })} />
        <KernelQuestionNodeCard entry={entry2} inMaterialSplit={false} shared={makeShared({ 'q_2:response': 'A' })} />
      </>,
    );
    expect(q1Renders).toBe(0);
    expect(q2Renders).toBe(1);

    // 在 q_2 上激活非指针工具 ownclass.ai_companion：q_1 的指针互斥布尔快照未变，保持 0 次重渲染
    q1Renders = 0;
    act(() => {
      toolController.activate('q_2', 'ownclass.ai_companion');
    });
    expect(q1Renders).toBe(0);

    // 在 q_2 上激活指针工具 ownclass.scratchpad：q_1 的 hasOtherScopePointerActive 翻转为 true，立即精确重渲染 1 次
    act(() => {
      toolController.activate('q_2', 'ownclass.scratchpad');
    });
    expect(q1Renders).toBe(1);

    // 切换 answersReleased：两题均立即重渲染
    q1Renders = 0;
    q2Renders = 0;
    rerender(
      <>
        <KernelQuestionNodeCard entry={entry1} inMaterialSplit={false} shared={makeShared({ 'q_2:response': 'A' }, true)} />
        <KernelQuestionNodeCard entry={entry2} inMaterialSplit={false} shared={makeShared({ 'q_2:response': 'A' }, true)} />
      </>,
    );
    expect(q1Renders).toBe(1);
    expect(q2Renders).toBe(1);
  });
});

describe('Unit 4: Shared active-only DryCanvasCache (zero idle offscreen Retina VRAM)', () => {
  function installMockCanvas2d(canvas: HTMLCanvasElement) {
    const ops: string[] = [];
    const ctx = {
      save: () => {},
      restore: () => {},
      clearRect: () => {
        ops.push('clearRect');
      },
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      stroke: () => {
        ops.push('stroke');
      },
      arc: () => {},
      fill: () => {
        ops.push('fill');
      },
      drawImage: () => {
        ops.push('drawImage');
      },
      strokeStyle: '#000',
      fillStyle: '#000',
      lineWidth: 2,
      lineCap: 'round',
      lineJoin: 'round',
      globalAlpha: 1,
    };
    Object.defineProperty(canvas, 'getContext', {
      configurable: true,
      value: () => ctx,
    });
    return { ops };
  }

  const SAMPLE_STROKES: readonly InkKitStroke[] = [
    {
      strokeId: 's_1',
      tool: 'pen',
      color: '#1f2328',
      width: 2.5,
      points: [
        { x: 10, y: 10, pressure: 0.5, timestampMs: 0 },
        { x: 80, y: 40, pressure: 0.6, timestampMs: 16 },
      ],
    },
    {
      strokeId: 's_2',
      tool: 'pen',
      color: '#1f2328',
      width: 2.5,
      points: [
        { x: 100, y: 20, pressure: 0.5, timestampMs: 0 },
        { x: 160, y: 90, pressure: 0.6, timestampMs: 16 },
      ],
    },
  ];

  const SAMPLE_ACTIVE: ActiveInkStrokeSnapshot = {
    strokeId: 's_live',
    tool: 'pen',
    color: '#1f2328',
    width: 2.5,
    layoutRevision: 0,
    points: [
      { x: 200, y: 50, pressure: 0.5, timestampMs: 0 },
      { x: 220, y: 60, pressure: 0.6, timestampMs: 8 },
    ],
    transientPoints: [{ x: 230, y: 65, pressure: 0.6, timestampMs: 12 }],
  };

  it('allocates zero offscreen canvases when idle, shares at most 1 offscreen canvas during active drawing, and frees backing store on lift/dispose', () => {
    const createdOffscreen: HTMLCanvasElement[] = [];
    const origCreateElement = document.createElement.bind(document);

    const pad1 = origCreateElement('canvas');
    pad1.width = 2000;
    pad1.height = 800;
    const pad1Log = installMockCanvas2d(pad1);

    const pad2 = origCreateElement('canvas');
    pad2.width = 2000;
    pad2.height = 800;
    const pad2Log = installMockCanvas2d(pad2);

    vi.spyOn(document, 'createElement').mockImplementation((tagName: string, options?: ElementCreationOptions) => {
      const el = origCreateElement(tagName, options);
      if (tagName.toLowerCase() === 'canvas') {
        installMockCanvas2d(el as HTMLCanvasElement);
        createdOffscreen.push(el as HTMLCanvasElement);
      }
      return el;
    });

    const cache1 = createDryCanvasCache();
    const cache2 = createDryCanvasCache();

    // 1) 静息渲染（activeStroke === null）：直接绘制到目标画布，0 张离屏画布分配！
    cache1.draw(pad1, SAMPLE_STROKES, null, 400);
    cache2.draw(pad2, SAMPLE_STROKES, null, 400);
    expect(createdOffscreen).toHaveLength(0);
    expect(pad1Log.ops.filter((op) => op === 'stroke')).toHaveLength(2);
    expect(pad2Log.ops.filter((op) => op === 'stroke')).toHaveLength(2);

    // 2) 落笔连写多帧（activeStroke !== null）：全应用仅借用 1 张共享离屏干画布，历史干笔画只栅格化 1 次，后续帧走 O(1) drawImage
    pad1Log.ops.length = 0;
    cache1.draw(pad1, SAMPLE_STROKES, SAMPLE_ACTIVE, 400);
    expect(createdOffscreen).toHaveLength(1);
    const sharedScratch = createdOffscreen[0]!;
    expect(sharedScratch.width).toBe(2000);
    expect(sharedScratch.height).toBe(800);
    expect(pad1Log.ops).toContain('drawImage');
    expect(pad1Log.ops.filter((op) => op === 'stroke')).toHaveLength(1);

    pad1Log.ops.length = 0;
    cache1.draw(pad1, SAMPLE_STROKES, SAMPLE_ACTIVE, 400);
    expect(createdOffscreen).toHaveLength(1);
    expect(pad1Log.ops).toEqual(['clearRect', 'drawImage', 'stroke']);

    // 3) 抬笔落盘（activeStroke === null）：立即释放共享离屏干画布像素缓冲（width=0, height=0），闲置显存归零
    cache1.draw(pad1, SAMPLE_STROKES, null, 400);
    expect(sharedScratch.width).toBe(0);
    expect(sharedScratch.height).toBe(0);

    // 4) 第二张画布落笔：复用同一张共享离屏画布，dispose 时同样归零
    cache2.draw(pad2, SAMPLE_STROKES, SAMPLE_ACTIVE, 400);
    expect(createdOffscreen).toHaveLength(1);
    expect(sharedScratch.width).toBe(2000);
    cache2.dispose();
    expect(sharedScratch.width).toBe(0);
    expect(sharedScratch.height).toBe(0);
  });

  it('always invokes live onCommandComplete, accountId, and baseUrl after parent rerenders despite KernelQuestionNodeCard memoization', async () => {
    updateWorkspacePracticePreference({ autoNextOnChoice: false });
    bindPracticePreferenceAccount('acc_initial');
    const { spec, publicItems, view } = buildTwoChoiceFixture('list');

    const putUrls: string[] = [];
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init?.method === 'PUT' && url.includes('/review-facts/')) {
        putUrls.push(url);
        return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
      }
      if (url.includes('/review-facts')) {
        return new Response(JSON.stringify({ ok: true, data: { questions: [] } }), { status: 200 });
      }
      return origFetch(input, init);
    });

    const client = new OwnClassKernelClient({
      baseUrl: 'http://localhost',
      fetchImpl: async () => Response.json({ ok: true, data: null }),
    });
    vi.spyOn(client, 'executeCommand').mockResolvedValue({
      ok: true,
      value: {
        view: {
          ...view,
          projectionVersion: {
            restoreIncarnation: 1,
            runSeq: 2,
            policyRevision: 1,
            deadlineRevision: 1,
            authContextEpoch: 1,
          },
        },
      } as never,
    });

    const completeCalls: string[] = [];
    const { rerender } = render(
      <MemoryRouter initialEntries={[`/s/runs/${RUN_ID}?layout=list`]}>
        <TestPortalProvider>
          <KernelAttemptWorkspace
            runId={RUN_ID}
            spec={spec}
            publicItems={publicItems}
            client={client}
            initialView={view}
            baseUrl="http://old-host"
            feedbackMode="per_question"
            onCommandComplete={() => completeCalls.push('complete_v1')}
          />
        </TestPortalProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText('第一题题干')).toBeInTheDocument();

    act(() => {
      bindPracticePreferenceAccount('acc_switched');
    });
    rerender(
      <MemoryRouter initialEntries={[`/s/runs/${RUN_ID}?layout=list`]}>
        <TestPortalProvider>
          <KernelAttemptWorkspace
            runId={RUN_ID}
            spec={spec}
            publicItems={publicItems}
            client={client}
            initialView={view}
            baseUrl="http://new-host"
            feedbackMode="per_question"
            onCommandComplete={() => completeCalls.push('complete_v2')}
          />
        </TestPortalProvider>
      </MemoryRouter>,
    );

    const q1Card = document.getElementById('node-q_1')!;
    fireEvent.click(within(q1Card).getByRole('button', { name: /给我一点提示/ }));
    await waitFor(() => expect(completeCalls).toEqual(['complete_v2']));

    act(() => {
      bindPracticePreferenceAccount('acc_v3');
    });
    rerender(
      <MemoryRouter initialEntries={[`/s/runs/${RUN_ID}?layout=list`]}>
        <TestPortalProvider>
          <KernelAttemptWorkspace
            runId={RUN_ID}
            spec={spec}
            publicItems={publicItems}
            client={client}
            initialView={view}
            baseUrl="http://v3-host"
            feedbackMode="per_question"
            onCommandComplete={() => completeCalls.push('complete_v3')}
          />
        </TestPortalProvider>
      </MemoryRouter>,
    );

    const moreBtn = within(q1Card).getByRole('button', { name: '第 1 题更多' });
    fireEvent.keyDown(moreBtn, { key: 'Enter' });
    fireEvent.click(await screen.findByText('标记待检查'));
    const flaggedStorageKeys = Object.keys(window.localStorage).filter((k) =>
      k.startsWith('ownclass:attempt-flagged:'),
    );
    expect(flaggedStorageKeys.some((k) => k.includes('acc_v3'))).toBe(true);

    rerender(
      <MemoryRouter initialEntries={[`/s/runs/${RUN_ID}?layout=list`]}>
        <TestPortalProvider>
          <KernelAttemptWorkspace
            runId={RUN_ID}
            spec={spec}
            publicItems={publicItems}
            client={client}
            initialView={view}
            baseUrl="http://v4-host"
            feedbackMode="per_question"
            onCommandComplete={() => completeCalls.push('complete_v4')}
          />
        </TestPortalProvider>
      </MemoryRouter>,
    );

    fireEvent.keyDown(moreBtn, { key: 'Enter' });
    fireEvent.click(await screen.findByText('标记不会（进错题本）'));
    await waitFor(() => expect(putUrls).toHaveLength(1));
    expect(putUrls[0]).toContain('http://v4-host');
  });
});
