// @vitest-environment jsdom
import type {
  ActorOpaqueId, AttemptId, DeliveryFact, DeliveryId, ItemId, ItemVersion,
  NamespaceId, NodeId, OperationId, ProjectedNodeView, ProjectedView, RunId, SlotId, VersionedDigest,
} from '@learning-kernel/core';
import { OwnClassKernelClient, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  aiMaterialBatchUploadRequestSchema, aiTaskCreateRequestSchema,
  type AiMessage, type AiStatusData, type AiTaskPublic, type TeacherAttemptDetailData,
} from '@tutor/contract';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindPracticePreferenceAccount, savePracticePreference } from '@/features/practice-prefs/practice-preference-store';
import { aiLearningFixture, aiPortalRequest } from '@/test/kernel-ai-learning-fixture';
import {
  KernelAiCompanionDock,
  setAiCompanionDisplayMode,
} from '../KernelAiCompanionDock';
import { KernelAiCompanionPanel } from '../KernelAiCompanionPanel';
import { KernelAttemptWorkspace } from '../KernelAttemptWorkspace';
import { KernelFormalQuestionAiSection } from '../KernelFormalQuestionAiSection';
import { KernelInkViewer } from '../KernelInkViewer';
import { KernelTeacherQuestionCard } from '../KernelTeacherQuestionCard';

type AiTaskMaterialItem = AiTaskPublic['materials'][number];

const FORBIDDEN_ANCESTOR_CLASS_RE =
  /(?:^|\s)(?:transform|-?translate-|scale-|rotate-|skew-|filter|backdrop-blur|backdrop-filter|contain-)/;

function assertZeroTransformAncestorChain(target: Element | null) {
  expect(target).not.toBeNull();
  let cur: Element | null = target;
  while (cur && cur !== document.documentElement) {
    const cls = cur.getAttribute('class') ?? '';
    expect(cls).not.toMatch(FORBIDDEN_ANCESTOR_CLASS_RE);
    if (cur instanceof HTMLElement) {
      expect(cur.style.transform).toBe('');
      expect(cur.style.filter).toBe('');
      expect(cur.style.contain).toBe('');
    }
    cur = cur.parentElement;
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  window.localStorage.clear();
  setAiCompanionDisplayMode('floating');
  if (typeof URL.createObjectURL !== 'function') {
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: () => 'blob:ownclass-test/long-ink-snapshot',
    });
  } else {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:ownclass-test/long-ink-snapshot');
  }
  if (typeof URL.revokeObjectURL !== 'function') {
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: () => {},
    });
  } else {
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  }
});

