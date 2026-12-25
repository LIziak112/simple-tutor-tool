// @vitest-environment jsdom
import { inflateSync } from 'node:zlib';
import type {
  DeliveryFact, NamespaceId, NodeId, OperationId, ProjectedNodeView, ProjectedView, RunId, SlotId,
} from '@learning-kernel/core';
import {
  OwnClassKernelClient, type PublicRunSpec, type RunBootstrapData, ToolActivationController,
} from '@ownclass/web-sdk';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  aiMaterialBatchUploadRequestSchema, aiTaskCreateRequestSchema, aiTaskUpdatePendingRequestSchema,
  type AiStatusData, type AiTaskPublic,
} from '@tutor/contract';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindPracticePreferenceAccount } from '@/features/practice-prefs/practice-preference-store';
import { aiLearningFixture, aiPortalRequest } from '@/test/kernel-ai-learning-fixture';
import { extractVisibleQuestionStemContext } from '../ai-material-png-encoder';
import { buildLocalQuestionFallbackPrompt } from '../ai-question-local-fallback';
import {
  AiCaptureError, captureAiQuestionMaterialItems, captureAndUploadAiQuestionMaterials,
  MAX_MATERIAL_PAGE_HEIGHT_PX, registerAiMaterialCaptureFlushHook,
} from '../capture-ai-question-materials';
import { inkDraftVault } from '../ink-vault/ink-draft-vault';
import {
  getAiCompanionDisplayModeStorageKey, KernelAiCompanionDock,
  readAiCompanionDisplayMode, setAiCompanionDisplayMode,
} from '../KernelAiCompanionDock';
import { KernelAiCompanionPanel } from '../KernelAiCompanionPanel';
import { KernelFormalQuestionAiSection } from '../KernelFormalQuestionAiSection';
import { KernelQuestionNodeCard, SHARED_TOOL_REGISTRY } from '../KernelQuestionNodeCard';

type AiTaskMaterialItem = AiTaskPublic['materials'][number];
type PublicItem = RunBootstrapData['publicItems'][number];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Decode & verify RFC-2083 PNG binary structure (magic, IHDR dimensions, zlib IDAT inflate, non-paper ink pixels). */
function verifyRealDecodedPng(base64Body: string): {
  readonly width: number; readonly height: number; readonly nonPaperPixels: number;
} {
  const bytes = Buffer.from(base64Body, 'base64');
  expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  expect(bytes.readUInt32BE(8)).toBe(13);
  expect(bytes.toString('latin1', 12, 16)).toBe('IHDR');
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  expect(bytes.readUInt8(24)).toBe(8);
  expect(bytes.readUInt8(25)).toBe(2);

  const idatChunks: Buffer[] = [];
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const len = bytes.readUInt32BE(offset);
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    const payload = bytes.subarray(offset + 8, offset + 8 + len);
    offset += 12 + len;
    if (type === 'IDAT') idatChunks.push(payload);
    if (type === 'IEND') break;
  }
  const inflated = inflateSync(Buffer.concat(idatChunks));
  const stride = width * 3 + 1;
  expect(inflated.length).toBe(height * stride);

  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[y * stride];
    const srcStart = y * stride + 1;
    const dstStart = y * width * 3;
    const prevStart = (y - 1) * width * 3;
    for (let i = 0; i < width * 3; i += 1) {
      const rawByte = inflated[srcStart + i] ?? 0;
      const upByte = filter === 2 && y > 0 ? (rgb[prevStart + i] ?? 0) : 0;
      rgb[dstStart + i] = (rawByte + upByte) & 0xff;
    }
  }

  let nonPaperPixels = 0;
  for (let p = 0; p < rgb.length; p += 3) {
    if (rgb[p] !== 241 || rgb[p + 1] !== 239 || rgb[p + 2] !== 233) nonPaperPixels += 1;
  }
  return { width, height, nonPaperPixels };
}

const RUN_ID = 'run_wave1c_suite';
const ATTEMPT_ID = '07f06c0e-8c20-44de-874a-657774d4ae21';
const Q_A = 'q_wave1c_a';
const Q_B = 'q_wave1c_b';
const publicA = 'question_algebra';
const publicB = 'question_geometry';
const lesson = () => aiLearningFixture({
  runId: RUN_ID, attemptId: ATTEMPT_ID, questions: { [Q_A]: publicA, [Q_B]: publicB }, accountId: 'stu_1',
});
const TASK_MCP_ID = '11111111-aaaa-4111-8111-111111111101';
const TASK_LINK_ID = '11111111-bbbb-4111-8111-111111111102';
const MAT_ID_1 = '22222222-cccc-4222-8222-222222222201';
const MAT_ID_2 = '22222222-dddd-4222-8222-222222222202';

function makeStatus(overrides: Partial<AiStatusData> = {}): AiStatusData {
  return {
    resolution: { usable: true, mode: 'guided_only', reason: 'teacher_default' },
    completed: false, channelDefault: 'inapp', connectionReady: true, firstUseRequired: false,
    taskSummary: { total: 0, active: 0, unreadReplies: 0 }, ...overrides,
  };
}

function makeTask(overrides: Partial<AiTaskPublic> = {}): AiTaskPublic {
  return {
    id: TASK_MCP_ID, attemptId: ATTEMPT_ID, questionId: publicA,
    questionRevisionId: `${RUN_ID}:${Q_A}:item_a@1`, channel: 'mcp', status: 'created',
    modeAtSend: 'guided_only', question: '请检查我的手写过程', beforeSubmit: true,
    contextVersion: 'ctx-v1', snapshotAt: '2026-12-13T08:00:00.000Z',
    hasReply: false, replyDeliveredAt: null, errorText: null, retryCount: 0, archivedAt: null,
    allowedActions: ['dispatch', 'cancel'], materials: [],
    createdAt: '2026-12-13T08:00:00.000Z', updatedAt: '2026-12-13T08:00:00.000Z',
    ...overrides,
  };
}

