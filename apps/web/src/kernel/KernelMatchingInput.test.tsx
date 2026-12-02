import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { NamespaceId, NodeId, PrincipalId, ProjectedNodeView, ProjectedView, RunId, SlotId } from '@learning-kernel/core';
import {
  decodeMatchingAnswerScalar,
  encodeMatchingAnswerScalar,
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

describe('PR #217 SlotInputRegistry Matching Input & Bijective Codec Roundtrip', () => {
  it('satisfies bijective round-trip isomorphism across empty, partial, and unordered matching assignments', () => {
    expect(encodeMatchingAnswerScalar({})).toBe('');
    expect(decodeMatchingAnswerScalar('')).toEqual({});

    const unordered = { 'slot-4': 'opt-2', 'slot-1': 'opt-7', 'slot-2': 'opt-3' };
    const encoded = encodeMatchingAnswerScalar(unordered);
    expect(encoded).toBe('{"kind":"matching","pairs":{"slot-1":"opt-7","slot-2":"opt-3","slot-4":"opt-2"}}');
    expect(decodeMatchingAnswerScalar(encoded)).toEqual({
      'slot-1': 'opt-7',
      'slot-2': 'opt-3',
      'slot-4': 'opt-2',
    });
    expect(encodeMatchingAnswerScalar(decodeMatchingAnswerScalar(encoded))).toBe(encoded);
  });

  it('renders 7 candidate bodies and 5 accessible slot controls, enforces allowRepeat=false mutual exclusion, and restores partial pairings across reload', async () => {
    const runId = 'run_qx1_1' as RunId;
    const ns = 'ns_qx' as NamespaceId;
    const stu = 'stu_qx' as PrincipalId;
    const qxId = 'qx-1' as NodeId;
    const matId = 'mat-1' as never;
    const slotResp = 'response' as SlotId;

    const spec: PublicRunSpec = {
      specId: 'spec_valid04',
      version: '1.0.0',
      nodes: [
        {
          nodeId: qxId,
          materialRefs: [{ itemId: matId, version: '1.0.0' as never }],
          slots: [{ slotId: slotResp, itemRef: { itemId: qxId as never, version: '1.0.0' as never }, acceptKinds: ['scalar'] }],
        },
      ],
    };

    const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>([
      [
        'mat-1@1.0.0',
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: matId,
          version: '1.0.0' as never,
          kind: 'ownclass.material',
          visibility: 'public',
          publicPayload: {
            id: 'mat-1',
            title: 'Why We Sleep — Excerpt',
            contentMd: 'Gap 1 {{slot-1}} Gap 2 {{slot-2}} Gap 3 {{slot-3}} Gap 4 {{slot-4}} Gap 5 {{slot-5}}.',
            slots: [
              { id: 'slot-1', slotKind: 'match', order: 0 },
              { id: 'slot-2', slotKind: 'match', order: 1 },
              { id: 'slot-3', slotKind: 'match', order: 2 },
              { id: 'slot-4', slotKind: 'match', order: 3 },
              { id: 'slot-5', slotKind: 'match', order: 4 },
            ],
            anchors: [],
            mediaPaths: [],
          },
          createdAt: '2026-12-02T00:00:00.000Z',
        },
      ],
      [
        'qx-1@1.0.0',
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: qxId as never,
          version: '1.0.0' as never,
          kind: 'ownclass.question.matching',
          visibility: 'public',
          publicPayload: {
            id: 'qx-1',
            type: 'matching',
            difficulty: 4,
            knowledge: ['七选五'],
            stemMd: '从下方 7 个选项中为文中 5 个空白处选择最合适的内容。',
            hintCount: 0,
            matchingSlots: [
              { id: 'slot-1', ordinal: 1 },
              { id: 'slot-2', ordinal: 2 },
              { id: 'slot-3', ordinal: 3 },
              { id: 'slot-4', ordinal: 4 },
              { id: 'slot-5', ordinal: 5 },
            ],
            matchingOptions: {
              allowRepeat: false,
              options: [
                { id: 'opt-1', text: "During deep sleep, the brain's glymphatic system flushes waste proteins." },
                { id: 'opt-2', text: 'A ten-minute nap after lunch improves afternoon alertness.' },
                { id: 'opt-3', text: 'Pride in sleeplessness is pride in degraded performance.' },
                { id: 'opt-4', text: 'Waking at the same time daily rebuilds the rhythm faster.' },
                { id: 'opt-5', text: 'Historians note that the eight-hour norm is an artefact.' },
                { id: 'opt-6', text: 'Respecting that tool means giving it a job description.' },
                { id: 'opt-7', text: 'A morning espresso has largely left the bloodstream.' },
              ],
            },
          },
          createdAt: '2026-12-02T00:00:00.000Z',
        },
      ],
    ]);

    const nodeView: ProjectedNodeView = {
      nodeId: qxId,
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
      nodes: { [qxId]: nodeView },
    };

    const serverDrafts = new Map<string, { revision: number; draft: string }>();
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
    const candidatePool = screen.getByRole('region', { name: '配对候选项池' });
    expect(within(candidatePool).getByText(/During deep sleep/)).toBeInTheDocument();
    expect(within(candidatePool).getByText(/A morning espresso/)).toBeInTheDocument();

    const slot1Select = screen.getByLabelText('第 1 空配对选择') as HTMLSelectElement;
    const slot2Select = screen.getByLabelText('第 2 空配对选择') as HTMLSelectElement;
    const slot4Select = screen.getByLabelText('第 4 空配对选择') as HTMLSelectElement;

    fireEvent.change(slot1Select, { target: { value: 'opt-1' } });
    fireEvent.change(slot4Select, { target: { value: 'opt-4' } });

    const opt1InSlot2 = Array.from(slot2Select.options).find((o) => o.value === 'opt-1');
    expect(opt1InSlot2?.disabled).toBe(true);

    await waitFor(() => {
      expect(screen.getByText(/草稿已同步 · v/)).toBeInTheDocument();
    });
    expect(decodeMatchingAnswerScalar(serverDrafts.get('qx-1:response')?.draft ?? '')).toEqual({
      'slot-1': 'opt-1',
      'slot-4': 'opt-4',
    });

    first.unmount();

    const publicItemsRenamed = new Map(publicItems);
    publicItemsRenamed.set('qx-1@1.0.0', {
      ...publicItems.get('qx-1@1.0.0')!,
      publicPayload: {
        ...(publicItems.get('qx-1@1.0.0')!.publicPayload as Record<string, unknown>),
        matchingOptions: {
          allowRepeat: false,
          options: [
            { id: 'opt-1', text: 'MODIFIED DISPLAY TEXT FOR OPT-1 WITHOUT CHANGING ID' },
            { id: 'opt-2', text: 'Option 2' },
            { id: 'opt-3', text: 'Option 3' },
            { id: 'opt-4', text: 'MODIFIED DISPLAY TEXT FOR OPT-4' },
            { id: 'opt-5', text: 'Option 5' },
            { id: 'opt-6', text: 'Option 6' },
            { id: 'opt-7', text: 'Option 7' },
          ],
        },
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

    await waitFor(() => {
      expect((screen.getByLabelText('第 1 空配对选择') as HTMLSelectElement).value).toBe('opt-1');
    });
    expect((screen.getByLabelText('第 4 空配对选择') as HTMLSelectElement).value).toBe('opt-4');
    expect((screen.getByLabelText('第 2 空配对选择') as HTMLSelectElement).value).toBe('');

    fireEvent.click(screen.getByLabelText('清空第 1 空'));
    expect((screen.getByLabelText('第 1 空配对选择') as HTMLSelectElement).value).toBe('');
    const opt1InSlot2AfterClear = Array.from(
      (screen.getByLabelText('第 2 空配对选择') as HTMLSelectElement).options
    ).find((o) => o.value === 'opt-1');
    expect(opt1InSlot2AfterClear?.disabled).toBe(false);
  });
});
