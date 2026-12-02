import { render, screen, waitFor } from '@testing-library/react';
import type { NamespaceId, NodeId, PrincipalId, ProjectedNodeView, ProjectedView, RunId, SlotId } from '@learning-kernel/core';
import { OwnClassKernelClient, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { InMemoryAnswerDraftOfflineStore } from './indexeddb-offline-adapter';
import { KernelAttemptWorkspace } from './KernelAttemptWorkspace';
import { createOwnClassBlockRegistry } from './ownclass-registries';
import { createReactBlockRegistry } from './react-registries';

describe('PR #208 BlockRendererRegistry Shared Material & Nested renderBlock Expansion', () => {
  it('numbers inline {{slot-N}} markers in ownclass.material and expands nested blocks via host-injected renderBlock with cycle guard', () => {
    const registry = createReactBlockRegistry();

    const groupTree = registry.render({
      item: {
        itemId: 'grp-1' as never,
        kind: 'ownclass.group',
        publicPayload: {
          id: 'grp-1',
          label: '1–5',
          title: '根据下列材料回答问题',
          introMd: '请仔细阅读并对照空位编号。',
          children: [
            {
              itemId: 'mat-1' as never,
              kind: 'ownclass.material',
              publicPayload: {
                id: 'mat-1',
                title: 'Sleep Architecture',
                contentMd: 'First gap {{slot-1}} and second gap {{slot-2}}.',
                slots: [
                  { id: 'slot-1', slotKind: 'match', order: 0 },
                  { id: 'slot-2', slotKind: 'match', order: 1 },
                ],
              },
            },
          ],
        },
      },
      mode: 'interactive',
    });

    render(<div>{groupTree}</div>);

    expect(screen.getByText('1–5')).toBeInTheDocument();
    expect(screen.getByText('根据下列材料回答问题')).toBeInTheDocument();
    expect(screen.getByText('Sleep Architecture')).toBeInTheDocument();
    expect(screen.getByText('（1）')).toBeInTheDocument();
    expect(screen.getByText('（2）')).toBeInTheDocument();
    expect(screen.queryByText(/\{\{slot-1\}\}/)).not.toBeInTheDocument();

    const abstractReg = createOwnClassBlockRegistry();
    const abstractNode = abstractReg.render({
      item: {
        itemId: 'grp-abs' as never,
        kind: 'ownclass.group',
        publicPayload: {
          id: 'grp-abs',
          children: [
            {
              itemId: 'mat-abs' as never,
              kind: 'ownclass.material',
              publicPayload: { id: 'mat-abs', contentMd: 'Nested' },
            },
          ],
        },
      },
      mode: 'readonly',
    });
    expect(abstractNode.children?.length).toBe(1);
    expect(abstractNode.children?.[0]?.component).toBe('MaterialBlock');
  });

  it('renders shared group material split-pane for group child questions while leaving standalone questions uncoupled', async () => {
    const runId = 'run_grp_ui_1' as RunId;
    const ns = 'ns_grp' as NamespaceId;
    const stu = 'stu_1' as PrincipalId;
    const qSub1 = 'q-sub-1' as NodeId;
    const qSub2 = 'q-sub-2' as NodeId;
    const qSolo = 'q-solo' as NodeId;
    const matId = 'mat-shared' as never;
    const slotResp = 'response' as SlotId;

    const spec: PublicRunSpec = {
      specId: 'spec_grp_ui',
      version: '1.0.0',
      nodes: [
        {
          nodeId: qSub1,
          materialRefs: [{ itemId: matId, version: '1.0.0' as never }],
          slots: [{ slotId: slotResp, itemRef: { itemId: qSub1 as never, version: '1.0.0' as never }, acceptKinds: ['scalar'] }],
        },
        {
          nodeId: qSub2,
          materialRefs: [{ itemId: matId, version: '1.0.0' as never }],
          slots: [{ slotId: slotResp, itemRef: { itemId: qSub2 as never, version: '1.0.0' as never }, acceptKinds: ['scalar'] }],
        },
        {
          nodeId: qSolo,
          materialRefs: [],
          slots: [{ slotId: slotResp, itemRef: { itemId: qSolo as never, version: '1.0.0' as never }, acceptKinds: ['scalar'] }],
        },
      ],
    };

    const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>([
      [
        'mat-shared@1.0.0',
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: matId,
          version: '1.0.0' as never,
          kind: 'ownclass.material',
          visibility: 'public',
          publicPayload: {
            id: 'mat-shared',
            title: '2025 粮食统计资料',
            contentMd: '共享材料正文：总产量达到 3096 万吨。',
            anchors: [],
            slots: [],
            mediaPaths: [],
          },
          createdAt: '2026-12-02T00:00:00.000Z',
        },
      ],
      [
        `${qSub1}@1.0.0`,
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: qSub1 as never,
          version: '1.0.0' as never,
          kind: 'ownclass.question.choice',
          visibility: 'public',
          publicPayload: {
            id: 'q-sub-1',
            type: 'choice',
            difficulty: 2,
            knowledge: ['统计'],
            stemMd: '第一问：总产量是多少？',
            options: ['3096 万吨', '2000 万吨'],
            hintCount: 0,
          },
          createdAt: '2026-12-02T00:00:00.000Z',
        },
      ],
      [
        `${qSub2}@1.0.0`,
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: qSub2 as never,
          version: '1.0.0' as never,
          kind: 'ownclass.question.response',
          visibility: 'public',
          publicPayload: {
            id: 'q-sub-2',
            type: 'response',
            difficulty: 3,
            knowledge: ['分析'],
            stemMd: '第二问：简述增产原因。',
            hintCount: 0,
          },
          createdAt: '2026-12-02T00:00:00.000Z',
        },
      ],
      [
        `${qSolo}@1.0.0`,
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: qSolo as never,
          version: '1.0.0' as never,
          kind: 'ownclass.question.choice',
          visibility: 'public',
          publicPayload: {
            id: 'q-solo',
            type: 'choice',
            difficulty: 1,
            knowledge: ['独立'],
            stemMd: '第三题独立无材料题',
            options: ['A项', 'B项'],
            hintCount: 0,
          },
          createdAt: '2026-12-02T00:00:00.000Z',
        },
      ],
    ]);

    const mkNode = (id: NodeId): ProjectedNodeView => ({
      nodeId: id,
      active: true,
      unlocked: true,
      completed: false,
      hasPendingEval: false,
      attemptCount: 0,
      canStartNewAttempt: true,
      allowedCommands: ['submit_delivery'],
      attempts: [],
    });

    const initialView: ProjectedView = {
      runId,
      policyRevision: 1,
      deadlineRevision: 1,
      runCompleted: false,
      deadlinePassed: false,
      nodes: {
        [qSub1]: mkNode(qSub1),
        [qSub2]: mkNode(qSub2),
        [qSolo]: mkNode(qSolo),
      },
    };

    const client = new OwnClassKernelClient({
      baseUrl: 'http://kernel.test',
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: true, value: { drafts: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });

    render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={runId}
          namespaceId={ns}
          principalId={stu}
          spec={spec}
          publicItems={publicItems}
          client={client}
          offlineDraftStore={new InMemoryAnswerDraftOfflineStore()}
          initialView={initialView}
        />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByLabelText('第 1–2 题共用材料')).toBeInTheDocument();
    });
    expect(screen.getByText('共享材料正文：总产量达到 3096 万吨。')).toBeInTheDocument();
    expect(screen.getByText('第一问：总产量是多少？')).toBeInTheDocument();
    expect(screen.getByText('第二问：简述增产原因。')).toBeInTheDocument();
    expect(screen.getByText('第三题独立无材料题')).toBeInTheDocument();
  });
});
