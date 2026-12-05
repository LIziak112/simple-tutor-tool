import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type {
  NamespaceId,
  NodeId,
  PrincipalId,
  ProjectedNodeView,
  ProjectedView,
  RunId,
  SlotId,
} from '@learning-kernel/core';
import { OwnClassKernelClient, type PublicRunSpec, type RunBootstrapData } from '@ownclass/web-sdk';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { KernelAttemptWorkspace } from './KernelAttemptWorkspace';

describe('KernelAttemptWorkspace kind: lesson prose flow, shared material preservation & Chinese hints', () => {
  it('renders before/after ownclass.lecture slices inline without inflating question pills, preserves shared material split, and handles progressive Chinese hints', async () => {
    const runId = 'run_lesson_ui_1' as RunId;
    const ns = 'ns_lesson' as NamespaceId;
    const stu = 'stu_lesson' as PrincipalId;
    const q1 = 'lq-1' as NodeId;
    const q2 = 'lq-2' as NodeId;
    const q3 = 'lq-3' as NodeId;
    const lecBefore = 'lec_before_lq1' as never;
    const lecAfter = 'lec_after_lq3' as never;
    const matShared = 'mat_lesson_1' as never;
    const slotResp = 'response' as SlotId;

    const spec: PublicRunSpec = {
      specId: 'course_lesson_ui',
      version: '1.0.0',
      nodes: [
        {
          nodeId: q1,
          materialRefs: [
            { itemId: lecBefore, version: '1.0.0' as never },
            { itemId: matShared, version: '1.0.0' as never },
          ],
          slots: [{ slotId: slotResp, itemRef: { itemId: q1 as never, version: '1.0.0' as never }, acceptKinds: ['scalar'] }],
        },
        {
          nodeId: q2,
          materialRefs: [{ itemId: matShared, version: '1.0.0' as never }],
          slots: [{ slotId: slotResp, itemRef: { itemId: q2 as never, version: '1.0.0' as never }, acceptKinds: ['scalar'] }],
        },
        {
          nodeId: q3,
          materialRefs: [{ itemId: lecAfter, version: '1.0.0' as never }],
          slots: [{ slotId: slotResp, itemRef: { itemId: q3 as never, version: '1.0.0' as never }, acceptKinds: ['scalar'] }],
        },
      ],
    };

    const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>([
      [
        'lec_before_lq1@1.0.0',
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: lecBefore,
          version: '1.0.0' as never,
          kind: 'ownclass.lecture',
          visibility: 'public',
          publicPayload: {
            markdown: '# 第1讲 衔接与逻辑契约\n\n导学正文：先读懂段落呼应信号。',
            position: 'before',
          },
          createdAt: '2026-12-05T00:00:00.000Z',
        },
      ],
      [
        'mat_lesson_1@1.0.0',
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: matShared,
          version: '1.0.0' as never,
          kind: 'ownclass.material',
          visibility: 'public',
          publicPayload: {
            id: 'lesson-mat-1',
            title: '衔接阅读材料',
            contentMd: '共享阅读段落内容：留出半隐藏信号。',
            anchors: [],
            slots: [],
            mediaPaths: [],
          },
          createdAt: '2026-12-05T00:00:00.000Z',
        },
      ],
      [
        'lec_after_lq3@1.0.0',
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: lecAfter,
          version: '1.0.0' as never,
          kind: 'ownclass.lecture',
          visibility: 'public',
          publicPayload: {
            markdown: '课后订正提示：回看材料版本再总结。',
            position: 'after',
          },
          createdAt: '2026-12-05T00:00:00.000Z',
        },
      ],
      [
        `${q1}@1.0.0`,
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: q1 as never,
          version: '1.0.0' as never,
          kind: 'ownclass.question.choice',
          visibility: 'public',
          publicPayload: {
            id: 'lq-1',
            type: 'choice',
            difficulty: 2,
            knowledge: ['衔接'],
            stemMd: '第1题题干：选择恰当的衔接词。',
            options: ['however', 'when'],
            hintCount: 2,
          },
          createdAt: '2026-12-05T00:00:00.000Z',
        },
      ],
      [
        `${q2}@1.0.0`,
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: q2 as never,
          version: '1.0.0' as never,
          kind: 'ownclass.question.choice',
          visibility: 'public',
          publicPayload: {
            id: 'lq-2',
            type: 'choice',
            difficulty: 2,
            knowledge: ['衔接'],
            stemMd: '第2题题干：判断呼应方向。',
            options: ['前呼', '后应'],
            hintCount: 0,
          },
          createdAt: '2026-12-05T00:00:00.000Z',
        },
      ],
      [
        `${q3}@1.0.0`,
        {
          schemaVersion: 1,
          namespaceId: ns,
          itemId: q3 as never,
          version: '1.0.0' as never,
          kind: 'ownclass.question.choice',
          visibility: 'public',
          publicPayload: {
            id: 'lq-3',
            type: 'choice',
            difficulty: 1,
            knowledge: ['总结'],
            stemMd: '第3题题干：独立总结单选题。',
            options: ['正确', '错误'],
            hintCount: 0,
          },
          createdAt: '2026-12-05T00:00:00.000Z',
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
      allowedCommands: ['submit_delivery', 'request_hint', 'record_verdict'],
      attempts: [],
    });

    let hintClicks = 0;
    const makeView = (runSeq: number, assets?: Record<string, unknown>): ProjectedView => ({
      runId,
      policyRevision: 1,
      deadlineRevision: 1,
      runCompleted: false,
      deadlinePassed: false,
      projectionVersion: {
        restoreIncarnation: 1,
        runSeq,
        policyRevision: 1,
        deadlineRevision: 1,
        authContextEpoch: 1,
      },
      nodes: {
        [q1]: {
          ...mkNode(q1),
          ...(assets ? { feedback: { assets } } : {}),
        },
        [q2]: mkNode(q2),
        [q3]: mkNode(q3),
      },
    });

    const client = new OwnClassKernelClient({
      baseUrl: 'http://kernel.test',
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith('/commands') && init?.method === 'POST') {
          hintClicks += 1;
          const nextAssets =
            hintClicks === 1
              ? { hint_1: '第一条思路：定位段首转折词。' }
              : { hint_1: '第一条思路：定位段首转折词。', hint_2: '第二条思路：比对主语指代。' };
          return new Response(
            JSON.stringify({
              ok: true,
              value: { accepted: true, view: makeView(hintClicks + 1, nextAssets) },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: true, data: { revision: 0, value: null } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const { container } = render(
      <MemoryRouter>
        <KernelAttemptWorkspace
          runId={runId}
          namespaceId={ns}
          principalId={stu}
          learnerOpaqueId={'opq_1' as never}
          originErasureSeq={0}
          spec={spec}
          publicItems={publicItems}
          client={client}
          initialView={makeView(1)}
        />
      </MemoryRouter>,
    );

    // 1. Both before and after lecture slices render in reading flow with data-lesson-md
    await waitFor(() => {
      expect(screen.getByText(/导学正文：先读懂段落呼应信号/)).toBeInTheDocument();
    });
    expect(screen.getByText(/课后订正提示：回看材料版本再总结/)).toBeInTheDocument();
    const lessonArticles = container.querySelectorAll('[data-lesson-md]');
    expect(lessonArticles.length).toBe(2);
    expect(lessonArticles[0]?.getAttribute('data-lesson-md')).toBe('before');
    expect(lessonArticles[1]?.getAttribute('data-lesson-md')).toBe('after');

    // 2. QuestionPillStrip still counts exactly 3 questions, and q1 + q2 stay grouped in ONE shared material split!
    expect(screen.getByText(/已提交 0 \/ 3 题/)).toBeInTheDocument();
    expect(screen.getByLabelText('第 1–2 题共用材料')).toBeInTheDocument();
    expect(screen.queryByLabelText('第 3 题阅读材料')).not.toBeInTheDocument();

    // 3. Only q1 (hintCount=2) shows "查看思路提示"; q2 and q3 (hintCount=0) do NOT show dead hint buttons!
    const hintButtonsInitial = screen.getAllByRole('button', { name: '查看思路提示' });
    expect(hintButtonsInitial).toHaveLength(1);

    // 4. First hint click -> shows Chinese "思路提示", ZERO raw "hint_1", button stays for 2nd hint
    fireEvent.click(hintButtonsInitial[0]!);
    await waitFor(() => {
      expect(screen.getByText('第一条思路：定位段首转折词。')).toBeInTheDocument();
    });
    expect(screen.getByText('思路提示')).toBeInTheDocument();
    expect(screen.queryByText('hint_1')).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '查看思路提示' })).toHaveLength(1);

    // 5. Second hint click -> unlocks hint_2 with numbered Chinese labels ("思路提示 1" / "思路提示 2") and hides button!
    fireEvent.click(screen.getByRole('button', { name: '查看思路提示' }));
    await waitFor(() => {
      expect(screen.getByText('第二条思路：比对主语指代。')).toBeInTheDocument();
    });
    expect(screen.getByText('思路提示 1')).toBeInTheDocument();
    expect(screen.getByText('思路提示 2')).toBeInTheDocument();
    expect(screen.queryByText('hint_2')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '查看思路提示' })).not.toBeInTheDocument();
  });
});
