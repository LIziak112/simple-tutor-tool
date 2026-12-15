// @vitest-environment jsdom
import type {
  AttemptId, DeliveryId, ItemId, ItemVersion, NamespaceId, NodeId,
  OperationId, PrincipalId, ProjectedNodeView, ProjectedView, RunId, SlotId,
} from '@learning-kernel/core';
import { OwnClassKernelClient, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';
import { NOTE_PAPER_HEIGHT_DEFAULT, type NoteDoc, noteDocSchema } from '@tutor/contract';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getScratchpadLayoutPreference, resetScratchpadLayoutStoreForTest,
} from '@/features/practice-prefs/scratchpad-layout-store';
import {
  resetAnnotationSyncRegistryForTest, setAnnotationSyncStatus,
} from '../annotation-sync-registry.js';
import { inkDraftVault, resetInkDraftVaultForTest } from '../ink-vault/ink-draft-vault.js';
import { AttemptSubmitConfirmDialog, KernelAttemptBottomBar } from '../KernelAttemptBottomBar.js';
import { KernelAttemptWorkspace, resolveValidatedLocalScope } from '../KernelAttemptWorkspace.js';
import { SCRATCHPAD_KEEP_ALIVE_MS } from '../KernelQuestionNodeCard.js';
import { KernelScratchpadPanel } from '../KernelScratchpadPanel.js';
import { draftStorageKey, persistSubmissionJournal } from '../kernel-draft-journal.js';
import { kernelEvidenceSyncLedger, questionAnnotationDraftKey } from '../kernel-evidence-sync-ledger.js';
import { repairNoteDoc, scratchDraftKey } from '../scratchpad-doc-repair.js';

const NS_ID = 'ns_wave2b' as NamespaceId;
const STU_ID = 'stu_wave2b' as PrincipalId;
const OTHER_STU_ID = 'stu_other' as PrincipalId;
const RUN_ID = 'run_wave2b' as RunId;
const SLOT_ID = 'response' as SlotId;
const ITEM_VER = '1.0.0' as ItemVersion;

function makeLocalScope(runId: string = RUN_ID, principalId: string = STU_ID): string {
  return JSON.stringify([NS_ID, principalId, 1, runId, 1]);
}

function makeOpenNodeView(nodeId: string, overrides?: Partial<ProjectedNodeView>): ProjectedNodeView {
  return {
    nodeId: nodeId as NodeId, active: true, unlocked: true, completed: false,
    hasPendingEval: false, attemptCount: 0, canStartNewAttempt: true,
    allowedCommands: ['submit_delivery'], attempts: [], ...overrides,
  };
}

function buildMultiChoiceFixture(nsId: NamespaceId, runId: RunId, count: number) {
  const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>();
  const nodes: Array<PublicRunSpec['nodes'][number]> = [];
  const viewNodes: Record<string, ProjectedNodeView> = {};
  for (let i = 0; i < count; i += 1) {
    const nid = `q_${i + 1}` as NodeId;
    const itemId = `item_${i + 1}` as ItemId;
    publicItems.set(`${itemId}@${ITEM_VER}`, {
      schemaVersion: 1, namespaceId: nsId, itemId, version: ITEM_VER,
      kind: 'ownclass.question.choice', visibility: 'public', createdAt: '2026-12-13T00:00:00.000Z',
      publicPayload: { type: 'choice', stemMd: `第 ${i + 1} 题题干`, options: ['选项一', '选项二', '选项三'], hintCount: 0 },
    });
    nodes.push({
      nodeId: nid, materialRefs: [],
      slots: [{ slotId: SLOT_ID, itemRef: { itemId, version: ITEM_VER }, acceptKinds: ['scalar', 'explicit_blank'] }],
    });
    viewNodes[nid] = makeOpenNodeView(nid, { allowedCommands: ['submit_delivery', 'request_hint'] });
  }
  const spec: PublicRunSpec = { specId: 'spec_multi', version: ITEM_VER, nodes };
  const view: ProjectedView = { runId, runCompleted: false, deadlinePassed: false, policyRevision: 1, deadlineRevision: 0, nodes: viewNodes };
  return { spec, publicItems, view };
}

function buildFiveQuestionFixture(runId: RunId = RUN_ID) {
  const specs = [
    { nodeId: 'q_1', itemId: 'item_q1', kind: 'ownclass.question.choice', payload: { type: 'single-choice', questionType: 'single-choice', stemMd: '第一题：一次函数 $y = 2x + 1$ 的斜率是多少？', options: ['1', '2', '-1', '0'] } },
    { nodeId: 'q_2', itemId: 'item_q2', kind: 'ownclass.question.matching', payload: { type: 'matching', questionType: 'matching', stemMd: '第二题：将函数与性质配对。', matchingSlots: [{ id: 's1', ordinal: 1 }, { id: 's2', ordinal: 2 }], matchingOptions: { allowRepeat: false, options: [{ id: 'opt_1', text: '奇函数立方曲线' }, { id: 'opt_2', text: '偶函数抛物线' }] } } },
    { nodeId: 'q_3', itemId: 'item_q3', kind: 'ownclass.question.ordering', payload: { type: 'ordering', questionType: 'ordering', stemMd: '第三题：按解方程顺序排列步骤。', sortableCount: 2, orderingItems: [{ id: 'ord_a', text: '审题设元', fixedPosition: 1 }, { id: 'ord_b', text: '列出一元一次方程', fixedPosition: null }, { id: 'ord_c', text: '移项合并求解', fixedPosition: null }] } },
    { nodeId: 'q_4', itemId: 'item_q4', kind: 'ownclass.question.response', payload: { type: 'response', questionType: 'response', stemMd: '第四题：简述函数单调性的判定步骤。', wordMin: 80, wordMax: 150 } },
    { nodeId: 'q_5', itemId: 'item_q5', kind: 'ownclass.question.fill', payload: { type: 'fill', questionType: 'fill', stemMd: '第五题：计算 $3 + 4$ 的结果。' } },
  ] as const;
  const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>();
  const nodes: Array<PublicRunSpec['nodes'][number]> = [];
  const viewNodes: Record<string, ProjectedNodeView> = {};
  for (const entry of specs) {
    const itemId = entry.itemId as ItemId;
    publicItems.set(`${itemId}@${ITEM_VER}`, {
      schemaVersion: 1, namespaceId: NS_ID, itemId, version: ITEM_VER, kind: entry.kind,
      visibility: 'public', createdAt: '2026-12-13T00:00:00.000Z', publicPayload: entry.payload,
    });
    nodes.push({
      nodeId: entry.nodeId as NodeId, materialRefs: [],
      slots: [entry.nodeId === 'q_4'
        ? { slotId: SLOT_ID, itemRef: { itemId, version: ITEM_VER }, acceptKinds: ['scalar', 'artifact_ref'], artifactDriverId: 'ownclass.ink' }
        : { slotId: SLOT_ID, itemRef: { itemId, version: ITEM_VER }, acceptKinds: ['scalar'] }],
    });
    viewNodes[entry.nodeId] = makeOpenNodeView(entry.nodeId);
  }
  const spec: PublicRunSpec = { specId: 'spec_wave2b', version: '1.0.0', nodes };
  const view: ProjectedView = {
    runId, runCompleted: false, deadlinePassed: false, policyRevision: 1, deadlineRevision: 1,
    projectionVersion: { restoreIncarnation: 1, runSeq: 1, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 },
    nodes: viewNodes,
  };
  return { spec, publicItems, view };
}

