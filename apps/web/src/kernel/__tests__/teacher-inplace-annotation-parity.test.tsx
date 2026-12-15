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

function makeNativeStroke(strokeId: string, anchorKey: string) {
  return {
    strokeId,
    tool: 'pen' as const,
    color: '#1d4ed8',
    width: 4,
    coordinateHeight: 500,
    placement: {
      key: anchorKey,
      x: 10,
      y: 20,
      width: 900,
      height: 40,
    },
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
  it('canonicalAnnotationRootId unifies student question-annotation-target-* and teacher grade-annotation-target-* root digests', () => {
    const studentEl = document.createElement('div');
    studentEl.id = 'question-annotation-target-aq_01';
    mockNonZeroLayout(studentEl);

    const teacherEl = document.createElement('div');
    teacherEl.id = 'grade-annotation-target-aq_01';
    mockNonZeroLayout(teacherEl);

    expect(canonicalAnnotationRootId(teacherEl)).toBe('question-annotation-target-aq_01');
    const studentAnchors = measureAnchors(studentEl);
    const teacherAnchors = measureAnchors(teacherEl);
    expect(teacherAnchors.anchors[0]?.key).toBe(studentAnchors.anchors[0]?.key);
  });

  it('mounts 100% of student strokes in-place on 题干圈画画布 with zero 未定位的原始圈画 across all 10 question types and toggles cleanly', async () => {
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
          label: 'fill',
          nodeId: 'aq_fill',
          item,
          scalarValue: JSON.stringify({ kind: 'fill', values: ['4', '0.25'] }),
          row: makeBaseQuestionRow(4, 'aq_fill', 'fill', stemMd, {
            answer: { kind: 'fill', values: ['4', '0.25'] },
            answers: { kind: 'fill', blanks: [['4'], ['0.25']] },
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
          row: makeBaseQuestionRow(5, 'aq_solve', 'solve', stemMd, {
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
          row: makeBaseQuestionRow(6, 'aq_apply', 'apply', stemMd, {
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
          row: makeBaseQuestionRow(7, 'aq_find_error', 'find-error', stemMd, {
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
          row: makeBaseQuestionRow(8, 'aq_matching', 'matching', stemMd, {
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
          row: makeBaseQuestionRow(9, 'aq_ordering', 'ordering', stemMd, {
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
          row: makeBaseQuestionRow(10, 'aq_response', 'response', stemMd, {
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

      fireEvent.click(within(section).getByRole('button', { name: '收起圈画' }));
      await waitFor(() =>
        expect(within(target).queryByRole('img', { name: '题干圈画画布' })).toBeNull(),
      );

      cleanup();
    }
  });
});
