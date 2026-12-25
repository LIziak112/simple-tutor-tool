// @vitest-environment jsdom
import type {
  ActorOpaqueId, AttemptId, DeliveryFact, DeliveryId, ItemId, ItemVersion,
  NamespaceId, NodeId, OperationId, PrincipalId, ProjectedNodeView, ProjectedView, RunId, SlotId,
} from '@learning-kernel/core';
import { OwnClassKernelClient, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAttemptReadingPositionMemory } from '@/features/practice-prefs/attempt-reading-position-store';
import {
  bindPracticePreferenceAccount, getExtendedPracticePreference, getPracticePreference,
  savePracticePreference, updateWorkspacePracticePreference,
} from '@/features/practice-prefs/practice-preference-store';
import { runIdToUuid } from '@/lib/uuid';
import { createTestRuntime, TestPortalProvider } from '@/test/portal-fixture';
import { KernelStudentAssignmentAttemptPage } from '../KernelAssignmentPage.js';
import { KernelAttemptTimerPill } from '../KernelAttemptTimerPill.js';
import { inkDraftVault, resetInkDraftVaultForTest } from '../ink-vault/ink-draft-vault.js';
import { draftStorageKey } from '../kernel-draft-journal.js';
import { KernelAttemptWorkspace, resolveValidatedLocalScope } from '../KernelAttemptWorkspace.js';
import { KernelRunPage } from '../KernelRunPage.js';
import { KernelStudentAttemptPage } from '../KernelStudentAttemptPage.js';

const RUN_ID = 'run_track2_shell' as RunId;
const NS_ID = 'ns_track2' as NamespaceId;
const STU_ID = 'stu_track2' as PrincipalId;
const SLOT_ID = 'response' as SlotId;
const V1 = '1.0.0' as ItemVersion;
const DIGEST = `sha256:jcs-v1:${'e'.repeat(64)}` as DeliveryFact['payloadHash'];
const Q1 = 'q_1' as NodeId;
const Q2 = 'q_2' as NodeId;
const Q3 = 'q_3' as NodeId;
const asItemId = (id: string) => id as ItemId;

function buildThreeQuestionFixture(options?: {
  readonly q1SubmittedIncorrect?: boolean;
  readonly q3Submitted?: boolean;
  readonly q1HintCount?: number;
}) {
  const spec: PublicRunSpec = {
    specId: 'spec_track2_shell', version: '1.0.0',
    nodes: [Q1, Q2, Q3].map((id) => ({
      nodeId: id, materialRefs: [],
      slots: [{ slotId: SLOT_ID, itemRef: { itemId: asItemId(id), version: V1 }, acceptKinds: ['scalar'] }],
    })),
  };

  const mkItem = (id: string, kind: string, payload: Record<string, unknown>): RunBootstrapData['publicItems'][number] => ({
    schemaVersion: 1, namespaceId: NS_ID, itemId: asItemId(id), version: V1, kind,
    visibility: 'public', publicPayload: payload, createdAt: '2026-12-09T00:00:00.000Z',
  });

  const publicItemsList: RunBootstrapData['publicItems'] = [
    mkItem(Q1, 'ownclass.question.choice', {
      id: 'q-1', type: 'choice', difficulty: 2, knowledge: ['一次函数'],
      stemMd: '第一题题干：选择斜率为正的直线。', options: ['y = -x', 'y = 2x + 1'], hintCount: options?.q1HintCount ?? 0,
    }),
    mkItem(Q2, 'ownclass.question.fill', {
      id: 'q-2', type: 'fill', difficulty: 2, knowledge: ['截距'],
      stemMd: '第二题题干：直线与 y 轴交点纵坐标。', hintCount: 0,
    }),
    mkItem(Q3, 'ownclass.question.choice', {
      id: 'q-3', type: 'choice', difficulty: 3, knowledge: ['单调性'],
      stemMd: '第三题题干：判断函数增减性。', options: ['递增', '递减'], hintCount: 0,
    }),
  ];
  const publicItems = new Map(publicItemsList.map((item) => [`${item.itemId}@${item.version}`, item]));

  const mkDeliveredNode = (
    nodeId: NodeId, payload: DeliveryFact['entries'][number]['payload'], runSeq: number, outcome?: 'correct' | 'incorrect',
  ): ProjectedNodeView => {
    const attId = `att_${nodeId}` as AttemptId;
    const fact: DeliveryFact = {
      envelopeVersion: 1, payloadVersion: 1, kind: 'delivery', factId: `del_${nodeId}_${runSeq}` as DeliveryId,
      runSeq, runId: RUN_ID, operationId: `op_${nodeId}_${runSeq}` as OperationId, payloadHash: DIGEST,
      actorOpaqueId: 'opq_stu' as ActorOpaqueId, actorKind: 'human', recordedAt: '2026-12-09T01:00:00.000Z',
      nodeId, attemptId: attId, isPostReveal: false, entries: [{ slotId: SLOT_ID, payload }],
    };
    return {
      nodeId, active: true, unlocked: true, completed: true, hasPendingEval: false,
      attemptCount: 1, canStartNewAttempt: true, allowedCommands: ['submit_delivery'],
      attempts: [{ attemptId: attId, sequence: 1, deliveries: [fact] }],
      ...(outcome ? { feedback: { verdictFields: { outcome }, assets: {} } } : {}),
    };
  };

  const mkOpenNode = (nodeId: NodeId, extraAllowed: readonly ProjectedNodeView['allowedCommands'][number][] = []): ProjectedNodeView => ({
    nodeId, active: true, unlocked: true, completed: false, hasPendingEval: false,
    attemptCount: 0, canStartNewAttempt: true, allowedCommands: ['submit_delivery', ...extraAllowed], attempts: [],
  });

  let runSeq = 1;
  const nodesState: Record<string, ProjectedNodeView> = {
    [Q1]: options?.q1SubmittedIncorrect
      ? mkDeliveredNode(Q1, { kind: 'scalar', value: 'A' }, ++runSeq, 'incorrect')
      : mkOpenNode(Q1, (options?.q1HintCount ?? 0) > 0 ? ['request_hint'] : []),
    [Q2]: mkOpenNode(Q2),
    [Q3]: options?.q3Submitted ? mkDeliveredNode(Q3, { kind: 'scalar', value: 'A' }, ++runSeq) : mkOpenNode(Q3),
  };

  const buildView = (): ProjectedView => ({
    runId: RUN_ID, policyRevision: 1, deadlineRevision: 1,
    runCompleted: Object.values(nodesState).every((n) => n.completed), deadlinePassed: false,
    projectionVersion: { restoreIncarnation: 1, runSeq, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 },
    nodes: { ...nodesState },
  });

  return { spec, publicItemsList, publicItems, nodesState, mkDeliveredNode, buildView, nextSeq: () => ++runSeq };
}