function createAuxFetchStub(extra?: (url: URL, init?: RequestInit) => Promise<Response | null> | Response | null) {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), 'http://kernel.test');
    const handled = await extra?.(url, init);
    if (handled) return handled;
    if (url.pathname === '/api/kernel/telemetry') return Response.json({ ok: true, value: { acceptedCount: 0 } });
    if (url.pathname.includes('/answer-drafts/')) {
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body ?? '{}')) as { expectedRevision?: number; value?: unknown };
        return Response.json({ ok: true, value: { revision: (body.expectedRevision ?? 0) + 1, value: body.value ?? null } });
      }
      return Response.json({ ok: true, value: { revision: 0, value: null } });
    }
    if (url.pathname.includes('/scratch-drafts/')) {
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body ?? '{}')) as { expectedRevision?: number };
        return Response.json({ ok: true, value: { status: 'saved', newRevision: (body.expectedRevision ?? 0) + 1 } });
      }
      return Response.json({ ok: true, value: { revision: 0, document: null } });
    }
    if (url.pathname.includes('/annotations/')) {
      if (init?.method === 'POST' || init?.method === 'PUT') {
        const body = JSON.parse(String(init.body ?? '{}')) as { expectedRevision?: number };
        return Response.json({ ok: true, value: { status: 'saved', newRevision: (body.expectedRevision ?? 0) + 1, replayed: false } });
      }
      return Response.json({ ok: true, value: { revision: 0, draft: null } });
    }
    if (url.pathname.includes('/submitted-evidence')) return Response.json({ ok: true, data: { items: [] } });
    throw new Error(`Unexpected fetch in wave2b test: ${url.pathname}`);
  });
}

