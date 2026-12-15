import type {
  ActorOpaqueId,
  AttemptId,
  DeliveryFact,
  DeliveryId,
  ItemId,
  NodeId,
  OperationId,
  ProjectedNodeView,
  RunId,
  SlotId,
  VersionedDigest,
} from '@learning-kernel/core';
import {
  OwnClassKernelClient,
  type PublicRunSpec,
  type RunBootstrapData,
} from '@ownclass/web-sdk';
import type { TeacherAttemptDetailData } from '@tutor/contract';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalAnnotationRootId, measureAnchors } from '../kernel-annotation-model.js';
import { KernelAnnotationPanel } from '../KernelAnnotationPanel.js';
import {
  kernelEvidenceSyncLedger,
  promptNodeUnsyncedConfirmModal,
} from '../kernel-evidence-sync-ledger.js';
import { KernelTeacherQuestionCard } from '../KernelTeacherQuestionCard.js';
import { optionInkAnchor, questionInkAnchor } from '../question-ink-anchors.js';

type PublicItem = RunBootstrapData['publicItems'][number];
type QuestionMetaRow = TeacherAttemptDetailData['questions'][number];
type SemVerBrand = PublicItem['version'];

const RUN_ID = 'run_teacher_10types_parity' as RunId;
const SLOT_ID = 'response' as SlotId;
const ITEM_VER = '1.0.0' as SemVerBrand;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makePublicItem(
  itemId: string,
  kind: string,
  publicPayload: Record<string, unknown>,
): PublicItem {
  return {
    schemaVersion: 1,
    itemId: itemId as ItemId,
    version: ITEM_VER,
    namespaceId: 'ns_parity_test' as PublicItem['namespaceId'],
    kind,
    visibility: 'public',
    publicPayload,
    createdAt: '2026-12-15T00:00:00.000Z',
  };
}

function mockNonZeroLayout(root: HTMLElement): void {
  vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 1000,
    bottom: 600,
    width: 1000,
    height: 600,
    toJSON: () => ({}),
  });
  const anchored = Array.from(
    root.querySelectorAll<HTMLElement>(
      '[data-question-ink-anchor], [data-question-ink-fallback-anchor]',
    ),
  );
  anchored.forEach((el, index) => {
    const top = 20 + index * 48;
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
      x: 10,
      y: top,
      left: 10,
      top,
      right: 980,
      bottom: top + 40,
      width: 970,
      height: 40,
      toJSON: () => ({}),
    });
  });
}

function makeNativeStroke(strokeId: string, anchorKey?: string) {
  return {
    strokeId,
    tool: 'pen' as const,
    color: '#1d4ed8',
    width: 4,
    coordinateHeight: 500,
    ...(anchorKey
      ? {
          placement: {
            key: anchorKey,
            x: 10,
            y: 20,
            width: 900,
            height: 40,
          },
        }
      : {}),
    points: [
      { x: 40, y: 32, pressure: 0.6, timestampMs: 1 },
      { x: 180, y: 38, pressure: 0.6, timestampMs: 16 },
    ],
  };
}

function makeNodeView(nodeId: string, scalarValue: string): ProjectedNodeView {
  const attemptId = `att_${nodeId}` as AttemptId;
  const delivery: DeliveryFact = {
    envelopeVersion: 1,
    payloadVersion: 1,
    kind: 'delivery',
    factId: `del_${nodeId}` as DeliveryId,
    runSeq: 1,
    runId: RUN_ID,
    operationId: `op_${nodeId}` as OperationId,
    payloadHash: `sha256:jcs-v1:${'0'.repeat(64)}` as VersionedDigest,
    actorOpaqueId: 'learner_parity' as ActorOpaqueId,
    actorKind: 'human',
    recordedAt: '2026-12-15T08:00:00.000Z',
    nodeId: nodeId as NodeId,
    attemptId,
    isPostReveal: false,
    entries: [
      {
        slotId: SLOT_ID,
        payload: { kind: 'scalar', value: scalarValue },
      },
    ],
  };
  return {
    nodeId: nodeId as NodeId,
    active: false,
    unlocked: true,
    completed: true,
    hasPendingEval: false,
    attemptCount: 1,
    canStartNewAttempt: false,
    allowedCommands: ['record_verdict'],
    attempts: [{ attemptId, sequence: 1, deliveries: [delivery] }],
    feedback: {
      unitVerdicts: [],
    },
  };
}

function makeBaseQuestionRow(
  no: number,
  nodeId: string,
  type: QuestionMetaRow['type'],
  stemMd: string,
  overrides: Partial<QuestionMetaRow> = {},
): QuestionMetaRow {
  return {
    no,
    questionId: nodeId,
    responseId: `00000000-0000-4000-8000-${String(no).padStart(12, '0')}`,
    unitId: 'u_parity',
    unitTitle: '全题型原位圈画测试',
    type,
    difficulty: 2,
    knowledge: ['原位圈画'],
    stemMd,
    answer: null,
    answers: null,
    solutionMd: null,
    autoCorrect: null,
    finalCorrect: null,
    answered: true,
    studentFlag: null,
    teacherMark: null,
    teacherComment: null,
    gradingPolicy: 'manual_only',
    activeSec: 45,
    hintsUsed: 0,
    changeCount: 1,
    ink: null,
    scratchEvidence: { state: 'none' },
    ...overrides,
  };
}