function seedScratchpadInk(runId: string, questionId: string, maxY = 220): void {
  window.localStorage.setItem(
    `ownclass:scratchpad:v1:${JSON.stringify([`scope:${runId}`, questionId])}`,
    JSON.stringify({
      revision: 1,
      document: {
        version: 1, paperHeightLogical: Math.max(600, maxY + 60), background: 'plain',
        ink: {
          width: 1000,
          strokes: [{ id: 'stk_scratch_1', tool: 'pen', color: '#1d4ed8', weight: 4, points: [{ x: 120, y: 100 }, { x: 360, y: maxY }] }],
        },
      },
    }),
  );
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  bindPracticePreferenceAccount(null);
  if (typeof URL.createObjectURL !== 'function') {
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: () => 'blob:ownclass-test/wave1c' });
  } else {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:ownclass-test/wave1c');
  }
  if (typeof URL.revokeObjectURL !== 'function') {
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: () => {} });
  } else {
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  }
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('Wave 1C — X-07: MCP and Link channels capture and upload checked materials', () => {
  it('uploads checked materials for MCP channel tasks immediately upon creation', async () => {
    seedScratchpadInk(RUN_ID, Q_A, 260);
    const callOrder: string[] = [];
    let uploadedItemsCount = 0;
    let serverMcpTask = makeTask({ id: TASK_MCP_ID, channel: 'mcp' });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const action = aiPortalRequest(input, init);
      if (action?.op === 'student.aiStatus') return jsonResponse({ ok: true, data: makeStatus({ channelDefault: 'mcp' }) });
      if (action?.op === 'student.aiTasks') return jsonResponse({ ok: true, data: { tasks: [], nextCursor: null } });
      if (action?.op === 'student.createAiTask') {
        const req = aiTaskCreateRequestSchema.parse(action.params);
        expect(req.channel).toBe('mcp');
        expect(req.materials).toEqual({ annotation: false, draft: true, formalInk: false });
        callOrder.push('create:mcp');
        serverMcpTask = makeTask({ id: TASK_MCP_ID, channel: 'mcp', question: req.question });
        return jsonResponse({ ok: true, data: serverMcpTask }, 201);
      }
      if (url === `/api/student/ai/tasks/${TASK_MCP_ID}/materials` && init?.method === 'POST') {
        const body = aiMaterialBatchUploadRequestSchema.parse(JSON.parse(String(init.body)));
        callOrder.push('upload:materials');
        uploadedItemsCount = body.items.length;
        expect(body.finalize).toBe(true);
        const decoded = verifyRealDecodedPng(body.items[0]!.pngBase64);
        expect(decoded.nonPaperPixels).toBeGreaterThan(20);
        const saved: AiTaskMaterialItem[] = [{
          id: MAT_ID_1, taskId: TASK_MCP_ID, kind: 'draft', pageIndex: 0,
          pixelWidth: decoded.width, pixelHeight: decoded.height, byteSize: 512,
          hash: 'b'.repeat(64), state: 'ready', missingReason: null,
        }];
        serverMcpTask = { ...serverMcpTask, materials: saved };
        return jsonResponse({ ok: true, data: { materials: saved, totalBytes: 512 } });
      }
      if (action?.op === 'student.aiTaskDetail' && action.params.id === TASK_MCP_ID) {
        return jsonResponse({ ok: true, data: { task: serverMcpTask, messages: [], facts: [] } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }));

    render(<MemoryRouter><KernelFormalQuestionAiSection runId={RUN_ID} nodeId={Q_A} /></MemoryRouter>, { wrapper: lesson().Host });
    fireEvent.change(await screen.findByLabelText('本题求助问题'), { target: { value: 'MCP 工具帮我看草稿' } });
    fireEvent.click(screen.getByLabelText('附带演算草稿'));
    fireEvent.click(screen.getByRole('button', { name: '发送求助' }));

    await waitFor(() => expect(uploadedItemsCount).toBe(1));
    expect(callOrder).toEqual(['create:mcp', 'upload:materials']);
    expect(await screen.findByAltText('演算草稿快照')).toBeInTheDocument();
  });

  it('uploads checked materials BEFORE generating the share ticket on Link channel task creation', async () => {
    seedScratchpadInk(RUN_ID, Q_A, 300);
    const callOrder: string[] = [];
    let serverLinkTask = makeTask({ id: TASK_LINK_ID, channel: 'link', allowedActions: ['dispatch', 'share', 'cancel'] });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const action = aiPortalRequest(input, init);
      if (action?.op === 'student.aiStatus') return jsonResponse({ ok: true, data: makeStatus({ channelDefault: 'link' }) });
      if (action?.op === 'student.aiTasks') return jsonResponse({ ok: true, data: { tasks: [], nextCursor: null } });
      if (action?.op === 'student.createAiTask') {
        const req = aiTaskCreateRequestSchema.parse(action.params);
        expect(req.channel).toBe('link');
        callOrder.push('1:create-link-task');
        serverLinkTask = makeTask({ id: TASK_LINK_ID, channel: 'link', question: req.question, allowedActions: ['dispatch', 'share', 'cancel'] });
        return jsonResponse({ ok: true, data: serverLinkTask }, 201);
      }
      if (url === `/api/student/ai/tasks/${TASK_LINK_ID}/materials` && init?.method === 'POST') {
        const body = aiMaterialBatchUploadRequestSchema.parse(JSON.parse(String(init.body)));
        expect(body.items).toHaveLength(1);
        callOrder.push('2:upload-materials');
        const saved: AiTaskMaterialItem[] = [{
          id: MAT_ID_2, taskId: TASK_LINK_ID, kind: 'draft', pageIndex: 0,
          pixelWidth: body.items[0]!.pixelWidth, pixelHeight: body.items[0]!.pixelHeight,
          byteSize: 640, hash: 'c'.repeat(64), state: 'ready', missingReason: null,
        }];
        serverLinkTask = { ...serverLinkTask, materials: saved };
        return jsonResponse({ ok: true, data: { materials: saved, totalBytes: 640 } });
      }
      if (url === `/api/student/ai/tasks/${TASK_LINK_ID}/share` && init?.method === 'POST') {
        callOrder.push('3:auto-share-ticket');
        serverLinkTask = { ...serverLinkTask, status: 'paused', allowedActions: ['share', 'cancel'] };
        return jsonResponse({
          ok: true,
          data: { ticketUrl: `https://ownclass.test/api/public/ai/share/${TASK_LINK_ID}.auto_tok`, snapshotAt: '2026-12-13T08:00:00.000Z', expiresAt: '2026-12-14T08:00:00.000Z' },
        });
      }
      if (action?.op === 'student.aiTaskDetail' && action.params.id === TASK_LINK_ID) {
        return jsonResponse({ ok: true, data: { task: serverLinkTask, messages: [], facts: [] } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }));

    render(<MemoryRouter><KernelFormalQuestionAiSection runId={RUN_ID} nodeId={Q_A} /></MemoryRouter>, { wrapper: lesson().Host });
    fireEvent.change(await screen.findByLabelText('本题求助问题'), { target: { value: '生成带草稿图的分享链接' } });
    fireEvent.click(screen.getByLabelText('附带演算草稿'));
    fireEvent.click(screen.getByRole('button', { name: '发送求助' }));

    expect(await screen.findByDisplayValue(`https://ownclass.test/api/public/ai/share/${TASK_LINK_ID}.auto_tok`)).toBeInTheDocument();
    expect(callOrder).toEqual(['1:create-link-task', '2:upload-materials', '3:auto-share-ticket']);
    expect(await screen.findByAltText('演算草稿快照')).toBeInTheDocument();
  });
});