afterEach(() => {
  cleanup();
  bindPracticePreferenceAccount(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe('KernelFormalQuestionAiSection: KaTeX rendering, prompt chips, atomic ink material upload & dock toggle', () => {
  const RUN_ID = 'run_track5_ai';
  const QUESTION_ID = 'q_quadratic_1';
  const ATTEMPT_ID = 'dea80000-cafe-4050-b101-000000000021';
  const PUBLIC_ID = 'public_quadratic';
  const lesson = () => aiLearningFixture({
    runId: RUN_ID, attemptId: ATTEMPT_ID, questions: { [QUESTION_ID]: PUBLIC_ID },
  });
  const TASK_ID = '11111111-2222-4333-8444-555555555555';
  const MAT_DRAFT_ID = '22222222-3333-4444-8555-666666666661';
  const MAT_FORMAL_ID = '22222222-3333-4444-8555-666666666662';

  function makeOpenStatus(completed: boolean): AiStatusData {
    return {
      resolution: completed
        ? { usable: true, mode: 'open_study', reason: 'completed' }
        : { usable: true, mode: 'guided_only', reason: 'teacher_default' },
      completed,
      channelDefault: 'inapp',
      connectionReady: true,
      firstUseRequired: false,
      taskSummary: { total: 0, active: 0, unreadReplies: 0 },
    };
  }

  function makeTask(overrides: Partial<AiTaskPublic> = {}): AiTaskPublic {
    return {
      id: TASK_ID, attemptId: ATTEMPT_ID, questionId: PUBLIC_ID,
      questionRevisionId: `${RUN_ID}:${QUESTION_ID}:item_1@1`,
      channel: 'inapp', status: 'replied', modeAtSend: 'guided_only', question: '帮我看卡在哪一步',
      beforeSubmit: true, contextVersion: 'ctx-v1', snapshotAt: '2026-12-09T08:00:00.000Z',
      hasReply: true, replyDeliveredAt: '2026-12-09T08:00:02.000Z', errorText: null, retryCount: 0,
      archivedAt: null, allowedActions: ['followup', 'share', 'archive'], materials: [],
      createdAt: '2026-12-09T08:00:00.000Z', updatedAt: '2026-12-09T08:00:02.000Z',
      ...overrides,
    };
  }

  it('renders LaTeX formulas as KaTeX DOM, fills input from prompt chips, uploads checked ink layers in one atomic POST, and previews thumbnails', async () => {
    window.localStorage.setItem(
      `ownclass:scratchpad:v1:${JSON.stringify([`scope:${RUN_ID}`, QUESTION_ID])}`,
      JSON.stringify({
        revision: 1,
        document: {
          version: 1,
          paperHeightLogical: 600,
          background: 'grid',
          ink: {
            width: 1000,
            strokes: [
              {
                id: 'scratch_stk_01',
                tool: 'pen',
                color: '#1f2328',
                weight: 3,
                points: [
                  { x: 100, y: 120, p: 0.5, t: 0 },
                  { x: 260, y: 180, p: 0.6, t: 40 },
                ],
              },
            ],
          },
        },
      }),
    );
    window.localStorage.setItem(
      `ownclass:formal-answer:v1:${JSON.stringify([`scope:${RUN_ID}`, 'ink', `${QUESTION_ID}:main`])}`,
      JSON.stringify({
        engine: 'ink-kit',
        logicalWidth: 1000,
        strokes: [
          {
            strokeId: 'formal_stk_01',
            tool: 'pen',
            color: '#1d4ed8',
            width: 4,
            points: [
              { x: 80, y: 200, pressure: 0.7, timestampMs: 0 },
              { x: 320, y: 240, pressure: 0.8, timestampMs: 60 },
            ],
          },
        ],
      }),
    );

    let currentTask: AiTaskPublic | null = null;
    let currentMessages: AiMessage[] = [];
    const materialUploads: Array<{
      readonly portalHeader: string | null;
      readonly payload: ReturnType<typeof aiMaterialBatchUploadRequestSchema.parse>;
    }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const action = aiPortalRequest(input, init);
        if (action?.op === 'student.aiStatus') {
          return jsonResponse({ ok: true, data: makeOpenStatus(false) });
        }
        if (action?.op === 'student.aiTasks') {
          return jsonResponse({
            ok: true,
            data: { tasks: currentTask ? [currentTask] : [], nextCursor: null },
          });
        }
        if (action?.op === 'student.createAiTask') {
          const req = aiTaskCreateRequestSchema.parse(action.params);
          expect(req.attemptId).toBe(ATTEMPT_ID);
          expect(req.questionId).toBe(PUBLIC_ID);
          expect(req.materials).toEqual({
            annotation: false,
            draft: true,
            formalInk: true,
          });
          currentTask = makeTask({
            question: req.question,
            status: 'created',
            hasReply: false,
            replyDeliveredAt: null,
            allowedActions: ['dispatch', 'share', 'cancel'],
          });
          currentMessages = [
            {
              id: '33333333-4444-4555-8666-777777777771',
              taskId: TASK_ID,
              role: 'student',
              contentMd: req.question,
              createdAt: '2026-12-09T08:00:00.000Z',
            },
          ];
          return jsonResponse({ ok: true, data: currentTask }, 201);
        }
        if (url === `/api/student/ai/tasks/${TASK_ID}/materials` && init?.method === 'POST') {
          const headers = new Headers(init.headers);
          const parsedBody = aiMaterialBatchUploadRequestSchema.parse(
            JSON.parse(String(init.body)),
          );
          materialUploads.push({
            portalHeader: headers.get('x-portal'),
            payload: parsedBody,
          });
          const savedMaterials: AiTaskMaterialItem[] = parsedBody.items.map((item, idx) => ({
            id: idx === 0 ? MAT_DRAFT_ID : MAT_FORMAL_ID,
            taskId: TASK_ID,
            kind: item.kind,
            pageIndex: item.pageIndex,
            pixelWidth: item.pixelWidth,
            pixelHeight: item.pixelHeight,
            byteSize: 69,
            hash: 'a'.repeat(64),
            state: 'ready',
            missingReason: null,
          }));
          currentTask = makeTask({
            question: currentTask?.question ?? '检查我上面的手写推导',
            status: 'replied',
            materials: savedMaterials,
          });
          currentMessages = [
            ...currentMessages,
            {
              id: '33333333-4444-4555-8666-777777777772',
              taskId: TASK_ID,
              role: 'assistant',
              contentMd: '注意二次项配方：$x^2+1 \\ge 1$ 恒成立。',
              createdAt: '2026-12-09T08:00:02.000Z',
            },
          ];
          return jsonResponse({
            ok: true,
            data: { materials: savedMaterials, totalBytes: 138 },
          });
        }
        if (action?.op === 'student.aiTaskDetail' && action.params.id === TASK_ID) {
          return jsonResponse({
            ok: true,
            data: { task: currentTask, messages: currentMessages, facts: [] },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    const { container } = render(
      <MemoryRouter>
        <KernelFormalQuestionAiSection runId={RUN_ID} nodeId={QUESTION_ID} />
      </MemoryRouter>,
      { wrapper: lesson().Host },
    );

    const chip = await screen.findByRole('button', { name: '检查我上面的手写推导' });
    expect(screen.getByRole('button', { name: '提示一下切入点，先别给答案' })).toBeInTheDocument();
    fireEvent.click(chip);
    expect(screen.getByLabelText('本题求助问题')).toHaveValue('检查我上面的手写推导');

    fireEvent.click(screen.getByLabelText('附带演算草稿'));
    fireEvent.click(screen.getByLabelText('附带正式手写'));
    fireEvent.click(screen.getByRole('button', { name: '发送求助' }));

    await waitFor(() => expect(materialUploads).toHaveLength(1));
    expect(materialUploads[0]?.portalHeader).toBe('student');
    expect(materialUploads[0]?.payload.finalize).toBe(true);
    expect(materialUploads[0]?.payload.items.map((i) => i.kind)).toEqual(['draft', 'formal_ink']);

    await waitFor(() => {
      expect(container.querySelector('.katex')).not.toBeNull();
    });

    const draftThumb = await screen.findByAltText('演算草稿快照');
    expect(draftThumb).toHaveAttribute(
      'src',
      `/api/student/ai/tasks/${TASK_ID}/materials/${MAT_DRAFT_ID}.png`,
    );
    expect(screen.getByAltText('正式手写快照')).toBeInTheDocument();

    fireEvent.click(draftThumb.closest('button')!);
    expect(await screen.findByRole('button', { name: '关闭' })).toBeInTheDocument();
  });

  it('sends { items: [], finalize: true } immediately when a material layer is checked on an empty canvas so server 15s lock releases', async () => {
    const materialPayloads: unknown[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const action = aiPortalRequest(input, init);
        if (action?.op === 'student.aiStatus') {
          return jsonResponse({ ok: true, data: makeOpenStatus(true) });
        }
        if (action?.op === 'student.aiTasks') {
          return jsonResponse({ ok: true, data: { tasks: [], nextCursor: null } });
        }
        if (url.includes('/api/v3/annotations/')) {
          return jsonResponse({ ok: true, value: { revision: 0, draft: null } });
        }
        if (action?.op === 'student.createAiTask') {
          const created = makeTask({ status: 'created', hasReply: false, materials: [] });
          return jsonResponse({ ok: true, data: created }, 201);
        }
        if (url === `/api/student/ai/tasks/${TASK_ID}/materials` && init?.method === 'POST') {
          const parsed = aiMaterialBatchUploadRequestSchema.parse(JSON.parse(String(init.body)));
          materialPayloads.push(parsed);
          return jsonResponse({ ok: true, data: { materials: [], totalBytes: 0 } });
        }
        if (action?.op === 'student.aiTaskDetail' && action.params.id === TASK_ID) {
          return jsonResponse({
            ok: true,
            data: { task: makeTask(), messages: [], facts: [] },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    render(
      <MemoryRouter>
        <KernelFormalQuestionAiSection runId={RUN_ID} nodeId={QUESTION_ID} />
      </MemoryRouter>,
      { wrapper: lesson().Host },
    );

    const postChip = await screen.findByRole('button', { name: '为什么我的解法不对' });
    fireEvent.click(postChip);
    fireEvent.click(screen.getByLabelText('附带题面圈画'));
    fireEvent.click(screen.getByRole('button', { name: '发送求助' }));

    await waitFor(() => expect(materialPayloads).toHaveLength(1));
    expect(materialPayloads[0]).toEqual({ items: [], finalize: true });
  });

  it('toggles KernelAiCompanionPanel between floating and side-by-side docked mode with zero transform classes', async () => {
    const client = new OwnClassKernelClient({
      baseUrl: 'http://kernel.test',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/api/v3/cognitive/memories')) {
          throw new Error(`Unexpected cognitive memories request: ${url}`);
        }
        return jsonResponse(
          {
            ok: true,
            value: {
              transcriptId: 'chat_math',
              createdAt: '2026-12-09T08:00:00.000Z',
              content: {
                turns: [
                  {
                    role: 'assistant',
                    text: '导数公式：$(x^2)^\\prime = 2x$',
                    createdAt: '2026-12-09T08:00:01.000Z',
                  },
                ],
              },
            },
          },
          200,
        );
      },
    });

    const { container } = render(
      <KernelAiCompanionDock
        open
        companion={<KernelAiCompanionPanel client={client} transcriptId="chat_math" />}
      >
        <div data-testid="main-paper">题目作答主区</div>
      </KernelAiCompanionDock>,
    );

    await waitFor(() => {
      expect(container.querySelector('.katex')).not.toBeNull();
    });

    const dockRoot = container.querySelector('[data-slot="ai-companion-dock"]')!;
    expect(dockRoot).toHaveAttribute('data-dock-mode', 'floating');
    const floatingDrawer = container.querySelector('[data-slot="ai-companion-floating-drawer"]')!;
    expect(floatingDrawer).not.toBeNull();
    expect(floatingDrawer.className).toContain('fixed');
    assertZeroTransformAncestorChain(floatingDrawer);

    fireEvent.click(screen.getByRole('button', { name: '浮层面板' }));
    expect(dockRoot).toHaveAttribute('data-dock-mode', 'docked');
    expect(screen.getByLabelText('右侧并排伴学栏').className).not.toMatch(
      FORBIDDEN_ANCESTOR_CLASS_RE,
    );
  });

  it('mounts KernelAiCompanionDock inside real KernelAttemptWorkspace and toggles floating <-> docked live on both standalone and material-split questions with zero transform ancestors', async () => {
    bindPracticePreferenceAccount('stu-dock-test');
    savePracticePreference({ feedback: 'per_question', layout: 'list' });

    const wsRunId = 'run_ws_dock_real' as RunId;
    const soloNodeId = 'q_solo_ink' as NodeId;
    const matNodeId = 'q_mat_split' as NodeId;
    const matItemId = 'mat_shared_passage' as ItemId;
    const slotId = 'main' as SlotId;
    const ver = '1.0.0' as ItemVersion;
    const ns = 'ns_dock' as NamespaceId;

    const spec: PublicRunSpec = {
      specId: 'spec_ws_dock',
      version: '1.0.0',
      nodes: [
        {
          nodeId: soloNodeId,
          materialRefs: [],
          slots: [
            {
              slotId,
              itemRef: { itemId: soloNodeId as unknown as ItemId, version: ver },
              acceptKinds: ['scalar', 'artifact_ref'],
              artifactDriverId: 'ownclass.ink',
            },
          ],
        },
        {
          nodeId: matNodeId,
          materialRefs: [{ itemId: matItemId, version: ver }],
          slots: [
            {
              slotId,
              itemRef: { itemId: matNodeId as unknown as ItemId, version: ver },
              acceptKinds: ['scalar', 'artifact_ref'],
              artifactDriverId: 'ownclass.ink',
            },
          ],
        },
      ],
    };

    const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>([
      [
        `${soloNodeId}@${ver}`,
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: soloNodeId as unknown as ItemId,
          version: ver,
          kind: 'ownclass.question.response',
          visibility: 'public',
          createdAt: '2026-12-09T08:00:00.000Z',
          publicPayload: {
            id: 'solo-q1',
            type: 'response',
            difficulty: 2,
            knowledge: ['单调性'],
            stemMd: '普通解答题：证明 $f(x)=x^3$ 在 $\\mathbb{R}$ 上单调递增。',
            hintCount: 0,
          },
        },
      ],
      [
        `${matItemId}@${ver}`,
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: matItemId,
          version: ver,
          kind: 'ownclass.material',
          visibility: 'public',
          createdAt: '2026-12-09T08:00:00.000Z',
          publicPayload: {
            title: '函数与导数阅读材料',
            contentMd: '设可导函数在区间内导数恒正，则该函数在此区间严格递增。',
          },
        },
      ],
      [
        `${matNodeId}@${ver}`,
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: matNodeId as unknown as ItemId,
          version: ver,
          kind: 'ownclass.question.response',
          visibility: 'public',
          createdAt: '2026-12-09T08:00:00.000Z',
          publicPayload: {
            id: 'mat-q2',
            type: 'response',
            difficulty: 3,
            knowledge: ['导数应用'],
            stemMd: '材料分栏题：结合左侧材料说明极值点判别条件。',
            hintCount: 0,
          },
        },
      ],
    ]);

    const initialView: ProjectedView = {
      runId: wsRunId,
      policyRevision: 1,
      deadlineRevision: 1,
      runCompleted: false,
      deadlinePassed: false,
      nodes: {
        [soloNodeId]: {
          nodeId: soloNodeId,
          active: true,
          unlocked: true,
          completed: false,
          hasPendingEval: false,
          attemptCount: 0,
          canStartNewAttempt: true,
          allowedCommands: ['submit_delivery'],
          attempts: [],
        },
        [matNodeId]: {
          nodeId: matNodeId,
          active: true,
          unlocked: true,
          completed: false,
          hasPendingEval: false,
          attemptCount: 0,
          canStartNewAttempt: true,
          allowedCommands: ['submit_delivery'],
          attempts: [],
        },
      },
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/student/ai/status?')) {
          return jsonResponse({ ok: true, data: makeOpenStatus(false) });
        }
        if (url.includes('/api/student/ai/tasks?')) {
          return jsonResponse({ ok: true, data: { tasks: [], nextCursor: null } });
        }
        if (url.includes('/api/v3/cognitive/memories')) {
          throw new Error(`Unexpected cognitive memories request: ${url}`);
        }
        if (url.includes('/api/v3/annotations/') || url.includes('/api/v3/scratch-drafts/')) {
          return jsonResponse({ ok: true, value: { revision: 0, draft: null, document: null } });
        }
        return jsonResponse({ ok: true, data: { items: {} }, value: { items: {} } });
      }),
    );

    const client = new OwnClassKernelClient({
      baseUrl: 'http://localhost',
      fetchImpl: (input, init) => fetch(input, init),
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const { container } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <KernelAttemptWorkspace
            runId={wsRunId}
            spec={spec}
            publicItems={publicItems}
            client={client}
            initialView={initialView}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const soloCard = await waitFor(() => {
      const el = container.querySelector(`[data-question-id="${soloNodeId}"]`);
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    const matCard = container.querySelector(`[data-question-id="${matNodeId}"]`) as HTMLElement;
    expect(matCard).not.toBeNull();

    // 1. 打开普通题 AI 伴学 -> 默认 floating 真浮层，祖先链零 transform，切换至 docked 再切回 floating
    fireEvent.click(within(soloCard).getByRole('button', { name: 'AI 伴学' }));
    const soloDock = soloCard.querySelector('[data-slot="ai-companion-dock"]')!;
    expect(soloDock).toHaveAttribute('data-dock-mode', 'floating');
    expect(soloCard.querySelector('[data-slot="ai-companion-floating-drawer"]')).not.toBeNull();
    assertZeroTransformAncestorChain(soloCard.querySelector(`[data-formal-ink-workspace="${soloNodeId}:${slotId}"]`));
    assertZeroTransformAncestorChain(soloCard.querySelector('[data-slot="ai-companion-floating-drawer"]'));

    fireEvent.click(within(soloCard).getByRole('button', { name: '浮层面板' }));
    expect(soloDock).toHaveAttribute('data-dock-mode', 'docked');
    expect(soloCard.querySelector('[data-slot="ai-companion-dock-rail"]')).not.toBeNull();
    assertZeroTransformAncestorChain(soloCard.querySelector(`[data-formal-ink-workspace="${soloNodeId}:${slotId}"]`));
    assertZeroTransformAncestorChain(soloCard.querySelector('[data-slot="ai-companion-dock-rail"]'));

    fireEvent.click(within(soloCard).getByRole('button', { name: '右侧并排对照' }));
    expect(soloDock).toHaveAttribute('data-dock-mode', 'floating');
    fireEvent.click(within(soloCard).getByRole('button', { name: 'AI 伴学' }));
    expect(soloCard.querySelector('[data-slot="ai-companion-floating-drawer"]')).toBeNull();

    // 2. 打开材料分栏题 AI 伴学 -> 同样在 floating 与 docked 之间实时双向切换且手写祖先链零 transform
    fireEvent.click(within(matCard).getByRole('button', { name: 'AI 伴学' }));
    const matDock = matCard.querySelector('[data-slot="ai-companion-dock"]')!;
    expect(matDock).toHaveAttribute('data-dock-mode', 'floating');
    expect(matCard.querySelector('[data-slot="ai-companion-floating-drawer"]')).not.toBeNull();
    assertZeroTransformAncestorChain(matCard.querySelector(`[data-formal-ink-workspace="${matNodeId}:${slotId}"]`));

    fireEvent.click(within(matCard).getByRole('button', { name: '浮层面板' }));
    expect(matDock).toHaveAttribute('data-dock-mode', 'docked');
    expect(matCard.querySelector('[data-slot="ai-companion-dock-rail"]')).not.toBeNull();
    assertZeroTransformAncestorChain(matCard.querySelector(`[data-formal-ink-workspace="${matNodeId}:${slotId}"]`));
    assertZeroTransformAncestorChain(matCard.querySelector('[data-slot="ai-companion-dock-rail"]'));

    fireEvent.click(within(matCard).getByRole('button', { name: '右侧并排对照' }));
    expect(matDock).toHaveAttribute('data-dock-mode', 'floating');
  });
});

describe('KernelInkViewer + InkLightbox + InkReplay: dual-portal x-portal auth, 3800px long paper & single-stroke stepping', () => {
  const RUN_ID = 'run_ink_dual' as RunId;
  const NODE_ID = 'node_solve_1';
  const ARTIFACT_REF = {
    driverId: 'ownclass.ink',
    artifactId: 'ink_long3800',
    revision: 1,
  };
  const EXPECTED_DOC_URL = `/api/kernel/artifacts/ownclass.ink/ink_long3800/1?runId=${RUN_ID}&nodeId=${NODE_ID}`;

  const REPLAY_STROKES_PAYLOAD = {
    ok: true,
    value: {
      mimeType: 'application/vnd.ownclass.ink+json',
      generatedFromRevision: 1,
      representation: {
        engine: 'atrament',
        logicalWidth: 1000,
        hasPng: true,
        pngSize: { width: 1000, height: 3800 },
        strokeCount: 3,
        strokes: [
          {
            id: 'stroke_step_01',
            tool: 'pen',
            color: '#1f2328',
            weight: 4,
            points: [
              { x: 100, y: 120, p: 0.6, t: 0 },
              { x: 300, y: 160, p: 0.7, t: 400 },
            ],
          },
          {
            id: 'stroke_step_02',
            tool: 'pen',
            color: '#1d4ed8',
            weight: 4,
            points: [
              { x: 120, y: 1800, p: 0.6, t: 0 },
              { x: 420, y: 1900, p: 0.7, t: 500 },
            ],
          },
          {
            id: 'stroke_step_03',
            tool: 'pen',
            color: '#dc2626',
            weight: 4,
            points: [
              { x: 150, y: 3650, p: 0.6, t: 0 },
              { x: 480, y: 3740, p: 0.7, t: 600 },
            ],
          },
        ],
        deleted: [],
      },
    },
  };

  function makeArtifactClient(): OwnClassKernelClient {
    return new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('format=png')) {
          return new Response(new Uint8Array([137, 80, 78, 71]), {
            status: 200,
            headers: { 'content-type': 'image/png' },
          });
        }
        return jsonResponse(REPLAY_STROKES_PAYLOAD);
      },
    });
  }

  it('preserves 1000×3800 natural aspect ratio without max-h-[420px] truncation, sends portal-specific x-portal header without cross-portal cache leak, and steps strokes back/forward', async () => {
    const replayPortalHeaders: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        expect(url).toBe(EXPECTED_DOC_URL);
        const portalHeader = new Headers(init?.headers).get('x-portal') ?? '';
        replayPortalHeaders.push(portalHeader);
        if (portalHeader !== 'student' && portalHeader !== 'teacher') {
          return jsonResponse({ error: { message: 'Unauthorized portal' } }, 401);
        }
        return jsonResponse(REPLAY_STROKES_PAYLOAD);
      }),
    );

    const sharedQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const client = makeArtifactClient();

    const studentView = render(
      <QueryClientProvider client={sharedQueryClient}>
        <KernelInkViewer
          runId={RUN_ID}
          nodeId={NODE_ID}
          artifactRef={ARTIFACT_REF}
          client={client}
          portal="student"
        />
      </QueryClientProvider>,
    );

    const snapshotImg = (await screen.findByAltText('已保存的手写作答')) as HTMLImageElement;
    expect(snapshotImg.getAttribute('width')).toBe('1000');
    expect(snapshotImg.getAttribute('height')).toBe('3800');
    expect(snapshotImg.style.aspectRatio).toBe('1000 / 3800');
    expect(studentView.container.innerHTML).not.toContain('max-h-[420px]');

    fireEvent.click(screen.getByRole('button', { name: '放大与逐笔回放' }));
    const replayTab = await screen.findByRole('button', { name: '回放' });
    fireEvent.click(replayTab);

    const nextStrokeBtn = await screen.findByRole('button', { name: '下一笔' });
    const prevStrokeBtn = screen.getByRole('button', { name: '上一笔' });
    const slider = screen.getByLabelText('回放进度') as HTMLInputElement;

    expect(replayPortalHeaders).toEqual(['student']);
    expect(Number(slider.value)).toBe(0);
    expect(prevStrokeBtn).toBeDisabled();
    expect(nextStrokeBtn).not.toBeDisabled();

    fireEvent.click(nextStrokeBtn);
    const afterFirstStrokeMs = Number(slider.value);
    expect(afterFirstStrokeMs).toBeGreaterThan(0);
    expect(prevStrokeBtn).not.toBeDisabled();

    fireEvent.click(nextStrokeBtn);
    const afterSecondStrokeMs = Number(slider.value);
    expect(afterSecondStrokeMs).toBeGreaterThan(afterFirstStrokeMs);

    fireEvent.click(prevStrokeBtn);
    expect(Number(slider.value)).toBeCloseTo(afterFirstStrokeMs, 1);

    fireEvent.click(prevStrokeBtn);
    expect(Number(slider.value)).toBe(0);
    expect(prevStrokeBtn).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    studentView.unmount();

    render(
      <QueryClientProvider client={sharedQueryClient}>
        <KernelInkViewer
          runId={RUN_ID}
          nodeId={NODE_ID}
          artifactRef={ARTIFACT_REF}
          client={client}
          portal="teacher"
        />
      </QueryClientProvider>,
    );

    await screen.findByAltText('已保存的手写作答');
    fireEvent.click(screen.getByRole('button', { name: '放大与逐笔回放' }));
    fireEvent.click(await screen.findByRole('button', { name: '回放' }));

    await screen.findByRole('button', { name: '下一笔' });
    expect(replayPortalHeaders).toEqual(['student', 'teacher']);
  });
});

