// @vitest-environment jsdom
import type {
  ActorOpaqueId, ArtifactRef, AttemptId, DeliveryFact, DeliveryId, NamespaceId,
  NodeId, OperationId, PrincipalId, ProjectedNodeView, ProjectedView, RunId, SlotId,
} from '@learning-kernel/core';
import {
  OwnClassKernelClient, type PublicRunSpec, parseQuestionSlotMeta, type RunBootstrapData,
} from '@ownclass/web-sdk';
import type { NoteDoc, StudentCorrectionNote } from '@tutor/contract';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureAiQuestionMaterialItems } from '../capture-ai-question-materials.js';
import { inkDraftVault, resetInkDraftVaultForTest } from '../ink-vault/ink-draft-vault.js';
import { useAttemptReviewSupplementalData } from '../KernelAttemptResultSummary.js';
import { KernelAttemptWorkspace, resolveValidatedLocalScope } from '../KernelAttemptWorkspace.js';
import { KernelCorrectionWorkspace, KernelReviewWorkspaceContext } from '../KernelCorrectionWorkspace.js';
import { aiLearningFixture, aiPortalRequest } from '@/test/kernel-ai-learning-fixture';
import { KernelFormalQuestionAiSection } from '../KernelFormalQuestionAiSection.js';
import { KernelNodeFeedbackSection } from '../KernelNodeFeedbackSection.js';
import { KernelSealedScratchpad } from '../KernelScratchpadPanel.js';
import {
  kernelEvidenceSyncLedger,
  scanRunEvidenceRows,
} from '../kernel-evidence-sync-ledger.js';
import { collectAccountScopedReviewInkPanels } from '../review-card-ink-and-math.js';
import { scratchDraftKey } from '../scratchpad-doc-repair.js';

const RUN_ID = '01950000-0000-7000-8000-000000000401' as RunId;
const NS_ID = 'ns_wave4' as NamespaceId;
const STU_ID = 'stu_wave4' as PrincipalId;
const SLOT_RESP = 'response' as SlotId;

function makeOpenNode(nodeId: NodeId): ProjectedNodeView {
  return {
    nodeId,
    active: true,
    unlocked: true,
    completed: false,
    hasPendingEval: false,
    attemptCount: 0,
    canStartNewAttempt: true,
    allowedCommands: ['submit_delivery'],
    attempts: [],
  };
}

function makeView(nodeIds: readonly NodeId[]): ProjectedView {
  return {
    runId: RUN_ID,
    policyRevision: 1,
    deadlineRevision: 1,
    runCompleted: false,
    deadlinePassed: false,
    nodes: Object.fromEntries(nodeIds.map((id) => [id, makeOpenNode(id)])),
  };
}

function makeQuestionItem(
  nodeId: NodeId,
  type: 'solve' | 'apply' | 'find-error' | 'choice',
  stemMd: string,
): RunBootstrapData['publicItems'][number] {
  return {
    schemaVersion: 1,
    namespaceId: NS_ID,
    itemId: nodeId as never,
    version: '1.0.0' as never,
    kind: `ownclass.question.${type}`,
    visibility: 'public',
    publicPayload: {
      id: String(nodeId),
      type,
      difficulty: 3,
      knowledge: ['一元二次方程'],
      stemMd,
      ...(type === 'choice' ? { options: ['x = 1', 'x = 2'] } : {}),
      hintCount: 0,
    },
    createdAt: '2026-12-13T00:00:00.000Z',
  };
}

function mockBox(el: Element, width = 960, height = 540) {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
    toJSON: () => ({}),
  });
}

function drawPenStroke(
  canvas: Element,
  pointerId: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
) {
  const base = { pointerId, pointerType: 'pen', isPrimary: true, button: 0 };
  fireEvent.pointerDown(canvas, { ...base, clientX: x1, clientY: y1, pressure: 0.6 });
  fireEvent.pointerMove(canvas, { ...base, clientX: x2, clientY: y2, pressure: 0.7 });
  fireEvent.pointerUp(canvas, { ...base, clientX: x2, clientY: y2, pressure: 0.7 });
}