describe('Wave 1C — E-D1: Tall ink multi-page slicing (>4096px), pre-capture flush, stem compositing & AiCaptureError', () => {
  it('flushes pending strokes before capture and slices > 4096px tall ink into sequential pageIndex 0, 1, 2', async () => {
    let flushHookCalled = false;
    const unregister = registerAiMaterialCaptureFlushHook({ runId: RUN_ID, questionId: Q_A }, async () => {
      flushHookCalled = true;
      await inkDraftVault.write(
        `ownclass:formal-answer:v1:${JSON.stringify([`scope:${RUN_ID}`, 'ink', `${Q_A}:main`])}`,
        JSON.stringify({
          engine: 'ink-kit', logicalWidth: 1000,
          strokes: [
            { tool: 'pen', color: '#111827', width: 4, points: [{ x: 100, y: 120 }, { x: 500, y: 3900 }] },
            { tool: 'pen', color: '#dc2626', width: 5, points: [{ x: 140, y: 4300 }, { x: 620, y: 7800 }] },
            { tool: 'pen', color: '#2563eb', width: 4, points: [{ x: 180, y: 8300 }, { x: 700, y: 8950 }] },
          ],
        }),
      );
    });

    let capturedPayload: ReturnType<typeof aiMaterialBatchUploadRequestSchema.parse> | null = null;
    try {
      await captureAndUploadAiQuestionMaterials({
        runId: RUN_ID, questionId: Q_A, taskId: TASK_MCP_ID,
        selection: { annotation: false, draft: false, formalInk: true },
        fetchImpl: vi.fn(async (_input, init) => {
          capturedPayload = aiMaterialBatchUploadRequestSchema.parse(JSON.parse(String(init?.body)));
          return jsonResponse({ ok: true, data: { materials: [], totalBytes: 0 } });
        }),
      });
    } finally {
      unregister();
    }

    expect(flushHookCalled).toBe(true);
    expect(capturedPayload!.items.map((item) => item.pageIndex)).toEqual([0, 1, 2]);
    for (const item of capturedPayload!.items) {
      expect(item.kind).toBe('formal_ink');
      expect(item.pixelWidth).toBe(1000);
      expect(item.pixelHeight).toBeLessThanOrEqual(MAX_MATERIAL_PAGE_HEIGHT_PX);
      const decoded = verifyRealDecodedPng(item.pngBase64);
      expect(decoded.width).toBe(item.pixelWidth);
      expect(decoded.height).toBe(item.pixelHeight);
      expect(decoded.nonPaperPixels).toBeGreaterThan(20);
    }
  });

  it('composites visible DOM question stem context onto paper background while excluding unreleased spoiler panels', async () => {
    const hostCard = document.createElement('div');
    hostCard.setAttribute('data-question-id', Q_A);
    hostCard.innerHTML = `
      <div data-slot="question-header"><p>第 5 题</p></div>
      <div class="rich-markdown"><p>已知二次函数求顶点坐标</p></div>
      <div data-slot="correction-spoiler-panel"><div class="rich-markdown">绝密参考答案：(2, -3)</div></div>
    `;
    document.body.appendChild(hostCard);

    window.localStorage.setItem(
      `ownclass:question-ink:v1:${JSON.stringify(['scope', RUN_ID, Q_A])}`,
      JSON.stringify({ confirmed: { strokes: [{ tool: 'pen', color: '#dc2626', weight: 3, points: [{ x: 40, y: 50 }, { x: 180, y: 90 }] }] } }),
    );

    const fillTexts: string[] = [];
    const { encodeRgbPixelsToPng } = await import('../../../../../tests/harness/jsdom-canvas-png-stub');
    const realPngBytes = encodeRgbPixelsToPng(new Uint8Array(400 * 400 * 3).fill(241), 400, 400);
    const pngPayload = new Uint8Array(realPngBytes.byteLength);
    pngPayload.set(realPngBytes);

    const mockCtx = {
      fillStyle: '', strokeStyle: '', lineWidth: 1, lineCap: 'round', lineJoin: 'round', globalAlpha: 1, font: '',
      save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(),
      stroke: vi.fn(), arc: vi.fn(), fill: vi.fn(),
      fillText: vi.fn((text: string) => { fillTexts.push(text); }),
    } as unknown as CanvasRenderingContext2D;

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => mockCtx) as unknown as typeof HTMLCanvasElement.prototype.getContext);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) => {
      cb(new Blob([pngPayload], { type: 'image/png' }));
    });

    await captureAndUploadAiQuestionMaterials({
      runId: RUN_ID, questionId: Q_A, taskId: TASK_MCP_ID,
      selection: { annotation: true, draft: false, formalInk: false },
      fetchImpl: vi.fn(async () => jsonResponse({ ok: true, data: { materials: [], totalBytes: 0 } })),
    });

    expect(fillTexts.some((t) => t.includes('第 5 题'))).toBe(true);
    expect(fillTexts.some((t) => t.includes('已知二次函数求顶点坐标'))).toBe(true);
    expect(fillTexts.some((t) => t.includes('绝密参考答案'))).toBe(false);
    hostCard.remove();
  });

  it('H13 [1C E-D1/E-D2]: extractVisibleQuestionStemContext & buildLocalQuestionFallbackPrompt never scrape KernelNodeFeedbackSection answers/solutions/hints from real KernelQuestionNodeCard DOM', () => {
    const runId = 'run_leak_13' as RunId;
    const nodeId = 'node_leak_13' as NodeId;
    const item: PublicItem = {
      schemaVersion: 1, namespaceId: 'ns_interrogate' as NamespaceId,
      itemId: 'item_leak' as PublicItem['itemId'], version: '1.0.0' as PublicItem['version'],
      kind: 'ownclass.question.fill', visibility: 'public', createdAt: '2026-12-13T08:00:00.000Z',
      publicPayload: { id: 'q_leak', type: 'fill', stemMd: '解方程 $2x = 10$，则 $x =$ [[]]。', hintCount: 1 },
    };
    const nodeSpec: PublicRunSpec['nodes'][number] = {
      nodeId, materialRefs: [],
      slots: [{ slotId: 'response' as SlotId, acceptKinds: ['scalar'], itemRef: { itemId: item.itemId, version: item.version } }],
    };
    const delivery: DeliveryFact = {
      envelopeVersion: 1, payloadVersion: 1, kind: 'delivery',
      factId: 'del_1' as DeliveryFact['factId'], runId, runSeq: 1, nodeId,
      attemptId: 'att_1' as DeliveryFact['attemptId'], operationId: 'op_del_1' as OperationId,
      payloadHash: `sha256:${'a'.repeat(64)}` as DeliveryFact['payloadHash'],
      actorOpaqueId: 'actor_13' as DeliveryFact['actorOpaqueId'],
      actorKind: 'human', isPostReveal: false, recordedAt: '2026-12-13T09:00:00.000Z',
      entries: [{ slotId: 'response' as SlotId, payload: { kind: 'scalar', value: '4' } }],
    };
    const nodeView: ProjectedNodeView = {
      nodeId, active: true, unlocked: true, completed: true, hasPendingEval: false,
      attemptCount: 1, canStartNewAttempt: false, allowedCommands: [],
      attempts: [{ attemptId: 'att_1' as never, sequence: 1, deliveries: [delivery] }],
      feedback: {
        verdictFields: { outcome: 'incorrect', score: 0 },
        assets: { answer: 'SECRET_REF_ANS_5', hint_1: 'SECRET_HINT_DIVIDE_BY_2', solution: 'SECRET_SOLUTION_BODY_X_EQ_5' },
      },
    };
    const view: ProjectedView = {
      runId, runCompleted: false, deadlinePassed: false, policyRevision: 1, deadlineRevision: 0, nodes: { [nodeId]: nodeView },
    };

    render(
      <MemoryRouter>
        <KernelQuestionNodeCard
          entry={{ nodeSpec, idx: 0 }}
          inMaterialSplit={false}
          shared={{
            runId, localScope: '["ns","stu",1,"run_leak_13",1]',
            readOnly: false, answersReleased: true, showCardSubmitBar: true, view,
            publicItems: new Map([[`${item.itemId}@${item.version}`, item]]),
            client: new OwnClassKernelClient({ baseUrl: '' }),
            focusedNodeId: nodeId, onSelectNode: () => {},
            toolController: new ToolActivationController(SHARED_TOOL_REGISTRY),
            effectivePlacement: {}, companionDrafts: {},
            drafts: {
              draftReceipt: 'saved', scalarDrafts: { [`${nodeId}:response`]: '4' },
              inkDrafts: {}, frozenInk: {}, dirtyInkKeys: new Set(),
              dirtyInkKeysRef: { current: new Set() }, frozenInMemory: { current: new Map() },
              failedDraftWrites: { current: new Map() },
              cloudDrafts: {
                register: () => { throw new Error('unused'); },
                process: () => undefined, queue: () => {},
                flush: async () => ({ conflicted: false, unsettled: false }),
                flushDrafts: async () => ({ conflicted: false, unsettled: false, frozenRefs: {} }),
                resolve: () => {}, valueAt: () => undefined, rows: [], bannerDigestByNode: {},
              },
              setScalarDrafts: () => {}, changeScalarDraft: () => {}, changeInkDraft: () => {},
              clearNodeDirtyInk: () => {}, retryDraftRead: () => {}, retryLocalDraftWrites: () => {},
              prepareForPwaUpdate: async () => {},
            },
            pendingKeys: new Set(), scratchFlushers: { current: new Map() },
            submittedEvidence: { evidence: new Map(), error: false },
            orderingMap: undefined, reviewMap: undefined,
            onSaveOrderingReview: async () => {}, onSubmitOrAmendNode: async () => {}, onRequestHint: async () => {},
          }}
        />
      </MemoryRouter>,
    );

    const stemCtx = extractVisibleQuestionStemContext(nodeId);
    const copiedPrompt = buildLocalQuestionFallbackPrompt({ questionId: nodeId, studentQuestion: '我哪里算错了？' });
    expect(stemCtx?.stemText).toContain('解方程');
    for (const secret of ['SECRET_REF_ANS_5', 'SECRET_HINT_DIVIDE_BY_2', 'SECRET_SOLUTION_BODY_X_EQ_5']) {
      expect(stemCtx?.stemText).not.toContain(secret);
      expect(copiedPrompt).not.toContain(secret);
    }
  });

  it('H14 [1C E-D1/E-D4]: collectDraftScratchLayer & collectFormalInkLayer never leak Student A / prior-run private ink strokes into Student B AI capture on shared questionId', async () => {
    const sharedNodeId = 'an_shared_assignment_q1';
    const studentAScope = JSON.stringify(['ns_1', 'student_A', 1, 'run_student_A', 1]);
    await inkDraftVault.write(
      `ownclass:scratchpad:v1:${JSON.stringify([studentAScope, sharedNodeId])}`,
      JSON.stringify({
        revision: 1,
        document: {
          version: 1, paperHeightLogical: 480, background: 'grid',
          ink: { width: 1000, strokes: [{ tool: 'pen', color: '#dc2626', weight: 4, points: [{ x: 100, y: 120 }, { x: 300, y: 240 }] }] },
        },
      }),
    );
    await inkDraftVault.write(
      `ownclass:formal-answer:v1:${JSON.stringify([studentAScope, 'ink', `${sharedNodeId}:response`])}`,
      JSON.stringify({
        logicalWidth: 1000,
        strokes: [{ tool: 'pen', color: '#2563eb', weight: 4, points: [{ x: 80, y: 100 }, { x: 420, y: 260 }] }],
      }),
    );

    const capturedForStudentB = await captureAiQuestionMaterialItems({
      runId: 'run_student_B',
      questionId: sharedNodeId,
      selection: { annotation: false, draft: true, formalInk: true },
      fetchImpl: vi.fn(async () => jsonResponse({ ok: true, value: { revision: 0, document: null } })),
    });
    expect(capturedForStudentB).toHaveLength(0);
  });

  it('throws AiCaptureError instead of uploading a fake 1x1 white PNG when Canvas fails, and surfaces UI retry / text-only fallback', async () => {
    seedScratchpadInk(RUN_ID, Q_A, 220);
    const getCtxSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);

    await expect(
      captureAndUploadAiQuestionMaterials({
        runId: RUN_ID, questionId: Q_A, taskId: TASK_MCP_ID,
        selection: { annotation: false, draft: true, formalInk: false }, fetchImpl: vi.fn(),
      }),
    ).rejects.toThrowError(AiCaptureError);

    const uploadedBatches: Array<ReturnType<typeof aiMaterialBatchUploadRequestSchema.parse>> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const action = aiPortalRequest(input, init);
      if (action?.op === 'student.aiStatus') return jsonResponse({ ok: true, data: makeStatus({ channelDefault: 'inapp' }) });
      if (action?.op === 'student.aiTasks') return jsonResponse({ ok: true, data: { tasks: [], nextCursor: null } });
      if (action?.op === 'student.createAiTask') return jsonResponse({ ok: true, data: makeTask({ id: TASK_MCP_ID, channel: 'inapp' }) }, 201);
      if (url === `/api/student/ai/tasks/${TASK_MCP_ID}/materials` && init?.method === 'POST') {
        const parsed = aiMaterialBatchUploadRequestSchema.parse(JSON.parse(String(init.body)));
        uploadedBatches.push(parsed);
        return jsonResponse({ ok: true, data: { materials: [], totalBytes: 0 } });
      }
      if (action?.op === 'student.aiTaskDetail' && action.params.id === TASK_MCP_ID) {
        return jsonResponse({ ok: true, data: { task: makeTask({ id: TASK_MCP_ID, channel: 'inapp', status: 'replied' }), messages: [], facts: [] } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }));

    render(<MemoryRouter><KernelFormalQuestionAiSection runId={RUN_ID} nodeId={Q_A} /></MemoryRouter>, { wrapper: lesson().Host });
    fireEvent.change(await screen.findByLabelText('本题求助问题'), { target: { value: '测试截图异常拦截' } });
    fireEvent.click(screen.getByLabelText('附带演算草稿'));
    fireEvent.click(screen.getByRole('button', { name: '发送求助' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/截图画布/);
    expect(uploadedBatches).toHaveLength(0);

    getCtxSpy.mockRestore();
    fireEvent.click(screen.getByRole('button', { name: '重试上传笔迹截图' }));
    await waitFor(() => expect(uploadedBatches).toHaveLength(1));
    expect(uploadedBatches[0]?.items[0]?.pixelWidth).toBeGreaterThan(100);
  });
});