describe('KernelTeacherQuestionCard: OptionComparisonList wrong vs correct highlighting & 5-item telemetry badges', () => {
  const RUN_ID = 'run_teacher_card' as RunId;
  const NODE_ID = 'q_choice_deriv' as PublicRunSpec['nodes'][number]['nodeId'];
  const SLOT_ID = 'main' as PublicRunSpec['nodes'][number]['slots'][number]['slotId'];
  const ATTEMPT_ID = 'att_1' as AttemptId;
  const DELIVERY_ID = 'del_1' as DeliveryId;

  const NODE_SPEC: PublicRunSpec['nodes'][number] = {
    nodeId: NODE_ID,
    materialRefs: [],
    slots: [
      {
        slotId: SLOT_ID,
        itemRef: { itemId: 'item_q1' as never, version: '1' as never },
        acceptKinds: ['scalar'],
      },
    ],
  };

  const PUBLIC_ITEMS = new Map<string, RunBootstrapData['publicItems'][number]>([
    [
      'item_q1@1',
      {
        schemaVersion: 1,
        namespaceId: 'default' as never,
        itemId: 'item_q1' as never,
        version: '1' as never,
        kind: 'ownclass.question.choice',
        visibility: 'public',
        createdAt: '2026-12-09T08:00:00.000Z',
        publicPayload: {
          type: 'choice',
          stemMd: '已知函数 $f(x)=x^2$，则 $f^\\prime(3)$ 等于多少？',
          options: ['3', '9', '6', '12'],
        },
      },
    ],
  ]);

  const DELIVERY_FACT: DeliveryFact = {
    envelopeVersion: 1,
    payloadVersion: 1,
    kind: 'delivery',
    factId: DELIVERY_ID,
    runSeq: 1,
    runId: RUN_ID,
    operationId: 'op_del_1' as OperationId,
    payloadHash: `sha256:jcs-v1:${'0'.repeat(64)}` as VersionedDigest,
    actorOpaqueId: 'learner_1' as ActorOpaqueId,
    actorKind: 'human',
    recordedAt: '2026-12-09T08:02:00.000Z',
    nodeId: NODE_ID,
    attemptId: ATTEMPT_ID,
    isPostReveal: false,
    entries: [{ slotId: SLOT_ID, payload: { kind: 'scalar', value: 'B' } }],
  };

  const NODE_VIEW: ProjectedNodeView = {
    nodeId: NODE_ID,
    active: false,
    unlocked: true,
    completed: true,
    hasPendingEval: false,
    attemptCount: 1,
    canStartNewAttempt: false,
    allowedCommands: ['record_verdict'],
    attempts: [{ attemptId: ATTEMPT_ID, sequence: 1, deliveries: [DELIVERY_FACT] }],
    feedback: {
      verdictFields: { outcome: 'incorrect', score: 0 },
      unitVerdicts: [],
    },
  };

  function makeAttemptMeta(
    questionOverride: Partial<TeacherAttemptDetailData['questions'][number]> = {},
  ): TeacherAttemptDetailData {
    return {
      sourceType: 'assignment',
      courseId: '33333333-3333-4333-8333-333333333333',
      courseName: '高二数学',
      assignmentId: '44444444-4444-4444-8444-444444444444',
      assignmentTitle: '导数基础检测',
      unitId: null,
      unitTitle: null,
      attemptNo: 1,
      attemptId: '55555555-5555-4555-8555-555555555555',
      studentId: '66666666-6666-4666-8666-666666666666',
      studentName: '李雷',
      status: 'submitted',
      scoreAuto: 0,
      scoreFinal: 0,
      correctCount: 0,
      wrongCount: 1,
      notDoneCount: 0,
      pendingCount: 0,
      startedAt: '2026-12-09T08:00:00.000Z',
      submittedAt: '2026-12-09T08:05:00.000Z',
      activeSec: 95,
      questions: [
        {
          no: 1,
          questionId: NODE_ID,
          responseId: '77777777-7777-4777-8777-777777777777',
          unitId: 'u_1',
          unitTitle: '导数计算',
          type: 'choice',
          difficulty: 2,
          knowledge: ['导数公式'],
          stemMd: '已知函数 $f(x)=x^2$，则 $f^\\prime(3)$ 等于多少？',
          options: ['3', '9', '6', '12'],
          answer: { kind: 'choice', index: 1 },
          answers: { kind: 'choice', index: 2 },
          solutionMd: '由 $(x^2)^\\prime=2x$ 得 $2\\times 3=6$。',
          autoCorrect: false,
          finalCorrect: false,
          answered: true,
          studentFlag: 'unsure',
          teacherMark: null,
          teacherComment: null,
          gradingPolicy: 'auto',
          activeSec: 95,
          hintsUsed: 2,
          changeCount: 3,
          hasAiHelp: true,
          ink: null,
          scratchEvidence: { state: 'none' },
          ...questionOverride,
        },
      ],
    };
  }

  it('highlights wrong student option in red and correct option in green, and displays all 5 per-question telemetry badges', () => {
    const client = new OwnClassKernelClient({ baseUrl: '' });
    render(
      <KernelTeacherQuestionCard
        runId={RUN_ID}
        idx={0}
        nodeSpec={NODE_SPEC}
        nodeView={NODE_VIEW}
        publicItems={PUBLIC_ITEMS}
        client={client}
        attemptMeta={makeAttemptMeta()}
        parsedTeacherReview={{}}
        receiptMetaBySlot={{}}
        pendingKeys={new Set()}
        onManualGrade={() => {}}
        onRevokeManualGrade={() => {}}
      />,
    );

    const card = document.getElementById(`grade-${NODE_ID}`)!;
    expect(card).not.toBeNull();

    expect(within(card).getByText('有效用时 1 分 35 秒')).toBeInTheDocument();
    expect(within(card).getByText('修改 3 次')).toBeInTheDocument();
    expect(within(card).getByText('查看提示 2 次')).toBeInTheDocument();
    expect(within(card).getByText('标记「不会」')).toBeInTheDocument();
    expect(within(card).getByText('曾向 AI 求助')).toBeInTheDocument();

    const optionList = within(card).getByRole('list', { name: '选项' });
    const optionItems = within(optionList).getAllByRole('listitem');
    expect(optionItems).toHaveLength(4);

    expect(within(optionItems[1]!).getByText('学生错选')).toBeInTheDocument();
    expect(optionItems[1]!.className).toContain('bg-red-50');

    expect(within(optionItems[2]!).getByText('正确项')).toBeInTheDocument();
    expect(optionItems[2]!.className).toContain('bg-emerald-50');
  });

  it('keeps draft choice selection neutral sky-blue without false red wrong-pick label when reference answers are unreleased', () => {
    const client = new OwnClassKernelClient({ baseUrl: '' });
    render(
      <KernelTeacherQuestionCard
        runId={RUN_ID}
        idx={0}
        nodeSpec={NODE_SPEC}
        nodeView={NODE_VIEW}
        publicItems={PUBLIC_ITEMS}
        client={client}
        attemptMeta={makeAttemptMeta({ answers: undefined, autoCorrect: null, finalCorrect: null })}
        parsedTeacherReview={{}}
        receiptMetaBySlot={{}}
        pendingKeys={new Set()}
        onManualGrade={() => {}}
        onRevokeManualGrade={() => {}}
      />,
    );

    const card = document.getElementById(`grade-${NODE_ID}`)!;
    const optionList = within(card).getByRole('list', { name: '选项' });
    const optionItems = within(optionList).getAllByRole('listitem');

    expect(within(optionItems[1]!).getByText('学生选择')).toBeInTheDocument();
    expect(within(optionItems[1]!).queryByText('学生错选')).not.toBeInTheDocument();
    expect(optionItems[1]!.className).toContain('bg-sky-50');
  });
});