describe('KernelTeacherQuestionCard: 10-question-type in-place original-question annotation parity', () => {
  it('canonicalAnnotationRootId unifies student and teacher root digests strictly via explicit data-question-ink-root', () => {
    const studentEl = document.createElement('div');
    studentEl.id = 'question-annotation-target-aq_01';
    mockNonZeroLayout(studentEl);

    const teacherEl = document.createElement('div');
    teacherEl.id = 'grade-annotation-target-aq_01';
    teacherEl.dataset['questionInkRoot'] = 'question-annotation-target-aq_01';
    mockNonZeroLayout(teacherEl);

    expect(canonicalAnnotationRootId(teacherEl)).toBe('question-annotation-target-aq_01');
    const studentAnchors = measureAnchors(studentEl);
    const teacherAnchors = measureAnchors(teacherEl);
    expect(teacherAnchors.anchors[0]?.key).toBe(studentAnchors.anchors[0]?.key);
    expect(teacherAnchors.fallbackAnchors ?? []).toHaveLength(0);
  });

  it('mounts 100% of student strokes in-place on 题干圈画画布 with zero 未定位的原始圈画 across all 10 question types (including inline & standalone fill) and omits redundant bottom scalar cards', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);

    const cases: ReadonlyArray<{
      readonly label: string;
      readonly nodeId: string;
      readonly item: PublicItem;
      readonly scalarValue: string;
      readonly row: QuestionMetaRow;
      readonly strokeKeys: readonly string[];
    }> = [
      (() => {
        const stemMd = '判断：零的相反数仍是零。[[]]';
        const item = makePublicItem('item_judge', 'ownclass.question.judge', {
          id: 'q_judge',
          type: 'judge',
          stemMd,
        });
        return {
          label: 'judge',
          nodeId: 'aq_judge',
          item,
          scalarValue: 'true',
          row: makeBaseQuestionRow(1, 'aq_judge', 'judge', stemMd, {
            answer: { kind: 'judge', value: true },
            answers: { kind: 'judge', value: true },
          }),
          strokeKeys: [
            questionInkAnchor(item, 'stem', stemMd),
            questionInkAnchor(item, 'option', 'true'),
            questionInkAnchor(item, 'option', 'false'),
            questionInkAnchor({ itemId: 'question-annotation-target-aq_judge' }, 'root', ''),
          ],
        };
      })(),
      (() => {
        const stemMd = '单选：$-5$ 的相反数是？';
        const options = ['$-5$', '$5$', '$\\frac{1}{5}$', '$-\\frac{1}{5}$'];
        const item = makePublicItem('item_choice', 'ownclass.question.choice', {
          id: 'q_choice',
          type: 'choice',
          stemMd,
          options,
        });
        return {
          label: 'choice',
          nodeId: 'aq_choice',
          item,
          scalarValue: 'B',
          row: makeBaseQuestionRow(2, 'aq_choice', 'choice', stemMd, {
            options,
            answer: { kind: 'choice', index: 1 },
            answers: { kind: 'choice', index: 1 },
          }),
          strokeKeys: [
            questionInkAnchor(item, 'stem', stemMd),
            optionInkAnchor(item, options, 1)!,
          ],
        };
      })(),
      (() => {
        const stemMd = '多选：下列属于非负整数的有？';
        const options = ['$0$', '$-2$', '$7$', '$-0.5$'];
        const item = makePublicItem('item_multi', 'ownclass.question.multi', {
          id: 'q_multi',
          type: 'multi',
          stemMd,
          options,
        });
        return {
          label: 'multi',
          nodeId: 'aq_multi',
          item,
          scalarValue: 'A,C',
          row: makeBaseQuestionRow(3, 'aq_multi', 'multi', stemMd, {
            options,
            answer: { kind: 'multi', indexes: [0, 2] },
            answers: { kind: 'multi', indexes: [0, 2] },
          }),
          strokeKeys: [
            questionInkAnchor(item, 'stem', stemMd),
            optionInkAnchor(item, options, 0)!,
            optionInkAnchor(item, options, 2)!,
          ],
        };
      })(),
      (() => {
        const stemMd = '填空：方程 $2x = 8$ 的解 $x =$ [[4]]，倒数为 [[0.25]]。';
        const item = makePublicItem('item_fill', 'ownclass.question.fill', {
          id: 'q_fill',
          type: 'fill',
          stemMd,
        });
        return {
          label: 'fill-inline',
          nodeId: 'aq_fill',
          item,
          scalarValue: JSON.stringify({ kind: 'fill', values: ['4', '0.25'] }),
          row: makeBaseQuestionRow(4, 'aq_fill', 'fill', stemMd, {
            answer: { kind: 'fill', values: ['4', '0.25'] },
            answers: { kind: 'fill', blanks: [['4'], ['0.25']] },
          }),
          strokeKeys: [
            questionInkAnchor(item, 'stem', stemMd),
            questionInkAnchor({ itemId: 'question-annotation-target-aq_fill' }, 'root', ''),
          ],
        };
      })(),
      (() => {
        const stemMd = '填空（无行内括号）：计算 $(-3)^2$ 的结果。';
        const item = makePublicItem('item_fill_standalone', 'ownclass.question.fill', {
          id: 'q_fill_standalone',
          type: 'fill',
          stemMd,
        });
        return {
          label: 'fill-standalone',
          nodeId: 'aq_fill_standalone',
          item,
          scalarValue: '9',
          row: makeBaseQuestionRow(5, 'aq_fill_standalone', 'fill', stemMd, {
            answer: { kind: 'fill', values: ['9'] },
            answers: { kind: 'fill', blanks: [['9']] },
          }),
          strokeKeys: [
            questionInkAnchor(item, 'stem', stemMd),
            questionInkAnchor(item, 'slot', 'response'),
          ],
        };
      })(),
      (() => {
        const stemMd = '计算：解方程 $3(x+1)=6$。';
        const item = makePublicItem('item_solve', 'ownclass.question.solve', {
          id: 'q_solve',
          type: 'solve',
          stemMd,
        });
        return {
          label: 'solve',
          nodeId: 'aq_solve',
          item,
          scalarValue: '1',
          row: makeBaseQuestionRow(6, 'aq_solve', 'solve', stemMd, {
            answer: { kind: 'response', body: '1' },
          }),
          strokeKeys: [
            questionInkAnchor(item, 'stem', stemMd),
            questionInkAnchor(item, 'slot', 'response'),
          ],
        };
      })(),
      (() => {
        const stemMd = '应用：某商品打八折后售价 80 元，求原价。';
        const item = makePublicItem('item_apply', 'ownclass.question.apply', {
          id: 'q_apply',
          type: 'apply',
          stemMd,
        });
        return {
          label: 'apply',
          nodeId: 'aq_apply',
          item,
          scalarValue: '100',
          row: makeBaseQuestionRow(7, 'aq_apply', 'apply', stemMd, {
            answer: { kind: 'response', body: '100' },
          }),
          strokeKeys: [
            questionInkAnchor(item, 'stem', stemMd),
            questionInkAnchor(item, 'slot', 'response'),
          ],
        };
      })(),
      (() => {
        const stemMd = '纠错：找出移项变号错误并写出正确结果。';
        const item = makePublicItem('item_find_error', 'ownclass.question.find-error', {
          id: 'q_find_error',
          type: 'find-error',
          stemMd,
        });
        return {
          label: 'find-error',
          nodeId: 'aq_find_error',
          item,
          scalarValue: 'x = 4',
          row: makeBaseQuestionRow(8, 'aq_find_error', 'find-error', stemMd, {
            answer: { kind: 'response', body: 'x = 4' },
          }),
          strokeKeys: [
            questionInkAnchor(item, 'stem', stemMd),
            questionInkAnchor(item, 'slot', 'response'),
          ],
        };
      })(),
      (() => {
        const stemMd = '配对：为两个空白处选择对应性质。';
        const item = makePublicItem('item_matching', 'ownclass.question.matching', {
          id: 'q_matching',
          type: 'matching',
          stemMd,
          matchingOptions: {
            allowRepeat: false,
            options: [
              { id: 'opt-1', text: '等式两边同时加同一个数' },
              { id: 'opt-2', text: '等式两边同时乘非零数' },
              { id: 'opt-3', text: '干扰项：不等号反转' },
            ],
          },
          matchingSlots: [
            { id: 'slot-1', ordinal: 1 },
            { id: 'slot-2', ordinal: 2 },
          ],
        });
        const pairs = { 'slot-1': 'opt-1', 'slot-2': 'opt-2' };
        return {
          label: 'matching',
          nodeId: 'aq_matching',
          item,
          scalarValue: JSON.stringify({ kind: 'matching', pairs }),
          row: makeBaseQuestionRow(9, 'aq_matching', 'matching', stemMd, {
            answer: { kind: 'matching', pairs },
            answers: { kind: 'matching', pairs },
          }),
          strokeKeys: [
            questionInkAnchor(item, 'stem', stemMd),
            questionInkAnchor(item, 'option', 'opt-1'),
            questionInkAnchor(item, 'option', 'opt-3'),
            questionInkAnchor(item, 'slot', 'slot-1'),
          ],
        };
      })(),
      (() => {
        const stemMd = '排序：按解一元一次方程的标准步骤排序。';
        const item = makePublicItem('item_ordering', 'ownclass.question.ordering', {
          id: 'q_ordering',
          type: 'ordering',
          stemMd,
          sortableCount: 2,
          orderingItems: [
            { id: 's1', text: '去括号', fixedPosition: 1 },
            { id: 's2', text: '移项合并同类项', fixedPosition: null },
            { id: 's3', text: '系数化为 1', fixedPosition: null },
            { id: 'd1', text: '干扰步骤：两边平方', fixedPosition: null },
          ],
        });
        const seq = ['s1', 's2', 's3'];
        return {
          label: 'ordering',
          nodeId: 'aq_ordering',
          item,
          scalarValue: JSON.stringify({ kind: 'ordering', sequence: seq }),
          row: makeBaseQuestionRow(10, 'aq_ordering', 'ordering', stemMd, {
            answer: { kind: 'ordering', sequence: seq },
            answers: { kind: 'ordering', sequence: seq },
          }),
          strokeKeys: [
            questionInkAnchor(item, 'stem', stemMd),
            questionInkAnchor(item, 'option', 's1'),
            questionInkAnchor(item, 'option', 's2'),
            questionInkAnchor(item, 'option', 'd1'),
            questionInkAnchor(item, 'slot', '2'),
          ],
        };
      })(),
      (() => {
        const stemMd = '简答：简述移项为什么要变号。';
        const item = makePublicItem('item_response', 'ownclass.question.response', {
          id: 'q_response',
          type: 'response',
          stemMd,
          wordMin: 10,
        });
        return {
          label: 'response',
          nodeId: 'aq_response',
          item,
          scalarValue: '移项本质是在等式两边同时加上或减去同一个整式，因此符号改变。',
          row: makeBaseQuestionRow(11, 'aq_response', 'response', stemMd, {
            answer: {
              kind: 'response',
              body: '移项本质是在等式两边同时加上或减去同一个整式，因此符号改变。',
            },
          }),
          strokeKeys: [
            questionInkAnchor(item, 'stem', stemMd),
            questionInkAnchor(item, 'slot', 'response'),
          ],
        };
      })(),
    ];

    for (const c of cases) {
      const nodeSpec: PublicRunSpec['nodes'][number] = {
        nodeId: c.nodeId as NodeId,
        materialRefs: [],
        slots: [
          {
            slotId: SLOT_ID,
            acceptKinds: ['scalar', 'explicit_blank'],
            itemRef: { itemId: c.item.itemId, version: ITEM_VER },
          },
        ],
      };
      const strokes = c.strokeKeys.map((key, idx) =>
        makeNativeStroke(`${c.nodeId}_s_${idx}`, key),
      );
      const client = new OwnClassKernelClient({
        baseUrl: '',
        fetchImpl: async (input) => {
          const url = new URL(String(input), 'http://kernel.test');
          if (url.searchParams.get('phase') === 'correction') {
            return Response.json({ ok: true, value: { revision: 0, draft: null } });
          }
          return Response.json({
            ok: true,
            value: {
              revision: 1,
              draft: {
                anchorTargetId: `question-annotation-target-${c.nodeId}`,
                logicalWidth: 1000,
                strokes,
              },
            },
          });
        },
      });

      render(
        <KernelTeacherQuestionCard
          runId={RUN_ID}
          idx={c.row.no - 1}
          nodeSpec={nodeSpec}
          nodeView={makeNodeView(c.nodeId, c.scalarValue)}
          publicItems={new Map([[`${c.item.itemId}@${ITEM_VER}`, c.item]])}
          client={client}
          questionMetaRow={c.row}
          parsedTeacherReview={{}}
          receiptMetaBySlot={{}}
          pendingKeys={new Set()}
          onManualGrade={() => {}}
          onRevokeManualGrade={() => {}}
        />,
      );

      const section = document.getElementById(`grade-${c.nodeId}`)!;
      const target = document.getElementById(`grade-annotation-target-${c.nodeId}`)!;
      expect(target, `missing target for ${c.label}`).not.toBeNull();
      expect(section.querySelector('[data-slot="grading-paper-pane"]')).toBeNull();
      mockNonZeroLayout(target);

      const measured = measureAnchors(target);
      const availableKeys = new Set([
        ...measured.anchors.map((a) => a.key),
        ...(measured.fallbackAnchors ?? []).map((a) => a.key),
      ]);
      for (const expectedKey of c.strokeKeys) {
        expect(
          availableKeys.has(expectedKey),
          `${c.label}: missing anchor key ${expectedKey} on KernelTeacherQuestionCard`,
        ).toBe(true);
      }

      fireEvent.click(within(section).getByRole('button', { name: '查看题干圈画' }));
      const attachedCanvas = await within(target).findByRole('img', { name: '题干圈画画布' });
      expect(attachedCanvas.getAttribute('data-stroke-count')).toBe(String(strokes.length));
      expect(within(section).queryByRole('img', { name: '未定位的原始圈画' })).toBeNull();
      expect(within(section).queryByText(/部分笔迹无法和当前题面定位/)).toBeNull();
      expect(within(section).queryByRole('button', { name: /隐藏题面圈画|显示题面圈画/ })).toBeNull();

      fireEvent.click(within(section).getByRole('button', { name: '收起圈画' }));
      await waitFor(() =>
        expect(within(target).queryByRole('img', { name: '题干圈画画布' })).toBeNull(),
      );
      expect(within(section).queryByRole('button', { name: /隐藏题面圈画|显示题面圈画/ })).toBeNull();

      cleanup();
    }
  });

  it('honestly routes explicitly anchored strokes whose placement.key is missing to 未定位的原始圈画 while attaching legacy un-anchored strokes to target', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const stemMd = '单选：题干发生热修变更后的诚实锚点边界校验。';
    const options = ['甲', '乙'];
    const item = makePublicItem('item_mismatch', 'ownclass.question.choice', {
      id: 'q_mismatch',
      type: 'choice',
      stemMd,
      options,
    });
    const nodeSpec: PublicRunSpec['nodes'][number] = {
      nodeId: 'aq_mismatch' as NodeId,
      materialRefs: [],
      slots: [
        {
          slotId: SLOT_ID,
          acceptKinds: ['scalar', 'explicit_blank'],
          itemRef: { itemId: item.itemId, version: ITEM_VER },
        },
      ],
    };
    const strokes = [
      makeNativeStroke('legacy_no_placement'),
      makeNativeStroke('deleted_option_stroke', questionInkAnchor(item, 'option', '已删除的旧选项丙')),
    ];
    const client = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async () =>
        Response.json({
          ok: true,
          value: {
            revision: 1,
            draft: {
              anchorTargetId: 'question-annotation-target-aq_mismatch',
              logicalWidth: 1000,
              strokes,
            },
          },
        }),
    });

    render(
      <KernelTeacherQuestionCard
        runId={RUN_ID}
        idx={0}
        nodeSpec={nodeSpec}
        nodeView={makeNodeView('aq_mismatch', 'A')}
        publicItems={new Map([[`${item.itemId}@${ITEM_VER}`, item]])}
        client={client}
        questionMetaRow={makeBaseQuestionRow(1, 'aq_mismatch', 'choice', stemMd, { options })}
        parsedTeacherReview={{}}
        receiptMetaBySlot={{}}
        pendingKeys={new Set()}
        onManualGrade={() => {}}
        onRevokeManualGrade={() => {}}
      />,
    );

    const section = document.getElementById('grade-aq_mismatch')!;
    const target = document.getElementById('grade-annotation-target-aq_mismatch')!;
    mockNonZeroLayout(target);

    fireEvent.click(within(section).getByRole('button', { name: '查看题干圈画' }));
    const attachedCanvas = await within(target).findByRole('img', { name: '题干圈画画布' });
    expect(attachedCanvas.getAttribute('data-stroke-count')).toBe('1');
    const unplacedCanvas = await within(section).findByRole('img', { name: '未定位的原始圈画' });
    expect(unplacedCanvas.getAttribute('data-stroke-count')).toBe('1');
    expect(within(section).getByText(/部分笔迹无法和当前题面定位/)).toBeInTheDocument();
  });

  it('never leaks stale pre-amendment questionMetaRow.answer onto the question face when the latest delivery is explicit_blank', () => {
    const stemMd = '判断：学生先选对后改卷清空为留空。';
    const item = makePublicItem('item_amend_blank', 'ownclass.question.judge', {
      id: 'q_amend_blank',
      type: 'judge',
      stemMd,
    });
    const attemptId = 'att_amend_blank' as AttemptId;
    const d1: DeliveryFact = {
      envelopeVersion: 1,
      payloadVersion: 1,
      kind: 'delivery',
      factId: 'del_1' as DeliveryId,
      runSeq: 1,
      runId: RUN_ID,
      operationId: 'op_1' as OperationId,
      payloadHash: `sha256:jcs-v1:${'1'.repeat(64)}` as VersionedDigest,
      actorOpaqueId: 'learner_parity' as ActorOpaqueId,
      actorKind: 'human',
      recordedAt: '2026-12-15T08:00:00.000Z',
      nodeId: 'aq_amend_blank' as NodeId,
      attemptId,
      isPostReveal: false,
      entries: [{ slotId: SLOT_ID, payload: { kind: 'scalar', value: 'true' } }],
    };
    const d2: DeliveryFact = {
      ...d1,
      factId: 'del_2' as DeliveryId,
      runSeq: 2,
      operationId: 'op_2' as OperationId,
      entries: [{ slotId: SLOT_ID, payload: { kind: 'explicit_blank' } }],
    };
    const nodeView: ProjectedNodeView = {
      nodeId: 'aq_amend_blank' as NodeId,
      active: false,
      unlocked: true,
      completed: true,
      hasPendingEval: false,
      attemptCount: 1,
      canStartNewAttempt: false,
      allowedCommands: ['record_verdict'],
      attempts: [{ attemptId, sequence: 1, deliveries: [d1, d2] }],
      feedback: { unitVerdicts: [] },
    };

    render(
      <KernelTeacherQuestionCard
        runId={RUN_ID}
        idx={0}
        nodeSpec={{
          nodeId: 'aq_amend_blank' as NodeId,
          materialRefs: [],
          slots: [
            {
              slotId: SLOT_ID,
              acceptKinds: ['scalar', 'explicit_blank'],
              itemRef: { itemId: item.itemId, version: ITEM_VER },
            },
          ],
        }}
        nodeView={nodeView}
        publicItems={new Map([[`${item.itemId}@${ITEM_VER}`, item]])}
        client={new OwnClassKernelClient({ baseUrl: '' })}
        questionMetaRow={makeBaseQuestionRow(1, 'aq_amend_blank', 'judge', stemMd, {
          answer: { kind: 'judge', value: true },
          answers: { kind: 'judge', value: false },
        })}
        parsedTeacherReview={{}}
        receiptMetaBySlot={{}}
        pendingKeys={new Set()}
        onManualGrade={() => {}}
        onRevokeManualGrade={() => {}}
      />,
    );

    const section = document.getElementById('grade-aq_amend_blank')!;
    expect(within(section).queryByText('学生错选')).toBeNull();
    expect(within(section).queryByText('学生选择')).toBeNull();
    expect(within(section).getByText('正确项')).toBeInTheDocument();
    expect(within(section).getByText('未作答（交卷时留空）')).toBeInTheDocument();
  });

  it('wraps all slots inside node-level #grade-annotation-target-${nodeId} on multi-slot nodes so slot_1 strokes attach in-place', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const stemMd = '综合解答：分别写出第（1）问与第（2）问的最终结果。';
    const item = makePublicItem('item_multislot', 'ownclass.question.solve', {
      id: 'q_multislot',
      type: 'solve',
      stemMd,
    });
    const slot0 = 'slot_0' as SlotId;
    const slot1 = 'slot_1' as SlotId;
    const attemptId = 'att_multislot' as AttemptId;
    const delivery: DeliveryFact = {
      envelopeVersion: 1,
      payloadVersion: 1,
      kind: 'delivery',
      factId: 'del_multislot' as DeliveryId,
      runSeq: 1,
      runId: RUN_ID,
      operationId: 'op_multislot' as OperationId,
      payloadHash: `sha256:jcs-v1:${'2'.repeat(64)}` as VersionedDigest,
      actorOpaqueId: 'learner_parity' as ActorOpaqueId,
      actorKind: 'human',
      recordedAt: '2026-12-15T08:00:00.000Z',
      nodeId: 'aq_multislot' as NodeId,
      attemptId,
      isPostReveal: false,
      entries: [
        { slotId: slot0, payload: { kind: 'scalar', value: 'x = 2' } },
        { slotId: slot1, payload: { kind: 'scalar', value: 'y = 5' } },
      ],
    };
    const strokes = [
      makeNativeStroke('ms_s0', questionInkAnchor(item, 'slot', slot0)),
      makeNativeStroke('ms_s1', questionInkAnchor(item, 'slot', slot1)),
    ];
    const client = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async () =>
        Response.json({
          ok: true,
          value: {
            revision: 1,
            draft: {
              anchorTargetId: 'question-annotation-target-aq_multislot',
              logicalWidth: 1000,
              strokes,
            },
          },
        }),
    });

    render(
      <KernelTeacherQuestionCard
        runId={RUN_ID}
        idx={0}
        nodeSpec={{
          nodeId: 'aq_multislot' as NodeId,
          materialRefs: [],
          slots: [
            {
              slotId: slot0,
              acceptKinds: ['scalar', 'explicit_blank'],
              itemRef: { itemId: item.itemId, version: ITEM_VER },
            },
            {
              slotId: slot1,
              acceptKinds: ['scalar', 'explicit_blank'],
              itemRef: { itemId: item.itemId, version: ITEM_VER },
            },
          ],
        }}
        nodeView={{
          nodeId: 'aq_multislot' as NodeId,
          active: false,
          unlocked: true,
          completed: true,
          hasPendingEval: false,
          attemptCount: 1,
          canStartNewAttempt: false,
          allowedCommands: ['record_verdict'],
          attempts: [{ attemptId, sequence: 1, deliveries: [delivery] }],
          feedback: { unitVerdicts: [] },
        }}
        publicItems={new Map([[`${item.itemId}@${ITEM_VER}`, item]])}
        client={client}
        questionMetaRow={makeBaseQuestionRow(1, 'aq_multislot', 'solve', stemMd)}
        parsedTeacherReview={{}}
        receiptMetaBySlot={{}}
        pendingKeys={new Set()}
        onManualGrade={() => {}}
        onRevokeManualGrade={() => {}}
      />,
    );

    const section = document.getElementById('grade-aq_multislot')!;
    const target = document.getElementById('grade-annotation-target-aq_multislot')!;
    mockNonZeroLayout(target);

    fireEvent.click(within(section).getByRole('button', { name: '查看题干圈画' }));
    const attachedCanvas = await within(target).findByRole('img', { name: '题干圈画画布' });
    expect(attachedCanvas.getAttribute('data-stroke-count')).toBe('2');
    expect(within(section).queryByRole('img', { name: '未定位的原始圈画' })).toBeNull();
  });

  it('renders pure-kernel judge delivery without questionMetaRow and reflects scalar amendments over stale questionMetaRow.answer across judge, choice, and inline fill', () => {
    const judgeStem = '判断：纯内核路由与改卷实时答案优先。';
    const judgeItem = makePublicItem('item_pure_judge', 'ownclass.question.judge', {
      id: 'q_pure_judge',
      type: 'judge',
      stemMd: judgeStem,
    });

    // 1. Pure kernel route (questionMetaRow is undefined): 'true' must highlight 对
    render(
      <KernelTeacherQuestionCard
        runId={RUN_ID}
        idx={0}
        nodeSpec={{
          nodeId: 'aq_pure_judge' as NodeId,
          materialRefs: [],
          slots: [
            {
              slotId: SLOT_ID,
              acceptKinds: ['scalar', 'explicit_blank'],
              itemRef: { itemId: judgeItem.itemId, version: ITEM_VER },
            },
          ],
        }}
        nodeView={makeNodeView('aq_pure_judge', 'true')}
        publicItems={new Map([[`${judgeItem.itemId}@${ITEM_VER}`, judgeItem]])}
        client={new OwnClassKernelClient({ baseUrl: '' })}
        parsedTeacherReview={{}}
        receiptMetaBySlot={{}}
        pendingKeys={new Set()}
        onManualGrade={() => {}}
        onRevokeManualGrade={() => {}}
      />,
    );
    const pureSection = document.getElementById('grade-aq_pure_judge')!;
    expect(within(pureSection).getByText('学生选择')).toBeInTheDocument();
    cleanup();

    // 2. Choice scalar amendment: stale questionMetaRow.answer = index 0 (A), live delivery = 'C' (index 2)
    const choiceStem = '单选：学生从 A 改选为 C。';
    const options = ['选项甲', '选项乙', '选项丙'];
    const choiceItem = makePublicItem('item_amend_choice', 'ownclass.question.choice', {
      id: 'q_amend_choice',
      type: 'choice',
      stemMd: choiceStem,
      options,
    });
    render(
      <KernelTeacherQuestionCard
        runId={RUN_ID}
        idx={0}
        nodeSpec={{
          nodeId: 'aq_amend_choice' as NodeId,
          materialRefs: [],
          slots: [
            {
              slotId: SLOT_ID,
              acceptKinds: ['scalar', 'explicit_blank'],
              itemRef: { itemId: choiceItem.itemId, version: ITEM_VER },
            },
          ],
        }}
        nodeView={makeNodeView('aq_amend_choice', 'C')}
        publicItems={new Map([[`${choiceItem.itemId}@${ITEM_VER}`, choiceItem]])}
        client={new OwnClassKernelClient({ baseUrl: '' })}
        questionMetaRow={makeBaseQuestionRow(1, 'aq_amend_choice', 'choice', choiceStem, {
          options,
          answer: { kind: 'choice', index: 0 },
          answers: { kind: 'choice', index: 2 },
        })}
        parsedTeacherReview={{}}
        receiptMetaBySlot={{}}
        pendingKeys={new Set()}
        onManualGrade={() => {}}
        onRevokeManualGrade={() => {}}
      />,
    );
    const choiceSection = document.getElementById('grade-aq_amend_choice')!;
    const items = within(within(choiceSection).getByRole('list', { name: '选项' })).getAllByRole('listitem');
    expect(within(items[0]!).queryByText(/学生/)).toBeNull();
    expect(within(items[2]!).getByText('正确项 · 学生选择')).toBeInTheDocument();
    cleanup();

    // 3. Inline fill amendment: stale questionMetaRow.answer = ['1', '2'], live delivery = ['4', '0.25']
    const fillStem = '填空：$x =$ [[4]]，倒数 [[0.25]]。';
    const fillItem = makePublicItem('item_amend_fill', 'ownclass.question.fill', {
      id: 'q_amend_fill',
      type: 'fill',
      stemMd: fillStem,
    });
    render(
      <KernelTeacherQuestionCard
        runId={RUN_ID}
        idx={0}
        nodeSpec={{
          nodeId: 'aq_amend_fill' as NodeId,
          materialRefs: [],
          slots: [
            {
              slotId: SLOT_ID,
              acceptKinds: ['scalar', 'explicit_blank'],
              itemRef: { itemId: fillItem.itemId, version: ITEM_VER },
            },
          ],
        }}
        nodeView={makeNodeView('aq_amend_fill', JSON.stringify({ kind: 'fill', values: ['4', '0.25'] }))}
        publicItems={new Map([[`${fillItem.itemId}@${ITEM_VER}`, fillItem]])}
        client={new OwnClassKernelClient({ baseUrl: '' })}
        questionMetaRow={makeBaseQuestionRow(1, 'aq_amend_fill', 'fill', fillStem, {
          answer: { kind: 'fill', values: ['1', '2'] },
        })}
        parsedTeacherReview={{}}
        receiptMetaBySlot={{}}
        pendingKeys={new Set()}
        onManualGrade={() => {}}
        onRevokeManualGrade={() => {}}
      />,
    );
    const fillSection = document.getElementById('grade-aq_amend_fill')!;
    const inputs = Array.from(fillSection.querySelectorAll('input')).map((el) => el.value);
    expect(inputs).toEqual(['4', '0.25']);
  });

  it('renders heterogeneous multi-slot nodes (choice + solve + unanchored scalar slot) without dropping any slot answer or ink anchor', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const options = ['2', '4'];
    const choiceItem = makePublicItem('item_het_c', 'ownclass.question.choice', {
      id: 'q_het_c',
      type: 'choice',
      stemMd: '第（1）问选出正解，第（2）问写出检验值。',
      options,
    });
    const solveItem = makePublicItem('item_het_s', 'ownclass.question.solve', {
      id: 'q_het_s',
      type: 'solve',
      stemMd: '第（2）问',
    });
    const slot0 = 'slot_0' as SlotId;
    const slot1 = 'slot_1' as SlotId;
    const slot2 = 'slot_2' as SlotId;
    const attemptId = 'att_het' as AttemptId;
    const delivery: DeliveryFact = {
      envelopeVersion: 1,
      payloadVersion: 1,
      kind: 'delivery',
      factId: 'del_het' as DeliveryId,
      runSeq: 1,
      runId: RUN_ID,
      operationId: 'op_het' as OperationId,
      payloadHash: `sha256:jcs-v1:${'3'.repeat(64)}` as VersionedDigest,
      actorOpaqueId: 'learner_parity' as ActorOpaqueId,
      actorKind: 'human',
      recordedAt: '2026-12-15T08:00:00.000Z',
      nodeId: 'aq_het' as NodeId,
      attemptId,
      isPostReveal: false,
      entries: [
        { slotId: slot0, payload: { kind: 'scalar', value: 'B' } },
        { slotId: slot1, payload: { kind: 'scalar', value: 'x = 4' } },
        { slotId: slot2, payload: { kind: 'scalar', value: '补充说明文本' } },
      ],
    };

    const strokes = [
      makeNativeStroke('het_opt', optionInkAnchor(choiceItem, options, 1)!),
      makeNativeStroke('het_solve', questionInkAnchor(solveItem, 'slot', slot1)),
    ];
    const client = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async () =>
        Response.json({
          ok: true,
          value: {
            revision: 1,
            draft: {
              anchorTargetId: 'question-annotation-target-aq_het',
              logicalWidth: 1000,
              strokes,
            },
          },
        }),
    });

    render(
      <KernelTeacherQuestionCard
        runId={RUN_ID}
        idx={0}
        nodeSpec={{
          nodeId: 'aq_het' as NodeId,
          materialRefs: [],
          slots: [
            {
              slotId: slot0,
              acceptKinds: ['scalar'],
              itemRef: { itemId: choiceItem.itemId, version: ITEM_VER },
            },
            {
              slotId: slot1,
              acceptKinds: ['scalar'],
              itemRef: { itemId: solveItem.itemId, version: ITEM_VER },
            },
            {
              slotId: slot2,
              acceptKinds: ['scalar'],
            },
          ],
        }}
        nodeView={{
          nodeId: 'aq_het' as NodeId,
          active: false,
          unlocked: true,
          completed: true,
          hasPendingEval: false,
          attemptCount: 1,
          canStartNewAttempt: false,
          allowedCommands: ['record_verdict'],
          attempts: [{ attemptId, sequence: 1, deliveries: [delivery] }],
          feedback: { unitVerdicts: [] },
        }}
        publicItems={
          new Map([
            [`${choiceItem.itemId}@${ITEM_VER}`, choiceItem],
            [`${solveItem.itemId}@${ITEM_VER}`, solveItem],
          ])
        }
        client={client}
        questionMetaRow={makeBaseQuestionRow(1, 'aq_het', 'choice', '第（1）问选出正解，第（2）问写出检验值。', {
          options,
          answers: { kind: 'choice', index: 1 },
        })}
        parsedTeacherReview={{}}
        receiptMetaBySlot={{}}
        pendingKeys={new Set()}
        onManualGrade={() => {}}
        onRevokeManualGrade={() => {}}
      />,
    );

    const section = document.getElementById('grade-aq_het')!;
    const target = document.getElementById('grade-annotation-target-aq_het')!;
    mockNonZeroLayout(target);

    // slot_0 rendered in OptionComparisonList, slot_1 rendered in TeacherScalarSlotFace, slot_2 rendered in bottom fallback pane
    expect(within(target).getByText('正确项 · 学生选择')).toBeInTheDocument();
    expect((target.querySelector('#grade-slot-face-aq_het-slot_1') as HTMLInputElement)?.value).toBe('x = 4');
    expect(within(section).getByText('补充说明文本')).toBeInTheDocument();

    fireEvent.click(within(section).getByRole('button', { name: '查看题干圈画' }));
    const attachedCanvas = await within(target).findByRole('img', { name: '题干圈画画布' });
    expect(attachedCanvas.getAttribute('data-stroke-count')).toBe('2');
    expect(within(section).queryByRole('img', { name: '未定位的原始圈画' })).toBeNull();
  });

  it('does not ghost-erase unplaced strokes when erasing on 题干圈画画布, and never resurrects a cancelled unsynced-confirm modal after an in-flight offline probe settles', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);

    // Part A: Cross-canvas eraser isolation
    const host = document.createElement('div');
    host.id = 'question-annotation-target-aq_erase_iso';
    const anchorEl = document.createElement('div');
    const validKey = questionInkAnchor({ itemId: 'item_iso' }, 'stem', 'stem_iso');
    const staleKey = questionInkAnchor({ itemId: 'item_iso' }, 'option', 'deleted_opt');
    anchorEl.dataset['questionInkAnchor'] = validKey;
    host.appendChild(anchorEl);
    document.body.appendChild(host);
    mockNonZeroLayout(host);

    const savedPayloads: unknown[] = [];
    const client = new OwnClassKernelClient({
      baseUrl: '',
      fetchImpl: async (_input, init) => {
        if (init?.method === 'PUT') {
          const parsed = JSON.parse(String(init.body));
          savedPayloads.push(parsed);
          return Response.json({ ok: true, value: { status: 'saved', newRevision: 2 } });
        }
        return Response.json({
          ok: true,
          value: {
            revision: 1,
            draft: {
              anchorTargetId: host.id,
              logicalWidth: 1000,
              strokes: [
                makeNativeStroke('attached_stroke', validKey),
                makeNativeStroke('unplaced_stroke', staleKey),
              ],
            },
          },
        });
      },
    });

    try {
      render(
        <KernelAnnotationPanel
          runId={RUN_ID}
          nodeId="aq_erase_iso"
          client={client}
          targetId={host.id}
          readOnly={false}
          active
          visible
          onClose={() => {}}
        />,
      );
      const canvas = await within(host).findByLabelText('题干圈画画布');
      await waitFor(() => expect(canvas.getAttribute('data-stroke-count')).toBe('1'));
      const unplaced = await within(document.body).findByRole('img', { name: '未定位的原始圈画' });
      expect(unplaced.getAttribute('data-stroke-count')).toBe('1');

      vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: 1000,
        bottom: 600,
        width: 1000,
        height: 600,
        toJSON: () => ({}),
      });
      fireEvent.click(within(document.body).getByRole('button', { name: '橡皮' }));
      fireEvent.pointerDown(canvas, { pointerId: 1, pointerType: 'pen', isPrimary: true, button: 0, buttons: 1, pressure: 0.6, clientX: 40, clientY: 32 });
      fireEvent.pointerMove(canvas, { pointerId: 1, pointerType: 'pen', isPrimary: true, buttons: 1, pressure: 0.6, clientX: 120, clientY: 35 });
      fireEvent.pointerUp(canvas, { pointerId: 1, pointerType: 'pen', isPrimary: true, button: 0, pressure: 0.6, clientX: 180, clientY: 38 });

      await waitFor(() => expect(canvas.getAttribute('data-stroke-count')).toBe('0'));
      // The unplaced stroke at overlapping raw coordinates (40..180, 32..38) must remain untouched!
      expect(
        within(document.body).getByRole('img', { name: '未定位的原始圈画' }).getAttribute('data-stroke-count'),
      ).toBe('1');
    } finally {
      host.remove();
      cleanup();
    }

    // Part B: Async offline probe cancel race in promptNodeUnsyncedConfirmModal
    const origOnLine = Object.getOwnPropertyDescriptor(window.navigator, 'onLine');
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => false });
    let rejectProbe!: (reason?: unknown) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((_res, rej) => {
            rejectProbe = rej;
          }),
      ),
    );

    try {
      const modalPromise = promptNodeUnsyncedConfirmModal({
        runId: RUN_ID,
        nodeId: 'aq_modal_race' as NodeId,
        localScope: 'scope_race',
        mounted: { current: true },
        getView: () => null,
        getDrafts: () => {
          throw new Error('should not flush after cancel');
        },
        hasJournal: true,
        initialIssues: [
          {
            nodeId: 'aq_modal_race' as NodeId,
            questionNo: 1,
            layer: 'annotation',
            state: 'failed',
            reason: '题干圈画尚未同步',
            summaryText: '第 1 题 题干圈画尚未同步',
          },
        ],
      });

      const pending = kernelEvidenceSyncLedger.getPendingConfirm();
      expect(pending).not.toBeNull();
      pending!.onConfirmIgnore();
      // User immediately cancels before /api/health rejects
      kernelEvidenceSyncLedger.getPendingConfirm()!.onCancel();
      expect(await modalPromise).toBe(false);
      expect(kernelEvidenceSyncLedger.getPendingConfirm()).toBeNull();

      // Now the in-flight probe fails — must NOT resurrect a zombie modal!
      rejectProbe(new Error('network down'));
      await new Promise((r) => setTimeout(r, 10));
      expect(kernelEvidenceSyncLedger.getPendingConfirm()).toBeNull();

      // Part C: Initial Probe #1 rejection after user clicked onConfirmIgnore (Probe #2 in flight) must NOT clobber busy=true
      const probeControllers: Array<{ resolve: (r: Response) => void; reject: (e: unknown) => void }> = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(
          () =>
            new Promise<Response>((resolve, reject) => {
              probeControllers.push({ resolve, reject });
            }),
        ),
      );
      // Reset cached unreachable state via online event while navigator.onLine stays false -> 'needs_probe'
      window.dispatchEvent(new Event('online'));
      const epochModal = promptNodeUnsyncedConfirmModal({
        runId: RUN_ID,
        nodeId: 'aq_modal_epoch' as NodeId,
        localScope: 'scope_epoch',
        mounted: { current: true },
        getView: () => null,
        getDrafts: () => {
          throw new Error('unused');
        },
        hasJournal: true,
        initialIssues: [
          {
            nodeId: 'aq_modal_epoch' as NodeId,
            questionNo: 1,
            layer: 'annotation',
            state: 'failed',
            reason: '题干圈画尚未同步',
            summaryText: '第 1 题 题干圈画尚未同步',
          },
        ],
      });
      expect(probeControllers).toHaveLength(1);
      kernelEvidenceSyncLedger.getPendingConfirm()!.onConfirmIgnore();
      expect(probeControllers).toHaveLength(2);
      expect(kernelEvidenceSyncLedger.getPendingConfirm()!.busy).toBe(true);

      // Stale Probe #1 rejects — must NOT flip busy back to false or flash offlineError!
      probeControllers[0]!.reject(new Error('stale probe 1 failed'));
      await new Promise((r) => setTimeout(r, 10));
      expect(kernelEvidenceSyncLedger.getPendingConfirm()!.busy).toBe(true);
      expect(kernelEvidenceSyncLedger.getPendingConfirm()!.offlineError).toBeNull();

      // Fresh Probe #2 succeeds -> modal settles cleanly to true
      probeControllers[1]!.resolve(new Response('ok', { status: 200 }));
      expect(await epochModal).toBe(true);
      expect(kernelEvidenceSyncLedger.getPendingConfirm()).toBeNull();
    } finally {
      if (origOnLine) Object.defineProperty(window.navigator, 'onLine', origOnLine);
      else Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => true });
      window.dispatchEvent(new Event('online'));
    }
  });
});