describe('Wave 1C — E-D3: Per-question draft input and material checkbox isolation', () => {
  it('isolates questionInput and materialSelection across Question A and Question B and clears only the sent question draft', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const action = aiPortalRequest(input, init);
      if (action?.op === 'student.aiStatus') return jsonResponse({ ok: true, data: makeStatus() });
      if (action?.op === 'student.aiTasks') return jsonResponse({ ok: true, data: { tasks: [], nextCursor: null } });
      if (action?.op === 'student.createAiTask') {
        const req = aiTaskCreateRequestSchema.parse(action.params);
        return jsonResponse({ ok: true, data: makeTask({ questionId: req.questionId, question: req.question, status: 'replied' }) }, 201);
      }
      if (url.includes('/materials') && init?.method === 'POST') return jsonResponse({ ok: true, data: { materials: [], totalBytes: 0 } });
      if (url.includes('/api/v3/annotations/')) return jsonResponse({ ok: true, value: { draft: null } });
      if (action?.op === 'student.aiTaskDetail' && action.params.id === TASK_MCP_ID) return jsonResponse({ ok: true, data: { task: makeTask({ status: 'replied' }), messages: [], facts: [] } });
      throw new Error(`Unexpected URL: ${url}`);
    }));

    const view = render(<MemoryRouter><KernelFormalQuestionAiSection runId={RUN_ID} nodeId={Q_A} accountId="stu_1" /></MemoryRouter>, { wrapper: lesson().Host });
    fireEvent.change(await screen.findByLabelText('本题求助问题'), { target: { value: '第A题卡在配方' } });
    fireEvent.click(screen.getByLabelText('附带题面圈画'));
    expect(screen.getByLabelText('附带题面圈画')).toBeChecked();

    view.rerender(<MemoryRouter><KernelFormalQuestionAiSection runId={RUN_ID} nodeId={Q_B} accountId="stu_1" /></MemoryRouter>);
    await screen.findByText('本题求助记录（0）');
    expect(screen.getByLabelText('本题求助问题')).toHaveValue('');
    expect(screen.getByLabelText('附带题面圈画')).not.toBeChecked();

    fireEvent.change(screen.getByLabelText('本题求助问题'), { target: { value: '第B题辅助线怎么连' } });
    fireEvent.click(screen.getByLabelText('附带正式手写'));

    view.rerender(<MemoryRouter><KernelFormalQuestionAiSection runId={RUN_ID} nodeId={Q_A} accountId="stu_1" /></MemoryRouter>);
    expect(await screen.findByLabelText('本题求助问题')).toHaveValue('第A题卡在配方');
    expect(screen.getByLabelText('附带题面圈画')).toBeChecked();
    expect(screen.getByLabelText('附带正式手写')).not.toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: '发送求助' }));
    await waitFor(() => expect(screen.getByLabelText('本题求助问题')).toHaveValue(''));
    expect(screen.getByLabelText('附带题面圈画')).not.toBeChecked();

    view.rerender(<MemoryRouter><KernelFormalQuestionAiSection runId={RUN_ID} nodeId={Q_B} accountId="stu_1" /></MemoryRouter>);
    expect(await screen.findByLabelText('本题求助问题')).toHaveValue('第B题辅助线怎么连');
    expect(screen.getByLabelText('附带正式手写')).toBeChecked();
  });
});

