// @vitest-environment jsdom
import type {
  DeliveryId,
  ItemId,
  NodeId,
  ProjectedNodeView,
  ProjectedView,
  RunId,
  SlotId,
} from '@learning-kernel/core';
import { OwnClassKernelClient, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { KernelTeacherGradingWorkspace } from '../KernelTeacherGradingWorkspace';

afterEach(() => {
  cleanup();
});

type PublicItem = RunBootstrapData['publicItems'][number];
type SemVerBrand = PublicItem['version'];

function makePublicItem(
  itemId: string,
  kind: string,
  publicPayload: PublicItem['publicPayload'],
): PublicItem {
  return {
    itemId: itemId as ItemId,
    version: '1.0.0' as SemVerBrand,
    kind,
    visibility: 'public',
    createdAt: '2026-12-10T14:00:00.000Z',
    schemaVersion: 1,
    namespaceId: 'ns_test' as PublicItem['namespaceId'],
    publicPayload,
  };
}

function makeDelivery(
  factId: string,
  slotId: string,
  payload: { readonly kind: 'explicit_blank' } | { readonly kind: 'scalar'; readonly value: string },
) {
  return {
    factId: factId as DeliveryId,
    submittedAt: '2026-12-10T14:49:01.000Z',
    entries: [{ slotId: slotId as SlotId, payload }],
  };
}

function makeNodeView(
  nodeId: string,
  deliveries: ReturnType<typeof makeDelivery>[],
  outcome?: 'correct' | 'incorrect' | 'partial',
  score?: number,
  extraFeedback?: Record<string, unknown>,
): ProjectedNodeView {
  return {
    nodeId: nodeId as NodeId,
    visibility: 'active',
    allowedCommands: outcome ? [] : ['record_verdict'],
    hasPendingEval: false,
    attempts: deliveries.length > 0 ? [{ attemptNo: 1, deliveries }] : [],
    ...(outcome
      ? {
          feedback: {
            verdictFields: {
              outcome,
              ...(typeof score === 'number' ? { score } : {}),
            },
            ...(extraFeedback ?? {}),
          },
        }
      : {}),
  } as unknown as ProjectedNodeView;
}

describe('KernelTeacherGradingWorkspace & KernelTeacherQuestionCard: explicit_blank UI closure (T-1/T-2/T-3)', () => {
  const fillItem = makePublicItem('item_fill', 'ownclass.question.fill', {
    id: 'q_fill',
    type: 'fill',
    stemMd: '若 $|a|=5$，则 $a=$ ____。',
  });
  const choiceItem = makePublicItem('item_choice', 'ownclass.question.choice', {
    id: 'q_choice',
    type: 'choice',
    stemMd: '请选择正确答案',
    options: ['A 项', 'B 项'],
  });

  const spec: PublicRunSpec = {
    specId: 'spec_blank_t' as PublicRunSpec['specId'],
    version: '1.0.0' as PublicRunSpec['version'],
    nodes: [
      {
        nodeId: 'n_fill' as NodeId,
        materialRefs: [],
        slots: [{ slotId: 'response' as SlotId, acceptKinds: ['scalar', 'explicit_blank'], itemRef: { itemId: 'item_fill' as ItemId, version: '1.0.0' as SemVerBrand } }],
      },
      {
        nodeId: 'n_choice' as NodeId,
        materialRefs: [],
        slots: [{ slotId: 'response' as SlotId, acceptKinds: ['scalar', 'explicit_blank'], itemRef: { itemId: 'item_choice' as ItemId, version: '1.0.0' as SemVerBrand } }],
      },
    ],
  };

  const publicItems = new Map<string, PublicItem>([
    ['item_fill@1.0.0', fillItem],
    ['item_choice@1.0.0', choiceItem],
  ]);

  it('T-1/T-2/T-3: submitted blank paper never leaks explicit_blank JSON, never shows in-progress banner, and shows neutral 未作答 · 0 分 badge', () => {
    const view: ProjectedView = {
      runId: 'run_blank_3075' as RunId,
      runCompleted: true,
      deadlinePassed: false,
      policyRevision: 1,
      deadlineRevision: 0,
      nodes: {
        n_fill: makeNodeView('n_fill', [makeDelivery('d_fill', 'response', { kind: 'explicit_blank' })], 'incorrect', 0),
        n_choice: makeNodeView('n_choice', [makeDelivery('d_choice', 'response', { kind: 'explicit_blank' })], 'incorrect', 0),
      } as unknown as NonNullable<ProjectedView['nodes']>,
    };

    const client = new OwnClassKernelClient({ baseUrl: '' });
    render(
      <MemoryRouter>
        <KernelTeacherGradingWorkspace
          runId={'run_blank_3075' as RunId}
          spec={spec}
          publicItems={publicItems}
          client={client}
          initialView={view}
        />
      </MemoryRouter>,
    );

    expect(document.body.textContent).not.toContain('explicit_blank');
    expect(screen.getAllByText('未作答（交卷时留空）')).toHaveLength(2);
    expect(screen.queryByText('进行中：学生尚未提交作答')).toBeNull();
    expect(screen.getByText('已交卷：全卷未作答')).toBeTruthy();
    expect(screen.queryByText(/已判错\s*·\s*0\s*分/)).toBeNull();
    expect(
      screen.getAllByText(
        (_, el) => el?.tagName === 'SPAN' && /^未作答\s*·\s*0\s*分$/.test(el.textContent?.trim() ?? ''),
      ),
    ).toHaveLength(2);
  });

  it('preserves in-progress banner and neutral 未提交 badge when attempt is truly unsubmitted with zero deliveries', () => {
    const view: ProjectedView = {
      runId: 'run_in_progress' as RunId,
      runCompleted: false,
      deadlinePassed: false,
      policyRevision: 1,
      deadlineRevision: 0,
      nodes: {
        n_fill: makeNodeView('n_fill', []),
        n_choice: makeNodeView('n_choice', []),
      } as unknown as NonNullable<ProjectedView['nodes']>,
    };

    const client = new OwnClassKernelClient({ baseUrl: '' });
    render(
      <MemoryRouter>
        <KernelTeacherGradingWorkspace
          runId={'run_in_progress' as RunId}
          spec={spec}
          publicItems={publicItems}
          client={client}
          initialView={view}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText('进行中：学生尚未提交作答')).toBeTruthy();
    expect(screen.getAllByText('未提交')).toHaveLength(2);
    expect(screen.getByText('学生尚未提交本题作答')).toBeTruthy();
  });

  it('multi-slot partial answer (slot_0 scalar + slot_1 explicit_blank) is classified as answered with 部分得分 badge', () => {
    const multiSpec: PublicRunSpec = {
      specId: 'spec_multi' as PublicRunSpec['specId'],
      version: '1.0.0' as PublicRunSpec['version'],
      nodes: [
        {
          nodeId: 'n_multi' as NodeId,
          materialRefs: [],
          slots: [
            { slotId: 'slot_0' as SlotId, acceptKinds: ['scalar', 'explicit_blank'], itemRef: { itemId: 'item_fill' as ItemId, version: '1.0.0' as SemVerBrand } },
            { slotId: 'slot_1' as SlotId, acceptKinds: ['scalar', 'explicit_blank'], itemRef: { itemId: 'item_fill' as ItemId, version: '1.0.0' as SemVerBrand } },
          ],
        },
      ],
    };
    const multiView: ProjectedView = {
      runId: 'run_multi' as RunId,
      runCompleted: true,
      deadlinePassed: false,
      policyRevision: 1,
      deadlineRevision: 0,
      nodes: {
        n_multi: makeNodeView(
          'n_multi',
          [
            makeDelivery('d1', 'slot_0', { kind: 'scalar', value: '5' }),
            makeDelivery('d2', 'slot_1', { kind: 'explicit_blank' }),
          ],
          'partial',
          0.5,
        ),
      } as unknown as NonNullable<ProjectedView['nodes']>,
    };

    render(
      <MemoryRouter>
        <KernelTeacherGradingWorkspace
          runId={'run_multi' as RunId}
          spec={multiSpec}
          publicItems={publicItems}
          client={new OwnClassKernelClient({ baseUrl: '' })}
          initialView={multiView}
        />
      </MemoryRouter>,
    );

    expect(screen.queryByText('已交卷：全卷未作答')).toBeNull();
    expect(
      screen.getByText(
        (_, el) => el?.tagName === 'SPAN' && /^部分得分\s*·\s*0\.5\s*分$/.test(el.textContent?.trim() ?? ''),
      ),
    ).toBeTruthy();
  });

  it('amending scalar delivery to explicit_blank aligns badge and body on neutral 未作答 · 0 分 even with prior resolved unitVerdict', () => {
    const singleSpec: PublicRunSpec = {
      specId: 'spec_amend' as PublicRunSpec['specId'],
      version: '1.0.0' as PublicRunSpec['version'],
      nodes: [spec.nodes[0]!],
    };
    const amendView: ProjectedView = {
      runId: 'run_amend' as RunId,
      runCompleted: true,
      deadlinePassed: false,
      policyRevision: 1,
      deadlineRevision: 0,
      nodes: {
        n_fill: makeNodeView(
          'n_fill',
          [
            makeDelivery('d1', 'response', { kind: 'scalar', value: 'wrong' }),
            makeDelivery('d2', 'response', { kind: 'explicit_blank' }),
          ],
          'incorrect',
          0,
          {
            unitVerdicts: [
              {
                status: 'resolved',
                winningLane: 'auto',
                outcome: 'incorrect',
                target: { scope: 'slot', deliveryId: 'd1', slotId: 'response', unitId: 'auto_response' },
              },
            ],
          },
        ),
      } as unknown as NonNullable<ProjectedView['nodes']>,
    };

    render(
      <MemoryRouter>
        <KernelTeacherGradingWorkspace
          runId={'run_amend' as RunId}
          spec={singleSpec}
          publicItems={publicItems}
          client={new OwnClassKernelClient({ baseUrl: '' })}
          initialView={amendView}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText('未作答（交卷时留空）')).toBeTruthy();
    expect(screen.queryByText(/已判错\s*·\s*0\s*分/)).toBeNull();
    expect(
      screen.getByText(
        (_, el) => el?.tagName === 'SPAN' && /^未作答\s*·\s*0\s*分$/.test(el.textContent?.trim() ?? ''),
      ),
    ).toBeTruthy();
  });
});
