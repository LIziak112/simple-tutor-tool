// @vitest-environment jsdom
import { KERNEL_ID_PATTERN, type NodeId, type ProjectedView, type RunId, type SlotId } from '@learning-kernel/core';
import type { PublicRunSpec, RunBootstrapData } from '@ownclass/web-sdk';
import { studentAttemptContextSchema } from '@tutor/contract';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { KernelAttemptResultSummary, useAttemptReviewSupplementalData } from './KernelAttemptResultSummary.js';

const identifier = <T extends string>(raw: string) =>
  z.custom<T>(v => typeof v === 'string' && KERNEL_ID_PATTERN.test(v)).parse(raw);
const runId = identifier<RunId>('weighted_student_a');
const attemptId = '19f94044-8a5f-4044-84da-26b6b3cad220';
const spec: PublicRunSpec = {
  specId: 'p08_mixed',
  version: '1.0.0',
  nodes: ['node_0', 'node_1'].map(id => ({
    nodeId: identifier<NodeId>(id),
    materialRefs: [],
    slots: [{ slotId: identifier<SlotId>('slot_0'), acceptKinds: ['scalar'] }],
  })),
};
const publicItems = new Map<string, RunBootstrapData['publicItems'][number]>();
const sealed: ProjectedView = {
  runId, runCompleted: true, deadlinePassed: false, policyRevision: 1, deadlineRevision: 0,
};

function withCounts(correct = 1, pending = 0): ProjectedView {
  return {
    ...sealed,
    summary: {
      summaryBasis: 'objective_only', numerator: correct, denominator: 2,
      breakdown: {
        objectiveCorrect: correct, selfAuthoredPassed: 0, pendingEval: pending,
        postRevealOnly: 0, explicitBlank: 0, unanswered: 0,
      },
    },
  };
}

function record(score: number | null, { answers = true, correct = 1, pending = 0, counts = true } = {}) {
  return studentAttemptContextSchema.parse({
    sourceType: 'assignment', courseId: null, courseName: null,
    assignmentId: '00000000-0000-4000-8000-000000000099', assignmentTitle: '等式练习',
    unitId: null, unitTitle: null, attemptNo: 1, attemptId, runId,
    status: pending > 0 ? 'submitted' : 'graded',
    score, answersReleased: answers, pendingCount: counts ? pending : null,
    resultCounts: counts ? {
      correctCount: correct, totalCount: 2, pendingCount: pending, pendingSelfReviewCount: 0,
    } : null,
    startedAt: '2026-12-24T08:00:00.000Z', submittedAt: '2026-12-24T08:10:00.000Z',
  });
}

function Review({ view }: { readonly view: ProjectedView }) {
  const supplemental = useAttemptReviewSupplementalData({ attemptId, runId, publicItems, enabled: true });
  return <KernelAttemptResultSummary
    spec={spec} publicItems={publicItems} view={view} supplemental={supplemental}
    activeFilter="all" onFilterChange={() => {}}
  />;
}

// 只控制待测读取的完成时机。详情校验、结果汇总与题数展示全部走应用组件。
function mount(view: ProjectedView = withCounts()) {
  const pending = Promise.withResolvers<Response>();
  const contextUrl = '/api/student/attempts/' + attemptId + '/context';
  const requests: string[] = [];
  vi.stubGlobal('fetch', (input: string | URL | Request) => {
    const path = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push(path);
    if (path === contextUrl) return pending.promise;
    if (path.endsWith('/review-facts')) return Promise.resolve(Response.json({ ok: true, data: { questions: [] } }));
    if (path === '/api/student/assignments') return Promise.resolve(Response.json({ ok: true, data: { assignments: [] } }));
    throw new Error('未预期的读取 ' + path);
  });
  render(<Review view={view} />);
  expect(requests).toContain(contextUrl);
  const region = screen.getByRole('region', { name: '交卷结果汇总' });
  const ui = within(region);
  return {
    ui,
    percentages: () => region.textContent?.match(/\d+(?:\.\d+)?%/g) ?? [],
    async respond(data: unknown) {
      await act(async () => { pending.resolve(Response.json({ ok: true, data })); });
    },
    async fail() {
      await act(async () => { pending.resolve(new Response(null, { status: 503 })); });
    },
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('P08 交卷汇总区分卷面得分和答对题数', () => {
  it.each([80, 75])('同样答对一题，按接口显示 %i 分', async score => {
    const panel = mount();
    await panel.respond(record(score));
    expect(panel.ui.getByText('答对 1 / 2 题')).toBeVisible();
    expect(panel.percentages()).toEqual([score + '%']);
  });

  it('已判零分显示 0%，仍显示答对题数', async () => {
    const panel = mount(withCounts(0));
    await panel.respond(record(0, { correct: 0 }));
    expect(panel.ui.getByText('答对 0 / 2 题')).toBeVisible();
    expect(panel.percentages()).toEqual(['0%']);
  });

  it('只公布总分及题数时显示配分成绩，不展开答案明细', async () => {
    const panel = mount();
    await panel.respond(record(80, { answers: false }));
    expect(panel.ui.getByText('答对 1 / 2 题')).toBeVisible();
    expect(panel.percentages()).toEqual(['80%']);
    expect(panel.ui.queryByRole('table', { name: '各题型模块得分明细' })).toBeNull();
    expect(panel.ui.queryByRole('button', { name: /练习本卷错题/ })).toBeNull();
  });

  it('未公布成绩时不显示分数或答对题数', async () => {
    const panel = mount(sealed);
    await panel.respond(record(null, { answers: false, counts: false }));
    expect(panel.ui.getByText('已交卷，成绩与解析待公布')).toBeVisible();
    expect(panel.ui.queryByText(/答对 \d+ \//)).toBeNull();
    expect(panel.percentages()).toEqual([]);
  });

  it('已交待人工时保留答对和待批题数，不用正确率代替总分', async () => {
    const panel = mount(withCounts(1, 1));
    await panel.respond(record(null, { pending: 1 }));
    expect(panel.ui.getByText('答对 1 / 2 题')).toBeVisible();
    expect(panel.ui.getByText('待批 1 题')).toBeVisible();
    expect(panel.percentages()).toEqual([]);
  });

  it('已公布题数但总分为空时不补百分比', async () => {
    const panel = mount();
    await panel.respond(record(null));
    expect(panel.ui.getByText('答对 1 / 2 题')).toBeVisible();
    expect(panel.percentages()).toEqual([]);
  });

  it('详情缺少分数字段时保留已有题数，不推算分数', async () => {
    const panel = mount();
    const data = { ...record(80), score: undefined };
    await panel.respond(data);
    expect(panel.ui.getByText('答对 1 / 2 题')).toBeVisible();
    expect(panel.percentages()).toEqual([]);
  });

  it('详情读取中不闪现正确率，真实分数返回后更新', async () => {
    const panel = mount();
    const loading = panel.percentages();
    await panel.respond(record(80));
    expect(panel.ui.getByText('答对 1 / 2 题')).toBeVisible();
    expect(panel.percentages()).toEqual(['80%']);
    expect(loading).toEqual([]);
  });

  it('详情读取失败后仍有汇总题数，不显示本地正确率', async () => {
    const panel = mount();
    await panel.fail();
    expect(panel.ui.getByText('答对 1 / 2 题')).toBeVisible();
    expect(panel.percentages()).toEqual([]);
  });
});
