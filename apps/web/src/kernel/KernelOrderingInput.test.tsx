import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  KernelCommand,
  NamespaceId,
  NodeId,
  PrincipalId,
  ProjectedNodeView,
  ProjectedView,
  RunId,
  SlotId,
} from '@learning-kernel/core';
import {
  decodeOrderingAnswerScalar,
  encodeOrderingAnswerScalar,
  OwnClassKernelClient,
  type PublicRunSpec,
  type RunBootstrapData,
} from '@ownclass/web-sdk';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { InMemoryAnswerDraftOfflineStore } from './indexeddb-offline-adapter';
import { KernelAttemptWorkspace } from './KernelAttemptWorkspace';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('PR #218 SlotInputRegistry Ordering Input, Fixed-Position Invariant & Keyboard/Pointer Operability', () => {
  it('satisfies bijective round-trip isomorphism across empty, partial, and full ordering sequences', () => {
    expect(encodeOrderingAnswerScalar([])).toBe('');
    expect(decodeOrderingAnswerScalar('')).toEqual([]);

    const seq = ['it-2', 'it-4', 'it-5'];
    const encoded = encodeOrderingAnswerScalar(seq);
    expect(encoded).toBe('{"kind":"ordering","sequence":["it-2","it-4","it-5"]}');
    expect(decodeOrderingAnswerScalar(encoded)).toEqual(seq);
    expect(encodeOrderingAnswerScalar(decodeOrderingAnswerScalar(encoded))).toBe(encoded);
  });

  it('locks fixed item at position 1, never pre-selects or marks distractor, supports pointer/drag and pure keyboard reorder, and restores partial sequence by itemId across reload', async () => {
    const runId = 'run_px1_1' as RunId;
    const ns = 'ns_px' as NamespaceId;
    const stu = 'stu_px' as PrincipalId;
    const pxId = 'px-1' as NodeId;
    const slotResp = 'response' as SlotId;

    const spec: PublicRunSpec = {
      specId: 'spec_valid05',
      version: '1.0.0',
      nodes: [
        {
          nodeId: pxId,
          materialRefs: [],
          slots: [{ slotId: slotResp, itemRef: { itemId: pxId as never, version: '1.0.0' as never }, acceptKinds: ['scalar'] }],
        },
      ],
    };

    const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>([
      [
        'px-1@1.0.0',
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: pxId as never,
          version: '1.0.0' as never,
          kind: 'ownclass.question.ordering',
          visibility: 'public',
          publicPayload: {
            id: 'px-1',
            type: 'ordering',
            difficulty: 3,
            knowledge: ['语句排序'],
            stemMd: '将下列段落排成一段语意连贯的文字。其中有一段位置已固定（已标注），另有一段不属于本段文字，请勿选用。',
            hintCount: 0,
            sortableCount: 4,
            orderingItems: [
              { id: 'it-1', text: '也就是说，批评的锋芒最终要指向作品本身。', fixedPosition: null },
              { id: 'it-2', text: '如何对一部作品作出恰如其分的评价？', fixedPosition: 1 },
              { id: 'it-3', text: '因此，批评家首先需要的不是立场，而是耐心。', fixedPosition: null },
              { id: 'it-4', text: '古人说「不以人废言」，评价作品同样不能先存成见。', fixedPosition: null },
              { id: 'it-5', text: '然而现实中，不少批评在作品开卷之前就已写好。', fixedPosition: null },
              { id: 'it-6', text: '另外，豆浆与油条的搭配起源于南宋临安的早市。', fixedPosition: null },
            ],
          },
          createdAt: '2026-12-02T00:00:00.000Z',
        },
      ],
    ]);

    const nodeView: ProjectedNodeView = {
      nodeId: pxId,
      active: true,
      unlocked: true,
      completed: false,
      hasPendingEval: false,
      attemptCount: 0,
      canStartNewAttempt: true,
      allowedCommands: ['submit_delivery'],
      attempts: [],
    };
    const initialView: ProjectedView = {
      runId,
      policyRevision: 1,
      deadlineRevision: 1,
      runCompleted: false,
      deadlinePassed: false,
      nodes: { [pxId]: nodeView },
    };

    const serverDrafts = new Map<string, { revision: number; draft: string }>();
    const submittedCommands: KernelCommand[] = [];

    const createClient = () =>
      new OwnClassKernelClient({
        baseUrl: 'http://kernel.test',
        fetchImpl: async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input.toString());
          const method = init?.method ?? 'GET';
          if (method === 'GET' && url.pathname === `/api/v3/drafts/${runId}`) {
            const drafts = Array.from(serverDrafts.entries()).map(([k, v]) => {
              const [nodeId, slotId] = k.split(':');
              return { nodeId, slotId, revision: v.revision, draft: v.draft, updatedAtMs: 100 };
            });
            return jsonResponse({ ok: true, value: { drafts } });
          }
          const m = /^\/api\/v3\/drafts\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(url.pathname);
          if (method === 'POST' && m) {
            const body = JSON.parse(String(init?.body ?? '{}')) as { draft: string };
            const key = `${m[2]}:${m[3]}`;
            const nextRev = (serverDrafts.get(key)?.revision ?? 0) + 1;
            serverDrafts.set(key, { revision: nextRev, draft: body.draft });
            return jsonResponse({ ok: true, value: { status: 'saved', newRevision: nextRev, replayed: false } });
          }
          if (method === 'POST' && url.pathname === `/api/kernel/runs/${runId}/commands`) {
            const cmd = JSON.parse(String(init?.body ?? '{}')) as KernelCommand;
            submittedCommands.push(cmd);
            return jsonResponse({
              ok: true,
              value: {
                view: {
                  ...initialView,
                  nodes: {
                    [pxId]: {
                      ...nodeView,
                      attemptCount: 1,
                    },
                  },
                },
                receipt: { operationId: cmd.operationId, status: 'applied' },
              },
            });
          }
          return jsonResponse({ ok: false, error: { code: 'CAPABILITY_UNAVAILABLE', message: 'unhandled', retryable: false } }, 500);
        },
      });

    const first = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={runId}
          namespaceId={ns}
          principalId={stu}
          spec={spec}
          publicItems={publicItems}
          client={createClient()}
          offlineDraftStore={new InMemoryAnswerDraftOfflineStore()}
          draftSyncDebounceMs={0}
          initialView={initialView}
        />
      </MemoryRouter>
    );

    expect(screen.queryByLabelText('填写答案')).not.toBeInTheDocument();

    const targetBoard = screen.getByRole('region', { name: '目标排序序列' });
    const candidatePool = screen.getByRole('region', { name: '排序候选段落池' });

    expect(within(targetBoard).getByText(/如何对一部作品作出恰如其分的评价/)).toBeInTheDocument();
    expect(within(targetBoard).queryByLabelText('移出第 1 段')).not.toBeInTheDocument();
    expect(within(targetBoard).queryByLabelText('上移第 1 段')).not.toBeInTheDocument();

    expect(within(candidatePool).getByText(/豆浆与油条的搭配起源于南宋临安/)).toBeInTheDocument();
    expect(within(targetBoard).queryByText(/豆浆与油条的搭配起源于南宋临安/)).not.toBeInTheDocument();
    expect(screen.queryByText(/干扰/)).not.toBeInTheDocument();
    expect(serverDrafts.size).toBe(0);

    fireEvent.click(within(candidatePool).getByRole('button', { name: '加入排序：段落 D（it-4）' }));
    fireEvent.click(within(candidatePool).getByRole('button', { name: '加入排序：段落 E（it-5）' }));

    await waitFor(() => {
      expect(screen.getByText(/草稿已同步 · v/)).toBeInTheDocument();
    });
    expect(decodeOrderingAnswerScalar(serverDrafts.get('px-1:response')?.draft ?? '')).toEqual([
      'it-2',
      'it-4',
      'it-5',
    ]);

    first.unmount();

    const publicItemsRenamed = new Map(publicItems);
    publicItemsRenamed.set('px-1@1.0.0', {
      ...publicItems.get('px-1@1.0.0')!,
      publicPayload: {
        ...(publicItems.get('px-1@1.0.0')!.publicPayload as Record<string, unknown>),
        orderingItems: [
          { id: 'it-1', text: 'MODIFIED TEXT IT-1', fixedPosition: null },
          { id: 'it-2', text: '如何对一部作品作出恰如其分的评价？', fixedPosition: 1 },
          { id: 'it-3', text: 'MODIFIED TEXT IT-3', fixedPosition: null },
          { id: 'it-4', text: 'MODIFIED TEXT IT-4', fixedPosition: null },
          { id: 'it-5', text: 'MODIFIED TEXT IT-5', fixedPosition: null },
          { id: 'it-6', text: 'MODIFIED TEXT IT-6', fixedPosition: null },
        ],
      },
    });

    render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={runId}
          namespaceId={ns}
          principalId={stu}
          spec={spec}
          publicItems={publicItemsRenamed}
          client={createClient()}
          offlineDraftStore={new InMemoryAnswerDraftOfflineStore()}
          draftSyncDebounceMs={0}
          initialView={initialView}
        />
      </MemoryRouter>
    );

    const restoredBoard = await screen.findByRole('region', { name: '目标排序序列' });
    await waitFor(() => {
      expect(within(restoredBoard).getByText('MODIFIED TEXT IT-4')).toBeInTheDocument();
    });
    expect(within(restoredBoard).getByText('MODIFIED TEXT IT-5')).toBeInTheDocument();
    expect(within(restoredBoard).queryByText('MODIFIED TEXT IT-6')).not.toBeInTheDocument();

    const restoredPool = screen.getByRole('region', { name: '排序候选段落池' });
    fireEvent.click(within(restoredPool).getByRole('button', { name: '加入排序：段落 C（it-3）' }));
    fireEvent.click(within(restoredPool).getByRole('button', { name: '加入排序：段落 A（it-1）' }));

    const slot5Row = within(restoredBoard).getByTestId('ordering-slot-5');
    fireEvent.keyDown(slot5Row, { key: 'ArrowUp' });

    const slot2Row = within(restoredBoard).getByTestId('ordering-slot-2');
    fireEvent.keyDown(slot2Row, { key: 'ArrowUp' });

    await waitFor(() => {
      expect(decodeOrderingAnswerScalar(serverDrafts.get('px-1:response')?.draft ?? '')).toEqual([
        'it-2',
        'it-4',
        'it-5',
        'it-1',
        'it-3',
      ]);
    });

    const dataTransferPayload = new Map<string, string>();
    const mockDataTransfer = {
      effectAllowed: 'move',
      setData: (k: string, v: string) => dataTransferPayload.set(k, v),
      getData: (k: string) => dataTransferPayload.get(k) ?? '',
    };
    const poolIt6 = restoredPool.querySelector('[data-candidate-id="it-6"]')!;
    fireEvent.dragStart(poolIt6, { dataTransfer: mockDataTransfer });
    fireEvent.drop(within(restoredBoard).getByTestId('ordering-slot-5'), { dataTransfer: mockDataTransfer });
    expect(within(restoredBoard).getByText('MODIFIED TEXT IT-6')).toBeInTheDocument();

    const poolIt3 = restoredPool.querySelector('[data-candidate-id="it-3"]')!;
    fireEvent.dragStart(poolIt3, { dataTransfer: mockDataTransfer });
    fireEvent.drop(within(restoredBoard).getByTestId('ordering-slot-5'), { dataTransfer: mockDataTransfer });
    expect(within(restoredBoard).getByText('MODIFIED TEXT IT-3')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '提交本题' }));
    await waitFor(() => {
      expect(submittedCommands.length).toBe(1);
    });
    const submitCmd = submittedCommands[0];
    expect(submitCmd?.kind).toBe('submit_delivery');
    if (submitCmd?.kind === 'submit_delivery') {
      const payload = submitCmd.entries[0]?.payload;
      expect(payload?.kind).toBe('scalar');
      if (payload?.kind === 'scalar') {
        expect(decodeOrderingAnswerScalar(String(payload.value))).toEqual([
          'it-2',
          'it-4',
          'it-5',
          'it-1',
          'it-3',
        ]);
      }
    }
  });
});
