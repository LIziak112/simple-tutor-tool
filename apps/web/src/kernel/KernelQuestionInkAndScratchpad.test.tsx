import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { NamespaceId, NodeId, PrincipalId, ProjectedView, RunId, SlotId } from '@learning-kernel/core';
import { OwnClassKernelClient, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { InMemoryAnswerDraftOfflineStore } from './indexeddb-offline-adapter';
import { KernelAttemptWorkspace } from './KernelAttemptWorkspace';
import { KernelTeacherGradingWorkspace } from './KernelTeacherGradingWorkspace';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const RUN_ID = 'run_w5_qink_scratch' as RunId;
const NS_ID = 'ns_w5' as NamespaceId;
const STU_ID = 'stu_w5' as PrincipalId;
const NODE_Q1 = 'q_choice_1' as NodeId;
const NODE_Q2 = 'q_choice_2' as NodeId;
const SLOT_RESP = 'response' as SlotId;

const CHOICE_SPEC: PublicRunSpec = {
  specId: 'spec_w5_choice_pair',
  version: '1.0.0',
  nodes: [
    {
      nodeId: NODE_Q1,
      materialRefs: [],
      slots: [
        {
          slotId: SLOT_RESP,
          itemRef: { itemId: NODE_Q1 as never, version: '1.0.0' as never },
          acceptKinds: ['scalar'],
        },
      ],
    },
    {
      nodeId: NODE_Q2,
      materialRefs: [],
      slots: [
        {
          slotId: SLOT_RESP,
          itemRef: { itemId: NODE_Q2 as never, version: '1.0.0' as never },
          acceptKinds: ['scalar'],
        },
      ],
    },
  ],
};

const CHOICE_ITEMS = new Map<string, RunBootstrapData['publicItems'][number]>([
  [
    `${NODE_Q1}@1.0.0`,
    {
      schemaVersion: 1,
      namespaceId: NS_ID,
      itemId: NODE_Q1 as never,
      version: '1.0.0' as never,
      kind: 'ownclass.question.choice',
      visibility: 'public',
      publicPayload: {
        id: 'q_choice_1',
        type: 'choice',
        difficulty: 2,
        knowledge: ['集合与逻辑'],
        stemMd: '已知集合 $A=\\{1,2,3\\}$，下列选项正确的是：',
        options: ['$0 \\in A$', '$2 \\in A$', '$4 \\in A$', '$A = \\varnothing$'],
      },
      createdAt: '2026-12-02T00:00:00.000Z',
    },
  ],
  [
    `${NODE_Q2}@1.0.0`,
    {
      schemaVersion: 1,
      namespaceId: NS_ID,
      itemId: NODE_Q2 as never,
      version: '1.0.0' as never,
      kind: 'ownclass.question.choice',
      visibility: 'public',
      publicPayload: {
        id: 'q_choice_2',
        type: 'choice',
        difficulty: 2,
        knowledge: ['函数单调性'],
        stemMd: '函数 $g(x)=2x+1$ 在 $\\mathbb{R}$ 上是：',
        options: ['单调递增', '单调递减'],
      },
      createdAt: '2026-12-02T00:00:00.000Z',
    },
  ],
]);

function makeChoiceView(q1Submitted = false): ProjectedView {
  return {
    runId: RUN_ID,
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
                attemptId: 'att_1' as never,
                sequence: 1,
                deliveries: [
                  {
                    factId: 'del_1' as never,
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

describe('Wave 5 PR #211 & PR #215 — Native Question Freehand Overlay & Per-Question Scratchpad', () => {
  it('PR #211: "圈画题干" draws real freehand strokes over stem & real DOM options, keeps options clickable after exit, coexists with text notes without mutual overwrite, and survives reload with zero deliveries', async () => {
    const offlineStore = new InMemoryAnswerDraftOfflineStore();
    const serverAnnotations = new Map<string, { revision: number; draft: unknown }>();
    const serverDrafts = new Map<string, { revision: number; draft: string; updatedAtMs: number }>();
    let commandCalls = 0;

    const createClient = () =>
      new OwnClassKernelClient({
        baseUrl: 'http://kernel.test',
        fetchImpl: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input.toString());
          const method = init?.method ?? 'GET';
          if (method === 'GET' && url.pathname === `/api/v3/drafts/${RUN_ID}`) {
            const drafts = Array.from(serverDrafts.entries()).map(([k, v]) => {
              const [nodeId, slotId] = k.split(':');
              return { nodeId, slotId, revision: v.revision, draft: v.draft, updatedAtMs: v.updatedAtMs };
            });
            return jsonResponse({ ok: true, value: { drafts } });
          }
          const draftMatch = /^\/api\/v3\/drafts\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(url.pathname);
          if (method === 'POST' && draftMatch) {
            const body = JSON.parse(String(init?.body ?? '{}')) as { draft: string };
            const key = `${draftMatch[2]}:${draftMatch[3]}`;
            const rev = (serverDrafts.get(key)?.revision ?? 0) + 1;
            serverDrafts.set(key, { revision: rev, draft: body.draft, updatedAtMs: Date.now() });
            return jsonResponse({ ok: true, value: { status: 'saved', newRevision: rev, replayed: false } });
          }
          const annMatch = /^\/api\/v3\/annotations\/([^/]+)\/([^/]+)$/.exec(url.pathname);
          if (annMatch && method === 'GET') {
            const cur = serverAnnotations.get(annMatch[2]!);
            return jsonResponse({ ok: true, value: cur ?? { revision: 0, draft: null } });
          }
          if (annMatch && method === 'POST') {
            const body = JSON.parse(String(init?.body ?? '{}')) as { expectedRevision: number; draft: unknown };
            const cur = serverAnnotations.get(annMatch[2]!);
            const curRev = cur?.revision ?? 0;
            if (body.expectedRevision !== curRev) {
              return jsonResponse(
                {
                  ok: false,
                  value: { status: 'revision_conflict', latestRevision: curRev, latestDraft: cur?.draft ?? null },
                },
                409
              );
            }
            const nextRev = curRev + 1;
            serverAnnotations.set(annMatch[2]!, { revision: nextRev, draft: body.draft });
            return jsonResponse({ ok: true, value: { status: 'saved', newRevision: nextRev, replayed: false } });
          }
          if (method === 'GET' && url.pathname === `/api/v3/scratchpads/${RUN_ID}`) {
            return jsonResponse({ ok: true, value: { items: [] } });
          }
          if (method === 'POST' && url.pathname === `/api/kernel/runs/${RUN_ID}/commands`) {
            commandCalls += 1;
          }
          return jsonResponse({ ok: true, value: {} });
        },
      });

    const m1 = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID}
          namespaceId={NS_ID}
          principalId={STU_ID}
          spec={CHOICE_SPEC}
          publicItems={CHOICE_ITEMS}
          client={createClient()}
          offlineDraftStore={offlineStore}
          draftSyncDebounceMs={10}
          initialView={makeChoiceView(false)}
        />
      </MemoryRouter>
    );

    const q1Card = m1.container.querySelector(`[data-question-id="${NODE_Q1}"]`)!;
    const q1AnnotateBtn = Array.from(q1Card.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('圈画题干')
    )!;
    fireEvent.click(q1AnnotateBtn);

    const overlayCanvas = await waitFor(() => {
      const c = m1.container.querySelector(
        `canvas[data-testid="question-ink-canvas-${NODE_Q1}"]`
      ) as HTMLCanvasElement | null;
      expect(c).toBeTruthy();
      expect(c!.getAttribute('data-capture-active')).toBe('true');
      return c!;
    });

    overlayCanvas.setPointerCapture = vi.fn();
    vi.spyOn(overlayCanvas, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 800, bottom: 260, width: 800, height: 260, toJSON: () => ({}),
    });

    // Draw freehand circle/cross-out stroke over stem & options
    fireEvent.pointerDown(overlayCanvas, { pointerId: 11, pointerType: 'pen', clientX: 100, clientY: 60, pressure: 0.6, buttons: 1 });
    fireEvent.pointerMove(overlayCanvas, { pointerId: 11, pointerType: 'pen', clientX: 280, clientY: 180, pressure: 0.8, buttons: 1 });
    expect(overlayCanvas.getAttribute('data-active-stroke')).toBe('true');
    fireEvent.pointerUp(overlayCanvas, { pointerId: 11, pointerType: 'pen', clientX: 280, clientY: 180, pressure: 0.8 });
    expect(overlayCanvas.getAttribute('data-stroke-count')).toBe('1');

    // Add a text annotation note in the same panel -> MUST NOT overwrite the freehand stroke!
    const noteInput = q1Card.querySelector('input[placeholder*="记下题干关键条件"]') as HTMLInputElement;
    fireEvent.change(noteInput, { target: { value: '注意元素属于关系' } });
    const saveNoteBtn = Array.from(q1Card.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存批注')
    )!;
    fireEvent.click(saveNoteBtn);

    await waitFor(() => {
      const saved = serverAnnotations.get(NODE_Q1)?.draft as {
        marks?: Array<{ note?: string }>;
        strokes?: unknown[];
      };
      expect(saved?.marks?.length).toBe(1);
      expect(saved?.marks?.[0]?.note).toBe('注意元素属于关系');
      expect(saved?.strokes?.length).toBe(1);
    });

    // Exit "完成圈画" -> overlay becomes pointer-events-none while stroke remains visible, and real DOM option B is clickable!
    const finishBtn = Array.from(q1Card.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('完成圈画')
    )!;
    fireEvent.click(finishBtn);
    expect(overlayCanvas.getAttribute('data-capture-active')).toBe('false');
    expect(overlayCanvas.getAttribute('data-stroke-count')).toBe('1');

    const radios = q1Card.querySelectorAll<HTMLInputElement>('input[type="radio"]');
    expect(radios.length).toBe(4);
    fireEvent.click(radios[1]!);
    expect(radios[1]!.checked).toBe(true);
    expect(commandCalls).toBe(0);

    // Unmount and remount (full reload): BOTH freehand stroke AND text note restore cleanly!
    m1.unmount();

    const m2 = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID}
          namespaceId={NS_ID}
          principalId={STU_ID}
          spec={CHOICE_SPEC}
          publicItems={CHOICE_ITEMS}
          client={createClient()}
          offlineDraftStore={offlineStore}
          draftSyncDebounceMs={10}
          initialView={makeChoiceView(false)}
        />
      </MemoryRouter>
    );

    await waitFor(() => {
      const restoredCanvas = m2.container.querySelector(
        `canvas[data-testid="question-ink-canvas-${NODE_Q1}"]`
      )!;
      expect(restoredCanvas.getAttribute('data-stroke-count')).toBe('1');
    });
    const q1CardReloaded = m2.container.querySelector(`[data-question-id="${NODE_Q1}"]`)!;
    fireEvent.click(
      Array.from(q1CardReloaded.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('圈画题干')
      )!
    );
    await waitFor(() => {
      expect(screen.getByText('注意元素属于关系')).toBeTruthy();
    });
    expect(commandCalls).toBe(0);
    m2.unmount();
  });

  it('PR #215: mounts independent per-question "演算纸" on multiple-choice before option selection, shows separate local vs cloud vN receipts, seals v1 on submit, and renders sealed v1 read-only on result & teacher views even if v2 is later drawn', async () => {
    const offlineStore = new InMemoryAnswerDraftOfflineStore();
    let online = false;
    const versionsByNode = new Map<string, Array<{ version: number; strokes: unknown[]; updatedAtMs: number }>>();
    const sealsByNode = new Map<string, { status: string; boundVersion: number | null }>();
    let submitCalls = 0;

    const buildScratchItems = (forTeacher: boolean) => {
      const nodes = [NODE_Q1, NODE_Q2];
      return nodes.map((nid) => {
        const list = versionsByNode.get(nid) ?? [];
        const latest = list.at(-1) ?? null;
        const seal = sealsByNode.get(nid) ?? null;
        const boundRec =
          seal?.status === 'sealed' && seal.boundVersion !== null
            ? list.find((v) => v.version === seal.boundVersion) ?? null
            : null;
        return {
          nodeId: nid,
          ...(forTeacher
            ? {}
            : {
                latestVersion: latest?.version ?? 0,
                latestStrokes: latest?.strokes ?? [],
                updatedAtMs: latest?.updatedAtMs ?? 0,
              }),
          seal: seal
            ? {
                status: seal.status === 'sealed' && !boundRec ? 'missing' : seal.status,
                boundVersion: seal.boundVersion,
                sealedStrokes: boundRec?.strokes ?? [],
                sealedAtMs: 1700000500000,
              }
            : null,
        };
      });
    };

    const createClient = (forTeacher = false) =>
      new OwnClassKernelClient({
        baseUrl: 'http://kernel.test',
        fetchImpl: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input.toString());
          const method = init?.method ?? 'GET';
          if (method === 'GET' && url.pathname === `/api/v3/drafts/${RUN_ID}`) {
            return jsonResponse({ ok: true, value: { drafts: [] } });
          }
          if (/^\/api\/v3\/drafts\//.test(url.pathname) && method === 'POST') {
            return jsonResponse({ ok: true, value: { status: 'saved', newRevision: 1, replayed: false } });
          }
          if (/^\/api\/v3\/annotations\//.test(url.pathname)) {
            return jsonResponse({ ok: true, value: { revision: 0, draft: null } });
          }
          if (method === 'GET' && url.pathname === `/api/v3/scratchpads/${RUN_ID}`) {
            return jsonResponse({ ok: true, value: { items: buildScratchItems(forTeacher) } });
          }
          if (method === 'POST' && url.pathname === `/api/v3/scratchpads/${RUN_ID}/seal`) {
            const body = JSON.parse(String(init?.body ?? '{}')) as { nodeIds?: string[] };
            for (const nid of body.nodeIds ?? [NODE_Q1, NODE_Q2]) {
              const latest = (versionsByNode.get(nid) ?? []).at(-1);
              if (latest && latest.strokes.length > 0) {
                sealsByNode.set(nid, { status: 'sealed', boundVersion: latest.version });
              } else {
                sealsByNode.set(nid, { status: 'none', boundVersion: null });
              }
            }
            return jsonResponse({ ok: true, value: { sealedCount: (body.nodeIds ?? []).length } });
          }
          const saveScratchMatch = /^\/api\/v3\/scratchpads\/([^/]+)\/([^/]+)$/.exec(url.pathname);
          if (method === 'POST' && saveScratchMatch) {
            if (!online) {
              return jsonResponse(
                { ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'Offline', retryable: true } },
                503
              );
            }
            const nid = saveScratchMatch[2]!;
            const body = JSON.parse(String(init?.body ?? '{}')) as { strokes: unknown[] };
            const prev = versionsByNode.get(nid) ?? [];
            const nextVer = prev.length + 1;
            const rec = { version: nextVer, strokes: body.strokes ?? [], updatedAtMs: Date.now() };
            versionsByNode.set(nid, [...prev, rec]);
            return jsonResponse({
              ok: true,
              value: { status: 'saved', version: nextVer, strokeCount: rec.strokes.length, replayed: false, updatedAtMs: rec.updatedAtMs },
            });
          }
          if (method === 'POST' && url.pathname === `/api/kernel/runs/${RUN_ID}/commands`) {
            submitCalls += 1;
            return jsonResponse({
              ok: true,
              value: { accepted: true, replayed: false, view: makeChoiceView(true) },
            });
          }
          return jsonResponse({ ok: true, value: {} });
        },
      });

    // Mount offline: open scratchpad on Q1 BEFORE selecting any choice option!
    const m1 = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID}
          namespaceId={NS_ID}
          principalId={STU_ID}
          spec={CHOICE_SPEC}
          publicItems={CHOICE_ITEMS}
          client={createClient(false)}
          offlineDraftStore={offlineStore}
          isOnline={() => online}
          draftSyncDebounceMs={10}
          initialView={makeChoiceView(false)}
        />
      </MemoryRouter>
    );

    const q1Card = m1.container.querySelector(`[data-question-id="${NODE_Q1}"]`)!;
    const q2Card = m1.container.querySelector(`[data-question-id="${NODE_Q2}"]`)!;
    const q1ScratchBtn = Array.from(q1Card.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('演算纸')
    )!;
    expect(q1ScratchBtn).toBeTruthy();
    fireEvent.click(q1ScratchBtn);

    const scratchPanel1 = await waitFor(() =>
      q1Card.querySelector(`[data-testid="scratchpad-panel-${NODE_Q1}"]`)!
    );
    const scratchCanvas1 = scratchPanel1.querySelector('canvas')!;
    scratchCanvas1.setPointerCapture = vi.fn();
    vi.spyOn(scratchCanvas1, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 320, width: 1000, height: 320, toJSON: () => ({}),
    });

    fireEvent.pointerDown(scratchCanvas1, { pointerId: 21, pointerType: 'pen', clientX: 100, clientY: 80, pressure: 0.5, buttons: 1 });
    fireEvent.pointerMove(scratchCanvas1, { pointerId: 21, pointerType: 'pen', clientX: 300, clientY: 160, pressure: 0.7, buttons: 1 });
    fireEvent.pointerUp(scratchCanvas1, { pointerId: 21, pointerType: 'pen', clientX: 300, clientY: 160, pressure: 0.7 });

    // Truthful receipt while offline: local saved, NOT cloud confirmed!
    await waitFor(() => {
      expect(scratchPanel1.textContent).toContain('本机已存');
      expect(scratchPanel1.textContent).not.toContain('云端已确认');
    });

    // Formal choice radio remains completely unselected and deliveries === 0; Q2 scratchpad stays empty
    const q1Radios = q1Card.querySelectorAll<HTMLInputElement>('input[type="radio"]');
    expect(Array.from(q1Radios).every((r) => !r.checked)).toBe(true);
    expect(submitCalls).toBe(0);

    const q2ScratchBtn = Array.from(q2Card.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('演算纸')
    )!;
    fireEvent.click(q2ScratchBtn);
    const scratchCanvas2 = q2Card.querySelector(`[data-testid="scratchpad-panel-${NODE_Q2}"] canvas`)!;
    expect(scratchCanvas2.getAttribute('data-stroke-count')).toBe('0');

    // Reconnect online + remount: catches up to cloud v1 with truthful "云端已确认 v1"!
    m1.unmount();
    online = true;

    const m2 = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID}
          namespaceId={NS_ID}
          principalId={STU_ID}
          spec={CHOICE_SPEC}
          publicItems={CHOICE_ITEMS}
          client={createClient(false)}
          offlineDraftStore={offlineStore}
          isOnline={() => online}
          draftSyncDebounceMs={10}
          initialView={makeChoiceView(false)}
        />
      </MemoryRouter>
    );

    const q1Card2 = m2.container.querySelector(`[data-question-id="${NODE_Q1}"]`)!;
    fireEvent.click(
      Array.from(q1Card2.querySelectorAll('button')).find((b) => b.textContent?.includes('演算纸'))!
    );
    await waitFor(() => {
      const p = q1Card2.querySelector(`[data-testid="scratchpad-panel-${NODE_Q1}"]`)!;
      expect(p.querySelector('canvas')!.getAttribute('data-stroke-count')).toBe('1');
      expect(p.textContent).toContain('云端已确认 v1');
    });

    // Select option B and submit Q1 -> seals v1!
    fireEvent.click(q1Card2.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]!);
    fireEvent.click(
      Array.from(q1Card2.querySelectorAll('button')).find((b) => b.textContent === '提交本题')!
    );
    await waitFor(() => {
      expect(submitCalls).toBe(1);
      expect(sealsByNode.get(NODE_Q1)).toEqual({ status: 'sealed', boundVersion: 1 });
    });
    m2.unmount();

    // Suppose a later unsubmitted draft v2 (with 2 strokes) exists in versionsByNode ->
    // Student readOnly result view AND Teacher grading view MUST still display sealed v1 (1 stroke), NOT v2!
    versionsByNode.set(NODE_Q1, [
      ...(versionsByNode.get(NODE_Q1) ?? []),
      {
        version: 2,
        strokes: [
          ...(versionsByNode.get(NODE_Q1)?.[0]?.strokes ?? []),
          {
            strokeId: 'late_v2_stk',
            tool: 'pen',
            color: '#1C1B1A',
            width: 2.5,
            points: [
              { x: 500, y: 50, pressure: 0.5, timestampMs: 99 },
              { x: 700, y: 200, pressure: 0.6, timestampMs: 100 },
            ],
          },
        ],
        updatedAtMs: Date.now() + 5000,
      },
    ]);

    const resultMount = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={RUN_ID}
          namespaceId={NS_ID}
          principalId={STU_ID}
          spec={CHOICE_SPEC}
          publicItems={CHOICE_ITEMS}
          client={createClient(false)}
          offlineDraftStore={offlineStore}
          readOnly={true}
          initialView={makeChoiceView(true)}
        />
      </MemoryRouter>
    );

    const sealedStudentCard = await resultMount.findByTestId(`sealed-scratchpad-${NODE_Q1}`);
    expect(sealedStudentCard.textContent).toContain('v1');
    expect(sealedStudentCard.querySelector('canvas')!.getAttribute('data-stroke-count')).toBe('1');
    resultMount.unmount();

    const teacherMount = render(
      <MemoryRouter>
        <KernelTeacherGradingWorkspace
          runId={RUN_ID}
          spec={CHOICE_SPEC}
          publicItems={CHOICE_ITEMS}
          client={createClient(true)}
          initialView={makeChoiceView(true)}
        />
      </MemoryRouter>
    );

    const sealedTeacherCard = await teacherMount.findByTestId(`teacher-sealed-scratchpad-${NODE_Q1}`);
    expect(sealedTeacherCard.textContent).toContain('v1');
    expect(sealedTeacherCard.querySelector('canvas')!.getAttribute('data-stroke-count')).toBe('1');
    teacherMount.unmount();
  });
});
