import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import type {
  ItemId,
  ItemVersion,
  NamespaceId,
  NodeId,
  PrincipalId,
  ProjectedView,
  RunId,
  SlotId,
} from '@learning-kernel/core';
import { OwnClassKernelClient, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';

type ItemSnapshot = RunBootstrapData['publicItems'][number];
import { KernelAttemptWorkspace } from './KernelAttemptWorkspace';
import { InMemoryAnswerDraftOfflineStore } from './indexeddb-offline-adapter';

const RUN_A = 'run_w5_mat_a' as RunId;
const RUN_B = 'run_w5_mat_b' as RunId;
const NS_ID = 'ns_w5_mat' as NamespaceId;
const STU_ID = 'stu_mat_1' as PrincipalId;
const MAT_ID = 'item_mat_passage' as ItemId;
const MAT_V1 = '1.0.0' as ItemVersion;
const MAT_V2 = '2.0.0' as ItemVersion;
const NODE_Q1 = 'q_mat_1' as NodeId;
const NODE_Q2 = 'q_mat_2' as NodeId;
const ITEM_Q1 = 'item_q_mat_1' as ItemId;
const ITEM_Q2 = 'item_q_mat_2' as ItemId;
const ITEM_VER = '1.0.0' as ItemVersion;
const SLOT_RESP = 'response' as SlotId;

function makeSpec(matVer: ItemVersion = MAT_V1): PublicRunSpec {
  return {
    specId: 'spec_w5_mat' as never,
    version: '1.0.0' as never,
    Preset: 'instant_practice',
    nodes: [
      {
        nodeId: NODE_Q1,
        kind: 'question',
        materialRefs: [{ itemId: MAT_ID, version: matVer }],
        slots: [
          {
            slotId: SLOT_RESP,
            acceptKinds: ['scalar'],
            artifactDriverId: 'ownclass.choice',
            itemRef: { itemId: ITEM_Q1, version: ITEM_VER },
          },
        ],
      },
      {
        nodeId: NODE_Q2,
        kind: 'question',
        materialRefs: [{ itemId: MAT_ID, version: matVer }],
        slots: [
          {
            slotId: SLOT_RESP,
            acceptKinds: ['scalar'],
            artifactDriverId: 'ownclass.choice',
            itemRef: { itemId: ITEM_Q2, version: ITEM_VER },
          },
        ],
      },
    ],
  } as unknown as PublicRunSpec;
}

function makeItems(matVer: ItemVersion = MAT_V1): ReadonlyMap<string, ItemSnapshot> {
  return new Map<string, ItemSnapshot>([
    [
      `${MAT_ID}@${matVer}`,
      {
        schemaVersion: 1,
        namespaceId: NS_ID,
        visibility: 'public',
        itemId: MAT_ID,
        version: matVer,
        kind: 'ownclass.material',
        publicPayload: {
          title: '共享阅读材料：函数的单调性',
          bodyMd:
            '设函数 $f(x) = x^2 - 4x + 5$ 定义在区间 $[0, 5]$ 上，观察其在对称轴两侧的变化规律。',
        },
        createdAt: '2026-12-02T00:00:00.000Z',
      },
    ],
    [
      `${ITEM_Q1}@${ITEM_VER}`,
      {
        schemaVersion: 1,
        namespaceId: NS_ID,
        visibility: 'public',
        itemId: ITEM_Q1,
        version: ITEM_VER,
        kind: 'ownclass.question.choice',
        publicPayload: {
          id: 'q_mat_1',
          type: 'choice',
          stemMd: '根据阅读材料，函数 $f(x)$ 的对称轴为（ ）',
          options: ['x = 1', 'x = 2'],
        },
        createdAt: '2026-12-02T00:00:00.000Z',
      },
    ],
    [
      `${ITEM_Q2}@${ITEM_VER}`,
      {
        schemaVersion: 1,
        namespaceId: NS_ID,
        visibility: 'public',
        itemId: ITEM_Q2,
        version: ITEM_VER,
        kind: 'ownclass.question.choice',
        publicPayload: {
          id: 'q_mat_2',
          type: 'choice',
          stemMd: '函数 $f(x)$ 在 $[0, 5]$ 上的最小值为（ ）',
          options: ['1', '5'],
        },
        createdAt: '2026-12-02T00:00:00.000Z',
      },
    ],
  ]);
}

function makeView(runId: RunId, q1Submitted = false): ProjectedView {
  return {
    runId,
    policyRevision: 1,
    deadlineRevision: 1,
    runCompleted: false,
    deadlinePassed: false,
    nodes: {
      [NODE_Q1]: {
        nodeId: NODE_Q1,
        active: true,
        unlocked: true,
        completed: q1Submitted,
        hasPendingEval: false,
        attemptCount: q1Submitted ? 1 : 0,
        canStartNewAttempt: !q1Submitted,
        allowedCommands: q1Submitted ? [] : ['submit_delivery'],
        attempts: q1Submitted
          ? [
              {
                attemptId: 'att_mat_1' as never,
                sequence: 1,
                deliveries: [
                  {
                    factId: 'del_mat_1' as never,
                    runSeq: 1,
                    submittedAt: '2026-12-02T01:00:00.000Z',
                    entries: [{ slotId: SLOT_RESP, payload: { kind: 'scalar', value: 'B' } }],
                  },
                ],
              },
            ]
          : [],
      },
      [NODE_Q2]: {
        nodeId: NODE_Q2,
        active: true,
        unlocked: true,
        completed: false,
        hasPendingEval: false,
        attemptCount: 0,
        canStartNewAttempt: true,
        allowedCommands: ['submit_delivery'],
        attempts: [],
      },
    } as unknown as NonNullable<ProjectedView['nodes']>,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Wave 5 PR #216 — Shared Reading Material Local-Only Freehand Annotation', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('PR #216: draws local-only freehand strokes in shared material <aside>, shares across Q1/Q2 on same frozen (materialId, version), survives submit & reload with zero material network writes, renders read-only on result view, and isolates across runs & versions', async () => {
    const offlineStore = new InMemoryAnswerDraftOfflineStore();
    const postPaths: string[] = [];
    let submitCalls = 0;

    const createClient = (targetRunId: RunId) =>
      new OwnClassKernelClient({
        baseUrl: 'http://kernel.test',
        fetchImpl: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input.toString());
          const method = init?.method ?? 'GET';
          if (method !== 'GET') {
            postPaths.push(`${method} ${url.pathname}`);
          }
          if (method === 'GET' && url.pathname === `/api/v3/drafts/${targetRunId}`) {
            return jsonResponse({ ok: true, value: { drafts: [] } });
          }
          if (/^\/api\/v3\/drafts\//.test(url.pathname) && method === 'POST') {
            return jsonResponse({ ok: true, value: { status: 'saved', newRevision: 1, replayed: false } });
          }
          if (/^\/api\/v3\/annotations\//.test(url.pathname)) {
            return jsonResponse({ ok: true, value: { revision: 0, draft: null } });
          }
          if (method === 'GET' && url.pathname === `/api/v3/scratchpads/${targetRunId}`) {
            return jsonResponse({ ok: true, value: { items: [] } });
          }
          if (method === 'POST' && url.pathname === `/api/v3/scratchpads/${targetRunId}/seal`) {
            return jsonResponse({ ok: true, value: { sealedCount: 1 } });
          }
          if (method === 'POST' && url.pathname === `/api/kernel/runs/${targetRunId}/commands`) {
            submitCalls += 1;
            return jsonResponse({
              ok: true,
              value: { accepted: true, replayed: false, view: makeView(targetRunId, true) },
            });
          }
          return jsonResponse({ ok: true, value: {} });
        },
      });

    const m1 = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_A}
          namespaceId={NS_ID}
          principalId={STU_ID}
          spec={makeSpec(MAT_V1)}
          publicItems={makeItems(MAT_V1)}
          client={createClient(RUN_A)}
          offlineDraftStore={offlineStore}
          draftSyncDebounceMs={10}
          initialView={makeView(RUN_A, false)}
        />
      </MemoryRouter>
    );

    const aside = m1.container.querySelector('aside[aria-label*="共用材料"]')!;
    expect(aside).toBeTruthy();

    // Activate "圈画材料" in the shared material column
    const matToggleBtn = Array.from(aside.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('圈画材料')
    )!;
    expect(matToggleBtn).toBeTruthy();
    fireEvent.click(matToggleBtn);

    // Explicit local-only semantics badge MUST be visible so student never mistakes it for cloud-synced
    expect(aside.textContent).toContain('仅保存在本机');

    const matCanvas = await waitFor(() => {
      const c = aside.querySelector(
        `canvas[data-testid="material-ink-canvas-${MAT_ID}@${MAT_V1}"]`
      ) as HTMLCanvasElement | null;
      expect(c).toBeTruthy();
      expect(c!.getAttribute('data-capture-active')).toBe('true');
      return c!;
    });

    matCanvas.setPointerCapture = vi.fn();
    vi.spyOn(matCanvas, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 520, bottom: 380, width: 520, height: 380, toJSON: () => ({}),
    });

    // Touch scroll must NOT accidentally draw on the material passage
    fireEvent.pointerDown(matCanvas, { pointerId: 30, pointerType: 'touch', clientX: 50, clientY: 50, pressure: 0.5, buttons: 1 });
    fireEvent.pointerMove(matCanvas, { pointerId: 30, pointerType: 'touch', clientX: 180, clientY: 120, pressure: 0.5, buttons: 1 });
    fireEvent.pointerUp(matCanvas, { pointerId: 30, pointerType: 'touch', clientX: 180, clientY: 120, pressure: 0.5 });
    expect(matCanvas.getAttribute('data-stroke-count')).toBe('0');

    // Pen stroke renders live before pointerup and commits cleanly on pointerup with ZERO network requests!
    fireEvent.pointerDown(matCanvas, { pointerId: 31, pointerType: 'pen', clientX: 80, clientY: 95, pressure: 0.6, buttons: 1 });
    fireEvent.pointerMove(matCanvas, { pointerId: 31, pointerType: 'pen', clientX: 260, clientY: 145, pressure: 0.75, buttons: 1 });
    expect(matCanvas.getAttribute('data-active-stroke')).toBe('true');
    fireEvent.pointerUp(matCanvas, { pointerId: 31, pointerType: 'pen', clientX: 260, clientY: 145, pressure: 0.75 });
    expect(matCanvas.getAttribute('data-active-stroke')).toBe('false');
    expect(matCanvas.getAttribute('data-stroke-count')).toBe('1');

    await new Promise((r) => setTimeout(r, 40));
    expect(postPaths).toEqual([]);
    expect(submitCalls).toBe(0);

    // Exit "完成圈画": overlay turns pointer-events-none while stroke stays visible across Q1 -> Q2 focus switch
    const finishMatBtn = Array.from(aside.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('完成圈画')
    )!;
    fireEvent.click(finishMatBtn);
    expect(matCanvas.getAttribute('data-capture-active')).toBe('false');
    expect(matCanvas.getAttribute('data-stroke-count')).toBe('1');

    const q2Card = m1.container.querySelector(`[data-question-id="${NODE_Q2}"]`)!;
    fireEvent.click(q2Card);
    expect(matCanvas.getAttribute('data-stroke-count')).toBe('1');

    // Answer & submit Q1 -> material ink MUST NOT be wiped by answer draft sync or question submission!
    const q1Card = m1.container.querySelector(`[data-question-id="${NODE_Q1}"]`)!;
    fireEvent.click(q1Card.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]!);
    fireEvent.click(
      Array.from(q1Card.querySelectorAll('button')).find((b) => b.textContent === '提交本题')!
    );
    await waitFor(() => {
      expect(submitCalls).toBe(1);
    });
    expect(matCanvas.getAttribute('data-stroke-count')).toBe('1');
    m1.unmount();

    // Full page reload on same run & material version: material stroke restores from local store!
    const mReload = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_A}
          namespaceId={NS_ID}
          principalId={STU_ID}
          spec={makeSpec(MAT_V1)}
          publicItems={makeItems(MAT_V1)}
          client={createClient(RUN_A)}
          offlineDraftStore={offlineStore}
          initialView={makeView(RUN_A, true)}
        />
      </MemoryRouter>
    );
    await waitFor(() => {
      const c = mReload.container.querySelector(
        `canvas[data-testid="material-ink-canvas-${MAT_ID}@${MAT_V1}"]`
      )!;
      expect(c.getAttribute('data-stroke-count')).toBe('1');
    });
    mReload.unmount();

    // Same-device result view (readOnly=true): renders material ink read-only with local-only notice & no edit button
    const mResult = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_A}
          namespaceId={NS_ID}
          principalId={STU_ID}
          spec={makeSpec(MAT_V1)}
          publicItems={makeItems(MAT_V1)}
          client={createClient(RUN_A)}
          offlineDraftStore={offlineStore}
          readOnly={true}
          initialView={makeView(RUN_A, true)}
        />
      </MemoryRouter>
    );
    const resultAside = mResult.container.querySelector('aside[aria-label*="共用材料"]')!;
    await waitFor(() => {
      const c = resultAside.querySelector(
        `canvas[data-testid="material-ink-canvas-${MAT_ID}@${MAT_V1}"]`
      )!;
      expect(c.getAttribute('data-stroke-count')).toBe('1');
      expect(c.getAttribute('data-capture-active')).toBe('false');
    });
    expect(resultAside.textContent).toContain('仅保存在本机');
    expect(
      Array.from(resultAside.querySelectorAll('button')).find((b) => b.textContent?.includes('圈画材料'))
    ).toBeUndefined();
    mResult.unmount();

    // Isolation check 1: different run (RUN_B) referencing same material has 0 strokes
    const mOtherRun = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_B}
          namespaceId={NS_ID}
          principalId={STU_ID}
          spec={makeSpec(MAT_V1)}
          publicItems={makeItems(MAT_V1)}
          client={createClient(RUN_B)}
          offlineDraftStore={offlineStore}
          initialView={makeView(RUN_B, false)}
        />
      </MemoryRouter>
    );
    await new Promise((r) => setTimeout(r, 30));
    const cOtherRun = mOtherRun.container.querySelector(
      `canvas[data-testid="material-ink-canvas-${MAT_ID}@${MAT_V1}"]`
    );
    expect(cOtherRun).toBeNull();
    expect(mOtherRun.container.querySelector('aside')?.textContent).not.toContain('已存');
    mOtherRun.unmount();

    // Isolation check 2: bumped frozen material version (MAT_V2 = 2.0.0) has 0 strokes
    const mOtherVer = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_A}
          namespaceId={NS_ID}
          principalId={STU_ID}
          spec={makeSpec(MAT_V2)}
          publicItems={makeItems(MAT_V2)}
          client={createClient(RUN_A)}
          offlineDraftStore={offlineStore}
          initialView={makeView(RUN_A, false)}
        />
      </MemoryRouter>
    );
    await new Promise((r) => setTimeout(r, 30));
    const cOtherVer = mOtherVer.container.querySelector(
      `canvas[data-testid="material-ink-canvas-${MAT_ID}@${MAT_V2}"]`
    );
    expect(cOtherVer).toBeNull();
    expect(mOtherVer.container.querySelector('aside')?.textContent).not.toContain('已存');
    mOtherVer.unmount();
  });

  it('PR #216: surfaces truthful alert without faking saved receipt when local storage throws QuotaExceededError', async () => {
    const baseStore = new InMemoryAnswerDraftOfflineStore();
    const quotaStore = {
      loadDraft: baseStore.loadDraft.bind(baseStore),
      listDraftsByPrefix: baseStore.listDraftsByPrefix.bind(baseStore),
      saveDraft: async () => {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      },
    };
    const client = new OwnClassKernelClient({
      baseUrl: 'http://kernel.test',
      fetchImpl: async () => jsonResponse({ ok: true, value: { drafts: [], items: [] } }),
    });

    const m = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_A}
          namespaceId={NS_ID}
          principalId={STU_ID}
          spec={makeSpec(MAT_V1)}
          publicItems={makeItems(MAT_V1)}
          client={client}
          offlineDraftStore={quotaStore}
          initialView={makeView(RUN_A, false)}
        />
      </MemoryRouter>
    );

    const aside = m.container.querySelector('aside[aria-label*="共用材料"]')!;
    fireEvent.click(
      Array.from(aside.querySelectorAll('button')).find((b) => b.textContent?.includes('圈画材料'))!
    );
    const matCanvas = aside.querySelector(
      `canvas[data-testid="material-ink-canvas-${MAT_ID}@${MAT_V1}"]`
    ) as HTMLCanvasElement;
    matCanvas.setPointerCapture = vi.fn();
    vi.spyOn(matCanvas, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 500, bottom: 300, width: 500, height: 300, toJSON: () => ({}),
    });

    fireEvent.pointerDown(matCanvas, { pointerId: 41, pointerType: 'pen', clientX: 50, clientY: 60, pressure: 0.6, buttons: 1 });
    fireEvent.pointerMove(matCanvas, { pointerId: 41, pointerType: 'pen', clientX: 190, clientY: 120, pressure: 0.7, buttons: 1 });
    fireEvent.pointerUp(matCanvas, { pointerId: 41, pointerType: 'pen', clientX: 190, clientY: 120, pressure: 0.7 });

    await waitFor(() => {
      const alert = aside.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain('本机存储空间已满');
    });
    expect(matCanvas.getAttribute('data-stroke-count')).toBe('1');
    expect(aside.textContent).not.toContain('已存');
    m.unmount();
  });
});