function setOnlineStatus(online: boolean) {
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: online });
}
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetScratchpadLayoutStoreForTest();
  resetAnnotationSyncRegistryForTest();
  resetInkDraftVaultForTest();
  kernelEvidenceSyncLedger.resetForTest();
  setOnlineStatus(true);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  resetScratchpadLayoutStoreForTest();
  resetAnnotationSyncRegistryForTest();
  resetInkDraftVaultForTest();
  kernelEvidenceSyncLedger.resetForTest();
  setOnlineStatus(true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Wave 2B — Card Lesson Reveal, Scratchpad Layout/Keep-Alive/Repair/CircuitBreaker & 4-Layer Submit Gate', () => {
  it('[D-D2] renders「显示答案」on blank lesson nodes, submits explicit_blank delivery, and auto-expands SolutionFold, while keeping empty-answer guard on assignments', async () => {
    const full = buildFiveQuestionFixture();
    const spec: PublicRunSpec = { ...full.spec, nodes: full.spec.nodes.filter((n) => n.nodeId === 'q_1' || n.nodeId === 'q_5') };
    const subsetNodes: Record<string, ProjectedNodeView> = {
      q_1: full.view.nodes?.['q_1' as NodeId] ?? makeOpenNodeView('q_1'),
      q_5: full.view.nodes?.['q_5' as NodeId] ?? makeOpenNodeView('q_5'),
    };
    const view: ProjectedView = { ...full.view, nodes: subsetNodes };
    const commands: Array<Record<string, unknown>> = [];
    const fetchSpy = createAuxFetchStub((url, init) => {
      if (url.pathname.endsWith('/commands') && init?.method === 'POST') {
        const cmd = JSON.parse(String(init.body ?? '{}')) as { kind: string; nodeId: string; operationId: string };
        commands.push(cmd);
        const settledNode: ProjectedNodeView = {
          ...makeOpenNodeView(cmd.nodeId), completed: true, attemptCount: 1, allowedCommands: ['record_verdict'],
          attempts: [{
            attemptId: 'att_lesson_1' as AttemptId, sequence: 1,
            deliveries: [{
              envelopeVersion: 1, payloadVersion: 1, kind: 'delivery', factId: 'dlv_lesson_1' as DeliveryId,
              runSeq: 2, runId: RUN_ID, operationId: cmd.operationId as OperationId,
              payloadHash: ('sha256:jcs-v1:' + 'a'.repeat(64)) as never, actorOpaqueId: 'actor_stu' as never,
              actorKind: 'human', recordedAt: '2026-12-13T01:00:00.000Z',
              nodeId: cmd.nodeId as NodeId, attemptId: 'att_lesson_1' as AttemptId, isPostReveal: false,
              entries: [{ slotId: SLOT_ID, payload: { kind: 'explicit_blank' } }],
            }],
          }],
          feedback: cmd.nodeId === 'q_5'
            ? { assets: { answer: { kind: 'fill', blanks: [['7']] }, solution: '填空详解：$3 + 4 = 7$。' } }
            : { verdictFields: { outcome: 'incorrect', score: 0 }, assets: { answer: 'B', solution: '本题详解：$y = kx + b$ 中系数 $k = 2$ 即为斜率。' } },
        };
        return Response.json({
          ok: true,
          value: {
            fact: null,
            view: {
              ...view,
              projectionVersion: { restoreIncarnation: 1, runSeq: 2, policyRevision: 1, deadlineRevision: 1, authContextEpoch: 1 },
              nodes: { ...view.nodes, [cmd.nodeId]: settledNode },
            },
          },
        });
      }
      return null;
    });
    vi.stubGlobal('fetch', fetchSpy);

    const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl: fetchSpy });
    const lessonMount = render(
      <MemoryRouter>
        <KernelAttemptWorkspace runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID} isLesson spec={spec} publicItems={full.publicItems} client={client} initialView={view} />
      </MemoryRouter>,
    );

    const q1Card = await waitFor(() => document.getElementById('node-q_1') as HTMLElement);
    const q5Card = document.getElementById('node-q_5') as HTMLElement;
    expect(within(q1Card).getByRole('button', { name: '显示答案' })).toBeEnabled();
    expect(within(q5Card).getByRole('button', { name: '显示答案' })).toBeEnabled();

    const fillInput = within(q5Card).getByRole('textbox');
    fireEvent.change(fillInput, { target: { value: '7' } });
    expect(within(q5Card).getByRole('button', { name: '提交本题' })).toBeEnabled();
    fireEvent.change(fillInput, { target: { value: '   ' } });
    expect(within(q5Card).getByRole('button', { name: '显示答案' })).toBeEnabled();

    fireEvent.click(within(q1Card).getByRole('button', { name: '显示答案' }));
    await waitFor(() => expect(commands).toHaveLength(1));
    expect(commands[0]).toMatchObject({ kind: 'submit_delivery', runId: RUN_ID, nodeId: 'q_1', entries: [{ slotId: 'response', payload: { kind: 'explicit_blank' } }] });
    await waitFor(() => {
      expect(within(q1Card).getByRole('button', { name: '查看详解' })).toHaveAttribute('aria-expanded', 'true');
      expect(within(q1Card).getByText(/即为斜率/)).toBeVisible();
    });

    fireEvent.click(within(q5Card).getByRole('button', { name: '显示答案' }));
    await waitFor(() => expect(commands).toHaveLength(2));
    await waitFor(() => {
      expect(within(q5Card).getByRole('button', { name: '查看详解' })).toHaveAttribute('aria-expanded', 'true');
      expect(within(q5Card).getByText(/填空详解/)).toBeVisible();
    });
    lessonMount.unmount();

    commands.length = 0;
    const regularMount = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={'run_regular_guard' as RunId} namespaceId={NS_ID} principalId={STU_ID}
          isLesson={false} feedbackMode="per_question" spec={spec} publicItems={full.publicItems}
          client={client} initialView={{ ...view, runId: 'run_regular_guard' as RunId }}
        />
      </MemoryRouter>,
    );
    const regQ1 = await waitFor(() => document.getElementById('node-q_1') as HTMLElement);
    expect(within(regQ1).queryByRole('button', { name: '显示答案' })).toBeNull();
    fireEvent.click(within(regQ1).getByRole('button', { name: '提交本题' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('请先填写答案或完成手写作答后再提交。');
    expect(commands).toHaveLength(0);
    regularMount.unmount();
  });

  it('[B-D1 & C-D1] resolves scratchpad auto side/bottom at 860px, persists preference across cards per account, keeps collapsed scratchpad warm for 45s, and renders structured stem previews', async () => {
    const fixture = buildFiveQuestionFixture();
    const fetchSpy = createAuxFetchStub();
    vi.stubGlobal('fetch', fetchSpy);

    const origMatchMedia = window.matchMedia;
    let viewportWidth = 980;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: viewportWidth });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (query: string) => ({
        matches: query.includes('860px') ? viewportWidth >= 860 : false,
        media: query, onchange: null, addListener: () => {}, removeListener: () => {},
        addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
      }),
    });

    try {
      const scopeA = makeLocalScope(RUN_ID, STU_ID);
      const scopeB = makeLocalScope(RUN_ID, OTHER_STU_ID);
      expect(getScratchpadLayoutPreference(scopeA)).toBe('auto');

      const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl: fetchSpy });
      render(
        <MemoryRouter>
          <KernelAttemptWorkspace runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID} spec={fixture.spec} publicItems={fixture.publicItems} client={client} initialView={fixture.view} />
        </MemoryRouter>,
      );

      const q1Card = await waitFor(() => document.getElementById('node-q_1') as HTMLElement);
      fireEvent.click(within(q1Card).getByRole('button', { name: '草稿' }));
      await waitFor(() => expect(q1Card.querySelector('[data-three-canvas-layout="side"]')).not.toBeNull());
      expect(within(q1Card).getByRole('button', { name: '自动' })).toHaveAttribute('aria-pressed', 'true');

      fireEvent.click(within(q1Card).getByRole('button', { name: '题下展开' }));
      expect(getScratchpadLayoutPreference(scopeA)).toBe('bottom');
      expect(getScratchpadLayoutPreference(scopeB)).toBe('auto');
      expect(q1Card.querySelector('[data-three-canvas-layout="stack"]')).not.toBeNull();

      const q2Card = document.getElementById('node-q_2') as HTMLElement;
      fireEvent.click(within(q2Card).getByRole('button', { name: '草稿' }));
      await waitFor(() => expect(q2Card.querySelector('[data-three-canvas-layout="stack"]')).not.toBeNull());
      expect(within(q2Card).getByRole('button', { name: '题下展开' })).toHaveAttribute('aria-pressed', 'true');

      viewportWidth = 640;
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: viewportWidth });
      window.dispatchEvent(new Event('resize'));
      fireEvent.click(within(q2Card).getByRole('button', { name: '自动' }));
      expect(getScratchpadLayoutPreference(scopeA)).toBe('auto');
      expect(q2Card.querySelector('[data-three-canvas-layout="stack"]')).not.toBeNull();

      fireEvent.click(within(q2Card).getByRole('button', { name: '全屏对照' }));
      await within(q2Card).findByRole('button', { name: '退出全屏' });
      const prevQ2 = q2Card.querySelector('[data-slot="stem-context-preview"]') as HTMLElement;
      expect(prevQ2).toHaveTextContent('待配对空位');
      expect(prevQ2).toHaveTextContent('奇函数立方曲线');
      expect(prevQ2).toHaveTextContent('候选项池');
      fireEvent.click(within(q2Card).getByRole('button', { name: '退出全屏' }));

      fireEvent.click(within(q1Card).getByRole('button', { name: '草稿' }));
      fireEvent.click(await within(q1Card).findByRole('button', { name: '全屏对照' }));
      await within(q1Card).findByRole('button', { name: '退出全屏' });
      const prevQ1 = q1Card.querySelector('[data-slot="stem-context-preview"]') as HTMLElement;
      expect(within(prevQ1).getByRole('list', { name: '选择题选项对照' })).toBeInTheDocument();
      expect(prevQ1).toHaveTextContent('A.');
      expect(prevQ1).toHaveTextContent('B.');
      fireEvent.click(within(q1Card).getByRole('button', { name: '退出全屏' }));

      const q3Card = document.getElementById('node-q_3') as HTMLElement;
      fireEvent.click(within(q3Card).getByRole('button', { name: '草稿' }));
      fireEvent.click(await within(q3Card).findByRole('button', { name: '全屏对照' }));
      await within(q3Card).findByRole('button', { name: '退出全屏' });
      const prevQ3 = q3Card.querySelector('[data-slot="stem-context-preview"]') as HTMLElement;
      expect(prevQ3).toHaveTextContent('排序项列表');
      expect(prevQ3).toHaveTextContent('审题设元');
      expect(prevQ3).toHaveTextContent('已固定：第 1 位');
      fireEvent.click(within(q3Card).getByRole('button', { name: '退出全屏' }));

      const q4Card = document.getElementById('node-q_4') as HTMLElement;
      if (!within(q4Card).queryByRole('button', { name: /全屏/ })) {
        fireEvent.click(within(q4Card).getAllByRole('button', { name: /手写/ })[0]!);
      }
      fireEvent.click(await within(q4Card).findByRole('button', { name: /全屏/ }));
      await within(q4Card).findByRole('button', { name: '退出全屏' });
      expect(q4Card.querySelector('[data-slot="stem-context-preview"]')).toHaveTextContent('字数要求：建议 80–150 字');
      fireEvent.click(within(q4Card).getByRole('button', { name: '退出全屏' }));

      const q5Card = document.getElementById('node-q_5') as HTMLElement;
      fireEvent.click(within(q5Card).getByRole('button', { name: '草稿' }));
      await waitFor(() => expect(q5Card.querySelector('[data-active-ink-editor="true"]')).not.toBeNull());

      vi.useFakeTimers();
      fireEvent.click(within(q5Card).getByRole('button', { name: '草稿' }));
      expect(q5Card.querySelector('[data-active-ink-editor="false"]')).not.toBeNull();
      expect(q5Card.querySelector('[data-scratchpad-keepalive="true"]')).not.toBeNull();
      expect(q5Card.querySelector('[data-tool-surface="ownclass.scratchpad"]')).toHaveAttribute('hidden');

      act(() => { vi.advanceTimersByTime(SCRATCHPAD_KEEP_ALIVE_MS - 1_000); });
      expect(q5Card.querySelector('[data-active-ink-editor="false"]')).not.toBeNull();

      fireEvent.click(within(q5Card).getByRole('button', { name: '草稿' }));
      expect(q5Card.querySelector('[data-active-ink-editor="true"]')).not.toBeNull();
      act(() => { vi.advanceTimersByTime(10_000); });
      expect(q5Card.querySelector('[data-active-ink-editor="true"]')).not.toBeNull();

      fireEvent.click(within(q5Card).getByRole('button', { name: '草稿' }));
      act(() => { vi.advanceTimersByTime(SCRATCHPAD_KEEP_ALIVE_MS + 500); });
      expect(q5Card.querySelector('[data-active-ink-editor]')).toBeNull();
    } finally {
      Object.defineProperty(window, 'matchMedia', { configurable: true, value: origMatchMedia });
    }
  });

  it('[B-M4 & B-D7] repairs NaN/out-of-bounds NoteDoc points without losing valid strokes and latches 403/413/422 terminal denied state without infinite retry loops', async () => {
    const dirtyInput = {
      version: 1, paperHeightLogical: 99999, background: 'grid',
      ink: {
        width: 1000,
        strokes: [
          { id: 'valid_stroke_01', tool: 'pen', color: 'rgba(17, 24, 39, 5)', weight: 999, rendering: { opacity: 4 }, points: [{ x: Number.NaN, y: 50, p: 0.5, t: 1 }, { x: -25, y: 4200, p: 1.8, t: -5 }, { x: 320, y: 480, p: 0.6, t: 12 }] },
          { id: 'empty_bad_stroke_02', tool: 'pen', color: '#111827', weight: 2, points: [{ x: Number.POSITIVE_INFINITY, y: Number.NaN, p: 0.5, t: 0 }] },
        ],
        deleted: [{ id: 'valid_stroke_01', deletedAt: 10, stroke: { id: 'valid_stroke_01', tool: 'pen', color: '#111827', weight: 2, points: [{ x: 10, y: 20, p: 0.5, t: 1 }] } }],
      },
    };

    const repaired = repairNoteDoc(dirtyInput);
    expect(repaired.repaired).toBe(true);
    expect(noteDocSchema.safeParse(repaired.doc).success).toBe(true);
    expect(repaired.doc.ink.strokes).toHaveLength(1);
    expect(repaired.doc.ink.strokes[0]?.points).toEqual([{ x: 0, y: 3000, p: 1, t: 0 }, { x: 320, y: 480, p: 0.6, t: 12 }]);

    const scope = makeLocalScope('run_scratch_cb');
    await inkDraftVault.writeStrict(scratchDraftKey(scope, 'q_413'), JSON.stringify({ revision: 1, mutationId: '11111111-1111-4111-8111-111111111111', document: dirtyInput }));

    let putCalls413 = 0;
    let statusToReturn = 413;
    const uploadedDocs: NoteDoc[] = [];
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      if (url.pathname.includes('/scratch-drafts/run_scratch_cb/q_413')) {
        if (init?.method === 'PUT') {
          putCalls413 += 1;
          const body = JSON.parse(String(init.body ?? '{}')) as { expectedRevision: number; document: NoteDoc };
          uploadedDocs.push(body.document);
          if (statusToReturn === 413) return Response.json({ ok: false, error: 'PAYLOAD_TOO_LARGE' }, { status: 413 });
          return Response.json({ ok: true, value: { status: 'saved', newRevision: body.expectedRevision + 1 } });
        }
        return Response.json({ ok: true, value: { revision: 1, document: { version: 1, paperHeightLogical: NOTE_PAPER_HEIGHT_DEFAULT, background: 'grid', ink: { width: 1000, strokes: [] } } } });
      }
      throw new Error(`Unexpected URL: ${url.pathname}`);
    }));

    const flusherHolder: { current: (() => Promise<boolean>) | undefined } = { current: undefined };
    const panel413 = render(<KernelScratchpadPanel runId={'run_scratch_cb' as RunId} nodeId={'q_413' as NodeId} scope={scope} inputEnabled onSettling={(fn) => { flusherHolder.current = fn; }} />);
    await waitFor(() => expect(putCalls413).toBe(1));
    expect(noteDocSchema.safeParse(uploadedDocs[0]).success).toBe(true);
    expect(uploadedDocs[0]?.ink.strokes).toHaveLength(1);
    expect(await screen.findByRole('alert')).toHaveTextContent(/内容超出上限或格式受拒/);

    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(await flusherHolder.current?.()).toBe(false);
    expect(putCalls413).toBe(1);

    statusToReturn = 200;
    fireEvent.click(screen.getByRole('button', { name: '修剪超大笔迹重试' }));
    await waitFor(() => expect(putCalls413).toBe(2));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/云端已确认/));
    panel413.unmount();

    await inkDraftVault.writeStrict(scratchDraftKey(scope, 'q_403'), JSON.stringify({ revision: 2, mutationId: '22222222-2222-4222-8222-222222222222', document: repaired.doc }));
    let putCalls403 = 0;
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      if (url.pathname.includes('/scratch-drafts/run_scratch_cb/q_403')) {
        if (init?.method === 'PUT') {
          putCalls403 += 1;
          return Response.json({ ok: false, error: 'UNAUTHORIZED' }, { status: 403 });
        }
        return Response.json({ ok: true, value: { revision: 2, document: { version: 1, paperHeightLogical: NOTE_PAPER_HEIGHT_DEFAULT, background: 'grid', ink: { width: 1000, strokes: [] } } } });
      }
      throw new Error(`Unexpected URL: ${url.pathname}`);
    }));

    render(<KernelScratchpadPanel runId={'run_scratch_cb' as RunId} nodeId={'q_403' as NodeId} scope={scope} inputEnabled />);
    await waitFor(() => expect(putCalls403).toBe(1));
    expect(await screen.findByRole('alert')).toHaveTextContent(/权限已变更或答卷已封存/);
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('focus'));
    expect(putCalls403).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: '采用云端版本恢复' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('[A-M4, B-D4, D-D5, D-M4, B-D10] gates whole-submit across all 4 evidence layers with structured modal (zero window.confirm), blocks offline submit, drives SaveDetailsDrawer, and prunes settled readOnly vault residue', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    const fixture = buildFiveQuestionFixture();
    const scope = makeLocalScope(RUN_ID, STU_ID);

    const deliveredNode = (nid: string, val: string): ProjectedNodeView => ({
      ...makeOpenNodeView(nid), completed: true, attemptCount: 1, allowedCommands: ['submit_delivery', 'amend_delivery'],
      attempts: [{
        attemptId: (`att_${nid}`) as AttemptId, sequence: 1,
        deliveries: [{
          envelopeVersion: 1, payloadVersion: 1, kind: 'delivery', factId: (`dlv_${nid}`) as DeliveryId,
          runSeq: 1, runId: RUN_ID, operationId: (`op_${nid}`) as OperationId,
          payloadHash: ('sha256:jcs-v1:' + 'c'.repeat(64)) as never, actorOpaqueId: 'actor_stu' as never,
          actorKind: 'human', recordedAt: '2026-12-13T01:00:00.000Z',
          nodeId: nid as NodeId, attemptId: (`att_${nid}`) as AttemptId, isPostReveal: false,
          entries: [{ slotId: SLOT_ID, payload: { kind: 'scalar', value: val } }],
        }],
      }],
    });

    const deliveredNodes: Record<string, ProjectedNodeView> = {
      q_1: deliveredNode('q_1', 'B'), q_2: makeOpenNodeView('q_2'),
      q_3: deliveredNode('q_3', '{"kind":"ordering","sequence":["ord_a","ord_b","ord_c"]}'),
      q_4: deliveredNode('q_4', '先取值再作差判定符号'), q_5: deliveredNode('q_5', '7'),
    };
    const initialView: ProjectedView = { ...fixture.view, nodes: deliveredNodes };

    const sampleAnnotationDraft = {
      kind: 'native' as const, revision: 0, anchor: 'question-annotation-target-q_3',
      strokes: [{ strokeId: 'ann_stroke_q3_1', tool: 'pen' as const, color: '#dc2626', width: 3, points: [{ x: 100, y: 120, pressure: 0.5, timestampMs: 10 }, { x: 260, y: 140, pressure: 0.6, timestampMs: 25 }] }],
    };
    await inkDraftVault.writeStrict(
      questionAnnotationDraftKey(scope, RUN_ID, 'q_3'),
      JSON.stringify({ confirmed: { kind: 'native', revision: 0, anchor: 'question-annotation-target-q_3', strokes: [] }, pending: { draft: sampleAnnotationDraft, mutationId: '33333333-3333-4333-8333-333333333333' } }),
    );

    const validNote = repairNoteDoc({
      version: 1, paperHeightLogical: NOTE_PAPER_HEIGHT_DEFAULT, background: 'grid',
      ink: { width: 1000, strokes: [{ id: 'scratch_q5_01', tool: 'pen', color: '#111827', weight: 2, points: [{ x: 10, y: 20, p: 0.5, t: 0 }, { x: 40, y: 60, p: 0.5, t: 10 }] }] },
    }).doc;
    await inkDraftVault.writeStrict(scratchDraftKey(scope, 'q_5'), JSON.stringify({ revision: 1, mutationId: '55555555-5555-4555-8555-555555555555', deniedReason: 'denied_content', document: validNote }));

    let failQ3Annotation = true;
    let q5ScratchPutCount = 0;
    const submittedCommands: Array<{ nodeId: string; kind: string }> = [];
    const onSubmitAttempt = vi.fn(async () => undefined);

    const fetchSpy = createAuxFetchStub((url, init) => {
      if (url.pathname.includes('/annotations/') && url.pathname.endsWith('/q_3') && (init?.method === 'POST' || init?.method === 'PUT')) {
        if (failQ3Annotation) return Response.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: '圈画服务暂不可用', retryable: true } }, { status: 503 });
        const body = JSON.parse(String(init.body ?? '{}')) as { expectedRevision?: number };
        return Response.json({ ok: true, value: { status: 'saved', newRevision: (body.expectedRevision ?? 0) + 1, replayed: false } });
      }
      if (url.pathname.includes('/scratch-drafts/') && url.pathname.endsWith('/q_5') && init?.method === 'PUT') {
        q5ScratchPutCount += 1;
        return Response.json({ ok: false, error: 'PAYLOAD_TOO_LARGE' }, { status: 413 });
      }
      if (url.pathname.endsWith('/commands') && init?.method === 'POST') {
        const cmd = JSON.parse(String(init.body ?? '{}')) as { nodeId: string; kind: string };
        submittedCommands.push({ nodeId: cmd.nodeId, kind: cmd.kind });
        return Response.json({ ok: true, value: { fact: null, view: { ...initialView, nodes: { ...initialView.nodes, [cmd.nodeId]: deliveredNode(cmd.nodeId, '') } } } });
      }
      return null;
    });
    vi.stubGlobal('fetch', fetchSpy);

    const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl: fetchSpy });
    const ws = render(
      <MemoryRouter>
        <KernelAttemptWorkspace runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID} spec={fixture.spec} publicItems={fixture.publicItems} client={client} initialView={initialView} onSubmitAttempt={onSubmitAttempt} />
      </MemoryRouter>,
    );

    await screen.findByText(/第一题：一次函数/);
    fireEvent.pointerDown(screen.getByRole('button', { name: '第 4 题更多' }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: '标记待检查' }));

    fireEvent.click(screen.getByRole('button', { name: /保存详情/ }));
    const drawer = await screen.findByRole('dialog', { name: '保存详情' });
    expect(within(drawer).getByRole('region', { name: '第 3 题保存状态' })).toHaveTextContent('题干圈画尚未同步到云端');
    expect(within(drawer).getByRole('region', { name: '第 5 题保存状态' })).toHaveTextContent('演草纸体积超限同步受拒');

    const scrollSpy = vi.fn();
    (document.querySelector('[data-question-id="q_3"]') as HTMLElement).scrollIntoView = scrollSpy;
    fireEvent.click(within(drawer).getByRole('button', { name: '跳转到第 3 题' }));
    expect(scrollSpy).toHaveBeenCalledTimes(1);

    setOnlineStatus(false);
    window.dispatchEvent(new Event('offline'));
    fireEvent.click(screen.getByRole('button', { name: '交卷' }));
    expect((await screen.findAllByText(/当前处于离线状态，无法交卷或提交本题/)).length).toBeGreaterThan(0);
    expect(onSubmitAttempt).not.toHaveBeenCalled();

    setOnlineStatus(true);
    window.dispatchEvent(new Event('online'));
    fireEvent.click(screen.getByRole('button', { name: '交卷' }));

    const dialog = await screen.findByRole('dialog', { name: '交卷前请确认' });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(q5ScratchPutCount).toBe(0);
    expect(within(dialog).getByRole('region', { name: '未作答题号' })).toHaveTextContent('第 2 题');
    expect(within(dialog).getByRole('region', { name: '已标记待查题号' })).toHaveTextContent('第 4 题');
    const unsyncedRegion = within(dialog).getByRole('region', { name: '未同步或同步失败的草稿与圈画' });
    expect(unsyncedRegion).toHaveTextContent('第 3 题：题干圈画尚未同步到云端');
    expect(unsyncedRegion).toHaveTextContent('第 5 题：演草纸体积超限同步受拒');

    failQ3Annotation = false;
    fireEvent.click(within(dialog).getByRole('button', { name: '先重试同步' }));
    await waitFor(() => expect(within(dialog).queryByText('第 3 题：题干圈画尚未同步到云端')).toBeNull());
    expect(within(dialog).getByText('第 5 题：演草纸体积超限同步受拒')).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: '忽略未同步项仍要交卷' }));
    await waitFor(() => expect(onSubmitAttempt).toHaveBeenCalledTimes(1));
    expect(submittedCommands).toContainEqual({ nodeId: 'q_2', kind: 'submit_delivery' });
    expect(confirmSpy).not.toHaveBeenCalled();
    ws.unmount();

    const settledRunId = 'run_settled_clean' as RunId;
    const otherRunId = 'run_active_keep' as RunId;
    const settledScope = makeLocalScope(settledRunId, STU_ID);
    const otherScope = makeLocalScope(otherRunId, STU_ID);
    const settledScalarKey = draftStorageKey(settledScope, 'scalar', 'q_1:response');
    const settledScratchKey = scratchDraftKey(settledScope, 'q_1');
    const settledAnnKey = questionAnnotationDraftKey(settledScope, settledRunId, 'q_1');
    const otherScalarKey = draftStorageKey(otherScope, 'scalar', 'q_1:response');

    await inkDraftVault.writeStrict(settledScalarKey, JSON.stringify('stale_scalar'));
    await inkDraftVault.writeStrict(settledScratchKey, JSON.stringify({ revision: 2, document: validNote }));
    await inkDraftVault.writeStrict(settledAnnKey, JSON.stringify({ confirmed: sampleAnnotationDraft }));
    await inkDraftVault.writeStrict(otherScalarKey, JSON.stringify('keep_active_run'));

    render(
      <MemoryRouter>
        <KernelAttemptWorkspace runId={settledRunId} namespaceId={NS_ID} principalId={STU_ID} readOnly spec={fixture.spec} publicItems={fixture.publicItems} client={client} initialView={{ ...initialView, runId: settledRunId, runCompleted: true }} />
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(inkDraftVault.readSync(settledScalarKey)).toBeUndefined();
      expect(inkDraftVault.readSync(settledScratchKey)).toBeUndefined();
      expect(inkDraftVault.readSync(settledAnnKey)).toBeUndefined();
    });
    expect(inkDraftVault.readSync(otherScalarKey)).toBe(JSON.stringify('keep_active_run'));
  });

  it('F2: failed or rejected onHostRequestSubmit clears wholeSubmitBypass in finally (never global) and never auto-confirms unanswered/flagged dialogs', async () => {
    const runId = 'run_f2_sticky' as RunId;
    const localScope = JSON.stringify(['ns_1', 'stu_1', 1, runId, 1]);
    await inkDraftVault.write(
      scratchDraftKey(localScope, 'q_2'),
      JSON.stringify({
        revision: 0, mutationId: '11111111-1111-4111-8111-111111111111',
        document: { version: 1, ink: { width: 1000, strokes: [{ tool: 'pen', color: '#1f2328', weight: 2.5, points: [{ x: 10, y: 10, p: 0.5, t: 0 }] }] }, paperHeightLogical: 400, background: 'grid' },
      }),
    );
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('Server Error', { status: 500 }));
    const hostSubmit = vi.fn().mockResolvedValue(false);

    render(
      <KernelAttemptBottomBar
        layoutMode="list" readOnly={false} totalCount={2} answeredCount={1} submittedCount={0}
        unansweredCount={1} flaggedCount={0} showSubmittedProgress={false} activeIndex={0} answerCardOpen={false}
        onToggleAnswerCard={() => {}} onPrevQuestion={() => {}} onNextQuestion={() => {}} onJumpNextUnanswered={() => {}}
        showPerQuestionSubmit={false} canSubmitCurrentNode={false} isCurrentNodeSubmitting={false}
        onSubmitCurrentNode={() => {}} onFlushDirtyNodes={async () => true}
        onInspectPostFlushState={() => ({ unansweredQuestionNos: [2], flaggedQuestionNos: [] })}
        onHostRequestSubmit={hostSubmit} nodeIds={['q_1', 'q_2']} runId={runId} localScope={localScope}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '交卷' }));
    fireEvent.click(await screen.findByRole('button', { name: '忽略未同步项仍要交卷' }));
    await waitFor(() => expect(hostSubmit).toHaveBeenCalledTimes(1));

    expect(kernelEvidenceSyncLedger.isWholeSubmitBypassActive(runId)).toBe(false);
    expect(kernelEvidenceSyncLedger.isWholeSubmitBypassActive()).toBe(false);

    const autoConfirmed = vi.fn();
    render(<AttemptSubmitConfirmDialog inspection={{ unansweredQuestionNos: [2], flaggedQuestionNos: [1] }} busy={false} onCancel={() => {}} onConfirm={autoConfirmed} />);
    expect(autoConfirmed).not.toHaveBeenCalled();
  });

  it('F3: settled readOnly pruneSettledRunVaultEntries preserves unsynced/denied scratchpad, failed/registry-pending annotations, and undelivered formal journals', async () => {
    const nsId = 'ns_f3' as NamespaceId;
    const stuId = 'stu_f3' as PrincipalId;
    const runId = 'run_settled_f3' as RunId;
    const scope = resolveValidatedLocalScope({ namespaceId: nsId, principalId: stuId, runId })!;

    const kScratch = scratchDraftKey(scope, 'q_1');
    const kAnn = questionAnnotationDraftKey(scope, runId, 'q_1');
    const kAnnReg = questionAnnotationDraftKey(scope, runId, 'q_unmounted');
    const kFormalClean = draftStorageKey(scope, 'scalar', 'q_1:response');
    const kFormalUndelivered = draftStorageKey(scope, 'scalar', 'q_2:response');
    const kJournalUndelivered = draftStorageKey(scope, 'submission', 'q_2');

    await inkDraftVault.write(
      kScratch,
      JSON.stringify({
        revision: 0, mutationId: '22222222-2222-4222-8222-222222222222', deniedReason: 'denied_content',
        document: { version: 1, ink: { width: 1000, strokes: [{ tool: 'pen', color: '#1f2328', weight: 2.5, points: [{ x: 1, y: 2, p: 0.5, t: 0 }] }] }, paperHeightLogical: 400, background: 'grid' },
      }),
    );
    await inkDraftVault.write(
      kAnn,
      JSON.stringify({
        confirmed: { kind: 'native', revision: 0, anchor: 'q_1', strokes: [] },
        pending: { mutationId: '33333333-3333-4333-8333-333333333333', draft: { kind: 'native', revision: 0, anchor: 'q_1', strokes: [{ strokeId: 's1', tool: 'pen', color: '#1d4ed8', width: 4, points: [{ x: 5, y: 5, pressure: 0.5, timestampMs: 1 }] }] } },
        syncStatus: 'failed',
      }),
    );
    await inkDraftVault.write(kAnnReg, JSON.stringify({ confirmed: { kind: 'native', revision: 1, anchor: 'q_unmounted', strokes: [] } }));
    setAnnotationSyncStatus(runId, 'q_unmounted', 'failed', undefined);

    await inkDraftVault.write(kFormalClean, JSON.stringify('B'));
    await inkDraftVault.write(kFormalUndelivered, JSON.stringify('C'));
    await persistSubmissionJournal(kJournalUndelivered, {
      state: 'prepared', operationId: 'sub_undelivered_q2' as OperationId,
      attemptIntent: { mode: 'start_new', expectedAttemptCount: 0 },
      entries: [{ kind: 'scalar', slotId: SLOT_ID, value: 'C' }],
    });

    const { spec, publicItems, view } = buildMultiChoiceFixture(nsId, runId, 2);
    const client = new OwnClassKernelClient({
      baseUrl: 'http://localhost',
      fetchImpl: vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, value: { revision: 0, draft: null } }), { status: 200, headers: { 'content-type': 'application/json' } })),
    });

    render(
      <MemoryRouter>
        <KernelAttemptWorkspace runId={runId} namespaceId={nsId} principalId={stuId} spec={spec} publicItems={publicItems} client={client} readOnly initialView={{ ...view, runCompleted: true }} />
      </MemoryRouter>,
    );

    await waitFor(() => expect(inkDraftVault.readSync(kFormalClean)).toBeUndefined());
    expect(inkDraftVault.readSync(kScratch)).toBeDefined();
    expect(inkDraftVault.readSync(kAnn)).toBeDefined();
    expect(inkDraftVault.readSync(kAnnReg)).toBeDefined();
    expect(inkDraftVault.readSync(kFormalUndelivered)).toBeDefined();
    expect(inkDraftVault.readSync(kJournalUndelivered)).toBeDefined();
  });

  it('F6: lazy-unmount (>20 questions) preserves 45s collapsed scratchpad keep-alive & pending 300ms cloud PUT, and explicit panel unmount fires detached cloud PUT immediately', async () => {
    const nsId = 'ns_f6' as NamespaceId;
    const stuId = 'stu_f6' as PrincipalId;
    const runId = 'run_lazy_25' as RunId;
    const { spec, publicItems, view } = buildMultiChoiceFixture(nsId, runId, 25);

    const observerCallbacks: Array<{ cb: IntersectionObserverCallback; observed: Set<Element> }> = [];
    const OriginalIO = globalThis.IntersectionObserver;
    class ControllableIO implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin: string;
      readonly thresholds = [0];
      private readonly rec: (typeof observerCallbacks)[number];
      constructor(cb: IntersectionObserverCallback, opts?: IntersectionObserverInit) {
        this.rootMargin = opts?.rootMargin ?? '0px';
        this.rec = { cb, observed: new Set() };
        observerCallbacks.push(this.rec);
      }
      observe(el: Element) { this.rec.observed.add(el); }
      unobserve(el: Element) { this.rec.observed.delete(el); }
      disconnect() { this.rec.observed.clear(); }
      takeRecords(): IntersectionObserverEntry[] { return []; }
    }
    globalThis.IntersectionObserver = ControllableIO as unknown as typeof IntersectionObserver;

    let scratchPutCalls = 0;
    const scope = resolveValidatedLocalScope({ namespaceId: nsId, principalId: stuId, runId })!;
    const unsyncedScratchPayload = JSON.stringify({
      revision: 0, mutationId: '44444444-4444-4444-8444-444444444444',
      document: { version: 1, ink: { width: 1000, strokes: [{ tool: 'pen', color: '#1f2328', weight: 2.5, points: [{ x: 10, y: 10, p: 0.5, t: 0 }] }] }, paperHeightLogical: 400, background: 'grid' },
    });
    await inkDraftVault.write(scratchDraftKey(scope, 'q_1'), unsyncedScratchPayload);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      if (init?.method === 'PUT') {
        scratchPutCalls += 1;
        return new Response(JSON.stringify({ ok: true, value: { status: 'saved', newRevision: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true, value: { revision: 0, document: null } }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const client = new OwnClassKernelClient({
      baseUrl: 'http://localhost',
      fetchImpl: (input, init) => {
        if (String(input).includes('/api/v3/scratch-drafts/')) {
          return globalThis.fetch(input, init);
        }
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, value: { revision: 0, draft: null } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      },
    });

    try {
      const { container, unmount: unmountWorkspace } = render(
        <MemoryRouter>
          <KernelAttemptWorkspace runId={runId} namespaceId={nsId} principalId={stuId} spec={spec} publicItems={publicItems} client={client} initialView={view} />
        </MemoryRouter>,
      );

      const q1Card = await waitFor(() => {
        const el = container.querySelector('[data-question-id="q_1"]');
        expect(el).toBeTruthy();
        return el as HTMLElement;
      });
      const scratchBtn = q1Card.querySelector('[data-paper-trigger]') as HTMLButtonElement;
      fireEvent.click(scratchBtn);
      await waitFor(() => expect(q1Card.querySelector('[aria-label="本题独立演算纸"]')).toBeTruthy());

      fireEvent.click(scratchBtn);
      expect(q1Card.querySelector('[aria-label="本题独立演算纸"]')).toBeTruthy();

      fireEvent.click(screen.getAllByRole('button', { name: /答题卡/ })[0]!);
      fireEvent.click(await screen.findByRole('button', { name: /第 10 题/ }));
      (document.activeElement as HTMLElement | null)?.blur?.();

      act(() => {
        for (const rec of observerCallbacks) {
          for (const el of rec.observed) {
            if (el.querySelector('[data-question-id="q_1"]') || el.id === 'node-q_1') {
              rec.cb([{ target: el, isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver);
            }
          }
        }
      });

      await new Promise((r) => setTimeout(r, 450));
      expect(container.querySelector('[data-lazy-placeholder="q_1"]')).toBeNull();
      expect(container.querySelector('[data-question-id="q_1"] [aria-label="本题独立演算纸"]')).not.toBeNull();
      expect(scratchPutCalls).toBe(1);
      unmountWorkspace();

      await inkDraftVault.write(scratchDraftKey(scope, 'q_2'), unsyncedScratchPayload);
      const directPanel = render(<KernelScratchpadPanel runId={runId} nodeId="q_2" scope={scope} inputEnabled />);
      await waitFor(() => expect(screen.getByLabelText('本题独立演算纸')).toBeTruthy());
      expect(scratchPutCalls).toBe(1);
      directPanel.unmount();
      await waitFor(() => expect(scratchPutCalls).toBe(2));
    } finally {
      globalThis.IntersectionObserver = OriginalIO;
    }
  });

  it('F7: static navigator.onLine===false (Linux/LAN Chromium) probes /api/health so reachable same-origin submits succeed while genuine cold-boot offline blocks with OFFLINE_SUBMIT_GUARD_MSG', async () => {
    const runId = 'run_f7_probe' as RunId;
    const localScope = makeLocalScope(runId);
    setOnlineStatus(false);

    let healthReachable = false;
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input), 'http://kernel.test');
      if (url.pathname === '/api/health') {
        if (!healthReachable) throw new TypeError('Failed to fetch');
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected fetch in F7: ${url.pathname}`);
    }));

    const hostSubmit = vi.fn().mockResolvedValue(true);
    const bar = render(
      <KernelAttemptBottomBar
        layoutMode="list" readOnly={false} totalCount={2} answeredCount={2} submittedCount={0}
        unansweredCount={0} flaggedCount={0} showSubmittedProgress={false} activeIndex={0} answerCardOpen={false}
        onToggleAnswerCard={() => {}} onPrevQuestion={() => {}} onNextQuestion={() => {}} onJumpNextUnanswered={() => {}}
        showPerQuestionSubmit={false} canSubmitCurrentNode={false} isCurrentNodeSubmitting={false}
        onSubmitCurrentNode={() => {}} onFlushDirtyNodes={async () => true}
        onInspectPostFlushState={() => ({ unansweredQuestionNos: [], flaggedQuestionNos: [] })}
        onHostRequestSubmit={hostSubmit} nodeIds={['q_1', 'q_2']} runId={runId} localScope={localScope}
      />,
    );

    // Cold-boot truly offline (/api/health fails): must block submission with offline alert
    fireEvent.click(screen.getByRole('button', { name: '交卷' }));
    expect(await screen.findByText(/当前处于离线状态，无法交卷或提交本题/)).toBeInTheDocument();
    expect(hostSubmit).not.toHaveBeenCalled();

    // Linux/Crostini/LAN Chromium where navigator.onLine stays false statically, but /api/health returns 200 OK
    bar.unmount();
    kernelEvidenceSyncLedger.resetForTest();
    setOnlineStatus(false);
    healthReachable = true;

    render(
      <KernelAttemptBottomBar
        layoutMode="list" readOnly={false} totalCount={2} answeredCount={2} submittedCount={0}
        unansweredCount={0} flaggedCount={0} showSubmittedProgress={false} activeIndex={0} answerCardOpen={false}
        onToggleAnswerCard={() => {}} onPrevQuestion={() => {}} onNextQuestion={() => {}} onJumpNextUnanswered={() => {}}
        showPerQuestionSubmit={false} canSubmitCurrentNode={false} isCurrentNodeSubmitting={false}
        onSubmitCurrentNode={() => {}} onFlushDirtyNodes={async () => true}
        onInspectPostFlushState={() => ({ unansweredQuestionNos: [], flaggedQuestionNos: [] })}
        onHostRequestSubmit={hostSubmit} nodeIds={['q_1', 'q_2']} runId={runId} localScope={localScope}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '交卷' }));
    await waitFor(() => expect(hostSubmit).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/当前处于离线状态，无法交卷或提交本题/)).toBeNull();
  });

  it('F8: focusing a neighboring question below a failed annotation does not auto-flush or collapse its retry row mid-click', async () => {
    const nsId = 'ns_f8' as NamespaceId;
    const stuId = 'stu_f8' as PrincipalId;
    const runId = 'run_f8' as RunId;
    const scope = resolveValidatedLocalScope({ namespaceId: nsId, principalId: stuId, runId })!;
    const { spec, publicItems, view } = buildMultiChoiceFixture(nsId, runId, 2);

    const sampleDraft = {
      kind: 'native' as const, revision: 0, anchor: 'question-annotation-target-q_1',
      strokes: [{ strokeId: 's_q1_1', tool: 'pen' as const, color: '#1d4ed8', width: 4, points: [{ x: 40, y: 50, pressure: 0.5, timestampMs: 1 }, { x: 80, y: 90, pressure: 0.5, timestampMs: 12 }] }],
    };
    await inkDraftVault.writeStrict(
      questionAnnotationDraftKey(scope, runId, 'q_1'),
      JSON.stringify({
        confirmed: { kind: 'native', revision: 0, anchor: 'question-annotation-target-q_1', strokes: [] },
        pending: { draft: sampleDraft, mutationId: '88888888-8888-4888-8888-888888888888' },
        syncStatus: 'failed',
      }),
    );

    let q1PostCalls = 0;
    const fetchSpy = createAuxFetchStub((url, init) => {
      if (url.pathname.includes('/annotations/') && url.pathname.endsWith('/q_1') && (init?.method === 'POST' || init?.method === 'PUT')) {
        q1PostCalls += 1;
        return Response.json({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: '圈画暂不可用', retryable: true } }, { status: 503 });
      }
      return null;
    });
    vi.stubGlobal('fetch', fetchSpy);
    const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl: fetchSpy });

    render(
      <MemoryRouter>
        <KernelAttemptWorkspace runId={runId} namespaceId={nsId} principalId={stuId} spec={spec} publicItems={publicItems} client={client} initialView={view} />
      </MemoryRouter>,
    );

    const q1Card = await waitFor(() => document.getElementById('node-q_1') as HTMLElement);
    const q1AnnTrigger = q1Card.querySelector('[data-tool-trigger="ownclass.annotation"] button') as HTMLButtonElement;
    fireEvent.click(q1AnnTrigger);

    await within(q1Card).findByRole('button', { name: '重试保存圈画' });
    const baselineCalls = q1PostCalls;

    // 1. Focusing q_2 on mousedown (before mouseup/click) must NOT flush q_1 or collapse q_1's retry row
    const q2Card = document.getElementById('node-q_2') as HTMLElement;
    const q2AnnTrigger = q2Card.querySelector('[data-tool-trigger="ownclass.annotation"] button') as HTMLButtonElement;
    fireEvent.focus(q2AnnTrigger);
    expect(q1PostCalls).toBe(baselineCalls);
    expect(within(q1Card).getByRole('button', { name: '重试保存圈画' })).toBeInTheDocument();

    // 2. Completing the click activates q_2's annotation tool cleanly without firing a redundant failed POST on q_1
    fireEvent.click(q2AnnTrigger);
    expect(q2AnnTrigger).toHaveAttribute('aria-pressed', 'true');
    expect(q1PostCalls).toBe(baselineCalls);
  });
});