beforeEach(() => {
  localStorage.clear();
  clearAttemptReadingPositionMemory();
  bindPracticePreferenceAccount(null);
  updateWorkspacePracticePreference({ layout: null, keyboardShortcuts: true, autoNextOnChoice: false });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

afterEach(() => {
  cleanup();
  resetInkDraftVaultForTest();
  localStorage.clear();
  clearAttemptReadingPositionMemory();
  bindPracticePreferenceAccount(null);
  updateWorkspacePracticePreference({ layout: null, keyboardShortcuts: true, autoNextOnChoice: false });
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('子轨道 2 做题工作台外壳契约测试', () => {
  it('恢复主存储键 strict v1 四字段与独立伴生键 autoNextOnChoice，支持跨标签同步与单选自动切下一题', async () => {
    bindPracticePreferenceAccount('stu-pref');
    savePracticePreference({ layout: 'single', feedback: 'per_question', keyboardShortcuts: false, autoNextOnChoice: true });

    const prefKey = `ownclass:practice-pref:${JSON.stringify([location.origin, 'student', 'stu-pref'])}`;
    const autoNextKey = `ownclass:practice-auto-next:${JSON.stringify([location.origin, 'student', 'stu-pref'])}`;

    expect(JSON.parse(localStorage.getItem(prefKey) ?? '{}')).toEqual({
      version: 1, layout: 'single', feedback: 'per_question', keyboardShortcuts: false,
    });
    expect(JSON.parse(localStorage.getItem(autoNextKey) ?? 'false')).toBe(true);
    expect(getPracticePreference()).toEqual({ accountId: 'stu-pref', feedback: 'per_question' });
    expect(getExtendedPracticePreference()).toEqual({
      accountId: 'stu-pref', layout: 'single', feedback: 'per_question', keyboardShortcuts: false, autoNextOnChoice: true,
    });

    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: autoNextKey, newValue: 'false', storageArea: localStorage }));
    });
    expect(getExtendedPracticePreference().autoNextOnChoice).toBe(false);

    savePracticePreference({ autoNextOnChoice: true });
    const fixture = buildThreeQuestionFixture();
    const client = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async () => Response.json({ ok: true, data: { revision: 1, value: null }, value: { acceptedCount: 0 } }),
    });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, data: { questions: [] } })));

    render(
      <MemoryRouter>
        <KernelAttemptWorkspace runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID}
          spec={fixture.spec} publicItems={fixture.publicItems} client={client} initialView={fixture.buildView()} />
      </MemoryRouter>,
    );

    expect(await screen.findByText(/第一题题干/)).toBeInTheDocument();
    expect(screen.queryByText(/第二题题干/)).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: /y = 2x \+ 1/ }));
    expect(await screen.findByText(/第二题题干/)).toBeInTheDocument();
    expect(screen.queryByText(/第一题题干/)).toBeNull();
  });

  it('① 支持 single/list 双布局切换、左右方向键切题（输入框聚焦防误切）与按需模态答题卡 7 维状态筛选', async () => {
    bindPracticePreferenceAccount('stu-1');
    const fixture = buildThreeQuestionFixture({ q1SubmittedIncorrect: true });
    const attemptId = runIdToUuid(RUN_ID);
    const reviewFactWrites: Array<{ url: string; body: unknown }> = [];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/api/student/attempts/${attemptId}/review-facts`) && (!init?.method || init.method === 'GET')) {
        return Response.json({
          ok: true,
          data: {
            questions: [Q1, Q2, Q3].map((nid, idx) => ({
              nodeId: nid, questionNo: idx + 1, stemMd: `Q${idx + 1}`, studentFlag: null, canFlag: true, canCorrect: false, correction: null,
            })),
          },
        });
      }
      if (url.includes(`/api/student/attempts/${attemptId}/review-facts/`) && init?.method === 'PUT') {
        reviewFactWrites.push({ url, body: JSON.parse(String(init.body ?? '{}')) });
        return Response.json({ ok: true, data: null });
      }
      return Response.json({ ok: true, data: { tasks: [], nextCursor: null }, value: { items: {} } });
    }));

    const client = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async () => Response.json({ ok: true, data: { revision: 0, value: null }, value: { acceptedCount: 0 } }),
    });

    render(
      <MemoryRouter>
        <KernelAttemptWorkspace runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID}
          spec={fixture.spec} publicItems={fixture.publicItems} client={client} initialView={fixture.buildView()} />
      </MemoryRouter>,
    );

    expect(await screen.findByText(/第一题题干/)).toBeInTheDocument();
    expect(screen.getByText(/第二题题干/)).toBeInTheDocument();
    expect(screen.getByText(/第三题题干/)).toBeInTheDocument();

    // 桌面端移除常驻窄左栏挤压，按需通过顶栏/底栏按钮呼出居中模态答题卡
    expect(screen.queryByRole('complementary', { name: '答题定位' })).toBeNull();
    expect(screen.queryByRole('dialog', { name: '答题卡' })).toBeNull();
    expect(screen.getByRole('button', { name: '打开答题卡' })).toHaveAttribute('aria-expanded', 'false');

    const moreBtn = screen.getByRole('button', { name: '练习更多' });
    fireEvent.pointerDown(moreBtn, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitemradio', { name: '单题模式' }));
    expect(screen.getByText(/第一题题干/)).toBeInTheDocument();
    expect(screen.queryByText(/第二题题干/)).toBeNull();

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(await screen.findByText(/第二题题干/)).toBeInTheDocument();

    const fillInput = screen.getByRole('textbox');
    fillInput.focus();
    fireEvent.keyDown(fillInput, { key: 'ArrowLeft', bubbles: true });
    fireEvent.keyDown(fillInput, { key: 'ArrowRight', bubbles: true });
    expect(screen.getByText(/第二题题干/)).toBeInTheDocument();

    fireEvent.pointerDown(screen.getByRole('button', { name: '第 2 题更多' }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: '标记待检查' }));
    expect(screen.getByLabelText('待检查')).toBeInTheDocument();

    fillInput.blur();
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(await screen.findByText(/第三题题干/)).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByRole('button', { name: '第 3 题更多' }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: '标记不会（进错题本）' }));
    await waitFor(() => expect(reviewFactWrites).toHaveLength(1));
    expect(reviewFactWrites[0]).toEqual({
      url: `/api/student/attempts/${attemptId}/review-facts/${Q3}`,
      body: { kind: 'flag', flag: 'unsure' },
    });

    fireEvent.click(screen.getByRole('button', { name: /^答题卡/ }));
    const dialog = screen.getByRole('dialog', { name: '答题卡' });
    const filterGroup = within(dialog).getByRole('group', { name: '答题卡状态筛选' });
    for (const tab of [/全部/, /未答/, /部分作答/, /已答/, /待检查/, /不会/, /错题或待批/]) {
      expect(within(filterGroup).getByRole('button', { name: tab })).toBeInTheDocument();
    }

    const gridButtons = () => within(within(dialog).getByRole('group', { name: '答题卡题号网格' })).getAllByRole('button');
    expect(gridButtons()).toHaveLength(3);
    expect(gridButtons()[0]?.className).toContain('min-h-11');
    expect(gridButtons()[0]?.className).toContain('min-w-11');

    fireEvent.click(within(filterGroup).getByRole('button', { name: /^未答/ }));
    expect(gridButtons().map((b) => b.textContent?.replace('?', '').trim())).toEqual(['2', '3']);
    fireEvent.click(within(filterGroup).getByRole('button', { name: /^已答/ }));
    expect(gridButtons().map((b) => b.textContent?.trim())).toEqual(['1']);
    fireEvent.click(within(filterGroup).getByRole('button', { name: /^待检查/ }));
    expect(gridButtons().map((b) => b.textContent?.trim())).toEqual(['2']);
    fireEvent.click(within(filterGroup).getByRole('button', { name: /^不会/ }));
    expect(gridButtons().map((b) => b.textContent?.replace('?', '').trim())).toEqual(['3']);
    fireEvent.click(within(filterGroup).getByRole('button', { name: /^错题或待批/ }));
    expect(gridButtons().map((b) => b.textContent?.trim())).toEqual(['1']);

    fireEvent.click(gridButtons()[0]!);
    expect(screen.queryByRole('dialog', { name: '答题卡' })).toBeNull();
    expect(await screen.findByText(/第一题题干/)).toBeInTheDocument();
  });

  it('② visualViewport 软键盘收缩且输入聚焦时写入 data-keyboard-open="true"，并支持 >20 题长卷视口懒挂载与脏草稿保活', async () => {
    const listeners = new Set<() => void>();
    const mockViewport = {
      width: 1024, height: 800,
      addEventListener: (_type: string, cb: () => void) => listeners.add(cb),
      removeEventListener: (_type: string, cb: () => void) => listeners.delete(cb),
    };
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true, writable: true });
    Object.defineProperty(window, 'visualViewport', { value: mockViewport, configurable: true });

    const observedOptions: IntersectionObserverInit[] = [];
    class MockIntersectionObserver implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin: string;
      readonly thresholds = [0];
      constructor(_cb: IntersectionObserverCallback, init?: IntersectionObserverInit) {
        this.rootMargin = init?.rootMargin ?? '';
        if (init) observedOptions.push(init);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords(): IntersectionObserverEntry[] { return []; }
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, data: { questions: [] } })));

    const longNodes = Array.from({ length: 24 }, (_, idx) => {
      const nid = `long_q_${idx + 1}` as NodeId;
      return {
        nodeId: nid, materialRefs: [],
        slots: [{ slotId: SLOT_ID, itemRef: { itemId: asItemId(nid), version: V1 }, acceptKinds: ['scalar'] as const }],
      };
    });
    const longSpec: PublicRunSpec = { specId: 'long_spec', version: '1.0.0', nodes: longNodes };
    const longItems = new Map<string, RunBootstrapData['publicItems'][number]>(
      longNodes.map((n, idx) => [
        `${n.nodeId}@1.0.0`,
        {
          schemaVersion: 1, namespaceId: NS_ID, itemId: asItemId(n.nodeId), version: V1,
          kind: 'ownclass.question.fill', visibility: 'public',
          publicPayload: { id: n.nodeId, type: 'fill', stemMd: `长卷第${idx + 1}题`, hintCount: 0 },
          createdAt: '2026-12-09T00:00:00.000Z',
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
    const client = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async () => Response.json({ ok: true, data: { revision: 0, value: null }, value: { acceptedCount: 0 } }),
    });

    const { container } = render(
      <MemoryRouter>
        <KernelAttemptWorkspace runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID}
          spec={longSpec} publicItems={longItems} client={client} initialView={longView} />
      </MemoryRouter>,
    );

    await screen.findByText('长卷第1题');
    expect(observedOptions[0]?.rootMargin).toBe('600px 0px');
    expect(container.querySelectorAll('[data-lazy-placeholder]').length).toBeGreaterThan(10);

    const workspaceRoot = container.querySelector('[data-slot="kernel-attempt-workspace"]') as HTMLElement;
    expect(workspaceRoot).not.toHaveAttribute('data-keyboard-open');

    act(() => { mockViewport.height = 460; for (const cb of listeners) cb(); });
    expect(workspaceRoot).not.toHaveAttribute('data-keyboard-open');

    const firstInput = screen.getAllByRole('textbox')[0]!;
    act(() => { firstInput.focus(); fireEvent.focusIn(firstInput); for (const cb of listeners) cb(); });
    expect(workspaceRoot).toHaveAttribute('data-keyboard-open', 'true');

    act(() => { mockViewport.height = 800; for (const cb of listeners) cb(); });
    expect(workspaceRoot).not.toHaveAttribute('data-keyboard-open');
  });

  it('③ 含「1 题已填未交草稿 + 1 题留空 + 1 题待检查」点交卷：先刷盘脏草稿 → 弹窗列题号确认 → 留空发 explicit_blank → 调 onSubmitAttempt', async () => {
    const fixture = buildThreeQuestionFixture({ q3Submitted: true });
    const commandLog: Array<{ nodeId: string; entries: readonly { slotId: string; payload: { kind: string; value?: string } }[] }> = [];

    const client = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async (input, init) => {
        const url = new URL(String(input), 'http://kernel.test');
        if (url.pathname.endsWith('/commands') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as {
            nodeId: NodeId; entries: readonly { slotId: SlotId; payload: DeliveryFact['entries'][number]['payload'] }[];
          };
          commandLog.push({ nodeId: body.nodeId, entries: body.entries as readonly { slotId: string; payload: { kind: string; value?: string } }[] });
          fixture.nodesState[body.nodeId] = fixture.mkDeliveredNode(body.nodeId, body.entries[0]!.payload, fixture.nextSeq());
          return Response.json({ ok: true, value: { fact: null, view: fixture.buildView() } });
        }
        if (url.pathname.includes('/answer-drafts/') && init?.method === 'PUT') {
          const draftBody = JSON.parse(String(init.body)) as { expectedRevision: number; value: unknown };
          return Response.json({ ok: true, data: { revision: draftBody.expectedRevision + 1, value: draftBody.value } });
        }
        return Response.json({ ok: true, data: { revision: 0, value: null }, value: { acceptedCount: 0 } });
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: true, data: { questions: [] } })));

    const onSubmitAttempt = vi.fn(async () => undefined);
    render(
      <MemoryRouter>
        <KernelAttemptWorkspace runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID}
          spec={fixture.spec} publicItems={fixture.publicItems} client={client}
          initialView={fixture.buildView()} onSubmitAttempt={onSubmitAttempt} />
      </MemoryRouter>,
    );

    await screen.findByText(/第一题题干/);
    fireEvent.click(screen.getByRole('radio', { name: /y = 2x \+ 1/ }));
    const card3 = document.getElementById(`node-${Q3}`)!;
    fireEvent.pointerDown(within(card3).getByRole('button', { name: '第 3 题更多' }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: '标记待检查' }));

    const submitBtn = screen.getByRole('button', { name: '交卷' });
    expect(submitBtn).toBeEnabled();
    fireEvent.click(submitBtn);

    const confirmDialog = await screen.findByRole('dialog');
    expect(confirmDialog).toHaveTextContent('第 2 题尚未作答，第 3 题标为待检查，确认现在交卷吗？');
    expect(commandLog).toEqual([{ nodeId: Q1, entries: [{ slotId: SLOT_ID, payload: { kind: 'scalar', value: 'B' } }] }]);
    expect(onSubmitAttempt).not.toHaveBeenCalled();

    fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认交卷' }));
    await waitFor(() => expect(onSubmitAttempt).toHaveBeenCalledTimes(1));
    expect(commandLog).toHaveLength(2);
    expect(commandLog[1]).toEqual({ nodeId: Q2, entries: [{ slotId: SLOT_ID, payload: { kind: 'explicit_blank' } }] });
  });

  function directRun(start: 'NOT_STARTED' | 'LOCKED_EXPIRED' | 'SUBMITTED_FROZEN' | 'RELEASED') {
    const fixture = buildThreeQuestionFixture({ q3Submitted: start !== 'NOT_STARTED' });
    const reads: unknown[] = [];
    const writes: string[] = [];
    const boots: string[] = [];
    let extended = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      const phase = extended ? 'IN_PROGRESS' : start;
      if (path === '/view/interaction') {
        reads.push([init?.method, JSON.parse(String(init?.body))]);
        return Response.json({
          runId: RUN_ID, phase, effectiveReleased: phase === 'RELEASED',
          allowedCommands: phase === 'NOT_STARTED' ? ['begin'] : extended ? ['attempt'] : [],
          question: phase === 'NOT_STARTED' ? null : fixture.publicItemsList[0]?.publicPayload,
        });
      }
      if (path === `/api/kernel/runs/${RUN_ID}/bootstrap`) {
        boots.push(phase);
        const view = fixture.buildView();
        if (!view.nodes || !view.nodes[Q1] || !view.nodes[Q2] || !view.nodes[Q3]) {
          throw new Error('直链测试的作答视图必须包含三道题。');
        }
        const nodes = Object.fromEntries(Object.entries(view.nodes).map(([id, node]) => [id, extended ? node : {
          ...node, canStartNewAttempt: false, allowedCommands: [],
        }]));
        const deadlineRevision = extended ? 2 : 1;
        return Response.json({ ok: true, value: {
          runId: RUN_ID, namespaceId: NS_ID, principalId: STU_ID, learnerOpaqueId: 'opq_1', originErasureSeq: 0,
          spec: fixture.spec, publicItems: fixture.publicItemsList,
          initialView: {
            ...view, nodes, deadlineRevision, projectionVersion: { ...view.projectionVersion, deadlineRevision },
            runCompleted: phase === 'SUBMITTED_FROZEN' || phase === 'RELEASED', deadlinePassed: phase === 'LOCKED_EXPIRED',
          },
        } });
      }
      if (init?.method && init.method !== 'GET' &&
        !['/portal/query', '/api/kernel/telemetry'].includes(path)) writes.push(path);
      if (path.includes('/answer-drafts/')) return Response.json({ ok: true, value: { revision: 0, value: null } });
      return Response.json({ ok: true, data: { revision: 0, value: null }, value: { items: {} } });
    }));
    render(
      <TestPortalProvider><MemoryRouter initialEntries={['/s/runs/' + RUN_ID]}><Routes>
        <Route path="/s/runs/:runId" element={
          <KernelRunPage portal="student" headerTitle="函数练习" backHref="/s/tasks" backLabel="返回练习列表"
            onSubmitAttempt={async () => { writes.push('交卷'); }} />
        } />
        <Route path="/s/tasks" element={<p>我的练习列表</p>} />
      </Routes></MemoryRouter></TestPortalProvider>,
    );
    return { reads, writes, boots, extend: () => { extended = true; } };
  }

  it('K07 未开场直链明确练习标题并可原路返回，只有一次只读查询', async () => {
    const page = directRun('NOT_STARTED');
    expect(await screen.findByRole('button', { name: '开始作答' })).toBeEnabled();
    expect(page.reads).toEqual([['POST', { run: RUN_ID }]]);
    expect(page.writes).toEqual([]);
    expect(page.boots).toEqual([]);
    expect(screen.queryByText(/第一题题干/)).toBeNull();
    expect.soft(screen.queryByText('函数练习')).toBeInTheDocument();
    const back = screen.getByRole('link', { name: '返回练习列表' });
    expect(back).toHaveAttribute('href', '/s/tasks');
    fireEvent.click(back);
    expect(await screen.findByText('我的练习列表')).toBeInTheDocument();
    expect(page.writes).toEqual([]);
    expect(page.boots).toEqual([]);
  });

  it('K07 已有题面的过期卷只读，不误报交卷，刷新后仍需真实延期才可续写原稿', async () => {
    resetInkDraftVaultForTest();
    const scope = resolveValidatedLocalScope({ namespaceId: NS_ID, principalId: STU_ID, runId: RUN_ID })!;
    const key = draftStorageKey(scope, 'scalar', Q2 + ':' + SLOT_ID);
    await inkDraftVault.ensureHydrated();
    await inkDraftVault.writeStrict(key, JSON.stringify('17'));
    const page = directRun('LOCKED_EXPIRED');
    await screen.findByText(/第二题题干/);
    const notice = screen.getByText('作答已截止，目前只能查看。老师延期后可刷新状态。');
    expect(notice).toHaveAttribute('role', 'status');
    const header = screen.getByRole('banner');
    expect.soft(within(header).queryByText('作答已截止 · 只读')?.closest('[role="status"]')).toBeTruthy();
    expect(screen.getByRole('textbox')).toBeDisabled();
    expect(screen.queryByRole('button', { name: '交卷' })).toBeNull();
    expect.soft(document.body.textContent).not.toContain('已交卷');
    fireEvent.click(screen.getByRole('button', { name: '刷新作答状态' }));
    await waitFor(() => expect(page.reads).toHaveLength(2));
    expect(await screen.findByRole('button', { name: '刷新作答状态' })).toBeEnabled();
    expect(screen.getByRole('textbox')).toBeDisabled();
    expect(page.writes).toEqual([]);
    expect.soft(inkDraftVault.readSync(key)).toBe(JSON.stringify('17'));
    page.extend();
    fireEvent.click(screen.getByRole('button', { name: '刷新作答状态' }));
    expect(await screen.findByRole('button', { name: '交卷' })).toBeEnabled();
    expect(screen.queryByText(/作答已截止|已交卷/)).toBeNull();
    const input = screen.getByRole('textbox');
    expect(input).toBeEnabled();
    expect.soft(input).toHaveValue('17');
    expect(page.reads).toEqual(Array(3).fill(['POST', { run: RUN_ID }]));
    expect(page.boots).toEqual(['LOCKED_EXPIRED', 'IN_PROGRESS']);
    expect(page.writes).toEqual([]);
    fireEvent.change(input, { target: { value: '178' } });
    expect(input).toHaveValue('178');
  });

  it.each(['SUBMITTED_FROZEN', 'RELEASED'] as const)('K07 已交卷 %s 仍显示只读结果，不能延期续写', async phase => {
    const page = directRun(phase);
    await screen.findByText(/第二题题干/);
    expect(document.body.textContent).toContain('已交卷');
    expect(document.body.textContent).toContain('只读');
    expect(screen.getByRole('textbox')).toBeDisabled();
    expect(screen.queryByRole('button', { name: /刷新作答状态|开始作答|^交卷$/ })).toBeNull();
    expect(page.reads).toEqual([['POST', { run: RUN_ID }]]);
    expect(page.boots).toEqual([phase]);
    expect(page.writes).toEqual([]);
  });

  it('直接进入答卷时，首读失败不写入，开场回执丢失后用同一操作号重试', async () => {
    let reads = 0;
    const writes: unknown[] = [];
    const fixture = buildThreeQuestionFixture();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      if (path === '/view/interaction') {
        if (++reads === 1) throw new TypeError('状态读取断网');
        return Response.json({
          runId: RUN_ID, phase: writes.length ? 'IN_PROGRESS' : 'NOT_STARTED',
          allowedCommands: [writes.length ? 'attempt' : 'begin'], effectiveReleased: false,
        });
      }
      if (path === '/write') {
        writes.push(JSON.parse(String(init?.body)));
        if (writes.length === 1) throw new TypeError('开场回执丢失');
        return Response.json({ seq: 1, phase: 'IN_PROGRESS' });
      }
      if (path === `/api/kernel/runs/${RUN_ID}/bootstrap`) {
        return Response.json({ ok: true, value: {
          runId: RUN_ID, namespaceId: NS_ID, principalId: STU_ID, learnerOpaqueId: 'opq_1', originErasureSeq: 0,
          spec: fixture.spec, publicItems: fixture.publicItemsList, initialView: fixture.buildView(),
        } });
      }
      return Response.json({ ok: true, data: { revision: 0, value: null }, value: { items: {} } });
    }));
    render(<TestPortalProvider><MemoryRouter><KernelRunPage portal="student" runIdOverride={RUN_ID} /></MemoryRouter></TestPortalProvider>);
    expect(await screen.findByRole('alert')).toHaveTextContent('无法读取');
    expect(writes).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    const start = await screen.findByRole('button', { name: '开始作答' });
    expect(writes).toEqual([]);
    fireEvent.click(start);
    expect(await screen.findByRole('alert')).toHaveTextContent('未能确认');
    expect(writes).toEqual([{ run: RUN_ID, command: { type: 'begin' }, nonce: expect.any(String) }]);
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText(/第一题题干/);
    expect(reads).toBe(3);
    expect(writes).toEqual([writes[0], writes[0]]);
  });

  it('换卷后丢弃旧卷在途状态，过期卷只在服务端确认延期后恢复作答', async () => {
    const fixture = buildThreeQuestionFixture();
    const runtime = createTestRuntime();
    const previousRun = 'run_previous_direct';
    let finishPrevious!: (response: Response) => void;
    const previous = new Promise<Response>(resolve => { finishPrevious = resolve; });
    const requests: string[] = [];
    let refreshed = false;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname;
      if (path === '/view/interaction') {
        const { run } = JSON.parse(String(init?.body));
        requests.push(run);
        if (run === previousRun) return previous;
        if (!refreshed) return Response.json({
          runId: RUN_ID, phase: 'LOCKED_EXPIRED', allowedCommands: [], effectiveReleased: false, question: null,
        });
        return Response.json({ runId: RUN_ID, phase: 'IN_PROGRESS', allowedCommands: ['attempt'], effectiveReleased: false });
      }
      if (path.endsWith('/bootstrap')) {
        requests.push(path);
        return Response.json({ ok: true, value: {
          runId: RUN_ID, namespaceId: NS_ID, principalId: STU_ID, learnerOpaqueId: 'opq_1', originErasureSeq: 0,
          spec: fixture.spec, publicItems: fixture.publicItemsList, initialView: fixture.buildView(),
        } });
      }
      if (path === '/write' || path.endsWith('/submit')) requests.push(path);
      return Response.json({ ok: true, data: { revision: 0, value: null }, value: { items: {} } });
    }));
    const page = (runId: string) => (
      <TestPortalProvider runtime={runtime}><MemoryRouter>
        <KernelRunPage portal="student" runIdOverride={runId} onSubmitAttempt={async () => { requests.push('提交'); }} />
      </MemoryRouter></TestPortalProvider>
    );
    const mounted = render(page(previousRun));
    expect(requests).toEqual([previousRun]);
    mounted.rerender(page(RUN_ID));
    const refresh = await screen.findByRole('button', { name: '刷新作答状态' });
    await act(async () => finishPrevious(Response.json({
      runId: previousRun, phase: 'IN_PROGRESS', allowedCommands: ['attempt'], effectiveReleased: false,
    })));
    expect(requests).toEqual([previousRun, RUN_ID]);
    expect(screen.queryByRole('button', { name: '交卷' })).toBeNull();
    expect(screen.getByText(/作答已截止/)).toBeInTheDocument();
    refreshed = true;
    fireEvent.click(refresh);
    await screen.findByText(/第一题题干/);
    expect(screen.getByRole('button', { name: '交卷' })).toBeEnabled();
    expect(requests).toEqual([previousRun, RUN_ID, RUN_ID, `/api/kernel/runs/${RUN_ID}/bootstrap`]);
  });

  it('④ 纯内核运行页未传 onSubmitAttempt 时隐藏交卷钮，作业页与错题页零双底栏叠压，且限时器到期自动触发一次交卷', async () => {
    const fixture = buildThreeQuestionFixture();
    const assignmentId = '22222222-2222-4222-8222-222222222222';
    const attemptId = '11111111-1111-4111-8111-111111111111';
    const lifecycle: string[] = [];
    const writes: unknown[] = [];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/view/interaction') {
        lifecycle.push('读取状态');
        expect(JSON.parse(String(init?.body))).toEqual({ run: RUN_ID });
        return Response.json({
          runId: RUN_ID, phase: writes.length ? 'IN_PROGRESS' : 'NOT_STARTED',
          allowedCommands: [writes.length ? 'attempt' : 'begin'], effectiveReleased: false,
        });
      }
      if (url.pathname === '/write') {
        lifecycle.push('开场');
        writes.push(JSON.parse(String(init?.body)));
        return Response.json({ seq: 1, phase: 'IN_PROGRESS' });
      }
      if (url.pathname === `/api/kernel/runs/${RUN_ID}/bootstrap`) {
        lifecycle.push('读取题面');
        return Response.json({
          ok: true,
          value: {
            runId: RUN_ID, namespaceId: NS_ID, principalId: STU_ID, learnerOpaqueId: 'opq_1', originErasureSeq: 0,
            spec: fixture.spec, publicItems: fixture.publicItemsList, initialView: fixture.buildView(),
          },
        });
      }
      if (url.pathname === `/api/student/assignments/${assignmentId}/session`) {
        return Response.json({
          ok: true,
          data: {
            assignmentId, title: '一次函数作业', allowedFeedbackModes: ['after_attempt'],
            attempt: {
              attemptId, runId: RUN_ID, attemptNo: 1, submittedAt: null,
              feedbackMode: 'after_attempt', allowPerQuestionFeedback: false, allowedActions: { submit: false, redo: false },
            },
          },
        });
      }
      if (url.pathname === `/api/student/attempts/${attemptId}/context`) {
        return Response.json({
          ok: true,
          data: {
            attemptId, runId: RUN_ID, sourceType: 'wrong', courseId: null, courseName: null,
            assignmentId: null, assignmentTitle: null, unitId: null, unitTitle: null,
            attemptNo: 1, status: 'draft', score: null, pendingCount: 0, answersReleased: false,
            startedAt: '2026-12-09T00:00:00Z', submittedAt: null,
          },
        });
      }
      if (url.pathname === `/api/student/wrong-practice/${RUN_ID}`) {
        return Response.json({
          ok: true,
          data: {
            attemptId, runId: RUN_ID, attemptNo: 1, submittedAt: null,
            feedbackMode: 'per_question', allowPerQuestionFeedback: true, allowedActions: { submit: false, redo: false },
          },
        });
      }
      if (url.pathname.includes('/answer-drafts/')) return Response.json({ ok: true, data: { revision: 0, value: null } });
      return Response.json({ ok: true, data: { questions: [], tasks: [], nextCursor: null }, value: { acceptedCount: 0, items: {} } });
    }));

    const standalone = render(
      <TestPortalProvider runtime={createTestRuntime()}>
        <MemoryRouter initialEntries={[`/s/runs/${RUN_ID}`]}>
          <Routes><Route path="/s/runs/:runId" element={<KernelRunPage portal="student" />} /></Routes>
        </MemoryRouter>
      </TestPortalProvider>,
    );
    const start = await screen.findByRole('button', { name: '开始作答' });
    expect(lifecycle).toEqual(['读取状态']);
    expect(screen.queryByText(/第一题题干/)).toBeNull();
    fireEvent.click(start);
    await screen.findByText(/第一题题干/);
    expect(lifecycle).toEqual(['读取状态', '开场', '读取状态', '读取题面']);
    expect(writes).toEqual([{ run: RUN_ID, nonce: expect.any(String), command: { type: 'begin' } }]);
    expect(standalone.container.querySelectorAll('[data-slot="attempt-bottom-bar"]')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: '交卷' })).toBeNull();
    standalone.unmount();

    const asgn = render(
      <TestPortalProvider runtime={createTestRuntime()}>
        <MemoryRouter initialEntries={[`/s/assignments/${assignmentId}`]}>
          <Routes><Route path="/s/assignments/:id" element={<KernelStudentAssignmentAttemptPage />} /></Routes>
        </MemoryRouter>
      </TestPortalProvider>,
    );
    await screen.findByText(/第一题题干/);
    expect(asgn.container.querySelectorAll('[data-slot="attempt-bottom-bar"]')).toHaveLength(1);
    expect(screen.getByRole('button', { name: '交卷' })).toBeEnabled();
    asgn.unmount();

    const wrong = render(
      <TestPortalProvider runtime={createTestRuntime()}>
        <MemoryRouter initialEntries={[`/s/attempts/${attemptId}`]}>
          <Routes><Route path="/s/attempts/:attemptId" element={<KernelStudentAttemptPage />} /></Routes>
        </MemoryRouter>
      </TestPortalProvider>,
    );
    await screen.findByText(/第一题题干/);
    const bottomBars = wrong.container.querySelectorAll('[data-slot="attempt-bottom-bar"]');
    expect(bottomBars).toHaveLength(1);
    expect(within(bottomBars[0] as HTMLElement).getByRole('link', { name: '返回错题本' })).toBeInTheDocument();
    expect(within(bottomBars[0] as HTMLElement).getByRole('button', { name: '交卷' })).toBeEnabled();
    expect(within(bottomBars[0] as HTMLElement).getByText(/已提交 0 \/ 3/)).toBeInTheDocument();
    wrong.unmount();

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-09T10:00:00.000Z'));
    const onExpire = vi.fn();
    render(<KernelAttemptTimerPill effectiveDeadline="2026-12-09T10:00:03.000Z" onExpireAutoSubmit={onExpire} />);
    const timer = screen.getByRole('timer');
    expect(timer).toHaveTextContent('剩余 00:03');
    expect(timer.className).toContain('status-warning');
    act(() => { vi.advanceTimersByTime(4000); });
    expect(onExpire).toHaveBeenCalledTimes(1);
  });

  it('⑤ 整卷模式清零 5 类试验台残留控件，兼容程序化 toolPlacement 挂载，且逐题单题模式保留独立提示零双提交叠压', async () => {
    const fixture = buildThreeQuestionFixture({ q1HintCount: 1 });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/v3/cognitive/memories')) throw new Error(`Unexpected cognitive memories request: ${url}`);
      if (url.includes('/api/student/ai/status?')) {
        return Response.json({
          ok: true,
          data: {
            resolution: { usable: true, mode: 'guided_only', reason: 'teacher_default' },
            completed: false, channelDefault: 'inapp', connectionReady: true, firstUseRequired: false,
            taskSummary: { total: 0, active: 0, unreadReplies: 0 },
          },
        });
      }
      if (url.includes('/api/student/ai/tasks?')) return Response.json({ ok: true, data: { tasks: [], nextCursor: null } });
      return Response.json({ ok: true, data: { questions: [], revision: 0, value: null }, value: { revision: 0, draft: null } });
    }));

    const client = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/api/v3/cognitive/memories')) throw new Error(`Unexpected cognitive memories request: ${url}`);
        return Response.json({ ok: true, data: { revision: 0, value: null }, value: { revision: 0, draft: null, acceptedCount: 0 } });
      },
    });

    const afterAttempt = render(
      <MemoryRouter>
        <KernelAttemptWorkspace runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID} feedbackMode="after_attempt"
          spec={fixture.spec} publicItems={fixture.publicItems} client={client} initialView={fixture.buildView()} onSubmitAttempt={async () => undefined} />
      </MemoryRouter>,
    );

    await screen.findByText(/第一题题干/);
    const card1 = document.getElementById(`node-${Q1}`)!;

    expect(screen.queryByRole('group', { name: '工具栏位置' })).toBeNull();
    for (const removedPreset of ['题头工具', '顶栏工具', '简洁']) {
      expect(screen.queryByRole('button', { name: removedPreset })).toBeNull();
    }
    expect(afterAttempt.container.querySelector('[data-tool-mount="page-header"]')).toBeNull();
    expect(screen.queryByText(/^题号\s*\d+$/)).toBeNull();
    expect(screen.queryByRole('button', { name: '第 1 题待检查' })).toBeNull();
    expect(screen.queryByRole('button', { name: '提交本题' })).toBeNull();
    expect(screen.queryByRole('button', { name: '保存修改' })).toBeNull();
    expect(screen.queryByText(/支持随时修改重交|本题已锁定提交/)).toBeNull();
    expect(within(card1).getByRole('button', { name: /给我一点提示/ })).toBeVisible();

    fireEvent.click(within(card1).getByRole('button', { name: '圈画' }));
    expect(within(card1).queryByRole('toolbar', { name: '题干圈画工具栏' })).toBeNull();
    expect(screen.getByRole('toolbar', { name: '题干圈画工具栏' })).toBeVisible();
    expect(screen.getByRole('button', { name: '完成标画' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '交卷' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '完成标画' }));
    expect(screen.getByRole('button', { name: '交卷' })).toBeVisible();
    expect(screen.queryByText(/题干批注记录/)).toBeNull();
    expect(screen.queryByPlaceholderText('记下题干关键条件或审题提醒…')).toBeNull();
    expect(screen.queryByRole('button', { name: '保存批注' })).toBeNull();

    fireEvent.click(within(card1).getByRole('button', { name: 'AI 伴学' }));
    expect(await screen.findByRole('complementary', { name: 'AI 伴学' })).toBeVisible();
    expect(screen.queryByLabelText('AI 伴学与学习记忆')).toBeNull();
    expect(screen.queryByRole('tablist', { name: '伴学面板分区' })).toBeNull();
    expect(screen.queryByText(/学习记忆（/)).toBeNull();
    afterAttempt.unmount();

    const pageHeaderMount = render(
      <MemoryRouter>
        <KernelAttemptWorkspace runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID} feedbackMode="after_attempt"
          toolPlacement={{ 'ownclass.ai_companion': { enabled: true, mount: 'page-header' } }}
          spec={fixture.spec} publicItems={fixture.publicItems} client={client} initialView={fixture.buildView()} onSubmitAttempt={async () => undefined} />
      </MemoryRouter>,
    );
    await screen.findByText(/第一题题干/);
    expect(pageHeaderMount.container.querySelector('[data-tool-mount="page-header"]')).not.toBeNull();
    pageHeaderMount.unmount();

    const perQuestionSingle = render(
      <MemoryRouter>
        <KernelAttemptWorkspace runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID} feedbackMode="per_question"
          spec={fixture.spec} publicItems={fixture.publicItems} client={client} initialView={fixture.buildView()} onSubmitAttempt={async () => undefined} />
      </MemoryRouter>,
    );
    await screen.findByText(/第一题题干/);
    const moreBtn2 = screen.getByRole('button', { name: '练习更多' });
    fireEvent.pointerDown(moreBtn2, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitemradio', { name: '单题模式' }));
    const singleCard1 = document.getElementById(`node-${Q1}`)!;
    expect(screen.getAllByRole('button', { name: '提交本题' })).toHaveLength(1);
    expect(within(singleCard1).queryByRole('button', { name: '提交本题' })).toBeNull();
    expect(within(singleCard1).getByRole('button', { name: /给我一点提示/ })).toBeVisible();
    perQuestionSingle.unmount();
  });

  it('⑥ 讲练草稿与已解锁单题反馈草稿保留逐题「提交本题」，普通整卷未交卷草稿维持 0 个卡底提交条', async () => {
    const freshFixture = buildThreeQuestionFixture();
    const unlockedFixture = buildThreeQuestionFixture({ q1SubmittedIncorrect: true });
    const lectureId = '33333333-3333-4333-8333-333333333333';
    const lessonAttemptId = '44444444-4444-4444-8444-444444444444';
    const unlockedAttemptId = '55555555-5555-4555-8555-555555555555';
    const wholePaperAttemptId = '66666666-6666-4666-8666-666666666666';
    const assignmentId = '77777777-7777-4777-8777-777777777777';
    const lessonRunId = 'run_lesson_draft' as RunId;
    const unlockedRunId = 'run_unlocked_draft' as RunId;
    const wholePaperRunId = 'run_whole_draft' as RunId;

    const client = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async () => Response.json({ ok: true, data: { revision: 0, value: null }, value: { revision: 0, draft: null, acceptedCount: 0 } }),
    });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === `/api/student/attempts/${lessonAttemptId}/context`) {
        return Response.json({
          ok: true,
          data: {
            attemptId: lessonAttemptId, runId: lessonRunId, sourceType: 'course',
            courseId: null, courseName: null, assignmentId: null, assignmentTitle: null,
            unitId: null, unitTitle: '一次函数随堂讲练', lectureId,
            attemptNo: 1, status: 'draft', score: null, pendingCount: 0, answersReleased: false,
            startedAt: '2026-12-09T00:00:00Z', submittedAt: null,
          },
        });
      }
      if (url.pathname === `/api/student/attempts/${unlockedAttemptId}/context`) {
        return Response.json({
          ok: true,
          data: {
            attemptId: unlockedAttemptId, runId: unlockedRunId, sourceType: 'course',
            courseId: null, courseName: null, assignmentId: null, assignmentTitle: null,
            unitId: null, unitTitle: '一次函数逐题练习', lectureId: null,
            attemptNo: 1, status: 'draft', score: null, pendingCount: 0, answersReleased: false,
            startedAt: '2026-12-09T00:00:00Z', submittedAt: null,
          },
        });
      }
      if (url.pathname === `/api/student/attempts/${wholePaperAttemptId}/context`) {
        return Response.json({
          ok: true,
          data: {
            attemptId: wholePaperAttemptId, runId: wholePaperRunId, sourceType: 'assignment',
            courseId: null, courseName: null, assignmentId, assignmentTitle: '一次函数整卷草稿',
            unitId: null, unitTitle: null, lectureId: null,
            attemptNo: 1, status: 'draft', score: null, pendingCount: 0, answersReleased: false,
            startedAt: '2026-12-09T00:00:00Z', submittedAt: null,
          },
        });
      }
      if (url.pathname === `/api/kernel/runs/${lessonRunId}/bootstrap`) {
        return Response.json({
          ok: true,
          value: {
            runId: lessonRunId, namespaceId: NS_ID, principalId: STU_ID, learnerOpaqueId: 'opq_1', originErasureSeq: 0,
            spec: freshFixture.spec, publicItems: freshFixture.publicItemsList,
            initialView: { ...freshFixture.buildView(), runId: lessonRunId },
          },
        });
      }
      if (url.pathname === `/api/kernel/runs/${unlockedRunId}/bootstrap`) {
        return Response.json({
          ok: true,
          value: {
            runId: unlockedRunId, namespaceId: NS_ID, principalId: STU_ID, learnerOpaqueId: 'opq_1', originErasureSeq: 0,
            spec: unlockedFixture.spec, publicItems: unlockedFixture.publicItemsList,
            initialView: { ...unlockedFixture.buildView(), runId: unlockedRunId },
          },
        });
      }
      if (url.pathname === `/api/kernel/runs/${wholePaperRunId}/bootstrap`) {
        return Response.json({
          ok: true,
          value: {
            runId: wholePaperRunId, namespaceId: NS_ID, principalId: STU_ID, learnerOpaqueId: 'opq_1', originErasureSeq: 0,
            spec: freshFixture.spec, publicItems: freshFixture.publicItemsList,
            initialView: { ...freshFixture.buildView(), runId: wholePaperRunId },
          },
        });
      }
      if (url.pathname.includes('/answer-drafts/')) return Response.json({ ok: true, data: { revision: 0, value: null } });
      return Response.json({ ok: true, data: { questions: [], tasks: [], nextCursor: null }, value: { acceptedCount: 0, items: {} } });
    }));

    const personalLessonDraft = render(
      <MemoryRouter>
        <KernelAttemptWorkspace runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID} isLesson feedbackMode={undefined}
          spec={freshFixture.spec} publicItems={freshFixture.publicItems} client={client}
          initialView={freshFixture.buildView()} onSubmitAttempt={async () => undefined} />
      </MemoryRouter>,
    );
    await screen.findByText(/第一题题干/);
    expect(screen.getAllByRole('button', { name: '显示答案' })).toHaveLength(3);
    expect(screen.getByRole('button', { name: '确认交卷' })).toBeEnabled();
    expect(personalLessonDraft.container.querySelector('[data-slot="attempt-bottom-bar"]')).toBeNull();
    personalLessonDraft.unmount();

    const unlockedWorkspaceDraft = render(
      <MemoryRouter>
        <KernelAttemptWorkspace runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID} isLesson={false} feedbackMode={undefined}
          spec={unlockedFixture.spec} publicItems={unlockedFixture.publicItems} client={client}
          initialView={unlockedFixture.buildView()} onSubmitAttempt={async () => undefined} />
      </MemoryRouter>,
    );
    await screen.findByText(/第一题题干/);
    expect(screen.getAllByRole('button', { name: '提交本题' })).toHaveLength(3);
    unlockedWorkspaceDraft.unmount();

    const wholeWorkspaceDraft = render(
      <MemoryRouter>
        <KernelAttemptWorkspace runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID} isLesson={false} feedbackMode={undefined}
          spec={freshFixture.spec} publicItems={freshFixture.publicItems} client={client}
          initialView={freshFixture.buildView()} onSubmitAttempt={async () => undefined} />
      </MemoryRouter>,
    );
    await screen.findByText(/第一题题干/);
    expect(screen.queryByRole('button', { name: '提交本题' })).toBeNull();
    expect(screen.queryByRole('button', { name: '保存修改' })).toBeNull();
    wholeWorkspaceDraft.unmount();

    const studentLessonPage = render(
      <TestPortalProvider runtime={createTestRuntime()}>
        <MemoryRouter initialEntries={[`/s/attempts/${lessonAttemptId}`]}>
          <Routes><Route path="/s/attempts/:attemptId" element={<KernelStudentAttemptPage />} /></Routes>
        </MemoryRouter>
      </TestPortalProvider>,
    );
    await screen.findByText(/第一题题干/);
    expect(screen.getAllByRole('button', { name: '显示答案' })).toHaveLength(3);
    expect(studentLessonPage.container.querySelector('[data-slot="attempt-bottom-bar"]')).toBeNull();
    studentLessonPage.unmount();

    // 宽屏 lg: 列表态下无常驻左轨挤压，吸底栏保留 [答题卡] 与 [下一未答] 入口按需开启居中模态答题卡
    const origMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (q: string) => ({
        matches: q.includes('1024px'),
        media: q, onchange: null,
        addListener: () => {}, removeListener: () => {},
        addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
      }),
    });
    const wideList = render(
      <MemoryRouter>
        <KernelAttemptWorkspace runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID}
          spec={freshFixture.spec} publicItems={freshFixture.publicItems} client={client}
          initialView={freshFixture.buildView()} onSubmitAttempt={async () => undefined} />
      </MemoryRouter>,
    );
    await screen.findByText(/第一题题干/);
    expect(screen.queryByRole('complementary', { name: '答题定位' })).toBeNull();
    const wideBottomBar = wideList.container.querySelector('[data-slot="attempt-bottom-bar"]') as HTMLElement;
    expect(within(wideBottomBar).getByRole('button', { name: /^答题卡/ })).toBeInTheDocument();
    expect(within(wideBottomBar).getByRole('button', { name: '下一未答' })).toBeInTheDocument();
    expect(within(wideBottomBar).getByRole('button', { name: '交卷' })).toBeInTheDocument();
    wideList.unmount();
    Object.defineProperty(window, 'matchMedia', { configurable: true, value: origMatchMedia });

    const studentUnlockedPage = render(
      <TestPortalProvider runtime={createTestRuntime()}>
        <MemoryRouter initialEntries={[`/s/attempts/${unlockedAttemptId}`]}>
          <Routes><Route path="/s/attempts/:attemptId" element={<KernelStudentAttemptPage />} /></Routes>
        </MemoryRouter>
      </TestPortalProvider>,
    );
    await screen.findByText(/第一题题干/);
    expect(screen.getAllByRole('button', { name: '提交本题' })).toHaveLength(3);
    studentUnlockedPage.unmount();

    const studentWholePaperPage = render(
      <TestPortalProvider runtime={createTestRuntime()}>
        <MemoryRouter initialEntries={[`/s/attempts/${wholePaperAttemptId}`]}>
          <Routes><Route path="/s/attempts/:attemptId" element={<KernelStudentAttemptPage />} /></Routes>
        </MemoryRouter>
      </TestPortalProvider>,
    );
    await screen.findByText(/第一题题干/);
    expect(screen.getByText(/当前为未交卷作业草稿/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '提交本题' })).toBeNull();
    expect(screen.queryByRole('button', { name: '保存修改' })).toBeNull();
    studentWholePaperPage.unmount();
  });
});