describe('Wave 1C — E-D2 & X-09: Link share/regenerate/revoke/status, update-pending & local fallback actions', () => {
  it('wires share regenerate, share status, share revoke, update-pending, clipboard copy, and material PNG download to exact server routes', async () => {
    seedScratchpadInk(RUN_ID, Q_A, 200);
    const clipboardSpy = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: clipboardSpy } });
    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    let currentTask = makeTask({ id: TASK_LINK_ID, channel: 'link', status: 'created', question: '初始待处理提问', allowedActions: ['dispatch', 'share', 'cancel'] });
    let shareCalls = 0;
    let revokeCalls = 0;
    let statusCalls = 0;
    const pendingUpdates: string[] = [];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const action = aiPortalRequest(input, init);
      if (action?.op === 'student.aiStatus') return jsonResponse({ ok: true, data: makeStatus({ channelDefault: 'link' }) });
      if (action?.op === 'student.aiTasks') return jsonResponse({ ok: true, data: { tasks: [currentTask], nextCursor: null } });
      if (action?.op === 'student.aiTaskDetail' && action.params.id === TASK_LINK_ID) {
        return jsonResponse({
          ok: true,
          data: { task: currentTask, messages: [{ id: '33333333-3333-4333-8333-333333333301', taskId: TASK_LINK_ID, role: 'student', contentMd: currentTask.question, createdAt: currentTask.createdAt }], facts: [] },
        });
      }
      if (url === `/api/student/ai/tasks/${TASK_LINK_ID}/update-pending` && init?.method === 'POST') {
        const parsed = aiTaskUpdatePendingRequestSchema.parse(JSON.parse(String(init.body)));
        pendingUpdates.push(parsed.question ?? '');
        currentTask = { ...currentTask, question: parsed.question ?? currentTask.question };
        return jsonResponse({ ok: true, data: currentTask });
      }
      if (url === `/api/student/ai/tasks/${TASK_LINK_ID}/share` && init?.method === 'POST') {
        shareCalls += 1;
        currentTask = { ...currentTask, status: 'paused', allowedActions: ['share', 'cancel'] };
        return jsonResponse({
          ok: true,
          data: { ticketUrl: `https://ownclass.test/api/public/ai/share/${TASK_LINK_ID}.tok_${shareCalls}`, snapshotAt: currentTask.snapshotAt, expiresAt: '2026-12-14T12:00:00.000Z' },
        });
      }
      if (url === `/api/student/ai/tasks/${TASK_LINK_ID}/share/status` && (!init?.method || init.method === 'GET')) {
        statusCalls += 1;
        return jsonResponse({ ok: true, data: { viewCount: 2, lastViewedAt: '2026-12-13T10:30:00.000Z' } });
      }
      if (url === `/api/student/ai/tasks/${TASK_LINK_ID}/share` && init?.method === 'DELETE') {
        revokeCalls += 1;
        return jsonResponse({ ok: true, data: { revokedCount: 1 } });
      }
      if (url.includes('/api/v3/annotations/') || url.includes('/api/student/attempts/')) {
        return jsonResponse({ ok: true, value: { draft: null }, data: { questionFacts: [] } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }));

    render(<MemoryRouter><KernelFormalQuestionAiSection runId={RUN_ID} nodeId={Q_A} /></MemoryRouter>, { wrapper: lesson().Host });
    expect(await screen.findByText('初始待处理提问')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '修改待处理问题' }));
    fireEvent.change(screen.getByLabelText('修改待处理问题内容'), { target: { value: '修订后的精准问题' } });
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(pendingUpdates).toEqual(['修订后的精准问题']));
    expect(await screen.findByText('修订后的精准问题')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '生成分享链接' }));
    expect(await screen.findByDisplayValue(`https://ownclass.test/api/public/ai/share/${TASK_LINK_ID}.tok_1`)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '一键复制提问与链接' }));
    await waitFor(() => expect(clipboardSpy).toHaveBeenCalledTimes(1));
    expect(clipboardSpy.mock.calls[0]?.[0]).toContain(`https://ownclass.test/api/public/ai/share/${TASK_LINK_ID}.tok_1`);
    expect(clipboardSpy.mock.calls[0]?.[0]).toContain('修订后的精准问题');

    fireEvent.click(screen.getByRole('button', { name: '重新生成链接' }));
    expect(await screen.findByDisplayValue(`https://ownclass.test/api/public/ai/share/${TASK_LINK_ID}.tok_2`)).toBeInTheDocument();
    expect(shareCalls).toBe(2);

    fireEvent.click(screen.getByRole('button', { name: '刷新查看状态' }));
    expect(await screen.findByText(/外部链接已被打开 2 次/)).toBeInTheDocument();
    expect(statusCalls).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: '撤销分享链接' }));
    await waitFor(() => expect(revokeCalls).toBe(1));
    expect(screen.queryByLabelText('分享链接')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '复制提问全文' }));
    await waitFor(() => expect(clipboardSpy).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByRole('button', { name: '下载所选图片材料' }));
    await waitFor(() => expect(anchorClickSpy).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/已触发下载 1 张手写材料图片/)).toBeInTheDocument();
  });

  it('H15b & H15c [1C E-D2/X-09]: preserves active link share controls across question switches and keeps link/mcp channels clickable when default inapp channel is unready', async () => {
    const runId = '01950000-0000-7000-8000-000000000150';
    const attemptId = '91d0fe69-1612-4491-bc7e-f816d1d03f89';
    const q1 = 'an_q1';
    const q2 = 'an_q2';
    const taskId = '77777777-7777-4777-8777-777777777777';
    let pausedLinkTaskCreated = false;
    let defaultChannelBroken = false;

    const makePublicTask = (status: 'created' | 'paused', actions: ('share' | 'resume' | 'cancel')[]) => ({
      id: taskId, attemptId, questionId: q1,
      questionRevisionId: '99999999-9999-4999-8999-999999999999',
      channel: 'link' as const, status, modeAtSend: 'guided_only' as const,
      question: '求切入点', beforeSubmit: true, contextVersion: 'cv_1',
      snapshotAt: '2026-12-13T10:00:00.000Z', hasReply: false, replyDeliveredAt: null,
      errorText: null, retryCount: 0, archivedAt: null, allowedActions: actions, materials: [],
      createdAt: '2026-12-13T10:00:00.000Z', updatedAt: '2026-12-13T10:00:02.000Z',
    });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const action = aiPortalRequest(input, init);
      if (action?.op === 'student.aiStatus') {
        return jsonResponse({
          ok: true,
          data: {
            resolution: { usable: true, mode: 'guided_only', reason: 'teacher_default' },
            completed: false, channelDefault: defaultChannelBroken ? 'inapp' : 'link',
            connectionReady: !defaultChannelBroken, firstUseRequired: false,
            taskSummary: { total: pausedLinkTaskCreated ? 1 : 0, active: 0, unreadReplies: 0 },
          },
        });
      }
      if (action?.op === 'student.aiTasks') {
        const isQ1 = action.params.questionId === q1;
        return jsonResponse({
          ok: true,
          data: { tasks: isQ1 && pausedLinkTaskCreated ? [makePublicTask('paused', ['resume', 'cancel'])] : [], nextCursor: null },
        });
      }
      if (action?.op === 'student.createAiTask') {
        pausedLinkTaskCreated = true;
        return jsonResponse({ ok: true, data: makePublicTask('created', ['share', 'cancel']) }, 201);
      }
      if (url.endsWith(`/api/student/ai/tasks/${taskId}/share`) && method === 'POST') {
        return jsonResponse({
          ok: true,
          data: { ticketUrl: 'https://www.ownclass.top/s/ai-share/tok_live_150', snapshotAt: '2026-12-13T10:00:01.000Z', expiresAt: '2026-12-14T10:00:00.000Z' },
        });
      }
      if (action?.op === 'student.aiTaskDetail' && action.params.id === taskId) {
        return jsonResponse({
          ok: true,
          data: {
            task: makePublicTask('paused', ['resume', 'cancel']),
            messages: [{ id: '88888888-8888-4888-8888-888888888888', taskId, role: 'student', contentMd: '求切入点', createdAt: '2026-12-13T10:00:00.000Z' }],
            facts: [],
          },
        });
      }
      return jsonResponse({ ok: true, data: {} });
    }));

    const { rerender } = render(
      <MemoryRouter><KernelFormalQuestionAiSection runId={runId} nodeId="chapter_1" questionId={q1} accountId="stu_150" /></MemoryRouter>,
      { wrapper: aiLearningFixture({ runId, attemptId, accountId: 'stu_150', questions: { chapter_1: q1, chapter_2: q2 } }).Host },
    );
    await screen.findByRole('button', { name: '分享链接', pressed: true });
    fireEvent.change(screen.getByLabelText('本题求助问题'), { target: { value: '求切入点' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送求助' })); });
    await screen.findByRole('button', { name: '撤销分享链接' });

    rerender(<MemoryRouter><KernelFormalQuestionAiSection runId={runId} nodeId="chapter_2" questionId={q2} accountId="stu_150" /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText('本题求助记录（0）')).toBeTruthy());

    rerender(<MemoryRouter><KernelFormalQuestionAiSection runId={runId} nodeId="chapter_1" questionId={q1} accountId="stu_150" /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText('本题求助记录（1）')).toBeTruthy());
    expect(screen.queryByRole('button', { name: '撤销分享链接' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: '刷新查看状态' })).not.toBeNull();

    defaultChannelBroken = true;
    rerender(<MemoryRouter><KernelFormalQuestionAiSection runId={runId} nodeId="chapter_2" questionId={q2} accountId="stu_150" /></MemoryRouter>);
    await screen.findByLabelText('AI 助教连接引导');
    const linkBtn = screen.getByRole('button', { name: '分享链接' }) as HTMLButtonElement;
    expect(linkBtn.disabled).toBe(false);
    fireEvent.click(linkBtn);
    expect(screen.getByLabelText('本题求助问题')).not.toBeDisabled();
  });
});