describe('Wave 4 — B-D2 手写题独立演草纸协同 & B-D6 结构化卡点/错因订正反思', () => {
  beforeEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    kernelEvidenceSyncLedger.resetForTest();
    resetInkDraftVaultForTest();
  });

  afterEach(async () => {
    cleanup();
    kernelEvidenceSyncLedger.resetForTest();
    resetInkDraftVaultForTest();
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('[B-D2] solve 手写题同时展示「手写」与「草稿」：同题双画布互不折叠、不误报跨题冲突，跨题激活正常抢占并保留 45s 保活', async () => {
    const qSolve = 'q_w4_solve' as NodeId;
    const qApply = 'q_w4_apply' as NodeId;
    const solveItem = makeQuestionItem(qSolve, 'solve', '解方程 $x^2 - 5x + 6 = 0$ 并写出推导步骤。');
    const applyItem = makeQuestionItem(qApply, 'apply', '某商店进货应用题，请列式求解。');
    const spec: PublicRunSpec = {
      specId: 'spec_w4_bd2',
      version: '1.0.0',
      nodes: [
        {
          nodeId: qSolve,
          materialRefs: [],
          slots: [
            {
              slotId: SLOT_RESP,
              itemRef: { itemId: qSolve as never, version: '1.0.0' as never },
              acceptKinds: ['scalar', 'artifact_ref'],
              artifactDriverId: 'ownclass.ink',
            },
          ],
        },
        {
          nodeId: qApply,
          materialRefs: [],
          slots: [
            {
              slotId: SLOT_RESP,
              itemRef: { itemId: qApply as never, version: '1.0.0' as never },
              acceptKinds: ['scalar', 'artifact_ref'],
              artifactDriverId: 'ownclass.ink',
            },
          ],
        },
      ],
    };

    const scratchPuts: string[] = [];
    const fetchSpy = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      if (url.pathname.includes('/api/v3/scratch-drafts/')) {
        if (init?.method === 'PUT') {
          scratchPuts.push(url.pathname);
          return Response.json({ ok: true, value: { status: 'saved', newRevision: 1 } });
        }
        return Response.json({ ok: true, value: { revision: 0, document: null } });
      }
      if (url.pathname.includes('/api/v3/annotations/')) {
        return Response.json({ ok: true, value: { revision: 0, draft: null } });
      }
      if (url.pathname.includes('/answer-drafts/')) {
        if (init?.method === 'PUT') {
          const parsed = JSON.parse(String(init.body)) as { expectedRevision: number; value: unknown };
          return Response.json({ ok: true, data: { revision: parsed.expectedRevision + 1, value: parsed.value } });
        }
        return Response.json({ ok: true, data: { revision: 0, value: null } });
      }
      return Response.json({ ok: true, value: { acceptedCount: 0 } });
    });
    vi.stubGlobal('fetch', fetchSpy);
    const client = new OwnClassKernelClient({ baseUrl: '', fetchImpl: fetchSpy });

    const publicItems = new Map([[`${qSolve}@1.0.0`, solveItem], [`${qApply}@1.0.0`, applyItem]]);
    const initialView = makeView([qSolve, qApply]);
    const { rerender } = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID}
          spec={spec} publicItems={publicItems} client={client} initialView={initialView}
        />
      </MemoryRouter>,
    );

    const solveCard = await waitFor(() => document.getElementById(`node-${qSolve}`)!);
    const applyCard = document.getElementById(`node-${qApply}`)!;

    const solveInkBtn = within(solveCard).getByRole('button', { name: '手写' });
    const solveScratchBtn = within(solveCard).getByRole('button', { name: '草稿' });
    expect(solveInkBtn).toBeVisible();
    expect(solveScratchBtn).toBeVisible();
    expect(within(applyCard).getByRole('button', { name: '手写' })).toBeVisible();
    expect(within(applyCard).getByRole('button', { name: '草稿' })).toBeVisible();

    // 1) 展开正式手写答题纸并落笔 1 划
    fireEvent.click(solveInkBtn);
    const formalSection = within(solveCard).getByRole('region', { name: '正式手写答题区' });
    expect(formalSection).toHaveAttribute('data-expanded', 'true');
    const formalCanvas = within(formalSection).getByRole('img', { name: '正式手写答题纸' });
    mockBox(formalCanvas, 800, 500);
    drawPenStroke(formalCanvas, 21, 60, 80, 210, 170);
    await waitFor(() => expect(formalCanvas.getAttribute('data-stroke-count')).toBe('1'));

    // 2) 在同一道 solve 题上同时打开独立草稿纸：正式手写区不折叠、可继续书写，且支持并排布局切换
    fireEvent.click(solveScratchBtn);
    const scratchSection = await within(solveCard).findByRole('region', { name: '本题独立演算纸' });
    expect(formalSection).toHaveAttribute('data-expanded', 'true');
    expect(solveScratchBtn).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(within(scratchSection).getByRole('button', { name: '右侧并排' }));
    expect(scratchSection.closest('[data-three-canvas-layout]')).toHaveAttribute(
      'data-three-canvas-layout',
      'side',
    );

    // 正式手写画布与独立演草画布在同一题内均可独立落笔
    const scratchCanvas = within(scratchSection).getByRole('img', { name: '独立演算纸画布' });
    mockBox(scratchCanvas, 800, 500);
    drawPenStroke(scratchCanvas, 22, 40, 50, 140, 120);
    await waitFor(() => expect(scratchCanvas.getAttribute('data-stroke-count')).toBe('1'));

    drawPenStroke(formalCanvas, 23, 90, 120, 240, 220);
    await waitFor(() => expect(formalCanvas.getAttribute('data-stroke-count')).toBe('2'));

    // 3) [F4] 切入「全屏对照」后关闭草稿（进入 45s 保活）以及跨题抢占：必须同步释放 body.overflow 与同级 DOM inert，重开恢复常规内联布局
    fireEvent.click(within(scratchSection).getByRole('button', { name: '全屏对照' }));
    const solveStemHost = document.getElementById(`question-annotation-target-${qSolve}`)!.parentElement!;
    expect(document.body.style.overflow).toBe('hidden');
    expect(solveStemHost).toHaveAttribute('inert');
    expect(applyCard.closest('[inert]')).not.toBeNull();

    fireEvent.click(solveScratchBtn);
    expect(solveScratchBtn).toHaveAttribute('aria-pressed', 'false');
    expect(solveCard.querySelector('[data-scratchpad-keepalive="true"]')).toHaveAttribute('hidden');
    expect(document.body.style.overflow).toBe('');
    expect(solveStemHost).not.toHaveAttribute('inert');
    expect(applyCard.closest('[inert]')).toBeNull();

    // 重新打开第 1 题草稿应回到常规内联态（非全屏），再次进入全屏后触发跨题抢占同样立即解锁
    fireEvent.click(solveScratchBtn);
    expect(solveCard.querySelector('[data-slot="paper-frame"]')).toHaveAttribute('data-state', 'closed');
    fireEvent.click(within(scratchSection).getByRole('button', { name: '全屏对照' }));
    expect(document.body.style.overflow).toBe('hidden');
    fireEvent.click(within(applyCard).getByRole('button', { name: '草稿' }));
    expect(solveScratchBtn).toHaveAttribute('aria-pressed', 'false');
    expect(solveCard.querySelector('[data-scratchpad-keepalive="true"]')).toHaveAttribute('hidden');
    expect(document.body.style.overflow).toBe('');
    expect(solveStemHost).not.toHaveAttribute('inert');
    expect(formalSection).toHaveAttribute('data-expanded', 'true');
    expect(formalCanvas.getAttribute('data-stroke-count')).toBe('2');

    // 4) [R2-F1] 先展开 qApply 正式手写，再切回 qSolve 同时激活「手写」+「草稿（右侧并排）」，随后单题结算 qSolve：
    //    qSolve 必须立即退回 stack 且无未隐藏空 keepalive 列，同时清理僵尸激活态使 qApply 单击「手写」即可收起
    fireEvent.click(within(applyCard).getByRole('button', { name: '手写' }));
    const applyFormalSection = within(applyCard).getByRole('region', { name: '正式手写答题区' });
    expect(applyFormalSection).toHaveAttribute('data-expanded', 'true');
    fireEvent.click(solveInkBtn);
    fireEvent.click(solveScratchBtn);
    fireEvent.click(within(solveCard).getByRole('button', { name: '右侧并排' }));
    expect(solveCard.querySelector('[data-three-canvas-layout]')).toHaveAttribute('data-three-canvas-layout', 'side');

    const settledView: ProjectedView = {
      ...initialView,
      projectionVersion: { restoreIncarnation: 1, authContextEpoch: 1, runSeq: 2, policyRevision: 1, deadlineRevision: 1 },
      nodes: {
        [qSolve]: { ...makeOpenNode(qSolve), completed: true, attemptCount: 1, canStartNewAttempt: false, allowedCommands: [] },
        [qApply]: makeOpenNode(qApply),
      },
    };
    rerender(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID} namespaceId={NS_ID} principalId={STU_ID} spec={spec}
          publicItems={publicItems} client={client} initialView={initialView} latestServerView={settledView}
        />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(solveCard.querySelector('[data-three-canvas-layout]')).toHaveAttribute('data-three-canvas-layout', 'stack'),
    );
    const settledKeepAlive = solveCard.querySelector('[data-scratchpad-keepalive="true"]');
    expect(settledKeepAlive === null || settledKeepAlive.hasAttribute('hidden')).toBe(true);
    fireEvent.click(within(applyCard).getByRole('button', { name: '手写' }));
    expect(applyFormalSection).toHaveAttribute('data-expanded', 'false');
  });

  it('[B-D2] 跨模块闭环：手写题未同步草稿受交卷同步门禁保护、AI 求助支持同时采集正式手写+演算草稿、复盘与导出卡同时展示双笔迹', async () => {
    const qSolve = 'q_w4_synergy' as NodeId;
    const solveItem = makeQuestionItem(qSolve, 'solve', '求抛物线 $y = x^2 - 4x + 3$ 的顶点坐标。');
    const localScope = resolveValidatedLocalScope({
      namespaceId: NS_ID,
      principalId: STU_ID,
      runId: RUN_ID,
    })!;

    // 1) 写入手写题上的未同步独立演草纸（带 pending mutationId）并设置同步失败模拟，验证交卷门禁拦截弹窗
    const scratchDoc: NoteDoc = {
      version: 1,
      ink: {
        width: 1000,
        strokes: [
          {
            id: 'scratch_s1',
            tool: 'pen',
            color: '#1f2328',
            weight: 3,
            points: [
              { x: 30, y: 40, p: 0.5, t: 0 },
              { x: 120, y: 95, p: 0.6, t: 16 },
            ],
          },
        ],
      },
      paperHeightLogical: 420,
      background: 'grid',
    };
    await inkDraftVault.write(
      scratchDraftKey(localScope, qSolve),
      JSON.stringify({
        revision: 0,
        mutationId: '77777777-7777-4777-8777-777777777777',
        document: scratchDoc,
      }),
    );

    const rowsBefore = scanRunEvidenceRows({
      runId: RUN_ID,
      localScope,
      nodeIds: [qSolve],
    });
    expect(rowsBefore[0]?.issues.some((i) => i.layer === 'scratchpad')).toBe(true);

    const spec: PublicRunSpec = {
      specId: 'spec_w4_gate',
      version: '1.0.0',
      nodes: [
        {
          nodeId: qSolve,
          materialRefs: [],
          slots: [
            {
              slotId: SLOT_RESP,
              itemRef: { itemId: qSolve as never, version: '1.0.0' as never },
              acceptKinds: ['scalar', 'artifact_ref'],
              artifactDriverId: 'ownclass.ink',
            },
          ],
        },
      ],
    };

    let scratchFlushAttempts = 0;
    const fetchGateSpy = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      if (url.pathname.includes(`/api/v3/scratch-drafts/${RUN_ID}/${qSolve}`) && init?.method === 'PUT') {
        scratchFlushAttempts += 1;
        return new Response(JSON.stringify({ ok: false, error: 'INTERNAL' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.pathname.includes('/api/v3/scratch-drafts/')) {
        return Response.json({ ok: true, value: { revision: 0, document: null } });
      }
      if (url.pathname.includes('/api/v3/annotations/')) {
        return Response.json({ ok: true, value: { revision: 0, draft: null } });
      }
      return Response.json({ ok: true, data: { revision: 0, value: null } });
    });
    vi.stubGlobal('fetch', fetchGateSpy);
    const onHostSubmit = vi.fn(async () => {});

    const { unmount: unmountAttempt } = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID}
          namespaceId={NS_ID}
          principalId={STU_ID}
          spec={spec}
          publicItems={new Map([[`${qSolve}@1.0.0`, solveItem]])}
          client={new OwnClassKernelClient({ baseUrl: '', fetchImpl: fetchGateSpy })}
          initialView={makeView([qSolve])}
          onSubmitAttempt={onHostSubmit}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(document.getElementById(`node-${qSolve}`)).not.toBeNull());
    const wholeSubmitBtn = screen.getByRole('button', { name: '交卷' });
    await act(async () => {
      fireEvent.click(wholeSubmitBtn);
    });

    await waitFor(() => expect(scratchFlushAttempts).toBeGreaterThanOrEqual(1));
    const confirmDialog = await screen.findByRole('dialog');
    expect(
      within(confirmDialog).getByRole('region', { name: '未同步或同步失败的草稿与圈画' }),
    ).toHaveTextContent('演草纸尚未同步到云端');
    expect(onHostSubmit).not.toHaveBeenCalled();
    unmountAttempt();

    // 2) AI 求助双材料采集：同时存在正式手写笔迹与独立演草纸笔迹时，同时勾选 draft + formalInk 生成两类快照互不覆盖
    await inkDraftVault.write(
      `ownclass:formal-answer:v1:${JSON.stringify([localScope, 'ink', `${qSolve}:${SLOT_RESP}`])}`,
      JSON.stringify({
        engine: 'ink-kit',
        logicalWidth: 1000,
        strokes: [
          {
            strokeId: 'formal_s1',
            tool: 'pen',
            color: '#1d4ed8',
            width: 4,
            points: [
              { x: 50, y: 70, pressure: 0.6, timestampMs: 0 },
              { x: 220, y: 140, pressure: 0.7, timestampMs: 20 },
            ],
          },
        ],
      }),
    );

    const capturedItems = await captureAiQuestionMaterialItems({
      runId: RUN_ID,
      questionId: qSolve,
      accountId: STU_ID,
      selection: { annotation: false, draft: true, formalInk: true },
      stemContextText: '求抛物线顶点坐标',
      fetchImpl: fetchGateSpy,
    });
    expect(capturedItems.map((it) => it.kind)).toEqual(['draft', 'formal_ink']);
    expect(capturedItems.every((it) => it.pngBase64.length > 32)).toBe(true);

    // 验证 KernelFormalQuestionAiSection 在手写题上可同时勾选「附带演算草稿」与「附带正式手写」
    const aiFetchSpy = vi.fn<typeof fetch>(async (input, init) => {
      const action = aiPortalRequest(input, init);
      if (action?.op === 'student.aiStatus') {
        return Response.json({
          ok: true,
          data: {
            completed: false,
            channelDefault: 'inapp',
            connectionReady: true, firstUseRequired: false,
            taskSummary: { total: 0, active: 0, unreadReplies: 0 },
            resolution: { usable: true, mode: 'guided_only', reason: 'teacher_default' },
          },
        });
      }
      expect(action?.op).toBe('student.aiTasks');
      return Response.json({ ok: true, data: { tasks: [], nextCursor: null } });
    });
    vi.stubGlobal('fetch', aiFetchSpy);

    const { unmount: unmountAi } = render(
      <MemoryRouter>
        <KernelFormalQuestionAiSection runId={RUN_ID} nodeId={qSolve} accountId={STU_ID} />
      </MemoryRouter>,
      { wrapper: aiLearningFixture({
        runId: RUN_ID, accountId: STU_ID, attemptId: '34754deb-710f-421d-85a8-4ae997aef321',
        bootstrap: { runId: RUN_ID, spec, publicItems: [solveItem] },
      }).Host },
    );
    const draftCheckbox = (await screen.findByLabelText('附带演算草稿')) as HTMLInputElement;
    const formalCheckbox = screen.getByLabelText('附带正式手写') as HTMLInputElement;
    fireEvent.click(draftCheckbox);
    fireEvent.click(formalCheckbox);
    expect(draftCheckbox.checked).toBe(true);
    expect(formalCheckbox.checked).toBe(true);
    unmountAi();

    // 3) 交卷后复盘展示与导出卡片笔迹收集：同时包含正式手写与封存草稿
    const submittedInkRef: ArtifactRef = {
      schemaVersion: 1,
      artifactId: 'art_formal_solve_1' as ArtifactRef['artifactId'],
      revision: 1,
      driverId: 'ownclass.ink',
      driverVersion: '1.0.0',
      contentHash: ('sha256:jcs-v1:' + 'c'.repeat(64)) as ArtifactRef['contentHash'],
      mimeType: 'application/vnd.ownclass.ink+json+gzip',
    };
    const panels = await collectAccountScopedReviewInkPanels({
      localScope,
      runId: RUN_ID,
      nodeId: qSolve,
      slotIds: [SLOT_RESP],
      sealedScratchDoc: scratchDoc,
      submittedInkRef,
    });
    expect(panels.map((p) => p.kind)).toEqual(['formal_ink', 'scratchpad']);

    const { unmount: unmountSealed } = render(
      <KernelSealedScratchpad
        evidence={{
          state: 'frozen',
          versionId: 'a'.repeat(64),
          revision: 1,
          bodySha256: 'b'.repeat(64),
          document: scratchDoc,
        }}
      />,
    );
    expect(screen.getByText(/随交演算纸 · 已封存/)).toBeInTheDocument();
    expect(document.querySelector('[aria-label="已封存演算纸原稿"]')).toHaveAttribute('data-stroke-count', '1');
    unmountSealed();
  });

  it('[B-D6] KernelCorrectionWorkspace 结构化卡点/错因反思栏：支持快捷胶囊切换追加、3 次连续重存零重复前缀、旧纯文本无损回填与清空消标', async () => {
    const attemptId = '01950000-0000-7000-8000-000000000499';
    const nodeId = 'q_w4_corr';
    const putBodies: Array<Record<string, unknown>> = [];

    const fetchSpy = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname.startsWith('/api/v3/scratch-drafts/')) {
        return method === 'PUT'
          ? Response.json({ ok: true, value: { status: 'saved', newRevision: 1 } })
          : Response.json({ ok: true, value: { revision: 0, document: null } });
      }
      if (url.pathname.startsWith(`/api/student/attempts/${attemptId}/review-facts/`) && method === 'PUT') {
        putBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return Response.json({ ok: true, data: null });
      }
      return Response.json({ ok: true, data: { questionId: nodeId, rounds: [] } });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const savedCallbacks: Array<StudentCorrectionNote | null> = [];
    const choiceItem = makeQuestionItem(nodeId as NodeId, 'choice', '解方程 $3x - 6 = 0$');
    const meta = parseQuestionSlotMeta(choiceItem);

    // 1) 从带结构化内容的已存订正打开：三栏精确拆解回填，补充笔记框绝不混入【卡点】/【笔记】标签
    const { unmount } = render(
      <KernelCorrectionWorkspace
        runId={RUN_ID}
        nodeId={nodeId}
        attemptId={attemptId}
        questionId="q_src_w4"
        questionNo={1}
        stemMd="解方程 $3x - 6 = 0$"
        meta={meta}
        releasedAnswers={{ kind: 'choice', index: 1 }}
        fallbackAnswerText="B"
        studentOriginalDisplay="A"
        solutionMarkdowns={[{ label: '详解', content: '移项除以 3 得 2。' }]}
        initialFact={{
          nodeId,
          questionNo: 1,
          stemMd: '解方程 $3x - 6 = 0$',
          studentFlag: null,
          canFlag: false,
          canCorrect: true,
          correction: {
            text: '【卡点】移项漏改号\n【错因】审题漏条件\n【笔记】下次先把负号圈出来',
            stuckAt: '移项漏改号',
            errorCause: '审题漏条件',
            revision: 2,
            updatedAt: '2026-12-13T09:00:00.000Z',
          },
        }}
        canSaveCorrectionNote
        spoilerVisible={false}
        onSpoilerVisibleChange={() => {}}
        onCorrectionSaved={(_nid, note) => savedCallbacks.push(note)}
      />,
    );

    const stuckInput = screen.getByLabelText('卡在哪一步') as HTMLTextAreaElement;
    const causeInput = screen.getByLabelText('错因分析') as HTMLTextAreaElement;
    const noteInput = screen.getByLabelText('补充订正笔记') as HTMLTextAreaElement;
    expect(stuckInput.value).toBe('移项漏改号');
    expect(causeInput.value).toBe('审题漏条件');
    expect(noteInput.value).toBe('下次先把负号圈出来');

    // 粗指针热区 >= 44px（min-h-11）校验
    expect(stuckInput.className).toContain('min-h-11');
    expect(causeInput.className).toContain('min-h-11');
    const chipCareless = screen.getByRole('button', { name: '审题漏条件' });
    const chipCalc = screen.getByRole('button', { name: '计算跳步出错' });
    expect(chipCareless.className).toContain('min-h-11');
    expect(chipCareless).toHaveAttribute('aria-pressed', 'true');
    expect(chipCalc).toHaveAttribute('aria-pressed', 'false');

    // 点选「计算跳步出错」追加，再手动补充自定义错因，再点「审题漏条件」取消选中且保留自定义文本
    fireEvent.click(chipCalc);
    expect(causeInput.value).toBe('审题漏条件、计算跳步出错');
    fireEvent.change(causeInput, { target: { value: '审题漏条件、计算跳步出错、忘记验根' } });
    fireEvent.click(chipCareless);
    expect(causeInput.value).toBe('计算跳步出错、忘记验根');

    // 连续点击保存 3 次：revision 2 -> 3 -> 4，text 始终只有一层【卡点】/【错因】/【笔记】
    const saveBtn = screen.getByRole('button', { name: '保存订正笔记' });
    for (const expectedRev of [2, 3, 4]) {
      await act(async () => {
        fireEvent.click(saveBtn);
      });
      await waitFor(() => expect(putBodies).toHaveLength(expectedRev - 1));
      expect(putBodies.at(-1)).toEqual({
        kind: 'correction',
        text: '【卡点】移项漏改号\n【错因】计算跳步出错、忘记验根\n【笔记】下次先把负号圈出来',
        stuckAt: '移项漏改号',
        errorCause: '计算跳步出错、忘记验根',
        note: '下次先把负号圈出来',
        expectedRevision: expectedRev,
      });
    }

    // 清空全部三栏并保存 -> 发送空串载荷，onCorrectionSaved 收到带递增 revision 的空串 tombstone
    fireEvent.change(stuckInput, { target: { value: '   ' } });
    fireEvent.change(causeInput, { target: { value: '' } });
    fireEvent.change(noteInput, { target: { value: '' } });
    await act(async () => { fireEvent.click(saveBtn); });
    await waitFor(() => expect(putBodies).toHaveLength(4));
    expect(putBodies[3]).toEqual({
      kind: 'correction', text: '', stuckAt: '', errorCause: '', note: '', expectedRevision: 5,
    });
    expect(savedCallbacks.at(-1)).toMatchObject({ text: '', stuckAt: '', errorCause: '', note: '', revision: 6 });
    unmount();

    // 2) 打开旧版纯文本笔记：无损回填至补充笔记栏，原样保存不强加【笔记】前缀，切到无笔记节点自动归零 revision
    putBodies.length = 0;
    const { rerender: rerenderLegacy, unmount: unmountLegacy } = render(
      <KernelCorrectionWorkspace
        runId={RUN_ID} nodeId={nodeId} attemptId={attemptId} questionNo={1} stemMd="解方程 $3x - 6 = 0$"
        meta={meta} releasedAnswers={{ kind: 'choice', index: 1 }} fallbackAnswerText="B"
        studentOriginalDisplay="A" solutionMarkdowns={[]} canSaveCorrectionNote spoilerVisible={false}
        onSpoilerVisibleChange={() => {}}
        initialFact={{
          nodeId, questionNo: 1, stemMd: '解方程 $3x - 6 = 0$', studentFlag: null, canFlag: false, canCorrect: true,
          correction: { text: '历史纯文本反思记录', revision: 1, updatedAt: '2026-12-12T08:00:00.000Z' },
        }}
      />,
    );
    expect((screen.getByLabelText('卡在哪一步') as HTMLTextAreaElement).value).toBe('');
    expect((screen.getByLabelText('补充订正笔记') as HTMLTextAreaElement).value).toBe('历史纯文本反思记录');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存订正笔记' })); });
    await waitFor(() => expect(putBodies).toHaveLength(1));
    expect(putBodies[0]).toEqual({
      kind: 'correction', text: '历史纯文本反思记录', stuckAt: '', errorCause: '', note: '历史纯文本反思记录', expectedRevision: 1,
    });
    const nextNodeId = 'q_w4_corr_2';
    rerenderLegacy(
      <KernelCorrectionWorkspace
        runId={RUN_ID} nodeId={nextNodeId} attemptId={attemptId} questionNo={2} stemMd="下一题"
        meta={meta} releasedAnswers={{ kind: 'choice', index: 0 }} fallbackAnswerText="A"
        studentOriginalDisplay="B" solutionMarkdowns={[]} canSaveCorrectionNote spoilerVisible={false}
        onSpoilerVisibleChange={() => {}}
        initialFact={{ nodeId: nextNodeId, questionNo: 2, stemMd: '下一题', studentFlag: null, canFlag: false, canCorrect: true, correction: null }}
      />,
    );
    expect((screen.getByLabelText('补充订正笔记') as HTMLTextAreaElement).value).toBe('');
    fireEvent.change(screen.getByLabelText('补充订正笔记'), { target: { value: '新题首条笔记' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存订正笔记' })); });
    await waitFor(() => expect(putBodies).toHaveLength(2));
    expect(putBodies[1]?.expectedRevision).toBe(0);
    unmountLegacy();

    // 3) [F3] 接入真实 useAttemptReviewSupplementalData：清空(rev 2->3)消除已订正态 -> 折叠重开订正台 -> 再保存以 expectedRevision: 3 成功(200 OK，零 409)
    let serverRev = 2;
    const casPuts: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), 'http://kernel.test');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === `/api/student/attempts/${attemptId}/review-facts` && method === 'GET') {
        return Response.json({
          ok: true,
          data: {
            questions: [{
              nodeId, questionNo: 1, stemMd: '解方程 $3x - 6 = 0$', studentFlag: null, canFlag: false, canCorrect: true,
              correction: { text: '【卡点】旧卡点\n【笔记】旧笔记', stuckAt: '旧卡点', errorCause: '', note: '旧笔记', revision: serverRev, updatedAt: '2026-12-13T09:00:00.000Z' },
            }],
          },
        });
      }
      if (url.pathname === `/api/student/attempts/${attemptId}/review-facts/${nodeId}` && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        casPuts.push(body);
        if (body.expectedRevision !== serverRev) {
          return Response.json({ ok: false, error: 'REVISION_CONFLICT', message: '版本冲突 409' }, { status: 409 });
        }
        serverRev += 1;
        return Response.json({ ok: true, data: null });
      }
      if (url.pathname.startsWith('/api/v3/scratch-drafts/')) {
        return Response.json({ ok: true, value: { revision: 0, document: null } });
      }
      return Response.json({ ok: true, data: { questionFacts: [], rounds: [] } });
    }));

    const attId = 'att_w4_corr_1' as AttemptId;
    const deliveryFact: DeliveryFact = {
      envelopeVersion: 1, payloadVersion: 1, kind: 'delivery', factId: 'del_w4_1' as DeliveryId,
      runSeq: 1, runId: RUN_ID, operationId: 'op_w4_1' as OperationId,
      payloadHash: ('sha256:jcs-v1:' + 'd'.repeat(64)) as DeliveryFact['payloadHash'],
      actorOpaqueId: 'opq_w4' as ActorOpaqueId, actorKind: 'human', recordedAt: '2026-12-13T08:00:00.000Z',
      nodeId: nodeId as NodeId, attemptId: attId, isPostReveal: false,
      entries: [{ slotId: SLOT_RESP, payload: { kind: 'scalar', value: JSON.stringify({ kind: 'choice', index: 0 }) } }],
    };
    const settledNode: ProjectedNodeView = {
      ...makeOpenNode(nodeId as NodeId), completed: true, attemptCount: 1, canStartNewAttempt: false, allowedCommands: [],
      feedback: { verdictFields: { outcome: 'incorrect' }, assets: { answer: { kind: 'choice', index: 1 }, solution: '移项得 2' } },
      attempts: [{ attemptId: attId, sequence: 1, deliveries: [deliveryFact] }],
    };
    function F3Harness() {
      const supp = useAttemptReviewSupplementalData({ enabled: true, attemptId, baseUrl: '', runId: RUN_ID, publicItems: new Map() });
      return (
        <KernelReviewWorkspaceContext.Provider value={{
          runId: RUN_ID, reviewAttemptId: attemptId, baseUrl: '', readOnly: true, answersReleased: true,
          questionNoByNodeId: new Map([[nodeId, 1]]), reviewFactByNodeId: supp.reviewFactByNodeId, rubricByNodeId: supp.rubricByNodeId,
          onCorrectionSaved: supp.updateCorrectionNote, onRubricUpdated: supp.updateRubricReview,
        }}>
          <div data-testid="corrected-flag">{supp.correctedNodeIds.has(nodeId) ? 'corrected' : 'uncorrected'}</div>
          <KernelNodeFeedbackSection
            nodeSpec={{ nodeId: nodeId as NodeId, materialRefs: [], slots: [{ slotId: SLOT_RESP, acceptKinds: ['scalar'] }] }}
            nodeView={settledNode} primarySlot={{ slotId: SLOT_RESP, acceptKinds: ['scalar'] }} primaryItem={choiceItem} publicItems={new Map()}
          />
        </KernelReviewWorkspaceContext.Provider>
      );
    }
    render(<MemoryRouter><F3Harness /></MemoryRouter>);
    await waitFor(() => expect(screen.getByTestId('corrected-flag')).toHaveTextContent('corrected'));

    fireEvent.click(screen.getByRole('button', { name: '原题重做订正' }));
    fireEvent.change(screen.getByLabelText('卡在哪一步'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('补充订正笔记'), { target: { value: '' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存订正笔记' })); });
    await waitFor(() => expect(casPuts).toHaveLength(1));
    expect(casPuts[0]?.expectedRevision).toBe(2);
    expect(screen.getByTestId('corrected-flag')).toHaveTextContent('uncorrected');

    // 折叠收起后再重新展开订正工作台：tombstone revision=3 不丢失，再次保存绝不触发 409
    fireEvent.click(screen.getByRole('button', { name: '原题重做订正' }));
    expect(screen.queryByLabelText('补充订正笔记')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '原题重做订正' }));
    fireEvent.change(screen.getByLabelText('补充订正笔记'), { target: { value: '折叠重开后新写订正' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存订正笔记' })); });
    await waitFor(() => expect(casPuts).toHaveLength(2));
    expect(casPuts[1]?.expectedRevision).toBe(3);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('corrected-flag')).toHaveTextContent('corrected');
  });
});