describe('Wave 1C — E-D4 & X-10: Account-isolated Dock preferences, /s/settings guidance & honest fallback chat', () => {
  it('isolates KernelAiCompanionDock display mode in localStorage per accountId with zero singleton bleed', () => {
    setAiCompanionDisplayMode('docked', 'stu_alpha');
    expect(readAiCompanionDisplayMode('stu_alpha')).toBe('docked');
    expect(readAiCompanionDisplayMode('stu_beta')).toBe('floating');
    expect(window.localStorage.getItem(getAiCompanionDisplayModeStorageKey('stu_alpha'))).toBe('docked');
    expect(window.localStorage.getItem(getAiCompanionDisplayModeStorageKey('stu_beta'))).toBeNull();

    const view = render(<KernelAiCompanionDock accountId="stu_alpha" open companion={<div>伴学抽屉</div>}><div>题目区</div></KernelAiCompanionDock>);
    expect(view.container.querySelector('[data-slot="ai-companion-dock"]')).toHaveAttribute('data-dock-mode', 'docked');

    view.rerender(<KernelAiCompanionDock accountId="stu_beta" open companion={<div>伴学抽屉</div>}><div>题目区</div></KernelAiCompanionDock>);
    expect(view.container.querySelector('[data-slot="ai-companion-dock"]')).toHaveAttribute('data-dock-mode', 'floating');
  });

  it('shows upfront guidance card linking to /s/settings and disables online send when AI connection is unconfigured', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const action = aiPortalRequest(input, init);
      if (action?.op === 'student.aiStatus') return jsonResponse({ ok: true, data: makeStatus({ channelDefault: null, connectionReady: false }) });
      if (action?.op === 'student.aiTasks') return jsonResponse({ ok: true, data: { tasks: [], nextCursor: null } });
      throw new Error(`Unexpected URL: ${url}`);
    }));

    render(<MemoryRouter><KernelFormalQuestionAiSection runId={RUN_ID} nodeId={Q_A} /></MemoryRouter>, { wrapper: lesson().Host });
    const settingsLink = await screen.findByRole('link', { name: '前往设置配置 AI 连接' });
    expect(settingsLink).toHaveAttribute('href', '/s/settings');
    expect(screen.getByLabelText('本题求助问题')).toBeDisabled();
    expect(screen.getByRole('button', { name: '发送求助' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '复制提问全文' })).toBeInTheDocument();
  });

  it('never displays fake 10s "伴学推理耗时较长" spinner on saveCognitiveChat and reports honest record-saved status', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const saveDeferred = Promise.withResolvers<Response>();
    const client = new OwnClassKernelClient({
      baseUrl: 'http://kernel.test',
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/api/v3/cognitive/chats/standalone_note') && init?.method === 'POST') return saveDeferred.promise;
        if (url.endsWith('/api/v3/cognitive/chats/standalone_note')) return jsonResponse({ ok: false, error: { code: 'NOT_FOUND', message: 'not found', retryable: false } }, 404);
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    render(<MemoryRouter><KernelAiCompanionPanel client={client} transcriptId="standalone_note" /></MemoryRouter>);
    expect(await screen.findByText('伴学对话记录（0）')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'AI 连接设置' })).toHaveAttribute('href', '/s/settings');

    fireEvent.change(screen.getByPlaceholderText('输入伴学提问…'), { target: { value: '先记一下这道题的疑问' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(screen.queryByText(/伴学推理耗时较长/)).toBeNull();

    await act(async () => {
      saveDeferred.resolve(jsonResponse({ ok: true, value: { transcriptId: 'standalone_note', learnerOpaqueId: 'stu-test' } }));
    });
    expect(await screen.findByText(/提问已保存至伴学记录/)).toBeInTheDocument();
    expect(screen.getByText(/未触发实时 AI 回复/)).toBeInTheDocument();
  });
});
